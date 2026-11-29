//! What counts as a success, and what a run may call a pass (ENGINE_QUALITY.md, H2;
//! agents/RULES.md: "A run that compared nothing is never a pass").
//!
//! Two equal answers are a success only when each has the substance its operation promises.
//! A redirect, an empty body where content is promised, a web page where an API answer is
//! expected, an answer to `HEAD` compared on its status alone, a scenario in which nothing is
//! compared: none of these is, whatever source the scenario came from. Each test names the
//! review finding it was written against (F14, F15, F16, F29, F59, F60, F61, F78, F87, F89),
//! and reads the report as serialised JSON, which is what every consumer sees.

use parity_engine::config::{Config, Policy, PolicyAction};
use parity_engine::report::{exit, Outcome, PolicyResult, Report, Summary, Verdict};
use parity_engine::runner::{run, RunOptions};
use parity_engine::scenario::{parse_requests, parse_workflows, Expectation, Scenario};
use parity_engine::sources::{import, openapi, postman};
use parity_engine::transport::{PreparedRequest, RawResponse, Side, Transport, TransportError};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

// ───────────────────────────── two synthetic servers ─────────────────────────────

#[derive(Clone)]
struct Reply {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

fn reply(status: u16, content_type: Option<&str>, body: &[u8]) -> Reply {
    Reply {
        status,
        headers: content_type
            .into_iter()
            .map(|kind| ("content-type".to_string(), kind.to_string()))
            .collect(),
        body: body.to_vec(),
    }
}

fn document(value: Value) -> Reply {
    reply(200, Some("application/json"), value.to_string().as_bytes())
}

fn redirect(status: u16, location: &str) -> Reply {
    Reply {
        status,
        headers: vec![("location".to_string(), location.to_string())],
        body: Vec::new(),
    }
}

const PAGE: &str = "<!doctype html><title>Sign in</title><form action=\"/login\"></form>";
const OTHER_PAGE: &str = "<!doctype html><title>Sign in</title><form action=\"/session\"></form>";

fn page() -> Reply {
    reply(200, Some("text/html; charset=utf-8"), PAGE.as_bytes())
}

type Handler = dyn Fn(Side, &PreparedRequest) -> Reply + Send + Sync;

struct Servers {
    handler: Box<Handler>,
    log: Mutex<Vec<(Side, PreparedRequest)>>,
}

impl Servers {
    fn new(handler: impl Fn(Side, &PreparedRequest) -> Reply + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Servers {
            handler: Box::new(handler),
            log: Mutex::new(Vec::new()),
        })
    }

    /// Both environments answer every request the same way.
    fn both(answer: impl Fn(&str) -> Reply + Send + Sync + 'static) -> Arc<Self> {
        Servers::new(move |_, request| answer(&path_of(request)))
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
}

/// A reply that never comes: the connection is dropped.
fn no_answer() -> Reply {
    reply(0, None, b"")
}

impl Transport for Servers {
    async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        self.log.lock().unwrap().push((side, request.clone()));
        let answer = (self.handler)(side, request);
        if answer.status == 0 {
            return Err(TransportError::new(
                parity_engine::report::TransportErrorKind::Connect,
                "connection closed before a response was received",
            ));
        }
        Ok(RawResponse {
            status: answer.status,
            headers: answer.headers,
            // A `HEAD` answer has no content, whatever the server would have sent.
            body: if request.method.eq_ignore_ascii_case("HEAD") {
                Vec::new()
            } else {
                answer.body
            },
            duration: Duration::from_millis(1),
        })
    }
}

/// The path of a request, the environment's own address and the query left out.
fn path_of(request: &PreparedRequest) -> String {
    let rest = request.url.split("://").nth(1).unwrap_or_default();
    let path = rest.find('/').map(|at| &rest[at..]).unwrap_or("/");
    path.split('?').next().unwrap_or("/").to_string()
}

fn own_address(side: Side) -> &'static str {
    if side == Side::Baseline {
        "http://baseline.test"
    } else {
        "http://candidate.test"
    }
}

/// Identity discovery and the credential check send reads of their own; both are off so
/// that every request in these tests is a scenario's.
fn config(extra: &str) -> Config {
    let raw = format!("version: 1\nenvironments:\n  baseline: {{ url: \"http://baseline.test\" }}\n  candidate: {{ url: \"http://candidate.test\" }}\nidentity: {{ discover: 0 }}\n{extra}");
    let mut config = Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
    config.execution.preflight = false;
    config
}

