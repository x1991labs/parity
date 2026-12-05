//! The credential check made before any scenario runs.
//!
//! It decides by difference, never by a status alone. An environment has **accepted** its
//! credentials when the same request is answered with them and refused without them, by that
//! environment. It has **rejected** them when it refuses them where it refuses a caller that
//! has none, on two operations; or answers 401 to them on the one read the run has, or on
//! the only operation the run says needs credentials; or refuses them on an operation where
//! the other environment's credentials make the difference; or answers 401 to them on an
//! operation it answers without any. Everything else is **not established**, and says why.
//!
//! Six requests at most, both environments together. They are spent in a fixed order:
//!
//! * Operations are taken by what is known about them (a description secures them; they were
//!   recorded carrying a credential; nothing is known), reads that need a made-up identifier
//!   last, then by address. That order decides where requests go. It is never evidence.
//! * The two environments are two copies of one application, so one request without
//!   credentials, to one of them, says where to look next: operations that answer anyone are
//!   passed over while anything else is left to ask. It is not that environment's word for
//!   the other: an acceptance needs the environment's own refusal without credentials, and
//!   the requests nothing better can use ask the operations that answer anyone with the
//!   credentials, because that is the request the run will send.
//! * A request without credentials carries nothing that identifies the caller, and is
//!   otherwise the same request: what the environment's configuration added as credentials
//!   is taken off (`auth`, credentials in the address, and the headers and query parameters
//!   under `environments` that are named as credentials), and nothing the operation itself
//!   is given.
//! * An answer counts as an answer only when it has substance. A redirect, a web page, an
//!   empty body and an error document are not answers, whatever their status.
//! * Whether an answer has the substance its operation promises is decided where it is
//!   decided for every scenario of the run: by the one classification of answers
//!   ([`crate::answer::classify`]), measured against what the operation's source knows. The
//!   check adds only what it needs for itself (`kind_of`).

use super::{build_request, initial_vars, observe, own_accept, send, split_credentials, Ctx};
use crate::answer::{self, Asked};
use crate::config::{Auth, Environment};
use crate::diff::ObservedBody;
use crate::report::{AnswerKind, CredentialCheck, CredentialOutcome, CredentialReason, PreflightProbe};
use crate::scenario::{Expectation, Scenario, SourceKind, Step};
use crate::transport::{PreparedRequest, RawResponse, Side, Transport, TransportError};
use serde_json::Value;

/// The most requests the check sends, both environments together.
const BUDGET: usize = 6;

const SIDES: [(Side, &str); 2] = [(Side::Baseline, "baseline"), (Side::Candidate, "candidate")];

/// What is known about an operation needing credentials before anything is asked.
const DECLARED: u8 = 0;
const RECORDED: u8 = 1;
const UNKNOWN: u8 = 2;

/// A read the check may ask.
struct Operation {
    /// As shown: `GET /orders`.
    label: String,
    rank: u8,
    /// The description, or the recording, says it needs credentials.
    secured: bool,
    /// Its address holds a value the generator made up: an answer of "no such thing" is all
    /// that can be expected of it.
    invented: bool,
    /// The baseline's address without its query, for the order.
    address: String,
    /// Per environment: the request as configured, and the same request with everything that
    /// identifies the caller taken off.
    full: [PreparedRequest; 2],
    bare: [PreparedRequest; 2],
    /// Whether the configured request carries a credential at all, per environment.
    carries: [bool; 2],
    /// What its answers are measured against, as for the scenario it was taken from: the
    /// method, what the source knows of the operation's answers, the statuses the step names
    /// with `expect`, and per environment the `Accept` header the request gives itself.
    method: String,
    promise: answer::Promise,
    named: Vec<u16>,
    accept: [Option<String>; 2],
}

