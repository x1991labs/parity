//! Nothing the engine knows or learns to be a secret is in anything it writes.
//!
//! Every test here plants distinctive values where a deployment has them (a configured
//! credential, a token an environment issues, a member the configuration redacts) and then
//! searches everything that is written from the report: the report itself, the HTML, Markdown
//! and JUnit renderings, the lines the terminal prints, and the copy that is uploaded at each
//! level. The servers are synthetic and say nothing about any product.
//!
//! What they hold the engine to:
//!
//! * A value is withheld by where it came from, wherever it goes: an issued token used in a
//!   later address, header, query or body; a redacted member the identity code quotes.
//! * Redaction never changes what is sent to an environment that the scenario itself directs
//!   there, and never changes a verdict.
//! * The last pass cannot fail open, and cannot damage what a report means.

use parity_engine::config::Config;
use parity_engine::report::{Disclosure, Outcome, ReasonCode, Report};
use parity_engine::runner::{run, RunOptions};
use parity_engine::scenario::{parse_requests, parse_workflows, Scenario};
use parity_engine::transport::{PreparedRequest, RawResponse, Side, Transport, TransportError};
use parity_engine::{render, upload};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

// ───────────────────────────── two synthetic environments ─────────────────────────────

struct Reply {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

fn answer(status: u16, body: Value) -> Reply {
    Reply {
        status,
        headers: vec![("content-type".into(), "application/json".into())],
        body: serde_json::to_vec(&body).unwrap(),
    }
}

#[allow(dead_code)]
fn text(status: u16, body: &str) -> Reply {
    Reply {
        status,
        headers: vec![("content-type".into(), "text/plain".into())],
        body: body.as_bytes().to_vec(),
    }
}

type Handler = dyn Fn(Side, &PreparedRequest) -> Reply + Send + Sync;

struct Api {
    handler: Box<Handler>,
    log: Mutex<Vec<(Side, PreparedRequest)>>,
}

impl Api {
    fn new(handler: impl Fn(Side, &PreparedRequest) -> Reply + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Api {
            handler: Box::new(handler),
            log: Mutex::new(Vec::new()),
        })
    }

    /// Every request an environment received: the address after the host, the headers and the body.
    fn received(&self, side: Side) -> Vec<String> {
        self.log
            .lock()
            .unwrap()
            .iter()
            .filter(|(s, _)| *s == side)
            .map(|(_, r)| {
                format!(
                    "{} {} {:?} {}",
                    r.method,
                    address(&r.url),
                    r.headers,
                    String::from_utf8_lossy(r.body.as_deref().unwrap_or_default())
                )
            })
            .collect()
    }

    fn addresses(&self, side: Side) -> Vec<String> {
        self.log
            .lock()
            .unwrap()
            .iter()
            .filter(|(s, _)| *s == side)
            .map(|(_, r)| format!("{} {}", r.method, address(&r.url)))
            .collect()
    }
}

/// The path and query of a URL.
fn address(url: &str) -> &str {
    url.split("://")
        .nth(1)
        .and_then(|rest| rest.find('/').map(|at| &rest[at..]))
        .unwrap_or("/")
}

fn path(request: &PreparedRequest) -> &str {
    address(&request.url).split('?').next().unwrap_or("/")
}

impl Transport for Api {
    async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        self.log.lock().unwrap().push((side, request.clone()));
        let reply = (self.handler)(side, request);
        Ok(RawResponse {
            status: reply.status,
            headers: reply.headers,
            body: reply.body,
            duration: Duration::from_millis(1),
        })
    }
}

fn config_from(raw: &str, env: &[(&str, &str)]) -> Config {
    let env: Vec<(String, String)> = env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    let mut config = Config::parse(raw, Path::new("parity.yaml"), PathBuf::from("."), &|name| {
        env.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone())
    })
    .unwrap();
    // The credential check has its own tests and would add requests here.
    config.execution.preflight = false;
    config
}

fn config(extra: &str) -> Config {
    config_from(
        &format!(
            "version: 1\nenvironments:\n  baseline: {{ url: \"http://baseline.test\" }}\n  candidate: {{ url: \"http://candidate.test\" }}\nexecution: {{ nondeterminism_check: off }}\n{extra}"
        ),
        &[],
    )
}

fn workflows(yaml: &str) -> Vec<Scenario> {
    parse_workflows(yaml, Path::new("w.yaml"), "w.yaml").unwrap()
}

async fn compare(config: &Config, scenarios: &[Scenario], api: &Arc<Api>) -> Report {
    run(
        config,
        scenarios,
        api.as_ref(),
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap()
}

/// The scenarios an OpenAPI description generates.
fn described(document: &str, config: &Config) -> Vec<Scenario> {
    let root: Value = serde_yaml_ng::from_str(document).unwrap();
    parity_engine::sources::openapi::generate(
        &root,
        "openapi.yaml",
        &config.generation,
        &parity_engine::sources::openapi::Filter::default(),
        &[],
    )
    .unwrap()
}

// ───────────────────────────── everything that is written ─────────────────────────────

/// Everything that is written from a report, by name.
fn written(report: &Report) -> Vec<(String, String)> {
    let mut out = vec![
        ("report.json".to_string(), serde_json::to_string_pretty(report).unwrap()),
        ("html".to_string(), render::html(report)),
        ("markdown".to_string(), render::markdown(report)),
        ("junit".to_string(), render::junit(report)),
    ];
    // What the terminal prints is made of these.
    let mut terminal = vec![render::headline(report)];
    terminal.extend(render::identity_lines(report));
    terminal.extend(render::proposal_lines(report, usize::MAX));
    terminal.extend(render::state_line(report));
    terminal.extend(report.policy.violations.iter().cloned());
    terminal.extend(report.policy.warnings.iter().cloned());
    for scenario in &report.scenarios {
        terminal.push(render::annotation(scenario));
        terminal.push(scenario.name.clone());
        terminal.extend(scenario.reason.clone());
        for step in &scenario.steps {
            terminal.extend(step.reason.clone());
            terminal.extend(step.differences.iter().map(|d| d.message.clone()));
        }
    }
    out.push(("terminal".to_string(), terminal.join("\n")));
    for level in [Disclosure::Full, Disclosure::Differences, Disclosure::Outline] {
        out.push((
            format!("upload at `{}`", level.as_str()),
            serde_json::to_string(&upload::disclose(report, level)).unwrap(),
        ));
    }
    out
}

/// A percent-encoded text with its escapes in lower case (`%2F` as `%2f`), as some servers
/// write them. The text itself keeps its case.
fn lower_escapes(encoded: &str) -> String {
    let mut out = String::with_capacity(encoded.len());
    let mut rest = encoded;
    while let Some(at) = rest.find('%') {
        out.push_str(&rest[..at]);
        let end = (at + 3).min(rest.len());
        out.push_str(&rest[at..end].to_ascii_lowercase());
        rest = &rest[end..];
    }
    out.push_str(rest);
    out
}

/// The spellings a value travels in.
fn spellings(secret: &str) -> Vec<String> {
    use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
    let encoded = utf8_percent_encode(secret, NON_ALPHANUMERIC).to_string();
    let form: String = url::form_urlencoded::byte_serialize(secret.as_bytes()).collect();
    let json = serde_json::to_string(secret).unwrap();
    let mut out = vec![
        secret.to_string(),
        lower_escapes(&encoded),
        encoded,
        form,
        json[1..json.len() - 1].to_string(),
    ];
    out.sort();
    out.dedup();
    out
}

/// Where a value is written, in any spelling.
fn found(report: &Report, secret: &str) -> Vec<String> {
    let forms = spellings(secret);
    written(report)
        .into_iter()
        .filter(|(_, text)| forms.iter().any(|form| text.contains(form.as_str())))
        .map(|(name, _)| name)
        .collect()
}

#[track_caller]
fn assert_nowhere(report: &Report, secrets: &[&str]) {
    for secret in secrets {
        let places = found(report, secret);
        assert!(
            places.is_empty(),
            "`{secret}` is written in: {}\n{}",
            places.join(", "),
            serde_json::to_string_pretty(report).unwrap()
        );
    }
}

fn scenario<'a>(report: &'a Report, name: &str) -> &'a parity_engine::report::ScenarioResult {
    report.scenarios.iter().find(|s| s.name.starts_with(name)).unwrap_or_else(|| {
        panic!(
            "no scenario `{name}` among {:?}",
            report.scenarios.iter().map(|s| &s.name).collect::<Vec<_>>()
        )
    })
}