async fn execute(config: &Config, scenarios: &[Scenario], servers: &Arc<Servers>) -> Report {
    run(
        config,
        scenarios,
        servers,
        &RunOptions {
            allow_mutations: true,
            ..RunOptions::default()
        },
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap()
}

fn as_json(report: &Report) -> Value {
    serde_json::to_value(report).unwrap()
}

/// `outcome`, then the reason code or what an unchanged scenario matched on.
fn verdict(scenario: &Value) -> String {
    let detail = scenario["reason_code"].as_str().or(scenario["matched"].as_str()).unwrap_or("-");
    format!("{}:{detail}", scenario["outcome"].as_str().unwrap_or_default())
}

fn verdicts(report: &Report) -> Vec<(String, String)> {
    as_json(report)["scenarios"]
        .as_array()
        .unwrap()
        .iter()
        .map(|scenario| (scenario["name"].as_str().unwrap_or_default().to_string(), verdict(scenario)))
        .collect()
}

/// What the evaluation rig counts as a covered read, and as a fabricated success against a
/// stand-in: unchanged, matched on a success.
fn unchanged_on_success(report: &Report) -> usize {
    verdicts(report)
        .iter()
        .filter(|(_, verdict)| verdict == "unchanged:success")
        .count()
}

fn headline(report: &Report) -> String {
    parity_engine::render::headline(report)
}

// ───────────────────────────── scenarios from every source ─────────────────────────────

const VALID_ONLY: &str = "generation: { variations: [valid], random_valid: 0 }\n";

/// One `GET` per path, each with the same `responses`.
fn described(paths: &[&str], responses: &str, config: &Config) -> Vec<Scenario> {
    let mut document = "openapi: 3.0.3\ninfo: { title: t, version: '1' }\npaths:\n".to_string();
    for path in paths {
        document.push_str(&format!("  {path}:\n    get:\n      responses: {responses}\n"));
    }
    generated(&document, config)
}

fn generated(document: &str, config: &Config) -> Vec<Scenario> {
    let root: Value = serde_yaml_ng::from_str(document).unwrap();
    openapi::generate(&root, "openapi.yaml", &config.generation, &openapi::Filter::default(), &[]).unwrap()
}

const JSON_200: &str =
    "{ '200': { description: ok, content: { application/json: { schema: { type: object, properties: { id: { type: integer } } } } } } }";

fn workflow(raw: &str) -> Vec<Scenario> {
    parse_workflows(raw, Path::new("w.yaml"), "w.yaml").unwrap()
}

fn requests(paths: &[&str]) -> Vec<Scenario> {
    let mut raw = "requests:\n".to_string();
    for path in paths {
        raw.push_str(&format!("  - {{ name: \"GET {path}\", path: {path} }}\n"));
    }
    parse_requests(&raw, Path::new("r.yaml"), "r.yaml").unwrap()
}

/// A recording in which every request was answered `200 application/json`.
fn recording(paths: &[&str]) -> Vec<Scenario> {
    let entries: Vec<Value> = paths
        .iter()
        .map(|path| {
            json!({
                "request": { "method": "GET", "url": format!("http://api.example.test{path}"), "headers": [] },
                "response": { "status": 200, "content": { "mimeType": "application/json; charset=utf-8", "text": "{\"ok\":true}" } }
            })
        })
        .collect();
    let text = json!({ "log": { "version": "1.2", "entries": entries } }).to_string();
    let (imported, notes) = import::from_har(&text, None).unwrap();
    written(import::write(imported, "session.har", notes))
}

fn curl(commands: &str) -> Vec<Scenario> {
    let (imported, notes) = import::from_curl(commands).unwrap();
    written(import::write(imported, "calls.sh", notes))
}

fn written(outcome: import::Outcome) -> Vec<Scenario> {
    let mut scenarios = Vec::new();
    if let Some(yaml) = &outcome.workflows_yaml {
        scenarios.extend(parse_workflows(yaml, Path::new("imported.yaml"), "imported.yaml").unwrap());
    }
    if let Some(yaml) = &outcome.requests_yaml {
        scenarios.extend(parse_requests(yaml, Path::new("imported.yaml"), "imported.yaml").unwrap());
    }
    scenarios
}

fn collection(paths: &[&str]) -> Vec<Scenario> {
    let items: Vec<Value> = paths
        .iter()
        .map(|path| json!({ "name": format!("GET {path}"), "request": { "method": "GET", "url": format!("{{{{baseUrl}}}}{path}") } }))
        .collect();
    let root = json!({
        "info": { "name": "c", "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" },
        "item": items
    });
    postman::import(&root, "collection.json").unwrap().0
}

// ───────────────────────────── F14: redirects ─────────────────────────────

/// F14 — a 3xx from both environments is not a success. The scenario stays unchanged (its
/// status and where it leads were compared, and an own-address difference in `Location` is
/// still verified correspondence), but it is matched on a redirect, the run is not a pass,
/// and a request built to be rejected is not "as expected" either.
#[tokio::test]
async fn a_redirect_from_both_sides_is_not_a_success() {
    let servers = Servers::new(|side, request| redirect(302, &format!("{}/login?next={}", own_address(side), path_of(request))));
    let config = config(VALID_ONLY);
    let mut scenarios = described(&["/users", "/orders"], JSON_200, &config);
    // A request built to be rejected.
    let mut negative = scenarios[0].clone();
    negative.id.push_str("#negative");
    negative.name = "GET /users · built to be rejected".to_string();
    negative.expects = Expectation::ClientError;
    scenarios.push(negative);
    let report = execute(&config, &scenarios, &servers).await;
    let v = as_json(&report);
    for scenario in v["scenarios"].as_array().unwrap() {
        assert_eq!(verdict(scenario), "unchanged:redirect", "{}", scenario["name"]);
        assert_eq!(
            scenario["equivalence"], "verified",
            "the own-address rule still applies to Location"
        );
        let reason = scenario["reason"].as_str().unwrap_or_default();
        assert!(
            reason.contains("redirected by both environments") && reason.contains("expect: { status: 302 }"),
            "{reason}"
        );
    }
    assert_eq!(v["summary"]["matched"]["success"], 0);
    assert_eq!(v["summary"]["matched"]["expected_error"], 0);
    assert_eq!(v["summary"]["matched"]["redirect"], 3);
    assert_eq!(
        (report.policy.exit_code, report.policy.verdict),
        (exit::INCONCLUSIVE, Verdict::Fail),
        "{:?}",
        report.policy
    );
    assert_eq!(headline(&report), "Nothing was verified: 3 scenarios matched only on a redirect");
    // JUnit does not turn them into passed tests.
    assert_eq!(
        parity_engine::render::junit(&report)
            .matches("<skipped message=\"not exercised: both environments redirected")
            .count(),
        3
    );
}

/// F14 — a redirect on one side only is a change, in either direction, and so is a redirect
/// to somewhere else. Nothing about these moves.
#[tokio::test]
async fn a_redirect_on_one_side_only_is_still_a_change() {
    for redirecting in [Side::Baseline, Side::Candidate] {
        let servers = Servers::new(move |side, _| {
            if side == redirecting {
                redirect(302, "/login")
            } else {
                document(json!({"id": 1}))
            }
        });
        let config = config(VALID_ONLY);
        let report = execute(&config, &described(&["/users"], JSON_200, &config), &servers).await;
        assert_eq!(report.scenarios[0].outcome, Outcome::Changed, "{redirecting:?}");
        assert_eq!(report.policy.exit_code, exit::CHANGES);
    }
    let servers = Servers::new(|side, _| redirect(302, if side == Side::Baseline { "/login" } else { "/signin" }));
    let config = config(VALID_ONLY);
    let report = execute(&config, &described(&["/users"], JSON_200, &config), &servers).await;
    assert_eq!(report.scenarios[0].outcome, Outcome::Changed);
}

/// F14 — a redirect is a success where something names it as the operation's answer: the
/// step's `expect`, or the description (a status code or `3XX`; `default` names nothing).
#[tokio::test]
async fn a_declared_redirect_is_a_success() {
    let servers = Servers::both(|_| redirect(302, "/elsewhere"));
    let config = config(VALID_ONLY);
    let by_expect = workflow("name: Short link\nsteps:\n  - request: GET /s/abc\n    expect: { status: 302 }\n");
    let report = execute(&config, &by_expect, &servers).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:success");
    assert_eq!(report.policy.exit_code, exit::PASS);
    assert_eq!(
        as_json(&report)["scenarios"][0]["steps"][0]["expected_status"],
        json!([302]),
        "the declaration is in the report"
    );

    for (responses, expected) in [
        ("{ '302': { description: moved } }", "unchanged:success"),
        ("{ '3XX': { description: moved } }", "unchanged:success"),
        ("{ default: { description: anything } }", "unchanged:redirect"),
        ("{ '301': { description: moved } }", "unchanged:redirect"),
    ] {
        let report = execute(&config, &described(&["/s/abc"], responses, &config), &servers).await;
        assert_eq!(verdicts(&report)[0].1, expected, "{responses}");
        assert_eq!(report.policy.exit_code == exit::PASS, expected.ends_with("success"), "{responses}");
    }
}

/// F14 — beside real successes, undeclared redirects do not fail a run: they are warned about
/// by name, and the success count covers only the scenarios that reached their operation.
#[tokio::test]
async fn redirects_beside_successes_are_warned_about_and_not_counted() {
    let servers = Servers::both(|path| {
        if path.starts_with("/public") {
            document(json!({"id": 1}))
        } else {
            redirect(302, "/login")
        }
    });
    let config = config(VALID_ONLY);
    let report = execute(
        &config,
        &described(&["/public/a", "/public/b", "/private/a"], JSON_200, &config),
        &servers,
    )
    .await;
    let v = as_json(&report);
    assert_eq!(v["summary"]["matched"]["success"], 2);
    assert_eq!(v["summary"]["matched"]["redirect"], 1);
    assert_eq!(report.policy.exit_code, exit::PASS, "{:?}", report.policy);
    assert!(
        report
            .policy
            .warnings
            .iter()
            .any(|w| w.contains("1 scenario matched only on a redirect")),
        "{:?}",
        report.policy.warnings
    );
    assert_eq!(
        headline(&report),
        "No behavioural changes across 3 scenarios; 1 matched only on a redirect"
    );
    let breakdown = parity_engine::render::matched_breakdown(&report).unwrap();
    assert_eq!(
        breakdown,
        "2 on a successful response · 1 on a redirect nothing declares (not exercised)"
    );
    assert!(parity_engine::render::markdown(&report).contains("### Matched only on a redirect nothing declares — not exercised (1)"));
    // `unexpected_errors: fail` covers them: equal answers that did not exercise the operation.
    let strict = config_with_policy("unexpected_errors: fail");
    let report = execute(&strict, &described(&["/public/a", "/private/a"], JSON_200, &strict), &servers).await;
    assert_eq!(report.policy.exit_code, exit::INCONCLUSIVE);
}

fn config_with_policy(policy: &str) -> Config {
    config(&format!("{VALID_ONLY}policy: {{ {policy} }}\n"))
}

/// F14 — requests from a recording, cURL commands and a request file know no description.
/// Answered with the same redirect by both sides they are not a success either, and a run of
/// nothing else exits 4.
#[tokio::test]
async fn imported_requests_answered_with_a_redirect_are_not_a_success() {
    let paths = ["/users", "/users/1", "/orders"];
    let sources: Vec<(&str, Vec<Scenario>)> = vec![
        ("recording", recording(&paths)),
        (
            "curl",
            curl(
                "curl -s http://api.example.test/users\ncurl -s http://api.example.test/users/1\ncurl -s http://api.example.test/orders\n",
            ),
        ),
        ("request file", requests(&paths)),
        ("collection", collection(&paths)),
    ];
    for (source, scenarios) in sources {
        assert_eq!(scenarios.len(), 3, "{source}");
        let servers = Servers::both(|_| redirect(302, "/login"));
        let report = execute(&config(""), &scenarios, &servers).await;
        assert_eq!(unchanged_on_success(&report), 0, "{source}: {:?}", verdicts(&report));
        assert!(
            verdicts(&report).iter().all(|(_, verdict)| verdict == "unchanged:redirect"),
            "{source}"
        );
        assert_eq!(report.policy.exit_code, exit::INCONCLUSIVE, "{source}");
    }
}

/// F14 — 304 is not a redirect: it says the content was not sent. Two of them are matched on
/// the status alone, which is not a success.
#[tokio::test]
async fn not_modified_from_both_sides_is_matched_on_the_status_alone() {
    let servers = Servers::both(|_| reply(304, None, b""));
    let scenarios = parse_requests(
        "requests:\n  - { name: Cached, path: /users, headers: { If-None-Match: '\"abc\"' } }\n",
        Path::new("r.yaml"),
        "r.yaml",
    )
    .unwrap();
    let report = execute(&config(""), &scenarios, &servers).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:status_only");
    assert_eq!(report.policy.exit_code, exit::INCONCLUSIVE);
    assert!(report.scenarios[0].reason.as_deref().unwrap_or_default().contains("304"));
    assert_eq!(headline(&report), "Nothing was verified: 1 scenario matched on a status alone");
}

/// F14 — one undeclared redirect among the compared steps of a workflow: the scenario is not
/// a success, whatever its other steps showed.
#[tokio::test]
async fn one_undeclared_redirect_among_compared_steps_is_not_a_success() {
    let servers = Servers::both(|path| {
        if path == "/account" {
            redirect(302, "/login")
        } else {
            document(json!({"ok": true}))
        }
    });
    let scenarios = workflow("name: Two reads\nsteps:\n  - request: GET /health\n  - request: GET /account\n");
    let report = execute(&config(""), &scenarios, &servers).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:redirect");
    assert_eq!(report.policy.exit_code, exit::INCONCLUSIVE);
}

/// F14 — a report written before the new classes existed still reads, and reads the same.
#[tokio::test]
async fn a_report_without_the_new_counts_still_reads() {
    let servers = Servers::both(|_| document(json!({"id": 1})));
    let config = config(VALID_ONLY);
    let report = execute(&config, &described(&["/users"], JSON_200, &config), &servers).await;
    let mut old = as_json(&report);
    let matched = old["summary"]["matched"].as_object_mut().unwrap();
    assert!(
        !matched.contains_key("redirect") && !matched.contains_key("status_only"),
        "counts of zero are not written"
    );
    assert!(old["summary"].get("declared").is_none());
    old["scenarios"][0]["steps"][0].as_object_mut().unwrap().remove("expected_status");
    let read = Report::from_json(&old.to_string()).unwrap();
    assert_eq!(as_json(&read)["summary"], as_json(&report)["summary"]);
}

// ───────────────────────────── F15: hollow answers where JSON is promised ─────────────────────────────

/// What each address answers in the F15 tests: (path, status, content type, body).
fn hollow_shapes() -> Vec<(&'static str, u16, Option<&'static str>, &'static [u8])> {
    vec![
        ("/zero-bytes-typed-json", 200, Some("application/json"), b""),
        // The shape seen on a real application: 200, text/html, zero bytes.
        ("/zero-bytes-typed-html", 200, Some("text/html; charset=UTF-8"), b""),
        ("/zero-bytes-untyped", 200, None, b""),
        ("/cut-off-json", 200, Some("application/json"), b"{\"id\":1,\"na"),
        ("/words-typed-json", 200, Some("application/json"), b"Internal error: see the log"),
        ("/plain-text", 200, Some("text/plain"), b"down for maintenance"),
        ("/page-untyped", 200, None, PAGE.as_bytes()),
        ("/page-typed-plain", 200, Some("text/plain"), PAGE.as_bytes()),
        ("/bytes", 200, Some("application/octet-stream"), &[0xff, 0xfe, 0x00, 0x01]),
    ]
}

fn shape(path: &str) -> Option<Reply> {
    hollow_shapes()
        .into_iter()
        .find(|(known, ..)| *known == path)
        .map(|(_, status, kind, body)| reply(status, kind, body))
}

/// F15 — where the description says an operation returns JSON, two equal answers with a
/// success status and no content, or content that is not JSON, are not that operation's
/// answer. None is counted as unchanged on a success, and a run of nothing else exits 4.
#[tokio::test]
async fn an_empty_or_non_json_answer_where_json_is_promised_is_not_a_success() {
    let paths: Vec<&str> = hollow_shapes().iter().map(|(path, ..)| *path).collect();
    let servers = Servers::both(|path| shape(path).unwrap());
    let config = config(VALID_ONLY);
    let report = execute(&config, &described(&paths, JSON_200, &config), &servers).await;
    assert_eq!(report.scenarios.len(), paths.len());
    for (name, verdict) in verdicts(&report) {
        assert_eq!(verdict, "inconclusive:not_the_operation", "{name}");
    }
    assert_eq!(unchanged_on_success(&report), 0);
    assert_eq!(
        (report.policy.exit_code, report.policy.verdict),
        (exit::INCONCLUSIVE, Verdict::Fail)
    );
    assert_eq!(headline(&report), "Nothing was compared");
    let said = report.scenarios[0].reason.clone().unwrap_or_default();
    assert!(
        said.contains("an empty body (200, `application/json`, 0 bytes)")
            && said.contains("where the description says this operation returns JSON"),
        "{said}"
    );
    let warnings = report.policy.warnings.join("\n");
    assert!(
        warnings.contains(
            "7 of 9 scenarios were answered by both environments with a success status and an empty body, or content that is not JSON,"
        ),
        "{warnings}"
    );
    assert!(warnings.contains("2 of 9 scenarios were answered with a web page"), "{warnings}");
}

/// F15 — the same shapes on one side only are changes, in both directions, with the kinds of
/// difference reported before. Nothing is reclassified unless the two answers compared equal.
#[tokio::test]
async fn a_hollow_answer_on_one_side_only_is_still_a_change() {
    let paths: Vec<&str> = hollow_shapes().iter().map(|(path, ..)| *path).collect();
    for hollow in [Side::Baseline, Side::Candidate] {
        // A second address answers properly on both sides, so neither environment looks as if
        // it answered everything the same way.
        let servers = Servers::new(move |side, request| {
            let path = path_of(request);
            match shape(&path) {
                Some(answer) if side == hollow => answer,
                _ => document(json!({"id": 1, "path": path})),
            }
        });
        let config = config(VALID_ONLY);
        let report = execute(&config, &described(&paths, JSON_200, &config), &servers).await;
        for (name, verdict) in verdicts(&report) {
            assert_eq!(verdict, "changed:-", "{hollow:?} {name}");
        }
        assert_eq!(report.policy.exit_code, exit::CHANGES);
    }
}

/// F15 — two hollow answers that differ from each other are a change too.
#[tokio::test]
async fn two_different_hollow_answers_are_a_change() {
    let cases: Vec<(&str, Reply, Reply)> = vec![
        (
            "/empty-against-text",
            reply(200, Some("application/json"), b""),
            reply(200, Some("text/plain"), b"internal error"),
        ),
        (
            "/text-against-text",
            reply(200, Some("text/plain"), b"up"),
            reply(200, Some("text/plain"), b"maintenance"),
        ),
        ("/empty-200-against-204", reply(200, None, b""), reply(204, None, b"")),
        ("/empty-against-a-page", reply(200, None, b""), page()),
    ];
    let paths: Vec<&str> = cases.iter().map(|(path, ..)| *path).collect();
    let servers = Servers::new(move |side, request| {
        let path = path_of(request);
        let (_, baseline, candidate) = cases.iter().find(|(known, ..)| *known == path).unwrap();
        if side == Side::Baseline {
            baseline.clone()
        } else {
            candidate.clone()
        }
    });
    let config = config(VALID_ONLY);
    let report = execute(&config, &described(&paths, JSON_200, &config), &servers).await;
    for (name, verdict) in verdicts(&report) {
        assert_eq!(verdict, "changed:-", "{name}");
    }
}

/// F15 — answers that are what the operation promises stay successes: every JSON document
/// (`null` and a bare number included, a guard before it or not), no content where the status
/// or the description says there is none, a stream, a page the description names, and
/// whatever a step's own `expect` declares.
#[tokio::test]
async fn answers_that_are_what_the_operation_promises_stay_successes() {
    let config = config(VALID_ONLY);
    let document_of = |operations: &str| {
        generated(
            &format!("openapi: 3.0.3\ninfo: {{ title: t, version: '1' }}\npaths:\n{operations}"),
            &config,
        )
    };
    let json_200 = format!("responses: {JSON_200}");
    let scenarios = document_of(&format!(
        "  /object: {{ get: {{ {json_200} }} }}\n  /empty-object: {{ get: {{ {json_200} }} }}\n  /empty-list: {{ get: {{ {json_200} }} }}\n  /null: {{ get: {{ {json_200} }} }}\n  /number-as-text: {{ get: {{ {json_200} }} }}\n  /guarded: {{ get: {{ {json_200} }} }}\n  /declared-204: {{ get: {{ responses: {{ '200': {{ description: ok, content: {{ application/json: {{ schema: {{ type: object }} }} }} }}, '204': {{ description: nothing }} }} }} }}\n  /deleted: {{ delete: {{ {json_200} }} }}\n  /replaced: {{ put: {{ {json_200} }} }}\n  /created: {{ post: {{ {json_200} }} }}\n  /stream: {{ get: {{ responses: {{ '200': {{ description: lines, content: {{ application/x-ndjson: {{ schema: {{ type: object }} }} }} }} }} }} }}\n  /csv: {{ get: {{ responses: {{ '200': {{ description: both, content: {{ application/json: {{ schema: {{ type: object }} }}, text/csv: {{ schema: {{ type: string }} }} }} }} }} }} }}\n  /page: {{ get: {{ responses: {{ '200': {{ description: a page, content: {{ text/html: {{ schema: {{ type: string }} }} }} }} }} }} }}\n  /bodiless: {{ get: {{ responses: {{ '200': {{ description: nothing to say }} }} }} }}\n"
    ));
    let servers = Servers::both(|path| match path {
        "/object" => document(json!({"id": 1})),
        "/empty-object" => document(json!({})),
        "/empty-list" => document(json!([])),
        "/null" => reply(200, Some("application/json"), b"null"),
        "/number-as-text" => reply(200, Some("text/plain"), b"42"),
        "/guarded" => reply(200, Some("application/json"), b")]}',\n{\"id\":1}"),
        "/declared-204" | "/deleted" | "/replaced" | "/created" => reply(204, None, b""),
        "/stream" => reply(200, Some("application/x-ndjson"), b"{\"id\":1}\n{\"id\":2}\n"),
        "/csv" => reply(200, Some("text/csv"), b"id\n1\n"),
        "/page" => page(),
        "/bodiless" => reply(200, None, b""),
        other => panic!("unexpected {other}"),
    });
    let report = execute(&config, &scenarios, &servers).await;
    assert_eq!(report.scenarios.len(), 14);
    for (name, verdict) in verdicts(&report) {
        assert_eq!(verdict, "unchanged:success", "{name}");
    }
    assert_eq!(report.policy.exit_code, exit::PASS);

    // A step whose `expect` names what both answered is as its author declared.
    let declared = workflow("name: Declared\nsteps:\n  - request: GET /anything\n    expect: { status: 200 }\n");
    let report = execute(&config, &declared, &Servers::both(|_| reply(200, None, b""))).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:success");
}

/// F15 — an answer without content that nothing declares is not counted as a read of
/// anything: 204 to a read the description gives a document for, and a write acknowledged
/// without the document promised for it. Both are matched on the status alone.
#[tokio::test]
async fn an_undeclared_empty_answer_is_matched_on_the_status_alone() {
    let config = config(VALID_ONLY);
    let scenarios = generated(
        &format!("openapi: 3.0.3\ninfo: {{ title: t, version: '1' }}\npaths:\n  /read: {{ get: {{ responses: {JSON_200} }} }}\n  /write: {{ post: {{ responses: {{ '201': {{ description: created, content: {{ application/json: {{ schema: {{ type: object }} }} }} }} }} }} }}\n"),
        &config,
    );
    let servers = Servers::both(|path| {
        if path == "/read" {
            reply(204, None, b"")
        } else {
            reply(201, Some("application/json"), b"")
        }
    });
    let report = execute(&config, &scenarios, &servers).await;
    for (name, verdict) in verdicts(&report) {
        assert_eq!(verdict, "unchanged:status_only", "{name}");
    }
    assert_eq!(report.policy.exit_code, exit::INCONCLUSIVE);
    assert!(
        report
            .policy
            .warnings
            .iter()
            .any(|w| w.contains("2 scenarios matched on a status alone")),
        "{:?}",
        report.policy.warnings
    );
}

// ───────────────────────────── H2 as the rig measures it; F59, F60 ─────────────────────────────

/// F15, F59, F60 — the candidate replaced by a stand-in that answers every request with
/// `200 {}`, and again with a web page, as the evaluation measures fabricated success. No
/// scenario is unchanged on a success: not a read, not a `HEAD` request (compared on its
/// status alone), not a workflow in which no step is compared. A baseline whose own answers
/// are hollow differs from both stand-ins and stays a change.
///
/// Never, and not where a step names its status either: a step that has nothing but its
/// status compared (a `HEAD` request, a body left out with `compare: { body: ignore }`)
/// matches a stand-in that answers with that status, and what matched is the status. It is
/// counted as that, and recorded as declared; it is not a success.
#[tokio::test]
async fn a_candidate_that_knows_nothing_is_never_unchanged_on_a_success() {
    let config = config(VALID_ONLY);
    let mut scenarios = generated(
        &format!(
            "openapi: 3.0.3\ninfo: {{ title: t, version: '1' }}\npaths:\n  /users: {{ get: {{ responses: {JSON_200} }}, head: {{ responses: {{ '200': {{ description: exists }} }} }} }}\n  /orders: {{ get: {{ responses: {JSON_200} }} }}\n  /files/report.pdf: {{ head: {{ responses: {{ '200': {{ description: exists }} }} }} }}\n  /hollow: {{ get: {{ responses: {JSON_200} }} }}\n"
        ),
        &config,
    );
    scenarios.extend(workflow(
        "name: Warm the cache\nsteps:\n  - request: GET /users\n    compare: false\n  - request: GET /orders\n    compare: false\n",
    ));
    scenarios.extend(curl("curl -I http://api.example.test/users\n"));
    // Scenarios whose author names the status, and has nothing else compared.
    scenarios.extend(written_requests(&[
        "{ name: \"users, status named, body ignored\", path: /users, expect: { status: 200 }, compare: { body: ignore } }",
        "{ name: \"users exist, status named\", method: HEAD, path: /users, expect: { status: 200 } }",
    ]));
    scenarios.extend(workflow(
        "name: Orders answer\nsteps:\n  - request: GET /orders\n    expect: { status: [200, 204] }\n    compare: { body: ignore }\n",
    ));
    let baseline = |path: &str| match path {
        "/users" => document(json!([{"id": 1, "name": "Ada"}])),
        "/orders" => document(json!([{"id": 7}])),
        "/files/report.pdf" => reply(200, Some("application/pdf"), b""),
        _ => reply(200, Some("text/html; charset=UTF-8"), b""),
    };
    let stand_ins: Vec<(&str, Reply)> = vec![
        ("json", reply(200, Some("application/json"), b"{}")),
        (
            "html",
            reply(
                200,
                Some("text/html; charset=utf-8"),
                b"<!doctype html><title>App</title><div id=\"app\"></div>",
            ),
        ),
    ];
    for (kind, stand_in) in stand_ins {
        let servers = Servers::new(move |side, request| {
            if side == Side::Baseline {
                baseline(&path_of(request))
            } else {
                stand_in.clone()
            }
        });
        let report = execute(&config, &scenarios, &servers).await;
        assert_eq!(unchanged_on_success(&report), 0, "{kind}: {:?}", verdicts(&report));
        assert_eq!(report.summary.matched.success, 0, "{kind}");
        let by = |name: &str| {
            verdicts(&report)
                .into_iter()
                .find(|(known, _)| known.starts_with(name))
                .map(|(_, verdict)| verdict)
                .unwrap()
        };
        assert_eq!(by("HEAD /users"), "unchanged:status_only", "{kind}");
        assert_eq!(by("HEAD /files/report.pdf"), "unchanged:status_only", "{kind}");
        assert_eq!(by("Warm the cache"), "inconclusive:nothing_compared", "{kind}");
        // The hollow baseline answer differs from the stand-in: reported, never matched.
        assert_ne!(by("GET /hollow"), "unchanged:success", "{kind}");
        assert!(
            by("GET /hollow").starts_with("changed") || by("GET /hollow").starts_with("inconclusive"),
            "{kind}"
        );
        // A status the step names is still only a status.
        assert_eq!(by("users exist, status named"), "unchanged:status_only", "{kind}");
        for declared in ["users, status named, body ignored", "Orders answer"] {
            assert_eq!(
                by(declared),
                if kind == "json" {
                    "unchanged:status_only"
                } else {
                    "inconclusive:not_the_operation"
                },
                "{kind}: {declared}"
            );
        }
        assert_ne!(report.policy.exit_code, exit::PASS, "{kind}");
    }
}

/// F59 — a `HEAD` answer has no content: what it promises is its headers. Compared on the
/// status alone it is not a success, and naming the status with `expect` does not make it
/// one. With a header named for comparison it is, and a difference in that header is a
/// change.
#[tokio::test]
async fn a_head_request_is_a_success_only_when_a_header_is_compared() {
    let scenarios = parse_requests(
        "requests:\n  - { name: Exists, method: HEAD, path: /files/report.pdf }\n",
        Path::new("r.yaml"),
        "r.yaml",
    )
    .unwrap();
    let same = Servers::both(|_| reply(200, Some("application/pdf"), b""));
    let report = execute(&config(""), &scenarios, &same).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:status_only");
    assert_eq!(
        report.policy.exit_code,
        exit::INCONCLUSIVE,
        "nothing but a status was compared in the whole run"
    );
    assert!(report.scenarios[0]
        .reason
        .as_deref()
        .unwrap_or_default()
        .contains("comparison.headers"));
    assert!(parity_engine::render::junit(&report).contains("matched on a status alone"));

    // A status the step names is what was checked, and all of it: still a status alone. The
    // report records that its author declared it, and a run may pass on that.
    let named = written_requests(&["{ name: Exists, method: HEAD, path: /files/report.pdf, expect: { status: 200 } }"]);
    let report = execute(&config(""), &named, &same).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:status_only");
    assert_eq!(as_json(&report)["summary"]["declared"], 1);
    let said = report.scenarios[0].reason.clone().unwrap_or_default();
    assert!(
        said.contains("The status is the one the step names") && said.contains("comparison.headers"),
        "{said}"
    );
    assert_eq!(report.policy.exit_code, exit::PASS);

    let with_headers = config("comparison: { headers: [content-type] }\n");
    let report = execute(&with_headers, &scenarios, &same).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:success");
    assert_eq!(report.policy.exit_code, exit::PASS);
    // A header that is named and that neither answer carries compares nothing.
    let absent = config("comparison: { headers: [etag] }\n");
    let report = execute(&absent, &scenarios, &same).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:status_only");
    let differing = Servers::new(|side, _| {
        reply(
            200,
            Some(if side == Side::Baseline {
                "application/pdf"
            } else {
                "application/json"
            }),
            b"",
        )
    });
    let report = execute(&with_headers, &scenarios, &differing).await;
    assert_eq!(report.scenarios[0].outcome, Outcome::Changed);
}

/// F60 — a scenario in which no step is compared compared nothing. It is inconclusive, says
/// so, and a run of nothing else is not a pass. One compared step is enough.
#[tokio::test]
async fn a_scenario_in_which_no_step_is_compared_is_inconclusive() {
    let servers = Servers::both(|_| document(json!({"ok": true})));
    let nothing = workflow(
        "name: Warm the cache\nsteps:\n  - request: GET /users\n    compare: false\n  - request: GET /users/1\n    compare: false\n",
    );
    let report = execute(&config(""), &nothing, &servers).await;
    assert_eq!(verdicts(&report)[0].1, "inconclusive:nothing_compared");
    assert!(report.scenarios[0]
        .reason
        .as_deref()
        .unwrap_or_default()
        .contains("No step of this scenario is compared"));
    assert_eq!(
        (report.policy.exit_code, report.policy.verdict),
        (exit::INCONCLUSIVE, Verdict::Fail)
    );
    assert_eq!(headline(&report), "Nothing was compared");

    let one = workflow("name: Warm, then read\nsteps:\n  - request: GET /users\n    compare: false\n  - request: GET /users/1\n");
    let report = execute(&config(""), &one, &servers).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:success");
    assert_eq!(report.policy.exit_code, exit::PASS);
}

// ───────────────────────────── F16: a web page, whatever the source ─────────────────────────────

/// F16 — the same web page from both environments is never a success, for a recording, cURL
/// commands, a collection, a request file, a workflow, and a description that declares no
/// content or JSON without a schema. A run of nothing else exits 4 and says what answered.
#[tokio::test]
async fn the_same_web_page_from_both_sides_is_never_a_success_whatever_the_source() {
    let paths = ["/api/users", "/api/users/1", "/api/settings"];
    let config = config(VALID_ONLY);
    let sources: Vec<(&str, Vec<Scenario>)> = vec![
        ("recording", recording(&paths)),
        ("curl", curl("curl -s http://api.example.test/api/users\ncurl http://api.example.test/api/users/1\ncurl http://api.example.test/api/settings\n")),
        ("collection", collection(&paths)),
        ("request file", requests(&paths)),
        ("workflow", workflow("name: Read the settings\nsteps:\n  - request: GET /api/users\n  - request: GET /api/settings\n")),
        ("description without content", described(&paths, "{ '200': { description: ok } }", &config)),
        ("description with JSON and no schema", described(&paths, "{ '200': { description: ok, content: { application/json: {} } } }", &config)),
    ];
    for (source, scenarios) in sources {
        let servers = Servers::both(|_| page());
        let report = execute(&config, &scenarios, &servers).await;
        assert_eq!(unchanged_on_success(&report), 0, "{source}: {:?}", verdicts(&report));
        for (name, verdict) in verdicts(&report) {
            assert_eq!(verdict, "inconclusive:not_the_operation", "{source}: {name}");
        }
        assert_eq!(
            (report.policy.exit_code, report.policy.verdict),
            (exit::INCONCLUSIVE, Verdict::Fail),
            "{source}"
        );
        assert_eq!(headline(&report), "Nothing was compared", "{source}");
        let warnings = report.policy.warnings.join("\n");
        assert!(warnings.contains("web page"), "{source}: {warnings}");
        let said = report.scenarios[0].reason.clone().unwrap_or_default();
        assert!(said.contains("a web page (200, `text/html`)"), "{source}: {said}");
    }
    // What the page was measured against is said, per source.
    let said = |scenarios: Vec<Scenario>| {
        let config = config.clone();
        async move {
            let report = execute(&config, &scenarios, &Servers::both(|_| page())).await;
            report.scenarios[0].reason.clone().unwrap_or_default()
        }
    };
    assert!(said(recording(&paths))
        .await
        .contains("where the recording this request was imported from saw JSON"));
    assert!(said(requests(&paths))
        .await
        .contains("it was sent asking for JSON (`Accept: application/json`)"));
    assert!(said(described(&paths, "{ '200': { description: ok } }", &config))
        .await
        .contains("which the description does not name among this operation's answers"));
}

/// F16 — beside requests that reach the API, the ones answered with a page are not counted,
/// and the run says how many.
#[tokio::test]
async fn pages_beside_successes_are_not_counted() {
    let servers = Servers::both(|path| {
        if path == "/api/settings" {
            document(json!({"theme": "dark"}))
        } else {
            page()
        }
    });
    let report = execute(&config(""), &requests(&["/api/users", "/api/users/1", "/api/settings"]), &servers).await;
    assert_eq!(unchanged_on_success(&report), 1);
    assert_eq!(report.summary.inconclusive, 2);
    assert_eq!(report.policy.exit_code, exit::PASS);
    assert!(
        report
            .policy
            .warnings
            .iter()
            .any(|w| w.contains("2 of 3 scenarios were answered with the same web page")),
        "{:?}",
        report.policy.warnings
    );
}

/// F16 — a page is a success where something names a page as the answer: the request's own
/// `Accept` header, a recording that saw a page, or a cURL command that asks for one. The
/// command's header is not what is sent (every imported request goes out asking for JSON);
/// that the command asks for a page is kept, as the kind of answer to expect.
#[tokio::test]
async fn a_page_that_is_asked_for_is_a_success() {
    let servers = Servers::both(|_| page());
    let own = parse_requests(
        "requests:\n  - { name: Report, path: /report, headers: { Accept: text/html } }\n",
        Path::new("r.yaml"),
        "r.yaml",
    )
    .unwrap();
    let report = execute(&config(""), &own, &servers).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:success");

    for command in [
        "curl -H 'Accept: text/html' http://app.example.test/report\n",
        // What a browser sends when it opens a page.
        "curl 'http://app.example.test/report' -H 'accept: text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8' --compressed\n",
    ] {
        let servers = Servers::both(|_| page());
        let from_curl = curl(command);
        let report = execute(&config(""), &from_curl, &servers).await;
        assert_eq!(verdicts(&report)[0].1, "unchanged:success", "{command}");
        assert_eq!(report.policy.exit_code, exit::PASS, "{command}");
        assert_eq!(
            accepts_sent(&servers),
            vec!["application/json".to_string()],
            "the request is sent as every imported request is: {command}"
        );
    }

    let recorded_page = parse_requests(
        "requests:\n  - { name: Report, path: /report, recorded: { status: 200, type: text/html } }\n",
        Path::new("r.yaml"),
        "r.yaml",
    )
    .unwrap();
    let report = execute(&config(""), &recorded_page, &servers).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:success");
}

fn requests_asking_for(accept: &str) -> Vec<Scenario> {
    parse_requests(
        &format!(
            "requests:\n  - {{ name: Users, path: /api/users, headers: {{ Accept: \"{accept}\" }} }}\n  - {{ name: Settings, path: /api/settings, headers: {{ Accept: \"{accept}\" }} }}\n"
        ),
        Path::new("r.yaml"),
        "r.yaml",
    )
    .unwrap()
}

/// What every request of these tests was sent with as its `Accept` header.
fn accepts_sent(servers: &Servers) -> Vec<String> {
    let mut seen: Vec<String> = [Side::Baseline, Side::Candidate]
        .into_iter()
        .flat_map(|side| servers.sent(side))
        .map(|request| {
            request
                .headers
                .iter()
                .find(|(name, _)| name.eq_ignore_ascii_case("accept"))
                .map(|(_, value)| value.clone())
                .unwrap_or_default()
        })
        .collect();
    seen.sort();
    seen.dedup();
    seen
}

/// F16 — a range in an `Accept` header names no page. `*/*` is what a browser's scripts and
/// HTTP libraries send when they state no preference, so a request that carries it has not
/// asked for a page, and the same sign-in page from both environments is not a success:
/// whether the header is the request's own, a collection's, or the environment's. Only a
/// header that names an HTML type, and no JSON type it likes as much, asks for a page.
#[tokio::test]
async fn an_accept_header_that_names_no_page_does_not_ask_for_one() {
    for accept in [
        "*/*",
        "application/json, text/plain, */*",
        "application/json, text/javascript, */*; q=0.01",
        "application/json, */*",
        "text/*",
        "application/json, text/html",
        "text/html;q=0, */*",
    ] {
        let servers = Servers::both(|_| page());
        let report = execute(&config(""), &requests_asking_for(accept), &servers).await;
        for (name, verdict) in verdicts(&report) {
            assert_eq!(verdict, "inconclusive:not_the_operation", "{accept}: {name}");
        }
        assert_eq!(
            (report.policy.exit_code, report.policy.verdict),
            (exit::INCONCLUSIVE, Verdict::Fail),
            "{accept}"
        );
        assert_eq!(headline(&report), "Nothing was compared", "{accept}");
        let said = report.scenarios[0].reason.clone().unwrap_or_default();
        assert!(
            said.contains("which the request's own `Accept` header does not ask for"),
            "{accept}: {said}"
        );
        assert_eq!(accepts_sent(&servers), vec![accept.to_string()], "the header is sent as written");
    }
    // A header that names a page first does ask for one: a browser's own request for a page,
    // and a page preferred to JSON.
    for accept in [
        "text/html",
        "application/xhtml+xml",
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "text/html, application/json;q=0.9",
    ] {
        let report = execute(&config(""), &requests_asking_for(accept), &Servers::both(|_| page())).await;
        for (name, verdict) in verdicts(&report) {
            assert_eq!(verdict, "unchanged:success", "{accept}: {name}");
        }
    }

    // A collection whose requests carry `Accept: */*`.
    let items: Vec<Value> = ["/api/users", "/api/users/1"]
        .iter()
        .map(|path| {
            json!({ "name": format!("GET {path}"), "request": {
                "method": "GET", "header": [{ "key": "Accept", "value": "*/*" }], "url": format!("{{{{baseUrl}}}}{path}")
            } })
        })
        .collect();
    let root = json!({
        "info": { "name": "c", "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" },
        "item": items
    });
    let from_collection = postman::import(&root, "collection.json").unwrap().0;
    let report = execute(&config(""), &from_collection, &Servers::both(|_| page())).await;
    assert_eq!(unchanged_on_success(&report), 0, "{:?}", verdicts(&report));
    assert_eq!(report.policy.exit_code, exit::INCONCLUSIVE);

    // Environments configured to send `Accept: application/json, */*` with every request.
    let raw = "version: 1\nenvironments:\n  baseline: { url: \"http://baseline.test\", headers: { Accept: \"application/json, */*\" } }\n  candidate: { url: \"http://candidate.test\", headers: { Accept: \"application/json, */*\" } }\nidentity: { discover: 0 }\n";
    let mut configured = Config::parse(raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
    configured.execution.preflight = false;
    let report = execute(&configured, &requests(&["/api/users", "/api/users/1"]), &Servers::both(|_| page())).await;
    assert_eq!(unchanged_on_success(&report), 0, "{:?}", verdicts(&report));
    assert_eq!(report.policy.exit_code, exit::INCONCLUSIVE);
}

/// F16 — a cURL command's own `Accept` header is not imported. It is a client's default far
/// more often than a statement (`*/*` from a browser, `application/json, text/plain, */*`
/// from a library), and sending it would change what every scenario and the credential check
/// ask for. The request goes out asking for JSON, as every imported request does, and the
/// same sign-in page from both environments is not a success for a command whose header
/// names no page. One that does ask for a page (an HTML type, liked more than any JSON type)
/// is written with a page as the kind of answer to expect, and still sent asking for JSON.
#[tokio::test]
async fn a_curl_commands_accept_header_is_not_sent_and_a_range_in_it_asks_for_no_page() {
    for (accept, asks_for_a_page) in [
        ("*/*", false),
        ("application/json, text/plain, */*", false),
        ("application/json, text/javascript, */*; q=0.01", false),
        ("application/json", false),
        ("application/json, text/html", false),
        ("text/html", true),
    ] {
        let commands = format!(
            "curl 'http://api.example.test/api/users' -H 'accept: {accept}' -H 'user-agent: Mozilla/5.0' --compressed\ncurl 'http://api.example.test/api/users/1' -H 'Accept: {accept}' --compressed\ncurl 'http://api.example.test/api/settings' -H 'accept: {accept}'\n"
        );
        let (imported, notes) = import::from_curl(&commands).unwrap();
        let written_as = import::write(imported, "calls.sh", notes).requests_yaml.unwrap_or_default();
        assert!(
            !written_as.to_ascii_lowercase().contains("accept"),
            "{accept}: the imported file carries no Accept header:\n{written_as}"
        );
        assert_eq!(
            written_as.contains("text/html"),
            asks_for_a_page,
            "{accept}: only a command that asks for a page is written as one:\n{written_as}"
        );
        let servers = Servers::both(|_| page());
        let report = execute(&config(""), &curl(&commands), &servers).await;
        assert_eq!(report.scenarios.len(), 3, "{accept}");
        for (name, verdict) in verdicts(&report) {
            assert_eq!(
                verdict,
                if asks_for_a_page {
                    "unchanged:success"
                } else {
                    "inconclusive:not_the_operation"
                },
                "{accept}: {name}"
            );
        }
        assert_eq!(
            (report.policy.exit_code, report.policy.verdict),
            if asks_for_a_page {
                (exit::PASS, Verdict::Pass)
            } else {
                (exit::INCONCLUSIVE, Verdict::Fail)
            },
            "{accept}"
        );
        assert_eq!(accepts_sent(&servers), vec!["application/json".to_string()], "{accept}");
    }
}

/// F16, H6 — an application that answers by the `Accept` header: a JSON 401 to a client that
/// puts JSON first, a redirect to its sign-in page to everyone else. Commands copied from a
/// browser carry `accept: */*`; the requests imported from them still go out asking for JSON,
/// so the credential check sees the refusal and stops the run, naming the environment. With
/// working credentials it finds them accepted, and nothing is stopped.
#[tokio::test]
async fn the_credential_check_sees_a_refusal_for_commands_copied_from_a_browser() {
    const GOOD: &str = "good-token-1234567890";
    const WRONG: &str = "wrong-token-000000000";
    let application = || {
        Servers::new(|_, request| {
            let header = |wanted: &str| {
                request
                    .headers
                    .iter()
                    .find(|(name, _)| name.eq_ignore_ascii_case(wanted))
                    .map(|(_, value)| value.clone())
                    .unwrap_or_default()
            };
            let json_first = header("accept").split(',').next().unwrap_or_default().contains("json");
            if header("authorization") != format!("Bearer {GOOD}") {
                return if json_first {
                    reply(401, Some("application/json"), b"{\"message\":\"Unauthenticated.\"}")
                } else {
                    redirect(302, "/login")
                };
            }
            document(json!({ "path": path_of(request) }))
        })
    };
    let commands = format!(
        "curl 'http://api.example.test/api/users' -H 'accept: */*' -H 'authorization: Bearer {GOOD}' --compressed\ncurl 'http://api.example.test/api/users/1' -H 'accept: */*' -H 'authorization: Bearer {GOOD}' --compressed\ncurl 'http://api.example.test/api/settings' -H 'accept: */*' -H 'authorization: Bearer {GOOD}' --compressed\n"
    );
    let with_tokens = |baseline: &str, candidate: &str| {
        let raw = format!(
            "version: 1\nenvironments:\n  baseline: {{ url: \"http://baseline.test\", auth: {{ bearer: \"{baseline}\" }} }}\n  candidate: {{ url: \"http://candidate.test\", auth: {{ bearer: \"{candidate}\" }} }}\nidentity: {{ discover: 0 }}\n"
        );
        Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap()
    };

    let report = execute(&with_tokens(GOOD, WRONG), &curl(&commands), &application()).await;
    let v = as_json(&report);
    assert_eq!(v["credentials"]["baseline"], "accepted", "{}", v["credentials"]);
    assert_eq!(v["credentials"]["candidate"], "rejected", "{}", v["credentials"]);
    assert!(!v["preflight"].is_null(), "the run is stopped by the credential check");
    assert_eq!(
        (report.policy.exit_code, report.policy.verdict),
        (exit::ENVIRONMENT, Verdict::Fail),
        "{:?}",
        report.policy
    );
    assert!(
        report
            .policy
            .violations
            .iter()
            .any(|v| v.contains("the candidate environment rejects the credentials")),
        "{:?}",
        report.policy.violations
    );
    assert_eq!(report.summary.changed, 0, "no scenario was run, so none is called a change");

    let report = execute(&with_tokens(GOOD, GOOD), &curl(&commands), &application()).await;
    let v = as_json(&report);
    assert_eq!(v["credentials"]["baseline"], "accepted", "{}", v["credentials"]);
    assert_eq!(v["credentials"]["candidate"], "accepted", "{}", v["credentials"]);
    assert!(v["preflight"].is_null());
    assert_eq!(unchanged_on_success(&report), 3, "{:?}", verdicts(&report));
    assert_eq!(report.policy.exit_code, exit::PASS);
}

/// F16, principle D — `expect` names the status a step is meant to answer with, and nothing
/// about its content. A sign-in page with the status its author named is still a page; an
/// empty body where the recording saw JSON is still empty. None is a success, no such
/// scenario counts as declared, and a run of nothing else exits 4. What does name a page as
/// the answer still does: the request's own `Accept` header, or a recording that saw one.
#[tokio::test]
async fn a_status_named_with_expect_says_nothing_about_the_content() {
    let pages = || Servers::both(|_| page());
    let not_reached: Vec<(&str, Vec<Scenario>, Arc<Servers>)> = vec![
        (
            "a workflow as the documentation writes it",
            workflow("name: Read the things\nsteps:\n  - request: GET /api/things\n    expect: { status: 200 }\n  - request: GET /api/things/1\n    expect: { status: 200 }\n"),
            pages(),
        ),
        (
            "a request that names two statuses",
            parse_requests(
                "requests:\n  - { name: Things, path: /api/things, expect: { status: [200, 201] } }\n",
                Path::new("r.yaml"),
                "r.yaml",
            )
            .unwrap(),
            pages(),
        ),
        (
            "an empty answer where the recording saw JSON",
            parse_requests(
                "requests:\n  - { name: Things, path: /api/things, expect: { status: 200 }, recorded: { status: 200, type: application/json } }\n",
                Path::new("r.yaml"),
                "r.yaml",
            )
            .unwrap(),
            Servers::both(|_| reply(200, Some("application/json"), b"")),
        ),
    ];
    for (case, scenarios, servers) in not_reached {
        let report = execute(&config(""), &scenarios, &servers).await;
        assert_eq!(verdicts(&report)[0].1, "inconclusive:not_the_operation", "{case}");
        assert_eq!(unchanged_on_success(&report), 0, "{case}");
        let v = as_json(&report);
        assert!(v["summary"].get("declared").is_none(), "{case}: {}", v["summary"]);
        assert_eq!(
            (report.policy.exit_code, report.policy.verdict),
            (exit::INCONCLUSIVE, Verdict::Fail),
            "{case}"
        );
        assert_eq!(headline(&report), "Nothing was compared", "{case}");
    }
    // The way out is said where the page is reported.
    let report = execute(
        &config(""),
        &workflow("name: Read\nsteps:\n  - request: GET /api/things\n    expect: { status: 200 }\n"),
        &pages(),
    )
    .await;
    let said = report.scenarios[0].reason.clone().unwrap_or_default();
    assert!(
        said.contains("a web page (200, `text/html`)")
            && said.contains("headers: { Accept: text/html }")
            && said.contains("The step's `expect` names the status, which is what was answered; it says nothing about the content."),
        "{said}"
    );

    // A page that something names is the answer, with or without a named status.
    let named: Vec<Vec<Scenario>> = vec![
        parse_requests(
            "requests:\n  - { name: Report, path: /report, headers: { Accept: text/html }, expect: { status: 200 } }\n",
            Path::new("r.yaml"),
            "r.yaml",
        )
        .unwrap(),
        parse_requests(
            "requests:\n  - { name: Report, path: /report, expect: { status: 200 }, recorded: { status: 200, type: text/html } }\n",
            Path::new("r.yaml"),
            "r.yaml",
        )
        .unwrap(),
    ];
    for scenarios in named {
        let report = execute(&config(""), &scenarios, &pages()).await;
        assert_eq!(verdicts(&report)[0].1, "unchanged:success");
        assert_eq!(as_json(&report)["summary"]["declared"], 1);
        assert_eq!(report.policy.exit_code, exit::PASS);
    }

    // A page step with a named status stops nothing: the steps after it run, and a fault in
    // them is a change.
    let faulty = Servers::new(|side, request| match path_of(request).as_str() {
        "/login" => page(),
        _ => document(json!({"balance": if side == Side::Baseline { 10 } else { 11 }})),
    });
    let scenarios =
        workflow("name: Sign in, then read\nsteps:\n  - request: GET /login\n    expect: { status: 200 }\n  - request: GET /api/account\n");
    let report = execute(&config("execution: { nondeterminism_check: off }\n"), &scenarios, &faulty).await;
    assert_eq!(report.scenarios[0].outcome, Outcome::Changed);
    assert_eq!(report.scenarios[0].steps[1].differences[0].path, "$.balance");
}

/// F16, H2 — a real baseline against a candidate that answers every request with a web page,
/// for requests written the way the documentation teaches: the status named, and (the worst
/// case) the body left out of the comparison. The two answers then compare equal, and the
/// candidate's is still a page: it is not unchanged on a success, and the report says which
/// environment answered with what.
#[tokio::test]
async fn a_named_status_does_not_make_a_stand_ins_page_a_success() {
    let scenarios = parse_requests(
        "requests:\n  - { name: \"stats, status named, body ignored\", path: /admin/stats, expect: { status: 200 }, compare: { body: ignore } }\n  - { name: \"stats, body ignored\", path: /admin/stats, compare: { body: ignore } }\n  - { name: \"health, status named\", path: /health, expect: { status: 200 } }\n  - { name: health, path: /health }\n",
        Path::new("r.yaml"),
        "r.yaml",
    )
    .unwrap();
    let servers = Servers::new(|side, request| {
        if side == Side::Candidate {
            return reply(
                200,
                Some("text/html; charset=utf-8"),
                b"<!doctype html><title>App</title><div id=\"app\"></div>",
            );
        }
        match path_of(request).as_str() {
            "/admin/stats" => document(json!({"orders": 12, "customers": 3})),
            _ => document(json!({"status": "ok"})),
        }
    });
    let report = execute(&config(""), &scenarios, &servers).await;
    assert_eq!(unchanged_on_success(&report), 0, "{:?}", verdicts(&report));
    assert_ne!(report.policy.exit_code, exit::PASS);
    let ignored = as_json(&report)["scenarios"][0].clone();
    assert_eq!(ignored["outcome"], "inconclusive", "{ignored}");
    let said = ignored["reason"].as_str().unwrap_or_default();
    assert!(
        said.contains("by the candidate with a web page (200, `text/html`)") && !said.contains("by both environments"),
        "{said}"
    );
    // The run says so too, and does not say that both environments answered with a page.
    let warnings = report.policy.warnings.join("\n");
    assert!(
        warnings.contains("2 of 4 scenarios compared equal although one environment's answer was a web page")
            && !warnings.contains("by both environments"),
        "{warnings}"
    );
}

/// H2, principle D — a step whose `compare` rules leave the body out compared the status and
/// nothing else. Two answers that compare equal that way are matched on a status alone, not
/// on a success: a candidate that answers every request with `200 {}` matches any of them,
/// and it does so whether or not the step names the status. Naming it with `expect` says that
/// the status is the behaviour under test: the report records that, and a run may pass on
/// it, as on any status its author declared. A header named for comparison is something
/// compared too.
#[tokio::test]
async fn a_body_left_out_of_the_comparison_is_matched_on_the_status_alone() {
    let scenarios = parse_requests(
        "requests:\n  - { name: \"stats, body ignored\", path: /admin/stats, compare: { body: ignore } }\n  - { name: \"stats, status named, body ignored\", path: /admin/stats, expect: { status: 200 }, compare: { body: ignore } }\n",
        Path::new("r.yaml"),
        "r.yaml",
    )
    .unwrap();
    // A real baseline, and a candidate that knows nothing.
    let stand_in = || {
        Servers::new(|side, _| {
            if side == Side::Candidate {
                reply(200, Some("application/json"), b"{}")
            } else {
                document(json!({"orders": 12, "customers": 3}))
            }
        })
    };
    let report = execute(&config(""), &scenarios, &stand_in()).await;
    let by: std::collections::HashMap<String, String> = verdicts(&report).into_iter().collect();
    assert_eq!(by["stats, body ignored"], "unchanged:status_only");
    assert_eq!(by["stats, status named, body ignored"], "unchanged:status_only");
    assert_eq!(unchanged_on_success(&report), 0, "the stand-in is never matched on a success");
    assert_eq!(
        as_json(&report)["summary"]["declared"],
        1,
        "what rests on its author's declaration is recorded as that"
    );
    let said = report.scenarios[0].reason.clone().unwrap_or_default();
    assert!(
        said.contains("leave the body out of the comparison") && said.contains("expect: { status: 200 }"),
        "{said}"
    );
    let said = report.scenarios[1].reason.clone().unwrap_or_default();
    assert!(
        said.contains("leave the body out of the comparison")
            && said.contains("The status is the one the step names")
            && !said.contains("name it on the step"),
        "{said}"
    );
    // The run warns about the one nobody declared, and only about that one.
    assert!(
        report
            .policy
            .warnings
            .iter()
            .any(|w| w.starts_with("1 scenario matched on a status alone")),
        "{:?}",
        report.policy.warnings
    );

    // On its own it is not a pass: nothing but a status was compared in the whole run.
    let report = execute(&config(""), &scenarios[..1], &stand_in()).await;
    assert_eq!(unchanged_on_success(&report), 0);
    assert_eq!(
        (report.policy.exit_code, report.policy.verdict),
        (exit::INCONCLUSIVE, Verdict::Fail)
    );
    assert_eq!(headline(&report), "Nothing was verified: 1 scenario matched on a status alone");
    assert!(
        report
            .policy
            .warnings
            .iter()
            .any(|w| w.contains("a body the step's `compare` rules leave out")),
        "{:?}",
        report.policy.warnings
    );
    // The step that names the status: the run passes on what its author declared, and the
    // match is still on the status alone. Nothing warns about a check its author asked for.
    let report = execute(&config(""), &scenarios[1..], &stand_in()).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:status_only");
    assert_eq!((report.policy.exit_code, report.policy.verdict), (exit::PASS, Verdict::Pass));
    assert!(
        !report.policy.warnings.iter().any(|w| w.contains("matched on a status alone")),
        "{:?}",
        report.policy.warnings
    );

    // The same between two working environments: what was compared is still only the status.
    let working = Servers::both(|_| document(json!({"orders": 12, "customers": 3})));
    let report = execute(&config(""), &scenarios[..1], &working).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:status_only");
    // A header named for comparison, carried by both answers, is something compared.
    let with_headers = config("comparison: { headers: [content-type] }\n");
    let report = execute(&with_headers, &scenarios, &working).await;
    for (name, verdict) in verdicts(&report) {
        assert_eq!(verdict, "unchanged:success", "{name}");
    }
    assert_eq!(report.policy.exit_code, exit::PASS);
    // And a body that is compared is, of course.
    let report = execute(&config(""), &requests(&["/admin/stats"]), &working).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:success");
}

/// F16 — two different pages where a recording saw JSON are a change, as they were. A
/// recording is one observation of one environment, not a statement about the operation:
/// answers that differ are reported as differing, and only answers that compared equal are
/// held against what the recording saw. A run with such changes fails as it did.
#[tokio::test]
async fn two_different_pages_where_a_recording_saw_json_are_a_change() {
    let different = || {
        Servers::new(|side, request| {
            if path_of(request) == "/api/ok" {
                return document(json!({"ok": true}));
            }
            reply(
                200,
                Some("text/html"),
                if side == Side::Baseline {
                    PAGE.as_bytes()
                } else {
                    OTHER_PAGE.as_bytes()
                },
            )
        })
    };
    let config = config("execution: { nondeterminism_check: off }\n");
    let report = execute(&config, &recording(&["/api/a", "/api/b"]), &different()).await;
    for (name, verdict) in verdicts(&report) {
        assert_eq!(verdict, "changed:-", "{name}");
    }
    assert_eq!(report.policy.exit_code, exit::CHANGES);
    assert_eq!(headline(&report), "Behaviour changed in 2 of 2 scenarios");

    // Beside a route that matches, the run still fails on them.
    let report = execute(&config, &recording(&["/api/ok", "/api/a", "/api/b"]), &different()).await;
    let by: std::collections::HashMap<String, String> = verdicts(&report).into_iter().collect();
    assert_eq!(by["GET /api/ok"], "unchanged:success");
    assert_eq!(by["GET /api/a"], "changed:-");
    assert_eq!(by["GET /api/b"], "changed:-");
    assert_eq!(report.policy.exit_code, exit::CHANGES);

    // The same page from both is still not what the recording saw.
    let report = execute(&config, &recording(&["/api/a", "/api/b"]), &Servers::both(|_| page())).await;
    for (name, verdict) in verdicts(&report) {
        assert_eq!(verdict, "inconclusive:not_the_operation", "{name}");
    }
}

/// F16 — two different pages, where nothing promises JSON, are a change: only answers that
/// compared equal are judged.
#[tokio::test]
async fn two_different_pages_without_a_promise_are_a_change() {
    let servers = Servers::new(|side, _| {
        reply(
            200,
            Some("text/html"),
            if side == Side::Baseline {
                PAGE.as_bytes()
            } else {
                OTHER_PAGE.as_bytes()
            },
        )
    });
    let config = config("execution: { nondeterminism_check: off }\n");
    let report = execute(&config, &requests(&["/report", "/invoice"]), &servers).await;
    for (name, verdict) in verdicts(&report) {
        assert_eq!(verdict, "changed:-", "{name}");
    }
    assert_eq!(report.policy.exit_code, exit::CHANGES);
}

/// F16 — a workflow's sign-in step that answers a page, and is not compared, stops nothing:
/// the steps after it run, and a fault in them is reported.
#[tokio::test]
async fn a_page_in_an_uncompared_step_does_not_stop_a_workflow() {
    let servers = Servers::new(|side, request| match path_of(request).as_str() {
        "/login" => page(),
        _ => document(json!({"balance": if side == Side::Baseline { 10 } else { 11 }})),
    });
    let scenarios =
        workflow("name: Sign in, then read\nsteps:\n  - request: GET /login\n    compare: false\n  - request: GET /api/account\n");
    let report = execute(&config("execution: { nondeterminism_check: off }\n"), &scenarios, &servers).await;
    assert_eq!(report.scenarios[0].outcome, Outcome::Changed);
    assert_eq!(report.scenarios[0].steps[1].differences[0].path, "$.balance");
    // And with nothing wrong, the scenario is a success: the page was never judged.
    let same = Servers::both(|path| {
        if path == "/login" {
            page()
        } else {
            document(json!({"balance": 10}))
        }
    });
    let report = execute(&config(""), &scenarios, &same).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:success");
}

/// F16 — JSON sent under an HTML type is JSON, and is compared as JSON.
#[tokio::test]
async fn json_sent_as_html_is_still_json() {
    let servers = Servers::both(|_| reply(200, Some("text/html"), b"{\"id\":1}"));
    let report = execute(&config(""), &requests(&["/api/users"]), &servers).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:success");
}

/// F16 — a page that differs on every request (a token in a form) has one outcome and one
/// reason code on every run: it varies.
#[tokio::test]
async fn a_page_that_varies_has_one_reason_code_on_every_run() {
    let mut seen = Vec::new();
    for _ in 0..3 {
        let counter = std::sync::atomic::AtomicUsize::new(0);
        let servers = Servers::new(move |_, _| {
            let token = counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            reply(
                200,
                Some("text/html"),
                format!("<!doctype html><input name=csrf value=\"{token}\">").as_bytes(),
            )
        });
        let report = execute(&config(""), &requests(&["/api/users"]), &servers).await;
        seen.push(verdicts(&report)[0].1.clone());
    }
    assert_eq!(seen, vec!["inconclusive:nondeterministic"; 3]);
}

/// F16 — what a recording saw in answer is kept at import as the kind of answer to expect:
/// the status and the media type, in a field of its own. It is not an `expect`, so the
/// request still takes part in the credential check, and nothing of the content is kept.
#[tokio::test]
async fn an_imported_request_keeps_the_kind_of_answer_the_recording_saw() {
    let text = json!({ "log": { "version": "1.2", "entries": [{
        "request": { "method": "GET", "url": "http://api.example.test/api/users", "headers": [] },
        "response": { "status": 200, "content": { "mimeType": "application/json; charset=utf-8", "text": "{\"secret-looking\":\"value-0123456789\"}" } }
    }] } })
    .to_string();
    let (imported, notes) = import::from_har(&text, None).unwrap();
    let yaml = import::write(imported, "session.har", notes).requests_yaml.unwrap();
    assert!(yaml.contains("recorded:\n    status: 200\n    type: application/json\n"), "{yaml}");
    assert!(!yaml.contains("expect") && !yaml.contains("value-0123456789"), "{yaml}");
    let scenarios = parse_requests(&yaml, Path::new("imported.yaml"), "imported.yaml").unwrap();
    assert!(
        scenarios[0].steps[0].expect_status.is_none(),
        "a recorded status is not a declared expectation"
    );

    // A recorded JSON answer is a promise of JSON: an empty answer from both is not it. The
    // same request with nothing recorded is matched on its status alone.
    let empty = Servers::both(|_| reply(200, Some("application/json"), b""));
    let report = execute(&config(""), &scenarios, &empty).await;
    assert_eq!(verdicts(&report)[0].1, "inconclusive:not_the_operation");
    let report = execute(&config(""), &requests(&["/api/users"]), &empty).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:status_only");
    // And when the API answers as recorded, it is a success.
    let report = execute(&config(""), &scenarios, &Servers::both(|_| document(json!({"id": 1})))).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:success");

    // With the check switched on, the imported request is one of the requests it asks.
    let mut checked = config("");
    checked.execution.preflight = true;
    let report = execute(&checked, &scenarios, &Servers::both(|_| document(json!({"id": 1})))).await;
    let probes = as_json(&report)["credentials"]["probes"].to_string();
    assert!(probes.contains("GET /api/users"), "{probes}");
}

// ───────────────────────────── F29: what "the description says JSON" means ─────────────────────────────

/// F29 — every way a description says an operation returns JSON is a promise of JSON: a JSON
/// media type with or without a schema or an example, under any success status it declares,
/// through a reference, a media range with the schema of an object, and Swagger 2 `produces`.
/// The same page from both in its place is not the operation; each is counted in the run's
/// warning, and a run of nothing else exits 4.
///
/// Two pages that differ are a difference between the two environments, and are reported as
/// one wherever they were before every declared response was read: in every form but the
/// one the engine already knew (a schema under the first success), where two pages were
/// never compared and still are not.
#[tokio::test]
async fn every_way_a_description_says_json_is_a_promise_of_json() {
    let config = config(VALID_ONLY);
    let mut scenarios = generated(
        "openapi: 3.0.3\ninfo: { title: t, version: '1' }\ncomponents:\n  responses:\n    Thing: { description: ok, content: { application/json: { schema: { type: object } } } }\npaths:\n  /no-schema: { get: { responses: { '200': { description: ok, content: { application/json: {} } } } } }\n  /example-only: { get: { responses: { '200': { description: ok, content: { application/json: { example: { id: 1 } } } } } } }\n  /examples-only: { get: { responses: { '200': { description: ok, content: { application/json: { examples: { one: { value: { id: 1 } } } } } } } } }\n  /vendor-json: { get: { responses: { '200': { description: ok, content: { application/vnd.api+json: {} } } } } }\n  /under-200-beside-201: { get: { responses: { '201': { description: created }, '200': { description: ok, content: { application/json: { schema: { type: object } } } } } } }\n  /under-202-beside-200: { get: { responses: { '200': { description: accepted }, '202': { description: ok, content: { application/json: { schema: { type: object } } } } } } }\n  /referenced: { get: { responses: { '200': { $ref: '#/components/responses/Thing' } } } }\n  /any-type-with-an-object: { get: { responses: { '200': { description: ok, content: { '*/*': { schema: { type: object, properties: { id: { type: integer } } } } } } } } }\n  /under-a-class: { get: { responses: { '2XX': { description: ok, content: { application/json: {} } } } } }\n",
        &config,
    );
    let swagger: Value = serde_json::from_str(
        r#"{"swagger":"2.0","info":{"title":"t","version":"1"},"paths":{"/produces-json":{"get":{"produces":["application/json"],"responses":{"200":{"description":"ok"}}}}}}"#,
    )
    .unwrap();
    let converted = import::swagger2_to_openapi3(swagger).unwrap();
    scenarios.extend(openapi::generate(&converted, "swagger.json", &config.generation, &openapi::Filter::default(), &[]).unwrap());
    assert_eq!(scenarios.len(), 10);

    // The same page from both: not the operation, in every form.
    let same = Servers::both(|path| match path {
        // The declared 200 of this operation has no content; JSON is what 202 returns.
        "/under-202-beside-200" => reply(202, Some("text/html"), PAGE.as_bytes()),
        _ => reply(200, Some("text/html"), PAGE.as_bytes()),
    });
    let report = execute(&config, &scenarios, &same).await;
    for (name, verdict) in verdicts(&report) {
        assert_eq!(verdict, "inconclusive:not_the_operation", "{name}");
    }
    assert_eq!(
        (report.policy.exit_code, report.policy.verdict),
        (exit::INCONCLUSIVE, Verdict::Fail)
    );
    assert_eq!(headline(&report), "Nothing was compared");
    assert!(
        report
            .policy
            .warnings
            .iter()
            .any(|w| w.contains("10 of 10 scenarios were answered with a web page") && !w.contains("not identical")),
        "{:?}",
        report.policy.warnings
    );

    // Two pages that differ. Where the description gives the schema of its first success,
    // they are not compared, as they never were, and the run says that they differ. In the
    // other forms they are compared and reported, as they always were.
    let different = Servers::new(|side, _| {
        reply(
            200,
            Some("text/html"),
            if side == Side::Baseline {
                PAGE.as_bytes()
            } else {
                OTHER_PAGE.as_bytes()
            },
        )
    });
    let report = execute(&config, &scenarios, &different).await;
    for (name, verdict) in verdicts(&report) {
        let expected = if name.starts_with("GET /referenced") {
            "inconclusive:not_the_operation"
        } else {
            "changed:-"
        };
        assert_eq!(verdict, expected, "{name}");
    }
    assert_eq!((report.policy.exit_code, report.policy.verdict), (exit::CHANGES, Verdict::Fail));
    assert_eq!(headline(&report), "Behaviour changed in 9 of 10 scenarios");
    let by: std::collections::HashMap<String, String> = report
        .scenarios
        .iter()
        .map(|scenario| (scenario.name.clone(), scenario.reason.clone().unwrap_or_default()))
        .collect();
    // That the two pages differ is not compared there, and is not kept quiet either.
    assert!(
        by["GET /referenced · valid request"].contains("The two pages are not identical"),
        "{}",
        by["GET /referenced · valid request"]
    );
    assert!(
        report
            .policy
            .warnings
            .iter()
            .any(|w| w.contains("1 of 10 scenarios were answered with a web page")
                && w.contains("in 1 of them the two pages are not identical")),
        "{:?}",
        report.policy.warnings
    );
}

/// F29 — what that means for a run in which something else matched. Two different pages
/// where a description says JSON are a difference between the two environments. They are
/// reported as changes, and the run fails on them, in every form of the promise in which the
/// engine compared them before this package (JSON without a schema, under a later success, a
/// media range with the schema of an object): a run that failed does not come to pass
/// because more of the description is read. Only where the description gives the schema of
/// its first success are two pages left uncompared, as they always were: inconclusive, with
/// the run saying that the two are not identical.
#[tokio::test]
async fn two_different_pages_are_a_change_wherever_they_were_one() {
    let description = "openapi: 3.0.3\ninfo: { title: t, version: '1' }\npaths:\n  /with-a-schema: { get: { responses: { '200': { description: ok, content: { application/json: { schema: { type: object } } } } } } }\n  /no-schema: { get: { responses: { '200': { description: ok, content: { application/json: {} } } } } }\n  /any-type-with-an-object: { get: { responses: { '200': { description: ok, content: { '*/*': { schema: { type: object } } } } } } }\n  /under-200-beside-201: { get: { responses: { '201': { description: created }, '200': { description: ok, content: { application/json: { schema: { type: object } } } } } } }\n  /ok: { get: { responses: { '200': { description: ok, content: { application/json: { schema: { type: object } } } } } } }\n";
    let servers = || {
        Servers::new(|side, request| match (path_of(request).as_str(), side) {
            ("/ok", _) => document(json!({"ok": true})),
            (_, Side::Baseline) => reply(200, Some("text/html"), PAGE.as_bytes()),
            _ => reply(200, Some("text/html"), OTHER_PAGE.as_bytes()),
        })
    };
    let default = config(VALID_ONLY);
    let scenarios = generated(description, &default);
    assert_eq!(scenarios.len(), 5);
    let report = execute(&default, &scenarios, &servers()).await;
    let by: std::collections::HashMap<String, String> = verdicts(&report).into_iter().collect();
    for path in ["/no-schema", "/any-type-with-an-object", "/under-200-beside-201"] {
        assert_eq!(by[&format!("GET {path} · valid request")], "changed:-", "{path}");
    }
    assert_eq!(by["GET /with-a-schema · valid request"], "inconclusive:not_the_operation");
    assert_eq!(by["GET /ok · valid request"], "unchanged:success");
    assert_eq!(report.summary.changed, 3);
    assert_eq!((report.policy.exit_code, report.policy.verdict), (exit::CHANGES, Verdict::Fail));
    assert_eq!(headline(&report), "Behaviour changed in 3 of 5 scenarios");
    assert!(
        report
            .policy
            .warnings
            .iter()
            .any(|w| w.contains("1 of 5 scenarios were answered with a web page")
                && w.contains("in 1 of them the two pages are not identical")),
        "{:?}",
        report.policy.warnings
    );

    // The one form in which two pages were never compared, on its own beside a match: the
    // run exits as a run with an inconclusive scenario does, as it did.
    let only: Vec<Scenario> = scenarios
        .iter()
        .filter(|scenario| scenario.name.contains("/with-a-schema") || scenario.name.contains("/ok"))
        .cloned()
        .collect();
    let report = execute(&default, &only, &servers()).await;
    assert_eq!((report.policy.exit_code, report.policy.verdict), (exit::PASS, Verdict::Pass));
    assert_eq!(headline(&report), "No behavioural changes; 1 inconclusive");
    let strict = config_with_policy("inconclusive: fail");
    let report = execute(&strict, &only, &servers()).await;
    assert_eq!(
        (report.policy.exit_code, report.policy.verdict),
        (exit::INCONCLUSIVE, Verdict::Fail)
    );
}

/// F29 — where the description names no JSON for the answer, nothing is promised. An
/// operation described without content, answered with the same page by both, is still not an
/// API answer. One described as content of any type (`*/*` with the schema of a string) or as
/// a page is answered as described, and stays a success. Two different pages are a change,
/// as before: a page that changed in the candidate is not lost.
#[tokio::test]
async fn where_no_json_is_named_only_equal_pages_are_held_against_the_operation() {
    let config = config(&format!("{VALID_ONLY}execution: {{ nondeterminism_check: off }}\n"));
    let scenarios = generated(
        "openapi: 3.0.3\ninfo: { title: t, version: '1' }\npaths:\n  /no-content: { get: { responses: { '200': { description: ok } } } }\n  /any-type: { get: { responses: { '200': { description: ok, content: { '*/*': { schema: { type: string } } } } } } }\n  /a-page: { get: { responses: { '200': { description: ok, content: { text/html: {} } } } } }\n",
        &config,
    );
    let same = Servers::both(|_| page());
    let report = execute(&config, &scenarios, &same).await;
    assert_eq!(
        verdicts(&report).into_iter().map(|(_, verdict)| verdict).collect::<Vec<_>>(),
        vec!["inconclusive:not_the_operation", "unchanged:success", "unchanged:success"]
    );
    let said = report.scenarios[0].reason.clone().unwrap_or_default();
    assert!(
        said.contains("which the description does not name among this operation's answers")
            && said.contains("the description should name `text/html`"),
        "the way out is said: {said}"
    );
    // Content that is not a page is what "any type" admits as well.
    let text = Servers::both(|_| reply(200, Some("text/plain"), b"pong"));
    let report = execute(&config, &scenarios[1..2], &text).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:success");

    let different = Servers::new(|side, _| {
        reply(
            200,
            Some("text/html"),
            if side == Side::Baseline {
                PAGE.as_bytes()
            } else {
                OTHER_PAGE.as_bytes()
            },
        )
    });
    let report = execute(&config, &scenarios, &different).await;
    for (name, verdict) in verdicts(&report) {
        assert_eq!(verdict, "changed:-", "{name}");
    }
}

/// F29 — a Swagger 2 response without a schema declares no content of its own: under
/// `produces` its content, if there is any, is JSON. An empty answer stays as described; a
/// page or stray text in its place is not the operation.
#[tokio::test]
async fn swagger_produces_is_a_promise_for_content_and_not_of_content() {
    let config = config(VALID_ONLY);
    let swagger: Value = serde_json::from_str(
        r#"{"swagger":"2.0","info":{"title":"t","version":"1"},"produces":["application/json"],"paths":{"/ping":{"post":{"responses":{"200":{"description":"ok"}}}},"/text":{"get":{"responses":{"200":{"description":"ok"}}}}}}"#,
    )
    .unwrap();
    let converted = import::swagger2_to_openapi3(swagger).unwrap();
    let scenarios = openapi::generate(&converted, "swagger.json", &config.generation, &openapi::Filter::default(), &[]).unwrap();
    let servers = Servers::both(|path| {
        if path == "/ping" {
            reply(200, None, b"")
        } else {
            reply(200, Some("text/plain"), b"maintenance")
        }
    });
    let report = execute(&config, &scenarios, &servers).await;
    let by: std::collections::HashMap<String, String> = verdicts(&report).into_iter().collect();
    assert_eq!(by["POST /ping · valid request"], "unchanged:success");
    assert_eq!(by["GET /text · valid request"], "inconclusive:not_the_operation");

    // What `produces` names is what is promised, schema or not: plain text where it names plain
    // text, bytes where the schema is a file. Neither is held to be a JSON document, and a web
    // page is still not what either describes.
    let swagger: Value = serde_json::from_str(
        r#"{"swagger":"2.0","info":{"title":"t","version":"1"},"produces":["application/json"],"paths":{
            "/ping":{"get":{"produces":["text/plain"],"responses":{"200":{"description":"ok","schema":{"type":"string"}}}}},
            "/export":{"get":{"responses":{"200":{"description":"ok","schema":{"type":"file"}}}}},
            "/export-page":{"get":{"responses":{"200":{"description":"ok","schema":{"type":"file"}}}}},
            "/thing":{"get":{"responses":{"200":{"description":"ok","schema":{"type":"object"}}}}}}}"#,
    )
    .unwrap();
    let converted = import::swagger2_to_openapi3(swagger).unwrap();
    let scenarios = openapi::generate(&converted, "swagger.json", &config.generation, &openapi::Filter::default(), &[]).unwrap();
    let servers = Servers::both(|path| match path {
        "/ping" => reply(200, Some("text/plain"), b"pong"),
        "/export" => reply(200, Some("application/zip"), &[0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe]),
        "/thing" => reply(200, Some("text/plain"), b"maintenance"),
        _ => page(),
    });
    let report = execute(&config, &scenarios, &servers).await;
    let by: std::collections::HashMap<String, String> = verdicts(&report).into_iter().collect();
    assert_eq!(by["GET /ping · valid request"], "unchanged:success");
    assert_eq!(by["GET /export · valid request"], "unchanged:success");
    assert_eq!(by["GET /export-page · valid request"], "inconclusive:not_the_operation");
    assert_eq!(by["GET /thing · valid request"], "inconclusive:not_the_operation");
}

