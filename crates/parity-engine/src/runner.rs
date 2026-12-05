//! Executes scenarios against both environments and classifies the result.
//!
//! Invariants this module exists to protect:
//!
//! * Each environment has its own variable context. A value extracted from the
//!   baseline is never used to build a candidate request, or vice versa.
//! * A behavioural difference, an infrastructure failure and an inconclusive
//!   comparison are three different outcomes and are never folded together.
//! * Mutating requests are only sent where that has been authorised.
//! * Nothing leaves this module un-redacted.

use crate::answer::{self, Answer, Asked};
use crate::config::{Auth, CompiledComparison, Config, Environment, NondeterminismCheck};
use crate::diff::{self, Correlation, Difference, DifferenceKind, Location, Observed, ObservedBody};
use crate::redact::Redactor;
use crate::report::*;
use crate::scenario::{Body, ExtractFrom, Scenario, Step};
use crate::template::{TemplateContext, TemplateError, Vars};
use crate::transport::{PreparedRequest, RawResponse, Side, Transport, TransportError};
use base64::Engine as _;
use futures::StreamExt;
use indexmap::IndexMap;
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

/// What a changed scenario says, last, when it was not replayed against the baseline because
/// it makes mutating requests (`NoiseCheck::NotRunMutating`). A run has many of these: what
/// prints a run may say it once, with their number, and leave it out under each.
pub const NOT_REPLAYED: &str =
    "Not checked for nondeterminism: the scenario makes mutating requests (set `execution.replay_mutating` to check it).";

const PATH_VALUE: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'.').remove(b'_').remove(b'~');
const TEARDOWN_GRACE: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Default)]
pub struct RunOptions {
    /// Plan only: list what would run, send nothing.
    pub dry_run: bool,
    /// Explicit authorisation (e.g. `--allow-mutations`) for both environments.
    pub allow_mutations: bool,
    /// Pin the per-run nonce to reproduce a previous run exactly.
    pub nonce: Option<String>,
    pub git: Option<GitInfo>,
}

#[derive(Debug, Clone)]
pub enum Event {
    Started {
        total: usize,
    },
    ScenarioFinished {
        index: usize,
        completed: usize,
        total: usize,
        outcome: Outcome,
        name: String,
        differences: usize,
    },
}

struct Ctx<'a, T: Transport> {
    config: &'a Config,
    transport: &'a T,
    redactor: Redactor,
    rules: CompiledComparison,
    options: &'a RunOptions,
    cancel: &'a CancellationToken,
    nonce: String,
    now: String,
    requests: AtomicUsize,
    /// Per environment: the check made before the run showed it accepting its credentials
    /// (answered with them, refused without). A refusal from it afterwards is not put down
    /// to its credentials.
    accepts_credentials: [bool; 2],
    /// What the scenarios were answered with, for what can only be said of a run as a whole.
    seen: std::sync::Mutex<Seen>,
    /// Whether each environment has answered anything at all, for the whole run.
    reach: &'a Reach,
}

/// How many requests in a row an environment may leave without an answer before the run asks
/// whether it is there at all.
const SILENT_REQUESTS: usize = 3;

/// How long the run waits before it asks an environment that refuses or drops its requests for
/// its own address: a server that was still starting gets that long to start.
const BEFORE_ASKING: Duration = Duration::from_millis(500);

/// What a request that was not sent, because its environment is no longer asked, is recorded
/// as having failed with.
const NOT_SENT: &str = "not sent: the environment is no longer asked";

/// Whether each environment is there: baseline first.
///
/// An environment that leaves [`SILENT_REQUESTS`] requests in a row without an answer, while
/// no other request to it is on its way, is asked for its own address, once, and no request is
/// sent to it until that is settled. Any response at all, to that or to anything else and
/// whatever its status, shows that it is there: the run goes on, and each request it left
/// unanswered is an environment error in the scenario that sent it. Only when its own address
/// gets no answer either is it not asked again: the scenarios that remain would each wait for
/// the same nothing.
///
/// An environment that has answered before is asked only after requests that timed out: one
/// that refuses connections fails at once, costs nothing to keep asking, and may be back for
/// the next scenario.
struct Reach {
    sides: [SideReach; 2],
}

struct SideReach {
    state: std::sync::Mutex<SideState>,
    /// True while it is asked for its own address: a request that would be sent waits.
    asking: tokio::sync::watch::Sender<bool>,
}

#[derive(Default)]
struct SideState {
    /// Responses that arrived, of any status.
    answers: usize,
    /// Requests that got none: refused, timed out, no such host, no handshake, a connection
    /// that was closed.
    unanswered: usize,
    /// How many of them in a row, since the last answer, and how many of those timed out.
    streak: usize,
    streak_timeouts: usize,
    /// Requests sent and not yet settled.
    in_flight: usize,
    /// How the last unanswered request failed.
    cause: Option<TransportError>,
    asking: bool,
    /// No further request is sent to it.
    stopped: bool,
}

impl Default for Reach {
    fn default() -> Self {
        let side = || SideReach {
            state: Default::default(),
            asking: tokio::sync::watch::channel(false).0,
        };
        Reach { sides: [side(), side()] }
    }
}

/// Whether a request got an answer, got none, or says nothing about its environment.
fn answered<R>(result: &Result<R, TransportError>) -> Option<bool> {
    match result {
        Ok(_) => Some(true),
        // A response that is too large is a response.
        Err(error) if error.kind == TransportErrorKind::TooLarge => Some(true),
        Err(error)
            if matches!(
                error.kind,
                TransportErrorKind::Connect
                    | TransportErrorKind::Timeout
                    | TransportErrorKind::Dns
                    | TransportErrorKind::Tls
                    | TransportErrorKind::Protocol
            ) =>
        {
            Some(false)
        }
        // Cancelled, or never sent.
        Err(_) => None,
    }
}

impl Reach {
    fn index(side: Side) -> usize {
        match side {
            Side::Baseline => 0,
            Side::Candidate => 1,
        }
    }

    fn state(&self, side: usize) -> std::sync::MutexGuard<'_, SideState> {
        self.sides[side].state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Before a request is sent. An environment that is no longer asked is not sent it, and
    /// the request fails with what says so. While the environment is asked for its own
    /// address the request waits for the answer.
    async fn enter(&self, side: Side) -> Result<(), TransportError> {
        let index = Self::index(side);
        let mut asking = self.sides[index].asking.subscribe();
        loop {
            {
                let mut state = self.state(index);
                if state.stopped {
                    let kind = state.cause.as_ref().map_or(TransportErrorKind::Connect, |cause| cause.kind);
                    return Err(TransportError::new(kind, NOT_SENT));
                }
                if !state.asking {
                    state.in_flight += 1;
                    return Ok(());
                }
            }
            // The sender lives as long as this does.
            let _ = asking.wait_for(|asking| !*asking).await;
        }
    }

    /// A request that [`Reach::enter`] let through is over. True when the environment has to
    /// be asked for its own address: the caller does that, and nothing is sent until it has.
    fn record<R>(&self, side: Side, result: &Result<R, TransportError>) -> bool {
        let index = Self::index(side);
        let mut state = self.state(index);
        state.in_flight = state.in_flight.saturating_sub(1);
        match (answered(result), result) {
            (Some(true), _) => {
                state.answers += 1;
                state.streak = 0;
                state.streak_timeouts = 0;
                return false;
            }
            (Some(false), Err(error)) => {
                state.cause = Some(error.clone());
                state.unanswered += 1;
                state.streak += 1;
                state.streak_timeouts += usize::from(error.kind == TransportErrorKind::Timeout);
            }
            _ => return false,
        }
        let in_doubt = !state.stopped
            && !state.asking
            && state.in_flight == 0
            && state.streak >= SILENT_REQUESTS
            && (state.answers == 0 || state.streak_timeouts == state.streak);
        if in_doubt {
            state.asking = true;
            self.sides[index].asking.send_replace(true);
        }
        in_doubt
    }

    /// An environment that has answered nothing and left a request without an answer is to be
    /// asked for its own address whatever the number of its requests: true when the caller
    /// has to do that.
    fn doubt(&self, side: Side) -> bool {
        let index = Self::index(side);
        let mut state = self.state(index);
        let in_doubt = !state.stopped && !state.asking && state.in_flight == 0 && state.answers == 0 && state.unanswered > 0;
        if in_doubt {
            state.asking = true;
            self.sides[index].asking.send_replace(true);
        }
        in_doubt
    }

    /// What its own address answered.
    fn settle<R>(&self, side: Side, result: &Result<R, TransportError>) {
        let index = Self::index(side);
        let mut state = self.state(index);
        state.asking = false;
        match (answered(result), result) {
            (Some(true), _) => {
                state.answers += 1;
                state.streak = 0;
                state.streak_timeouts = 0;
            }
            (Some(false), Err(error)) => {
                // What the scenarios' requests failed with is what is said; this one failed
                // with the same or it would have been an answer.
                state.cause.get_or_insert_with(|| error.clone());
                state.unanswered += 1;
                state.stopped = true;
            }
            // Cancelled: nothing was learned, and the run is ending.
            _ => {}
        }
        self.sides[index].asking.send_replace(false);
    }

    /// An environment is no longer asked.
    fn stopped(&self) -> bool {
        (0..2).any(|side| self.state(side).stopped)
    }

    /// An environment is no longer asked and never answered: nothing of the run was compared.
    fn absent(&self) -> bool {
        (0..2).any(|side| {
            let state = self.state(side);
            state.stopped && state.answers == 0
        })
    }

    /// It answered, and is no longer asked: how its requests failed, and how many in a row.
    fn went_away(&self, side: usize) -> Option<(TransportError, usize)> {
        let state = self.state(side);
        (state.stopped && state.answers > 0)
            .then(|| state.cause.clone().map(|cause| (cause, state.streak)))
            .flatten()
    }

    /// It is no longer asked, or it has left a request without an answer and has answered none.
    fn silent(&self, side: usize) -> Option<TransportError> {
        let state = self.state(side);
        (state.stopped || (state.answers == 0 && state.unanswered > 0))
            .then(|| state.cause.clone())
            .flatten()
    }

    /// Nothing was sent to it yet.
    fn unasked(&self, side: usize) -> bool {
        let state = self.state(side);
        state.answers == 0 && state.unanswered == 0
    }
}

/// An environment in doubt is asked for its own address, once, with no credentials: any
/// response is an answer. Requests to it wait until this is settled.
async fn ask_its_own_address<T: Transport>(ctx: &Ctx<'_, T>, side: Side) {
    let env = match side {
        Side::Baseline => &ctx.config.environments.baseline,
        Side::Candidate => &ctx.config.environments.candidate,
    };
    let request = PreparedRequest {
        method: "GET".to_string(),
        url: split_credentials(&env.url).0,
        headers: Vec::new(),
        body: None,
    };
    // A request that timed out has waited already. One that was refused or dropped came back
    // at once, as it does from a server that is still starting.
    let waited = ctx
        .reach
        .silent(Reach::index(side))
        .is_some_and(|cause| cause.kind == TransportErrorKind::Timeout);
    let result = tokio::select! {
        result = async {
            if !waited {
                tokio::time::sleep(BEFORE_ASKING).await;
            }
            ctx.requests.fetch_add(1, Ordering::SeqCst);
            ctx.transport.send(side, &request).await
        } => result,
        _ = ctx.cancel.cancelled() => Err(TransportError::new(TransportErrorKind::Cancelled, "cancelled")),
    };
    if let Ok(raw) = &result {
        ctx.redactor.learn_response(&raw.headers, &raw.body);
    }
    ctx.reach.settle(side, &result);
}

/// What a run that stopped because an environment is not there says, once, in place of what
/// each scenario would have said: which environment, at which address, and how it failed.
fn did_not_answer<T: Transport>(ctx: &Ctx<'_, T>) -> Option<(ReasonCode, String)> {
    use crate::render::DID_NOT_ANSWER;
    let environments = &ctx.config.environments;
    let silent = [ctx.reach.silent(0), ctx.reach.silent(1)];
    let shown = |env: &Environment, name: &str| format!("{} ({name})", display_url(&ctx.redactor, &env.url));
    let cause = |error: &TransportError| ctx.redactor.text(&error.message);
    // A refused connection is a server that is not running. No answer in time is that, a
    // wrong address, or an API that needs longer. Anything else points at the address.
    let question = |errors: &[&TransportError]| {
        let all = |kind: TransportErrorKind| errors.iter().all(|error| error.kind == kind);
        let any = |kind: TransportErrorKind| errors.iter().any(|error| error.kind == kind);
        match (errors.len() > 1, all(TransportErrorKind::Connect), any(TransportErrorKind::Timeout)) {
            (false, true, _) => "Is it running?",
            (true, true, _) => "Are they running?",
            (false, _, true) => "Is it running at this address, or does it need longer (--timeout-ms)?",
            (true, _, true) => "Are they running at these addresses, or do they need longer (--timeout-ms)?",
            (false, ..) => "Is this its address?",
            (true, ..) => "Are these their addresses?",
        }
    };
    Some(match &silent {
        [Some(b), Some(c)] => {
            let question = question(&[b, c]);
            let (baseline, candidate) = (
                shown(&environments.baseline, "baseline"),
                shown(&environments.candidate, "candidate"),
            );
            (
                silence_code(&[b, c], ReasonCode::BothUnreachable),
                if cause(b) == cause(c) {
                    format!("{baseline} and {candidate}{DID_NOT_ANSWER}{}. {question}", cause(b))
                } else {
                    format!(
                        "{baseline}{DID_NOT_ANSWER}{}; {candidate}{DID_NOT_ANSWER}{}. {question}",
                        cause(b),
                        cause(c)
                    )
                },
            )
        }
        [one, other] => {
            let (code, env, name, error) = match (one, other) {
                (Some(error), _) => (ReasonCode::BaselineUnreachable, &environments.baseline, "baseline", error),
                (_, Some(error)) => (ReasonCode::CandidateUnreachable, &environments.candidate, "candidate", error),
                _ => return None,
            };
            (
                silence_code(&[error], code),
                format!("{}{DID_NOT_ANSWER}{}. {}", shown(env, name), cause(error), question(&[error])),
            )
        }
    })
}

/// The reason code of scenarios that met an environment which gave no answer: `timeout` where
/// every request that failed did so by taking too long, as for a single scenario, and else
/// which of the two could not be reached.
fn silence_code(causes: &[&TransportError], unreachable: ReasonCode) -> ReasonCode {
    if causes.iter().all(|cause| cause.kind == TransportErrorKind::Timeout) {
        ReasonCode::Timeout
    } else {
        unreachable
    }
}

/// What a scenario that was not sent says where an environment answered and then stopped:
/// which one, how its requests failed, and that its own address gave no answer either.
fn stopped_answering<T: Transport>(ctx: &Ctx<'_, T>) -> Option<(ReasonCode, String)> {
    let environments = &ctx.config.environments;
    let gone = [ctx.reach.went_away(0), ctx.reach.went_away(1)];
    let said = |env: &Environment, name: &str, (cause, streak): &(TransportError, usize)| {
        format!(
            "{} ({name}) stopped answering ({}: {streak} requests in a row, then its own address)",
            display_url(&ctx.redactor, &env.url),
            ctx.redactor.text(&cause.message)
        )
    };
    let (unreachable, who, causes): (ReasonCode, String, Vec<&TransportError>) = match &gone {
        [Some(b), Some(c)] => (
            ReasonCode::BothUnreachable,
            format!(
                "{} and {}",
                said(&environments.baseline, "baseline", b),
                said(&environments.candidate, "candidate", c)
            ),
            vec![&b.0, &c.0],
        ),
        [Some(b), None] => (
            ReasonCode::BaselineUnreachable,
            said(&environments.baseline, "baseline", b),
            vec![&b.0],
        ),
        [None, Some(c)] => (
            ReasonCode::CandidateUnreachable,
            said(&environments.candidate, "candidate", c),
            vec![&c.0],
        ),
        [None, None] => return None,
    };
    Some((silence_code(&causes, unreachable), format!("Not sent: {who}.")))
}

/// One environment is not there, and nothing was sent to the other yet (the check of the
/// credentials asks the baseline first): it is asked for its own address, once, so that a run
/// with neither server started names both. Any response is an answer.
async fn ask_the_other<T: Transport>(ctx: &Ctx<'_, T>) {
    if !ctx.reach.stopped() {
        return;
    }
    for (index, side, env) in [
        (0, Side::Baseline, &ctx.config.environments.baseline),
        (1, Side::Candidate, &ctx.config.environments.candidate),
    ] {
        if ctx.reach.unasked(index) {
            let request = PreparedRequest {
                method: "GET".to_string(),
                url: split_credentials(&env.url).0,
                headers: Vec::new(),
                body: None,
            };
            let _ = send(ctx, side, &request, false).await;
            // One request without an answer: it is asked once more before it is called absent
            // like the other.
            if ctx.reach.doubt(side) {
                ask_its_own_address(ctx, side).await;
            }
        }
    }
}

/// The answers of a run, across its scenarios.
#[derive(Default)]
struct Seen {
    /// Per environment, baseline first.
    sides: [SideSeen; 2],
    /// One entry per scenario that did not reach its operation.
    not_reached: Vec<Unreached>,
    /// The approved rules whose operation was compared and answered, by either environment,
    /// with something at the rule's location: rules the run had occasion to consult, whether
    /// or not the two values differed.
    rules_met: std::collections::BTreeSet<String>,
}

/// What a scenario that did not reach its operation was answered with.
#[derive(Debug, Clone, Copy)]
struct Unreached {
    /// What answered instead of the operation.
    kind: Answer,
    /// The source of the step promises JSON for the answer (a description, a recording).
    promised: bool,
    /// Both environments gave such an answer. Otherwise one did, and the two compared equal
    /// all the same: the step's own `compare` rules leave out what differs, or only the other
    /// environment's headers ask for a page.
    both: bool,
    /// Both gave one, and the two are not the same content.
    differ: bool,
}

/// What one environment answered the scenarios' requests with: every answer it gave to a
/// request of a scenario, whatever became of the step afterwards. A step that ends early
/// (the other environment refused it or did not answer, a status that says nothing about
/// behaviour, a request made to clean up) was answered all the same, and what is said of
/// "every request" counts it.
#[derive(Default)]
struct SideSeen {
    answers: usize,
    /// Method and path of every request answered, the query left out.
    addresses: std::collections::BTreeSet<String>,
    /// The status of every answer.
    statuses: std::collections::BTreeSet<u16>,
    /// Status, media type and content of every answer that could have content: every answer
    /// but those to `HEAD`, which have none whatever the server would have sent. For a
    /// redirect, where it leads as well.
    responses: std::collections::BTreeSet<(u16, String, String)>,
    /// The addresses of requests meant to work that were given their operation's own answer
    /// (content as promised, or none where none is).
    answered: std::collections::BTreeSet<String>,
    /// The first answer that could have content, or failing that the first: to describe the
    /// one response by, when there was one. Status, media type as it was sent, length.
    first: Option<(u16, String, usize, bool)>,
    /// How many answers were of each kind a server gives a request it has no operation for
    /// (`answer::unserved`), whether or not something names that answer.
    unserved: std::collections::BTreeMap<answer::Unserved, usize>,
    /// Of those, the addresses of the ones nothing names as the operation's own answer, given
    /// to a request of a scenario's own steps (not one made to clean up after it).
    unnamed: std::collections::BTreeSet<String>,
    /// Of those again, the ones held against the environment: the request was meant to work.
    held: std::collections::BTreeSet<String>,
}

pub fn now_rfc3339() -> String {
    time::OffsetDateTime::now_utc()
        .replace_nanosecond(0)
        .ok()
        .and_then(|t| t.format(&time::format_description::well_known::Rfc3339).ok())
        .unwrap_or_else(|| "1970-01-01T00:00:00Z".to_string())
}

fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    if getrandom::fill(&mut buf).is_err() {
        // Extremely unlikely; fall back to time-derived entropy rather than failing the run.
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let digest = Sha256::digest(nanos.to_le_bytes());
        buf.copy_from_slice(&digest[..bytes.min(32)]);
    }
    hex::encode(buf)
}

/// sha256 over the settings that decide what is compared and how.
pub fn config_fingerprint(config: &Config) -> String {
    // Everything that decides which scenarios exist and what counts as a difference: the
    // sources with their filters and scoped rules, the global rules, generation and state.
    let mut doc = serde_json::json!({
        "version": config.version,
        "comparison": config.comparison,
        "identity": config.identity,
        "rules": config.approved,
        "generation": config.generation,
        "sources": format!("{:?}", config.sources),
        "state": config.state,
        "replay_mutating": config.execution.replay_mutating,
    });
    // What is redacted decides which values may fill an address, and so which requests are
    // sent. A project that configures none has the fingerprint it always had.
    let redaction = format!("{:?}", config.redaction);
    if redaction != format!("{:?}", crate::config::Redaction::default()) {
        doc["redaction"] = serde_json::Value::String(redaction);
    }
    format!("sha256:{}", hex::encode(Sha256::digest(doc.to_string().as_bytes())))
}