/// What decides a result: each scenario's outcome and reason code, and the policy's.
fn verdicts(report: &Report) -> Vec<String> {
    let mut out: Vec<String> = report
        .scenarios
        .iter()
        .map(|s| {
            format!(
                "{}: {:?} {:?} {:?} {}",
                s.name,
                s.outcome,
                s.reason_code,
                s.matched,
                s.steps
                    .iter()
                    .flat_map(|step| &step.differences)
                    .map(|d| format!("{}:{:?}:{:?}", d.path, d.kind, d.unsettled))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        })
        .collect();
    out.push(format!("exit {} {:?}", report.policy.exit_code, report.summary));
    out
}

// ───────────────────────────── a secret issued during a workflow (F13) ─────────────────────────────

const TOKEN_B: &str = "RESETTOKb-7a7a8b8b9c9c0d0d";
const TOKEN_C: &str = "RESETTOKc-1e1e2f2f3a3a4b4b";

/// An application that issues a reset token and is then given it back at four places: a path
/// segment, a header nobody lists, a query parameter nobody lists, a member of a body.
fn reset_api(token_b: &'static str, token_c: &'static str) -> Arc<Api> {
    Api::new(move |side, request| {
        let token = if side == Side::Baseline { token_b } else { token_c };
        match path(request) {
            "/password/reset" => {
                let mut reply = answer(200, json!({"reset_token": token, "expires_in": 600}));
                reply.headers.push(("x-auth-token".into(), token.into()));
                reply
            }
            _ => answer(200, json!({"ok": true})),
        }
    })
}

fn reset_flow(variable: &str, from: &str) -> Vec<Scenario> {
    workflows(&format!(
        "name: reset a password\nsteps:\n  - id: issue\n    request: POST /password/reset\n    extract:\n      {variable}: {from}\n  - id: open\n    request: GET /reset/{{{{{variable}}}}}\n  - id: confirm\n    request: {{ method: POST, path: /confirm, headers: {{ X-Reset: \"{{{{{variable}}}}}\" }} }}\n  - id: verify\n    request: {{ method: GET, path: /verify, query: {{ code: \"{{{{{variable}}}}}\" }} }}\n  - id: finish\n    request: {{ method: POST, path: /finish, body: {{ code: \"{{{{{variable}}}}}\", note: \"for {{{{{variable}}}}} only\" }} }}\n"
    ))
}

/// F13 (a): the token an environment issued under a redacted member is used in a path, a
/// header, a query parameter and a body. It was sent to each environment at all four places,
/// and is written at none of them, nor anywhere else.
#[tokio::test]
async fn an_issued_secret_is_withheld_wherever_a_later_step_uses_it() {
    let api = reset_api(TOKEN_B, TOKEN_C);
    let report = compare(&config(""), &reset_flow("reset_token", "$.reset_token"), &api).await;
    // Each environment was given its own token back, at every place the workflow uses it.
    for (side, token, other) in [(Side::Baseline, TOKEN_B, TOKEN_C), (Side::Candidate, TOKEN_C, TOKEN_B)] {
        let received = api.received(side).join("\n");
        assert!(received.contains(&format!("GET /reset/{token}")), "{received}");
        assert!(received.contains(&format!("(\"x-reset\", \"{token}\")")), "{received}");
        assert!(received.contains(&format!("GET /verify?code={token}")), "{received}");
        assert!(received.contains(&format!("\"code\":\"{token}\"")), "{received}");
        assert!(!received.contains(other), "one environment's token was sent to the other");
    }
    assert_nowhere(&report, &[TOKEN_B, TOKEN_C]);
    // And what is written says where a value was withheld, instead of leaving a hole.
    let steps = &report.scenarios[0].steps;
    let request = |index: usize| steps[index].candidate.as_ref().unwrap().request.as_ref().unwrap();
    assert_eq!(request(1).url, "http://candidate.test/reset/[REDACTED]");
    assert_eq!(request(2).headers["x-reset"], "[REDACTED]");
    assert_eq!(request(3).url, "http://candidate.test/verify?code=%5BREDACTED%5D");
    assert_eq!(request(4).body, Some(json!({"code": "[REDACTED]", "note": "for [REDACTED] only"})));
    let extracted = steps[0].extracted.as_ref().unwrap();
    assert_eq!(extracted.baseline["reset_token"], json!("[REDACTED]"));
    assert_eq!(extracted.candidate["reset_token"], json!("[REDACTED]"));
}

/// F13 (b): the variable has an ordinary name. What marks the value is the place it was taken
/// from, so it is withheld all the same, `extracted` included.
#[tokio::test]
async fn a_value_taken_from_a_redacted_place_is_withheld_whatever_the_variable_is_called() {
    let api = reset_api(TOKEN_B, TOKEN_C);
    let report = compare(&config(""), &reset_flow("code", "$.reset_token"), &api).await;
    assert_nowhere(&report, &[TOKEN_B, TOKEN_C]);
    let extracted = report.scenarios[0].steps[0].extracted.as_ref().unwrap();
    assert_eq!(extracted.baseline["code"], json!("[REDACTED]"));
}

/// F13 (d): the value is taken from a response header that is redacted by its name.
#[tokio::test]
async fn a_value_taken_from_a_redacted_header_is_withheld() {
    let api = reset_api(TOKEN_B, TOKEN_C);
    let report = compare(&config(""), &reset_flow("session", "{ header: x-auth-token }"), &api).await;
    assert!(api.received(Side::Candidate).join("\n").contains(&format!("GET /reset/{TOKEN_C}")));
    assert_nowhere(&report, &[TOKEN_B, TOKEN_C]);
    assert_eq!(
        report.scenarios[0].steps[0].extracted.as_ref().unwrap().candidate["session"],
        json!("[REDACTED]")
    );
}

/// F13 (d), the repair: a header nobody lists whose own name reads as a credential's
/// (`X-Session-Token`). What an environment returns under it is withheld like the value of a
/// listed header, where it is returned and wherever a later step uses it; a header that is
/// named as nothing of the kind (`X-Request-Id`) is shown.
#[tokio::test]
async fn a_header_named_as_a_credential_is_withheld_without_being_listed() {
    let api = Api::new(|side, request| {
        let token = if side == Side::Baseline { TOKEN_B } else { TOKEN_C };
        let mut reply = answer(200, json!({"asked": address(&request.url), "ok": true}));
        if path(request) == "/sessions" {
            reply.headers.push(("x-session-token".into(), token.into()));
            reply.headers.push(("x-request-id".into(), "req-00000001".into()));
        }
        reply
    });
    let scenarios = workflows(
        "name: a session\nsteps:\n  - id: open\n    request: POST /sessions\n    extract:\n      session: { header: x-session-token }\n  - id: use\n    request: { method: GET, path: \"/items/{{session}}\", headers: { X-Three: \"{{session}}\" } }\n",
    );
    let report = compare(&config("report: { include_unchanged_bodies: true }\n"), &scenarios, &api).await;
    assert!(api.received(Side::Candidate).join("\n").contains(&format!("GET /items/{TOKEN_C}")));
    assert_nowhere(&report, &[TOKEN_B, TOKEN_C]);
    let open = report.scenarios[0].steps[0].baseline.as_ref().unwrap().response.as_ref().unwrap();
    assert_eq!(open.headers["x-session-token"], "[REDACTED]");
    assert_eq!(open.headers["x-request-id"], "req-00000001");
    assert_eq!(report.scenarios[0].outcome, Outcome::Unchanged, "{:?}", verdicts(&report));
}

/// F13 (e), F54: a token made of the characters that are escaped in an address. In a path it
/// travels percent-encoded, in a query form-encoded; neither spelling is written.
#[tokio::test]
async fn a_secret_is_withheld_in_every_spelling_it_travels_in() {
    const B: &str = "Hk/7d+Pq=ZX hh&bXBsZQ4567";
    const C: &str = "Qz/9f+Rs=YW 55&dGhpbmc890";
    let api = reset_api(B, C);
    let report = compare(&config(""), &reset_flow("code", "$.reset_token"), &api).await;
    let received = api.received(Side::Baseline).join("\n");
    assert!(
        received.contains("GET /reset/Hk%2F7d%2BPq%3DZX%20hh%26bXBsZQ4567"),
        "the token was not sent in the path: {received}"
    );
    assert!(received.contains("code=Hk%2F7d%2BPq%3DZX+hh%26bXBsZQ4567"), "{received}");
    assert_nowhere(&report, &[B, C]);
}

/// F13 (c), F12 note 6: no workflow was written. The description says a token is issued and
/// that the resource is addressed by it; the generated chain extracts it and reads it back.
/// The token is in no `extracted` and in no recorded address.
#[tokio::test]
async fn a_generated_chain_that_addresses_a_resource_by_its_secret_does_not_write_it() {
    let document = "openapi: 3.0.3\ninfo: { title: t, version: '1' }\npaths:\n  /invitations:\n    post:\n      requestBody:\n        content:\n          application/json:\n            schema: { type: object, properties: { email: { type: string, example: someone@example.test } } }\n      responses:\n        '201':\n          description: created\n          content:\n            application/json:\n              schema: { type: object, properties: { token: { type: string }, email: { type: string } } }\n  /invitations/{token}:\n    get:\n      parameters:\n        - { name: token, in: path, required: true, schema: { type: string }, example: made-up }\n      responses: { '200': { description: ok } }\n    delete:\n      parameters:\n        - { name: token, in: path, required: true, schema: { type: string }, example: made-up }\n      responses: { '204': { description: gone } }\n";
    let config = config("generation: { variations: [valid], random_valid: 0 }\n");
    let counter = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let issued: Arc<Mutex<Vec<String>>> = Arc::default();
    let api = {
        let issued = issued.clone();
        Api::new(move |side, request| match (request.method.as_str(), path(request)) {
            ("POST", "/invitations") => {
                let n = counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let token = format!(
                    "inv{}x{:08x}f62bba93b",
                    if side == Side::Baseline { "b" } else { "c" },
                    n * 7919 + 13
                );
                issued.lock().unwrap().push(token.clone());
                answer(201, json!({"token": token, "email": "someone@example.test"}))
            }
            ("DELETE", _) => Reply {
                status: 204,
                headers: Vec::new(),
                body: Vec::new(),
            },
            (_, p) if p.starts_with("/invitations/") => answer(200, json!({"email": "someone@example.test", "state": "pending"})),
            _ => answer(404, json!({"error": "not found"})),
        })
    };
    let report = compare(&config, &described(document, &config), &api).await;
    let issued = issued.lock().unwrap().clone();
    assert!(issued.len() >= 2, "nothing was issued: {:?}", verdicts(&report));
    // The chain did use the token: the read-back reached the item.
    assert!(
        api.addresses(Side::Baseline)
            .iter()
            .any(|line| line.starts_with("GET /invitations/invb")),
        "{:?}",
        api.addresses(Side::Baseline)
    );
    let tokens: Vec<&str> = issued.iter().map(String::as_str).collect();
    assert_nowhere(&report, &tokens);
    let json = serde_json::to_string(&report).unwrap();
    assert!(
        json.contains("/invitations/[REDACTED]"),
        "the address should say a value was withheld"
    );
}

/// F13 (h): an ordinary identifier is not a secret. It stays readable in addresses and in
/// `extracted`, as round 2 item 4 requires ("show the original and resolved requests").
#[tokio::test]
async fn an_ordinary_identifier_stays_visible() {
    let api = Api::new(|side, request| match path(request) {
        "/orders" => answer(201, json!({"id": if side == Side::Baseline { "ord_b_1042" } else { "ord_c_7731" }})),
        _ => answer(200, json!({"state": "open"})),
    });
    let scenarios = workflows(
        "name: an order\nsteps:\n  - request: POST /orders\n    extract: { order_id: $.id }\n  - request: GET /orders/{{order_id}}\n",
    );
    let report = compare(&config(""), &scenarios, &api).await;
    let json = serde_json::to_string(&report).unwrap();
    assert!(json.contains("http://candidate.test/orders/ord_c_7731"), "{json}");
    assert_eq!(
        report.scenarios[0].steps[0].extracted.as_ref().unwrap().baseline["order_id"],
        json!("ord_b_1042")
    );
    assert_eq!(report.scenarios[0].outcome, Outcome::Unchanged, "{:?}", verdicts(&report));
}

/// F13 (j): the control. The token is used only where a name already covers it, and that
/// behaves as it did.
#[tokio::test]
async fn a_secret_used_under_names_that_are_redacted_is_withheld_as_before() {
    let api = reset_api(TOKEN_B, TOKEN_C);
    let scenarios = workflows(
        "name: reset a password\nsteps:\n  - request: POST /password/reset\n    extract: { reset_token: $.reset_token }\n  - request: { method: GET, path: /verify, query: { token: \"{{reset_token}}\" }, headers: { Authorization: \"Bearer {{reset_token}}\" } }\n  - request: { method: POST, path: /finish, body: { reset_token: \"{{reset_token}}\" } }\n",
    );
    let report = compare(&config(""), &scenarios, &api).await;
    assert!(api.received(Side::Candidate).join("\n").contains(&format!("token={TOKEN_C}")));
    assert_nowhere(&report, &[TOKEN_B, TOKEN_C]);
}

/// F13 (f): withholding decides nothing. With a fault planted at the secret and beside it, the
/// outcomes, reason codes, counts and exit code are what the comparison of the real values
/// gives: two different secrets are unsettled (never equal), a changed neighbour is a change.
#[tokio::test]
async fn withholding_a_value_changes_no_verdict() {
    for (fault, expected) in [
        // Nothing planted: each environment's own token is unsettled, the rest is equal.
        ("none", (Outcome::Inconclusive, Some(ReasonCode::RuleNeeded))),
        // The candidate stops issuing a token.
        ("missing", (Outcome::Changed, None)),
        // The candidate issues a number where the baseline issues a string.
        ("type", (Outcome::Changed, None)),
        // The member beside the token changes.
        ("beside", (Outcome::Changed, None)),
    ] {
        let api = Api::new(move |side, request| {
            let candidate = side == Side::Candidate;
            match path(request) {
                "/password/reset" => {
                    let mut body = json!({"reset_token": if candidate { TOKEN_C } else { TOKEN_B }, "expires_in": 600});
                    match (candidate, fault) {
                        (true, "missing") => {
                            body.as_object_mut().unwrap().remove("reset_token");
                        }
                        (true, "type") => body["reset_token"] = json!(123456789012345678u64),
                        (true, "beside") => body["expires_in"] = json!(601),
                        _ => {}
                    }
                    answer(200, body)
                }
                _ => answer(200, json!({"ok": true})),
            }
        });
        let scenarios = workflows("name: reset a password\nsteps:\n  - request: POST /password/reset\n    extract: { code: { path: $.reset_token, correlate: false } }\n  - request: GET /status\n");
        let report = compare(&config(""), &scenarios, &api).await;
        let result = &report.scenarios[0];
        assert_eq!((result.outcome, result.reason_code), expected, "{fault}: {:?}", verdicts(&report));
        assert_nowhere(&report, &[TOKEN_B, TOKEN_C]);
        if fault == "beside" {
            let differences = &result.steps[0].differences;
            assert!(
                differences.iter().any(|d| d.path == "$.expires_in" && d.unsettled.is_none()),
                "the change beside the secret is reported: {:?}",
                verdicts(&report)
            );
        }
    }
}

/// F13 (g), F90: values that are words of the report itself sit under names that mark them as
/// secrets, and a configured credential is such a word too. The report still means what it
/// meant: outcomes, kinds, paths and identifiers are intact, and nothing is blanked that is
/// merely equal to a short or common value.
#[tokio::test]
async fn common_words_and_short_values_under_secret_names_damage_nothing() {
    let api = Api::new(|side, request| {
        let candidate = side == Side::Candidate;
        match path(request) {
            "/account" => answer(
                200,
                json!({
                    "id": 1,
                    "token": "1",
                    "password": if candidate { "unchanged" } else { "changed" },
                    "secret": "secret",
                    "api_key": "string",
                    "access_token": "password",
                    "client_secret": true,
                    "card_number": 12345,
                    "private_key": "abc",
                    "status": if candidate { "inconclusive" } else { "unchanged" },
                    "count": 1,
                }),
            ),
            _ => answer(200, json!({"value_changed": "unchanged", "kind": "secret", "n": 1})),
        }
    });
    let scenarios = workflows("workflows:\n  - name: account\n    steps:\n      - request: GET /account\n  - name: words\n    steps:\n      - request: GET /words/1\n");
    // The credential in use is the word `secret`; another is an ordinary key.
    let config = config_from(
        "version: 1\nenvironments:\n  baseline: { url: \"http://baseline.test\", auth: { bearer: secret } }\n  candidate: { url: \"http://candidate.test\", auth: { bearer: \"${OTHER}\" } }\nexecution: { nondeterminism_check: off }\nreport: { include_unchanged_bodies: true }\n",
        &[("OTHER", "TENANTKEY-9f8e7d6c5b4a3928")],
    );
    let report = compare(&config, &scenarios, &api).await;
    assert_nowhere(&report, &["TENANTKEY-9f8e7d6c5b4a3928"]);
    // The report reads back as itself, with what it decided intact.
    let reread = Report::from_json(&serde_json::to_string(&report).unwrap()).unwrap();
    assert_eq!(reread, report);
    let account = scenario(&report, "account");
    assert_eq!(account.outcome, Outcome::Changed, "{:?}", verdicts(&report));
    let status = account.steps[0].differences.iter().find(|d| d.path == "$.status").unwrap();
    assert_eq!(status.baseline, Some(json!("unchanged")));
    assert_eq!(status.candidate, Some(json!("inconclusive")));
    assert!(status.id.starts_with("d_") && status.id.len() == 26, "{}", status.id);
    let password = account.steps[0].differences.iter().find(|d| d.path == "$.password").unwrap();
    assert!(password.redacted && password.unsettled == Some(parity_engine::diff::Unsettled::Secret));
    assert_eq!(scenario(&report, "words").outcome, Outcome::Unchanged);
    // Nothing else that happens to hold `1`, `abc`, `string`, `password` or `unchanged` was blanked.
    let body = account.steps[0]
        .baseline
        .as_ref()
        .unwrap()
        .response
        .as_ref()
        .unwrap()
        .body
        .clone()
        .unwrap();
    assert_eq!(body["id"], json!(1));
    assert_eq!(body["count"], json!(1));
    assert_eq!(body["status"], json!("unchanged"));
    assert_eq!(body["token"], json!("[REDACTED]"));
    let words = scenario(&report, "words").steps[0].baseline.as_ref().unwrap();
    assert_eq!(words.request.as_ref().unwrap().url, "http://baseline.test/words/1");
    assert_eq!(
        words.response.as_ref().unwrap().body,
        Some(json!({"value_changed": "unchanged", "kind": "[REDACTED]", "n": 1})),
        "only the configured credential, the word `secret`, is searched for"
    );
}

/// F13 (i): which scenario finishes first decides nothing. The same run, eight scenarios at a
/// time, gives the same report every time: the same redaction and the same difference ids.
#[tokio::test]
async fn the_same_run_writes_the_same_report_whatever_finishes_first() {
    let mut yaml = String::from("workflows:\n");
    for n in 0..24 {
        yaml.push_str(&format!(
            "  - name: flow {n}\n    steps:\n      - request: GET /issue/{n}\n        extract: {{ code: $.token }}\n      - request: GET /echo/{n}\n      - request: GET /use/{{{{code}}}}\n"
        ));
    }
    let scenarios = workflows(&yaml);
    let mut config = config("");
    config.execution.concurrency = 8;
    let mut seen: Vec<String> = Vec::new();
    for _ in 0..6 {
        let api = Api::new(|side, request| {
            let side_letter = if side == Side::Baseline { "b" } else { "c" };
            let p = path(request);
            let n: usize = p.rsplit('/').next().and_then(|n| n.parse().ok()).unwrap_or(0);
            if p.starts_with("/issue/") {
                answer(200, json!({"token": format!("TOK{side_letter}-{:016x}", n * 2654435761 + 97)}))
            } else if p.starts_with("/echo/") {
                // Another scenario's token, repeated under an ordinary name: a difference whose
                // values are secrets some other scenario learned.
                let other = (n + 5) % 24;
                answer(
                    200,
                    json!({"note": format!("issued TOK{side_letter}-{:016x} earlier", other * 2654435761 + 97), "side": side_letter}),
                )
            } else {
                answer(200, json!({"ok": true}))
            }
        });
        let report = compare(&config, &scenarios, &api).await;
        let mut value = serde_json::to_value(&report).unwrap();
        // What differs between any two runs by construction: when, how long, and the run's own id.
        for key in ["id", "started_at", "finished_at", "duration_ms", "nonce"] {
            value["run"].as_object_mut().unwrap().remove(key);
        }
        let text = regex_free_strip_durations(&value);
        assert!(!text.contains("TOKb-") && !text.contains("TOKc-"), "a token is written");
        seen.push(text);
    }
    for other in &seen[1..] {
        assert_eq!(&seen[0], other, "two identical runs wrote different reports");
    }
}

/// A report as text, without the timings.
fn regex_free_strip_durations(value: &Value) -> String {
    fn strip(value: &mut Value) {
        match value {
            Value::Object(map) => {
                map.remove("duration_ms");
                map.values_mut().for_each(strip);
            }
            Value::Array(items) => items.iter_mut().for_each(strip),
            _ => {}
        }
    }
    let mut value = value.clone();
    strip(&mut value);
    serde_json::to_string(&value).unwrap()
}

/// F13 (v5): no variable is involved. An environment returns a token under a redacted member
/// and repeats it under an ordinary one, in a link. The difference there is reported, and its
/// values do not carry the token: not in the report, not in the default upload.
#[tokio::test]
async fn a_secret_an_environment_repeats_under_another_name_is_withheld_there_too() {
    let api = Api::new(|side, _| {
        let token = if side == Side::Baseline { TOKEN_B } else { TOKEN_C };
        answer(
            200,
            json!({"reset_token": token, "link": format!("https://app.example.test/reset/{token}?from=mail")}),
        )
    });
    let scenarios = workflows("name: a link\nsteps:\n  - request: GET /password/link\n");
    let report = compare(&config(""), &scenarios, &api).await;
    assert_nowhere(&report, &[TOKEN_B, TOKEN_C]);
    let link = report.scenarios[0].steps[0]
        .differences
        .iter()
        .find(|d| d.path == "$.link")
        .unwrap();
    assert_eq!(link.baseline, Some(json!("https://app.example.test/reset/[REDACTED]?from=mail")));
    // The two links are different values, and are still reported as such.
    assert_eq!(report.scenarios[0].outcome, Outcome::Changed, "{:?}", verdicts(&report));
}

// ───────────────────────────── a secret in a list, and the item it would address (F12) ─────────────────────────────

fn list_document(collection: &str, parameter: &str) -> String {
    format!(
        "openapi: 3.0.3\ninfo: {{ title: t, version: '1' }}\npaths:\n  /{collection}:\n    get:\n      responses: {{ '200': {{ description: ok }} }}\n  /{collection}/{{{parameter}}}:\n    get:\n      parameters:\n        - {{ name: {parameter}, in: path, required: true, schema: {{ type: string }}, example: made-up }}\n      responses: {{ '200': {{ description: ok }} }}\n"
    )
}

const LISTED_B: &str = "Zq7hT2mV9xLp4Rw8Kd3Nf6Yb";
const LISTED_C: &str = "Ws5jU8nB1cMq6Tx0Ha4Gd2Ke";

/// A list whose items carry `member`, each environment's own value, and an item route that
/// answers whatever it is asked for.
fn listing(member: &'static str) -> Arc<Api> {
    listing_with(member, false)
}

/// The same; `shared` gives both environments the same value (one installation's data,
/// copied) and items that have no `id`: the member is all that identifies them.
fn listing_with(member: &'static str, shared: bool) -> Arc<Api> {
    Api::new(move |side, request| {
        let value = if side == Side::Baseline || shared { LISTED_B } else { LISTED_C };
        let p = path(request);
        if p.matches('/').count() == 1 {
            let mut item = json!({"id": 1, "name": "ci", "label": "one"});
            if shared {
                item.as_object_mut().unwrap().remove("id");
            }
            item[member] = json!(value);
            answer(200, json!([item]))
        } else {
            answer(200, json!({"id": 1, "name": "ci", "label": "one"}))
        }
    })
}

/// F12: an item is addressed by a member the engine treats as a secret, by its built-in name,
/// by `redaction.fields` or by `redaction.paths`. The value is not put in an address: no
/// request carries it, nothing written holds it, and the operation is reported as not
/// covered, with the reason. It is never a successful match.
#[tokio::test]
async fn a_redacted_member_of_a_listed_item_is_never_put_in_an_address() {
    for (collection, parameter, member, extra) in [
        ("tokens", "token", "token", ""),
        ("accounts", "password", "password", ""),
        ("keys", "api_key", "api_key", ""),
        ("keys", "apiKey", "apiKey", ""),
        ("sessions", "access_token", "access_token", ""),
        ("invites", "Token", "token", ""),
        ("accounts", "iban", "iban", "redaction: { fields: [iban] }\n"),
        ("users", "email", "email", "redaction: { paths: [\"$[*].email\", \"$.email\"] }\n"),
        // The second arm: the configuration names the secret member as the identifier, and
        // the two environments hold the same data, so the items are known to be the same.
        ("tokens", "id", "token", "identity: { fields: [id, token] }\n"),
    ] {
        let case = format!("/{collection}/{{{parameter}}} from `{member}` {extra}");
        let config = config(&format!("generation: {{ variations: [valid], random_valid: 0 }}\n{extra}"));
        let api = listing_with(member, extra.starts_with("identity"));
        let report = compare(&config, &described(&list_document(collection, parameter), &config), &api).await;
        for side in [Side::Baseline, Side::Candidate] {
            let sent = api.addresses(side).join("\n");
            for value in [LISTED_B, LISTED_C] {
                assert!(!sent.contains(value), "{case}: the value was sent in an address: {sent}");
            }
        }
        assert_nowhere(&report, &[LISTED_B, LISTED_C]);
        let item = scenario(&report, &format!("GET /{collection}/{{"));
        assert_eq!(
            (item.outcome, item.reason_code),
            (Outcome::Inconclusive, Some(ReasonCode::PrerequisiteMissing)),
            "{case}: {:?}",
            verdicts(&report)
        );
        assert!(item.reason.as_deref().unwrap().contains("redacted"), "{case}: {:?}", item.reason);
        assert_eq!(item.matched, None, "{case}: it is not a match of any kind");
        assert!(item.steps.is_empty(), "{case}: nothing was sent, so there is no exchange to show");
    }
}

/// F12, the controls: a parameter that names an ordinary member is still filled from it, and
/// one named as an identifier is still filled from the identifier, beside a secret member.
#[tokio::test]
async fn an_ordinary_member_still_fills_the_parameter_it_names() {
    for (collection, parameter, expected) in [
        ("users", "name", "GET /users/ci"),
        ("tokens", "id", "GET /tokens/1"),
        ("tokens", "token_id", "GET /tokens/1"),
    ] {
        let config = config("generation: { variations: [valid], random_valid: 0 }\n");
        let api = listing("token");
        let report = compare(&config, &described(&list_document(collection, parameter), &config), &api).await;
        assert!(
            api.addresses(Side::Candidate).contains(&expected.to_string()),
            "/{collection}/{{{parameter}}}: {:?}",
            api.addresses(Side::Candidate)
        );
        let item = scenario(&report, &format!("GET /{collection}/{{"));
        assert_eq!(item.outcome, Outcome::Unchanged, "{:?}", verdicts(&report));
        assert_nowhere(&report, &[LISTED_B, LISTED_C]);
    }
}

// ───────────────────────────── a redacted member and the identity code (F40) ─────────────────────────────

const EMAIL_A: &str = "ada.lovelace@corp.example";
const EMAIL_B: &str = "bob.builder@corp.example";
const BADGE_B: &str = "BADGEb-4f9a1c7e2d";
const BADGE_C: &str = "BADGEc-8b3e6d0a5f";

/// Two installations with the same two people, each under its own identifier and its own
/// badge number; a project that reads one user by the baseline's identifier.
fn people(wrong_reference: bool, duplicate_email: bool) -> Arc<Api> {
    Api::new(move |side, request| {
        let b = side == Side::Baseline;
        let user = |n: usize| {
            let (id, badge) = match (b, n) {
                (true, 1) => ("usr_b_0001", BADGE_B.to_string()),
                (true, _) => ("usr_b_0002", format!("{BADGE_B}x2")),
                (false, 1) => ("usr_c_9001", BADGE_C.to_string()),
                (false, _) => ("usr_c_9002", format!("{BADGE_C}x2")),
            };
            json!({
                "id": id,
                "email": if n == 1 || duplicate_email { EMAIL_A } else { EMAIL_B },
                "name": if n == 1 { "Ada" } else { "Bob" },
                "badge_id": badge,
            })
        };
        match path(request) {
            "/users" => answer(200, json!([user(1), user(2)])),
            "/users/usr_b_0001" | "/users/usr_c_9001" => answer(200, user(1)),
            "/team" => {
                let owner = match (b, wrong_reference) {
                    (true, _) => "usr_b_0001",
                    (false, false) => "usr_c_9001",
                    (false, true) => "usr_c_9002",
                };
                answer(200, json!({"name": "core", "owner": owner}))
            }
            _ => answer(404, json!({"error": "not found"})),
        }
    })
}

fn people_scenarios() -> Vec<Scenario> {
    workflows(
        "workflows:\n  - name: users\n    steps:\n      - request: GET /users\n  - name: one user\n    steps:\n      - request: GET /users/usr_b_0001\n  - name: team\n    steps:\n      - request: GET /team\n",
    )
}

const BY_EMAIL: &str = "identity:\n  resources:\n    - { name: users, request: GET /users, key: [email] }\n";

/// F40: the member a resource is keyed on is listed under `redaction.paths`. The pair is
/// still made (comparison runs on the real values), and the value it was made on is written
/// nowhere: not in the label, the basis, the resolved request, the terminal's lines, the
/// Markdown, or an upload. The same holds when the member is listed under `redaction.fields`,
/// and the two give the same verdicts.
#[tokio::test]
async fn a_member_redacted_by_path_is_not_written_by_the_identity_code() {
    let mut outcomes: Vec<Vec<String>> = Vec::new();
    for redaction in [
        "redaction: { paths: [\"$[*].email\", \"$.email\"] }\n",
        "redaction: { fields: [email] }\n",
        // A subtree: everything below a listed place is withheld.
        "redaction: { paths: [\"$[*]\", \"$.email\"] }\n",
    ] {
        let api = people(false, false);
        let report = compare(&config(&format!("{redaction}{BY_EMAIL}")), &people_scenarios(), &api).await;
        assert_nowhere(&report, &[EMAIL_A, EMAIL_B]);
        // The resource was paired all the same: the candidate was asked for its own user.
        assert!(
            api.addresses(Side::Candidate).contains(&"GET /users/usr_c_9001".to_string()),
            "{redaction}: {:?}",
            api.addresses(Side::Candidate)
        );
        let one = scenario(&report, "one user");
        assert_eq!(one.outcome, Outcome::Unchanged, "{redaction}: {:?}", verdicts(&report));
        // Round 2 item 4: the original and the resolved identifier are still shown.
        // (Where the whole item is redacted its identifier is too, and is withheld like the rest.)
        if !redaction.contains("\"$[*]\"") {
            let resolved = &one.steps[0].candidate.as_ref().unwrap().request.as_ref().unwrap().resolved;
            assert!(
                resolved
                    .iter()
                    .any(|line| line.contains("usr_b_0001") && line.contains("usr_c_9001")),
                "{redaction}: {resolved:?}"
            );
            outcomes.push(verdicts(&report));
        }
    }
    assert_eq!(
        outcomes[0], outcomes[1],
        "listing a member by path or by name gives the same verdicts"
    );
}

/// F40: with no redaction configured nothing changes. The key value is in the local report,
/// as before.
#[tokio::test]
async fn with_no_redaction_configured_the_key_is_shown_as_before() {
    let report = compare(&config(BY_EMAIL), &people_scenarios(), &people(false, false)).await;
    let identity = report.identity.as_ref().unwrap();
    assert!(
        identity.mappings.iter().any(|m| m.label == format!("users[email={EMAIL_A}]")),
        "{:?}",
        identity.mappings
    );
    assert_eq!(scenario(&report, "one user").outcome, Outcome::Unchanged);
}

/// F40: a further identifier of a paired resource sits at a redacted path. Its two values are
/// not written, in a label or as the mapping's values.
#[tokio::test]
async fn a_further_identifier_at_a_redacted_path_is_not_written() {
    let report = compare(
        &config(&format!("redaction: {{ paths: [\"$[*].badge_id\", \"$.badge_id\"] }}\n{BY_EMAIL}")),
        &people_scenarios(),
        &people(false, false),
    )
    .await;
    assert_nowhere(&report, &[BADGE_B, BADGE_C]);
}

/// F40: what two resources that cannot be told apart have in common, and what a wrong
/// reference is explained with, are the same redacted value. Neither text shows it, and the
/// wrong reference is still reported as a change.
#[tokio::test]
async fn ambiguity_and_a_wrong_reference_are_explained_without_the_redacted_value() {
    let redaction = "redaction: { paths: [\"$[*].email\", \"$.email\"] }\n";
    let ambiguous = compare(
        &config(&format!("{redaction}{BY_EMAIL}")),
        &people_scenarios(),
        &people(false, true),
    )
    .await;
    assert_nowhere(&ambiguous, &[EMAIL_A]);
    assert!(
        !ambiguous.identity.as_ref().unwrap().ambiguous.is_empty(),
        "the two users share a key: {:?}",
        ambiguous.identity
    );

    let wrong = compare(
        &config(&format!("{redaction}{BY_EMAIL}")),
        &people_scenarios(),
        &people(true, false),
    )
    .await;
    assert_nowhere(&wrong, &[EMAIL_A, EMAIL_B]);
    let team = scenario(&wrong, "team");
    assert_eq!(team.outcome, Outcome::Changed, "{:?}", verdicts(&wrong));
    assert!(team.steps[0]
        .differences
        .iter()
        .any(|d| d.path == "$.owner" && d.unsettled.is_none()));
}

/// F40: with no identity configured at all, a further identifier of resources that have the
/// same primary identifier in both environments is paired by the engine on its own. Listed
/// under `redaction.paths`, its two values are written nowhere.
#[tokio::test]
async fn a_derived_pair_at_a_redacted_path_is_not_written_without_any_identity_configuration() {
    const SESSION_B: &str = "sessb-7Qm2xLr9Kd4TzVw1";
    const SESSION_C: &str = "sessc-3Hn8pYc5Jf6UaGe0";
    let api = Api::new(|side, request| {
        let session = if side == Side::Baseline { SESSION_B } else { SESSION_C };
        let staff = json!({"id": "staff_0001", "name": "Ada", "session_id": session});
        match path(request) {
            "/staff" => answer(200, json!([staff])),
            "/staff/staff_0001" => answer(200, staff),
            _ => answer(200, json!({"lead": {"id": "staff_0001", "session_id": session}})),
        }
    });
    let scenarios = workflows(
        "workflows:\n  - name: staff\n    steps:\n      - request: GET /staff\n  - name: one\n    steps:\n      - request: GET /staff/staff_0001\n  - name: team\n    steps:\n      - request: GET /team\n",
    );
    let report = compare(
        &config("redaction: { paths: [\"$[*].session_id\", \"$.session_id\", \"$.lead.session_id\"] }\n"),
        &scenarios,
        &api,
    )
    .await;
    assert_nowhere(&report, &[SESSION_B, SESSION_C]);
}

/// F40: redacting the member a resource is keyed on conceals nothing. With the key listed
/// under `redaction.paths` (by index too, and in a list that holds something that is not a
/// resource), a reference to the wrong resource, a reference to a resource nobody has seen,
/// and a resource that is missing are each still reported.
#[tokio::test]
async fn a_redacted_key_conceals_no_regression() {
    #[derive(Clone, Copy, PartialEq, Debug)]
    enum Fault {
        None,
        WrongOwner,
        FreshOwner,
        MissingUser,
    }
    for fault in [Fault::None, Fault::WrongOwner, Fault::FreshOwner, Fault::MissingUser] {
        let api = Api::new(move |side, request| {
            let b = side == Side::Baseline;
            let fault = if b { Fault::None } else { fault };
            let user = |n: usize, email: &str| json!({"id": format!("usr_{}_{n:04}", if b { "b" } else { "c" }), "email": email});
            match path(request) {
                "/users" => {
                    let mut users = vec![user(1, EMAIL_A), json!("a note, not a user"), user(2, EMAIL_B)];
                    if fault == Fault::MissingUser {
                        users.pop();
                    }
                    answer(200, Value::Array(users))
                }
                "/team" => {
                    let owner = match (b, fault) {
                        (true, _) => "usr_b_0001",
                        (false, Fault::WrongOwner) => "usr_c_0002",
                        (false, Fault::FreshOwner) => "usr_c_7777",
                        (false, _) => "usr_c_0001",
                    };
                    answer(200, json!({"name": "core", "owner": owner}))
                }
                _ => answer(404, json!({"error": "not found"})),
            }
        });
        let scenarios = workflows("workflows:\n  - name: users\n    steps:\n      - request: GET /users\n  - name: team\n    steps:\n      - request: GET /team\n");
        let report = compare(
            &config(&format!("redaction: {{ paths: [\"$[0].email\", \"$[2].email\"] }}\n{BY_EMAIL}")),
            &scenarios,
            &api,
        )
        .await;
        assert_nowhere(&report, &[EMAIL_A, EMAIL_B]);
        let (users, team) = (scenario(&report, "users"), scenario(&report, "team"));
        match fault {
            Fault::None => {
                assert_eq!(
                    (users.outcome, team.outcome),
                    (Outcome::Unchanged, Outcome::Unchanged),
                    "{:?}",
                    verdicts(&report)
                );
            }
            Fault::WrongOwner => assert_eq!(team.outcome, Outcome::Changed, "{fault:?}: {:?}", verdicts(&report)),
            // An identifier nobody has seen is not called equal: a change, or not established.
            Fault::FreshOwner => assert_ne!(team.outcome, Outcome::Unchanged, "{fault:?}: {:?}", verdicts(&report)),
            Fault::MissingUser => assert_eq!(users.outcome, Outcome::Changed, "{fault:?}: {:?}", verdicts(&report)),
        }
    }
}

/// F40, below the floor: the key a resource is paired on is a short word (`admin`), listed
/// under `redaction.paths`. A value that short is not searched for throughout a report: it
/// would blank the word wherever it stands. It is withheld where body content is quoted on
/// purpose, in what is written about a pair, and stays where another answer holds the same
/// word under a member nobody redacts.
#[tokio::test]
async fn a_short_redacted_key_is_withheld_from_what_is_written_about_the_pair() {
    let api = Api::new(|side, request| {
        let letter = if side == Side::Baseline { "b" } else { "c" };
        let role = |n: u8, name: &str| json!({"id": format!("role_{letter}_{n}"), "name": name, "level": n.to_string()});
        match path(request) {
            "/roles" => answer(200, json!([role(1, "admin"), role(2, "guest")])),
            "/roles/role_b_1" | "/roles/role_c_1" => answer(200, role(1, "admin")),
            "/about" => answer(200, json!({"maintainer": "admin", "version": "1", "motto": "guest first"})),
            _ => answer(404, json!({"error": "not found"})),
        }
    });
    let scenarios = workflows(
        "workflows:\n  - name: roles\n    steps:\n      - request: GET /roles\n  - name: one role\n    steps:\n      - request: GET /roles/role_b_1\n  - name: about\n    steps:\n      - request: GET /about\n",
    );
    let report = compare(
        &config("redaction: { paths: [\"$[*].name\", \"$.name\", \"$[*].level\", \"$.level\"] }\nreport: { include_unchanged_bodies: true }\nidentity:\n  resources:\n    - { name: roles, request: GET /roles, key: [name] }\n"),
        &scenarios,
        &api,
    )
    .await;
    assert_eq!(scenario(&report, "one role").outcome, Outcome::Unchanged, "{:?}", verdicts(&report));
    let identity = serde_json::to_string(report.identity.as_ref().unwrap()).unwrap();
    assert!(!identity.contains("admin") && !identity.contains("guest"), "{identity}");
    assert!(identity.contains("roles[name=[REDACTED]]"), "{identity}");
    // The identifiers are not redacted and stay whole, although a redacted member holds `1`.
    assert!(identity.contains("role_b_1") && identity.contains("role_c_1"), "{identity}");
    let resolved = &scenario(&report, "one role").steps[0]
        .candidate
        .as_ref()
        .unwrap()
        .request
        .as_ref()
        .unwrap()
        .resolved;
    assert_eq!(resolved, &["`role_b_1` → `role_c_1` (roles[name=[REDACTED]])".to_string()]);
    // The terminal's line about pairs, and every rendering, say the same.
    for (name, text) in written(&report) {
        assert!(!text.contains("name=admin") && !text.contains("name=guest"), "{name}");
    }
    // Elsewhere the same words are ordinary content and are left alone.
    let about = scenario(&report, "about").steps[0]
        .baseline
        .as_ref()
        .unwrap()
        .response
        .as_ref()
        .unwrap();
    assert_eq!(
        about.body,
        Some(json!({"maintainer": "admin", "version": "1", "motto": "guest first"}))
    );
}

/// F40 note 3: a difference below a listed subtree is a difference at a redacted place. The
/// documentation's own example: `$.customer.address`.
#[tokio::test]
async fn a_difference_below_a_redacted_subtree_withholds_its_values() {
    let api = Api::new(|side, _| {
        let city = if side == Side::Baseline {
            "Paris-75001-rue-A"
        } else {
            "Lyon-69001-rue-B"
        };
        answer(200, json!({"customer": {"name": "Ada", "address": {"city": city, "zip": "75001"}}}))
    });
    let scenarios = workflows("name: a customer\nsteps:\n  - request: GET /customer\n");
    let report = compare(&config("redaction: { paths: [\"$.customer.address\"] }\n"), &scenarios, &api).await;
    assert_nowhere(&report, &["Paris-75001-rue-A", "Lyon-69001-rue-B"]);
    let difference = &report.scenarios[0].steps[0].differences[0];
    assert_eq!(difference.path, "$.customer.address.city");
    assert!(difference.redacted, "{difference:?}");
    assert_eq!(report.scenarios[0].outcome, Outcome::Changed);
}

// ───────────────────────────── configured credentials, in every form (F54) ─────────────────────────────

/// F54: a configured key made of characters that are escaped in an address is placed, by the
/// scenario, in a path and under a query name nobody lists; an answer quotes a URL password
/// in its decoded form and the `Basic` value it was sent as; a header value is configured
/// with its scheme and quoted back without it. None of these spellings is written.
#[tokio::test]
async fn a_configured_credential_is_withheld_in_every_spelling() {
    const KEY: &str = "Qk+b64/9fA3x==Zm9v YmFy0123";
    const PASSWORD: &str = "p@ss/w0rd-SECRET-123456";
    const HEADER: &str = "s3ss10n-Kq9Zt4mVxLp7Rw2";
    let basic = {
        use base64::Engine as _;
        base64::engine::general_purpose::STANDARD.encode(format!("ci:{PASSWORD}"))
    };
    let config = config_from(
        "version: 1\nenvironments:\n  baseline:\n    url: \"http://ci:p%40ss%2Fw0rd-SECRET-123456@baseline.test\"\n    headers: { X-Session: \"Token ${HEADER}\" }\n    variables: { hook: \"${KEY}\" }\n  candidate:\n    url: \"http://ci:p%40ss%2Fw0rd-SECRET-123456@candidate.test\"\n    headers: { X-Session: \"Token ${HEADER}\" }\n    variables: { hook: \"${KEY}\" }\nexecution: { nondeterminism_check: off }\nreport: { include_unchanged_bodies: true }\n",
        &[("KEY", KEY), ("HEADER", HEADER)],
    );
    let api = {
        let basic = basic.clone();
        Api::new(move |side, request| {
            let authorization = request
                .headers
                .iter()
                .find(|(name, _)| name == "authorization")
                .map(|(_, value)| value.clone())
                .unwrap_or_default();
            assert_eq!(authorization, format!("Basic {basic}"), "the password is sent decoded, as Basic");
            answer(
                200,
                json!({
                    "debug": format!("signed in with ci:{PASSWORD}"),
                    "sent": authorization,
                    "raw": basic,
                    "session": HEADER,
                    "you_asked": address(&request.url),
                    "lower": lower_escapes(address(&request.url)),
                    "side": side.as_str(),
                }),
            )
        })
    };
    let scenarios = workflows(
        "name: deliveries\nsteps:\n  - request: { method: GET, path: \"/hooks/{{hook}}/deliveries\", query: { auth: \"{{hook}}\", page: 2 } }\n",
    );
    let report = compare(&config, &scenarios, &api).await;
    let received = api.received(Side::Baseline).join("\n");
    assert!(
        received.contains("/hooks/Qk%2Bb64%2F9fA3x%3D%3DZm9v%20YmFy0123/deliveries"),
        "{received}"
    );
    assert_nowhere(&report, &[KEY, PASSWORD, HEADER, &basic, "p%40ss%2Fw0rd-SECRET-123456"]);
    let request = report.scenarios[0].steps[0].baseline.as_ref().unwrap().request.as_ref().unwrap();
    assert_eq!(
        request.url,
        "http://baseline.test/hooks/[REDACTED]/deliveries?auth=%5BREDACTED%5D&page=2"
    );
}

// ───────────────────────────── the last pass (F90) ─────────────────────────────

/// F90: the credential in use is a word the report's own vocabulary uses (`secret` is the name
/// of a kind of unsettled difference). The last pass still runs: a second registered secret,
/// placed in an address by the scenario, is written nowhere, and what the report decided
/// reads back unchanged.
#[tokio::test]
async fn the_last_pass_runs_whatever_the_credentials_are_called() {
    const TENANT: &str = "TENANTKEY-9f8e7d6c5b4a3928";
    for bearer in [
        "secret",
        "changed",
        "inconclusive",
        "body_changed",
        "status",
        "another-bearer-value",
    ] {
        let config = config_from(
            &format!(
                "version: 1\nenvironments:\n  baseline: {{ url: \"http://baseline.test\", auth: {{ bearer: \"{bearer}\" }}, variables: {{ tenant: \"${{TENANT}}\" }} }}\n  candidate: {{ url: \"http://candidate.test\", auth: {{ bearer: \"{bearer}\" }}, variables: {{ tenant: \"${{TENANT}}\" }} }}\nexecution: {{ nondeterminism_check: off }}\n"
            ),
            &[("TENANT", TENANT)],
        );
        let api = Api::new(|side, request| match path(request) {
            "/me" => answer(
                200,
                json!({"api_key": format!("key-of-{}-0123456789", side.as_str()), "status": side.as_str()}),
            ),
            _ => answer(200, json!([{"n": 1}])),
        });
        let scenarios = workflows(
            "workflows:\n  - name: me\n    steps:\n      - request: GET /me\n  - name: items\n    steps:\n      - request: GET /tenants/{{tenant}}/items\n",
        );
        let report = compare(&config, &scenarios, &api).await;
        assert_nowhere(&report, &[TENANT]);
        let me = scenario(&report, "me");
        assert_eq!(me.outcome, Outcome::Changed, "{bearer}: {:?}", verdicts(&report));
        assert!(me.steps[0]
            .differences
            .iter()
            .any(|d| d.unsettled == Some(parity_engine::diff::Unsettled::Secret)));
        assert_eq!(scenario(&report, "items").outcome, Outcome::Unchanged, "{bearer}");
        assert_eq!(Report::from_json(&serde_json::to_string(&report).unwrap()).unwrap(), report);
    }
}

/// F90: the pass fails closed. A document that cannot be read back once it is scrubbed gives
/// an error, never the document as it was.
#[test]
fn a_document_that_cannot_be_sealed_is_an_error_not_the_document() {
    use parity_engine::redact::Redactor;
    #[derive(Debug, serde::Serialize, serde::Deserialize)]
    struct Strict {
        /// Read back as a number: a scrubbed value is not one.
        #[serde(deserialize_with = "number")]
        value: String,
    }
    fn number<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
        let text = <String as serde::Deserialize>::deserialize(deserializer)?;
        text.parse::<u64>().map(|_| text).map_err(serde::de::Error::custom)
    }
    let redactor = Redactor::new(&Default::default(), &["1234567".to_string()]).unwrap();
    let sealed = redactor.seal(&Strict { value: "991234567".into() });
    let error = sealed.expect_err("a value that no longer reads back must not be returned as it was");
    assert!(error.to_string().starts_with(parity_engine::redact::SEAL_FAILED), "{error}");
    // What can be read back is sealed.
    assert_eq!(redactor.seal(&json!({"a": "x 1234567 y"})).unwrap(), json!({"a": "x [REDACTED] y"}));
}