impl Operation {
    /// What was asked of one environment, for the classification of its answer.
    fn asked(&self, side: usize, status: u16) -> Asked<'_> {
        Asked {
            method: &self.method,
            accept: self.accept[side].as_deref(),
            promise: &self.promise,
            // The check compares nothing: it reads one answer, whole.
            headers_compared: false,
            body_compared: true,
            named: self.named.contains(&status),
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct Answer {
    status: Option<u16>,
    kind: AnswerKind,
}

/// What an operation answered, per environment: as configured, and without credentials.
#[derive(Debug, Clone, Copy, Default)]
struct Heard {
    with: [Option<Answer>; 2],
    without: [Option<Answer>; 2],
}

/// What one environment's answer to its credentials on one operation shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Reading {
    /// Not asked with credentials (or the request carries none).
    Unasked,
    /// No answer: a server error, too many requests, no response.
    Silent,
    /// Answered with the credentials and refused without them, by this environment.
    Accepted,
    /// Answered with and without: the operation answers anyone.
    Open,
    /// Answered with the credentials, and never asked without them.
    Unconfirmed,
    /// Refused as a caller without credentials is: 401, or 403 where that is what a caller
    /// without credentials gets.
    Refused,
    /// Not answered, in the same way as without credentials, and not a plain refusal: a
    /// redirect, a page, an error document, "not found".
    Same,
    /// Not answered, but differently from a caller without credentials (401 without, 403 or
    /// 404 with): the credentials changed something and opened nothing.
    Moved,
    /// Not answered, and never asked without credentials, so it cannot be read.
    Unread,
}

/// What an answer is. The status alone does not say.
///
/// Whether an answer with a success status is the operation's own is not decided here. It is
/// what [`answer::classify`] says of it, measured against what the operation's source knows
/// (the responses a description declares, the kind of answer a recording saw, the `Accept`
/// header the request gives itself): the same classification every scenario of the run is
/// judged by, so the check and the run cannot disagree about what a successful answer is. A
/// web page, an empty body where content is promised, content that is not the JSON promised
/// and the description's error document are not answers there, and are not answers here.
///
/// What the check needs beyond that, it keeps:
///
/// * 401, 403 and "no such thing" (404, 410) are read apart, by their status; too many
///   requests and a server error are no answer at all.
/// * A redirect and an answer without content are never an answer, whatever names them: the
///   check decides by what credentials open, and neither shows that anything was opened.
/// * Nor is a web page, including one the request asks for or the description names. Such a
///   page is the operation's answer to a scenario; it is still what a sign-in screen looks
///   like ([`answer::unserved`]: no evidence that the operation was not served, and none
///   that it was).
/// * An error document recognised by convention ([`is_error_document`]), where the
///   classification, which reads no member names, sees a document. It only ever withholds an
///   acceptance.
fn kind_of(operation: &Operation, side: usize, result: &Result<RawResponse, TransportError>) -> Answer {
    let Ok(raw) = result else {
        return Answer {
            status: None,
            kind: AnswerKind::NoAnswer,
        };
    };
    let kind = match raw.status {
        401 => AnswerKind::Unauthorized,
        403 => AnswerKind::Forbidden,
        404 | 410 => AnswerKind::NotFound,
        429 => AnswerKind::NoAnswer,
        300..=399 => AnswerKind::Redirect,
        200..=299 => {
            let observed = observe(raw);
            let asked = operation.asked(side, raw.status);
            let sent_as = observed.header("content-type").unwrap_or_default().to_ascii_lowercase();
            match answer::classify(&asked, &observed) {
                // No content: promised or not, there is nothing in it for the check to go by.
                answer::Answer::NoContent | answer::Answer::StatusOnly | answer::Answer::Hollow => AnswerKind::Empty,
                answer::Answer::Page => AnswerKind::Page,
                answer::Answer::NotJson => AnswerKind::NotJson,
                answer::Answer::ErrorDocument => AnswerKind::ErrorDocument,
                // The operation's own answer, by the classification. Two of them the check
                // still does not count: a page that is asked for, and a document that reports
                // an error by convention.
                _ if matches!(answer::unserved(&asked, &observed), Some((answer::Unserved::Page, _))) => AnswerKind::Page,
                _ => match &observed.body {
                    ObservedBody::Json(body) if sent_as.contains("problem+json") || is_error_document(body) => AnswerKind::ErrorDocument,
                    _ => AnswerKind::Answered,
                },
            }
        }
        400..=499 => AnswerKind::ClientError,
        _ => AnswerKind::NoAnswer,
    };
    Answer {
        status: Some(raw.status),
        kind,
    }
}

/// A document that reports an error under a status that says success: `error` or `errors`
/// at its root holding something (the convention of OAuth 2, JSON:API and GraphQL answers).
/// Recognising one can only withhold an acceptance, never grant one.
fn is_error_document(body: &Value) -> bool {
    let Some(members) = body.as_object() else { return false };
    members.iter().any(|(name, value)| {
        (name.eq_ignore_ascii_case("error") || name.eq_ignore_ascii_case("errors"))
            && match value {
                Value::String(text) => !text.is_empty(),
                Value::Array(items) => !items.is_empty(),
                Value::Object(members) => !members.is_empty(),
                Value::Bool(flag) => *flag,
                _ => false,
            }
    })
}

/// The headers HTTP itself gives to credentials.
const HTTP_CREDENTIALS: [&str; 3] = ["authorization", "proxy-authorization", "cookie"];

/// What an environment's configuration puts on every request to say who is calling, by name:
/// the header `auth` sets (credentials in the address travel in the same one), and whatever
/// under `headers` and `query` is named as a credential.
///
/// Configured for the environment, and named as one: both. A parameter of a request is never
/// a credential for being called `key` or `token`. Taking it off would turn "this operation
/// needs its parameter" into "this operation needs credentials", and the answer to that
/// request into evidence about credentials it says nothing about.
#[derive(Default)]
struct Identity {
    /// Lower case.
    headers: Vec<String>,
    query: Vec<String>,
}

impl Identity {
    fn of<T: Transport>(ctx: &Ctx<'_, T>, env: &Environment) -> Identity {
        let mut identity = Identity::default();
        match &env.auth {
            Some(Auth::Header { name, .. }) => identity.headers.push(name.to_ascii_lowercase()),
            Some(_) => identity.headers.push("authorization".to_string()),
            None if split_credentials(&env.url).1.is_some() => identity.headers.push("authorization".to_string()),
            None => {}
        }
        for name in env.headers.keys() {
            let lower = name.to_ascii_lowercase();
            // HTTP's own; the names the importers leave out of a request file as credentials;
            // the names the run was told to keep out of its report.
            if HTTP_CREDENTIALS.contains(&lower.as_str())
                || crate::sources::import::is_credential(name)
                || ctx.redactor.is_sensitive_header(name)
            {
                identity.headers.push(lower);
            }
        }
        for name in env.query.keys() {
            // A member name the run treats as a secret (the built-in ones and `redaction.fields`),
            // one of the three a key in an address goes by on its own, or a name the importers
            // leave out of a request file as a credential's (`auth`, `sid`, `access_token`):
            // that is where an import tells its reader to configure the key it left out.
            if ctx.redactor.is_sensitive_field(name)
                || ["key", "sig", "signature"].iter().any(|known| name.eq_ignore_ascii_case(known))
                || crate::redact::credential_query(name)
            {
                identity.query.push(name.clone());
            }
        }
        identity
    }