/// Runs every scenario and returns the finished, redacted report.
pub async fn run<T: Transport>(
    config: &Config,
    scenarios: &[Scenario],
    transport: &T,
    options: &RunOptions,
    cancel: &CancellationToken,
    on_event: &(dyn Fn(Event) + Sync),
) -> Result<Report, crate::config::ConfigError> {
    let started = Instant::now();
    let started_at = now_rfc3339();
    // Every comparison rule compiled during the run knows the two environments' own addresses.
    let config = &{
        let mut with_addresses = config.clone();
        with_addresses.comparison.addresses = Some((config.environments.baseline.url.clone(), config.environments.candidate.url.clone()));
        // An approved natural key is a declared one.
        for rule in config.approved.iter().filter(|r| r.kind == crate::rules::RuleKind::NaturalKey) {
            if !with_addresses
                .identity
                .resources
                .iter()
                .any(|r| r.request == rule.operation && r.key == rule.key)
            {
                with_addresses.identity.resources.push(crate::identity::ResourceRule {
                    name: rule.resource.clone().unwrap_or_else(|| rule.operation.clone()),
                    request: rule.operation.clone(),
                    items: None,
                    id: None,
                    key: rule.key.clone(),
                });
            }
        }
        with_addresses
    };
    let nonce = options.nonce.clone().unwrap_or_else(|| random_hex(4));
    // One redactor for the whole run: what it learns to be sensitive while the environments
    // are prepared and identity is established is removed from the report like the rest.
    let redactor = Redactor::for_config(config)?;
    // What a person wrote under a credential's name is a secret whether or not the request is
    // ever sent (a dry run writes what it would have sent).
    for scenario in scenarios.iter().filter(|scenario| written_by_a_person(scenario)) {
        for (_, step) in phases(scenario) {
            redactor.learn_written(&step.request);
        }
    }
    // Preparation runs under the rules as written. What it learns about identity is then part
    // of the rules everything else is compared under.
    let reach = Reach::default();
    let preparing = Ctx {
        config,
        transport,
        redactor: redactor.clone(),
        rules: config.comparison.compile()?,
        options,
        cancel,
        nonce: nonce.clone(),
        now: started_at.clone(),
        requests: AtomicUsize::new(0),
        accepts_credentials: [false; 2],
        seen: Default::default(),
        reach: &reach,
    };

    let deadline = config.execution.max_duration_s.map(|s| {
        let cancel = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(s)).await;
            cancel.cancel();
        })
    });

    let total = scenarios.len();
    let state = if options.dry_run {
        None
    } else {
        prepare_state(&preparing, scenarios.iter().any(|s| s.is_mutating())).await?
    };
    // Preparation that failed because an environment gave its first request no answer is an
    // environment that is not there, and is said as that: nothing was prepared, so there is
    // nothing to say about the state.
    let state = match state {
        Some(state) if state.status == StateStatus::Failed => {
            // Each is asked for its own address before it is taken for absent: one that
            // answers that is there, and what failed is its preparation.
            for side in [Side::Baseline, Side::Candidate] {
                if reach.doubt(side) {
                    ask_its_own_address(&preparing, side).await;
                }
            }
            (!reach.stopped()).then_some(state)
        }
        state => state,
    };
    let prepared = !matches!(state.as_ref().map(|s| s.status), Some(StateStatus::Differs | StateStatus::Failed));
    let credentials = if options.dry_run || !prepared || !config.execution.preflight || reach.stopped() {
        None
    } else {
        check_credentials(&preparing, scenarios).await
    };
    ask_the_other(&preparing).await;
    // Where nothing answered, nothing was established about credentials, and the cause is
    // not the credentials.
    let credentials = credentials.filter(|_| !reach.stopped());
    // The check stops the run only when an environment rejected the credentials.
    let preflight = credentials.as_ref().and_then(|check| {
        use crate::report::CredentialOutcome::Rejected;
        let rejected: Vec<String> = [("baseline", check.baseline), ("candidate", check.candidate)]
            .into_iter()
            .filter(|(_, outcome)| *outcome == Rejected)
            .map(|(name, _)| name.to_string())
            .collect();
        (!rejected.is_empty()).then(|| crate::report::Preflight {
            rejected,
            message: check.message.clone(),
            probes: check.probes.clone(),
        })
    });
    let prepared = prepared && preflight.is_none();
    let identity = if options.dry_run || !prepared || reach.stopped() || config.identity.mode == crate::identity::IdentityMode::Off {
        None
    } else {
        Some(std::sync::Arc::new(discover_identity(&preparing, scenarios).await?))
    };
    // What was looked for while an environment gave no answer established nothing.
    let identity = identity.filter(|_| !reach.stopped());
    let config = &{
        let mut with_identity = config.clone();
        with_identity.comparison.identity = identity.clone().map(crate::config::SharedIdentity);
        with_identity
    };
    let ctx = Ctx {
        config,
        transport,
        redactor,
        rules: config.comparison.compile()?,
        options,
        cancel,
        nonce,
        now: started_at.clone(),
        requests: AtomicUsize::new(preparing.requests.load(Ordering::SeqCst)),
        accepts_credentials: credentials.as_ref().map_or([false; 2], |check| {
            use crate::report::CredentialOutcome::Accepted;
            [check.baseline == Accepted, check.candidate == Accepted]
        }),
        seen: Default::default(),
        reach: &reach,
    };
    let stopped: Option<(ReasonCode, String)> = state
        .as_ref()
        .and_then(|s| match s.status {
            StateStatus::Differs => Some((
                ReasonCode::StateDiffers,
                "Not run: the two environments did not start from the same state, so a difference could not be attributed to the candidate.".to_string(),
            )),
            StateStatus::Failed => Some((
                ReasonCode::StatePreparationFailed,
                "Not run: the environments could not be prepared.".to_string(),
            )),
            _ => None,
        })
        .or_else(|| preflight.as_ref().map(|p| (ReasonCode::PreflightRejected, format!("Not run: {}", p.message))));
    on_event(Event::Started { total });
    let completed = AtomicUsize::new(0);
    let mut results: Vec<Option<ScenarioResult>> = (0..total).map(|_| None).collect();
    let finish = |index: usize, result: &ScenarioResult| {
        let done = completed.fetch_add(1, Ordering::SeqCst) + 1;
        on_event(Event::ScenarioFinished {
            index,
            completed: done,
            total,
            outcome: result.outcome,
            name: result.name.clone(),
            differences: result.difference_count(),
        });
    };

    // Serial scenarios first, one at a time.
    if let Some((code, reason)) = &stopped {
        for (index, scenario) in scenarios.iter().enumerate() {
            let result = skeleton(scenario, Outcome::Skipped, *code, reason.to_string(), Vec::new());
            finish(index, &result);
            results[index] = Some(result);
        }
    }
    // A scenario that would be started after an environment stopped being asked is not
    // started: it is an environment error, and what it says is written once the run is over.
    let unasked = |scenario: &Scenario| skeleton(scenario, Outcome::Error, ReasonCode::BothUnreachable, String::new(), Vec::new());
    for (index, scenario) in scenarios.iter().enumerate().filter(|(_, s)| s.serial && stopped.is_none()) {
        let result = if reach.stopped() {
            unasked(scenario)
        } else {
            run_scenario(&ctx, scenario).await
        };
        finish(index, &result);
        results[index] = Some(result);
    }
    // Then two phases, so that no scenario observes another's writes. A request that lists a
    // collection while other scenarios add to it sees whatever happened to be there, and the
    // two environments need not interleave the same way: identical systems, different answers.
    //
    //   1. Scenarios that only read, together. Nothing is writing, so what they see is fixed.
    //   2. Scenarios that write, `execution.mutating_concurrency` at a time (one, by default).
    for (mutating, limit) in [(false, config.execution.concurrency), (true, config.execution.mutating_concurrency)] {
        let phase = scenarios
            .iter()
            .enumerate()
            .filter(|(_, s)| !s.serial && stopped.is_none() && s.is_mutating() == mutating);
        let mut stream = futures::stream::iter(phase)
            .map(|(index, scenario)| {
                let (ctx, unasked) = (&ctx, &unasked);
                async move {
                    if ctx.reach.stopped() {
                        (index, unasked(scenario))
                    } else {
                        (index, run_scenario(ctx, scenario).await)
                    }
                }
            })
            .buffer_unordered(limit.max(1));
        while let Some((index, result)) = stream.next().await {
            finish(index, &result);
            results[index] = Some(result);
        }
    }
    if let Some(handle) = deadline {
        handle.abort();
    }

    let mut scenarios: Vec<ScenarioResult> = results.into_iter().flatten().collect();
    let cancelled = cancel.is_cancelled();
    // An environment that was never there: every scenario that met it, and every scenario that
    // was not started because of it, says the same one thing.
    if reach.absent() {
        ask_the_other(&ctx).await;
        if let Some((code, said)) = did_not_answer(&ctx) {
            for scenario in scenarios.iter_mut().filter(|scenario| {
                scenario.outcome == Outcome::Error
                    && matches!(
                        scenario.reason_code,
                        Some(
                            ReasonCode::BaselineUnreachable
                                | ReasonCode::CandidateUnreachable
                                | ReasonCode::BothUnreachable
                                | ReasonCode::Timeout
                        )
                    )
            }) {
                scenario.reason_code = Some(code);
                scenario.reason = Some(said.clone());
            }
        }
    } else if let Some((code, said)) = stopped_answering(&ctx) {
        // An environment that answered and then stopped: what was compared stays, a scenario
        // whose request got no answer says so itself, and the scenarios that were not sent
        // (not started, or stopped at a request that was not sent) say why, in one sentence.
        let not_sent = |exchange: &Option<Exchange>| {
            exchange
                .as_ref()
                .and_then(|exchange| exchange.error.as_ref())
                .is_some_and(|error| error.message == NOT_SENT)
        };
        for scenario in scenarios.iter_mut().filter(|scenario| scenario.outcome == Outcome::Error) {
            let unsent = scenario.reason.as_deref() == Some("")
                || scenario
                    .steps
                    .iter()
                    .any(|step| not_sent(&step.baseline) || not_sent(&step.candidate));
            if unsent {
                scenario.reason_code = Some(code);
                scenario.reason = Some(said.clone());
            }
        }
    }
    let seen = std::mem::take(&mut *ctx.seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner()));
    // One environment under both names: every answer was compared with another answer from
    // the same place. Whatever the two showed, it says nothing about a candidate.
    let same = !options.dry_run && same_environment(&config.environments.baseline, &config.environments.candidate);
    if same {
        for scenario in scenarios
            .iter_mut()
            .filter(|scenario| matches!(scenario.outcome, Outcome::Unchanged | Outcome::Changed))
        {
            scenario.outcome = Outcome::Inconclusive;
            scenario.reason_code = Some(ReasonCode::SameEnvironment);
            scenario.reason = Some(
                "Baseline and candidate are one environment, so this answer was compared with another answer from the same place. Whether the two are equal or not, that says nothing about a candidate."
                    .to_string(),
            );
            scenario.matched = None;
            scenario.on_named_status = false;
            scenario.equivalence = None;
        }
    }
    let (mut suggestions, applied_rules) = propose_rules(config, &mut scenarios, identity.as_deref());
    // The boundary everything written goes through, as it stands now that nothing more will
    // be learned. It knows the names given to pairs of resources, all of them and not only
    // the ones a report lists.
    let boundary = ctx
        .redactor
        .boundary(identity.as_deref().into_iter().flat_map(|map| map.labels()))
        .map_err(|e| crate::config::ConfigError::new(e.to_string()))?;
    // A rule is matched on its operation and its path exactly as they are written. One that
    // holds something the boundary removes can be neither written as it is nor written
    // without it, so it is not proposed, and the difference it would settle stays as reported.
    let unwritable: Vec<String> = suggestions
        .iter()
        .filter(|s| {
            [&s.rule.operation, &s.rule.path]
                .into_iter()
                .chain(&s.rule.key)
                .chain(&s.rule.resource)
                .any(|text| boundary.alters(text))
        })
        .map(|s| s.rule.id.clone())
        .collect();
    if !unwritable.is_empty() {
        suggestions.retain(|s| !unwritable.contains(&s.rule.id));
        for scenario in scenarios.iter_mut() {
            let mut without = 0;
            for difference in scenario.steps.iter_mut().flat_map(|s| &mut s.differences) {
                if difference.proposal.as_ref().is_some_and(|id| unwritable.contains(id)) {
                    difference.proposal = None;
                    without += 1;
                }
            }
            // The scenario was told that a rule is proposed for each of its differences
            // before it was known that one cannot be. What it says is put right.
            if without > 0 {
                if let Some(reason) = scenario.reason.as_mut().filter(|reason| reason.ends_with(RULE_FOR_EACH)) {
                    let others = scenario
                        .steps
                        .iter()
                        .flat_map(|s| &s.differences)
                        .any(|difference| difference.proposal.is_some());
                    reason.truncate(reason.len() - RULE_FOR_EACH.len());
                    reason.push_str(&if others {
                        format!(
                            "A rule is proposed for some of them (`parity rules`), and for {without} none can be: {NO_RULE_CAN_BE_WRITTEN}"
                        )
                    } else {
                        format!("No rule is proposed: {NO_RULE_CAN_BE_WRITTEN}")
                    });
                }
            }
        }
    }
    // Where an environment never answered, nothing was established about its credentials, and
    // what there is to say is not about credentials.
    let credentials = credentials.filter(|_| !reach.absent());
    // Nor is there anything to say about the state the scenarios would have started from.
    let state = state.filter(|_| !reach.absent());
    // The verdict is decided from what became of the scenarios, and from nothing else: what a
    // look across the answers of the run shows (`seen`) is said, and never decides.
    let summary = Summary::from_scenarios(&scenarios, ctx.requests.load(Ordering::SeqCst));
    let policy = PolicyResult::evaluate(&config.policy, &summary, state.as_ref(), cancelled, options.dry_run);
    let mut policy = policy;
    // A match on a status alone that nobody asked for is said: it reads as a match and is not
    // counted as one. Where the step names that status, the status is what its author set out
    // to check; the scenario says what that shows, and there is nothing to warn about.
    let status_only = scenarios
        .iter()
        .filter(|scenario| scenario.matched == Some(Matched::StatusOnly) && !scenario.as_declared())
        .count();
    if status_only > 0 {
        policy.warnings.push(format!(
            "{status_only} {} matched on a status alone: nothing else of the answers was compared (a `HEAD` request, a request answered without content where nothing says it has none, a body the step's `compare` rules leave out, 304), so {} not counted as a successful match",
            if status_only == 1 { "scenario" } else { "scenarios" },
            if status_only == 1 { "it is" } else { "they are" }
        ));
    }
    if !unwritable.is_empty() {
        let count = unwritable.len();
        policy.warnings.push(format!(
            "{count} {} not proposed: {NO_RULE_CAN_BE_WRITTEN}",
            if count == 1 { "rule was" } else { "rules were" }
        ));
    }
    // One environment under both names: said first, and never a pass.
    if same {
        policy
            .violations
            .insert(0, same_environment_message(&ctx.redactor, &config.environments.baseline));
        if policy.exit_code == exit::PASS {
            policy.exit_code = exit::INCONCLUSIVE;
        }
        policy.verdict = crate::report::Verdict::Fail;
    }
    // An environment that gave no request of the run its operation's answer, beside one that
    // did: said before anything else the run warns about, and nothing more. The differences
    // are what was observed between the two, and stay as they compared.
    if let Some(said) = one_environment_serves_nothing(&seen, summary.changed) {
        policy.warnings.insert(0, said);
    }
    policy.warnings.extend(not_reached_warnings(&seen.not_reached, scenarios.len()));
    // Where to look, for a run in which nothing matched on a substantive success.
    if summary.substantive() == 0 {
        policy.warnings.extend(same_answer_from_both(&seen));
    }
    // A rule that decided nothing because the values it covers were equal in this run is
    // working as it should: only one whose operation or location the run never saw is said.
    for rule in applied_rules.iter().filter(|r| r.applied == 0 && !seen.rules_met.contains(&r.id)) {
        policy.warnings.push(format!(
            "approved rule {} ({} at `{}`{}) decided nothing in this run; the operation or the location it names may no longer exist (`parity rules remove {}`)",
            rule.id,
            rule.kind.as_str(),
            rule.operation,
            if rule.path.is_empty() { String::new() } else { format!(" {}", rule.path) },
            rule.id
        ));
    }
    if !suggestions.is_empty() {
        policy.warnings.push(format!(
            "{} proposed for differences that may not be behaviour; none was applied (`parity rules`)",
            if suggestions.len() == 1 {
                "1 rule is".to_string()
            } else {
                format!("{} rules are", suggestions.len())
            }
        ));
    }
    if let Some(check) = credentials.as_ref().filter(|_| preflight.is_none()) {
        // Not established, for an environment that has credentials: said, never passed over.
        // With none configured there is nothing to establish and nothing to warn about.
        use crate::report::{CredentialOutcome::NotEstablished, CredentialReason::NoneConfigured};
        let open = |outcome, reason| outcome == NotEstablished && reason != Some(NoneConfigured);
        if open(check.baseline, check.baseline_reason) || open(check.candidate, check.candidate_reason) {
            policy.warnings.push(check.message.clone());
        }
    }
    if let Some(preflight) = &preflight {
        policy.violations.push(preflight.message.clone());
        if policy.exit_code == exit::PASS || policy.exit_code == exit::INCONCLUSIVE {
            policy.exit_code = exit::ENVIRONMENT;
        }
        policy.verdict = crate::report::Verdict::Fail;
    }
    let report = Report {
        schema: REPORT_SCHEMA.to_string(),
        run: RunInfo {
            id: format!("run_{}", random_hex(12)),
            started_at,
            finished_at: now_rfc3339(),
            duration_ms: started.elapsed().as_millis() as u64,
            seed: config.generation.seed,
            nonce: ctx.nonce.clone(),
            tool: ToolInfo {
                name: "parity".to_string(),
                version: env!("CARGO_PKG_VERSION").to_string(),
                revision: None,
            },
            config_fingerprint: config_fingerprint(config),
            cancelled,
            dry_run: options.dry_run,
            baseline: EnvironmentInfo {
                name: "baseline".to_string(),
                url: display_url(&ctx.redactor, &config.environments.baseline.url),
                revision: config.environments.baseline.revision.clone(),
            },
            candidate: EnvironmentInfo {
                name: "candidate".to_string(),
                url: display_url(&ctx.redactor, &config.environments.candidate.url),
                revision: config.environments.candidate.revision.clone(),
            },
            git: options.git.clone().filter(|g| !g.is_empty()),
            shared: None,
        },
        summary,
        policy,
        comparison: config.comparison.clone(),
        identity: identity.as_ref().filter(|map| !map.is_empty() || map.requests > 0).map(|map| {
            let mut shown = map.report();
            shown.unresolved_scenarios = scenarios
                .iter()
                .filter(|s| s.reason_code == Some(ReasonCode::IdentityUnresolved))
                .count();
            // Identifiers are not secrets, but a variable named like one may hold one.
            for mapping in &mut shown.mappings {
                for value in [&mut mapping.baseline, &mut mapping.candidate] {
                    if let Value::String(text) = value {
                        *text = ctx.redactor.text(text);
                    }
                }
            }
            shown
        }),
        rules: applied_rules,
        suggestions,
        preflight,
        credentials,
        state,
        scenarios,
    };
    // The boundary. Whatever built a string of the report, no secret the run knows or learned
    // is in what is returned; and if that cannot be established, nothing is returned.
    boundary.seal(&report).map_err(|e| crate::config::ConfigError::new(e.to_string()))
}

/// Whether the two names stand for one environment: the same address, reached with the same
/// headers, query parameters, credentials and variables. Two environments at one address
/// that differ in any of those (a header that selects the version, another tenant's
/// credentials) are two environments.
pub fn same_environment(baseline: &Environment, candidate: &Environment) -> bool {
    let address = |raw: &str| match url::Url::parse(raw) {
        Ok(parsed) => format!(
            "{}://{}:{}{}?{}",
            parsed.scheme(),
            parsed.host_str().unwrap_or_default().to_ascii_lowercase(),
            parsed.port_or_known_default().unwrap_or_default(),
            parsed.path().trim_end_matches('/'),
            parsed.query().unwrap_or_default()
        ),
        Err(_) => raw.trim_end_matches('/').to_string(),
    };
    let credentials = |env: &Environment| {
        let (_, in_url) = split_credentials(&env.url);
        format!("{:?} {:?}", env.auth, in_url)
    };
    address(&split_credentials(&baseline.url).0) == address(&split_credentials(&candidate.url).0)
        && baseline.headers == candidate.headers
        && baseline.query == candidate.query
        && baseline.variables == candidate.variables
        && credentials(baseline) == credentials(candidate)
}

fn same_environment_message(redactor: &Redactor, environment: &Environment) -> String {
    format!(
        "baseline and candidate are one environment: the same address ({}) with the same headers, query parameters, credentials and variables. Every answer was compared with another answer from the same place, so nothing was compared between two environments. Point `environments.candidate.url` (or `--candidate`) at the version to check",
        display_url(redactor, &environment.url)
    )
}

/// What a look across the run says of one environment at a wrong address.
///
/// **What is seen.** One environment gave no request of the run its operation's answer. Every
/// one of its answers was of a kind a server gives a request it has no operation for ("not
/// found", a method it does not take, a redirect, a web page); at least two of them, to two
/// addresses, went to requests meant to work, with nothing naming that answer; and the other
/// environment gave at least two such requests their operation's answer, and told its
/// requests apart. Then that environment is not answering as the API: its URL or base path is
/// wrong, or it serves none of what the run asks for (it lost its routes, or holds none of the
/// resources the requests name). Which of these cannot be told from the answers.
///
/// Every answer the environment gave to a request of a scenario is counted, whatever became of
/// the step: one that the other environment refused or did not answer, one that ended on a
/// status that says nothing about behaviour, one made to clean up. An environment that
/// answered any of them otherwise (it refused one, it accepted a deletion) told requests
/// apart, and nothing is said of it.
///
/// An answer that something names is the operation's own, whatever its kind: a page the
/// request asks for or the description names, a "not found" the step expects. It is never
/// held against the environment (two copies of a site whose pages are asked for are two
/// copies of a site), and it does not show that the environment serves the API either. The
/// same goes for a "not found" given to a request that was built to be refused.
///
/// **What it changes: nothing.** One environment answering a request and the other answering
/// "not found" is a difference between the two, whatever its cause, and it is reported as it
/// compared: as a change. A candidate that lost every route the run asks for and a candidate
/// at a mistyped address give the same answers, and the first is a regression that must be
/// reported as one. So no outcome and no exit code depends on this look. The run says, before
/// anything else it warns about, which environment answered every request alike, with what,
/// and what to check.
fn one_environment_serves_nothing(seen: &Seen, changed: usize) -> Option<String> {
    let names = ["baseline", "candidate"];
    let side = (0..2).find(|&side| {
        let (one, other) = (&seen.sides[side], &seen.sides[1 - side]);
        one.serves_nothing() && other.told_apart() && other.answered.len() >= 2
    })?;
    let (one, other) = (&seen.sides[side], names[1 - side]);
    let answer = one.described("")?;
    let name = names[side];
    let seen_first = format!(
        "the {name} environment answered all {} requests, to {} different addresses, with {answer}, while the {other} answered them differently",
        one.answers,
        one.addresses.len()
    );
    let check = format!("`environments.{name}.url` (and `base_path` on the source)");
    Some(match (one.one_response(), changed) {
        (true, 0) => format!("{seen_first}: its URL or base path looks wrong, or it serves none of what this run asks for. Check {check}"),
        (true, _) => format!(
            "{seen_first}: its URL or base path looks wrong, or it serves none of what this run asks for. The differences are reported as they compared. Check {check} before reading them as a change in behaviour"
        ),
        (false, 0) => format!("{seen_first}. Check {check}: this is also what a wrong address looks like"),
        (false, _) => format!(
            "{seen_first}. The differences are reported as they compared. If they are not the change under test, check {check}: this is also what a wrong address looks like"
        ),
    })
}

/// Both environments answered every request of the scenarios with "not found" or with a web
/// page, and at least two of those answers, to two addresses, are named by nothing. No
/// scenario is reclassified for it (each already says what it matched on, and such a run is
/// not a pass); the run says what to check. A page that is asked for and a "not found" the
/// step expects are not counted: two copies of a site whose pages are asked for are reaching
/// what they ask for.
fn same_answer_from_both(seen: &Seen) -> Option<String> {
    if !seen.sides.iter().all(SideSeen::nothing_but_not_found_or_a_page) {
        return None;
    }
    Some(format!(
        "both environments answered every request ({} requests to {} different addresses) with {}: the requests are probably not reaching the API. Check the environment URLs and `base_path` on the source",
        seen.sides[0].answers,
        seen.sides[0].addresses.len(),
        seen.sides[0].described(" in the baseline")?
    ))
}

/// What the run says about scenarios that were answered with something other than their
/// operation's answer: by both environments, or by one where the comparison left out what
/// would have told the two apart.
fn not_reached_warnings(not_reached: &[Unreached], total: usize) -> Vec<String> {
    let count = |wanted: &dyn Fn(&Unreached) -> bool| not_reached.iter().filter(|found| wanted(found)).count();
    let mut out = Vec::new();
    let pages = count(&|found| found.both && found.kind == Answer::Page && found.promised);
    if pages > 0 {
        let differing = count(&|found| found.both && found.kind == Answer::Page && found.promised && found.differ);
        out.push(format!(
            "{pages} of {total} scenarios were answered with a web page where the description or the recording says JSON, by both environments: those operations were not reached{}. The API is probably served under a different path than the requests were sent to",
            match differing {
                0 => String::new(),
                1 => " (in 1 of them the two pages are not identical)".to_string(),
                n => format!(" (in {n} of them the two pages are not identical)"),
            }
        ));
    }
    let pages = count(&|found| found.both && found.kind == Answer::Page && !found.promised);
    if pages > 0 {
        out.push(format!(
            "{pages} of {total} scenarios were answered with the same web page by both environments, where nothing says the request returns a page: those operations were not reached. Check the environment URLs; a request that is meant to return a page says so with its own `Accept` header, a description by naming `text/html`"
        ));
    }
    let empty = count(&|found| found.both && found.kind == Answer::Hollow);
    let other = count(&|found| found.both && found.kind == Answer::NotJson);
    if empty + other > 0 {
        out.push(format!(
            "{} of {total} scenarios were answered by both environments with a success status and {} where JSON is promised: those operations were not reached, and are not counted as successful",
            empty + other,
            match (empty > 0, other > 0) {
                (true, true) => "an empty body, or content that is not JSON,",
                (true, false) => "an empty body",
                _ => "content that is not JSON",
            }
        ));
    }
    let one_sided = count(&|found| !found.both);
    if one_sided > 0 {
        out.push(format!(
            "{one_sided} of {total} scenarios compared equal although one environment's answer was a web page, an empty body or content that is not JSON where an API answer is expected, and the other's was not (the step's `compare` rules leave out what differs, or only one environment's headers ask for a page). They are not counted as successful"
        ));
    }
    out
}

