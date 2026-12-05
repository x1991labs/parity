//! Runner behaviour against a scripted transport (no network).

use parity_engine::config::Config;
use parity_engine::report::{exit, Outcome, ReasonCode, Report, TransportErrorKind};
use parity_engine::runner::{run, RunOptions};
use parity_engine::scenario::{parse_requests, parse_workflows, Scenario};
use parity_engine::transport::{PreparedRequest, RawResponse, Side, Transport, TransportError};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

type Handler = dyn Fn(Side, &PreparedRequest) -> Result<(u16, Value), TransportError> + Send + Sync;

struct Scripted {
    handler: Box<Handler>,
    delay: Duration,
    log: Mutex<Vec<(Side, String, String)>>,
    in_flight: AtomicUsize,
    peak: AtomicUsize,
}

impl Scripted {
    fn new(handler: impl Fn(Side, &PreparedRequest) -> Result<(u16, Value), TransportError> + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Scripted {
            handler: Box::new(handler),
            delay: Duration::ZERO,
            log: Mutex::new(Vec::new()),
            in_flight: AtomicUsize::new(0),
            peak: AtomicUsize::new(0),
        })
    }
    fn slow(
        handler: impl Fn(Side, &PreparedRequest) -> Result<(u16, Value), TransportError> + Send + Sync + 'static,
        delay: Duration,
    ) -> Arc<Self> {
        Arc::new(Scripted {
            handler: Box::new(handler),
            delay,
            log: Mutex::new(Vec::new()),
            in_flight: AtomicUsize::new(0),
            peak: AtomicUsize::new(0),
        })
    }
    fn requests(&self, side: Side) -> Vec<String> {
        self.log
            .lock()
            .unwrap()
            .iter()
            .filter(|(s, _, _)| *s == side)
            .map(|(_, m, u)| format!("{m} {u}"))
            .collect()
    }
}

impl Transport for Scripted {
    async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        self.log.lock().unwrap().push((side, request.method.clone(), request.url.clone()));
        let now = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
        self.peak.fetch_max(now, Ordering::SeqCst);
        if !self.delay.is_zero() {
            tokio::time::sleep(self.delay).await;
        }
        self.in_flight.fetch_sub(1, Ordering::SeqCst);
        let (status, body) = (self.handler)(side, request)?;
        Ok(RawResponse {
            status,
            headers: vec![("content-type".into(), "application/json".into())],
            body: if body.is_null() {
                Vec::new()
            } else {
                serde_json::to_vec(&body).unwrap()
            },
            duration: Duration::from_millis(1),
        })
    }
}

fn config(extra: &str) -> Config {
    let raw = format!("version: 1\nenvironments:\n  baseline: {{ url: \"http://baseline.test\" }}\n  candidate: {{ url: \"http://candidate.test\" }}\n{extra}");
    Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap()
}

fn workflow(raw: &str) -> Vec<Scenario> {
    parse_workflows(raw, Path::new("w.yaml"), "w.yaml").unwrap()
}