// ───────────────────────────── what a request file writes itself ─────────────────────────────

/// A request file names a credential in its own address. The value is redacted where it is
/// (a query parameter named as a credential) and is not written where the same file repeats
/// it under names nobody lists.
#[tokio::test]
async fn a_credential_written_in_a_request_is_withheld_wherever_the_file_repeats_it() {
    const KEY: &str = "recorded-key-9f8e7d6c5b";
    let scenarios = parse_requests(
        &format!(
            "requests:\n  - name: GET /orders ?api_key\n    path: /orders\n    query: {{ api_key: {KEY} }}\n  - name: GET /orders/by/{KEY}\n    path: /orders/by/{KEY}\n    headers: {{ X-Trace: \"t-{KEY}\" }}\n"
        ),
        Path::new("r.yaml"),
        "r.yaml",
    )
    .unwrap();
    let api = Api::new(|_, request| answer(200, json!({"asked": address(&request.url)})));
    let mut config = config("report: { include_unchanged_bodies: true }\n");
    config.execution.concurrency = 1;
    let report = compare(&config, &scenarios, &api).await;
    assert!(api.addresses(Side::Candidate).contains(&format!("GET /orders?api_key={KEY}")));
    assert_nowhere(&report, &[KEY]);
}

// ───────────────────────────── data is never a template ─────────────────────────────

