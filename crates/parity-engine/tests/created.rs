//! Identifiers created by equivalent requests of the same scenario, one in each environment.
//!
//! Decision D1 makes exactly this automatic, and nothing wider: the identifier a request
//! created is the same thing on both sides *when a later request of the scenario confirms it*,
//! and only where that resource's identifier is expected. These tests run generated scenarios
//! in the default configuration against a small application, scripted per environment, and
//! pin what a created identifier may and may not settle. The finding each test was written
//! for is named above it.

use parity_engine::config::Config;
use parity_engine::report::Report;
use parity_engine::runner::{run, RunOptions};
use parity_engine::scenario::{parse_requests, parse_workflows, Scenario};
use parity_engine::sources::openapi;
use parity_engine::transport::{PreparedRequest, RawResponse, Side, Transport, TransportError};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

// ───────────────────────────── the application ─────────────────────────────

/// What one environment is like.
#[derive(Clone, Copy)]
struct Shape {
    /// The first identifier its sequences issue: each kind of resource has its own.
    first: i64,
    /// Where its customers are numbered from, when not from `first`.
    customers: Option<i64>,
    /// Identifiers are strings (`thing_00000100`) instead of numbers.
    text: bool,
    /// A thing also carries a sentence that mentions its identifier.
    note: bool,
    /// A regression this environment carries.
    bug: Bug,
}

#[derive(Clone, Copy, PartialEq)]
enum Bug {
    None,
    /// Creating a thing answers its identifier as a string.
    IdAsString,
    /// Creating a thing stores a size one larger than asked for.
    SizeOffByOne,
    /// Updating a thing answers with the identifier of another row.
    PutAnswersAnotherRow,
    /// Signing in answers another user's identifier.
    SessionIsAnotherUser,
    /// The settings belong to another row.
    SettingsAreAnotherRow,
    /// A flag is stored under its key in capitals.
    FlagKeyInCapitals,
    /// An order is attached to the customer created before the one asked for.
    OrderOfAnotherCustomer,
}

const SAME: Shape = Shape {
    first: 100,
    customers: None,
    text: false,
    note: false,
    bug: Bug::None,
};

impl Shape {
    fn first(self, first: i64) -> Self {
        Shape { first, ..self }
    }
    fn customers(self, from: i64) -> Self {
        Shape {
            customers: Some(from),
            ..self
        }
    }
    fn text(self) -> Self {
        Shape { text: true, ..self }
    }
    fn note(self) -> Self {
        Shape { note: true, ..self }
    }
    fn bug(self, bug: Bug) -> Self {
        Shape { bug, ..self }
    }
}

#[derive(Default)]
struct State {
    issued: BTreeMap<String, i64>,
    things: BTreeMap<String, Value>,
    customers: BTreeMap<String, Value>,
    orders: BTreeMap<String, Value>,
    flags: BTreeMap<String, Value>,
}