/// An environment URL for display: credentials stripped, no trailing slash the user did not write.
pub fn display_url(redactor: &Redactor, raw: &str) -> String {
    let shown = redactor.url(raw);
    if raw.ends_with('/') {
        shown
    } else {
        shown.trim_end_matches('/').to_string()
    }
}

// ───────────────────────────── credentials, before anything else ─────────────────────────────

mod credentials;
use credentials::check_credentials;

// ───────────────────────────── rules: what is in force, and what is proposed ─────────────────────────────

/// How the reason of a scenario that needs a rule ends, while a rule is proposed for each of
/// its differences.
const RULE_FOR_EACH: &str = "A rule is proposed for each: `parity rules`.";
/// And why one is not, when the rule itself is the obstacle.
const NO_RULE_CAN_BE_WRITTEN: &str = "the operation or the location the rule would name is written with a value this run withholds (a secret of the configuration, a value read from the environment, or one an environment returned at a redacted place), and a rule can be neither written with that value nor matched without it. If the value is not a secret, take it out of what marks it as one (a variable named as a secret, `$env`, `redaction`), and the rule will be proposed.";

/// Builds the proposals of a run from its differences, marks each difference with the rule
/// that would settle it, and counts what the approved rules decided.
fn propose_rules(
    config: &Config,
    scenarios: &mut [ScenarioResult],
    identity: Option<&crate::identity::IdentityMap>,
) -> (Vec<crate::rules::Suggestion>, Vec<crate::rules::AppliedRule>) {
    use crate::diff::Unsettled;
    use crate::rules::{rule_id, AppliedRule, Rule, RuleKind, Suggestion};
    let operation_of = |scenario: &ScenarioResult, step: &StepResult| match &scenario.source.operation {
        Some(operation) if step.id == "request" => operation.clone(),
        _ => step.name.clone(),
    };
    // What a difference could be given a rule for. A rule about a value is proposed only for
    // one scalar JSON value: never for an answer, an object, a list or a body that is not JSON
    // (a page, a calendar export), however the difference came about.
    let scalar = |v: &Option<Value>| matches!(v, Some(Value::String(_) | Value::Number(_) | Value::Bool(_)));
    let kind_of = |difference: &Difference| -> Option<RuleKind> {
        if difference.location != diff::Location::Body {
            return None;
        }
        let kind = match difference.unsettled {
            Some(Unsettled::Secret) => RuleKind::Secret,
            Some(Unsettled::Clock) => RuleKind::Clock,
            Some(Unsettled::RecordedTime) => RuleKind::RecordedTime,
            // An identifier that is new on every request is a value that varies, not a resource.
            Some(Unsettled::Identity) if difference.nondeterministic => RuleKind::Volatile,
            Some(Unsettled::Identity) => return None,
            None if difference.kind == DifferenceKind::OrderChanged => RuleKind::Unordered,
            // A value that is new on every request, and nothing else about it is known.
            None if difference.nondeterministic => RuleKind::Volatile,
            None => return None,
        };
        if kind.about_a_value() && !(scalar(&difference.baseline) && scalar(&difference.candidate)) {
            return None;
        }
        // Kinds that a different value of the same kind would also satisfy are proposed only
        // where the configuration asks for them.
        (!kind.experimental() || config.experimental_rules.contains(&kind)).then_some(kind)
    };
    let mut found: IndexMap<String, Suggestion> = IndexMap::new();
    for scenario in scenarios.iter_mut() {
        let source = scenario.clone();
        for step in &mut scenario.steps {
            let operation = operation_of(&source, step);
            for difference in &mut step.differences {
                let Some(kind) = kind_of(difference) else { continue };
                let path = generalise(&difference.path);
                let mut rule = Rule::new(kind, &operation, &path);
                // Too broad to be a rule (a whole answer, every element of a list), or, for a
                // value that varies, without a format that both observed values share: no
                // proposal. The difference stays reported as it is.
                if rule.check().is_err() {
                    continue;
                }
                if kind == RuleKind::Volatile {
                    let (b, c) = (
                        difference.baseline.as_ref().and_then(crate::rules::format_of),
                        difference.candidate.as_ref().and_then(crate::rules::format_of),
                    );
                    match (b, c) {
                        (Some(b), Some(c)) if b == c => rule.format = Some(b),
                        _ => continue,
                    }
                }
                let id = rule_id(kind, &operation, &path, &[]);
                if config.refused.contains(&id) {
                    continue;
                }
                difference.proposal = Some(id.clone());
                let entry = found.entry(id).or_insert_with(|| {
                    if kind == RuleKind::Clock {
                        rule.seconds = Some(60);
                    }
                    rule.evidence = match kind {
                        RuleKind::Volatile => "The value also differs between two requests to the baseline alone.".to_string(),
                        RuleKind::Secret => "The member is named as a secret and both environments hold a value of the same type.".to_string(),
                        RuleKind::Clock if difference.nondeterministic => {
                            "Both values are timestamps no more than a minute apart, and the value also differs between two requests to the baseline alone: it is the time of the request.".to_string()
                        }
                        RuleKind::Clock => {
                            "Both values are timestamps no more than a minute apart. The baseline gives the same value every time it is asked, so this is a time each environment recorded once, a moment apart, not the time of the request.".to_string()
                        }
                        RuleKind::RecordedTime => {
                            "Both values are valid timestamps in the past, on a resource that is established to be the same one under a different identifier in each environment.".to_string()
                        }
                        RuleKind::Unordered if difference.nondeterministic => {
                            "The list holds the same elements in a different order, and its order also differs between two requests to the baseline alone.".to_string()
                        }
                        RuleKind::Unordered => "The list holds the same elements on both sides, in a different order.".to_string(),
                        RuleKind::NaturalKey => String::new(),
                    };
                    Suggestion {
                        semantics: kind.semantics(&rule),
                        caution: kind.caution().to_string(),
                        disregards: kind.disregards(&rule),
                        rule,
                        differences: 0,
                        scenarios: Vec::new(),
                        would_settle: 0,
                        example: match (&difference.baseline, &difference.candidate) {
                            (Some(b), Some(c)) if kind != RuleKind::Unordered => Some((b.clone(), c.clone())),
                            _ => None,
                        },
                    }
                });
                entry.differences += 1;
                if !entry.scenarios.contains(&source.id) {
                    entry.scenarios.push(source.id.clone());
                }
            }
        }
    }
    // A scenario is settled by a rule when the rule covers every difference it has.
    for scenario in scenarios.iter() {
        let all: Vec<&Difference> = scenario.steps.iter().flat_map(|s| &s.differences).collect();
        if let Some(first) = all.first().and_then(|d| d.proposal.clone()) {
            if all.iter().all(|d| d.proposal.as_ref() == Some(&first)) {
                if let Some(entry) = found.get_mut(&first) {
                    entry.would_settle += 1;
                }
            }
        }
    }
    // A key that would pair resources whose identifiers differ.
    if let Some(identity) = identity {
        let unresolved: Vec<String> = scenarios
            .iter()
            .filter(|s| {
                s.reason_code == Some(ReasonCode::IdentityUnresolved)
                    || s.steps.iter().flat_map(|x| &x.differences).any(|d| d.unresolved_identity)
            })
            .map(|s| s.id.clone())
            .collect();
        for proposal in &identity.report().proposals {
            let mut rule = Rule::natural_key(&proposal.resource, &proposal.request, std::slice::from_ref(&proposal.key));
            if config.refused.contains(&rule.id) {
                continue;
            }
            rule.evidence = format!(
                "`{}` is present on all {} resources listed in the baseline and all {} in the candidate, is unique in both, and has the same value for {} whose identifiers differ.",
                proposal.key, proposal.baseline, proposal.candidate, proposal.pairs
            );
            found.insert(
                rule.id.clone(),
                Suggestion {
                    semantics: format!(
                        "{} It would pair {} of the resources. What that settles is known only by running again: {} currently unresolved for identity.",
                        RuleKind::NaturalKey.semantics(&rule),
                        proposal.pairs,
                        if unresolved.len() == 1 { "1 scenario is".to_string() } else { format!("{} scenarios are", unresolved.len()) }
                    ),
                    caution: RuleKind::NaturalKey.caution().to_string(),
                    disregards: RuleKind::NaturalKey.disregards(&rule),
                    rule,
                    differences: 0,
                    scenarios: unresolved.iter().take(50).cloned().collect(),
                    would_settle: 0,
                    example: None,
                },
            );
        }
    }
    for suggestion in found.values_mut() {
        suggestion.scenarios.truncate(50);
    }
    // What the approved rules decided.
    let mut decided: std::collections::BTreeMap<String, usize> = std::collections::BTreeMap::new();
    for step in scenarios.iter().flat_map(|s| &s.steps) {
        if let Some(normalized) = &step.normalized {
            for (id, count) in &normalized.approved {
                *decided.entry(id.clone()).or_default() += count;
            }
        }
    }
    let mappings = identity.map(|i| i.report().mappings).unwrap_or_default();
    let applied = config
        .approved
        .iter()
        .map(|rule| AppliedRule {
            id: rule.id.clone(),
            kind: rule.kind,
            operation: rule.operation.clone(),
            path: rule.path.clone(),
            applied: if rule.kind == RuleKind::NaturalKey {
                mappings
                    .iter()
                    .filter(|m| m.evidence == crate::identity::Evidence::NaturalKey && m.source.as_deref() == Some(rule.operation.as_str()))
                    .map(|m| m.applied.max(1))
                    .sum()
            } else {
                decided.get(&rule.id).copied().unwrap_or(0)
            },
        })
        .collect();
    (found.into_values().collect(), applied)
}

// ───────────────────────────── identity ─────────────────────────────

/// Looks, before anything is compared, for resources that exist in both environments, and
/// establishes which identifier in one is which in the other. Read-only requests only: the
/// ones declared under `identity.resources`, then the plain reads the scenarios already make.
async fn discover_identity<T: Transport>(
    ctx: &Ctx<'_, T>,
    scenarios: &[Scenario],
) -> Result<crate::identity::IdentityMap, crate::config::ConfigError> {
    use crate::config::ConfigError;
    let settings = &ctx.config.identity;
    let environments = &ctx.config.environments;
    let sensitive = |name: &str| ctx.redactor.is_sensitive_field(name);
    let mut builder = crate::identity::Builder::new(settings, &sensitive);
    builder.variables(&environments.baseline.variables, &environments.candidate.variables);
    let holder = Scenario {
        id: "identity".to_string(),
        name: "identity".to_string(),
        description: None,
        source: crate::scenario::Source {
            kind: crate::scenario::SourceKind::Workflow,
            file: None,
            operation: None,
            variation: None,
        },
        tags: Vec::new(),
        variables: IndexMap::new(),
        setup: Vec::new(),
        steps: Vec::new(),
        teardown: Vec::new(),
        comparison: None,
        serial: true,
        expects: crate::scenario::Expectation::Success,
        bindings: Vec::new(),
        secured: false,
    };
    let step_for = |request: crate::scenario::RequestSpec, index: usize| Step {
        id: format!("identity-{}", index + 1),
        name: format!("{} {}", request.method, request.path),
        request,
        extract: IndexMap::new(),
        compare: false,
        comparison: None,
        expect_status: None,
        assertions: Vec::new(),
        promise: crate::answer::Promise::default(),
    };
    for (index, rule) in settings.resources.iter().enumerate() {
        let context = format!("identity.resources[{index}]");
        let line = if rule.request.trim().contains(char::is_whitespace) {
            rule.request.trim().to_string()
        } else {
            format!("GET {}", rule.request.trim())
        };
        let request = crate::scenario::parse_request(&Value::String(line), &context)?;
        if !crate::scenario::is_safe_method(&request.method) {
            return Err(
                ConfigError::new(format!("{context}: `{}` is not a read-only request", rule.request))
                    .hint("identity is established with GET requests only; nothing is written to find out what exists"),
            );
        }
        if rule.key.is_empty() {
            return Err(ConfigError::new(format!("{context}: `key` needs at least one member")));
        }
        builder.note_request();
        match fetch_pair(ctx, &holder, &step_for(request, index)).await {
            Some((b, c)) => {
                ctx.redactor.observe_listing(&rule.request, [&b, &c]);
                if let Err(problem) = builder.observe_rule(rule, &b, &c) {
                    builder.problem(problem);
                }
            }
            None => builder.problem(format!(
                "`{}` was not answered with JSON and a 2xx status by both environments, so `{}` could not be paired",
                rule.request, rule.name
            )),
        }
    }

    if settings.discover > 0 {
        // Plain reads the run is going to make anyway, shortest address first: collections
        // before the things in them.
        let mut reads: Vec<(String, &Scenario, &Step)> = Vec::new();
        let mut seen = std::collections::HashSet::new();
        // Lists that some scenario needs an existing item of come first, whatever their length.
        let wanted: std::collections::HashSet<&str> = scenarios.iter().flat_map(|s| &s.bindings).map(|b| b.collection.as_str()).collect();
        for scenario in scenarios {
            // A scenario that itself waits for an existing item has nothing to offer yet.
            if scenario.is_mutating()
                || scenario.expects != crate::scenario::Expectation::Success
                || !scenario.setup.is_empty()
                || !scenario.bindings.is_empty()
            {
                continue;
            }
            let Some(step) = scenario.steps.first() else { continue };
            if !step.request.method.eq_ignore_ascii_case("GET") {
                continue;
            }
            let vars = initial_vars(ctx, scenario, &environments.baseline);
            let Ok(built) = build_request(ctx, scenario, step, &environments.baseline, &vars) else {
                continue;
            };
            if seen.insert(built.prepared.url.clone()) {
                reads.push((built.prepared.url, scenario, step));
            }
        }
        let needed = |step: &Step| !wanted.contains(format!("{} {}", step.request.method, step.request.path).as_str());
        reads.sort_by(|a, b| needed(a.2).cmp(&needed(b.2)).then(a.0.len().cmp(&b.0.len())).then(a.0.cmp(&b.0)));
        reads.truncate(settings.discover);
        let answers: Vec<(String, Option<(Value, Value)>)> = futures::stream::iter(reads)
            .map(|(_, scenario, step)| async move {
                let source = format!("{} {}", step.request.method, step.request.path);
                (source, fetch_pair(ctx, scenario, step).await)
            })
            .buffered(ctx.config.execution.concurrency.max(1))
            .collect()
            .await;
        for (source, answer) in answers {
            builder.note_request();
            if let Some((b, c)) = answer {
                // Which members of the listed items sit at a redacted place: decided here,
                // once, from this answer, before any scenario runs.
                ctx.redactor.observe_listing(&source, [&b, &c]);
                builder.observe(&source, &b, &c);
            }
        }
    }
    Ok(builder.finish())
}

/// Both answers to one read, as JSON, when both environments gave one with a 2xx status.
async fn fetch_pair<T: Transport>(ctx: &Ctx<'_, T>, scenario: &Scenario, step: &Step) -> Option<(Value, Value)> {
    // One environment is not there: there is no pair to fetch, and the other is not asked.
    if ctx.reach.stopped() {
        return None;
    }
    let environments = &ctx.config.environments;
    let vars_b = initial_vars(ctx, scenario, &environments.baseline);
    let vars_c = initial_vars(ctx, scenario, &environments.candidate);
    let built_b = build_request(ctx, scenario, step, &environments.baseline, &vars_b).ok()?;
    let built_c = build_request(ctx, scenario, step, &environments.candidate, &vars_c).ok()?;
    let (raw_b, raw_c) = tokio::join!(
        send(ctx, Side::Baseline, &built_b.prepared, false),
        send(ctx, Side::Candidate, &built_c.prepared, false)
    );
    let json = |raw: Result<RawResponse, TransportError>| {
        let raw = raw.ok().filter(|r| (200..300).contains(&r.status))?;
        match observe(&raw).body {
            ObservedBody::Json(value) => Some(value),
            _ => None,
        }
    };
    Some((json(raw_b)?, json(raw_c)?))
}

// ───────────────────────────── one scenario ─────────────────────────────

struct Abort {
    outcome: Outcome,
    code: ReasonCode,
    message: String,
}

/// What we keep per compared step for the nondeterminism check.
struct Kept {
    step_index: usize,
    baseline: Observed,
    candidate: Option<Observed>,
}

fn skeleton(scenario: &Scenario, outcome: Outcome, code: ReasonCode, reason: String, steps: Vec<StepResult>) -> ScenarioResult {
    ScenarioResult {
        id: scenario.id.clone(),
        name: scenario.name.clone(),
        description: scenario.description.clone(),
        source: scenario.source.clone(),
        tags: scenario.tags.clone(),
        outcome,
        reason: Some(reason),
        reason_code: Some(code),
        duration_ms: 0,
        mutating: scenario.is_mutating(),
        state_verified: scenario.state_verified(),
        matched: None,
        on_named_status: false,
        equivalence: None,
        noise_check: None,
        steps,
    }
}

fn phases(scenario: &Scenario) -> impl Iterator<Item = (Phase, &Step)> {
    scenario
        .setup
        .iter()
        .map(|s| (Phase::Setup, s))
        .chain(scenario.steps.iter().map(|s| (Phase::Step, s)))
        .chain(scenario.teardown.iter().map(|s| (Phase::Teardown, s)))
}

fn skipped_step(phase: Phase, step: &Step, reason: Option<String>) -> StepResult {
    StepResult {
        id: step.id.clone(),
        name: step.name.clone(),
        phase,
        compared: step.compare,
        expected_status: step.expect_status.clone().unwrap_or_default(),
        outcome: Outcome::Skipped,
        reason,
        baseline: None,
        candidate: None,
        differences: Vec::new(),
        extracted: None,
        normalized: None,
    }
}

/// The name a rule knows a step by: the operation the scenario was generated from, for its
/// own request; otherwise the step's name.
/// The approved rules that a scenario's compared steps gave occasion to consult: the rule names
/// the step's operation, and an environment answered with something at the rule's location.
/// Read from the answers as they were compared, before an unchanged scenario's bodies are
/// left out of the report. A rule of identity (a natural key) is counted by what it paired,
/// and is never met this way.
fn rules_met(approved: &[crate::rules::Rule], scenario: &Scenario, steps: &[StepResult]) -> Vec<String> {
    let mut met = Vec::new();
    for rule in approved.iter().filter(|rule| rule.kind != crate::rules::RuleKind::NaturalKey) {
        let path = match rule.path.is_empty() {
            true => None,
            false => match crate::jsonpath::JsonPath::parse(&rule.path) {
                Ok(path) => Some(path),
                Err(_) => continue,
            },
        };
        let consulted = steps.iter().filter(|step| step.compared).any(|step| {
            if rule_operation(scenario, &step.id, &step.name) != rule.operation {
                return false;
            }
            let mut bodies = [&step.baseline, &step.candidate]
                .into_iter()
                .flatten()
                .filter_map(|exchange| exchange.response.as_ref())
                .filter_map(|response| response.body.as_ref());
            match &path {
                None => true,
                Some(path) => bodies.any(|body| !path.select(body).is_empty()),
            }
        });
        if consulted {
            met.push(rule.id.clone());
        }
    }
    met
}

fn rule_operation(scenario: &Scenario, step_id: &str, step_name: &str) -> String {
    match &scenario.source.operation {
        Some(operation) if step_id == "request" => operation.clone(),
        _ => step_name.to_string(),
    }
}

/// The comparison rules for one step (or for a scenario as a whole), with the approved rules
/// that name its operation.
fn compiled_for<T: Transport>(ctx: &Ctx<'_, T>, scenario: &Scenario, step: Option<&Step>) -> CompiledComparison {
    let mut base = match &scenario.comparison {
        Some(over) => ctx.config.comparison.with(over),
        None => ctx.config.comparison.clone(),
    };
    if let Some(over) = step.and_then(|s| s.comparison.as_ref()) {
        base = base.with(over);
    }
    let operation = match step {
        Some(step) => Some(rule_operation(scenario, &step.id, &step.name)),
        None => scenario.source.operation.clone(),
    };
    base.approved = ctx
        .config
        .approved
        .iter()
        .filter(|rule| Some(&rule.operation) == operation.as_ref())
        // A kind that is switched off has no effect, however the rule reached the configuration.
        .filter(|rule| !rule.kind.experimental() || ctx.config.experimental_rules.contains(&rule.kind))
        .cloned()
        .collect();
    base.compile().unwrap_or_else(|_| ctx.rules.clone())
}