async fn execute(config: &Config, scenarios: &[Scenario], transport: &Arc<Scripted>) -> Report {
    run(
        config,
        scenarios,
        transport,
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap()
}

const CHAIN: &str = r#"
name: Chain
steps:
  - id: create
    request: { method: POST, path: /things, body: { name: a } }
    extract: { thing_id: $.id }
  - id: read
    request: GET /things/{{thing_id}}
teardown:
  - request: DELETE /things/{{thing_id}}
"#;

#[tokio::test]
async fn variable_contexts_are_never_shared_between_environments() {
    let transport = Scripted::new(|side, request| {
        let id = if side == Side::Baseline {
            "base-thing-0001"
        } else {
            "cand-thing-9999"
        };
        Ok(match request.method.as_str() {
            "POST" => (201, json!({"id": id, "self": format!("/things/{id}")})),
            "GET" => (200, json!({"id": id, "name": "a"})),
            _ => (204, Value::Null),
        })
    });
    let report = execute(&config(""), &workflow(CHAIN), &transport).await;
    assert_eq!(report.scenarios[0].outcome, Outcome::Unchanged, "{:?}", report.scenarios[0]);
    assert_eq!(
        transport.requests(Side::Baseline),
        vec![
            "POST http://baseline.test/things",
            "GET http://baseline.test/things/base-thing-0001",
            "DELETE http://baseline.test/things/base-thing-0001"
        ]
    );
    assert_eq!(
        transport.requests(Side::Candidate),
        vec![
            "POST http://candidate.test/things",
            "GET http://candidate.test/things/cand-thing-9999",
            "DELETE http://candidate.test/things/cand-thing-9999"
        ]
    );
    assert_eq!(report.summary.requests, 6);
    assert_eq!(report.policy.exit_code, exit::PASS);
}

#[tokio::test]
async fn failed_extraction_stops_the_workflow_and_is_classified_honestly() {
    // Neither side returns an id: nothing to compare afterwards → inconclusive.
    let transport = Scripted::new(|_, request| {
        Ok(if request.method == "POST" {
            (201, json!({"ok": true}))
        } else {
            (200, json!({}))
        })
    });
    let report = execute(&config(""), &workflow(CHAIN), &transport).await;
    let scenario = &report.scenarios[0];
    assert_eq!(
        (scenario.outcome, scenario.reason_code),
        (Outcome::Inconclusive, Some(ReasonCode::ExtractionFailed))
    );
    assert_eq!(scenario.steps[1].outcome, Outcome::Skipped);
    assert!(
        transport.requests(Side::Baseline).iter().all(|r| !r.starts_with("GET")),
        "the dependent step must not run"
    );

    // Only the candidate lost the field: that is a behavioural change, and the reason says why the workflow stopped.
    let transport = Scripted::new(|side, request| {
        Ok(match (side, request.method.as_str()) {
            (Side::Baseline, "POST") => (201, json!({"id": "base-thing-0001"})),
            (Side::Candidate, "POST") => (201, json!({"identifier": "cand-thing-9999"})),
            _ => (200, json!({})),
        })
    });
    let report = execute(&config(""), &workflow(CHAIN), &transport).await;
    let scenario = &report.scenarios[0];
    assert_eq!(scenario.outcome, Outcome::Changed);
    assert!(scenario.reason.as_deref().unwrap().contains("stopped early"));
    assert_eq!(report.policy.exit_code, exit::CHANGES);
}

#[tokio::test]
async fn infrastructure_statuses_and_rate_limits_are_not_behaviour() {
    let requests = parse_requests("requests:\n  - { name: gateway, path: /a }\n  - { name: limited, path: /b }\n  - { name: fine, path: /c }\n  - name: expected outage\n    path: /a\n    expect: { status: 503 }\n", Path::new("r.yaml"), "r.yaml").unwrap();
    let transport = Scripted::new(|side, request| {
        Ok(if request.url.ends_with("/a") {
            (503, json!({"error": "unavailable"}))
        } else if request.url.ends_with("/b") && side == Side::Candidate {
            (429, json!({"error": "slow down"}))
        } else {
            (200, json!({"ok": true}))
        })
    });
    let report = execute(&config(""), &requests, &transport).await;
    let outcome = |name: &str| {
        report
            .scenarios
            .iter()
            .find(|s| s.name == name)
            .map(|s| (s.outcome, s.reason_code))
            .unwrap()
    };
    assert_eq!(outcome("gateway"), (Outcome::Error, Some(ReasonCode::GatewayError)));
    assert_eq!(outcome("limited"), (Outcome::Inconclusive, Some(ReasonCode::RateLimited)));
    assert_eq!(outcome("fine"), (Outcome::Unchanged, None));
    // A 503 that is declared as the expected behaviour is compared like any other response.
    assert_eq!(outcome("expected outage"), (Outcome::Unchanged, None));
    assert_eq!(report.policy.exit_code, exit::ENVIRONMENT);
}

#[tokio::test]
async fn transport_errors_name_the_failing_side() {
    let requests = parse_requests("requests:\n  - { name: one, path: /a }\n", Path::new("r.yaml"), "r.yaml").unwrap();
    let transport = Scripted::new(|side, _| match side {
        Side::Baseline => Err(TransportError::new(TransportErrorKind::Connect, "connection refused")),
        Side::Candidate => Ok((200, json!({}))),
    });
    let report = execute(&config(""), &requests, &transport).await;
    assert_eq!(report.scenarios[0].reason_code, Some(ReasonCode::BaselineUnreachable));
    assert_eq!(
        report.scenarios[0].steps[0].baseline.as_ref().unwrap().error.as_ref().unwrap().kind,
        TransportErrorKind::Connect
    );
    assert!(report.scenarios[0].steps[0].candidate.as_ref().unwrap().response.is_some());
}

/// Twelve reads, one after another.
fn twelve_reads() -> Vec<Scenario> {
    let names: Vec<String> = (0..12)
        .map(|i| format!("  - {{ name: \"read {i:02}\", path: /r/{i} }}\n"))
        .collect();
    parse_requests(&format!("requests:\n{}", names.concat()), Path::new("r.yaml"), "r.yaml").unwrap()
}

/// The scenarios' own requests and no other: nothing is asked before them.
const ONE_AT_A_TIME: &str = "execution:\n  concurrency: 1\n  preflight: false\nidentity:\n  mode: off\n";

#[tokio::test]
async fn an_environment_that_never_answers_stops_the_run_after_three_requests() {
    let refused = || TransportError::new(TransportErrorKind::Connect, "connection refused");
    let transport = Scripted::new(move |side, _| match side {
        Side::Baseline => Ok((200, json!({"ok": true}))),
        Side::Candidate => Err(refused()),
    });
    let report = execute(&config(ONE_AT_A_TIME), &twelve_reads(), &transport).await;
    // Three requests in a row without an answer, and none before them: no fourth is sent,
    // to either environment.
    assert_eq!(transport.requests(Side::Candidate).len(), 3);
    assert_eq!(transport.requests(Side::Baseline).len(), 3);
    assert_eq!(report.summary.errors, 12);
    assert_eq!(report.summary.requests, 6);
    assert_eq!(report.policy.exit_code, exit::ENVIRONMENT);
    let said = "http://candidate.test (candidate) did not answer: connection refused. Is it running?";
    for scenario in &report.scenarios {
        assert_eq!(
            (scenario.outcome, scenario.reason_code, scenario.reason.as_deref()),
            (Outcome::Error, Some(ReasonCode::CandidateUnreachable), Some(said)),
            "{}",
            scenario.name
        );
    }
    // The scenarios that were tried keep the record of what was sent; the rest sent nothing.
    assert_eq!(report.scenarios.iter().filter(|s| !s.steps.is_empty()).count(), 3);
    assert_eq!(parity_engine::render::headline(&report), said);
    // Nothing answered: nothing is said about credentials.
    assert!(report.credentials.is_none());
    assert!(
        !report.policy.warnings.iter().any(|warning| warning.contains("credentials")),
        "{:?}",
        report.policy.warnings
    );
}

#[tokio::test]
async fn both_environments_silent_are_named_together_and_a_timeout_is_said_as_one() {
    let transport = Scripted::new(|side, _| match side {
        Side::Baseline => Err(TransportError::new(TransportErrorKind::Connect, "connection refused")),
        Side::Candidate => Err(TransportError::new(
            TransportErrorKind::Timeout,
            "no complete response within 300 ms",
        )),
    });
    let report = execute(&config(ONE_AT_A_TIME), &twelve_reads(), &transport).await;
    assert_eq!(transport.requests(Side::Candidate).len(), 3);
    let said = "http://baseline.test (baseline) did not answer: connection refused; http://candidate.test (candidate) did not answer: no complete response within 300 ms. Are they running at these addresses, or do they need longer (--timeout-ms)?";
    assert_eq!(parity_engine::render::headline(&report), said);
    assert!(report
        .scenarios
        .iter()
        .all(|s| s.reason_code == Some(ReasonCode::BothUnreachable) && s.reason.as_deref() == Some(said)));
}

#[tokio::test]
async fn the_credential_check_counts_toward_the_three_and_is_dropped_when_nothing_answered() {
    let transport = Scripted::new(|_, _| Err(TransportError::new(TransportErrorKind::Connect, "connection refused")));
    let extra = "  \nexecution:\n  concurrency: 1\n";
    let raw = format!("version: 1\nenvironments:\n  baseline: {{ url: \"http://baseline.test\", auth: {{ bearer: tok-b }} }}\n  candidate: {{ url: \"http://candidate.test\", auth: {{ bearer: tok-c }} }}\n{extra}");
    let config = Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
    let report = execute(&config, &twelve_reads(), &transport).await;
    assert!(
        transport.requests(Side::Baseline).len() <= 3,
        "{:?}",
        transport.requests(Side::Baseline)
    );
    assert!(
        transport.requests(Side::Candidate).len() <= 3,
        "{:?}",
        transport.requests(Side::Candidate)
    );
    assert_eq!(report.summary.errors, 12);
    assert!(report.credentials.is_none());
    assert_eq!(
        parity_engine::render::headline(&report),
        "http://baseline.test (baseline) and http://candidate.test (candidate) did not answer: connection refused. Are they running?"
    );
}

#[tokio::test]
async fn an_environment_that_answered_once_is_never_stopped() {
    let answered = AtomicUsize::new(0);
    let transport = Scripted::new(move |side, _| match side {
        Side::Baseline => Ok((200, json!({"ok": true}))),
        // It answers its first request, and none after.
        Side::Candidate if answered.fetch_add(1, Ordering::SeqCst) == 0 => Ok((200, json!({"ok": true}))),
        Side::Candidate => Err(TransportError::new(TransportErrorKind::Connect, "connection refused")),
    });
    let report = execute(&config(ONE_AT_A_TIME), &twelve_reads(), &transport).await;
    // Every scenario was tried, as before: an environment that goes away in the middle of a
    // run is eleven environment errors, each with its own record.
    assert_eq!(transport.requests(Side::Candidate).len(), 12);
    assert_eq!((report.summary.unchanged, report.summary.errors), (1, 11));
    for scenario in report.scenarios.iter().filter(|s| s.outcome == Outcome::Error) {
        assert_eq!(scenario.reason_code, Some(ReasonCode::CandidateUnreachable));
        assert_eq!(
            scenario.reason.as_deref(),
            Some("The candidate environment failed: connection refused. This is an infrastructure failure, not a behavioural result.")
        );
        assert_eq!(scenario.steps.len(), 1);
    }
    assert_eq!(parity_engine::render::headline(&report), "11 scenarios could not be executed");
}

#[tokio::test]
async fn two_failures_and_then_an_answer_do_not_stop_the_run() {
    let asked = AtomicUsize::new(0);
    let transport = Scripted::new(move |side, _| match side {
        Side::Baseline => Ok((200, json!({"ok": true}))),
        Side::Candidate if asked.fetch_add(1, Ordering::SeqCst) < 2 => {
            Err(TransportError::new(TransportErrorKind::Connect, "connection refused"))
        }
        Side::Candidate => Ok((200, json!({"ok": true}))),
    });
    let report = execute(&config(ONE_AT_A_TIME), &twelve_reads(), &transport).await;
    assert_eq!(transport.requests(Side::Candidate).len(), 12);
    assert_eq!((report.summary.unchanged, report.summary.errors), (10, 2));
}

#[tokio::test]
async fn concurrency_is_bounded_and_report_order_is_stable() {
    let names: Vec<String> = (0..40)
        .map(|i| format!("  - {{ name: \"scenario {i:02}\", path: /s/{i} }}\n"))
        .collect();
    let requests = parse_requests(&format!("requests:\n{}", names.concat()), Path::new("r.yaml"), "r.yaml").unwrap();
    let transport = Scripted::slow(|_, _| Ok((200, json!({"ok": true}))), Duration::from_millis(5));
    let report = execute(&config("execution:\n  concurrency: 3\n"), &requests, &transport).await;
    // Three scenarios at once, two environments each.
    assert!(
        transport.peak.load(Ordering::SeqCst) <= 6,
        "peak in-flight was {}",
        transport.peak.load(Ordering::SeqCst)
    );
    assert!(transport.peak.load(Ordering::SeqCst) >= 2);
    let order: Vec<&str> = report.scenarios.iter().map(|s| s.name.as_str()).collect();
    let mut sorted = order.clone();
    sorted.sort();
    assert_eq!(order, sorted, "results are reported in input order regardless of completion order");
}

#[tokio::test]
async fn cancellation_stops_new_work_runs_teardown_and_exits_130() {
    let scenarios = workflow(CHAIN);
    let transport = Scripted::slow(
        |side, request| {
            let id = if side == Side::Baseline {
                "base-thing-0001"
            } else {
                "cand-thing-9999"
            };
            Ok(if request.method == "POST" {
                (201, json!({"id": id}))
            } else {
                (200, json!({"id": id}))
            })
        },
        Duration::from_millis(60),
    );
    let cancel = CancellationToken::new();
    let trigger = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(90)).await; // during the second step
        trigger.cancel();
    });
    let cfg = config("");
    let report = run(&cfg, &scenarios, &transport, &RunOptions::default(), &cancel, &|_| {})
        .await
        .unwrap();
    assert!(report.run.cancelled);
    assert_eq!(report.policy.exit_code, exit::CANCELLED);
    assert_eq!(
        (report.scenarios[0].outcome, report.scenarios[0].reason_code),
        (Outcome::Skipped, Some(ReasonCode::Cancelled))
    );
    // Resources created before cancellation are still cleaned up, in each environment's own context.
    assert!(transport
        .requests(Side::Baseline)
        .contains(&"DELETE http://baseline.test/things/base-thing-0001".to_string()));
    assert!(transport
        .requests(Side::Candidate)
        .contains(&"DELETE http://candidate.test/things/cand-thing-9999".to_string()));
}