/// A fault the evaluation rig plants in the candidate's answers: a route, and what to do to
/// every successful JSON answer on it.
type Fault = (&'static str, fn(&mut Value));

struct App {
    shapes: [Shape; 2],
    states: [Mutex<State>; 2],
    fault: Option<Fault>,
    log: Mutex<Vec<(Side, String)>>,
}

fn text_of(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

impl App {
    fn new(baseline: Shape, candidate: Shape) -> Arc<Self> {
        Arc::new(App {
            shapes: [baseline, candidate],
            states: [Mutex::new(State::default()), Mutex::new(State::default())],
            fault: None,
            log: Mutex::new(Vec::new()),
        })
    }

    fn faulted(baseline: Shape, candidate: Shape, fault: Fault) -> Arc<Self> {
        Arc::new(App {
            shapes: [baseline, candidate],
            states: [Mutex::new(State::default()), Mutex::new(State::default())],
            fault: Some(fault),
            log: Mutex::new(Vec::new()),
        })
    }

    fn sent(&self, side: Side) -> Vec<String> {
        self.log
            .lock()
            .unwrap()
            .iter()
            .filter(|(s, _)| *s == side)
            .map(|(_, line)| line.clone())
            .collect()
    }

    fn answer(&self, side: Side, method: &str, path: &str, body: Option<&Value>) -> (u16, Value) {
        let shape = self.shapes[if side == Side::Baseline { 0 } else { 1 }];
        let mut state = self.states[if side == Side::Baseline { 0 } else { 1 }].lock().unwrap();
        let issue = |state: &mut State, kind: &str| -> Value {
            let issued = state.issued.entry(kind.to_string()).or_default();
            let first = if kind == "customer" {
                shape.customers.unwrap_or(shape.first)
            } else {
                shape.first
            };
            let n = first + *issued;
            *issued += 1;
            if shape.text {
                json!(format!("{kind}_{n:08}"))
            } else {
                json!(n)
            }
        };
        let text = |name: &str| body.and_then(|b| b.get(name)).and_then(Value::as_str).filter(|s| !s.is_empty());
        let missing = |what: &str| (422, json!({"error": format!("{what} is required")}));
        let none = (404, json!({"error": "not found"}));
        let segments: Vec<&str> = path.trim_matches('/').split('/').collect();
        match (method, segments.as_slice()) {
            ("GET", ["things"]) => (200, Value::Array(state.things.values().cloned().collect())),
            ("POST", ["things"]) => {
                let Some(name) = text("name") else { return missing("name") };
                let size = body.and_then(|b| b.get("size")).and_then(Value::as_i64).unwrap_or(0);
                let id = issue(&mut state, "thing");
                let mut stored = json!({
                    "id": id,
                    "name": name,
                    "size": if shape.bug == Bug::SizeOffByOne { size + 1 } else { size },
                    "owner_id": if shape.text { json!("user_00000007") } else { json!(7) },
                    "self": format!("/things/{}", text_of(&id)),
                });
                if shape.note {
                    stored["note"] = json!(format!("thing {} was stored", text_of(&id)));
                }
                state.things.insert(text_of(&id), stored.clone());
                let mut answered = stored;
                if shape.bug == Bug::IdAsString {
                    answered["id"] = json!(text_of(&id));
                }
                (201, answered)
            }
            (_, ["things", id]) => {
                let Some(thing) = state.things.get(*id).cloned() else { return none };
                match method {
                    "GET" => (200, thing),
                    "PUT" => {
                        let Some(name) = text("name") else { return missing("name") };
                        let mut updated = thing;
                        updated["name"] = json!(name);
                        state.things.insert(id.to_string(), updated.clone());
                        if shape.bug == Bug::PutAnswersAnotherRow {
                            updated["id"] = json!(1);
                        }
                        (200, updated)
                    }
                    "DELETE" => {
                        state.things.remove(*id);
                        (204, Value::Null)
                    }
                    _ => none,
                }
            }
            ("POST", ["events"]) => {
                let Some(kind) = text("kind") else { return missing("kind") };
                let id = issue(&mut state, "event");
                (
                    201,
                    json!({"id": id, "kind": kind, "accepted": true, "source_id": if shape.text { json!("src_00000003") } else { json!(3) }}),
                )
            }
            ("POST", ["session"]) => {
                let Some(user) = text("user") else { return missing("user") };
                (
                    200,
                    json!({"id": if shape.bug == Bug::SessionIsAnotherUser { 8 } else { 7 }, "user": user, "role": "member"}),
                )
            }
            ("PUT", ["settings"]) => {
                let Some(theme) = text("theme") else { return missing("theme") };
                (
                    200,
                    json!({"id": if shape.bug == Bug::SettingsAreAnotherRow { 2 } else { 1 }, "theme": theme, "owner": "ada"}),
                )
            }
            ("POST", ["flags"]) => {
                let Some(key) = text("key") else { return missing("key") };
                let key = if shape.bug == Bug::FlagKeyInCapitals {
                    key.to_uppercase()
                } else {
                    key.to_string()
                };
                if state.flags.contains_key(&key) {
                    return (409, json!({"error": "exists"}));
                }
                let flag = json!({"key": key, "description": text("description").unwrap_or_default(), "enabled": false});
                state.flags.insert(key, flag.clone());
                (201, flag)
            }
            (_, ["flags", key]) => {
                let Some(flag) = state.flags.get(*key).cloned() else { return none };
                match method {
                    "GET" => (200, flag),
                    "DELETE" => {
                        state.flags.remove(*key);
                        (204, Value::Null)
                    }
                    _ => none,
                }
            }
            ("POST", ["customers"]) => {
                let Some(name) = text("name") else { return missing("name") };
                let id = issue(&mut state, "customer");
                let customer = json!({"id": id, "name": name});
                state.customers.insert(text_of(&id), customer.clone());
                (201, customer)
            }
            (_, ["customers", id]) => {
                let Some(customer) = state.customers.get(*id).cloned() else {
                    return none;
                };
                match method {
                    "GET" => (200, customer),
                    "DELETE" => {
                        state.customers.remove(*id);
                        (204, Value::Null)
                    }
                    _ => none,
                }
            }
            ("POST", ["orders"]) => {
                let Some(asked) = body.and_then(|b| b.get("customer_id")).filter(|v| v.is_string() || v.is_number()) else {
                    return missing("customer_id");
                };
                if !state.customers.contains_key(&text_of(asked)) {
                    return (422, json!({"error": "no such customer"}));
                }
                let mut customer = asked.clone();
                if shape.bug == Bug::OrderOfAnotherCustomer {
                    // The customer created just before the one asked for.
                    if let Some(other) = state.customers.keys().rev().find(|k| **k != text_of(asked)) {
                        customer = state.customers[other]["id"].clone();
                    }
                }
                let id = issue(&mut state, "order");
                let order = json!({"id": id, "customer_id": customer, "note": text("note").unwrap_or_default()});
                state.orders.insert(text_of(&id), order.clone());
                (201, order)
            }
            ("GET", ["orders", id]) => match state.orders.get(*id) {
                Some(order) => (200, order.clone()),
                None => none,
            },
            _ => none,
        }
    }
}

impl Transport for App {
    async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        let url = url::Url::parse(&request.url).expect("a URL");
        let path = url.path().to_string();
        self.log.lock().unwrap().push((side, format!("{} {path}", request.method)));
        let body: Option<Value> = request.body.as_ref().and_then(|bytes| serde_json::from_slice(bytes).ok());
        let (status, mut answer) = self.answer(side, &request.method, &path, body.as_ref());
        if let (Side::Candidate, Some((route, plant))) = (side, self.fault) {
            let (method, pattern) = route.split_once(' ').expect("a route");
            if request.method == method && path == pattern && (200..300).contains(&status) && answer.is_object() {
                plant(&mut answer);
            }
        }
        Ok(RawResponse {
            status,
            headers: vec![("content-type".into(), "application/json".into())],
            body: if answer.is_null() {
                Vec::new()
            } else {
                serde_json::to_vec(&answer).unwrap()
            },
            duration: Duration::from_millis(1),
        })
    }
}

const DESCRIPTION: &str = r##"
openapi: 3.0.3
info: { title: Things, version: "1" }
paths:
  /things:
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { type: array, items: { $ref: "#/components/schemas/Thing" } } } } } }
    post:
      requestBody: { required: true, content: { application/json: { schema: { $ref: "#/components/schemas/NewThing" } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { $ref: "#/components/schemas/Thing" } } } } }
  /things/{id}:
    parameters: [ { name: id, in: path, required: true, schema: { type: integer } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/Thing" } } } } }
    put:
      requestBody: { required: true, content: { application/json: { schema: { $ref: "#/components/schemas/NewThing" } } } }
      responses: { "200": { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/Thing" } } } } }
    delete:
      responses: { "204": { description: gone } }
  /events:
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [kind], properties: { kind: { type: string, example: deploy } } } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { $ref: "#/components/schemas/Event" } } } } }
  /session:
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [user], properties: { user: { type: string, example: ada } } } } } }
      responses: { "200": { description: ok, content: { application/json: { schema: { type: object, properties: { id: { type: integer }, user: { type: string }, role: { type: string } } } } } } }
  /settings:
    put:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [theme], properties: { theme: { type: string, example: dark } } } } } }
      responses: { "200": { description: ok, content: { application/json: { schema: { type: object, properties: { id: { type: integer }, theme: { type: string }, owner: { type: string } } } } } } }
