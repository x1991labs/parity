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

impl Transport for Servers {
    async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        self.log.lock().unwrap().push((side, request.clone()));
        let answer = (self.handler)(side, request);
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
        assert_ne!(report.policy.exit_code, exit::PASS, "{kind}");
    }
}

/// F59 — a `HEAD` answer has no content: what it promises is its headers. Compared on the
/// status alone it is not a success. With a header named for comparison it is, and a
/// difference in that header is a change.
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

/// F16 — a page is a success where something says a page is the answer: the request's own
/// `Accept` header (kept from a cURL command too), or a recording that saw a page.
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

    let from_curl = curl("curl -H 'Accept: text/html' http://app.example.test/report\n");
    let report = execute(&config(""), &from_curl, &servers).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:success");
    assert!(
        servers
            .sent(Side::Candidate)
            .iter()
            .all(|request| request.headers.iter().any(|(name, value)| name == "accept" && value == "text/html")),
        "the command's own Accept header is what is sent"
    );

    let recorded_page = parse_requests(
        "requests:\n  - { name: Report, path: /report, recorded: { status: 200, type: text/html } }\n",
        Path::new("r.yaml"),
        "r.yaml",
    )
    .unwrap();
    let report = execute(&config(""), &recorded_page, &servers).await;
    assert_eq!(verdicts(&report)[0].1, "unchanged:success");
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
/// Two pages in its place, the same or not, are not the operation; each is counted in the
/// run's warning, and a run of nothing else exits 4.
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

    // Different pages on the two sides: only a promise of JSON makes that "not the operation".
    let servers = Servers::new(|side, request| match (path_of(request).as_str(), side) {
        // The declared 200 of this operation has no content; JSON is what 202 returns.
        ("/under-202-beside-200", _) => reply(202, Some("text/html"), PAGE.as_bytes()),
        (_, Side::Baseline) => reply(200, Some("text/html"), PAGE.as_bytes()),
        _ => reply(200, Some("text/html"), OTHER_PAGE.as_bytes()),
    });
    let report = execute(&config, &scenarios, &servers).await;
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
            .any(|w| w.contains("10 of 10 scenarios were answered with a web page")),
        "{:?}",
        report.policy.warnings
    );
}

/// F29 — where the description names no JSON for the answer (no content at all, or any type
/// with the schema of a string), nothing is promised. The same page from both is still not an
/// API answer unless the description admits a page; two different pages are a change, as
/// before: a page that changed in the candidate is not lost.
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
        said.contains("the description should name `text/html`"),
        "the way out is said: {said}"
    );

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
/// while the other answers them: its address is wrong, or it does not serve the API. That is
/// not "behaviour changed in 4 of 4 scenarios". Which of the two it is cannot be told from
/// the answers, so the scenarios are inconclusive (not environment errors: the environment
/// did answer), the differences stay in the report, and the run says what to check.
#[tokio::test]
async fn one_environment_answering_everything_with_the_same_not_found_is_not_a_change() {
    for wrong in [Side::Baseline, Side::Candidate] {
        let name = if wrong == Side::Baseline { "baseline" } else { "candidate" };
        let servers = Servers::new(move |side, request| {
            if side == wrong {
                shop("/v2/anything")
            } else {
                shop(&path_of(request))
            }
        });
        let report = execute(&config(""), &requests(&SHOP), &servers).await;
        for (scenario, verdict) in verdicts(&report) {
            assert_eq!(verdict, "inconclusive:same_answer_to_everything", "{name} {scenario}");
        }
        assert_eq!(report.summary.changed, 0);
        assert!(report.summary.differences > 0, "what differed is still in the report");
        assert_eq!(
            (report.policy.exit_code, report.policy.verdict),
            (exit::INCONCLUSIVE, Verdict::Fail)
        );
        let said = &report.policy.violations[0];
        assert!(
            said.contains(&format!("the {name} environment answered all 4 requests, to 4 different addresses, with one and the same response (404 Not Found, `application/json`"))
                && said.contains("its URL or base path looks wrong"),
            "{said}"
        );
        assert!(report.scenarios[0]
            .reason
            .as_deref()
            .unwrap_or_default()
            .contains(&format!("environments.{name}.url")));
        assert_eq!(headline(&report), "Nothing was compared");
    }
    // The same with a web page in place of the "not found": a server that is not the API.
    let servers = Servers::new(|side, request| if side == Side::Candidate { page() } else { shop(&path_of(request)) });
    let report = execute(&config(""), &requests(&SHOP), &servers).await;
    assert!(verdicts(&report)
        .iter()
        .all(|(_, verdict)| verdict == "inconclusive:same_answer_to_everything"));
    assert_eq!(report.policy.exit_code, exit::INCONCLUSIVE);
}

