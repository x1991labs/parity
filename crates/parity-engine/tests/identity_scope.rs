//! Where a correspondence between identifiers applies, what it may rest on, and what it takes
//! to rely on it.
//!
//! Each test is two small synthetic servers, identical unless the test says otherwise, and a
//! whole comparison. Nothing in them is specific to any product. The findings of the review
//! of 29 November 2026 that each test pins are named above it.
//!
//! What they hold the engine to:
//!
//! * A pair of identifiers belongs to one kind of resource. It is applied where a value is
//!   known to name a resource of that kind, and nowhere else: not to another resource's
//!   identifier, a page size, a sentence, or a request about something else.
//! * Nothing is paired from the answers: not rows with the same number, not a second
//!   identifier that differs the same way twice.
//! * A pair made by a key says the two resources are the same one. That the candidate's
//!   identifier is right takes something else in the run to confirm.
//! * A request names a resource for the candidate by the candidate's identifier only where
//!   the request says which kind of resource it names, and never a credential.
//! * A read that failed while identity was being established establishes nothing.

use parity_engine::config::Config;
use parity_engine::report::{Report, TransportErrorKind};
use parity_engine::rules::Rule;
use parity_engine::runner::{run, RunOptions};
use parity_engine::scenario::{parse_requests, parse_workflows, Scenario};
use parity_engine::transport::{PreparedRequest, RawResponse, Side, Transport, TransportError};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

// ───────────────────────────── two synthetic environments ─────────────────────────────

/// One request as an environment received it.
#[derive(Debug, Clone)]
struct Call {
    side: Side,
    method: String,
    /// The address with its query: `/boards?limit=17`.
    target: String,
    /// The address alone.
    path: String,
    headers: Vec<(String, String)>,
    body: String,
    /// How many requests for this method and address this side had received before this one.
    nth: usize,
}

enum Answer {
    Json(u16, Value),
    Text(u16, &'static str),
    /// With a `Retry-After` of this many seconds.
    Limited(u64),
    Fail(TransportErrorKind),
}

/// Whether an identifier in an answer is the one an address names.
fn is_id(value: &Value, wanted: &str) -> bool {
    match value {
        Value::String(text) => text == wanted,
        Value::Number(number) => wanted.parse::<u64>().ok() == number.as_u64(),
        _ => false,
    }
}

fn ok(body: Value) -> Answer {
    Answer::Json(200, body)
}
fn missing() -> Answer {
    Answer::Json(404, json!({"error": "not found"}))
}

struct Api {
    answer: Box<dyn Fn(&Call) -> Answer + Send + Sync>,
    log: Mutex<Vec<Call>>,
}

impl Api {
    fn new(answer: impl Fn(&Call) -> Answer + Send + Sync + 'static) -> Api {
        Api {
            answer: Box::new(answer),
            log: Mutex::new(Vec::new()),
        }
    }

    /// `METHOD target` of everything one side received, in order.
    fn received(&self, side: Side) -> Vec<String> {
        self.log
            .lock()
            .unwrap()
            .iter()
            .filter(|call| call.side == side)
            .map(|call| format!("{} {}", call.method, call.target))
            .collect()
    }

    fn calls(&self, side: Side) -> Vec<Call> {
        self.log.lock().unwrap().iter().filter(|call| call.side == side).cloned().collect()
    }
}

impl Transport for Api {
    async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        let target = request
            .url
            .split("://")
            .nth(1)
            .and_then(|rest| rest.find('/').map(|at| rest[at..].to_string()))
            .unwrap_or_else(|| "/".to_string());
        let path = target.split('?').next().unwrap_or_default().to_string();
        let call = {
            let mut log = self.log.lock().unwrap();
            let nth = log
                .iter()
                .filter(|c| c.side == side && c.method == request.method && c.path == path)
                .count();
            let call = Call {
                side,
                method: request.method.clone(),
                target,
                path,
                headers: request.headers.clone(),
                body: String::from_utf8_lossy(request.body.as_deref().unwrap_or_default()).to_string(),
                nth,
            };
            log.push(call.clone());
            call
        };
        let answered = |status: u16, body: Vec<u8>, kind: &str, more: Vec<(String, String)>| {
            let mut headers = vec![("content-type".to_string(), kind.to_string())];
            headers.extend(more);
            Ok(RawResponse {
                status,
                headers,
                body,
                duration: Duration::from_millis(1),
            })
        };
        match (self.answer)(&call) {
            Answer::Json(status, body) => answered(status, serde_json::to_vec(&body).unwrap(), "application/json", Vec::new()),
            Answer::Text(status, text) => answered(status, text.as_bytes().to_vec(), "text/html", Vec::new()),
            Answer::Limited(seconds) => answered(
                429,
                b"{\"error\":\"slow down\"}".to_vec(),
                "application/json",
                vec![("retry-after".to_string(), seconds.to_string())],
            ),
            Answer::Fail(kind) => Err(TransportError::new(kind, "the connection was reset")),
        }
    }
}

/// A configuration for two environments on addresses nothing answers. `check` leaves the
/// nondeterminism check as it is by default; without it the check is off.
fn config(extra: &str, check: bool) -> Config {
    let execution = if check {
        "execution: { preflight: false }"
    } else {
        "execution: { preflight: false, nondeterminism_check: off }"
    };
    let raw = format!(
        "version: 1\nenvironments:\n  baseline: {{ url: \"http://baseline.test\" }}\n  candidate: {{ url: \"http://candidate.test\" }}\n{execution}\n{extra}"
    );
    Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap_or_else(|error| panic!("{}", error.message))
}

fn requests(yaml: &str) -> Vec<Scenario> {
    parse_requests(yaml, Path::new("calls.yaml"), "calls.yaml").unwrap()
}

/// One read per address, named by the address.
fn reads(paths: &[&str]) -> Vec<Scenario> {
    let body: String = paths
        .iter()
        .map(|path| format!("  - {{ name: \"{path}\", path: \"{path}\" }}\n"))
        .collect();
    requests(&format!("requests:\n{body}"))
}

fn workflows(yaml: &str) -> Vec<Scenario> {
    parse_workflows(yaml, Path::new("w.yaml"), "w.yaml").unwrap()
}

/// The scenarios an OpenAPI description with these `GET` paths generates.
fn described(paths: &[&str]) -> Vec<Scenario> {
    let mut document = String::from("openapi: 3.0.3\ninfo: { title: t, version: '1' }\npaths:\n");
    for path in paths {
        document.push_str(&format!("  {path}:\n    get:\n"));
        let params: Vec<&str> = path.split('{').skip(1).filter_map(|rest| rest.split('}').next()).collect();
        if !params.is_empty() {
            document.push_str("      parameters:\n");
            for name in params {
                document.push_str(&format!(
                    "        - {{ name: {name}, in: path, required: true, schema: {{ type: string }}, example: made-up }}\n"
                ));
            }
        }
        document.push_str("      responses: { '200': { description: ok } }\n");
    }
    let config = config("generation: { variations: [valid], random_valid: 0 }\n", false);
    let root: Value = serde_yaml_ng::from_str(&document).unwrap();
    parity_engine::sources::openapi::generate(
        &root,
        "openapi.yaml",
        &config.generation,
        &parity_engine::sources::openapi::Filter::default(),
        &[],
    )
    .unwrap()
}

async fn compare(api: &Api, config: &Config, scenarios: &[Scenario]) -> Run {
    let report = run(config, scenarios, api, &RunOptions::default(), &CancellationToken::new(), &|_| {})
        .await
        .unwrap_or_else(|error| panic!("{}", error.message));
    Run {
        json: serde_json::to_value(&report).unwrap(),
        report,
    }
}

/// A finished comparison. Read through its JSON, as a consumer of the report reads it.
struct Run {
    report: Report,
    json: Value,
}

impl Run {
    fn scenario(&self, name: &str) -> &Value {
        let all = self.json["scenarios"].as_array().unwrap();
        all.iter()
            .find(|s| s["name"] == name)
            .or_else(|| all.iter().find(|s| s["name"].as_str().is_some_and(|n| n.starts_with(name))))
            .unwrap_or_else(|| panic!("no scenario `{name}` in\n{}", self.summary()))
    }

    /// `changed`, `unchanged`, `inconclusive:identity_unresolved`, …
    fn outcome(&self, name: &str) -> String {
        let scenario = self.scenario(name);
        match scenario["reason_code"].as_str() {
            Some(code) if scenario["outcome"] != "changed" => format!("{}:{code}", scenario["outcome"].as_str().unwrap()),
            _ => scenario["outcome"].as_str().unwrap().to_string(),
        }
    }

    fn equivalence(&self, name: &str) -> String {
        self.scenario(name)["equivalence"].as_str().unwrap_or_default().to_string()
    }

    fn differences(&self, name: &str) -> Vec<&Value> {
        self.scenario(name)["steps"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|step| step["differences"].as_array().unwrap())
            .collect()
    }

    /// The places of the differences that count as changes.
    fn changes(&self, name: &str) -> Vec<String> {
        self.differences(name)
            .iter()
            .filter(|d| d.get("unsettled").is_none())
            .map(|d| d["path"].as_str().unwrap().to_string())
            .collect()
    }

    fn unsettled(&self, name: &str) -> Vec<String> {
        self.differences(name)
            .iter()
            .filter(|d| d.get("unsettled").is_some())
            .map(|d| d["path"].as_str().unwrap().to_string())
            .collect()
    }

    fn messages(&self, name: &str) -> String {
        self.differences(name)
            .iter()
            .map(|d| d["message"].as_str().unwrap_or_default())
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn mappings(&self) -> Vec<&Value> {
        self.json["identity"]["mappings"]
            .as_array()
            .map(|m| m.iter().collect())
            .unwrap_or_default()
    }

    /// `baseline → candidate` of every pair made.
    fn pairs(&self) -> Vec<String> {
        let text = |v: &Value| v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string());
        self.mappings()
            .iter()
            .map(|m| format!("{} → {}", text(&m["baseline"]), text(&m["candidate"])))
            .collect()
    }

    fn conflicts(&self) -> usize {
        self.json["identity"]["conflicts"].as_array().map_or(0, Vec::len)
    }

    fn problems(&self) -> Vec<String> {
        self.json["identity"]["problems"]
            .as_array()
            .map(|p| p.iter().map(|x| x.as_str().unwrap().to_string()).collect())
            .unwrap_or_default()
    }

    fn summary(&self) -> String {
        self.report
            .scenarios
            .iter()
            .map(|s| {
                format!(
                    "{}: {:?} {:?} {}\n{}",
                    s.name,
                    s.outcome,
                    s.reason_code,
                    s.reason.clone().unwrap_or_default(),
                    s.steps
                        .iter()
                        .flat_map(|x| &x.differences)
                        .map(|d| format!("    {}\n", d.message))
                        .collect::<String>()
                )
            })
            .collect::<String>()
            + &format!(
                "identity: {}\n",
                serde_json::to_string_pretty(&self.json["identity"]).unwrap_or_default()
            )
    }
}

/// What every scenario came to, by name.
fn outcomes(run: &Run) -> Vec<(String, String)> {
    run.report
        .scenarios
        .iter()
        .map(|s| (s.name.clone(), run.outcome(&s.name)))
        .collect()
}

// ───────────────────────────── a pair belongs to a kind of resource ─────────────────────────────