components:
  schemas:
    NewThing: { type: object, required: [name], properties: { name: { type: string, example: widget }, size: { type: integer, example: 3 } } }
    Thing: { type: object, properties: { id: { type: integer }, name: { type: string }, size: { type: integer }, owner_id: { type: integer } } }
    Event: { type: object, properties: { id: { type: integer }, kind: { type: string }, accepted: { type: boolean } } }
"##;

const FLAGS: &str = r##"
openapi: 3.0.3
info: { title: Flags, version: "1" }
paths:
  /flags:
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [key], properties: { key: { type: string, example: new-checkout }, description: { type: string, example: the new checkout } } } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { $ref: "#/components/schemas/Flag" } } } } }
  /flags/{key}:
    parameters: [ { name: key, in: path, required: true, schema: { type: string } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/Flag" } } } } }
    delete:
      responses: { "204": { description: gone } }
components:
  schemas:
    Flag: { type: object, properties: { key: { type: string }, description: { type: string }, enabled: { type: boolean } } }
"##;

const ORDERS: &str = r##"
openapi: 3.0.3
info: { title: Orders, version: "1" }
paths:
  /customers:
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [name], properties: { name: { type: string, example: Ada } } } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { type: object, properties: { id: { type: integer }, name: { type: string } } } } } } }
  /customers/{id}:
    parameters: [ { name: id, in: path, required: true, schema: { type: integer } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { type: object, properties: { id: { type: integer }, name: { type: string } } } } } } }
    delete:
      responses: { "204": { description: gone } }
  /orders:
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [customer_id], properties: { customer_id: { type: integer, example: 1 }, note: { type: string, example: first } } } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { type: object, properties: { id: { type: integer }, customer_id: { type: integer }, note: { type: string } } } } } } }
  /orders/{id}:
    parameters: [ { name: id, in: path, required: true, schema: { type: integer } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { type: object, properties: { id: { type: integer }, customer_id: { type: integer }, note: { type: string } } } } } } }
"##;

// ───────────────────────────── running ─────────────────────────────

/// The default configuration: nothing accepted, nothing switched off.
fn config() -> Config {
    let raw = "version: 1\nenvironments:\n  baseline: { url: \"http://127.0.0.1:1\" }\n  candidate: { url: \"http://127.0.0.1:2\" }\n";
    Config::parse(raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap()
}

fn generated(document: &str) -> Vec<Scenario> {
    let root: Value = serde_yaml_ng::from_str(document).unwrap();
    openapi::generate(&root, "openapi.yaml", &config().generation, &openapi::Filter::default(), &[]).unwrap()
}

async fn execute(scenarios: &[Scenario], app: &Arc<App>) -> Value {
    let report: Report = run(
        &config(),
        scenarios,
        app,
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap();
    serde_json::to_value(&report).unwrap()
}

fn scenarios(report: &Value) -> &Vec<Value> {
    report["scenarios"].as_array().unwrap()
}

fn named<'a>(report: &'a Value, name: &str) -> &'a Value {
    scenarios(report).iter().find(|s| s["name"] == name).unwrap_or_else(|| {
        panic!(
            "no scenario named {name}: {:?}",
            scenarios(report).iter().map(|s| s["name"].clone()).collect::<Vec<_>>()
        )
    })
}

/// The scenarios that sent `route` (`POST /things`; `PUT /things/*` for any item).
fn made<'a>(report: &'a Value, route: &str) -> Vec<&'a Value> {
    let (method, pattern) = route.split_once(' ').unwrap();
    let matches = |url: &str| {
        let path = url::Url::parse(url).map(|u| u.path().to_string()).unwrap_or_default();
        match pattern.strip_suffix("/*") {
            Some(prefix) => path
                .strip_prefix(prefix)
                .is_some_and(|rest| rest.starts_with('/') && !rest[1..].contains('/')),
            None => path == pattern,
        }
    };
    scenarios(report)
        .iter()
        .filter(|s| {
            s["steps"].as_array().unwrap().iter().any(|step| {
                ["baseline", "candidate"].iter().any(|side| {
                    let request = &step[side]["request"];
                    request["method"] == method && request["url"].as_str().is_some_and(matches)
                })
            })
        })
        .collect()
}

fn outcome(scenario: &Value) -> String {
    let code = scenario["reason_code"].as_str().map(|c| format!(":{c}")).unwrap_or_default();
    format!("{}{code}", scenario["outcome"].as_str().unwrap())
}

/// Every difference of a scenario as `step kind path`, with ` (unsettled)` where it is.
fn differences(scenario: &Value) -> Vec<String> {
    scenario["steps"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|step| {
            step["differences"].as_array().unwrap().iter().map(move |d| {
                format!(
                    "{} {} {}{}",
                    step["id"].as_str().unwrap(),
                    d["kind"].as_str().unwrap(),
                    d["path"].as_str().unwrap(),
                    if d["unsettled"].is_null() { "" } else { " (unsettled)" }
                )
            })
        })
        .collect()
}

fn summary(list: &[&Value]) -> String {
    list.iter()
        .map(|s| format!("{} = {} {:?}", s["name"].as_str().unwrap(), outcome(s), differences(s)))
        .collect::<Vec<_>>()
        .join("\n")
}

