//! The credential check made before any scenario runs (ENGINE_QUALITY.md, H6).
//!
//! Two halves, both required: a run whose credentials an environment rejects stops after at
//! most six requests and names the environment; and a run whose credentials work is never
//! stopped, on an API that mixes operations open to everyone with operations that are not,
//! or with operations the caller is simply not permitted to use.

use parity_engine::config::Config;
use parity_engine::report::{Outcome, ReasonCode, Report};
use parity_engine::runner::{run, RunOptions};
use parity_engine::scenario::Scenario;
use parity_engine::sources::openapi;
use parity_engine::transport::{PreparedRequest, RawResponse, Side, Transport, TransportError};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

/// `/public/*` answers everyone. `/admin/*` needs the administrator's token. Everything else
/// needs a valid token.
struct Api {
    /// The token each side is given by the test: (baseline, candidate).
    sent: AtomicUsize,
    forbid_all: bool,
}

const USER: &str = "Bearer user-token-0123456789";
const ADMIN: &str = "Bearer admin-token-0123456789";

impl Transport for Api {
    async fn send(&self, _: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        self.sent.fetch_add(1, Ordering::SeqCst);
        let token = request
            .headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("authorization"))
            .map(|(_, v)| v.as_str());
        let path = request
            .url
            .split("://")
            .nth(1)
            .and_then(|rest| rest.find('/').map(|at| &rest[at..]))
            .unwrap_or("/");
        let known = matches!(token, Some(USER) | Some(ADMIN));
        let status = if path.starts_with("/public") {
            200
        } else if !known {
            401
        } else if self.forbid_all || (path.starts_with("/admin") && token != Some(ADMIN)) {
            403
        } else {
            200
        };
        Ok(RawResponse {
            status,
            headers: vec![("content-type".into(), "application/json".into())],
            body: format!("{{\"path\":\"{path}\"}}").into_bytes(),
            duration: Duration::from_millis(1),
        })
    }
}

fn document(paths: &[(&str, bool)]) -> String {
    let mut text = String::from("openapi: 3.0.3\ninfo: { title: t, version: '1' }\ncomponents: { securitySchemes: { token: { type: http, scheme: bearer } } }\nsecurity: [{ token: [] }]\npaths:\n");
    for (path, public) in paths {
        text.push_str(&format!(
            "  {path}:\n    get:\n{}      responses: {{ '200': {{ description: ok }} }}\n",
            if *public { "      security: []\n" } else { "" }
        ));
    }
    text
}

async fn compare(paths: &[(&str, bool)], baseline: &str, candidate: &str, api: &Api, extra: &str) -> Report {
    let token = |t: &str| {
        if t.is_empty() {
            String::new()
        } else {
            format!(", auth: {{ bearer: \"{t}\" }}")
        }
    };
    let raw = format!(
        "version: 1\nenvironments:\n  baseline: {{ url: \"http://baseline.test\"{} }}\n  candidate: {{ url: \"http://candidate.test\"{} }}\ngeneration: {{ variations: [valid], random_valid: 0 }}\nidentity: {{ discover: 0 }}\n{extra}",
        token(baseline),
        token(candidate)
    );
    let config = Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
    let root: Value = serde_yaml_ng::from_str(&document(paths)).unwrap();
    let scenarios: Vec<Scenario> = openapi::generate(&root, "openapi.yaml", &config.generation, &openapi::Filter::default(), &[]).unwrap();
    run(&config, &scenarios, api, &RunOptions::default(), &CancellationToken::new(), &|_| {})
        .await
        .unwrap()
}

fn api() -> Api {
    Api {
        sent: AtomicUsize::new(0),
        forbid_all: false,
    }
}

const MIXED: [(&str, bool); 6] = [
    ("/public/health", true),
    ("/public/version", true),
    ("/orders", false),
    ("/customers", false),
    ("/invoices", false),
    ("/admin/stats", false),
];
const GOOD: &str = "user-token-0123456789";
const BAD: &str = "expired-token-9876543210";

/// Rejected by both: nothing runs, six requests at most, and the message says what to check.
#[tokio::test]
async fn rejected_credentials_stop_the_run_before_any_scenario() {
    let api = api();
    let report = compare(&MIXED, BAD, BAD, &api, "").await;
    let preflight = report.preflight.as_ref().expect("the run was stopped");
    assert_eq!(preflight.rejected, ["baseline", "candidate"]);
    assert!(api.sent.load(Ordering::SeqCst) <= 6, "{} requests", api.sent.load(Ordering::SeqCst));
    assert_eq!(report.summary.skipped, report.summary.total);
    assert!(report
        .scenarios
        .iter()
        .all(|s| s.outcome == Outcome::Skipped && s.reason_code == Some(ReasonCode::PreflightRejected)));
    assert!(
        preflight
            .message
            .contains("both environments reject the credentials (asked: GET /orders"),
        "{}",
        preflight.message
    );
    assert!(preflight.message.contains("`auth`"), "{}", preflight.message);
    assert_ne!(report.policy.exit_code, 0);
    // The operations open to everyone were not what it asked: they would have answered.
    assert!(preflight.probes.iter().all(|p| p.secured), "{:?}", preflight.probes);
}

/// The first half again, with public operations in the description: they do not excuse it.
/// And with no credentials configured at all.
#[tokio::test]
async fn public_operations_do_not_hide_rejected_credentials() {
    for (baseline, candidate, rejected) in [
        (GOOD, BAD, vec!["candidate"]),
        (BAD, GOOD, vec!["baseline"]),
        ("", "", vec!["baseline", "candidate"]),
    ] {
        let api = api();
        let report = compare(&MIXED, baseline, candidate, &api, "").await;
        let preflight = report
            .preflight
            .unwrap_or_else(|| panic!("{baseline:?}/{candidate:?} was not stopped"));
        assert_eq!(preflight.rejected, rejected);
        assert!(api.sent.load(Ordering::SeqCst) <= 6);
    }
}

/// The second half: working credentials are never stopped.
#[tokio::test]
async fn working_credentials_are_never_stopped() {
    // A mixed API with a valid user token: the administrator-only operation answers 403, the
    // rest answer. The run goes ahead and says what happened to each scenario.
    let api_ = api();
    let report = compare(&MIXED, GOOD, GOOD, &api_, "").await;
    assert!(report.preflight.is_none(), "{:?}", report.preflight);
    assert!(report.summary.unchanged >= 5, "{:?}", report.summary);

    // Even when the probes land on operations the caller may not use: signed in, not allowed.
    let admin_only = [("/admin/a", false), ("/admin/b", false), ("/admin/c", false), ("/orders", false)];
    let report = compare(&admin_only, GOOD, GOOD, &api(), "").await;
    assert!(
        report.preflight.is_none(),
        "403 is not a rejected credential: {:?}",
        report.preflight
    );

    // An API that forbids everything to everyone, identically on both sides, is behaviour.
    let closed = Api {
        sent: AtomicUsize::new(0),
        forbid_all: true,
    };
    let report = compare(&MIXED, GOOD, GOOD, &closed, "").await;
    assert!(report.preflight.is_none(), "{:?}", report.preflight);

    // An API that is mostly open, used without any credentials: its one protected operation
    // refuses, the rest of the run is meaningful, and it goes ahead. (This is the Shop example.)
    let mostly_open = [
        ("/public/a", true),
        ("/public/b", true),
        ("/public/c", true),
        ("/public/d", true),
        ("/admin/stats", false),
    ];
    let report = compare(&mostly_open, "", "", &api(), "").await;
    assert!(report.preflight.is_none(), "{:?}", report.preflight);
    assert_eq!(report.summary.unchanged, 4);
    assert_eq!(
        report.summary.inconclusive, 1,
        "the protected one says for itself that it was refused"
    );

    // Only public operations in the description: nothing to judge credentials by, nothing stopped.
    let open = [("/public/health", true), ("/public/version", true)];
    let report = compare(&open, "", "", &api(), "").await;
    assert!(report.preflight.is_none());
    assert_eq!(report.summary.unchanged, 2);
}

/// Switched off, the run goes ahead as it used to, and each scenario is inconclusive.
#[tokio::test]
async fn the_check_can_be_switched_off() {
    let report = compare(&MIXED, BAD, BAD, &api(), "execution: { preflight: false }\n").await;
    assert!(report.preflight.is_none());
    assert!(report.scenarios.iter().any(|s| s.reason_code == Some(ReasonCode::AuthRejected)));
}

/// One environment rejecting what the other accepts, on an API whose description does not say
/// which operations need credentials.
#[tokio::test]
async fn one_sided_rejection_is_recognised_without_a_description() {
    let scenarios = parity_engine::scenario::parse_workflows(
        "workflows:\n  - name: Orders\n    steps:\n      - request: GET /orders\n  - name: Customers\n    steps:\n      - request: GET /customers\n",
        Path::new("w.yaml"),
        "w.yaml",
    )
    .unwrap();
    let raw = format!(
        "version: 1\nenvironments:\n  baseline: {{ url: \"http://baseline.test\", auth: {{ bearer: \"{GOOD}\" }} }}\n  candidate: {{ url: \"http://candidate.test\", auth: {{ bearer: \"{BAD}\" }} }}\nidentity: {{ discover: 0 }}\n"
    );
    let config = Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
    let report = run(
        &config,
        &scenarios,
        &api(),
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap();
    assert_eq!(report.preflight.unwrap().rejected, ["candidate"]);
}

// ───────────────────────────── three answers, and requests with no description ─────────────────────────────

use parity_engine::report::CredentialOutcome;

async fn imported(requests: &str, baseline: &str, candidate: &str, api: &Api) -> Report {
    let scenarios = parity_engine::scenario::parse_requests(requests, Path::new("calls.yaml"), "calls.yaml").unwrap();
    let token = |t: &str| {
        if t.is_empty() {
            String::new()
        } else {
            format!(", auth: {{ bearer: \"{t}\" }}")
        }
    };
    let raw = format!(
        "version: 1\nenvironments:\n  baseline: {{ url: \"http://baseline.test\"{} }}\n  candidate: {{ url: \"http://candidate.test\"{} }}\nidentity: {{ discover: 0 }}\n",
        token(baseline),
        token(candidate)
    );
    let config = Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
    run(&config, &scenarios, api, &RunOptions::default(), &CancellationToken::new(), &|_| {})
        .await
        .unwrap()
}

/// Acceptance round 1, in small: requests imported from curl commands, the first of them to an
/// operation that answers anyone. Wrong credentials were not noticed, because that one answer
/// was taken to mean nothing could be concluded.
const RECORDED: &str = "requests:\n  - { name: server, path: /public/server, credentials: true }\n  - { name: devices, path: /devices, credentials: true }\n  - { name: groups, path: /groups, credentials: true }\n  - { name: drivers, path: /drivers, credentials: true }\n";
const UNMARKED: &str =
    "requests:\n  - { name: server, path: /public/server }\n  - { name: devices, path: /devices }\n  - { name: groups, path: /groups }\n";

#[tokio::test]
async fn a_public_operation_answering_does_not_hide_rejected_credentials_in_imported_requests() {
    for requests in [RECORDED, UNMARKED] {
        for (baseline, candidate, rejected) in [(BAD, BAD, vec!["baseline", "candidate"]), (GOOD, BAD, vec!["candidate"])] {
            let api = api();
            let report = imported(requests, baseline, candidate, &api).await;
            let preflight = report
                .preflight
                .unwrap_or_else(|| panic!("{baseline}/{candidate} was not stopped: {:?}", report.credentials));
            assert_eq!(preflight.rejected, rejected);
            assert!(api.sent.load(Ordering::SeqCst) <= 6, "{} requests", api.sent.load(Ordering::SeqCst));
            assert_eq!(report.summary.skipped, report.summary.total);
        }
    }
}

/// Working credentials on the same imported requests: accepted, and shown to be, by the same
/// request being refused without them. Not merely "nothing went wrong".
#[tokio::test]
async fn working_credentials_are_established_not_assumed() {
    for requests in [RECORDED, UNMARKED] {
        let api = api();
        let report = imported(requests, GOOD, GOOD, &api).await;
        assert!(report.preflight.is_none(), "{:?}", report.preflight);
        let check = report.credentials.as_ref().expect("the check ran");
        assert_eq!(
            (check.baseline, check.candidate),
            (CredentialOutcome::Accepted, CredentialOutcome::Accepted),
            "{check:#?}"
        );
        assert!(check.requests <= 6);
        assert!(
            check.probes.iter().any(|p| !p.with_credentials),
            "a request was sent without credentials to find out"
        );
        assert!(report.summary.unchanged >= 3);
    }
}

/// Only operations that answer anyone: nothing is established, the run goes ahead, and it is
/// said in so many words. It is not reported as a successful check.
#[tokio::test]
async fn a_public_operation_succeeding_is_not_proof_that_credentials_work() {
    let public = "requests:\n  - { name: health, path: /public/health }\n  - { name: version, path: /public/version }\n";
    for token in [GOOD, BAD] {
        let report = imported(public, token, token, &api()).await;
        assert!(report.preflight.is_none());
        let check = report.credentials.as_ref().unwrap();
        assert_eq!(
            (check.baseline, check.candidate),
            (CredentialOutcome::NotEstablished, CredentialOutcome::NotEstablished)
        );
        assert!(check.message.contains("was not established"), "{}", check.message);
        assert!(
            report.policy.warnings.iter().any(|w| w.contains("was not established")),
            "{:?}",
            report.policy.warnings
        );
        assert!(
            !serde_json::to_string(&report).unwrap().contains(token),
            "the credential is in nothing the run wrote"
        );
    }
    // With no credentials configured there is nothing to establish, and no warning about it.
    let none = imported(public, "", "", &api()).await;
    assert!(
        none.policy.warnings.iter().all(|w| !w.contains("not established")),
        "{:?}",
        none.policy.warnings
    );
}

// ───────────────────────────── decided by difference: a synthetic application ─────────────────────────────
//
// Everything below runs the check against two copies of a small application whose every
// answer is written here, and counts the requests where they arrive: at the transport.

use base64::Engine as _;
use parity_engine::report::CredentialReason;
use std::sync::Mutex;

/// What an operation is to a caller.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Op {
    /// Answers anyone.
    Open,
    /// Answers the working credential; turns everyone else away in the application's way.
    Guarded,
    /// Needs a credential the run does not have: 401 to the working credential as well.
    Elsewhere,
    /// The working credential is recognised and not allowed: 403.
    NotAllowed,
    /// A read of one item under a made-up identifier: 404 to the working credential.
    Missing,
}

/// How the application turns away a caller it does not accept.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Refusal {
    Unauthorized,
    Forbidden,
    Redirect,
    SignInPage,
    ErrorDocument,
    NotFound,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Caller {
    Good,
    Bad,
    Nobody,
}