    fn is_empty(&self) -> bool {
        self.headers.is_empty() && self.query.is_empty()
    }
}

/// The same request with everything that identifies the caller taken off, and nothing else:
/// what the environment's configuration added as credentials and, on a request somebody
/// wrote or recorded, HTTP's own credential headers. (A description's generator makes up a
/// value for every parameter it finds, a header called `X-Api-Key` or `Cookie` included:
/// that is nobody's credential, and it stays.) Credentials in the environment's address never reach a
/// request's address; they travel as a header, which goes too.
fn without_credentials(identity: &Identity, written: bool, full: &PreparedRequest) -> PreparedRequest {
    let mut bare = full.clone();
    bare.headers.retain(|(name, _)| {
        let lower = name.to_ascii_lowercase();
        !(identity.headers.contains(&lower) || (written && HTTP_CREDENTIALS.contains(&lower.as_str())))
    });
    if identity.query.is_empty() {
        return bare;
    }
    if let Ok(mut parsed) = url::Url::parse(&bare.url) {
        let pairs: Vec<(String, String)> = parsed.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
        let kept: Vec<&(String, String)> = pairs.iter().filter(|(k, _)| !identity.query.contains(k)).collect();
        // Rewritten only when something goes, so that an address with nothing to take off is
        // sent exactly as the scenario built it.
        if kept.len() != pairs.len() {
            if kept.is_empty() {
                parsed.set_query(None);
            } else {
                parsed
                    .query_pairs_mut()
                    .clear()
                    .extend_pairs(kept.iter().map(|(k, v)| (k.as_str(), v.as_str())));
            }
            bare.url = parsed.to_string();
        }
    }
    bare
}

/// The reads of a run that can be asked on their own, in the order they are asked.
fn operations<T: Transport>(ctx: &Ctx<'_, T>, scenarios: &[Scenario], identities: &[Identity; 2]) -> Vec<Operation> {
    let environments = &ctx.config.environments;
    let mut seen = std::collections::HashSet::new();
    let mut found: Vec<Operation> = scenarios
        .iter()
        .filter(|s| !s.is_mutating() && s.expects == Expectation::Success && s.setup.is_empty() && s.bindings.is_empty())
        .filter_map(|scenario| {
            let step: &Step = scenario.steps.first()?;
            // A read that declares a success is still that read. One that declares a refusal
            // or an error is asking for something else.
            let expects_success = step.expect_status.as_ref().map_or(true, |statuses| {
                !statuses.is_empty() && statuses.iter().all(|s| (200..300).contains(s))
            });
            if !step.request.method.eq_ignore_ascii_case("GET") || !expects_success {
                return None;
            }
            let mut full = Vec::with_capacity(2);
            for env in [&environments.baseline, &environments.candidate] {
                let vars = initial_vars(ctx, scenario, env);
                full.push(build_request(ctx, scenario, step, env, &vars).ok()?.prepared);
            }
            let (candidate, baseline) = (full.pop()?, full.pop()?);
            let address = baseline.url.split(['?', '#']).next().unwrap_or_default().to_string();
            if !seen.insert(address.clone()) {
                return None;
            }
            let described = scenario.source.kind == SourceKind::Openapi;
            let bare = [
                without_credentials(&identities[0], !described, &baseline),
                without_credentials(&identities[1], !described, &candidate),
            ];
            let carries = [
                bare[0].headers != baseline.headers || bare[0].url != baseline.url,
                bare[1].headers != candidate.headers || bare[1].url != candidate.url,
            ];
            let accept = [
                own_accept(step, &environments.baseline, &baseline),
                own_accept(step, &environments.candidate, &candidate),
            ];
            Some(Operation {
                label: format!("{} {}", step.request.method, step.request.path),
                rank: match (scenario.secured, described) {
                    (true, true) => DECLARED,
                    (true, false) => RECORDED,
                    (false, _) => UNKNOWN,
                },
                secured: scenario.secured,
                invented: described
                    && scenario
                        .source
                        .operation
                        .as_deref()
                        .is_some_and(|operation| operation.contains('{')),
                address,
                full: [baseline, candidate],
                bare,
                carries,
                method: step.request.method.clone(),
                promise: step.promise.clone(),
                named: step.expect_status.clone().unwrap_or_default(),
                accept,
            })
        })
        .collect();
    found.sort_by(|a, b| {
        a.rank
            .cmp(&b.rank)
            .then(a.invented.cmp(&b.invented))
            .then(a.address.len().cmp(&b.address.len()))
            .then(a.address.cmp(&b.address))
    });
    found
}

struct Check<'a, 'c, T: Transport> {
    ctx: &'a Ctx<'c, T>,
    operations: Vec<Operation>,
    heard: Vec<Heard>,
    left: usize,
    probes: Vec<PreflightProbe>,
    /// Operations that gave no answer when asked without credentials: nothing is known
    /// about them, and they are not asked again.
    passed_over: Vec<bool>,
    /// What is known singles some operations out as needing credentials, and none of those
    /// has turned out to answer anyone.
    trusted: bool,
}

impl<T: Transport> Check<'_, '_, T> {
    /// Sends one request: an operation, to one environment, as configured or without
    /// anything that identifies the caller.
    async fn ask(&mut self, operation: usize, side: usize, with_credentials: bool) -> AnswerKind {
        // The six requests are all there are, whatever the plan above asks for.
        if self.left == 0 {
            return AnswerKind::NoAnswer;
        }
        let op = &self.operations[operation];
        // A request that carries no credential is its own control.
        let plain = !op.carries[side];
        let request = if with_credentials { &op.full[side] } else { &op.bare[side] };
        let answer = kind_of(op, side, &send(self.ctx, SIDES[side].0, request, false).await);
        self.left = self.left.saturating_sub(1);
        let heard = &mut self.heard[operation];
        if with_credentials || plain {
            heard.with[side] = Some(answer);
        }
        if !with_credentials || plain {
            heard.without[side] = Some(answer);
        }
        let shown_with = with_credentials && !plain;
        let row = match self.probes.iter().position(|p| {
            p.request == op.label && p.with_credentials == shown_with && [p.baseline_answer, p.candidate_answer][side].is_none()
        }) {
            Some(at) => at,
            None => {
                self.probes.push(PreflightProbe {
                    request: op.label.clone(),
                    with_credentials: shown_with,
                    secured: op.secured,
                    baseline: None,
                    candidate: None,
                    baseline_answer: None,
                    candidate_answer: None,
                });
                self.probes.len() - 1
            }
        };
        let probe = &mut self.probes[row];
        if side == 0 {
            probe.baseline = answer.status;
            probe.baseline_answer = Some(answer.kind);
        } else {
            probe.candidate = answer.status;
            probe.candidate_answer = Some(answer.kind);
        }
        answer.kind
    }

    /// What a caller without credentials gets on an operation, from either environment: the
    /// two are copies of one application.
    fn controls(&self, operation: usize) -> impl Iterator<Item = AnswerKind> + '_ {
        self.heard[operation]
            .without
            .iter()
            .flatten()
            .map(|answer| answer.kind)
            .filter(|kind| *kind != AnswerKind::NoAnswer)
    }

    /// What a caller without credentials gets on an operation, for reading this environment's
    /// answer: its own when it was asked, otherwise the other environment's.
    fn control_for(&self, side: usize, operation: usize) -> Option<AnswerKind> {
        let heard = &self.heard[operation];
        [heard.without[side], heard.without[1 - side]]
            .into_iter()
            .flatten()
            .map(|answer| answer.kind)
            .find(|kind| *kind != AnswerKind::NoAnswer)
    }

    /// A caller without credentials has been turned away, somewhere, with something other
    /// than a 401.
    fn refuses_otherwise(&self) -> bool {
        self.heard.iter().any(|heard| {
            heard
                .without
                .iter()
                .flatten()
                .any(|answer| !matches!(answer.kind, AnswerKind::Answered | AnswerKind::Unauthorized | AnswerKind::NoAnswer))
        })
    }

    /// Something shows that the operation does not answer everyone: a caller without
    /// credentials was turned away, or credentials were turned away with a 401.
    fn guarded(&self, operation: usize) -> bool {
        self.controls(operation).any(|kind| kind != AnswerKind::Answered)
            || (0..2).any(|side| {
                self.operations[operation].carries[side]
                    && matches!(
                        self.heard[operation].with[side],
                        Some(Answer {
                            kind: AnswerKind::Unauthorized,
                            ..
                        })
                    )
            })
    }

    /// The operation answers a caller without credentials, and nothing says otherwise.
    fn open(&self, operation: usize) -> bool {
        self.controls(operation).any(|kind| kind == AnswerKind::Answered) && !self.guarded(operation)
    }

    fn reading(&self, side: usize, operation: usize) -> Reading {
        let heard = &self.heard[operation];
        if !self.operations[operation].carries[side] {
            return Reading::Unasked;
        }
        let Some(with) = heard.with[side] else { return Reading::Unasked };
        match with.kind {
            AnswerKind::NoAnswer => Reading::Silent,
            AnswerKind::Unauthorized => Reading::Refused,
            AnswerKind::Answered => match heard.without[side].map(|answer| answer.kind) {
                Some(AnswerKind::Answered) => Reading::Open,
                Some(AnswerKind::NoAnswer) | None if self.open(operation) => Reading::Open,
                Some(AnswerKind::NoAnswer) | None => Reading::Unconfirmed,
                Some(_) => Reading::Accepted,
            },
            // Read beside what a caller without credentials gets: from this environment when
            // it was asked, otherwise from the other (the two are copies of one application).
            kind => match self.control_for(side, operation) {
                Some(control) if control == kind && kind == AnswerKind::Forbidden => Reading::Refused,
                Some(control) if control == kind => Reading::Same,
                Some(_) => Reading::Moved,
                None => Reading::Unread,
            },
        }
    }