/// F29 — a description is untrusted input. A response key that is not a status (a note, a
/// symbol, a word in any script) names no answer, and is read past without stopping the
/// program: what the description does declare is still what is known.
#[test]
fn a_response_key_that_is_no_status_is_read_past() {
    let config = config(VALID_ONLY);
    for key in ["✓", "éx", "默", "٢xx", "2xx", "2XX", "x-note", "20", "2000", "DEFAULT", ""] {
        let document = format!(
            "openapi: 3.0.3\ninfo: {{ title: t, version: '1' }}\npaths:\n  /things:\n    get:\n      responses:\n        '200': {{ description: ok, content: {{ application/json: {{ schema: {{ type: object }} }} }} }}\n        \"{key}\": {{ description: something else }}\n"
        );
        let scenarios = generated(&document, &config);
        assert_eq!(scenarios.len(), 1, "{key:?}");
        let promise = &scenarios[0].steps[0].promise;
        assert!(promise.for_status(200).is_some_and(|answer| answer.json), "{key:?}");
        // Only a class of statuses written as one is one.
        assert_eq!(
            promise.for_status(204).is_some(),
            key.eq_ignore_ascii_case("2xx"),
            "{key:?}: {promise:?}"
        );
    }
}

/// F15 — a byte order mark before a JSON document is not part of the document (RFC 8259
/// lets a reader ignore one). An API that sends it answers with JSON, for a description and
/// for a recording alike.
#[tokio::test]
async fn json_behind_a_byte_order_mark_is_json() {
    let config = config(VALID_ONLY);
    let sources: Vec<(&str, Vec<Scenario>)> = vec![
        ("description", described(&["/a", "/b"], JSON_200, &config)),
        ("recording", recording(&["/a", "/b"])),
    ];
    for (source, scenarios) in sources {
        let servers = Servers::both(|path| {
            reply(
                200,
                Some("application/json; charset=utf-8"),
                format!("\u{feff}{{\"path\":\"{path}\"}}").as_bytes(),
            )
        });
        let report = execute(&config, &scenarios, &servers).await;
        for (name, verdict) in verdicts(&report) {
            assert_eq!(verdict, "unchanged:success", "{source}: {name}");
        }
        assert_eq!(report.policy.exit_code, exit::PASS, "{source}");
    }
}