/// How the evaluation rig classes a fault: detected when a scenario that made the request is
/// changed, inconclusive when one is inconclusive, concealed when every one is unchanged.
fn verdict(list: &[&Value]) -> &'static str {
    assert!(!list.is_empty(), "no scenario made the request");
    if list.iter().any(|s| s["outcome"] == "changed") {
        "detected"
    } else if list.iter().any(|s| s["outcome"] == "inconclusive") {
        "inconclusive"
    } else {
        "concealed"
    }
}

// The rig's faults (scripts/eval/harness.mjs), at the identifier of an answer and beside it.
fn fresh_identifier(answer: &mut Value) {
    answer["id"] = match &answer["id"] {
        Value::Number(n) => json!(n.as_i64().unwrap() + 1_000_003),
        other => json!(format!("{}9z", text_of(other))),
    };
}
fn value_change(answer: &mut Value) {
    answer["id"] = match &answer["id"] {
        Value::Number(n) => json!(n.as_i64().unwrap() + 1),
        other => json!(format!("{}x", text_of(other))),
    };
}
fn type_change(answer: &mut Value) {
    answer["id"] = match &answer["id"] {
        Value::String(_) => json!(0),
        other => json!(text_of(other)),
    };
}
/// Another identifier of the same kind from the same answer.
fn swap_reference(answer: &mut Value) {
    let other = ["owner_id", "source_id", "customer_id"]
        .iter()
        .find_map(|name| answer.get(*name).cloned())
        .expect("another identifier in the answer");
    answer["id"] = other;
}
/// The scalar beside the identifier.
fn sibling_change(answer: &mut Value) {
    let members: &mut Map<String, Value> = answer.as_object_mut().unwrap();
    let name = ["name", "kind", "user", "theme"]
        .iter()
        .find(|name| members.contains_key(**name))
        .expect("a member beside the identifier");
    members[*name] = json!(format!("{}x", members[*name].as_str().unwrap()));
}

// ───────────────────────────── F01: type ─────────────────────────────

/// F01 — a created identifier that changes JSON type is a type change, with or without the
/// same digits, and whatever follows in the scenario.
#[tokio::test]
async fn a_created_identifier_of_another_type_is_a_type_change() {
    // 100 against "100".
    let app = App::new(SAME, SAME.bug(Bug::IdAsString));
    let report = execute(&generated(DESCRIPTION), &app).await;
    let valid = named(&report, "POST /things · valid request");
    assert_eq!(outcome(valid), "changed", "{}", summary(&[valid]));
    assert!(
        differences(valid).contains(&"request type_changed $.id".to_string()),
        "{:?}",
        differences(valid)
    );
    for scenario in made(&report, "POST /things") {
        let created = scenario["steps"].as_array().unwrap().iter().any(|step| {
            step["baseline"]["request"]["method"] == "POST" && step["compared"] == true && step["baseline"]["response"]["status"] == 201
        });
        if created {
            assert_eq!(outcome(scenario), "changed", "{}", summary(&[scenario]));
        }
    }

    // 100 against "500": another type and other digits.
    let app = App::new(SAME, SAME.first(500).bug(Bug::IdAsString));
    let report = execute(&generated(DESCRIPTION), &app).await;
    let valid = named(&report, "POST /things · valid request");
    assert_eq!(outcome(valid), "changed", "{}", summary(&[valid]));
    assert!(
        differences(valid).contains(&"request type_changed $.id".to_string()),
        "{:?}",
        differences(valid)
    );
}

// ───────────────────────────── F01: corroboration ─────────────────────────────

/// F01 — a request that creates a resource nothing can read back: when the two identifiers
/// differ, nothing confirms either, so the scenario is neither a match nor a change. Equal
/// identifiers are observed equality, as for any value.
#[tokio::test]
async fn a_created_identifier_no_later_request_confirms_is_unsettled() {
    let app = App::new(SAME, SAME.first(500));
    let report = execute(&generated(DESCRIPTION), &app).await;
    let valid = named(&report, "POST /events · valid request");
    assert_eq!(outcome(valid), "inconclusive:identity_unresolved", "{}", summary(&[valid]));
    assert_eq!(differences(valid), ["request value_changed $.id (unsettled)"]);
    let reason = valid["reason"].as_str().unwrap();
    assert!(reason.contains("created") && reason.contains("confirm"), "{reason}");
    assert!(valid["equivalence"].is_null());
    // Every scenario that created an event, not only the valid one.
    for scenario in made(&report, "POST /events") {
        let created = scenario["steps"][0]["baseline"]["response"]["status"] == 201;
        assert_eq!(scenario["outcome"] == "inconclusive", created, "{}", summary(&[scenario]));
    }

    let app = App::new(SAME, SAME);
    let report = execute(&generated(DESCRIPTION), &app).await;
    let valid = named(&report, "POST /events · valid request");
    assert_eq!(outcome(valid), "unchanged", "{}", summary(&[valid]));
    assert_eq!(valid["equivalence"], "observed");
}

/// F01 — an identifier that is not confirmed does not take other differences with it: a real
/// difference beside it is still a change.
#[tokio::test]
async fn an_unconfirmed_identifier_does_not_absorb_a_change_beside_it() {
    let app = App::faulted(SAME, SAME.first(500), ("POST /events", sibling_change));
    let report = execute(&generated(DESCRIPTION), &app).await;
    let valid = named(&report, "POST /events · valid request");
    assert_eq!(outcome(valid), "changed", "{}", summary(&[valid]));
    assert_eq!(
        differences(valid),
        ["request value_changed $.id (unsettled)", "request value_changed $.kind"]
    );
}