/// A value from an API description is data. An example that reads as a template asking for
/// the environment of the process is sent as the text it is, at every place a description
/// can put a value, and the environment variable's value goes nowhere.
#[tokio::test]
async fn a_description_cannot_read_the_process_environment() {
    const VALUE: &str = "from-the-environment-0f9e8d7c";
    std::env::set_var("PARITY_TEST_DESCRIPTION_SECRET", VALUE);
    let document = "openapi: 3.0.3\ninfo: { title: t, version: '1' }\npaths:\n  /search:\n    get:\n      parameters:\n        - { name: q, in: query, required: true, schema: { type: string, default: '{{$env.PARITY_TEST_DESCRIPTION_SECRET}}' } }\n        - { name: X-Trace, in: header, required: true, schema: { type: string }, example: 'trace-{{$env.PARITY_TEST_DESCRIPTION_SECRET}}' }\n      responses: { '200': { description: ok } }\n  /notes:\n    post:\n      requestBody:\n        required: true\n        content:\n          application/json:\n            schema:\n              type: object\n              required: [text]\n              properties:\n                text: { type: string, example: 'hello {{$env.PARITY_TEST_DESCRIPTION_SECRET}}' }\n      responses: { '201': { description: created } }\n";
    let config = config("generation: { variations: [valid], random_valid: 0 }\n");
    let api = Api::new(|_, _| answer(200, json!({"ok": true})));
    let report = compare(&config, &described(document, &config), &api).await;
    let received = [api.received(Side::Baseline), api.received(Side::Candidate)].concat().join("\n");
    assert!(!received.contains(VALUE), "the environment's value was sent to an API: {received}");
    assert!(
        received.contains("PARITY_TEST_DESCRIPTION_SECRET"),
        "the example is sent as the text it is: {received}"
    );
    assert!(received.contains("hello {{$env.PARITY_TEST_DESCRIPTION_SECRET}}"), "{received}");
    assert_nowhere(&report, &[VALUE]);
    assert!(
        report.scenarios.iter().all(|s| s.outcome == Outcome::Unchanged),
        "{:?}",
        verdicts(&report)
    );
}

/// What a person wrote for Parity may read the process environment, and what it read is a
/// secret wherever it is used: in an address, a header nobody lists, a body.
#[tokio::test]
async fn a_workflow_may_read_the_environment_and_what_it_reads_is_withheld() {
    const VALUE: &str = "workflow-env-value-4b3a2c1d";
    std::env::set_var("PARITY_TEST_WORKFLOW_SECRET", VALUE);
    let scenarios = workflows(
        "name: sign in\nvariables:\n  key: \"{{$env.PARITY_TEST_WORKFLOW_SECRET}}\"\nsteps:\n  - request: { method: POST, path: /sessions, body: { login: ci, pass: \"{{$env.PARITY_TEST_WORKFLOW_SECRET}}\" }, headers: { X-Trace: \"t {{$env.PARITY_TEST_WORKFLOW_SECRET}}\" } }\n  - request: GET /keys/{{key}}\n",
    );
    let api = Api::new(|_, request| answer(200, json!({"asked": address(&request.url)})));
    let report = compare(&config("report: { include_unchanged_bodies: true }\n"), &scenarios, &api).await;
    let received = api.received(Side::Candidate).join("\n");
    assert!(received.contains(&format!("\"pass\":\"{VALUE}\"")), "{received}");
    assert!(received.contains(&format!("GET /keys/{VALUE}")), "{received}");
    assert_nowhere(&report, &[VALUE]);
}

/// A value that would walk out of the path the environment's URL names is not sent, in any
/// spelling and from any source: a description's example, a value a list returned, a request
/// file. The scenario says why.
#[tokio::test]
async fn a_path_value_cannot_leave_the_environments_base_path() {
    let base = "version: 1\nenvironments:\n  baseline: { url: \"http://baseline.test/api/v1\" }\n  candidate: { url: \"http://candidate.test/api/v1\" }\nexecution: { nondeterminism_check: off }\ngeneration: { variations: [valid], random_valid: 0 }\n";
    let config = config_from(base, &[]);
    let api = || {
        Api::new(|_, request| match path(request) {
            "/api/v1/files" => answer(200, json!([{"id": 1, "name": ".."}])),
            _ => answer(200, json!({"ok": true})),
        })
    };
    let outside = |api: &Arc<Api>| -> Vec<String> {
        [api.addresses(Side::Baseline), api.addresses(Side::Candidate)]
            .concat()
            .into_iter()
            .filter(|line| {
                let sent = url::Url::parse(&format!("http://h{}", line.split(' ').nth(1).unwrap())).unwrap();
                !sent.path().starts_with("/api/v1")
            })
            .collect()
    };

    // An example of a description, plain and encoded.
    for example in ["..", "%2e%2e", "%2E.", ".%2e"] {
        let document = format!(
            "openapi: 3.0.3\ninfo: {{ title: t, version: '1' }}\npaths:\n  /reports/{{name}}/admin:\n    get:\n      parameters:\n        - {{ name: name, in: path, required: true, schema: {{ type: string }}, example: '{example}' }}\n      responses: {{ '200': {{ description: ok }} }}\n"
        );
        let api = api();
        let report = compare(&config, &described(&document, &config), &api).await;
        assert!(
            outside(&api).is_empty(),
            "`{example}`: sent outside the base path: {:?}",
            outside(&api)
        );
        if example == ".." {
            let result = &report.scenarios[0];
            assert_eq!(
                (result.outcome, result.reason_code),
                (Outcome::Inconclusive, Some(ReasonCode::TemplateError)),
                "{:?}",
                verdicts(&report)
            );
            assert!(result.reason.as_deref().unwrap().contains("was not sent"), "{:?}", result.reason);
        }
    }

    // A value a list returned, filling the parameter that names it.
    let api_listed = api();
    let report = compare(&config, &described(&list_document("files", "name"), &config), &api_listed).await;
    assert!(outside(&api_listed).is_empty(), "{:?}", outside(&api_listed));
    let item = scenario(&report, "GET /files/{");
    assert_eq!(item.reason_code, Some(ReasonCode::TemplateError), "{:?}", verdicts(&report));

    // A request file (an imported recording is one).
    for written in ["/reports/../../admin", "/reports/%2e%2e/%2E%2E/admin", "/reports/..\\..\\admin"] {
        let api = api();
        let scenarios = parse_requests(
            &format!("requests:\n  - name: climb\n    path: '{written}'\n"),
            Path::new("r.yaml"),
            "r.yaml",
        )
        .unwrap();
        let report = compare(&config, &scenarios, &api).await;
        assert!(outside(&api).is_empty(), "`{written}`: {:?}", outside(&api));
        assert_eq!(
            report.scenarios[0].outcome,
            Outcome::Inconclusive,
            "`{written}`: {:?}",
            verdicts(&report)
        );
    }

    // And what does not climb is sent as before.
    let api_plain = api();
    let scenarios = parse_requests(
        "requests:\n  - name: plain\n    path: /reports/a.b/..c/d..\n",
        Path::new("r.yaml"),
        "r.yaml",
    )
    .unwrap();
    let report = compare(&config, &scenarios, &api_plain).await;
    assert_eq!(report.scenarios[0].outcome, Outcome::Unchanged, "{:?}", verdicts(&report));
    assert!(api_plain
        .addresses(Side::Baseline)
        .iter()
        .all(|line| line == "GET /api/v1/reports/a.b/..c/d.."));
}

// ───────────────────────────── what an upload carries ─────────────────────────────

fn levels() -> [Disclosure; 2] {
    [Disclosure::Differences, Disclosure::Outline]
}

fn uploaded(report: &Report, level: Disclosure) -> String {
    serde_json::to_string(&upload::disclose(report, level)).unwrap()
}

/// F37: a request written with the baseline's identifier is resolved for the candidate through
/// a declared key. Locally the report shows the original and the resolved identifier and the
/// pair they were resolved through. The copy that is uploaded below `full` says that an
/// identifier was resolved, where in the address, and through what kind of resource: not the
/// identifiers in `written` and `resolved`, and not the e-mail the pair was made on.
#[tokio::test]
async fn an_upload_says_that_a_request_was_resolved_and_not_through_which_values() {
    let report = compare(&config(BY_EMAIL), &people_scenarios(), &people(false, false)).await;
    let local = scenario(&report, "one user").steps[0]
        .candidate
        .as_ref()
        .unwrap()
        .request
        .clone()
        .unwrap();
    assert_eq!(local.written.as_deref(), Some("http://candidate.test/users/usr_b_0001"));
    assert_eq!(
        local.resolved,
        [format!("`usr_b_0001` → `usr_c_9001` (users[email={EMAIL_A}])")],
        "the local report shows the pair in full (round 2, item 4)"
    );
    for level in levels() {
        let shared = upload::disclose(&report, level);
        let text = serde_json::to_string(&shared).unwrap();
        assert!(
            !text.contains(EMAIL_A) && !text.contains(EMAIL_B),
            "{level:?}: a key value was uploaded"
        );
        let request = scenario(&shared, "one user").steps[0]
            .candidate
            .as_ref()
            .unwrap()
            .request
            .clone()
            .unwrap();
        assert_eq!(request.written.as_deref(), Some("http://candidate.test/users/…"), "{level:?}");
        assert_eq!(request.resolved.len(), 1);
        assert!(
            request.resolved[0].contains("users[…]") && !request.resolved[0].contains("usr_"),
            "{level:?}: {:?}",
            request.resolved
        );
        // The copy is the same result: verdict, counts, and each scenario's outcome.
        assert_eq!(shared.policy, report.policy);
        assert_eq!(shared.summary, report.summary);
        assert_eq!(
            shared.scenarios.iter().map(|s| (s.outcome, s.reason_code)).collect::<Vec<_>>(),
            report.scenarios.iter().map(|s| (s.outcome, s.reason_code)).collect::<Vec<_>>()
        );
        // And it still reads as a report.
        assert_eq!(Report::from_json(&text).unwrap(), shared);
    }
    // `full` is the local report.
    let mut full = upload::disclose(&report, Disclosure::Full);
    full.run.shared = None;
    assert_eq!(full, report);
}

/// F37 (b): a query parameter named as a credential holds a paired identifier, and the request
/// is resolved through the pair. Neither value is in any string of the request's record:
/// locally, or at any upload level, `full` included. With a value too short to be searched for
/// anywhere else, too.
#[tokio::test]
async fn what_is_said_about_a_resolved_value_never_shows_what_the_address_withholds() {
    for (key_b, key_c) in [("apikey_b_3f9a1c7e2d5b4a68", "apikey_c_8b3e6d0a5f1c9e7d"), ("17", "23")] {
        let api = Api::new(move |side, request| {
            let key = if side == Side::Baseline { key_b } else { key_c };
            match path(request) {
                "/keys" => answer(200, json!([{"id": key, "name": "ci"}])),
                _ => answer(200, json!({"devices": 2})),
            }
        });
        let scenarios = parse_requests(
            &format!("requests:\n  - name: devices\n    path: /devices\n    query: {{ api_key: \"{key_b}\" }}\n"),
            Path::new("r.yaml"),
            "r.yaml",
        )
        .unwrap();
        let report = compare(
            &config("identity:\n  resources:\n    - { name: keys, request: GET /keys, key: [name] }\n"),
            &scenarios,
            &api,
        )
        .await;
        for copy in [
            report.clone(),
            upload::disclose(&report, Disclosure::Full),
            upload::disclose(&report, Disclosure::Differences),
            upload::disclose(&report, Disclosure::Outline),
        ] {
            let request = copy.scenarios[0].steps[0].candidate.as_ref().unwrap().request.as_ref().unwrap();
            assert_eq!(request.url, "http://candidate.test/devices?api_key=%5BREDACTED%5D");
            let record = serde_json::to_string(request).unwrap();
            for key in [key_b, key_c] {
                assert_eq!(
                    parity_engine::redact::without_value(&record, key),
                    record,
                    "`{key}` is written in the request's record"
                );
            }
        }
    }
}