async fn run_scenario<T: Transport>(ctx: &Ctx<'_, T>, scenario: &Scenario) -> ScenarioResult {
    let started = Instant::now();
    let environments = &ctx.config.environments;

    if ctx.options.dry_run {
        let steps = phases(scenario)
            .map(|(phase, step)| {
                let mut planned = skipped_step(phase, step, None);
                let plan = |env: &Environment| Exchange {
                    request: Some(RequestRecord {
                        method: step.request.method.clone(),
                        // Shown as written: the path still contains unrendered `{{variables}}`, so it is not parsed as a URL.
                        url: format!("{}{}", display_url(&ctx.redactor, &env.url), ctx.redactor.text(&step.request.path)),
                        headers: IndexMap::new(),
                        body: match &step.request.body {
                            Body::Json(v) => Some(ctx.redactor.body(v)),
                            _ => None,
                        },
                        body_text: match &step.request.body {
                            Body::Text(t) => Some(ctx.redactor.text(t)),
                            _ => None,
                        },
                        written: None,
                        resolved: Vec::new(),
                    }),
                    response: None,
                    error: None,
                };
                planned.baseline = Some(plan(&environments.baseline));
                planned.candidate = Some(plan(&environments.candidate));
                planned
            })
            .collect();
        return skeleton(
            scenario,
            Outcome::Skipped,
            ReasonCode::DryRun,
            "Dry run: no requests were sent.".to_string(),
            steps,
        );
    }

    if ctx.cancel.is_cancelled() {
        return skeleton(
            scenario,
            Outcome::Skipped,
            ReasonCode::Cancelled,
            "The run was cancelled before this scenario started.".to_string(),
            Vec::new(),
        );
    }

    if scenario.is_mutating() && !ctx.options.allow_mutations {
        let blocked: Vec<&str> = [("baseline", &environments.baseline), ("candidate", &environments.candidate)]
            .iter()
            .filter(|(_, env)| !env.mutations_allowed())
            .map(|(name, _)| *name)
            .collect();
        if !blocked.is_empty() {
            let reason = format!(
                "Not sent: this scenario makes mutating requests and the {} environment is not a local address. \
                 Point Parity at a disposable test environment, then set `allow_mutations: true` on that environment or pass --allow-mutations.",
                blocked.join(" and ")
            );
            return skeleton(scenario, Outcome::Skipped, ReasonCode::MutationBlocked, reason, Vec::new());
        }
    }

    // A read of one item that only a secret names: a token, a password, a member the
    // configuration redacts. Parity does not move such a value into an address, and a made-up
    // one would only be answered "not found" by both.
    if let Some(identity) = &ctx.config.comparison.identity {
        for binding in &scenario.bindings {
            if identity.0.existing_for(&binding.collection, &binding.param).is_some() && withheld_binding(ctx, binding) {
                return skeleton(
                    scenario,
                    Outcome::Inconclusive,
                    ReasonCode::PrerequisiteMissing,
                    format!(
                        "Not sent: the only value `{}` offers for `{{{}}}` is one that is redacted (by its name, or under `redaction` in the configuration), and a redacted value is never put in an address. This operation is not covered.",
                        binding.collection, binding.param
                    ),
                    Vec::new(),
                );
            }
        }
    }

    // A read of one item, when the list it belongs to was read and offers no item to ask for.
    if let Some(identity) = &ctx.config.comparison.identity {
        for binding in &scenario.bindings {
            if identity.0.existing_for(&binding.collection, &binding.param).is_some() {
                continue;
            }
            match identity.0.listed(&binding.collection) {
                Some((0, 0)) => {
                    return skeleton(
                        scenario,
                        Outcome::Inconclusive,
                        ReasonCode::PrerequisiteMissing,
                        format!(
                            "Not sent: `{}` lists nothing in either environment, so there is no item to read. This operation is not covered until both environments hold one.",
                            binding.collection
                        ),
                        Vec::new(),
                    );
                }
                Some((b, c)) if identity.0.none_in_common(&binding.collection) => {
                    return skeleton(
                        scenario,
                        Outcome::Inconclusive,
                        ReasonCode::IdentityUnresolved,
                        format!(
                            "Not sent: `{}` lists {b} resources in the baseline and {c} in the candidate, and nothing establishes that any of them is the same resource in both, so there is no item to ask both environments for. Declare what identifies the resource under `identity.resources` (a key is proposed where one is evident: `parity rules`).",
                            binding.collection
                        ),
                        Vec::new(),
                    );
                }
                // The list was not read, holds something on one side only, or the parameter
                // is not one its items can fill: the request goes out as the description
                // wrote it, and is compared as any other.
                _ => {}
            }
        }
    }

    let scenario_rules = compiled_for(ctx, scenario, None);

    // Two contexts. They never touch.
    let mut vars_b: Vars = initial_vars(ctx, scenario, &environments.baseline);
    let mut vars_c: Vars = initial_vars(ctx, scenario, &environments.candidate);
    let mut corr = Correlation::default();
    let mut abort: Option<Abort> = None;
    let mut unmet: Vec<String> = Vec::new();
    let mut steps: Vec<StepResult> = Vec::new();
    let mut kept: Vec<Kept> = Vec::new();
    // What each step's two answers are, in step order; `None` where a step was not answered.
    let mut judged: Vec<Option<Judged>> = Vec::new();

    for (phase, step) in phases(scenario) {
        let teardown = phase == Phase::Teardown;
        if !teardown && (abort.is_some() || ctx.cancel.is_cancelled()) {
            steps.push(skipped_step(phase, step, None));
            judged.push(None);
            continue;
        }
        let step_rules = compiled_for(ctx, scenario, Some(step));
        corr.begin_step(steps.len(), created_uses(&step.request));
        let executed = execute_step(ctx, scenario, phase, step, &step_rules, &mut vars_b, &mut vars_c, &mut corr).await;
        if let Some(observed) = executed.baseline_observed {
            if step.compare {
                kept.push(Kept {
                    step_index: steps.len(),
                    baseline: observed,
                    candidate: executed.candidate_observed,
                });
            }
        }
        unmet.extend(executed.unmet);
        if !teardown {
            if let Some(a) = executed.abort {
                abort = Some(a);
            }
        }
        steps.push(executed.result);
        judged.push(executed.judged);
    }

    // An identifier the scenario created is the same resource in both environments once a
    // later request has confirmed it, and stays unsettled when none did.
    let created = settle_created(&corr, &mut steps);
    let cancelled_midway = ctx.cancel.is_cancelled() && steps.iter().any(|s| s.outcome == Outcome::Skipped && s.phase != Phase::Teardown);
    let mut difference_count: usize = steps.iter().map(|s| s.differences.len()).sum();

    // Fields that vary between two baseline runs cannot be blamed on the candidate. Whether that
    // check ran is part of the result: a difference that was never checked is not the same claim.
    let mut noise_check = None;
    if difference_count > 0 && !cancelled_midway && abort.as_ref().map(|a| a.outcome != Outcome::Error).unwrap_or(true) {
        noise_check = Some(if ctx.config.execution.nondeterminism_check == NondeterminismCheck::Off {
            NoiseCheck::Off
        } else if scenario.is_mutating() && !ctx.config.execution.replay_mutating {
            NoiseCheck::NotRunMutating
        } else if mark_nondeterministic(ctx, scenario, &scenario_rules, &kept, &mut steps).await {
            NoiseCheck::Checked
        } else {
            NoiseCheck::Failed
        });
    }
    // A match on a response that varies is not evidence that the behaviour is the same: the two
    // answers agreed this once. So a read-only scenario that matched is asked again too.
    let mut unstable_match: Vec<String> = Vec::new();
    if difference_count == 0
        && abort.is_none()
        && !cancelled_midway
        && !kept.is_empty()
        && !scenario.is_mutating()
        && ctx.config.execution.nondeterminism_check == NondeterminismCheck::Auto
        && !ctx.options.dry_run
    {
        match baseline_stability(ctx, scenario, &scenario_rules, &kept).await {
            Some(varied) => {
                noise_check = Some(NoiseCheck::Checked);
                unstable_match = varied;
            }
            None => noise_check = Some(NoiseCheck::Failed),
        }
    }
    // An identifier that could not be paired is neither a change nor noise.
    let unresolved: Vec<String> = {
        let mut paths: Vec<String> = steps
            .iter()
            .flat_map(|s| &s.differences)
            .filter(|d| d.unresolved_identity && !d.nondeterministic)
            .map(|d| generalise(&d.path))
            .collect();
        paths.sort();
        paths.dedup();
        paths
    };
    // Nor is a secret, a clock or a recorded time that differs with no rule on record for it.
    let unsettled: Vec<String> = {
        let mut paths: Vec<String> = steps
            .iter()
            .flat_map(|s| &s.differences)
            .filter(|d| d.unsettled.is_some() && !d.unresolved_identity && !d.nondeterministic)
            .map(|d| generalise(&d.path))
            .collect();
        paths.sort();
        paths.dedup();
        paths
    };
    let deterministic = steps
        .iter()
        .flat_map(|s| &s.differences)
        .filter(|d| !d.nondeterministic && d.unsettled.is_none())
        .count();
    let noisy: Vec<String> = {
        let mut paths: Vec<String> = steps
            .iter()
            .flat_map(|s| &s.differences)
            .filter(|d| d.nondeterministic)
            .map(|d| generalise(&d.path))
            .collect();
        paths.sort();
        paths.dedup();
        paths
    };
    for step in &mut steps {
        if !step.differences.is_empty() && step.outcome == Outcome::Unchanged {
            step.outcome = Outcome::Changed;
        }
    }
    difference_count = difference_count.max(deterministic);

    let mut short: Option<NotReached> = None;
    let (outcome, code, reason) = if cancelled_midway {
        (
            Outcome::Skipped,
            Some(ReasonCode::Cancelled),
            Some("The run was cancelled while this scenario was in progress.".to_string()),
        )
    } else if let Some(a) = abort.as_ref().filter(|a| a.outcome == Outcome::Error) {
        (Outcome::Error, Some(a.code), Some(a.message.clone()))
    } else if deterministic > 0 {
        let mut notes: Vec<String> = abort.iter().map(|a| format!("The workflow stopped early: {}", a.message)).collect();
        if one_sided_conflict(&steps) {
            notes.push(
                "One environment reported a conflict (409) and the other did not. That usually means the two did not begin from the same starting state, not that behaviour changed; see `state` in the configuration."
                    .to_string(),
            );
        }
        let unstable: Vec<String> = {
            let mut paths: Vec<String> = steps
                .iter()
                .flat_map(|s| &s.differences)
                .filter(|d| d.candidate_varies && !d.nondeterministic)
                .map(|d| generalise(&d.path))
                .collect();
            paths.sort();
            paths.dedup();
            paths
        };
        if !unsettled.is_empty() {
            notes.push(format!(
                "Also: the differences at {} are of a kind that needs a rule and are not counted as changes.",
                unsettled.join(", ")
            ));
        }
        if !unresolved.is_empty() {
            notes.push(format!(
                "Also: the identifiers at {} differ and could not be paired, so those are not counted as changes.",
                unresolved.join(", ")
            ));
        }
        if !unstable.is_empty() {
            notes.push(format!(
                "The candidate gave different answers to the same request sent twice at {}; the baseline did not. That is a change in itself, and the values reported are one sample of it.",
                unstable.join(", ")
            ));
        }
        match noise_check {
            Some(NoiseCheck::NotRunMutating) => notes.push(NOT_REPLAYED.to_string()),
            Some(NoiseCheck::Failed) => {
                notes.push("The nondeterminism check could not be completed: replaying the baseline failed.".to_string())
            }
            _ => {}
        }
        (Outcome::Changed, None, if notes.is_empty() { None } else { Some(notes.join(" ")) })
    } else if !unresolved.is_empty() {
        (
            Outcome::Inconclusive,
            Some(ReasonCode::IdentityUnresolved),
            Some(format!(
                "The two environments hold different identifiers at {}, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the resource under `identity.resources` (a natural key such as an email or a slug), or state the pair under `identity.map`.",
                unresolved.join(", ")
            )),
        )
    } else if !unsettled.is_empty() {
        (
            Outcome::Inconclusive,
            Some(ReasonCode::RuleNeeded),
            Some(format!(
                "The two answers differ at {}, in a way that two environments differ without any difference in their code (a secret, a clock, a recorded time). Nothing on record says how to compare those locations, so this is neither a match nor a change. {RULE_FOR_EACH}",
                unsettled.join(", ")
            )),
        )
    } else if difference_count > 0 {
        (
            Outcome::Inconclusive,
            Some(ReasonCode::Nondeterministic),
            Some(format!(
                "Every difference also appears between two runs of the baseline, so it cannot be attributed to the candidate. Add ignore rules for: {}.",
                noisy.join(", ")
            )),
        )
    } else if !unstable_match.is_empty() {
        (
            Outcome::Inconclusive,
            Some(ReasonCode::Nondeterministic),
            Some(format!(
                "Both environments gave the same answer, but the baseline answers this request differently from one moment to the next (at {}). One matching sample of a response that varies is not evidence that the behaviour is the same. Add ignore rules for those locations, or exclude the request.",
                unstable_match.join(", ")
            )),
        )
    } else if let Some(a) = abort {
        (a.outcome, Some(a.code), Some(a.message))
    } else if !unmet.is_empty() {
        (Outcome::Inconclusive, Some(ReasonCode::ExpectationUnmet), Some(unmet.join(" ")))
    } else if let Some(found) = not_reached(scenario, &steps, &judged, &kept) {
        // Nothing differs, and what was compared is not the operation: equal answers that
        // are not its answer, or no answer compared at all.
        let result = (Outcome::Inconclusive, Some(found.code), Some(found.message.clone()));
        short = Some(found);
        result
    } else {
        (Outcome::Unchanged, None, None)
    };
    if let Some(found) = short {
        if let Some(step) = found.step.and_then(|index| steps.get_mut(index)) {
            step.outcome = Outcome::Inconclusive;
            step.reason = Some(found.message);
        }
        if let Some(kind) = found.kind {
            ctx.seen
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .not_reached
                .push(kind);
        }
    }

    let reason = match code {
        Some(ReasonCode::IdentityUnresolved) if !created.is_empty() => Some(created_reason(&created, &unresolved, reason)),
        _ => reason,
    };

    let (matched, on_named_status) = match outcome {
        Outcome::Unchanged => {
            let (matched, by_name) = classify_match(scenario, &steps, &judged);
            (Some(matched), by_name)
        }
        _ => (None, false),
    };
    // An unchanged scenario that is not a success says why, and what would make it one.
    let reason = match matched {
        Some(Matched::Redirect | Matched::StatusOnly) => matched_reason(&steps, &judged).or(reason),
        _ => reason,
    };
    let equivalence = (outcome == Outcome::Unchanged).then(|| {
        let mut all = diff::Normalized::default();
        for step in &steps {
            if let Some(normalized) = &step.normalized {
                all.add(normalized);
            }
        }
        if all.by_approval() > 0 {
            crate::report::Equivalence::Approved
        } else if all.verified() > 0 {
            crate::report::Equivalence::Verified
        } else {
            crate::report::Equivalence::Observed
        }
    });
    if !ctx.config.approved.is_empty() {
        let met = rules_met(&ctx.config.approved, scenario, &steps);
        if !met.is_empty() {
            ctx.seen
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .rules_met
                .extend(met);
        }
    }
    if outcome == Outcome::Unchanged && !ctx.config.report.include_unchanged_bodies {
        for step in &mut steps {
            for exchange in [&mut step.baseline, &mut step.candidate].into_iter().flatten() {
                if let Some(response) = &mut exchange.response {
                    response.body = None;
                    response.body_text = None;
                }
            }
        }
    }

    ScenarioResult {
        id: scenario.id.clone(),
        name: scenario.name.clone(),
        description: scenario.description.clone(),
        source: scenario.source.clone(),
        tags: scenario.tags.clone(),
        outcome,
        reason,
        reason_code: code,
        duration_ms: started.elapsed().as_millis() as u64,
        mutating: scenario.is_mutating(),
        state_verified: scenario.state_verified(),
        matched,
        on_named_status,
        equivalence,
        noise_check,
        steps,
    }
}

/// A scenario in which nothing differs and nothing of its operation was compared.
struct NotReached {
    /// The step that was answered with something other than the operation's answer.
    step: Option<usize>,
    code: ReasonCode,
    message: String,
    /// What answered instead.
    kind: Option<Unreached>,
}

/// Whether a step takes part in what a scenario is judged on: it is compared, and both
/// environments answered it.
fn judged_step<'a>(step: &StepResult, judged: &'a Option<Judged>) -> Option<&'a Judged> {
    if !step.compared || step.phase == Phase::Teardown {
        return None;
    }
    judged.as_ref()
}

/// For a scenario without differences: why it is not a comparison of its operation, if it is
/// not one. Either no step is compared, or a compared step was answered with a success
/// status and something that is not the operation's answer: by both environments, or by one
/// of them where the comparison leaves out what would have told the two apart. A status the
/// step names with `expect` does not exempt it: the status is what its author declared, and
/// the content is not.
///
/// Not a scenario in which a request that was meant to work got the same undeclared error
/// from both environments: that one is unchanged on an unexpected error, as it always was,
/// whatever another of its steps was answered with. A scenario taken out of that count for
/// its other step would let a run without a success pass beside it.
fn not_reached(scenario: &Scenario, steps: &[StepResult], judged: &[Option<Judged>], kept: &[Kept]) -> Option<NotReached> {
    if !steps.iter().zip(judged).any(|(step, judged)| judged_step(step, judged).is_some()) {
        return Some(NotReached {
            step: None,
            code: ReasonCode::NothingCompared,
            message: "No step of this scenario is compared (`compare: false` on every one), so nothing was compared and it says nothing about how the two environments answer. Compare the step whose answer matters.".to_string(),
            kind: None,
        });
    }
    // A request of the scenario that was meant to work got the same error from both
    // environments, and nothing declares it. That is what the scenario matched on, whatever
    // another of its steps was answered with: equal errors are counted as equal errors, so
    // that a run in which nothing succeeded never passes beside them.
    if classify_match(scenario, steps, judged).0 == Matched::UnexpectedError {
        return None;
    }
    for (index, (step, judged)) in steps.iter().zip(judged).enumerate() {
        let Some(judged) = judged_step(step, judged) else { continue };
        let kind = judged.worse();
        if !kind.not_the_operation() {
            continue;
        }
        let Some(kept) = kept.iter().find(|kept| kept.step_index == index) else {
            continue;
        };
        // Whose answer it is: both environments', or the one that gave it.
        let (by, observed) = match (judged.baseline == kind, judged.candidate == kind, &kept.candidate) {
            (true, true, _) => ("both environments", &kept.baseline),
            (true, false, _) => ("the baseline", &kept.baseline),
            (false, _, Some(candidate)) => ("the candidate", candidate),
            (false, _, None) => continue,
        };
        let mut message = not_the_operation_message(&step.name, by, kind, judged.basis, observed);
        if step.as_declared() {
            message.push_str(" The step's `expect` names the status, which is what was answered; it says nothing about the content.");
        }
        return Some(NotReached {
            step: Some(index),
            code: ReasonCode::NotTheOperation,
            message,
            kind: Some(Unreached {
                kind,
                promised: judged.basis.promised(),
                both: judged.baseline == kind && judged.candidate == kind,
                differ: false,
            }),
        });
    }
    None
}

/// What an unchanged scenario's environments agreed on. Judged per compared step, from what
/// each answer is (`answer::classify`), never from the status alone:
///
/// * the answer the operation promises, or no content where none is promised, is a success.
///   A status the step names with `expect` is part of what is promised: a redirect or an
///   answer without content under it is as its author declared (the classification is told,
///   and says so). It is not a promise about content;
/// * an error status the step names with `expect` is the error its author expected;
/// * any other error, and the description's error document under a success status, is as
///   intended only when the scenario was built to provoke one;
/// * a redirect nothing names, and a status with nothing behind it to compare, are neither.
///
/// One unexpected error makes the whole scenario unexpected, because whatever came after it
/// was not exercised; one undeclared redirect makes it a redirect, for the same reason.
///
/// The second value: the scenario is a success, and none of its steps is one by what its
/// operation's source promises. Each is a success only because the step names the status
/// (`Judged::by_name`).
fn classify_match(scenario: &Scenario, steps: &[StepResult], judged: &[Option<Judged>]) -> (Matched, bool) {
    use crate::scenario::Expectation;
    let (mut successes, mut substantive, mut expected_errors, mut unsettled, mut redirects) = (0usize, 0usize, 0usize, 0usize, 0usize);
    for (step, judged) in steps.iter().zip(judged) {
        let Some(judged) = judged_step(step, judged) else { continue };
        match judged.worse() {
            Answer::Substantive | Answer::NoContent => {
                successes += 1;
                substantive += usize::from(judged.substantive());
            }
            // Nothing to count: only the status was compared, or (never reached here, the
            // scenario is inconclusive) the answer was not the operation's.
            Answer::StatusOnly | Answer::Hollow | Answer::NotJson | Answer::Page => {}
            Answer::Redirect => redirects += 1,
            Answer::Refusal | Answer::ClientError | Answer::ServerError if step.as_declared() => expected_errors += 1,
            Answer::ErrorDocument | Answer::Refusal | Answer::ClientError => match scenario.expects {
                Expectation::ClientError => expected_errors += 1,
                Expectation::Any => unsettled += 1,
                Expectation::Success => return (Matched::UnexpectedError, false),
            },
            Answer::ServerError => return (Matched::UnexpectedError, false),
        }
    }
    if redirects > 0 {
        (Matched::Redirect, false)
    } else if successes > 0 {
        (Matched::Success, substantive == 0)
    } else if unsettled > 0 {
        (Matched::UnsettledError, false)
    } else if expected_errors > 0 {
        (Matched::ExpectedError, false)
    } else {
        (Matched::StatusOnly, false)
    }
}

/// For a scenario matched on a redirect or on a status alone: what was seen, why it is not a
/// success, and how to make it one.
fn matched_reason(steps: &[StepResult], judged: &[Option<Judged>]) -> Option<String> {
    let of = |wanted: Answer| {
        steps
            .iter()
            .zip(judged)
            .find(|(step, judged)| judged_step(step, judged).is_some_and(|judged| judged.worse() == wanted))
            .map(|(step, _)| step)
    };
    let response = |step: &StepResult| step.baseline.as_ref().and_then(|exchange| exchange.response.clone());
    if let Some(step) = of(Answer::Redirect) {
        let answer = response(step)?;
        let target = answer
            .headers
            .get("location")
            .map(|location| format!(", to `{location}`"))
            .unwrap_or_default();
        return Some(format!(
            "Step `{}` was redirected by both environments to the same place ({}{target}), and nothing names a redirect as this operation's answer. Redirects are not followed, so the operation behind it was not exercised. If the redirect is the behaviour under test, declare it on the step: `expect: {{ status: {} }}` (cURL commands and recordings can carry it once `parity import` has written them as a request file).",
            step.name, answer.status, answer.status
        ));
    }
    let (step, promised, left_out) = steps
        .iter()
        .zip(judged)
        .find(|(step, judged)| judged_step(step, judged).is_some_and(|judged| judged.worse() == Answer::StatusOnly))
        .map(|(step, judged)| {
            (
                step,
                judged.as_ref().is_some_and(|judged| judged.basis.promised()),
                judged.as_ref().is_some_and(|judged| judged.body_left_out),
            )
        })?;
    let answer = response(step)?;
    let method = step
        .baseline
        .as_ref()
        .and_then(|exchange| exchange.request.as_ref())
        .map(|request| request.method.to_ascii_uppercase())
        .unwrap_or_default();
    // The step names the status both answered with: that is what was checked, and all of it.
    let named = step.as_declared();
    let why = if answer.status == 304 {
        "304 says the content was not sent again. Send the request without its conditional headers".to_string()
    } else if method == "HEAD" && named {
        "the answer to `HEAD` has no content and no header is compared. The status is the one the step names (`expect`), and that both answer with it is all this shows: a server that knows nothing of the operation answers with it too. Name the headers that matter under `comparison.headers`".to_string()
    } else if method == "HEAD" {
        "the answer to `HEAD` has no content and no header is compared. Name the headers that matter under `comparison.headers`".to_string()
    } else if left_out && named {
        "the step's `compare` rules leave the body out of the comparison (`body: ignore`), so the content of the two answers was not compared. The status is the one the step names (`expect`), and that both answer with it is all this shows: a server that knows nothing of the operation answers with it too. A header named under `comparison.headers` is compared as well".to_string()
    } else if left_out {
        format!(
            "the step's `compare` rules leave the body out of the comparison (`body: ignore`), so the content of the two answers was not compared. If the status is what this step is meant to check, name it on the step (`expect: {{ status: {} }}`): a run can then pass on it, as a status and not as a successful match; a header named under `comparison.headers` is compared as well",
            answer.status
        )
    } else if promised {
        "the answer has no content, where a JSON document is promised for it, so the status is all there was. If the request does answer without content, the description (or the request's `recorded`) is what to correct".to_string()
    } else {
        format!(
            "the answer has no content, and nothing says this request returns none. If that is what it returns, declare it on the step: `expect: {{ status: {} }}`",
            answer.status
        )
    };
    Some(format!(
        "Step `{}` was answered by both environments with the same status ({}) and nothing else was compared: {why}. It is not counted as a successful match.",
        step.name, answer.status
    ))
}

fn one_sided_conflict(steps: &[StepResult]) -> bool {
    steps.iter().any(|step| {
        let status = |e: &Option<Exchange>| e.as_ref().and_then(|e| e.response.as_ref()).map(|r| r.status);
        matches!((status(&step.baseline), status(&step.candidate)), (Some(b), Some(c)) if (b == 409) != (c == 409))
    })
}

// ───────────────────────────── starting state ─────────────────────────────