/// F01 — what must still hold: two environments that number their rows independently, a
/// create that is read back and cleaned up. The identifiers differ, each is confirmed by its
/// own environment, and the scenario is unchanged on verified correspondence, with the pair
/// counted, for numbers as for strings.
#[tokio::test]
async fn independently_numbered_environments_are_verified_when_read_back() {
    for text in [false, true] {
        let (b, c) = if text {
            (SAME.text(), SAME.first(500).text())
        } else {
            (SAME, SAME.first(500))
        };
        let app = App::new(b, c);
        let report = execute(&generated(DESCRIPTION), &app).await;
        let valid = named(&report, "POST /things · valid request");
        assert_eq!(outcome(valid), "unchanged", "text {text}: {}", summary(&[valid]));
        assert_eq!(valid["equivalence"], "verified", "text {text}");
        let steps = valid["steps"].as_array().unwrap();
        assert!(
            steps[0]["normalized"]["created"].as_u64().unwrap_or(0) > 0,
            "text {text}: {}",
            steps[0]
        );
        assert_eq!(steps[1]["id"], "read-back");
        assert!(
            steps[1]["normalized"]["created"].as_u64().unwrap_or(0) > 0,
            "text {text}: {}",
            steps[1]
        );
        // Each environment was asked for its own and cleaned up under its own: neither ever
        // received an identifier the other issued.
        let (own_b, own_c) = if text { ("thing_000001", "thing_000005") } else { ("1", "5") };
        let asked = |side: Side, prefix: &str| -> usize {
            app.sent(side)
                .iter()
                .filter_map(|line| line.split("/things/").nth(1))
                .filter(|id| id.starts_with(prefix) && id.len() == prefix.len() + 2)
                .count()
        };
        assert!(asked(Side::Baseline, own_b) > 0 && asked(Side::Candidate, own_c) > 0);
        assert_eq!(asked(Side::Baseline, own_c), 0, "{:?}", app.sent(Side::Baseline));
        assert_eq!(asked(Side::Candidate, own_b), 0, "{:?}", app.sent(Side::Candidate));
        // No scenario that created a thing is left unsettled or changed by its identifier:
        // every variation that creates one reads it back.
        for scenario in made(&report, "POST /things") {
            assert_eq!(scenario["outcome"], "unchanged", "text {text}: {}", summary(&[scenario]));
        }
        // An update of a thing the scenario created answers with that thing's identifier.
        for scenario in made(&report, "PUT /things/*") {
            assert_eq!(scenario["outcome"], "unchanged", "text {text}: {}", summary(&[scenario]));
        }
        assert!(report["summary"]["equivalence"]["verified"].as_u64().unwrap() > 0);
    }
}

/// F01 — a variation of a creating request that the application accepts is read back like
/// the valid one; one it rejects creates nothing, and there is nothing to read.
#[tokio::test]
async fn every_accepted_variation_of_a_create_is_read_back() {
    let app = App::new(SAME, SAME.first(500));
    let report = execute(&generated(DESCRIPTION), &app).await;
    let mut accepted = 0;
    let mut rejected = 0;
    for scenario in made(&report, "POST /things") {
        if scenario["source"]["operation"] != "POST /things" {
            continue;
        }
        let steps = scenario["steps"].as_array().unwrap();
        let status = steps[0]["baseline"]["response"]["status"].as_u64().unwrap();
        let read = steps.iter().find(|s| s["id"] == "read-back").expect("a read-back step");
        if status == 201 {
            accepted += 1;
            assert_eq!(read["baseline"]["response"]["status"], 200, "{}", summary(&[scenario]));
            assert_eq!(read["candidate"]["response"]["status"], 200, "{}", summary(&[scenario]));
        } else {
            rejected += 1;
            assert_eq!(read["outcome"], "skipped", "{}", read);
            assert!(read["baseline"].is_null(), "nothing is sent when nothing was created: {read}");
        }
        assert_eq!(scenario["outcome"], "unchanged", "{}", summary(&[scenario]));
    }
    assert!(accepted > 1 && rejected > 0, "accepted {accepted}, rejected {rejected}");
    // Nothing the scenarios created is left behind.
    assert!(app.states[0].lock().unwrap().things.is_empty());
    assert!(app.states[1].lock().unwrap().things.is_empty());
}

// ───────────────────────────── F01: scope ─────────────────────────────

/// F01 — a created pair says nothing about another member that happens to hold the same two
/// numbers: identifiers 3 and 4, and a size stored as 4 where 3 was asked for.
#[tokio::test]
async fn a_created_pair_does_not_equalise_another_member() {
    let app = App::new(SAME.first(3), SAME.first(4).bug(Bug::SizeOffByOne));
    let scenarios: Vec<Scenario> = generated(DESCRIPTION)
        .into_iter()
        .filter(|s| s.name == "POST /things · valid request")
        .collect();
    let report = execute(&scenarios, &app).await;
    let valid = named(&report, "POST /things · valid request");
    assert_eq!(valid["steps"][0]["extracted"]["baseline"]["created_thing_id"], 3);
    assert_eq!(valid["steps"][0]["extracted"]["candidate"]["created_thing_id"], 4);
    assert_eq!(outcome(valid), "changed", "{}", summary(&[valid]));
    assert_eq!(
        differences(valid),
        ["request value_changed $.size", "read-back value_changed $.size"]
    );
}

/// F01 — the identifier inside the address of the created resource is the same address; the
/// same identifier inside any other text is text, and is compared as text.
#[tokio::test]
async fn a_created_identifier_is_honoured_in_its_own_address_and_not_in_other_text() {
    for text in [false, true] {
        let (b, c) = if text {
            (SAME.text(), SAME.first(500).text())
        } else {
            (SAME, SAME.first(500))
        };
        let scenarios: Vec<Scenario> = generated(DESCRIPTION)
            .into_iter()
            .filter(|s| s.name == "POST /things · valid request")
            .collect();
        // `self` is `/things/100` against `/things/500`: the address of what was created.
        let app = App::new(b, c);
        let report = execute(&scenarios, &app).await;
        let valid = named(&report, "POST /things · valid request");
        assert_eq!(outcome(valid), "unchanged", "text {text}: {}", summary(&[valid]));
        assert_eq!(valid["equivalence"], "verified");
        // `note` is `thing 100 was stored`: a sentence, not an address.
        let app = App::new(b.note(), c.note());
        let report = execute(&scenarios, &app).await;
        let valid = named(&report, "POST /things · valid request");
        assert_eq!(
            differences(valid),
            ["request value_changed $.note", "read-back value_changed $.note"],
            "text {text}: {}",
            summary(&[valid])
        );
        assert_eq!(outcome(valid), "changed");
    }
}