// ───────────────────────────── an error document under a success status ─────────────────────────────

/// A document that has every member the description requires of its failures and none it
/// requires of this success is the failure, whatever its status says: it is matched as an
/// error, never as a success. Without that evidence from the description nothing is concluded.
#[tokio::test]
async fn the_descriptions_error_document_under_a_success_status_is_not_a_success() {
    let config = config(VALID_ONLY);
    let shaped = "openapi: 3.0.3\ninfo: { title: t, version: '1' }\ncomponents:\n  schemas:\n    User: { type: object, required: [id, name], properties: { id: { type: integer }, name: { type: string } } }\n    Problem: { type: object, required: [code, message], properties: { code: { type: integer }, message: { type: string } } }\npaths:\n  /users/me:\n    get:\n      responses:\n        '200': { description: ok, content: { application/json: { schema: { $ref: '#/components/schemas/User' } } } }\n        default: { description: failed, content: { application/json: { schema: { $ref: '#/components/schemas/Problem' } } } }\n";
    let failing = Servers::both(|_| document(json!({"code": 401, "message": "session expired"})));
    let report = execute(&config, &generated(shaped, &config), &failing).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:unexpected_error");
    assert_eq!(report.policy.exit_code, exit::INCONCLUSIVE);
    // The success document is a success, with or without members the error also has.
    let working = Servers::both(|_| document(json!({"id": 1, "name": "Ada", "message": "hello"})));
    let report = execute(&config, &generated(shaped, &config), &working).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:success");
    // No required members in the description: the same answer is not second-guessed.
    let unshaped = Servers::both(|_| document(json!({"code": 401, "message": "session expired"})));
    let report = execute(&config, &described(&["/users/me"], JSON_200, &config), &unshaped).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:success");
}

// ───────────────────────────── F61, F87: what a run may call a pass ─────────────────────────────

