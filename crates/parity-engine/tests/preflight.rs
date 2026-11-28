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
        preflight.message.contains("both environments reject the credentials (401"),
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