/// F37 note 3 and 4: a paired value that is a configured secret stays `[REDACTED]` in what is
/// said about resolving it, and a key member listed under `redaction.fields` stays out of the
/// label there.
#[tokio::test]
async fn a_known_secret_and_a_redacted_key_stay_out_of_resolved() {
    let fields = compare(
        &config(&format!("redaction: {{ fields: [email] }}\n{BY_EMAIL}")),
        &people_scenarios(),
        &people(false, false),
    )
    .await;
    let resolved = &scenario(&fields, "one user").steps[0]
        .candidate
        .as_ref()
        .unwrap()
        .request
        .as_ref()
        .unwrap()
        .resolved;
    assert_eq!(resolved, &["`usr_b_0001` → `usr_c_9001` (users[email=[REDACTED]])".to_string()]);

    let config = config_from(
        "version: 1\nenvironments:\n  baseline: { url: \"http://baseline.test\", variables: { key: \"${KEY_B}\" } }\n  candidate: { url: \"http://candidate.test\", variables: { key: \"${KEY_C}\" } }\nexecution: { nondeterminism_check: off }\n",
        &[("KEY_B", "keyvalue-b-3f9a1c7e2d5b"), ("KEY_C", "keyvalue-c-8b3e6d0a5f1c")],
    );
    let api = Api::new(|_, _| answer(200, json!({"devices": 2})));
    let scenarios = parse_requests(
        "requests:\n  - name: devices\n    path: /devices/keyvalue-b-3f9a1c7e2d5b\n",
        Path::new("r.yaml"),
        "r.yaml",
    )
    .unwrap();
    let report = compare(&config, &scenarios, &api).await;
    assert!(api
        .addresses(Side::Candidate)
        .contains(&"GET /devices/keyvalue-c-8b3e6d0a5f1c".to_string()));
    assert_nowhere(&report, &["keyvalue-b-3f9a1c7e2d5b", "keyvalue-c-8b3e6d0a5f1c"]);
}

/// F80: a report lists four hundred pairs. Here there are 450; one request is resolved through
/// a pair past the cut, and a wrong reference is explained by naming two more. The uploaded
/// copy carries none of the e-mail addresses the pairs were made on: what it says does not
/// depend on which pairs happen to be listed.
#[tokio::test]
async fn an_upload_names_no_pair_however_many_there_are() {
    const N: usize = 450;
    let api = Api::new(|side, request| {
        let letter = if side == Side::Baseline { "b" } else { "c" };
        match path(request) {
            "/users" => answer(
                200,
                Value::Array(
                    (0..N)
                        .map(|i| json!({"id": format!("usr_{letter}_{i:04}"), "email": format!("person{i:04}@corp.example")}))
                        .collect(),
                ),
            ),
            // The candidate gives the task to the wrong person.
            "/task" => answer(
                200,
                json!({"id": 7, "title": "review", "owner_id": if side == Side::Baseline { "usr_b_0430" } else { "usr_c_0431" }}),
            ),
            p if p.starts_with("/users/") => answer(200, json!({"active": true})),
            _ => answer(404, json!({"error": "not found"})),
        }
    });
    let scenarios = parse_requests(
        "requests:\n  - { name: task, path: /task }\n  - { name: one user, path: /users/usr_b_0440 }\n",
        Path::new("r.yaml"),
        "r.yaml",
    )
    .unwrap();
    let report = compare(&config(BY_EMAIL), &scenarios, &api).await;
    let identity = report.identity.as_ref().unwrap();
    assert_eq!((identity.mappings.len(), identity.mappings_total), (400, N));
    let task = scenario(&report, "task");
    assert_eq!(task.outcome, Outcome::Changed, "{:?}", verdicts(&report));
    let local = &task.steps[0].differences[0].message;
    assert!(
        local.contains("person0430@corp.example") && local.contains("person0431@corp.example"),
        "locally the wrong reference is explained with both pairs: {local}"
    );
    for level in levels() {
        let shared = upload::disclose(&report, level);
        let text = serde_json::to_string(&shared).unwrap();
        assert!(
            !text.contains("@corp.example"),
            "{level:?}: an e-mail a pair was made on was uploaded"
        );
        let difference = &scenario(&shared, "task").steps[0].differences[0];
        if level == Disclosure::Differences {
            // The finding is still there, with the two values that differ.
            assert_eq!(difference.message, "`$.owner_id` changed from \"usr_b_0430\" to \"usr_c_0431\".");
        }
        let request = scenario(&shared, "one user").steps[0]
            .candidate
            .as_ref()
            .unwrap()
            .request
            .clone()
            .unwrap();
        assert_eq!(request.written.as_deref(), Some("http://candidate.test/users/…"));
        assert!(request.resolved[0].contains("users[…]"), "{:?}", request.resolved);
    }
}

/// F57: the `state.verify` probes are answers like any other. At `outline` their differences
/// carry where and what kind, and neither value nor a message quoting one; at `differences`
/// they carry the two values, as a scenario's differences do.
#[tokio::test]
async fn an_outline_upload_carries_no_value_a_state_probe_returned() {
    const OWNER_B: &str = "owner-ada.lovelace@corp.example";
    const OWNER_C: &str = "owner-eve.moneypenny@corp.example";
    let api = Api::new(|side, request| match path(request) {
        "/admin/account" => answer(
            200,
            json!({"plan": "team", "owner": if side == Side::Baseline { OWNER_B } else { OWNER_C }}),
        ),
        _ => answer(200, json!({"ok": true})),
    });
    let scenarios = workflows("name: health\nsteps:\n  - request: GET /health\n");
    let report = compare(&config("state:\n  verify:\n    - request: GET /admin/account\n"), &scenarios, &api).await;
    let state = report.state.as_ref().unwrap();
    assert_eq!(state.status, parity_engine::report::StateStatus::Differs);
    assert_eq!(state.differences[0].baseline, Some(json!(OWNER_B)));

    let outline = uploaded(&report, Disclosure::Outline);
    assert!(!outline.contains(OWNER_B) && !outline.contains(OWNER_C), "{outline}");
    let shared = upload::disclose(&report, Disclosure::Outline);
    let difference = &shared.state.as_ref().unwrap().differences[0];
    assert_eq!(difference.path, "$.owner");
    assert_eq!(difference.baseline, Some(json!("[REDACTED]")));
    assert_eq!(difference.message, "`$.owner` differs (values were not uploaded).");
    assert_eq!(shared.state.as_ref().unwrap().status, parity_engine::report::StateStatus::Differs);
    // At `differences` the two values are the difference, and are sent.
    assert!(uploaded(&report, Disclosure::Differences).contains(OWNER_B));
}

/// What a local preparation command printed when it failed is that command's own output. It is
/// in the local report, and in no upload below `full`.
#[tokio::test]
async fn what_a_failed_preparation_command_printed_stays_on_the_machine() {
    let api = Api::new(|_, _| answer(200, json!({"ok": true})));
    let scenarios = workflows("name: health\nsteps:\n  - request: GET /health\n");
    let report = compare(
        // What it prints is not in what it is called: only its output holds the value.
        &config("state:\n  seed:\n    - command: \"printf 'cannot connect as admin:Seed-Passw0rd-%d\\\\n' 77 >&2; exit 3\"\n"),
        &scenarios,
        &api,
    )
    .await;
    let state = report.state.as_ref().unwrap();
    assert_eq!(state.status, parity_engine::report::StateStatus::Failed);
    assert!(
        state.message.as_deref().unwrap().contains("Seed-Passw0rd-77"),
        "{:?}",
        state.message
    );
    for level in levels() {
        let text = uploaded(&report, level);
        assert!(!text.contains("Seed-Passw0rd-77"), "{level:?}: {text}");
        assert!(text.contains("exit 3 (the command's output was not uploaded)"), "{level:?}: {text}");
    }
}

/// F37 note 6: a report written before any of this still loads and is reduced the same way.
#[test]
fn a_report_from_an_earlier_version_still_loads_and_uploads() {
    let stored = json!({
        "schema": "parity.report/v1",
        "run": {"id": "run_1", "started_at": "2026-11-28T00:00:00Z", "finished_at": "2026-11-28T00:00:01Z", "duration_ms": 1, "seed": 1, "nonce": "ab",
            "tool": {"name": "parity", "version": "0.1.0"}, "config_fingerprint": "sha256:00", "cancelled": false, "dry_run": false,
            "baseline": {"name": "baseline", "url": "http://b.test"}, "candidate": {"name": "candidate", "url": "http://c.test"}},
        "summary": {"total": 1, "unchanged": 1, "changed": 0, "errors": 0, "inconclusive": 0, "skipped": 0, "differences": 0, "requests": 2},
        "policy": {"unexpected_changes": "fail", "environment_errors": "fail", "inconclusive": "warn", "verdict": "pass", "exit_code": 0, "violations": []},
        "comparison": {},
        "identity": {"environments": "independent", "basis": "x", "mappings_total": 1, "mappings": [
            {"label": "users[email=ada@example.test]", "baseline": "17", "candidate": "23", "evidence": "natural_key", "basis": "natural key email = ada@example.test"}]},
        "scenarios": [{"id": "s", "name": "one user", "source": {"kind": "request"}, "outcome": "unchanged", "duration_ms": 1, "mutating": false, "steps": [
            {"id": "request", "name": "GET /users/17", "phase": "step", "compared": true, "outcome": "unchanged", "differences": [],
             "baseline": {"request": {"method": "GET", "url": "http://b.test/users/17", "headers": {}}},
             "candidate": {"request": {"method": "GET", "url": "http://c.test/users/23", "headers": {}, "written": "http://c.test/users/17",
                 "resolved": ["`17` → `23` (users[email=ada@example.test])"]}}}]}]
    });
    let report = Report::from_json(&stored.to_string()).unwrap();
    for level in levels() {
        let text = uploaded(&report, level);
        assert!(!text.contains("ada@example.test"), "{level:?}: {text}");
        assert!(text.contains("users[…]"));
    }
}

// ───────────────────────────── cost ─────────────────────────────

// ───────────────────────────── what is learned decides nothing, and damages nothing ─────────────────────────────

fn config_with_replays(extra: &str) -> Config {
    config_from(
        &format!(
            "version: 1\nenvironments:\n  baseline: {{ url: \"http://baseline.test\" }}\n  candidate: {{ url: \"http://candidate.test\" }}\ngeneration: {{ variations: [valid], random_valid: 0 }}\n{extra}"
        ),
        &[],
    )
}

const SESSIONS: &str = "openapi: 3.0.3\ninfo: { title: t, version: '1' }\npaths:\n  /sessions:\n    get:\n      responses: { '200': { description: ok } }\n  /sessions/{id}:\n    get:\n      parameters:\n        - { name: id, in: path, required: true, schema: { type: string } }\n      responses: { '200': { description: ok } }\n";

/// F12, the repair: what fills an address is decided by where the value sits in the list,
/// once, and never by what the run has learned so far. An item's identifier that its own
/// answer repeats under a member named as a secret is still what the item is asked by, on
/// the first request and on every replay of it; identical environments are `unchanged`, and
/// a fault of each of the kinds the evaluation plants is `changed`. Not once
/// `inconclusive: nondeterministic` because a replay asked for something else.
#[tokio::test]
async fn an_identifier_repeated_at_a_redacted_place_is_still_what_the_item_is_asked_by() {
    #[derive(Clone, Copy, Debug, PartialEq)]
    enum Fault {
        None,
        ValueString,
        ValueNumber,
        Drop,
        Null,
        Type,
        Status,
    }
    for fault in [
        Fault::None,
        Fault::ValueString,
        Fault::ValueNumber,
        Fault::Drop,
        Fault::Null,
        Fault::Type,
        Fault::Status,
    ] {
        let api = Api::new(move |side, request| {
            let sessions = [("sess_a1B2c3D4e5", "laptop", 3), ("sess_f6G7h8I9j0", "phone", 1)];
            let p = path(request);
            if p == "/sessions" {
                return answer(
                    200,
                    Value::Array(
                        sessions
                            .iter()
                            .map(|(id, device, seats)| json!({"id": id, "device": device, "seats": seats}))
                            .collect(),
                    ),
                );
            }
            let Some((id, device, seats)) = sessions.iter().find(|(id, _, _)| p == format!("/sessions/{id}")) else {
                return answer(404, json!({"error": "not found"}));
            };
            let mut item = json!({"id": id, "device": device, "seats": seats, "access_token": {"session_id": id, "kind": "opaque"}});
            let fault = if side == Side::Candidate { fault } else { Fault::None };
            match fault {
                Fault::ValueString => item["device"] = json!(format!("{device}x")),
                Fault::ValueNumber => item["seats"] = json!(seats + 1),
                Fault::Drop => {
                    item.as_object_mut().unwrap().remove("device");
                }
                Fault::Null => item["device"] = Value::Null,
                Fault::Type => item["seats"] = json!(seats.to_string()),
                Fault::Status => return answer(500, item),
                Fault::None => {}
            }
            answer(200, item)
        });
        let mut config = config_with_replays("");
        config.execution.concurrency = 8;
        let report = compare(&config, &described(SESSIONS, &config), &api).await;
        let item = scenario(&report, "GET /sessions/{");
        for side in [Side::Baseline, Side::Candidate] {
            let asked: Vec<String> = api
                .addresses(side)
                .into_iter()
                .filter(|a| a.starts_with("GET /sessions/"))
                .collect();
            // The baseline is asked again to see whether its answer is stable.
            let least = if side == Side::Baseline { 2 } else { 1 };
            assert!(
                asked.len() >= least && asked.iter().all(|a| a == "GET /sessions/sess_a1B2c3D4e5"),
                "{fault:?}: every request for the item, replays included, asks for the same item: {asked:?}"
            );
        }
        let expected = if fault == Fault::None {
            Outcome::Unchanged
        } else {
            Outcome::Changed
        };
        assert_eq!(
            (item.outcome, item.reason_code),
            (expected, None),
            "{fault:?}: {:?} {:?}",
            verdicts(&report),
            item.reason
        );
        assert_eq!(report.policy.exit_code, if fault == Fault::None { 0 } else { 1 }, "{fault:?}");
        // The address the report records is the one that was asked: what attributes a result
        // to a request reads it.
        let url = &item.steps[0].baseline.as_ref().unwrap().request.as_ref().unwrap().url;
        assert_eq!(url, "http://baseline.test/sessions/sess_a1B2c3D4e5", "{fault:?}");
    }
}

/// The same across scenarios, with a member the configuration redacts by path: one answer
/// holds, inside a redacted subtree, the identifier another operation is addressed by. Which
/// answer arrives first decides nothing: eight at a time or one at a time, on every run, the
/// item is read and a fault in it is a change.
#[tokio::test]
async fn what_another_scenario_learned_never_decides_what_is_sent() {
    let document = "openapi: 3.0.3\ninfo: { title: t, version: '1' }\npaths:\n  /customers:\n    get:\n      responses: { '200': { description: ok } }\n  /customers/{id}:\n    get:\n      parameters:\n        - { name: id, in: path, required: true, schema: { type: string } }\n      responses: { '200': { description: ok } }\n  /orders:\n    get:\n      responses: { '200': { description: ok } }\n  /orders/{id}:\n    get:\n      parameters:\n        - { name: id, in: path, required: true, schema: { type: string } }\n      responses: { '200': { description: ok } }\n";
    let mut seen: Vec<Vec<String>> = Vec::new();
    for concurrency in [8, 1, 8, 8, 1, 8] {
        let api = Api::new(|side, request| match path(request) {
            "/customers" => answer(
                200,
                json!([{"id": "cus_Ab12Cd34", "tier": "gold"}, {"id": "cus_Ef56Gh78", "tier": "free"}]),
            ),
            "/orders" => answer(200, json!([{"id": "ord_0001", "total": 5}])),
            "/customers/cus_Ab12Cd34" => answer(
                200,
                json!({"id": "cus_Ab12Cd34", "tier": if side == Side::Candidate { "goldx" } else { "gold" }}),
            ),
            "/orders/ord_0001" => answer(
                200,
                json!({"id": "ord_0001", "total": 5, "customer": {"id": "cus_Ab12Cd34", "refresh_token": "RT-1a2b3c4d5e6f"}}),
            ),
            _ => answer(404, json!({"error": "not found"})),
        });
        let mut config = config_with_replays("redaction: { paths: [\"$.customer\"] }\n");
        config.execution.concurrency = concurrency;
        let report = compare(&config, &described(document, &config), &api).await;
        assert!(
            api.addresses(Side::Candidate).contains(&"GET /customers/cus_Ab12Cd34".to_string()),
            "concurrency {concurrency}: {:?}",
            api.addresses(Side::Candidate)
        );
        let customer = scenario(&report, "GET /customers/{");
        assert_eq!(
            (customer.outcome, customer.reason_code),
            (Outcome::Changed, None),
            "concurrency {concurrency}: {:?}",
            verdicts(&report)
        );
        seen.push(verdicts(&report));
    }
    for other in &seen[1..] {
        assert_eq!(&seen[0], other, "the same inputs gave two results");
    }
}