    fn readings(&self, side: usize, wanted: Reading) -> Vec<usize> {
        (0..self.operations.len())
            .filter(|operation| self.reading(side, *operation) == wanted)
            .collect()
    }

    fn accepted_on(&self, side: usize) -> Option<usize> {
        self.readings(side, Reading::Accepted).first().copied()
    }

    /// Operations that refuse an environment whose credentials are accepted elsewhere need
    /// something else. A refusal there says nothing about anyone's credentials.
    fn needing_something_else(&self) -> Vec<usize> {
        let mut out = Vec::new();
        for side in 0..2 {
            if self.accepted_on(side).is_some() {
                out.extend(self.readings(side, Reading::Refused));
            }
        }
        out
    }

    /// Operations on which this environment is turned away as a caller without credentials
    /// is, while the other environment's credentials are accepted there.
    fn refused_where_the_other_accepts(&self, side: usize) -> Vec<usize> {
        let other = 1 - side;
        (0..self.operations.len())
            .filter(|operation| self.reading(other, *operation) == Reading::Accepted)
            .filter(|operation| {
                let heard = &self.heard[*operation];
                let control = heard.without[other].map(|answer| answer.kind);
                heard.with[side].is_some_and(|answer| {
                    matches!(answer.kind, AnswerKind::Unauthorized | AnswerKind::Forbidden)
                        || (answer.kind != AnswerKind::NoAnswer && Some(answer.kind) == control)
                })
            })
            .collect()
    }

    /// The operations whose refusal counts against this environment's credentials.
    fn refusals(&self, side: usize) -> Vec<usize> {
        let set_aside = self.needing_something_else();
        let against = self.against(side);
        let mut out: Vec<usize> = self
            .readings(side, Reading::Refused)
            .into_iter()
            .filter(|operation| !set_aside.contains(operation))
            .collect();
        for operation in against {
            if !out.contains(&operation) {
                out.push(operation);
            }
        }
        out.sort_unstable();
        out
    }

    /// Operations this environment answers with 401 to its credentials although the operation
    /// is there to be had:
    ///
    /// * it answers the operation itself to a caller without credentials: no credential is
    ///   asked for there, and the one presented is turned away;
    /// * or, for the candidate, the baseline answers it: to its own credentials, or to anyone.
    ///   The baseline is the reference. What it serves, the candidate is expected to serve,
    ///   and a candidate that answers 401 there has turned its credentials away or has
    ///   changed; the words that go with the rejection say both.
    ///
    /// Not the other way round. A candidate that answers what the baseline refuses its
    /// credentials may have stopped asking who is calling, or be a stand-in that answers
    /// everything, while the baseline rightly wants a credential the run does not have. Only a
    /// candidate shown to accept its credentials there counts against the baseline: see
    /// `refused_where_the_other_accepts`.
    fn unauthorized_where_answered(&self, side: usize) -> Vec<usize> {
        let answered = |answer: Option<Answer>| matches!(answer, Some(answer) if answer.kind == AnswerKind::Answered);
        (0..self.operations.len())
            .filter(|operation| {
                let heard = &self.heard[*operation];
                self.operations[*operation].carries[side]
                    && matches!(heard.with[side], Some(answer) if answer.kind == AnswerKind::Unauthorized)
                    && (answered(heard.without[side]) || (side == 1 && (answered(heard.with[0]) || answered(heard.without[0]))))
            })
            .collect()
    }

    /// The operations on which one refusal is evidence by what stands beside it: the other
    /// environment's acceptance; this environment's own answer to a caller without
    /// credentials; for the candidate, the baseline's answer.
    fn against(&self, side: usize) -> Vec<usize> {
        let mut out = self.refused_where_the_other_accepts(side);
        for operation in self.unauthorized_where_answered(side) {
            if !out.contains(&operation) {
                out.push(operation);
            }
        }
        out.sort_unstable();
        out
    }

    /// The operation this environment is asked next, with its credentials.
    ///
    /// An environment that has not been sent anything yet, when everything the other was asked
    /// answers a caller without credentials, starts with one of those operations: nothing
    /// that refuses anyone has been found, so the one thing a request can still show is
    /// whether this environment is the same. (It may guard what the other does not, or turn
    /// away credentials it does not know where it asks for none.)
    ///
    /// Otherwise what has already been shown comes first: the operation that accepted the
    /// other environment's credentials; then one that answered them and is not known to
    /// answer anyone (the best chance of an acceptance); then the operations that did not
    /// answer them (the same request, asked of both, is what lets one be read against the
    /// other); then an operation known to refuse a caller without credentials that nobody
    /// has been asked with them. Otherwise the next in order that is not known to answer
    /// anyone.
    ///
    /// Last, when nothing else is left to ask: an operation that answers a caller without
    /// credentials. Its answer to credentials proves nothing when it is an answer. It is asked
    /// all the same, with the requests nothing better can use, because the request the run
    /// will send is the one with credentials: an environment may turn away credentials it
    /// does not know where it asks for none, and one environment may guard what the other
    /// does not.
    fn next_for(&self, side: usize) -> Option<usize> {
        let other = 1 - side;
        let unasked = |operation: &usize| self.heard[*operation].with[side].is_none();
        let answered_the_other = |operation: &usize| self.reading(other, *operation) == Reading::Unconfirmed;
        let turned_away = |operation: &usize| matches!(self.reading(other, *operation), Reading::Refused | Reading::Moved | Reading::Same);
        let fresh = |operation: &usize| self.heard[*operation].with[other].is_none() && self.guarded(*operation);
        let all = || 0..self.operations.len();
        let touched = |operation: &usize| {
            let heard = &self.heard[*operation];
            heard.with.iter().chain(heard.without.iter()).any(Option::is_some)
        };
        let untouched_here =
            all().all(|operation| self.heard[operation].with[side].is_none() && self.heard[operation].without[side].is_none());
        let only_open_so_far =
            all().any(|operation| touched(&operation)) && all().all(|operation| !touched(&operation) || self.open(operation));
        if untouched_here && only_open_so_far {
            if let Some(operation) = all().find(|operation| self.open(*operation) && self.operations[*operation].carries[side]) {
                return Some(operation);
            }
        }
        self.accepted_on(other)
            .filter(unasked)
            .or_else(|| all().find(|operation| unasked(operation) && answered_the_other(operation)))
            .or_else(|| all().find(|operation| unasked(operation) && turned_away(operation)))
            .or_else(|| all().find(|operation| unasked(operation) && fresh(operation)))
            .or_else(|| all().find(|operation| unasked(operation) && !self.passed_over[*operation] && !self.open(*operation)))
            .or_else(|| {
                all().find(|operation| {
                    unasked(operation)
                        && self.operations[*operation].carries[side]
                        && !self.passed_over[*operation]
                        && self.open(*operation)
                })
            })
    }