#[tokio::test]
async fn mutating_scenarios_need_authorisation_for_non_local_hosts() {
    let raw =
        "version: 1\nenvironments:\n  baseline: { url: \"https://api.example.com\" }\n  candidate: { url: \"http://localhost:8081\" }\n";
    let cfg = Config::parse(raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
    let transport = Scripted::new(|_, _| Ok((200, json!({"id": "same-id-000001"}))));
    let report = execute(&cfg, &workflow(CHAIN), &transport).await;
    assert_eq!(report.scenarios[0].reason_code, Some(ReasonCode::MutationBlocked));
    assert!(report.scenarios[0].reason.as_deref().unwrap().contains("baseline"));
    assert!(transport.log.lock().unwrap().is_empty(), "nothing may be sent");
    assert_eq!(
        report.policy.exit_code,
        exit::INCONCLUSIVE,
        "a run that compared nothing is not a pass"
    );

    // Explicit authorisation on the command line lifts the guard.
    let options = RunOptions {
        allow_mutations: true,
        ..Default::default()
    };
    let report = run(&cfg, &workflow(CHAIN), &transport, &options, &CancellationToken::new(), &|_| {})
        .await
        .unwrap();
    assert_eq!(report.scenarios[0].outcome, Outcome::Unchanged);
}

#[tokio::test]
async fn difference_ids_are_stable_across_runs() {
    let requests = parse_requests("requests:\n  - { name: one, path: /a }\n", Path::new("r.yaml"), "r.yaml").unwrap();
    let transport = Scripted::new(|side, _| Ok((200, json!({"total": if side == Side::Baseline { 10 } else { 11 }}))));
    let cfg = config("execution:\n  nondeterminism_check: \"off\"\n");
    let first = execute(&cfg, &requests, &transport).await;
    let second = execute(&cfg, &requests, &transport).await;
    let id = |r: &Report| r.scenarios[0].steps[0].differences[0].id.clone();
    assert_eq!(id(&first), id(&second));
    assert!(id(&first).starts_with("d_"));
    assert_ne!(first.run.id, second.run.id);
    assert_eq!(first.run.config_fingerprint, second.run.config_fingerprint);
}