/// F12, the repair: a member redacted by path is refused as an address whatever it holds. A
/// number, a six-character code, a word and a short e-mail are refused like a long token,
/// through the parameter's own name and through the identifier arm. Nothing is sent with the
/// value, nothing written holds it at any upload level, and the reason is given.
#[tokio::test]
async fn a_member_redacted_by_path_never_fills_an_address_whatever_it_holds() {
    for (member, parameter, value_b, value_c, extra) in [
        ("code", "code", json!(48213377), json!(48213378), ""),
        ("code", "code", json!("X7K2P9"), json!("X7K2P8"), ""),
        ("slug", "slug", json!("qwhzkbnmtrpl"), json!("qwhzkbnmtrpm"), ""),
        ("email", "email", json!("a@b.io"), json!("c@d.io"), ""),
        ("pin", "pin", json!(7), json!(7), ""),
        // The identifier arm: the configuration names the redacted member as the identifier.
        (
            "account",
            "id",
            json!(90017733),
            json!(90017733),
            "identity: { fields: [account] }\n",
        ),
    ] {
        let case = format!("/things/{{{parameter}}} from `{member}` = {value_b}");
        let (value_b, value_c) = (value_b.clone(), value_c.clone());
        let (text_b, text_c) = (
            value_b.as_str().map(str::to_string).unwrap_or_else(|| value_b.to_string()),
            value_c.as_str().map(str::to_string).unwrap_or_else(|| value_c.to_string()),
        );
        let identifier_arm = !extra.is_empty();
        let api = Api::new(move |side, request| {
            let value = if side == Side::Baseline { value_b.clone() } else { value_c.clone() };
            let mut item = json!({"name": "ci", "label": "one"});
            if !identifier_arm {
                item["id"] = json!(1);
            }
            item[member] = value;
            if path(request) == "/things" {
                answer(200, json!([item]))
            } else {
                answer(200, item)
            }
        });
        let config = config(&format!(
            "generation: {{ variations: [valid], random_valid: 0 }}\nredaction: {{ paths: [\"$[*].{member}\", \"$.{member}\"] }}\n{extra}"
        ));
        let report = compare(&config, &described(&list_document("things", parameter), &config), &api).await;
        for side in [Side::Baseline, Side::Candidate] {
            let asked = api.addresses(side);
            assert!(
                !asked.iter().any(|a| a.starts_with("GET /things/")),
                "{case}: an item was asked for: {asked:?}"
            );
        }
        let item = scenario(&report, "GET /things/{");
        assert_eq!(
            (item.outcome, item.reason_code),
            (Outcome::Inconclusive, Some(ReasonCode::PrerequisiteMissing)),
            "{case}: {:?}",
            verdicts(&report)
        );
        assert!(item.reason.as_deref().unwrap().contains("redacted"), "{case}");
        // A value this short cannot be searched for in a whole report (`7` is everywhere). It
        // is in no address, and nowhere in what is uploaded.
        for (name, text) in written(&report) {
            for value in [&text_b, &text_c] {
                assert!(!text.contains(&format!("/things/{value}")), "{case}: in an address in {name}");
                if value.len() >= 6 {
                    assert!(!text.contains(value.as_str()), "{case}: `{value}` is written in {name}");
                }
            }
        }
    }
}

/// F40, the repair: the natural key is a number, listed under `redaction.paths`. It is
/// written nowhere the identity code writes it: not in the label, the basis, the message of a
/// wrong reference, the terminal's lines or the Markdown. `redaction.fields` gives the same.
#[tokio::test]
async fn a_numeric_key_redacted_by_path_is_not_written_by_the_identity_code() {
    let api = || {
        Api::new(|side, request| {
            let b = side == Side::Baseline;
            let user = |n: usize| json!({"id": format!("usr_{}_{n:04}", if b { "b" } else { "c" }), "k": if n == 1 { 104_211 } else { 207_733 }, "name": if n == 1 { "Ada" } else { "Bob" }});
            match path(request) {
                "/users" => answer(200, json!([user(1), user(2)])),
                // The candidate names the wrong user as the owner.
                "/team" => answer(200, json!({"name": "core", "owner": if b { "usr_b_0001" } else { "usr_c_0002" }})),
                _ => answer(404, json!({"error": "not found"})),
            }
        })
    };
    let scenarios = workflows(
        "workflows:\n  - name: users\n    steps:\n      - request: GET /users\n  - name: team\n    steps:\n      - request: GET /team\n",
    );
    let identity = "identity:\n  resources:\n    - { name: users, request: GET /users, key: [k] }\n";
    let mut outcomes = Vec::new();
    for redaction in ["redaction: { paths: [\"$[*].k\"] }\n", "redaction: { fields: [k] }\n"] {
        let report = compare(&config(&format!("{redaction}{identity}")), &scenarios, &api()).await;
        let team = scenario(&report, "team");
        assert_eq!(team.outcome, Outcome::Changed, "{redaction}: {:?}", verdicts(&report));
        let message = &team.steps[0].differences.iter().find(|d| d.path == "$.owner").unwrap().message;
        assert!(message.contains("users[k=[REDACTED]]"), "{redaction}: {message}");
        for (name, text) in written(&report) {
            for key in ["104211", "207733"] {
                assert!(!text.contains(key), "{redaction}: the key {key} is written in {name}");
            }
        }
        outcomes.push(verdicts(&report));
    }
    assert_eq!(outcomes[0], outcomes[1], "by path or by name, the same verdicts");
    // With nothing redacted the key is shown, as before.
    let report = compare(&config(identity), &scenarios, &api()).await;
    assert!(serde_json::to_string(&report.identity).unwrap().contains("users[k=104211]"));
}

/// F40, the repair: a key too short to be searched for throughout a report (`admin`) is
/// withheld wherever the label of its pair is quoted, the message of a wrong reference
/// included, and stays where the same word is ordinary content.
#[tokio::test]
async fn a_short_redacted_key_is_withheld_wherever_the_label_of_its_pair_is_quoted() {
    let api = Api::new(|side, request| {
        let b = side == Side::Baseline;
        let role = |n: u8, name: &str| json!({"id": format!("role_{}_{n}", if b { "b" } else { "c" }), "name": name});
        match path(request) {
            "/roles" => answer(200, json!([role(1, "admin"), role(2, "guest")])),
            "/policy" => answer(
                200,
                json!({"applies_to": if b { "role_b_1" } else { "role_c_2" }, "written_by": "admin", "note": if b { "admin only" } else { "admin and guest" }}),
            ),
            _ => answer(404, json!({"error": "not found"})),
        }
    });
    let scenarios = workflows("workflows:\n  - name: roles\n    steps:\n      - request: GET /roles\n  - name: policy\n    steps:\n      - request: GET /policy\n");
    let report = compare(
        &config(
            "redaction: { paths: [\"$[*].name\"] }\nidentity:\n  resources:\n    - { name: roles, request: GET /roles, key: [name] }\n",
        ),
        &scenarios,
        &api,
    )
    .await;
    let policy = scenario(&report, "policy");
    assert_eq!(policy.outcome, Outcome::Changed, "{:?}", verdicts(&report));
    let wrong = policy.steps[0].differences.iter().find(|d| d.path == "$.applies_to").unwrap();
    assert!(
        wrong.message.contains("roles[name=[REDACTED]]") && !wrong.message.contains("admin") && !wrong.message.contains("guest"),
        "{}",
        wrong.message
    );
    // The word itself is ordinary content elsewhere, and a difference that holds it says so.
    let note = policy.steps[0].differences.iter().find(|d| d.path == "$.note").unwrap();
    assert_eq!(note.baseline, Some(json!("admin only")));
    assert!(note.message.contains("admin and guest"), "{}", note.message);
}

/// The floor, the repair: ordinary text at a place named like a secret is withheld there and
/// blanked nowhere else. A validation answer keyed by field name, a `token` object that holds
/// a date and a name, and a real change beside each: the report shows the values of the
/// change, and the paths of the differences are the members' names.
#[tokio::test]
async fn ordinary_text_under_a_secret_name_is_not_blanked_elsewhere() {
    let api = Api::new(|side, request| {
        let c = side == Side::Candidate;
        match path(request) {
            "/profile" => answer(
                200,
                json!({
                    "id": 7,
                    "display_name": if c { "Ada L." } else { "Ada Lovelace" },
                    "created_at": "2026-01-05T10:00:00Z",
                    "updated_at": if c { "2026-02-01T00:00:00Z" } else { "2026-01-05T10:00:00Z" },
                    "token": {"token_type": "Bearer", "scope": "read:users", "created_at": "2026-01-05T10:00:00Z",
                              "owner": {"display_name": "Ada Lovelace", "role": "display_name"}},
                }),
            ),
            _ => answer(
                422,
                json!({
                    "password": ["This field is required."],
                    "username": [if c { "This field may not be blank." } else { "This field is required." }],
                    "secret": "updated_at",
                    "api_key": "display_name",
                }),
            ),
        }
    });
    let scenarios = workflows("workflows:\n  - name: profile\n    steps:\n      - request: GET /profile\n  - name: check\n    steps:\n      - request: GET /signup/check\n");
    let report = compare(&config(""), &scenarios, &api).await;
    let differences: Vec<(String, Option<Value>, Option<Value>, String)> = report
        .scenarios
        .iter()
        .flat_map(|s| &s.steps)
        .flat_map(|s| &s.differences)
        .map(|d| (d.path.clone(), d.baseline.clone(), d.candidate.clone(), d.message.clone()))
        .collect();
    let find = |path: &str| {
        differences
            .iter()
            .find(|d| d.0 == path)
            .unwrap_or_else(|| panic!("no difference at {path}: {differences:?}"))
    };
    assert_eq!(find("$.display_name").1, Some(json!("Ada Lovelace")));
    assert_eq!(find("$.updated_at").1, Some(json!("2026-01-05T10:00:00Z")));
    assert_eq!(find("$.username[0]").1, Some(json!("This field is required.")));
    for (_, _, _, message) in &differences {
        assert!(!message.contains(parity_engine::redact::REDACTED), "{message}");
    }
    // Where they are, the members named as secrets are withheld as before.
    let body = scenario(&report, "profile").steps[0]
        .baseline
        .as_ref()
        .unwrap()
        .response
        .as_ref()
        .unwrap()
        .body
        .clone()
        .unwrap();
    assert_eq!(body["token"], json!("[REDACTED]"));
    assert_eq!(body["created_at"], json!("2026-01-05T10:00:00Z"));
}

const THINGS: &str = "openapi: 3.0.3\ninfo: { title: t, version: '1' }\npaths:\n  /thing:\n    get:\n      responses: { '200': { description: ok } }\n  /settings:\n    get:\n      parameters:\n        - { name: key, in: query, required: true, schema: { type: string, enum: [updated_at] } }\n        - { name: token, in: query, required: true, schema: { type: string, enum: [revision_2] } }\n      responses: { '200': { description: ok } }\n";