/// F61 — a run of nothing but negative scenarios, or of edge cases nobody settled, matched on
/// the same 404 from two servers that do not serve the API at all. Equal errors never add up
/// to a pass, whether or not a valid request was in the selection.
#[tokio::test]
async fn a_run_of_only_negative_scenarios_does_not_pass_on_equal_errors() {
    let dead = || Servers::both(|_| reply(404, Some("text/html"), b"<html><body><h1>404 Not Found</h1><hr>nginx</body></html>"));
    let document = "openapi: 3.0.3\ninfo: { title: t, version: '1' }\npaths:\n  /users: { get: { parameters: [{ name: limit, in: query, schema: { type: integer, minimum: 1, maximum: 100 } }], responses: { '200': { description: ok, content: { application/json: { schema: { type: array, items: { type: object } } } } } } } }\n  /orders: { get: { parameters: [{ name: status, in: query, schema: { type: string, enum: [open, closed] } }], responses: { '200': { description: ok, content: { application/json: { schema: { type: array, items: { type: object } } } } } } } }\n";
    let negative = config("generation: { variations: [invalid_enum, invalid_type] }\n");
    let scenarios = generated(document, &negative);
    assert!(!scenarios.is_empty() && scenarios.iter().all(|s| s.expects == Expectation::ClientError));
    let report = execute(&negative, &scenarios, &dead()).await;
    assert_eq!(report.summary.unchanged, scenarios.len());
    assert_eq!(report.summary.matched.expected_error, scenarios.len());
    assert_eq!(
        (report.policy.exit_code, report.policy.verdict),
        (exit::INCONCLUSIVE, Verdict::Fail),
        "{:?}",
        report.policy
    );
    assert!(report
        .policy
        .violations
        .iter()
        .any(|v| v.contains("no scenario matched on a successful response")));
    assert_eq!(
        headline(&report),
        format!(
            "Nothing was verified: {} scenarios matched only on the errors they were built to provoke",
            scenarios.len()
        )
    );

    assert!(
        report
            .policy
            .warnings
            .iter()
            .any(|w| w.contains("both environments answered every request") && w.contains("404 Not Found") && w.contains("base_path")),
        "a wall of the same 404 from both says where to look: {:?}",
        report.policy.warnings
    );

    // Edge cases whose validity the description does not settle.
    let unsettled: Vec<Scenario> = generated(document, &config(""))
        .into_iter()
        .filter(|s| s.expects == Expectation::Any)
        .collect();
    assert!(!unsettled.is_empty());
    let report = execute(&config(""), &unsettled, &dead()).await;
    assert_eq!(report.summary.matched.unsettled_error, unsettled.len());
    assert_eq!(report.policy.exit_code, exit::INCONCLUSIVE);
    assert!(
        headline(&report).ends_with("matched only on errors for edge cases whose validity nothing settles"),
        "{}",
        headline(&report)
    );
}

/// F61 — an error the scenario's author named with `expect` is the behaviour under test: the
/// author said so, the report records it, and a run of such scenarios passes.
#[tokio::test]
async fn an_error_the_author_declared_is_what_lets_a_run_without_successes_pass() {
    let servers = Servers::both(|_| reply(401, Some("application/json"), b"{\"error\":\"unauthorized\"}"));
    let declared = parse_requests(
        "requests:\n  - { name: Users need credentials, path: /users, expect: { status: 401 } }\n  - { name: Orders need credentials, path: /orders, expect: { status: [401, 403] } }\n",
        Path::new("r.yaml"),
        "r.yaml",
    )
    .unwrap();
    let report = execute(&config(""), &declared, &servers).await;
    let v = as_json(&report);
    assert_eq!(
        v["summary"]["matched"],
        json!({"success": 0, "expected_error": 2, "unsettled_error": 0, "unexpected_error": 0})
    );
    assert_eq!(
        v["summary"]["declared"], 2,
        "the report says the match rests on the author's declaration"
    );
    assert_eq!(v["scenarios"][1]["steps"][0]["expected_status"], json!([401, 403]));
    assert_eq!(
        (report.policy.exit_code, report.policy.verdict),
        (exit::PASS, Verdict::Pass),
        "{:?}",
        report.policy
    );
    assert_eq!(headline(&report), "No behavioural changes across 2 scenarios");
}

/// The verdict of a run is decided from what became of its scenarios, and from nothing else.
/// A suite of requests that expect "not found", against two copies of one API: whatever the
/// error document holds, every scenario matches on the error its step names, and the run
/// ends the same. A document that is the same for every request, one that repeats the
/// address, one that names which of two instances answered (a member the project tells the
/// comparison to ignore), one that carries a number of its own in a header: none of it is
/// behaviour, and none of it moves the exit code. Where the instances take turns, which
/// request meets which instance depends on the order the requests happen to arrive in, so a
/// verdict read from those bytes differs between two runs of the same project.
#[tokio::test]
async fn the_verdict_of_a_run_of_declared_errors_does_not_depend_on_what_the_error_documents_hold() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let suite = written_requests(&[
        "{ name: no such user, path: /users/999, expect: { status: 404 } }",
        "{ name: no such order, path: /orders/999, expect: { status: 404 } }",
        "{ name: no such product, path: /products/999, expect: { status: 404 } }",
    ]);
    let not_found = |body: Value| reply(404, Some("application/json"), body.to_string().as_bytes());
    let turns = Arc::new(AtomicUsize::new(0));
    let numbered = Arc::new(AtomicUsize::new(0));
    let shapes: Vec<(&str, Arc<Servers>)> = vec![
        (
            "one document for every request",
            Servers::both(move |_| not_found(json!({"error": "not found"}))),
        ),
        (
            "a document that repeats the address",
            Servers::both(move |path| not_found(json!({"error": "not found", "path": path}))),
        ),
        ("no document at all", Servers::both(|_| reply(404, None, b""))),
        (
            // Each environment is met by one instance throughout: one response per environment.
            "the instance that answered is named, and each environment met one instance",
            Servers::new(move |side, _| {
                not_found(json!({"error": "not found", "node": if side == Side::Baseline { "api-1" } else { "api-2" }}))
            }),
        ),
        (
            // The instances take turns over the requests as they arrive.
            "the instance that answered is named, and the instances took turns",
            Servers::new(move |_, _| {
                let turn = turns.fetch_add(1, Ordering::SeqCst);
                not_found(json!({"error": "not found", "node": format!("api-{}", turn % 2 + 1)}))
            }),
        ),
        (
            // The first three requests meet one instance and the rest the other.
            "the instance that answered is named, and changed half way",
            {
                let seen = Arc::new(AtomicUsize::new(0));
                Servers::new(move |_, _| {
                    let turn = seen.fetch_add(1, Ordering::SeqCst);
                    not_found(json!({"error": "not found", "node": format!("api-{}", turn / 3 % 2 + 1)}))
                })
            },
        ),
        (
            "a number of its own for every answer, in a header",
            Servers::new(move |_, _| {
                let mut answer = not_found(json!({"error": "not found"}));
                answer
                    .headers
                    .push(("x-request-id".to_string(), format!("r-{}", numbered.fetch_add(1, Ordering::SeqCst))));
                answer
            }),
        ),
    ];
    let rules = "comparison:\n  ignore: [$.node]\n";
    for policy in ["", "policy: { inconclusive: fail, unexpected_errors: fail }\n"] {
        let mut ends = Vec::new();
        for (shape, servers) in &shapes {
            let report = execute(&config(&format!("{rules}{policy}")), &suite, servers).await;
            assert!(
                verdicts(&report).iter().all(|(_, verdict)| verdict == "unchanged:expected_error"),
                "{shape}: {:?}",
                verdicts(&report)
            );
            let v = as_json(&report);
            assert_eq!(v["summary"]["declared"], 3, "{shape}");
            ends.push((
                *shape,
                report.policy.exit_code,
                report.policy.verdict,
                headline(&report),
                report.policy.violations.clone(),
            ));
        }
        for (shape, code, verdict, first_line, violations) in &ends {
            assert_eq!(
                (*code, *verdict, first_line.as_str(), violations.len()),
                (exit::PASS, Verdict::Pass, "No behavioural changes across 3 scenarios", 0),
                "{shape} under `{policy}`: {violations:?}"
            );
        }
    }
}

/// The defect this rule was repaired for — two environments that serve nothing, and one
/// request that expects the error they give. The engine before this package failed such a
/// run (no success and an unexpected error is never a pass); a status that one scenario's
/// author named must not let it pass, however many other scenarios matched only on an error
/// nobody declared. Under every policy.
#[tokio::test]
async fn a_declared_error_does_not_rescue_a_run_in_which_requests_meant_to_work_failed_alike() {
    let dead: Vec<(&str, Reply, u16)> = vec![
        (
            "one \"not found\" document",
            reply(404, Some("application/json"), b"{\"error\":\"not found\"}"),
            404,
        ),
        (
            "a server's own \"not found\" page",
            reply(
                404,
                Some("text/html"),
                b"<html><body><center><h1>404 Not Found</h1></center><hr><center>nginx</center></body></html>",
            ),
            404,
        ),
        ("a server error", reply(500, Some("text/plain"), b"Internal Server Error"), 500),
    ];
    for (shape, answer, status) in dead {
        let mut lines: Vec<String> = (1..=5).map(|n| format!("{{ name: read {n}, path: /things/{n} }}")).collect();
        lines.push(format!(
            "{{ name: no such thing, path: /things/999999, expect: {{ status: {status} }} }}"
        ));
        let lines: Vec<&str> = lines.iter().map(String::as_str).collect();
        let scenarios = written_requests(&lines);
        for policy in [
            "",
            "policy: { inconclusive: ignore }\n",
            "policy: { unexpected_changes: ignore, environment_errors: ignore, inconclusive: ignore, unexpected_errors: ignore }\n",
        ] {
            let answer = answer.clone();
            let servers = Servers::both(move |_| answer.clone());
            let report = execute(&config(policy), &scenarios, &servers).await;
            let v = as_json(&report);
            assert_eq!(v["summary"]["matched"]["unexpected_error"], 5, "{shape}");
            assert_eq!(v["summary"]["matched"]["expected_error"], 1, "{shape}");
            assert_eq!(v["summary"]["declared"], 1, "{shape}");
            assert_eq!(
                (report.policy.exit_code, report.policy.verdict),
                (exit::INCONCLUSIVE, Verdict::Fail),
                "{shape} under `{policy}`: {:?}",
                report.policy
            );
            assert_eq!(
                headline(&report),
                "Nothing was verified: 5 scenarios matched only on error responses",
                "{shape}"
            );
            assert!(
                report.policy.violations.iter().any(|said| said
                    .contains("no scenario matched on a successful response; nothing about working behaviour was verified")
                    && said.contains("1 scenario matched on a status its step names (`expect`)")
                    && said.contains("5 requests that were meant to work got the same error or redirect from both environments")),
                "{shape}: {:?}",
                report.policy.violations
            );
            // Where to look is said in this case too, when the errors are "not found".
            assert_eq!(
                report.policy.warnings.iter().any(|said| said
                    .contains("both environments answered every request (6 requests to 6 different addresses)")
                    && said.contains("the requests are probably not reaching the API")),
                status == 404,
                "{shape}: {:?}",
                report.policy.warnings
            );
        }
    }

    // A redirect that nothing names, from both, is not exercised either (F14), and a declared
    // error beside it does not make the run a pass.
    let scenarios = written_requests(&[
        "{ name: orders, path: /orders }",
        "{ name: no such thing, path: /things/999999, expect: { status: 404 } }",
    ]);
    let servers = Servers::both(|path| match path {
        "/orders" => redirect(302, "/login"),
        _ => reply(404, Some("application/json"), b"{\"error\":\"not found\"}"),
    });
    let report = execute(&config(""), &scenarios, &servers).await;
    assert_eq!(
        (report.policy.exit_code, report.policy.verdict),
        (exit::INCONCLUSIVE, Verdict::Fail),
        "{:?}",
        report.policy
    );
    assert_eq!(headline(&report), "Nothing was verified: 1 scenario matched only on a redirect");

    // Beside one success the run passes, as it did, and says what was not exercised.
    let scenarios = written_requests(&[
        "{ name: health, path: /health }",
        "{ name: read, path: /things/1 }",
        "{ name: no such thing, path: /things/999999, expect: { status: 404 } }",
    ]);
    let servers = Servers::both(|path| match path {
        "/health" => document(json!({"status": "ok"})),
        _ => reply(404, Some("application/json"), b"{\"error\":\"not found\"}"),
    });
    let report = execute(&config(""), &scenarios, &servers).await;
    assert_eq!((report.policy.exit_code, report.policy.verdict), (exit::PASS, Verdict::Pass));
    assert_eq!(
        headline(&report),
        "No behavioural changes across 3 scenarios; 1 matched only on an unexpected error"
    );
}

/// The same defect where the status that is named is not an error. A redirect, an answer
/// without content and "not modified" are a success only because the step's `expect` names
/// the status: what matched is what its author declared, as with an error a step expects, and
/// not the substance of any operation. Such a match lets a run of nothing else pass, as an
/// expected error does; it does not rescue a run in which requests that were meant to work
/// got the same error or the same redirect from both environments (F14 for the redirect, F59
/// for the status with nothing behind it). Under every policy.
#[tokio::test]
async fn a_status_that_is_named_does_not_rescue_a_run_in_which_requests_meant_to_work_were_not_exercised() {
    let policies = [
        "",
        "policy: { inconclusive: ignore }\n",
        "policy: { unexpected_changes: ignore, environment_errors: ignore, inconclusive: ignore, unexpected_errors: ignore }\n",
    ];
    // Two environments that redirect everything to a sign-in page; one request names the redirect.
    let wall = written_requests(&[
        "{ name: read 1, path: /things/1 }",
        "{ name: read 2, path: /things/2 }",
        "{ name: read 3, path: /things/3 }",
        "{ name: account, path: /account, expect: { status: 302 } }",
    ]);
    for policy in policies {
        let servers = Servers::both(|_| redirect(302, "/login"));
        let report = execute(&config(policy), &wall, &servers).await;
        let v = as_json(&report);
        let by: std::collections::HashMap<String, String> = verdicts(&report).into_iter().collect();
        assert_eq!(by["read 1"], "unchanged:redirect");
        // The scenario is what it was: unchanged on the answer its step names. It says what
        // that rests on.
        assert_eq!(by["account"], "unchanged:success");
        assert_eq!(v["scenarios"][3]["on_named_status"], true);
        assert!(v["scenarios"][0].get("on_named_status").is_none());
        assert_eq!(v["summary"]["matched"]["success"], 1);
        assert_eq!(v["summary"]["success_on_named_status"], 1);
        assert_eq!(v["summary"]["declared"], 1);
        assert_eq!(
            (report.policy.exit_code, report.policy.verdict),
            (exit::INCONCLUSIVE, Verdict::Fail),
            "under `{policy}`: {:?}",
            report.policy
        );
        assert_eq!(headline(&report), "Nothing was verified: 3 scenarios matched only on a redirect");
        assert!(
            report.policy.violations.iter().any(|said| said
                .contains("no scenario matched on a successful response; nothing about working behaviour was verified")
                && said.contains("1 scenario matched on a status its step names (`expect`)")
                && said.contains("3 requests that were meant to work got the same error or redirect from both environments")),
            "{:?}",
            report.policy.violations
        );
        // What the summary says of the unchanged scenarios does not call the named redirect
        // "a successful response" beside a violation that says there was none.
        assert_eq!(
            parity_engine::render::matched_breakdown(&report).unwrap(),
            "0 on a successful response · 1 on a status the step names (a redirect or an answer without content, `expect`) · 3 on a redirect nothing declares (not exercised)"
        );
    }

    // Two working copies. Each status is named by one request and is what both answer; beside
    // it one read fails alike in both, and nothing else of the run succeeds.
    let api = |path: &str| match path {
        "/go" => redirect(302, "/things/1"),
        "/ping" => reply(200, None, b""),
        "/done" => reply(204, None, b""),
        "/cached" => reply(304, None, b""),
        "/health" => document(json!({"status": "ok"})),
        _ => reply(404, Some("application/json"), b"{\"error\":\"not found\"}"),
    };
    for (path, status) in [("/go", 302), ("/ping", 200), ("/done", 204), ("/cached", 304)] {
        let named = format!("{{ name: named, path: {path}, expect: {{ status: {status} }} }}");
        let alone = written_requests(&[&named]);
        let beside_a_failure = written_requests(&[&named, "{ name: gone, path: /things/999 }"]);
        let beside_an_expected_error = written_requests(&[&named, "{ name: gone, path: /things/999, expect: { status: 404 } }"]);
        let beside_a_success = written_requests(&[&named, "{ name: gone, path: /things/999 }", "{ name: health, path: /health }"]);
        for policy in policies {
            // On its own it is what its author said to expect, and the run passes on it.
            let report = execute(&config(policy), &alone, &Servers::both(api)).await;
            let v = as_json(&report);
            assert_eq!(verdicts(&report)[0].1, "unchanged:success", "{path}");
            assert_eq!(v["scenarios"][0]["on_named_status"], true, "{path}");
            assert_eq!(v["summary"]["declared"], 1, "{path}");
            assert_eq!(
                (report.policy.exit_code, report.policy.verdict),
                (exit::PASS, Verdict::Pass),
                "{path} alone under `{policy}`: {:?}",
                report.policy
            );
            assert_eq!(headline(&report), "No behavioural changes across 1 scenario", "{path}");

            // Beside a request that was meant to work and failed alike in both: never a pass.
            let report = execute(&config(policy), &beside_a_failure, &Servers::both(api)).await;
            assert_eq!(as_json(&report)["summary"]["matched"]["unexpected_error"], 1, "{path}");
            assert_eq!(
                (report.policy.exit_code, report.policy.verdict),
                (exit::INCONCLUSIVE, Verdict::Fail),
                "{path} beside a failure under `{policy}`: {:?}",
                report.policy
            );
            assert_eq!(
                headline(&report),
                "Nothing was verified: 1 scenario matched only on error responses",
                "{path}"
            );

            // Beside an error another step expects: two declared statuses, and a pass.
            let report = execute(&config(policy), &beside_an_expected_error, &Servers::both(api)).await;
            assert_eq!(as_json(&report)["summary"]["declared"], 2, "{path}");
            assert_eq!(report.policy.exit_code, exit::PASS, "{path}: {:?}", report.policy);
        }
        // Beside a substantive success the run passes, as it did, and says what was not exercised.
        let report = execute(&config(""), &beside_a_success, &Servers::both(api)).await;
        assert_eq!(
            (report.policy.exit_code, report.policy.verdict),
            (exit::PASS, Verdict::Pass),
            "{path}"
        );
        assert_eq!(
            headline(&report),
            "No behavioural changes across 3 scenarios; 1 matched only on an unexpected error",
            "{path}"
        );
    }

    // A status that is named where the answer is the operation's document is a substantive
    // success, as it was: the name is not what makes it one. Beside a failure the run passes
    // with a warning, as a run with a success does.
    let scenarios = written_requests(&[
        "{ name: health, path: /health, expect: { status: 200 } }",
        "{ name: gone, path: /things/999 }",
    ]);
    let report = execute(&config(""), &scenarios, &Servers::both(api)).await;
    let v = as_json(&report);
    assert!(v["scenarios"][0].get("on_named_status").is_none(), "{}", v["scenarios"][0]);
    assert!(v["summary"].get("success_on_named_status").is_none(), "{}", v["summary"]);
    assert_eq!((report.policy.exit_code, report.policy.verdict), (exit::PASS, Verdict::Pass));

    // So is a redirect that the description names for the operation: its source promises it.
    let default = config(VALID_ONLY);
    let described_redirect = generated(
        "openapi: 3.0.3\ninfo: { title: t, version: '1' }\npaths:\n  /go: { get: { responses: { '302': { description: moved } } } }\n  /things/999: { get: { responses: { '200': { description: ok, content: { application/json: { schema: { type: object } } } } } } }\n",
        &default,
    );
    let report = execute(&default, &described_redirect, &Servers::both(api)).await;
    let v = as_json(&report);
    let by: std::collections::HashMap<String, String> = verdicts(&report).into_iter().collect();
    assert_eq!(by["GET /go · valid request"], "unchanged:success");
    assert_eq!(by["GET /things/999 · valid request"], "unchanged:unexpected_error");
    assert!(v["summary"].get("success_on_named_status").is_none(), "{}", v["summary"]);
    assert_eq!((report.policy.exit_code, report.policy.verdict), (exit::PASS, Verdict::Pass));
}

/// A scenario matched on a status its author named when one of its compared steps did, and
/// the others are no failure: a "not found" that is expected, or a redirect that is, beside
/// a `HEAD` request that names nothing. The run passes on it, as it did before a `HEAD`
/// answer stopped being a success of its own (F59), and is not said to hold "errors built to
/// provoke".
#[tokio::test]
async fn a_scenario_matches_on_what_its_author_named_when_one_of_its_steps_did() {
    let api = |path: &str| match path {
        "/go" => redirect(302, "/things/1"),
        "/health" => document(json!({"status": "ok"})),
        _ => reply(404, Some("application/json"), b"{\"error\":\"not found\"}"),
    };
    for (first, matched, by_name) in [
        ("GET /things/999\n    expect: { status: 404 }", "unchanged:expected_error", false),
        ("GET /go\n    expect: { status: 302 }", "unchanged:success", true),
    ] {
        let scenarios = workflow(&format!(
            "name: named, then a look\nsteps:\n  - request: {first}\n  - request: HEAD /health\n"
        ));
        let report = execute(&config(""), &scenarios, &Servers::both(api)).await;
        let v = as_json(&report);
        assert_eq!(verdicts(&report)[0].1, matched, "{first}");
        assert_eq!(v["scenarios"][0]["on_named_status"].as_bool().unwrap_or(false), by_name, "{first}");
        assert_eq!(v["summary"]["declared"], 1, "{first}: {}", v["summary"]);
        assert_eq!(
            (report.policy.exit_code, report.policy.verdict),
            (exit::PASS, Verdict::Pass),
            "{first}: {:?}",
            report.policy
        );
        assert_eq!(headline(&report), "No behavioural changes across 1 scenario", "{first}");
    }
    // Where a step of the same scenario that was meant to work fails alike in both, the
    // scenario is an unexpected error, and what its other step names changes nothing.
    let scenarios = workflow(
        "name: named, then a failure\nsteps:\n  - request: GET /things/999\n    expect: { status: 404 }\n  - request: GET /orders/1\n",
    );
    let report = execute(&config(""), &scenarios, &Servers::both(api)).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:unexpected_error");
    assert!(as_json(&report)["summary"].get("declared").is_none());
    assert_eq!(report.policy.exit_code, exit::INCONCLUSIVE);
}