/// Runs `state.reset` and `state.seed` on both environments, then compares the
/// `state.verify` probes. Returns `None` when there is nothing to prepare and
/// nothing in the run depends on state.
async fn prepare_state<T: Transport>(ctx: &Ctx<'_, T>, any_mutating: bool) -> Result<Option<StateReport>, crate::config::ConfigError> {
    use crate::config::{ConfigError, EnvironmentName, StateAction};
    let plan = &ctx.config.state;
    if plan.is_empty() {
        return Ok(any_mutating.then(|| StateReport {
            status: StateStatus::NotVerified,
            message: Some(
                "Scenarios change state, and nothing resets, seeds or verifies it. If the environments hold different data, differences can come from the data rather than the code."
                    .to_string(),
            ),
            steps: Vec::new(),
            differences: Vec::new(),
        }));
    }
    let environments = &ctx.config.environments;
    let holder = Scenario {
        id: "state".to_string(),
        name: "state".to_string(),
        description: None,
        source: crate::scenario::Source {
            kind: crate::scenario::SourceKind::Workflow,
            file: None,
            operation: None,
            variation: None,
        },
        tags: Vec::new(),
        variables: IndexMap::new(),
        setup: Vec::new(),
        steps: Vec::new(),
        teardown: Vec::new(),
        comparison: None,
        serial: true,
        expects: crate::scenario::Expectation::Success,
        bindings: Vec::new(),
        secured: false,
    };
    let mut report = StateReport {
        status: StateStatus::Prepared,
        message: None,
        steps: Vec::new(),
        differences: Vec::new(),
    };
    plan.check()?;
    let phases: [(&str, &Vec<StateAction>); 3] = [("reset", &plan.reset), ("seed", &plan.seed), ("verify", &plan.verify)];
    // Before anything is sent: every write the plan makes must be authorised on the environment
    // it goes to. Otherwise one environment would be reset and the other left as it was.
    if !ctx.options.allow_mutations {
        for (phase, actions) in phases {
            for (index, action) in actions.iter().enumerate() {
                let Some(value) = &action.request else { continue };
                let request = crate::scenario::parse_request(value, &format!("state.{phase}[{index}]"))?;
                if crate::scenario::is_safe_method(&request.method) {
                    continue;
                }
                for (side, env, label) in [
                    (EnvironmentName::Baseline, &environments.baseline, "baseline"),
                    (EnvironmentName::Candidate, &environments.candidate, "candidate"),
                ] {
                    if action.only.map_or(true, |only| only == side) && !env.mutations_allowed() {
                        let name = action
                            .name
                            .clone()
                            .unwrap_or_else(|| format!("{} {}", request.method, request.path));
                        report.steps.push(StateStep {
                            phase: phase.to_string(),
                            name: name.clone(),
                            baseline: None,
                            candidate: None,
                            ok: false,
                        });
                        report.status = StateStatus::Failed;
                        report.message = Some(format!(
                            "`{name}` is a mutating request and the {label} environment is not a local address, so nothing was sent to either environment. Set `allow_mutations: true` on it or pass --allow-mutations."
                        ));
                        return Ok(Some(report));
                    }
                }
            }
        }
    }
    for (phase, actions) in phases {
        for (index, action) in actions.iter().enumerate() {
            let context = format!("state.{phase}[{index}]");
            let request = match (&action.request, &action.command) {
                (Some(value), None) => Some(crate::scenario::parse_request(value, &context)?),
                (None, Some(_)) => None,
                _ => return Err(ConfigError::new(format!("{context} needs exactly one of `request` or `command`"))),
            };
            if phase == "verify" {
                match &request {
                    Some(r) if crate::scenario::is_safe_method(&r.method) => {}
                    _ => {
                        return Err(
                            ConfigError::new(format!("{context}: a verify step must be a read-only request (GET or HEAD)"))
                                .hint("verify steps are compared between the environments; put writes under `reset` or `seed`"),
                        )
                    }
                }
            }
            let name = action.name.clone().unwrap_or_else(|| match (&request, &action.command) {
                (Some(r), _) => format!("{} {}", r.method, r.path),
                (None, Some(c)) => c.clone(),
                _ => context.clone(),
            });
            let wanted = |side: EnvironmentName| action.only.map_or(true, |only| only == side);
            let mut step = StateStep {
                phase: phase.to_string(),
                name: name.clone(),
                baseline: None,
                candidate: None,
                ok: true,
            };
            let fail = |report: &mut StateReport, step: StateStep, message: String| {
                report.steps.push(StateStep { ok: false, ..step });
                report.status = StateStatus::Failed;
                report.message = Some(message);
            };

            let Some(request) = request else {
                // A local command, once per environment.
                let command = action.command.as_deref().unwrap_or_default();
                for (side, env, slot) in [
                    (EnvironmentName::Baseline, &environments.baseline, 0),
                    (EnvironmentName::Candidate, &environments.candidate, 1),
                ] {
                    if !wanted(side) {
                        continue;
                    }
                    let label = if slot == 0 { "baseline" } else { "candidate" };
                    let outcome = run_command(command, label, &display_url(&ctx.redactor, &env.url), &ctx.config.base_dir).await;
                    let shown = match &outcome {
                        Ok(()) => "exit 0".to_string(),
                        Err(e) => ctx.redactor.text(e),
                    };
                    if slot == 0 {
                        step.baseline = Some(shown.clone());
                    } else {
                        step.candidate = Some(shown.clone());
                    }
                    if outcome.is_err() {
                        fail(&mut report, step, format!("`{name}` failed for the {label} environment: {shown}"));
                        return Ok(Some(report));
                    }
                }
                report.steps.push(step);
                continue;
            };

            let mutating = !crate::scenario::is_safe_method(&request.method);
            let spec = Step {
                id: format!("{phase}-{}", index + 1),
                name: name.clone(),
                request,
                extract: IndexMap::new(),
                compare: phase == "verify",
                comparison: None,
                expect_status: None,
                assertions: Vec::new(),
                promise: crate::answer::Promise::default(),
            };
            let mut observed: [Option<Observed>; 2] = [None, None];
            let mut unprepared: Option<String> = None;
            for (slot, (side, env, transport_side)) in [
                (EnvironmentName::Baseline, &environments.baseline, Side::Baseline),
                (EnvironmentName::Candidate, &environments.candidate, Side::Candidate),
            ]
            .into_iter()
            .enumerate()
            {
                if !wanted(side) {
                    continue;
                }
                let label = if slot == 0 { "baseline" } else { "candidate" };
                if mutating && !ctx.options.allow_mutations && !env.mutations_allowed() {
                    fail(
                        &mut report,
                        step,
                        format!(
                            "`{name}` is a mutating request and the {label} environment is not a local address. Set `allow_mutations: true` on it or pass --allow-mutations."
                        ),
                    );
                    return Ok(Some(report));
                }
                let built = match build_request(ctx, &holder, &spec, env, &env.variables) {
                    Ok(built) => built,
                    Err(e) => return Err(ConfigError::new(format!("{context}: {e}"))),
                };
                let sent = send(ctx, transport_side, &built.prepared, false).await;
                let (shown, ok) = match &sent {
                    Ok(raw) => (raw.status.to_string(), raw.status < 400),
                    Err(e) => (ctx.redactor.text(&e.message), false),
                };
                if slot == 0 {
                    step.baseline = Some(shown.clone());
                } else {
                    step.candidate = Some(shown.clone());
                }
                if !ok {
                    let message = format!("`{name}` did not succeed on the {label} environment ({shown})");
                    // A baseline that has given no answer at all may not be there. The
                    // candidate is asked the same, so that the run can say which of the two
                    // are not; nothing is prepared either way.
                    if slot == 0 && sent.is_err() && ctx.reach.silent(0).is_some() && wanted(EnvironmentName::Candidate) {
                        unprepared.get_or_insert(message);
                        continue;
                    }
                    fail(&mut report, step, unprepared.take().unwrap_or(message));
                    return Ok(Some(report));
                }
                observed[slot] = sent.ok().as_ref().map(observe);
            }
            if let Some(message) = unprepared.take() {
                fail(&mut report, step, message);
                return Ok(Some(report));
            }
            if phase == "verify" {
                if let [Some(b), Some(c)] = &observed {
                    let mut differences = diff::compare(b, c, &ctx.rules, &Correlation::default());
                    for difference in &mut differences {
                        ctx.redactor.difference(difference);
                        bound_difference(difference, ctx.config.report.max_body_bytes);
                        difference.id = fingerprint("state", &spec.id, difference);
                    }
                    step.ok = differences.is_empty();
                    report.differences.extend(differences);
                }
            }
            report.steps.push(step);
        }
    }
    if !report.differences.is_empty() {
        report.status = StateStatus::Differs;
        report.message = Some(
            "The verify probes returned different answers, so the environments hold different data. Scenarios were not run: any difference could come from the data rather than the code."
                .to_string(),
        );
    } else if !plan.verify.is_empty() {
        report.status = StateStatus::Equivalent;
    }
    Ok(Some(report))
}