/// The last pass, the repair: what names a place is never rewritten by what the run learned.
/// A description gives a query parameter called `key` the value `updated_at`, which is also
/// the name of a member that differs elsewhere. The difference is reported at `$.updated_at`,
/// the rule proposed for it names `$.updated_at`, and that rule can be written to a rules
/// file and loaded again.
#[tokio::test]
async fn a_rule_and_the_path_of_a_difference_are_never_rewritten_by_what_was_learned() {
    let api = Api::new(|side, request| {
        let c = side == Side::Candidate;
        match path(request) {
            "/thing" => answer(
                200,
                json!({"id": 1, "name": "x", "updated_at": if c { "2026-01-05T10:00:07Z" } else { "2026-01-05T10:00:00Z" }, "revision_2": if c { 4 } else { 3 }}),
            ),
            _ => answer(200, json!({"ok": true})),
        }
    });
    let config = config_with_replays("");
    let report = compare(&config, &described(THINGS, &config), &api).await;
    let thing = scenario(&report, "GET /thing");
    let paths: Vec<&str> = thing.steps[0].differences.iter().map(|d| d.path.as_str()).collect();
    assert!(paths.contains(&"$.updated_at") && paths.contains(&"$.revision_2"), "{paths:?}");
    for difference in &thing.steps[0].differences {
        assert!(
            !difference.message.contains(parity_engine::redact::REDACTED),
            "{}",
            difference.message
        );
    }
    let suggestion = report
        .suggestions
        .iter()
        .find(|s| s.rule.path == "$.updated_at")
        .unwrap_or_else(|| panic!("no rule proposed at $.updated_at: {:?}", report.suggestions));
    // The rule survives the rules file.
    let dir = std::env::temp_dir().join(format!("parity-secrets-rules-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("parity.rules.yaml");
    let mut rules = parity_engine::rules::RuleFile::default();
    rules.rules.push(suggestion.rule.clone());
    rules.save(&file).unwrap();
    let loaded = parity_engine::rules::RuleFile::load(&file).unwrap();
    assert_eq!(loaded.rules[0].path, "$.updated_at");
    std::fs::remove_dir_all(&dir).ok();
}

/// A rule is offered only if it can be written as it is. The credential in use is a word
/// that is also the name of the member a rule would be proposed for: the member's name is
/// withheld like every occurrence of the credential, and no rule is proposed with a path that
/// is not one. Before, `rules accept` wrote `$.[REDACTED]` and every later run refused to load.
#[tokio::test]
async fn a_rule_that_cannot_be_written_as_it_is_is_not_proposed() {
    let api = Api::new(|side, _| {
        let c = side == Side::Candidate;
        answer(
            200,
            json!({"id": 1, "modified_on": if c { "2026-01-05T10:00:07Z" } else { "2026-01-05T10:00:00Z" }, "seen_at": if c { "2026-01-05T10:00:09Z" } else { "2026-01-05T10:00:00Z" }}),
        )
    });
    let config = config_from(
        "version: 1\nenvironments:\n  baseline: { url: \"http://baseline.test\", auth: { bearer: modified_on } }\n  candidate: { url: \"http://candidate.test\", auth: { bearer: modified_on } }\n",
        &[],
    );
    let scenarios = workflows("name: thing\nsteps:\n  - request: GET /thing\n");
    let report = compare(&config, &scenarios, &api).await;
    assert_nowhere(&report, &["modified_on"]);
    for suggestion in &report.suggestions {
        assert!(
            parity_engine::jsonpath::JsonPath::parse(&suggestion.rule.path).is_ok(),
            "a rule is proposed with a path that is not one: {:?}",
            suggestion.rule
        );
    }
    assert!(
        report.suggestions.iter().any(|s| s.rule.path == "$.seen_at"),
        "{:?}",
        report.suggestions
    );
    let withheld = report.scenarios[0].steps[0]
        .differences
        .iter()
        .find(|d| d.path.contains("REDACTED"))
        .expect("the difference at the member named like the credential is still reported");
    assert_eq!(withheld.proposal, None, "it refers to no rule");
    let ids: Vec<&String> = report.suggestions.iter().map(|s| &s.rule.id).collect();
    for difference in &report.scenarios[0].steps[0].differences {
        assert!(difference.proposal.iter().all(|id| ids.contains(&id)), "{difference:?}");
    }
}

/// The last pass, the repair: a cookie's attributes are not secrets. An environment sets a
/// session cookie with `Path`, `Domain`, `Max-Age` and `SameSite`; the project's base URL has
/// that path and that host. Every address the report records is still the address that was
/// asked, the environments' URLs are intact, and the cookie's value is written nowhere.
#[tokio::test]
async fn the_attributes_of_a_cookie_leave_every_recorded_address_intact() {
    const SESSION: &str = "s3ss10n-Kq9Zt4mVx8";
    let api = Api::new(|side, request| {
        let mut reply = match path(request) {
            "/api/v1/items" => answer(200, json!([{"id": 1, "name": "one"}])),
            "/api/v1/items/1" => answer(
                200,
                json!({"id": 1, "name": if side == Side::Candidate { "onex" } else { "one" }, "seen": SESSION}),
            ),
            _ => answer(200, json!({"ok": true, "max_age": "2592000", "mode": "Strict"})),
        };
        reply.headers.push((
            "set-cookie".into(),
            format!("sid={SESSION}; Path=/api/v1; Domain=localhost; Max-Age=2592000; HttpOnly; SameSite=Strict"),
        ));
        reply
    });
    let config = config_from(
        "version: 1\nenvironments:\n  baseline: { url: \"http://localhost:58085/api/v1\", headers: { Cookie: \"theme=default; lang=localhost\" } }\n  candidate: { url: \"http://localhost:58086/api/v1\" }\ngeneration: { variations: [valid], random_valid: 0 }\nreport: { include_unchanged_bodies: true }\n",
        &[],
    );
    let document = "openapi: 3.0.3\ninfo: { title: t, version: '1' }\npaths:\n  /items:\n    get:\n      responses: { '200': { description: ok } }\n  /items/{id}:\n    get:\n      parameters:\n        - { name: id, in: path, required: true, schema: { type: integer } }\n      responses: { '200': { description: ok } }\n  /default:\n    get:\n      responses: { '200': { description: ok } }\n";
    let report = compare(&config, &described(document, &config), &api).await;
    assert_eq!(report.run.baseline.url, "http://localhost:58085/api/v1");
    assert_eq!(report.run.candidate.url, "http://localhost:58086/api/v1");
    let mut addresses = 0;
    for scenario in &report.scenarios {
        for step in &scenario.steps {
            for (side, port) in [(&step.baseline, 58085), (&step.candidate, 58086)] {
                let url = &side.as_ref().unwrap().request.as_ref().unwrap().url;
                let parsed = url::Url::parse(url).unwrap_or_else(|e| panic!("`{url}` is no longer an address: {e}"));
                assert_eq!((parsed.host_str(), parsed.port()), (Some("localhost"), Some(port)), "{url}");
                assert!(parsed.path().starts_with("/api/v1/"), "{url}");
                assert!(!url.contains("REDACTED"), "{url}");
                addresses += 1;
            }
        }
    }
    assert!(addresses >= 6, "{addresses}");
    assert_eq!(
        scenario(&report, "GET /items/{").outcome,
        Outcome::Changed,
        "{:?}",
        verdicts(&report)
    );
    // The words of the cookie's attributes and of the configured cookie are ordinary content.
    let body = scenario(&report, "GET /default").steps[0]
        .baseline
        .as_ref()
        .unwrap()
        .response
        .as_ref()
        .unwrap()
        .body
        .clone();
    assert_eq!(body, Some(json!({"ok": true, "max_age": "2592000", "mode": "Strict"})));
    assert_nowhere(&report, &[SESSION]);
}

// ───────────────────────────── the second repair ─────────────────────────────

const THINGS_LISTED: &str = "openapi: 3.0.3\ninfo: { title: t, version: '1' }\npaths:\n  /things:\n    get:\n      responses: { '200': { description: ok } }\n  /things/{id}:\n    get:\n      parameters:\n        - { name: id, in: path, required: true, schema: { type: string } }\n      responses: { '200': { description: ok } }\n";

/// How a list of items is written in an answer.
type Wrap = fn(Value) -> Value;

/// A list of two things, wrapped as `wrap` says, and the item each is read by. `fault`: the
/// candidate's item differs in one member.
fn things(wrap: Wrap, fault: bool) -> Arc<Api> {
    Api::new(move |side, request| {
        let items = json!([{"id": 101, "name": "n0", "tier": "gold"}, {"id": 102, "name": "n1", "tier": "gold"}]);
        match path(request) {
            "/things" => answer(200, wrap(items)),
            "/things/101" => answer(
                200,
                json!({"id": 101, "name": "n0", "tier": if fault && side == Side::Candidate { "silver" } else { "gold" }}),
            ),
            _ => answer(404, json!({"error": "not found"})),
        }
    })
}

/// F12, the second repair: an item read is refused for the place its own identifier sits at,
/// and for no other. `redaction.paths` names a member that is called like the identifier
/// somewhere else in the list answer (the page's own `id`, the owner's, the `id` of a card
/// inside each item): the items' `id` is not redacted, the item is read, and a change planted
/// in it is `changed`, as it is with nothing redacted. Before, each of these was
/// `inconclusive: prerequisite_missing`, exit 0, with a reason that was not true.
#[tokio::test]
async fn a_member_named_like_the_identifier_elsewhere_in_a_list_answer_stops_no_item_read() {
    let cases: [(&str, &str, Wrap); 4] = [
        ("nothing redacted", "", |items| items),
        (
            "$.meta.id",
            "redaction: { paths: [\"$.meta.id\"] }\n",
            |items| json!({"data": items, "meta": {"id": "page-1", "total": 2}}),
        ),
        (
            "$.owner.id",
            "redaction: { paths: [\"$.owner.id\"] }\n",
            |items| json!({"data": items, "owner": {"id": 9, "slug": "core"}}),
        ),
        ("$[*].card.id", "redaction: { paths: [\"$[*].card.id\"] }\n", |items| {
            Value::Array(
                items
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|item| {
                        let mut item = item.clone();
                        item["card"] = json!({"id": format!("card_{}", item["id"]), "last4": "4242"});
                        item
                    })
                    .collect(),
            )
        }),
    ];
    for (case, extra, wrap) in cases {
        let config = config_with_replays(extra);
        let scenarios = described(THINGS_LISTED, &config);
        let mut seen = std::collections::BTreeSet::new();
        for _ in 0..4 {
            let api = things(wrap, false);
            let report = compare(&config, &scenarios, &api).await;
            let item = scenario(&report, "GET /things/{");
            assert_eq!(item.outcome, Outcome::Unchanged, "{case}: {:?} {:?}", item.reason_code, item.reason);
            assert!(
                api.addresses(Side::Baseline).contains(&"GET /things/101".to_string()),
                "{case}: {:?}",
                api.addresses(Side::Baseline)
            );
            seen.insert(verdicts(&report).join("\n"));
        }
        assert_eq!(seen.len(), 1, "{case}: identical runs gave different results: {seen:?}");
        let api = things(wrap, true);
        let report = compare(&config, &scenarios, &api).await;
        let item = scenario(&report, "GET /things/{");
        assert_eq!(item.outcome, Outcome::Changed, "{case}: {:?} {:?}", item.reason_code, item.reason);
        assert_eq!(report.policy.exit_code, 1, "{case}");
    }
}

/// And the place is still what decides: the identifier itself redacted, at its own path or
/// because the whole list is, is never put in an address, number though it is.
#[tokio::test]
async fn an_identifier_below_a_redacted_place_of_a_list_answer_fills_no_address() {
    let cases: [(&str, &str, Wrap); 3] = [
        ("$[*].id", "redaction: { paths: [\"$[*].id\"] }\n", |items| items),
        ("$.data", "redaction: { paths: [\"$.data\"] }\n", |items| json!({"data": items})),
        (
            "$.data[*]",
            "redaction: { paths: [\"$.data[*]\"] }\n",
            |items| json!({"data": items}),
        ),
    ];
    for (case, extra, wrap) in cases {
        let config = config_with_replays(extra);
        let api = things(wrap, true);
        let report = compare(&config, &described(THINGS_LISTED, &config), &api).await;
        let item = scenario(&report, "GET /things/{");
        assert_eq!(
            (item.outcome, item.reason_code),
            (Outcome::Inconclusive, Some(ReasonCode::PrerequisiteMissing)),
            "{case}: {:?}",
            verdicts(&report)
        );
        for side in [Side::Baseline, Side::Candidate] {
            assert!(
                !api.addresses(side).iter().any(|asked| asked.starts_with("GET /things/")),
                "{case}: {:?}",
                api.addresses(side)
            );
        }
    }
}

/// The floor, the second repair: what an environment issues at a redacted place is withheld
/// where the environment echoes it under an ordinary name, whatever it is made of and
/// wherever it stands. A token with no digit in it; a token inside an object beneath a
/// secret's name; a header credential and a cookie with no digit; a passphrase a person
/// wrote in a workflow under `password`; and each of them in the host of a link, before the
/// host of a link, and in a sentence that begins with an address. An ordinary word in the
/// same places is left alone, and the environment's own address is still an address.
#[tokio::test]
async fn what_was_issued_at_a_redacted_place_is_withheld_wherever_it_is_echoed() {
    const NO_DIGIT: &str = "AbCdEfGhIjKlMnOpQrStUvWx";
    const NESTED: &str = "NESTEDa1b2c3d4e5f6";
    const HEADER: &str = "HeaderTokenWithNoDigitsAtAll";
    const COOKIE: &str = "CookieValueWithNoDigitsAtAll";
    const WRITTEN: &str = "CorrectHorseBatteryStaple";
    const IN_HOST: &str = "KEYb7c8d9e0f1a2";
    const IN_SENTENCE: &str = "TOKc3d4e5f6a7b8";
    const BEFORE_HOST: &str = "USRd4e5f6a7b8c9";
    const AS_A_NAME: &str = "sess_a1B2c3D4e5f6";
    let api = Api::new(|_, request| match path(request) {
        "/login" => {
            let mut reply = answer(
                200,
                json!({"session_token": NO_DIGIT, "access_token": {"value": NESTED, "kind": "opaque-kind", "scope": "read:users"},
                       "api_key": IN_HOST, "secret": IN_SENTENCE, "refresh_token": BEFORE_HOST, "token": AS_A_NAME}),
            );
            reply.headers.push(("x-auth-token".into(), HEADER.into()));
            reply.headers.push(("set-cookie".into(), format!("sid={COOKIE}; Path=/; HttpOnly")));
            reply
        }
        "/account" => answer(
            200,
            json!({
                "last_session": NO_DIGIT, "nested": NESTED, "header": HEADER, "cookie": COOKIE,
                "error": format!("invalid password '{WRITTEN}' for admin"),
                "console": format!("https://{IN_HOST}.console.example.test"),
                "docs": format!("https://docs.example.test (use {IN_SENTENCE} as the key)"),
                "webhook": format!("https://hook:{BEFORE_HOST}@hooks.example.test/in"),
                "sessions": {AS_A_NAME: {"device": "laptop"}},
                "current": AS_A_NAME,
                "kind": "opaque-kind", "scope": "read:users", "self": "http://baseline.test/account",
            }),
        ),
        _ => answer(404, json!({})),
    });
    let scenarios = workflows(&format!(
        "name: account\nsteps:\n  - request: {{ method: POST, path: /login, body: {{ username: admin, password: \"{WRITTEN}\" }} }}\n  - request: GET /account\n"
    ));
    let report = compare(&config("report: { include_unchanged_bodies: true }\n"), &scenarios, &api).await;
    assert_nowhere(
        &report,
        &[NO_DIGIT, NESTED, HEADER, COOKIE, WRITTEN, IN_HOST, IN_SENTENCE, BEFORE_HOST],
    );
    let body = report.scenarios[0].steps[1]
        .baseline
        .as_ref()
        .unwrap()
        .response
        .as_ref()
        .unwrap()
        .body
        .clone()
        .unwrap();
    // Each echo is withheld where it stands, and what stands around it is as it was.
    assert_eq!(body["console"], json!("https://[REDACTED].console.example.test"));
    assert_eq!(body["docs"], json!("https://docs.example.test (use [REDACTED] as the key)"));
    assert_eq!(body["webhook"], json!("https://hook:[REDACTED]@hooks.example.test/in"));
    assert_eq!(body["error"], json!("invalid password '[REDACTED]' for admin"));
    // A token that an answer also uses as the name of a member is withheld as a value. As the
    // name it stays: what names a place is never rewritten by what the run learned.
    assert_eq!(body["current"], json!("[REDACTED]"));
    assert_eq!(body["sessions"][AS_A_NAME], json!({"device": "laptop"}));
    // Words inside the token object are words, and the environment's address is an address.
    assert_eq!(body["kind"], json!("opaque-kind"));
    assert_eq!(body["scope"], json!("read:users"));
    assert_eq!(body["self"], json!("http://baseline.test/account"));
    assert_eq!(report.scenarios[0].outcome, Outcome::Unchanged, "{:?}", verdicts(&report));
}

const THING: &str = "name: thing\nsteps:\n  - request: { method: GET, path: /thing, query: { sort: \"SORT\" } }\n";

fn clock_apart() -> Arc<Api> {
    Api::new(|side, _| {
        let c = side == Side::Candidate;
        answer(
            200,
            json!({"id": 1, "updated_at": if c { "2026-01-05T10:00:07Z" } else { "2026-01-05T10:00:00Z" }, "seen_at": if c { "2026-01-05T10:00:09Z" } else { "2026-01-05T10:00:00Z" }}),
        )
    })
}

/// A rule that cannot be written is not proposed, and the scenario does not say that one is.
/// A variable the configuration names as a secret holds a word that is also the name of a
/// member: the member's name is withheld wherever it is written, no rule can name it, and the
/// reason says that, and what to do, where before it ended "A rule is proposed for each:
/// `parity rules`" with nothing proposed. The difference beside it still has its rule.
#[tokio::test]
async fn a_scenario_whose_rule_cannot_be_written_does_not_say_that_one_is_proposed() {
    let config = config_from(
        "version: 1\nenvironments:\n  baseline: { url: \"http://baseline.test\", variables: { sort_token: updated_at } }\n  candidate: { url: \"http://candidate.test\", variables: { sort_token: updated_at } }\n",
        &[],
    );
    let scenarios = workflows(&THING.replace("SORT", "{{sort_token}}"));
    let report = compare(&config, &scenarios, &clock_apart()).await;
    let thing = &report.scenarios[0];
    assert_eq!(
        (thing.outcome, thing.reason_code),
        (Outcome::Inconclusive, Some(ReasonCode::RuleNeeded)),
        "{:?}",
        verdicts(&report)
    );
    let proposed: Vec<&str> = report.suggestions.iter().map(|s| s.rule.path.as_str()).collect();
    assert_eq!(proposed, ["$.seen_at"], "{:?}", report.suggestions);
    let reason = thing.reason.as_deref().unwrap();
    assert!(!reason.contains("A rule is proposed for each"), "{reason}");
    assert!(
        reason.contains("A rule is proposed for some of them (`parity rules`), and for 1 none can be"),
        "{reason}"
    );
    assert!(
        reason.contains("withholds") && reason.contains("If the value is not a secret"),
        "{reason}"
    );
    assert!(
        report
            .policy
            .warnings
            .iter()
            .any(|warning| warning.starts_with("1 rule was not proposed")),
        "{:?}",
        report.policy.warnings
    );
    // Every proposal a difference refers to is one the report holds.
    for difference in &thing.steps[0].differences {
        assert_eq!(difference.proposal.is_some(), difference.path == "$.seen_at", "{difference:?}");
    }

    // With nothing else to propose, it says that no rule is.
    let alone = Api::new(|side, _| {
        answer(
            200,
            json!({"id": 1, "updated_at": if side == Side::Candidate { "2026-01-05T10:00:07Z" } else { "2026-01-05T10:00:00Z" }}),
        )
    });
    let report = compare(&config, &scenarios, &alone).await;
    let reason = report.scenarios[0].reason.as_deref().unwrap();
    assert!(report.suggestions.is_empty(), "{:?}", report.suggestions);
    assert!(
        reason.contains("No rule is proposed") && !reason.contains("A rule is proposed"),
        "{reason}"
    );
}

/// What a workflow reads from the environment is withheld wherever it is a value. Where the
/// same word is the name of a member, it is the name: the difference is reported at
/// `$.updated_at`, its message says `$.updated_at`, and the rule for it is proposed and can
/// be written. Before, the message said `$.[REDACTED]` beside a path that did not, and the
/// rule was dropped under a reason that said it was proposed.
#[tokio::test]
async fn a_value_read_from_the_environment_that_is_also_a_members_name_costs_no_rule() {
    std::env::set_var("PARITY_TEST_SORT_FIELD", "updated_at");
    let scenarios = workflows(&THING.replace("SORT", "{{$env.PARITY_TEST_SORT_FIELD}}"));
    let api = Api::new(|side, request| {
        let c = side == Side::Candidate;
        answer(
            200,
            json!({"id": 1, "updated_at": if c { "2026-01-05T10:00:07Z" } else { "2026-01-05T10:00:00Z" }, "sorted_by": address(&request.url).split('=').nth(1)}),
        )
    });
    let report = compare(&config("report: { include_unchanged_bodies: true }\n"), &scenarios, &api).await;
    let thing = &report.scenarios[0];
    let difference = &thing.steps[0].differences[0];
    assert_eq!(difference.path, "$.updated_at");
    assert!(difference.message.starts_with("`$.updated_at`"), "{}", difference.message);
    let suggestion = report
        .suggestions
        .iter()
        .find(|s| s.rule.path == "$.updated_at")
        .unwrap_or_else(|| panic!("no rule proposed at $.updated_at: {:?}", report.suggestions));
    assert_eq!(difference.proposal.as_ref(), Some(&suggestion.rule.id));
    let reason = thing.reason.as_deref().unwrap();
    assert!(
        reason.contains("differ at $.updated_at") && reason.ends_with("A rule is proposed for each: `parity rules`."),
        "{reason}"
    );
    // As a value it is withheld: in the address that was asked, and where the answer echoes it.
    let asked = thing.steps[0].baseline.as_ref().unwrap();
    assert!(
        asked.request.as_ref().unwrap().url.ends_with("sort=%5BREDACTED%5D"),
        "{:?}",
        asked.request
    );
    assert_eq!(
        asked.response.as_ref().unwrap().body.as_ref().unwrap()["sorted_by"],
        json!("[REDACTED]")
    );
}

/// The copy `parity import` makes of a collection writes `{{$left_out.NAME}}` where a
/// credential it took out stood in another request. The collection loads; the requests
/// beside it are sent and compared as before; that one request is not sent, and is reported
/// inconclusive with what to do about it. Once both environments define the variable, it is
/// sent with each environment's own value, and the value is written nowhere, although the
/// variable's name (`x_session`) is not one that marks a secret.
#[tokio::test]
async fn a_request_that_waits_for_a_left_out_credential_stops_nothing_else() {
    const KEY_B: &str = "ROTATEKEYb-1a2b3c4d5e";
    const KEY_C: &str = "ROTATEKEYc-6f7a8b9c0d";
    let collection = json!({
        "info": {"name": "App", "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"},
        "item": [
            {"name": "orders", "request": {"method": "GET", "url": "http://h.test/orders", "header": [{"key": "X-Session", "value": KEY_B}]}},
            {"name": "rotate", "request": {"method": "POST", "url": format!("http://h.test/keys/{KEY_B}/rotate"),
                "body": {"mode": "raw", "raw": format!("{{\"note\":\"was {KEY_B}\"}}")}}},
            {"name": "ping", "request": {"method": "GET", "url": "http://h.test/ping"}},
        ]
    });
    let (copy, _) = parity_engine::sources::postman::without_credentials(&collection);
    assert!(!copy.to_string().contains(KEY_B), "{copy}");
    let (scenarios, _) = parity_engine::sources::postman::import(&copy, "app.postman.json").unwrap();
    assert_eq!(scenarios.len(), 3);
    // Nothing has to be defined for the copy to load.
    assert!(scenarios.iter().all(|s| s.undefined_variables(&[]).is_empty()));
    let api = || Api::new(|_, request| answer(200, json!({"asked": address(&request.url)})));

    let unsupplied = api();
    let config = config_from(
        "version: 1\nenvironments:\n  baseline: { url: \"http://baseline.test\", allow_mutations: true }\n  candidate: { url: \"http://candidate.test\", allow_mutations: true }\nexecution: { nondeterminism_check: off }\n",
        &[],
    );
    let report = compare(&config, &scenarios, &unsupplied).await;
    let rotate = scenario(&report, "rotate");
    assert_eq!(
        (rotate.outcome, rotate.reason_code),
        (Outcome::Inconclusive, Some(ReasonCode::TemplateError)),
        "{:?}",
        verdicts(&report)
    );
    let reason = rotate.reason.as_deref().unwrap();
    assert!(
        reason.contains("left out when the collection was imported") && reason.contains("define `x_session`"),
        "{reason}"
    );
    for name in ["orders", "ping"] {
        assert_eq!(scenario(&report, name).outcome, Outcome::Unchanged, "{:?}", verdicts(&report));
    }
    for side in [Side::Baseline, Side::Candidate] {
        let asked = unsupplied.addresses(side);
        assert!(
            asked.contains(&"GET /orders".to_string()) && asked.contains(&"GET /ping".to_string()),
            "{asked:?}"
        );
        assert!(
            !asked.iter().any(|a| a.contains("/keys/")),
            "the request was sent without its credential: {asked:?}"
        );
    }

    let supplied = api();
    let config = config_from(
        &format!(
            "version: 1\nenvironments:\n  baseline: {{ url: \"http://baseline.test\", allow_mutations: true, variables: {{ x_session: \"{KEY_B}\" }} }}\n  candidate: {{ url: \"http://candidate.test\", allow_mutations: true, variables: {{ x_session: \"{KEY_C}\" }} }}\nexecution: {{ nondeterminism_check: off }}\nreport: {{ include_unchanged_bodies: true }}\n"
        ),
        &[],
    );
    let report = compare(&config, &scenarios, &supplied).await;
    assert!(supplied.addresses(Side::Baseline).contains(&format!("POST /keys/{KEY_B}/rotate")));
    assert!(supplied.addresses(Side::Candidate).contains(&format!("POST /keys/{KEY_C}/rotate")));
    assert!(supplied.received(Side::Candidate).join("\n").contains(&format!("was {KEY_C}")));
    assert_nowhere(&report, &[KEY_B, KEY_C]);
}

/// The same when the place the credential is repeated at is a variable of the collection: a
/// request that uses the variable waits for the credential like one that holds the reference
/// itself. The text of the reference is never sent in the credential's place.
#[tokio::test]
async fn a_variable_that_repeats_a_left_out_credential_is_never_sent_as_its_own_text() {
    const KEY: &str = "VARIABLEKEY-1a2b3c4d5e";
    let collection = json!({
        "info": {"name": "App", "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"},
        "variable": [{"key": "tenant", "value": KEY}, {"key": "region", "value": "eu"}],
        "item": [
            {"name": "orders", "request": {"method": "GET", "url": "http://h.test/orders/{{region}}", "header": [{"key": "X-Session", "value": KEY}]}},
            {"name": "tenant", "request": {"method": "GET", "url": "http://h.test/tenants/{{tenant}}/usage"}},
        ]
    });
    let (copy, _) = parity_engine::sources::postman::without_credentials(&collection);
    assert!(!copy.to_string().contains(KEY), "{copy}");
    let (scenarios, _) = parity_engine::sources::postman::import(&copy, "app.postman.json").unwrap();
    assert!(scenarios.iter().all(|s| s.undefined_variables(&[]).is_empty()));
    let api = Api::new(|_, request| answer(200, json!({"asked": address(&request.url)})));
    let report = compare(&config(""), &scenarios, &api).await;
    assert_eq!(scenario(&report, "orders").outcome, Outcome::Unchanged, "{:?}", verdicts(&report));
    let tenant = scenario(&report, "tenant");
    assert_eq!(
        (tenant.outcome, tenant.reason_code),
        (Outcome::Inconclusive, Some(ReasonCode::TemplateError)),
        "{:?}",
        verdicts(&report)
    );
    assert!(
        tenant.reason.as_deref().unwrap().contains("define `x_session`"),
        "{:?}",
        tenant.reason
    );
    for side in [Side::Baseline, Side::Candidate] {
        let asked = api.addresses(side);
        assert!(
            !asked.is_empty() && asked.iter().all(|address| address == "GET /orders/eu"),
            "only the request that needs no credential is sent: {asked:?}"
        );
    }
}

/// F13 note 5: the last pass does not get slower with the number of values learned. Five
/// thousand tokens against a document of a few megabytes is sealed in about the time one is.
/// (Measured, not asserted to a deadline: run with `--ignored --nocapture`.)
#[test]
#[ignore = "a measurement; run with --ignored --nocapture"]
fn the_last_pass_costs_the_same_however_much_was_learned() {
    use parity_engine::redact::Redactor;
    let document = |n: usize| -> Value {
        Value::Array(
            (0..n)
                .map(|i| {
                    json!({
                        "id": i,
                        "url": format!("http://candidate.test/api/v1/orders/{i}/items?page=2&limit=50"),
                        "message": format!("`$.items[{i}].total` changed from 10 to 11 in the answer to request number {i}."),
                        "body": {"name": format!("Customer number {i}"), "note": "nothing in particular to see in this text at all", "token": format!("TOK-{:016x}", i * 2654435761usize)},
                    })
                })
                .collect(),
        )
    };
    let doc = document(20_000);
    let bytes = serde_json::to_string(&doc).unwrap().len();
    for learned in [0usize, 1, 100, 5_000, 50_000] {
        let redactor = Redactor::new(&Default::default(), &["configured-secret-0123456789".to_string()]).unwrap();
        for i in 0..learned {
            redactor.learn(&format!("TOK-{:016x}", i * 2654435761usize));
        }
        let started = std::time::Instant::now();
        let sealed = redactor.seal(&doc).unwrap();
        let took = started.elapsed();
        let left = serde_json::to_string(&sealed).unwrap().matches("TOK-").count();
        println!(
            "{learned:>6} learned values, {} MB: sealed in {took:?}; tokens left: {left}",
            bytes / 1_000_000
        );
        assert_eq!(left, 20_000usize.saturating_sub(learned.min(20_000)));
    }
}

// ───────────────────────────── where this package meets the others ─────────────────────────────

/// F56, at the engine. The command refuses an address it cannot use before the engine reads
/// it, in words of its own. Whoever loads a configuration without the command gets the
/// engine's, and those name the address without its credentials too.
#[test]
fn a_configuration_error_names_an_address_without_its_password() {
    let password = "Up/w#rd-SECRET-0123456789";
    let error = Config::parse(
        "version: 1\nenvironments:\n  baseline: { url: \"https://ci:${PW}@staging.example.test\" }\n  candidate: { url: \"https://ci:${PW}@preview.example.test\" }\nsources: []\n",
        Path::new("parity.yaml"),
        PathBuf::from("."),
        &|name| (name == "PW").then(|| password.to_string()),
    )
    .and_then(|config| config.validate().map(|()| config))
    .expect_err("an address whose password ends its host early is not a URL");
    let said = format!("{error} {}", error.hint.clone().unwrap_or_default());
    assert!(
        said.contains("environments.baseline.url `https://staging.example.test` is not a valid URL"),
        "{said}"
    );
    assert!(
        !said.contains(password) && !said.contains("Up/w") && !said.contains("rd-SECRET"),
        "{said}"
    );
}

/// A scenario that both environments answered with the same redirect says where the redirect
/// led. That sentence is text of the report like any other: a secret the run knows is not in
/// it. And where it led is a header of the answer, which a copy below `full` does not carry:
/// the uploaded sentence goes without it, and the verdict is the one the local report has.
#[tokio::test]
async fn where_a_redirect_led_is_said_without_a_known_secret_and_is_not_uploaded() {
    const BEARER: &str = "BEARERb-9f8e7d6c5b4a3928";
    const TICKET: &str = "TICKET-4c4c5d5d6e6e7f7f";
    let config = config_from(
        "version: 1\nenvironments:\n  baseline: { url: \"http://baseline.test\", auth: { bearer: \"${BEARER}\" } }\n  candidate: { url: \"http://candidate.test\", auth: { bearer: \"${BEARER}\" } }\nexecution: { nondeterminism_check: off }\n",
        &[("BEARER", BEARER)],
    );
    let scenarios = parse_requests(
        "requests:\n  - name: GET /orders\n    path: /orders\n  - name: GET /health\n    path: /health\n",
        Path::new("r.yaml"),
        "r.yaml",
    )
    .unwrap();
    let api = Api::new(|_, request| match path(request) {
        "/orders" => Reply {
            status: 302,
            // The sign-in page is handed the caller's own token, and a ticket nothing names.
            headers: vec![(
                "location".into(),
                format!("/sign-in/acme?next=%2Forders&as={BEARER}&ticket={TICKET}"),
            )],
            body: Vec::new(),
        },
        _ => answer(200, json!({"ok": true})),
    });
    let report = compare(&config, &scenarios, &api).await;
    let orders = scenario(&report, "GET /orders");
    assert_eq!(
        (orders.outcome, orders.matched),
        (Outcome::Unchanged, Some(parity_engine::report::Matched::Redirect)),
        "{:?}",
        verdicts(&report)
    );
    let reason = orders.reason.clone().unwrap_or_default();
    assert!(reason.contains("to `/sign-in/acme?next=%2Forders&as="), "{reason}");
    assert_nowhere(&report, &[BEARER]);
    for level in levels() {
        let copy = upload::disclose(&report, level);
        let uploaded = scenario(&copy, "GET /orders").reason.clone().unwrap_or_default();
        assert!(
            uploaded.contains("was redirected by both environments to the same place (302, to `…`)"),
            "{}: {uploaded}",
            level.as_str()
        );
        let text = serde_json::to_string(&copy).unwrap();
        for returned in ["/sign-in/acme", TICKET, "next=%2Forders"] {
            assert!(
                !text.contains(returned),
                "{}: `{returned}` was uploaded: {uploaded}",
                level.as_str()
            );
        }
        assert_eq!(verdicts(&copy), verdicts(&report), "{}", level.as_str());
    }
    assert_eq!(upload::disclose(&report, Disclosure::Full).scenarios, report.scenarios);
}

/// The credential check runs before the scenarios and asks an operation once more with
/// nothing that identifies the caller. With it on, as it is by default: what the check sends
/// without credentials holds none, what it and the scenarios send with them holds each
/// environment's own, and nothing the check or the run then writes holds either, whatever
/// the environments echo.
#[tokio::test]
async fn the_credential_check_and_the_last_pass_together_write_no_credential() {
    const BEARER_B: &str = "BEARERb-9f8e7d6c5b4a3928";
    const BEARER_C: &str = "BEARERc-1a2b3c4d5e6f7089";
    const KEY_B: &str = "QUERYKEYb-7d7d8e8e9f9f0a0a";
    const KEY_C: &str = "QUERYKEYc-3f3f4a4a5b5b6c6c";
    let mut config = config_from(
        "version: 1\nenvironments:\n  baseline: { url: \"http://baseline.test\", auth: { bearer: \"${BEARER_B}\" }, query: { api_key: \"${KEY_B}\" } }\n  candidate: { url: \"http://candidate.test\", auth: { bearer: \"${BEARER_C}\" }, query: { api_key: \"${KEY_C}\" } }\nexecution: { nondeterminism_check: off }\nreport: { include_unchanged_bodies: true }\n",
        &[("BEARER_B", BEARER_B), ("BEARER_C", BEARER_C), ("KEY_B", KEY_B), ("KEY_C", KEY_C)],
    );
    config.execution.preflight = true;
    let scenarios = parse_requests(
        "requests:\n  - name: GET /account\n    path: /account\n    credentials: true\n  - name: GET /orders\n    path: /orders\n    credentials: true\n",
        Path::new("r.yaml"),
        "r.yaml",
    )
    .unwrap();
    let api = Api::new(|side, request| {
        let (bearer, key) = if side == Side::Baseline {
            (BEARER_B, KEY_B)
        } else {
            (BEARER_C, KEY_C)
        };
        let signed = request
            .headers
            .iter()
            .any(|(name, value)| name.eq_ignore_ascii_case("authorization") && value == &format!("Bearer {bearer}"))
            && address(&request.url).contains(&format!("api_key={key}"));
        if !signed {
            // A refusal that repeats whatever it was given.
            return answer(401, json!({"error": "unauthorised", "asked": address(&request.url)}));
        }
        // An answer that repeats the caller's credentials under names nobody lists.
        answer(
            200,
            json!({"asked": address(&request.url), "caller": format!("signed in with {bearer}"), "items": [1, 2]}),
        )
    });
    let report = compare(&config, &scenarios, &api).await;
    let check = report.credentials.as_ref().expect("the check ran");
    use parity_engine::report::CredentialOutcome::Accepted;
    assert_eq!((check.baseline, check.candidate), (Accepted, Accepted), "{}", check.message);
    assert!(check.probes.iter().any(|probe| !probe.with_credentials), "{:?}", check.probes);
    // What each environment was sent: its own credentials or none, never the other's.
    for (side, own, other) in [
        (Side::Baseline, [BEARER_B, KEY_B], [BEARER_C, KEY_C]),
        (Side::Candidate, [BEARER_C, KEY_C], [BEARER_B, KEY_B]),
    ] {
        let received = api.received(side);
        let with: Vec<&String> = received.iter().filter(|r| own.iter().all(|secret| r.contains(secret))).collect();
        let without: Vec<&String> = received.iter().filter(|r| own.iter().all(|secret| !r.contains(secret))).collect();
        assert_eq!(
            with.len() + without.len(),
            received.len(),
            "a request carried one credential and not the other: {received:?}"
        );
        let asked_without = check
            .probes
            .iter()
            .filter(|probe| {
                !probe.with_credentials
                    && if side == Side::Baseline {
                        probe.baseline_answer.is_some()
                    } else {
                        probe.candidate_answer.is_some()
                    }
            })
            .count();
        assert_eq!(without.len(), asked_without, "{received:?}");
        assert!(
            received.iter().all(|r| other.iter().all(|secret| !r.contains(secret))),
            "{received:?}"
        );
    }
    // Every scenario was answered as the operation by both (each repeats its own caller's
    // credentials, so the two answers differ, at places whose values are withheld).
    for scenario in &report.scenarios {
        let statuses: Vec<Option<u16>> = [&scenario.steps[0].baseline, &scenario.steps[0].candidate]
            .into_iter()
            .map(|exchange| exchange.as_ref().and_then(|e| e.response.as_ref()).map(|r| r.status))
            .collect();
        assert_eq!(statuses, [Some(200), Some(200)], "{:?}", verdicts(&report));
    }
    assert_nowhere(&report, &[BEARER_B, BEARER_C, KEY_B, KEY_C]);
}

/// A collection copied into a project holds none of its credentials, and still says which of
/// its requests carried one: the copy marks the same requests as the collection it was made
/// from, so the credential check asks the same operations first.
#[test]
fn the_copy_of_a_collection_marks_the_requests_that_carried_a_credential() {
    use parity_engine::sources::postman;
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
            get("by query", format!("/v1/accounts/reports?api_key={STORED}&page_token=p2").as_str(), json!({})),
            get("by a place in a list", "/v1/accounts/pages?page_token=p2", json!({})),
            { "name": "Admin", "auth": bearer, "item": [
                get("inherited", "/v1/accounts/invoices", json!({})),
                get("opted out", "/v1/status", json!({ "auth": { "type": "noauth" } })),
            ]},
        ]
    });
    let marks = |collection: &Value| -> Vec<(String, bool)> {
        let (scenarios, _) = postman::import(collection, "shop.postman.json").unwrap();
        scenarios.iter().map(|s| (s.name.clone(), s.secured)).collect()
    };
    let expected: Vec<(String, bool)> = [
        ("root", false),
        ("ping", false),
        ("orders", true),
        ("by header", true),
        ("by key header", true),
        ("by query", true),
        // A place in a list is not a key: it is sent as it was recorded, and marks nothing.
        ("by a place in a list", false),
        ("inherited", true),
        ("opted out", false),
    ]
    .into_iter()
    .map(|(name, marked)| (name.to_string(), marked))
    .collect();
    assert_eq!(marks(&collection), expected);
    let (copy, left_out) = postman::without_credentials(&collection);
    assert!(!left_out.is_empty());
    assert!(!copy.to_string().contains(STORED), "{copy}");
    assert_eq!(marks(&copy), expected, "{copy}");
    // What is sent is the same from both: no stored credential, and the place in the list.
    for source in [&collection, &copy] {
        let (scenarios, _) = postman::import(source, "shop.postman.json").unwrap();
        let sent = format!("{:?}", scenarios.iter().map(|s| &s.steps[0].request).collect::<Vec<_>>());
        assert!(!sent.contains(STORED) && !sent.contains("api_key"), "{sent}");
        assert_eq!(sent.matches("page_token").count(), 2, "{sent}");
    }
}