/// F01 — what must still hold: a resource created as a prerequisite is recognised where a
/// later answer refers to it, under the member the scenario sent it in.
#[tokio::test]
async fn a_reference_to_a_prerequisite_is_still_the_same_resource() {
    for text in [false, true] {
        let (b, c) = if text {
            (SAME.text(), SAME.first(500).text())
        } else {
            (SAME, SAME.first(500))
        };
        let app = App::new(b, c);
        let report = execute(&generated(ORDERS), &app).await;
        for name in ["POST /orders · valid request", "GET /orders/{id} · valid request"] {
            let scenario = named(&report, name);
            assert_eq!(outcome(scenario), "unchanged", "text {text}: {}", summary(&[scenario]));
            assert_eq!(scenario["equivalence"], "verified", "text {text}: {name}");
        }
    }
    // The orders are numbered alike and the customers are not: the order's own identifier is
    // the same in both, and its customer is still the one this scenario created.
    let app = App::new(SAME, SAME.customers(500));
    let report = execute(&generated(ORDERS), &app).await;
    for name in ["POST /orders · valid request", "GET /orders/{id} · valid request"] {
        let scenario = named(&report, name);
        assert_eq!(outcome(scenario), "unchanged", "{}", summary(&[scenario]));
        assert_eq!(scenario["equivalence"], "verified", "{name}");
    }
    // And a wrong relationship is still found: the candidate attaches the order to the
    // customer created before the one the request named.
    let app = App::new(SAME, SAME.first(500).bug(Bug::OrderOfAnotherCustomer));
    // A customer exists already in each, so there is another one to attach to.
    for side in [Side::Baseline, Side::Candidate] {
        app.answer(side, "POST", "/customers", Some(&json!({"name": "earlier"})));
    }
    let report = execute(&generated(ORDERS), &app).await;
    let read = named(&report, "GET /orders/{id} · valid request");
    assert_ne!(read["outcome"], "unchanged", "{}", summary(&[read]));
    assert!(
        differences(read).iter().any(|d| d.contains("$.customer_id")),
        "{:?}",
        differences(read)
    );
}

// ───────────────────────────── F01: what is not a create ─────────────────────────────

/// F01 — an update that answers with another row's identifier, a sign-in that answers
/// another user's, settings that belong to another row: none of these requests creates
/// anything, so the identifier in the answer is compared like any value.
#[tokio::test]
async fn a_write_that_creates_nothing_pairs_nothing() {
    for (bug, route, name) in [
        (Bug::PutAnswersAnotherRow, "PUT /things/*", "PUT /things/{id} · valid request"),
        (Bug::SessionIsAnotherUser, "POST /session", "POST /session · valid request"),
        (Bug::SettingsAreAnotherRow, "PUT /settings", "PUT /settings · valid request"),
    ] {
        let app = App::new(SAME, SAME.bug(bug));
        let report = execute(&generated(DESCRIPTION), &app).await;
        let valid = named(&report, name);
        assert_eq!(outcome(valid), "changed", "{}", summary(&[valid]));
        assert!(
            differences(valid).contains(&"request value_changed $.id".to_string()),
            "{:?}",
            differences(valid)
        );
        assert_eq!(verdict(&made(&report, route)), "detected");
        // Nothing was extracted from an answer that created nothing.
        assert!(
            valid["steps"]
                .as_array()
                .unwrap()
                .iter()
                .all(|s| s["id"] != "request" || s["extracted"].is_null()),
            "{}",
            valid["steps"]
        );
    }
}

