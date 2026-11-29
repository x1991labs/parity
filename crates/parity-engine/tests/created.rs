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
    /// Identifiers are random, as a UUID is: no two environments ever issue the same one.
    random: bool,
    /// A thing also carries two other resources with identifiers of their own: its first
    /// part and its maker, both under this number.
    part: Option<i64>,
    /// What a label's key is written with where the caller wrote a space, when not `-`.
    separator: Option<char>,
    /// Identifiers are drawn as a random generator draws them, in this form.
    drawn: Option<Drawn>,
    /// Identifiers are short words made from a row's number (`k5`), the same word for the
    /// same number whatever kind of resource the row is.
    words: bool,
    /// Identifiers are a row's number written as a text of eight characters (`row_0005`), the
    /// same text for the same number whatever kind of resource the row is.
    padded: bool,
    /// A thing also carries a code with its identifier inside a longer word (`T<id>`).
    stamp: bool,
    /// A regression this environment carries.
    bug: Bug,
}

/// The form of the identifiers a random generator issues: a prefix, and then `length`
/// characters, or up to `spread` fewer (a random number written in base 36 is not always
/// as long). `letters` is what this environment's draws happen to hold, which is any part
/// of the generator's alphabet: a draw of letters and digits may hold no digit at all.
#[derive(Clone, Copy)]
struct Drawn {
    prefix: &'static str,
    letters: &'static str,
    length: usize,
    spread: usize,
}

impl Drawn {
    /// The identifier of row `n` of a kind of resource in one environment: a different text
    /// for each, the same on every run.
    fn text(self, side: Side, kind: &str, n: i64) -> String {
        let mut state: u64 = 0x9e37_79b9_7f4a_7c15 ^ (n as u64).wrapping_mul(0x0100_0000_01b3);
        state ^= if side == Side::Baseline { 0x51 } else { 0xa7 };
        for byte in kind.bytes() {
            state = (state ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3);
        }
        let letters = self.letters.as_bytes();
        let mut out = String::from(self.prefix);
        let shorter = (state >> 40) as usize % (self.spread + 1);
        for _ in 0..self.length - shorter {
            state = state
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            out.push(letters[(state >> 33) as usize % letters.len()] as char);
        }
        out
    }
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
    /// Publishing a thing answers with the identifier of another row.
    PublishAnswersAnotherRow,
    /// A comment is attributed to a user other than the one asked for.
    CommentByAnotherUser,
    /// A level is stored one higher than it was asked for.
    LevelOffByOne,
    /// A seat is given to a user other than the one asked for.
    SeatOfAnotherUser,
}

const SAME: Shape = Shape {
    first: 100,
    customers: None,
    text: false,
    note: false,
    random: false,
    part: None,
    separator: None,
    drawn: None,
    words: false,
    padded: false,
    stamp: false,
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
    fn random(self) -> Self {
        Shape { random: true, ..self }
    }
    fn part(self, id: i64) -> Self {
        Shape { part: Some(id), ..self }
    }
    fn separator(self, separator: char) -> Self {
        Shape {
            separator: Some(separator),
            ..self
        }
    }
    fn drawn(self, drawn: Drawn) -> Self {
        Shape {
            drawn: Some(drawn),
            ..self
        }
    }
    fn words(self) -> Self {
        Shape { words: true, ..self }
    }
    fn padded(self) -> Self {
        Shape { padded: true, ..self }
    }
    fn stamp(self) -> Self {
        Shape { stamp: true, ..self }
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
    /// Every other kind of resource, by kind and identifier.
    rows: BTreeMap<(String, String), Value>,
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

/// The identifier of some other row, in the form this environment writes identifiers.
fn another_row(shape: Shape) -> Value {
    if let Some(drawn) = shape.drawn {
        json!(drawn.text(Side::Candidate, "elsewhere", 1))
    } else if shape.words {
        json!("k1")
    } else if shape.padded {
        json!("row_0001")
    } else if shape.random {
        json!("0ca4d1d0-0000-4000-8000-00000000beef")
    } else if shape.text {
        json!("thing_00000001")
    } else {
        json!(1)
    }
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
        self.answer_to(side, method, path, &[], body)
    }

    fn answer_to(&self, side: Side, method: &str, path: &str, query: &[(String, String)], body: Option<&Value>) -> (u16, Value) {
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
            if let Some(drawn) = shape.drawn {
                json!(drawn.text(side, kind, n))
            } else if shape.words {
                json!(format!("k{n}"))
            } else if shape.padded {
                json!(format!("row_{n:04}"))
            } else if shape.random {
                // A UUID in form: its first group is the environment's own, the second the
                // kind of resource, the last a counter.
                let own: u32 = if side == Side::Baseline { 0x0b5e_11e0 } else { 0x0ca4_d1d0 };
                let kind_code: u32 = kind.bytes().map(u32::from).sum();
                json!(format!("{own:08x}-{kind_code:04x}-4000-8000-{n:012x}"))
            } else if shape.text {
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
                if shape.stamp {
                    stored["code"] = json!(format!("T{}", text_of(&id)));
                }
                if let Some(part) = shape.part {
                    stored["parts"] = json!([{"id": part, "label": "bolt"}, {"id": 9, "label": "nut"}]);
                    stored["maker"] = json!({"id": part, "label": "acme"});
                }
                state.things.insert(text_of(&id), stored.clone());
                let mut answered = stored;
                // The parts and the maker are shown where the thing is read, not where it is made.
                if let Some(members) = answered.as_object_mut() {
                    members.remove("parts");
                    members.remove("maker");
                }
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
            // An action on a thing, answered `201 Created` with the thing itself.
            ("POST", ["things", id, "publish"]) => {
                let Some(mut thing) = state.things.get(*id).cloned() else {
                    return none;
                };
                thing["state"] = json!("published");
                if shape.bug == Bug::PublishAnswersAnotherRow {
                    thing["id"] = another_row(shape);
                }
                (201, thing)
            }
            ("POST", ["users"]) => {
                let Some(name) = text("name") else { return missing("name") };
                let id = issue(&mut state, "user");
                let user = json!({"id": id, "name": name});
                state.rows.insert(("user".into(), text_of(&id)), user.clone());
                (201, user)
            }
            (_, ["users", id]) => {
                let key = ("user".to_string(), id.to_string());
                let Some(user) = state.rows.get(&key).cloned() else { return none };
                match method {
                    "GET" => (200, user),
                    "DELETE" => {
                        state.rows.remove(&key);
                        (204, Value::Null)
                    }
                    _ => none,
                }
            }
            // What is held for a user: the user under a name the engine has no way to tie to
            // users, and a number beside it.
            ("GET", ["users", id, "card"]) => match state.rows.get(&("user".to_string(), id.to_string())) {
                Some(user) => (200, json!({"issued_to_id": user["id"], "limit": 250})),
                None => none,
            },
            ("GET", ["users", id, "badge"]) => match state.rows.get(&("user".to_string(), id.to_string())) {
                Some(user) => (200, json!({"holder": user["id"], "level": 2})),
                None => none,
            },
            ("POST", ["users", id, "posts"]) => {
                let Some(user) = state.rows.get(&("user".to_string(), id.to_string())).cloned() else {
                    return none;
                };
                let Some(title) = text("title") else { return missing("title") };
                let post = issue(&mut state, "post");
                (201, json!({"id": post, "title": title, "author_id": user["id"]}))
            }
            ("POST", ["comments"]) => {
                let Some(asked) = body.and_then(|b| b.get("user_id")).filter(|v| v.is_string() || v.is_number()) else {
                    return missing("user_id");
                };
                let Some(said) = text("text") else { return missing("text") };
                if !state.rows.contains_key(&("user".to_string(), text_of(asked))) {
                    return (422, json!({"error": "no such user"}));
                }
                let mut by = asked.clone();
                if shape.bug == Bug::CommentByAnotherUser {
                    // The user created just before the one asked for.
                    let other = state
                        .rows
                        .iter()
                        .rev()
                        .find(|((kind, id), _)| kind == "user" && *id != text_of(asked))
                        .map(|(_, user)| user["id"].clone());
                    if let Some(other) = other {
                        by = other;
                    }
                }
                let id = issue(&mut state, "comment");
                let comment = json!({"id": id, "text": said, "written_by": by});
                state.rows.insert(("comment".into(), text_of(&id)), comment.clone());
                (201, comment)
            }
            (_, ["comments", id]) => {
                let key = ("comment".to_string(), id.to_string());
                let Some(comment) = state.rows.get(&key).cloned() else {
                    return none;
                };
                match method {
                    "GET" => (200, comment),
                    "DELETE" => {
                        state.rows.remove(&key);
                        (204, Value::Null)
                    }
                    _ => none,
                }
            }
            ("POST", ["todo-lists"]) => {
                let Some(title) = text("title") else { return missing("title") };
                let id = issue(&mut state, "list");
                let list = json!({"id": id, "title": title});
                state.rows.insert(("list".into(), text_of(&id)), list.clone());
                (201, list)
            }
            (_, ["todo-lists", id]) => {
                let key = ("list".to_string(), id.to_string());
                let Some(list) = state.rows.get(&key).cloned() else { return none };
                match method {
                    "GET" => (200, list),
                    "DELETE" => {
                        state.rows.remove(&key);
                        (204, Value::Null)
                    }
                    _ => none,
                }
            }
            ("GET", ["todo-lists", id, "summary"]) => match state.rows.get(&("list".to_string(), id.to_string())) {
                Some(list) => (200, json!({"todoListId": list["id"], "open": 0, "done": 0})),
                None => none,
            },
            // A level: a row with a number of its own, and a property called like the row.
            ("POST", ["levels"]) => {
                let Some(name) = text("name") else { return missing("name") };
                let asked = body.and_then(|b| b.get("level")).and_then(Value::as_i64).unwrap_or(1);
                let id = issue(&mut state, "level");
                let level = json!({
                    "id": id,
                    "name": name,
                    "level": if shape.bug == Bug::LevelOffByOne { asked + 1 } else { asked },
                });
                state.rows.insert(("level".into(), text_of(&id)), level.clone());
                (201, level)
            }
            (_, ["levels", id]) => {
                let key = ("level".to_string(), id.to_string());
                let Some(level) = state.rows.get(&key).cloned() else { return none };
                match method {
                    "GET" => (200, level),
                    "DELETE" => {
                        state.rows.remove(&key);
                        (204, Value::Null)
                    }
                    _ => none,
                }
            }
            // A seat is kept under a key the caller chooses, for a user.
            ("POST", ["seats"]) => {
                let Some(key) = text("key") else { return missing("key") };
                let Some(asked) = body.and_then(|b| b.get("user_id")).filter(|v| v.is_string() || v.is_number()) else {
                    return missing("user_id");
                };
                if !state.rows.contains_key(&("user".to_string(), text_of(asked))) {
                    return (422, json!({"error": "no such user"}));
                }
                let mut user = asked.clone();
                if shape.bug == Bug::SeatOfAnotherUser {
                    // The user created just before the one asked for.
                    let other = state
                        .rows
                        .iter()
                        .rev()
                        .find(|((kind, id), _)| kind == "user" && *id != text_of(asked))
                        .map(|(_, user)| user["id"].clone());
                    if let Some(other) = other {
                        user = other;
                    }
                }
                let seat = json!({"key": key, "user_id": user, "row": 12});
                state.rows.insert(("seat".into(), key.to_string()), seat.clone());
                (201, seat)
            }
            (_, ["seats", key]) => {
                let key = ("seat".to_string(), key.to_string());
                let Some(seat) = state.rows.get(&key).cloned() else { return none };
                match method {
                    "GET" => (200, seat),
                    "DELETE" => {
                        state.rows.remove(&key);
                        (204, Value::Null)
                    }
                    _ => none,
                }
            }
            // An article is kept under a slug the application makes from its title: lower
            // case, with the environment's own separator where the caller wrote a space.
            ("POST", ["articles"]) => {
                let Some(title) = text("title") else { return missing("title") };
                let slug = title.to_lowercase().replace(' ', &shape.separator.unwrap_or('-').to_string());
                let article = json!({"slug": slug, "title": title});
                state.rows.insert(("article".into(), slug), article.clone());
                (201, article)
            }
            (_, ["articles", slug]) => {
                let key = ("article".to_string(), slug.to_string());
                let Some(article) = state.rows.get(&key).cloned() else {
                    return none;
                };
                match method {
                    "GET" => (200, article),
                    "DELETE" => {
                        state.rows.remove(&key);
                        (204, Value::Null)
                    }
                    _ => none,
                }
            }
            // An action that names its thing in the body (as `thing_id`, or as `thing`),
            // answered `201 Created` with the thing.
            ("POST", ["publish"]) => {
                let Some(asked) = body
                    .and_then(|b| b.get("thing_id").or_else(|| b.get("thing")))
                    .filter(|v| v.is_string() || v.is_number())
                else {
                    return missing("thing_id");
                };
                let Some(mut thing) = state.things.get(&text_of(asked)).cloned() else {
                    return (422, json!({"error": "no such thing"}));
                };
                thing["state"] = json!("published");
                if shape.bug == Bug::PublishAnswersAnotherRow {
                    thing["id"] = another_row(shape);
                }
                (201, thing)
            }
            // A vote for a thing: a new row with a number of its own, and nowhere to read it.
            ("POST", ["votes"]) => {
                let Some(asked) = body.and_then(|b| b.get("thing_id")).filter(|v| v.is_string() || v.is_number()) else {
                    return missing("thing_id");
                };
                if !state.things.contains_key(&text_of(asked)) {
                    return (422, json!({"error": "no such thing"}));
                }
                let id = issue(&mut state, "vote");
                (201, json!({"id": id, "stars": 1}))
            }
            // The same, naming the thing in the query.
            ("POST", ["release"]) => {
                let asked = query.iter().find(|(name, _)| name == "thing_id").map(|(_, id)| id.as_str());
                let Some(mut thing) = asked.and_then(|id| state.things.get(id)).cloned() else {
                    return (422, json!({"error": "no such thing"}));
                };
                thing["state"] = json!("released");
                if shape.bug == Bug::PublishAnswersAnotherRow {
                    thing["id"] = another_row(shape);
                }
                (201, thing)
            }
            // A label is kept under a key made from the one the caller chose: lower case, with
            // the environment's own separator where the caller wrote a space.
            ("POST", ["labels"]) => {
                let Some(key) = text("key") else { return missing("key") };
                let key = key.to_lowercase().replace(' ', &shape.separator.unwrap_or('-').to_string());
                let label = json!({"key": key, "colour": text("colour").unwrap_or_default()});
                state.rows.insert(("label".into(), key), label.clone());
                (201, label)
            }
            (_, ["labels", key]) => {
                let key = ("label".to_string(), key.to_string());
                let Some(label) = state.rows.get(&key).cloned() else { return none };
                match method {
                    "GET" => (200, label),
                    "DELETE" => {
                        state.rows.remove(&key);
                        (204, Value::Null)
                    }
                    _ => none,
                }
            }
            // A tag is kept under a key the application makes from its name: a word of its
            // own before it, lower case, and the environment's own separator between the words.
            ("POST", ["tags"]) => {
                let Some(name) = text("name") else { return missing("name") };
                let separator = shape.separator.unwrap_or('-').to_string();
                let key = format!("tag {name}").to_lowercase().replace(' ', &separator);
                let tag = json!({"key": key, "name": name});
                state.rows.insert(("tag".into(), key), tag.clone());
                (201, tag)
            }
            (_, ["tags", key]) => {
                let key = ("tag".to_string(), key.to_string());
                let Some(tag) = state.rows.get(&key).cloned() else { return none };
                match method {
                    "GET" => (200, tag),
                    "DELETE" => {
                        state.rows.remove(&key);
                        (204, Value::Null)
                    }
                    _ => none,
                }
            }
            // An order whose identifier the application writes itself, with a link to it.
            ("POST", ["receipts"]) => {
                let id = issue(&mut state, "receipt");
                (
                    201,
                    json!({"id": id, "status": "pending", "url": format!("/receipts/{}", text_of(&id))}),
                )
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
        let query: Vec<(String, String)> = url
            .query_pairs()
            .map(|(name, value)| (name.into_owned(), value.into_owned()))
            .collect();
        let (status, mut answer) = self.answer_to(side, &request.method, &path, &query, body.as_ref());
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

/// Users, something held for each, what they post and what they comment: every answer below
/// the user refers to it under a member that neither the request nor the kind of resource names.
const BLOG: &str = r##"
openapi: 3.0.3
info: { title: Blog, version: "1" }
paths:
  /users:
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [name], properties: { name: { type: string, example: ada } } } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { $ref: "#/components/schemas/User" } } } } }
  /users/{userId}:
    parameters: [ { name: userId, in: path, required: true, schema: { type: string } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/User" } } } } }
    delete:
      responses: { "204": { description: gone } }
  /users/{userId}/card:
    parameters: [ { name: userId, in: path, required: true, schema: { type: string } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { type: object, properties: { issued_to_id: { type: string }, limit: { type: integer } } } } } } }
  /users/{userId}/badge:
    parameters: [ { name: userId, in: path, required: true, schema: { type: string } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { type: object, properties: { holder: { type: string }, level: { type: integer } } } } } } }
  /users/{userId}/posts:
    parameters: [ { name: userId, in: path, required: true, schema: { type: string } } ]
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [title], properties: { title: { type: string, example: hello } } } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { type: object, properties: { id: { type: string }, title: { type: string }, author_id: { type: string } } } } } } }
  /comments:
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [user_id, text], properties: { user_id: { type: string }, text: { type: string, example: nice } } } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { $ref: "#/components/schemas/Comment" } } } } }
  /comments/{commentId}:
    parameters: [ { name: commentId, in: path, required: true, schema: { type: string } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/Comment" } } } } }
    delete:
      responses: { "204": { description: gone } }
components:
  schemas:
    User: { type: object, properties: { id: { type: string }, name: { type: string } } }
    Comment: { type: object, properties: { id: { type: string }, text: { type: string }, written_by: { type: string } } }
"##;

/// A collection whose name is two words, and a read below an item that names the item the
/// way the collection is named.
const LISTS: &str = r##"
openapi: 3.0.3
info: { title: Lists, version: "1" }
paths:
  /todo-lists:
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [title], properties: { title: { type: string, example: chores } } } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { $ref: "#/components/schemas/List" } } } } }
  /todo-lists/{listId}:
    parameters: [ { name: listId, in: path, required: true, schema: { type: integer } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/List" } } } } }
    delete:
      responses: { "204": { description: gone } }
  /todo-lists/{listId}/summary:
    parameters: [ { name: listId, in: path, required: true, schema: { type: integer } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { type: object, properties: { todoListId: { type: integer }, open: { type: integer }, done: { type: integer } } } } } } }
