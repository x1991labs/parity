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
/// A request that writes is sent to the candidate's own resource only at the address of the
/// list its pair was made from. Under another address that merely ends in the same word,
/// nothing says the same resources are held there, and a write is not sent to a resource
/// chosen on a word: to neither environment, and it is not called a change.
#[tokio::test]
async fn a_write_is_resolved_only_at_the_address_of_the_list_its_pair_was_made_from() {
    let api = || {
        Api::new(|call| {
            let ids = if call.side == Side::Baseline { [17, 18] } else { [23, 24] };
            let users = json!([
                {"id": ids[0], "email": "ada@example.test"},
                {"id": ids[1], "email": "bob@example.test"},
            ]);
            // Other things, at an address that ends in the same word, numbered alike in both.
            let accounts = json!([{"id": 17, "login": "root"}, {"id": 18, "login": "ops"}]);
            let segments: Vec<&str> = call.path.split('/').filter(|s| !s.is_empty()).collect();
            match (call.method.as_str(), segments.as_slice()) {
                ("GET", ["users"]) => ok(users),
                // Each environment serves its own users one by one, which is what confirms
                // the pairs a key makes of them.
                ("GET", ["users", id]) => users
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|u| is_id(&u["id"], id))
                    .map_or_else(missing, |u| ok(u.clone())),
                ("GET", ["admin", "users"]) => ok(accounts),
                ("PUT", ["users", _]) | ("DELETE", ["admin", "users", _]) => ok(json!({"ok": true})),
                ("POST", ["users", _, "notes"]) => Answer::Json(201, json!({"saved": true})),
                _ => missing(),
            }
        })
    };
    let written = "requests:\n  - { name: rename a user, method: PUT, path: /users/17, body: { name: Ada } }\n  - { name: note on a user, method: POST, path: /users/17/notes, body: { text: hello } }\n  - { name: remove an account, method: DELETE, path: /admin/users/17 }\n";
    for (way, config) in ways_to_pair_users() {
        let api = api();
        let run = compare(&api, &config, &requests(written)).await;
        let candidate = api.received(Side::Candidate);
        // At the list's own address, and under one of its items, the candidate's own user.
        assert!(candidate.contains(&"PUT /users/23".to_string()), "{way}: {candidate:?}");
        assert!(candidate.contains(&"POST /users/23/notes".to_string()), "{way}: {candidate:?}");
        assert_eq!(run.outcome("rename a user"), "unchanged", "{way}\n{}", run.summary());
        let removals = |side: Side| -> Vec<String> { api.received(side).into_iter().filter(|sent| sent.starts_with("DELETE")).collect() };
        if way == "stated pair" {
            // A pair stated outright for `users` is that resource wherever it is addressed.
            assert_eq!(removals(Side::Candidate), ["DELETE /admin/users/23"], "{way}");
            continue;
        }
        assert!(removals(Side::Baseline).is_empty(), "{way}: {:?}", removals(Side::Baseline));
        assert!(removals(Side::Candidate).is_empty(), "{way}: {:?}", removals(Side::Candidate));
        assert_eq!(
            run.outcome("remove an account"),
            "inconclusive:identity_unresolved",
            "{way}\n{}",
            run.summary()
        );
        let reason = run.scenario("remove an account")["reason"].as_str().unwrap().to_string();
        assert!(
            reason.contains("`/admin/users`") && reason.contains("`/users`") && reason.contains("writes"),
            "{way}: {reason}"
        );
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
            // What confirming costs: one read of each user the key joined by its own
            // identifier, in each environment: the paired ones, and the one that has the
            // same identifier in both, which is checked like the others. (The other two
            // reads of one user are the scenario's own, and the one made beforehand, as
            // written, to see what exists.)
            let items = api
                .received(Side::Candidate)
                .iter()
                .filter(|sent| sent.starts_with("GET /users/"))
                .count();
            assert_eq!(items, own + 1 + 2, "{own}: {:?}", api.received(Side::Candidate));
            assert_eq!(
                run.json["identity"]["requests"],
                3 + own + 1,
                "the declared list, the two reads of the scenarios, and one per user the key joined"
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

/// What the candidate gets wrong in [`numbered`].
#[derive(Debug, Clone, Copy, PartialEq)]
enum Slip {
    Nothing,
    /// Its list shows the first user under the number the baseline has for that user.
    ListedAsTheBaselineListsIt,
    /// The first board names its user by the number the baseline has for that user.
    BoardNamesTheBaselinesNumber,
    /// The last user has the role whose number the baseline writes there, which in the
    /// candidate is the other role.
    UserHasTheBaselinesRoleNumber,
}

/// `users` users and two roles under numbers, and boards that refer to both. The baseline
/// numbers its users from 1 and the candidate from 2; roles are 1 admin and 2 viewer in the
/// baseline and the other way round in the candidate. Otherwise identical copies. Boards have
/// the same numbers in both, and those numbers are numbers of users too. `items` says the
/// users and roles are served one by one.
fn numbered(slip: Slip, users: usize, items: bool) -> Api {
    Api::new(move |call| {
        let b = call.side == Side::Baseline;
        let slipped = |wanted: Slip| !b && slip == wanted;
        let number = |n: usize| if b { n as u64 + 1 } else { n as u64 + 2 };
        let role = |admin: bool| if admin == b { 1 } else { 2 };
        let user = |n: usize, listed: bool| {
            let id = if n == 0 && listed && slipped(Slip::ListedAsTheBaselineListsIt) {
                1
            } else {
                number(n)
            };
            let role_id = if n == users - 1 && slipped(Slip::UserHasTheBaselinesRoleNumber) {
                2
            } else {
                role(n == 0)
            };
            json!({"id": id, "email": format!("user{n}@example.test"), "role_id": role_id})
        };
        let roles = json!([{"id": role(true), "name": "admin"}, {"id": role(false), "name": "viewer"}]);
        let board = |n: usize| {
            let user_id = if n == 0 && slipped(Slip::BoardNamesTheBaselinesNumber) {
                1
            } else {
                number(n)
            };
            json!({"id": n + 1, "name": format!("board {n}"), "user_id": user_id, "size": n + 1})
        };
        let segments: Vec<&str> = call.path.split('/').filter(|s| !s.is_empty()).collect();
        match segments.as_slice() {
            ["users"] => ok(Value::Array((0..users).map(|n| user(n, true)).collect())),
            ["users", id] if items => (0..users)
                .find(|n| *id == number(*n).to_string())
                .map_or_else(missing, |n| ok(user(n, false))),
            ["roles"] => ok(roles),
            ["roles", id] if items => roles
                .as_array()
                .unwrap()
                .iter()
                .find(|r| is_id(&r["id"], id))
                .map_or_else(missing, |r| ok(r.clone())),
            ["boards"] => ok(Value::Array((0..users).map(board).collect())),
            ["boards", "1"] => {
                let mut one = board(0);
                one["members"] = Value::Array(
                    (0..users)
                        .map(|n| json!({"user_id": number(n), "role_id": user(n, false)["role_id"]}))
                        .collect(),
                );
                ok(one)
            }
            _ => missing(),
        }
    })
}

const NUMBERED_KEYS: &str =
    "identity:\n  resources:\n    - { name: users, request: GET /users, key: [email] }\n    - { name: roles, request: GET /roles, key: [name] }\n";

// F08
/// The candidate's list shows a keyed user under the very number the baseline has for that
/// user, where the candidate serves and refers to that user under its own. The two lists are
/// then the same at that place, value for value, and that is not agreement: the candidate
/// lists an identifier it does not itself keep to, and the baseline does not. It is a change
/// where it is listed, and on record, whenever anything else in the run shows it.
#[tokio::test]
async fn an_identifier_listed_as_the_baseline_lists_it_is_a_change_where_it_is_listed() {
    for users in [2, 3] {
        // (the users are served one by one, the boards are read)
        for (items, boards) in [(true, true), (true, false), (false, true), (false, false)] {
            let mut paths = vec!["/users"];
            if items {
                paths.extend(["/users/1", "/users/2"]);
            }
            if boards {
                paths.push("/boards");
            }
            let label = format!("{users} users, items {items}, boards {boards}");
            // One pair is left once the first user is listed alike: see `checked`.
            let config = config(NUMBERED_KEYS, checked(users - 1));
            let run = compare(&numbered(Slip::ListedAsTheBaselineListsIt, users, items), &config, &reads(&paths)).await;
            assert!(!run.outcome("/users").starts_with("unchanged"), "{label}\n{}", run.summary());
            if items || boards {
                assert_eq!(run.outcome("/users"), "changed", "{label}\n{}", run.summary());
                assert_eq!(run.changes("/users"), ["$[0].id"], "{label}\n{}", run.summary());
                assert!(run.conflicts() >= 1, "{label}: on record\n{}", run.summary());
                assert_ne!(run.report.policy.exit_code, 0, "{label}");
            } else {
                // Nothing else in the run: what is left is the other users, whose pairs
                // nothing confirms. Not equal, and not called a change.
                assert_eq!(
                    run.outcome("/users"),
                    "inconclusive:identity_unresolved",
                    "{label}\n{}",
                    run.summary()
                );
            }
            // The same run without the fault is equal, and says nothing of the kind.
            let clean = compare(&numbered(Slip::Nothing, users, items), &config, &reads(&paths)).await;
            assert_eq!(clean.report.summary.changed, 0, "{label}\n{}", clean.summary());
            assert_eq!(clean.conflicts(), 0, "{label}\n{}", clean.summary());
            if items && checked(users) {
                assert_eq!(clean.outcome("/users"), "unchanged", "{label}\n{}", clean.summary());
            }
        }
    }
    // The same outcome on every run, whatever the order and the concurrency.
    let mut seen = std::collections::BTreeSet::new();
    for (concurrency, reversed) in [(1, false), (8, false), (1, true), (8, true), (4, false)] {
        let mut config = config(NUMBERED_KEYS, true);
        config.execution.concurrency = concurrency;
        let mut scenarios = reads(&["/users", "/users/1", "/users/2", "/boards"]);
        if reversed {
            scenarios.reverse();
        }
        let run = compare(&numbered(Slip::ListedAsTheBaselineListsIt, 2, true), &config, &scenarios).await;
        let mut all = outcomes(&run);
        all.sort();
        seen.insert(format!("{all:?} {:?}", run.changes("/users")));
    }
    assert_eq!(seen.len(), 1, "{seen:#?}");
}

// F08
/// Where a place names a paired kind of resource, the same number in both answers is not the
/// same resource: the baseline's 1 is the user the candidate holds as 2, so a candidate that
/// says 1 refers to another user, or to none. Reported where it is seen, with the pairs made
/// by a key or stated outright; and nothing is reported between identical copies, where
/// boards, sizes and users all have a number 1.
#[tokio::test]
async fn the_same_number_in_both_answers_is_not_the_same_resource_where_identifiers_differ() {
    let stated = "identity:\n  map:\n    - { resource: users, baseline: 1, candidate: 2 }\n    - { resource: users, baseline: 2, candidate: 3 }\n    - { resource: users, baseline: 3, candidate: 4 }\n    - { resource: roles, baseline: 1, candidate: 2 }\n    - { resource: roles, baseline: 2, candidate: 1 }\n";
    let paths = ["/users", "/users/1", "/roles", "/boards", "/boards/1"];
    for (way, extra) in [("declared keys", NUMBERED_KEYS), ("stated pairs", stated)] {
        let config = config(extra, false);
        let clean = compare(&numbered(Slip::Nothing, 3, true), &config, &reads(&paths)).await;
        for path in paths {
            assert_eq!(clean.outcome(path), "unchanged", "{way} {path}\n{}", clean.summary());
            assert!(clean.differences(path).is_empty(), "{way} {path}\n{}", clean.summary());
        }
        assert_eq!(clean.conflicts(), 0, "{way}");

        let run = compare(&numbered(Slip::BoardNamesTheBaselinesNumber, 3, true), &config, &reads(&paths)).await;
        assert_eq!(run.outcome("/boards"), "changed", "{way}\n{}", run.summary());
        assert_eq!(run.changes("/boards"), ["$[0].user_id"], "{way}\n{}", run.summary());
        assert_eq!(run.changes("/boards/1"), ["$.user_id"], "{way}\n{}", run.summary());
        assert!(
            run.messages("/boards").contains("refers to a different resource"),
            "{way}: {}",
            run.messages("/boards")
        );
        // The routes that are right are not blamed for it.
        for path in ["/users", "/users/1", "/roles"] {
            assert_eq!(run.outcome(path), "unchanged", "{way} {path}\n{}", run.summary());
        }

        let run = compare(&numbered(Slip::UserHasTheBaselinesRoleNumber, 3, true), &config, &reads(&paths)).await;
        assert_eq!(run.changes("/users"), ["$[2].role_id"], "{way}\n{}", run.summary());
        assert_eq!(run.changes("/boards/1"), ["$.members[2].role_id"], "{way}\n{}", run.summary());
        assert_eq!(run.outcome("/roles"), "unchanged", "{way}\n{}", run.summary());
        assert_eq!(run.outcome("/boards"), "unchanged", "{way}\n{}", run.summary());
    }

    // With nothing to confirm the pairs by (no user is served one by one, and the only other
    // place that names the user is the one that is wrong), the candidate lists that user
    // under one number and refers to it under another, where the baseline does neither.
    // Which of the two places is wrong cannot be told; both report it, and neither is equal.
    let run = compare(
        &numbered(Slip::BoardNamesTheBaselinesNumber, 3, false),
        &config(NUMBERED_KEYS, false),
        &reads(&["/users", "/boards"]),
    )
    .await;
    assert_eq!(run.outcome("/boards"), "changed", "{}", run.summary());
    assert!(run.changes("/boards").contains(&"$[0].user_id".to_string()), "{}", run.summary());
    assert!(!run.outcome("/users").starts_with("unchanged"), "{}", run.summary());
    assert!(run.conflicts() >= 1, "{}", run.summary());
}

// F08
/// The read made to confirm a pair is a read like any other: tried again once when it fails
/// for a reason that says nothing about the application, and, when it fails twice, on record.
/// The pair it would have confirmed is unsettled, and the report does not say that no read was
/// made.
#[tokio::test]
async fn a_confirming_read_that_fails_is_on_record_and_is_not_called_a_read_never_made() {
    // Three users under each environment's own identifiers, served one by one. `trouble`
    // hits the reads of the second user on one side: the first `times` of them.
    let api = |trouble: Option<(Trouble, Side, usize)>| {
        Api::new(move |call| {
            let p = if call.side == Side::Baseline { "0b0e7c1f" } else { "9a1d2e3f" };
            let id = |n: usize| format!("{p}-1111-4a6b-9c1d-00000000000{n}");
            let user = |n: usize| json!({"id": id(n), "email": format!("user{n}@example.test")});
            if call.path == "/users" {
                return ok(Value::Array((1..=3).map(user).collect()));
            }
            if let Some((trouble, side, times)) = trouble {
                if call.path == format!("/users/{}", id(2)) && call.side == side && call.nth < times {
                    return trouble.answer();
                }
            }
            (1..=3)
                .find(|n| call.path == format!("/users/{}", id(*n)))
                .map_or_else(missing, |n| ok(user(n)))
        })
    };
    let item = "/users/0b0e7c1f-1111-4a6b-9c1d-000000000001";
    let scenarios = reads(&["/users", item]);
    let config = config(USERS_KEY, false);
    let undisturbed = compare(&api(None), &config, &scenarios).await;
    assert_eq!(undisturbed.outcome("/users"), "unchanged", "{}", undisturbed.summary());
    for side in [Side::Baseline, Side::Candidate] {
        let side_name = if side == Side::Baseline { "baseline" } else { "candidate" };
        for trouble in [Trouble::Status(503), Trouble::Status(500), Trouble::RateLimited, Trouble::Reset] {
            let label = format!("{trouble:?} {side:?}");
            // Once: the second attempt answers, and nothing is different or said.
            let run = compare(&api(Some((trouble, side, 1))), &config, &scenarios).await;
            assert_eq!(outcomes(&run), outcomes(&undisturbed), "{label}\n{}", run.summary());
            assert!(run.problems().is_empty(), "{label}: {:?}", run.problems());

            // Every time: the pair is not confirmed, and the run says which read failed.
            let run = compare(&api(Some((trouble, side, usize::MAX))), &config, &scenarios).await;
            assert_eq!(
                run.outcome("/users"),
                "inconclusive:identity_unresolved",
                "{label}\n{}",
                run.summary()
            );
            assert_eq!(run.report.summary.changed, 0, "{label}\n{}", run.summary());
            assert!(
                run.problems()
                    .iter()
                    .any(|p| p.contains("000000000002") && p.contains(side_name) && p.contains("could not be read to confirm")),
                "{label}: {:?}",
                run.problems()
            );
            assert!(
                run.report
                    .policy
                    .warnings
                    .iter()
                    .any(|w| w.contains("made to confirm") && w.contains("could not be answered")),
                "{label}: {:?}",
                run.report.policy.warnings
            );
            assert!(
                parity_engine::render::identity_lines(&run.report)
                    .iter()
                    .any(|line| line.contains("could not be read to confirm")),
                "{label}: the terminal says so too"
            );
            let said = run.messages("/users");
            assert!(said.contains("nothing else in this run confirms"), "{label}: {said}");
            assert!(said.contains("said nothing"), "{label}: {said}");
            assert!(!said.contains("no read of the item"), "{label}: {said}");
        }
        // An answer that is the application's own ("not allowed") is not a failure of the
        // run: no problem, no warning. It confirms nothing either, and the report says what
        // was answered instead of saying that nothing was asked.
        let run = compare(&api(Some((Trouble::Status(403), side, usize::MAX))), &config, &scenarios).await;
        assert_eq!(run.outcome("/users"), "inconclusive:identity_unresolved", "{}", run.summary());
        assert!(run.problems().is_empty(), "{:?}", run.problems());
        assert!(run.messages("/users").contains("status 403"), "{}", run.messages("/users"));
    }
    // Neither environment serves one user at the address of one item, under the identifier it
    // lists that user by. That is the same in both, so it is no change; it confirms nothing;
    // and it is not described as a read that was not made.
    let neither = Api::new(|call| {
        let p = if call.side == Side::Baseline { "0b0e7c1f" } else { "9a1d2e3f" };
        let id = |n: usize| format!("{p}-1111-4a6b-9c1d-00000000000{n}");
        let user = |n: usize| json!({"id": id(n), "email": format!("user{n}@example.test")});
        match call.path.as_str() {
            "/users" => ok(Value::Array((1..=3).map(user).collect())),
            path => [1, 3]
                .into_iter()
                .find(|n| path == format!("/users/{}", id(*n)))
                .map_or_else(missing, |n| ok(user(n))),
        }
    });
    let run = compare(&neither, &config, &scenarios).await;
    assert_eq!(run.outcome("/users"), "inconclusive:identity_unresolved", "{}", run.summary());
    assert_eq!(run.unsettled("/users"), ["$[1].id"], "{}", run.summary());
    assert!(run.problems().is_empty(), "{:?}", run.problems());
    let said = run.messages("/users");
    assert!(said.contains("found it in neither environment"), "{said}");
    assert!(!said.contains("no read of the item"), "{said}");
}

// F08
/// The address of one item is the one whose parameter is its last segment, whatever order
/// the description lists its operations in. A read of something under the item
/// (`/users/{id}/tasks`) is bound to the same list and confirms nothing about the item.
#[tokio::test]
async fn the_address_of_one_item_does_not_depend_on_the_order_of_the_description() {
    let api = || {
        Api::new(|call| {
            let first = if call.side == Side::Baseline { 1 } else { 2 };
            let users: Vec<Value> = (0..3)
                .map(|n| json!({"id": first + n, "email": format!("user{n}@example.test")}))
                .collect();
            let segments: Vec<&str> = call.path.split('/').filter(|s| !s.is_empty()).collect();
            match segments.as_slice() {
                ["users"] => ok(Value::Array(users)),
                ["users", id] => users.iter().find(|u| is_id(&u["id"], id)).map_or_else(missing, |u| ok(u.clone())),
                ["users", id, "tasks"] if users.iter().any(|u| is_id(&u["id"], id)) => ok(json!([{"title": "write"}])),
                _ => missing(),
            }
        })
    };
    let mut seen = std::collections::BTreeSet::new();
    for order in [
        ["/users", "/users/{id}", "/users/{id}/tasks"],
        ["/users", "/users/{id}/tasks", "/users/{id}"],
        ["/users/{id}/tasks", "/users/{id}", "/users"],
    ] {
        let api = api();
        let mut config = config(
            &format!("generation: {{ variations: [valid], random_valid: 0 }}\n{USERS_KEY}"),
            false,
        );
        config.execution.preflight = false;
        let run = compare(&api, &config, &described(&order)).await;
        assert_eq!(run.outcome("GET /users ·"), "unchanged", "{order:?}\n{}", run.summary());
        assert_eq!(run.equivalence("GET /users ·"), "verified", "{order:?}");
        assert!(
            run.mappings().iter().all(|m| m["standing"] == "confirmed"),
            "{order:?}: {:?}",
            run.mappings()
        );
        // Each of the candidate's three users is asked for by its own number, once to
        // confirm it; none of those reads goes to the tasks of a user.
        let candidate = api.received(Side::Candidate);
        for id in [2, 3, 4] {
            assert!(candidate.contains(&format!("GET /users/{id}")), "{order:?}: {candidate:?}");
        }
        assert_eq!(
            candidate.iter().filter(|sent| sent.ends_with("/tasks")).count(),
            1,
            "{order:?}: the scenario's own read and no other: {candidate:?}"
        );
        let mut all = outcomes(&run);
        all.sort();
        seen.insert(format!("{all:?}"));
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

// F10, F18
/// A second identifier that each installation issues for itself, on identical copies where
/// one resource has none: null on both sides, absent, or empty. That resource says nothing
/// about where the values of the others come from, and the others are unsettled as before:
/// never a change. A resource with the same value on both sides does say something: values
/// are shared there, and one that differs is a difference.
#[tokio::test]
async fn a_resource_without_the_second_identifier_says_nothing_about_the_others() {
    #[derive(Debug, Clone, Copy, PartialEq)]
    enum Third {
        Null,
        Absent,
        Empty,
        SameInBoth,
    }
    let products = |third: Third, side: Side| {
        let p = if side == Side::Baseline { "aaaa1111" } else { "cccc3333" };
        let rows: Vec<Value> = (1..=4)
            .map(|n| {
                let mut row = json!({"id": n, "name": format!("p{n}"), "sync_id": format!("{p}-2222-4a6b-9c1d-00000000000{n}")});
                if n == 3 {
                    match third {
                        Third::Null => row["sync_id"] = Value::Null,
                        Third::Absent => {
                            row.as_object_mut().unwrap().remove("sync_id");
                        }
                        Third::Empty => row["sync_id"] = json!(""),
                        Third::SameInBoth => row["sync_id"] = json!("system"),
                    }
                }
                row
            })
            .collect();
        rows
    };
    let api = |third: Third| {
        Api::new(move |call| {
            let rows = products(third, call.side);
            let segments: Vec<&str> = call.path.split('/').filter(|s| !s.is_empty()).collect();
            match segments.as_slice() {
                ["products"] => ok(Value::Array(rows)),
                ["products", id] => rows
                    .iter()
                    .find(|row| is_id(&row["id"], id))
                    .map_or_else(missing, |row| ok(row.clone())),
                _ => missing(),
            }
        })
    };
    let paths = ["/products", "/products/1", "/products/3"];
    for third in [Third::Null, Third::Absent, Third::Empty] {
        let mut seen = std::collections::BTreeSet::new();
        for _ in 0..5 {
            let run = compare(&api(third), &config("", true), &reads(&paths)).await;
            assert!(run.mappings().is_empty(), "{third:?}: {:?}", run.pairs());
            assert_eq!(run.report.summary.changed, 0, "{third:?}\n{}", run.summary());
            assert_eq!(
                run.outcome("/products"),
                "inconclusive:identity_unresolved",
                "{third:?}\n{}",
                run.summary()
            );
            assert_eq!(
                run.unsettled("/products"),
                ["$[0].sync_id", "$[1].sync_id", "$[3].sync_id"],
                "{third:?}"
            );
            assert_eq!(
                run.outcome("/products/1"),
                "inconclusive:identity_unresolved",
                "{third:?}\n{}",
                run.summary()
            );
            // The resource that has none is the same in both, and says so.
            assert_eq!(run.outcome("/products/3"), "unchanged", "{third:?}\n{}", run.summary());
            seen.insert(format!("{:?}", outcomes(&run)));
        }
        assert_eq!(seen.len(), 1, "{third:?}: {seen:?}");
    }
    // One resource with the same value in both environments: the member is not one that each
    // installation issues for itself, and the three that differ are differences.
    let run = compare(&api(Third::SameInBoth), &config("", true), &reads(&paths)).await;
    assert_eq!(run.outcome("/products"), "changed", "{}", run.summary());
    assert_eq!(run.outcome("/products/3"), "unchanged", "{}", run.summary());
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
    // A server error that is the application's own (500) is no more an answer about
    // identifiers than a gateway's is. Once, it is tried again and changes nothing; twice, the
    // list is unread, and nothing is called a change on that account.
    let scenarios = reads(&["/users", ADA_IN_THE_BASELINE]);
    let undisturbed = compare(&flaky(None, false), &config("", false), &scenarios).await;
    let api = flaky(Some((Trouble::Status(500), Side::Baseline, 1)), false);
    let run = compare(&api, &config("", false), &scenarios).await;
    assert_eq!(
        api.received(Side::Baseline).iter().filter(|sent| *sent == "GET /users").count(),
        3,
        "the read that establishes identity, its second attempt, and the scenario's own"
    );
    assert_eq!(outcomes(&run), outcomes(&undisturbed), "{}", run.summary());
    assert!(run.problems().is_empty(), "{:?}", run.problems());
    let api = flaky(Some((Trouble::Status(500), Side::Baseline, 2)), false);
    let run = compare(&api, &config("", false), &scenarios).await;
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

/// Two users under short identifiers, and addresses under `/users` that name no user: `me`,
/// `search`, `count`, `login`. Both environments have the same identifiers unless `own` says
/// each has its own. `trouble` hits the first `times` reads of `/users` on the sides it
/// names. With `fault`, the candidate answers the addresses that name no user differently.
fn directory(own: bool, trouble: Option<(Trouble, &'static [Side], usize)>, fault: bool) -> Api {
    Api::new(move |call| {
        let b = call.side == Side::Baseline;
        let ids = if own && !b { ["usr_8", "usr_9"] } else { ["usr_1", "usr_2"] };
        let users = json!([{"id": ids[0], "name": "Ada", "team": "core"}, {"id": ids[1], "name": "Bob", "team": "core"}]);
        let wrong = fault && !b;
        if let Some((trouble, sides, times)) = trouble {
            if call.method == "GET" && call.path == "/users" && sides.contains(&call.side) && call.nth < times {
                return trouble.answer();
            }
        }
        match (call.method.as_str(), call.path.as_str()) {
            ("GET", "/users") => ok(users),
            ("GET", "/users/me") => ok(json!({"id": ids[0], "name": "Ada", "team": if wrong { "guests" } else { "core" }})),
            ("GET", "/users/search") => ok(json!({"results": ["Ada", "Bob"], "total": if wrong { 99 } else { 2 }})),
            ("GET", "/users/count") => ok(json!({"count": if wrong { 3 } else { 2 }})),
            ("POST", "/users/login") => ok(json!({"signed_in": !wrong})),
            ("DELETE", "/users/usr_2") => ok(json!({"removed": true})),
            ("GET", "/health") => ok(json!({"ok": true})),
            ("GET", path) => users
                .as_array()
                .unwrap()
                .iter()
                .find(|user| path == format!("/users/{}", user["id"].as_str().unwrap()))
                .map_or_else(missing, |user| ok(user.clone())),
            _ => missing(),
        }
    })
}

const DIRECTORY: &str = "requests:\n  - { name: list, path: /users }\n  - { name: me, path: /users/me }\n  - { name: search, path: /users/search, query: { q: A } }\n  - { name: count, path: /users/count }\n  - { name: one user, path: /users/usr_1 }\n  - { name: user by number, path: /users/17 }\n  - { name: remove a user, method: DELETE, path: /users/usr_2 }\n  - { name: sign in, method: POST, path: /users/login, body: { name: Ada } }\n  - { name: health, path: /health }\n";

// F38
/// What depends on a list that could not be read is a request that names one of its resources
/// by an identifier, and nothing else. `/users/me`, `/users/search`, `/users/count` and
/// `POST /users/login` name no user that way: they are sent and compared, and what the
/// candidate gets wrong there is reported, whichever environment failed to list its users.
#[tokio::test]
async fn a_list_that_could_not_be_read_withholds_only_the_requests_that_name_one_of_its_resources() {
    let scenarios = requests(DIRECTORY);
    let faulted = compare(&directory(false, None, true), &config("", false), &scenarios).await;
    static SIDES: [&[Side]; 3] = [&[Side::Candidate], &[Side::Baseline], &[Side::Baseline, Side::Candidate]];
    for sides in SIDES {
        for trouble in [Trouble::Status(503), Trouble::Status(500), Trouble::RateLimited] {
            let label = format!("{trouble:?} on {sides:?}");
            let api = directory(false, Some((trouble, sides, 2)), true);
            let run = compare(&api, &config("", false), &scenarios).await;
            // Everything that names no user by an identifier: as in the run nothing disturbed.
            for name in ["me", "search", "count", "sign in"] {
                assert_eq!(run.outcome(name), "changed", "{label}: {name}\n{}", run.summary());
                assert_eq!(run.changes(name), faulted.changes(name), "{label}: {name}");
            }
            assert_eq!(run.outcome("health"), "unchanged", "{label}");
            assert_eq!(run.outcome("list"), "unchanged", "{label}: read by its own scenario");
            assert_eq!(run.report.policy.exit_code, faulted.report.policy.exit_code, "{label}");
            // So is the user that both environments were seen to serve under that very
            // identifier: `usr_1` is the same string in both, as it would be in their lists.
            assert_eq!(run.outcome("one user"), "unchanged", "{label}\n{}", run.summary());
            // What names a user by an identifier about which nothing is known is not sent.
            // A number can only be an identifier, and no list says whose.
            assert_eq!(
                run.outcome("user by number"),
                "inconclusive:identity_unresolved",
                "{label}\n{}",
                run.summary()
            );
            let reason = run.scenario("user by number")["reason"].as_str().unwrap().to_string();
            assert!(reason.contains("`17`") && reason.contains("could not be read"), "{label}: {reason}");
            for side in [Side::Baseline, Side::Candidate] {
                assert_eq!(
                    api.received(side).iter().filter(|sent| *sent == "GET /users/17").count(),
                    1,
                    "{label}: only the read made beforehand, as written, to see what exists"
                );
            }
            // And an identifier that the environment which did answer lists, where the other
            // was not heard: nothing says the other has that user under it.
            if sides.len() == 1 {
                assert_eq!(
                    run.outcome("remove a user"),
                    "inconclusive:identity_unresolved",
                    "{label}\n{}",
                    run.summary()
                );
                for side in [Side::Baseline, Side::Candidate] {
                    assert!(
                        !api.received(side).contains(&"DELETE /users/usr_2".to_string()),
                        "{label}: {:?}",
                        api.received(side)
                    );
                }
            }
            assert!(run.problems().iter().any(|p| p.contains("/users")), "{label}: {:?}", run.problems());
        }
    }

    // Each environment has its own short identifiers, and it is the baseline's list that
    // could not be read. That `usr_1` is an identifier is known from what the baseline
    // answered at that very address: the user `usr_1`. It is not sent to the candidate to
    // be answered "not found", and nothing is called a change.
    let api = directory(true, Some((Trouble::Status(503), &[Side::Baseline], 2)), false);
    let run = compare(
        &api,
        &config("", false),
        &reads(&["/users", "/users/usr_1", "/users/me", "/users/count"]),
    )
    .await;
    assert_eq!(run.outcome("/users/usr_1"), "inconclusive:identity_unresolved", "{}", run.summary());
    assert_eq!(run.report.summary.changed, 0, "{}", run.summary());
    assert_eq!(run.outcome("/users/count"), "unchanged", "{}", run.summary());
    // The user `me` is, is under each environment's own identifier: unsettled, not a change.
    assert_eq!(run.outcome("/users/me"), "inconclusive:identity_unresolved", "{}", run.summary());

    // Where a person said the environments share their identifiers, nothing depends on the
    // list: the request is sent as it is written.
    let api = directory(false, Some((Trouble::Status(503), &[Side::Candidate], 2)), false);
    let run = compare(&api, &config("identity: { environments: shared }\n", false), &scenarios).await;
    assert_eq!(run.outcome("one user"), "unchanged", "{}", run.summary());
    assert!(
        api.received(Side::Candidate).contains(&"DELETE /users/usr_2".to_string()),
        "{:?}",
        api.received(Side::Candidate)
    );
    assert_eq!(
        api.received(Side::Candidate).iter().filter(|sent| *sent == "GET /users/17").count(),
        2,
        "the read made beforehand and the scenario's own"
    );
}

// F38
/// One server error on the read that establishes identity, in some runs of twenty and not in
/// others: every run gives every scenario the same outcome, and the candidate's faults are
/// reported in all of them.
#[tokio::test]
async fn one_server_error_on_an_identity_read_changes_no_outcome_in_twenty_runs() {
    let scenarios = requests(DIRECTORY);
    let mut seen = std::collections::BTreeSet::new();
    for run in 0..20 {
        let trouble: Option<(Trouble, &'static [Side], usize)> = match run % 7 {
            2 => Some((Trouble::Status(500), &[Side::Candidate], 1)),
            5 => Some((Trouble::Status(500), &[Side::Baseline], 1)),
            _ => None,
        };
        let api = directory(false, trouble, true);
        let report = compare(&api, &config("", false), &scenarios).await;
        assert_eq!(report.outcome("me"), "changed", "run {run}\n{}", report.summary());
        assert!(report.problems().is_empty(), "run {run}: {:?}", report.problems());
        seen.insert(format!("{:?} exit {}", outcomes(&report), report.report.policy.exit_code));
    }
    assert_eq!(seen.len(), 1, "{seen:#?}");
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

// ───────────────────────────── what confirms, and what merely holds the same number ─────────────────────────────

/// Two users by their email: 1 and 2 in the baseline, 5 and 6 in the candidate, each served one
/// by one by the environment that holds it. Beside them, in both environments alike: another
/// table whose address ends in the same word, numbered 1 and 2, and a team whose rows of
/// membership sit under a member named `users`, numbered 1 and 2. With `fault`, the candidate's
/// list (and nothing else) shows the first user under the baseline's number. With `unlisted`,
/// the candidate also holds users it does not list, and serves one of them under that number.
fn roster(fault: bool, unlisted: bool) -> Api {
    Api::new(move |call| {
        let b = call.side == Side::Baseline;
        let (ada, bob) = if b { (1, 2) } else { (5, 6) };
        let user = |id: u64, email: &str| json!({"id": id, "email": email, "team_id": 1});
        let segments: Vec<&str> = call.path.split('/').filter(|s| !s.is_empty()).collect();
        match segments.as_slice() {
            ["users"] => ok(json!([
                user(if fault && !b { 1 } else { ada }, "ada@example.test"),
                user(bob, "bob@example.test"),
            ])),
            ["users", id] => match id.parse::<u64>() {
                Ok(id) if id == ada => ok(user(ada, "ada@example.test")),
                Ok(id) if id == bob => ok(user(bob, "bob@example.test")),
                Ok(id @ (1 | 2)) if unlisted && !b => ok(user(id, if id == 1 { "zed@example.test" } else { "yan@example.test" })),
                _ => missing(),
            },
            ["admin", "users"] => ok(json!([{"id": 1, "login": "root"}, {"id": 2, "login": "ops"}])),
            ["teams"] => ok(json!([{"id": 9, "name": "core", "users": [{"id": 1, "access": "rw"}, {"id": 2, "access": "r"}]}])),
            _ => missing(),
        }
    })
}

// F08
/// A resource the key finds under the same identifier in both lists is confirmed by reading it
/// under that identifier in each environment, and by nothing that merely holds the same number:
/// not another table numbered alike, not rows under a member that shares the word, not an item
/// the candidate serves under that number which is somebody else. In each of those runs the
/// candidate's list shows a user under an identifier the candidate does not keep to, where the
/// baseline's does: a change where it is listed, on record, on every run.
#[tokio::test]
async fn an_identifier_both_list_is_confirmed_by_its_own_item_and_not_by_another_place_that_holds_the_number() {
    let shapes: [(&str, &[&str], bool); 4] = [
        (
            "another table at an address that ends in the same word",
            &["/users", "/users/2", "/admin/users"],
            false,
        ),
        ("rows under a member named for the kind", &["/users", "/users/2", "/teams"], false),
        (
            "the item itself, where the candidate serves someone else",
            &["/users", "/users/1"],
            true,
        ),
        ("nothing else in the run", &["/users", "/users/2"], false),
    ];
    for (shape, paths, unlisted) in shapes {
        let mut seen = std::collections::BTreeSet::new();
        // One pair is left once the first user is listed alike: see `checked`.
        for (concurrency, check) in [(1, false), (8, false), (1, checked(1)), (8, checked(1))] {
            let mut config = config(USERS_KEY, check);
            config.execution.concurrency = concurrency;
            let run = compare(&roster(true, unlisted), &config, &reads(paths)).await;
            assert_eq!(run.outcome("/users"), "changed", "{shape}\n{}", run.summary());
            assert_eq!(run.changes("/users"), ["$[0].id"], "{shape}\n{}", run.summary());
            assert!(run.conflicts() >= 1, "{shape}: on record\n{}", run.summary());
            assert_ne!(run.report.policy.exit_code, 0, "{shape}");
            let mut all = outcomes(&run);
            all.sort();
            seen.insert(format!("{all:?}"));
        }
        assert_eq!(seen.len(), 1, "{shape}: {seen:#?}");

        // The same run between honest copies says nothing of the kind, and nothing in it is a
        // change: the other table and the rows of membership hold the same numbers in both.
        let clean = compare(&roster(false, unlisted), &config(USERS_KEY, false), &reads(paths)).await;
        assert_eq!(clean.report.summary.changed, 0, "{shape}\n{}", clean.summary());
        assert_eq!(clean.conflicts(), 0, "{shape}\n{}", clean.summary());
        assert_eq!(clean.outcome("/users"), "unchanged", "{shape}\n{}", clean.summary());
        assert!(
            clean.mappings().iter().all(|m| m["standing"] == "confirmed"),
            "{shape}: {:?}",
            clean.mappings()
        );
    }
}

// ───────────────────────────── a word is not evidence of what a place holds ─────────────────────────────

/// Three users under the same three numbers in both environments, held by different people:
/// ada, bob and cy are 1, 2, 3 in the baseline and 3, 1, 2 in the candidate. The application
/// repeats what it is asked with: a card and a share answer with what was sent, a report and a
/// search answer with the number they were asked for. `/cards` lists two cards, each with the
/// user it is assigned to, by that environment's number.
fn echoing() -> Api {
    Api::new(|call| {
        let b = call.side == Side::Baseline;
        let (ada, bob, cy) = if b { (1, 2, 3) } else { (3, 1, 2) };
        let mut users = vec![
            json!({"id": ada, "email": "ada@example.test"}),
            json!({"id": bob, "email": "bob@example.test"}),
            json!({"id": cy, "email": "cy@example.test"}),
        ];
        users.sort_by_key(|user| user["id"].as_u64());
        let sent = || serde_json::from_str::<Value>(&call.body).unwrap_or(Value::Null);
        let with_id = |mut body: Value| {
            body["id"] = json!(50);
            body
        };
        let asked_for = |name: &str| {
            call.target
                .split(['?', '&'])
                .find_map(|pair| pair.strip_prefix(&format!("{name}=")))
                .and_then(|value| value.parse::<u64>().ok())
        };
        let segments: Vec<&str> = call.path.split('/').filter(|s| !s.is_empty()).collect();
        match (call.method.as_str(), segments.as_slice()) {
            ("GET", ["users"]) => ok(Value::Array(users)),
            ("GET", ["users", id]) => users.iter().find(|u| is_id(&u["id"], id)).map_or_else(missing, |u| ok(u.clone())),
            ("GET", ["cards"]) => ok(json!([
                {"id": 10, "title": "Write", "assignee_id": ada},
                {"id": 11, "title": "Review", "assignee_id": bob},
            ])),
            ("POST", ["cards"]) | ("POST", ["shares"]) => Answer::Json(201, with_id(sent())),
            ("POST", ["cards", "search"]) => ok(json!({"query": sent(), "total": 0})),
            ("GET", ["reports", "by-user", id]) => match id.parse::<u64>() {
                Ok(id @ 1..=3) => ok(json!({"user_id": id, "open": 0})),
                _ => missing(),
            },
            ("GET", ["search"]) => ok(json!({"user_id": asked_for("author"), "hits": []})),
            _ => missing(),
        }
    })
}

// F08, F05, F66
/// Between honest copies, an answer that holds the number it was asked with is not a change of
/// the candidate. Where the request names the user in a place an answer would be read in the
/// same way (the identifier of an object under a member named for the kind, a member declared
/// to refer to users), each environment is sent its own. Where nothing says what the number in
/// the request names, it reaches both as written, the answers hold it, and that is neither a
/// match nor a change: the two requests were not about the same user.
#[tokio::test]
async fn an_answer_that_holds_what_the_request_carried_is_not_a_change_of_the_candidate() {
    let written = "requests:\n  - { name: users, path: /users }\n  - { name: user 1, path: /users/1 }\n  - { name: card for a user, method: POST, path: /cards, body: { title: New, user: { id: 1 } } }\n  - { name: share with users, method: POST, path: /shares, body: { note: x, users: [{ id: 1 }, { id: 2 }] } }\n  - { name: report by user, path: /reports/by-user/1 }\n  - { name: search by author, path: /search, query: { author: 1 } }\n  - { name: search in the address, path: \"/search?author=1\" }\n";
    let comparison = "comparison: { arrays: unordered }\n";
    let api = echoing();
    let run = compare(&api, &config(&format!("{USERS_KEY}{comparison}"), false), &requests(written)).await;
    assert_eq!(run.report.summary.changed, 0, "two honest copies\n{}", run.summary());
    assert_ne!(run.report.policy.exit_code, 1, "{}", run.summary());
    let body = |name: &str| -> Value {
        let path = if name.starts_with("card") { "/cards" } else { "/shares" };
        let call = api
            .calls(Side::Candidate)
            .into_iter()
            .find(|call| call.method == "POST" && call.path == path)
            .unwrap();
        serde_json::from_str(&call.body).unwrap()
    };
    // The candidate is asked about its own ada and bob, and answers so.
    assert_eq!(body("card for a user"), json!({"title": "New", "user": {"id": 3}}));
    assert_eq!(body("share with users"), json!({"note": "x", "users": [{"id": 3}, {"id": 1}]}));
    for name in ["card for a user", "share with users"] {
        assert_eq!(run.outcome(name), "unchanged", "{name}\n{}", run.summary());
        assert_eq!(run.equivalence(name), "verified", "{name}");
    }
    // Nothing says what `by-user/1` or `author=1` names. Both environments were asked with 1
    // and both answer 1, which is a different user in each.
    for name in ["report by user", "search by author", "search in the address"] {
        assert_eq!(run.outcome(name), "inconclusive:identity_unresolved", "{name}\n{}", run.summary());
        assert!(run.changes(name).is_empty(), "{name}\n{}", run.summary());
        assert_eq!(run.unsettled(name), ["$.user_id"], "{name}\n{}", run.summary());
        assert!(
            run.messages(name).contains("were not about the same resource"),
            "{name}: {}",
            run.messages(name)
        );
    }
    assert_eq!(run.conflicts(), 0, "{}", run.summary());
    assert!(run.mappings().iter().all(|m| m["standing"] == "confirmed"), "{:?}", run.mappings());

    // A member declared to refer to users is such a place in a request as in an answer: what
    // is sent to the list of cards is a card. What is sent to a word under it is not one.
    let declared = format!("{USERS_KEY}    - {{ name: cards, request: GET /cards, key: [title], references: {{ assignee_id: users }} }}\n");
    let written = "requests:\n  - { name: users, path: /users }\n  - { name: user 1, path: /users/1 }\n  - { name: cards, path: /cards }\n  - { name: card assigned, method: POST, path: /cards, body: { title: New, assignee_id: 1 } }\n  - { name: search for cards, method: POST, path: /cards/search, body: { assignee_id: 1 } }\n";
    let api = echoing();
    let run = compare(&api, &config(&format!("{declared}{comparison}"), false), &requests(written)).await;
    assert_eq!(run.report.summary.changed, 0, "{}", run.summary());
    let sent: Vec<(String, Value)> = api
        .calls(Side::Candidate)
        .into_iter()
        .filter(|call| call.method == "POST")
        .map(|call| (call.path.clone(), serde_json::from_str(&call.body).unwrap()))
        .collect();
    assert!(
        sent.contains(&("/cards".to_string(), json!({"title": "New", "assignee_id": 3}))),
        "{sent:?}"
    );
    assert!(sent.contains(&("/cards/search".to_string(), json!({"assignee_id": 1}))), "{sent:?}");
    for name in ["cards", "card assigned", "search for cards"] {
        assert_eq!(run.outcome(name), "unchanged", "{name}\n{}", run.summary());
    }
}

// F08
/// That a request carries a number does not excuse an answer that names the wrong resource by
/// it. A page of tasks is asked for as `page=1`; the tasks name their users, each environment
/// by its own numbers, and the candidate's first task names the number the baseline has for
/// that user. The answer itself shows `user_id` to hold each environment's own identifiers,
/// so it is not repeating the request: a change where it stands, as without the parameter.
#[tokio::test]
async fn a_number_the_request_happens_to_carry_does_not_excuse_a_wrong_reference() {
    fn api(slip: bool) -> Api {
        Api::new(move |call| {
            let b = call.side == Side::Baseline;
            let number = |n: u64| if b { n } else { n + 1 };
            let users: Vec<Value> = (1..=3u64)
                .map(|n| json!({"id": number(n), "email": format!("user{n}@example.test")}))
                .collect();
            let segments: Vec<&str> = call.path.split('/').filter(|s| !s.is_empty()).collect();
            match segments.as_slice() {
                ["users"] => ok(Value::Array(users)),
                ["users", id] => users.iter().find(|u| is_id(&u["id"], id)).map_or_else(missing, |u| ok(u.clone())),
                ["tasks"] => ok(Value::Array(
                    (1..=3u64)
                        .map(
                            |n| json!({"id": n, "title": format!("task {n}"), "user_id": if slip && !b && n == 1 { 1 } else { number(n) }}),
                        )
                        .collect(),
                )),
                _ => missing(),
            }
        })
    }
    let written = "requests:\n  - { name: users, path: /users }\n  - { name: user 1, path: /users/1 }\n  - { name: tasks, path: /tasks }\n  - { name: first page, path: /tasks, query: { page: 1 } }\n";
    let config = config(USERS_KEY, false);
    let clean = compare(&api(false), &config, &requests(written)).await;
    assert_eq!(clean.report.summary.changed, 0, "{}", clean.summary());
    assert_eq!(clean.report.summary.inconclusive, 0, "{}", clean.summary());
    let run = compare(&api(true), &config, &requests(written)).await;
    for name in ["tasks", "first page"] {
        assert_eq!(run.outcome(name), "changed", "{name}\n{}", run.summary());
        assert_eq!(run.changes(name), ["$[0].user_id"], "{name}\n{}", run.summary());
    }
}

/// Accounts of the customers, keyed by their name: 1 and 2 in the baseline, 2 and 3 in the
/// candidate. Orders refer to them by an object under `account`. Ledgers are another table,
/// at an address that ends in the same word, numbered 1 and 2 in both environments, and
/// invoices refer to those under a member that is called `account` as well. With `slip`, the
/// candidate's first order names the number the baseline has for that account.
fn accounts(slip: bool) -> Api {
    Api::new(move |call| {
        let b = call.side == Side::Baseline;
        let crm = if b { [1, 2] } else { [2, 3] };
        let customers = json!([{"id": crm[0], "name": "Acme"}, {"id": crm[1], "name": "Globex"}]);
        let ledgers = json!([{"id": 1, "name": "Invoice ledger", "balance": 10}, {"id": 2, "name": "Refund ledger", "balance": 0}]);
        let one = |list: &Value, id: &str| {
            list.as_array()
                .unwrap()
                .iter()
                .find(|row| is_id(&row["id"], id))
                .map_or_else(missing, |row| ok(row.clone()))
        };
        let segments: Vec<&str> = call.path.split('/').filter(|s| !s.is_empty()).collect();
        match segments.as_slice() {
            ["crm", "accounts"] => ok(customers),
            ["crm", "accounts", id] => one(&customers, id),
            ["billing", "accounts"] => ok(ledgers),
            ["billing", "accounts", id] => one(&ledgers, id),
            ["invoices"] => ok(json!([
                {"id": 1, "total": 5, "account": {"id": 1, "iban": "DE00"}},
                {"id": 2, "total": 7, "account": {"id": 2, "iban": "DE01"}},
            ])),
            ["orders"] => ok(json!([
                {"id": 1, "total": 9, "account": {"id": if slip && !b { 1 } else { crm[0] }}},
                {"id": 2, "total": 3, "account": {"id": crm[1]}},
            ])),
            _ => missing(),
        }
    })
}

const ACCOUNTS_KEY: &str = "identity:\n  resources:\n    - { name: accounts, request: GET /crm/accounts, key: [name] }\n";

// F05, F08
/// A word is a reason to look, and not evidence of what a place holds. Beside a keyed list of
/// accounts, another table at an address that ends in `accounts`, and objects under a member
/// called `account` that are rows of that other table, hold the same numbers in both
/// environments. Between honest copies none of that is a change, no request for one of those
/// rows is sent to another row, and nothing is called equal on the word either: it is said
/// what would settle it, and declaring it settles it. Where the run shows a member to hold
/// accounts, a number that names the wrong one is still a change.
#[tokio::test]
async fn a_place_that_only_shares_a_word_with_a_keyed_resource_is_not_thereby_that_resource() {
    let paths = [
        "/crm/accounts",
        "/crm/accounts/1",
        "/billing/accounts",
        "/billing/accounts/1",
        "/invoices",
        "/orders",
    ];
    let api = accounts(false);
    let run = compare(&api, &config(ACCOUNTS_KEY, false), &reads(&paths)).await;
    assert_eq!(run.report.summary.changed, 0, "two honest copies\n{}", run.summary());
    assert_eq!(run.conflicts(), 0, "{}", run.summary());
    for path in ["/crm/accounts", "/crm/accounts/1", "/orders"] {
        assert_eq!(run.outcome(path), "unchanged", "{path}\n{}", run.summary());
    }
    assert_eq!(run.equivalence("/crm/accounts/1"), "verified");
    assert!(run.differences("/orders").is_empty(), "{}", run.summary());
    // The ledger is asked for as it is written, in both environments.
    assert!(
        !api.received(Side::Candidate).contains(&"GET /billing/accounts/2".to_string()),
        "{:?}",
        api.received(Side::Candidate)
    );
    for (path, unsettled, says) in [
        ("/billing/accounts", vec!["$[0].id", "$[1].id"], "Declare the list at that address"),
        ("/billing/accounts/1", vec!["$.id"], "Declare the list at that address"),
        ("/invoices", vec!["$[0].account.id", "$[1].account.id"], "`references`"),
    ] {
        assert_eq!(run.outcome(path), "inconclusive:identity_unresolved", "{path}\n{}", run.summary());
        assert!(run.changes(path).is_empty(), "{path}\n{}", run.summary());
        assert_eq!(run.unsettled(path), unsettled, "{path}\n{}", run.summary());
        assert!(run.messages(path).contains(says), "{path}: {}", run.messages(path));
    }

    // The orders show the two identifiers of a pair under `account`: that member holds
    // accounts. An order whose account is the number the baseline has, which is another
    // account in the candidate, is a change where it stands.
    let run = compare(&accounts(true), &config(ACCOUNTS_KEY, false), &reads(&paths)).await;
    assert_eq!(run.outcome("/orders"), "changed", "{}", run.summary());
    assert_eq!(run.changes("/orders"), ["$[0].account.id"], "{}", run.summary());
    assert!(
        run.messages("/orders").contains("refers to a different resource"),
        "{}",
        run.messages("/orders")
    );

    // Declared, the ledgers are a kind of their own, whatever their address ends in, and the
    // member of an invoice holds what it is declared to hold. Nothing is left unsettled, and
    // the two declarations do not contest each other's pairs.
    let declared = format!(
        "{ACCOUNTS_KEY}    - {{ name: ledgers, request: GET /billing/accounts, key: [name] }}\n    - {{ name: invoices, request: GET /invoices, key: [id], references: {{ account: ledgers }} }}\n"
    );
    let api = accounts(false);
    let run = compare(&api, &config(&declared, false), &reads(&paths)).await;
    assert_eq!(run.conflicts(), 0, "{}", run.summary());
    for path in paths {
        assert_eq!(run.outcome(path), "unchanged", "{path}\n{}", run.summary());
    }
    assert!(api.received(Side::Candidate).contains(&"GET /crm/accounts/2".to_string()));
    assert!(!api.received(Side::Candidate).contains(&"GET /billing/accounts/2".to_string()));
    let mut pairs = run.pairs();
    pairs.sort();
    assert_eq!(pairs, ["1 → 2", "2 → 3"], "{}", run.summary());
}

// F05, F08
/// Users are the same three numbers in both environments, held by different people: ada, bob
/// and cy are 1, 2, 3 in the baseline and 3, 1, 2 in the candidate. A team embeds them under
/// `users`, so the two lists hold the same numbers as written, and only a word says they are
/// users. Read through the pairs the two lists agree, and read as written they do not: they
/// are users, and the list is equal through the pairs like the users' own. A member that
/// differs is then a change in that user. Where the elements say nothing but their numbers,
/// the two lists hold the same users either way, and nothing is reported.
#[tokio::test]
async fn a_list_that_only_a_word_ties_to_a_kind_is_read_the_way_that_makes_the_two_agree() {
    #[derive(Clone, Copy, PartialEq)]
    enum Team {
        Honest,
        /// The candidate shows another name for the first user of the team.
        Renamed,
        /// The elements carry nothing but their identifiers.
        Bare,
    }
    fn api(team: Team) -> Api {
        Api::new(move |call| {
            let b = call.side == Side::Baseline;
            let number = |n: u64| if b { n } else { [3, 1, 2][n as usize - 1] };
            let mut users: Vec<Value> = (1..=3u64)
                .map(|n| json!({"id": number(n), "email": format!("user{n}@example.test"), "name": format!("User {n}")}))
                .collect();
            users.sort_by_key(|user| user["id"].as_u64());
            let segments: Vec<&str> = call.path.split('/').filter(|s| !s.is_empty()).collect();
            match segments.as_slice() {
                ["users"] => ok(Value::Array(users)),
                ["users", id] => users.iter().find(|u| is_id(&u["id"], id)).map_or_else(missing, |u| ok(u.clone())),
                ["teams"] => {
                    let members: Vec<Value> = users
                        .iter()
                        .map(|user| match team {
                            Team::Bare => json!({"id": user["id"]}),
                            Team::Renamed if !b && user["email"] == "user1@example.test" => json!({"id": user["id"], "name": "Somebody"}),
                            _ => json!({"id": user["id"], "name": user["name"]}),
                        })
                        .collect();
                    ok(json!([{"id": 9, "name": "core", "users": members}]))
                }
                _ => missing(),
            }
        })
    }
    let config = config(&format!("{USERS_KEY}comparison: {{ arrays: unordered }}\n"), false);
    let paths = ["/users", "/users/1", "/teams"];

    let run = compare(&api(Team::Honest), &config, &reads(&paths)).await;
    assert_eq!(run.outcome("/teams"), "unchanged", "{}", run.summary());
    assert_eq!(run.equivalence("/teams"), "verified", "{}", run.summary());
    assert!(run.differences("/teams").is_empty(), "{}", run.summary());

    let run = compare(&api(Team::Renamed), &config, &reads(&paths)).await;
    assert_eq!(run.outcome("/teams"), "changed", "{}", run.summary());
    assert_eq!(run.changes("/teams"), ["$[0].users[0].name"], "{}", run.summary());

    let run = compare(&api(Team::Bare), &config, &reads(&paths)).await;
    assert_eq!(run.outcome("/teams"), "unchanged", "{}", run.summary());
    assert!(run.differences("/teams").is_empty(), "{}", run.summary());
}

// ───────────────────────────── a request names a resource wherever it writes its identifier whole ─────────────────────────────

// F05, F66
/// An identifier of a form that cannot recur by accident is its resource wherever it stands in
/// an answer, and so it is in a request: as a whole segment, a whole parameter of the query
/// (written under `query` or into the address) and a whole scalar of the body, whatever the
/// parameter is called. Between honest copies each environment is asked about its own user. A
/// header is looked at only where its name says what it holds.
#[tokio::test]
async fn an_identifier_that_cannot_recur_by_accident_is_resolved_wherever_a_request_writes_it_whole() {
    fn id(side: Side, n: usize) -> String {
        format!(
            "{}-aaaa-4b7a-8e2d-00000000000{n}",
            if side == Side::Baseline { "3f2a9c10" } else { "c7d41e58" }
        )
    }
    let api = Api::new(|call| {
        let users: Vec<Value> = (1..=2)
            .map(|n| json!({"id": id(call.side, n), "email": format!("u{n}@example.test")}))
            .collect();
        let find = |wanted: Option<&str>| users.iter().find(|u| wanted.is_some_and(|w| u["id"] == w));
        let parameter = |name: &str| {
            call.target
                .split(['?', '&'])
                .find_map(|pair| pair.strip_prefix(&format!("{name}=")))
                .map(str::to_string)
        };
        let segments: Vec<&str> = call.path.split('/').filter(|s| !s.is_empty()).collect();
        match (call.method.as_str(), segments.as_slice()) {
            ("GET", ["users"]) => ok(Value::Array(users.clone())),
            ("GET", ["users", wanted]) => find(Some(wanted)).map_or_else(missing, |u| ok(u.clone())),
            ("GET", ["lookup"]) => find(parameter("id").as_deref()).map_or_else(missing, |u| ok(json!({"email": u["email"]}))),
            ("GET", ["documents"]) => find(parameter("owner").or_else(|| parameter("parent")).as_deref()).map_or_else(missing, |u| {
                ok(json!({"owner_email": u["email"], "documents": [{"title": "Plan"}]}))
            }),
            ("POST", ["shares"]) => {
                let sent = serde_json::from_str::<Value>(&call.body).unwrap_or(Value::Null);
                match find(sent["ref"].as_str()) {
                    Some(u) => Answer::Json(201, json!({"shared_with": u["email"]})),
                    None => Answer::Json(422, json!({"error": "unknown user"})),
                }
            }
            _ => missing(),
        }
    });
    let (b1, c1) = (id(Side::Baseline, 1), id(Side::Candidate, 1));
    let written = format!(
        "requests:\n  - {{ name: users, path: /users, headers: {{ X-Trace: {b1} }} }}\n  - {{ name: one user, path: /users/{b1} }}\n  - {{ name: lookup, path: /lookup, query: {{ id: {b1} }} }}\n  - {{ name: lookup in the address, path: \"/lookup?id={b1}\" }}\n  - {{ name: owner, path: /documents, query: {{ owner: {b1} }} }}\n  - {{ name: parent, path: /documents, query: {{ parent: {b1} }} }}\n  - {{ name: share, method: POST, path: /shares, body: {{ ref: {b1} }} }}\n"
    );
    let run = compare(&api, &config(USERS_KEY, false), &requests(&written)).await;
    assert_eq!(run.report.summary.changed, 0, "two honest copies\n{}", run.summary());
    for name in ["one user", "lookup", "lookup in the address", "owner", "parent", "share"] {
        assert_eq!(run.outcome(name), "unchanged", "{name}\n{}", run.summary());
        let request = &run.scenario(name)["steps"][0]["candidate"]["request"];
        assert_eq!(request["resolved"].as_array().map_or(0, Vec::len), 1, "{name}: {request}");
    }
    let candidate = api.calls(Side::Candidate);
    for sent in [
        format!("/lookup?id={c1}"),
        format!("/documents?owner={c1}"),
        format!("/documents?parent={c1}"),
    ] {
        assert!(
            candidate.iter().any(|call| call.target == sent),
            "{sent}: {:?}",
            api.received(Side::Candidate)
        );
    }
    // Twice: the parameter written under `query`, and the one written into the address.
    assert_eq!(
        candidate.iter().filter(|call| call.target == format!("/lookup?id={c1}")).count(),
        2,
        "{:?}",
        api.received(Side::Candidate)
    );
    let share = candidate.iter().find(|call| call.method == "POST").unwrap();
    assert_eq!(serde_json::from_str::<Value>(&share.body).unwrap(), json!({"ref": c1}));
    // The scenario's own requests never took the baseline's identifier to the candidate in a
    // parameter. (The reads made beforehand, to see what exists, go out as written.)
    let last = |path: &str| candidate.iter().rev().find(|call| call.path == path).unwrap().clone();
    assert!(!last("/lookup").target.contains(&b1) && !last("/documents").target.contains(&b1));
    // A header called `X-Trace` says nothing about what it holds.
    assert!(
        last("/users").headers.iter().any(|(name, value)| name == "x-trace" && *value == b1),
        "{:?}",
        last("/users").headers
    );
}

// ───────────────────────────── a write goes only through a pair that stands ─────────────────────────────

/// Two users by their email, 17 and 18 in the baseline, 23 and 24 in the candidate. `items`
/// says each environment serves its own users one by one. With `wrong`, the candidate's list
/// shows the first user under 99, an identifier under which it serves somebody else. Every
/// request that writes is accepted.
fn staff(items: bool, wrong: bool) -> Api {
    Api::new(move |call| {
        let b = call.side == Side::Baseline;
        let (ada, bob) = if b { (17, 18) } else { (23, 24) };
        let user = |id: u64, email: &str| json!({"id": id, "email": email});
        let segments: Vec<&str> = call.path.split('/').filter(|s| !s.is_empty()).collect();
        match (call.method.as_str(), segments.as_slice()) {
            ("GET", ["users"]) => ok(json!([
                user(if wrong && !b { 99 } else { ada }, "ada@example.test"),
                user(bob, "bob@example.test"),
            ])),
            ("GET", ["users", id]) if items => match id.parse::<u64>() {
                Ok(id) if id == ada => ok(user(ada, "ada@example.test")),
                Ok(id) if id == bob => ok(user(bob, "bob@example.test")),
                Ok(99) if wrong && !b => ok(user(99, "zed@example.test")),
                _ => missing(),
            },
            ("GET", _) => missing(),
            _ => ok(json!({"ok": true})),
        }
    })
}

// F05, F08
/// A request that changes something is sent to the candidate's resource of a pair only when the
/// pair stands: stated, or made by a key and confirmed by something else in the run. Through a
/// pair that rests on the two lists alone, or that the candidate itself contradicts, nothing is
/// written to either environment, and the scenario is not called unchanged. That an address
/// for one user exists is shown by the write itself, and what is sent there to confirm the pair
/// is a read.
#[tokio::test]
async fn a_request_that_writes_is_sent_only_through_a_pair_that_stands() {
    let written = "requests:\n  - { name: users, path: /users }\n  - { name: remove a user, method: DELETE, path: /users/17 }\n  - { name: add a member, method: POST, path: /teams/5/members, body: { user_id: 17, role: dev } }\n";
    let writes = |api: &Api, side: Side| -> Vec<String> {
        api.calls(side)
            .into_iter()
            .filter(|call| call.method != "GET")
            .map(|call| format!("{} {} {}", call.method, call.target, call.body))
            .collect()
    };

    // Nothing confirms the pairs: no user is served one by one, and nothing else refers to one.
    let api = staff(false, false);
    let run = compare(&api, &config(USERS_KEY, false), &requests(written)).await;
    assert!(
        run.mappings().iter().all(|m| m["standing"] == "unconfirmed"),
        "{:?}",
        run.mappings()
    );
    for side in [Side::Baseline, Side::Candidate] {
        assert!(writes(&api, side).is_empty(), "{side:?}: {:?}", writes(&api, side));
    }
    for name in ["remove a user", "add a member"] {
        assert_eq!(run.outcome(name), "inconclusive:identity_unresolved", "{name}\n{}", run.summary());
        let reason = run.scenario(name)["reason"].as_str().unwrap().to_string();
        assert!(reason.contains("nothing else in this run confirms"), "{name}: {reason}");
    }

    // The candidate contradicts the pair: it lists the user under an identifier it serves as
    // somebody else. The list is a change, and nothing is written to that somebody.
    let api = staff(true, true);
    let run = compare(&api, &config(USERS_KEY, false), &requests(written)).await;
    assert_eq!(run.outcome("users"), "changed", "{}", run.summary());
    for side in [Side::Baseline, Side::Candidate] {
        assert!(writes(&api, side).is_empty(), "{side:?}: {:?}", writes(&api, side));
    }
    for name in ["remove a user", "add a member"] {
        assert_eq!(run.outcome(name), "inconclusive:identity_unresolved", "{name}\n{}", run.summary());
        let reason = run.scenario(name)["reason"].as_str().unwrap().to_string();
        assert!(reason.contains("contradicts"), "{name}: {reason}");
    }

    // Each environment serves what it lists: the pairs are confirmed by reading the two users
    // at the address the write itself names, and the candidate's own user is written to.
    let api = staff(true, false);
    let run = compare(&api, &config(USERS_KEY, false), &requests(written)).await;
    assert!(run.mappings().iter().all(|m| m["standing"] == "confirmed"), "{:?}", run.mappings());
    let sent: Vec<(String, Value)> = api
        .calls(Side::Candidate)
        .into_iter()
        .filter(|call| call.method != "GET")
        .map(|call| {
            (
                format!("{} {}", call.method, call.target),
                serde_json::from_str(&call.body).unwrap_or(Value::Null),
            )
        })
        .collect();
    assert_eq!(
        sent,
        [
            ("DELETE /users/23".to_string(), Value::Null),
            ("POST /teams/5/members".to_string(), json!({"user_id": 23, "role": "dev"})),
        ],
        "{}",
        run.summary()
    );
    assert!(api.received(Side::Candidate).contains(&"GET /users/23".to_string()));
    for name in ["remove a user", "add a member"] {
        assert_eq!(run.outcome(name), "unchanged", "{name}\n{}", run.summary());
    }
}

// ───────────────────────────── an environment that contradicts itself ─────────────────────────────

// F08
/// The candidate's list shows two keyed users under one identifier, where the baseline lists
/// them under two. The candidate contradicts itself and the baseline does not: a change where
/// the list is answered, on record, in environments that share their identifiers and in ones
/// that do not. Nothing is known about which of the two the identifier names, so what else
/// names either of them is unsettled and no request is sent for one; every other resource is
/// compared as before.
#[tokio::test]
async fn two_resources_listed_under_one_identifier_are_a_change_where_they_are_listed() {
    fn api(own: bool, fault: bool) -> Api {
        Api::new(move |call| {
            let b = call.side == Side::Baseline;
            let number = |n: u64| if own && !b { n + 10 } else { n };
            let user = |n: u64, listed: bool| {
                // The second user is listed under the first one's identifier.
                let id = if fault && !b && listed && n == 2 { number(1) } else { number(n) };
                json!({"id": id, "email": format!("user{n}@example.test")})
            };
            let segments: Vec<&str> = call.path.split('/').filter(|s| !s.is_empty()).collect();
            match segments.as_slice() {
                ["users"] => ok(Value::Array((1..=3).map(|n| user(n, true)).collect())),
                ["users", id] => (1..=3)
                    .find(|n| *id == number(*n).to_string())
                    .map_or_else(missing, |n| ok(user(n, false))),
                ["tasks"] => ok(Value::Array(
                    (1..=3)
                        .map(|n| json!({"id": n, "title": format!("task {n}"), "user_id": number(n)}))
                        .collect(),
                )),
                _ => missing(),
            }
        })
    }
    let paths = ["/users", "/users/2", "/users/3", "/tasks"];
    for own in [false, true] {
        let config = config(USERS_KEY, false);
        let clean = compare(&api(own, false), &config, &reads(&paths)).await;
        for path in paths {
            assert_eq!(clean.outcome(path), "unchanged", "own {own} {path}\n{}", clean.summary());
        }
        let mut seen = std::collections::BTreeSet::new();
        for _ in 0..5 {
            let run = compare(&api(own, true), &config, &reads(&paths)).await;
            assert_eq!(run.outcome("/users"), "changed", "own {own}\n{}", run.summary());
            assert!(
                run.changes("/users").contains(&"$[1].id".to_string()),
                "own {own}: {:?}\n{}",
                run.changes("/users"),
                run.summary()
            );
            assert!(
                run.messages("/users").contains("2 resources under the identifier"),
                "{}",
                run.messages("/users")
            );
            assert!(run.conflicts() >= 1, "own {own}: on record\n{}", run.summary());
            assert_eq!(run.report.policy.exit_code, 1, "own {own}\n{}", run.summary());
            // The third user is none of this.
            assert_eq!(run.outcome("/users/3"), "unchanged", "own {own}\n{}", run.summary());
            // No request is sent for a user the identifier may or may not name, and what
            // refers to one is not called a change.
            assert_eq!(
                run.outcome("/users/2"),
                "inconclusive:identity_unresolved",
                "own {own}\n{}",
                run.summary()
            );
            assert_ne!(run.outcome("/tasks"), "changed", "own {own}\n{}", run.summary());
            assert!(!run.changes("/tasks").contains(&"$[2].user_id".to_string()), "own {own}");
            seen.insert(format!("{:?}", outcomes(&run)));
        }
        assert_eq!(seen.len(), 1, "own {own}: {seen:#?}");
    }

    // The same where the list is wrapped, its identifiers are of a generated form, and the two
    // resources are all it holds, so that nothing in it is paired at all.
    let teams = |fault: bool| {
        Api::new(move |call| {
            let b = call.side == Side::Baseline;
            let id = |n: usize| format!("{}-bbbb-4b7a-8e2d-00000000000{n}", if b { "3f2a9c10" } else { "c7d41e58" });
            match call.path.as_str() {
                "/teams" => ok(json!({"total": 2, "data": [
                    {"id": id(1), "slug": "core"},
                    {"id": id(if fault && !b { 1 } else { 2 }), "slug": "guests"},
                ]})),
                _ => missing(),
            }
        })
    };
    let keyed = "identity:\n  resources:\n    - { name: teams, request: GET /teams, key: [slug] }\n";
    let run = compare(&teams(true), &config(keyed, false), &reads(&["/teams"])).await;
    assert_eq!(run.outcome("/teams"), "changed", "{}", run.summary());
    assert_eq!(run.changes("/teams"), ["$.data[0].id", "$.data[1].id"], "{}", run.summary());
    assert_eq!(run.conflicts(), 1, "{}", run.summary());
    let clean = compare(&teams(false), &config(keyed, false), &reads(&["/teams"])).await;
    assert_eq!(clean.report.summary.changed, 0, "{}", clean.summary());
    assert_eq!(clean.conflicts(), 0, "{}", clean.summary());
}

// F08
/// Where a person said the two environments hold the same data under the same identifiers, a
/// keyed resource whose identifier differs is a difference, and not a pair waiting to be
/// confirmed: with the key declared as without it.
#[tokio::test]
async fn where_identifiers_are_said_to_be_shared_a_keyed_identifier_that_differs_is_a_change() {
    for items in [false, true] {
        let people = People {
            own: 0,
            shared: 3,
            wrong: Wrong::Fresh,
            at: 1,
            items,
        };
        let stated = "identity:\n  environments: shared\n";
        let keyed = "identity:\n  environments: shared\n  resources:\n    - { name: users, request: GET /users, key: [email] }\n";
        for (way, extra) in [("no key", stated), ("a key", keyed)] {
            let run = compare(&people.api(), &config(extra, true), &people.scenarios(false)).await;
            assert_eq!(run.outcome("/users"), "changed", "{way}, items {items}\n{}", run.summary());
            assert_eq!(run.changes("/users"), ["$[1].id"], "{way}, items {items}\n{}", run.summary());
            assert_eq!(run.report.policy.exit_code, 1, "{way}, items {items}");
        }
        // And between honest copies nothing is asked for that the scenarios do not ask for.
        let honest = People {
            wrong: Wrong::Nothing,
            ..people
        };
        let api = honest.api();
        let run = compare(&api, &config(keyed, true), &honest.scenarios(false)).await;
        assert_eq!(run.outcome("/users"), "unchanged", "items {items}\n{}", run.summary());
        let asked = api
            .received(Side::Candidate)
            .iter()
            .filter(|sent| sent.starts_with("GET /users/"))
            .count();
        assert_eq!(asked, if items { 2 } else { 0 }, "{:?}", api.received(Side::Candidate));
    }
}