/// Runs one preparation command through the platform shell.
async fn run_command(command: &str, environment: &str, url: &str, dir: &std::path::Path) -> Result<(), String> {
    let (shell, flag) = if cfg!(windows) { ("cmd", "/C") } else { ("sh", "-c") };
    let (command, environment, url, dir) = (command.to_string(), environment.to_string(), url.to_string(), dir.to_path_buf());
    let output = tokio::task::spawn_blocking(move || {
        std::process::Command::new(shell)
            .arg(flag)
            .arg(&command)
            .current_dir(if dir.as_os_str().is_empty() {
                std::path::PathBuf::from(".")
            } else {
                dir
            })
            .env("PARITY_ENVIRONMENT", &environment)
            .env("PARITY_URL", &url)
            .stdin(std::process::Stdio::null())
            .output()
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("could not start: {e}"))?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let last = stderr.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or_default();
    Err(format!(
        "exit {}{}",
        output
            .status
            .code()
            .map(|c| c.to_string())
            .unwrap_or_else(|| "by signal".to_string()),
        if last.is_empty() {
            String::new()
        } else {
            format!(": {}", last.chars().take(200).collect::<String>())
        }
    ))
}

fn initial_vars<T: Transport>(ctx: &Ctx<'_, T>, scenario: &Scenario, env: &Environment) -> Vars {
    let mut vars: Vars = env.variables.clone();
    // A variable named as a secret holds one, wherever a request puts it.
    for (name, value) in &env.variables {
        if ctx.redactor.is_sensitive_field(name) {
            if let Value::String(text) = value {
                ctx.redactor.learn_secret(text);
            }
            crate::template::withhold(&mut vars, name);
        }
    }
    // A resource that exists in both environments, under each one's own identifier; failing
    // that, the value the description suggested.
    let baseline_side = std::ptr::eq(env, &ctx.config.environments.baseline);
    for binding in &scenario.bindings {
        let found = ctx
            .config
            .comparison
            .identity
            .as_ref()
            .and_then(|identity| identity.0.existing_for(&binding.collection, &binding.param))
            // A value from a redacted place is never what an address is filled with.
            .filter(|_| !withheld_binding(ctx, binding))
            .map(|(b, c)| if baseline_side { b } else { c });
        // What does fill one was read from a place that is not redacted: it is an identifier,
        // and stays one where an answer repeats it inside an object beneath a secret's name.
        if let Some(identifier) = &found {
            ctx.redactor.bound(&scalar_text(identifier));
        }
        vars.insert(binding.var.clone(), found.unwrap_or_else(|| binding.fallback.clone()));
    }
    // Scenario variables may reference built-ins (`{{$run}}`) and earlier variables.
    for (name, value) in &scenario.variables {
        let scope = format!("{}\u{1f}vars\u{1f}{name}", scenario.id);
        let (rendered, withheld) = {
            let tctx = template_context(scenario, &vars, &ctx.nonce, ctx.config.generation.seed, &ctx.now, &scope);
            let rendered = tctx.render_json_shown(value);
            for secret in tctx.environment_values() {
                ctx.redactor.learn_secret(&secret);
            }
            match rendered {
                Ok(rendered) => (rendered.sent.clone(), rendered.shown != rendered.sent),
                // The variable's own value is a place an import left a credential out of,
                // and nothing was supplied for it. The text of the reference is not a value:
                // what uses the variable is not sent, and says what has to be defined.
                Err(TemplateError::LeftOut(missing)) => {
                    crate::template::waits_for(&mut vars, name, &missing);
                    continue;
                }
                Err(_) => (value.clone(), false),
            }
        };
        // A variable made from the process environment or from a withheld variable is withheld,
        // and so is one named as a secret.
        let named = ctx.redactor.is_sensitive_field(name);
        if let (true, Value::String(text)) = (named, &rendered) {
            ctx.redactor.learn(text);
        }
        vars.insert(name.clone(), rendered);
        if withheld || named {
            crate::template::withhold(&mut vars, name);
        }
    }
    vars
}

// ───────────────────────────── one step ─────────────────────────────

struct Executed {
    result: StepResult,
    abort: Option<Abort>,
    unmet: Vec<String>,
    baseline_observed: Option<Observed>,
    candidate_observed: Option<Observed>,
    /// What each environment's answer is, when both answered.
    judged: Option<Judged>,
}

/// The two answers to one step, each measured against what the step's source knows of its
/// operation.
#[derive(Debug, Clone, Copy)]
struct Judged {
    baseline: Answer,
    candidate: Answer,
    /// What they were measured against.
    basis: answer::Basis,
    /// The answers have content, and the step's own `compare` rules leave it out.
    body_left_out: bool,
    /// The step is a success only because its `expect` names the status that was answered:
    /// measured without that name, the answers are a redirect nothing names or a status with
    /// nothing behind it.
    by_name: bool,
}

impl Judged {
    /// The lesser success of the two: what the step as a whole showed.
    fn worse(&self) -> Answer {
        answer::worse(self.baseline, self.candidate)
    }

    /// The step showed the answer its operation promises by what its source knows of it:
    /// a success that does not rest on the step naming the status.
    fn substantive(&self) -> bool {
        success(self.worse()) && !self.by_name
    }
}

/// An answer that is a success: the substance the operation promises, or no content where
/// none is promised.
fn success(answer: Answer) -> bool {
    matches!(answer, Answer::Substantive | Answer::NoContent)
}

impl SideSeen {
    /// Takes note of one answer to a scenario's request. `own_step`: the request is one of
    /// the scenario's own steps, not one made to clean up after it. `meant_to_work`: the
    /// scenario was not built to be refused.
    #[allow(clippy::too_many_arguments)]
    fn record(
        &mut self,
        request: &PreparedRequest,
        raw: &RawResponse,
        observed: &Observed,
        asked: &Asked<'_>,
        class: Answer,
        own_step: bool,
        meant_to_work: bool,
    ) {
        let path = url::Url::parse(&request.url)
            .map(|parsed| parsed.path().to_string())
            .unwrap_or_else(|_| request.url.split('?').next().unwrap_or_default().to_string());
        let kind = observed.header("content-type").map(answer::essence).unwrap_or_default();
        // An answer to `HEAD` has no content whatever the server would have sent, and need
        // not say what type it would have had: it says nothing about whether the answers
        // were the same response, beyond its status.
        let head = request.method.eq_ignore_ascii_case("HEAD");
        self.statuses.insert(raw.status);
        // Where a redirect leads is part of what it is: one that sends each request somewhere
        // of its own is not one response.
        let target = match raw.status {
            300..=399 => observed.header("location").unwrap_or_default(),
            _ => "",
        };
        if !head || !target.is_empty() {
            self.responses
                .insert((raw.status, kind, format!("{} {target}", hex::encode(Sha256::digest(&raw.body)))));
        }
        let address = format!("{} {path}", request.method);
        match answer::unserved(asked, observed) {
            Some((unserved, named)) => {
                *self.unserved.entry(unserved).or_default() += 1;
                if !named && own_step {
                    self.unnamed.insert(address.clone());
                    if meant_to_work {
                        self.held.insert(address.clone());
                    }
                }
            }
            None if own_step && meant_to_work && matches!(class, Answer::Substantive | Answer::NoContent) => {
                self.answered.insert(address.clone());
            }
            None => {}
        }
        self.addresses.insert(address);
        self.answers += 1;
        match &self.first {
            // Described by an answer that could have content, where there is one.
            Some((.., true)) => {}
            Some(_) if head => {}
            _ => {
                let shown = observed.header("content-type").map(answer::as_sent).unwrap_or_default();
                self.first = Some((raw.status, shown, raw.body.len(), !head));
            }
        }
    }

    /// How many answers were of one of these kinds, named or not.
    fn of_kinds(&self, kinds: &[answer::Unserved]) -> usize {
        kinds.iter().filter_map(|kind| self.unserved.get(kind)).sum()
    }

    /// Every request was answered with "not found" or with a web page, across at least two
    /// addresses, and at least two of those answers, to two addresses, are named by nothing:
    /// the environment told none of them apart as an API does. A page that is asked for and a
    /// "not found" the step expects are the operation's own answers, and answers of that sort
    /// alone never add up to this.
    fn nothing_but_not_found_or_a_page(&self) -> bool {
        self.answers >= 2 && self.unnamed.len() >= 2 && self.of_kinds(&[answer::Unserved::NotFound, answer::Unserved::Page]) == self.answers
    }

    /// The environment gave no request of the run its operation's answer: every answer was
    /// of a kind a server gives a request it has no operation for, and at least two of them,
    /// to two addresses, were given to requests meant to work and are named by nothing. An
    /// answer that is named (a page that is asked for, a "not found" the step expects) is not
    /// held against the environment, so answers of that sort alone never add up to this.
    fn serves_nothing(&self) -> bool {
        self.unserved.values().sum::<usize>() == self.answers && self.held.len() >= 2
    }

    /// The answers were one response: one status, and for every answer that could have
    /// content, one media type and one content.
    fn one_response(&self) -> bool {
        self.statuses.len() == 1 && self.responses.len() <= 1
    }

    /// The answers were not all one response: the environment told requests apart.
    fn told_apart(&self) -> bool {
        !self.one_response()
    }

    /// What every request was answered with, for an environment that gave them all answers of
    /// the kinds a server gives a request it has no operation for: the one response, when it
    /// was one and the same (`in_which` is added to its description), or else the kinds the
    /// answers had.
    fn described(&self, in_which: &str) -> Option<String> {
        if self.one_response() {
            let (status, kind, bytes, _) = self.first.clone()?;
            return Some(format!(
                "one and the same response ({}{}, {bytes} bytes{in_which})",
                diff::status_label(status),
                if kind.is_empty() { String::new() } else { format!(", `{kind}`") }
            ));
        }
        let kinds: Vec<String> = self
            .unserved
            .keys()
            .map(|kind| match kind {
                answer::Unserved::NotFound => diff::status_label(404),
                answer::Unserved::MethodNotAllowed => diff::status_label(405),
                answer::Unserved::Redirect => "a redirect".to_string(),
                answer::Unserved::Page => "a web page".to_string(),
            })
            .collect();
        let (last, rest) = kinds.split_last()?;
        Some(if rest.is_empty() {
            format!("{last} and nothing else")
        } else {
            format!("{} or {last} and nothing else", rest.join(", "))
        })
    }
}

/// Why an answer with a success status is not the operation's answer, in words: who gave
/// it (`by`: both environments, or one), what came back, what was expected and on what that
/// expectation rests, and what to do.
fn not_the_operation_message(step: &str, by: &str, kind: Answer, basis: answer::Basis, observed: &Observed) -> String {
    let sent_as = observed.header("content-type").map(answer::as_sent).filter(|kind| !kind.is_empty());
    let shown = match &sent_as {
        Some(kind) => format!("{}, `{kind}`", observed.status),
        None => format!("{}, no content type", observed.status),
    };
    let what = match kind {
        Answer::Hollow => format!("an empty body ({shown}, 0 bytes)"),
        Answer::NotJson => format!("content that is not JSON ({shown})"),
        _ => format!("a web page ({shown})"),
    };
    let page = kind == Answer::Page;
    let against = match basis {
        answer::Basis::Description => "where the description says this operation returns JSON".to_string(),
        answer::Basis::Recording => "where the recording this request was imported from saw JSON".to_string(),
        answer::Basis::Undescribed => "which the description does not name among this operation's answers".to_string(),
        answer::Basis::Accept => "which the request's own `Accept` header does not ask for".to_string(),
        answer::Basis::Nothing => {
            "where nothing says this request returns one: it was sent asking for JSON (`Accept: application/json`), as every request is that names nothing else (the `Accept` header of a cURL command or of a recorded request is not imported)".to_string()
        }
    };
    let consequence = if page {
        "That is what a server does with an address it has no operation for, so the operation was not exercised."
    } else {
        "That is not the operation's answer, so the operation was not exercised."
    };
    let advice = match basis {
        answer::Basis::Description if page => {
            "Check that the environment URLs and the description's base path (`base_path` on the source) lead to the API."
        }
        answer::Basis::Description => {
            "Check that the environment URLs and the description's base path (`base_path` on the source) lead to the API, and that the request names a resource that exists; if the operation does answer this way, the description is what to correct."
        }
        answer::Basis::Recording => {
            "Check that the environment URLs lead to the API; if the request now answers this way on purpose, remove `recorded` from it."
        }
        answer::Basis::Undescribed => {
            "Check that the environment URLs and the description's base path (`base_path` on the source) lead to the API; if a page is what the operation returns, the description should name `text/html` for it."
        }
        _ => "Check that the environment URLs lead to the API. If a page is what this request returns, say so with an `Accept` header on the request (`headers: { Accept: text/html }`).",
    };
    // One environment only: the two answers compared equal because the comparison does not
    // look at what tells them apart (or, for a page, because only the other environment's
    // own headers ask for one).
    let one_sided = if by == "both environments" {
        ""
    } else {
        " The other environment's answer is not counted as one: it is another kind of answer, which the step's `compare` rules do not tell apart from this one, or a page that environment's own headers ask for."
    };
    format!("Step `{step}` was answered by {by} with {what}, {against}.{one_sided} {consequence} {advice}")
}

/// The `Accept` header a scenario itself gives a request: the step's own, or the one the
/// environment's `headers` put on every request. `None` when neither names one and the
/// request went out with the `Accept: application/json` every request gets. It is what
/// `answer::Asked::accept` is given, for a scenario's step and for the credential check's
/// requests alike.
fn own_accept(step: &Step, env: &Environment, prepared: &PreparedRequest) -> Option<String> {
    let named = step.request.headers.iter().any(|(name, _)| name.eq_ignore_ascii_case("accept"))
        || env.headers.keys().any(|name| name.eq_ignore_ascii_case("accept"));
    named
        .then(|| {
            prepared
                .headers
                .iter()
                .find(|(name, _)| name == "accept")
                .map(|(_, value)| value.clone())
        })
        .flatten()
}

struct Built {
    prepared: PreparedRequest,
    record: RequestRecord,
    /// An identifier in the request that only the baseline has, with no established counterpart.
    unresolved: Option<String>,
}

/// Resolves the identifiers a request names, for one environment.
///
/// A request written by hand, or recorded, names a resource by the identifier it has where it
/// was written: the baseline. Where each environment generated its own identifiers the
/// candidate knows that resource under another one. Only two places are looked at, a whole
/// segment of the address and a whole query value, and only as the scenario wrote them:
/// nothing that came from a variable, no header, no body, no part of a longer string, and
/// never the host or the credentials. A segment is replaced only by the candidate identifier
/// of an established pair, and the report shows both.
#[allow(clippy::type_complexity)]
fn resolve_identifiers(
    identity: Option<&crate::identity::IdentityMap>,
    request: &crate::scenario::RequestSpec,
    for_candidate: bool,
) -> (String, Vec<(String, Value)>, Vec<String>, Option<String>) {
    use crate::identity::Resolution;
    let Some(identity) = identity else {
        return (request.path.clone(), request.query.clone(), Vec::new(), None);
    };
    let mut resolved = Vec::new();
    let mut unresolved = None;
    let mut settle = |written: &str| -> Option<String> {
        if written.is_empty() || written.contains("{{") {
            return None;
        }
        match identity.resolve(written) {
            Resolution::Counterpart(counterpart, label) => {
                if for_candidate {
                    resolved.push(format!("`{written}` → `{counterpart}` ({label})"));
                    Some(counterpart)
                } else {
                    None
                }
            }
            Resolution::Unresolved => {
                unresolved.get_or_insert_with(|| written.to_string());
                None
            }
            Resolution::AsWritten => None,
        }
    };
    let (address, tail) = match request.path.split_once('?') {
        Some((address, tail)) => (address, Some(tail)),
        None => (request.path.as_str(), None),
    };
    let mut path: String = address
        .split('/')
        .map(|segment| settle(segment).unwrap_or_else(|| segment.to_string()))
        .collect::<Vec<_>>()
        .join("/");
    if let Some(tail) = tail {
        path.push('?');
        path.push_str(tail);
    }
    let query = request
        .query
        .iter()
        .map(|(name, value)| match value {
            Value::String(text) => (
                name.clone(),
                settle(text.as_str()).map(Value::String).unwrap_or_else(|| value.clone()),
            ),
            other => (name.clone(), other.clone()),
        })
        .collect();
    (path, query, resolved, unresolved)
}

fn build_request<T: Transport>(
    ctx: &Ctx<'_, T>,
    scenario: &Scenario,
    step: &Step,
    env: &Environment,
    vars: &Vars,
) -> Result<Built, TemplateError> {
    let scope = format!("{}\u{1f}{}", scenario.id, step.id);
    let tctx = template_context(scenario, vars, &ctx.nonce, ctx.config.generation.seed, &ctx.now, &scope);
    let request = &step.request;
    // What a request carries under a credential's name is learned from what a person wrote,
    // not from what a description made up (see `written_by_a_person`).
    let learns = written_by_a_person(scenario);

    // Where the scenario names a resource by the baseline's identifier, each environment is
    // asked for its own.
    let for_candidate = std::ptr::eq(env, &ctx.config.environments.candidate);
    let identity = ctx.config.comparison.identity.as_ref().map(|shared| shared.0.as_ref());
    let (resolved_path, resolved_query, mut resolved, unresolved) = resolve_identifiers(identity, request, for_candidate);
    // What is said about a resolved identifier never shows a value the address itself withholds.
    for ((name, written), (_, sent)) in request.query.iter().zip(&resolved_query) {
        if written != sent && ctx.redactor.is_sensitive_query(name) {
            for value in [written, sent] {
                for line in &mut resolved {
                    *line = crate::redact::without_value(line, &scalar_text(value));
                }
            }
        }
    }

    // Everything is rendered once, in two forms: what is sent, and what is written about it.
    // They differ only where a value that is withheld was substituted (see `template::withhold`).
    let encoded = |s: &str| utf8_percent_encode(s, PATH_VALUE).to_string();
    let path = tctx.render_text_shown(&resolved_path, &encoded)?;
    let mut query: Vec<(String, String)> = env.query.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    let mut shown_query = query.clone();
    for (name, value) in &resolved_query {
        // A generated value never replaces a query parameter the environment configures (an API key, for one).
        if scenario.source.kind == crate::scenario::SourceKind::Openapi && env.query.contains_key(name) {
            continue;
        }
        let rendered = tctx.render_json_shown(value)?;
        for (form, out) in [(rendered.sent, &mut query), (rendered.shown, &mut shown_query)] {
            match form {
                Value::Null => {}
                Value::Array(items) => {
                    for item in items {
                        out.push((name.clone(), scalar_text(&item)));
                    }
                }
                other => out.push((name.clone(), scalar_text(&other))),
            }
        }
    }
    // Credentials embedded in the environment URL are sent as Basic auth (unless `auth` is
    // configured) and never left in the request URL, where they would end up in logs.
    let (base_owned, url_credentials) = split_credentials(&env.url);
    let base = base_owned.trim_end_matches('/');
    let address = |path: &str, query: &[(String, String)]| {
        let mut url = format!("{base}{path}");
        if !query.is_empty() {
            let encoded: String = url::form_urlencoded::Serializer::new(String::new())
                .extend_pairs(query.iter())
                .finish();
            url.push(if url.contains('?') { '&' } else { '?' });
            url.push_str(&encoded);
        }
        url
    };
    let url = address(&path.sent, &query);
    // A value that is data (an example of a description, a recorded address, something an
    // environment returned) must not move the request out of the address the environment's
    // URL gives it.
    crate::template::check_destination(base, &path.sent, &path.shown, &url)?;

    let mut headers: Vec<(String, String)> = vec![("accept".to_string(), "application/json".to_string())];
    let mut set = |name: &str, value: String| {
        let lower = name.to_ascii_lowercase();
        headers.retain(|(k, _)| *k != lower);
        headers.push((lower, value));
    };
    for (name, value) in &env.headers {
        set(name, value.clone());
    }
    match &env.auth {
        Some(Auth::Bearer(token)) => set("authorization", format!("Bearer {token}")),
        Some(Auth::Basic { username, password }) => {
            let encoded = base64::engine::general_purpose::STANDARD.encode(format!("{username}:{password}"));
            set("authorization", format!("Basic {encoded}"));
        }
        Some(Auth::Header { name, value }) => set(name, value.clone()),
        None => {
            if let Some((username, password)) = &url_credentials {
                let encoded = base64::engine::general_purpose::STANDARD.encode(format!("{username}:{password}"));
                set("authorization", format!("Basic {encoded}"));
            }
        }
    }
    let mut record_body = None;
    let mut record_text = None;
    let body = match &request.body {
        Body::None => None,
        Body::Json(template) => {
            let rendered = tctx.render_json_shown(template)?;
            set("content-type", "application/json".to_string());
            let bytes = serde_json::to_vec(&rendered.sent).unwrap_or_default();
            if learns {
                ctx.redactor.learn_body(&rendered.sent);
            }
            record_body = Some(ctx.redactor.body(&rendered.shown));
            Some(bytes)
        }
        Body::Text(template) => {
            let rendered = tctx.render_text_shown(template, &|s| s.to_string())?;
            if learns {
                ctx.redactor.learn_form(&rendered.sent);
            }
            record_text = Some(ctx.redactor.text(&rendered.shown));
            Some(rendered.sent.into_bytes())
        }
    };
    // What the environment configures (credentials, fixed headers) is known to be right. A value
    // invented by the generator for a header the API description happens to declare is not, so it
    // never replaces one. A hand-written scenario may still override on purpose.
    let generated = scenario.source.kind == crate::scenario::SourceKind::Openapi;
    let mut configured: Vec<String> = env.headers.keys().map(|k| k.to_ascii_lowercase()).collect();
    match &env.auth {
        Some(Auth::Header { name, .. }) => configured.push(name.to_ascii_lowercase()),
        Some(_) => configured.push("authorization".to_string()),
        None if url_credentials.is_some() => configured.push("authorization".to_string()),
        None => {}
    }
    // Headers whose written form differs from what is sent.
    let mut shown_headers: Vec<(String, String)> = Vec::new();
    for (name, value) in &request.headers {
        if generated && configured.contains(&name.to_ascii_lowercase()) {
            continue;
        }
        let rendered = tctx.render_text_shown(value, &|s| s.to_string())?;
        if rendered.shown != rendered.sent {
            shown_headers.push((name.to_ascii_lowercase(), rendered.shown));
        }
        set(name, rendered.sent);
    }
    // What this request carries under a credential's name is not written anywhere else either,
    // nor is anything it read from the process environment.
    if learns {
        ctx.redactor.learn_query(&query);
        ctx.redactor.learn_headers(&headers);
    }
    for value in tctx.environment_values() {
        ctx.redactor.learn_secret(&value);
    }
    let recorded_headers: Vec<(String, String)> = headers
        .iter()
        .map(|(name, value)| match shown_headers.iter().rev().find(|(shown, _)| shown == name) {
            Some((_, shown)) => (name.clone(), shown.clone()),
            None => (name.clone(), value.clone()),
        })
        .collect();

    // The address exactly as the scenario wrote it, when what was sent differs.
    let written = if resolved.is_empty() {
        None
    } else {
        let as_written = tctx.render_text_shown(&request.path, &encoded)?.shown;
        Some(ctx.redactor.url(&format!("{base}{as_written}")))
    };
    let record = RequestRecord {
        method: request.method.clone(),
        url: ctx.redactor.url(&address(&path.shown, &shown_query)),
        headers: ctx.redactor.headers(&recorded_headers),
        body: record_body,
        body_text: record_text,
        written,
        resolved,
    };
    Ok(Built {
        prepared: PreparedRequest {
            method: request.method.clone(),
            url,
            headers,
            body,
        },
        record,
        unresolved,
    })
}

/// The context a scenario's templates are rendered in. Text that a person wrote for Parity (a
/// workflow, a request file, parity.yaml) may read the process environment with `$env`. Text
/// that came from an API description or a collection may not: it is data.
fn template_context<'a>(scenario: &Scenario, vars: &'a Vars, run: &'a str, seed: u64, now: &'a str, scope: &'a str) -> TemplateContext<'a> {
    let context = TemplateContext::new(vars, run, seed, now, scope);
    match scenario.source.kind {
        crate::scenario::SourceKind::Workflow | crate::scenario::SourceKind::Request => context,
        crate::scenario::SourceKind::Openapi | crate::scenario::SourceKind::Postman => context.without_process_environment(),
    }
}

/// Whether a request was written by a person for Parity (a workflow, a request file) or
/// comes from a collection a person keeps, as opposed to being generated from an API
/// description. What a description supplies (an example, a default, a value of an
/// enumeration) is data and the vocabulary of the API: it is never read as a template, and
/// it is not learned as a credential because of the name of the parameter it fills.
fn written_by_a_person(scenario: &Scenario) -> bool {
    scenario.source.kind != crate::scenario::SourceKind::Openapi
}

/// Whether the value an item of a list would give a path parameter is one that is never put
/// in an address. It is decided by place, not by what the value is made of or by what the run
/// has seen so far: the parameter is named as a secret, or the member of the listed item that
/// would fill it sits at a redacted place of the list's own answer (a path the configuration
/// lists, a member named as a secret, anything below either), as recorded once while identity
/// was established. The place is the item's own: a member of the same name elsewhere in the
/// answer holds another value and says nothing about it. A number, a short code and a long
/// token are refused alike, and the answer is the same on every run, for both environments,
/// and for every replay of the request. Besides: a value that is a credential the
/// configuration gave the run, which is known before anything is sent.
fn withheld_binding<T: Transport>(ctx: &Ctx<'_, T>, binding: &crate::scenario::Binding) -> bool {
    if ctx.redactor.is_sensitive_field(&binding.param) {
        return true;
    }
    let Some(identity) = &ctx.config.comparison.identity else {
        return false;
    };
    let Some(member) = identity.0.existing_member_for(&binding.collection, &binding.param) else {
        return false;
    };
    let Some((b, c)) = identity.0.existing_for(&binding.collection, &binding.param) else {
        return ctx.redactor.is_sensitive_field(member);
    };
    ctx.redactor.withholds_member_of(&binding.collection, member, [&b, &c])
        || [b, c].iter().any(|value| ctx.redactor.is_configured_secret(&scalar_text(value)))
}

/// Splits `https://user:pass@host` into the bare URL and its credentials.
fn split_credentials(raw: &str) -> (String, Option<(String, String)>) {
    match url::Url::parse(raw) {
        Ok(mut parsed) if !parsed.username().is_empty() || parsed.password().is_some() => {
            let decode = |s: &str| percent_encoding::percent_decode_str(s).decode_utf8_lossy().into_owned();
            let credentials = (decode(parsed.username()), decode(parsed.password().unwrap_or_default()));
            let _ = parsed.set_username("");
            let _ = parsed.set_password(None);
            (parsed.to_string(), Some(credentials))
        }
        _ => (raw.to_string(), None),
    }
}

fn scalar_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn observe(raw: &RawResponse) -> Observed {
    let mut headers: Vec<(String, String)> = Vec::new();
    for (name, value) in &raw.headers {
        let lower = name.to_ascii_lowercase();
        match headers.iter_mut().find(|(k, _)| *k == lower) {
            Some((_, existing)) => {
                existing.push_str(", ");
                existing.push_str(value);
            }
            None => headers.push((lower, value.clone())),
        }
    }
    let content_type = headers
        .iter()
        .find(|(k, _)| k == "content-type")
        .map(|(_, v)| v.to_ascii_lowercase())
        .unwrap_or_default();
    let body = if raw.body.is_empty() {
        ObservedBody::Empty
    } else {
        match std::str::from_utf8(&raw.body) {
            Ok(text) => {
                let looks_json = content_type.contains("json") || matches!(text.trim_start().as_bytes().first(), Some(b'{') | Some(b'['));
                match looks_json.then(|| serde_json::from_str::<Value>(text).ok()).flatten() {
                    Some(json) => ObservedBody::Json(json),
                    None => ObservedBody::Text(text.to_string()),
                }
            }
            Err(_) => ObservedBody::Binary(raw.body.len(), hex::encode(Sha256::digest(&raw.body))),
        }
    };
    Observed {
        status: raw.status,
        headers,
        body,
    }
}

/// Whether a request path ends in a name that marks its answer as a secret.
fn secret_endpoint(path: &str) -> bool {
    let last = path
        .split(['?', '#'])
        .next()
        .unwrap_or_default()
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or_default();
    !last.is_empty() && !last.contains('{') && crate::redact::is_default_sensitive_field(last)
}

fn response_record<T: Transport>(ctx: &Ctx<'_, T>, raw: &RawResponse, observed: &Observed) -> ResponseRecord {
    let limit = ctx.config.report.max_body_bytes;
    let truncated = raw.body.len() > limit;
    let (body, body_text) = if truncated {
        (None, None)
    } else {
        match &observed.body {
            ObservedBody::Json(v) => (Some(ctx.redactor.body(v)), None),
            ObservedBody::Text(t) => (None, Some(ctx.redactor.text(t))),
            ObservedBody::Binary(len, hash) => (None, Some(format!("<{len} bytes of binary data, sha256:{hash}>"))),
            ObservedBody::Empty => (None, None),
        }
    };
    ResponseRecord {
        status: raw.status,
        headers: ctx.redactor.headers(&observed.headers),
        body,
        body_text,
        body_bytes: raw.body.len(),
        truncated,
        withheld: false,
        duration_ms: raw.duration.as_millis() as u64,
    }
}

fn extract_value(from: &ExtractFrom, observed: &Observed) -> Option<Value> {
    match from {
        ExtractFrom::Body(path) => observed.json().and_then(|body| path.first(body)).filter(|v| !v.is_null()).cloned(),
        ExtractFrom::Header(name) => observed.header(name).map(|v| Value::String(v.to_string())),
        ExtractFrom::Status => Some(Value::from(observed.status)),
    }
}

fn describe_extract(from: &ExtractFrom) -> String {
    match from {
        ExtractFrom::Body(path) => path.to_string(),
        ExtractFrom::Header(name) => format!("header {name}"),
        ExtractFrom::Status => "status".to_string(),
    }
}

async fn send<T: Transport>(
    ctx: &Ctx<'_, T>,
    side: Side,
    request: &PreparedRequest,
    teardown: bool,
) -> Result<RawResponse, TransportError> {
    // An environment that is not there is not asked again.
    ctx.reach.enter(side).await?;
    ctx.requests.fetch_add(1, Ordering::SeqCst);
    let result = if teardown {
        // Teardown still runs after cancellation, but is not allowed to hang the exit.
        match tokio::time::timeout(
            TEARDOWN_GRACE.max(Duration::from_millis(ctx.config.execution.timeout_ms.min(5_000))),
            ctx.transport.send(side, request),
        )
        .await
        {
            Ok(result) => result,
            Err(_) => Err(TransportError::new(TransportErrorKind::Timeout, "teardown request timed out")),
        }
    } else {
        tokio::select! {
            result = ctx.transport.send(side, request) => result,
            _ = ctx.cancel.cancelled() => Err(TransportError::new(TransportErrorKind::Cancelled, "cancelled")),
        }
    };
    // Every answer, whoever asked for it: what it holds at a redacted place is a value the
    // report must not carry anywhere else either.
    if let Ok(raw) = &result {
        ctx.redactor.learn_response(&raw.headers, &raw.body);
    }
    if ctx.reach.record(side, &result) {
        ask_its_own_address(ctx, side).await;
    }
    result
}

fn transport_abort(baseline: Option<&TransportError>, candidate: Option<&TransportError>) -> Abort {
    let kind_of = |e: &TransportError| e.kind;
    let first = baseline.or(candidate).expect("at least one side failed");
    if kind_of(first) == TransportErrorKind::Cancelled || candidate.map(kind_of) == Some(TransportErrorKind::Cancelled) {
        return Abort {
            outcome: Outcome::Skipped,
            code: ReasonCode::Cancelled,
            message: "The run was cancelled.".to_string(),
        };
    }
    let too_large = [baseline, candidate]
        .into_iter()
        .flatten()
        .find(|e| e.kind == TransportErrorKind::TooLarge);
    if let Some(e) = too_large {
        return Abort {
            outcome: Outcome::Inconclusive,
            code: ReasonCode::ResponseTooLarge,
            message: format!("Not compared: {}.", e.message),
        };
    }
    let all_timeouts = [baseline, candidate]
        .into_iter()
        .flatten()
        .all(|e| e.kind == TransportErrorKind::Timeout);
    let (code, message) = match (baseline, candidate) {
        (Some(b), Some(c)) => (
            if all_timeouts {
                ReasonCode::Timeout
            } else {
                ReasonCode::BothUnreachable
            },
            format!("Both environments failed — baseline: {}; candidate: {}.", b.message, c.message),
        ),
        (Some(b), None) => (
            if all_timeouts {
                ReasonCode::Timeout
            } else {
                ReasonCode::BaselineUnreachable
            },
            format!(
                "The baseline environment failed: {}. The candidate responded, so nothing can be compared.",
                b.message
            ),
        ),
        (None, Some(c)) => (
            if all_timeouts {
                ReasonCode::Timeout
            } else {
                ReasonCode::CandidateUnreachable
            },
            format!(
                "The candidate environment failed: {}. This is an infrastructure failure, not a behavioural result.",
                c.message
            ),
        ),
        (None, None) => unreachable!(),
    };
    Abort {
        outcome: Outcome::Error,
        code,
        message,
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_step<T: Transport>(
    ctx: &Ctx<'_, T>,
    scenario: &Scenario,
    phase: Phase,
    step: &Step,
    rules: &CompiledComparison,
    vars_b: &mut Vars,
    vars_c: &mut Vars,
    corr: &mut Correlation,
) -> Executed {
    let environments = &ctx.config.environments;
    let teardown = phase == Phase::Teardown;
    let mut result = StepResult {
        id: step.id.clone(),
        name: step.name.clone(),
        phase,
        compared: step.compare,
        expected_status: step.expect_status.clone().unwrap_or_default(),
        outcome: Outcome::Unchanged,
        reason: None,
        baseline: None,
        candidate: None,
        differences: Vec::new(),
        extracted: None,
        normalized: None,
    };
    let done = |result: StepResult, abort: Option<Abort>| Executed {
        result,
        abort,
        unmet: Vec::new(),
        baseline_observed: None,
        candidate_observed: None,
        judged: None,
    };

    // A step that needs the identifier of a resource an earlier request of the scenario may
    // create, where that request created none (the application rejected it): there is nothing
    // to read back or to clean up, and that is not a failure of the scenario.
    if let Some(name) = uncreated(scenario, step, &|name| vars_b.contains_key(name) && vars_c.contains_key(name)) {
        let nowhere = !vars_b.contains_key(name) && !vars_c.contains_key(name);
        result.outcome = Outcome::Skipped;
        result.reason = Some(format!(
            "Not sent: no identifier of a created resource came back from {}, so there is no `{name}` to ask for.",
            if nowhere { "either environment" } else { "one of the environments" }
        ));
        return done(result, None);
    }

    // 1. Build each side's request from its own context.
    let built_b = build_request(ctx, scenario, step, &environments.baseline, vars_b);
    let built_c = build_request(ctx, scenario, step, &environments.candidate, vars_c);
    let (built_b, built_c) = match (built_b, built_c) {
        (Ok(b), Ok(c)) => (b, c),
        (b, c) => {
            let mut parts = Vec::new();
            for (name, side) in [("baseline", &b), ("candidate", &c)] {
                if let Err(e) = side {
                    parts.push(format!("{name}: {e}"));
                }
            }
            let message = format!("Step `{}` could not be built — {}.", step.name, parts.join("; "));
            for (slot, side) in [(&mut result.baseline, b), (&mut result.candidate, c)] {
                *slot = Some(match side {
                    Ok(built) => Exchange {
                        request: Some(built.record),
                        response: None,
                        error: None,
                    },
                    Err(e) => Exchange {
                        request: None,
                        response: None,
                        error: Some(ExchangeError {
                            kind: TransportErrorKind::Template,
                            message: e.to_string(),
                        }),
                    },
                });
            }
            result.outcome = if teardown { Outcome::Skipped } else { Outcome::Inconclusive };
            result.reason = Some(message.clone());
            return done(
                result,
                Some(Abort {
                    outcome: Outcome::Inconclusive,
                    code: ReasonCode::TemplateError,
                    message,
                }),
            );
        }
    };

    // A request that names a resource by an identifier only the baseline has, with nothing
    // saying which of the candidate's resources that is: sending it to the candidate would get
    // "not found", and calling that a change would be blaming the candidate for the identifier.
    if let Some(identifier) = built_b.unresolved.clone().or_else(|| built_c.unresolved.clone()) {
        let message = format!(
            "Step `{}` names a resource by the identifier `{}`, which the baseline generated for itself. Nothing establishes which of the candidate's resources is the same one, so the request was not sent to either. Declare what identifies the resource under `identity.resources` (a key is proposed where one is evident: `parity rules`), or state the pair under `identity.map`.",
            step.name,
            ctx.redactor.text(&identifier)
        );
        result.baseline = Some(Exchange {
            request: Some(built_b.record),
            response: None,
            error: None,
        });
        result.candidate = Some(Exchange {
            request: Some(built_c.record),
            response: None,
            error: None,
        });
        result.outcome = if teardown { Outcome::Skipped } else { Outcome::Inconclusive };
        result.reason = Some(message.clone());
        return done(
            result,
            Some(Abort {
                outcome: Outcome::Inconclusive,
                code: ReasonCode::IdentityUnresolved,
                message,
            }),
        );
    }

    // 2. Send both, concurrently.
    let (raw_b, raw_c) = tokio::join!(
        send(ctx, Side::Baseline, &built_b.prepared, teardown),
        send(ctx, Side::Candidate, &built_c.prepared, teardown)
    );
    let observed_b = raw_b.as_ref().ok().map(observe);
    let observed_c = raw_c.as_ref().ok().map(observe);
    let exchange = |record: RequestRecord, raw: &Result<RawResponse, TransportError>, observed: &Option<Observed>| Exchange {
        request: Some(record),
        response: match (raw, observed) {
            (Ok(raw), Some(observed)) => Some(response_record(ctx, raw, observed)),
            _ => None,
        },
        error: raw.as_ref().err().map(|e| ExchangeError {
            kind: e.kind,
            message: ctx.redactor.text(&e.message),
        }),
    };
    result.baseline = Some(exchange(built_b.record, &raw_b, &observed_b));
    result.candidate = Some(exchange(built_c.record, &raw_c, &observed_c));
    // An endpoint named like a secret that answers in plain text (`/user/gpg_key_token`) returns
    // the secret itself, with no member name to mark it. It is withheld like one.
    let secret_text = secret_endpoint(&step.request.path);
    if secret_text {
        for observed in [&observed_b, &observed_c].into_iter().flatten() {
            if let ObservedBody::Text(text) = &observed.body {
                ctx.redactor.learn(text.trim());
            }
        }
        for side in [&mut result.baseline, &mut result.candidate] {
            if let Some(text) = side.as_mut().and_then(|e| e.response.as_mut()).and_then(|r| r.body_text.as_mut()) {
                *text = crate::redact::REDACTED.to_string();
            }
        }
    }

    // What each answer is measured against: what the step's source knows of its operation,
    // and what the step itself says. The one classification every judgement of "success"
    // below rests on.
    let expected = |status: u16| step.expect_status.as_ref().is_some_and(|list| list.contains(&status));
    let accepts = [
        own_accept(step, &environments.baseline, &built_b.prepared),
        own_accept(step, &environments.candidate, &built_c.prepared),
    ];
    // A header named for comparison that both answers carry: something of the answer besides
    // its status was compared.
    let headers_compared = match (&observed_b, &observed_c) {
        (Some(b), Some(c)) => rules
            .headers
            .iter()
            .any(|name| b.header(name).is_some() && c.header(name).is_some()),
        _ => false,
    };
    let asked = |side: usize, status: u16| Asked {
        method: &step.request.method,
        accept: accepts[side].as_deref(),
        promise: &step.promise,
        headers_compared,
        body_compared: rules.body != crate::config::BodyMode::Ignore,
        named: expected(status),
    };
    // Every answer is taken note of here, for what can only be said of the run as a whole,
    // before anything decides what becomes of the step. A step that ends below without being
    // compared (one environment refused it and the check made before the run did not show it
    // accepting its credentials, one did not answer, a status that says nothing about
    // behaviour, a request made to clean up) was answered all the same: an environment that
    // refused one request and gave the rest one "not found" did not give every request one
    // response.
    {
        let meant_to_work = scenario.expects == crate::scenario::Expectation::Success;
        let mut seen = ctx.seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        for (side, prepared, raw, observed) in [
            (0, &built_b.prepared, &raw_b, &observed_b),
            (1, &built_c.prepared, &raw_c, &observed_c),
        ] {
            if let (Ok(raw), Some(observed)) = (raw, observed) {
                let asked = asked(side, observed.status);
                // What the answer is, whether or not the step compares its content: an
                // environment that answers with the operation's document serves the
                // operation, also where the step looks at the status alone.
                let whole = Asked {
                    body_compared: true,
                    ..asked
                };
                let class = answer::classify(&whole, observed);
                seen.sides[side].record(prepared, raw, observed, &asked, class, !teardown, meant_to_work);
            }
        }
    }

    let (observed_b, observed_c) = match (observed_b, observed_c) {
        (Some(b), Some(c)) => (b, c),
        _ => {
            let abort = transport_abort(raw_b.as_ref().err(), raw_c.as_ref().err());
            result.outcome = if teardown { Outcome::Unchanged } else { abort.outcome };
            result.reason = Some(abort.message.clone());
            return done(result, Some(abort));
        }
    };
    if teardown {
        return done(result, None);
    }

    // 3. Responses that say nothing about behaviour.
    let infra = |status: u16| ctx.config.execution.infrastructure_statuses.contains(&status) && !expected(status);
    if infra(observed_b.status) || infra(observed_c.status) {
        let which = match (infra(observed_b.status), infra(observed_c.status)) {
            (true, true) => format!(
                "both environments (baseline {}, candidate {})",
                observed_b.status, observed_c.status
            ),
            (true, false) => format!("the baseline ({})", diff::status_label(observed_b.status)),
            _ => format!("the candidate ({})", diff::status_label(observed_c.status)),
        };
        let message = format!(
            "Step `{}` hit a gateway/availability error in {which}. Treated as an infrastructure failure, not a behavioural result.",
            step.name
        );
        result.outcome = Outcome::Error;
        result.reason = Some(message.clone());
        return done(
            result,
            Some(Abort {
                outcome: Outcome::Error,
                code: ReasonCode::GatewayError,
                message,
            }),
        );
    }
    let limited = |status: u16| status == 429 && !expected(status);
    if limited(observed_b.status) || limited(observed_c.status) {
        let message = format!(
            "Step `{}` was rate limited (429). Lower execution.concurrency or raise the test environment's limits.",
            step.name
        );
        result.outcome = Outcome::Inconclusive;
        result.reason = Some(message.clone());
        return done(
            result,
            Some(Abort {
                outcome: Outcome::Inconclusive,
                code: ReasonCode::RateLimited,
                message,
            }),
        );
    }
    let rejected = |status: u16| matches!(status, 401 | 403) && !expected(status);
    if rejected(observed_b.status) && rejected(observed_c.status) {
        let message = format!(
            "Step `{}` was rejected by both environments ({} / {}), so the behaviour behind authentication was never exercised. \
             Check `auth` for each environment; if this response is the behaviour under test, declare it with `expect: {{ status: {} }}`.",
            step.name, observed_b.status, observed_c.status, observed_b.status
        );
        result.outcome = Outcome::Inconclusive;
        result.reason = Some(message.clone());
        return done(
            result,
            Some(Abort {
                outcome: Outcome::Inconclusive,
                code: ReasonCode::AuthRejected,
                message,
            }),
        );
    }

    // Not where the check made before the run showed the refusing environment accepting its
    // credentials: its refusal here is then a difference in what it does, and is compared as one.
    let refusing = usize::from(rejected(observed_c.status));
    if step.expect_status.is_none() && rejected(observed_b.status) != rejected(observed_c.status) && !ctx.accepts_credentials[refusing] {
        // One side lets the request in and the other does not. Far more often a credential or
        // permission that differs between the environments than a change in behaviour, and the
        // bodies behind it were never comparable. Declaring the status makes it the behaviour under test.
        let (who, other, status, other_status) = if rejected(observed_c.status) {
            ("candidate", "baseline", observed_c.status, observed_b.status)
        } else {
            ("baseline", "candidate", observed_b.status, observed_c.status)
        };
        let message = format!(
            "Step `{}` was rejected by the {who} only ({status}) while the {other} answered {other_status}. \
             Check `auth` for the {who} environment. If this rejection is the change under test, declare it with `expect: {{ status: {other_status} }}` and it will be reported as a difference.",
            step.name
        );
        result.outcome = Outcome::Inconclusive;
        result.reason = Some(message.clone());
        return done(
            result,
            Some(Abort {
                outcome: Outcome::Inconclusive,
                code: ReasonCode::CredentialsRejected,
                message,
            }),
        );
    }

    let (asked_b, asked_c) = (asked(0, observed_b.status), asked(1, observed_c.status));
    let (baseline, candidate) = (answer::classify(&asked_b, &observed_b), answer::classify(&asked_c, &observed_c));
    // The same two answers, measured as if the step named no status: whether what makes them
    // a success is the operation's own promise, or only the name.
    let unnamed = |asked: &Asked<'_>, observed: &Observed| answer::classify(&Asked { named: false, ..*asked }, observed);
    let judged = Judged {
        baseline,
        candidate,
        basis: answer::basis(&asked_b, observed_b.status),
        body_left_out: !asked_b.body_compared
            && !(matches!(observed_b.body, ObservedBody::Empty) && matches!(observed_c.body, ObservedBody::Empty)),
        by_name: success(answer::worse(baseline, candidate))
            && !success(answer::worse(unnamed(&asked_b, &observed_b), unnamed(&asked_c, &observed_c))),
    };

    // A page from both environments where the description says the operation returns JSON.
    // Servers that also host a web application answer any address they do not know with its
    // front page and a 200, so two pages say that the address is wrong (a base path,
    // usually), and nothing about the operation.
    //
    // The scenario stops here only where it always did: where the description gives the
    // schema of the document the operation's first success returns, which is what the engine
    // read of a description before it read every declared response. There, two pages have
    // always been "not the operation" and never a change, whether or not they are the same
    // page, and a page that carries a token of its own on every request must not become one.
    //
    // Everywhere else the step is compared, and the scenario goes on to its next step, as it
    // always did. Two pages that differ are reported as differing: a recording saw one answer
    // from one environment once, where nothing is known nothing is promised, and a
    // description that names JSON in another way was never read as a reason to pass over a
    // difference. The same page from both compares equal, and the scenario is found not to be
    // a comparison of its operation once all of it has run (`not_reached`): a step after the
    // page that fails alike in both environments is then seen, as it always was, and counted
    // as the equal error it is.
    let both_pages_where_json_is_described = judged.baseline == Answer::Page
        && judged.candidate == Answer::Page
        && judged.basis == answer::Basis::Description
        && answer::basis(&asked_c, observed_c.status) == answer::Basis::Description;
    if both_pages_where_json_is_described && step.promise.schema_of_first_success {
        let differ = match (&raw_b, &raw_c) {
            (Ok(raw_b), Ok(raw_c)) => raw_b.body != raw_c.body,
            _ => false,
        };
        let mut message = not_the_operation_message(&step.name, "both environments", Answer::Page, judged.basis, &observed_b);
        // Not compared, and still said: the two pages are not one page.
        if differ {
            message.push_str(" The two pages are not identical; they were not compared, because neither is this operation's answer.");
        }
        ctx.seen
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .not_reached
            .push(Unreached {
                kind: Answer::Page,
                promised: true,
                both: true,
                differ,
            });
        result.outcome = Outcome::Inconclusive;
        result.reason = Some(message.clone());
        return done(
            result,
            Some(Abort {
                outcome: Outcome::Inconclusive,
                code: ReasonCode::NotTheOperation,
                message,
            }),
        );
    }

    let mut abort: Option<Abort> = None;
    let mut unmet = Vec::new();

    let mut extraction_failure: Option<String> = None;
    // A request built from an identifier this scenario created, answered by both environments
    // with success, is what confirms that identifier: each environment has used its own.
    let succeeded = |observed: &Observed| (200..300).contains(&observed.status);
    if succeeded(&observed_b) && succeeded(&observed_c) {
        corr.confirm();
    }
    // Where the resource a request created is addressed in each environment: below the
    // address the request was sent to, under the identifier that environment issued.
    let addresses = |b: &Value, c: &Value| {
        let address = |prepared: &PreparedRequest, env: &Environment, id: &Value| {
            request_path(prepared, env).map(|path| format!("{}/{}", path.trim_end_matches('/'), scalar_text(id)))
        };
        address(&built_b.prepared, &environments.baseline, b).zip(address(&built_c.prepared, &environments.candidate, c))
    };
    // 4. Extract variables — each side from its own response, into its own context. This happens
    //    before comparing so the values generated by this very step are already correlated.
    if !step.extract.is_empty() {
        let mut extracted = Extracted::default();
        let mut missing: Vec<String> = Vec::new();
        for (name, spec) in &step.extract {
            // The identifier of a created resource exists only where the request succeeded.
            let take = |observed: &Observed| match &spec.created {
                Some(_) if !succeeded(observed) => None,
                _ => extract_value(&spec.from, observed),
            };
            let value_b = take(&observed_b);
            let value_c = take(&observed_c);
            // Where the value comes from decides whether it may be written: a redacted place
            // of the answer, a redacted header, an answer that is itself a secret, or a
            // variable named as one. From here on the variable is withheld wherever it is used.
            let withheld = |observed: &Observed| {
                secret_text
                    || ctx.redactor.is_sensitive_field(name)
                    || match &spec.from {
                        ExtractFrom::Body(path) => observed
                            .json()
                            .is_some_and(|body| path.first(body) != path.first(&ctx.redactor.body(body))),
                        ExtractFrom::Header(header) => ctx.redactor.is_sensitive_header(header),
                        ExtractFrom::Status => false,
                    }
            };
            let withheld = withheld(&observed_b) || withheld(&observed_c);
            if let (Some(b), Some(c)) = (&value_b, &value_c) {
                match &spec.created {
                    _ if !spec.correlate => {}
                    // What a workflow captured: the same value wherever the two meet.
                    None => corr.add(name, b, c),
                    // What this request created: the same resource where its identifier is
                    // expected, once a later request confirms it. A value the request itself
                    // supplied was created by neither environment, and is compared as it is;
                    // the resource it names was still created from whatever this request was
                    // built from, and a later request for it is built from that too. Where
                    // only one environment answered with a number the request carried, it
                    // is in doubt which of the two this is.
                    Some(kind) => {
                        let pointer = match &spec.from {
                            ExtractFrom::Body(path) => path.to_concrete().unwrap_or_default(),
                            _ => Vec::new(),
                        };
                        let given = (supplied(&pointer, &built_b.prepared, b), supplied(&pointer, &built_c.prepared, c));
                        match Origin::of(given) {
                            Origin::Given => corr.chosen(name),
                            Origin::Issued => {
                                corr.created(name, b, c, pointer, Some(kind), addresses(b, c));
                            }
                            Origin::Doubt(by_baseline) => {
                                corr.doubted(name, b, c, pointer, Some(kind), addresses(b, c), by_baseline);
                            }
                        }
                    }
                }
            }
            for (side, value, vars, out) in [
                ("baseline", value_b, &mut *vars_b, &mut extracted.baseline),
                ("candidate", value_c, &mut *vars_c, &mut extracted.candidate),
            ] {
                match value {
                    Some(v) => {
                        let shown = if withheld {
                            if let Value::String(text) = &v {
                                ctx.redactor.learn(text);
                            }
                            crate::template::withhold(vars, name);
                            Value::String(crate::redact::REDACTED.to_string())
                        } else {
                            ctx.redactor.body(&v)
                        };
                        out.insert(name.clone(), shown);
                        vars.insert(name.clone(), v);
                    }
                    None if spec.optional => {}
                    None => missing.push(format!("`{name}` ({}) from the {side} response", describe_extract(&spec.from))),
                }
            }
        }
        result.extracted = Some(extracted);
        if !missing.is_empty() {
            extraction_failure = Some(format!(
                "Step `{}` could not extract {}; later steps depend on it.",
                step.name,
                missing.join(" and ")
            ));
        }
    }
    // A request that both environments answered `201 Created` created a resource in each,
    // whatever source the scenario came from. Where each issued its own identifier and the
    // scenario captures it nowhere, no later request can confirm it: the two are recorded as
    // what this request created, so that they are reported as that and not as a change of
    // behaviour. Nothing else in the scenario is settled by them, and a pair that is
    // established for the identifier (stated, declared, in the identity map) comes before
    // them. An environment that answered with an identifier its own request carried issued
    // none: one that is a segment of its address, one its body held at the same member, or
    // one its query or body carried as one of the scenario's variables. Where both did, or
    // what was carried is a text that cannot match by chance, nothing is recorded, and the
    // answer is compared as it is. Where only one environment answered with a number it was sent, that
    // is the resource the request named or a new one whose number happens to match, and it
    // is recorded as that doubt: neither a create each environment numbered for itself, nor
    // a change. (A segment of the address is taken as proof by itself.)
    if step.compare && step.request.method.eq_ignore_ascii_case("POST") && observed_b.status == 201 && observed_c.status == 201 {
        if let (Some(Value::Object(b)), Some(Value::Object(c))) = (observed_b.json(), observed_c.json()) {
            if let Ok(Some(member)) = crate::identity::id_member(b, &ctx.config.identity.fields) {
                let pointer = vec![crate::jsonpath::PathElem::Key(member.to_string())];
                let captured = step
                    .extract
                    .values()
                    .any(|spec| matches!(&spec.from, ExtractFrom::Body(path) if path.to_concrete().as_deref() == Some(pointer.as_slice())));
                if let (false, Some(x), Some(y)) = (captured, b.get(member), c.get(member)) {
                    let addressed = addressed_with(&built_b.prepared, &environments.baseline, x)
                        || addressed_with(&built_c.prepared, &environments.candidate, y);
                    let given = |prepared: &PreparedRequest, value: &Value| {
                        supplied(&pointer, prepared, value).max(named_with(&step.request, prepared, value))
                    };
                    match Origin::of((given(&built_b.prepared, x), given(&built_c.prepared, y))) {
                        _ if addressed => {}
                        Origin::Given => {}
                        Origin::Issued => {
                            corr.created("", x, y, pointer, None, addresses(x, y));
                        }
                        Origin::Doubt(by_baseline) => {
                            corr.doubted("", x, y, pointer, None, addresses(x, y), by_baseline);
                        }
                    }
                }
            }
        }
    }

    // 5. Compare.
    if step.compare {
        let (mut differences, normalized) = diff::compare_tallied(&observed_b, &observed_c, rules, corr);
        if !normalized.is_empty() {
            result.normalized = Some(normalized);
        }
        if secret_text {
            let both_present = matches!((&observed_b.body, &observed_c.body), (ObservedBody::Text(b), ObservedBody::Text(c)) if !b.trim().is_empty() && !c.trim().is_empty());
            // Each environment issues its own. Compared by presence only where a person said
            // so: `normalize: [secrets]`, or an approved `secret` rule for this operation.
            // Otherwise two different secrets are reported, as unsettled and without their values.
            let rule = rules
                .approved_at(&[])
                .filter(|(_, kind, _)| *kind == crate::rules::RuleKind::Secret)
                .map(|(id, _, _)| id.to_string());
            let differs = |d: &Difference| both_present && d.location == diff::Location::Body && d.kind == DifferenceKind::BodyChanged;
            if rules.secrets_by_presence || rule.is_some() {
                let before = differences.len();
                differences.retain(|d| !differs(d));
                if differences.len() < before {
                    let counts = result.normalized.get_or_insert_with(Default::default);
                    match rule {
                        Some(id) => *counts.approved.entry(id).or_default() += 1,
                        None => counts.secrets += 1,
                    }
                }
            } else {
                for difference in differences.iter_mut().filter(|d| differs(d)) {
                    difference.unsettled = Some(diff::Unsettled::Secret);
                    difference.message = "The answer is a secret (the address is named as one) and differs between the environments. Each environment normally issues its own, which cannot be told from a change here.".to_string();
                }
            }
            for difference in differences.iter_mut().filter(|d| d.location == diff::Location::Body) {
                for value in [&mut difference.baseline, &mut difference.candidate].into_iter().flatten() {
                    if value.is_string() {
                        *value = Value::String(crate::redact::REDACTED.to_string());
                    }
                }
                difference.redacted = true;
            }
        }
        if let Some(list) = &step.expect_status {
            let (ok_b, ok_c) = (list.contains(&observed_b.status), list.contains(&observed_c.status));
            let wanted = list.iter().map(|s| s.to_string()).collect::<Vec<_>>().join(" or ");
            if ok_b != ok_c && !differences.iter().any(|d| d.kind == DifferenceKind::StatusChanged) {
                differences.push(assertion_difference(&format!("status is {wanted}"), "status", ok_b, ok_c));
            } else if !ok_b && !ok_c {
                unmet.push(format!(
                    "Step `{}` expected status {wanted} but got {} in the baseline and {} in the candidate, so the intended behaviour was not exercised.",
                    step.name, observed_b.status, observed_c.status
                ));
            }
        }
        for assertion in &step.assertions {
            let (ok_b, ok_c) = (assertion.evaluate(observed_b.json()), assertion.evaluate(observed_c.json()));
            if ok_b != ok_c {
                differences.push(assertion_difference(&assertion.describe(), assertion.path.as_str(), ok_b, ok_c));
            } else if !ok_b {
                unmet.push(format!(
                    "Step `{}`: assertion `{}` fails in both environments.",
                    step.name,
                    assertion.describe()
                ));
            }
        }
        for difference in &mut differences {
            ctx.redactor.difference(difference);
            bound_difference(difference, ctx.config.report.max_body_bytes);
            difference.id = fingerprint(&scenario.id, &step.id, difference);
        }
        if !differences.is_empty() {
            result.outcome = Outcome::Changed;
        }
        result.differences = differences;
    } else {
        // Uncompared steps (setup, `compare: false`) must still work for the scenario to mean anything.
        let failed = |status: u16| status >= 400 && !expected(status);
        if failed(observed_b.status) || failed(observed_c.status) {
            let message = format!(
                "{} step `{}` did not succeed (baseline {}, candidate {}), so the rest of the scenario would not be testing what it claims to.",
                if phase == Phase::Setup { "Setup" } else { "Uncompared" },
                step.name,
                observed_b.status,
                observed_c.status
            );
            result.outcome = Outcome::Inconclusive;
            result.reason = Some(message.clone());
            abort = Some(Abort {
                outcome: Outcome::Inconclusive,
                code: ReasonCode::ExpectationUnmet,
                message,
            });
        }
    }

    if let Some(message) = extraction_failure {
        if abort.is_none() {
            if result.reason.is_none() {
                result.reason = Some(message.clone());
            }
            if result.differences.is_empty() {
                result.outcome = Outcome::Inconclusive;
            }
            abort = Some(Abort {
                outcome: Outcome::Inconclusive,
                code: ReasonCode::ExtractionFailed,
                message,
            });
        }
    }

    Executed {
        result,
        abort,
        unmet,
        baseline_observed: Some(observed_b),
        candidate_observed: Some(observed_c),
        judged: Some(judged),
    }
}

// ───────────────────────────── identifiers a scenario creates ─────────────────────────────

/// The variable a text is, when it is exactly one `{{variable}}`.
fn sole_variable(text: &str) -> Option<String> {
    let inner = text.trim().strip_prefix("{{")?.strip_suffix("}}")?;
    let name = inner.trim();
    (!name.is_empty() && !name.starts_with('$') && !name.contains(['{', '}', '.'])).then(|| name.to_string())
}

/// How a request is built from the scenario's variables.
fn created_uses(request: &crate::scenario::RequestSpec) -> diff::Uses {
    // Each scalar a request carries, under the member that holds it: one variable, or a value
    // of the scenario's own.
    fn members(value: &Value, under: Option<&str>, uses: &mut diff::Uses) {
        match (value, under) {
            (Value::Array(items), _) => items.iter().for_each(|item| members(item, under, uses)),
            (Value::Object(map), _) => map.iter().for_each(|(key, item)| members(item, Some(key), uses)),
            (Value::String(text), Some(member)) => match sole_variable(text) {
                Some(variable) => uses.sent.push((member.to_string(), variable)),
                None => uses.stated.push((member.to_string(), value.clone())),
            },
            (Value::Null, _) | (_, None) => {}
            (_, Some(member)) => uses.stated.push((member.to_string(), value.clone())),
        }
    }
    let mut uses = diff::Uses::default();
    let address = request.path.split(['?', '#']).next().unwrap_or_default();
    uses.target = address.trim_end_matches('/').rsplit('/').next().and_then(sole_variable);
    crate::template::references(&request.path, &mut uses.all);
    for (name, value) in &request.query {
        members(value, Some(name), &mut uses);
        crate::template::references_json(value, &mut uses.all);
    }
    match &request.body {
        Body::Json(body) => {
            members(body, None, &mut uses);
            crate::template::references_json(body, &mut uses.all);
        }
        Body::Text(text) => crate::template::references(text, &mut uses.all),
        Body::None => {}
    }
    uses
}

/// The variable a step needs that an earlier request of the scenario would have created and,
/// by `has`, did not: the identifier of a resource a generated request creates only when the
/// application accepts it.
fn uncreated<'s>(scenario: &'s Scenario, step: &Step, has: &dyn Fn(&str) -> bool) -> Option<&'s str> {
    let mut optional = scenario
        .all_steps()
        .flat_map(|s| s.extract.iter())
        .filter(|(_, spec)| spec.optional && spec.created.is_some())
        .map(|(name, _)| name.as_str())
        .peekable();
    optional.peek()?;
    let uses = created_uses(&step.request);
    optional.find(|name| uses.all.iter().any(|used| used == name) && !has(name))
}

/// The address a request was sent to, without the environment's own address before it and
/// without its query: `/orders` for `POST https://staging.example.test/api/orders?dry=1` where
/// the environment is `https://staging.example.test/api`.
fn request_path(prepared: &PreparedRequest, env: &Environment) -> Option<String> {
    let (base, _) = split_credentials(&env.url);
    let sent = url::Url::parse(&prepared.url).ok()?;
    let own = url::Url::parse(&base).ok()?;
    let path = sent.path().strip_prefix(own.path().trim_end_matches('/'))?;
    path.starts_with('/').then(|| path.to_string())
}

/// Whether a request was addressed with `value`: one segment of the address it was sent to
/// is exactly that value.
fn addressed_with(prepared: &PreparedRequest, env: &Environment, value: &Value) -> bool {
    let wanted = scalar_text(value);
    request_path(prepared, env).is_some_and(|path| {
        path.split('/')
            .any(|segment| !segment.is_empty() && percent_encoding::percent_decode_str(segment).decode_utf8_lossy() == wanted.as_str())
    })
}

/// Whether an answer holds a value its own request carried.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Carried {
    No,
    /// A number, or digits, that the request carried: the request's own value coming back,
    /// or what a counter issued and happens to match.
    Perhaps,
    /// What the request carried, in a form that does not match by chance: a text with a
    /// letter in it.
    Surely,
}