/// F78 — the diagnosis does not depend on the answers being the same bytes. An environment at
/// a wrong address answers "not found" to everything, and what that looks like varies: no
/// content at all to a `HEAD` request, a body that repeats the path it was asked for. Every
/// answer being a "not found" (or a page) is what is seen, and what is said.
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
    type NotFound = fn(&str) -> Reply;
    let not_founds: Vec<(&str, NotFound)> = vec![
        ("one document for every address", |_| shop("/v2/anything")),
        ("the path repeated in the body", |path| {
            reply(
                404,
                Some("text/html; charset=utf-8"),
                format!("<pre>Cannot GET /v2{path}</pre>").as_bytes(),
            )
        }),
        ("a page for every address", |_| page()),
    ];
    for (case, not_found) in not_founds {
        for wrong in [Side::Baseline, Side::Candidate] {
            let name = if wrong == Side::Baseline { "baseline" } else { "candidate" };
            let servers = Servers::new(move |side, request| {
                let path = path_of(request);
                if side == wrong {
                    not_found(&path)
                } else {
                    shop(&path)
                }
            });
            let report = execute(&config, &described, &servers).await;
            let mut not_compared = 0;
            for (scenario, verdict) in verdicts(&report) {
                // A `HEAD` request that a page-serving environment answers 200 to, as the API
                // does, has only its status to compare: it matched on that, and is no success.
                if scenario.starts_with("HEAD") && case == "a page for every address" {
                    assert_eq!(verdict, "unchanged:status_only", "{case}, {name}: {scenario}");
                } else {
                    assert_eq!(verdict, "inconclusive:same_answer_to_everything", "{case}, {name}: {scenario}");
                    not_compared += 1;
                }
            }
            assert_eq!(report.summary.changed, 0, "{case}, {name}");
            assert_eq!(unchanged_on_success(&report), 0, "{case}, {name}");
            assert_eq!(
                (report.policy.exit_code, report.policy.verdict),
                (exit::INCONCLUSIVE, Verdict::Fail),
                "{case}, {name}"
            );
            let said = &report.policy.violations[0];
            assert!(
                said.contains(&format!(
                    "the {name} environment answered all 4 requests, to 4 different addresses, with"
                )) && said.contains("its URL or base path looks wrong"),
                "{case}: {said}"
            );
            assert!(
                report.scenarios[0]
                    .reason
                    .as_deref()
                    .unwrap_or_default()
                    .contains(&format!("environments.{name}.url")),
                "{case}, {name}"
            );
            let first_line = if not_compared == 4 {
                "Nothing was compared".to_string()
            } else {
                format!("{not_compared} of 4 scenarios were not compared: one environment answered every request alike")
            };
            assert_eq!(headline(&report), first_line, "{case}, {name}");
        }
    }
    // What is said follows what was seen: "one and the same response" only when it was one.
    let echoing = Servers::new(|side, request| {
        let path = path_of(request);
        if side == Side::Candidate {
            reply(404, Some("text/plain"), format!("Cannot GET /v2{path}").as_bytes())
        } else {
            shop(&path)
        }
    });
    let report = execute(&config, &described, &echoing).await;
    let said = &report.policy.violations[0];
    assert!(
        said.contains("with 404 Not Found and nothing else") && !said.contains("one and the same response"),
        "{said}"
    );
}

/// F78 — when the misaddressed environment and the other agree on something (a page both
/// are asked for), the first line does not say "no behavioural changes" over a run that
/// compared next to nothing: it says what was not compared, and why.
#[tokio::test]
async fn the_first_line_names_a_misaddressed_environment_even_beside_a_match() {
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
    assert_eq!(report.summary.inconclusive, 4);
    assert_eq!(
        (report.policy.exit_code, report.policy.verdict),
        (exit::INCONCLUSIVE, Verdict::Fail)
    );
    assert_eq!(
        headline(&report),
        "4 of 5 scenarios were not compared: one environment answered every request alike"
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
