//! Regression tests for the findings of PRODUCT_READINESS.md (28 November 2026).
//!
//! Each test was written to reproduce a finding before its fix existed; the
//! finding's id in REMEDIATION.md is in the test's doc comment. New report
//! fields are read through the serialised JSON, which is what every consumer
//! (terminal, HTML, hosted workspace) actually sees.

use parity_engine::config::Config;
use parity_engine::report::{Outcome, Report};
use parity_engine::runner::{config_fingerprint, run, RunOptions};
use parity_engine::scenario::{parse_workflows, Scenario};
use parity_engine::sources::openapi;
use parity_engine::transport::{PreparedRequest, RawResponse, Side, Transport, TransportError};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

type Handler = dyn Fn(Side, &PreparedRequest) -> Result<(u16, Value), TransportError> + Send + Sync;

/// A scripted transport. A JSON string value starting with `text:` is sent as `text/plain`.
struct Scripted {
    handler: Box<Handler>,
    log: Mutex<Vec<(Side, PreparedRequest)>>,
}

impl Scripted {
    fn new(handler: impl Fn(Side, &PreparedRequest) -> Result<(u16, Value), TransportError> + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Scripted {
            handler: Box::new(handler),
            log: Mutex::new(Vec::new()),
        })
    }
    fn sent(&self, side: Side) -> Vec<PreparedRequest> {
        self.log
            .lock()
            .unwrap()
            .iter()
            .filter(|(s, _)| *s == side)
            .map(|(_, r)| r.clone())
            .collect()
    }
    fn lines(&self, side: Side) -> Vec<String> {
        self.sent(side).iter().map(|r| format!("{} {}", r.method, r.url)).collect()
    }
}

impl Transport for Scripted {
    async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        self.log.lock().unwrap().push((side, request.clone()));
        let (status, body) = (self.handler)(side, request)?;
        let (content_type, bytes) = match &body {
            Value::Null => ("application/json", Vec::new()),
            Value::String(s) if s.starts_with("text:") => ("text/plain", s.as_bytes()[5..].to_vec()),
            other => ("application/json", serde_json::to_vec(other).unwrap()),
        };
        Ok(RawResponse {
            status,
            headers: vec![("content-type".into(), content_type.into())],
            body: bytes,
            duration: Duration::from_millis(1),
        })
    }
}