    /// Nothing more is to be asked of this environment.
    fn settled(&self, side: usize) -> bool {
        let other = 1 - side;
        let against = self.against(side);
        self.accepted_on(side).is_some()
            // It answers without credentials what the other refuses: its answers show nothing.
            || self.accepted_on(other).is_some_and(|operation| self.reading(side, operation) == Reading::Open)
            // One refusal that is evidence by what stands beside it, and a second operation
            // asked; or a single request left, which cannot change what that shows (two can).
            || (!against.is_empty() && (self.refusals(side).len() >= 2 || self.left < 2))
            || self.next_for(side).is_none()
    }

    /// Asks, within the six requests, until every environment with credentials is settled.
    ///
    /// One environment at a time. The first is asked until its credentials are accepted or
    /// four requests are spent; two are kept for the second, which starts from what the
    /// first has shown; whatever is left goes to whichever is still open. An environment
    /// with nothing configured has two kept for it as well, and is asked last, as it is.
    async fn run(&mut self, has: [bool; 2]) {
        let count = self.operations.len();
        let worst = self.least_known();
        let order: Vec<usize> = (0..2).filter(|side| has[*side]).collect();
        let plain: Option<usize> = (0..2).find(|side| !has[*side]);
        let for_plain = if plain.is_some() { 2 } else { 0 };
        let mut spent = [0usize; 2];
        while self.left > for_plain {
            let open: Vec<usize> = order.iter().copied().filter(|side| !self.settled(*side)).collect();
            let Some(&first) = open.first() else { break };
            // Two requests are kept for the environment that has not had its turn.
            let kept = match order.get(1) {
                Some(second) if open.contains(second) && *second != first => 2usize.saturating_sub(spent[*second]),
                _ => for_plain,
            };
            let (side, allowance) = if self.left > kept {
                (first, self.left - kept)
            } else {
                (*open.last().unwrap_or(&first), self.left)
            };
            let Some(operation) = self.next_for(side) else { break };
            let before = self.left;
            // First without credentials: does it answer anyone? One request, where an answer
            // to credentials that turned out to prove nothing would cost two. Not where what
            // is known singles the operation out as needing credentials, not when something
            // already shows how it treats a caller without them, not when it is the only
            // operation there is. And not with the last request of the share of an environment
            // whose credentials have not been asked anything yet: that one is worth more with
            // them (a 401 needs nothing beside it), unless this application has been seen to
            // turn a caller without credentials away with something other than a 401, which
            // is read only beside the answer without credentials.
            let singled_out = self.trusted && self.operations[operation].rank < worst;
            // An operation that answered the other environment's credentials is asked with
            // this one's at once: answered, one more request settles it; refused with a 401,
            // the request saved goes on a second operation.
            let answered_the_other = self.reading(1 - side, operation) == Reading::Unconfirmed;
            let shown = self.guarded(operation) || self.controls(operation).next().is_some() || answered_the_other;
            let unheard = self.heard.iter().all(|heard| heard.with[side].is_none());
            let last_of_its_share = allowance < 2 && unheard && !self.refuses_otherwise();
            let mut ask_with = true;
            if count > 1 && !singled_out && !shown && self.left >= 2 && !last_of_its_share {
                match self.ask(operation, side, false).await {
                    AnswerKind::Answered => ask_with = false,
                    AnswerKind::NoAnswer => {
                        self.passed_over[operation] = true;
                        ask_with = false;
                    }
                    // It refuses a caller without credentials. With nothing left of this
                    // environment's share, that is known for whoever asks next.
                    _ => ask_with = allowance >= 2,
                }
            }
            // (A request that carries no credential was its own answer to that question.)
            if ask_with && self.left > 0 && self.heard[operation].with[side].is_none() {
                let unread = match self.ask(operation, side, true).await {
                    AnswerKind::Unauthorized | AnswerKind::NoAnswer => false,
                    // Answered: only this environment's own refusal without credentials
                    // makes that an acceptance.
                    AnswerKind::Answered => self.heard[operation].without[side].is_none() && !self.open(operation),
                    // Not answered, and not a 401: readable only beside the answer without
                    // credentials. The other environment's will do when it is the same answer;
                    // when it differs, only this environment's own says whether the
                    // credentials changed anything.
                    kind => self.heard[operation].without[side].is_none() && self.control_for(side, operation) != Some(kind),
                };
                // Within this environment's share: what is kept for the other stays kept.
                if unread && before - self.left < allowance {
                    // Whose answer without credentials: this environment's own, as a rule. But
                    // where it was not answered and the other environment was, on this same
                    // operation, the other's: one request then says both that the other's
                    // credentials are accepted there and what this one's answer is read beside.
                    let answered = matches!(self.heard[operation].with[side], Some(answer) if answer.kind == AnswerKind::Answered);
                    let whom = if !answered && answered_the_other { 1 - side } else { side };
                    self.ask(operation, whom, false).await;
                }
            }
            spent[side] += before - self.left;
            if self.open(operation) && self.operations[operation].rank < worst {
                self.trusted = false;
            }
        }
        // An environment with nothing configured, beside one that has credentials: asked as
        // it is. First the operation that accepted the other's credentials, then the reads in
        // their order, three at most.
        if let Some(side) = plain {
            let first = self.accepted_on(1 - side);
            let mut asked = 0;
            for operation in first.into_iter().chain(0..count) {
                if self.left == 0 || asked == BUDGET / 2 {
                    break;
                }
                if self.heard[operation].with[side].is_none() {
                    self.ask(operation, side, true).await;
                    asked += 1;
                }
            }
        }
    }

    /// The rank of the operations about which least is known.
    fn least_known(&self) -> u8 {
        self.operations.iter().map(|op| op.rank).max().unwrap_or(UNKNOWN)
    }

    /// Asks up to three reads of both environments, as they are. For a run in which nothing
    /// identifies the caller.
    async fn run_without_credentials(&mut self) {
        for operation in 0..self.operations.len().min(BUDGET / 2) {
            for side in 0..2 {
                self.ask(operation, side, true).await;
            }
        }
    }

    fn names(&self, operations: &[usize]) -> String {
        join(
            &operations
                .iter()
                .map(|operation| self.operations[*operation].label.clone())
                .collect::<Vec<_>>(),
        )
    }