/// Users are numbered 17, 18 in the baseline and 23, 24 in the candidate. Boards have the same
/// numbers and the same contents in both, and one of those numbers is 17.
fn users_and_boards(fault: bool) -> Api {
    Api::new(move |call| {
        let ids = if call.side == Side::Baseline { [17, 18] } else { [23, 24] };
        let users = json!([
            {"id": ids[0], "email": "ada@example.test", "name": "Ada"},
            {"id": ids[1], "email": "bob@example.test", "name": "Bob"},
        ]);
        let board = |id: u64| {
            json!({"id": id, "title": if id == 17 { "Roadmap" } else { "Archive" }, "owner_id": ids[0],
            "columns": if fault && id == 17 && call.side == Side::Candidate { Value::Null } else { json!(["todo", "done"]) }})
        };
        let segments: Vec<&str> = call.path.split('/').filter(|s| !s.is_empty()).collect();
        match (call.method.as_str(), segments.as_slice()) {
            ("GET", ["users"]) => ok(users),
            ("GET", ["users", id]) => users
                .as_array()
                .unwrap()
                .iter()
                .find(|u| is_id(&u["id"], id))
                .map_or_else(missing, |u| ok(u.clone())),
            ("GET", ["boards"]) => ok(json!({"items": [board(17), board(23)], "limit": 17})),
            ("GET", ["boards", id]) => match id.parse::<u64>() {
                Ok(id @ (17 | 23)) => ok(board(id)),
                _ => missing(),
            },
            ("PUT" | "DELETE", ["boards", id]) => ok(json!({"ok": true, "board": id})),
            ("POST", ["boards", id, "cards"]) => Answer::Json(201, json!({"created": true, "board": id})),
            _ => missing(),
        }
    })
}

const USERS_KEY: &str = "identity:\n  resources:\n    - { name: users, request: GET /users, key: [email] }\n";

/// Every way a person can say that user 17 is user 23: a declared key, the same key accepted
/// as a rule, and the pair stated outright.
fn ways_to_pair_users() -> Vec<(&'static str, Config)> {
    let mut accepted = config("", false);
    accepted.approved = vec![Rule::natural_key("users", "GET /users", &["email".to_string()])];
    vec![
        ("declared key", config(USERS_KEY, false)),
        ("accepted rule", accepted),
        (
            "stated pair",
            config(
                "identity:\n  map:\n    - { resource: users, baseline: 17, candidate: 23 }\n    - { resource: users, baseline: 18, candidate: 24 }\n",
                false,
            ),
        ),
    ]
}

// F05
#[tokio::test]
async fn a_request_about_another_resource_is_sent_as_written_whatever_users_are_paired() {
    let written = "requests:\n  - { name: user 17, path: /users/17 }\n  - { name: board 17, path: /boards/17 }\n  - { name: page size 17, path: /boards, query: { limit: \"17\" } }\n  - { name: rename board 17, method: PUT, path: /boards/17, body: { title: Roadmap } }\n  - { name: delete board 17, method: DELETE, path: /boards/17 }\n  - { name: card on board 17, method: POST, path: /boards/17/cards, body: { position: 17, board: \"17\" } }\n";
    for (way, config) in ways_to_pair_users() {
        let api = users_and_boards(false);
        let run = compare(&api, &config, &requests(written)).await;
        let candidate = api.received(Side::Candidate);
        // The user is asked for under the candidate's own number, the scenario's own request.
        assert!(candidate.contains(&"GET /users/23".to_string()), "{way}: {candidate:?}");
        let user = run.scenario("user 17")["steps"][0]["candidate"]["request"].clone();
        assert_eq!(user["resolved"].as_array().unwrap().len(), 1, "{way}: {user}");
        assert!(user["written"].as_str().unwrap().ends_with("/users/17"), "{way}: {user}");
        // Nothing about a board is touched: not a read, not a query value, not a write.
        for sent in [
            "GET /boards/17",
            "GET /boards?limit=17",
            "PUT /boards/17",
            "DELETE /boards/17",
            "POST /boards/17/cards",
        ] {
            assert!(
                candidate.contains(&sent.to_string()),
                "{way}: `{sent}` did not reach the candidate as written: {candidate:?}"
            );
        }
        assert!(
            !candidate
                .iter()
                .any(|sent| sent.contains("/boards/23") || sent.contains("limit=23")),
            "{way}: {candidate:?}"
        );
        let card = api.calls(Side::Candidate).into_iter().find(|c| c.method == "POST").unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&card.body).unwrap(),
            json!({"position": 17, "board": "17"}),
            "{way}"
        );
        for name in ["board 17", "page size 17", "rename board 17", "delete board 17", "card on board 17"] {
            let request = &run.scenario(name)["steps"][0]["candidate"]["request"];
            assert!(
                request.get("resolved").map_or(true, |r| r.as_array().unwrap().is_empty()),
                "{way} {name}: {request}"
            );
            assert!(request.get("written").is_none(), "{way} {name}: {request}");
        }
        assert_eq!(
            run.report.summary.changed,
            0,
            "{way}: two identical environments\n{}",
            run.summary()
        );
        assert_eq!(run.conflicts(), 0, "{way}");
    }
}

// F05
#[tokio::test]
async fn a_fault_in_another_resource_is_reported_before_and_after_users_are_paired() {
    let scenarios = reads(&["/users", "/boards/17"]);
    let before = compare(&users_and_boards(true), &config("", false), &scenarios).await;
    assert_eq!(before.outcome("/boards/17"), "changed", "{}", before.summary());
    for (way, config) in ways_to_pair_users() {
        let api = users_and_boards(true);
        let run = compare(&api, &config, &scenarios).await;
        assert_eq!(run.outcome("/boards/17"), "changed", "{way}\n{}", run.summary());
        assert!(run.changes("/boards/17").contains(&"$.columns".to_string()), "{way}");
        assert!(
            !api.received(Side::Candidate).iter().any(|sent| sent.contains("/boards/23")),
            "{way}"
        );
    }
}

// F05
/// In an answer, a pair of users applies where a user is named and nowhere else. `board_id` 17
/// against 23 is the very pair of numbers that `user_id` is allowed.
#[tokio::test]
async fn in_an_answer_a_pair_applies_only_where_its_own_kind_is_named() {
    fn api() -> Api {
        Api::new(|call| {
            let b = call.side == Side::Baseline;
            let (ada, bob) = if b { (17, 18) } else { (23, 24) };
            match call.path.as_str() {
                "/users" => ok(json!([{"id": ada, "email": "ada@example.test"}, {"id": bob, "email": "bob@example.test"}])),
                "/boards" => ok(json!([{"id": 17, "title": "Roadmap"}, {"id": 18, "title": "Ops"}, {"id": 23, "title": "Hiring"}])),
                // The right user, on the same board.
                "/cards/right" => ok(
                    json!({"id": 5, "user_id": ada, "board_id": 17, "watchers": {"user_ids": [ada, bob]}, "link": format!("/users/{ada}/avatar")}),
                ),
                // Another board, by exactly the numbers users are paired on.
                "/cards/other-board" => ok(json!({"id": 5, "user_id": ada, "board_id": if b { 17 } else { 23 }})),
                // Another user.
                "/cards/other-user" => ok(json!({"id": 5, "user_id": if b { 17 } else { 24 }, "board_id": 17})),
                // The same numbers as a count, in a sentence, and as the address of a board.
                "/cards/elsewhere" => ok(
                    json!({"id": 5, "position": if b { 17 } else { 23 }, "note": if b { "moved 17 times" } else { "moved 23 times" },
                    "cover": if b { "/boards/17/cover" } else { "/boards/23/cover" }}),
                ),
                _ => missing(),
            }
        })
    }
    let scenarios = reads(&[
        "/users",
        "/boards",
        "/cards/right",
        "/cards/other-board",
        "/cards/other-user",
        "/cards/elsewhere",
    ]);
    let api = api();
    let run = compare(&api, &config(USERS_KEY, false), &scenarios).await;
    assert_eq!(run.outcome("/cards/right"), "unchanged", "{}", run.summary());
    assert_eq!(run.equivalence("/cards/right"), "verified");
    assert_eq!(run.changes("/cards/other-board"), ["$.board_id"], "{}", run.summary());
    assert_eq!(run.changes("/cards/other-user"), ["$.user_id"], "{}", run.summary());
    assert!(
        run.messages("/cards/other-user").contains("refers to a different resource"),
        "{}",
        run.messages("/cards/other-user")
    );
    assert_eq!(
        run.changes("/cards/elsewhere"),
        ["$.position", "$.note", "$.cover"],
        "{}",
        run.summary()
    );
    // A list of boards that is the same in both is compared as it is: no board is "user 23".
    assert_eq!(run.outcome("/boards"), "unchanged", "{}", run.summary());
    assert_eq!(run.equivalence("/boards"), "observed");
    // What the users pair decided is what was about users.
    let ada = run.mappings().into_iter().find(|m| m["baseline"] == 17).unwrap().clone();
    assert_eq!(ada["applied"], 4, "user_id twice, one of two watchers, and the link: {ada}");

    // Boards numbered differently as well, by their own key: 17 is user 23 and board 99 at once.
    let both = Api::new(|call| {
        let b = call.side == Side::Baseline;
        match call.path.as_str() {
            "/users" => ok(
                json!([{"id": if b { 17 } else { 23 }, "email": "ada@example.test"}, {"id": if b { 18 } else { 24 }, "email": "bob@example.test"}]),
            ),
            "/boards" => ok(json!([{"id": if b { 17 } else { 99 }, "title": "Roadmap"}, {"id": if b { 18 } else { 98 }, "title": "Ops"}])),
            "/cards/5" => ok(json!({"id": 5, "user_id": if b { 17 } else { 23 }, "board_id": if b { 17 } else { 99 }})),
            _ => missing(),
        }
    });
    let keys = format!("{USERS_KEY}    - {{ name: boards, request: GET /boards, key: [title] }}\n");
    let run = compare(&both, &config(&keys, false), &reads(&["/users", "/boards", "/cards/5"])).await;
    assert_eq!(run.conflicts(), 0, "{}", run.summary());
    assert_eq!(run.outcome("/cards/5"), "unchanged", "{}", run.summary());
    let mut pairs = run.pairs();
    pairs.sort();
    assert_eq!(pairs, ["17 → 23", "17 → 99", "18 → 24", "18 → 98"]);
}

// F05
/// A read of one item found through its list asks both environments for the same board,
/// whatever pair of users happens to hold that board's number.
#[tokio::test]
async fn an_item_found_through_its_list_is_the_same_item_in_both_whatever_else_is_paired() {
    let api = Api::new(|call| {
        let b = call.side == Side::Baseline;
        let boards = json!([{"id": 1, "title": "Launch"}, {"id": 2, "title": "Ops"}, {"id": 3, "title": "Hiring"}]);
        match call.path.as_str() {
            // The candidate numbered its users from 2.
            "/users" => {
                ok(json!([{"id": if b { 1 } else { 2 }, "email": "ada@x.test"}, {"id": if b { 2 } else { 3 }, "email": "bob@x.test"}]))
            }
            "/boards" => ok(boards),
            other => other
                .strip_prefix("/boards/")
                .and_then(|id| boards.as_array().unwrap().iter().find(|board| is_id(&board["id"], id)))
                .map_or_else(missing, |board| ok(board.clone())),
        }
    });
    let scenarios = described(&["/users", "/boards", "/boards/{id}"]);
    let mut config = config(
        &format!("generation: {{ variations: [valid], random_valid: 0 }}\n{USERS_KEY}"),
        false,
    );
    config.execution.preflight = false;
    let run = compare(&api, &config, &scenarios).await;
    assert_eq!(run.outcome("GET /boards/{id}"), "unchanged", "{}", run.summary());
    assert!(api.received(Side::Baseline).contains(&"GET /boards/1".to_string()));
    assert!(api.received(Side::Candidate).contains(&"GET /boards/1".to_string()));
    assert!(
        !api.received(Side::Candidate).contains(&"GET /boards/2".to_string()),
        "{:?}",
        api.received(Side::Candidate)
    );
    assert_eq!(run.outcome("GET /boards ·"), "unchanged", "{}", run.summary());
}