components:
  schemas:
    List: { type: object, properties: { id: { type: integer }, title: { type: string } } }
"##;

/// Things, and an action on a thing that answers `201 Created` with the thing.
const ACTIONS: &str = r##"
openapi: 3.0.3
info: { title: Actions, version: "1" }
paths:
  /things:
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [name], properties: { name: { type: string, example: widget } } } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { $ref: "#/components/schemas/Thing" } } } } }
  /things/{id}:
    parameters: [ { name: id, in: path, required: true, schema: { type: integer } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/Thing" } } } } }
    delete:
      responses: { "204": { description: gone } }
  /things/{id}/publish:
    parameters: [ { name: id, in: path, required: true, schema: { type: integer } } ]
    post:
      responses: { "201": { description: published, content: { application/json: { schema: { $ref: "#/components/schemas/Thing" } } } } }
components:
  schemas:
    Thing: { type: object, properties: { id: { type: integer }, name: { type: string }, state: { type: string } } }
"##;

/// Labels, kept under a key the application makes from the one the caller chose.
const LABELS: &str = r##"
openapi: 3.0.3
info: { title: Labels, version: "1" }
paths:
  /labels:
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [key], properties: { key: { type: string, example: New Checkout }, colour: { type: string, example: green } } } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { $ref: "#/components/schemas/Label" } } } } }
  /labels/{key}:
    parameters: [ { name: key, in: path, required: true, schema: { type: string } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/Label" } } } } }
    delete:
      responses: { "204": { description: gone } }
components:
  schemas:
    Label: { type: object, properties: { key: { type: string }, colour: { type: string } } }
"##;

/// Things again, described with one schema for what is sent and what is answered: the request
/// carries an `id`, which the application disregards.
const KEPT: &str = r##"
openapi: 3.0.3
info: { title: Kept, version: "1" }
paths:
  /things:
    post:
      requestBody: { required: true, content: { application/json: { schema: { $ref: "#/components/schemas/Thing" } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { $ref: "#/components/schemas/Thing" } } } } }
  /things/{id}:
    parameters: [ { name: id, in: path, required: true, schema: { type: integer } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/Thing" } } } } }
    delete:
      responses: { "204": { description: gone } }
  /things/{id}/publish:
    parameters: [ { name: id, in: path, required: true, schema: { type: integer } } ]
    post:
      responses: { "201": { description: published, content: { application/json: { schema: { $ref: "#/components/schemas/Thing" } } } } }
components:
  schemas:
    Thing: { type: object, required: [id, name], properties: { id: { type: integer, example: 1 }, name: { type: string, example: widget } } }
"##;

/// Levels: rows that carry a number called like the row, `level`, which the caller sets.
const LEVELS: &str = r##"
openapi: 3.0.3
info: { title: Levels, version: "1" }
paths:
  /levels:
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [name], properties: { name: { type: string, example: gold }, level: { type: integer, example: 3 } } } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { $ref: "#/components/schemas/Level" } } } } }
  /levels/{id}:
    parameters: [ { name: id, in: path, required: true, schema: { type: integer } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/Level" } } } } }
    delete:
      responses: { "204": { description: gone } }
components:
  schemas:
    Level: { type: object, properties: { id: { type: integer }, name: { type: string }, level: { type: integer } } }
"##;

/// Users, and seats kept under a key the caller chooses, each for a user.
const SEATS: &str = r##"
openapi: 3.0.3
info: { title: Seats, version: "1" }
paths:
  /users:
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [name], properties: { name: { type: string, example: ada } } } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { type: object, properties: { id: { type: string }, name: { type: string } } } } } } }
  /users/{userId}:
    parameters: [ { name: userId, in: path, required: true, schema: { type: string } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { type: object, properties: { id: { type: string }, name: { type: string } } } } } } }
    delete:
      responses: { "204": { description: gone } }
  /seats:
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [key, user_id], properties: { key: { type: string, example: front-left }, user_id: { type: string } } } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { $ref: "#/components/schemas/Seat" } } } } }
  /seats/{key}:
    parameters: [ { name: key, in: path, required: true, schema: { type: string } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/Seat" } } } } }
    delete:
      responses: { "204": { description: gone } }
components:
  schemas:
    Seat: { type: object, properties: { key: { type: string }, user_id: { type: string }, row: { type: integer } } }
"##;

/// Articles, kept under a slug the application makes from the title the caller sent.
const ARTICLES: &str = r##"
openapi: 3.0.3
info: { title: Articles, version: "1" }
paths:
  /articles:
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [title], properties: { title: { type: string, example: New Checkout } } } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { $ref: "#/components/schemas/Article" } } } } }
  /articles/{slug}:
    parameters: [ { name: slug, in: path, required: true, schema: { type: string } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/Article" } } } } }
    delete:
      responses: { "204": { description: gone } }
components:
  schemas:
    Article: { type: object, properties: { slug: { type: string }, title: { type: string } } }
"##;

/// Tags, kept under a key the application makes from the name that was sent, with a word of
/// its own before it.
const TAGS: &str = r##"
openapi: 3.0.3
info: { title: Tags, version: "1" }
paths:
  /tags:
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [name], properties: { name: { type: string, example: New Checkout } } } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { $ref: "#/components/schemas/Tag" } } } } }
  /tags/{key}:
    parameters: [ { name: key, in: path, required: true, schema: { type: string } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/Tag" } } } } }
    delete:
      responses: { "204": { description: gone } }
components:
  schemas:
    Tag: { type: object, properties: { key: { type: string }, name: { type: string } } }
"##;

/// Things, two actions that name their thing outside the address, in the body and in the
/// query, and answer `201 Created` with the thing, and a vote for a thing, which is a new row
/// with no address of its own.
const NAMED_ACTIONS: &str = r##"
openapi: 3.0.3
info: { title: Named actions, version: "1" }
paths:
  /things:
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [name], properties: { name: { type: string, example: widget } } } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { $ref: "#/components/schemas/Thing" } } } } }
  /things/{id}:
    parameters: [ { name: id, in: path, required: true, schema: { type: integer } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/Thing" } } } } }
    delete:
      responses: { "204": { description: gone } }
  /publish:
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [thing_id], properties: { thing_id: { type: integer } } } } } }
      responses: { "201": { description: published, content: { application/json: { schema: { $ref: "#/components/schemas/Thing" } } } } }
  /release:
    post:
      parameters: [ { name: thing_id, in: query, required: true, schema: { type: integer } } ]
      responses: { "201": { description: released, content: { application/json: { schema: { $ref: "#/components/schemas/Thing" } } } } }
  /votes:
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [thing_id], properties: { thing_id: { type: integer } } } } } }
      responses: { "201": { description: counted, content: { application/json: { schema: { type: object, properties: { id: { type: integer }, stars: { type: integer } } } } } } }