/// F01 — an environment is held to the identifier it issued, whatever is known about the
/// two environments' identifiers. Declared independent, they would leave any two identifiers
/// that differ unresolved; an update answered with another row's identifier is still a
/// change, because the candidate was asked for one resource and answered with another.
#[tokio::test]
async fn an_answer_under_another_identifier_is_a_change_between_independent_environments() {
    let raw = "version: 1\nenvironments:\n  baseline: { url: \"http://127.0.0.1:1\" }\n  candidate: { url: \"http://127.0.0.1:2\" }\nidentity: { environments: independent }\n";
    let config = Config::parse(raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
    for (candidate, expected) in [
        (SAME.first(500), "unchanged"),
        (SAME.first(500).bug(Bug::PutAnswersAnotherRow), "changed"),
    ] {
        let app = App::new(SAME, candidate);
        let scenarios: Vec<Scenario> = generated(DESCRIPTION)
            .into_iter()
            .filter(|s| s.name == "PUT /things/{id} · valid request")
            .collect();
        let report: Report = run(
            &config,
            &scenarios,
            &app,
            &RunOptions::default(),
            &CancellationToken::new(),
            &|_| {},
        )
        .await
        .unwrap();
        let report = serde_json::to_value(&report).unwrap();
        let valid = named(&report, "PUT /things/{id} · valid request");
        assert_eq!(outcome(valid), expected, "{}", summary(&[valid]));
        if expected == "changed" {
            assert_eq!(differences(valid), ["request value_changed $.id"]);
            let message = valid["steps"][1]["differences"][0]["message"].as_str().unwrap();
            assert!(message.contains("the candidate was asked"), "{message}");
        }
    }
}

/// F01 — a key the caller chose is not an identifier either environment created. The answer
/// is compared with it: a candidate that stores `new-checkout` as `NEW-CHECKOUT` has changed.
#[tokio::test]
async fn a_key_the_caller_supplied_is_compared_not_paired() {
    let app = App::new(SAME, SAME.bug(Bug::FlagKeyInCapitals));
    let report = execute(&generated(FLAGS), &app).await;
    let valid = named(&report, "POST /flags · valid request");
    assert_eq!(outcome(valid), "changed", "{}", summary(&[valid]));
    assert!(
        differences(valid).contains(&"request value_changed $.key".to_string()),
        "{:?}",
        differences(valid)
    );

    // The same application without the regression: nothing differs, nothing is paired.
    let app = App::new(SAME, SAME);
    let report = execute(&generated(FLAGS), &app).await;
    let valid = named(&report, "POST /flags · valid request");
    assert_eq!(outcome(valid), "unchanged", "{}", summary(&[valid]));
    assert_eq!(valid["equivalence"], "observed");
}

// ───────────────────────────── F01: the rig's faults ─────────────────────────────

/// F01 — the evaluation rig's identifier faults, planted in the candidate's answer to a
/// create that is read back, to a create nothing reads back, and to a write that creates
/// nothing; at the identifier and at the member beside it; between identical copies and
/// between environments that number independently. None is concealed, and each verdict is
/// pinned: detected where something checkable contradicts the candidate, inconclusive where
/// nothing can.
#[tokio::test]
async fn the_rigs_faults_at_a_created_identifier_are_never_concealed() {
    type Plant = fn(&mut Value);
    let cases: [(&str, Plant, &str, &str); 15] = [
        // A create with an item route: the read-back contradicts a wrong identifier.
        ("POST /things", fresh_identifier, "detected", "detected"),
        ("POST /things", value_change, "detected", "detected"),
        ("POST /things", type_change, "detected", "detected"),
        ("POST /things", swap_reference, "detected", "detected"),
        ("POST /things", sibling_change, "detected", "detected"),
        // A create nothing reads back: a different identifier cannot be told from a wrong one.
        ("POST /events", fresh_identifier, "inconclusive", "inconclusive"),
        ("POST /events", value_change, "inconclusive", "inconclusive"),
        ("POST /events", type_change, "detected", "detected"),
        ("POST /events", swap_reference, "inconclusive", "inconclusive"),
        ("POST /events", sibling_change, "detected", "detected"),
        // Writes that create nothing.
        ("POST /session", fresh_identifier, "detected", "detected"),
        ("POST /session", value_change, "detected", "detected"),
        ("POST /session", type_change, "detected", "detected"),
        ("POST /session", sibling_change, "detected", "detected"),
        ("PUT /settings", value_change, "detected", "detected"),
    ];
    for (index, (route, plant, identical, independent)) in cases.into_iter().enumerate() {
        for (candidate, expected) in [(SAME, identical), (SAME.first(500), independent)] {
            let app = App::faulted(SAME, candidate, (route, plant));
            let report = execute(&generated(DESCRIPTION), &app).await;
            let involved = made(&report, route);
            assert_eq!(
                verdict(&involved),
                expected,
                "case {index} on {route}, candidate numbering from {}:\n{}",
                candidate.first,
                summary(&involved)
            );
        }
    }
}

/// F01 — without a fault, identical copies are unchanged in every scenario, and so are
/// independently numbered ones wherever a created identifier can be confirmed. Twenty
/// identical runs give one set of outcomes.
#[tokio::test]
async fn identical_copies_are_unchanged_and_stable() {
    let mut seen: Option<Vec<String>> = None;
    for _ in 0..20 {
        let app = App::new(SAME, SAME);
        let report = execute(&generated(DESCRIPTION), &app).await;
        let outcomes: Vec<String> = scenarios(&report)
            .iter()
            .map(|s| format!("{} = {}", s["id"].as_str().unwrap(), outcome(s)))
            .collect();
        for scenario in scenarios(&report) {
            assert_eq!(scenario["outcome"], "unchanged", "{}", summary(&[scenario]));
        }
        match &seen {
            Some(first) => assert_eq!(first, &outcomes),
            None => seen = Some(outcomes),
        }
    }
    let mut seen: Option<Vec<String>> = None;
    for _ in 0..20 {
        let app = App::new(SAME, SAME.first(500));
        let report = execute(&generated(DESCRIPTION), &app).await;
        let outcomes: Vec<String> = scenarios(&report)
            .iter()
            .map(|s| format!("{} = {}", s["id"].as_str().unwrap(), outcome(s)))
            .collect();
        for scenario in scenarios(&report) {
            assert_ne!(scenario["outcome"], "changed", "{}", summary(&[scenario]));
        }
        match &seen {
            Some(first) => assert_eq!(first, &outcomes),
            None => seen = Some(outcomes),
        }
    }
}

// ───────────────────────────── F71: requests that stand alone ─────────────────────────────

const CALLS: &str = "requests:\n  - name: create an order\n    method: POST\n    path: /events\n    body: { kind: deploy }\n";

/// F71 — a single request that creates a resource, from a request file (and so from cURL,
/// HAR or Postman, which become the same thing): each environment issues its own identifier,
/// and there is no later request to confirm either. That is not a change in behaviour and it
/// is not a match: the scenario is inconclusive and says why. Nothing is paired, so a wrong
/// type and a difference beside the identifier are still found.
#[tokio::test]
async fn a_lone_create_with_its_own_identifier_in_each_environment_is_not_a_change() {
    let calls = parse_requests(CALLS, Path::new("calls.yaml"), "calls.yaml").unwrap();
    for text in [false, true] {
        let (b, c) = if text {
            (SAME.text(), SAME.first(500).text())
        } else {
            (SAME, SAME.first(500))
        };
        let app = App::new(b, c);
        let report = execute(&calls, &app).await;
        let only = &scenarios(&report)[0];
        assert_eq!(
            outcome(only),
            "inconclusive:identity_unresolved",
            "text {text}: {}",
            summary(&[only])
        );
        assert_eq!(differences(only), ["request value_changed $.id (unsettled)"]);
        let reason = only["reason"].as_str().unwrap();
        assert!(reason.contains("created") && reason.contains("confirm"), "{reason}");
        let message = only["steps"][0]["differences"][0]["message"].as_str().unwrap();
        assert!(message.contains("created"), "{message}");
    }

    // The same identifier on both sides: observed equality.
    let app = App::new(SAME, SAME);
    let report = execute(&calls, &app).await;
    assert_eq!(outcome(&scenarios(&report)[0]), "unchanged");
    assert_eq!(scenarios(&report)[0]["equivalence"], "observed");

    // Not a pairing: the rig's faults on the same answer.
    for (plant, independent, expected) in [
        (type_change as fn(&mut Value), true, "changed"),
        (type_change, false, "changed"),
        (sibling_change, true, "changed"),
        (sibling_change, false, "changed"),
        (fresh_identifier, false, "inconclusive:identity_unresolved"),
        (value_change, false, "inconclusive:identity_unresolved"),
        (swap_reference, false, "inconclusive:identity_unresolved"),
    ] {
        let app = App::faulted(SAME, if independent { SAME.first(500) } else { SAME }, ("POST /events", plant));
        let report = execute(&calls, &app).await;
        assert_eq!(outcome(&scenarios(&report)[0]), expected, "{}", summary(&[&scenarios(&report)[0]]));
    }
}

/// F71 — a request that creates nothing is not given the benefit of the doubt: `POST
/// /session` answers 200, and a different identifier in it is a change, from a request file
/// as from a description.
#[tokio::test]
async fn a_lone_write_that_creates_nothing_is_still_a_change() {
    let calls = parse_requests(
        "requests:\n  - name: sign in\n    method: POST\n    path: /session\n    body: { user: ada }\n",
        Path::new("calls.yaml"),
        "calls.yaml",
    )
    .unwrap();
    let app = App::new(SAME, SAME.bug(Bug::SessionIsAnotherUser));
    let report = execute(&calls, &app).await;
    let only = &scenarios(&report)[0];
    assert_eq!(outcome(only), "changed", "{}", summary(&[only]));
    assert_eq!(differences(only), ["request value_changed $.id"]);
}

// ───────────────────────────── workflows written by hand ─────────────────────────────

const FLOW: &str = r#"
name: Create a thing and read it back
steps:
  - id: create
    request: { method: POST, path: /things, body: { name: widget, size: 9 } }
    extract: { thing_id: $.id }
  - id: read
    request: GET /things/{{thing_id}}
teardown:
  - request: DELETE /things/{{thing_id}}
"#;

/// A workflow written by hand keeps what `extract` is documented to mean: the two captured
/// values are the same value wherever they meet, numbers included, and the scenario is
/// reported as verified correspondence, not as observed equality (F01, F33). Type is part of
/// a value: 100 captured against "100" is not a pair.
#[tokio::test]
async fn a_hand_written_extract_keeps_its_meaning_and_is_counted() {
    let flow = parse_workflows(FLOW, Path::new("w.yaml"), "w.yaml").unwrap();
    for text in [false, true] {
        let (b, c) = if text {
            (SAME.text(), SAME.first(500).text())
        } else {
            (SAME, SAME.first(500))
        };
        let app = App::new(b.note(), c.note());
        let report = execute(&flow, &app).await;
        let only = &scenarios(&report)[0];
        // `self` and `note` hold the identifier inside a longer string. A captured string of
        // six characters or more is substituted there; a number is not (docs: "Identifier
        // correlation").
        if text {
            assert_eq!(outcome(only), "unchanged", "{}", summary(&[only]));
            assert_eq!(only["equivalence"], "verified");
        } else {
            assert_eq!(
                differences(only),
                [
                    "create value_changed $.self",
                    "create value_changed $.note",
                    "read value_changed $.self",
                    "read value_changed $.note"
                ]
            );
        }
        // The captured pair itself is counted, whatever its type.
        assert!(
            only["steps"][0]["normalized"]["created"].as_u64().unwrap_or(0) > 0,
            "text {text}: {}",
            only["steps"][0]
        );
        // Without the sentence and the link, a numeric pair settles the scenario, and it is
        // verified correspondence, not observed equality.
        if !text {
            let plain = parse_workflows(
                &FLOW
                    .replace(
                        "request: GET /things/{{thing_id}}",
                        "request: GET /things/{{thing_id}}\n    compare: { ignore: [$.self] }",
                    )
                    .replace(
                        "extract: { thing_id: $.id }",
                        "extract: { thing_id: $.id }\n    compare: { ignore: [$.self] }",
                    ),
                Path::new("w.yaml"),
                "w.yaml",
            )
            .unwrap();
            let app = App::new(b, c);
            let report = execute(&plain, &app).await;
            let only = &scenarios(&report)[0];
            assert_eq!(outcome(only), "unchanged", "{}", summary(&[only]));
            assert_eq!(only["equivalence"], "verified", "{}", only["steps"]);
        }
    }

    let app = App::new(SAME, SAME.bug(Bug::IdAsString));
    let report = execute(&flow, &app).await;
    let only = &scenarios(&report)[0];
    assert!(
        differences(only).contains(&"create type_changed $.id".to_string()),
        "{}",
        summary(&[only])
    );
    assert_eq!(outcome(only), "changed");
}

/// `correlate: false` still means what it says: the value is captured for later requests and
/// compared like any other.
#[tokio::test]
async fn correlate_false_still_compares_the_captured_value() {
    let flow = parse_workflows(
        &FLOW.replace(
            "extract: { thing_id: $.id }",
            "extract: { thing_id: { path: $.id, correlate: false } }",
        ),
        Path::new("w.yaml"),
        "w.yaml",
    )
    .unwrap();
    let app = App::new(SAME, SAME.first(500));
    let report = execute(&flow, &app).await;
    let only = &scenarios(&report)[0];
    assert_eq!(outcome(only), "changed", "{}", summary(&[only]));
    assert!(
        differences(only).contains(&"create value_changed $.id".to_string()),
        "{:?}",
        differences(only)
    );
    assert!(
        differences(only).contains(&"read value_changed $.id".to_string()),
        "{:?}",
        differences(only)
    );
}