/// The guard the engine had before this package, at the seam with what the package added: a
/// scenario in which a request that was meant to work got the same undeclared error from both
/// environments is counted as that, whatever another of its steps was answered with. Found
/// "not the operation" for a page in another step, it left the count of equal errors, and a
/// run in which nothing succeeded passed beside one expected error.
#[tokio::test]
async fn a_scenario_in_which_a_request_failed_alike_is_counted_as_that_whatever_its_other_steps_were_answered_with() {
    let mixed = |path: &str| match path {
        "/app" => page(),
        _ => reply(404, Some("application/json"), b"{\"error\":\"not found\"}"),
    };
    let expected = written_requests(&["{ name: nothing here, path: /nothing/here, expect: { status: 404 } }"]);
    for steps in [
        "  - request: GET /app\n  - request: GET /things/1\n",
        "  - request: GET /things/1\n  - request: GET /app\n",
        "  - request: GET /app\n  - request: GET /things/1\n  - request: GET /app\n",
    ] {
        let mut scenarios = workflow(&format!("name: a page and a failure\nsteps:\n{steps}"));
        scenarios.extend(expected.clone());
        for policy in [
            "",
            "policy: { inconclusive: ignore }\n",
            "policy: { unexpected_changes: ignore, environment_errors: ignore, inconclusive: ignore, unexpected_errors: ignore }\n",
        ] {
            let report = execute(&config(policy), &scenarios, &Servers::both(mixed)).await;
            let by: std::collections::HashMap<String, String> = verdicts(&report).into_iter().collect();
            assert_eq!(by["a page and a failure"], "unchanged:unexpected_error", "{steps}");
            assert_eq!(by["nothing here"], "unchanged:expected_error", "{steps}");
            assert_eq!(
                (report.policy.exit_code, report.policy.verdict),
                (exit::INCONCLUSIVE, Verdict::Fail),
                "{steps} under `{policy}`: {:?}",
                report.policy
            );
            assert_eq!(
                headline(&report),
                "Nothing was verified: 1 scenario matched only on error responses",
                "{steps}"
            );
        }
    }
    // Without the failure the scenario is what it was: a page in place of an answer.
    let mut scenarios = workflow("name: a page\nsteps:\n  - request: GET /app\n  - request: GET /app\n");
    scenarios.extend(expected.clone());
    let report = execute(&config(""), &scenarios, &Servers::both(mixed)).await;
    assert_eq!(verdicts(&report)[0].1, "inconclusive:not_the_operation");

    // A scenario generated from a description: an update that both environments answer with
    // the same page, then the read of what was updated, which fails alike in both. Where the
    // description names JSON for the update without the schema of a document, the scenario
    // went on to the read before this package, and goes on to it now: the failure is seen and
    // counted. Where it gives that schema, the scenario stopped at the page, and still does.
    let thing = "{ type: object, required: [id], properties: { id: { type: integer }, name: { type: string } } }";
    let description = |update: &str| {
        format!(
            "openapi: 3.0.3\ninfo: {{ title: t, version: '1' }}\npaths:\n  /things:\n    post:\n      requestBody: {{ required: true, content: {{ application/json: {{ schema: {{ type: object, required: [name], properties: {{ name: {{ type: string }} }} }} }} }} }}\n      responses: {{ '201': {{ description: made, content: {{ application/json: {{ schema: {thing} }} }} }} }}\n  /things/{{id}}:\n    parameters: [{{ name: id, in: path, required: true, schema: {{ type: integer }} }}]\n    get:\n      responses: {{ '200': {{ description: ok, content: {{ application/json: {{ schema: {thing} }} }} }} }}\n    put:\n      requestBody: {{ required: true, content: {{ application/json: {{ schema: {{ type: object, required: [name], properties: {{ name: {{ type: string }} }} }} }} }} }}\n      responses: {{ '200': {{ description: ok, content: {{ application/json: {update} }} }} }}\n    delete:\n      responses: {{ '204': {{ description: gone }} }}\n"
        )
    };
    let servers = || {
        Servers::new(|_, request| match (request.method.as_str(), path_of(request).as_str()) {
            ("POST", "/things") => reply(201, Some("application/json"), b"{\"id\":7,\"name\":\"made\"}"),
            ("PUT", _) => page(),
            ("DELETE", _) => reply(204, None, b""),
            _ => reply(404, Some("application/json"), b"{\"error\":\"not found\"}"),
        })
    };
    let default = config(VALID_ONLY);
    for (update, went_on) in [("{}", true), (&format!("{{ schema: {thing} }}"), false)] {
        let mut scenarios: Vec<Scenario> = generated(&description(update), &default)
            .into_iter()
            .filter(|scenario| scenario.name.starts_with("PUT /things/{id}"))
            .collect();
        assert_eq!(scenarios.len(), 1, "{update}");
        assert_eq!(scenarios[0].steps.len(), 2, "the update, and the read of what it updated");
        scenarios.extend(expected.clone());
        let servers = servers();
        let report = execute(&default, &scenarios, &servers).await;
        let read_back = servers
            .sent(Side::Baseline)
            .iter()
            .any(|request| request.method == "GET" && path_of(request) == "/things/7");
        assert_eq!(read_back, went_on, "{update}: {:?}", verdicts(&report));
        let (outcome, code) = if went_on {
            ("unchanged:unexpected_error", exit::INCONCLUSIVE)
        } else {
            ("inconclusive:not_the_operation", exit::PASS)
        };
        assert_eq!(verdicts(&report)[0].1, outcome, "{update}");
        assert_eq!(report.policy.exit_code, code, "{update}: {:?}", report.policy);
    }
}

/// F87 — no policy makes a run that compared nothing a pass: not `inconclusive: ignore`, not
/// every policy set to `ignore`. The same goes for a run in which nothing matched on a
/// success. `unexpected_changes: warn` still lets a run with reported changes exit 0: that
/// run compared something, and the setting is about exactly that.
#[test]
fn no_policy_makes_an_empty_run_a_pass() {
    let ignore_everything = Policy {
        unexpected_changes: PolicyAction::Ignore,
        environment_errors: PolicyAction::Ignore,
        inconclusive: PolicyAction::Ignore,
        unexpected_errors: PolicyAction::Ignore,
    };
    let ignore_inconclusive = Policy {
        inconclusive: PolicyAction::Ignore,
        ..Policy::default()
    };
    let cases: Vec<(&str, Value)> = vec![
        ("every scenario inconclusive", json!({"total": 2, "inconclusive": 2})),
        ("every scenario an environment error", json!({"total": 2, "errors": 2})),
        ("every scenario skipped", json!({"total": 2, "skipped": 2})),
        ("no scenario at all", json!({"total": 0})),
        (
            "every scenario matched on an undeclared error",
            json!({"total": 2, "unchanged": 2, "matched": {"success": 0, "expected_error": 0, "unexpected_error": 2}}),
        ),
        (
            "every scenario matched on an error it was built to provoke",
            json!({"total": 2, "unchanged": 2, "matched": {"success": 0, "expected_error": 2, "unexpected_error": 0}}),
        ),
    ];
    for (case, counts) in cases {
        let mut summary = json!({"total": 0, "unchanged": 0, "changed": 0, "errors": 0, "inconclusive": 0, "skipped": 0, "differences": 0, "requests": 0});
        for (key, value) in counts.as_object().unwrap() {
            summary[key] = value.clone();
        }
        let summary: Summary = serde_json::from_value(summary).unwrap();
        for policy in [&ignore_everything, &ignore_inconclusive] {
            let result = PolicyResult::evaluate(policy, &summary, None, false, false);
            assert_ne!(result.exit_code, exit::PASS, "{case}: {result:?}");
            assert_eq!(result.verdict, Verdict::Fail, "{case}");
            assert!(!result.violations.is_empty(), "{case}");
        }
    }
    // Reported changes, and a policy that says changes do not fail the run.
    let changed: Summary = serde_json::from_value(
        json!({"total": 2, "unchanged": 0, "changed": 2, "errors": 0, "inconclusive": 0, "skipped": 0, "differences": 2, "requests": 4}),
    )
    .unwrap();
    let lenient = Policy {
        unexpected_changes: PolicyAction::Warn,
        ..Policy::default()
    };
    assert_eq!(PolicyResult::evaluate(&lenient, &changed, None, false, false).exit_code, exit::PASS);
}

/// What a run holds, by kind of scenario: each kind is in a cell of the pass rule's table or
/// is not.
#[derive(Debug, Clone, Copy)]
struct Cell {
    /// Unchanged on a substantive success: the answer its operation promises.
    success: bool,
    /// Unchanged on an error status its step names with `expect`, answered by both.
    declared: bool,
    /// Unchanged on a success that is one only because its step names the status: a redirect,
    /// an answer without content.
    named: bool,
    /// Unchanged on an error nothing declares, where the request was meant to work.
    unexpected: bool,
    /// Unchanged on a redirect nothing names: not exercised, as an unexpected error is not.
    redirect: bool,
    /// Unchanged on an error the scenario was generated to provoke, or on one whose validity
    /// nothing settles.
    provoked: bool,
    /// Unchanged on a status alone that nobody named.
    status_only: bool,
    /// Inconclusive: not the operation, nothing compared, or any other reason.
    inconclusive: bool,
    changed: bool,
    errors: bool,
}

impl Cell {
    const KINDS: usize = 10;

    fn of(bits: usize) -> Cell {
        let has = |bit: usize| bits & (1 << bit) != 0;
        Cell {
            success: has(0),
            declared: has(1),
            named: has(2),
            unexpected: has(3),
            redirect: has(4),
            provoked: has(5),
            status_only: has(6),
            inconclusive: has(7),
            changed: has(8),
            errors: has(9),
        }
    }

    /// The summary of a run with one scenario of each kind the cell holds.
    fn summary(self) -> Summary {
        let n = usize::from;
        let unchanged = n(self.success)
            + n(self.declared)
            + n(self.named)
            + n(self.unexpected)
            + n(self.redirect)
            + n(self.provoked)
            + n(self.status_only);
        serde_json::from_value(json!({
            "total": unchanged + n(self.inconclusive) + n(self.changed) + n(self.errors),
            "unchanged": unchanged,
            "changed": n(self.changed),
            "errors": n(self.errors),
            "inconclusive": n(self.inconclusive),
            "skipped": 0,
            "differences": n(self.changed),
            "requests": 0,
            "matched": {
                "success": n(self.success) + n(self.named),
                "expected_error": n(self.declared) + n(self.provoked),
                "unsettled_error": 0,
                "unexpected_error": n(self.unexpected),
                "redirect": n(self.redirect),
                "status_only": n(self.status_only),
            },
            "declared": n(self.declared) + n(self.named),
            "success_on_named_status": n(self.named),
        }))
        .unwrap()
    }
}

/// The pass rule as a table, and every cell of it asserted: 1,024 combinations of what a run
/// holds under each of the 81 settings of the four policies.
///
/// A run passes only when something substantive was compared and matched, and nothing says
/// the comparison is hollow. The table is read from the top: the first row that fits a cell
/// gives its exit code. `Y`: so, `n`: not so, `-`: either. The columns:
///
/// 1. scenarios changed, and `unexpected_changes: fail`
/// 2. scenarios in error, and `environment_errors: fail`
/// 3. scenarios inconclusive, and `inconclusive: fail`
/// 4. scenarios unchanged on an undeclared error or redirect, and `unexpected_errors: fail`
/// 5. scenarios changed
/// 6. any scenario unchanged, on whatever
/// 7. a scenario unchanged on a substantive success
/// 8. a scenario unchanged on an undeclared error or an undeclared redirect
/// 9. a scenario unchanged on a status its step names with `expect`: an error, or a success
///    that is one only by that name
///
/// The rule reads what became of the scenarios and nothing else: there is no column for what
/// any answer held.
///
/// Against the engine before this package (`main`), run cell by cell through both programs
/// in `tests/e2e/pass-rule.test.mjs`: no row is more lenient, and the rows marked with a
/// finding are the stricter ones.
#[test]
fn the_pass_rule_cell_by_cell() {
    const TABLE: &[(&str, i32, &str)] = &[
        // What a policy fails, the most actionable first.
        ("Y--------", exit::CHANGES, "changes fail the run"),
        ("nY-------", exit::ENVIRONMENT, "environment errors fail the run"),
        ("nnY------", exit::INCONCLUSIVE, "inconclusive scenarios fail the run"),
        ("nnnY-----", exit::INCONCLUSIVE, "undeclared errors fail the run"),
        // What no policy decides.
        ("nnnnY----", exit::PASS, "changes were reported and the policy lets them through: the run compared something"),
        ("nnnnnn---", exit::INCONCLUSIVE, "nothing was compared, whatever the policies ignore (F87)"),
        ("nnnnnYY--", exit::PASS, "something matched on a substantive success"),
        ("nnnnnYnY-", exit::INCONCLUSIVE, "no substantive success, and requests meant to work failed alike in both: never a pass, whatever a step names (the guard the engine had; F14 for redirects, named or not; F59 for a status with nothing behind it that is named; F87 under `inconclusive: ignore`)"),
        ("nnnnnYnnn", exit::INCONCLUSIVE, "no substantive success and nothing its author named: provoked errors and statuses alone verify nothing (F61, F59)"),
        ("nnnnnYnnY", exit::PASS, "statuses their steps name, and no request meant to work that failed alike"),
    ];
    let actions = [PolicyAction::Fail, PolicyAction::Warn, PolicyAction::Ignore];
    let mut used = vec![0usize; TABLE.len()];
    let mut cells = 0usize;
    for bits in 0..(1usize << Cell::KINDS) {
        let cell = Cell::of(bits);
        let summary = cell.summary();
        for (changes, errors, inconclusive, undeclared) in every_policy(&actions) {
            let policy = Policy {
                unexpected_changes: changes,
                environment_errors: errors,
                inconclusive,
                unexpected_errors: undeclared,
            };
            let fails = |action: PolicyAction| action == PolicyAction::Fail;
            let unexercised = cell.unexpected || cell.redirect;
            let author_named = cell.declared || cell.named;
            let unchanged = cell.success || author_named || unexercised || cell.provoked || cell.status_only;
            let columns = [
                cell.changed && fails(changes),
                cell.errors && fails(errors),
                cell.inconclusive && fails(inconclusive),
                unexercised && fails(undeclared),
                cell.changed,
                unchanged,
                cell.success,
                unexercised,
                author_named,
            ];
            let row = TABLE
                .iter()
                .position(|(pattern, _, _)| {
                    pattern.chars().zip(columns).all(|(wanted, is)| match wanted {
                        'Y' => is,
                        'n' => !is,
                        _ => true,
                    })
                })
                .unwrap_or_else(|| panic!("no row of the table covers {cell:?} under {policy:?}"));
            used[row] += 1;
            cells += 1;
            let (_, expected, why) = TABLE[row];
            let result = PolicyResult::evaluate(&policy, &summary, None, false, false);
            assert_eq!(result.exit_code, expected, "{why}\n{cell:?}\n{policy:?}\n{result:?}");
            // A pass has no violation and a failure names one; nothing else is a verdict.
            assert_eq!(
                (result.verdict == Verdict::Pass, result.violations.is_empty()),
                (expected == exit::PASS, expected == exit::PASS),
                "{cell:?} {policy:?} {result:?}"
            );
            // The rule again, said without the table. A run passes only on something
            // substantive that was compared: a substantive success; or statuses their steps
            // name, with no request that was meant to work failing alike in both; or changes
            // its policy lets through.
            let substantive = cell.success || (author_named && !unexercised) || cell.changed;
            if result.exit_code == exit::PASS {
                assert!(substantive, "a pass that compared nothing: {cell:?} {policy:?}");
            }
            // The guard the engine had before this package, kept whole: no success and an
            // unexpected error is never a pass, under any policy, whatever is declared. A
            // redirect or an answer without content that a step names counted as a success
            // then, so the guard as it was is asked about the runs without one of those; with
            // one, the run is not a pass either, which is where the rule is stricter (F14, F59).
            if !cell.changed && !cell.success && cell.unexpected {
                assert_ne!(result.exit_code, exit::PASS, "{cell:?} {policy:?}");
            }
            // What is inconclusive, in error or matched on a status alone never turns a pass
            // into a failure or a failure into a pass on its own: only a policy that fails
            // the run for it does.
            let without = Cell {
                inconclusive: false,
                errors: false,
                status_only: false,
                provoked: false,
                ..cell
            };
            let anything_left =
                without.success || without.declared || without.named || without.unexpected || without.redirect || without.changed;
            let failed_by_policy = (cell.errors && fails(errors)) || (cell.inconclusive && fails(inconclusive));
            if anything_left && !failed_by_policy {
                let alone = PolicyResult::evaluate(&policy, &without.summary(), None, false, false);
                assert_eq!(
                    result.exit_code, alone.exit_code,
                    "what compared nothing changed the verdict: {cell:?} {policy:?}"
                );
            }
        }
    }
    assert_eq!(cells, 1024 * 81);
    for ((pattern, _, why), count) in TABLE.iter().zip(used) {
        assert!(count > 0, "no cell reaches the row {pattern} ({why})");
    }
}

/// Every setting of the four policies.
fn every_policy(actions: &[PolicyAction; 3]) -> Vec<(PolicyAction, PolicyAction, PolicyAction, PolicyAction)> {
    let mut all = Vec::new();
    for a in actions {
        for b in actions {
            for c in actions {
                for d in actions {
                    all.push((*a, *b, *c, *d));
                }
            }
        }
    }
    all
}

// ───────────────────────────── F78: one environment at a wrong address ─────────────────────────────

fn shop(path: &str) -> Reply {
    match path {
        "/products" => document(json!({"items": [{"sku": "BOOK-001"}]})),
        "/products/BOOK-001" => document(json!({"sku": "BOOK-001", "price": 39.99})),
        "/health" => document(json!({"status": "ok"})),
        "/categories" => document(json!(["books", "games"])),
        _ => reply(
            404,
            Some("application/json"),
            b"{\"error\":{\"code\":\"not_found\",\"message\":\"no such route\"}}",
        ),
    }
}

const SHOP: [&str; 4] = ["/products", "/products/BOOK-001", "/health", "/categories"];

/// F78 — one environment answers every request of the run with one and the same "not found"
/// while the other answers them: its address is wrong, or it serves none of what the run asks
/// for. Which of the two cannot be told from the answers, and it does not have to be: one
/// environment answering and the other not is a difference between them, and it is reported
/// as it compared, as a change, with the exit code changes have. What the run adds is what
/// was missing: it names the environment, says what it answered every request with, and
/// says what to check, before anything else it warns about.
#[tokio::test]
async fn one_environment_answering_everything_with_the_same_not_found_is_named_and_every_difference_reported() {
    for wrong in [Side::Baseline, Side::Candidate] {
        let name = if wrong == Side::Baseline { "baseline" } else { "candidate" };
        let servers = move || {
            Servers::new(move |side, request| {
                if side == wrong {
                    shop("/v2/anything")
                } else {
                    shop(&path_of(request))
                }
            })
        };
        let report = execute(&config(""), &requests(&SHOP), &servers()).await;
        for (scenario, verdict) in verdicts(&report) {
            assert_eq!(verdict, "changed:-", "{name} {scenario}");
        }
        assert_eq!(report.summary.changed, 4);
        assert_eq!((report.policy.exit_code, report.policy.verdict), (exit::CHANGES, Verdict::Fail));
        assert_eq!(report.policy.violations, vec!["4 scenarios with behavioural changes".to_string()]);
        assert_eq!(headline(&report), "Behaviour changed in 4 of 4 scenarios");
        let said = &report.policy.warnings[0];
        assert!(
            said.contains(&format!("the {name} environment answered all 4 requests, to 4 different addresses, with one and the same response (404 Not Found, `application/json`"))
                && said.contains("its URL or base path looks wrong, or it serves none of what this run asks for")
                && said.contains("The differences are reported as they compared")
                && said.contains(&format!("Check `environments.{name}.url` (and `base_path` on the source)")),
            "{said}"
        );
        assert_eq!(said_of_an_address(&report).len(), 1);

        // A project that lets changes through: the run exits as its policy says, and the
        // statement is still the first thing it warns about.
        let lenient = config("policy: { unexpected_changes: warn }\n");
        let report = execute(&lenient, &requests(&SHOP), &servers()).await;
        assert_eq!(report.summary.changed, 4);
        assert_eq!((report.policy.exit_code, report.policy.verdict), (exit::PASS, Verdict::Pass));
        assert!(
            report.policy.warnings[0].contains(&format!("the {name} environment answered all 4 requests")),
            "{:?}",
            report.policy.warnings
        );
    }
    // The same with a web page in place of the "not found": a server that is not the API.
    let servers = Servers::new(|side, request| if side == Side::Candidate { page() } else { shop(&path_of(request)) });
    let report = execute(&config(""), &requests(&SHOP), &servers).await;
    assert!(verdicts(&report).iter().all(|(_, verdict)| verdict == "changed:-"));
    assert_eq!(report.policy.exit_code, exit::CHANGES);
    assert!(
        report.policy.warnings[0].contains("the candidate environment answered all 4 requests, to 4 different addresses, with one and the same response (200 OK, `text/html`"),
        "{:?}",
        report.policy.warnings
    );
}