#[derive(Clone)]
struct App {
    /// A path may end in `/{id}`: any last segment is that operation.
    ops: Vec<(&'static str, Op)>,
    refusal: Refusal,
    /// What a caller with no credentials at all gets, where that differs from what a caller
    /// with wrong ones gets.
    nobody: Option<Refusal>,
    /// The credential this copy accepts.
    good: &'static str,
    /// Answers every request, from anyone: with `{}` or with a web page.
    stand_in: Option<&'static str>,
    /// An operation this copy answers with 401 whoever asks.
    broken: Option<&'static str>,
    /// What a request without credentials gets in place of the application's answer.
    nobody_gets: Option<u16>,
    /// A credential this copy does not know is turned away with 401 everywhere, also on the
    /// operations that answer a caller without any.
    strict: bool,
}

const SECRET: &str = "s3cr3t-working-credential-0123";
const WRONG: &str = "wr0ng-expired-credential-9876";

fn app(ops: &[(&'static str, Op)], refusal: Refusal) -> App {
    App {
        ops: ops.to_vec(),
        refusal,
        nobody: None,
        good: SECRET,
        stand_in: None,
        broken: None,
        nobody_gets: None,
        strict: false,
    }
}

struct Sent {
    side: usize,
    path: String,
    caller: Caller,
    /// Whether anything that could identify a caller was on the request at all.
    carried: bool,
}

struct World {
    apps: [App; 2],
    log: Mutex<Vec<Sent>>,
}

fn pair(baseline: App, candidate: App) -> World {
    World {
        apps: [baseline, candidate],
        log: Mutex::new(Vec::new()),
    }
}

fn twins(app: App) -> World {
    pair(app.clone(), app)
}

impl World {
    fn sent(&self) -> usize {
        self.log.lock().unwrap().len()
    }
}

fn answer(status: u16, kind: &str, body: &str, location: Option<&str>) -> RawResponse {
    let mut headers = vec![("content-type".to_string(), kind.to_string())];
    if let Some(location) = location {
        headers.push(("location".to_string(), location.to_string()));
    }
    RawResponse {
        status,
        headers,
        body: body.as_bytes().to_vec(),
        duration: Duration::from_millis(1),
    }
}

fn refuse(how: Refusal, path: &str) -> RawResponse {
    match how {
        Refusal::Unauthorized => answer(401, "application/json", "{\"message\":\"who are you?\"}", None),
        Refusal::Forbidden => answer(403, "application/json", "{\"message\":\"Forbidden\"}", None),
        Refusal::Redirect => answer(302, "text/html", "", Some(&format!("/login?next={path}"))),
        Refusal::SignInPage => answer(
            200,
            "text/html; charset=utf-8",
            "<!doctype html><title>Sign in</title><form method=post><input name=user></form>",
            None,
        ),
        Refusal::ErrorDocument => answer(200, "application/json", "{\"error\":\"unauthorized\"}", None),
        Refusal::NotFound => answer(404, "application/json", "{\"message\":\"not found\"}", None),
    }
}

impl Transport for World {
    async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        let side = if side == Side::Baseline { 0 } else { 1 };
        let app = &self.apps[side];
        let (address, query) = request.url.split_once('?').unwrap_or((request.url.as_str(), ""));
        let path = address
            .split("://")
            .nth(1)
            .and_then(|rest| rest.find('/').map(|at| &rest[at..]))
            .unwrap_or("/")
            .to_string();
        assert!(
            !address.contains('@'),
            "credentials from the address are never left in a request's address: {address}"
        );
        // Who is asking: every way a credential can travel.
        let basic = base64::engine::general_purpose::STANDARD.encode(format!("ada:{}", app.good));
        let mut carried = false;
        let mut good = false;
        for (name, value) in &request.headers {
            if ["authorization", "cookie", "x-api-key"].contains(&name.to_ascii_lowercase().as_str()) {
                carried = true;
                good |= value.contains(app.good) || value.contains(&basic);
            }
        }
        if query.contains("api_key=") {
            carried = true;
            good |= query.contains(app.good);
        }
        let caller = match (carried, good) {
            (_, true) => Caller::Good,
            (true, false) => Caller::Bad,
            (false, false) => Caller::Nobody,
        };
        self.log.lock().unwrap().push(Sent {
            side,
            path: path.clone(),
            caller,
            carried,
        });
        if let Some(kind) = app.stand_in {
            return Ok(if kind == "page" {
                answer(200, "text/html", "<!doctype html><title>App</title><div id=root></div>", None)
            } else {
                answer(200, "application/json", "{}", None)
            });
        }
        let op = app.ops.iter().find(|(known, _)| match known.strip_suffix("{id}") {
            Some(prefix) => path.starts_with(prefix) && path.len() > prefix.len(),
            None => *known == path,
        });
        let Some((_, op)) = op else {
            return Ok(answer(404, "application/json", "{\"message\":\"no such route\"}", None));
        };
        if caller == Caller::Nobody {
            if let Some(status) = app.nobody_gets {
                return Ok(answer(status, "application/json", "{\"message\":\"try later\"}", None));
            }
        }
        if app.broken == Some(path.as_str()) || (app.strict && caller == Caller::Bad) {
            return Ok(refuse(Refusal::Unauthorized, &path));
        }
        let data = format!("{{\"items\":[{{\"name\":\"first\",\"at\":\"{path}\"}}]}}");
        Ok(match (op, caller) {
            (Op::Open, _) => answer(200, "application/json", &data, None),
            (_, Caller::Nobody) => refuse(app.nobody.unwrap_or(app.refusal), &path),
            (_, Caller::Bad) => refuse(app.refusal, &path),
            (Op::Guarded, Caller::Good) => answer(200, "application/json", &data, None),
            (Op::Elsewhere, Caller::Good) => refuse(Refusal::Unauthorized, &path),
            (Op::NotAllowed, Caller::Good) => refuse(Refusal::Forbidden, &path),
            (Op::Missing, Caller::Good) => refuse(Refusal::NotFound, &path),
        })
    }
}

/// How the run says which operations need credentials.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Source {
    /// A description: guarded operations declare `security`, open ones `security: []`.
    DescribedPrecisely,
    /// A description with `security` once at the root, inherited by every operation.
    DescribedAtTheRoot,
    /// A description: guarded operations declare `security`, open ones declare it optional.
    DescribedAsOptional,
    /// A description that declares no security at all.
    DescribedWithout,
    /// Imported requests: those that carried a credential are marked. The open ones did not.
    MarkedPrecisely,
    /// Imported requests from a browser recording: every request carried the session.
    MarkedAll,
    /// Requests written by hand, none marked.
    Unmarked,
}

const SOURCES: [Source; 7] = [
    Source::DescribedPrecisely,
    Source::DescribedAtTheRoot,
    Source::DescribedAsOptional,
    Source::DescribedWithout,
    Source::MarkedPrecisely,
    Source::MarkedAll,
    Source::Unmarked,
];

fn scenarios_for(source: Source, ops: &[(&'static str, Op)], generation: &parity_engine::config::Generation) -> Vec<Scenario> {
    let described = |mode: Source| {
        let mut text = String::from("openapi: 3.0.3\ninfo: { title: t, version: '1' }\ncomponents: { securitySchemes: { token: { type: http, scheme: bearer } } }\n");
        if mode == Source::DescribedAtTheRoot {
            text.push_str("security: [{ token: [] }]\n");
        }
        text.push_str("paths:\n");
        for (path, op) in ops {
            let security = match (mode, op) {
                (Source::DescribedPrecisely, Op::Open) => "      security: []\n",
                (Source::DescribedAsOptional, Op::Open) => "      security: [{}, { token: [] }]\n",
                (Source::DescribedPrecisely | Source::DescribedAsOptional, _) => "      security: [{ token: [] }]\n",
                _ => "",
            };
            let parameters = if path.contains("{id}") {
                "      parameters: [{ name: id, in: path, required: true, schema: { type: string } }]\n"
            } else {
                ""
            };
            text.push_str(&format!(
                "  {path}:\n    get:\n{security}{parameters}      responses: {{ '200': {{ description: ok }} }}\n"
            ));
        }
        let root: Value = serde_yaml_ng::from_str(&text).unwrap();
        openapi::generate(&root, "openapi.yaml", generation, &openapi::Filter::default(), &[]).unwrap()
    };
    let listed = |marked: &dyn Fn(Op) -> bool| {
        let mut text = String::from("requests:\n");
        for (path, op) in ops {
            text.push_str(&format!(
                "  - {{ name: \"GET {path}\", path: \"{}\"{} }}\n",
                path.replace("{id}", "17"),
                if marked(*op) { ", credentials: true" } else { "" }
            ));
        }
        parity_engine::scenario::parse_requests(&text, Path::new("calls.yaml"), "calls.yaml").unwrap()
    };
    match source {
        Source::MarkedPrecisely => listed(&|op| op != Op::Open),
        Source::MarkedAll => listed(&|_| true),
        Source::Unmarked => listed(&|_| false),
        described_ => described(described_),
    }
}

/// How a credential is configured for an environment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Carried {
    Bearer,
    Basic,
    HeaderKey,
    Cookie,
    QueryKey,
    InTheAddress,
}

fn environment(name: &str, credential: &str, how: Carried) -> String {
    let url = format!("http://{name}.test");
    match (credential.is_empty(), how) {
        (true, _) => format!("  {name}: {{ url: \"{url}\" }}\n"),
        (_, Carried::Bearer) => format!("  {name}: {{ url: \"{url}\", auth: {{ bearer: \"{credential}\" }} }}\n"),
        (_, Carried::Basic) => {
            format!("  {name}: {{ url: \"{url}\", auth: {{ basic: {{ username: ada, password: \"{credential}\" }} }} }}\n")
        }
        (_, Carried::HeaderKey) => format!("  {name}: {{ url: \"{url}\", headers: {{ X-Api-Key: \"{credential}\" }} }}\n"),
        (_, Carried::Cookie) => format!("  {name}: {{ url: \"{url}\", headers: {{ Cookie: \"session={credential}\" }} }}\n"),
        (_, Carried::QueryKey) => format!("  {name}: {{ url: \"{url}\", query: {{ api_key: \"{credential}\" }} }}\n"),
        (_, Carried::InTheAddress) => format!("  {name}: {{ url: \"http://ada:{credential}@{name}.test\" }}\n"),
    }
}

fn configuration(baseline: &str, candidate: &str, how: Carried, extra: &str) -> Config {
    let raw = format!(
        "version: 1\nenvironments:\n{}{}generation: {{ variations: [valid], random_valid: 0 }}\nidentity: {{ discover: 0 }}\n{extra}",
        environment("baseline", baseline, how),
        environment("candidate", candidate, how),
    );
    Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap()
}

async fn go<T: Transport>(config: &Config, scenarios: &[Scenario], world: &T) -> Report {
    run(config, scenarios, world, &RunOptions::default(), &CancellationToken::new(), &|_| {})
        .await
        .unwrap()
}

/// One run, with the check's requests counted where they arrive: everything that had reached
/// the two environments when the first scenario was started. Never more than six, and the
/// number the report gives.
async fn go_counting(config: &Config, scenarios: &[Scenario], world: &World) -> Report {
    let arrived = AtomicUsize::new(usize::MAX);
    let report = run(
        config,
        scenarios,
        world,
        &RunOptions::default(),
        &CancellationToken::new(),
        &|event| {
            if matches!(event, parity_engine::runner::Event::Started { .. }) {
                arrived.store(world.sent(), Ordering::SeqCst);
            }
        },
    )
    .await
    .unwrap();
    let arrived = arrived.load(Ordering::SeqCst);
    assert!(
        arrived <= 6,
        "{arrived} requests reached the environments before the first scenario"
    );
    if let Some(check) = &report.credentials {
        assert_eq!(check.requests, arrived, "the report counts what the check sent: {check:#?}");
    }
    report
}

/// One run: a source over the first application's operations, the credentials given.
async fn ask(source: Source, world: &World, baseline: &str, candidate: &str) -> Report {
    let config = configuration(baseline, candidate, Carried::Bearer, "");
    let scenarios = scenarios_for(source, &world.apps[0].ops, &config.generation);
    go_counting(&config, &scenarios, world).await
}

/// The same, where the two environments differ: the source describes the operations given.
async fn ask_about(source: Source, ops: &[(&'static str, Op)], world: &World, baseline: &str, candidate: &str) -> Report {
    let config = configuration(baseline, candidate, Carried::Bearer, "");
    let scenarios = scenarios_for(source, ops, &config.generation);
    go_counting(&config, &scenarios, world).await
}

fn outcome(report: &Report) -> (CredentialOutcome, CredentialOutcome) {
    let check = report.credentials.as_ref().expect("the check ran");
    (check.baseline, check.candidate)
}

fn reasons(report: &Report) -> (Option<CredentialReason>, Option<CredentialReason>) {
    let check = report.credentials.as_ref().expect("the check ran");
    (check.baseline_reason, check.candidate_reason)
}

fn rejected(report: &Report) -> Vec<String> {
    report.preflight.as_ref().map(|p| p.rejected.clone()).unwrap_or_default()
}

/// Everything a stopped run must be: nothing ran, at most six requests reached the
/// environments, the report agrees on that count, and no credential is in it.
fn assert_stopped(report: &Report, world: &World, names: &[&str]) {
    assert_eq!(rejected(report), names, "{:#?}", report.credentials);
    assert!(world.sent() <= 6, "{} requests reached the environments", world.sent());
    assert_eq!(report.summary.requests, world.sent(), "the report counts what was sent");
    assert_eq!(report.summary.skipped, report.summary.total);
    assert!(report
        .scenarios
        .iter()
        .all(|s| s.reason_code == Some(ReasonCode::PreflightRejected)));
    let text = serde_json::to_string(report).unwrap();
    assert!(!text.contains(SECRET) && !text.contains(WRONG), "a credential is in the report");
}

/// A run the check did not stop: it sent at most six requests of its own, says so, never
/// reports "not established" without a warning, and no credential is in the report.
fn assert_ran(report: &Report) {
    assert!(report.preflight.is_none(), "stopped: {:#?}", report.preflight);
    if let Some(check) = &report.credentials {
        assert!(check.requests <= 6, "{check:#?}");
        let open = |outcome, reason| outcome == CredentialOutcome::NotEstablished && reason != Some(CredentialReason::NoneConfigured);
        if open(check.baseline, check.baseline_reason) || open(check.candidate, check.candidate_reason) {
            assert!(
                report.policy.warnings.iter().any(|w| w.contains("was not established")),
                "not established, and nothing said: {:?}",
                report.policy.warnings
            );
        }
    }
    let text = serde_json::to_string(report).unwrap();
    assert!(!text.contains(SECRET) && !text.contains(WRONG), "a credential is in the report");
}

const A: CredentialOutcome = CredentialOutcome::Accepted;
const R: CredentialOutcome = CredentialOutcome::Rejected;
const N: CredentialOutcome = CredentialOutcome::NotEstablished;

/// A small API: four operations that need the credential, one that answers anyone.
const SHOP: [(&str, Op); 5] = [
    ("/ping", Op::Open),
    ("/orders", Op::Guarded),
    ("/invoices", Op::Guarded),
    ("/customers", Op::Guarded),
    ("/shipments", Op::Guarded),
];

// F07
/// An answer without substance is never an acceptance. With a description that declares the
/// operations secured, wrong credentials answered with a redirect to the sign-in page, a
/// sign-in page under 200, or an error document under 200 were reported "accepted" by both
/// environments, and the run passed.
#[tokio::test]
async fn an_answer_without_substance_is_never_an_acceptance() {
    for refusal in [Refusal::Redirect, Refusal::SignInPage, Refusal::ErrorDocument] {
        for source in [Source::DescribedPrecisely, Source::MarkedPrecisely] {
            // Wrong in both: nothing here is a plain refusal, so nothing is rejected; it is
            // said to be unsettled, and why.
            let world = twins(app(&SHOP, refusal));
            let report = ask(source, &world, WRONG, WRONG).await;
            assert_eq!(outcome(&report), (N, N), "{refusal:?} {source:?}: {:#?}", report.credentials);
            assert_eq!(reasons(&report).0, Some(CredentialReason::NoDifference), "{refusal:?} {source:?}");
            assert_ran(&report);
            let message = &report.credentials.as_ref().unwrap().message;
            assert!(message.contains("the same with and without the credentials"), "{message}");

            // Wrong in the candidate only: the baseline's credentials make the difference on
            // an operation, the candidate's do not. That is a rejection, and it is named.
            let world = twins(app(&SHOP, refusal));
            let report = ask(source, &world, SECRET, WRONG).await;
            assert_eq!(outcome(&report), (A, R), "{refusal:?} {source:?}: {:#?}", report.credentials);
            assert_stopped(&report, &world, &["candidate"]);

            // Working credentials: accepted, because each environment refuses the same
            // request without them.
            let world = twins(app(&SHOP, refusal));
            let report = ask(source, &world, SECRET, SECRET).await;
            assert_eq!(outcome(&report), (A, A), "{refusal:?} {source:?}: {:#?}", report.credentials);
            assert_ran(&report);
        }
    }
}

// F07
/// A candidate that answers everything to anyone has accepted nothing. It was reported as
/// having accepted the credentials without ever being asked anything without them.
#[tokio::test]
async fn a_stand_in_is_never_credited_with_accepting_credentials() {
    for kind in ["json", "page"] {
        for source in SOURCES {
            let mut candidate = app(&SHOP, Refusal::Unauthorized);
            candidate.stand_in = Some(kind);
            let world = pair(app(&SHOP, Refusal::Unauthorized), candidate);
            let report = ask(source, &world, SECRET, SECRET).await;
            let (baseline, candidate) = outcome(&report);
            assert_ne!(candidate, A, "{kind} {source:?}: {:#?}", report.credentials);
            assert_ne!(baseline, R, "{kind} {source:?}");
            assert_ran(&report);
        }
    }
    // The baseline's first operations are ones the caller may not use (403). It is not named
    // as rejecting anything, so the run goes ahead and the stand-in is compared.
    let ops = [
        ("/a", Op::NotAllowed),
        ("/b", Op::NotAllowed),
        ("/c", Op::NotAllowed),
        ("/orders", Op::Guarded),
    ];
    let mut candidate = app(&ops, Refusal::Unauthorized);
    candidate.stand_in = Some("json");
    let world = pair(app(&ops, Refusal::Unauthorized), candidate);
    let report = ask(Source::DescribedPrecisely, &world, SECRET, SECRET).await;
    assert_ran(&report);
    assert_ne!(outcome(&report).1, A);
}

// F07
/// No answer to the request without credentials is evidence of nothing: a server error or
/// "too many requests" there, followed by an answer with credentials, is not an acceptance.
#[tokio::test]
async fn no_answer_without_credentials_gives_no_acceptance() {
    for status in [500, 503, 429] {
        let mut failing = app(&SHOP, Refusal::Unauthorized);
        failing.nobody_gets = Some(status);
        let world = twins(failing);
        let report = ask(Source::MarkedPrecisely, &world, SECRET, SECRET).await;
        assert_eq!(outcome(&report), (N, N), "{status}: {:#?}", report.credentials);
        assert_ran(&report);
    }
}

// F19
/// What a description says about security is read as it is written: a list with an empty
/// alternative makes credentials optional, an empty list overrides the root, and a
/// requirement is a requirement.
#[test]
fn a_security_requirement_with_an_empty_alternative_is_optional() {
    let secured = |root: &str, operation: &str| {
        let text = format!(
            "{}info: {{ title: t, version: '1' }}\n{root}paths:\n  /thing:\n    get:\n{operation}      responses: {{ '200': {{ description: ok }} }}\n",
            if root.contains("securityDefinitions") { "swagger: '2.0'\n" } else { "openapi: 3.0.3\n" }
        );
        let mut root: Value = serde_yaml_ng::from_str(&text).unwrap();
        if root.get("swagger").is_some() {
            root = parity_engine::sources::import::swagger2_to_openapi3(root).unwrap();
        }
        let config = configuration("", "", Carried::Bearer, "");
        let scenarios = openapi::generate(&root, "openapi.yaml", &config.generation, &openapi::Filter::default(), &[]).unwrap();
        scenarios[0].secured
    };
    let own = |list: &str| format!("      security: {list}\n");
    let at_root = |list: &str| format!("security: {list}\n");
    // The operation's own member.
    assert!(secured("", &own("[{ token: [] }]")));
    assert!(
        secured("", &own("[{ token: [] }, { key: [] }]")),
        "two alternatives, both asking for something"
    );
    assert!(!secured("", &own("[]")));
    assert!(!secured("", &own("[{}]")));
    assert!(
        !secured("", &own("[{}, { token: [] }]")),
        "optional: it answers without credentials"
    );
    assert!(!secured("", &own("[{ token: [] }, {}]")), "optional, whatever the order");
    assert!(!secured("", ""), "nothing declared anywhere");
    // The document's, inherited, overridden, and optional.
    assert!(secured(&at_root("[{ token: [] }]"), ""));
    assert!(
        !secured(&at_root("[{ token: [] }]"), &own("[]")),
        "an empty list overrides the root"
    );
    assert!(!secured(&at_root("[{}, { token: [] }]"), ""), "optional at the root");
    assert!(
        secured(&at_root("[{}, { token: [] }]"), &own("[{ token: [] }]")),
        "required by the operation itself"
    );
    assert!(
        secured(&at_root("[{ token: [] }]"), &own("token")),
        "not a list: the root's applies"
    );
    // Swagger 2 writes the same thing the same way.
    let swagger = "securityDefinitions: { token: { type: apiKey, in: header, name: X-Token } }\n";
    assert!(secured(&format!("{swagger}{}", at_root("[{ token: [] }]")), ""));
    assert!(!secured(&format!("{swagger}{}", at_root("[{}, { token: [] }]")), ""));
}

// F19
/// A declaration says where to ask first. It is not proof: an operation declared secured
/// that answers anyone does not make wrong credentials "accepted", and does not hide the
/// operations that refuse them.
#[tokio::test]
async fn a_declared_operation_that_answers_anyone_proves_nothing() {
    // Two open operations at the shortest addresses, as `/health` and `/version` are.
    let ops = [
        ("/a", Op::Open),
        ("/b", Op::Open),
        ("/orders", Op::Guarded),
        ("/invoices", Op::Guarded),
        ("/customers", Op::Guarded),
    ];
    for source in [Source::DescribedAtTheRoot, Source::DescribedAsOptional] {
        for (baseline, candidate, named) in [(WRONG, WRONG, false), (SECRET, WRONG, true), (WRONG, SECRET, true)] {
            let world = twins(app(&ops, Refusal::Unauthorized));
            let report = ask(source, &world, baseline, candidate).await;
            let (b, c) = outcome(&report);
            assert!(
                report.preflight.is_some(),
                "{source:?} {baseline}/{candidate} was not stopped: {:#?}",
                report.credentials
            );
            assert_eq!(
                b == A,
                baseline == SECRET,
                "{source:?} {baseline}/{candidate}: {:#?}",
                report.credentials
            );
            assert_eq!(
                c == A,
                candidate == SECRET,
                "{source:?} {baseline}/{candidate}: {:#?}",
                report.credentials
            );
            if named {
                assert_stopped(&report, &world, &[if baseline == WRONG { "baseline" } else { "candidate" }]);
            } else if source == Source::DescribedAsOptional {
                // Read as written, the optional requirement leaves `/a` and `/b` undeclared:
                // the operations that are declared are asked at once, and both are named.
                assert_stopped(&report, &world, &["baseline", "candidate"]);
            } else {
                // Both wrong, and two requests went on learning that `/a` and `/b` answer
                // anyone: one environment is refused twice and named, the other once.
                assert_eq!(rejected(&report).len(), 1, "{:#?}", report.credentials);
                assert!(world.sent() <= 6);
                assert_ne!(b, A);
                assert_ne!(c, A);
            }
        }
        // Working credentials: never stopped, and accepted on an operation that refuses a
        // caller without them, not on `/a`.
        let world = twins(app(&ops, Refusal::Unauthorized));
        let report = ask(source, &world, SECRET, SECRET).await;
        assert_eq!(outcome(&report), (A, A), "{source:?}: {:#?}", report.credentials);
        assert_ran(&report);
        let message = &report.credentials.as_ref().unwrap().message;
        assert!(message.contains("refuses GET /orders without the credentials"), "{message}");
    }
    // Every declared operation the six requests reach answers anyone: never "accepted".
    let open = [
        ("/a", Op::Open),
        ("/b", Op::Open),
        ("/c", Op::Open),
        ("/d", Op::Open),
        ("/e", Op::Open),
        ("/f", Op::Open),
    ];
    for token in [SECRET, WRONG] {
        let world = twins(app(&open, Refusal::Unauthorized));
        let report = ask(Source::DescribedAtTheRoot, &world, token, token).await;
        assert_eq!(outcome(&report), (N, N));
        assert_eq!(reasons(&report).0, Some(CredentialReason::OnlyOpenOperations));
        assert_ran(&report);
    }
}

// F19, F25, F26
/// One refusal is not a rejection. An operation that needs a different credential answers
/// 401 to working ones; the run is not stopped for it, wherever it sorts, and the same
/// application with wrong credentials still is.
#[tokio::test]
async fn one_operation_that_needs_another_credential_does_not_stop_working_credentials() {
    let ops = [
        ("/me", Op::Elsewhere),
        ("/orders", Op::Guarded),
        ("/invoices", Op::Guarded),
        ("/customers", Op::Guarded),
        ("/ping-the-server", Op::Open),
    ];
    for source in SOURCES {
        let world = twins(app(&ops, Refusal::Unauthorized));
        let report = ask(source, &world, SECRET, SECRET).await;
        assert_eq!(outcome(&report), (A, A), "{source:?}: {:#?}", report.credentials);
        assert_ran(&report);
        // The refused operation says so for itself.
        assert!(report.scenarios.iter().any(|s| s.reason_code == Some(ReasonCode::AuthRejected)));

        let world = twins(app(&ops, Refusal::Unauthorized));
        let report = ask(source, &world, WRONG, WRONG).await;
        assert_stopped(&report, &world, &["baseline", "candidate"]);

        let world = twins(app(&ops, Refusal::Unauthorized));
        let report = ask(source, &world, SECRET, WRONG).await;
        assert_stopped(&report, &world, &["candidate"]);
        assert_eq!(outcome(&report).0, A, "{source:?}");
    }
    // The shape that was stopped: an operation that answers anyone at the shortest address,
    // then the one that needs another credential, in a recording (every request marked) or
    // in requests with no mark. The one request without credentials went on the open
    // operation, and the 401 that followed was taken for a rejection.
    let recorded = [
        ("/info", Op::Open),
        ("/admin", Op::Elsewhere),
        ("/devices", Op::Guarded),
        ("/drivers", Op::Guarded),
        ("/positions", Op::Guarded),
    ];
    for source in [
        Source::MarkedAll,
        Source::Unmarked,
        Source::DescribedAtTheRoot,
        Source::DescribedWithout,
    ] {
        let world = twins(app(&recorded, Refusal::Unauthorized));
        let report = ask(source, &world, SECRET, SECRET).await;
        assert_ran(&report);
        let (b, c) = outcome(&report);
        assert!(b != R && c != R, "{source:?}: {:#?}", report.credentials);
        // The same requests with wrong credentials are still stopped.
        for (baseline, candidate) in [(WRONG, WRONG), (SECRET, WRONG)] {
            let world = twins(app(&recorded, Refusal::Unauthorized));
            let report = ask(source, &world, baseline, candidate).await;
            assert!(
                report.preflight.is_some(),
                "{source:?} {baseline}/{candidate}: {:#?}",
                report.credentials
            );
            assert!(rejected(&report).contains(&"candidate".to_string()), "{source:?}");
            assert!(world.sent() <= 6);
        }
    }
}

// F19 (the two-of-three case, pinned), F25
/// Two operations that turn the credentials away with 401, and nothing accepted within the
/// first environment's share of the requests, is a rejection: the check cannot tell
/// credentials that are wrong from an API whose first two operations need another kind. A
/// description or marks that single the ordinary operations out avoid it.
#[tokio::test]
async fn two_refusals_and_nothing_accepted_is_a_rejection() {
    let ops = [
        ("/keys", Op::Elsewhere),
        ("/audit", Op::Elsewhere),
        ("/orders", Op::Guarded),
        ("/open-to-everyone", Op::Open),
    ];
    // Every operation declared alike: nothing says which to believe, each is asked without
    // credentials first, and two refusals use the first environment's share.
    let world = twins(app(&ops, Refusal::Unauthorized));
    let report = ask(Source::DescribedAtTheRoot, &world, SECRET, SECRET).await;
    assert_stopped(&report, &world, &["baseline", "candidate"]);
    assert_eq!(reasons(&report).0, Some(CredentialReason::RefusedTwice));
    // The same application, where what is known singles out the operations that need
    // credentials: they are asked with credentials at once, a third is reached, and it accepts.
    let world = twins(app(&ops, Refusal::Unauthorized));
    let report = ask(Source::DescribedPrecisely, &world, SECRET, SECRET).await;
    assert_eq!(outcome(&report), (A, A), "{:#?}", report.credentials);
    assert_ran(&report);
    // And wrong credentials there are refused by all three.
    let world = twins(app(&ops, Refusal::Unauthorized));
    let report = ask(Source::DescribedPrecisely, &world, WRONG, WRONG).await;
    assert_stopped(&report, &world, &["baseline", "candidate"]);
}

// F25
/// Acceptance is "answered with, refused without", whatever the refusal is: an API that
/// tells a caller without credentials "not found", or sends it to a sign-in page, has still
/// refused it. Working credentials were stopped there because only 401 and 403 counted.
#[tokio::test]
async fn refused_without_credentials_is_a_class_not_a_status() {
    let ops = [
        ("/admin", Op::Elsewhere),
        ("/devices", Op::Guarded),
        ("/drivers", Op::Guarded),
        ("/positions", Op::Guarded),
    ];
    for refusal in [Refusal::NotFound, Refusal::Redirect] {
        let mut copy = app(&ops, Refusal::Unauthorized);
        copy.nobody = Some(refusal);
        let world = twins(copy);
        let report = ask(Source::MarkedPrecisely, &world, SECRET, SECRET).await;
        assert_eq!(outcome(&report), (A, A), "{refusal:?}: {:#?}", report.credentials);
        assert_ran(&report);
    }
    // The same through the importer: curl commands, the token on the protected ones only.
    let curl = format!(
        "curl http://baseline.test/info\ncurl -H 'Authorization: Bearer {SECRET}' http://baseline.test/admin\ncurl -H 'Authorization: Bearer {SECRET}' http://baseline.test/devices\ncurl -H 'Authorization: Bearer {SECRET}' http://baseline.test/drivers\n"
    );
    let (imported, notes) = parity_engine::sources::import::from_curl(&curl).unwrap();
    let written = parity_engine::sources::import::write(imported, "calls.sh", notes);
    let yaml = written.requests_yaml.expect("stand-alone requests");
    assert!(!yaml.contains(SECRET), "the credential was imported");
    let scenarios = parity_engine::scenario::parse_requests(&yaml, Path::new("calls.yaml"), "calls.yaml").unwrap();
    let with_info = [
        ("/info", Op::Open),
        ("/admin", Op::Elsewhere),
        ("/devices", Op::Guarded),
        ("/drivers", Op::Guarded),
    ];
    let mut copy = app(&with_info, Refusal::Unauthorized);
    copy.nobody = Some(Refusal::NotFound);
    let world = twins(copy);
    let config = configuration(SECRET, SECRET, Carried::Bearer, "");
    let report = go(&config, &scenarios, &world).await;
    assert_eq!(outcome(&report), (A, A), "{:#?}", report.credentials);
    assert_ran(&report);
}

// F25
/// A candidate that has changed on one operation (it now answers 401 there to everyone) is
/// not a candidate with wrong credentials, when another operation accepts them: the run
/// goes ahead, whichever operation changed. With wrong credentials the candidate is refused
/// on the second operation as well, and named.
#[tokio::test]
async fn a_change_on_one_operation_is_not_rejected_credentials() {
    let ops = [
        ("/tags", Op::Guarded),
        ("/devices", Op::Guarded),
        ("/drivers", Op::Guarded),
        ("/positions", Op::Guarded),
    ];
    for source in [
        Source::MarkedPrecisely,
        Source::MarkedAll,
        Source::Unmarked,
        Source::DescribedPrecisely,
    ] {
        let mut outcomes = Vec::new();
        for broken in ["/tags", "/devices", "/positions"] {
            let mut candidate = app(&ops, Refusal::Unauthorized);
            candidate.broken = Some(broken);
            let world = pair(app(&ops, Refusal::Unauthorized), candidate);
            let report = ask(source, &world, SECRET, SECRET).await;
            assert_ran(&report);
            outcomes.push(outcome(&report));
            // And the operation that changed is reported as changed: the candidate accepts
            // these credentials, so its refusal there is not put down to them.
            let changed: Vec<&str> = report
                .scenarios
                .iter()
                .filter(|s| s.outcome == Outcome::Changed)
                .map(|s| s.name.as_str())
                .collect();
            assert_eq!(changed.len(), 1, "{source:?} {broken}: {changed:?}");
            assert!(changed[0].contains(broken), "{source:?} {broken}: {changed:?}");
            assert!(
                report
                    .scenarios
                    .iter()
                    .all(|s| s.reason_code != Some(ReasonCode::CredentialsRejected)),
                "{source:?} {broken}: \"credentials rejected\" beside credentials the check showed accepted"
            );
        }
        assert_eq!(
            outcomes,
            [(A, A), (A, A), (A, A)],
            "{source:?}: the same whichever operation changed"
        );

        let world = twins(app(&ops, Refusal::Unauthorized));
        let report = ask(source, &world, SECRET, WRONG).await;
        assert_stopped(&report, &world, &["candidate"]);
        assert_eq!(reasons(&report).1, Some(CredentialReason::RefusedWhereTheOtherAccepts));
    }
}

// F25 (the repair: what a scenario says once the check has shown the credentials accepted)
/// A refusal by one environment only is put down to its credentials ("inconclusive:
/// credentials rejected") unless the check has shown that environment accepting them. Then
/// it is a difference in what the environment does, and is reported as a change: a candidate
/// that had changed on one read ended "accepted by both" beside "credentials rejected", and
/// the run passed.
#[tokio::test]
async fn a_refusal_of_credentials_shown_accepted_is_a_change() {
    let ops = [("/tags", Op::Guarded), ("/devices", Op::Guarded), ("/drivers", Op::Guarded)];
    // The candidate now answers 401 on one read, to everyone; or 403, to this caller.
    let unauthorized = {
        let mut candidate = app(&ops, Refusal::Unauthorized);
        candidate.broken = Some("/tags");
        candidate
    };
    let forbidden = {
        let mut candidate = app(&ops, Refusal::Unauthorized);
        candidate.ops[0] = ("/tags", Op::NotAllowed);
        candidate
    };
    for (status, candidate) in [(401, unauthorized), (403, forbidden)] {
        let world = pair(app(&ops, Refusal::Unauthorized), candidate.clone());
        let report = ask(Source::MarkedPrecisely, &world, SECRET, SECRET).await;
        assert_eq!(outcome(&report), (A, A), "{status}: {:#?}", report.credentials);
        assert_ran(&report);
        let tags = report.scenarios.iter().find(|s| s.name.contains("/tags")).unwrap();
        assert_eq!(tags.outcome, Outcome::Changed, "{status}: {:?} {:?}", tags.reason_code, tags.reason);
        assert_eq!(report.summary.changed, 1, "{status}");
        assert_ne!(report.policy.exit_code, 0, "{status}: a change does not pass");

        // With the check switched off nothing has shown the credentials accepted, and the
        // refusal is put down to them, as before.
        let world = pair(app(&ops, Refusal::Unauthorized), candidate);
        let config = configuration(SECRET, SECRET, Carried::Bearer, "execution: { preflight: false }\n");
        let scenarios = scenarios_for(Source::MarkedPrecisely, &ops, &config.generation);
        let report = go(&config, &scenarios, &world).await;
        let tags = report.scenarios.iter().find(|s| s.name.contains("/tags")).unwrap();
        assert_eq!(tags.outcome, Outcome::Inconclusive, "{status}");
        assert_eq!(tags.reason_code, Some(ReasonCode::CredentialsRejected), "{status}");
    }
    // Where the check did not establish that the refusing environment accepts its
    // credentials, a refusal by it alone stays what it was: unsettled, and said to be.
    let open = [
        ("/a", Op::Open),
        ("/b", Op::Open),
        ("/c", Op::Open),
        ("/d", Op::Open),
        ("/tags", Op::Guarded),
        ("/users", Op::Guarded),
    ];
    let mut candidate = app(&open, Refusal::Unauthorized);
    candidate.broken = Some("/tags");
    let world = pair(app(&open, Refusal::Unauthorized), candidate);
    let report = ask(Source::Unmarked, &world, SECRET, SECRET).await;
    assert_ran(&report);
    assert_ne!(outcome(&report).1, A, "{:#?}", report.credentials);
    let tags = report.scenarios.iter().find(|s| s.name.contains("/tags")).unwrap();
    assert_eq!(tags.reason_code, Some(ReasonCode::CredentialsRejected));
}

// F26
/// A read that needs a made-up identifier is asked last: "no such thing" is all it can
/// answer. Working credentials were stopped on `GET /me` 401 beside two such reads.
#[tokio::test]
async fn reads_with_a_made_up_identifier_are_asked_last() {
    let ops = [
        ("/me", Op::Elsewhere),
        ("/jobs/{id}", Op::Missing),
        ("/tags/{id}", Op::Missing),
        ("/api/accounts/orders", Op::Guarded),
        ("/api/accounts/invoices", Op::Guarded),
        ("/api/accounts/customers", Op::Guarded),
    ];
    for source in [Source::DescribedAtTheRoot, Source::DescribedPrecisely] {
        let world = twins(app(&ops, Refusal::Unauthorized));
        let report = ask(source, &world, SECRET, SECRET).await;
        assert_eq!(outcome(&report), (A, A), "{source:?}: {:#?}", report.credentials);
        assert_ran(&report);
        let check = report.credentials.as_ref().unwrap();
        assert!(
            check
                .probes
                .iter()
                .all(|p| !p.request.contains("/jobs/") && !p.request.contains("/tags/")),
            "a made-up identifier was asked: {:?}",
            check.probes
        );

        let world = twins(app(&ops, Refusal::Unauthorized));
        let report = ask(source, &world, WRONG, WRONG).await;
        assert_stopped(&report, &world, &["baseline", "candidate"]);

        // Wrong on the candidate only: the candidate is named, and only the candidate.
        let world = twins(app(&ops, Refusal::Unauthorized));
        let report = ask(source, &world, SECRET, WRONG).await;
        assert_stopped(&report, &world, &["candidate"]);
    }
}

// F26
/// A lone 401 beside answers that neither accept nor reject is not a rejection: beside 403s
/// (recognised, not allowed), beside 404s for made-up identifiers. It is said to be
/// unsettled, and the sentence does not say the operations "answered".
#[tokio::test]
async fn a_lone_refusal_beside_answers_that_decide_nothing_is_not_a_rejection() {
    for others in [Op::NotAllowed, Op::Missing] {
        let ops: Vec<(&'static str, Op)> = match others {
            Op::Missing => vec![("/me", Op::Elsewhere), ("/jobs/{id}", Op::Missing), ("/tags/{id}", Op::Missing)],
            _ => vec![("/me", Op::Elsewhere), ("/adm/a", Op::NotAllowed), ("/adm/b", Op::NotAllowed)],
        };
        let world = twins(app(&ops, Refusal::Unauthorized));
        let report = ask(Source::DescribedAtTheRoot, &world, SECRET, SECRET).await;
        assert_eq!(outcome(&report), (N, N), "{others:?}: {:#?}", report.credentials);
        assert_eq!(reasons(&report).0, Some(CredentialReason::RefusedNotDecisive), "{others:?}");
        assert_ran(&report);
        let message = &report.credentials.as_ref().unwrap().message;
        assert!(message.contains("GET /me (401)"), "{message}");
        assert!(message.contains("One refusal is not a rejection"), "{message}");
        assert!(!message.contains("answered, and nothing shows"), "{message}");
    }
}

// F27
/// Two operations that answer anyone sort first; nothing says which operations need
/// credentials, or everything is said to. One request without credentials each is enough to
/// pass over them, and the protected ones behind them are reached: wrong credentials are
/// stopped, working ones accepted by both environments.
#[tokio::test]
async fn operations_that_answer_anyone_do_not_use_up_the_check() {
    let short = [
        ("/a1", Op::Open),
        ("/a2", Op::Open),
        ("/resources-1", Op::Guarded),
        ("/resources-2", Op::Guarded),
        ("/resources-3", Op::Guarded),
        ("/resources-4", Op::Guarded),
    ];
    // The same application with its open operations at the longest addresses, and listed last.
    let long = [
        ("/r1", Op::Guarded),
        ("/r2", Op::Guarded),
        ("/r3", Op::Guarded),
        ("/r4", Op::Guarded),
        ("/the-open-one", Op::Open),
        ("/the-other-open-one", Op::Open),
    ];
    for source in [
        Source::DescribedWithout,
        Source::Unmarked,
        Source::MarkedAll,
        Source::DescribedAtTheRoot,
    ] {
        for ops in [&short, &long] {
            let world = twins(app(ops, Refusal::Unauthorized));
            let report = ask(source, &world, SECRET, SECRET).await;
            assert_eq!(outcome(&report), (A, A), "{source:?}: {:#?}", report.credentials);
            assert_ran(&report);
            assert!(
                report.policy.warnings.iter().all(|w| !w.contains("credentials")),
                "{:?}",
                report.policy.warnings
            );

            let world = twins(app(ops, Refusal::Unauthorized));
            let report = ask(source, &world, SECRET, WRONG).await;
            assert_stopped(&report, &world, &["candidate"]);

            let world = twins(app(ops, Refusal::Unauthorized));
            let report = ask(source, &world, WRONG, SECRET).await;
            assert_stopped(&report, &world, &["baseline"]);
            assert_eq!(
                outcome(&report).1,
                A,
                "the candidate's are shown to work: {:#?}",
                report.credentials
            );

            let world = twins(app(ops, Refusal::Unauthorized));
            let report = ask(source, &world, WRONG, WRONG).await;
            assert!(report.preflight.is_some(), "{source:?}: {:#?}", report.credentials);
            assert!(world.sent() <= 6);
            if std::ptr::eq(ops, &long) {
                assert_stopped(&report, &world, &["baseline", "candidate"]);
            } else {
                // Two requests went on the open operations: one environment is refused
                // twice and named; the other once, which is said and is not a rejection.
                assert_eq!(rejected(&report).len(), 1, "{:#?}", report.credentials);
                let (b, c) = outcome(&report);
                assert!(b != A && c != A);
            }
        }
    }
    // One open operation first: the same.
    let one = [
        ("/a1", Op::Open),
        ("/resources-1", Op::Guarded),
        ("/resources-2", Op::Guarded),
        ("/resources-3", Op::Guarded),
    ];
    for source in [Source::DescribedWithout, Source::Unmarked, Source::MarkedAll] {
        let world = twins(app(&one, Refusal::Unauthorized));
        let report = ask(source, &world, WRONG, WRONG).await;
        assert!(
            report.preflight.is_some() && world.sent() <= 6,
            "{source:?}: {:#?}",
            report.credentials
        );
        assert!(outcome(&report).0 != A && outcome(&report).1 != A);
        let world = twins(app(&one, Refusal::Unauthorized));
        let report = ask(source, &world, SECRET, SECRET).await;
        assert_eq!(outcome(&report), (A, A));
        assert!(report.policy.warnings.iter().all(|w| !w.contains("credentials")));
    }
}

// F27
/// The limit that remains, stated and not hidden: four operations that answer anyone ahead
/// of the first that does not, and nothing saying which need credentials. The six requests
/// go on learning that. Not established, with the reason and what to do; never "accepted",
/// never a stop.
#[tokio::test]
async fn four_open_operations_first_leave_the_check_unsettled() {
    let ops = [
        ("/a1", Op::Open),
        ("/a2", Op::Open),
        ("/a3", Op::Open),
        ("/a4", Op::Open),
        ("/resources-1", Op::Guarded),
        ("/resources-2", Op::Guarded),
    ];
    for source in [
        Source::DescribedWithout,
        Source::Unmarked,
        Source::MarkedAll,
        Source::DescribedAtTheRoot,
    ] {
        let world = twins(app(&ops, Refusal::Unauthorized));
        let report = ask(source, &world, WRONG, WRONG).await;
        assert_eq!(outcome(&report), (N, N), "{source:?}: {:#?}", report.credentials);
        assert_ran(&report);
        let message = &report.credentials.as_ref().unwrap().message;
        assert!(message.contains("credentials: true"), "what to do is said: {message}");
    }
    // With the protected requests marked, or declared, they are asked first.
    for source in [Source::MarkedPrecisely, Source::DescribedPrecisely, Source::DescribedAsOptional] {
        let world = twins(app(&ops, Refusal::Unauthorized));
        let report = ask(source, &world, WRONG, WRONG).await;
        assert_stopped(&report, &world, &["baseline", "candidate"]);
    }
}

// F27
/// One operation that needs credentials, in an API that is otherwise open. Where the
/// description or the marks say so, it is asked first, and its refusal is the refusal of the
/// only operation said to need them: a rejection. Where nothing says so and the open
/// operations sort ahead of it, the check does not reach a conclusion, and says what to do.
#[tokio::test]
async fn the_only_operation_said_to_need_credentials() {
    let ops = [
        ("/health", Op::Open),
        ("/products", Op::Open),
        ("/catalogue", Op::Open),
        ("/categories", Op::Open),
        ("/recommendations", Op::Open),
        ("/admin/stats", Op::Guarded),
    ];
    for source in [Source::MarkedPrecisely, Source::DescribedPrecisely, Source::DescribedAsOptional] {
        let world = twins(app(&ops, Refusal::Unauthorized));
        let report = ask(source, &world, WRONG, WRONG).await;
        assert_stopped(&report, &world, &["baseline", "candidate"]);
        assert_eq!(reasons(&report).0, Some(CredentialReason::RefusedOnTheOnlyOperation), "{source:?}");
        let world = twins(app(&ops, Refusal::Unauthorized));
        let report = ask(source, &world, SECRET, WRONG).await;
        assert_stopped(&report, &world, &["candidate"]);
        let world = twins(app(&ops, Refusal::Unauthorized));
        let report = ask(source, &world, SECRET, SECRET).await;
        assert_eq!(outcome(&report), (A, A), "{source:?}");
        assert_ran(&report);
    }
    for source in [Source::Unmarked, Source::DescribedWithout] {
        let world = twins(app(&ops, Refusal::Unauthorized));
        let report = ask(source, &world, WRONG, WRONG).await;
        assert_eq!(outcome(&report), (N, N), "{source:?}: {:#?}", report.credentials);
        assert_ran(&report);
        assert!(report.credentials.as_ref().unwrap().message.contains("credentials: true"));
    }
}

// F28
/// A credential answered with 403 is judged by the same difference: 403 with it, where a
/// caller without any gets 403 too, on two operations, is a rejection. 403 where a caller
/// without credentials gets 401 is a caller who is recognised and not allowed, or a key the
/// application does not know; the answers do not say which, and the run is not stopped.
#[tokio::test]
async fn forbidden_is_judged_by_difference() {
    // An application that says 403 to everyone it does not accept.
    for source in SOURCES {
        let world = twins(app(&SHOP, Refusal::Forbidden));
        let report = ask(source, &world, WRONG, WRONG).await;
        assert!(report.preflight.is_some(), "{source:?}: {:#?}", report.credentials);
        assert!(world.sent() <= 6);
        assert!(outcome(&report).0 != A && outcome(&report).1 != A);

        for (baseline, candidate, named) in [(SECRET, WRONG, "candidate"), (WRONG, SECRET, "baseline")] {
            let world = twins(app(&SHOP, Refusal::Forbidden));
            let report = ask(source, &world, baseline, candidate).await;
            assert_stopped(&report, &world, &[named]);
        }
        let world = twins(app(&SHOP, Refusal::Forbidden));
        let report = ask(source, &world, SECRET, SECRET).await;
        assert_eq!(outcome(&report), (A, A), "{source:?}");
        assert_ran(&report);
    }
    // "No key: 401. A key it does not know: 403." Wrong in both cannot be told from a valid
    // key that is not allowed there: unsettled, and said truthfully.
    let mut copy = app(&SHOP, Refusal::Forbidden);
    copy.nobody = Some(Refusal::Unauthorized);
    let world = twins(copy.clone());
    let report = ask(Source::DescribedPrecisely, &world, WRONG, WRONG).await;
    assert_eq!(outcome(&report), (N, N), "{:#?}", report.credentials);
    assert_eq!(reasons(&report).0, Some(CredentialReason::RecognisedNotAnswered));
    assert_ran(&report);
    let message = &report.credentials.as_ref().unwrap().message;
    assert!(
        message.contains("GET /orders (403)") && message.contains("recognised and not allowed"),
        "{message}"
    );
    assert!(!message.contains("answered, and nothing shows"), "{message}");
    // Wrong on one side only is still a difference between the two, and is named.
    for source in [Source::DescribedPrecisely, Source::MarkedAll, Source::Unmarked] {
        let world = twins(copy.clone());
        let report = ask(source, &world, SECRET, WRONG).await;
        assert_stopped(&report, &world, &["candidate"]);
        let world = twins(copy.clone());
        let report = ask(source, &world, WRONG, SECRET).await;
        assert_stopped(&report, &world, &["baseline"]);
    }
    // Working credentials that are not allowed on what is asked first (a limited role), on an
    // application that says 401 to a caller without any: never stopped.
    let limited = [
        ("/adm/a", Op::NotAllowed),
        ("/adm/b", Op::NotAllowed),
        ("/adm/c", Op::NotAllowed),
        ("/orders-of-mine", Op::Guarded),
    ];
    for source in SOURCES {
        let world = twins(app(&limited, Refusal::Unauthorized));
        let report = ask(source, &world, SECRET, SECRET).await;
        assert_ran(&report);
    }
    // One operation refused with 403 on the candidate only, another accepting there: not stopped.
    let mut candidate = app(&SHOP, Refusal::Unauthorized);
    candidate.ops[1] = ("/orders", Op::NotAllowed);
    let world = pair(app(&SHOP, Refusal::Unauthorized), candidate);
    let report = ask(Source::MarkedPrecisely, &world, SECRET, SECRET).await;
    assert_eq!(outcome(&report), (A, A), "{:#?}", report.credentials);
    assert_ran(&report);
}

// F53
/// The credentials of an environment are everything configured for it that identifies the
/// caller: `auth`, credentials in its address, a header key, a cookie, a query key. Wrong
/// ones are stopped however they are configured, and the request "without credentials"
/// carries none of them.
#[tokio::test]
async fn credentials_are_credentials_however_they_are_configured() {
    for how in [
        Carried::Bearer,
        Carried::Basic,
        Carried::HeaderKey,
        Carried::Cookie,
        Carried::QueryKey,
        Carried::InTheAddress,
    ] {
        let scenarios = |config: &Config| scenarios_for(Source::MarkedPrecisely, &SHOP, &config.generation);
        // Wrong in both environments: stopped.
        let world = twins(app(&SHOP, Refusal::Unauthorized));
        let config = configuration(WRONG, WRONG, how, "");
        let report = go(&config, &scenarios(&config), &world).await;
        assert_eq!(rejected(&report), ["baseline", "candidate"], "{how:?}: {:#?}", report.credentials);
        assert!(world.sent() <= 6);
        assert!(
            !report
                .credentials
                .as_ref()
                .unwrap()
                .message
                .contains("no credentials are configured"),
            "{how:?}"
        );

        // Working: accepted, on the evidence of a request that carried nothing at all.
        let world = twins(app(&SHOP, Refusal::Unauthorized));
        let config = configuration(SECRET, SECRET, how, "execution: { preflight: true }\n");
        let report = go(&config, &scenarios(&config), &world).await;
        assert_eq!(outcome(&report), (A, A), "{how:?}: {:#?}", report.credentials);
        let check = report.credentials.as_ref().unwrap();
        let log = world.log.lock().unwrap();
        let controls: Vec<&Sent> = log
            .iter()
            .take(check.requests)
            .filter(|sent| sent.caller == Caller::Nobody)
            .collect();
        assert_eq!(controls.len(), 2, "{how:?}: one request without credentials to each environment");
        assert!(
            controls.iter().all(|sent| !sent.carried),
            "{how:?}: something that identifies the caller was left on"
        );
        let basic = base64::engine::general_purpose::STANDARD.encode(format!("ada:{SECRET}"));
        let text = serde_json::to_string(&report).unwrap();
        assert!(
            !text.contains(SECRET) && !text.contains(&basic),
            "{how:?}: the credential is in the report"
        );
    }
}

// F53
/// A bearer token under `auth`, with a session cookie and a query key beside it, and
/// credentials in the address that `auth` overrides: the request without credentials carries
/// none of the four, and does not start sending the address's credentials as Basic.
#[tokio::test]
async fn the_request_without_credentials_carries_nothing_that_identifies_the_caller() {
    let raw = format!(
        "version: 1\nenvironments:\n  baseline: {{ url: \"http://ci:{SECRET}@baseline.test\", auth: {{ bearer: \"{SECRET}\" }}, headers: {{ Cookie: \"session={SECRET}\", X-Tenant: acme }}, query: {{ api_key: \"{SECRET}\", version: \"2\" }} }}\n  candidate: {{ url: \"http://ci:{SECRET}@candidate.test\", auth: {{ bearer: \"{SECRET}\" }}, headers: {{ Cookie: \"session={SECRET}\", X-Tenant: acme }}, query: {{ api_key: \"{SECRET}\", version: \"2\" }} }}\nidentity: {{ discover: 0 }}\n"
    );
    let config = Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
    struct Recorder(Mutex<Vec<PreparedRequest>>);
    impl Transport for Recorder {
        async fn send(&self, _: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
            self.0.lock().unwrap().push(request.clone());
            let identified =
                request.headers.iter().any(|(name, _)| name == "authorization" || name == "cookie") || request.url.contains("api_key");
            Ok(if identified {
                answer(200, "application/json", "{\"items\":[1]}", None)
            } else {
                answer(401, "application/json", "{\"message\":\"who are you?\"}", None)
            })
        }
    }
    let recorder = Recorder(Mutex::new(Vec::new()));
    let scenarios = parity_engine::scenario::parse_requests(
        "requests:\n  - { name: account, path: /account }\n  - { name: devices, path: /devices }\n",
        Path::new("calls.yaml"),
        "calls.yaml",
    )
    .unwrap();
    let report = run(
        &config,
        &scenarios,
        &recorder,
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap();
    assert_eq!(outcome(&report), (A, A), "{:#?}", report.credentials);
    let sent = recorder.0.lock().unwrap();
    let bare: Vec<&PreparedRequest> = sent
        .iter()
        .filter(|request| !request.headers.iter().any(|(name, _)| name == "authorization"))
        .collect();
    assert_eq!(bare.len(), 2, "one request without credentials to each environment");
    for request in bare {
        assert!(request.headers.iter().all(|(name, _)| name != "cookie"), "{:?}", request.headers);
        assert!(!request.url.contains("api_key") && !request.url.contains(SECRET), "{}", request.url);
        // What is not a credential stays: the request is otherwise the same request.
        assert!(request.url.contains("version=2"), "{}", request.url);
        assert!(
            request.headers.iter().any(|(name, value)| name == "x-tenant" && value == "acme"),
            "{:?}",
            request.headers
        );
    }
}

// F62
/// When no scenario can be asked on its own, the check is not made, and the report says so:
/// a `credentials` block with the reason, and a warning. A read that declares the success
/// it expects is still a read, and is asked.
#[tokio::test]
async fn a_run_with_nothing_to_ask_says_that_no_check_was_made() {
    // Workflows that write, then read back what they wrote.
    let flows = parity_engine::scenario::parse_workflows(
        "workflows:\n  - name: Order\n    credentials: true\n    steps:\n      - request: { method: POST, path: /orders, body: { name: x } }\n        extract: { id: $.id }\n      - request: GET /orders/{{id}}\n",
        Path::new("w.yaml"),
        "w.yaml",
    )
    .unwrap();
    let world = twins(app(&SHOP, Refusal::Unauthorized));
    let config = configuration(WRONG, WRONG, Carried::Bearer, "");
    let report = go(&config, &flows, &world).await;
    assert!(report.preflight.is_none());
    let check = report.credentials.as_ref().expect("the report says what the check did");
    assert_eq!((check.baseline, check.candidate), (N, N));
    assert_eq!(check.baseline_reason, Some(CredentialReason::NoOperationToAsk));
    assert_eq!(check.requests, 0);
    assert!(check.message.contains("The check was not made"), "{}", check.message);
    assert!(
        report.policy.warnings.iter().any(|w| w.contains("The check was not made")),
        "{:?}",
        report.policy.warnings
    );
    // Without credentials configured there is nothing to say.
    let world = twins(app(&SHOP, Refusal::Unauthorized));
    let config = configuration("", "", Carried::Bearer, "");
    let report = go(&config, &flows, &world).await;
    assert!(report.credentials.is_none());
    assert!(report.policy.warnings.iter().all(|w| !w.contains("credentials")));

    // Requests whose author wrote down the status they expect.
    let expecting = |status: u16| {
        parity_engine::scenario::parse_requests(
            &format!("requests:\n  - {{ name: orders, path: /orders, credentials: true, expect: {{ status: {status} }} }}\n  - {{ name: customers, path: /customers, credentials: true, expect: {{ status: {status} }} }}\n"),
            Path::new("calls.yaml"),
            "calls.yaml",
        )
        .unwrap()
    };
    let world = twins(app(&SHOP, Refusal::Unauthorized));
    let config = configuration(WRONG, WRONG, Carried::Bearer, "");
    let report = go(&config, &expecting(200), &world).await;
    assert_stopped(&report, &world, &["baseline", "candidate"]);
    let world = twins(app(&SHOP, Refusal::Unauthorized));
    let config = configuration(SECRET, SECRET, Carried::Bearer, "");
    let report = go(&config, &expecting(200), &world).await;
    assert_eq!(outcome(&report), (A, A));
    // A request that expects to be refused is asking for the refusal: never used as a check.
    let world = twins(app(&SHOP, Refusal::Unauthorized));
    let config = configuration(WRONG, WRONG, Carried::Bearer, "");
    let report = go(&config, &expecting(401), &world).await;
    assert!(report.preflight.is_none());
    assert_eq!(
        report.credentials.as_ref().unwrap().baseline_reason,
        Some(CredentialReason::NoOperationToAsk)
    );
}

// F63
/// A Postman request that carried a credential is marked as needing one: by its own `auth`,
/// its folder's or the collection's, by a credential header, by a key in its query. The
/// value is never kept. Wrong credentials are then stopped on the marked requests.
#[tokio::test]
async fn postman_requests_carry_the_credentials_mark() {
    use serde_json::json;
    // What the collection's author left in it. Not what either environment accepts.
    const STORED: &str = "tok-left-in-the-collection-000";
    let bearer = json!({ "type": "bearer", "bearer": [{ "key": "token", "value": STORED, "type": "string" }] });
    let get = |name: &str, path: &str, extra: Value| {
        let mut request = json!({ "method": "GET", "url": format!("{{{{base}}}}{path}") });
        for (key, value) in extra.as_object().unwrap() {
            request[key] = value.clone();
        }
        json!({ "name": name, "request": request })
    };
    let collection = json!({
        "info": { "name": "Shop", "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" },
        "variable": [{ "key": "base", "value": "" }],
        "item": [
            get("root", "/v1", json!({ "auth": { "type": "noauth" } })),
            get("ping", "/v1/ping", json!({})),
            get("orders", "/v1/accounts/orders", json!({ "auth": bearer })),
            get("by header", "/v1/accounts/customers", json!({ "header": [{ "key": "Authorization", "value": format!("Bearer {STORED}") }] })),
            get("by key header", "/v1/accounts/keys", json!({ "header": [{ "key": "X-Api-Key", "value": STORED }] })),
            get("by query", format!("/v1/accounts/reports?api_key={STORED}").as_str(), json!({})),
            { "name": "Admin", "auth": bearer, "item": [
                get("inherited", "/v1/accounts/invoices", json!({})),
                get("opted out", "/v1/status", json!({ "auth": { "type": "noauth" } })),
            ]},
        ]
    });
    let (scenarios, _) = parity_engine::sources::postman::import(&collection, "shop.postman.json").unwrap();
    let marked: Vec<(&str, bool)> = scenarios.iter().map(|s| (s.name.as_str(), s.secured)).collect();
    assert_eq!(
        marked,
        [
            ("root", false),
            ("ping", false),
            ("orders", true),
            ("by header", true),
            ("by key header", true),
            ("by query", true),
            ("inherited", true),
            ("opted out", false),
        ]
    );
    // A collection-level `auth` applies to every request that does not opt out.
    let mut whole = collection.clone();
    whole["auth"] = bearer.clone();
    let (all, _) = parity_engine::sources::postman::import(&whole, "shop.postman.json").unwrap();
    assert_eq!(
        all.iter().map(|s| s.secured).collect::<Vec<_>>(),
        [false, true, true, true, true, true, true, false]
    );

    // With the mark, the protected requests are asked first, and wrong credentials stop the run.
    let ops = [
        ("/v1", Op::Open),
        ("/v1/ping", Op::Open),
        ("/v1/status", Op::Open),
        ("/v1/accounts/orders", Op::Guarded),
        ("/v1/accounts/customers", Op::Guarded),
        ("/v1/accounts/invoices", Op::Guarded),
        ("/v1/accounts/keys", Op::Guarded),
        ("/v1/accounts/reports", Op::Guarded),
    ];
    let world = twins(app(&ops, Refusal::Unauthorized));
    let config = configuration(WRONG, WRONG, Carried::Bearer, "");
    let report = go(&config, &scenarios, &world).await;
    assert_stopped(&report, &world, &["baseline", "candidate"]);
    assert!(
        report.preflight.as_ref().unwrap().probes.iter().all(|p| p.secured),
        "{:?}",
        report.preflight
    );
}

// F63 (the mark, in the other importers)
/// A request that carried its credential in the address (a query key, or `user:secret@`) is
/// marked like one that carried it in a header.
#[test]
fn a_credential_in_the_address_is_marked_by_the_importers() {
    let (imported, _) = parity_engine::sources::import::from_curl(&format!(
        "curl http://api.test/ping\ncurl 'http://api.test/orders?api_key={SECRET}'\ncurl 'http://api.test/customers?access_token={SECRET}&limit=5'\ncurl http://ada:{SECRET}@api.test/invoices\ncurl 'http://api.test/search?q=key'\n"
    ))
    .unwrap();
    assert_eq!(
        imported.iter().map(|r| (r.path.as_str(), r.credentialed)).collect::<Vec<_>>(),
        [
            ("/ping", false),
            ("/orders", true),
            ("/customers", true),
            ("/invoices", true),
            ("/search", false)
        ]
    );
    let entry = |url: &str| serde_json::json!({ "request": { "method": "GET", "url": url, "headers": [] }, "response": { "status": 200, "content": { "mimeType": "application/json", "text": "{}" } } });
    let har = serde_json::json!({ "log": { "entries": [entry("http://api.test/ping"), entry(&format!("http://api.test/orders?api_key={SECRET}"))] } });
    let (recorded, _) = parity_engine::sources::import::from_har(&har.to_string(), None).unwrap();
    assert_eq!(
        recorded.iter().map(|r| (r.path.as_str(), r.credentialed)).collect::<Vec<_>>(),
        [("/ping", false), ("/orders", true)]
    );
}

// F88
/// The sentence that goes with "not established" is built from what was seen. It does not
/// say an operation "answered" when it was refused, failed, or never replied.
#[tokio::test]
async fn the_reason_is_worded_from_what_was_seen() {
    let paths = [("/orders", Op::Guarded), ("/customers", Op::Guarded), ("/invoices", Op::Guarded)];
    // Both environments fail on everything.
    struct Down(u16);
    impl Transport for Down {
        async fn send(&self, _: Side, _: &PreparedRequest) -> Result<RawResponse, TransportError> {
            Ok(answer(self.0, "application/json", "{\"message\":\"x\"}", None))
        }
    }
    for status in [500, 503] {
        let config = configuration(SECRET, SECRET, Carried::Bearer, "");
        let scenarios = scenarios_for(Source::MarkedPrecisely, &paths, &config.generation);
        let report = run(
            &config,
            &scenarios,
            &Down(status),
            &RunOptions::default(),
            &CancellationToken::new(),
            &|_| {},
        )
        .await
        .unwrap();
        let check = report.credentials.as_ref().unwrap();
        assert_eq!((check.baseline, check.candidate), (N, N));
        assert_eq!(check.baseline_reason, Some(CredentialReason::NoAnswer));
        assert!(check.message.contains(&format!("({status})")), "{}", check.message);
        assert!(!check.message.contains("answered"), "{}", check.message);
    }
    // The candidate does not reply: to anything, or to anything after the request that
    // prepared it (a server that went away as the run began).
    struct HalfDown(World, usize, std::sync::atomic::AtomicUsize);
    impl Transport for HalfDown {
        async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
            if side == Side::Candidate && self.2.fetch_add(1, std::sync::atomic::Ordering::SeqCst) >= self.1 {
                return Err(TransportError::new(
                    parity_engine::report::TransportErrorKind::Connect,
                    "connection refused",
                ));
            }
            self.0.send(side, request).await
        }
    }
    let config = configuration(SECRET, SECRET, Carried::Bearer, "");
    let scenarios = scenarios_for(Source::MarkedPrecisely, &paths, &config.generation);
    // A candidate that is not there at all is not a question of credentials: the run says
    // that it did not answer, once, and nothing about the check.
    let absent = HalfDown(twins(app(&paths, Refusal::Unauthorized)), 0, Default::default());
    let report = run(
        &config,
        &scenarios,
        &absent,
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap();
    assert!(report.credentials.is_none(), "{:#?}", report.credentials);
    assert!(
        !report.policy.warnings.iter().any(|warning| warning.contains("credentials")),
        "{:?}",
        report.policy.warnings
    );
    assert!(
        parity_engine::render::headline(&report).ends_with("(candidate) did not answer: connection refused. Is it running?"),
        "{}",
        parity_engine::render::headline(&report)
    );
    // One that answered while it was prepared and gives no answer after is there: what the
    // check found is said, in the words for an environment that did not reply.
    let config = configuration(SECRET, SECRET, Carried::Bearer, "state: { reset: [{ request: GET /orders }] }\n");
    let half = HalfDown(twins(app(&paths, Refusal::Unauthorized)), 1, Default::default());
    let report = run(
        &config,
        &scenarios,
        &half,
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap();
    let check = report.credentials.as_ref().unwrap();
    assert_eq!((check.baseline, check.candidate), (A, N), "{check:#?}");
    assert_eq!(check.candidate_reason, Some(CredentialReason::NoAnswer));
    assert!(check.message.contains("no answer"), "{}", check.message);
    assert!(
        check.message.contains("not established for the candidate environment"),
        "{}",
        check.message
    );
    // Only operations that answer anyone: said as that, with what to do about it.
    let open = [("/health", Op::Open), ("/version", Op::Open)];
    let world = twins(app(&open, Refusal::Unauthorized));
    let report = ask(Source::Unmarked, &world, SECRET, SECRET).await;
    let check = report.credentials.as_ref().unwrap();
    assert_eq!(check.baseline_reason, Some(CredentialReason::OnlyOpenOperations));
    assert!(check.message.contains("answer a caller without credentials"), "{}", check.message);
    assert!(check.message.contains("credentials: true"), "{}", check.message);
}

/// The outcome and everything said about it is the same on every run (H4): the order of the
/// requests is fixed, and nothing depends on timing.
#[tokio::test]
async fn the_check_is_the_same_on_every_run() {
    let ops = [
        ("/a1", Op::Open),
        ("/me", Op::Elsewhere),
        ("/orders", Op::Guarded),
        ("/jobs/{id}", Op::Missing),
        ("/invoices", Op::Guarded),
    ];
    for source in SOURCES {
        for (baseline, candidate) in [(SECRET, SECRET), (WRONG, WRONG), (SECRET, WRONG), (WRONG, SECRET)] {
            let mut seen = Vec::new();
            for _ in 0..3 {
                let world = twins(app(&ops, Refusal::Unauthorized));
                let report = ask(source, &world, baseline, candidate).await;
                seen.push(serde_json::to_string(&report.credentials).unwrap());
            }
            assert!(seen.windows(2).all(|pair| pair[0] == pair[1]), "{source:?} {baseline}/{candidate}");
        }
    }
}

/// With no credentials configured for one environment only, it is refused where the other's
/// are accepted, and that is said as what it is.
#[tokio::test]
async fn an_environment_without_credentials_beside_one_with() {
    let world = twins(app(&SHOP, Refusal::Unauthorized));
    let report = ask(Source::MarkedPrecisely, &world, SECRET, "").await;
    assert_stopped(&report, &world, &["candidate"]);
    assert_eq!(
        reasons(&report),
        (
            Some(CredentialReason::AnsweredWithRefusedWithout),
            Some(CredentialReason::NoneConfiguredAndRefused)
        )
    );
    let message = &report.preflight.as_ref().unwrap().message;
    assert!(
        message.contains("o credentials are configured for the candidate environment"),
        "{message}"
    );
}

// ───────────────────────────── what a credential is, and what is not one ─────────────────────────────

/// Two environments whose every answer comes from a function of which one is asked, the path,
/// and the request. Everything sent is kept, in order.
struct Scripted<F> {
    answer: F,
    sent: Mutex<Vec<(usize, PreparedRequest)>>,
}

fn scripted<F>(answer: F) -> Scripted<F>
where
    F: Fn(usize, &str, &PreparedRequest) -> RawResponse + Send + Sync + 'static,
{
    Scripted {
        answer,
        sent: Mutex::new(Vec::new()),
    }
}

fn path_of(request: &PreparedRequest) -> String {
    let address = request.url.split(['?', '#']).next().unwrap_or_default();
    address
        .split("://")
        .nth(1)
        .and_then(|rest| rest.find('/').map(|at| rest[at..].to_string()))
        .unwrap_or_else(|| "/".to_string())
}

fn query_of(request: &PreparedRequest, name: &str) -> Option<String> {
    let query = request.url.split_once('?').map(|(_, query)| query)?;
    query.split('&').find_map(|pair| {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        (key == name).then(|| value.to_string())
    })
}

fn header_of<'a>(request: &'a PreparedRequest, name: &str) -> Option<&'a str> {
    request
        .headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}

impl<F> Transport for Scripted<F>
where
    F: Fn(usize, &str, &PreparedRequest) -> RawResponse + Send + Sync + 'static,
{
    async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        let side = usize::from(side == Side::Candidate);
        self.sent.lock().unwrap().push((side, request.clone()));
        Ok((self.answer)(side, &path_of(request), request))
    }
}

const DATA: &str = "{\"items\":[{\"name\":\"first\",\"total\":3}]}";

fn data() -> RawResponse {
    answer(200, "application/json", DATA, None)
}

fn who_are_you() -> RawResponse {
    answer(401, "application/json", "{\"message\":\"who are you?\"}", None)
}

fn holds(request: &PreparedRequest, token: &str) -> bool {
    header_of(request, "authorization") == Some(format!("Bearer {token}").as_str())
}

/// One operation that answers anyone and requires a parameter of its own, by the name and the
/// place given; three that need the bearer token.
fn needs_its_parameter(
    place: &'static str,
    name: &'static str,
) -> impl Fn(usize, &str, &PreparedRequest) -> RawResponse + Send + Sync + 'static {
    move |_, path, request| match path {
        "/cfg" => {
            let present = match place {
                "query" => query_of(request, name).is_some(),
                _ => header_of(request, name).is_some(),
            };
            if present {
                answer(200, "application/json", "{\"value\":\"dark\",\"updated\":\"2026-01-01\"}", None)
            } else {
                answer(
                    if name == "pageToken" { 422 } else { 400 },
                    "application/json",
                    "{\"message\":\"a parameter is required\"}",
                    None,
                )
            }
        }
        "/orders" | "/invoices" | "/customers" => {
            if holds(request, SECRET) {
                data()
            } else {
                who_are_you()
            }
        }
        _ => answer(404, "application/json", "{\"message\":\"no such route\"}", None),
    }
}

/// The same four operations from each kind of source, the open one carrying its parameter.
fn with_a_parameter(source: Source, place: &str, name: &str, generation: &parity_engine::config::Generation) -> Vec<Scenario> {
    let guarded = ["/orders", "/invoices", "/customers"];
    match source {
        Source::DescribedAtTheRoot | Source::DescribedWithout => {
            let mut text = String::from("openapi: 3.0.3\ninfo: { title: t, version: '1' }\ncomponents: { securitySchemes: { token: { type: http, scheme: bearer } } }\n");
            if source == Source::DescribedAtTheRoot {
                text.push_str("security: [{ token: [] }]\n");
            }
            text.push_str(&format!(
                "paths:\n  /cfg:\n    get:\n      security: []\n      parameters: [{{ name: {name}, in: {place}, required: true, schema: {{ type: string }}, example: theme }}]\n      responses: {{ '200': {{ description: ok }} }}\n"
            ));
            for path in guarded {
                text.push_str(&format!(
                    "  {path}:\n    get:\n      responses: {{ '200': {{ description: ok }} }}\n"
                ));
            }
            let root: Value = serde_yaml_ng::from_str(&text).unwrap();
            openapi::generate(&root, "openapi.yaml", generation, &openapi::Filter::default(), &[]).unwrap()
        }
        _ => {
            let mark = if source == Source::MarkedAll { ", credentials: true" } else { "" };
            let own = match place {
                "query" => format!("query: {{ {name}: theme }}"),
                _ => format!("headers: {{ {name}: theme }}"),
            };
            let mut text = format!("requests:\n  - {{ name: cfg, path: /cfg, {own}{mark} }}\n");
            for path in guarded {
                text.push_str(&format!("  - {{ name: \"GET {path}\", path: {path}{mark} }}\n"));
            }
            parity_engine::scenario::parse_requests(&text, Path::new("calls.yaml"), "calls.yaml").unwrap()
        }
    }
}

// F53 (the repair: what the request without credentials leaves off)
/// A parameter of a request is not a credential, whatever it is called. An operation that
/// answers anyone and requires `key`, `lookup_key`, `pageToken` or `X-Continuation-Token`
/// answered "bad request" once that was taken off with the credentials, and "refused without,
/// answered with" made wrong credentials, and no credentials at all, "accepted".
#[tokio::test]
async fn a_parameter_of_the_request_is_not_a_credential_whatever_it_is_called() {
    let parameters = [
        ("query", "key"),
        ("query", "lookup_key"),
        ("query", "pageToken"),
        ("query", "signature"),
        ("header", "X-Continuation-Token"),
        ("header", "X-Sync-Secret"),
    ];
    for (place, name) in parameters {
        for source in [
            Source::Unmarked,
            Source::MarkedAll,
            Source::DescribedAtTheRoot,
            Source::DescribedWithout,
        ] {
            let cell = format!("{place} {name} {source:?}");
            let run_with = |baseline: &'static str, candidate: &'static str| {
                let cell = cell.clone();
                async move {
                    let world = scripted(needs_its_parameter(place, name));
                    let config = configuration(baseline, candidate, Carried::Bearer, "");
                    let scenarios = with_a_parameter(source, place, name, &config.generation);
                    let report = go(&config, &scenarios, &world).await;
                    // Whatever was sent to the open operation, by the check or after it,
                    // carried the operation's own parameter: only credentials are taken off.
                    let sent = world.sent.lock().unwrap();
                    let own = report.credentials.as_ref().map_or(0, |check| check.requests);
                    assert!(own <= 6, "{cell}: {own} requests");
                    for (_, request) in sent.iter().filter(|(_, request)| path_of(request) == "/cfg") {
                        let kept = match place {
                            "query" => query_of(request, name).is_some(),
                            _ => header_of(request, name).is_some(),
                        };
                        assert!(
                            kept,
                            "{cell}: the operation's own parameter was taken off: {} {:?}",
                            request.url, request.headers
                        );
                    }
                    report
                }
            };
            // Wrong in both: never accepted, and stopped. (Where nothing singles the open
            // operation out, a request goes on learning that it answers anyone, and one
            // environment is refused twice and named, the other once.)
            let report = run_with(WRONG, WRONG).await;
            let (b, c) = outcome(&report);
            assert!(b != A && c != A, "{cell}: {:#?}", report.credentials);
            assert!(report.preflight.is_some(), "{cell}: not stopped: {:#?}", report.credentials);
            if source == Source::DescribedAtTheRoot {
                assert_eq!(rejected(&report), ["baseline", "candidate"], "{cell}");
            }
            // Wrong in one: that one is named, and the other's are accepted on an operation
            // that needs them, not on the one that needs its parameter.
            let report = run_with(SECRET, WRONG).await;
            assert_eq!(outcome(&report), (A, R), "{cell}: {:#?}", report.credentials);
            let report = run_with(WRONG, SECRET).await;
            assert_eq!(outcome(&report), (R, A), "{cell}: {:#?}", report.credentials);
            // Working: accepted, on an operation that refuses a caller without them.
            let report = run_with(SECRET, SECRET).await;
            assert_eq!(outcome(&report), (A, A), "{cell}: {:#?}", report.credentials);
            let message = &report.credentials.as_ref().unwrap().message;
            assert!(!message.contains("GET /cfg without the credentials"), "{cell}: {message}");
            assert_ran(&report);
            // None configured: nothing is "accepted". Where the description says most of the
            // run needs credentials, the run is stopped for want of them, as it always was.
            let report = run_with("", "").await;
            let (b, c) = outcome(&report);
            assert!(b != A && c != A, "{cell}: {:#?}", report.credentials);
            if source == Source::DescribedAtTheRoot {
                assert_eq!(
                    reasons(&report),
                    (
                        Some(CredentialReason::NoneConfiguredAndRefused),
                        Some(CredentialReason::NoneConfiguredAndRefused)
                    ),
                    "{cell}"
                );
            }
        }
    }
}

// F53 (the repair: what counts as credentials being configured)
/// An API with no authentication at all, and nothing configured that identifies a caller: a
/// pagination token on one request, or a sort key sent to the whole environment, is not a
/// credential. No check of credentials is reported, nothing is warned about, and nothing the
/// environment was told to send is ever taken off.
#[tokio::test]
async fn a_parameter_named_like_a_secret_does_not_make_credentials_exist() {
    let open = |_: usize, path: &str, _: &PreparedRequest| match path {
        "/events" | "/venues" | "/artists" => data(),
        _ => answer(404, "application/json", "{\"message\":\"no such route\"}", None),
    };
    let cases = [
        // On one request.
        (
            "requests:\n  - { name: events, path: /events, query: { page_token: \"c2Vjb25kLXBhZ2U\" } }\n  - { name: venues, path: /venues }\n  - { name: artists, path: /artists }\n",
            "",
        ),
        (
            "requests:\n  - { name: events, path: /events, headers: { X-Continuation-Token: p2 } }\n  - { name: venues, path: /venues }\n  - { name: artists, path: /artists }\n",
            "",
        ),
        // On every request to the environment.
        (
            "requests:\n  - { name: events, path: /events }\n  - { name: venues, path: /venues }\n  - { name: artists, path: /artists }\n",
            ", query: { sort_key: name, lookup_key: all }, headers: { X-Tenant: acme, Accept-Language: en }",
        ),
    ];
    for (requests, environment) in cases {
        let raw = format!(
            "version: 1\nenvironments:\n  baseline: {{ url: \"http://baseline.test\"{environment} }}\n  candidate: {{ url: \"http://candidate.test\"{environment} }}\nidentity: {{ discover: 0 }}\n"
        );
        let config = Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
        let scenarios = parity_engine::scenario::parse_requests(requests, Path::new("calls.yaml"), "calls.yaml").unwrap();
        let world = scripted(open);
        let report = go(&config, &scenarios, &world).await;
        assert!(report.preflight.is_none());
        assert_eq!(
            reasons(&report),
            (Some(CredentialReason::NoneConfigured), Some(CredentialReason::NoneConfigured)),
            "{requests}{environment}: {:#?}",
            report.credentials
        );
        assert!(
            report.policy.warnings.iter().all(|w| !w.contains("credentials")),
            "{:?}",
            report.policy.warnings
        );
        assert!(parity_engine::render::credentials_line(&report).is_none());
        // Each read was asked once of each environment, as it is: no second request with
        // something taken off.
        let check = report.credentials.as_ref().unwrap();
        assert_eq!(check.requests, 6, "{:?}", check.probes);
        assert_eq!(check.probes.len(), 3, "{:?}", check.probes);
        if !environment.is_empty() {
            let sent = world.sent.lock().unwrap();
            assert!(
                sent.iter().all(|(_, request)| request.url.contains("sort_key=name")
                    && request.url.contains("lookup_key=all")
                    && header_of(request, "x-tenant") == Some("acme")),
                "something the environment was told to send was taken off"
            );
        }
    }
}

// F53 (the repair: a credential a request file writes down for itself)
/// HTTP's own credential headers are credentials wherever they are written: a request that
/// carries its own `Authorization` is asked without it. A value a description's generator
/// made up for a header parameter is nobody's credential, whatever the parameter is called.
#[tokio::test]
async fn the_headers_http_gives_to_credentials_are_credentials_wherever_they_are_written() {
    let api = |_: usize, path: &str, request: &PreparedRequest| match path {
        "/orders" | "/invoices" => {
            if holds(request, SECRET) {
                data()
            } else {
                who_are_you()
            }
        }
        _ => answer(404, "application/json", "{\"message\":\"no such route\"}", None),
    };
    // Written into the request file, with nothing configured for either environment.
    let own = format!(
        "requests:\n  - {{ name: orders, path: /orders, headers: {{ Authorization: \"Bearer {SECRET}\" }} }}\n  - {{ name: invoices, path: /invoices, headers: {{ Authorization: \"Bearer {SECRET}\" }} }}\n"
    );
    let config = configuration("", "", Carried::Bearer, "");
    let scenarios = parity_engine::scenario::parse_requests(&own, Path::new("calls.yaml"), "calls.yaml").unwrap();
    let world = scripted(api);
    let report = go(&config, &scenarios, &world).await;
    assert_eq!(outcome(&report), (A, A), "{:#?}", report.credentials);
    {
        let sent = world.sent.lock().unwrap();
        let check = report.credentials.as_ref().unwrap();
        let bare = sent
            .iter()
            .take(check.requests)
            .filter(|(_, request)| header_of(request, "authorization").is_none())
            .count();
        assert_eq!(bare, 2, "one request without it to each environment");
    }
    assert!(!serde_json::to_string(&report).unwrap().contains(SECRET));

    // Made up by the generator for a header parameter the description declares (a key, in
    // descriptions that list it as a parameter of each operation): not a credential, and no
    // credentials are configured. The run was told "both environments reject the
    // credentials", of which there were none.
    let text = "openapi: 3.0.3\ninfo: { title: t, version: '1' }\npaths:\n  /orders:\n    get:\n      parameters: [{ name: X-Api-Key, in: header, required: true, schema: { type: string } }]\n      responses: { '200': { description: ok } }\n  /invoices:\n    get:\n      parameters: [{ name: X-Api-Key, in: header, required: true, schema: { type: string } }]\n      responses: { '200': { description: ok } }\n";
    let root: Value = serde_yaml_ng::from_str(text).unwrap();
    let scenarios = openapi::generate(&root, "openapi.yaml", &config.generation, &openapi::Filter::default(), &[]).unwrap();
    let world = scripted(api);
    let report = go(&config, &scenarios, &world).await;
    let check = report.credentials.as_ref().unwrap();
    assert!(check.baseline != A && check.candidate != A, "{check:#?}");
    assert!(
        !check.message.contains("rejects the credentials"),
        "no credentials are configured: {}",
        check.message
    );
    // The made-up header was on every request the check sent: it was never taken off as if
    // it were a credential, and no request was sent a second time without it.
    let sent = world.sent.lock().unwrap();
    assert!(sent.len() >= check.requests && check.requests > 0);
    assert!(
        sent.iter()
            .take(check.requests)
            .all(|(_, request)| header_of(request, "x-api-key").is_some()),
        "the generated header parameter was taken off"
    );
    assert_eq!(check.probes.len(), 2, "each read asked once: {:?}", check.probes);
}

// F27 (the repair: environments that differ in what they guard)
/// What one environment answers a caller without credentials says where to ask next. It is
/// not that environment's word for the other. A candidate that guards what the baseline
/// leaves open, and turns its credentials away, was never asked anything with them: the run
/// went ahead on "only operations that answer anyone". It is asked, and named.
#[tokio::test]
async fn an_environment_is_asked_for_itself_whatever_the_other_answers() {
    let open: Vec<(&'static str, Op)> = SHOP.iter().map(|(path, _)| (*path, Op::Open)).collect();
    for source in SOURCES {
        // The candidate's credentials are wrong.
        let world = pair(app(&open, Refusal::Unauthorized), app(&SHOP, Refusal::Unauthorized));
        let report = ask_about(source, &SHOP, &world, SECRET, WRONG).await;
        assert_stopped(&report, &world, &["candidate"]);
        assert_ne!(outcome(&report).0, A, "{source:?}: the baseline answers anyone");
        // The candidate's credentials are right: it guards what the baseline does not, which
        // is for the comparison to say. Nothing is rejected, and the baseline, which answers
        // anyone, is never "accepted".
        let world = pair(app(&open, Refusal::Unauthorized), app(&SHOP, Refusal::Unauthorized));
        let report = ask_about(source, &SHOP, &world, SECRET, SECRET).await;
        assert_ran(&report);
        let (b, c) = outcome(&report);
        assert!(b == N && c != R, "{source:?}: {:#?}", report.credentials);
        // The other way round: the baseline guards and refuses, the candidate answers anyone.
        // Where the description or the marks say which operations need credentials, the
        // baseline is asked them one after the other and named. Where nothing does, one
        // request goes on the operation that answers anyone and the baseline is refused
        // once: an environment that answers anyone accepts nothing, so there is nothing to
        // read that one refusal against, and it is said to be unsettled.
        let world = pair(app(&SHOP, Refusal::Unauthorized), app(&open, Refusal::Unauthorized));
        let report = ask_about(source, &SHOP, &world, WRONG, SECRET).await;
        let (b, c) = outcome(&report);
        assert!(b != A && c != A, "{source:?}: {:#?}", report.credentials);
        if matches!(
            source,
            Source::DescribedPrecisely | Source::DescribedAsOptional | Source::MarkedPrecisely
        ) {
            assert_stopped(&report, &world, &["baseline"]);
        } else {
            assert_ran(&report);
            assert_eq!(reasons(&report).0, Some(CredentialReason::RefusedNotDecisive), "{source:?}");
        }
    }
    // The same with nothing left over to ask the candidate a second time: one 401 to its
    // credentials on an operation the baseline answers is the evidence. The baseline is the
    // reference; what it serves is there to be had.
    let fewer = &SHOP[..4];
    let open_four: Vec<(&'static str, Op)> = fewer.iter().map(|(path, _)| (*path, Op::Open)).collect();
    for source in SOURCES {
        let world = pair(app(&open_four, Refusal::Unauthorized), app(fewer, Refusal::Unauthorized));
        let report = ask_about(source, fewer, &world, SECRET, WRONG).await;
        assert_stopped(&report, &world, &["candidate"]);
        let message = &report.preflight.as_ref().unwrap().message;
        assert!(
            message.contains("If the candidate's credentials are right, the candidate has changed on that operation")
                || reasons(&report).1 == Some(CredentialReason::RefusedTwice),
            "{source:?}: {message}"
        );
    }
    // No credentials configured for the candidate at all, beside a baseline that has them:
    // it is asked as it is. Where the description says most of the run needs credentials and
    // it refuses what it is asked, the run stops for want of them.
    for source in [Source::DescribedPrecisely, Source::DescribedAsOptional] {
        let world = pair(app(&open, Refusal::Unauthorized), app(&SHOP, Refusal::Unauthorized));
        let report = ask_about(source, &SHOP, &world, SECRET, "").await;
        assert_stopped(&report, &world, &["candidate"]);
        assert_eq!(reasons(&report).1, Some(CredentialReason::NoneConfiguredAndRefused), "{source:?}");
        let message = &report.preflight.as_ref().unwrap().message;
        assert!(message.contains("asks for credentials and none are configured for it"), "{message}");
    }
    // Where nothing says which operations need credentials, an operation that answers anyone
    // answering it is enough not to stop.
    let world = pair(app(&open, Refusal::Unauthorized), app(&SHOP, Refusal::Unauthorized));
    let report = ask_about(Source::Unmarked, &SHOP, &world, SECRET, "").await;
    assert_ran(&report);
    assert_eq!(reasons(&report).1, Some(CredentialReason::NoneConfigured));
}

// F07 (the repair: what a stand-in must not be taken for)
/// The reverse is not evidence. A candidate that answers what the baseline refuses its
/// credentials may be a stand-in that answers everything, or have stopped asking who is
/// calling, while the baseline rightly wants a credential the run does not have. One refusal
/// by the baseline beside such a candidate is not a rejection: the run goes ahead, and the
/// stand-in is compared.
#[tokio::test]
async fn a_candidate_that_answers_anyone_is_not_evidence_against_the_baseline() {
    // The baseline's first operation needs another credential (401 to the working one); the
    // second is a read of something that does not exist.
    let ops = [
        ("/a1", Op::Elsewhere),
        ("/a2/{id}", Op::Missing),
        ("/orders", Op::Guarded),
        ("/invoices", Op::Guarded),
    ];
    for kind in ["json", "page"] {
        for source in SOURCES {
            let mut candidate = app(&ops, Refusal::Unauthorized);
            candidate.stand_in = Some(kind);
            let world = pair(app(&ops, Refusal::Unauthorized), candidate);
            let report = ask(source, &world, SECRET, SECRET).await;
            let (b, c) = outcome(&report);
            assert_ne!(b, R, "{kind} {source:?}: {:#?}", report.credentials);
            assert_ne!(c, A, "{kind} {source:?}");
            assert_ran(&report);
        }
    }
    // A candidate that has lost its guard on every operation, and a baseline whose
    // credentials are right: the same.
    let open: Vec<(&'static str, Op)> = ops.iter().map(|(path, _)| (*path, Op::Open)).collect();
    for source in SOURCES {
        let world = pair(app(&ops, Refusal::Unauthorized), app(&open, Refusal::Unauthorized));
        let report = ask_about(source, &ops, &world, SECRET, SECRET).await;
        assert_ne!(outcome(&report).0, R, "{source:?}: {:#?}", report.credentials);
        assert_ran(&report);
    }
}

// F27 (the repair: requests nothing better can use)
/// An environment may turn away credentials it does not know even where it asks for none.
/// When everything that was reached answers a caller without credentials, the requests that
/// are left are spent asking the same operations with them: answered, that proves nothing;
/// answered with 401, it is the credentials that are refused.
#[tokio::test]
async fn credentials_refused_where_none_are_needed_are_rejected() {
    let ops = [("/a", Op::Open), ("/b", Op::Open), ("/c", Op::Open), ("/d", Op::Open)];
    let strict = || {
        let mut copy = app(&ops, Refusal::Unauthorized);
        copy.strict = true;
        copy
    };
    for source in [
        Source::Unmarked,
        Source::DescribedWithout,
        Source::MarkedAll,
        Source::DescribedAtTheRoot,
    ] {
        let world = twins(strict());
        let report = ask(source, &world, SECRET, WRONG).await;
        assert_stopped(&report, &world, &["candidate"]);

        // Wrong in the baseline only, behind three operations it answers without credentials:
        // its one request with them is refused, and the candidate's last request shows the
        // candidate answering the same operation to anyone. Nothing says the baseline does
        // too, so its single refusal stays unsettled. (With fewer operations ahead it is
        // asked both ways itself: below.)
        let world = twins(strict());
        let report = ask(source, &world, WRONG, SECRET).await;
        assert_ran(&report);
        assert_eq!(reasons(&report).0, Some(CredentialReason::RefusedNotDecisive), "{source:?}");

        let world = twins(strict());
        let report = ask(source, &world, WRONG, WRONG).await;
        assert!(report.preflight.is_some(), "{source:?}: {:#?}", report.credentials);
        assert!(world.sent() <= 6);
        let (b, c) = outcome(&report);
        assert!(b != A && c != A);

        // Working credentials on the same application: nothing is refused, nothing is
        // established, and the run goes ahead.
        let world = twins(strict());
        let report = ask(source, &world, SECRET, SECRET).await;
        assert_eq!(outcome(&report), (N, N), "{source:?}: {:#?}", report.credentials);
        assert_ran(&report);
    }
    // Said as what it is, where the same environment was asked both ways: it answers the
    // operation without credentials, and answers 401 to the ones it was given.
    let two = [("/a", Op::Open), ("/b", Op::Open)];
    let mut copy = app(&two, Refusal::Unauthorized);
    copy.strict = true;
    let world = twins(copy);
    let report = ask(Source::Unmarked, &world, WRONG, SECRET).await;
    assert_stopped(&report, &world, &["baseline"]);
    assert_eq!(reasons(&report).0, Some(CredentialReason::UnauthorizedWhereAnswered));
    let message = &report.preflight.as_ref().unwrap().message;
    assert!(
        message.contains("answers its credentials with 401 on GET /a, which it answers to a caller without any"),
        "{message}"
    );
}

// F27 (the repair: the last request of an environment's share)
/// Three operations that answer anyone ahead of the first that does not, and nothing saying
/// which need credentials. The baseline's fourth request went on asking the protected
/// operation without credentials, and its credentials were never asked: wrong ones were not
/// noticed, and it was said that no operation refusing such a caller had been reached. The
/// last request of a share is asked with credentials.
#[tokio::test]
async fn the_last_request_of_a_share_is_asked_with_credentials() {
    let ops = [
        ("/a", Op::Open),
        ("/b", Op::Open),
        ("/c", Op::Open),
        ("/tickets", Op::Guarded),
        ("/agents", Op::Guarded),
    ];
    for source in [
        Source::Unmarked,
        Source::DescribedWithout,
        Source::MarkedAll,
        Source::DescribedAtTheRoot,
    ] {
        let world = twins(app(&ops, Refusal::Unauthorized));
        let report = ask(source, &world, WRONG, SECRET).await;
        assert_stopped(&report, &world, &["baseline"]);
        assert_eq!(outcome(&report).1, A, "{source:?}: {:#?}", report.credentials);

        let world = twins(app(&ops, Refusal::Unauthorized));
        let report = ask(source, &world, SECRET, WRONG).await;
        assert_stopped(&report, &world, &["candidate"]);

        let world = twins(app(&ops, Refusal::Unauthorized));
        let report = ask(source, &world, WRONG, WRONG).await;
        assert!(report.preflight.is_some(), "{source:?}: {:#?}", report.credentials);
        assert!(world.sent() <= 6);

        // Working: not stopped. Six requests do not show both environments accepting them
        // behind three open operations, and what is said of the one left unsettled is what
        // was seen: it answered the protected operation with its credentials.
        let world = twins(app(&ops, Refusal::Unauthorized));
        let report = ask(source, &world, SECRET, SECRET).await;
        assert_ran(&report);
        let (b, c) = outcome(&report);
        assert!(b != R && c != R && (b == A || c == A), "{source:?}: {:#?}", report.credentials);
        let message = &report.credentials.as_ref().unwrap().message;
        assert!(
            !message.contains("no operation that refuses such a caller was reached"),
            "{source:?}: {message}"
        );
    }
}

// ───────────────────────────── the decision table ─────────────────────────────

const STYLES: [(&str, Refusal); 5] = [
    ("401", Refusal::Unauthorized),
    ("403", Refusal::Forbidden),
    ("redirect", Refusal::Redirect),
    ("sign-in-page", Refusal::SignInPage),
    ("error-document", Refusal::ErrorDocument),
];

/// Six operations. `open` of them answer anyone; they have the shortest addresses (asked
/// first where nothing is known) or the longest.
fn six_operations(open: usize, open_first: bool) -> Vec<(&'static str, Op)> {
    const SHORT: [&str; 6] = ["/a1", "/a2", "/a3", "/a4", "/a5", "/a6"];
    const LONG: [&str; 6] = [
        "/resources-1",
        "/resources-2",
        "/resources-3",
        "/resources-4",
        "/resources-5",
        "/resources-6",
    ];
    let mut ops = Vec::new();
    if open_first {
        ops.extend(SHORT.iter().take(open).map(|path| (*path, Op::Open)));
        ops.extend(LONG.iter().take(6 - open).map(|path| (*path, Op::Guarded)));
    } else {
        ops.extend(SHORT.iter().take(6 - open).map(|path| (*path, Op::Guarded)));
        ops.extend(LONG.iter().take(open).map(|path| (*path, Op::Open)));
    }
    ops
}

const APIS: [(&str, usize, bool); 6] = [
    ("all-protected", 0, true),
    ("mostly-protected/open-first", 2, true),
    ("mostly-protected/open-last", 2, false),
    ("mostly-open/open-first", 4, true),
    ("mostly-open/open-last", 4, false),
    ("all-open", 6, true),
];

const CREDENTIALS: [(&str, &str, &str); 5] = [
    ("right", SECRET, SECRET),
    ("wrong-baseline", WRONG, SECRET),
    ("wrong-candidate", SECRET, WRONG),
    ("wrong-both", WRONG, WRONG),
    ("none", "", ""),
];

/// The table, one line for each application, refusal style and source; one column for each
/// state of the credentials: right in both, wrong in the baseline, wrong in the candidate,
/// wrong in both, none configured. A cell is the outcome for the baseline and for the
/// candidate: `A` accepted, `R` rejected (the run stops), `n` not established.
///
/// Read with the rules the test checks beside it, which do not depend on the table:
///
/// * `A` only for an environment whose credentials work, on an application that has an
///   operation refusing a caller without them. `R` never for an environment whose
///   credentials work.
/// * At most six requests in every cell, counted where they arrive.
/// * "Not established" always comes with a warning, when credentials are configured.
/// * Wrong credentials are stopped in every cell except those the six requests, or the
///   answers themselves, cannot decide (`undecidable` below, with the reason for each).
const TABLE: &str = include_str!("preflight-table.txt");

/// Why a cell with wrong credentials is not a stop. `None`: it must be one.
fn undecidable(source: Source, credentials: &str, open: usize, open_first: bool, style: Refusal) -> Option<&'static str> {
    let singled_out = matches!(
        source,
        Source::DescribedPrecisely | Source::DescribedAsOptional | Source::MarkedPrecisely
    );
    if open == 6 {
        return Some("nothing in the application refuses anyone: there is nothing for credentials to be wrong about");
    }
    if matches!(style, Refusal::Redirect | Refusal::SignInPage | Refusal::ErrorDocument) && credentials == "wrong-both" {
        return Some("a redirect, a page or an error document with and without the credentials: no different from an operation open to everyone, and neither environment shows what an accepted credential gets");
    }
    if !singled_out && open_first && open == 4 {
        return Some(
            "four operations that answer anyone come first, and the six requests go on learning that: three at one request each, the fourth asked with each environment's credentials and then without; what is behind them is not reached",
        );
    }
    if !singled_out && open_first && open == 2 && style == Refusal::Forbidden && credentials == "wrong-both" {
        // A limit of the plan, not of the six requests: asking two such operations without
        // credentials and the candidate alone with them would decide the candidate, and
        // never ask the baseline anything with its own.
        return Some("a 403 says nothing without the answer to a caller without credentials beside it. After the two open operations each environment's credentials are asked on the first operation that refuses such a caller, and the one request left meets a second 403 with nothing to read it beside");
    }
    None
}

/// The full table: source x credentials x application x refusal style.
#[tokio::test]
async fn the_decision_table() {
    let letter = |outcome: CredentialOutcome| match outcome {
        CredentialOutcome::Accepted => 'A',
        CredentialOutcome::Rejected => 'R',
        CredentialOutcome::NotEstablished => 'n',
    };
    let mut actual = String::new();
    let mut unexplained = Vec::new();
    for (api_name, open, open_first) in APIS {
        for (style_name, style) in STYLES {
            for source in SOURCES {
                let mut row = format!("{api_name:<28}{style_name:<15}{:<20}", format!("{source:?}"));
                for (state, baseline, candidate) in CREDENTIALS {
                    let cell = format!("{api_name} | {style_name} | {source:?} | {state}");
                    let ops = six_operations(open, open_first);
                    let world = twins(app(&ops, style));
                    let report = ask(source, &world, baseline, candidate).await;
                    let (b, c) = outcome(&report);
                    row.push_str(&format!(" {}{}", letter(b), letter(c)));

                    // Six requests at most, counted at the environments.
                    let check = report.credentials.as_ref().unwrap();
                    if report.preflight.is_some() {
                        assert!(world.sent() <= 6, "{cell}: {} requests", world.sent());
                        assert_eq!(report.summary.requests, world.sent(), "{cell}");
                        assert_eq!(report.summary.skipped, report.summary.total, "{cell}");
                    } else {
                        let off = twins(app(&ops, style));
                        let config = configuration(baseline, candidate, Carried::Bearer, "execution: { preflight: false }\n");
                        go(&config, &scenarios_for(source, &ops, &config.generation), &off).await;
                        let own = world.sent() - off.sent();
                        assert!(own <= 6, "{cell}: {own} requests");
                        assert_eq!(check.requests, own, "{cell}: the report counts what the check sent");
                        assert_ran(&report);
                    }
                    let log = world.log.lock().unwrap();
                    for sent in log.iter().take(check.requests) {
                        assert!(
                            ops.iter().any(|(path, _)| *path == sent.path),
                            "{cell}: asked {} of environment {}",
                            sent.path,
                            sent.side
                        );
                    }
                    // Accepted is earned; working credentials are never rejected.
                    for (which, outcome, credential) in [("baseline", b, baseline), ("candidate", c, candidate)] {
                        if outcome == A {
                            assert!(credential == SECRET && open < 6, "{cell}: {which} accepted");
                        }
                        if outcome == R {
                            assert_ne!(credential, SECRET, "{cell}: {which} rejected with working credentials");
                        }
                    }
                    // No credentials: nothing alarming is said.
                    if state == "none" {
                        assert!(
                            report.policy.warnings.iter().all(|w| !w.contains("credentials")),
                            "{cell}: {:?}",
                            report.policy.warnings
                        );
                    }
                    // Wrong credentials are stopped, naming whoever has them, unless the
                    // cell is one the check cannot decide.
                    if state.starts_with("wrong") {
                        match (report.preflight.is_some(), undecidable(source, state, open, open_first, style)) {
                            (true, None) | (false, Some(_)) => {}
                            (true, Some(why)) => unexplained.push(format!("{cell}: stopped, though listed as undecidable ({why})")),
                            (false, None) => unexplained.push(format!("{cell}: not stopped: {}", check.message)),
                        }
                        if report.preflight.is_some() && state != "wrong-both" {
                            assert_eq!(rejected(&report), [state.trim_start_matches("wrong-")], "{cell}");
                        }
                    }
                }
                actual.push_str(row.trim_end());
                actual.push('\n');
            }
        }
    }
    assert!(unexplained.is_empty(), "{}", unexplained.join("\n"));
    if actual != TABLE {
        let path = std::env::temp_dir().join("parity-preflight-table.actual.txt");
        std::fs::write(&path, &actual).unwrap();
        let differing: Vec<String> = actual
            .lines()
            .zip(TABLE.lines())
            .filter(|(now, expected)| now != expected)
            .map(|(now, expected)| format!("  is:       {now}\n  expected: {expected}"))
            .collect();
        panic!(
            "the decision table changed in {} of {} lines (the whole of it as it is now: {}):\n{}",
            differing.len().max(actual.lines().count().abs_diff(TABLE.lines().count())),
            actual.lines().count(),
            path.display(),
            differing.join("\n")
        );
    }
}

// ───────────────────────────── credentials that work, and operations they cannot use ─────────────────────────────

/// A name, the operations, and how a caller that is not accepted is turned away.
type Application = (&'static str, Vec<(&'static str, Op)>, Refusal);

/// Applications in which some operations turn the working credential away: they need a
/// different one (401 to this one too), or the caller is not allowed there (403). The first
/// column of the table is the cost of the rules: a run with working credentials that is
/// stopped. Every such cell is named in `stopped_though_working`, with the rule that stops it.
fn limited() -> Vec<Application> {
    let guarded = [("/orders", Op::Guarded), ("/invoices", Op::Guarded)];
    let with = |first: &[(&'static str, Op)], last: &[(&'static str, Op)]| {
        let mut ops = first.to_vec();
        ops.extend(guarded);
        ops.extend(last.iter().copied());
        ops
    };
    let open = [("/a", Op::Open), ("/b", Op::Open), ("/c", Op::Open)];
    vec![
        (
            "401/two-need-another-first",
            with(&[("/keys", Op::Elsewhere), ("/audit", Op::Elsewhere)], &[]),
            Refusal::Unauthorized,
        ),
        (
            "401/two-need-another-first+open",
            with(
                &[("/keys", Op::Elsewhere), ("/audit", Op::Elsewhere)],
                &[("/open-to-everyone", Op::Open)],
            ),
            Refusal::Unauthorized,
        ),
        (
            "401/one-needs-another-first",
            with(&[("/me", Op::Elsewhere)], &[]),
            Refusal::Unauthorized,
        ),
        (
            "401/two-not-allowed-first",
            with(&[("/adm/a", Op::NotAllowed), ("/adm/b", Op::NotAllowed)], &[]),
            Refusal::Unauthorized,
        ),
        (
            "403/two-not-allowed-first",
            with(&[("/adm/a", Op::NotAllowed), ("/adm/b", Op::NotAllowed)], &[]),
            Refusal::Forbidden,
        ),
        (
            "403/two-not-allowed-first+open",
            with(
                &[("/adm/a", Op::NotAllowed), ("/adm/b", Op::NotAllowed)],
                &[("/ping-the-server", Op::Open)],
            ),
            Refusal::Forbidden,
        ),
        (
            "403/one-not-allowed-first",
            with(&[("/adm", Op::NotAllowed)], &[]),
            Refusal::Forbidden,
        ),
        (
            "403/another-and-not-allowed",
            with(&[("/k", Op::Elsewhere), ("/adm", Op::NotAllowed)], &[]),
            Refusal::Forbidden,
        ),
        (
            "401/open-but-one-needs-another",
            [open.as_slice(), &[("/zz/admin", Op::Elsewhere)]].concat(),
            Refusal::Unauthorized,
        ),
        (
            "403/open-but-one-not-allowed",
            [open.as_slice(), &[("/zz/admin", Op::NotAllowed)]].concat(),
            Refusal::Forbidden,
        ),
    ]
}

const LIMITED_TABLE: &str = include_str!("preflight-table-limited.txt");

/// Why a run with working credentials is stopped. `None`: it must not be.
fn stopped_though_working(name: &str, source: Source) -> Option<&'static str> {
    let singled_out = matches!(
        source,
        Source::DescribedPrecisely | Source::DescribedAsOptional | Source::MarkedPrecisely
    );
    match name {
        // ROUND2_PLAN R5 names this risk: "an API where most operations need a second kind
        // of credential would be stopped".
        "401/two-need-another-first" => Some("two operations answer 401 to the credentials, and the first environment's share of the requests is spent before a third is reached: no different from credentials that are wrong"),
        "401/two-need-another-first+open" if !singled_out => Some("the same; where the description or the marks single the protected operations out they are asked with credentials at once, and a third is reached"),
        // The rule for 403 decided for this phase (finding F28): the same difference rule as
        // for 401, on two operations.
        "403/two-not-allowed-first" | "403/two-not-allowed-first+open" | "403/another-and-not-allowed" => Some("two operations answer the credentials as they answer a caller without any (403, or 401), on an application that says 403 to everyone it turns away: no different from a key it does not know"),
        // As before this change, and as the documentation says: 401 from the operations
        // known to need credentials.
        "401/open-but-one-needs-another" if singled_out => Some("a 401 from the only operation the run says needs credentials"),
        _ => None,
    }
}

/// The decided costs, stated: applications with operations the working credential cannot
/// use, by source; right in both, wrong in the candidate, wrong in both.
#[tokio::test]
async fn working_credentials_and_operations_they_cannot_use() {
    let letter = |outcome: CredentialOutcome| match outcome {
        CredentialOutcome::Accepted => 'A',
        CredentialOutcome::Rejected => 'R',
        CredentialOutcome::NotEstablished => 'n',
    };
    let mut actual = String::new();
    for (name, ops, style) in limited() {
        for source in SOURCES {
            let mut row = format!("{name:<34}{:<20}", format!("{source:?}"));
            for (state, baseline, candidate) in [
                ("right", SECRET, SECRET),
                ("wrong-candidate", SECRET, WRONG),
                ("wrong-both", WRONG, WRONG),
            ] {
                let cell = format!("{name} | {source:?} | {state}");
                let world = twins(app(&ops, style));
                let report = ask(source, &world, baseline, candidate).await;
                let (b, c) = outcome(&report);
                row.push_str(&format!(" {}{}", letter(b), letter(c)));
                if report.preflight.is_some() {
                    assert!(world.sent() <= 6, "{cell}: {} requests", world.sent());
                    assert_eq!(report.summary.skipped, report.summary.total, "{cell}");
                } else {
                    assert_ran(&report);
                }
                for (outcome, credential) in [(b, baseline), (c, candidate)] {
                    assert!(outcome != A || credential == SECRET, "{cell}: accepted with wrong credentials");
                }
                // The cost, exactly: working credentials are stopped in the cells named,
                // and in no other.
                if state == "right" {
                    assert_eq!(
                        report.preflight.is_some(),
                        stopped_though_working(name, source).is_some(),
                        "{cell}: {:#?}",
                        report.credentials
                    );
                }
            }
            actual.push_str(row.trim_end());
            actual.push('\n');
        }
    }
    if actual != LIMITED_TABLE {
        let path = std::env::temp_dir().join("parity-preflight-table-limited.actual.txt");
        std::fs::write(&path, &actual).unwrap();
        panic!("the table changed (as it is now: {})", path.display());
    }
}

// ───────────────────────────── one reading of an answer, for the check and for the run ─────────────────────────────

/// An API that answers the working token with its documents, a caller without a token with
/// 401, and any other token with a success status and something that is not the operation's
/// answer. `/pages/*` are web pages, to the working token too.
struct Lenient {
    /// What a token it does not know gets, with status 200: (media type, content).
    wrong: (&'static str, &'static str),
}

impl Transport for Lenient {
    async fn send(&self, _: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        let token = request
            .headers
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case("authorization"))
            .map(|(_, value)| value.as_str());
        let path = request
            .url
            .split("://")
            .nth(1)
            .and_then(|rest| rest.find('/').map(|at| &rest[at..]))
            .unwrap_or("/");
        let good = format!("Bearer {SECRET}");
        Ok(match token {
            None => answer(401, "application/json", "{\"message\":\"who are you?\"}", None),
            Some(token) if token == good && path.starts_with("/pages") => {
                answer(200, "text/html", "<!doctype html><title>Orders</title><table></table>", None)
            }
            Some(token) if token == good => answer(200, "application/json", &format!("{{\"items\":[{{\"at\":\"{path}\"}}]}}"), None),
            Some(_) => answer(200, self.wrong.0, self.wrong.1, None),
        })
    }
}

/// What the check counts as an answer is what the run counts as one: the one classification
/// of answers decides both (`answer::classify`), measured against what the operation's source
/// knows. A success status with content that is not the JSON a description or a recording
/// promises is not the operation's answer to a scenario, and is no acceptance of credentials
/// either. Read on its status and its body alone it was one: a wrong token answered `200`
/// with a line of text, where a caller without a token gets 401, was reported accepted.
#[tokio::test]
async fn the_check_counts_as_an_answer_what_the_run_counts_as_one() {
    use parity_engine::report::AnswerKind;
    let config = |baseline: &str, candidate: &str| configuration(baseline, candidate, Carried::Bearer, "");
    let described = |config: &Config| {
        let text = "openapi: 3.0.3\ninfo: { title: t, version: '1' }\ncomponents: { securitySchemes: { token: { type: http, scheme: bearer } } }\nsecurity: [{ token: [] }]\npaths:\n  /orders:\n    get:\n      responses:\n        '200': { description: ok, content: { application/json: { schema: { type: object } } } }\n  /invoices:\n    get:\n      responses:\n        '200': { description: ok, content: { application/json: { schema: { type: object } } } }\n";
        let root: Value = serde_yaml_ng::from_str(text).unwrap();
        openapi::generate(&root, "openapi.yaml", &config.generation, &openapi::Filter::default(), &[]).unwrap()
    };
    let listed = |extra: &str| {
        let text = format!(
            "requests:\n  - {{ name: orders, path: /orders, credentials: true{extra} }}\n  - {{ name: invoices, path: /invoices, credentials: true{extra} }}\n"
        );
        parity_engine::scenario::parse_requests(&text, Path::new("calls.yaml"), "calls.yaml").unwrap()
    };
    let answers = |report: &Report, with: bool| -> Vec<(Option<AnswerKind>, Option<AnswerKind>)> {
        let check = report.credentials.as_ref().expect("the check ran");
        check
            .probes
            .iter()
            .filter(|probe| probe.with_credentials == with)
            .map(|probe| (probe.baseline_answer, probe.candidate_answer))
            .collect()
    };

    for wrong in [("text/plain", "your session has expired"), ("application/xml", "<denied/>")] {
        let api = Lenient { wrong };
        // A description that says JSON: the candidate's wrong token is answered with something
        // else, which is not the operation's answer. Not an acceptance; and the scenarios,
        // which then run, report the same answers as changes.
        let config_ = config(SECRET, WRONG);
        let report = go(&config_, &described(&config_), &api).await;
        let (baseline, candidate) = outcome(&report);
        assert_eq!(baseline, A, "{wrong:?}: {:#?}", report.credentials);
        assert_ne!(
            candidate, A,
            "{wrong:?}: accepted on content that is not the JSON promised: {:#?}",
            report.credentials
        );
        assert!(
            answers(&report, true)
                .iter()
                .any(|(_, candidate)| *candidate == Some(AnswerKind::NotJson)),
            "{wrong:?}: {:#?}",
            report.credentials
        );
        assert!(report
            .credentials
            .as_ref()
            .unwrap()
            .message
            .contains("content that is not the JSON promised"));
        assert_ran(&report);
        assert_eq!(
            report.summary.changed, report.summary.total,
            "{wrong:?}: the scenarios say what differs"
        );

        // Wrong in both: equal answers, and for the run they are not the operation either.
        let config_ = config(WRONG, WRONG);
        let report = go(&config_, &described(&config_), &api).await;
        assert_eq!(outcome(&report), (N, N), "{wrong:?}: {:#?}", report.credentials);
        assert_ran(&report);
        assert!(
            report
                .scenarios
                .iter()
                .all(|s| s.outcome == Outcome::Inconclusive && s.reason_code == Some(ReasonCode::NotTheOperation)),
            "{wrong:?}: the run and the check read the answer alike"
        );

        // The same from a recording that saw JSON.
        let config_ = config(SECRET, WRONG);
        let report = go(&config_, &listed(", recorded: { status: 200, type: application/json }"), &api).await;
        assert_eq!(outcome(&report).0, A, "{wrong:?}");
        assert_ne!(outcome(&report).1, A, "{wrong:?}: {:#?}", report.credentials);

        // Where nothing says what the operation answers, content that is not a web page is
        // an answer, for the run and for the check: nothing here can tell it from one.
        let config_ = config(WRONG, WRONG);
        let report = go(&config_, &listed(""), &api).await;
        assert_eq!(outcome(&report), (A, A), "{wrong:?}: {:#?}", report.credentials);
        assert!(report
            .scenarios
            .iter()
            .all(|s| s.outcome == Outcome::Unchanged && s.matched == Some(parity_engine::report::Matched::Success)));
    }

    // Working credentials are accepted as before, on every one of these sources.
    let api = Lenient {
        wrong: ("text/plain", "your session has expired"),
    };
    let config_ = config(SECRET, SECRET);
    for scenarios in [
        described(&config_),
        listed(", recorded: { status: 200, type: application/json }"),
        listed(""),
    ] {
        let report = go(&config_, &scenarios, &api).await;
        assert_eq!(outcome(&report), (A, A), "{:#?}", report.credentials);
        assert_ran(&report);
        assert_eq!(report.summary.unchanged, report.summary.total);
    }
}

/// What the check keeps for itself. A web page that a request asks for is that operation's
/// answer to a scenario, and a success when both environments give it. It is still what a
/// sign-in screen looks like, so the check never takes it for an acceptance: recognising one
/// can only withhold an acceptance.
#[tokio::test]
async fn a_page_that_is_asked_for_is_a_success_for_the_run_and_no_acceptance_for_the_check() {
    use parity_engine::report::AnswerKind;
    let api = Lenient {
        wrong: ("text/plain", "your session has expired"),
    };
    let config = configuration(SECRET, SECRET, Carried::Bearer, "");
    let text = "requests:\n  - { name: orders, path: /pages/orders, credentials: true, headers: { Accept: text/html } }\n  - { name: invoices, path: /pages/invoices, credentials: true, headers: { Accept: text/html } }\n";
    let scenarios = parity_engine::scenario::parse_requests(text, Path::new("calls.yaml"), "calls.yaml").unwrap();
    let report = go(&config, &scenarios, &api).await;
    let check = report.credentials.as_ref().expect("the check ran");
    assert_eq!((check.baseline, check.candidate), (N, N), "{check:#?}");
    assert!(check
        .probes
        .iter()
        .filter(|probe| probe.with_credentials)
        .all(|probe| probe.baseline_answer == Some(AnswerKind::Page) || probe.candidate_answer == Some(AnswerKind::Page)));
    assert_ran(&report);
    assert!(
        report
            .scenarios
            .iter()
            .all(|s| s.outcome == Outcome::Unchanged && s.matched == Some(parity_engine::report::Matched::Success)),
        "the page that was asked for is the operation's answer: {:#?}",
        report
            .scenarios
            .iter()
            .map(|s| (&s.name, s.outcome, s.matched, &s.reason))
            .collect::<Vec<_>>()
    );
}