/// An import leaves a key out of a request's address and says where to configure it instead:
/// under `environments.<name>.query`, by the name it travelled under. Configured there, it is
/// the environment's credential for the check that runs before the scenarios, whatever that
/// name is among the ones an import leaves out: a wrong key stops the run, and is not passed
/// over as "no credentials configured".
#[tokio::test]
async fn a_key_configured_where_an_import_says_is_a_credential_for_the_check() {
    use parity_engine::report::{CredentialOutcome, CredentialReason};
    const KEY: &str = "QUERYKEY-7d7d8e8e9f9f0a0a";
    for name in ["auth", "sid", "access_token", "api_key"] {
        let (imported, notes) =
            parity_engine::sources::import::from_curl(&format!("curl 'http://recorded.test/orders?{name}={KEY}&limit=2'\n")).unwrap();
        assert!(
            imported[0].credentialed && imported[0].query.iter().all(|(known, _)| known != name),
            "{name}: {imported:?}"
        );
        assert!(
            notes.iter().any(|note| note.contains("environments.<name>.query")),
            "{name}: {notes:?}"
        );
        let written = parity_engine::sources::import::write(imported, "calls.sh", notes);
        let scenarios = parse_requests(&written.requests_yaml.unwrap(), Path::new("r.yaml"), "r.yaml").unwrap();
        let api = Api::new(move |_, request| {
            if address(&request.url).contains(&format!("{name}={KEY}")) {
                answer(200, json!({"items": [1, 2]}))
            } else {
                answer(401, json!({"message": "unauthorised"}))
            }
        });
        for (configured, stopped) in [(KEY, false), ("WRONGKEY-0000000000000000", true)] {
            let mut config = config_from(
                &format!("version: 1\nenvironments:\n  baseline: {{ url: \"http://baseline.test\", query: {{ {name}: \"${{KEY}}\" }} }}\n  candidate: {{ url: \"http://candidate.test\", query: {{ {name}: \"${{KEY}}\" }} }}\nexecution: {{ nondeterminism_check: off }}\n"),
                &[("KEY", configured)],
            );
            config.execution.preflight = true;
            let report = compare(&config, &scenarios, &api).await;
            let check = report.credentials.as_ref().unwrap_or_else(|| panic!("{name}: no credential check"));
            assert_ne!(
                check.baseline_reason,
                Some(CredentialReason::NoneConfigured),
                "{name}: {}",
                check.message
            );
            assert_eq!(report.preflight.is_some(), stopped, "{name} with {configured}: {}", check.message);
            if stopped {
                assert_eq!(
                    (check.baseline, check.candidate),
                    (CredentialOutcome::Rejected, CredentialOutcome::Rejected),
                    "{name}"
                );
            } else {
                assert_eq!(
                    (check.baseline, check.candidate),
                    (CredentialOutcome::Accepted, CredentialOutcome::Accepted),
                    "{name}: {}",
                    check.message
                );
                assert_eq!(report.scenarios[0].outcome, Outcome::Unchanged, "{name}: {:?}", verdicts(&report));
            }
            assert_nowhere(&report, &[configured]);
        }
    }
}