/// F78 — a wrong address is seen whatever its "not found" looks like, and what the run says
/// follows what the answers show. One and the same response for every request (an answer to
/// `HEAD` has no content, and need not say what type it would have had) is said as that. A
/// "not found" that repeats the path it was asked for is a different answer to each request,
/// as an API's own "no such order" is, and is said as "not found" and nothing else. Either
/// way the differences are reported as they compared.
#[tokio::test]
async fn a_wrong_address_is_seen_whatever_its_not_found_looks_like() {
    let config = config(VALID_ONLY);
    let described = generated(
        &format!(
            "openapi: 3.0.3\ninfo: {{ title: t, version: '1' }}\npaths:\n  /products: {{ get: {{ responses: {JSON_200} }}, head: {{ responses: {{ '200': {{ description: exists }} }} }} }}\n  /health: {{ get: {{ responses: {JSON_200} }} }}\n  /categories: {{ get: {{ responses: {JSON_200} }} }}\n"
        ),
        &config,
    );
    assert_eq!(described.len(), 4);
    type NotFound = fn(&PreparedRequest) -> Reply;
    // (what the "not found" looks like, the answer, whether it is one response for every request)
    let not_founds: Vec<(&str, NotFound, bool)> = vec![
        ("one document for every address", |_| shop("/v2/anything"), true),
        (
            "no type on the answer to HEAD",
            |request| {
                if request.method.eq_ignore_ascii_case("HEAD") {
                    reply(404, None, b"")
                } else {
                    shop("/v2/anything")
                }
            },
            true,
        ),
        ("a page for every address", |_| page(), true),
        (
            "the path repeated in the body",
            |request| {
                reply(
                    404,
                    Some("text/html; charset=utf-8"),
                    format!("<pre>Cannot {} /v2{}</pre>", request.method, path_of(request)).as_bytes(),
                )
            },
            false,
        ),
    ];
    for (case, not_found, one_response) in not_founds {
        for wrong in [Side::Baseline, Side::Candidate] {
            let name = if wrong == Side::Baseline { "baseline" } else { "candidate" };
            let servers = Servers::new(move |side, request| {
                if side == wrong {
                    not_found(request)
                } else {
                    shop(&path_of(request))
                }
            });
            let report = execute(&config, &described, &servers).await;
            assert_eq!(unchanged_on_success(&report), 0, "{case}, {name}");
            let mut changed = 0;
            for (scenario, verdict) in verdicts(&report) {
                // A `HEAD` request that a page-serving environment answers 200 to, as the API
                // does, has only its status to compare: it matched on that, and is no success.
                if scenario.starts_with("HEAD") && case == "a page for every address" {
                    assert_eq!(verdict, "unchanged:status_only", "{case}, {name}: {scenario}");
                } else {
                    assert_eq!(verdict, "changed:-", "{case}, {name}: {scenario}");
                    changed += 1;
                }
            }
            assert_eq!(
                (report.policy.exit_code, report.policy.verdict),
                (exit::CHANGES, Verdict::Fail),
                "{case}, {name}"
            );
            assert_eq!(
                report.policy.violations,
                vec![format!("{changed} scenarios with behavioural changes")],
                "{case}, {name}"
            );
            assert_eq!(
                headline(&report),
                format!("Behaviour changed in {changed} of 4 scenarios"),
                "{case}, {name}"
            );
            // And the run says what it saw, and what to check.
            let seen = format!("the {name} environment answered all 4 requests, to 4 different addresses, with");
            let said = &report.policy.warnings[0];
            assert!(
                said.contains(&seen)
                    && said.contains("The differences are reported as they compared")
                    && said.contains(&format!("`environments.{name}.url`")),
                "{case}, {name}: {:?}",
                report.policy.warnings
            );
            if one_response {
                assert!(
                    said.contains("one and the same response") && said.contains("its URL or base path looks wrong"),
                    "{case}: {said}"
                );
            } else {
                assert!(
                    said.contains("with 404 Not Found and nothing else")
                        && !said.contains("one and the same response")
                        && said.contains("this is also what a wrong address looks like"),
                    "{case}: {said}"
                );
            }
        }
    }
}

/// F78 — when the misaddressed environment and the other agree on something (a page both
/// are asked for), the differences are still what the run reports first, and the environment
/// is still named.
#[tokio::test]
async fn a_misaddressed_environment_is_named_beside_a_match_too() {
    let mut scenarios = requests(&SHOP);
    scenarios.extend(
        parse_requests(
            "requests:\n  - { name: Front page, path: /, headers: { Accept: text/html } }\n",
            Path::new("r.yaml"),
            "r.yaml",
        )
        .unwrap(),
    );
    let servers = Servers::new(|side, request| {
        let path = path_of(request);
        if side == Side::Candidate || path == "/" {
            page()
        } else {
            shop(&path)
        }
    });
    let report = execute(&config(""), &scenarios, &servers).await;
    assert_eq!(unchanged_on_success(&report), 1, "{:?}", verdicts(&report));
    assert_eq!(report.summary.changed, 4);
    assert_eq!((report.policy.exit_code, report.policy.verdict), (exit::CHANGES, Verdict::Fail));
    assert_eq!(headline(&report), "Behaviour changed in 4 of 5 scenarios");
    assert!(
        report.policy.warnings[0].contains("the candidate environment answered all 5 requests, to 5 different addresses, with one and the same response (200 OK, `text/html`"),
        "{:?}",
        report.policy.warnings
    );
}

/// F78 — the diagnosis needs the whole run to look that way. A candidate that lost some of
/// its routes, a single request, or an environment that answers "not found" where the other
/// does too, is judged scenario by scenario as before: a route that is gone is a change.
#[tokio::test]
async fn a_route_that_is_gone_in_the_candidate_is_still_a_change() {
    // Some routes gone, the rest answered.
    let servers = Servers::new(|side, request| {
        let path = path_of(request);
        if side == Side::Candidate && path.starts_with("/products") {
            shop("/gone")
        } else {
            shop(&path)
        }
    });
    let report = execute(&config(""), &requests(&SHOP), &servers).await;
    let by: std::collections::HashMap<String, String> = verdicts(&report).into_iter().collect();
    assert_eq!(by["GET /products"], "changed:-");
    assert_eq!(by["GET /products/BOOK-001"], "changed:-");
    assert_eq!(by["GET /health"], "unchanged:success");
    assert_eq!(report.policy.exit_code, exit::CHANGES);

    // One request only: one answer is not "the same answer to everything".
    let servers = Servers::new(|side, request| {
        if side == Side::Candidate {
            shop("/gone")
        } else {
            shop(&path_of(request))
        }
    });
    let report = execute(&config(""), &requests(&["/health"]), &servers).await;
    assert_eq!(verdicts(&report)[0].1, "changed:-");

    // The other environment succeeded at one address only: not enough to call this one wrong.
    let servers = Servers::new(|side, request| {
        let path = path_of(request);
        if side == Side::Baseline || path != "/health" {
            shop("/gone")
        } else {
            shop(&path)
        }
    });
    let report = execute(&config(""), &requests(&["/health", "/missing"]), &servers).await;
    let by: std::collections::HashMap<String, String> = verdicts(&report).into_iter().collect();
    assert_eq!(by["GET /health"], "changed:-");
    assert_eq!(by["GET /missing"], "unchanged:unexpected_error");
}

/// Whether the run said anything about one environment's address.
fn said_of_an_address(report: &Report) -> Vec<String> {
    report
        .policy
        .violations
        .iter()
        .chain(&report.policy.warnings)
        .filter(|said| said.contains("environment answered all"))
        .cloned()
        .collect()
}

fn written_requests(lines: &[&str]) -> Vec<Scenario> {
    let mut raw = "requests:\n".to_string();
    for line in lines {
        raw.push_str(&format!("  - {line}\n"));
    }
    parse_requests(&raw, Path::new("r.yaml"), "r.yaml").unwrap()
}

/// A site of three pages, each its own, and a page of its own for what it does not have.
fn site(path: &str, price: &str) -> Reply {
    let html = |status: u16, text: String| reply(status, Some("text/html; charset=utf-8"), text.as_bytes());
    match path {
        "/" | "/home" => html(200, "<!doctype html><title>Home</title><h1>Welcome</h1>".to_string()),
        "/about" => html(200, "<!doctype html><title>About</title><p>About us</p>".to_string()),
        "/pricing" => html(200, format!("<!doctype html><title>Pricing</title><p>Plan: {price}</p>")),
        _ => html(404, "<!doctype html><title>Not found</title>".to_string()),
    }
}