    fn status(&self, answer: Option<Answer>) -> String {
        match answer {
            Some(Answer {
                status: Some(status),
                kind,
            }) => match kind {
                AnswerKind::Page => format!("{status}, a web page"),
                AnswerKind::Empty => format!("{status}, nothing in it"),
                AnswerKind::NotJson => format!("{status}, content that is not the JSON promised"),
                AnswerKind::ErrorDocument => format!("{status}, an error document"),
                _ => status.to_string(),
            },
            _ => "no answer".to_string(),
        }
    }
}

fn join(items: &[String]) -> String {
    match items {
        [] => String::new(),
        [one] => one.clone(),
        [first, second] => format!("{first} and {second}"),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    }
}

/// Before any scenario: whether each environment accepts the configured credentials. At most
/// six requests. Three answers are possible for an environment, and they are kept apart:
///
/// * **rejected**: it turns its credentials away as it turns away a caller that has none (a
///   401; or a 403 where that is what a caller without credentials gets) on two operations;
///   or it answers 401 to them on the one read in the run, or on the only operation the run
///   says needs credentials; or it turns them away on an operation the other environment
///   answers to its own credentials and refuses without them; or it answers 401 to them on
///   an operation it answers to a caller without any. The run stops.
/// * **accepted**: an operation it refuses without the credentials, it answers with them.
/// * **not established**: neither, with the reason. An operation that answers anyone proves
///   nothing; a redirect, a page or an error document with and without the credentials shows
///   no difference; one refusal is not a rejection, because some operations need a different
///   credential or a caller who is allowed there, and the rest of the run can be compared.
///   This is never reported as a successful check, and never stops a run.
///
/// With no credentials configured anywhere there is nothing to check; an API that refuses
/// most of what the run asks is still reported, because the run cannot say anything about it.
/// The same goes for one environment with nothing configured beside one that has credentials.
pub(super) async fn check_credentials<T: Transport>(ctx: &Ctx<'_, T>, scenarios: &[Scenario]) -> Option<CredentialCheck> {
    let environments = &ctx.config.environments;
    let identities = [
        Identity::of(ctx, &environments.baseline),
        Identity::of(ctx, &environments.candidate),
    ];
    let configured = [!identities[0].is_empty(), !identities[1].is_empty()];
    let operations = operations(ctx, scenarios, &identities);
    if operations.is_empty() {
        // Nothing can be asked without changing something or depending on an earlier step.
        // With credentials configured that is worth saying; without, there is nothing to say.
        if !configured[0] && !configured[1] {
            return None;
        }
        let reason = |side: usize| {
            Some(if configured[side] {
                CredentialReason::NoOperationToAsk
            } else {
                CredentialReason::NoneConfigured
            })
        };
        return Some(CredentialCheck {
            baseline: CredentialOutcome::NotEstablished,
            candidate: CredentialOutcome::NotEstablished,
            baseline_reason: reason(0),
            candidate_reason: reason(1),
            message: "whether the credentials work was not established. The check was not made, because no scenario is a read that can be asked on its own. Requests that change something, that depend on an earlier step, or that expect an error are never sent as a check. A plain `GET` of an operation that needs the credentials, marked `credentials: true`, is asked first. Scenarios that are refused will say so in their own results".to_string(),
            probes: Vec::new(),
            requests: 0,
        });
    }
    let has = [
        configured[0] || operations.iter().any(|op| op.carries[0]),
        configured[1] || operations.iter().any(|op| op.carries[1]),
    ];
    let count = operations.len();
    let knows = operations.iter().any(|op| op.rank == DECLARED);
    let mostly_protected = operations.iter().filter(|op| op.rank == DECLARED).count() * 2 > operations.len();
    let mut check = Check {
        ctx,
        heard: vec![Heard::default(); operations.len()],
        operations,
        left: BUDGET,
        probes: Vec::new(),
        passed_over: vec![false; count],
        trusted: false,
    };
    // What is known singles some operations out. It is trusted until one of them turns out
    // to answer anyone.
    let least_known = check.least_known();
    check.trusted = check.operations.iter().any(|op| op.rank < least_known);
    let none_configured = !has[0] && !has[1];
    if none_configured {
        check.run_without_credentials().await;
    } else {
        check.run(has).await;
    }
    let requests = BUDGET - check.left;

    // ── What that showed, for each environment ──
    let judge = |side: usize| -> (CredentialOutcome, CredentialReason, String) {
        let (name, other_name) = (SIDES[side].1, SIDES[1 - side].1);
        let said = |operations: &[usize], with: bool| {
            join(
                &operations
                    .iter()
                    .map(|operation| {
                        let heard = &check.heard[*operation];
                        format!(
                            "{} ({})",
                            check.operations[*operation].label,
                            check.status(if with {
                                heard.with[side]
                            } else {
                                heard.without[side].or(heard.without[1 - side])
                            })
                        )
                    })
                    .collect::<Vec<_>>(),
            )
        };
        // With nothing that identifies the caller, only a wall of 401s says anything: the one
        // answer that asks, in so many words, for credentials. (A 403 with nothing sent may be
        // about something else, and there is no answer to read it beside.) Where a
        // description says which operations need credentials, those are the ones that count,
        // and they must be most of the run.
        let asks_for_credentials = || -> Option<Vec<usize>> {
            let relevant: Vec<usize> = (0..count)
                .filter(|operation| check.heard[*operation].with[side].is_some())
                .filter(|operation| !knows || check.operations[*operation].rank == DECLARED)
                .collect();
            let refused = !relevant.is_empty()
                && relevant.iter().all(|operation| {
                    matches!(
                        check.heard[*operation].with[side].map(|answer| answer.kind),
                        Some(AnswerKind::Unauthorized)
                    )
                });
            (refused && (!knows || mostly_protected)).then_some(relevant)
        };
        if none_configured {
            return match asks_for_credentials() {
                Some(refused) => (
                    CredentialOutcome::Rejected,
                    CredentialReason::NoneConfiguredAndRefused,
                    format!(
                        "no credentials are configured for the {name} environment, and it refuses {}",
                        said(&refused, true)
                    ),
                ),
                None => (CredentialOutcome::NotEstablished, CredentialReason::NoneConfigured, String::new()),
            };
        }
        if !has[side] {
            // Beside an environment that has credentials: refused where the other's are
            // accepted, or refused on everything it was asked.
            let against = check.refused_where_the_other_accepts(side);
            if let Some(operation) = against.first() {
                return (
                    CredentialOutcome::Rejected,
                    CredentialReason::NoneConfiguredAndRefused,
                    format!(
                        "no credentials are configured for the {name} environment, and it refuses {}, which the {other_name} answers to its credentials",
                        said(&[*operation], true)
                    ),
                );
            }
            return match asks_for_credentials() {
                Some(refused) => (
                    CredentialOutcome::Rejected,
                    CredentialReason::NoneConfiguredAndRefused,
                    format!(
                        "no credentials are configured for the {name} environment, and it refuses {}",
                        said(&refused, true)
                    ),
                ),
                None => (
                    CredentialOutcome::NotEstablished,
                    CredentialReason::NoneConfigured,
                    format!("no credentials are configured for the {name} environment, so there was nothing to check for it"),
                ),
            };
        }
        if let Some(operation) = check.accepted_on(side) {
            return (
                CredentialOutcome::Accepted,
                CredentialReason::AnsweredWithRefusedWithout,
                format!(
                    "the {name} environment refuses {} without the credentials ({}) and answers it with them",
                    check.operations[operation].label,
                    check.status(check.heard[operation].without[side])
                ),
            );
        }
        let against = check.refused_where_the_other_accepts(side);
        let refusals = check.refusals(side);
        // Answered, on an operation shown not to answer everyone, with no request left to
        // ask this environment the same without credentials: not an acceptance, and not
        // what rejected credentials look like either.
        let vouched: Vec<usize> = check
            .readings(side, Reading::Unconfirmed)
            .into_iter()
            .filter(|operation| check.guarded(*operation))
            .collect();
        if vouched.is_empty() {
            if let Some(operation) = against.first() {
                let more: Vec<usize> = refusals.iter().copied().filter(|other| other != operation).collect();
                return (
                    CredentialOutcome::Rejected,
                    CredentialReason::RefusedWhereTheOtherAccepts,
                    format!(
                        "the {name} environment answers its credentials on {} as a caller without any is answered, where the {other_name} answers its own and refuses a caller without them{}. If the {name}'s credentials are right, the {name} has changed on that operation",
                        said(&[*operation], true),
                        if more.is_empty() {
                            String::new()
                        } else {
                            format!("; it also turned them away on {}", said(&more, true))
                        }
                    ),
                );
            }
            if let Some(operation) = check.unauthorized_where_answered(side).first() {
                let heard = &check.heard[*operation];
                let answered = |answer: Option<Answer>| matches!(answer, Some(answer) if answer.kind == AnswerKind::Answered);
                let more: Vec<usize> = refusals.iter().copied().filter(|other| other != operation).collect();
                let beside = if answered(heard.without[side]) {
                    "it answers to a caller without any: credentials it does not accept are turned away even where none are asked for"
                        .to_string()
                } else {
                    format!(
                        "the {other_name} answers to {}. If the {name}'s credentials are right, the {name} has changed on that operation",
                        if answered(heard.without[1 - side]) {
                            "a caller without any"
                        } else {
                            "its own"
                        }
                    )
                };
                return (
                    CredentialOutcome::Rejected,
                    CredentialReason::UnauthorizedWhereAnswered,
                    format!(
                        "the {name} environment answers its credentials with 401 on {}, which {beside}{}",
                        check.operations[*operation].label,
                        if more.is_empty() {
                            String::new()
                        } else {
                            format!(". It also turned them away on {}", said(&more, true))
                        }
                    ),
                );
            }
            if refusals.len() >= 2 {
                return (
                    CredentialOutcome::Rejected,
                    CredentialReason::RefusedTwice,
                    format!(
                        "the {name} environment turns its credentials away on {}, as it turns away a caller that has none, and nothing it was asked accepted them",
                        said(&refusals, true)
                    ),
                );
            }
            // One refusal. It is a rejection only when it is a 401, which says of the
            // credentials themselves that they are not valid here, and when the run has
            // nothing else to ask them: it is the one read there is, or the description, or
            // the marks, single this operation out as the only one that needs credentials and
            // nothing has contradicted them. A single 403, and a single refusal found among
            // operations that answer anyone where nothing says which need credentials, decide
            // nothing: the caller may not be allowed there, or the operation may want
            // another credential, and the rest of the run can be compared.
            let said_to_be = check.trusted
                && refusals.iter().all(|operation| check.operations[*operation].rank < least_known)
                && (0..count).all(|operation| {
                    refusals.contains(&operation) || check.operations[operation].rank == least_known || check.open(operation)
                });
            let unauthorized = refusals.iter().all(|operation| {
                matches!(
                    check.heard[*operation].with[side].map(|answer| answer.kind),
                    Some(AnswerKind::Unauthorized)
                )
            });
            if refusals.len() == 1 && unauthorized && (count == 1 || said_to_be) {
                return (
                    CredentialOutcome::Rejected,
                    CredentialReason::RefusedOnTheOnlyOperation,
                    format!(
                        "the {name} environment turns its credentials away on {}, {}",
                        said(&refusals, true),
                        if count == 1 {
                            "the one read in the run that could be asked"
                        } else {
                            "the only operation the run says needs credentials"
                        }
                    ),
                );
            }
        }
        let other_accepted = check.accepted_on(1 - side);
        let open_here: Vec<usize> = check
            .readings(side, Reading::Open)
            .into_iter()
            .filter(|operation| Some(*operation) == other_accepted)
            .collect();
        let refused = check.readings(side, Reading::Refused);
        let moved = check.readings(side, Reading::Moved);
        let same = check.readings(side, Reading::Same);
        let unconfirmed = check.readings(side, Reading::Unconfirmed);
        let silent = check.readings(side, Reading::Silent);
        let unread = check.readings(side, Reading::Unread);
        let opened: Vec<usize> = (0..count).filter(|operation| check.open(*operation)).collect();
        let (reason, why) = if !open_here.is_empty() {
            (
                CredentialReason::AnswersAnyone,
                format!(
                    "the {name} environment answers {} without credentials, which the {other_name} refuses, so its answer with them shows nothing",
                    check.names(&open_here)
                ),
            )
        } else if !vouched.is_empty() {
            (
                CredentialReason::Unconfirmed,
                format!(
                    "the {name} environment answered {} with its credentials, and the six requests were used before it could be asked the same without them{}",
                    check.names(&vouched),
                    if refused.is_empty() {
                        String::new()
                    } else {
                        format!(" (it turned them away on {})", said(&refused, true))
                    }
                ),
            )
        } else if !refused.is_empty() {
            let set_aside: Vec<usize> = refused.iter().copied().filter(|operation| !refusals.contains(operation)).collect();
            (
                CredentialReason::RefusedNotDecisive,
                if !set_aside.is_empty() {
                    format!(
                        "the {name} environment turned its credentials away on {}, and so did the {other_name}, whose credentials are accepted elsewhere: those operations need something else, and no request was left to ask the {name} an operation that accepts credentials",
                        said(&set_aside, true)
                    )
                } else {
                    format!(
                        "the {name} environment turned its credentials away on {}. One refusal is not a rejection, because some operations need a different credential, and nothing else decided it{}",
                        said(&refused, true),
                        if !moved.is_empty() {
                            format!(": {} with the credentials, {} without", said(&moved, true), said(&moved, false))
                        } else if !unconfirmed.is_empty() {
                            format!(
                                ": {} answered, and no request was left to learn whether {} anyone",
                                check.names(&unconfirmed),
                                if unconfirmed.len() == 1 { "it answers" } else { "they answer" }
                            )
                        } else if check.next_for(side).is_none() {
                            String::new()
                        } else {
                            " within six requests".to_string()
                        }
                    )
                },
            )
        } else if !same.is_empty() {
            (
                CredentialReason::NoDifference,
                format!(
                    "the {name} environment answered {} the same with and without the credentials. That is what credentials it does not accept look like where callers are sent to a sign-in page or given an error under a success status, and also what an operation open to everyone looks like; the answers do not say which",
                    said(&same, true)
                ),
            )
        } else if !moved.is_empty() {
            let borrowed = moved.iter().any(|operation| check.heard[*operation].without[side].is_none());
            (
                CredentialReason::RecognisedNotAnswered,
                format!(
                    "the {name} environment answered {} with the credentials, where a caller without any gets {}{}: the credentials changed the refusal and opened nothing. That is a caller who is recognised and not allowed, or credentials the application does not know; the answers do not say which",
                    said(&moved, true),
                    said(&moved, false),
                    if borrowed { format!(" (as the {other_name} showed)") } else { String::new() }
                ),
            )
        } else if !unconfirmed.is_empty() {
            (
                CredentialReason::Unconfirmed,
                format!(
                    "the {name} environment answered {} with its credentials, and the six requests were used before it could be asked the same without them",
                    check.names(&unconfirmed)
                ),
            )
        } else if !silent.is_empty() || !unread.is_empty() {
            let quiet: Vec<usize> = silent.iter().chain(unread.iter()).copied().collect();
            (
                CredentialReason::NoAnswer,
                format!("the {name} environment gave nothing to go by on {}", said(&quiet, true)),
            )
        } else if !opened.is_empty() {
            (
                CredentialReason::OnlyOpenOperations,
                format!(
                    "{} {} a caller without credentials, so {} nothing about them, and no operation that refuses such a caller was reached within six requests",
                    check.names(&opened),
                    if opened.len() == 1 { "answers" } else { "answer" },
                    if opened.len() == 1 { "its answer proves" } else { "their answers prove" }
                ),
            )
        } else {
            let quiet: Vec<usize> = (0..count).filter(|operation| check.passed_over[*operation]).collect();
            (
                CredentialReason::NoAnswer,
                if quiet.is_empty() {
                    format!("the {name} environment could not be asked anything within six requests")
                } else {
                    format!(
                        "{} gave nothing to go by when asked without credentials, so nothing was asked of the {name} environment with them",
                        said(&quiet, false)
                    )
                },
            )
        };
        (CredentialOutcome::NotEstablished, reason, why)
    };
    let (baseline, baseline_reason, baseline_why) = judge(0);
    let (candidate, candidate_reason, candidate_why) = judge(1);

    // ── In words ──
    let asked: Vec<String> = {
        let mut seen: Vec<String> = Vec::new();
        for operation in (0..count).filter(|operation| check.heard[*operation].with.iter().any(Option::is_some)) {
            let label = check.operations[operation].label.clone();
            if !seen.contains(&label) {
                seen.push(label);
            }
        }
        seen
    };
    let outcomes = [
        (baseline, baseline_reason, &baseline_why),
        (candidate, candidate_reason, &candidate_why),
    ];
    let rejected: Vec<&str> = (0..2)
        .filter(|side| outcomes[*side].0 == CredentialOutcome::Rejected)
        .map(|side| SIDES[side].1)
        .collect();
    let sentence = |text: &str| {
        let mut chars = text.chars();
        match chars.next() {
            Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
            None => String::new(),
        }
    };
    // The same thing found for both is said once.
    let same =
        !baseline_why.is_empty() && baseline_why.replace("baseline", "candidate") == candidate_why && !baseline_why.contains("candidate");
    let whys = if same {
        vec![baseline_why.clone(), "the candidate environment: the same".to_string()]
    } else {
        vec![baseline_why.clone(), candidate_why.clone()]
    };
    let whys: Vec<String> = whys.into_iter().filter(|why| !why.is_empty()).map(|why| sentence(&why)).collect();
    let message = if !rejected.is_empty() {
        // Refused for want of any credentials is said as that, not as credentials rejected.
        let lacking = (0..2)
            .filter(|side| outcomes[*side].0 == CredentialOutcome::Rejected)
            .all(|side| outcomes[side].1 == CredentialReason::NoneConfiguredAndRefused);
        let whom = if rejected.len() == 1 {
            format!("the {}", rejected[0])
        } else {
            "each environment".to_string()
        };
        let lead = match (rejected.as_slice(), lacking) {
            ([one], false) => format!("the {one} environment rejects the credentials"),
            (_, false) => "both environments reject the credentials".to_string(),
            ([one], true) => format!("the {one} environment asks for credentials and none are configured for it"),
            (_, true) => "both environments ask for credentials and none are configured".to_string(),
        };
        let advice = if lacking {
            format!("Set `auth` under `environments` for {whom}.")
        } else {
            format!("Check what is configured under `environments` for {whom} (`auth`, `headers`, `query` or credentials in the address); an API that issues a token per installation needs a different one for each.")
        };
        format!(
            "{lead} (asked: {}). {}. No scenario was run. {advice} To run anyway: `execution.preflight: false`.",
            asked.join(", "),
            whys.join(". "),
        )
    } else if baseline == CredentialOutcome::Accepted && candidate == CredentialOutcome::Accepted {
        format!(
            "both environments accepted the credentials on an operation that needs them (asked: {}). {}",
            asked.join(", "),
            whys.join(". ")
        )
    } else if none_configured {
        format!(
            "no credentials are configured, so there was nothing to check (asked: {}). Operations that need them will say so in their own results",
            asked.join(", ")
        )
    } else {
        let open: Vec<&str> = (0..2)
            .filter(|side| has[*side] && outcomes[*side].0 == CredentialOutcome::NotEstablished)
            .map(|side| SIDES[side].1)
            .collect();
        let advice = if outcomes.iter().any(|(_, reason, _)| {
            matches!(
                reason,
                CredentialReason::OnlyOpenOperations | CredentialReason::Unconfirmed | CredentialReason::RefusedNotDecisive
            )
        }) {
            " To have an operation that needs the credentials asked first, mark its request `credentials: true` (or declare `security` for it in the description)."
        } else {
            ""
        };
        format!(
            "whether the credentials work was not established{}. {}.{advice} Scenarios that are refused will say so in their own results",
            match open.as_slice() {
                [one] => format!(" for the {one} environment"),
                _ => String::new(),
            },
            whys.join(". ")
        )
    };
    Some(CredentialCheck {
        baseline,
        candidate,
        baseline_reason: Some(baseline_reason),
        candidate_reason: Some(candidate_reason),
        message,
        probes: check.probes,
        requests,
    })
}