// F05
/// A parameter named as a secret is a credential, whatever its value happens to equal. It is
/// not looked up, not replaced and not named.
#[tokio::test]
async fn a_credential_in_a_request_is_never_resolved() {
    let (key_b, key_c) = ("apikey_b_3f9a1c7e2d5b4a68", "apikey_c_91d0e2f3a4b5c6d7");
    let api = Api::new(move |call| match call.path.as_str() {
        // An application that lists its keys by their own value.
        "/keys" => ok(json!([{"id": if call.side == Side::Baseline { key_b } else { key_c }, "name": "ci"}])),
        "/devices" => ok(json!([{"serial": "A-1"}])),
        _ => missing(),
    });
    let scenarios = requests(&format!(
        "requests:\n  - {{ name: devices, path: /devices, query: {{ api_key: {key_b}, key_id: {key_b} }}, headers: {{ X-Api-Key: {key_b}, X-Key-Id: {key_b} }} }}\n"
    ));
    let config = config(
        "identity:\n  resources:\n    - { name: keys, request: GET /keys, key: [name] }\n",
        false,
    );
    let run = compare(&api, &config, &scenarios).await;
    let sent = api
        .calls(Side::Candidate)
        .into_iter()
        .rev()
        .find(|call| call.path == "/devices")
        .unwrap();
    assert!(sent.target.contains(&format!("api_key={key_b}")), "{}", sent.target);
    assert!(
        sent.headers.iter().any(|(name, value)| name == "x-api-key" && value == key_b),
        "{:?}",
        sent.headers
    );
    // A parameter named as the identifier of a key, and not as a secret, is resolved.
    assert!(sent.target.contains(&format!("key_id={key_c}")), "{}", sent.target);
    let text = serde_json::to_string(&run.json["scenarios"]).unwrap();
    assert!(!text.contains(&format!("api_key={key_b}")), "the credential is in the report");
}

// F05
/// Generated requests carry literals too (an example, a boundary value). None of them is a
/// user because it equals one's number.
#[tokio::test]
async fn generated_requests_are_not_rewritten_through_an_unrelated_pair() {
    let api = Api::new(|call| match call.path.as_str() {
        "/users" if call.side == Side::Baseline => {
            ok(json!([{"id": 1, "email": "ada@example.test"}, {"id": 2, "email": "bob@example.test"}]))
        }
        "/users" => ok(json!([{"id": 2, "email": "ada@example.test"}, {"id": 1, "email": "bob@example.test"}])),
        _ => ok(json!({"echo": call.target})),
    });
    let document = "openapi: 3.0.3\ninfo: { title: t, version: '1' }\npaths:\n  /users:\n    get: { responses: { '200': { description: ok } } }\n  /teams/{teamId}/members/{memberId}:\n    get:\n      parameters:\n        - { name: teamId, in: path, required: true, schema: { type: integer }, example: 1 }\n        - { name: memberId, in: path, required: true, schema: { type: integer }, example: 1 }\n      responses: { '200': { description: ok } }\n  /reports/{period}:\n    get:\n      parameters: [{ name: period, in: path, required: true, schema: { type: string }, example: '1' }]\n      responses: { '200': { description: ok } }\n  /orders:\n    get:\n      parameters: [{ name: status, in: query, schema: { type: string, enum: ['1', '2'] } }]\n      responses: { '200': { description: ok } }\n";
    let config = config(USERS_KEY, false);
    let root: Value = serde_yaml_ng::from_str(document).unwrap();
    let scenarios = parity_engine::sources::openapi::generate(
        &root,
        "openapi.yaml",
        &config.generation,
        &parity_engine::sources::openapi::Filter::default(),
        &[],
    )
    .unwrap();
    assert!(scenarios.len() > 10);
    compare(&api, &config, &scenarios).await;
    let (mut b, mut c) = (api.received(Side::Baseline), api.received(Side::Candidate));
    b.sort();
    c.sort();
    assert_eq!(b, c, "every generated request reached both environments as written");
}

// ───────────────────────────── variables ─────────────────────────────

/// One organisation, numbered 1 in the baseline and 2 in the candidate, given to the scenarios
/// as a variable. Products, pages and versions have the same numbers in both.
fn organisations(page_fault: bool) -> Api {
    Api::new(move |call| {
        let own = if call.side == Side::Baseline { "1" } else { "2" };
        let segments: Vec<&str> = call.path.split('/').filter(|s| !s.is_empty()).collect();
        match segments.as_slice() {
            ["orgs", id] if *id == own => {
                ok(json!({"id": own.parse::<u64>().unwrap(), "name": "Acme", "org_id": own.parse::<u64>().unwrap()}))
            }
            ["products", "1"] => ok(json!({"id": 1, "name": "tea"})),
            ["v", "1", "status"] => ok(json!({"ok": true})),
            ["regions", "eu", "prices"] => ok(json!({"currency": "EUR"})),
            ["catalogue"] => {
                let page = call.target.split("page=").nth(1).unwrap_or("1").to_string();
                // The candidate's page 1 is broken, and its page 2 answers what page 1 should.
                let shown = match (page_fault && call.side == Side::Candidate, page.as_str()) {
                    (true, "1") => "broken",
                    (true, "2") => "1",
                    (_, other) => other,
                };
                ok(json!({"page": shown, "items": ["tea"]}))
            }
            ["search"] => ok(json!({"q": call.target})),
            _ => missing(),
        }
    })
}