/// F78 — a page that is asked for is the operation's own answer, and never evidence that an
/// environment is at a wrong address. Two identical copies of a site whose pages are asked
/// for are a pass, however the pages are named: by the request, by the environments, by a
/// description, by a recording. A page that changed in the candidate is a change, and the
/// baseline is not called misaddressed for serving what it was asked for.
#[tokio::test]
async fn a_page_that_is_asked_for_is_never_evidence_of_a_wrong_address() {
    let plain = config("");
    let asking = {
        let raw = "version: 1\nenvironments:\n  baseline: { url: \"http://baseline.test\", headers: { Accept: text/html } }\n  candidate: { url: \"http://candidate.test\", headers: { Accept: text/html } }\nidentity: { discover: 0 }\n";
        let mut config = Config::parse(raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
        config.execution.preflight = false;
        config
    };
    let described = config(VALID_ONLY);
    let cases: Vec<(&str, &Config, Vec<Scenario>)> = vec![
        (
            "the request asks for a page",
            &plain,
            written_requests(&[
                "{ name: home, path: /, headers: { Accept: text/html } }",
                "{ name: about, path: /about, headers: { Accept: text/html } }",
                "{ name: pricing, path: /pricing, headers: { Accept: text/html } }",
            ]),
        ),
        (
            "two requests are enough",
            &plain,
            written_requests(&[
                "{ name: about, path: /about, headers: { Accept: text/html } }",
                "{ name: pricing, path: /pricing, headers: { Accept: text/html } }",
            ]),
        ),
        (
            "the environments ask for pages",
            &asking,
            requests(&["/", "/about", "/pricing"]),
        ),
        (
            "the description names a page",
            &described,
            generated(
                "openapi: 3.0.3\ninfo: { title: site, version: '1' }\npaths:\n  /home: { get: { responses: { '200': { description: page, content: { text/html: { schema: { type: string } } } } } } }\n  /about: { get: { responses: { '200': { description: page, content: { text/html: { schema: { type: string } } } } } } }\n  /pricing: { get: { responses: { '200': { description: page, content: { text/html: { schema: { type: string } } } } } } }\n",
                &described,
            ),
        ),
        (
            "a recording saw pages",
            &plain,
            written_requests(&[
                "{ name: home, path: /, recorded: { status: 200, type: text/html } }",
                "{ name: about, path: /about, recorded: { status: 200, type: text/html } }",
                "{ name: pricing, path: /pricing, recorded: { status: 200, type: text/html } }",
            ]),
        ),
        (
            "one workflow of page steps",
            &plain,
            workflow(
                "name: browse\nsteps:\n  - request: { method: GET, path: /, headers: { Accept: text/html } }\n  - request: { method: GET, path: /about, headers: { Accept: text/html } }\n  - request: { method: GET, path: /pricing, headers: { Accept: text/html } }\n",
            ),
        ),
    ];
    for (case, config, scenarios) in &cases {
        assert!(!scenarios.is_empty(), "{case}");
        // Identical copies: every scenario matched on a success, and the run passes.
        let identical = Servers::both(|path| site(path, "9.99"));
        let report = execute(config, scenarios, &identical).await;
        for (scenario, verdict) in verdicts(&report) {
            assert_eq!(verdict, "unchanged:success", "{case}: {scenario}");
        }
        assert_eq!(
            (report.policy.exit_code, report.policy.verdict),
            (exit::PASS, Verdict::Pass),
            "{case}: {:?}",
            report.policy
        );
        assert!(report.policy.violations.is_empty(), "{case}: {:?}", report.policy.violations);
        assert!(said_of_an_address(&report).is_empty(), "{case}: {:?}", said_of_an_address(&report));
        assert!(
            headline(&report).starts_with("No behavioural changes across"),
            "{case}: {}",
            headline(&report)
        );

        // One page changed in the candidate: that scenario is a change, and nothing else is said.
        let one_changed = Servers::new(|side, request| site(&path_of(request), if side == Side::Baseline { "9.99" } else { "19.99" }));
        let report = execute(config, scenarios, &one_changed).await;
        assert_eq!(report.summary.changed, 1, "{case}: {:?}", verdicts(&report));
        assert_eq!(report.summary.inconclusive, 0, "{case}: {:?}", verdicts(&report));
        assert_eq!(report.summary.unchanged, scenarios.len() - 1, "{case}");
        assert_eq!(
            (report.policy.exit_code, report.policy.verdict),
            (exit::CHANGES, Verdict::Fail),
            "{case}"
        );
        assert!(said_of_an_address(&report).is_empty(), "{case}: {:?}", said_of_an_address(&report));
    }

    // Every page different between the two: three changes, and still no word about an address.
    let (_, config, scenarios) = &cases[0];
    let rebuilt = Servers::new(|side, request| {
        reply(
            200,
            Some("text/html"),
            format!("<!doctype html><title>{}</title><p>build {side:?}</p>", path_of(request)).as_bytes(),
        )
    });
    let report = execute(config, scenarios, &rebuilt).await;
    assert_eq!(report.summary.changed, 3, "{:?}", verdicts(&report));
    assert!(said_of_an_address(&report).is_empty());
    // Nor are two versions of a site, whose pages are what was asked for, told that their
    // requests are probably not reaching the API.
    assert!(
        !report
            .policy
            .warnings
            .iter()
            .any(|said| said.contains("both environments answered every request")),
        "{:?}",
        report.policy.warnings
    );
}

/// F78 — whatever two identical environments answer, neither is told that its address looks
/// wrong, and nothing is reported as changed: one environment can be held to answer nothing
/// as the API only against another that does. Pages that are asked for beside pages that are
/// not, expected and unexpected "not found", refused methods, redirects.
#[tokio::test]
async fn identical_environments_are_never_told_that_one_of_them_is_misaddressed() {
    let scenarios = written_requests(&[
        "{ name: a, path: /a }",
        "{ name: b, path: /b }",
        "{ name: page a, path: /pages/a, headers: { Accept: text/html } }",
        "{ name: page b, path: /pages/b, headers: { Accept: text/html } }",
        "{ name: missing a, path: /missing/a, expect: { status: 404 } }",
        "{ name: missing b, path: /missing/b, expect: { status: 404 } }",
        "{ name: exists, method: HEAD, path: /a }",
        "{ name: create, method: POST, path: /a, body: { name: new } }",
    ]);
    type Server = fn(&PreparedRequest) -> Reply;
    let shapes: Vec<(&str, Server)> = vec![
        ("one \"not found\" for everything", |_| shop("/gone")),
        ("a \"not found\" of its own for each address", |request| {
            reply(404, Some("text/plain"), format!("nothing at {}", path_of(request)).as_bytes())
        }),
        ("one page for everything", |_| page()),
        ("a page of its own for each address", |request| {
            reply(
                200,
                Some("text/html"),
                format!("<!doctype html><title>{}</title>", path_of(request)).as_bytes(),
            )
        }),
        ("pages where pages are, \"not found\" elsewhere", |request| {
            let path = path_of(request);
            if path.starts_with("/pages/") {
                reply(200, Some("text/html"), format!("<!doctype html><title>{path}</title>").as_bytes())
            } else {
                shop("/gone")
            }
        }),
        ("\"not found\" to reads, the method refused to writes", |request| {
            if request.method.eq_ignore_ascii_case("POST") {
                reply(405, Some("text/html"), b"<h1>405 Not Allowed</h1>")
            } else {
                reply(404, Some("text/html"), b"<h1>404 Not Found</h1>")
            }
        }),
        ("everything redirected to a sign-in page", |_| redirect(302, "/login")),
        ("an API that has some of it", |request| match path_of(request).as_str() {
            "/a" => document(json!({"id": "a"})),
            "/pages/a" => page(),
            _ => shop("/gone"),
        }),
    ];
    for (shape, server) in shapes {
        let servers = Servers::new(move |_, request| server(request));
        let report = execute(&config(""), &scenarios, &servers).await;
        assert_eq!(report.summary.changed, 0, "{shape}: {:?}", verdicts(&report));
        assert!(said_of_an_address(&report).is_empty(), "{shape}: {:?}", said_of_an_address(&report));
    }
}

/// F78 — a "not found" the step expects is the operation's own answer too. A baseline that
/// answers 404 where the step says 404, against a candidate that now answers 200, is a
/// change in the candidate: the baseline is not called misaddressed for doing what the step
/// expects, whether its "not found" is one document or one for each request.
#[tokio::test]
async fn a_not_found_that_the_step_expects_is_never_evidence_of_a_wrong_address() {
    let negative = written_requests(&[
        "{ name: missing order, path: /orders/999999, expect: { status: 404 } }",
        "{ name: missing user, path: /users/999999, expect: { status: 404 } }",
        "{ name: missing item, path: /items/999999, expect: { status: [404, 410] } }",
    ]);
    type NotFound = fn(&str) -> Reply;
    let not_founds: Vec<(&str, NotFound)> = vec![
        ("one document", |_| {
            reply(404, Some("application/json"), b"{\"error\":\"not found\"}")
        }),
        ("the path in the document", |path| {
            reply(
                404,
                Some("application/json"),
                json!({"error": "not found", "path": path}).to_string().as_bytes(),
            )
        }),
    ];
    for (case, not_found) in not_founds {
        // In either direction: the environment that answers 200 is the one that differs.
        for leaking in [Side::Candidate, Side::Baseline] {
            let servers = Servers::new(move |side, request| {
                let path = path_of(request);
                if side == leaking {
                    document(json!({"id": 999999, "kind": path.split('/').nth(1)}))
                } else {
                    not_found(&path)
                }
            });
            let report = execute(&config(""), &negative, &servers).await;
            for (scenario, verdict) in verdicts(&report) {
                assert_eq!(verdict, "changed:-", "{case}, {leaking:?}: {scenario}");
            }
            assert_eq!(
                (report.policy.exit_code, report.policy.verdict),
                (exit::CHANGES, Verdict::Fail),
                "{case}, {leaking:?}"
            );
            assert_eq!(report.policy.violations, vec!["3 scenarios with behavioural changes".to_string()]);
            assert!(
                said_of_an_address(&report).is_empty(),
                "{case}, {leaking:?}: {:?}",
                said_of_an_address(&report)
            );
            assert_eq!(headline(&report), "Behaviour changed in 3 of 3 scenarios");
        }
    }

    // An expected "not found" shows nothing about the address either way. Beside requests
    // meant to work, an environment that answers everything with its one "not found" is
    // still seen: the expected ones match on what was expected, the others differ and are
    // reported as they compared.
    let mut mixed = requests(&SHOP);
    mixed.extend(negative.clone());
    let servers = Servers::new(|side, request| {
        if side == Side::Candidate {
            shop("/v2/anything")
        } else {
            shop(&path_of(request))
        }
    });
    let report = execute(&config(""), &mixed, &servers).await;
    let by: std::collections::HashMap<String, String> = verdicts(&report).into_iter().collect();
    for path in SHOP {
        assert_eq!(by[&format!("GET {path}")], "changed:-");
    }
    for name in ["missing order", "missing user", "missing item"] {
        assert_eq!(by[name], "unchanged:expected_error");
    }
    assert_eq!((report.policy.exit_code, report.policy.verdict), (exit::CHANGES, Verdict::Fail));
    assert!(
        report.policy.warnings[0]
            .contains("the candidate environment answered all 7 requests, to 7 different addresses, with one and the same response"),
        "{:?}",
        report.policy.warnings
    );
    assert_eq!(headline(&report), "Behaviour changed in 4 of 7 scenarios");
}

/// F78 — a request built to be refused (a generated negative case) that one environment
/// refuses with "not found" got what it was built for. A candidate that stopped refusing is
/// a change, and the baseline is not held to be misaddressed for refusing.
#[tokio::test]
async fn a_request_built_to_be_refused_is_not_held_against_the_environment_that_refuses_it() {
    let description = "openapi: 3.0.3\ninfo: { title: t, version: '1' }\npaths:\n  /users: { get: { parameters: [{ name: limit, in: query, schema: { type: integer, minimum: 1, maximum: 100 } }], responses: { '200': { description: ok, content: { application/json: { schema: { type: array, items: { type: object } } } } } } } }\n  /orders: { get: { parameters: [{ name: status, in: query, schema: { type: string, enum: [open, closed] } }], responses: { '200': { description: ok, content: { application/json: { schema: { type: array, items: { type: object } } } } } } } }\n";
    let negative = config("generation: { variations: [invalid_enum, invalid_type] }\n");
    let scenarios = generated(description, &negative);
    assert!(scenarios.len() >= 2 && scenarios.iter().all(|s| s.expects == Expectation::ClientError));
    // The baseline refuses each with its one "not found"; the candidate answers them all.
    let servers = Servers::new(|side, request| {
        if side == Side::Baseline {
            reply(404, Some("application/json"), b"{\"error\":\"no such resource\"}")
        } else {
            document(json!([{ "from": path_of(request) }]))
        }
    });
    let report = execute(&negative, &scenarios, &servers).await;
    for (scenario, verdict) in verdicts(&report) {
        assert_eq!(verdict, "changed:-", "{scenario}");
    }
    assert_eq!(report.policy.exit_code, exit::CHANGES);
    assert!(said_of_an_address(&report).is_empty(), "{:?}", said_of_an_address(&report));
}

/// F78 — an environment that answers each request with a "not found" of its own told the
/// requests apart: it lost its records, or what the run asks for, and each difference is a
/// change, as it was before the diagnosis existed. The run still says what it saw, as a
/// hint: a wrong address can look like this too, and nothing in the answers settles which.
#[tokio::test]
async fn a_not_found_of_its_own_for_each_request_is_a_change_and_the_run_says_what_it_saw() {
    let paths = ["/orders/1", "/orders/2", "/orders/3", "/users/1", "/users/2", "/users/3"];
    fn record(path: &str) -> Reply {
        let mut parts = path.split('/').skip(1);
        document(json!({"kind": parts.next(), "id": parts.next()}))
    }
    fn missing(path: &str) -> Reply {
        let mut parts = path.split('/').skip(1);
        let (kind, id) = (parts.next().unwrap_or_default(), parts.next().unwrap_or_default());
        reply(
            404,
            Some("application/json"),
            json!({"error": format!("no {kind} with id {id}")}).to_string().as_bytes(),
        )
    }
    for lost in [Side::Candidate, Side::Baseline] {
        let name = if lost == Side::Baseline { "baseline" } else { "candidate" };
        let servers = Servers::new(move |side, request| {
            let path = path_of(request);
            if side == lost {
                missing(&path)
            } else {
                record(&path)
            }
        });
        let report = execute(&config(""), &requests(&paths), &servers).await;
        for (scenario, verdict) in verdicts(&report) {
            assert_eq!(verdict, "changed:-", "{name}: {scenario}");
        }
        assert_eq!(
            (report.policy.exit_code, report.policy.verdict),
            (exit::CHANGES, Verdict::Fail),
            "{name}"
        );
        assert_eq!(report.policy.violations, vec!["6 scenarios with behavioural changes".to_string()]);
        assert_eq!(headline(&report), "Behaviour changed in 6 of 6 scenarios");
        let said = said_of_an_address(&report);
        assert_eq!(said.len(), 1, "{name}: {said:?}");
        assert!(
            said[0].contains(&format!(
                "the {name} environment answered all 6 requests, to 6 different addresses, with 404 Not Found and nothing else"
            )) && said[0].contains("The differences are reported as they compared")
                && said[0].contains(&format!("check `environments.{name}.url`")),
            "{name}: {said:?}"
        );
        assert!(report.policy.warnings.contains(&said[0]), "said, and nothing stopped for it");
    }
}

/// F78 — a step that names the status it expects is reported as it compared, like every
/// other: a difference from what its author declared is a change, whatever the other answers
/// of the run were. The run still names the environment that answered everything alike.
#[tokio::test]
async fn a_step_that_names_the_status_it_expects_is_reported_as_it_compared() {
    fn things(path: &str) -> Reply {
        match path {
            "/things/1" => document(json!({"id": 1, "name": "one"})),
            "/things/2" => document(json!({"id": 2, "name": "two"})),
            other => shop(other),
        }
    }
    let lost = Servers::new(|side, request| {
        if side == Side::Candidate {
            shop("/gone")
        } else {
            things(&path_of(request))
        }
    });
    let declared = written_requests(&[
        "{ name: thing 1, path: /things/1, expect: { status: 200 } }",
        "{ name: thing 2, path: /things/2, expect: { status: 200 } }",
    ]);
    let report = execute(&config(""), &declared, &lost).await;
    for (scenario, verdict) in verdicts(&report) {
        assert_eq!(verdict, "changed:-", "{scenario}");
    }
    assert_eq!((report.policy.exit_code, report.policy.verdict), (exit::CHANGES, Verdict::Fail));
    assert_eq!(report.policy.violations, vec!["2 scenarios with behavioural changes".to_string()]);
    let said = said_of_an_address(&report);
    assert!(
        said.len() == 1
            && report.policy.warnings[0] == said[0]
            && said[0].contains("the candidate environment answered all 2 requests")
            && said[0].contains("its URL or base path looks wrong"),
        "{said:?}"
    );

    // Beside requests that name nothing: every one of them is a change as well.
    let mut mixed = requests(&SHOP);
    mixed.extend(declared[..1].to_vec());
    let report = execute(&config(""), &mixed, &lost).await;
    for (scenario, verdict) in verdicts(&report) {
        assert_eq!(verdict, "changed:-", "{scenario}");
    }
    assert_eq!((report.policy.exit_code, report.policy.verdict), (exit::CHANGES, Verdict::Fail));
    assert_eq!(report.policy.violations, vec!["5 scenarios with behavioural changes".to_string()]);
}

/// F78 — what the answers cannot tell, and how it is decided. A run of two item reads on a
/// route the candidate lost, answered with the API's one "not found" document, looks exactly
/// like a candidate at a wrong base path: the same answer to every request of the run. The
/// baseline answers and the candidate does not, which is a difference between the two
/// whatever its cause. So both are reported as changes, as they were before this package: a
/// candidate that lost what the run asks for is a regression, and it is caught as one. The
/// run says "or it serves none of what this run asks for" and what to check; under a policy
/// that lets changes through it exits as that policy says.
#[tokio::test]
async fn a_lost_route_answered_with_one_not_found_is_a_change() {
    fn things(path: &str) -> Reply {
        match path {
            "/things" => document(json!([{"id": 1}, {"id": 2}])),
            "/things/1" => document(json!({"id": 1, "name": "one"})),
            "/things/2" => document(json!({"id": 2, "name": "two"})),
            other => shop(other),
        }
    }
    // The candidate lost the item route; its list still answers.
    let lost_items = || {
        Servers::new(|side, request| {
            let path = path_of(request);
            if side == Side::Candidate && path != "/things" {
                shop("/gone")
            } else {
                things(&path)
            }
        })
    };
    for (policy, exit_code, verdict) in [
        ("", exit::CHANGES, Verdict::Fail),
        ("policy: { inconclusive: ignore }\n", exit::CHANGES, Verdict::Fail),
        ("policy: { unexpected_changes: warn }\n", exit::PASS, Verdict::Pass),
    ] {
        let report = execute(&config(policy), &requests(&["/things/1", "/things/2"]), &lost_items()).await;
        for (scenario, verdict) in verdicts(&report) {
            assert_eq!(verdict, "changed:-", "{scenario}");
        }
        assert!(report.summary.differences > 0);
        assert_eq!(
            (report.policy.exit_code, report.policy.verdict),
            (exit_code, verdict),
            "under `{policy}`"
        );
        assert_eq!(headline(&report), "Behaviour changed in 2 of 2 scenarios");
        let said = said_of_an_address(&report);
        assert!(
            said.len() == 1
                && said[0].contains(
                    "the candidate environment answered all 2 requests, to 2 different addresses, with one and the same response"
                )
                && said[0].contains("or it serves none of what this run asks for"),
            "{said:?}"
        );
    }
    // The mirror: negative checks written without `expect`, where the baseline answers its
    // one "not found" and the candidate now answers with documents. The candidate is what
    // changed, and it is reported as that.
    let leaking = Servers::new(|side, request| {
        if side == Side::Baseline {
            shop("/gone")
        } else {
            document(json!({"id": path_of(request)}))
        }
    });
    let report = execute(&config(""), &requests(&["/things/7", "/things/8", "/things/9"]), &leaking).await;
    for (scenario, verdict) in verdicts(&report) {
        assert_eq!(verdict, "changed:-", "{scenario}");
    }
    assert_eq!(report.policy.exit_code, exit::CHANGES);
    // With the list in the run, the candidate is seen to answer, and nothing is said of it.
    let report = execute(&config(""), &requests(&["/things/1", "/things/2", "/things"]), &lost_items()).await;
    let by: std::collections::HashMap<String, String> = verdicts(&report).into_iter().collect();
    assert_eq!(by["GET /things/1"], "changed:-");
    assert_eq!(by["GET /things/2"], "changed:-");
    assert_eq!(by["GET /things"], "unchanged:success");
    assert_eq!(report.policy.exit_code, exit::CHANGES);
    assert!(said_of_an_address(&report).is_empty());
}

/// F78 — other things a server gives requests it has no operation for: a refusal of the
/// method to a write, a redirect to somewhere else for everything. The run names the
/// environment and says what to check. No outcome is touched for them: the differences are
/// reported as they compared.
#[tokio::test]
async fn a_server_that_refuses_writes_or_redirects_everything_is_named_and_every_difference_reported() {
    fn api(request: &PreparedRequest) -> Reply {
        match (request.method.to_ascii_uppercase().as_str(), path_of(request).as_str()) {
            ("POST", "/things") => reply(201, Some("application/json"), b"{\"id\":3,\"name\":\"new\"}"),
            (_, "/things") => document(json!([{"id": 1}, {"id": 2}])),
            (_, "/things/1") => document(json!({"id": 1, "name": "one"})),
            (_, "/health") => document(json!({"status": "ok"})),
            _ => shop("/gone"),
        }
    }
    let scenarios = written_requests(&[
        "{ name: things, path: /things }",
        "{ name: thing 1, path: /things/1 }",
        "{ name: health, path: /health }",
        "{ name: create, method: POST, path: /things, body: { name: new } }",
    ]);
    // A static file server where the API was meant to be: 404 to reads, 405 to writes.
    let files = Servers::new(|side, request| {
        if side == Side::Baseline {
            api(request)
        } else if request.method.eq_ignore_ascii_case("GET") {
            reply(404, Some("text/html"), b"<html><body><h1>404 Not Found</h1></body></html>")
        } else {
            reply(405, Some("text/html"), b"<html><body><h1>405 Not Allowed</h1></body></html>")
        }
    });
    // Something in front of the API that sends everything to a sign-in page.
    let wall = Servers::new(|side, request| {
        if side == Side::Baseline {
            api(request)
        } else {
            redirect(302, "/login")
        }
    });
    // The same, where each request is sent to a place of its own: not one response.
    let wall_with_a_way_back = Servers::new(|side, request| {
        if side == Side::Baseline {
            api(request)
        } else {
            redirect(302, &format!("/login?next={}", path_of(request)))
        }
    });
    for (case, servers, with) in [
        (
            "a static server",
            files,
            "with 404 Not Found or 405 Method Not Allowed and nothing else",
        ),
        ("a wall of redirects", wall, "with one and the same response (302 Found"),
        (
            "a wall of redirects, each to a place of its own",
            wall_with_a_way_back,
            "with a redirect and nothing else",
        ),
    ] {
        let report = execute(&config(""), &scenarios, &servers).await;
        for (scenario, verdict) in verdicts(&report) {
            assert_eq!(verdict, "changed:-", "{case}: {scenario}");
        }
        assert_eq!(
            (report.policy.exit_code, report.policy.verdict),
            (exit::CHANGES, Verdict::Fail),
            "{case}"
        );
        assert_eq!(report.policy.violations, vec!["4 scenarios with behavioural changes".to_string()]);
        let said = said_of_an_address(&report);
        assert!(
            said.len() == 1
                && report.policy.warnings.contains(&said[0])
                && said[0].contains("the candidate environment answered all 4 requests, to 4 different addresses,")
                && said[0].contains(with)
                && said[0].contains("`environments.candidate.url`"),
            "{case}: {said:?}"
        );
    }
}

/// F78 — what is said of "every request" counts every answer an environment gave to a
/// request of a scenario, whatever became of the step. A step ends early, and is not
/// compared, when one environment refuses it (and the check made before the run did not show
/// that environment accepting its credentials), is rate limited, answers with a gateway
/// status or does not answer; a request made to clean up is not compared at all. Each was
/// answered all the same. An environment that refused one request and gave the others its one
/// "not found" did not answer every request with one response, and nothing says it did.
#[tokio::test]
async fn every_answer_of_a_run_is_seen_whatever_became_of_its_step() {
    fn api(path: &str) -> Reply {
        match path {
            "/products/1" => document(json!({"id": 1, "name": "one"})),
            "/products/2" => document(json!({"id": 2, "name": "two"})),
            "/orders" => document(json!([{"id": 7}])),
            _ => shop("/gone"),
        }
    }
    let scenarios = requests(&["/products/1", "/products/2", "/orders"]);
    // What the candidate answers `/orders` with, and what becomes of that scenario.
    let early: Vec<(&str, Reply, &str)> = vec![
        (
            "refused, 401",
            reply(401, Some("application/json"), b"{\"error\":\"unauthorized\"}"),
            "inconclusive:credentials_rejected",
        ),
        (
            "refused, 403",
            reply(403, Some("application/json"), b"{\"error\":\"forbidden\"}"),
            "inconclusive:credentials_rejected",
        ),
        ("rate limited", reply(429, None, b""), "inconclusive:rate_limited"),
        (
            "a gateway status",
            reply(503, Some("text/plain"), b"upstream unavailable"),
            "error:gateway_error",
        ),
    ];
    for (case, answer, became) in early {
        let servers = Servers::new(move |side, request| {
            let path = path_of(request);
            match (side, path.as_str()) {
                (Side::Baseline, _) => api(&path),
                (Side::Candidate, "/orders") => answer.clone(),
                // The two product reads get the candidate's one "not found".
                (Side::Candidate, _) => shop("/gone"),
            }
        });
        let report = execute(&config(""), &scenarios, &servers).await;
        let by: std::collections::HashMap<String, String> = verdicts(&report).into_iter().collect();
        assert_eq!(by["GET /orders"], became, "{case}");
        assert_eq!(by["GET /products/1"], "changed:-", "{case}");
        assert_eq!(by["GET /products/2"], "changed:-", "{case}");
        assert_eq!(report.policy.exit_code, exit::CHANGES, "{case}");
        // The candidate answered three requests, one of them otherwise: nothing is said of
        // "all" its requests, and nothing of one and the same response.
        assert!(said_of_an_address(&report).is_empty(), "{case}: {:?}", said_of_an_address(&report));
        assert!(
            !report
                .policy
                .violations
                .iter()
                .chain(&report.policy.warnings)
                .any(|said| said.contains("one and the same response")),
            "{case}: {:?}",
            report.policy
        );
    }

    // The other way round: the candidate answers a request the baseline refuses, and gives
    // the rest its one "not found". It answered one request with a document.
    let servers = Servers::new(|side, request| {
        let path = path_of(request);
        match (side, path.as_str()) {
            (Side::Baseline, "/account") => reply(401, Some("application/json"), b"{\"error\":\"unauthorized\"}"),
            (Side::Baseline, _) => api(&path),
            (Side::Candidate, "/account") => document(json!({"user": "ada"})),
            (Side::Candidate, _) => shop("/gone"),
        }
    });
    let report = execute(
        &config(""),
        &requests(&["/products/1", "/products/2", "/orders", "/account"]),
        &servers,
    )
    .await;
    assert_eq!(report.summary.changed, 3, "{:?}", verdicts(&report));
    assert_eq!(report.policy.exit_code, exit::CHANGES);
    assert!(said_of_an_address(&report).is_empty(), "{:?}", said_of_an_address(&report));

    // An environment that does not answer one request answered the others: what is said
    // counts the requests it answered, and says no more.
    let servers = Servers::new(|side, request| {
        let path = path_of(request);
        match (side, path.as_str()) {
            (Side::Baseline, _) => api(&path),
            (Side::Candidate, "/orders") => no_answer(),
            (Side::Candidate, _) => shop("/gone"),
        }
    });
    let report = execute(&config(""), &scenarios, &servers).await;
    let by: std::collections::HashMap<String, String> = verdicts(&report).into_iter().collect();
    assert_eq!(by["GET /orders"], "error:candidate_unreachable");
    assert_eq!(by["GET /products/1"], "changed:-");
    let said = said_of_an_address(&report);
    assert!(
        said.len() == 1 && said[0].contains("the candidate environment answered all 2 requests, to 2 different addresses"),
        "{said:?}"
    );

    // A request made to clean up, which the candidate answers as the baseline does: it told
    // that request from the reads it answered with "not found".
    let cleaned_up = workflow(
        "name: read two, then sign out\nsteps:\n  - request: GET /products/1\n  - request: GET /products/2\nteardown:\n  - request: DELETE /session\n",
    );
    let servers = Servers::new(|side, request| {
        let path = path_of(request);
        match (side, path.as_str()) {
            (_, "/session") => reply(204, None, b""),
            (Side::Baseline, _) => api(&path),
            (Side::Candidate, _) => shop("/gone"),
        }
    });
    let report = execute(&config(""), &cleaned_up, &servers).await;
    assert_eq!(verdicts(&report)[0].1, "changed:-");
    assert!(said_of_an_address(&report).is_empty(), "{:?}", said_of_an_address(&report));
}

/// F78 — the same for what is said of both environments. A candidate that refuses every
/// create (the baseline accepts them), beside reads that both answer "not found": the
/// baseline answered the creates, so it is not true that both environments answered every
/// request with "not found", and the run does not say that the requests are probably not
/// reaching the API.
#[tokio::test]
async fn both_environments_are_not_said_to_answer_everything_alike_when_one_refused_what_the_other_took() {
    let scenarios = written_requests(&[
        "{ name: create one, method: POST, path: /things, body: { name: one } }",
        "{ name: create two, method: POST, path: /widgets, body: { name: two } }",
        "{ name: missing thing, path: /things/999999 }",
        "{ name: missing widget, path: /widgets/999999 }",
        "{ name: missing order, path: /orders/999999 }",
    ]);
    let servers = Servers::new(|side, request| {
        if request.method.eq_ignore_ascii_case("POST") {
            if side == Side::Baseline {
                reply(201, Some("application/json"), b"{\"id\":1}")
            } else {
                reply(403, Some("application/json"), b"{\"error\":\"forbidden\"}")
            }
        } else {
            shop("/gone")
        }
    });
    let report = execute(&config(""), &scenarios, &servers).await;
    let by: std::collections::HashMap<String, String> = verdicts(&report).into_iter().collect();
    assert_eq!(by["create one"], "inconclusive:credentials_rejected");
    assert_eq!(by["missing thing"], "unchanged:unexpected_error");
    // Nothing matched on a success, so the run is not a pass; what it must not do is give a
    // reason that the report itself contradicts.
    assert_eq!(report.policy.exit_code, exit::INCONCLUSIVE);
    assert!(
        !report
            .policy
            .warnings
            .iter()
            .any(|said| said.contains("both environments answered every request")),
        "{:?}",
        report.policy.warnings
    );

    // Where both do answer everything with one "not found", it is said.
    let dead = Servers::both(|_| shop("/gone"));
    let report = execute(&config(""), &scenarios[2..], &dead).await;
    assert!(
        report
            .policy
            .warnings
            .iter()
            .any(|said| said.contains("both environments answered every request (3 requests to 3 different addresses)")),
        "{:?}",
        report.policy.warnings
    );
}

/// What the run says of an answer names its media type, and a media type is text an
/// environment chose. It is shown in the letters it was sent in, so that a credential an
/// environment echoes there is recognised and withheld like anywhere else. Put into lower
/// case first, it was written out in every message that names the type.
#[tokio::test]
async fn a_media_type_is_shown_as_it_was_sent_so_that_a_secret_echoed_in_it_is_withheld() {
    const TOKEN: &str = "tok_Zq81xWv77LmN0pQrS4tU";
    let raw = format!(
        "version: 1\nenvironments:\n  baseline: {{ url: \"http://baseline.test\", auth: {{ bearer: {TOKEN} }} }}\n  candidate: {{ url: \"http://candidate.test\", auth: {{ bearer: {TOKEN} }} }}\nidentity: {{ discover: 0 }}\n"
    );
    let mut config = Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
    config.execution.preflight = false;
    let written = |report: &Report| {
        let text = serde_json::to_string(report).unwrap();
        let rendered = format!(
            "{text}\n{}\n{}",
            parity_engine::render::markdown(report),
            parity_engine::render::headline(report)
        );
        (rendered.contains(TOKEN), rendered.contains(&TOKEN.to_ascii_lowercase()))
    };

    // The candidate answers everything with one "not found" whose media type is the token.
    let servers = Servers::new(|side, request| {
        if side == Side::Candidate {
            reply(404, Some(&format!("application/{TOKEN}")), b"{\"error\":\"not found\"}")
        } else {
            shop(&path_of(request))
        }
    });
    let report = execute(&config, &requests(&SHOP), &servers).await;
    let said = said_of_an_address(&report);
    assert!(
        said.len() == 1 && said[0].contains("one and the same response (404 Not Found, `application/"),
        "{said:?}"
    );
    assert_eq!(written(&report), (false, false), "{said:?}");

    // Both answer with a page whose media type carries it.
    let servers = Servers::both(|_| reply(200, Some(&format!("text/html+{TOKEN}; charset=utf-8")), PAGE.as_bytes()));
    let report = execute(&config, &requests(&["/users"]), &servers).await;
    assert_eq!(verdicts(&report)[0].1, "inconclusive:not_the_operation");
    let reason = report.scenarios[0].reason.clone().unwrap_or_default();
    assert!(reason.contains("a web page (200, `text/html+"), "{reason}");
    assert_eq!(written(&report), (false, false), "{reason}");

    // A media type that is no secret is shown in the letters it was sent in.
    let servers = Servers::both(|_| reply(200, Some("Text/HTML; charset=UTF-8"), PAGE.as_bytes()));
    let report = execute(&config, &requests(&["/users"]), &servers).await;
    let reason = report.scenarios[0].reason.clone().unwrap_or_default();
    assert!(reason.contains("a web page (200, `Text/HTML`)"), "{reason}");
}

// ───────────────────────────── F89: one environment under both names ─────────────────────────────

/// F89 — baseline and candidate configured as one and the same environment. Every answer is
/// compared with another answer from the same place, which says nothing about a candidate:
/// no scenario is unchanged or changed, the report says why, and the run is not a pass.
#[tokio::test]
async fn one_environment_under_both_names_is_never_a_pass() {
    let raw = "version: 1\nenvironments:\n  baseline: { url: \"http://one.test\" }\n  candidate: { url: \"http://one.test/\" }\nidentity: { discover: 0 }\n";
    let mut same = Config::parse(raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
    same.execution.preflight = false;
    let servers = Servers::both(shop);
    let report = execute(&same, &requests(&SHOP), &servers).await;
    for (name, verdict) in verdicts(&report) {
        assert_eq!(verdict, "inconclusive:same_environment", "{name}");
    }
    assert_eq!(unchanged_on_success(&report), 0);
    assert_eq!(
        (report.policy.exit_code, report.policy.verdict),
        (exit::INCONCLUSIVE, Verdict::Fail)
    );
    assert!(
        report.policy.violations[0].contains("baseline and candidate are one environment: the same address (http://one.test)"),
        "{:?}",
        report.policy.violations
    );
    assert_eq!(headline(&report), "Nothing was compared");
    assert!(
        parity_engine::render::markdown(&report).contains("the same address"),
        "the summary for a pull request says it too"
    );

    // One address reached as two environments (a header that selects the version) is two.
    let raw = "version: 1\nenvironments:\n  baseline: { url: \"http://one.test\" }\n  candidate: { url: \"http://one.test\", headers: { X-Version: next } }\nidentity: { discover: 0 }\n";
    let mut two = Config::parse(raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
    two.execution.preflight = false;
    let report = execute(&two, &requests(&SHOP), &servers).await;
    assert_eq!(unchanged_on_success(&report), 4);
    assert_eq!(report.policy.exit_code, exit::PASS);
}