/// Where the identifier in the two answers to one request comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Origin {
    /// Each environment issued its own.
    Issued,
    /// The request gave it: both environments answered with what they were sent, or one did
    /// and it cannot be chance. Neither environment issued anything.
    Given,
    /// One environment (the baseline when `true`) answered with a number its request carried
    /// and the other did not: given, and answered differently by the other, or issued by
    /// both, one number matching by chance.
    Doubt(bool),
}

impl Origin {
    fn of(carried: (Carried, Carried)) -> Self {
        match carried {
            (Carried::No, Carried::No) => Origin::Issued,
            (Carried::Surely, _) | (_, Carried::Surely) | (Carried::Perhaps, Carried::Perhaps) => Origin::Given,
            (Carried::Perhaps, Carried::No) => Origin::Doubt(true),
            (Carried::No, Carried::Perhaps) => Origin::Doubt(false),
        }
    }
}

/// Whether a request named a resource by `value` outside its address: a query parameter, or
/// a member of its JSON body at any depth, where the scenario put one of its variables, was
/// sent with exactly that value. A variable holds an identifier an earlier answer gave; a
/// value the scenario wrote itself (a quantity, a number in a request file) is not counted.
/// A text with a letter in it is surely the one that was sent; a number, or digits alone,
/// can be what a counter issued for a new row.
fn named_with(request: &crate::scenario::RequestSpec, prepared: &PreparedRequest, value: &Value) -> Carried {
    fn holds(at: &Value, under: Option<&str>, names: &dyn Fn(&str) -> bool, wanted: &str) -> bool {
        match at {
            Value::Array(items) => items.iter().any(|item| holds(item, under, names, wanted)),
            Value::Object(map) => map.iter().any(|(key, item)| holds(item, Some(key), names, wanted)),
            Value::Null | Value::Bool(_) => false,
            scalar => under.is_some_and(names) && scalar_text(scalar) == wanted,
        }
    }
    let uses = created_uses(request);
    if uses.sent.is_empty() {
        return Carried::No;
    }
    let names = |member: &str| uses.sent.iter().any(|(sent, _)| sent == member);
    let wanted = scalar_text(value);
    let in_query =
        url::Url::parse(&prepared.url).is_ok_and(|url| url.query_pairs().any(|(name, text)| names(&name) && text == wanted.as_str()));
    let named = in_query
        || prepared
            .body
            .as_deref()
            .and_then(|bytes| serde_json::from_slice::<Value>(bytes).ok())
            .is_some_and(|body| holds(&body, None, &names, &wanted));
    match value {
        _ if !named => Carried::No,
        Value::String(text) if text.chars().any(char::is_alphabetic) => Carried::Surely,
        _ => Carried::Perhaps,
    }
}