// F34
#[tokio::test]
async fn a_variable_is_each_environments_value_where_the_scenario_writes_it_and_nowhere_else() {
    let written = "requests:\n  - { name: my organisation, path: \"/orgs/{{org}}\" }\n  - { name: product 1, path: /products/1 }\n  - { name: page 1, path: /catalogue, query: { page: \"1\" } }\n  - { name: version 1, path: /v/1/status }\n  - { name: replace product 1, method: PUT, path: /products/1, body: { name: tea } }\n  - { name: delete product 1, method: DELETE, path: /products/1 }\n";
    for (form, b, c) in [("number", "1", "2"), ("string", "\"1\"", "\"2\"")] {
        let extra = format!("environments:\n  baseline: {{ url: \"http://baseline.test\", variables: {{ org: {b} }} }}\n  candidate: {{ url: \"http://candidate.test\", variables: {{ org: {c} }} }}\n");
        let raw = format!("version: 1\n{extra}execution: {{ preflight: false, nondeterminism_check: off }}\n");
        let config = Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
        let api = organisations(false);
        let run = compare(&api, &config, &requests(written)).await;
        let candidate = api.received(Side::Candidate);
        for sent in [
            "GET /orgs/2",
            "GET /products/1",
            "GET /catalogue?page=1",
            "GET /v/1/status",
            "PUT /products/1",
            "DELETE /products/1",
        ] {
            assert!(
                candidate.contains(&sent.to_string()),
                "{form}: `{sent}` not received: {candidate:?}"
            );
        }
        assert!(
            !candidate
                .iter()
                .any(|sent| sent.contains("/products/2") || sent.contains("page=2") || sent.contains("/v/2/")),
            "{form}: {candidate:?}"
        );
        for scenario in &run.report.scenarios {
            // The two writes answer 404 on both sides here; what matters is that none differs.
            assert_ne!(
                run.outcome(&scenario.name),
                "changed",
                "{form} {}\n{}",
                scenario.name,
                run.summary()
            );
            assert!(!run.outcome(&scenario.name).starts_with("inconclusive"), "{form} {}", scenario.name);
            let request = &run.scenario(&scenario.name)["steps"][0]["candidate"]["request"];
            assert!(
                request.get("written").is_none() && request.get("resolved").map_or(true, |r| r.as_array().unwrap().is_empty()),
                "{form}: {request}"
            );
        }
        // In the answer, the organisation's own identifier is the pair; that is all it settles.
        assert_eq!(run.equivalence("my organisation"), "verified", "{form}\n{}", run.summary());

        // A regression that happens to equal the candidate's value of the variable is seen.
        let run = compare(&organisations(true), &config, &requests(written)).await;
        assert_eq!(run.outcome("page 1"), "changed", "{form}\n{}", run.summary());
    }
    // A word, too: `eu` in an address and in a search is not the variable.
    let raw = "version: 1\nenvironments:\n  baseline: { url: \"http://baseline.test\", variables: { region: eu } }\n  candidate: { url: \"http://candidate.test\", variables: { region: us } }\nexecution: { preflight: false, nondeterminism_check: off }\n";
    let config = Config::parse(raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
    let api = organisations(false);
    let run = compare(
        &api,
        &config,
        &requests("requests:\n  - { name: prices, path: /regions/eu/prices }\n  - { name: search, path: /search, query: { q: eu } }\n"),
    )
    .await;
    assert!(api.received(Side::Candidate).contains(&"GET /regions/eu/prices".to_string()));
    assert!(api.received(Side::Candidate).contains(&"GET /search?q=eu".to_string()));
    assert_eq!(run.report.summary.unchanged, 2, "{}", run.summary());
}

// F34
/// A variable and a declared key that hold the same number say different things about
/// different kinds of resource. Neither disturbs the other, and nothing unrelated is withheld.
#[tokio::test]
async fn a_variable_and_a_key_with_the_same_number_do_not_collide() {
    let api = Api::new(|call| {
        let b = call.side == Side::Baseline;
        match call.path.as_str() {
            "/users" => ok(
                json!([{"id": if b { 1 } else { 12 }, "email": "ada@example.com"}, {"id": if b { 2 } else { 13 }, "email": "bob@example.com"}]),
            ),
            "/users/1" if b => ok(json!({"id": 1, "email": "ada@example.com"})),
            "/users/12" if !b => ok(json!({"id": 12, "email": "ada@example.com"})),
            "/products/1" => ok(json!({"id": 1, "name": "tea"})),
            _ => missing(),
        }
    });
    let raw = format!("version: 1\nenvironments:\n  baseline: {{ url: \"http://baseline.test\", variables: {{ org: 1 }} }}\n  candidate: {{ url: \"http://candidate.test\", variables: {{ org: 2 }} }}\nexecution: {{ preflight: false, nondeterminism_check: off }}\n{USERS_KEY}");
    let config = Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
    let run = compare(&api, &config, &reads(&["/users/1", "/products/1"])).await;
    assert_eq!(run.conflicts(), 0, "{}", run.summary());
    assert_eq!(run.outcome("/users/1"), "unchanged", "{}", run.summary());
    assert_eq!(run.outcome("/products/1"), "unchanged", "{}", run.summary());
    assert!(api.received(Side::Candidate).contains(&"GET /users/12".to_string()));
    assert!(api.received(Side::Candidate).contains(&"GET /products/1".to_string()));
}

// ───────────────────────────── where a request names a resource ─────────────────────────────

/// Two boards under generated identifiers, the same boards in both environments.
fn boards_api() -> Api {
    Api::new(|call| {
        let ids = if call.side == Side::Baseline {
            ["brd_a1b2c3d4e5f6", "brd_b1b2c3d4e5f6"]
        } else {
            ["brd_x9y8z7w6v5u4", "brd_y9y8z7w6v5u4"]
        };
        let rows = json!([{"id": ids[0], "name": "Roadmap"}, {"id": ids[1], "name": "Backlog"}]);
        let has = |id: &str| ids.contains(&id);
        let segments: Vec<&str> = call.path.split('/').filter(|s| !s.is_empty()).collect();
        match (call.method.as_str(), segments.as_slice()) {
            ("GET", ["boards"]) => ok(rows),
            ("GET", ["boards", id]) => {
                let id = id.strip_suffix(".json").unwrap_or(id);
                rows.as_array()
                    .unwrap()
                    .iter()
                    .find(|r| r["id"] == id)
                    .map_or_else(missing, |r| ok(r.clone()))
            }
            ("POST", ["boards", id, "cards"]) if has(id) => {
                let named = serde_json::from_str::<Value>(&call.body)
                    .ok()
                    .and_then(|b| b["board_id"].as_str().map(str::to_string));
                // A card for one board in the address and another in the body is refused.
                if named.as_deref() == Some(*id) {
                    Answer::Json(201, json!({"created": true}))
                } else {
                    Answer::Json(422, json!({"error": "board mismatch"}))
                }
            }
            ("GET", ["cards"]) => {
                let named = call
                    .headers
                    .iter()
                    .find(|(name, _)| name == "x-board")
                    .map(|(_, value)| value.as_str());
                if named.is_some_and(has) {
                    ok(json!({"cards": []}))
                } else {
                    missing()
                }
            }
            _ => missing(),
        }
    })
}

const BOARDS_KEY: &str = "identity:\n  resources:\n    - { name: boards, request: GET /boards, key: [name] }\n";

// F66
/// The baseline's identifier written through a variable, inside a longer segment, in a header
/// and in a body. It never reaches the candidate as the name of the candidate's resource: with
/// the key it is the candidate's own identifier in every place that names a board, and where
/// nothing can be put in its place the request is not sent.
#[tokio::test]
async fn the_baselines_identifier_does_not_reach_the_candidate_by_another_way() {
    let b0 = "brd_a1b2c3d4e5f6";
    let c0 = "brd_x9y8z7w6v5u4";
    let mut scenarios = requests(&format!(
        "requests:\n  - {{ name: boards, path: /boards }}\n  - {{ name: longer segment, path: /boards/{b0}.json }}\n  - {{ name: header, path: /cards, headers: {{ X-Board: {b0} }} }}\n"
    ));
    scenarios.extend(workflows(&format!(
        "workflows:\n  - name: scenario variable\n    variables: {{ board: {b0} }}\n    steps:\n      - request: GET /boards/{{{{board}}}}\n  - name: body\n    steps:\n      - request:\n          method: POST\n          path: /boards/{b0}/cards\n          body: {{ board_id: {b0}, title: Hello }}\n"
    )));
    // Nothing declared: nothing says which of the candidate's boards is meant, so none of the
    // four is sent, and none is a change.
    let api = boards_api();
    let run = compare(&api, &config("", false), &scenarios).await;
    for name in ["longer segment", "header", "scenario variable", "body"] {
        assert_eq!(run.outcome(name), "inconclusive:identity_unresolved", "{name}\n{}", run.summary());
    }
    // (Each address was read once beforehand, as written, to see what exists. That read is
    // all the candidate received for it; nothing is ever written to find out.)
    let candidate = api.received(Side::Candidate);
    assert!(!candidate.iter().any(|sent| sent.starts_with("POST")), "{candidate:?}");
    for address in ["GET /cards", "GET /boards/brd_a1b2c3d4e5f6", "GET /boards/brd_a1b2c3d4e5f6.json"] {
        assert_eq!(
            candidate.iter().filter(|sent| *sent == address).count(),
            1,
            "{address}: {candidate:?}"
        );
    }

    // With the key, each environment is asked for its own board in every place that names one.
    let api = boards_api();
    let run = compare(&api, &config(BOARDS_KEY, false), &scenarios).await;
    for name in ["header", "scenario variable", "body"] {
        assert_eq!(run.outcome(name), "unchanged", "{name}\n{}", run.summary());
    }
    let candidate = api.calls(Side::Candidate);
    assert!(candidate
        .iter()
        .any(|call| call.method == "GET" && call.target == format!("/boards/{c0}")));
    let card = candidate.iter().find(|call| call.method == "POST").unwrap();
    assert_eq!(card.target, format!("/boards/{c0}/cards"));
    assert_eq!(
        serde_json::from_str::<Value>(&card.body).unwrap(),
        json!({"board_id": c0, "title": "Hello"}),
        "the body names the same board as the address"
    );
    let cards = candidate.iter().rev().find(|call| call.path == "/cards").unwrap();
    assert!(
        cards.headers.iter().any(|(name, value)| name == "x-board" && value == c0),
        "{:?}",
        cards.headers
    );
    // Nothing is replaced inside a longer value. The request cannot be made equivalent, so it
    // is not sent, and the reason says so.
    assert_eq!(
        run.outcome("longer segment"),
        "inconclusive:identity_unresolved",
        "{}",
        run.summary()
    );
    let reason = run.scenario("longer segment")["reason"].as_str().unwrap().to_string();
    assert!(reason.contains("inside the longer value"), "{reason}");
    for side in [Side::Baseline, Side::Candidate] {
        assert_eq!(
            api.received(side).iter().filter(|sent| sent.contains(".json")).count(),
            1,
            "only the read made beforehand"
        );
    }
    // The report shows what was written and what was sent, for the body as for the address.
    let request = &run.scenario("body")["steps"][0]["candidate"]["request"];
    assert_eq!(request["resolved"].as_array().unwrap().len(), 2, "{request}");
}

// F85
/// The candidate's identifier is data. Put into an address it is one segment, whatever
/// characters it holds, and it is never read as a template.
#[tokio::test]
async fn an_identifier_put_into_an_address_is_one_segment_and_never_a_template() {
    let api = Api::new(|call| {
        let b = call.side == Side::Baseline;
        let ids = if b {
            ["alpha", "beta", "gamma"]
        } else {
            ["report?draft=1#top", "x{{region}}y", "folder/item"]
        };
        let rows = json!([{"id": ids[0], "name": "One"}, {"id": ids[1], "name": "Two"}, {"id": ids[2], "name": "Three"}]);
        match call.target.strip_prefix("/things/") {
            _ if call.target == "/things" => ok(rows),
            Some(encoded) => {
                let wanted = percent_encoding::percent_decode_str(encoded).decode_utf8_lossy().to_string();
                rows.as_array()
                    .unwrap()
                    .iter()
                    .find(|r| r["id"] == wanted.as_str())
                    .map_or_else(missing, |r| ok(json!({"name": r["name"]})))
            }
            None => missing(),
        }
    });
    let config = config(
        "identity:\n  resources:\n    - { name: things, request: GET /things, key: [name] }\n",
        false,
    );
    let run = compare(&api, &config, &reads(&["/things/alpha", "/things/beta", "/things/gamma"])).await;
    assert_eq!(run.report.summary.unchanged, 3, "{}", run.summary());
    let candidate = api.received(Side::Candidate);
    for sent in [
        "GET /things/report%3Fdraft%3D1%23top",
        "GET /things/x%7B%7Bregion%7D%7Dy",
        "GET /things/folder%2Fitem",
    ] {
        assert!(candidate.contains(&sent.to_string()), "{sent}: {candidate:?}");
    }
}

// ───────────────────────────── what a key alone does not establish ─────────────────────────────

/// Whether a replay compares an environment with itself without the map that pairs the two
/// environments. Until it does (finding F17, in the runner's replay), a list of two or more
/// paired resources is called varying whatever it holds, so the tests below run such lists
/// with the nondeterminism check off. Set this to `true` when that is fixed: every test here
/// is then run with the check as it is by default.
const REPLAY_COMPARES_AN_ENVIRONMENT_WITH_ITSELF: bool = false;

/// Whether to leave the nondeterminism check on for a list with this many paired resources.
fn checked(paired: usize) -> bool {
    paired <= 1 || REPLAY_COMPARES_AN_ENVIRONMENT_WITH_ITSELF
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Wrong {
    Nothing,
    /// The candidate's list shows another identifier of the same form for one user.
    Fresh,
    /// The candidate's list shows that user's identifier with a character appended.
    Suffix,
}

/// Users identified by their email. The first `own` have a different identifier in each
/// environment; the next `shared` have the same in both. The candidate's *list*, and nothing
/// else, shows a wrong identifier for the user at `at`.
#[derive(Debug, Clone, Copy)]
struct People {
    own: usize,
    shared: usize,
    wrong: Wrong,
    at: usize,
    /// `/users/<id>` answers for the identifiers each environment really has.
    items: bool,
}

impl People {
    fn id(&self, side: Side, n: usize) -> String {
        let prefix = match (n < self.own, side) {
            (true, Side::Baseline) => "0b0e7c1f",
            (true, Side::Candidate) => "9a1d2e3f",
            (false, _) => "55555555",
        };
        format!("{prefix}-1111-4a6b-9c1d-{:012x}", n + 1)
    }

    fn api(self) -> Api {
        Api::new(move |call| {
            let total = self.own + self.shared;
            let user = |n: usize, listed: bool| {
                let mut id = self.id(call.side, n);
                if listed && call.side == Side::Candidate && n == self.at {
                    id = match self.wrong {
                        Wrong::Nothing => id,
                        Wrong::Fresh => "9a1d2e3f-1111-4a6b-9c1d-facade00beef".to_string(),
                        Wrong::Suffix => format!("{id}x"),
                    };
                }
                json!({"id": id, "email": format!("user{n}@example.test"), "role": "member"})
            };
            match (call.method.as_str(), call.path.as_str()) {
                ("GET", "/users") => ok(Value::Array((0..total).map(|n| user(n, true)).collect())),
                // Every task belongs to one user, by the identifier that user really has.
                ("GET", "/tasks") => ok(Value::Array(
                    (0..total)
                        .map(|n| json!({"id": n + 1, "owner_id": self.id(call.side, n), "title": format!("task {n}")}))
                        .collect(),
                )),
                ("POST", "/notes") => Answer::Json(201, json!({"saved": true})),
                ("GET", path) if self.items => (0..total)
                    .find(|n| path == format!("/users/{}", self.id(call.side, *n)))
                    .map_or_else(missing, |n| ok(user(n, false))),
                _ => missing(),
            }
        })
    }

    /// The reads of a run: the list, and what else there is to confirm it by.
    fn scenarios(&self, tasks: bool) -> Vec<Scenario> {
        let item = format!("/users/{}", self.id(Side::Baseline, 0));
        let mut paths = vec!["/users"];
        if tasks {
            paths.push("/tasks");
        }
        if self.items {
            paths.push(&item);
        }
        reads(&paths)
    }
}

// F08
/// Two identical copies. With the item address to confirm each pair by, a keyed list of one,
/// two and many resources is equal through verified correspondence, on every run.
#[tokio::test]
async fn a_keyed_list_is_verified_when_each_environment_serves_what_it_lists() {
    for own in [1, 2, 6] {
        let people = People {
            own,
            shared: 1,
            wrong: Wrong::Nothing,
            at: 0,
            items: true,
        };
        let config = config(USERS_KEY, checked(own));
        let mut seen = std::collections::BTreeSet::new();
        for _ in 0..20 {
            let api = people.api();
            let run = compare(&api, &config, &people.scenarios(false)).await;
            assert_eq!(run.outcome("/users"), "unchanged", "{own}\n{}", run.summary());
            assert_eq!(run.equivalence("/users"), "verified", "{own}");
            assert!(
                run.mappings().iter().all(|m| m["standing"] == "confirmed"),
                "{own}: {:?}",
                run.mappings()
            );
            // What confirming costs: one read of each paired user by its own identifier, in
            // each environment. (The other two reads of one user are the scenario's own, and
            // the one made beforehand, as written, to see what exists.)
            let items = api
                .received(Side::Candidate)
                .iter()
                .filter(|sent| sent.starts_with("GET /users/"))
                .count();
            assert_eq!(items, own + 2, "{own}: {:?}", api.received(Side::Candidate));
            assert_eq!(
                run.json["identity"]["requests"],
                3 + own,
                "the declared list, the two reads of the scenarios, and one per pair"
            );
            seen.insert(format!("{:?}", outcomes(&run)));
        }
        assert_eq!(seen.len(), 1, "{own}: {seen:?}");
    }
}

// F08
/// A wrong identifier on a keyed resource, in the candidate's list and nowhere else. The pair
/// is rebuilt from that very list, so the list agrees with itself. It is never called equal:
/// it is a change where anything else in the run shows the identifier the candidate really
/// uses, and unsettled where nothing does.
#[tokio::test]
async fn a_wrong_identifier_in_a_keyed_list_is_never_equal() {
    for wrong in [Wrong::Fresh, Wrong::Suffix] {
        // (how many users have their own identifiers, how many share one, which is wrong)
        for (own, shared, at) in [(1, 2, 0), (3, 0, 1), (1, 2, 2), (0, 3, 1)] {
            for (items, tasks) in [(false, true), (true, false), (false, false)] {
                let people = People {
                    own,
                    shared,
                    wrong,
                    at,
                    items,
                };
                // A user whose identifier was the same in both becomes a paired one by the fault.
                let config = config(USERS_KEY, checked(own + usize::from(at >= own)));
                let api = people.api();
                let run = compare(&api, &config, &people.scenarios(tasks)).await;
                let label = format!("{wrong:?} own {own} shared {shared} at {at} items {items} tasks {tasks}");
                assert!(!run.outcome("/users").starts_with("unchanged"), "{label}\n{}", run.summary());
                // An identifier that stopped being a UUID is a change by itself. Otherwise it
                // takes a second place that shows the right one.
                let seen_elsewhere = items || tasks;
                if seen_elsewhere || wrong == Wrong::Suffix {
                    assert_eq!(run.outcome("/users"), "changed", "{label}\n{}", run.summary());
                    assert!(
                        run.changes("/users").contains(&format!("$[{at}].id")),
                        "{label}: {:?}",
                        run.changes("/users")
                    );
                    assert!(run.conflicts() >= 1, "{label}: the contradiction is on record\n{}", run.summary());
                } else {
                    assert_eq!(
                        run.outcome("/users"),
                        "inconclusive:identity_unresolved",
                        "{label}\n{}",
                        run.summary()
                    );
                    assert!(
                        run.messages("/users").contains("nothing else in this run confirms"),
                        "{label}: {}",
                        run.messages("/users")
                    );
                }
                // The place that shows the right identifier still reports the disagreement,
                // where the two environments write that identifier differently at all.
                if tasks && at < own {
                    assert_eq!(run.outcome("/tasks"), "changed", "{label}\n{}", run.summary());
                    assert!(run.changes("/tasks").contains(&format!("$[{at}].owner_id")), "{label}");
                }
            }
        }
    }
}

// F08
#[tokio::test]
async fn the_standing_of_a_pair_does_not_depend_on_order_or_concurrency() {
    let people = People {
        own: 3,
        shared: 1,
        wrong: Wrong::Fresh,
        at: 1,
        items: true,
    };
    let mut scenarios = people.scenarios(true);
    // The list read again inside a scenario that writes, which is not replayed.
    scenarios.extend(workflows(
        "workflows:\n  - name: note then list\n    steps:\n      - request: { method: POST, path: /notes, body: { text: hello } }\n      - request: GET /users\n",
    ));
    let mut seen = std::collections::BTreeSet::new();
    for (concurrency, reversed) in [(1, false), (8, false), (1, true), (8, true)] {
        let mut config = config(USERS_KEY, checked(3));
        config.execution.concurrency = concurrency;
        let mut order = scenarios.clone();
        if reversed {
            order.reverse();
        }
        let run = compare(&people.api(), &config, &order).await;
        assert_eq!(run.outcome("/users"), "changed", "{}", run.summary());
        assert_eq!(
            run.outcome("note then list"),
            "changed",
            "the same list inside a writing scenario\n{}",
            run.summary()
        );
        let mut all = outcomes(&run);
        all.sort();
        seen.insert(format!(
            "{all:?} {:?}",
            run.json["identity"]["mappings"]
                .as_array()
                .map(|m| m.iter().map(|x| x["standing"].clone()).collect::<Vec<_>>())
        ));
    }
    assert_eq!(seen.len(), 1, "{seen:#?}");
}

// ───────────────────────────── nothing is paired from the answers ─────────────────────────────

/// Products with a number and a UUID. `numbers` is the order each environment numbered them
/// in; the UUIDs are each environment's own.
fn products(candidate_numbers: [u64; 3]) -> Api {
    Api::new(move |call| {
        let b = call.side == Side::Baseline;
        let names = ["milk", "eggs", "tea"];
        let numbers = if b { [1, 2, 3] } else { candidate_numbers };
        let uuid = |n: usize| format!("{}-2222-4a6b-9c1d-0000000000a{n}", if b { "0b0e7c1f" } else { "9f8e7d6c" });
        let rows: Vec<Value> = (0..3)
            .map(|n| json!({"id": numbers[n], "uuid": uuid(n), "name": names[n], "stock": 10 + n}))
            .collect();
        let segments: Vec<&str> = call.path.split('/').filter(|s| !s.is_empty()).collect();
        match segments.as_slice() {
            ["products"] => {
                let mut list = rows.clone();
                list.sort_by_key(|row| row["id"].as_u64());
                ok(Value::Array(list))
            }
            ["products", "by-uuid", wanted] => rows
                .iter()
                .find(|row| row["uuid"] == *wanted)
                .map_or_else(missing, |row| ok(row.clone())),
            ["products", id] => rows
                .iter()
                .find(|row| is_id(&row["id"], id))
                .map_or_else(missing, |row| ok(row.clone())),
            _ => missing(),
        }
    })
}

// F09
/// Rows that have the same number in two installations are not thereby the same resource, and
/// their second identifiers are not paired on it: whether the rows were numbered in another
/// order, one apart, or the same.
#[tokio::test]
async fn rows_with_the_same_number_are_not_paired() {
    let milk = "0b0e7c1f-2222-4a6b-9c1d-0000000000a0";
    let by_uuid = format!("/products/by-uuid/{milk}");
    let paths = ["/products", "/products/1", "/products/2", by_uuid.as_str()];
    for (shape, numbers) in [
        ("another order", [2, 1, 3]),
        ("one apart", [2, 3, 4]),
        ("the same order", [1, 2, 3]),
    ] {
        let api = products(numbers);
        let run = compare(&api, &config("", false), &reads(&paths)).await;
        assert!(run.mappings().is_empty(), "{shape}: {:?}", run.pairs());
        // The request that names the baseline's milk is never sent as a request for anything else.
        let candidate = api.received(Side::Candidate);
        assert!(
            candidate
                .iter()
                .filter(|sent| sent.contains("by-uuid"))
                .all(|sent| sent.ends_with(milk)),
            "{shape}: {candidate:?}"
        );
        for scenario in &run.report.scenarios {
            assert_ne!(run.equivalence(&scenario.name), "verified", "{shape} {}", scenario.name);
        }
        if shape == "the same order" {
            // Identical copies, each with its own UUIDs: every row differs in `uuid` and no
            // value is common. Unsettled, with the reason; never a change, never equal.
            for path in ["/products", "/products/1", "/products/2"] {
                assert_eq!(run.outcome(path), "inconclusive:identity_unresolved", "{path}\n{}", run.summary());
            }
            assert!(
                run.messages("/products").contains("each environment appears to issue its own"),
                "{}",
                run.messages("/products")
            );
            // A request that names a product by the baseline's own UUID is not sent to the
            // candidate to be answered "not found", and is not a change.
            assert_eq!(
                run.outcome(by_uuid.as_str()),
                "inconclusive:identity_unresolved",
                "{}",
                run.summary()
            );
        } else {
            // Different rows under the same number differ in what they hold, and say so.
            assert_eq!(run.outcome("/products"), "changed", "{shape}\n{}", run.summary());
        }
    }
    // With the name declared as the key, the rows are paired by it, whatever their numbers,
    // and the request for product 1 goes to the candidate's number for the same product.
    let api = products([2, 1, 3]);
    let run = compare(
        &api,
        &config(
            "identity:\n  resources:\n    - { name: products, request: GET /products, key: [name] }\n",
            false,
        ),
        &reads(&paths),
    )
    .await;
    let mut pairs = run.pairs();
    pairs.sort();
    assert_eq!(pairs, ["1 → 2", "2 → 1"], "{}", run.summary());
    assert!(api.received(Side::Candidate).contains(&"GET /products/2".to_string()));
    assert_eq!(run.changes("/products/1"), Vec::<String>::new(), "{}", run.summary());
}

/// Tasks that both environments number alike, each with members named as identifiers.
/// `candidate` is what the candidate answers for `/tasks`; `items` what it answers for one task.
fn tasks_api(baseline: Value, candidate: Value, items: Value) -> Api {
    Api::new(move |call| {
        let b = call.side == Side::Baseline;
        let list = if b { &baseline } else { &candidate };
        let single = if b { &baseline } else { &items };
        let segments: Vec<&str> = call.path.split('/').filter(|s| !s.is_empty()).collect();
        match segments.as_slice() {
            ["tasks"] => ok(list.clone()),
            ["tasks", "recent"] => ok(json!([single[0].clone()])),
            ["tasks", id] => single
                .as_array()
                .unwrap()
                .iter()
                .find(|t| is_id(&t["id"], id))
                .map_or_else(missing, |t| ok(t.clone())),
            ["users", _, "tasks"] => ok(json!([])),
            ["search"] => ok(json!({"found": 0})),
            ["settings"] => ok(json!({"default_owner": if b { "usr_ada_0001" } else { "usr_zed_0009" }})),
            ["users"] => ok(json!([{"id": "usr_ada_0001"}, {"id": "usr_bob_0002"}, {"id": "usr_cy_0003"}, {"id": "usr_eve_0666"}])),
            _ => missing(),
        }
    })
}

fn tasks(owners: [&str; 3]) -> Value {
    json!([
        {"id": 1, "owner_id": owners[0], "team_id": "team_core", "uuid": "5c0e7c1f-1111-4a6b-9c1d-000000000001", "role_id": "viewer"},
        {"id": 2, "owner_id": owners[1], "team_id": "team_core", "uuid": "5c0e7c1f-1111-4a6b-9c1d-000000000002", "role_id": "editor"},
        {"id": 3, "owner_id": owners[2], "team_id": "team_ops", "uuid": "5c0e7c1f-1111-4a6b-9c1d-000000000003", "role_id": "editor"},
    ])
}

const RIGHT: [&str; 3] = ["usr_ada_0001", "usr_bob_0002", "usr_cy_0003"];

// F10, F18
/// A reference the candidate gets wrong, seen on the list and on the item alike, as a real
/// fault in the data would be. No pair is made of it, and it is reported: as a change wherever
/// the same list shows resources that did not change, and never as equal.
#[tokio::test]
async fn a_reference_that_is_wrong_everywhere_it_is_seen_is_not_paired_away() {
    let with = |member: &str, at: usize, value: &str| {
        let mut all = tasks(RIGHT);
        all[at][member] = json!(value);
        all
    };
    let cases: Vec<(&str, Value, &str)> = vec![
        ("another user", with("owner_id", 0, "usr_eve_0666"), "$[0].owner_id"),
        ("owners swapped", tasks([RIGHT[1], RIGHT[0], RIGHT[2]]), "$[0].owner_id"),
        (
            "a fresh second identifier",
            with("uuid", 0, "5c0e7c1f-1111-4a6b-9c1d-facade00beef"),
            "$[0].uuid",
        ),
        (
            "a second identifier with a character appended",
            with("uuid", 1, "5c0e7c1f-1111-4a6b-9c1d-000000000002x"),
            "$[1].uuid",
        ),
        ("viewer became admin", with("role_id", 0, "admin"), "$[0].role_id"),
        ("another team", with("team_id", 2, "team_guests"), "$[2].team_id"),
    ];
    for (case, wrong, at) in &cases {
        for extra in ["", "identity: { environments: shared }\n"] {
            let api = tasks_api(tasks(RIGHT), wrong.clone(), wrong.clone());
            let paths = [
                "/tasks",
                "/tasks/1",
                "/tasks/2",
                "/tasks/3",
                "/users/usr_ada_0001/tasks",
                "/settings",
            ];
            let mut scenarios = reads(&paths);
            scenarios.extend(requests(
                "requests:\n  - { name: search, path: /search, query: { owner: usr_ada_0001 } }\n",
            ));
            let run = compare(&api, &config(extra, false), &scenarios).await;
            assert!(run.mappings().is_empty(), "{case}: {:?}", run.pairs());
            assert_eq!(run.outcome("/tasks"), "changed", "{case} {extra}\n{}", run.summary());
            assert!(
                run.changes("/tasks").contains(&at.to_string()),
                "{case}: {:?}",
                run.changes("/tasks")
            );
            assert_ne!(run.report.policy.exit_code, 0, "{case}");
            // The task that did not change is unchanged, and so is what has nothing to do with it.
            let other = if at.starts_with("$[2]") { "/tasks/1" } else { "/tasks/3" };
            assert_eq!(run.outcome(other), "unchanged", "{case}\n{}", run.summary());
            // A difference elsewhere whose baseline value happens to be the same is still a change.
            assert_eq!(run.outcome("/settings"), "changed", "{case}\n{}", run.summary());
            // And requests that name the baseline's value are sent, to both environments.
            for side in [Side::Baseline, Side::Candidate] {
                let received = api.received(side);
                assert!(
                    received.iter().filter(|sent| *sent == "GET /users/usr_ada_0001/tasks").count() >= 2,
                    "{case}: {received:?}"
                );
                assert!(
                    received.iter().filter(|sent| *sent == "GET /search?owner=usr_ada_0001").count() >= 2,
                    "{case}: {received:?}"
                );
            }
        }
    }

    // The list wrong and the item right; one route written two ways; the list also declared.
    let wrong = with("owner_id", 0, "usr_eve_0666");
    for (scenarios, extra) in [
        (reads(&["/tasks", "/tasks?status=open", "/tasks/1"]), String::new()),
        (
            reads(&["/tasks", "/tasks/1"]),
            "identity:\n  resources:\n    - { name: tasks, request: /tasks, key: [uuid] }\n".to_string(),
        ),
    ] {
        let run = compare(
            &tasks_api(tasks(RIGHT), wrong.clone(), tasks(RIGHT)),
            &config(&extra, false),
            &scenarios,
        )
        .await;
        assert!(run.pairs().iter().all(|pair| !pair.contains("usr_")), "{:?}", run.pairs());
        assert_eq!(run.outcome("/tasks"), "changed", "{}", run.summary());
    }

    // Every owner replaced, with no value in common and nothing listed that says what an owner
    // is: this cannot be told from an identifier each environment issues for itself. It is
    // unsettled, with that reason. It is not equal, and no pair is made of it.
    let all = tasks(["usr_eve_0666", "usr_mal_0777", "usr_zed_0009"]);
    let run = compare(
        &tasks_api(tasks(RIGHT), all.clone(), all.clone()),
        &config("", false),
        &reads(&["/tasks", "/tasks/1"]),
    )
    .await;
    assert!(run.mappings().is_empty());
    assert_eq!(run.outcome("/tasks"), "inconclusive:identity_unresolved", "{}", run.summary());
    assert_eq!(run.outcome("/tasks/1"), "inconclusive:identity_unresolved", "{}", run.summary());
    // Once the users those values name are listed, it is a reference like any other: a change.
    let run = compare(
        &tasks_api(tasks(RIGHT), all.clone(), all.clone()),
        &config("", false),
        &reads(&["/users", "/tasks", "/tasks/1"]),
    )
    .await;
    assert_eq!(run.outcome("/tasks"), "changed", "{}", run.summary());
    // So it is where the candidate shows the baseline's own value anywhere else.
    let run = compare(
        &tasks_api(tasks(RIGHT), all.clone(), tasks(RIGHT)),
        &config("", false),
        &reads(&["/tasks", "/tasks/recent"]),
    )
    .await;
    assert_eq!(run.outcome("/tasks"), "changed", "{}", run.summary());
    // And where a person said the environments share their identifiers.
    let run = compare(
        &tasks_api(tasks(RIGHT), all.clone(), all),
        &config("identity: { environments: shared }\n", false),
        &reads(&["/tasks", "/tasks/1"]),
    )
    .await;
    assert_eq!(run.outcome("/tasks"), "changed", "{}", run.summary());
}

// F10, F18
/// Identical copies whose resources each carry a second identifier of their own installation.
/// Never a change, never equal, the same on every run, and no request is withheld for it.
#[tokio::test]
async fn a_second_identifier_of_each_installation_is_unsettled_and_stable() {
    let entries = |side: Side| {
        let p = if side == Side::Baseline { "6b0b623b77a" } else { "6b0b623c64d" };
        json!([{"id": 1, "stock_id": format!("{p}01"), "amount": 3}, {"id": 2, "stock_id": format!("{p}02"), "amount": 5}])
    };
    let api = || {
        Api::new(move |call| match call.path.as_str() {
            "/stock" => ok(entries(call.side)),
            "/stock/1" => ok(entries(call.side)[0].clone()),
            "/batches/6b0b623b77a01" => ok(json!({"batch": "first"})),
            _ => missing(),
        })
    };
    let mut seen = std::collections::BTreeSet::new();
    for _ in 0..20 {
        let api = api();
        let run = compare(&api, &config("", true), &reads(&["/stock", "/stock/1", "/batches/6b0b623b77a01"])).await;
        assert!(run.mappings().is_empty());
        assert_eq!(run.outcome("/stock"), "inconclusive:identity_unresolved", "{}", run.summary());
        assert_eq!(run.outcome("/stock/1"), "inconclusive:identity_unresolved", "{}", run.summary());
        assert_eq!(run.unsettled("/stock"), ["$[0].stock_id", "$[1].stock_id"]);
        // A request that merely names the same characters is sent: nothing was established
        // about what they are, least of all that the baseline "generated them for itself".
        assert_eq!(run.outcome("/batches/6b0b623b77a01"), "unchanged", "{}", run.summary());
        assert!(
            run.report.suggestions.is_empty(),
            "no rule is proposed that a fault at its own place would satisfy"
        );
        seen.insert(format!("{:?}", outcomes(&run)));
    }
    assert_eq!(seen.len(), 1);
}

// F36
#[tokio::test]
async fn a_key_pairs_resources_whose_keys_are_equal_and_no_others() {
    // Issues by their number. The candidate lost issue number 1 and has a number 7 instead;
    // issue number 2 is identifier 1 in the baseline and 7 in the candidate.
    let api = |lost: bool| {
        Api::new(move |call| {
            let b = call.side == Side::Baseline;
            let issues = if b {
                json!([{"id": 2, "number": 1, "title": "Crash"}, {"id": 1, "number": 2, "title": "Typo"}])
            } else if lost {
                json!([{"id": 9, "number": 7, "title": "Other"}, {"id": 7, "number": 2, "title": "Typo"}])
            } else {
                json!([{"id": 3, "number": 1, "title": "Crash"}, {"id": 2, "number": 2, "title": "Typo"}])
            };
            let segments: Vec<&str> = call.path.split('/').filter(|s| !s.is_empty()).collect();
            let known = |id: &str| issues.as_array().unwrap().iter().find(|issue| is_id(&issue["id"], id)).cloned();
            match segments.as_slice() {
                ["issues"] => ok(issues.clone()),
                ["issues", id] => known(id).map_or_else(missing, ok),
                ["issues", id, "comments"] => known(id).map_or_else(missing, |issue| ok(json!([{"on": issue["number"], "text": "seen"}]))),
                _ => missing(),
            }
        })
    };
    let key = "identity:\n  resources:\n    - { name: issues, request: GET /issues, key: [number] }\n";
    // The issue the candidate lost is missing there. Its comments are asked for as written,
    // and "not found" is the finding: not the comments of another issue.
    let lost = api(true);
    let run = compare(&lost, &config(key, false), &reads(&["/issues/2/comments", "/issues/1"])).await;
    assert_eq!(run.pairs(), ["1 → 7"], "{}", run.summary());
    assert_eq!(run.outcome("/issues/2/comments"), "changed", "{}", run.summary());
    assert!(lost.received(Side::Candidate).contains(&"GET /issues/2/comments".to_string()));
    assert!(!lost.received(Side::Candidate).contains(&"GET /issues/9/comments".to_string()));
    assert_eq!(
        (
            run.json["identity"]["only_in_baseline"].clone(),
            run.json["identity"]["only_in_candidate"].clone()
        ),
        (json!(1), json!(1))
    );
    // Identical data whose identifiers are one apart: the key value 1 is also an identifier
    // that is paired, and it stays the number of an issue.
    let run = compare(
        &api(false),
        &config(key, false),
        &reads(&["/issues", "/issues/1", "/issues/2/comments"]),
    )
    .await;
    let mut pairs = run.pairs();
    pairs.sort();
    assert_eq!(pairs, ["1 → 2", "2 → 3"], "{}", run.summary());
    assert_eq!(run.conflicts(), 0);
    assert_eq!(run.report.summary.changed, 0, "{}", run.summary());
    assert_eq!(run.outcome("/issues"), "unchanged", "{}", run.summary());
}

// ───────────────────────────── a read that failed establishes nothing ─────────────────────────────

/// What goes wrong with one request.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Trouble {
    Status(u16),
    RateLimited,
    Reset,
    TimedOut,
}

impl Trouble {
    fn answer(self) -> Answer {
        match self {
            Trouble::Status(status) => Answer::Json(status, json!({"error": "try again"})),
            Trouble::RateLimited => Answer::Limited(0),
            Trouble::Reset => Answer::Fail(TransportErrorKind::Protocol),
            Trouble::TimedOut => Answer::Fail(TransportErrorKind::Timeout),
        }
    }
    /// The environment could not be reached at all, as opposed to answering with an error.
    fn unreachable(self) -> bool {
        matches!(self, Trouble::Reset | Trouble::TimedOut)
    }
}

/// Three users under each environment's own identifiers, and projects that both environments
/// identify alike. `trouble` hits the first `times` reads of `/users` on one side: the first
/// is the read that establishes identity, the second the attempt after it.
fn flaky(trouble: Option<(Trouble, Side, usize)>, project_fault: bool) -> Api {
    Api::new(move |call| {
        let p = if call.side == Side::Baseline { "b" } else { "c" };
        let users = json!([
            {"id": format!("{p}1c2d3e4-0000-4000-8000-00000000000a"), "email": "ada@example.test"},
            {"id": format!("{p}1c2d3e4-0000-4000-8000-00000000000b"), "email": "bob@example.test"},
            {"id": format!("{p}1c2d3e4-0000-4000-8000-00000000000c"), "email": "cy@example.test"},
        ]);
        let projects = json!([{"id": "prj_alpha", "name": if project_fault && p == "c" { "Alpha!" } else { "Alpha" }}, {"id": "prj_beta", "name": "Beta"}]);
        if let Some((trouble, side, times)) = trouble {
            if call.path == "/users" && call.side == side && call.nth < times {
                return trouble.answer();
            }
        }
        match call.path.as_str() {
            "/users" => ok(users),
            "/projects" => ok(projects),
            path => users
                .as_array()
                .unwrap()
                .iter()
                .find(|user| path == format!("/users/{}", user["id"].as_str().unwrap()))
                .map_or_else(missing, |user| ok(user.clone())),
        }
    })
}

const ADA_IN_THE_BASELINE: &str = "/users/b1c2d3e4-0000-4000-8000-00000000000a";

// F38
#[tokio::test]
async fn an_identity_read_that_fails_once_is_tried_again_and_changes_nothing() {
    let scenarios = reads(&["/users", ADA_IN_THE_BASELINE, "/projects"]);
    let quiet = flaky(None, false);
    let undisturbed = compare(&quiet, &config("", false), &scenarios).await;
    assert_eq!(
        undisturbed.outcome("/users"),
        "inconclusive:identity_unresolved",
        "{}",
        undisturbed.summary()
    );
    assert_eq!(undisturbed.outcome(ADA_IN_THE_BASELINE), "inconclusive:identity_unresolved");
    assert_eq!(undisturbed.outcome("/projects"), "unchanged");
    for trouble in [
        Trouble::Status(503),
        Trouble::Status(502),
        Trouble::Status(504),
        Trouble::RateLimited,
        Trouble::Reset,
        Trouble::TimedOut,
    ] {
        for side in [Side::Baseline, Side::Candidate] {
            let api = flaky(Some((trouble, side, 1)), false);
            let run = compare(&api, &config("", false), &scenarios).await;
            assert_eq!(outcomes(&run), outcomes(&undisturbed), "{trouble:?} {side:?}\n{}", run.summary());
            assert_eq!(
                run.json["identity"]["environments"], undisturbed.json["identity"]["environments"],
                "{trouble:?}"
            );
            assert!(
                run.problems().is_empty(),
                "{trouble:?}: the read was answered at the second attempt: {:?}",
                run.problems()
            );
            // Exactly one more request, to the side that failed.
            let count = |api: &Api, side: Side| api.received(side).iter().filter(|sent| *sent == "GET /users").count();
            assert_eq!(count(&api, side), count(&quiet, side) + 1, "{trouble:?} {side:?}");
            let other = if side == Side::Baseline { Side::Candidate } else { Side::Baseline };
            assert_eq!(count(&api, other), count(&quiet, other), "{trouble:?} {side:?}");
        }
    }
}

// F38
/// The read fails at the second attempt too. Nothing is concluded from it: not that the
/// environments share their identifiers, and not that the candidate changed. What depends on
/// the list is not sent with the baseline's identifier, and the run says what happened.
#[tokio::test]
async fn an_identity_read_that_fails_twice_is_evidence_of_nothing() {
    let scenarios = reads(&["/users", ADA_IN_THE_BASELINE, "/projects"]);
    for trouble in [Trouble::Status(503), Trouble::RateLimited, Trouble::Reset, Trouble::TimedOut] {
        for side in [Side::Baseline, Side::Candidate] {
            for extra in ["", "identity: { environments: independent }\n", USERS_KEY] {
                // With the key declared, the declared read and the plain read both fail.
                let times = if extra == USERS_KEY { 4 } else { 2 };
                let api = flaky(Some((trouble, side, times)), true);
                let run = compare(&api, &config(extra, false), &scenarios).await;
                let label = format!("{trouble:?} {side:?} `{extra}`");
                assert_eq!(run.report.summary.changed, 1, "{label}: only the planted fault\n{}", run.summary());
                assert_eq!(run.outcome("/projects"), "changed", "{label}: what was read is still compared");
                // The list itself was read by its own scenario: its identifiers are unsettled.
                assert_eq!(
                    run.outcome("/users"),
                    "inconclusive:identity_unresolved",
                    "{label}\n{}",
                    run.summary()
                );
                // The request that names the baseline's user is not sent. Where the
                // environment answered, with an error, that is inconclusive; where it could
                // not be reached, it is the environment error it would be for any request.
                let wanted = match (trouble.unreachable(), side) {
                    (false, _) => "inconclusive:identity_unresolved",
                    (true, Side::Baseline) => "error:baseline_unreachable",
                    (true, Side::Candidate) => "error:candidate_unreachable",
                };
                assert_eq!(run.outcome(ADA_IN_THE_BASELINE), wanted, "{label}\n{}", run.summary());
                assert!(
                    run.scenario(ADA_IN_THE_BASELINE)["steps"][0]["candidate"].get("response").is_none(),
                    "{label}: not sent"
                );
                assert!(
                    run.scenario(ADA_IN_THE_BASELINE)["reason"]
                        .as_str()
                        .unwrap()
                        .contains("could not be read"),
                    "{label}"
                );
                // What the projects show is not thereby true of the users: the report says
                // which list it knows nothing about.
                if run.json["identity"]["environments"] == "shared" {
                    assert!(
                        run.json["identity"]["basis"].as_str().unwrap().contains("could not be read"),
                        "{label}: {}",
                        run.json["identity"]["basis"]
                    );
                }
                // And with nothing else observed, it does not call the environments shared.
                let alone = compare(
                    &flaky(Some((trouble, side, times)), false),
                    &config(extra, false),
                    &reads(&["/users", ADA_IN_THE_BASELINE]),
                )
                .await;
                assert_ne!(
                    alone.json["identity"]["environments"], "shared",
                    "{label}: {}",
                    alone.json["identity"]["basis"]
                );
                assert_eq!(alone.report.summary.changed, 0, "{label}\n{}", alone.summary());
                let side_name = if side == Side::Baseline { "baseline" } else { "candidate" };
                assert!(
                    run.problems().iter().any(|p| p.contains("/users") && p.contains(side_name)),
                    "{label}: {:?}",
                    run.problems()
                );
                assert!(
                    run.report
                        .policy
                        .warnings
                        .iter()
                        .any(|w| w.contains("`/users`") && w.contains("could not be answered")),
                    "{label}: {:?}",
                    run.report.policy.warnings
                );
                assert!(
                    parity_engine::render::identity_lines(&run.report)
                        .iter()
                        .any(|line| line.contains("could not be read")),
                    "{label}: the terminal says so too"
                );
            }
        }
    }
}

// F38
/// An item read bound to a list that could not be read is not sent with a made-up identifier
/// and is not counted as anything.
#[tokio::test]
async fn an_item_read_is_not_made_up_when_its_list_could_not_be_read() {
    let api = Api::new(|call| match (call.path.as_str(), call.nth) {
        ("/users", 0 | 1) if call.side == Side::Baseline => Answer::Json(503, json!({"error": "try again"})),
        ("/users", _) => ok(json!([{"id": 7, "name": "Ada"}])),
        ("/users/7", _) => ok(json!({"id": 7, "name": "Ada"})),
        _ => missing(),
    });
    let mut config = config("generation: { variations: [valid], random_valid: 0 }\n", false);
    config.execution.preflight = false;
    let run = compare(&api, &config, &described(&["/users", "/users/{id}"])).await;
    assert_eq!(
        run.outcome("GET /users/{id}"),
        "inconclusive:identity_unresolved",
        "{}",
        run.summary()
    );
    assert!(
        !api.received(Side::Candidate).iter().any(|sent| sent.contains("made-up")),
        "{:?}",
        api.received(Side::Candidate)
    );
    assert_eq!(
        run.report.summary.unchanged,
        1,
        "the list, which its own scenario did read\n{}",
        run.summary()
    );
}

// F38
/// What is not a failure is not treated as one: a list that answers "not found", "not signed
/// in" or a page is read once and nothing is said; and where identifiers are shared, a
/// resource the candidate does not have is still a change.
#[tokio::test]
async fn an_answer_that_is_not_a_failure_is_neither_retried_nor_reported() {
    for refusal in [404u16, 401, 200] {
        let api = Api::new(move |call| match call.path.as_str() {
            "/users" if refusal == 200 => Answer::Text(200, "<html>sign in</html>"),
            "/users" => Answer::Json(refusal, json!({"error": "no"})),
            "/projects" => ok(json!([{"id": "prj_alpha", "name": "Alpha"}, {"id": "prj_beta", "name": "Beta"}])),
            "/projects/prj_alpha" if call.side == Side::Baseline => ok(json!({"id": "prj_alpha", "name": "Alpha"})),
            _ => missing(),
        });
        let run = compare(&api, &config("", false), &reads(&["/users", "/projects", "/projects/prj_alpha"])).await;
        assert!(run.problems().is_empty(), "{refusal}: {:?}", run.problems());
        assert!(
            run.report.policy.warnings.iter().all(|w| !w.contains("could not be answered")),
            "{refusal}"
        );
        // The read made to establish identity, and the scenario's own: two, not three.
        assert_eq!(
            api.received(Side::Baseline).iter().filter(|sent| *sent == "GET /users").count(),
            2,
            "{refusal}"
        );
        assert_eq!(run.outcome("/projects/prj_alpha"), "changed", "{refusal}\n{}", run.summary());
        assert_eq!(run.json["identity"]["environments"], "shared");
    }
    // A server error that is the application's own (500) is not tried again, and is not taken
    // for an answer either: the list is unread, and nothing is called a change on that account.
    let scenarios = reads(&["/users", ADA_IN_THE_BASELINE]);
    let api = flaky(Some((Trouble::Status(500), Side::Baseline, 1)), false);
    let run = compare(&api, &config("", false), &scenarios).await;
    assert_eq!(
        api.received(Side::Baseline).iter().filter(|sent| *sent == "GET /users").count(),
        2,
        "not retried"
    );
    assert_eq!(run.report.summary.changed, 0, "{}", run.summary());
    assert_ne!(run.json["identity"]["environments"], "shared", "{}", run.summary());
    assert!(run.problems().iter().any(|p| p.contains("status 500")), "{:?}", run.problems());

    // A list the candidate never answers is not a pass, and nothing is equal on its strength.
    let api = Api::new(|call| match call.path.as_str() {
        "/users" if call.side == Side::Candidate => Answer::Json(503, json!({"error": "down"})),
        "/users" => ok(json!([{"id": "usr_1", "name": "Ada"}])),
        _ => missing(),
    });
    let run = compare(&api, &config("", false), &reads(&["/users", "/users/usr_1"])).await;
    assert_eq!(run.outcome("/users"), "error:gateway_error", "{}", run.summary());
    assert_eq!(run.report.summary.unchanged, 0, "{}", run.summary());
    assert_ne!(run.report.policy.exit_code, 0);
}

// ───────────────────────────── keys, where they are and what they need ─────────────────────────────

// F51
/// A key proposed for a list that is not the answer's first says where that list is, and once
/// accepted pairs the resources of that list. Each rule is credited with its own pairs.
#[tokio::test]
async fn a_key_for_a_nested_list_is_applied_to_that_list() {
    let api = || {
        Api::new(|call| {
            let b = call.side == Side::Baseline;
            let user = |n: usize| format!("{}-1111-4a6b-9c1d-00000000000{n}", if b { "0b0e7c1f" } else { "9a1d2e3f" });
            let project = |n: usize| format!("{}-2222-4a6b-9c1d-00000000000{n}", if b { "aaaa0000" } else { "bbbb0000" });
            match call.path.as_str() {
                "/projects" => ok(json!({
                    "items": [{"id": project(1), "name": "project 1"}, {"id": project(2), "name": "project 2"}],
                    "included": {"users": [{"id": user(1), "email": "ada@example.test"}, {"id": user(2), "email": "bob@example.test"}, {"id": user(3), "email": "cy@example.test"}]},
                })),
                // What refers to them from elsewhere, which is what confirms the pairs.
                "/audit" => ok(json!({
                    "first": {"user_id": user(1), "project_id": project(1)},
                    "second": {"user_id": user(2), "project_id": project(2)},
                    "third": {"user_id": user(3), "project_id": project(1)},
                })),
                _ => missing(),
            }
        })
    };
    let scenarios = reads(&["/projects", "/audit"]);
    let first = compare(&api(), &config("", false), &scenarios).await;
    let proposed: Vec<Rule> = first.report.suggestions.iter().map(|s| s.rule.clone()).collect();
    let users = proposed
        .iter()
        .find(|rule| rule.key == ["email"])
        .unwrap_or_else(|| panic!("{proposed:#?}"));
    let projects = proposed.iter().find(|rule| rule.key == ["name"]).unwrap();
    assert_eq!(users.path, "$.included.users");
    assert_eq!(projects.path, "", "the answer's first list needs no place");
    assert_ne!(users.id, projects.id);

    let mut accepted = config("", false);
    accepted.approved = proposed.clone();
    let run = compare(&api(), &accepted, &scenarios).await;
    assert_eq!(run.pairs().len(), 5, "{}", run.summary());
    assert_eq!(run.outcome("/projects"), "unchanged", "{}", run.summary());
    assert_eq!(run.outcome("/audit"), "unchanged", "{}", run.summary());
    let applied = |id: &str| run.report.rules.iter().find(|rule| rule.id == id).unwrap().applied;
    assert_eq!(
        (applied(&users.id), applied(&projects.id)),
        (6, 5),
        "three users listed and three referred to; two projects and three references"
    );

    // The users key alone pairs the users and nothing else: the projects stay unsettled.
    let mut only_users = config("", false);
    only_users.approved = vec![users.clone()];
    let run = compare(&api(), &only_users, &scenarios).await;
    assert_eq!(run.pairs().len(), 3, "{}", run.summary());
    assert!(
        run.unsettled("/projects").iter().all(|path| !path.contains("users")),
        "{:?}",
        run.unsettled("/projects")
    );
}

// F67, F68
#[tokio::test]
async fn a_resource_that_cannot_be_paired_is_not_thereby_missing() {
    let things =
        |rows: [(Value, &str, &str); 2]| Value::Array(rows.iter().map(|(id, member, name)| json!({"id": id, *member: name})).collect());
    // Two pieces of evidence disagree about thing 1: the key says it is 5, a stated pair says 6.
    // Thing 2 is 6 by the key, which nothing contradicts; but 6 is now in dispute.
    let api = Api::new(move |call| {
        let b = call.side == Side::Baseline;
        let rows = if b {
            things([(json!(1), "name", "One"), (json!(2), "name", "Two")])
        } else {
            things([(json!(5), "name", "One"), (json!(6), "name", "Two")])
        };
        match call.path.as_str() {
            "/things" => ok(rows),
            "/pages/1" => ok(json!({"title": "Welcome"})),
            path => rows
                .as_array()
                .unwrap()
                .iter()
                .find(|row| path == format!("/things/{}", row["id"]))
                .map_or_else(missing, |row| ok(row.clone())),
        }
    });
    let disputed = "identity:\n  map:\n    - { resource: things, baseline: 1, candidate: 6 }\n  resources:\n    - { name: things, request: GET /things, key: [name] }\n";
    let run = compare(&api, &config(disputed, false), &reads(&["/things/1", "/things/2", "/pages/1"])).await;
    assert!(run.conflicts() >= 1, "{}", run.summary());
    assert_eq!(run.outcome("/things/1"), "inconclusive:identity_unresolved", "{}", run.summary());
    // Not "only in the baseline", and its request is not sent to be answered "not found".
    assert_eq!(run.json["identity"]["only_in_baseline"], 0, "{}", run.summary());
    assert_eq!(run.outcome("/things/2"), "inconclusive:identity_unresolved", "{}", run.summary());
    assert!(
        run.scenario("/things/2")["steps"][0]["candidate"].get("response").is_none(),
        "not sent"
    );
    // A page that happens to be number 1 has nothing to do with it.
    assert_eq!(run.outcome("/pages/1"), "unchanged", "{}", run.summary());

    // The key member does not exist on the candidate's resources at all (it is called `label`
    // there). Nothing can be said about which is which, least of all that they are missing.
    let renamed = Api::new(move |call| {
        let b = call.side == Side::Baseline;
        let rows = if b {
            things([
                (json!("thg_a1b2c3d4e5f6"), "name", "One"),
                (json!("thg_b1b2c3d4e5f6"), "name", "Two"),
            ])
        } else {
            things([
                (json!("thg_x9y8z7w6v5u4"), "label", "One"),
                (json!("thg_y9y8z7w6v5u4"), "label", "Two"),
            ])
        };
        match call.path.as_str() {
            "/things" => ok(rows),
            path => rows
                .as_array()
                .unwrap()
                .iter()
                .find(|row| path == format!("/things/{}", row["id"].as_str().unwrap()))
                .map_or_else(missing, |row| ok(row.clone())),
        }
    });
    let key = "identity:\n  resources:\n    - { name: things, request: GET /things, key: [name] }\n";
    let run = compare(&renamed, &config(key, false), &reads(&["/things/thg_a1b2c3d4e5f6"])).await;
    assert_eq!(
        run.outcome("/things/thg_a1b2c3d4e5f6"),
        "inconclusive:identity_unresolved",
        "{}",
        run.summary()
    );
    assert_eq!(
        (
            run.json["identity"]["only_in_baseline"].clone(),
            run.json["identity"]["only_in_candidate"].clone()
        ),
        (json!(0), json!(0))
    );
    assert!(
        run.problems()
            .iter()
            .any(|p| p.contains("no resource listed by the candidate has the key")),
        "{:?}",
        run.problems()
    );
}

// F86
#[tokio::test]
async fn two_identifier_members_that_differ_only_in_capitals_are_reported_for_one_object_too() {
    let api = Api::new(|call| {
        let own = if call.side == Side::Baseline { "a-1" } else { "b-1" };
        match call.path.as_str() {
            "/things/1" => ok(json!({"id": 1, "ID": own, "name": "x"})),
            "/wrapped" => ok(json!({"data": {"owner": {"id": 1, "ID": own}}})),
            _ => missing(),
        }
    });
    let run = compare(&api, &config("", false), &reads(&["/things/1", "/wrapped"])).await;
    let problems = run.problems();
    assert!(
        problems
            .iter()
            .any(|p| p.contains("GET /things/1") && p.contains("differ only in capitals")),
        "{problems:?}"
    );
    assert!(
        problems
            .iter()
            .any(|p| p.contains("$.data.owner") && p.contains("differ only in capitals")),
        "{problems:?}"
    );
    assert_eq!(
        run.outcome("/things/1"),
        "changed",
        "the comparison stays as it is\n{}",
        run.summary()
    );
}

// ───────────────────────────── the environment's own address ─────────────────────────────

// F84
/// The one equivalence that is automatic is the environment's own address. The same characters
/// inside a longer host name, a longer number or a word are not that address.
#[tokio::test]
async fn an_address_is_the_environments_own_only_where_it_stands_as_an_address() {
    async fn judged(baseline_url: &str, candidate_url: &str, values: &'static [(&'static str, &'static str, &'static str)]) -> Run {
        let api = Api::new(move |call| {
            let wanted = call.path.trim_start_matches("/case/").parse::<usize>().ok();
            match wanted.and_then(|n| values.get(n)) {
                Some((_, b, c)) => ok(json!({"value": if call.side == Side::Baseline { b } else { c }})),
                None => missing(),
            }
        });
        let raw = format!("version: 1\nenvironments:\n  baseline: {{ url: \"{baseline_url}\" }}\n  candidate: {{ url: \"{candidate_url}\" }}\nexecution: {{ preflight: false, nondeterminism_check: off }}\n");
        let config = Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
        let paths: Vec<String> = (0..values.len()).map(|n| format!("/case/{n}")).collect();
        compare(&api, &config, &reads(&paths.iter().map(String::as_str).collect::<Vec<_>>())).await
    }
    // (what it is, the baseline's value, the candidate's value); the first four are addresses.
    static NUMBERED: [(&str, &str, &str); 9] = [
        ("its own address", "http://127.0.0.1:8080/items/1", "http://127.0.0.1:8081/items/1"),
        ("its own host and port", "127.0.0.1:8080", "127.0.0.1:8081"),
        (
            "its own address in a sentence",
            "see http://127.0.0.1:8080.",
            "see http://127.0.0.1:8081.",
        ),
        (
            "its own address and a query",
            "http://127.0.0.1:8080?next=/a",
            "http://127.0.0.1:8081?next=/a",
        ),
        ("another host that ends alike", "db-127.0.0.1:8080", "db-127.0.0.1:8081"),
        ("a longer address", "10.127.0.0.1:8080", "10.127.0.0.1:8081"),
        ("a longer port", "127.0.0.1:80807", "127.0.0.1:80817"),
        ("a longer number", "x127.0.0.1:8080", "x127.0.0.1:8081"),
        ("another path", "http://127.0.0.1:8080/items/1", "http://127.0.0.1:8081/items/2"),
    ];
    let run = judged("http://127.0.0.1:8080", "http://127.0.0.1:8081", &NUMBERED).await;
    for (n, (what, _, _)) in NUMBERED.iter().enumerate() {
        let name = format!("/case/{n}");
        if n < 4 {
            assert_eq!(
                (run.outcome(&name), run.equivalence(&name)),
                ("unchanged".to_string(), "verified".to_string()),
                "{what}\n{}",
                run.summary()
            );
        } else {
            assert_eq!(run.outcome(&name), "changed", "{what}\n{}", run.summary());
        }
    }
    // A host of one word is an address as a whole value or in a URL, and a word anywhere else.
    static NAMED: [(&str, &str, &str); 6] = [
        ("its own address", "http://blue/items/1", "http://green/items/1"),
        ("its own host, alone", "blue", "green"),
        ("its own host after credentials", "ftp://user@blue/x", "ftp://user@green/x"),
        ("a word in a path", "/blue/items", "/green/items"),
        ("a word in a sentence", "the blue team", "the green team"),
        ("a longer host", "http://blue.example/items", "http://green.example/items"),
    ];
    let run = judged("http://blue", "http://green", &NAMED).await;
    for (n, (what, _, _)) in NAMED.iter().enumerate() {
        let name = format!("/case/{n}");
        assert_eq!(
            run.outcome(&name),
            if n < 3 { "unchanged" } else { "changed" },
            "{what}\n{}",
            run.summary()
        );
    }
}