/// These tests script what each environment answers by counting requests. Looking for existing
/// resources (`identity`, tested in `tests/identity.rs`) sends reads of its own before the
/// scenarios run, so it is switched off here to keep every count what the test says it is.
fn config(extra: &str) -> Config {
    let raw = format!("version: 1\nenvironments:\n  baseline: {{ url: \"http://baseline.test\" }}\n  candidate: {{ url: \"http://candidate.test\" }}\nidentity: {{ discover: 0 }}\n{extra}");
    let mut config = Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
    // The credential check sends reads of its own too (tested in `tests/rules.rs`).
    config.execution.preflight = false;
    config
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

fn as_json(report: &Report) -> Value {
    serde_json::to_value(report).unwrap()
}

fn generated(document: &str, config: &Config) -> Vec<Scenario> {
    let root: Value = serde_yaml_ng::from_str(document).unwrap();
    openapi::generate(&root, "openapi.yaml", &config.generation, &openapi::Filter::default(), &[]).unwrap()
}

// ───────────────────────────── T1, T3: redaction and bounds ─────────────────────────────

const SECRET: &str = "hunter2hunter2";

/// T1 — a sensitive member that is removed, added or changed must not appear anywhere in the report.
#[tokio::test]
async fn redaction_covers_difference_messages_for_removed_added_and_changed_members() {
    let cases: Vec<(Value, Value)> = vec![
        // removed: the whole parent object goes away, carrying the password with it
        (json!({"user": {"name": "a", "password": SECRET}}), json!({})),
        // added
        (json!({}), json!({"user": {"name": "a", "password": SECRET}})),
        // changed: an object replaced by a scalar
        (json!({"user": {"name": "a", "api_key": SECRET}}), json!({"user": "none"})),
        // inside an array element that is removed
        (json!({"users": [{"name": "a", "token": SECRET}]}), json!({"users": []})),
        // a sensitive member whose own value changes
        (json!({"password": SECRET}), json!({"password": "other-value-123"})),
    ];
    for (baseline, candidate) in cases {
        let (b, c) = (baseline.clone(), candidate.clone());
        let transport = Scripted::new(move |side, _| Ok((200, if side == Side::Baseline { b.clone() } else { c.clone() })));
        let scenarios = workflow("name: Profile\nsteps:\n  - request: GET /me\n");
        // Every one of these is reported: as a change, or (two different secrets of the same
        // type, the last case) as a difference that needs a rule. None of them is a match…
        let report = execute(&config("comparison: { normalize: [] }\n"), &scenarios, &transport).await;
        assert_ne!(report.scenarios[0].outcome, Outcome::Unchanged, "{baseline} vs {candidate}");
        let text = serde_json::to_string(&report).unwrap();
        assert!(!text.contains(SECRET), "secret leaked for {baseline} vs {candidate}:\n{text}");
        // …and with the defaults on, whatever is reported still carries no secret.
        let report = execute(&config(""), &scenarios, &transport).await;
        let text = serde_json::to_string(&report).unwrap();
        assert!(!text.contains(SECRET), "secret leaked for {baseline} vs {candidate}:\n{text}");
    }
}

/// T3 — `report.max_body_bytes` bounds the values carried by differences, not only response bodies.
#[tokio::test]
async fn difference_values_are_bounded() {
    let transport = Scripted::new(|side, _| {
        let fill = if side == Side::Baseline { "a" } else { "b" };
        Ok((200, Value::String(format!("text:{}", fill.repeat(400_000)))))
    });
    let scenarios = workflow("name: Page\nsteps:\n  - request: GET /page\n");
    let cfg = config("report: { max_body_bytes: 65536 }\n");
    let report = execute(&cfg, &scenarios, &transport).await;
    assert_eq!(report.scenarios[0].outcome, Outcome::Changed);
    let size = serde_json::to_string(&report).unwrap().len();
    assert!(size < 200_000, "report is {size} bytes for two 400 KB bodies with a 64 KiB limit");
}

// ───────────────────────────── T4: credentials ─────────────────────────────

const KEYED: &str = r#"
openapi: 3.0.3
info: { title: Keyed, version: "1" }
paths:
  /things:
    get:
      parameters:
        - { name: X-API-Key, in: header, required: true, schema: { type: string } }
        - { name: Authorization, in: header, schema: { type: string } }
      responses: { "200": { description: ok } }
"#;

/// T4 — a header declared as an OpenAPI parameter never replaces the configured credential.
#[tokio::test]
async fn configured_credentials_win_over_generated_headers() {
    let raw = "version: 1\nenvironments:\n  baseline: { url: \"http://baseline.test\", auth: { header: { name: X-API-Key, value: real-key-000001 } } }\n  candidate: { url: \"http://candidate.test\", auth: { header: { name: X-API-Key, value: real-key-000002 } } }\n";
    let mut cfg = Config::parse(raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
    // The credential check deliberately sends one request without the credential, to learn
    // whether the operation answers anyone (`tests/preflight.rs`). This test is about every
    // other request.
    cfg.execution.preflight = false;
    let scenarios = generated(KEYED, &cfg);
    assert!(!scenarios.is_empty());
    let transport = Scripted::new(|_, _| Ok((200, json!({"ok": true}))));
    execute(&cfg, &scenarios, &transport).await;
    for (side, expected) in [(Side::Baseline, "real-key-000001"), (Side::Candidate, "real-key-000002")] {
        for request in transport.sent(side) {
            let sent: Vec<&str> = request
                .headers
                .iter()
                .filter(|(k, _)| k == "x-api-key")
                .map(|(_, v)| v.as_str())
                .collect();
            assert_eq!(sent, vec![expected], "{} {}", request.method, request.url);
        }
    }
}

// ───────────────────────────── an API that links to itself ─────────────────────────────

/// Found on the first third-party API tried (Gitea): two identical instances were reported as
/// different in 424 of 500 scenarios, every difference being the instance's own address inside
/// a link. A value that differs only by each environment's own address is the same value;
/// anything else in the same string, or a link to a third place, is still compared.
#[tokio::test]
async fn an_environments_own_address_is_not_a_difference() {
    let transport = Scripted::new(|side, _| {
        let (own, port) = if side == Side::Baseline {
            ("http://baseline.test", "baseline.test")
        } else {
            ("http://candidate.test", "candidate.test")
        };
        Ok((
            200,
            json!({
                "url": format!("{own}/api/orders/1"),
                "clone": format!("git@{port}:owner/repo.git"),
                "docs": format!("See {own}/docs and {own}/help."),
                "avatar": if side == Side::Baseline { "http://baseline.test/a/1.png" } else { "http://candidate.test/a/2.png" },
                "elsewhere": if side == Side::Baseline { "https://cdn.one.example/x" } else { "https://cdn.two.example/x" },
            }),
        ))
    });
    let scenarios = workflow("name: Links\nsteps:\n  - request: GET /orders/1\n");
    let paths = |report: &Report| -> Vec<String> { report.scenarios[0].steps[0].differences.iter().map(|d| d.path.clone()).collect() };

    let report = execute(&config("execution: { nondeterminism_check: off }\n"), &scenarios, &transport).await;
    assert_eq!(paths(&report), ["$.avatar", "$.elsewhere"], "only what differs beyond the address");
    assert!(
        as_json(&report)["comparison"]["normalize"]
            .as_array()
            .unwrap()
            .contains(&json!("address")),
        "the report says the rule was on"
    );

    // What the rule decided is counted, not hidden.
    assert_eq!(
        as_json(&report)["summary"]["normalized"]["address"],
        3,
        "{}",
        as_json(&report)["summary"]
    );
    assert_eq!(
        parity_engine::render::normalized_line(&report).unwrap(),
        "3 values that differ only by each environment's own address"
    );

    // The same holds for a body that is not JSON (found on go-httpbin's line-delimited stream).
    let text = Scripted::new(|side, _| {
        let own = if side == Side::Baseline {
            "http://baseline.test"
        } else {
            "http://candidate.test"
        };
        Ok((
            200,
            json!(format!(
                "text:{{\"url\": \"{own}/stream/2\", \"id\": 0}}\n{{\"url\": \"{own}/stream/2\", \"id\": 1}}\n"
            )),
        ))
    });
    let stream = execute(&config("execution: { nondeterminism_check: off }\n"), &scenarios, &text).await;
    assert_eq!(
        stream.scenarios[0].outcome,
        Outcome::Unchanged,
        "{:?}",
        stream.scenarios[0].steps[0].differences
    );

    // Switched off, every one of them is reported.
    let strict = execute(
        &config("execution: { nondeterminism_check: off }\ncomparison: { normalize: [] }\n"),
        &scenarios,
        &transport,
    )
    .await;
    assert_eq!(paths(&strict), ["$.url", "$.clone", "$.docs", "$.avatar", "$.elsewhere"]);
}

/// Found on Gitea (`GET /user/gpg_key_token`): an endpoint that returns a per-instance token
/// as plain text. There is no member name to mark it, so the path's last segment does. It is
/// compared by presence, like a member named `token`, and its value reaches no output.
#[tokio::test]
async fn a_plain_text_secret_endpoint_is_compared_by_presence_and_withheld() {
    let transport = Scripted::new(|side, request| {
        let token = if side == Side::Baseline {
            "ee24acaaddad10f3cc50bfd9068cbe6e"
        } else {
            "3f5aa5256c062eb4c3dd3105b43c85ce"
        };
        Ok(if request.url.ends_with("/user/gpg_key_token") {
            (200, json!(format!("text:{token}")))
        } else if request.url.ends_with("/empty/api_token") {
            (
                200,
                json!(if side == Side::Baseline {
                    format!("text:{token}")
                } else {
                    "text: ".to_string()
                }),
            )
        } else {
            (200, json!(format!("text:motd for {token}")))
        })
    });
    let scenarios = workflow(
        "workflows:\n  - name: Token\n    steps:\n      - request: GET /user/gpg_key_token\n  - name: Missing\n    steps:\n      - request: GET /empty/api_token\n  - name: Plain\n    steps:\n      - request: GET /motd\n",
    );
    // By default two different secrets are neither a match nor a change, and are not shown.
    let default = execute(&config("execution: { nondeterminism_check: off }\n"), &scenarios, &transport).await;
    assert_eq!(default.scenarios[0].outcome, Outcome::Inconclusive);
    assert_eq!(as_json(&default)["scenarios"][0]["reason_code"], "rule_needed");
    assert!(
        !as_json(&default)["scenarios"][0].to_string().contains("3f5aa5256c062eb4"),
        "the secret is not shown"
    );
    // Compared by presence where a person said so.
    let report = execute(
        &config("execution: { nondeterminism_check: off }\ncomparison: { normalize: [address, secrets] }\n"),
        &scenarios,
        &transport,
    )
    .await;
    assert_eq!(
        report.scenarios[0].outcome,
        Outcome::Unchanged,
        "{:?}",
        report.scenarios[0].steps[0].differences
    );
    assert_eq!(as_json(&report)["scenarios"][0]["equivalence"], "approved");
    // Present on one side and blank on the other is still a difference; an ordinary text endpoint is compared as before.
    assert_eq!(report.scenarios[1].outcome, Outcome::Changed);
    assert_eq!(report.scenarios[2].outcome, Outcome::Changed);
    let text = as_json(&report).to_string();
    // The secret endpoints show their answer nowhere. The ordinary endpoint is compared on
    // what it really answered (it is reported as changed, above) and its text is shown, but it
    // repeats the very token the secret endpoint issued: a value the run learned to be a
    // secret is withheld wherever it turns up, not only where it was issued.
    assert_eq!(text.matches("ee24acaaddad10f3").count(), 0, "{text}");
    assert_eq!(text.matches("motd for [REDACTED]").count(), 4, "{text}");
    let missing = &report.scenarios[1].steps[0];
    assert_eq!(
        missing.baseline.as_ref().unwrap().response.as_ref().unwrap().body_text.as_deref(),
        Some("[REDACTED]")
    );
    assert!(missing.differences[0].redacted);
}

/// Address normalisation must not hide a wrong link. Three cases it has to keep apart:
/// a link that differs beyond the address (reported), a candidate that links to the *baseline*
/// (identical strings, so not a difference — but warned about by name), and a redirect whose
/// target differs (compared even though no header was asked for).
#[tokio::test]
async fn address_normalisation_does_not_conceal_wrong_links_or_redirects() {
    let transport = Scripted::new(|side, request| {
        let own = if side == Side::Baseline {
            "http://baseline.test"
        } else {
            "http://candidate.test"
        };
        Ok(if request.url.ends_with("/profile") {
            (
                200,
                json!({
                    "self": format!("{own}/users/1"),
                    // The candidate was deployed with the baseline's base URL.
                    "avatar": "http://baseline.test/avatars/1.png",
                    // Mentions a host that merely contains the baseline's name: not a link to it.
                    "note": "see http://baseline.test.example.org/help",
                    // Wrong path on the right host.
                    "orders": if side == Side::Baseline { format!("{own}/users/1/orders") } else { format!("{own}/users/1/order") },
                }),
            )
        } else {
            (200, json!({"ok": true}))
        })
    });
    let scenarios = workflow("name: Profile\nsteps:\n  - request: GET /profile\n");
    let report = execute(&config("execution: { nondeterminism_check: off }\n"), &scenarios, &transport).await;
    let step = &report.scenarios[0].steps[0];
    let paths: Vec<&str> = step.differences.iter().map(|d| d.path.as_str()).collect();
    assert_eq!(paths, ["$.orders"], "the wrong path is a difference; the address alone is not");
    let normalized = step.normalized.as_ref().expect("counts");
    assert_eq!(normalized.address, 1, "only `self`");
    assert_eq!(
        normalized.points_at_baseline,
        ["$.avatar"],
        "`note` names another host and is left alone"
    );
    let warnings = as_json(&report)["policy"]["warnings"].to_string();
    assert!(
        warnings.contains("contain the baseline's address in 1 place") && warnings.contains("$.avatar"),
        "{warnings}"
    );
}

/// A redirect is compared by where it leads. Same place on each environment's own host: equal.
/// Somewhere else: a difference, without `location` having been asked for.
#[tokio::test]
async fn a_redirect_is_compared_by_its_target() {
    struct Redirects;
    impl Transport for Redirects {
        async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
            let own = if side == Side::Baseline {
                "http://baseline.test"
            } else {
                "http://candidate.test"
            };
            let target = if request.url.ends_with("/old") {
                format!("{own}/new")
            } else if side == Side::Baseline {
                format!("{own}/login")
            } else {
                "https://elsewhere.example/login".to_string()
            };
            Ok(RawResponse {
                status: 302,
                headers: vec![("location".into(), target)],
                body: Vec::new(),
                duration: Duration::from_millis(1),
            })
        }
    }
    let scenarios = workflow("workflows:\n  - name: Moved\n    steps:\n      - request: GET /old\n  - name: Hijacked\n    steps:\n      - request: GET /account\n");
    let report = run(
        &config("execution: { nondeterminism_check: off }\n"),
        &scenarios,
        &Arc::new(Redirects),
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap();
    assert_eq!(
        report.scenarios[0].outcome,
        Outcome::Unchanged,
        "{:?}",
        report.scenarios[0].steps[0].differences
    );
    assert_eq!(report.scenarios[1].outcome, Outcome::Changed);
    assert!(report.scenarios[1].steps[0].differences[0].message.contains("elsewhere.example"));
}

// ───────────────────────────── scheduling: scenarios must not see each other ─────────────────────────────

/// A stateful API whose two copies answer at different speeds, as two real deployments do.
struct TwoStores {
    items: [Mutex<Vec<u64>>; 2],
    next: [AtomicUsize; 2],
}

impl Transport for TwoStores {
    async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        let index = usize::from(side == Side::Candidate);
        // The candidate is slower, and slower still to read: enough for other scenarios to get in.
        let pause = match (side, request.method.as_str()) {
            (Side::Baseline, _) => 1,
            (Side::Candidate, "GET") => 9,
            (Side::Candidate, _) => 3,
        };
        tokio::time::sleep(Duration::from_millis(pause)).await;
        let (status, body) = match request.method.as_str() {
            "POST" => {
                let id = self.next[index].fetch_add(1, Ordering::SeqCst) as u64 + 1;
                self.items[index].lock().unwrap().push(id);
                (201, json!({"id": id}))
            }
            "DELETE" => {
                let id: u64 = request.url.rsplit('/').next().unwrap().parse().unwrap_or(0);
                self.items[index].lock().unwrap().retain(|item| *item != id);
                (204, Value::Null)
            }
            _ => (200, json!({"count": self.items[index].lock().unwrap().len()})),
        };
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

/// Found by the discovery benchmark: one identical-version run in about fifty reported a
/// change, because a request that lists a collection ran while other scenarios were adding
/// to it, and the two environments interleaved differently. Scenarios that only read run
/// before anything writes; scenarios that write do not overlap unless the configuration
/// says they may.
#[tokio::test]
async fn scenarios_do_not_observe_each_others_writes() {
    let mut raw = String::from("workflows:\n  - name: Count\n    steps:\n      - request: GET /items\n");
    for n in 0..8 {
        raw.push_str(&format!(
            "  - name: Create and count {n}\n    steps:\n      - id: create\n        request: {{ method: POST, path: /items, body: {{ n: {n} }} }}\n        extract: {{ item: $.id }}\n      - request: GET /items\n    teardown:\n      - request: DELETE /items/{{{{item}}}}\n"
        ));
    }
    let scenarios = workflow(&raw);
    for round in 0..5 {
        let transport = Arc::new(TwoStores {
            items: [Mutex::new(Vec::new()), Mutex::new(Vec::new())],
            next: [AtomicUsize::new(0), AtomicUsize::new(0)],
        });
        let report = run(
            &config(""),
            &scenarios,
            &transport,
            &RunOptions::default(),
            &CancellationToken::new(),
            &|_| {},
        )
        .await
        .unwrap();
        let wrong: Vec<String> = report
            .scenarios
            .iter()
            .filter(|s| s.outcome != Outcome::Unchanged)
            .map(|s| format!("{}: {:?} {:?}", s.name, s.outcome, s.reason))
            .collect();
        assert!(
            wrong.is_empty(),
            "round {round}: identical systems, different results\n{}",
            wrong.join("\n")
        );
    }
}

// ───────────────────────────── T6, T7: what "unchanged" means ─────────────────────────────

/// T19 — an edge case whose validity the description does not settle is not counted with the
/// requests that are deliberately invalid. Both reject it the same way; that the rejection was
/// *expected* is more than anyone knows.
#[tokio::test]
async fn an_edge_case_rejected_by_both_is_not_called_an_expected_error() {
    use parity_engine::scenario::Expectation;
    let transport = Scripted::new(|_, request| {
        Ok(if request.url.ends_with("/accepted") {
            (200, json!({"ok": true}))
        } else {
            (422, json!({"error": "invalid"}))
        })
    });
    let mut scenarios = workflow(
        "workflows:\n  - name: Null phone\n    steps:\n      - request: POST /rejected\n  - name: Missing name\n    steps:\n      - request: POST /rejected\n  - name: Empty phone\n    steps:\n      - request: POST /accepted\n",
    );
    scenarios[0].expects = Expectation::Any;
    scenarios[1].expects = Expectation::ClientError;
    scenarios[2].expects = Expectation::Any;
    let raw = "version: 1\nenvironments:\n  baseline: { url: \"http://127.0.0.1:1\" }\n  candidate: { url: \"http://127.0.0.1:2\" }\n";
    let cfg = Config::parse(raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
    let report = execute(&cfg, &scenarios, &transport).await;
    let v = as_json(&report);
    assert_eq!(v["scenarios"][0]["matched"], "unsettled_error", "{}", v["scenarios"][0]);
    assert_eq!(v["scenarios"][1]["matched"], "expected_error");
    assert_eq!(v["scenarios"][2]["matched"], "success", "an edge case both accept is a success");
    assert_eq!(
        v["summary"]["matched"],
        json!({"success": 1, "expected_error": 1, "unsettled_error": 1, "unexpected_error": 0})
    );
    let text = parity_engine::render::matched_breakdown(&report).unwrap();
    assert!(text.contains("1 on an edge-case error"), "{text}");
}

/// T6 — two matching error responses are not reported as a matching success.
#[tokio::test]
async fn matching_errors_are_not_reported_as_success() {
    let transport = Scripted::new(|_, request| {
        Ok(if request.url.ends_with("/ok") {
            (200, json!({"ok": true}))
        } else if request.url.ends_with("/missing") {
            (404, json!({"error": "not found"}))
        } else {
            (422, json!({"error": "invalid"}))
        })
    });
    let scenarios = workflow(
        "workflows:\n  - name: Works\n    steps:\n      - request: GET /ok\n  - name: Never found\n    steps:\n      - request: GET /missing\n  - name: Rejects bad input\n    steps:\n      - request: POST /invalid\n        expect: { status: 422 }\n",
    );
    let raw = "version: 1\nenvironments:\n  baseline: { url: \"http://127.0.0.1:1\" }\n  candidate: { url: \"http://127.0.0.1:2\" }\n";
    let cfg = Config::parse(raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
    let report = execute(&cfg, &scenarios, &transport).await;
    let v = as_json(&report);
    assert_eq!(v["summary"]["unchanged"], 3);
    assert_eq!(v["summary"]["matched"]["success"], 1, "{}", v["summary"]);
    assert_eq!(v["summary"]["matched"]["expected_error"], 1, "{}", v["summary"]);
    assert_eq!(v["summary"]["matched"]["unexpected_error"], 1, "{}", v["summary"]);
    assert_eq!(v["scenarios"][1]["matched"], "unexpected_error");
    let warnings = v["policy"]["warnings"].to_string();
    assert!(warnings.contains("error response"), "the verdict must mention it: {warnings}");
}

/// T7 — a run in which nothing matched on a successful response is not a clean pass.
#[tokio::test]
async fn a_run_with_no_successful_match_is_not_a_pass() {
    let transport = Scripted::new(|_, _| Ok((404, json!({"error": "not found"}))));
    let scenarios =
        workflow("workflows:\n  - name: A\n    steps:\n      - request: GET /a\n  - name: B\n    steps:\n      - request: GET /b\n");
    let report = execute(&config(""), &scenarios, &transport).await;
    assert_ne!(report.policy.exit_code, 0, "{:?}", report.policy);
}

// ───────────────────────────── T8, T9, T10: nondeterminism ─────────────────────────────

/// T8 — noise in a list (it grows between baseline runs) does not hide a member the candidate changed.
#[tokio::test]
async fn noise_in_a_list_does_not_hide_a_changed_member() {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let transport = Scripted::new(move |side, _| {
        if side == Side::Candidate {
            return Ok((200, json!({"items": [{"sku": "a", "price": 99}]})));
        }
        let n = counter.fetch_add(1, Ordering::SeqCst);
        let mut items = vec![json!({"sku": "a", "price": 10})];
        for i in 0..n {
            items.push(json!({"sku": format!("extra-{i}"), "price": 1}));
        }
        Ok((200, json!({"items": items})))
    });
    let scenarios = workflow("name: List\nsteps:\n  - request: GET /items\n");
    let report = execute(&config(""), &scenarios, &transport).await;
    assert_eq!(report.scenarios[0].outcome, Outcome::Changed, "{:?}", report.scenarios[0].reason);
    let price = report.scenarios[0].steps[0]
        .differences
        .iter()
        .find(|d| d.path.ends_with(".price"))
        .expect("price difference");
    assert!(!price.nondeterministic, "the price never varied in the baseline");
}

/// T9b — the candidate is the one that became unstable: it answers the same request
/// differently each time, the baseline does not. That is reported as a change (it is one), and
/// marked as instability rather than left to look like one fixed wrong value.
#[tokio::test]
async fn candidate_only_nondeterminism_is_a_change_and_says_what_kind() {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let transport = Scripted::new(move |side, _| {
        if side == Side::Baseline {
            return Ok((200, json!({"total": 10, "currency": "EUR", "rank": 1})));
        }
        let n = counter.fetch_add(1, Ordering::SeqCst);
        Ok((200, json!({"total": 10, "currency": "USD", "rank": 100 + n})))
    });
    let scenarios = workflow("name: Quote\nsteps:\n  - request: GET /quote\n");
    let report = execute(&config(""), &scenarios, &transport).await;
    let scenario = &report.scenarios[0];
    assert_eq!(scenario.outcome, Outcome::Changed, "{:?}", scenario.reason);
    let by_path = |path: &str| scenario.steps[0].differences.iter().find(|d| d.path == path).unwrap();
    let (rank, currency) = (by_path("$.rank"), by_path("$.currency"));
    assert!(rank.candidate_varies && !rank.nondeterministic, "{rank:?}");
    assert!(rank.message.contains("asked twice"), "{}", rank.message);
    // A fixed wrong value next to it is not tarred with the same brush.
    assert!(!currency.candidate_varies, "{currency:?}");
    let reason = scenario.reason.clone().unwrap_or_default();
    assert!(reason.contains("$.rank") && !reason.contains("$.currency"), "{reason}");
    assert_eq!(
        as_json(&report)["scenarios"][0]["steps"][0]["differences"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|d| d["candidate_varies"] == true)
            .count(),
        1
    );
}

/// Found on go-httpbin's `/unstable`: an endpoint that answers at random on both sides. The
/// baseline can agree with itself a few times by luck while the candidate does not; that must
/// not be pinned on the candidate while more baseline samples would show the truth.
#[tokio::test]
async fn an_endpoint_that_is_random_on_both_sides_is_not_blamed_on_the_candidate() {
    let (b, c) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let (b2, c2) = (b.clone(), c.clone());
    let transport = Scripted::new(move |side, _| {
        // Baseline: steady for its first four answers, then shows it varies too.
        // Candidate: differs on the first answer and varies straight away.
        let n = if side == Side::Baseline {
            b2.fetch_add(1, Ordering::SeqCst)
        } else {
            c2.fetch_add(1, Ordering::SeqCst)
        };
        let lucky = if side == Side::Baseline { n < 4 } else { n == 1 };
        Ok((200, json!({"coin": if lucky { "heads" } else { "tails" }})))
    });
    let scenarios = workflow("name: Coin\nsteps:\n  - request: GET /coin\n");
    let report = execute(&config(""), &scenarios, &transport).await;
    let scenario = &report.scenarios[0];
    assert_eq!(scenario.outcome, Outcome::Inconclusive, "{:?}", scenario.reason);
    let coin = &scenario.steps[0].differences[0];
    assert!(coin.nondeterministic && !coin.candidate_varies, "{coin:?}");
    assert!(!coin.message.contains("asked twice"), "{}", coin.message);
    assert!(
        b.load(Ordering::SeqCst) <= 8,
        "bounded: {} baseline requests",
        b.load(Ordering::SeqCst)
    );
}

/// A random answer that happens to agree is not a match. The two environments return the same
/// value on the first request; the baseline returns another on the second. One agreeing sample
/// of a response that varies proves nothing, and the result says so instead of "unchanged".
#[tokio::test]
async fn a_lucky_match_on_a_varying_response_is_inconclusive() {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let transport = Scripted::new(move |side, request| {
        if request.url.ends_with("/steady") {
            return Ok((200, json!({"n": 1})));
        }
        let n = if side == Side::Baseline {
            counter.fetch_add(1, Ordering::SeqCst)
        } else {
            0
        };
        Ok((200, json!({"pick": if n == 0 { "a" } else { "b" }, "fixed": true})))
    });
    let scenarios = workflow(
        "workflows:\n  - name: Pick\n    steps:\n      - request: GET /pick\n  - name: Steady\n    steps:\n      - request: GET /steady\n",
    );
    let report = execute(&config(""), &scenarios, &transport).await;
    let pick = &report.scenarios[0];
    assert_eq!(pick.outcome, Outcome::Inconclusive, "{:?}", pick.reason);
    let reason = pick.reason.clone().unwrap();
    assert!(
        reason.contains("$.pick") && !reason.contains("$.fixed") && reason.contains("not evidence"),
        "{reason}"
    );
    assert_eq!(as_json(&report)["scenarios"][0]["noise_check"], "checked");
    // A steady response is still a match, and the check costs it one extra baseline request.
    assert_eq!(report.scenarios[1].outcome, Outcome::Unchanged);
    assert_eq!(transport.lines(Side::Baseline).iter().filter(|l| l.ends_with("/steady")).count(), 2);
    assert_eq!(
        transport.lines(Side::Candidate).iter().filter(|l| l.ends_with("/steady")).count(),
        1
    );

    // The old behaviour is still available, by name.
    calls.store(0, Ordering::SeqCst);
    let lenient = execute(
        &config("execution: { nondeterminism_check: differences }\n"),
        &scenarios,
        &transport,
    )
    .await;
    assert_eq!(lenient.scenarios[0].outcome, Outcome::Unchanged);
}

/// T9 — a changed scenario that was not checked for noise says so.
#[tokio::test]
async fn unchecked_scenarios_say_so() {
    let transport = Scripted::new(|side, _| Ok((201, json!({"id": "x", "total": if side == Side::Baseline { 1 } else { 2 }}))));
    let scenarios = workflow("name: Create\nsteps:\n  - request: { method: POST, path: /orders, body: { a: 1 } }\n");
    let raw = "version: 1\nenvironments:\n  baseline: { url: \"http://127.0.0.1:1\" }\n  candidate: { url: \"http://127.0.0.1:2\" }\n";
    let cfg = Config::parse(raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
    let report = execute(&cfg, &scenarios, &transport).await;
    let v = as_json(&report);
    assert_eq!(v["scenarios"][0]["outcome"], "changed");
    assert_eq!(v["scenarios"][0]["noise_check"], "not_run_mutating", "{}", v["scenarios"][0]);
}

/// T10 — when the replay itself fails, the report says the check could not complete.
#[tokio::test]
async fn a_failed_replay_is_reported() {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let transport = Scripted::new(move |side, _| {
        if side == Side::Candidate {
            return Ok((200, json!({"v": 2})));
        }
        if counter.fetch_add(1, Ordering::SeqCst) == 0 {
            Ok((200, json!({"v": 1})))
        } else {
            Err(TransportError::new(
                parity_engine::report::TransportErrorKind::Connect,
                "connection refused",
            ))
        }
    });
    let scenarios = workflow("name: Read\nsteps:\n  - request: GET /v\n");
    let report = execute(&config(""), &scenarios, &transport).await;
    let v = as_json(&report);
    assert_eq!(v["scenarios"][0]["outcome"], "changed");
    assert_eq!(v["scenarios"][0]["noise_check"], "failed", "{}", v["scenarios"][0]);
}

// ───────────────────────────── T13: fingerprint ─────────────────────────────

/// T13 — configurations that compare different things have different fingerprints.
#[test]
fn fingerprint_covers_everything_that_decides_the_comparison() {
    let a = config("sources:\n  - workflows: ./a\n");
    let b = config("sources:\n  - workflows: ./b\n");
    let c = config("sources:\n  - workflows: ./a\n    compare: { body: ignore, status: ignore }\n");
    let d = config("sources:\n  - workflows: ./a\n    exclude: [\"GET /x\"]\n");
    let prints: Vec<String> = [&a, &b, &c, &d].iter().map(|c| config_fingerprint(c)).collect();
    for i in 0..prints.len() {
        for j in (i + 1)..prints.len() {
            assert_ne!(prints[i], prints[j], "configurations {i} and {j} share a fingerprint");
        }
    }
}

// ───────────────────────────── T15: one-sided rejection ─────────────────────────────

/// T15 — credentials rejected by one environment only are a configuration problem, not a behaviour change.
#[tokio::test]
async fn one_sided_auth_rejection_is_not_a_behaviour_change() {
    let transport = Scripted::new(|side, _| {
        Ok(if side == Side::Baseline {
            (200, json!({"ok": true}))
        } else {
            (401, json!({"error": "unauthorised"}))
        })
    });
    let scenarios = workflow("name: Read\nsteps:\n  - request: GET /me\n");
    let report = execute(&config(""), &scenarios, &transport).await;
    assert_eq!(
        report.scenarios[0].outcome,
        Outcome::Inconclusive,
        "{:?}",
        report.scenarios[0].reason
    );
    assert!(report.scenarios[0].reason.as_deref().unwrap_or_default().contains("candidate"));
}

// ───────────────────────────── T11, T12: starting state ─────────────────────────────

/// T11 — reset and seed steps run on both environments before any scenario.
#[tokio::test]
async fn reset_and_seed_run_before_scenarios_on_both_sides() {
    let transport = Scripted::new(|_, _| Ok((200, json!({"ok": true}))));
    let cfg = config(
        "state:\n  reset:\n    - request: POST /__reset\n  seed:\n    - request: { method: POST, path: /customers, body: { name: Ada } }\nenvironments_note: ignored\n"
            .replace("environments_note: ignored\n", "")
            .as_str(),
    );
    let scenarios = workflow("name: Read\nsteps:\n  - request: GET /customers\n");
    let options = RunOptions {
        allow_mutations: true,
        ..RunOptions::default()
    };
    let report = run(&cfg, &scenarios, &transport, &options, &CancellationToken::new(), &|_| {})
        .await
        .unwrap();
    for side in [Side::Baseline, Side::Candidate] {
        let lines = transport.lines(side);
        assert!(lines[0].starts_with("POST ") && lines[0].ends_with("/__reset"), "{lines:?}");
        assert!(lines[1].starts_with("POST ") && lines[1].ends_with("/customers"), "{lines:?}");
        assert!(lines[2].ends_with("/customers") && lines[2].starts_with("GET "), "{lines:?}");
    }
    assert_eq!(as_json(&report)["state"]["status"], "prepared");
}

/// T12 — when the environments do not start from the same state, that is what the run reports.
#[tokio::test]
async fn unequal_starting_state_is_reported_not_blamed_on_the_candidate() {
    let transport = Scripted::new(|side, request| {
        if request.url.ends_with("/stats") {
            return Ok((200, json!({"customers": if side == Side::Baseline { 12 } else { 0 }})));
        }
        // The symptom from the audit: the same create conflicts on the used environment only.
        Ok(if side == Side::Baseline {
            (409, json!({"error": "exists"}))
        } else {
            (201, json!({"id": "c1"}))
        })
    });
    let cfg = config("state:\n  verify:\n    - request: GET /stats\n");
    let scenarios = workflow("name: Create\nsteps:\n  - request: { method: POST, path: /customers, body: { email: a@example.test } }\n");
    let options = RunOptions {
        allow_mutations: true,
        ..RunOptions::default()
    };
    let report = run(&cfg, &scenarios, &transport, &options, &CancellationToken::new(), &|_| {})
        .await
        .unwrap();
    let v = as_json(&report);
    assert_eq!(v["state"]["status"], "differs", "{}", v["state"]);
    assert_eq!(v["summary"]["changed"], 0, "no regression may be reported from unequal state");
    assert_eq!(report.policy.exit_code, 4);
    assert!(
        transport.lines(Side::Baseline).iter().all(|l| !l.starts_with("POST ")),
        "scenarios must not run"
    );
}

/// T12 — without any state configuration, a run with mutating scenarios says equivalence was not established,
/// and a conflict on one side only carries a hint instead of reading as a plain regression.
#[tokio::test]
async fn unverified_state_and_one_sided_conflicts_are_called_out() {
    let transport = Scripted::new(|side, _| {
        Ok(if side == Side::Baseline {
            (409, json!({"error": "exists"}))
        } else {
            (201, json!({"id": "c1"}))
        })
    });
    let scenarios = workflow("name: Create\nsteps:\n  - request: { method: POST, path: /customers, body: { email: a@example.test } }\n");
    let options = RunOptions {
        allow_mutations: true,
        ..RunOptions::default()
    };
    let report = run(&config(""), &scenarios, &transport, &options, &CancellationToken::new(), &|_| {})
        .await
        .unwrap();
    let v = as_json(&report);
    assert_eq!(v["state"]["status"], "not_verified", "{}", v["state"]);
    let reason = v["scenarios"][0]["reason"].as_str().unwrap_or_default().to_string();
    assert!(reason.contains("starting state"), "a one-sided conflict needs the hint: {reason}");
}

// ───────────────────────────── T5: references that leave the document ─────────────────────────────

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("parity-audit-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

const SPLIT: &str = r#"
openapi: 3.0.3
info: { title: Split, version: "1" }
paths:
  /things:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema: { $ref: "./schemas/thing.yaml#/Thing" }
      responses: { "201": { description: created } }
"#;

/// T5 — a reference to a file beside the document is resolved, including references inside that file.
#[test]
fn external_refs_inside_the_document_directory_resolve() {
    let dir = scratch("resolve");
    std::fs::create_dir_all(dir.join("schemas")).unwrap();
    std::fs::write(dir.join("openapi.yaml"), SPLIT).unwrap();
    std::fs::write(
        dir.join("schemas/thing.yaml"),
        "Thing:\n  type: object\n  required: [name, size]\n  properties:\n    name: { type: string, example: widget }\n    size: { $ref: \"#/Size\" }\nSize:\n  type: integer\n  minimum: 1\n  example: 3\n",
    )
    .unwrap();
    let root: Value = serde_yaml_ng::from_str(SPLIT).unwrap();
    let bundled = openapi::bundle(root, &dir.join("openapi.yaml")).unwrap();
    let scenarios = openapi::generate(&bundled, "openapi.yaml", &config("").generation, &openapi::Filter::default(), &[]).unwrap();
    let valid = scenarios.iter().find(|s| s.id.ends_with("#valid")).expect("a valid scenario");
    match &valid.steps[0].request.body {
        parity_engine::scenario::Body::Json(body) => assert_eq!(body, &json!({"name": "widget", "size": 3})),
        other => panic!("expected a JSON body, got {other:?}"),
    }
}

/// T5 — references that cannot be followed safely are errors that name the reference; nothing is made up.
#[test]
fn external_refs_that_cannot_be_followed_are_errors() {
    let dir = scratch("refuse");
    std::fs::write(dir.join("secret.yaml"), "Thing: { type: string }\n").unwrap();
    let inner = dir.join("api");
    std::fs::create_dir_all(&inner).unwrap();
    for (reference, expected) in [
        ("https://example.com/schemas.yaml#/Thing", "remote references are not fetched"),
        ("../secret.yaml#/Thing", "leaves the document's directory"),
        ("/etc/passwd", "absolute path"),
        ("./missing.yaml#/Thing", "cannot be read"),
        ("#/components/schemas/Nope", "does not resolve"),
    ] {
        let document = SPLIT.replace("./schemas/thing.yaml#/Thing", reference);
        let root: Value = serde_yaml_ng::from_str(&document).unwrap();
        let error = openapi::bundle(root, &inner.join("openapi.yaml")).expect_err(reference);
        assert!(error.message.contains(expected), "{reference}: {}", error.message);
        assert!(
            error.message.contains(reference),
            "the error must name the reference: {}",
            error.message
        );
    }
}

// ───────────────────────────── T9, T11: more of the new behaviour ─────────────────────────────

/// T9 — with `execution.replay_mutating`, a mutating scenario is replayed on both environments
/// (so their state stays in step) and its differences are checked like any other.
#[tokio::test]
async fn mutating_scenarios_can_be_replayed_on_both_sides() {
    let transport = Scripted::new(|side, request| {
        if request.method == "DELETE" {
            return Ok((204, Value::Null));
        }
        Ok((201, json!({"id": "x", "total": if side == Side::Baseline { 1 } else { 2 }})))
    });
    let scenarios = workflow(
        "name: Create\nsteps:\n  - request: { method: POST, path: /orders, body: { a: 1 } }\n    extract: { id: $.id }\nteardown:\n  - request: DELETE /orders/{{id}}\n",
    );
    let report = execute(&config("execution: { replay_mutating: true }\n"), &scenarios, &transport).await;
    let v = as_json(&report);
    assert_eq!(v["scenarios"][0]["noise_check"], "checked", "{}", v["scenarios"][0]);
    assert_eq!(v["scenarios"][0]["outcome"], "changed");
    let (b, c) = (transport.lines(Side::Baseline), transport.lines(Side::Candidate));
    let count = |lines: &[String], method: &str| lines.iter().filter(|l| l.starts_with(method)).count();
    assert_eq!(
        count(&b, "POST"),
        count(&c, "POST"),
        "both environments must receive the same writes: {b:?} {c:?}"
    );
    assert_eq!(count(&b, "DELETE"), count(&b, "POST"), "every replayed create is cleaned up: {b:?}");
    assert_eq!(count(&c, "DELETE"), count(&c, "POST"), "{c:?}");
}

/// T11 — a reset step that fails stops the run as an environment problem and names the step.
#[tokio::test]
async fn a_failed_reset_stops_the_run_and_names_the_step() {
    let transport = Scripted::new(|side, request| {
        if request.url.ends_with("/__reset") && side == Side::Candidate {
            return Ok((500, json!({"error": "no"})));
        }
        Ok((200, json!({"ok": true})))
    });
    let cfg = config("state:\n  reset:\n    - request: POST /__reset\n");
    let scenarios = workflow("name: Read\nsteps:\n  - request: GET /x\n");
    let report = execute(&cfg, &scenarios, &transport).await;
    let v = as_json(&report);
    assert_eq!(v["state"]["status"], "failed");
    assert!(v["state"]["message"].as_str().unwrap().contains("POST /__reset"), "{}", v["state"]);
    assert!(v["state"]["message"].as_str().unwrap().contains("candidate"), "{}", v["state"]);
    assert_eq!(report.policy.exit_code, 2);
    assert_eq!(v["summary"]["skipped"], 1);
}

/// T11 — preparation can be a local command; it runs once per environment and knows which one.
#[cfg(unix)]
#[tokio::test]
async fn a_reset_command_runs_once_per_environment() {
    let dir = scratch("command");
    let transport = Scripted::new(|_, _| Ok((200, json!({"ok": true}))));
    let raw = "version: 1\nenvironments:\n  baseline: { url: \"http://baseline.test\" }\n  candidate: { url: \"http://candidate.test\" }\nstate:\n  reset:\n    - command: 'echo \"$PARITY_ENVIRONMENT $PARITY_URL\" >> ran.txt'\n".to_string();
    let cfg = Config::parse(&raw, &dir.join("parity.yaml"), dir.clone(), &|_| None).unwrap();
    let scenarios = workflow("name: Read\nsteps:\n  - request: GET /x\n");
    let report = execute(&cfg, &scenarios, &transport).await;
    assert_eq!(as_json(&report)["state"]["status"], "prepared");
    let ran = std::fs::read_to_string(dir.join("ran.txt")).unwrap();
    assert_eq!(ran, "baseline http://baseline.test\ncandidate http://candidate.test\n");
}

/// T11 — a verify step must be read-only; anything else is a configuration error, not a surprise write.
#[tokio::test]
async fn verify_steps_must_be_read_only() {
    let transport = Scripted::new(|_, _| Ok((200, json!({}))));
    let cfg = config("state:\n  verify:\n    - request: POST /stats\n");
    let scenarios = workflow("name: Read\nsteps:\n  - request: GET /x\n");
    let error = run(
        &cfg,
        &scenarios,
        &transport,
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("read-only"), "{}", error.message);
}

// ───────────────────────────── phase 2: normalisation defaults ─────────────────────────────

/// Two servers never share a clock and never issue the same secret. Until 28 November 2026
/// those differences were set aside by default. They no longer are: nothing but the
/// environment's own address is assumed. A clock a moment apart and a pair of secrets are
/// reported, counted as neither change nor match, and settled only by a rule a person approves
/// (`tests/rules.rs`) or by switching the normalisation on in the configuration, as here.
#[tokio::test]
async fn clocks_and_secrets_are_not_normalised_unless_a_person_says_so() {
    let reply = |side: Side, created: &str, updated: &str| json!({"api_key": if side == Side::Baseline { "sk_aaaaaaaaaaaa" } else { "sk_bbbbbbbbbbbb" }, "created_at": created, "updated_at": updated, "total": 10});
    let cases = [
        // (candidate created_at, differences by default, of which unsettled, differences when switched on)
        ("2026-11-28T10:00:00.250Z", 2, 2, 0), // same moment, different clocks
        ("2026-11-28T10:05:00Z", 2, 1, 1),     // five minutes apart is a real difference
        ("28 Nov 2026", 2, 1, 1),              // not a timestamp any more
    ];
    for (created, by_default, unsettled, switched_on) in cases {
        let transport = Scripted::new(move |side, _| {
            Ok((
                200,
                if side == Side::Baseline {
                    reply(side, "2026-11-28T10:00:00.100Z", "2026-11-28T10:00:01Z")
                } else {
                    reply(side, created, "2026-11-28T10:00:01Z")
                },
            ))
        });
        let scenarios = workflow("name: Read\nsteps:\n  - request: GET /me\n");
        let report = execute(&config(""), &scenarios, &transport).await;
        let differences = &report.scenarios[0].steps[0].differences;
        assert_eq!(differences.len(), by_default, "{created}: {differences:?}");
        assert_eq!(differences.iter().filter(|d| d.unsettled.is_some()).count(), unsettled, "{created}");
        // All unsettled: inconclusive, with a rule proposed for each. Otherwise a change.
        let expected = if unsettled == by_default {
            Outcome::Inconclusive
        } else {
            Outcome::Changed
        };
        assert_eq!(report.scenarios[0].outcome, expected, "{created}");
        // A rule is proposed for the clock. None is proposed for the secret: a `secret` rule
        // would accept any other secret, so that kind is off unless the configuration asks for it.
        assert_eq!(report.suggestions.len(), unsettled - 1, "{created}: {:?}", report.suggestions);
        assert!(report
            .suggestions
            .iter()
            .all(|s| s.rule.kind == parity_engine::rules::RuleKind::Clock));
        assert_eq!(
            report.summary.normalized.clock + report.summary.normalized.secrets,
            0,
            "nothing was set aside"
        );

        let on = execute(
            &config("comparison: { normalize: [address, clock, secrets] }\n"),
            &scenarios,
            &transport,
        )
        .await;
        assert_eq!(on.scenarios[0].steps[0].differences.len(), switched_on, "{created}");
        if switched_on == 0 {
            assert_eq!(
                as_json(&on)["scenarios"][0]["equivalence"],
                "approved",
                "and the report says on what"
            );
        }
    }
    // A secret that disappears, or stops being a string, is a change in any configuration.
    let transport = Scripted::new(|side, _| {
        Ok((
            200,
            if side == Side::Baseline {
                json!({"api_key": "sk_aaaaaaaaaaaa"})
            } else {
                json!({"api_key": null})
            },
        ))
    });
    let report = execute(&config(""), &workflow("name: Read\nsteps:\n  - request: GET /me\n"), &transport).await;
    assert_eq!(report.scenarios[0].outcome, Outcome::Changed);
    // What is in force is recorded in the report.
    assert_eq!(as_json(&report)["comparison"]["normalize"], json!(["address"]));
}

// ───────────────────────────── found by the second held-out set (Vikunja) ─────────────────────────────

/// A description's paths are relative to where it says the API is served. Vikunja publishes
/// `servers: [{ url: /api/v2 }]`; every request was sent without the prefix, the server answered
/// each with its web application's front page and a 200, and 487 scenarios were reported as
/// unchanged on success.
#[test]
fn a_descriptions_base_path_is_part_of_every_request() {
    let load = |document: &str, baseline: &str, source_extra: &str| {
        let dir = scratch(&format!("base-{}", document.len() + baseline.len() + source_extra.len()));
        std::fs::write(dir.join("openapi.yaml"), document).unwrap();
        let raw = format!(
            "version: 1\nenvironments:\n  baseline: {{ url: \"{baseline}\" }}\n  candidate: {{ url: \"{baseline}\" }}\ngeneration: {{ variations: [valid], random_valid: 0 }}\nsources:\n  - openapi: ./openapi.yaml\n{source_extra}"
        );
        let config = Config::parse(&raw, &dir.join("parity.yaml"), dir.clone(), &|_| None).unwrap();
        parity_engine::sources::load(&config).unwrap()
    };
    let paths = |loaded: &parity_engine::sources::Loaded| -> Vec<String> {
        loaded
            .scenarios
            .iter()
            .flat_map(|s| s.setup.iter().chain(&s.steps).chain(&s.teardown))
            .map(|step| step.request.path.clone())
            .collect()
    };
    let operations = "paths:\n  /projects:\n    get: { responses: { '200': { description: ok } } }\n    post:\n      requestBody: { content: { application/json: { schema: { type: object, properties: { title: { type: string } } } } } }\n      responses: { '201': { description: created, content: { application/json: { schema: { type: object, properties: { id: { type: integer } } } } } } }\n  /projects/{id}:\n    get:\n      parameters: [{ name: id, in: path, required: true, schema: { type: integer } }]\n      responses: { '200': { description: ok } }\n";
    let three = format!("openapi: 3.0.3\ninfo: {{ title: t, version: '1' }}\nservers: [{{ url: /api/v2 }}, {{ url: 'http://elsewhere.test/api/v2' }}]\n{operations}");

    let loaded = load(&three, "http://baseline.test", "");
    let sent = paths(&loaded);
    assert!(
        !sent.is_empty() && sent.iter().all(|p| p.starts_with("/api/v2/projects")),
        "{sent:?}"
    );
    // Including the steps that create a resource first and read it back.
    assert!(sent.iter().any(|p| p.starts_with("/api/v2/projects/{{")), "{sent:?}");
    assert!(
        loaded.warnings.iter().any(|w| w.contains("sent under `/api/v2`")),
        "it says so: {:?}",
        loaded.warnings
    );
    // Names are still the description's.
    assert!(loaded
        .scenarios
        .iter()
        .all(|s| s.source.operation.as_deref().is_some_and(|o| !o.contains("/api/v2"))));

    // An environment URL that already includes the base path is not given it twice.
    let included = paths(&load(&three, "http://baseline.test/api/v2", ""));
    assert!(included.iter().all(|p| p.starts_with("/projects")), "{included:?}");

    // An absolute server URL, with a variable; and Swagger 2's `basePath`.
    let absolute = format!(
        "openapi: 3.0.3\ninfo: {{ title: t, version: '1' }}\nservers:\n  - url: 'https://{{region}}.example.com/v1/'\n    variables: {{ region: {{ default: eu }} }}\n{operations}"
    );
    assert!(paths(&load(&absolute, "http://baseline.test", ""))
        .iter()
        .all(|p| p.starts_with("/v1/projects")));
    let two = "swagger: '2.0'\ninfo: { title: t, version: '1' }\nbasePath: /api/v1\npaths:\n  /projects:\n    get: { responses: { '200': { description: ok } } }\n";
    assert_eq!(paths(&load(two, "http://baseline.test", "")), ["/api/v1/projects"]);
    assert_eq!(
        paths(&load(two, "http://baseline.test/api/v1", "")),
        ["/projects"],
        "nor is a Swagger 2 base path added twice"
    );

    // Regression (EVALUATION.md §5.1, found on Directus): a server address written without a
    // scheme is an address, not a path. `127.0.0.1:8055` was sent as `/127.0.0.1:8055/projects`.
    for (server, expected) in [
        ("127.0.0.1:8055", "/projects"),
        ("localhost:8055", "/projects"),
        ("api.example.com", "/projects"),
        ("localhost:8055/api/v3", "/api/v3/projects"),
        ("api.example.com/v2/", "/v2/projects"),
        ("//api.example.com/v4", "/v4/projects"),
        ("/", "/projects"),
        ("", "/projects"),
    ] {
        let document = format!("openapi: 3.0.3\ninfo: {{ title: t, version: '1' }}\nservers: [{{ url: '{server}' }}]\n{operations}");
        let sent = paths(&load(&document, "http://baseline.test", ""));
        assert!(
            !sent.is_empty() && sent.iter().all(|p| p.starts_with(expected)),
            "servers url `{server}`: {sent:?}"
        );
    }

    // The source can say otherwise.
    assert!(paths(&load(&three, "http://baseline.test", "    base_path: \"\"\n"))
        .iter()
        .all(|p| p.starts_with("/projects")));
    assert!(paths(&load(&three, "http://baseline.test", "    base_path: /gateway/tasks\n"))
        .iter()
        .all(|p| p.starts_with("/gateway/tasks/projects")));
}

/// Two identical web pages are not two matching API responses. An operation the description
/// says returns JSON, answered by both sides with `text/html` and a 200, was not exercised.
#[tokio::test]
async fn a_web_page_in_place_of_json_is_not_a_match() {
    struct Pages;
    impl Transport for Pages {
        async fn send(&self, _: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
            let (kind, body) = if request.url.ends_with("/health") {
                ("application/json", "{\"ok\":true}".to_string())
            } else if request.url.ends_with("/page") {
                ("text/html", "<html>a real page</html>".to_string())
            } else {
                (
                    "text/html; charset=utf-8",
                    "<!doctype html><title>App</title><div id=app></div>".to_string(),
                )
            };
            Ok(RawResponse {
                status: 200,
                headers: vec![("content-type".into(), kind.into())],
                body: body.into_bytes(),
                duration: Duration::from_millis(1),
            })
        }
    }
    let config = config("generation: { variations: [valid], random_valid: 0 }\n");
    let json_response = "responses: { '200': { description: ok, content: { application/json: { schema: { type: object, properties: { ok: { type: boolean } } } } } } }";
    let document = format!(
        "openapi: 3.0.3\ninfo: {{ title: t, version: '1' }}\npaths:\n  /projects:\n    get:\n      {json_response}\n  /tasks:\n    get:\n      {json_response}\n  /health:\n    get:\n      {json_response}\n  /page:\n    get:\n      responses: {{ '200': {{ description: a page, content: {{ text/html: {{ schema: {{ type: string }} }} }} }} }}\n"
    );
    let scenarios = generated(&document, &config);
    let report = run(
        &config,
        &scenarios,
        &Pages,
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap();
    let by = |name: &str| report.scenarios.iter().find(|s| s.name.starts_with(name)).unwrap();
    for name in ["GET /projects", "GET /tasks"] {
        assert_eq!(by(name).outcome, Outcome::Inconclusive, "{name}");
        assert_eq!(
            as_json(&report)["scenarios"]
                .as_array()
                .unwrap()
                .iter()
                .find(|s| s["name"].as_str().unwrap().starts_with(name))
                .unwrap()["reason_code"],
            "not_the_operation"
        );
        assert!(by(name).reason.as_deref().unwrap().contains("web page"));
    }
    // JSON is JSON, and an operation described as returning a page may return one.
    assert_eq!(by("GET /health").outcome, Outcome::Unchanged);
    assert_eq!(by("GET /page").outcome, Outcome::Unchanged);
    assert_eq!(report.summary.matched.success, 2);
    assert!(
        report
            .policy
            .warnings
            .iter()
            .any(|w| w.contains("2 of 4 scenarios were answered with a web page")),
        "{:?}",
        report.policy.warnings
    );
}

/// A proposed rule shows one pair of values it would treat as equivalent. At the `outline`
/// level of upload no value leaves the machine, so that pair does not either.
#[tokio::test]
async fn a_proposals_example_values_follow_the_upload_level() {
    let transport = Scripted::new(|side, _| {
        Ok((
            200,
            json!({"started_at": if side == Side::Baseline { "2026-11-28T10:00:00Z" } else { "2026-11-28T10:00:07Z" }}),
        ))
    });
    let report = execute(&config(""), &workflow("name: Read\nsteps:\n  - request: GET /me\n"), &transport).await;
    assert!(report.suggestions[0].example.is_some());
    let differences = parity_engine::upload::disclose(&report, parity_engine::report::Disclosure::Differences);
    assert!(
        differences.suggestions[0].example.is_some(),
        "a differing value is what this level uploads"
    );
    let outline = parity_engine::upload::disclose(&report, parity_engine::report::Disclosure::Outline);
    assert!(outline.suggestions[0].example.is_none());
    assert!(!serde_json::to_string(&outline).unwrap().contains("10:00:07"));
}

/// Found rehearsing the acceptance protocol on Vikunja: a list of strings that comes back in a
/// different order from one request to the next was proposed as "`$[*]` is volatile", which
/// would stop every element of the list from being compared. A `volatile` rule is for a
/// member, never for the elements of a list.
#[tokio::test]
async fn a_list_that_varies_is_not_proposed_as_volatile_elements() {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let transport = Scripted::new(move |side, _| {
        let n = if side == Side::Baseline {
            counter.fetch_add(1, Ordering::SeqCst)
        } else {
            7
        };
        let mut zones = vec!["Europe/Riga", "Europe/Oslo", "Asia/Tokyo", "America/Lima"];
        zones.rotate_left(n % 4);
        Ok((200, json!({ "zones": zones, "request": format!("req-{n}") })))
    });
    let mut config = config("");
    config.execution.preflight = false;
    let report = execute(&config, &workflow("name: Zones\nsteps:\n  - request: GET /zones\n"), &transport).await;
    let proposed: Vec<(String, String)> = report
        .suggestions
        .iter()
        .map(|s| (s.rule.kind.as_str().to_string(), s.rule.path.clone()))
        .collect();
    // `volatile` is switched off by default: nothing of that kind is proposed for the value
    // that varies either. It stays reported as varying.
    assert!(!proposed.iter().any(|(kind, _)| kind == "volatile"), "{proposed:?}");
    // Not the list, and not its elements: a `volatile` rule there would compare nothing in it.
    assert!(
        !proposed
            .iter()
            .any(|(kind, path)| kind == "volatile" && path.starts_with("$.zones")),
        "{proposed:?}"
    );
    // What the evidence does support: the order is not stable, so the order may not matter.
    assert!(proposed.contains(&("unordered".to_string(), "$.zones".to_string())), "{proposed:?}");
}