/// A text without its capitals and whatever stands between its letters and digits.
fn letters(text: &str) -> String {
    text.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

/// Whether two texts are the same letters and digits in the same order, whatever their
/// capitals and whatever stands between them: `New Checkout`, `new-checkout`, `NEW_CHECKOUT`.
fn same_letters(one: &str, other: &str) -> bool {
    let (one, other) = (letters(one), letters(other));
    !one.is_empty() && one == other
}

/// Whether what an answer holds at `pointer` is a value its request itself supplied: a key
/// the caller chose is not an identifier either environment created, however the answer
/// spells it. That is so when the environment answered
///
/// * with what its request's JSON body held at the same place, exactly or written its own
///   way (other capitals, other separators); or
/// * with a text its request's body held under some other member, written its own way: a
///   `slug` made from the `title` that was sent.
///
/// A text with a letter in it is surely the request's. Digits alone, and a number, are what a
/// counter issues as well: at the same place they are perhaps the request's, and under any
/// other member they are not looked for.
fn supplied(pointer: &[crate::jsonpath::PathElem], prepared: &PreparedRequest, answered: &Value) -> Carried {
    fn texts<'v>(at: &'v Value, out: &mut Vec<&'v str>) {
        match at {
            Value::String(text) => out.push(text),
            Value::Array(items) => items.iter().for_each(|item| texts(item, out)),
            Value::Object(map) => map.values().for_each(|item| texts(item, out)),
            _ => {}
        }
    }
    let Some(body) = prepared
        .body
        .as_deref()
        .and_then(|bytes| serde_json::from_slice::<Value>(bytes).ok())
        .filter(|_| !pointer.is_empty())
    else {
        return Carried::No;
    };
    let sent = pointer.iter().try_fold(&body, |at, elem| match elem {
        crate::jsonpath::PathElem::Key(key) => at.get(key),
        crate::jsonpath::PathElem::Index(index) => at.get(index),
    });
    let worded = matches!(answered, Value::String(text) if text.chars().any(char::is_alphabetic));
    let there = match (sent, answered) {
        (Some(Value::String(sent)), Value::String(answered)) => sent == answered || same_letters(sent, answered),
        (Some(sent), answered) => sent == answered,
        (None, _) => false,
    };
    let elsewhere = || {
        let Value::String(answered) = answered else { return false };
        let mut carried = Vec::new();
        texts(&body, &mut carried);
        carried.iter().any(|sent| same_letters(sent, answered))
    };
    match (there, worded) {
        (true, true) => Carried::Surely,
        (true, false) => Carried::Perhaps,
        (false, true) if elsewhere() => Carried::Surely,
        (false, _) => Carried::No,
    }
}

/// What a scenario's steps left open about identifiers the scenario created, by location.
#[derive(Default)]
struct OpenCreated {
    /// Created identifiers that no later request confirmed.
    unconfirmed: Vec<String>,
    /// The two created identifiers, at a member nothing ties to the created resource, or
    /// inside a text nothing ties to it.
    referred: Vec<String>,
    /// Identifiers of which one environment answered with a number its own request carried
    /// and the other did not: given by the request, or issued by each environment.
    doubted: Vec<String>,
}

impl OpenCreated {
    fn is_empty(&self) -> bool {
        self.unconfirmed.is_empty() && self.referred.is_empty() && self.doubted.is_empty()
    }
}

/// Settles what the steps reported about identifiers the scenario created. Where a later
/// request confirmed the identifier, the difference recorded when it was first met is taken
/// away and counted as verified correspondence. Where none did it stays, unsettled; and so
/// does one at a member nothing ties to the created resource, which no confirmation settles.
/// Returns the locations left either way.
fn settle_created(corr: &Correlation, steps: &mut [StepResult]) -> OpenCreated {
    let mut open = OpenCreated::default();
    for met in corr.met() {
        let Some(step) = steps.get_mut(met.step) else { continue };
        let Some(at) = step
            .differences
            .iter()
            .position(|d| d.location == met.location && d.path == met.path && d.unresolved_identity)
        else {
            continue;
        };
        if met.reference {
            open.referred.push(generalise(&met.path));
            continue;
        }
        if met.doubted {
            open.doubted.push(generalise(&met.path));
            continue;
        }
        if !met.confirmed {
            open.unconfirmed.push(generalise(&met.path));
            continue;
        }
        step.differences.remove(at);
        step.normalized.get_or_insert_with(Default::default).created += 1;
        if step.differences.is_empty() && step.outcome == Outcome::Changed {
            step.outcome = Outcome::Unchanged;
        }
    }
    for paths in [&mut open.unconfirmed, &mut open.referred, &mut open.doubted] {
        paths.sort();
        paths.dedup();
    }
    open
}

/// Why a scenario whose open question is an identifier it created is inconclusive.
fn created_reason(open: &OpenCreated, unresolved: &[String], general: Option<String>) -> String {
    let mut parts: Vec<String> = Vec::new();
    // Other identifiers in the scenario are unresolved for the usual reason.
    let elsewhere = unresolved
        .iter()
        .any(|path| !open.unconfirmed.contains(path) && !open.referred.contains(path) && !open.doubted.contains(path));
    parts.extend(general.filter(|_| elsewhere));
    if !open.unconfirmed.is_empty() {
        parts.push(format!(
            "A request of this scenario created a resource in each environment, and each issued its own identifier (at {}). No later request of the scenario was answered by both environments under those identifiers, so nothing confirms that either names what was created, and this is neither a match nor a change. To have it compared, read the resource back by the identifier (a workflow that captures it with `extract` and requests the resource), or leave the member out of the comparison (`ignore`).",
            open.unconfirmed.join(", ")
        ));
    }
    if !open.doubted.is_empty() {
        parts.push(format!(
            "A request of this scenario was answered by the two environments with a different identifier each (at {}). One environment answered with an identifier its own request carried, and the other did not: either the identifier was the request's to give (a resource it named, a key it chose) and the other environment answers with another, which would be a change, or each environment issued an identifier of its own and one of them happens to be the one that was sent. Nothing in this run says which, so this is neither a match nor a change. Where the member need not be compared, leave it out of the comparison (`ignore`).",
            open.doubted.join(", ")
        ));
    }
    if !open.referred.is_empty() {
        parts.push(format!(
            "At {}, the two answers differ by exactly the identifiers a request of this scenario created, one in each environment, and nothing ties that member to the created resource: it is a reference to that resource in both environments, or two unrelated values that happen to match, and nothing in this run says which, so this is neither a match nor a change. Where it is a reference that need not be compared, leave the member out of the comparison (`ignore`).",
            open.referred.join(", ")
        ));
    }
    parts.join(" ")
}

/// Keeps a difference from carrying more than `report.max_body_bytes` per side.
/// The comparison already happened on the full values; only the report is shortened.
fn bound_difference(difference: &mut Difference, limit: usize) {
    let mut shortened = false;
    for value in [&mut difference.baseline, &mut difference.candidate].into_iter().flatten() {
        let size = match value {
            Value::String(s) => s.len(),
            Value::Object(_) | Value::Array(_) => value.to_string().len(),
            _ => 0,
        };
        if size > limit {
            *value = Value::String(format!("<{size} bytes, left out of the report: larger than report.max_body_bytes>"));
            shortened = true;
        }
    }
    if shortened && !difference.message.contains("report.max_body_bytes") {
        difference
            .message
            .push_str(" The values are larger than report.max_body_bytes and were left out of the report.");
    }
}

fn assertion_difference(description: &str, path: &str, baseline_ok: bool, candidate_ok: bool) -> Difference {
    let word = |ok: bool| if ok { "holds" } else { "fails" };
    Difference {
        id: String::new(),
        kind: DifferenceKind::AssertionDiverged,
        location: Location::Assertion,
        path: path.to_string(),
        baseline: Some(Value::Bool(baseline_ok)),
        candidate: Some(Value::Bool(candidate_ok)),
        message: format!(
            "Assertion `{description}` {} in the baseline but {} in the candidate.",
            word(baseline_ok),
            word(candidate_ok)
        ),
        delta: None,
        unresolved_identity: false,
        unsettled: None,
        proposal: None,
        nondeterministic: false,
        candidate_varies: false,
        redacted: false,
    }
}

/// Stable identity of a difference: same scenario, step, location, kind and values → same id.
pub fn fingerprint(scenario_id: &str, step_id: &str, difference: &Difference) -> String {
    let mut hasher = Sha256::new();
    for part in [
        scenario_id,
        step_id,
        difference.location.as_str(),
        &difference.path,
        difference.kind.as_str(),
    ] {
        hasher.update(part.as_bytes());
        hasher.update([0x1f]);
    }
    for value in [&difference.baseline, &difference.candidate] {
        match value {
            Some(v) => hasher.update(v.to_string().as_bytes()),
            None => hasher.update(b"\x00absent"),
        }
        hasher.update([0x1f]);
    }
    format!("d_{}", hex::encode(&hasher.finalize()[..12]))
}

// ───────────────────────────── nondeterminism ─────────────────────────────

/// `$.items[3].score` → `$.items[*].score`
pub fn generalise(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    let mut chars = path.chars().peekable();
    while let Some(c) = chars.next() {
        out.push(c);
        if c == '[' && chars.peek().is_some_and(|n| n.is_ascii_digit()) {
            while chars.peek().is_some_and(|n| n.is_ascii_digit()) {
                chars.next();
            }
            out.push('*');
        }
    }
    out
}

/// How many times a read-only scenario is replayed against the baseline at most.
const MAX_REPLAYS: usize = 3;
/// Pause before the second and third replay, so values derived from a
/// millisecond clock have moved on.
const REPLAY_PAUSE: Duration = Duration::from_millis(3);

/// Replays a scenario against the baseline and flags every difference whose
/// location also differs between baseline runs. Returns `false` when a replay
/// could not be completed, in which case nothing can be said about noise.
///
/// One replay is not always enough: two baseline responses can agree by chance
/// at a location that is in fact unstable (a random pick from a short list, a
/// millisecond counter read twice within the same millisecond), which would
/// report noise as a change. So while unflagged differences remain the scenario
/// is replayed again: once more if no replay has shown any variation yet, and a
/// third time only when the baseline has been seen to vary. A scenario whose
/// differences are all explained stops after the first replay.
///
/// A scenario that mutates is replayed against the candidate as well (its
/// responses are discarded), so both environments receive the same writes and
/// their state stays in step.
async fn mark_nondeterministic<T: Transport>(
    ctx: &Ctx<'_, T>,
    scenario: &Scenario,
    rules: &CompiledComparison,
    kept: &[Kept],
    steps: &mut [StepResult],
) -> bool {
    let mut candidate_replayed = false;
    let completed = baseline_noise(ctx, scenario, rules, kept, steps, &mut candidate_replayed).await;
    if completed {
        candidate_self_check(ctx, scenario, rules, kept, steps, candidate_replayed).await;
    }
    completed
}

async fn baseline_noise<T: Transport>(
    ctx: &Ctx<'_, T>,
    scenario: &Scenario,
    rules: &CompiledComparison,
    kept: &[Kept],
    steps: &mut [StepResult],
    candidate_replayed: &mut bool,
) -> bool {
    let mut varied = false;
    for pass in 0..MAX_REPLAYS {
        if pass > 0 {
            let unexplained = steps.iter().flat_map(|s| &s.differences).any(|d| !d.nondeterministic);
            if !unexplained || (pass == 2 && !varied) || ctx.cancel.is_cancelled() {
                return true;
            }
            tokio::time::sleep(REPLAY_PAUSE).await;
        }
        // The candidate's replay is compared with its own first run too: a location where the
        // candidate disagrees with itself and the baseline does not is a change of a particular
        // kind, and the report should say which.
        if scenario.is_mutating() {
            if replay(ctx, scenario, Side::Candidate, rules, kept, Some(&mut *steps))
                .await
                .is_none()
            {
                return false;
            }
            *candidate_replayed = true;
        }
        match replay(ctx, scenario, Side::Baseline, rules, kept, Some(&mut *steps)).await {
            Some(saw_variation) => varied |= saw_variation,
            None => return pass > 0,
        }
    }
    true
}

/// Asks the baseline once more for a read-only scenario and says where its answers differ from
/// the first time. Empty: steady, as far as two samples show. `None`: the replay could not be made.
async fn baseline_stability<T: Transport>(
    ctx: &Ctx<'_, T>,
    scenario: &Scenario,
    _rules: &CompiledComparison,
    kept: &[Kept],
) -> Option<Vec<String>> {
    let env = &ctx.config.environments.baseline;
    let mut vars = initial_vars(ctx, scenario, env);
    let mut varied: Vec<String> = Vec::new();
    for (step_index, (phase, step)) in phases(scenario).enumerate() {
        if phase == Phase::Teardown || ctx.cancel.is_cancelled() {
            break;
        }
        let built = build_request(ctx, scenario, step, env, &vars).ok()?;
        let raw = send(ctx, Side::Baseline, &built.prepared, false).await.ok()?;
        let replayed = observe(&raw);
        for (name, spec) in &step.extract {
            if let Some(value) = extract_value(&spec.from, &replayed) {
                vars.insert(name.clone(), value);
            }
        }
        let Some(original) = kept.iter().find(|k| k.step_index == step_index) else {
            continue;
        };
        // The same rules the step was compared under, approved ones included.
        let step_rules = compiled_for(ctx, scenario, Some(step));
        for difference in diff::compare(&original.baseline, &replayed, &step_rules, &Correlation::default()) {
            let place = match difference.location {
                diff::Location::Status => "status".to_string(),
                diff::Location::Header => format!("header {}", difference.path),
                _ => generalise(&difference.path),
            };
            if !varied.contains(&place) && varied.len() < 12 {
                varied.push(place);
            }
        }
    }
    Some(varied)
}

const CANDIDATE_VARIES: &str = " The candidate answered differently here when asked twice; the values are one sample.";

/// For a read-only scenario with differences the baseline's own variation does not explain:
/// one replay of the candidate, to see whether it is the candidate that is unstable. A failed
/// replay leaves the differences as they are, which is the cautious reading.
async fn candidate_self_check<T: Transport>(
    ctx: &Ctx<'_, T>,
    scenario: &Scenario,
    rules: &CompiledComparison,
    kept: &[Kept],
    steps: &mut [StepResult],
    already: bool,
) {
    let unexplained = steps.iter().flat_map(|s| &s.differences).any(|d| !d.nondeterministic);
    if already || !unexplained || scenario.is_mutating() || ctx.cancel.is_cancelled() {
        return;
    }
    if replay(ctx, scenario, Side::Candidate, rules, kept, Some(&mut *steps))
        .await
        .is_none()
    {
        return;
    }
    // The candidate disagreed with itself somewhere the baseline has so far been steady. Before
    // that is reported as the candidate's doing, the baseline gets more chances to show the same
    // instability: an endpoint that answers at random will have agreed with itself a few times
    // by luck. Each extra sample halves, at worst, the chance of blaming the candidate for it.
    for _ in 0..EXTRA_BASELINE_SAMPLES {
        let suspect = steps
            .iter()
            .flat_map(|s| &s.differences)
            .any(|d| d.candidate_varies && !d.nondeterministic);
        if !suspect || ctx.cancel.is_cancelled() {
            break;
        }
        tokio::time::sleep(REPLAY_PAUSE).await;
        if replay(ctx, scenario, Side::Baseline, rules, kept, Some(&mut *steps))
            .await
            .is_none()
        {
            break;
        }
    }
}

/// Further baseline replays when the candidate has been seen to vary on its own.
const EXTRA_BASELINE_SAMPLES: usize = 4;

/// Whether a difference the baseline shows against itself explains a candidate difference.
///
/// The same location (array indices generalised) always does. A location *above* it
/// does only when the baseline's own difference replaced that whole value: if the
/// baseline's `$.user` is sometimes an object and sometimes null, anything under it is
/// unstable too. A list that merely gained or lost an element, or was reordered, says
/// nothing about the members of the elements that stayed.
fn explains(own: &Difference, candidate: &Difference) -> bool {
    if own.location != candidate.location {
        return false;
    }
    let (own_path, target) = (generalise(&own.path), generalise(&candidate.path));
    if own_path == target {
        return true;
    }
    let below = target.starts_with(&format!("{own_path}.")) || target.starts_with(&format!("{own_path}["));
    below
        && !matches!(
            own.kind,
            DifferenceKind::ElementAdded | DifferenceKind::ElementRemoved | DifferenceKind::OrderChanged
        )
}

/// One replay against one environment. With `steps`, the replayed baseline is
/// compared with its first run and matching differences are flagged; the return
/// value says whether the baseline varied anywhere. `None` means the replay
/// could not be completed.
async fn replay<T: Transport>(
    ctx: &Ctx<'_, T>,
    scenario: &Scenario,
    side: Side,
    _rules: &CompiledComparison,
    kept: &[Kept],
    mut steps: Option<&mut [StepResult]>,
) -> Option<bool> {
    let mut varied = false;
    let env = if side == Side::Baseline {
        &ctx.config.environments.baseline
    } else {
        &ctx.config.environments.candidate
    };
    let mut vars = initial_vars(ctx, scenario, env);
    let mut completed = true;
    for (step_index, (phase, step)) in phases(scenario).enumerate() {
        let teardown = phase == Phase::Teardown;
        // A read-only replay has nothing to clean up; one that mutates must leave nothing behind,
        // even when it could not finish.
        if teardown && !scenario.is_mutating() {
            break;
        }
        if !teardown && (!completed || ctx.cancel.is_cancelled()) {
            continue;
        }
        // Nothing was created the first time either: there is nothing to ask for again.
        if uncreated(scenario, step, &|name| vars.contains_key(name)).is_some() {
            continue;
        }
        let Ok(built) = build_request(ctx, scenario, step, env, &vars) else {
            completed = false;
            continue;
        };
        let Ok(raw) = send(ctx, side, &built.prepared, teardown).await else {
            completed = false;
            continue;
        };
        if teardown {
            continue;
        }
        let replayed = observe(&raw);
        for (name, spec) in &step.extract {
            // As in the first run: a request that did not succeed created nothing.
            if spec.created.is_some() && !(200..300).contains(&replayed.status) {
                continue;
            }
            if let Some(value) = extract_value(&spec.from, &replayed) {
                vars.insert(name.clone(), value);
            }
        }
        let Some(steps) = steps.as_deref_mut() else { continue };
        let Some(original) = kept.iter().find(|k| k.step_index == step_index) else {
            continue;
        };
        if steps[step_index].differences.is_empty() {
            continue;
        }
        // The same rules the step was compared under, approved ones included.
        let step_rules = compiled_for(ctx, scenario, Some(step));
        if side == Side::Candidate {
            let Some(first) = &original.candidate else { continue };
            let self_diff = diff::compare(first, &replayed, &step_rules, &Correlation::default());
            for difference in &mut steps[step_index].differences {
                if !difference.nondeterministic && !difference.candidate_varies && self_diff.iter().any(|own| explains(own, difference)) {
                    difference.candidate_varies = true;
                    difference.message.push_str(CANDIDATE_VARIES);
                }
            }
            continue;
        }
        // Identifiers this very replay generated are not noise: pair them with the first run's.
        let self_diff = diff::compare(&original.baseline, &replayed, &step_rules, &Correlation::default());
        if self_diff.is_empty() {
            continue;
        }
        varied = true;
        for difference in &mut steps[step_index].differences {
            if self_diff.iter().any(|own| explains(own, difference)) {
                if difference.candidate_varies {
                    // Both vary here: that is ordinary noise, not something the candidate brought.
                    difference.candidate_varies = false;
                    difference.message = difference.message.replace(CANDIDATE_VARIES, "");
                }
                difference.nondeterministic = true;
                if !difference.message.contains("baseline runs") {
                    difference.message.push_str(" This location also varies between two baseline runs.");
                }
            }
        }
    }
    completed.then_some(varied)
}