components:
  schemas:
    Thing: { type: object, properties: { id: { type: integer }, name: { type: string }, state: { type: string } } }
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
    execute_with(&config(), scenarios, app).await
}

async fn execute_with(config: &Config, scenarios: &[Scenario], app: &Arc<App>) -> Value {
    let report: Report = run(config, scenarios, app, &RunOptions::default(), &CancellationToken::new(), &|_| {})
        .await
        .unwrap();
    serde_json::to_value(&report).unwrap()
}

/// The default configuration with `more` added to it.
fn config_with(more: &str) -> Config {
    let raw = format!(
        "version: 1\nenvironments:\n  baseline: {{ url: \"http://127.0.0.1:1\" }}\n  candidate: {{ url: \"http://127.0.0.1:2\" }}\n{more}"
    );
    Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap()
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

/// The scenarios that sent `route` (`POST /things`; `PUT /things/*` for any item, `*` being
/// any one segment).
fn made<'a>(report: &'a Value, route: &str) -> Vec<&'a Value> {
    let (method, pattern) = route.split_once(' ').unwrap();
    let matches = |url: &str| {
        let path = url::Url::parse(url).map(|u| u.path().to_string()).unwrap_or_default();
        let (wanted, sent): (Vec<&str>, Vec<&str>) = (pattern.split('/').collect(), path.split('/').collect());
        wanted.len() == sent.len() && wanted.iter().zip(&sent).all(|(w, s)| *w == "*" && !s.is_empty() || w == s)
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

/// F01 — the identifier inside the address of the created resource is the same address,
/// whatever the identifier is. Inside any other text, its JSON type decides: a text
/// (`thing_00000100`, or the short word `k100`) that stands as a word of its own is the
/// created thing quoted, each environment quoting its own; a number (`100`) may be the
/// sentence quoting what was created or a count that happens to match, which is neither a
/// match nor a change. Another sentence is a change either way.
#[tokio::test]
async fn a_created_identifier_is_honoured_in_its_own_address_and_not_in_other_text() {
    for form in ["number", "text", "word"] {
        let (b, c) = match form {
            "text" => (SAME.text(), SAME.first(500).text()),
            "word" => (SAME.words(), SAME.first(500).words()),
            _ => (SAME, SAME.first(500)),
        };
        let scenarios: Vec<Scenario> = generated(DESCRIPTION)
            .into_iter()
            .filter(|s| s.name == "POST /things · valid request")
            .collect();
        // `self` is `/things/100` against `/things/500`: the address of what was created.
        let app = App::new(b, c);
        let report = execute(&scenarios, &app).await;
        let valid = named(&report, "POST /things · valid request");
        assert_eq!(outcome(valid), "unchanged", "{form}: {}", summary(&[valid]));
        assert_eq!(valid["equivalence"], "verified");
        // `note` is `thing 100 was stored`: a sentence, not an address.
        let app = App::new(b.note(), c.note());
        let report = execute(&scenarios, &app).await;
        let valid = named(&report, "POST /things · valid request");
        match form {
            // `thing thing_00000100 was stored` against `thing thing_00000500 was stored`,
            // and `thing k100 was stored` against `thing k500 was stored`.
            "text" | "word" => {
                assert_eq!(outcome(valid), "unchanged", "{form}: {}", summary(&[valid]));
                assert_eq!(valid["equivalence"], "verified", "{form}");
            }
            // `thing 100 was stored` against `thing 500 was stored`.
            _ => {
                assert_eq!(
                    differences(valid),
                    [
                        "request value_changed $.note (unsettled)",
                        "read-back value_changed $.note (unsettled)"
                    ],
                    "{}",
                    summary(&[valid])
                );
                assert_eq!(outcome(valid), "inconclusive:identity_unresolved");
                assert_ne!(valid["equivalence"], "verified");
                let reason = valid["reason"].as_str().unwrap();
                assert!(reason.contains("$.note") && reason.contains("nothing ties"), "{reason}");
                let message = valid["steps"][0]["differences"][0]["message"].as_str().unwrap();
                assert!(
                    message.contains("one text in both environments but for the identifiers"),
                    "{message}"
                );
            }
        }
        // A sentence that says something else is a change, whatever it quotes.
        let app = App::faulted(b.note(), c.note(), ("POST /things", another_sentence));
        let report = execute(&scenarios, &app).await;
        let valid = named(&report, "POST /things · valid request");
        assert_eq!(outcome(valid), "changed", "{form}: {}", summary(&[valid]));
        assert!(
            differences(valid).contains(&"request value_changed $.note".to_string()),
            "{form}: {:?}",
            differences(valid)
        );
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

// ───────────────────────────── F01: references to what was created ─────────────────────────────

fn another_author(answer: &mut Value) {
    answer["written_by"] = json!("0ca4d1d0-0000-4000-8000-00000000beef");
}
fn author_with_a_letter_more(answer: &mut Value) {
    answer["written_by"] = json!(format!("{}x", text_of(&answer["written_by"])));
}
fn author_as_a_number(answer: &mut Value) {
    answer["written_by"] = json!(0);
}

/// F01 — what must still hold: the same code on both sides, in an application that issues
/// random identifiers. A later answer refers to the resource the scenario created under a
/// member that is neither the one the request sent it in nor named for its kind
/// (`written_by`, `issued_to_id`, `holder`, `author_id` for a user). Each environment answers
/// with the identifier it issued, and a text of that length names one thing wherever it
/// stands: it is the same resource, not a change, and a different identifier at the same
/// member is still found.
#[tokio::test]
async fn a_reference_under_any_member_is_the_created_resource_where_identifiers_are_random() {
    let app = App::new(SAME.random(), SAME.random());
    let report = execute(&generated(BLOG), &app).await;
    for scenario in scenarios(&report) {
        assert_ne!(scenario["outcome"], "changed", "{}", summary(&[scenario]));
    }
    for name in [
        "POST /comments · valid request",
        "GET /comments/{commentId} · valid request",
        "GET /users/{userId}/card · valid request",
        "GET /users/{userId}/badge · valid request",
    ] {
        let scenario = named(&report, name);
        assert_eq!(outcome(scenario), "unchanged", "{}", summary(&[scenario]));
        assert_eq!(scenario["equivalence"], "verified", "{name}");
    }
    // The post has no address to be read back at, so its own identifier stays unsettled; its
    // author is the user this scenario created, and is no difference at all.
    let post = named(&report, "POST /users/{userId}/posts · valid request");
    assert_eq!(differences(post), ["request value_changed $.id (unsettled)"]);

    // A reference to another resource is still found: the candidate attributes the comment
    // to the user created before the one the request named.
    let app = App::new(SAME.random(), SAME.random().bug(Bug::CommentByAnotherUser));
    for side in [Side::Baseline, Side::Candidate] {
        app.answer(side, "POST", "/users", Some(&json!({"name": "earlier"})));
    }
    let report = execute(&generated(BLOG), &app).await;
    for name in ["POST /comments · valid request", "GET /comments/{commentId} · valid request"] {
        let scenario = named(&report, name);
        assert_eq!(outcome(scenario), "changed", "{}", summary(&[scenario]));
        assert!(
            differences(scenario).iter().any(|d| d.ends_with("value_changed $.written_by")),
            "{:?}",
            differences(scenario)
        );
    }

    // And so are the rig's faults at the reference itself.
    for plant in [another_author as fn(&mut Value), author_with_a_letter_more, author_as_a_number] {
        let app = App::faulted(SAME.random(), SAME.random(), ("POST /comments", plant));
        let report = execute(&generated(BLOG), &app).await;
        let involved = made(&report, "POST /comments");
        assert_eq!(verdict(&involved), "detected", "{}", summary(&involved));
    }
}

/// F01 — a member named for the kind of resource refers to it however the two words of the
/// kind are joined: `todoListId` for what `POST /todo-lists` creates, between environments
/// that number independently.
#[tokio::test]
async fn a_member_named_for_a_kind_of_two_words_refers_to_it() {
    let app = App::new(SAME, SAME.first(500));
    let report = execute(&generated(LISTS), &app).await;
    let read = named(&report, "GET /todo-lists/{listId}/summary · valid request");
    assert_eq!(outcome(read), "unchanged", "{}", summary(&[read]));
    assert_eq!(read["equivalence"], "verified");
}

/// F01 — where the identifiers are numbers, a number names a resource only relative to a
/// kind. The same answers as above, between environments that number independently: each
/// environment answers with exactly the identifier its request carried, under a member
/// nothing ties to users (`issued_to_id`, `holder`, `written_by`). That is a reference to
/// the created user, or two unrelated rows with the same numbers: neither equal nor a
/// change, and the scenario says so.
#[tokio::test]
async fn a_numbered_reference_nothing_ties_to_the_created_resource_is_unsettled_and_says_so() {
    let app = App::new(SAME, SAME.first(500));
    let report = execute(&generated(BLOG), &app).await;
    for scenario in scenarios(&report) {
        assert_ne!(scenario["outcome"], "changed", "{}", summary(&[scenario]));
    }
    for (name, step, member) in [
        ("GET /users/{userId}/card · valid request", 1, "issued_to_id"),
        ("GET /users/{userId}/badge · valid request", 1, "holder"),
        ("GET /comments/{commentId} · valid request", 2, "written_by"),
    ] {
        let scenario = named(&report, name);
        assert_eq!(outcome(scenario), "inconclusive:identity_unresolved", "{}", summary(&[scenario]));
        assert_eq!(
            differences(scenario),
            [format!("request value_changed $.{member} (unsettled)")],
            "{name}"
        );
        let reason = scenario["reason"].as_str().unwrap();
        assert!(reason.contains("created") && reason.contains(&format!("$.{member}")), "{reason}");
        assert!(reason.contains("nothing ties"), "{reason}");
        let message = scenario["steps"][step]["differences"][0]["message"].as_str().unwrap();
        assert!(message.contains("this scenario created"), "{message}");
    }
}

/// F01 — a created pair is not applied to another resource's identifier inside the answer.
/// Things are numbered from 3 and from 4. The thing that is read back carries a part and a
/// maker, each with an identifier of its own: 3 in the baseline and, by a fault, 4 in the
/// candidate, which are exactly the two identifiers of the thing. Those are not the thing's
/// identifier, and are not settled by it.
#[tokio::test]
async fn another_resources_identifier_inside_the_answer_is_not_the_created_one() {
    let only: Vec<Scenario> = generated(DESCRIPTION)
        .into_iter()
        .filter(|s| s.name == "POST /things · valid request")
        .collect();
    // Without the fault: the thing is 3 and 4, its part and maker are 3 in both.
    let app = App::new(SAME.first(3).part(3), SAME.first(4).part(3));
    let report = execute(&only, &app).await;
    let valid = named(&report, "POST /things · valid request");
    assert_eq!(outcome(valid), "unchanged", "{}", summary(&[valid]));
    assert_eq!(valid["equivalence"], "verified");

    let app = App::new(SAME.first(3).part(3), SAME.first(4).part(4));
    let report = execute(&only, &app).await;
    let valid = named(&report, "POST /things · valid request");
    assert_eq!(valid["steps"][0]["extracted"]["baseline"]["created_thing_id"], 3);
    assert_eq!(valid["steps"][0]["extracted"]["candidate"]["created_thing_id"], 4);
    assert_ne!(valid["outcome"], "unchanged", "{}", summary(&[valid]));
    assert_eq!(
        differences(valid),
        [
            "read-back value_changed $.parts[0].id (unsettled)",
            "read-back value_changed $.maker.id (unsettled)"
        ]
    );
    assert_eq!(outcome(valid), "inconclusive:identity_unresolved");
    let reason = valid["reason"].as_str().unwrap();
    assert!(reason.contains("nothing ties"), "{reason}");
}

fn the_baselines_number(answer: &mut Value) {
    answer["id"] = json!(3);
}

/// F01 — an environment is held to the identifier it issued also where the wrong identifier
/// it answers with happens to be the other environment's. Things are numbered from 3 and
/// from 4; the candidate is asked for the thing it created, 4, and answers it under 3. The
/// two answers then hold the same number, and that is not agreement: the baseline answered
/// with the identifier it was asked for and the candidate did not.
#[tokio::test]
async fn two_answers_that_agree_where_each_was_to_give_its_own_identifier_are_a_change() {
    let only: Vec<Scenario> = generated(DESCRIPTION)
        .into_iter()
        .filter(|s| s.name == "POST /things · valid request")
        .collect();
    let app = App::faulted(SAME.first(3), SAME.first(4), ("GET /things/4", the_baselines_number));
    let report = execute(&only, &app).await;
    let valid = named(&report, "POST /things · valid request");
    assert_eq!(valid["steps"][0]["extracted"]["baseline"]["created_thing_id"], 3);
    assert_eq!(valid["steps"][0]["extracted"]["candidate"]["created_thing_id"], 4);
    assert_eq!(outcome(valid), "changed", "{}", summary(&[valid]));
    assert_eq!(differences(valid), ["read-back value_changed $.id"]);
    let message = valid["steps"][1]["differences"][0]["message"].as_str().unwrap();
    assert!(message.contains("the candidate was asked"), "{message}");

    // The same where the identifier comes back under the member the scenario sent it in:
    // customers are numbered from 4 and from 5, one exists already in each, and the candidate
    // attaches the order to that earlier customer, whose number is the one the baseline was
    // sent. Both answers say `customer_id: 5`; only the baseline was sent 5.
    let app = App::new(SAME.customers(4), SAME.customers(5).bug(Bug::OrderOfAnotherCustomer));
    for side in [Side::Baseline, Side::Candidate] {
        app.answer(side, "POST", "/customers", Some(&json!({"name": "earlier"})));
    }
    let scenarios: Vec<Scenario> = generated(ORDERS)
        .into_iter()
        .filter(|s| s.name == "POST /orders · valid request")
        .collect();
    let report = execute(&scenarios, &app).await;
    let valid = named(&report, "POST /orders · valid request");
    assert_eq!(
        valid["steps"][0]["extracted"]["baseline"]["customer_id"], 5,
        "{}",
        valid["steps"][0]
    );
    assert_eq!(valid["steps"][0]["extracted"]["candidate"]["customer_id"], 6);
    assert_eq!(outcome(valid), "changed", "{}", summary(&[valid]));
    assert!(
        differences(valid).contains(&"request value_changed $.customer_id".to_string()),
        "{:?}",
        differences(valid)
    );
    // And where the order is read back by a later request, which sent no customer: both
    // environments say `customer_id: 5`, and the order was created for 5 in the baseline only.
    let scenarios: Vec<Scenario> = generated(ORDERS)
        .into_iter()
        .filter(|s| s.name == "GET /orders/{id} · valid request")
        .collect();
    let app = App::new(SAME.customers(4), SAME.customers(5).bug(Bug::OrderOfAnotherCustomer));
    for side in [Side::Baseline, Side::Candidate] {
        app.answer(side, "POST", "/customers", Some(&json!({"name": "earlier"})));
    }
    let report = execute(&scenarios, &app).await;
    let read = named(&report, "GET /orders/{id} · valid request");
    assert_eq!(outcome(read), "changed", "{}", summary(&[read]));
    assert_eq!(differences(read), ["request value_changed $.customer_id"]);
}

/// F71 — identity the user stated is decision D1's third class, and an automatic reading of a
/// lone `201 Created` does not come before it. A single request creates a receipt; the user
/// has stated which two identifiers are the same receipt. The stated pair settles it, and a
/// candidate that answers with another identifier than the stated one has changed.
#[tokio::test]
async fn identity_the_user_stated_comes_before_a_lone_create() {
    let calls = parse_requests(
        "requests:\n  - name: create a receipt\n    method: POST\n    path: /receipts\n    body: { total: 12 }\n",
        Path::new("calls.yaml"),
        "calls.yaml",
    )
    .unwrap();
    let stated =
        config_with("identity:\n  map:\n    - { name: first receipt, baseline: \"receipt_00000100\", candidate: \"receipt_00000500\" }\n");

    // Nothing stated: each environment issued its own, nothing confirms either, and the link
    // to the receipt is as unsettled as its identifier.
    let app = App::new(SAME.text(), SAME.first(500).text());
    let report = execute(&calls, &app).await;
    let only = &scenarios(&report)[0];
    assert_eq!(outcome(only), "inconclusive:identity_unresolved", "{}", summary(&[only]));
    assert_eq!(
        differences(only),
        ["request value_changed $.id (unsettled)", "request value_changed $.url (unsettled)"]
    );

    // The pair is stated: verified correspondence, counted as stated identity.
    let app = App::new(SAME.text(), SAME.first(500).text());
    let report = execute_with(&stated, &calls, &app).await;
    let only = &scenarios(&report)[0];
    assert_eq!(outcome(only), "unchanged", "{}", summary(&[only]));
    assert_eq!(only["equivalence"], "verified");
    assert!(
        only["steps"][0]["normalized"]["identity"].as_u64().unwrap_or(0) > 0,
        "{}",
        only["steps"][0]
    );
    assert!(only["steps"][0]["normalized"]["created"].is_null(), "{}", only["steps"][0]);

    // The candidate answers with an identifier the stated pair contradicts: a change.
    let app = App::new(SAME.text(), SAME.first(900).text());
    let report = execute_with(&stated, &calls, &app).await;
    let only = &scenarios(&report)[0];
    assert_eq!(outcome(only), "changed", "{}", summary(&[only]));
    assert!(
        differences(only).contains(&"request value_changed $.id".to_string()),
        "{:?}",
        differences(only)
    );
}

/// F71 — what a lone create yields to is a pair established for that very identifier, not
/// whatever else is known about a number. Both environments list the same two things, 3 and
/// 4; a lone request then creates an event, numbered 3 in the baseline and 4 in the
/// candidate. That 3 is also a thing both environments hold says nothing about the event:
/// it is still the identifier a request created, unconfirmed, and not a change.
#[tokio::test]
async fn a_lone_create_is_not_judged_by_another_resources_number() {
    let app = App::new(SAME.first(3), SAME.first(3));
    for side in [Side::Baseline, Side::Candidate] {
        for name in ["first", "second"] {
            app.answer(side, "POST", "/things", Some(&json!({"name": name})));
        }
    }
    // The candidate has issued one event already: its next is 4 where the baseline's is 3.
    app.answer(Side::Candidate, "POST", "/events", Some(&json!({"kind": "earlier"})));
    let scenarios: Vec<Scenario> = generated(DESCRIPTION)
        .into_iter()
        .filter(|s| s.name == "GET /things · valid request" || s.name == "POST /events · valid request")
        .collect();
    assert_eq!(scenarios.len(), 2);
    let report = execute(&scenarios, &app).await;
    assert_eq!(outcome(named(&report, "GET /things · valid request")), "unchanged");
    let valid = named(&report, "POST /events · valid request");
    assert_eq!(valid["steps"][0]["baseline"]["response"]["body"]["id"], 3, "{}", valid["steps"][0]);
    assert_eq!(valid["steps"][0]["candidate"]["response"]["body"]["id"], 4);
    assert_eq!(outcome(valid), "inconclusive:identity_unresolved", "{}", summary(&[valid]));
    assert_eq!(differences(valid), ["request value_changed $.id (unsettled)"]);
    let reason = valid["reason"].as_str().unwrap();
    assert!(reason.contains("created") && reason.contains("confirm"), "{reason}");
}

/// F71 — the reading of a lone `201 Created` is that each environment issued an identifier of
/// its own. It does not hold for an action on a thing the scenario created, answered 201 by
/// both, where the candidate answers with another row's identifier. The description says
/// what the action answers with: the same named schema as the read of one thing, so a thing.
/// Of one kind of resource no new row has the identifier of a row that exists, so the
/// baseline answered with the thing it was addressed to and the candidate with another: a
/// change, whatever the identifiers are (numbers, texts, random texts), and whether the two
/// environments number alike or not.
#[tokio::test]
async fn an_action_answered_201_under_another_rows_identifier_is_a_change() {
    let name = "POST /things/{id}/publish · valid request";
    for (b, c) in [
        (SAME, SAME),
        (SAME, SAME.first(500)),
        (SAME.text(), SAME.text()),
        (SAME.text(), SAME.first(500).text()),
        (SAME.words(), SAME.first(500).words()),
        (SAME.padded(), SAME.first(500).padded()),
        (SAME.random(), SAME.random()),
    ] {
        let app = App::new(b, c.bug(Bug::PublishAnswersAnotherRow));
        let report = execute(&generated(ACTIONS), &app).await;
        let publish = named(&report, name);
        let form = format!(
            "text {}, words {}, padded {}, random {}, candidate numbering from {}",
            b.text, b.words, b.padded, b.random, c.first
        );
        assert_eq!(outcome(publish), "changed", "{form}: {}", summary(&[publish]));
        assert_eq!(differences(publish), ["request value_changed $.id"], "{form}");
        let step = publish["steps"].as_array().unwrap().iter().find(|s| s["id"] == "request").unwrap();
        let message = step["differences"][0]["message"].as_str().unwrap();
        assert!(message.contains("the candidate was asked"), "{form}: {message}");
        assert_eq!(verdict(&made(&report, "POST /things/*/publish")), "detected", "{form}");
    }
    // Without the regression, identical copies are unchanged; and where the two number
    // independently each answers with the thing it was addressed to, which is the thing this
    // scenario created.
    for (b, c) in [(SAME, SAME), (SAME.text(), SAME.text()), (SAME.random(), SAME.random())] {
        let app = App::new(b, c);
        let report = execute(&generated(ACTIONS), &app).await;
        assert_eq!(outcome(named(&report, name)), "unchanged", "random {}, text {}", b.random, b.text);
    }
    for (b, c) in [(SAME, SAME.first(500)), (SAME.words(), SAME.first(500).words())] {
        let app = App::new(b, c);
        let report = execute(&generated(ACTIONS), &app).await;
        let publish = named(&report, name);
        assert_eq!(outcome(publish), "unchanged", "words {}: {}", b.words, summary(&[publish]));
        assert_eq!(publish["equivalence"], "verified", "words {}", b.words);
    }
}

/// F01 — a key the caller chose is the caller's however each environment writes it. Both
/// make `New Checkout` into a key of their own, the baseline with a hyphen and the candidate
/// with an underscore: neither answers exactly what it was sent, both answer what was sent
/// give or take its capitals and separators, and the two are compared, not paired. An
/// identifier the application issues whatever the request carried is still a created one.
#[tokio::test]
async fn a_key_both_environments_derive_from_what_was_sent_is_compared_not_paired() {
    let app = App::new(SAME, SAME.separator('_'));
    let report = execute(&generated(LABELS), &app).await;
    let valid = named(&report, "POST /labels · valid request");
    assert_eq!(valid["steps"][0]["extracted"]["baseline"]["created_label_id"], "new-checkout");
    assert_eq!(valid["steps"][0]["extracted"]["candidate"]["created_label_id"], "new_checkout");
    assert_eq!(outcome(valid), "changed", "{}", summary(&[valid]));
    assert!(
        differences(valid).contains(&"request value_changed $.key".to_string()),
        "{:?}",
        differences(valid)
    );

    // The same derivation in both: nothing differs, nothing is paired.
    let app = App::new(SAME, SAME);
    let report = execute(&generated(LABELS), &app).await;
    let valid = named(&report, "POST /labels · valid request");
    assert_eq!(outcome(valid), "unchanged", "{}", summary(&[valid]));
    assert_eq!(valid["equivalence"], "observed");

    // The request carries an `id` the application disregards: what comes back is issued by
    // each environment, and is the created identifier.
    let app = App::new(SAME, SAME.first(500));
    let report = execute(&generated(KEPT), &app).await;
    let valid = named(&report, "POST /things · valid request");
    assert_eq!(valid["steps"][0]["baseline"]["request"]["body"]["id"], 1);
    assert_eq!(outcome(valid), "unchanged", "{}", summary(&[valid]));
    assert_eq!(valid["equivalence"], "verified");
    // That the scenario sent an `id` of its own says nothing about an `id` that comes back
    // as neither environment was sent it: the action's answer is the thing it was addressed
    // to, by the description, and holds the two created identifiers.
    let publish = named(&report, "POST /things/{id}/publish · valid request");
    assert_eq!(outcome(publish), "unchanged", "{}", summary(&[publish]));
    assert_eq!(publish["equivalence"], "verified");
}

// ───────────────────────────── F01: what a name alone does not say ─────────────────────────────

/// F01 — the same code on both sides, rows numbered out of step. A level carries a number
/// called `level`, like the row: the caller sets it, and it is the same in both environments.
/// That it happens to be the number of the row one environment issued does not make two equal
/// answers a change, in this run or in the next, when the rows have other numbers.
#[tokio::test]
async fn two_equal_values_under_a_member_called_like_the_resource_are_equal() {
    for (first_b, first_c) in [(3, 4), (4, 3), (2, 3), (3, 3)] {
        let app = App::new(SAME.first(first_b), SAME.first(first_c));
        // Twice against the same two environments: the rows move on, the outcomes do not.
        let mut seen: Option<Vec<String>> = None;
        for run in 0..2 {
            let report = execute(&generated(LEVELS), &app).await;
            for scenario in scenarios(&report) {
                assert_eq!(
                    scenario["outcome"],
                    "unchanged",
                    "rows from {first_b} and {first_c}, run {run}: {}",
                    summary(&[scenario])
                );
            }
            let outcomes: Vec<String> = scenarios(&report)
                .iter()
                .map(|s| format!("{} = {}", s["id"].as_str().unwrap(), outcome(s)))
                .collect();
            match &seen {
                Some(first) => assert_eq!(first, &outcomes),
                None => seen = Some(outcomes),
            }
        }
    }
    // The valid create answered `level: 3` in both, where the baseline's row is 3.
    let app = App::new(SAME.first(3), SAME.first(4));
    let only: Vec<Scenario> = generated(LEVELS)
        .into_iter()
        .filter(|s| s.name == "POST /levels · valid request")
        .collect();
    let report = execute_with(&config_with("report:\n  include_unchanged_bodies: true\n"), &only, &app).await;
    let valid = named(&report, "POST /levels · valid request");
    for step in [0, 1] {
        let body = |side: &str| valid["steps"][step][side]["response"]["body"].clone();
        assert_eq!(body("baseline"), json!({"id": 3, "name": "gold", "level": 3}), "step {step}");
        assert_eq!(body("candidate"), json!({"id": 4, "name": "gold", "level": 3}), "step {step}");
    }
    assert_eq!(outcome(valid), "unchanged", "{}", summary(&[valid]));
    assert_eq!(valid["equivalence"], "verified");
}

/// F01 — the mirror image: the candidate stores a level one higher than it was asked for. The
/// rows are 3 and 4, the level was sent as 3 and comes back as 3 and as 4. That is the
/// scenario's own value changed by the candidate, not the pair of rows, although the member
/// is called like the resource.
#[tokio::test]
async fn a_value_the_scenario_sent_is_not_the_created_pair_under_a_member_called_like_the_resource() {
    let only: Vec<Scenario> = generated(LEVELS)
        .into_iter()
        .filter(|s| s.name == "POST /levels · valid request")
        .collect();
    let app = App::new(SAME.first(3), SAME.first(4).bug(Bug::LevelOffByOne));
    let report = execute_with(&config_with("report:\n  include_unchanged_bodies: true\n"), &only, &app).await;
    let valid = named(&report, "POST /levels · valid request");
    assert_eq!(valid["steps"][0]["baseline"]["request"]["body"]["level"], 3);
    assert_eq!(
        valid["steps"][1]["baseline"]["response"]["body"],
        json!({"id": 3, "name": "gold", "level": 3})
    );
    assert_eq!(
        valid["steps"][1]["candidate"]["response"]["body"],
        json!({"id": 4, "name": "gold", "level": 4})
    );
    assert_eq!(outcome(valid), "changed", "{}", summary(&[valid]));
    assert_eq!(
        differences(valid),
        ["request value_changed $.level", "read-back value_changed $.level"]
    );
}

// ───────────────────────────── F01: a resource under a key the caller chose ─────────────────────────────

/// F01 — a seat is created under a key the caller chose, for a user this scenario created,
/// and is read back by its key. The key is nobody's identifier; the seat was still created
/// from the user, and its `user_id` is that user in each environment: the same code on both
/// sides is not a change, with random identifiers and with rows numbered out of step, and a
/// seat given to another user is found.
#[tokio::test]
async fn a_resource_under_a_key_the_caller_chose_refers_to_what_it_was_created_from() {
    let names = ["POST /seats · valid request", "GET /seats/{key} · valid request"];
    for (b, c) in [(SAME.random(), SAME.random()), (SAME, SAME.first(500))] {
        let app = App::new(b, c);
        let report = execute(&generated(SEATS), &app).await;
        for scenario in scenarios(&report) {
            assert_ne!(scenario["outcome"], "changed", "random {}: {}", b.random, summary(&[scenario]));
        }
        for name in names {
            let scenario = named(&report, name);
            assert_eq!(outcome(scenario), "unchanged", "random {}: {}", b.random, summary(&[scenario]));
            assert_eq!(scenario["equivalence"], "verified", "random {}: {name}", b.random);
        }
        // The seat that was read by its key holds each environment's own user, and that
        // was counted as the user this scenario created.
        let read = named(&report, "GET /seats/{key} · valid request");
        let last = read["steps"]
            .as_array()
            .unwrap()
            .iter()
            .find(|step| step["id"] == "request")
            .unwrap();
        assert!(
            last["baseline"]["request"]["url"].as_str().unwrap().ends_with("/seats/front-left"),
            "{last}"
        );
        assert_eq!(last["normalized"]["created"], 1, "{last}");

        // A seat given to the user created before the one the request named.
        let app = App::new(b, c.bug(Bug::SeatOfAnotherUser));
        for side in [Side::Baseline, Side::Candidate] {
            app.answer(side, "POST", "/users", Some(&json!({"name": "earlier"})));
        }
        let report = execute(&generated(SEATS), &app).await;
        for name in names {
            let scenario = named(&report, name);
            assert_eq!(outcome(scenario), "changed", "random {}: {}", b.random, summary(&[scenario]));
            assert!(
                differences(scenario).iter().any(|d| d.ends_with("value_changed $.user_id")),
                "{:?}",
                differences(scenario)
            );
        }
    }
}

// ───────────────────────────── F01: a key made from another member ─────────────────────────────

/// F01 — a key the application makes from another member of what was sent is the caller's
/// text as much as one it was sent under the same member. An article is kept under a slug
/// made from its title; the baseline writes `new-checkout` and the candidate `new_checkout`.
/// Neither issued an identifier: the two slugs are compared, not paired.
#[tokio::test]
async fn a_key_made_from_another_member_of_the_request_is_compared_not_paired() {
    let app = App::new(SAME, SAME.separator('_'));
    let report = execute(&generated(ARTICLES), &app).await;
    let valid = named(&report, "POST /articles · valid request");
    assert_eq!(valid["steps"][0]["baseline"]["request"]["body"]["title"], "New Checkout");
    assert_eq!(valid["steps"][0]["extracted"]["baseline"]["created_article_id"], "new-checkout");
    assert_eq!(valid["steps"][0]["extracted"]["candidate"]["created_article_id"], "new_checkout");
    assert_eq!(outcome(valid), "changed", "{}", summary(&[valid]));
    assert_eq!(
        differences(valid),
        ["request value_changed $.slug", "read-back value_changed $.slug"]
    );
    assert_eq!(verdict(&made(&report, "POST /articles")), "detected");

    // The same derivation in both: nothing differs, nothing is paired.
    let app = App::new(SAME, SAME);
    let report = execute(&generated(ARTICLES), &app).await;
    for scenario in scenarios(&report) {
        assert_eq!(scenario["outcome"], "unchanged", "{}", summary(&[scenario]));
    }
    let valid = named(&report, "POST /articles · valid request");
    assert_eq!(valid["equivalence"], "observed");
}

// ───────────────────────────── F01: an identifier inside a text ─────────────────────────────

fn another_sentence(answer: &mut Value) {
    let note = answer["note"].as_str().unwrap().replace("was stored", "was kept");
    answer["note"] = json!(note);
}
fn a_sentence_about_another_thing(answer: &mut Value) {
    answer["note"] = json!("thing 0ca4d1d0-0000-4000-8000-00000000beef was stored");
}

/// F01 — the same code on both sides, random identifiers. A thing carries a sentence that
/// quotes its identifier, each environment its own. A text of that length names one thing
/// wherever it stands, also inside a text: the two sentences are one sentence, and not a
/// change. Another sentence, and a sentence about another thing, still are.
#[tokio::test]
async fn an_identifier_that_names_one_thing_is_recognised_inside_a_text() {
    let only: Vec<Scenario> = generated(DESCRIPTION)
        .into_iter()
        .filter(|s| s.name == "POST /things · valid request")
        .collect();
    let app = App::new(SAME.random().note(), SAME.random().note());
    let report = execute_with(&config_with("report:\n  include_unchanged_bodies: true\n"), &only, &app).await;
    let valid = named(&report, "POST /things · valid request");
    let note = |side: &str| valid["steps"][1][side]["response"]["body"]["note"].as_str().unwrap().to_string();
    assert_ne!(note("baseline"), note("candidate"));
    assert!(note("baseline").starts_with("thing 0b5e11e0-") && note("baseline").ends_with(" was stored"));
    assert_eq!(outcome(valid), "unchanged", "{}", summary(&[valid]));
    assert_eq!(valid["equivalence"], "verified");

    for plant in [another_sentence as fn(&mut Value), a_sentence_about_another_thing] {
        let app = App::faulted(SAME.random().note(), SAME.random().note(), ("POST /things", plant));
        let report = execute(&only, &app).await;
        let valid = named(&report, "POST /things · valid request");
        assert_eq!(outcome(valid), "changed", "{}", summary(&[valid]));
        assert_eq!(differences(valid), ["request value_changed $.note"]);
    }
}

// ───────────────────────────── F71: an action that names its resource ─────────────────────────────

/// F71 — the reading of a lone `201 Created` is that each environment issued an identifier of
/// its own. Where the request named a resource by one of the scenario's variables, in its
/// body or its query, and an environment answers with exactly that identifier, the reading
/// does not hold as it stands:
///
/// * both answer with the one they were sent: nothing was issued, and the answer is compared
///   as it is;
/// * one does and the other does not, and the description says the answer is the kind of
///   resource the request named (the same named schema as the read of one): no new row of
///   that kind has that identifier, so the other answers with another resource, which is a
///   change;
/// * one does and the other does not, and nothing says what the answer is: that is the
///   resource the request named, or a new row whose identifier happens to match. It is
///   neither called a create that each numbered for itself, nor a change.
///
/// What the identifier is (a number, a text, a random text) decides none of this.
#[tokio::test]
async fn a_lone_201_that_answers_what_its_request_named_is_not_taken_for_a_create() {
    let name = "POST /publish · valid request";
    // The description says the action answers a thing, as the read of a thing does: the
    // baseline answers with the thing it was sent, and the candidate with another thing's.
    for (b, c) in [
        (SAME.random(), SAME.random()),
        (SAME.text(), SAME.text()),
        (SAME.text(), SAME.first(500).text()),
        (SAME.words(), SAME.first(500).words()),
        (SAME, SAME),
        (SAME, SAME.first(500)),
    ] {
        let app = App::new(b, c.bug(Bug::PublishAnswersAnotherRow));
        let report = execute(&generated(NAMED_ACTIONS), &app).await;
        let action = named(&report, name);
        let form = format!("random {}, text {}, words {}, from {}", b.random, b.text, b.words, c.first);
        assert_eq!(outcome(action), "changed", "{form}: {}", summary(&[action]));
        assert_eq!(differences(action), ["request value_changed $.id"], "{form}");
        assert_eq!(verdict(&made(&report, "POST /publish")), "detected", "{form}");
    }
    // Without the regression each answers with its own thing, which is the thing created.
    for (b, c) in [(SAME.random(), SAME.random()), (SAME, SAME.first(500))] {
        let app = App::new(b, c);
        let report = execute(&generated(NAMED_ACTIONS), &app).await;
        let action = named(&report, name);
        assert_eq!(outcome(action), "unchanged", "random {}: {}", b.random, summary(&[action]));
        assert_eq!(action["equivalence"], "verified", "random {}", b.random);
    }
    let app = App::new(SAME, SAME);
    let report = execute(&generated(NAMED_ACTIONS), &app).await;
    assert_eq!(outcome(named(&report, name)), "unchanged");

    // The same action where the description spells the answer's members out and names no
    // schema: nothing says the answer is a thing. The baseline answers with the identifier
    // it was sent and the candidate with another, and that is in doubt in every form.
    let unnamed = NAMED_ACTIONS.replace(
        r##"responses: { "201": { description: published, content: { application/json: { schema: { $ref: "#/components/schemas/Thing" } } } } }"##,
        r##"responses: { "201": { description: published, content: { application/json: { schema: { type: object, properties: { id: { type: integer }, name: { type: string }, state: { type: string } } } } } } }"##,
    );
    assert_ne!(unnamed, NAMED_ACTIONS);
    for (b, c) in [
        (SAME, SAME),
        (SAME, SAME.first(500)),
        (SAME.words(), SAME.first(500).words()),
        (SAME.text(), SAME.first(500).text()),
        (SAME.random(), SAME.random()),
    ] {
        let app = App::new(b, c.bug(Bug::PublishAnswersAnotherRow));
        let report = execute(&generated(&unnamed), &app).await;
        let action = named(&report, name);
        let form = format!("random {}, text {}, words {}, from {}", b.random, b.text, b.words, c.first);
        assert_eq!(
            outcome(action),
            "inconclusive:identity_unresolved",
            "{form}: {}",
            summary(&[action])
        );
        assert_eq!(differences(action), ["request value_changed $.id (unsettled)"], "{form}");
        let reason = action["reason"].as_str().unwrap();
        assert!(reason.contains("its own request carried"), "{form}: {reason}");
        assert!(!reason.contains("issued its own identifier"), "{form}: {reason}");
        let step = action["steps"].as_array().unwrap().iter().find(|s| s["id"] == "request").unwrap();
        let message = step["differences"][0]["message"].as_str().unwrap();
        assert!(
            message.contains("The baseline's is an identifier the request it comes from carried itself")
                && message.contains("the candidate answers with another"),
            "{form}: {message}"
        );
        assert_eq!(verdict(&made(&report, "POST /publish")), "inconclusive", "{form}");
    }
    // Without the regression, where the two number independently each answers with the
    // number it was sent, under a member nothing ties to the thing: not a create, not a
    // change. Where they are texts, they are the thing.
    let app = App::new(SAME, SAME.first(500));
    let report = execute(&generated(&unnamed), &app).await;
    let action = named(&report, name);
    assert_eq!(outcome(action), "inconclusive:identity_unresolved", "{}", summary(&[action]));
    assert_eq!(differences(action), ["request value_changed $.id (unsettled)"]);
    let reason = action["reason"].as_str().unwrap();
    assert!(
        reason.contains("nothing ties") && !reason.contains("issued its own identifier"),
        "{reason}"
    );
    let app = App::new(SAME.words(), SAME.first(500).words());
    let report = execute(&generated(&unnamed), &app).await;
    let action = named(&report, name);
    assert_eq!(outcome(action), "unchanged", "{}", summary(&[action]));
    assert_eq!(action["equivalence"], "verified");

    // From a workflow, which has no description: the thing is named in the query, and in a
    // member of the body that is not called an identifier. What counts is that the scenario
    // put its variable there.
    for (step, same) in [
        (
            "request: { method: POST, path: /release, query: { thing_id: \"{{thing_id}}\" } }",
            "release",
        ),
        (
            "request: { method: POST, path: /publish, body: { thing: \"{{thing_id}}\" } }",
            "publish",
        ),
    ] {
        let flow = parse_workflows(
            &format!(
                "name: Create a thing and {same} it\nsteps:\n  - id: create\n    request: {{ method: POST, path: /things, body: {{ name: widget }} }}\n    extract: {{ thing_id: $.id }}\n    compare: {{ ignore: [$.self] }}\n  - id: act\n    {step}\n    compare: {{ ignore: [$.self] }}\n"
            ),
            Path::new("w.yaml"),
            "w.yaml",
        )
        .unwrap();
        for (b, c) in [
            (SAME, SAME),
            (SAME, SAME.first(500)),
            (SAME.words(), SAME.first(500).words()),
            (SAME.random(), SAME.random()),
        ] {
            let form = format!("{same}, random {}, words {}, from {}", b.random, b.words, c.first);
            let app = App::new(b, c.bug(Bug::PublishAnswersAnotherRow));
            let report = execute(&flow, &app).await;
            let only = &scenarios(&report)[0];
            assert_eq!(outcome(only), "inconclusive:identity_unresolved", "{form}: {}", summary(&[only]));
            assert_eq!(differences(only), ["act value_changed $.id (unsettled)"], "{form}");
            assert!(only["reason"].as_str().unwrap().contains("its own request carried"), "{form}");
            let app = App::new(b, c);
            let report = execute(&flow, &app).await;
            let only = &scenarios(&report)[0];
            assert_eq!(outcome(only), "unchanged", "{form}: {}", summary(&[only]));
        }
    }
}

/// F71 — what the rule above must not do. The same code on both sides. A vote is a new row in
/// each environment, with no address to read it back at, and its request names a thing by
/// the scenario's variable. The candidate has counted one vote more than the baseline, so the
/// two votes are numbered 100 and 101; and 101 happens to be the number of the thing the
/// candidate was sent. That one number matches is no evidence that the candidate created
/// nothing: identical copies are not a change here, whatever the counters stand at.
#[tokio::test]
async fn a_new_row_whose_number_matches_what_its_request_carried_is_not_a_change() {
    let only: Vec<Scenario> = generated(NAMED_ACTIONS)
        .into_iter()
        .filter(|s| s.name == "POST /votes · valid request")
        .collect();
    assert_eq!(only.len(), 1);
    let app = App::new(SAME, SAME);
    for side in [Side::Baseline, Side::Candidate] {
        app.answer(side, "POST", "/things", Some(&json!({"name": "earlier"})));
    }
    app.answer(Side::Candidate, "POST", "/votes", Some(&json!({"thing_id": 100})));
    let report = execute_with(&config_with("report:\n  include_unchanged_bodies: true\n"), &only, &app).await;
    let vote = named(&report, "POST /votes · valid request");
    let step = vote["steps"].as_array().unwrap().iter().find(|s| s["id"] == "request").unwrap();
    assert_eq!(step["baseline"]["request"]["body"]["thing_id"], 101, "{step}");
    assert_eq!(step["candidate"]["request"]["body"]["thing_id"], 101);
    assert_eq!(step["baseline"]["response"]["body"]["id"], 100);
    assert_eq!(step["candidate"]["response"]["body"]["id"], 101);
    assert_eq!(outcome(vote), "inconclusive:identity_unresolved", "{}", summary(&[vote]));
    assert_eq!(differences(vote), ["request value_changed $.id (unsettled)"]);
    let reason = vote["reason"].as_str().unwrap();
    assert!(reason.contains("happens to be the one that was sent"), "{reason}");

    // Where no number matches, it is the plain reading of a create nothing reads back.
    let app = App::new(SAME, SAME);
    for side in [Side::Baseline, Side::Candidate] {
        for name in ["earlier", "and another"] {
            app.answer(side, "POST", "/things", Some(&json!({"name": name})));
        }
    }
    app.answer(Side::Candidate, "POST", "/votes", Some(&json!({"thing_id": 100})));
    let report = execute(&only, &app).await;
    let vote = named(&report, "POST /votes · valid request");
    assert_eq!(outcome(vote), "inconclusive:identity_unresolved", "{}", summary(&[vote]));
    let reason = vote["reason"].as_str().unwrap();
    assert!(reason.contains("created") && reason.contains("confirm"), "{reason}");

    // Numbers the scenario wrote itself are no names for anything: a request file that
    // carries 100 under a member named as an identifier and under one that names nothing,
    // where the baseline issues 100, is still a create nothing reads back.
    let calls = parse_requests(
        "requests:\n  - name: record an event\n    method: POST\n    path: /events\n    body: { kind: deploy, source_id: 100, size: 100 }\n",
        Path::new("calls.yaml"),
        "calls.yaml",
    )
    .unwrap();
    let app = App::new(SAME, SAME.first(500));
    let report = execute(&calls, &app).await;
    let only = &scenarios(&report)[0];
    assert_eq!(only["steps"][0]["differences"][0]["baseline"], 100, "{}", only["steps"][0]);
    assert_eq!(outcome(only), "inconclusive:identity_unresolved", "{}", summary(&[only]));
    let reason = only["reason"].as_str().unwrap();
    assert!(reason.contains("created") && reason.contains("confirm"), "{reason}");
}

/// F01 — the same of a create that is read back. The description gives one schema for what is
/// sent and what is answered, so the request carries `id: 1`, which the application
/// disregards. The same code on both sides; the baseline's next row is 1 and the candidate's
/// is 2. That the baseline's number is the one the request carried is no evidence that the
/// caller chose it: the two are not a change, in this run or in the next, when the rows have
/// moved on and no number matches.
#[tokio::test]
async fn a_number_an_environment_issued_that_matches_the_one_sent_is_not_a_change() {
    let only: Vec<Scenario> = generated(KEPT)
        .into_iter()
        .filter(|s| s.name == "POST /things · valid request")
        .collect();
    assert_eq!(only.len(), 1);
    let app = App::new(SAME.first(1), SAME.first(2));
    let report = execute(&only, &app).await;
    let valid = named(&report, "POST /things · valid request");
    assert_eq!(valid["steps"][0]["baseline"]["request"]["body"]["id"], 1);
    assert_eq!(valid["steps"][0]["extracted"]["baseline"]["created_thing_id"], 1);
    assert_eq!(valid["steps"][0]["extracted"]["candidate"]["created_thing_id"], 2);
    assert_eq!(outcome(valid), "inconclusive:identity_unresolved", "{}", summary(&[valid]));
    // The identifier, and the link to the thing, which is its address in each environment
    // and no more settled than the identifier.
    assert_eq!(
        differences(valid),
        [
            "request value_changed $.id (unsettled)",
            "request value_changed $.self (unsettled)",
            "read-back value_changed $.id (unsettled)",
            "read-back value_changed $.self (unsettled)"
        ]
    );
    let reason = valid["reason"].as_str().unwrap();
    assert!(
        reason.contains("its own request carried") && reason.contains("a key it chose"),
        "{reason}"
    );
    assert_ne!(valid["equivalence"], "verified");
    // The next run against the same two environments: rows 2 and 3, nothing matches, and
    // each environment's own identifier is confirmed by the read.
    let report = execute(&only, &app).await;
    let valid = named(&report, "POST /things · valid request");
    assert_eq!(valid["steps"][0]["extracted"]["baseline"]["created_thing_id"], 2);
    assert_eq!(outcome(valid), "unchanged", "{}", summary(&[valid]));
    assert_eq!(valid["equivalence"], "verified");
    // Numbered alike, both answer 1: nothing differs.
    let app = App::new(SAME.first(1), SAME.first(1));
    let report = execute(&only, &app).await;
    let valid = named(&report, "POST /things · valid request");
    assert_eq!(outcome(valid), "unchanged", "{}", summary(&[valid]));
    assert_eq!(valid["equivalence"], "observed");
    // A candidate that stores something else beside the identifier has still changed.
    let app = App::faulted(SAME.first(1), SAME.first(2), ("POST /things", sibling_change));
    let report = execute(&only, &app).await;
    let valid = named(&report, "POST /things · valid request");
    assert_eq!(outcome(valid), "changed", "{}", summary(&[valid]));
}

// ───────────────────────────── what an identifier happens to hold ─────────────────────────────

const DIGITS: &str = "0123456789";
const SMALL: &str = "abcdefghijklmnopqrstuvwxyz";
const CAPITALS: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const HEX: &str = "0123456789abcdef";
const MIXED: &str = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/// F01 — the same scenario, the same code and the same state give one outcome, whatever the
/// identifiers that were drawn happen to hold. An application issues random identifiers of
/// one form: a prefix and fourteen letters and digits, eight or twenty-four hexadecimal
/// characters, twenty-six capitals and digits, twelve small letters. One draw of such a form
/// holds no digit, another nothing but digits, another reads as a word; each environment
/// draws its own. The identifier comes back where it was created, in the address of what was
/// created, inside a sentence, and under members nothing ties to the kind of resource.
/// Every scenario ends the same for every draw, none is a change, and a reference under any
/// member is the created resource: an identifier is known by the request that created it, and
/// never by what it looks like.
#[tokio::test]
async fn what_a_random_identifier_happens_to_hold_decides_nothing() {
    let forms: [(&str, usize, &[&str]); 6] = [
        ("usr_", 14, &[MIXED, SMALL, CAPITALS, DIGITS]),
        ("", 8, &[HEX, DIGITS, "abcdef"]),
        ("", 24, &[HEX, DIGITS, "abcdef"]),
        ("", 26, &["0123456789ABCDEFGHJKMNPQRSTVWXYZ", CAPITALS, DIGITS, "ILOU"]),
        ("", 12, &[SMALL, MIXED, DIGITS]),
        ("", 36, &["0123456789abcdef-", DIGITS, SMALL]),
    ];
    for (prefix, length, draws) in forms {
        let mut first: Option<(Vec<String>, String)> = None;
        for baseline in draws {
            for candidate in draws {
                let shape = |letters: &'static str| {
                    SAME.note().drawn(Drawn {
                        prefix,
                        letters,
                        length,
                        spread: 0,
                    })
                };
                let drawn = format!("`{prefix}` and {length} of `{baseline}` against `{candidate}`");
                let app = App::new(shape(baseline), shape(candidate));
                let mut lines = Vec::new();
                for document in [BLOG, DESCRIPTION, NAMED_ACTIONS] {
                    let report = execute(&generated(document), &app).await;
                    for scenario in scenarios(&report) {
                        assert_ne!(scenario["outcome"], "changed", "{drawn}: {}", summary(&[scenario]));
                        lines.push(format!(
                            "{} = {} {:?}",
                            scenario["id"].as_str().unwrap(),
                            outcome(scenario),
                            differences(scenario)
                        ));
                    }
                    for name in [
                        "POST /comments · valid request",
                        "GET /comments/{commentId} · valid request",
                        "GET /users/{userId}/card · valid request",
                        "GET /users/{userId}/badge · valid request",
                        "POST /things · valid request",
                        "POST /publish · valid request",
                    ] {
                        let Some(scenario) = scenarios(&report).iter().find(|s| s["name"] == name) else {
                            continue;
                        };
                        assert_eq!(outcome(scenario), "unchanged", "{drawn}: {}", summary(&[scenario]));
                        assert_eq!(scenario["equivalence"], "verified", "{drawn}: {name}");
                    }
                }
                match &first {
                    Some((expected, with)) => assert_eq!(expected, &lines, "{drawn}, and {with}"),
                    None => first = Some((lines, drawn)),
                }
            }
        }
    }
}

/// F01 — nor does it decide whether a wrong identifier is found. The candidate attributes a
/// comment to another user, answers an action with another thing, and quotes another thing in
/// a sentence: each is a change for every draw of every form, as it is for one.
#[tokio::test]
async fn a_wrong_identifier_is_found_whatever_the_identifiers_happen_to_hold() {
    for (prefix, length, draws) in [("usr_", 14, [MIXED, SMALL, DIGITS]), ("", 8, [HEX, DIGITS, "abcdef"])] {
        for baseline in draws {
            for candidate in draws {
                let shape = |letters: &'static str| {
                    SAME.note().drawn(Drawn {
                        prefix,
                        letters,
                        length,
                        spread: 0,
                    })
                };
                let drawn = format!("`{prefix}` and {length} of `{baseline}` against `{candidate}`");
                // A comment by the user created before the one the request named.
                let app = App::new(shape(baseline), shape(candidate).bug(Bug::CommentByAnotherUser));
                for side in [Side::Baseline, Side::Candidate] {
                    app.answer(side, "POST", "/users", Some(&json!({"name": "earlier"})));
                }
                let report = execute(&generated(BLOG), &app).await;
                for name in ["POST /comments · valid request", "GET /comments/{commentId} · valid request"] {
                    let scenario = named(&report, name);
                    assert_eq!(outcome(scenario), "changed", "{drawn}: {}", summary(&[scenario]));
                    assert!(
                        differences(scenario).iter().any(|d| d.ends_with("value_changed $.written_by")),
                        "{drawn}: {:?}",
                        differences(scenario)
                    );
                }
                // An action that answers with another thing than the one its request named.
                let app = App::new(shape(baseline), shape(candidate).bug(Bug::PublishAnswersAnotherRow));
                let report = execute(&generated(NAMED_ACTIONS), &app).await;
                let action = named(&report, "POST /publish · valid request");
                assert_eq!(outcome(action), "changed", "{drawn}: {}", summary(&[action]));
                assert_eq!(differences(action), ["request value_changed $.id"], "{drawn}");
                // A sentence that says something else about the thing.
                let app = App::faulted(shape(baseline), shape(candidate), ("POST /things", another_sentence));
                let only: Vec<Scenario> = generated(DESCRIPTION)
                    .into_iter()
                    .filter(|s| s.name == "POST /things · valid request")
                    .collect();
                let report = execute(&only, &app).await;
                let valid = named(&report, "POST /things · valid request");
                assert_eq!(outcome(valid), "changed", "{drawn}: {}", summary(&[valid]));
                assert_eq!(differences(valid), ["request value_changed $.note"], "{drawn}");
            }
        }
    }
}

/// F01 — a short word made from a row's number (`k101`) is judged as a longer text is: under
/// a member nothing ties to the kind it is the created resource, as each environment answers
/// with the word it issued. Whether a text is short or long is nothing one draw of a
/// generator has and the next has too, and decides nothing.
///
/// And the same code is not a change where a new row's word happens to be a word its request
/// carried, in one environment only. The comment counter stands one further in the candidate,
/// so the candidate's new comment is `k101`, which is the user its request named; the
/// baseline's is `k100`. Each environment issued its own, each is read back under its own, and
/// the comment is by the same user in both.
#[tokio::test]
async fn a_short_word_is_judged_as_a_longer_text_is() {
    let app = App::new(SAME.words(), SAME.first(500).words());
    let report = execute(&generated(BLOG), &app).await;
    for scenario in scenarios(&report) {
        assert_ne!(scenario["outcome"], "changed", "{}", summary(&[scenario]));
    }
    for name in [
        "GET /users/{userId}/card · valid request",
        "GET /users/{userId}/badge · valid request",
        "POST /comments · valid request",
        "GET /comments/{commentId} · valid request",
    ] {
        let scenario = named(&report, name);
        assert_eq!(outcome(scenario), "unchanged", "{}", summary(&[scenario]));
        assert_eq!(scenario["equivalence"], "verified", "{name}");
    }
    // A comment by another user than the one its request named is still found.
    let app = App::new(SAME.words(), SAME.first(500).words().bug(Bug::CommentByAnotherUser));
    for side in [Side::Baseline, Side::Candidate] {
        app.answer(side, "POST", "/users", Some(&json!({"name": "earlier"})));
    }
    let report = execute(&generated(BLOG), &app).await;
    for name in ["POST /comments · valid request", "GET /comments/{commentId} · valid request"] {
        let scenario = named(&report, name);
        assert_eq!(outcome(scenario), "changed", "{}", summary(&[scenario]));
        assert!(
            differences(scenario).iter().any(|d| d.ends_with("value_changed $.written_by")),
            "{:?}",
            differences(scenario)
        );
    }
    let app = App::new(SAME.words(), SAME.first(500).words());
    let report = execute(&generated(BLOG), &app).await;
    let read = named(&report, "GET /users/{userId} · valid request");
    assert_eq!(outcome(read), "unchanged", "{}", summary(&[read]));
    assert_eq!(read["equivalence"], "verified");

    let only: Vec<Scenario> = generated(BLOG)
        .into_iter()
        .filter(|s| s.name == "POST /comments · valid request")
        .collect();
    assert_eq!(only.len(), 1);
    let app = App::new(SAME.words(), SAME.words());
    for side in [Side::Baseline, Side::Candidate] {
        app.answer(side, "POST", "/users", Some(&json!({"name": "earlier"})));
    }
    app.answer(
        Side::Candidate,
        "POST",
        "/comments",
        Some(&json!({"user_id": "k100", "text": "earlier"})),
    );
    let report = execute_with(&config_with("report:\n  include_unchanged_bodies: true\n"), &only, &app).await;
    let valid = named(&report, "POST /comments · valid request");
    let step = valid["steps"].as_array().unwrap().iter().find(|s| s["id"] == "request").unwrap();
    assert_eq!(step["candidate"]["request"]["body"]["user_id"], "k101", "{step}");
    assert_eq!(step["baseline"]["response"]["body"]["id"], "k100");
    assert_eq!(step["candidate"]["response"]["body"]["id"], "k101");
    assert_eq!(outcome(valid), "unchanged", "{}", summary(&[valid]));
    assert_eq!(valid["equivalence"], "verified");
}

/// F71 — the same code is not a change where a new row's number happens to be the number in
/// its request's address, in one environment only. A post is created below a user and has no
/// address of its own. The candidate has issued one post more, so its new post is 101, which
/// is the user it was created below; the baseline's is 100. That one number matches says
/// nothing about what the candidate did: it is neither a create each numbered for itself nor
/// a change, and the scenario says so.
#[tokio::test]
async fn a_new_row_numbered_like_what_its_address_names_is_not_a_change() {
    let only: Vec<Scenario> = generated(BLOG)
        .into_iter()
        .filter(|s| s.name == "POST /users/{userId}/posts · valid request")
        .collect();
    assert_eq!(only.len(), 1);
    let app = App::new(SAME, SAME);
    for side in [Side::Baseline, Side::Candidate] {
        app.answer(side, "POST", "/users", Some(&json!({"name": "earlier"})));
    }
    app.answer(Side::Candidate, "POST", "/users/100/posts", Some(&json!({"title": "earlier"})));
    let report = execute_with(&config_with("report:\n  include_unchanged_bodies: true\n"), &only, &app).await;
    let post = named(&report, "POST /users/{userId}/posts · valid request");
    let step = post["steps"].as_array().unwrap().iter().find(|s| s["id"] == "request").unwrap();
    assert!(
        step["candidate"]["request"]["url"].as_str().unwrap().ends_with("/users/101/posts"),
        "{step}"
    );
    assert_eq!(step["baseline"]["response"]["body"]["id"], 100);
    assert_eq!(step["candidate"]["response"]["body"]["id"], 101);
    assert_eq!(outcome(post), "inconclusive:identity_unresolved", "{}", summary(&[post]));
    assert_eq!(differences(post), ["request value_changed $.id (unsettled)"]);
    let reason = post["reason"].as_str().unwrap();
    assert!(reason.contains("happens to be the one that was sent"), "{reason}");
    // Where no number matches it is the plain reading of a create nothing reads back, and
    // where both match nothing differs.
    let app = App::new(SAME, SAME);
    for (side, earlier) in [(Side::Baseline, 3), (Side::Candidate, 5)] {
        app.answer(side, "POST", "/users", Some(&json!({"name": "earlier"})));
        for _ in 0..earlier {
            app.answer(side, "POST", "/users/100/posts", Some(&json!({"title": "earlier"})));
        }
    }
    let report = execute(&only, &app).await;
    let post = named(&report, "POST /users/{userId}/posts · valid request");
    assert_eq!(outcome(post), "inconclusive:identity_unresolved", "{}", summary(&[post]));
    assert!(post["reason"].as_str().unwrap().contains("confirm"), "{}", post["reason"]);
    let app = App::new(SAME, SAME);
    let report = execute(&only, &app).await;
    assert_eq!(outcome(named(&report, "POST /users/{userId}/posts · valid request")), "unchanged");
}

/// F01 — a key the application makes from what was sent is the caller's also where each
/// environment puts a word of its own before it. `New Checkout` becomes `tag-new-checkout` in
/// the baseline and `tag_new_checkout` in the candidate: neither is exactly what was sent, and
/// the two are one key written two ways, which no two identifiers issued independently are.
/// They are compared, not paired, and read back each under its own.
#[tokio::test]
async fn one_key_written_two_ways_is_compared_not_paired() {
    let app = App::new(SAME, SAME.separator('_'));
    let report = execute(&generated(TAGS), &app).await;
    let valid = named(&report, "POST /tags · valid request");
    assert_eq!(valid["steps"][0]["extracted"]["baseline"]["created_tag_id"], "tag-new-checkout");
    assert_eq!(valid["steps"][0]["extracted"]["candidate"]["created_tag_id"], "tag_new_checkout");
    assert_eq!(outcome(valid), "changed", "{}", summary(&[valid]));
    assert_eq!(differences(valid), ["request value_changed $.key", "read-back value_changed $.key"]);
    assert_eq!(verdict(&made(&report, "POST /tags")), "detected");
    // The same derivation in both: nothing differs, nothing is paired.
    let app = App::new(SAME, SAME);
    let report = execute(&generated(TAGS), &app).await;
    for scenario in scenarios(&report) {
        assert_eq!(scenario["outcome"], "unchanged", "{}", summary(&[scenario]));
    }
    assert_eq!(named(&report, "POST /tags · valid request")["equivalence"], "observed");
}

/// F71 — identity the user stated settles a lone create from either side. The stated pair is
/// the baseline's `receipt_00000100` and the candidate's `receipt_00000500`. A baseline that
/// answers with another identifier, where the candidate answers with the one the pair names,
/// is contradicted by the pair as much as a candidate that does: a change, not a create each
/// environment numbered for itself.
#[tokio::test]
async fn a_stated_pair_is_contradicted_from_the_baselines_side_as_well() {
    let calls = parse_requests(
        "requests:\n  - name: create a receipt\n    method: POST\n    path: /receipts\n    body: { total: 12 }\n",
        Path::new("calls.yaml"),
        "calls.yaml",
    )
    .unwrap();
    let stated =
        config_with("identity:\n  map:\n    - { name: first receipt, baseline: \"receipt_00000100\", candidate: \"receipt_00000500\" }\n");
    let app = App::new(SAME.first(900).text(), SAME.first(500).text());
    let report = execute_with(&stated, &calls, &app).await;
    let only = &scenarios(&report)[0];
    assert_eq!(
        only["steps"][0]["differences"][0]["baseline"], "receipt_00000900",
        "{}",
        only["steps"][0]
    );
    assert_eq!(outcome(only), "changed", "{}", summary(&[only]));
    assert!(
        differences(only).contains(&"request value_changed $.id".to_string()),
        "{:?}",
        differences(only)
    );
    // Numbers, the same way.
    let stated = config_with("identity:\n  map:\n    - { name: first receipt, baseline: 100, candidate: 500 }\n");
    let app = App::new(SAME.first(900), SAME.first(500));
    let report = execute_with(&stated, &calls, &app).await;
    let only = &scenarios(&report)[0];
    assert_eq!(outcome(only), "changed", "{}", summary(&[only]));
    // And neither side's identifier is in a stated pair: each issued its own, as before.
    let app = App::new(SAME.first(900), SAME.first(700));
    let report = execute_with(&stated, &calls, &app).await;
    let only = &scenarios(&report)[0];
    assert_eq!(outcome(only), "inconclusive:identity_unresolved", "{}", summary(&[only]));
}

// ───────────────────────────── what no draw decides ─────────────────────────────

/// F01 — the same scenario, the same code and the same state give one outcome, however long
/// the identifiers that were drawn happen to be. One generator issues texts of several
/// lengths: a random number written in base 36 is five characters in one draw and six in the
/// next, a counter written as text grows. Each environment draws its own, and each run draws
/// again. Every scenario ends the same in every run, none is a change, and a reference under
/// any member, a link and a sentence that quote the identifier are the created resource for a
/// short draw as for a long one.
#[tokio::test]
async fn the_length_of_a_draw_decides_nothing() {
    for (prefix, length, spread, letters) in [
        ("", 7, 2, MIXED),
        ("", 6, 1, "0123456789abcdefghijklmnopqrstuvwxyz"),
        ("", 6, 3, DIGITS),
        ("", 9, 6, MIXED),
        ("u_", 6, 4, SMALL),
    ] {
        let mut first: Option<(Vec<String>, i64)> = None;
        let mut lengths = std::collections::BTreeSet::new();
        for run in 0..16 {
            // Another run draws other identifiers.
            let rows = 100 + run * 37;
            let shape = SAME.note().first(rows).drawn(Drawn {
                prefix,
                letters,
                length,
                spread,
            });
            let drawn = format!("`{prefix}` and {} to {length} of `{letters}`, rows from {rows}", length - spread);
            let app = App::new(shape, shape);
            let mut lines = Vec::new();
            for document in [BLOG, DESCRIPTION, NAMED_ACTIONS] {
                let report = execute(&generated(document), &app).await;
                for scenario in scenarios(&report) {
                    assert_ne!(scenario["outcome"], "changed", "{drawn}: {}", summary(&[scenario]));
                    lines.push(format!(
                        "{} = {} {:?}",
                        scenario["id"].as_str().unwrap(),
                        outcome(scenario),
                        differences(scenario)
                    ));
                    for step in scenario["steps"].as_array().unwrap() {
                        for side in ["baseline", "candidate"] {
                            if let Some(id) = step["extracted"][side].as_object().and_then(|taken| taken.values().next()) {
                                lengths.insert(text_of(id).len());
                            }
                        }
                    }
                }
                for name in [
                    "POST /comments · valid request",
                    "GET /comments/{commentId} · valid request",
                    "GET /users/{userId}/card · valid request",
                    "GET /users/{userId}/badge · valid request",
                    "POST /things · valid request",
                    "POST /publish · valid request",
                ] {
                    let Some(scenario) = scenarios(&report).iter().find(|s| s["name"] == name) else {
                        continue;
                    };
                    assert_eq!(outcome(scenario), "unchanged", "{drawn}: {}", summary(&[scenario]));
                    assert_eq!(scenario["equivalence"], "verified", "{drawn}: {name}");
                }
            }
            match &first {
                Some((expected, with)) => assert_eq!(expected, &lines, "{drawn}, and rows from {with}"),
                None => first = Some((lines, rows)),
            }
        }
        assert!(lengths.len() > 1, "the draws were of several lengths: {lengths:?}");
    }
}

/// F71 — the same code is not a change where a new row's identifier happens to be one its
/// request carried, in one environment only, whatever form the identifiers have: a number, a
/// short word made from the row's number, the number written as a text of eight characters.
/// Each table numbers its own rows, so row 101 of one kind and row 101 of another have the
/// same identifier. A vote names a thing in its body, a post is created below a user in its
/// address; neither can be read back. The candidate has issued one row more, so its new row
/// is numbered like what its request named, and the baseline's is not.
#[tokio::test]
async fn a_new_row_named_like_what_its_request_carried_is_not_a_change_in_any_form() {
    let id = |shape: Shape, n: i64| -> Value {
        if shape.words {
            json!(format!("k{n}"))
        } else if shape.padded {
            json!(format!("row_{n:04}"))
        } else {
            json!(n)
        }
    };
    for (form, shape) in [("numbers", SAME), ("words", SAME.words()), ("padded", SAME.padded())] {
        // In the body.
        let only: Vec<Scenario> = generated(NAMED_ACTIONS)
            .into_iter()
            .filter(|s| s.name == "POST /votes · valid request")
            .collect();
        assert_eq!(only.len(), 1);
        let app = App::new(shape, shape);
        for side in [Side::Baseline, Side::Candidate] {
            app.answer(side, "POST", "/things", Some(&json!({"name": "earlier"})));
        }
        app.answer(Side::Candidate, "POST", "/votes", Some(&json!({"thing_id": id(shape, 100)})));
        let report = execute_with(&config_with("report:\n  include_unchanged_bodies: true\n"), &only, &app).await;
        let vote = named(&report, "POST /votes · valid request");
        let step = vote["steps"].as_array().unwrap().iter().find(|s| s["id"] == "request").unwrap();
        assert_eq!(step["candidate"]["request"]["body"]["thing_id"], id(shape, 101), "{form}: {step}");
        assert_eq!(step["baseline"]["response"]["body"]["id"], id(shape, 100), "{form}");
        assert_eq!(step["candidate"]["response"]["body"]["id"], id(shape, 101), "{form}");
        assert_eq!(outcome(vote), "inconclusive:identity_unresolved", "{form}: {}", summary(&[vote]));
        assert_eq!(differences(vote), ["request value_changed $.id (unsettled)"], "{form}");
        let reason = vote["reason"].as_str().unwrap();
        assert!(reason.contains("happens to be the one that was sent"), "{form}: {reason}");

        // In the address.
        let only: Vec<Scenario> = generated(BLOG)
            .into_iter()
            .filter(|s| s.name == "POST /users/{userId}/posts · valid request")
            .collect();
        assert_eq!(only.len(), 1);
        let app = App::new(shape, shape);
        for side in [Side::Baseline, Side::Candidate] {
            app.answer(side, "POST", "/users", Some(&json!({"name": "earlier"})));
        }
        let earlier = format!("/users/{}/posts", text_of(&id(shape, 100)));
        app.answer(Side::Candidate, "POST", &earlier, Some(&json!({"title": "earlier"})));
        let report = execute_with(&config_with("report:\n  include_unchanged_bodies: true\n"), &only, &app).await;
        let post = named(&report, "POST /users/{userId}/posts · valid request");
        let step = post["steps"].as_array().unwrap().iter().find(|s| s["id"] == "request").unwrap();
        assert_eq!(step["baseline"]["response"]["body"]["id"], id(shape, 100), "{form}: {step}");
        assert_eq!(step["candidate"]["response"]["body"]["id"], id(shape, 101), "{form}");
        assert_eq!(outcome(post), "inconclusive:identity_unresolved", "{form}: {}", summary(&[post]));
        assert_eq!(differences(post), ["request value_changed $.id (unsettled)"], "{form}");
        let reason = post["reason"].as_str().unwrap();
        assert!(reason.contains("happens to be the one that was sent"), "{form}: {reason}");

        // The other way round: it is the baseline's new row that is numbered like what its
        // request named.
        let app = App::new(shape, shape);
        for side in [Side::Baseline, Side::Candidate] {
            app.answer(side, "POST", "/users", Some(&json!({"name": "earlier"})));
        }
        app.answer(Side::Baseline, "POST", &earlier, Some(&json!({"title": "earlier"})));
        let report = execute(&only, &app).await;
        let post = named(&report, "POST /users/{userId}/posts · valid request");
        assert_eq!(outcome(post), "inconclusive:identity_unresolved", "{form}: {}", summary(&[post]));
    }
}

fn another_code(answer: &mut Value) {
    answer["code"] = json!("T0ca4d1d0-0000-4000-8000-00000000beef");
}

/// F01 — the same code on both sides, each environment with identifiers of its own. A thing
/// carries a code that holds its identifier inside a longer word, with nothing between
/// (`T<id>`). The two codes are one code but for the two identifiers: the created thing's
/// identifier as a part of the code, or two codes that happen to differ by exactly that.
/// That is neither a change nor the same thing, for a text identifier of any length and for
/// a number of any size, and another code is still a change.
#[tokio::test]
async fn an_identifier_inside_a_longer_word_is_not_a_change() {
    let only: Vec<Scenario> = generated(DESCRIPTION)
        .into_iter()
        .filter(|s| s.name == "POST /things · valid request")
        .collect();
    let drawn = SAME.drawn(Drawn {
        prefix: "",
        letters: MIXED,
        length: 7,
        spread: 3,
    });
    for (form, b, c) in [
        ("random", SAME.random(), SAME.random()),
        ("text", SAME.text(), SAME.first(500).text()),
        ("words", SAME.words(), SAME.first(500).words()),
        ("padded", SAME.padded(), SAME.first(500).padded()),
        ("drawn", drawn, drawn.first(137)),
        ("numbers", SAME, SAME.first(500)),
        ("large numbers", SAME.first(70_000_000_001), SAME.first(4_611_686_018_427_387_904)),
    ] {
        let app = App::new(b.stamp(), c.stamp());
        let report = execute(&only, &app).await;
        let valid = named(&report, "POST /things · valid request");
        assert_eq!(outcome(valid), "inconclusive:identity_unresolved", "{form}: {}", summary(&[valid]));
        assert_eq!(
            differences(valid),
            [
                "request value_changed $.code (unsettled)",
                "read-back value_changed $.code (unsettled)"
            ],
            "{form}"
        );
        let reason = valid["reason"].as_str().unwrap();
        assert!(reason.contains("$.code") && reason.contains("nothing ties"), "{form}: {reason}");

        let app = App::faulted(b.stamp(), c.stamp(), ("POST /things", another_code));
        let report = execute(&only, &app).await;
        let valid = named(&report, "POST /things · valid request");
        assert_eq!(outcome(valid), "changed", "{form}: {}", summary(&[valid]));
        assert!(
            differences(valid).contains(&"request value_changed $.code".to_string()),
            "{form}: {:?}",
            differences(valid)
        );
    }
}

fn customer_as_the_order(answer: &mut Value) {
    answer["customer_id"] = answer["id"].clone();
}

/// F01 — an order answers with its customer under the member the request sent it in, and
/// each environment is held to the customer it was sent, whatever else the value it answers
/// with happens to be. Each table numbers its own rows, so in the baseline the order and its
/// customer have the same identifier; the candidate answers with the order's own identifier
/// where the customer belongs. The two values are then exactly the order's two identifiers,
/// and it is still not the customer the candidate was sent: a change, for identifiers of
/// every form.
#[tokio::test]
async fn an_answer_with_another_created_identifier_where_one_was_sent_is_a_change() {
    for (form, b, c) in [
        ("numbers", SAME, SAME.first(500).customers(700)),
        ("words", SAME.words(), SAME.first(500).customers(700).words()),
        ("padded", SAME.padded(), SAME.first(500).customers(700).padded()),
    ] {
        let name = "POST /orders · valid request";
        let only: Vec<Scenario> = generated(ORDERS).into_iter().filter(|s| s.name == name).collect();
        assert_eq!(only.len(), 1);
        // Without the regression: each answers with the customer it was sent.
        let app = App::new(b, c);
        let report = execute_with(&config_with("report:\n  include_unchanged_bodies: true\n"), &only, &app).await;
        let scenario = named(&report, name);
        let step = scenario["steps"].as_array().unwrap().iter().find(|s| s["id"] == "request").unwrap();
        assert_eq!(
            step["baseline"]["response"]["body"]["id"], step["baseline"]["response"]["body"]["customer_id"],
            "{form}: {step}"
        );
        assert_ne!(
            step["candidate"]["response"]["body"]["id"],
            step["candidate"]["response"]["body"]["customer_id"]
        );
        assert_eq!(outcome(scenario), "unchanged", "{form}: {}", summary(&[scenario]));
        assert_eq!(scenario["equivalence"], "verified", "{form}");

        let app = App::faulted(b, c, ("POST /orders", customer_as_the_order));
        let report = execute(&only, &app).await;
        let scenario = named(&report, name);
        assert_eq!(outcome(scenario), "changed", "{form}: {}", summary(&[scenario]));
        assert!(
            differences(scenario).contains(&"request value_changed $.customer_id".to_string()),
            "{form}: {:?}",
            differences(scenario)
        );
    }
}
