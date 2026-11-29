//! Optional, assisted scenario proposals.
//!
//! The generator in `sources::openapi` only claims what a description states. Some useful
//! scenarios need a guess about intent: that `order_id` in a payment names an order, that an
//! `Idempotency-Key` sent twice must not charge twice. A provider — a set of rules, or a
//! language model — may make those guesses. This module keeps the guesses where they belong:
//!
//! * **What is sent** is a [`digest`]: operations, parameter names and schemas from the
//!   description, and the *shapes* of observed requests. Never credentials, never header
//!   values, never response bodies, never the values of recorded requests. Of a recorded
//!   request, only the words the description itself uses are sent as written: a path segment,
//!   a header name or a member name that the description does not write may be a person's
//!   name, a tenant or an identifier as easily as a route, and nothing in the request says
//!   which. A person may allow the others ([`DigestOptions::recorded_names`]).
//! * **What comes back** is data ([`Proposal`]), turned into ordinary workflow files by
//!   [`render`]. Every file states that it is a proposal and lists its assumptions.
//! * **Nothing is trusted.** [`review`] parses each file with the real workflow parser and
//!   rejects any request the description does not contain.
//! * **Nothing runs.** Files are written outside the configured sources. A person moves a
//!   file into the project to use it; mutating requests still need the environment's
//!   authorisation. No provider ever sees a result or takes part in a verdict.

use crate::scenario::{self, Body, Scenario};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::path::Path;

// ───────────────────────────── what a provider returns ─────────────────────────────

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Proposal {
    pub workflows: Vec<ProposedWorkflow>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ProposedWorkflow {
    pub name: String,
    /// What behaviour the workflow checks, in a sentence.
    pub purpose: String,
    /// `positive` (the requests are meant to work) or `negative` (a rejection is the point).
    pub kind: String,
    /// Everything the provider assumed that the description does not state.
    pub assumptions: Vec<String>,
    /// Values shared between steps, e.g. a key sent twice.
    #[serde(default)]
    pub variables: Vec<NamedValue>,
    pub steps: Vec<ProposedStep>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct NamedValue {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ProposedStep {
    pub id: String,
    pub name: String,
    /// `setup` (not compared), `step` (compared) or `teardown` (not compared, always runs).
    pub role: String,
    pub method: String,
    /// A path from the description, with `{{variable}}` where an identifier goes.
    pub path: String,
    #[serde(default)]
    pub headers: Vec<NamedValue>,
    /// The JSON body as text, or null. Text, because output schemas cannot be recursive.
    #[serde(default)]
    pub body_json: Option<String>,
    /// Values taken from the response for later steps.
    #[serde(default)]
    pub extract: Vec<Extraction>,
    /// Statuses the step is expected to produce. Empty when the provider does not know.
    #[serde(default)]
    pub expect_status: Vec<u16>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Extraction {
    pub variable: String,
    pub json_path: String,
}

/// What an inference cost, when the provider reports it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Usage {
    pub model: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// At the provider's list price. `None` when the price of the model is not known here.
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct Answer {
    pub proposal: Proposal,
    pub usage: Option<Usage>,
}

// ───────────────────────────── what a provider is sent ─────────────────────────────

const METHODS: &[&str] = &["get", "put", "post", "delete", "patch", "head", "options"];

/// Inlines local `$ref`s so that the digest stands on its own. `hops` counts references
/// followed, not nesting: a recursive schema is cut off rather than expanded forever.
fn resolve(root: &Value, value: &Value, hops: usize) -> Value {
    match value {
        Value::Object(map) => {
            if let Some(target) = map.get("$ref").and_then(Value::as_str).and_then(|r| r.strip_prefix('#')) {
                if hops >= 6 {
                    return json!({});
                }
                return root.pointer(target).map_or(json!({}), |found| resolve(root, found, hops + 1));
            }
            Value::Object(map.iter().map(|(k, v)| (k.clone(), resolve(root, v, hops))).collect())
        }
        Value::Array(items) => Value::Array(items.iter().map(|v| resolve(root, v, hops)).collect()),
        other => other.clone(),
    }
}

/// Removes example values. A description's examples are usually invented, but they are the
/// one place in it where real data sometimes sits.
fn without_examples(value: &mut Value) {
    match value {
        Value::Object(map) => {
            map.remove("example");
            map.remove("examples");
            map.remove("default");
            map.values_mut().for_each(without_examples);
        }
        Value::Array(items) => items.iter_mut().for_each(without_examples),
        _ => {}
    }
}

/// The structure of a JSON value with every leaf replaced by the name of its type.
pub fn shape(value: &Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(map.iter().map(|(k, v)| (k.clone(), shape(v))).collect()),
        Value::Array(items) => Value::Array(items.iter().take(1).map(shape).collect()),
        Value::String(_) => json!("string"),
        Value::Number(_) => json!("number"),
        Value::Bool(_) => json!("boolean"),
        Value::Null => json!("null"),
    }
}

fn json_schema(root: &Value, content: Option<&Value>) -> Value {
    content
        .and_then(Value::as_object)
        .and_then(|media| media.iter().find(|(kind, _)| kind.contains("json")))
        .and_then(|(_, media)| media.get("schema"))
        .map_or(Value::Null, |schema| resolve(root, schema, 0))
}

#[derive(Debug, Clone, Copy, Default)]
pub struct DigestOptions {
    /// Keep `example`, `examples` and `default` values from the description.
    pub examples: bool,
    /// Keep, of the requests the project already has, the path segments, header names and
    /// member names that the API description does not use, when they read as names. Without
    /// it only what the description writes is sent as written; everything else is `{value}`,
    /// a count, or `{member}`. A name that reads as a word can be a person's or a tenant's:
    /// nothing in a recorded request tells `customers` from `johnsmith`, so sending such
    /// words is a person's decision.
    pub recorded_names: bool,
}

/// What the API description itself writes: the words a recorded request may be described in.
#[derive(Debug, Default)]
struct Vocabulary {
    /// The path templates, as their segments.
    templates: Vec<Vec<String>>,
    /// Segments of paths that are not parameters.
    routes: std::collections::HashSet<String>,
    /// Header parameters, in lower case.
    headers: std::collections::HashSet<String>,
    /// The names of the properties of every schema.
    members: std::collections::HashSet<String>,
}

impl Vocabulary {
    fn of(documents: &[Value]) -> Self {
        fn properties(value: &Value, out: &mut std::collections::HashSet<String>, headers: &mut std::collections::HashSet<String>) {
            match value {
                Value::Object(map) => {
                    if let Some(Value::Object(named)) = map.get("properties") {
                        out.extend(named.keys().cloned());
                    }
                    if let (Some("header"), Some(name)) = (map.get("in").and_then(Value::as_str), map.get("name").and_then(Value::as_str)) {
                        headers.insert(name.to_ascii_lowercase());
                    }
                    map.values().for_each(|item| properties(item, out, headers));
                }
                Value::Array(items) => items.iter().for_each(|item| properties(item, out, headers)),
                _ => {}
            }
        }
        let mut vocabulary = Vocabulary::default();
        for root in documents {
            for path in root
                .get("paths")
                .and_then(Value::as_object)
                .into_iter()
                .flat_map(|paths| paths.keys())
            {
                let segments: Vec<String> = path.split('/').map(str::to_string).collect();
                vocabulary
                    .routes
                    .extend(segments.iter().filter(|s| !s.is_empty() && !s.contains('{')).cloned());
                vocabulary.templates.push(segments);
            }
            properties(root, &mut vocabulary.members, &mut vocabulary.headers);
        }
        vocabulary
    }

    /// The description's own path for a recorded address, when the address is one of its
    /// operations: the template with the most segments written out.
    fn template(&self, segments: &[&str]) -> Option<String> {
        self.templates
            .iter()
            .filter(|template| {
                template.len() == segments.len()
                    && template
                        .iter()
                        .zip(segments)
                        .all(|(t, s)| t == s || (t.starts_with('{') && !s.is_empty()) || (s.starts_with("{{") && !t.is_empty()))
            })
            .max_by_key(|template| template.iter().filter(|t| !t.starts_with('{')).count())
            .map(|template| template.join("/"))
    }
}

/// Whether a segment reads as a word: letters in one case or in camel case, no digits but a
/// version's (`v2`), nothing that marks a value (`@`, `%`, `=`, `:`), and sayable.
fn reads_as_a_word(segment: &str) -> bool {
    let letters: Vec<char> = segment.chars().filter(|c| c.is_ascii_alphabetic()).collect();
    let digits = segment.chars().filter(char::is_ascii_digit).count();
    let version = segment.len() <= 4 && segment.starts_with('v') && segment[1..].bytes().all(|b| b.is_ascii_digit());
    let plain = segment.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    let upper = letters.iter().filter(|c| c.is_ascii_uppercase()).count();
    let cased = upper == 0 || upper == letters.len() || (upper <= 3 && letters.first().is_some_and(char::is_ascii_lowercase));
    // A word can be said: it has vowels, and no long stretch without one.
    let mut run = 0;
    let mut longest = 0;
    for c in &letters {
        if matches!(c.to_ascii_lowercase(), 'a' | 'e' | 'i' | 'o' | 'u' | 'y') {
            run = 0;
        } else {
            run += 1;
            longest = longest.max(run);
        }
    }
    let sayable = letters.len() <= 3 || longest <= 4;
    let begins = segment.chars().next().is_some_and(|c| c.is_ascii_alphabetic());
    plain && begins && segment.len() <= 32 && (digits == 0 || version) && cased && sayable
}

/// The shape of a recorded body in the words that may be sent: a member the description
/// does not name is `{member}`, unless names are allowed and it reads as one.
fn shape_named(value: &Value, vocabulary: &Vocabulary, names: bool) -> Value {
    match value {
        Value::Object(map) => {
            let mut out = Map::new();
            for (name, item) in map {
                let identifier = name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') && reads_as_a_word(name);
                let mut shown = if vocabulary.members.contains(name) || (names && identifier) {
                    name.clone()
                } else {
                    "{member}".to_string()
                };
                let mut n = 2;
                while out.contains_key(&shown) {
                    shown = format!("{{member}} {n}");
                    n += 1;
                }
                out.insert(shown, shape_named(item, vocabulary, names));
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().take(1).map(|item| shape_named(item, vocabulary, names)).collect()),
        other => shape(other),
    }
}

/// Everything a provider is given. Built only from the API description, from the method,
/// path and body *shape* of requests the project already has, and from a list of operation
/// names. See the module documentation for what is deliberately left out.
pub fn digest(documents: &[Value], known: &[Scenario], not_reached: &[String], options: &DigestOptions) -> Value {
    let mut operations = Vec::new();
    for root in documents {
        let empty = Map::new();
        for (path, item) in root.get("paths").and_then(Value::as_object).unwrap_or(&empty) {
            let item = resolve(root, item, 0);
            for method in METHODS {
                let Some(operation) = item.get(*method) else { continue };
                let parameters: Vec<Value> = item
                    .get("parameters")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .chain(operation.get("parameters").and_then(Value::as_array).into_iter().flatten())
                    .filter_map(|p| {
                        let name = p.get("name")?.as_str()?;
                        let location = p.get("in")?.as_str()?;
                        // Credentials travel in headers and cookies; their names are enough.
                        (location != "cookie" && !name.eq_ignore_ascii_case("authorization")).then(|| {
                            json!({
                                "name": name,
                                "in": location,
                                "required": p.get("required").and_then(Value::as_bool).unwrap_or(location == "path"),
                                "schema": p.get("schema").cloned().unwrap_or(json!({"type": "string"})),
                            })
                        })
                    })
                    .collect();
                let responses: Map<String, Value> = operation
                    .get("responses")
                    .and_then(Value::as_object)
                    .map(|r| {
                        r.iter()
                            .map(|(code, response)| (code.clone(), json_schema(root, response.get("content"))))
                            .collect()
                    })
                    .unwrap_or_default();
                let mut entry = json!({
                    "method": method.to_ascii_uppercase(),
                    "path": path,
                    "summary": operation.get("summary").or_else(|| operation.get("description")).cloned().unwrap_or(Value::Null),
                    "parameters": parameters,
                    "request_body": json_schema(root, operation.get("requestBody").and_then(|b| b.get("content"))),
                    "responses": responses,
                    "requires_credentials": operation.get("security").or_else(|| root.get("security")).is_some_and(|s| s.as_array().is_some_and(|a| !a.is_empty())),
                });
                if !options.examples {
                    without_examples(&mut entry);
                }
                operations.push(entry);
            }
        }
    }

    // Requests the project already has (recorded, imported or hand-written): where they go
    // and what their bodies look like, never what the bodies contain. Where they go is a
    // route: the identifiers, tokens and addresses a recorded path names are values, and
    // are left out like the rest.
    let vocabulary = Vocabulary::of(documents);
    let recorded: Vec<&scenario::Step> = known
        .iter()
        .filter(|s| s.source.kind != scenario::SourceKind::Openapi)
        .flat_map(|s| s.all_steps())
        .collect();
    let addresses: Vec<&str> = recorded.iter().map(|step| step.request.path.as_str()).collect();
    let positions = value_positions(&addresses, &vocabulary.routes);
    let mut observed: Vec<Value> = Vec::new();
    for step in recorded {
        let (named, other): (Vec<&String>, Vec<&String>) = step.request.headers.iter().map(|(name, _)| name).partition(|name| {
            vocabulary.headers.contains(&name.to_ascii_lowercase())
                || (options.recorded_names
                    && name
                        .split(['-', '_'])
                        .all(|part| !part.is_empty() && reads_as_a_word(&part.to_ascii_lowercase())))
        });
        let mut entry = json!({
            "method": step.request.method,
            "path": route(&step.request.path, &vocabulary, options.recorded_names, &positions),
            "headers": named,
            "body_shape": match &step.request.body { Body::Json(body) => shape_named(body, &vocabulary, options.recorded_names), _ => Value::Null },
        });
        if !other.is_empty() {
            // That there are others is said; what they are called is not.
            entry["other_headers"] = json!(other.len());
        }
        if !observed.contains(&entry) {
            observed.push(entry);
        }
    }

    json!({ "operations": operations, "observed_requests": observed, "not_reached": not_reached })
}

/// The positions at which a recording holds values, by what the recording itself shows: under
/// the same preceding segments, two different segments that the description does not name
/// and that are followed by the same thing (`/users/ada/orders`, `/users/bob/orders`). The
/// same route is not reached through two different names. Returned as the preceding segments.
fn value_positions(addresses: &[&str], routes: &std::collections::HashSet<String>) -> std::collections::HashSet<String> {
    use std::collections::{HashMap, HashSet};
    let paths: Vec<Vec<&str>> = addresses
        .iter()
        .map(|path| path.split(['?', '#']).next().unwrap_or_default().split('/').collect())
        .collect();
    let mut found: HashSet<String> = HashSet::new();
    let depth = paths.iter().map(Vec::len).max().unwrap_or(0);
    // Shallow positions first: what precedes a position is written as it will be sent.
    for at in 0..depth {
        let mut seen: HashMap<String, HashMap<&str, HashSet<&str>>> = HashMap::new();
        for path in paths.iter().filter(|path| path.len() > at) {
            let before = preceding(&path[..at], routes, &found);
            // What follows it, when something does: two last segments have nothing in common.
            let followed = seen.entry(before).or_default().entry(path[at]).or_default();
            followed.extend(path.get(at + 1).filter(|next| !next.is_empty()));
        }
        for (before, children) in seen {
            let unnamed: Vec<(&&str, &HashSet<&str>)> = children
                .iter()
                .filter(|(segment, _)| !segment.is_empty() && !routes.contains(**segment) && !segment.starts_with("{{"))
                .collect();
            let shared = unnamed
                .iter()
                .enumerate()
                .any(|(i, (_, a))| unnamed[i + 1..].iter().any(|(_, b)| a.intersection(b).next().is_some()));
            if shared {
                found.insert(before);
            }
        }
    }
    found
}

/// The segments before a position, as a key: values written as `{value}`.
fn preceding(segments: &[&str], routes: &std::collections::HashSet<String>, positions: &std::collections::HashSet<String>) -> String {
    let mut out = String::new();
    for segment in segments {
        let value = !segment.is_empty() && !routes.contains(*segment) && positions.contains(&out);
        out.push('/');
        out.push_str(if value { "{value}" } else { segment });
    }
    out
}

/// The route a recorded address belongs to. Its query is dropped and a `{{variable}}` is kept
/// by name. When the address is one of the description's operations it is written as the
/// description writes it. Otherwise every segment is kept only if the description writes it
/// as part of a path; or, when names are allowed, if it reads as a word and does not stand
/// where the recording holds values ([`value_positions`]). Everything else is `{value}`.
fn route(path: &str, vocabulary: &Vocabulary, names: bool, positions: &std::collections::HashSet<String>) -> String {
    let address = path.split(['?', '#']).next().unwrap_or_default();
    let segments: Vec<&str> = address.split('/').collect();
    if let Some(template) = vocabulary.template(&segments) {
        return template;
    }
    let mut out: Vec<String> = Vec::with_capacity(segments.len());
    for (at, segment) in segments.iter().enumerate() {
        out.push(if segment.is_empty() {
            String::new()
        } else if let Some(variable) = segment.strip_prefix("{{").and_then(|rest| rest.strip_suffix("}}")) {
            format!("{{{}}}", variable.trim().trim_start_matches('$'))
        } else if vocabulary.routes.contains(*segment)
            || (names && reads_as_a_word(segment) && !positions.contains(&preceding(&segments[..at], &vocabulary.routes, positions)))
        {
            segment.to_string()
        } else {
            "{value}".to_string()
        });
    }
    out.join("/")
}

/// [`route`] for one address on its own, with names allowed: for telling whether a proposed
/// request is one of the project's.
pub fn route_of(path: &str, routes: &std::collections::HashSet<String>) -> String {
    let vocabulary = Vocabulary {
        routes: routes.clone(),
        ..Vocabulary::default()
    };
    route(path, &vocabulary, true, &std::collections::HashSet::new())
}

// ───────────────────────────── providers ─────────────────────────────

/// Something that turns a digest into proposed workflows.
#[allow(async_fn_in_trait)]
pub trait Proposer {
    /// A label written into every proposed file.
    fn label(&self) -> String;
    /// Whether the digest leaves this machine.
    fn external(&self) -> bool;
    async fn propose(&self, digest: &Value) -> Result<Answer, String>;
}

/// A response saved earlier, replayed. For tests, and for reviewing a model's answer again
/// without paying for it twice.
pub struct Recorded {
    pub file: std::path::PathBuf,
}

impl Proposer for Recorded {
    fn label(&self) -> String {
        format!("a recorded response ({})", self.file.display())
    }
    fn external(&self) -> bool {
        false
    }
    async fn propose(&self, _digest: &Value) -> Result<Answer, String> {
        let text = std::fs::read_to_string(&self.file).map_err(|e| format!("cannot read {}: {e}", self.file.display()))?;
        let proposal = serde_json::from_str(&text).map_err(|e| format!("{} is not a proposal: {e}", self.file.display()))?;
        Ok(Answer { proposal, usage: None })
    }
}

/// The schema the model's answer must follow. Every object is closed and every member
/// required, as structured outputs demand; "no value" is an empty list or null.
pub fn answer_schema() -> Value {
    let text = json!({ "type": "string" });
    let named = json!({
        "type": "object", "additionalProperties": false, "required": ["name", "value"],
        "properties": { "name": text, "value": text }
    });
    let extraction = json!({
        "type": "object", "additionalProperties": false, "required": ["variable", "json_path"],
        "properties": { "variable": text, "json_path": text }
    });
    let step_properties = json!({
        "id": text,
        "name": text,
        "role": { "type": "string", "enum": ["setup", "step", "teardown"] },
        "method": { "type": "string", "enum": ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] },
        "path": text,
        "headers": { "type": "array", "items": named },
        "body_json": { "anyOf": [{ "type": "string" }, { "type": "null" }] },
        "extract": { "type": "array", "items": extraction },
        "expect_status": { "type": "array", "items": { "type": "integer" } }
    });
    let step = json!({
        "type": "object", "additionalProperties": false,
        "required": ["id", "name", "role", "method", "path", "headers", "body_json", "extract", "expect_status"],
        "properties": step_properties
    });
    let workflow_properties = json!({
        "name": text,
        "purpose": text,
        "kind": { "type": "string", "enum": ["positive", "negative"] },
        "assumptions": { "type": "array", "items": text },
        "variables": { "type": "array", "items": named },
        "steps": { "type": "array", "items": step }
    });
    let workflow = json!({
        "type": "object", "additionalProperties": false,
        "required": ["name", "purpose", "kind", "assumptions", "variables", "steps"],
        "properties": workflow_properties
    });
    json!({
        "type": "object", "additionalProperties": false, "required": ["workflows"],
        "properties": { "workflows": { "type": "array", "items": workflow } }
    })
}

pub const INSTRUCTIONS: &str = "\
You propose test workflows for Parity, a tool that sends the same requests to two versions of an \
HTTP API (a baseline and a candidate) and reports where their behaviour differs. Parity already \
generates one request per described operation and simple create-then-read chains. You are asked \
for what that cannot do: multi-step workflows that depend on how resources relate, and checks of \
behaviour the description implies without stating.

You are given a JSON digest: `operations` (from the API description), `observed_requests` (method, \
path and body shape of requests the project already has; values withheld) and `not_reached` \
(operations no existing scenario exercised successfully; give these priority).

Propose a small number of workflows that would each catch a realistic regression. Good candidates: \
creating a resource that refers to another and reading both back; a write followed by a read that \
proves the write was stored; the same write sent twice where a header or the semantics suggest it \
must not apply twice; reading something after it was deleted; paging through a list; a request \
that should be rejected because of the state the workflow put the system in.

Rules for every workflow:
- Use only methods and paths that appear in `operations` or `observed_requests`. Write path \
parameters as `{{variable}}` and extract each variable from an earlier response with a JSONPath \
such as `$.id`.
- Create what you need in `setup` steps, in dependency order; put the behaviour under test in \
`step` steps; delete what you created in `teardown` steps when the description has a way to.
- Values that must be unique per run (e-mail addresses, names with a uniqueness rule) use \
`{{$unique}}`, for example `parity-{{$unique}}@example.test`. A value that two steps must share \
goes in `variables`, for example a key `idem-{{$uuid}}`.
- `body_json` is the request body as a JSON text, or null. Use only members the schema declares; \
prefer enum values and examples from the schema where they exist.
- `expect_status` lists the statuses the description leads you to expect for that step, or is \
empty when it does not say. Do not guess a status to make a workflow look complete.
- `assumptions` must list every thing you relied on that the digest does not state: that a member \
refers to another resource, where an identifier is in a response, what a header means, that a \
value exists in the test data. If you assumed nothing, the list is empty. Be specific; a reviewer \
decides from this list whether to run the workflow.
- Never include credentials or tokens. Authentication is added by Parity.
- You do not decide whether behaviour is correct. Parity compares the two versions; a workflow \
only has to reach the behaviour.

Return only the JSON the output format asks for.";

/// The Anthropic Messages API, over HTTP.
pub struct Anthropic {
    pub api_key: String,
    pub model: String,
    pub base_url: String,
}

impl Anthropic {
    pub const DEFAULT_MODEL: &'static str = "claude-opus-5-5";
    pub const DEFAULT_BASE_URL: &'static str = "https://api.anthropic.com";

    /// Published prices in US dollars per million tokens (input, output), as of November 2026.
    fn price(model: &str) -> Option<(f64, f64)> {
        match model {
            "claude-opus-5-5" => Some((4.0, 20.0)),
            "claude-sonnet-5-5" => Some((2.0, 10.0)),
            "claude-haiku-5-5" => Some((0.10, 0.50)),
            "claude-fable-5-2" => Some((8.0, 40.0)),
            _ => None,
        }
    }

    pub fn request_body(&self, digest: &Value) -> Value {
        json!({
            "model": self.model,
            "max_tokens": 16000,
            "system": INSTRUCTIONS,
            "messages": [{ "role": "user", "content": serde_json::to_string(digest).unwrap_or_default() }],
            "output_config": { "effort": "high", "format": { "type": "json_schema", "schema": answer_schema() } },
            // If a safety classifier declines, let the service retry on another model rather
            // than failing the command.
            "fallbacks": "default",
        })
    }
}

impl Proposer for Anthropic {
    fn label(&self) -> String {
        format!("a language model ({})", self.model)
    }
    fn external(&self) -> bool {
        true
    }
    async fn propose(&self, digest: &Value) -> Result<Answer, String> {
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(600))
            .build()
            .map_err(|e| e.to_string())?;
        let response = client
            .post(format!("{}/v1/messages", self.base_url.trim_end_matches('/')))
            .header("x-api-key", &self.api_key)
            .header("anthropic-version", "2026-10-21")
            .header("anthropic-beta", "server-side-fallback-2026-07-01")
            .header("content-type", "application/json")
            .body(serde_json::to_vec(&self.request_body(digest)).map_err(|e| e.to_string())?)
            .send()
            .await
            .map_err(|e| format!("could not reach the model provider: {}", e.without_url()))?;
        let status = response.status();
        let text = response
            .text()
            .await
            .map_err(|e| format!("the provider's answer could not be read: {}", e.without_url()))?;
        let body: Value = serde_json::from_str(&text).map_err(|e| format!("the provider's answer was not JSON: {e}"))?;
        if !status.is_success() {
            let message = body
                .pointer("/error/message")
                .and_then(Value::as_str)
                .unwrap_or("no further detail");
            return Err(match status.as_u16() {
                401 | 403 => format!("the provider rejected the API key ({status}): {message}"),
                429 => format!("the provider is rate limiting this key; try again later ({message})"),
                400 => format!("the provider rejected the request: {message}"),
                _ => format!("the provider failed ({status}): {message}"),
            });
        }
        match body.get("stop_reason").and_then(Value::as_str) {
            Some("refusal") => return Err("the model declined this request; nothing was proposed".to_string()),
            Some("max_tokens") => return Err("the model's answer was cut off before it finished; nothing was proposed".to_string()),
            _ => {}
        }
        let text = body
            .get("content")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .find(|block| block.get("type").and_then(Value::as_str) == Some("text"))
            .and_then(|block| block.get("text"))
            .and_then(Value::as_str)
            .ok_or("the model's answer had no text")?;
        let proposal: Proposal = serde_json::from_str(text).map_err(|e| format!("the model's answer did not follow the format: {e}"))?;
        // The model that answered may differ from the one asked for when a fallback ran.
        let model = body.get("model").and_then(Value::as_str).unwrap_or(&self.model).to_string();
        let tokens = |name: &str| body.pointer(&format!("/usage/{name}")).and_then(Value::as_u64).unwrap_or(0);
        let (input_tokens, output_tokens) = (tokens("input_tokens"), tokens("output_tokens"));
        let cost_usd =
            Self::price(&model).map(|(input, output)| (input_tokens as f64 * input + output_tokens as f64 * output) / 1_000_000.0);
        Ok(Answer {
            proposal,
            usage: Some(Usage {
                model,
                input_tokens,
                output_tokens,
                cost_usd,
            }),
        })
    }
}

// ───────────────────────────── the offline substitute ─────────────────────────────

/// A provider made of rules, with no network and no model. It stands in for a model during
/// development and in tests, and is useful in its own right: it only applies conventions that
/// are common enough to be worth a reviewer's minute, and says which one it applied.
pub struct Heuristic;

struct Op<'a> {
    method: &'a str,
    path: &'a str,
    value: &'a Value,
}

fn singular(word: &str) -> String {
    word.strip_suffix("ies")
        .map(|stem| format!("{stem}y"))
        .or_else(|| word.strip_suffix('s').map(str::to_string))
        .unwrap_or_else(|| word.to_string())
}

/// A value that satisfies a schema, preferring what the description itself offers.
fn sample(schema: &Value, name: &str) -> Value {
    if let Some(example) = schema.get("example") {
        if !name.to_ascii_lowercase().contains("email") {
            return example.clone();
        }
    }
    if let Some(first) = schema.get("enum").and_then(Value::as_array).and_then(|e| e.first()) {
        return first.clone();
    }
    match schema.get("type").and_then(Value::as_str) {
        Some("object") | None if schema.get("properties").is_some() => {
            let required: Vec<&str> = schema
                .get("required")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            let mut out = Map::new();
            for (member, sub) in schema.get("properties").and_then(Value::as_object).into_iter().flatten() {
                if required.contains(&member.as_str()) {
                    out.insert(member.clone(), sample(sub, member));
                }
            }
            Value::Object(out)
        }
        Some("array") => json!([sample(schema.get("items").unwrap_or(&Value::Null), name)]),
        Some("integer") => schema.get("minimum").cloned().unwrap_or(json!(1)),
        Some("number") => schema.get("minimum").cloned().unwrap_or(json!(1)),
        Some("boolean") => json!(true),
        _ => {
            let lower = name.to_ascii_lowercase();
            if lower.contains("email") || schema.get("format").and_then(Value::as_str) == Some("email") {
                json!("parity-{{$unique}}@example.test")
            } else {
                json!(format!("parity-{name}"))
            }
        }
    }
}

struct Built {
    steps: Vec<ProposedStep>,
    assumptions: Vec<String>,
}

impl Heuristic {
    fn find<'a>(ops: &'a [Op<'a>], method: &str, path: &str) -> Option<&'a Op<'a>> {
        ops.iter().find(|op| op.method == method && op.path == path)
    }

    /// The collection whose `POST` creates things called `thing`, and the item path below it.
    fn collection<'a>(ops: &'a [Op<'a>], thing: &str) -> Option<(&'a Op<'a>, Option<&'a str>)> {
        let create = ops.iter().find(|op| {
            op.method == "POST" && !op.path.contains('{') && singular(op.path.rsplit('/').next().unwrap_or_default()) == thing
        })?;
        let prefix = format!("{}/{{", create.path);
        let item = ops
            .iter()
            .map(|op| op.path)
            .find(|path| path.starts_with(&prefix) && path.ends_with('}') && path.matches('{').count() == 1);
        Some((create, item))
    }

    fn id_path(op: &Op<'_>, thing: &str, assumptions: &mut Vec<String>) -> String {
        let properties = ["201", "200"]
            .iter()
            .find_map(|code| op.value.pointer(&format!("/responses/{code}/properties")))
            .and_then(Value::as_object);
        let own = format!("{thing}_id");
        match properties {
            Some(p) if p.contains_key("id") => "$.id".to_string(),
            Some(p) if p.contains_key(&own) => format!("$.{own}"),
            _ => {
                assumptions.push(format!(
                    "The response of {} {} carries the new identifier at `$.id`; the description does not describe that response.",
                    op.method, op.path
                ));
                "$.id".to_string()
            }
        }
    }

    /// Steps that create one `thing` and, first, whatever its body refers to. Returns the
    /// variable holding the new identifier.
    fn create(ops: &[Op<'_>], thing: &str, role: &str, built: &mut Built, depth: usize) -> Option<String> {
        let variable = format!("{thing}_id");
        if built.steps.iter().any(|s| s.extract.iter().any(|e| e.variable == variable)) {
            return Some(variable);
        }
        if depth > 3 {
            return None;
        }
        let (create, _) = Self::collection(ops, thing)?;
        let mut body = sample(create.value.get("request_body").unwrap_or(&Value::Null), thing);
        if let Some(members) = body.as_object_mut() {
            let names: Vec<String> = members.keys().cloned().collect();
            for member in names {
                let Some(other) = member
                    .strip_suffix("_id")
                    .or_else(|| member.strip_suffix("Id"))
                    .map(str::to_ascii_lowercase)
                else {
                    continue;
                };
                if other == thing || Self::collection(ops, &other).is_none() {
                    continue;
                }
                if let Some(dependency) = Self::create(ops, &other, "setup", built, depth + 1) {
                    built.assumptions.push(format!(
                        "`{member}` in the body of {} {} refers to a resource created by POST {} (matched by name).",
                        create.method,
                        create.path,
                        Self::collection(ops, &other).map(|(op, _)| op.path).unwrap_or_default()
                    ));
                    members.insert(member, json!(format!("{{{{{dependency}}}}}")));
                }
            }
        }
        let json_path = Self::id_path(create, thing, &mut built.assumptions);
        built.steps.push(ProposedStep {
            id: format!("create_{thing}"),
            name: format!("Create the {thing}"),
            role: role.to_string(),
            method: "POST".to_string(),
            path: create.path.to_string(),
            headers: Vec::new(),
            body_json: (!body.is_null()).then(|| body.to_string()),
            extract: vec![Extraction {
                variable: variable.clone(),
                json_path,
            }],
            expect_status: Vec::new(),
        });
        Some(variable)
    }

    fn teardown(ops: &[Op<'_>], built: &mut Built) {
        let created: Vec<(String, String)> = built
            .steps
            .iter()
            .filter(|s| s.method == "POST" && s.id.starts_with("create_"))
            .filter_map(|s| Some((s.id.trim_start_matches("create_").to_string(), s.extract.first()?.variable.clone())))
            .collect();
        for (thing, variable) in created.into_iter().rev() {
            let Some((_, Some(item))) = Self::collection(ops, &thing) else {
                continue;
            };
            if Self::find(ops, "DELETE", item).is_some() {
                let collection = item.split("/{").next().unwrap_or_default();
                built.steps.push(ProposedStep {
                    id: format!("delete_{thing}"),
                    name: format!("Delete the {thing}"),
                    role: "teardown".to_string(),
                    method: "DELETE".to_string(),
                    path: format!("{collection}/{{{{{variable}}}}}"),
                    ..Default::default()
                });
            }
        }
    }

    fn workflows(digest: &Value) -> Vec<ProposedWorkflow> {
        let empty = Vec::new();
        let ops: Vec<Op<'_>> = digest
            .get("operations")
            .and_then(Value::as_array)
            .unwrap_or(&empty)
            .iter()
            .filter_map(|value| {
                Some(Op {
                    method: value.get("method")?.as_str()?,
                    path: value.get("path")?.as_str()?,
                    value,
                })
            })
            .collect();
        let mut out = Vec::new();

        for op in ops.iter().filter(|op| op.method == "POST" && !op.path.contains('{')) {
            let thing = singular(op.path.rsplit('/').next().unwrap_or_default());
            let idempotency = op
                .value
                .get("parameters")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter(|p| p.get("in").and_then(Value::as_str) == Some("header"))
                .filter_map(|p| p.get("name").and_then(Value::as_str))
                .find(|name| name.to_ascii_lowercase().contains("idempotency"));

            // The same write sent twice with the same idempotency key.
            if let Some(header) = idempotency {
                let mut built = Built {
                    steps: Vec::new(),
                    assumptions: vec![format!(
                        "A second {} {} with the same `{header}` must not create a second {thing}. The description names the header and does not say what it does.",
                        op.method, op.path
                    )],
                };
                if Self::create(&ops, &thing, "step", &mut built, 0).is_some() {
                    let key = NamedValue {
                        name: "idempotency_key".to_string(),
                        value: "idem-{{$uuid}}".to_string(),
                    };
                    let header_value = NamedValue {
                        name: header.to_string(),
                        value: "{{idempotency_key}}".to_string(),
                    };
                    let first = built.steps.len() - 1;
                    built.steps[first].headers.push(header_value.clone());
                    let mut retry = built.steps[first].clone();
                    retry.id = format!("retry_{thing}");
                    retry.name = format!("Send the same request again with the same {header}");
                    retry.extract.clear();
                    built.steps.push(retry);
                    // Somewhere the number of created things can be read: a list under a parent.
                    let parent: Option<(String, String)> = built.steps[..first]
                        .iter()
                        .filter_map(|s| s.extract.first().map(|e| e.variable.clone()))
                        .find_map(|variable| {
                            let owner = variable.trim_end_matches("_id");
                            let (_, item) = Self::collection(&ops, owner)?;
                            let list = format!("{}/{}", item?, op.path.rsplit('/').next()?);
                            Self::find(&ops, "GET", &list).map(|_| (list, variable))
                        });
                    if let Some((list, variable)) = parent {
                        let brace = list.find('{').unwrap_or(list.len());
                        let close = list.find('}').map_or(list.len(), |i| i + 1);
                        built.steps.push(ProposedStep {
                            id: format!("list_{thing}s"),
                            name: format!("List the {thing}s that now exist"),
                            role: "step".to_string(),
                            method: "GET".to_string(),
                            path: format!("{}{{{{{variable}}}}}{}", &list[..brace], &list[close..]),
                            ..Default::default()
                        });
                    }
                    Self::teardown(&ops, &mut built);
                    out.push(ProposedWorkflow {
                        name: format!("{} retried with the same {header}", op.path.trim_start_matches('/')),
                        purpose: format!("A retried {} {} must not apply twice.", op.method, op.path),
                        kind: "positive".to_string(),
                        assumptions: built.assumptions,
                        variables: vec![key],
                        steps: built.steps,
                    });
                }
                continue;
            }

            // A resource that refers to others: create the others, create it, read it back.
            let refers = op
                .value
                .pointer("/request_body/properties")
                .and_then(Value::as_object)
                .is_some_and(|p| p.keys().any(|k| k.ends_with("_id") || k.ends_with("Id")));
            let Some((_, item)) = Self::collection(&ops, &thing) else {
                continue;
            };
            let mut built = Built {
                steps: Vec::new(),
                assumptions: Vec::new(),
            };
            if !refers || Self::create(&ops, &thing, "step", &mut built, 0).is_none() || built.steps.len() < 2 {
                continue;
            }
            if let Some(item) = item.filter(|item| Self::find(&ops, "GET", item).is_some()) {
                let collection = item.split("/{").next().unwrap_or_default();
                built.steps.push(ProposedStep {
                    id: format!("read_{thing}"),
                    name: format!("Read the {thing} back"),
                    role: "step".to_string(),
                    method: "GET".to_string(),
                    path: format!("{collection}/{{{{{thing}_id}}}}"),
                    ..Default::default()
                });
            }
            Self::teardown(&ops, &mut built);
            out.push(ProposedWorkflow {
                name: format!("{thing} created from existing resources"),
                purpose: format!("A {thing} that refers to other resources is stored and can be read back."),
                kind: "positive".to_string(),
                assumptions: built.assumptions,
                variables: Vec::new(),
                steps: built.steps,
            });
        }

        // Reading something after it was deleted.
        for op in ops
            .iter()
            .filter(|op| op.method == "DELETE" && op.path.ends_with('}') && op.path.matches('{').count() == 1)
        {
            let collection = op.path.split("/{").next().unwrap_or_default();
            let thing = singular(collection.rsplit('/').next().unwrap_or_default());
            if Self::find(&ops, "GET", op.path).is_none() {
                continue;
            }
            let mut built = Built {
                steps: Vec::new(),
                assumptions: vec![format!(
                    "After DELETE {}, GET on the same path no longer returns the {thing}. Some APIs keep a deleted resource readable with a status field instead; both versions are compared either way.",
                    op.path
                )],
            };
            if Self::create(&ops, &thing, "setup", &mut built, 0).is_none() {
                continue;
            }
            for (id, name, method) in [("delete", "Delete it", "DELETE"), ("read_deleted", "Read it after deletion", "GET")] {
                built.steps.push(ProposedStep {
                    id: id.to_string(),
                    name: name.to_string(),
                    role: "step".to_string(),
                    method: method.to_string(),
                    path: format!("{collection}/{{{{{thing}_id}}}}"),
                    ..Default::default()
                });
            }
            out.push(ProposedWorkflow {
                name: format!("{thing} read after deletion"),
                purpose: format!("What a deleted {thing} looks like to a later reader."),
                kind: "negative".to_string(),
                assumptions: built.assumptions,
                variables: Vec::new(),
                steps: built.steps,
            });
        }
        out
    }
}

impl Proposer for Heuristic {
    fn label(&self) -> String {
        "built-in rules (no model was used)".to_string()
    }
    fn external(&self) -> bool {
        false
    }
    async fn propose(&self, digest: &Value) -> Result<Answer, String> {
        Ok(Answer {
            proposal: Proposal {
                workflows: Self::workflows(digest),
            },
            usage: None,
        })
    }
}

// ───────────────────────────── from proposal to file ─────────────────────────────

fn step_yaml(step: &ProposedStep) -> Result<Value, String> {
    let mut request = Map::new();
    request.insert("method".into(), json!(step.method.to_ascii_uppercase()));
    request.insert("path".into(), json!(step.path));
    if !step.headers.is_empty() {
        request.insert(
            "headers".into(),
            Value::Object(step.headers.iter().map(|h| (h.name.clone(), json!(h.value))).collect()),
        );
    }
    if let Some(text) = step.body_json.as_deref().filter(|t| !t.trim().is_empty()) {
        let body: Value = serde_json::from_str(text).map_err(|e| format!("step `{}`: the body is not JSON ({e})", step.id))?;
        request.insert("body".into(), body);
    }
    let mut out = Map::new();
    out.insert("id".into(), json!(step.id));
    out.insert("name".into(), json!(step.name));
    out.insert("request".into(), Value::Object(request));
    if !step.extract.is_empty() {
        out.insert(
            "extract".into(),
            Value::Object(step.extract.iter().map(|e| (e.variable.clone(), json!(e.json_path))).collect()),
        );
    }
    match step.expect_status.as_slice() {
        [] => {}
        [one] => {
            out.insert("expect".into(), json!({ "status": one }));
        }
        many => {
            out.insert("expect".into(), json!({ "status": many }));
        }
    }
    Ok(Value::Object(out))
}

/// The workflow as a file a person can read, edit and move into their project.
pub fn render(workflow: &ProposedWorkflow, provider: &str) -> Result<String, String> {
    let mut document = Map::new();
    document.insert("name".into(), json!(workflow.name));
    if !workflow.purpose.is_empty() {
        document.insert("description".into(), json!(workflow.purpose));
    }
    document.insert("tags".into(), json!(["proposed", workflow.kind]));
    if !workflow.variables.is_empty() {
        document.insert(
            "variables".into(),
            Value::Object(workflow.variables.iter().map(|v| (v.name.clone(), json!(v.value))).collect()),
        );
    }
    for (key, role) in [("setup", "setup"), ("steps", "step"), ("teardown", "teardown")] {
        let steps: Vec<Value> = workflow
            .steps
            .iter()
            .filter(|s| s.role == role || (role == "step" && !matches!(s.role.as_str(), "setup" | "teardown")))
            .map(step_yaml)
            .collect::<Result<_, _>>()?;
        if !steps.is_empty() || key == "steps" {
            document.insert(key.into(), Value::Array(steps));
        }
    }
    let yaml = serde_yaml_ng::to_string(&Value::Object(document)).map_err(|e| e.to_string())?;
    let writes = workflow.steps.iter().filter(|s| !scenario::is_safe_method(&s.method)).count();
    let mut header = vec![
        format!("# PROPOSED by {provider}. Not reviewed, not run, not part of any comparison."),
        "#".to_string(),
        "# To use it: read it, correct it, and move it into a directory your `sources` include.".to_string(),
        "# It then behaves like any workflow you wrote: same requests every run, compared by the".to_string(),
        "# engine, judged by your policy. Nothing that proposed it sees the result.".to_string(),
    ];
    if writes > 0 {
        header.push("#".to_string());
        header.push(format!(
            "# It makes {writes} writing request{}. Parity will not send them to an environment that",
            if writes == 1 { "" } else { "s" }
        ));
        header.push("# is not authorised for mutations.".to_string());
    }
    header.push("#".to_string());
    if workflow.assumptions.is_empty() {
        header.push("# Assumptions beyond the API description: none stated.".to_string());
    } else {
        header.push("# Assumptions beyond the API description — check each before using this:".to_string());
        for assumption in &workflow.assumptions {
            header.push(format!("#   - {}", assumption.replace('\n', " ")));
        }
    }
    Ok(format!("{}\n\n{yaml}", header.join("\n")))
}

/// Whether a concrete request path is an instance of a described template: `/orders/{{id}}`
/// and `/orders/ord_1` both match `/orders/{id}`.
fn path_matches(template: &str, path: &str) -> bool {
    let path = path.split('?').next().unwrap_or_default();
    let (t, p): (Vec<&str>, Vec<&str>) = (template.split('/').collect(), path.split('/').collect());
    t.len() == p.len() && t.iter().zip(&p).all(|(t, p)| (t.starts_with('{') && !p.is_empty()) || t == p)
}

#[derive(Debug, Clone, PartialEq)]
pub struct Reviewed {
    pub name: String,
    pub yaml: String,
    /// Reasons the proposal cannot be used as written. Empty means it parsed and stays within
    /// the description; it does not mean it is right.
    pub problems: Vec<String>,
    pub writes: usize,
    pub assumptions: usize,
}

/// Checks a proposal mechanically. Nothing here judges whether the workflow is a good test;
/// that is the reviewer's job. It establishes only that the file is a valid workflow and that
/// every request in it exists in what the provider was shown.
pub fn review(workflow: &ProposedWorkflow, digest: &Value, provider: &str) -> Reviewed {
    let mut problems = Vec::new();
    let known: Vec<(String, String)> = ["operations", "observed_requests"]
        .iter()
        .flat_map(|key| digest.get(*key).and_then(Value::as_array).into_iter().flatten())
        .filter_map(|op| {
            Some((
                op.get("method")?.as_str()?.to_ascii_uppercase(),
                op.get("path")?.as_str()?.to_string(),
            ))
        })
        .collect();
    if workflow.steps.iter().all(|s| matches!(s.role.as_str(), "setup" | "teardown")) {
        problems.push("it has no compared step".to_string());
    }
    for step in &workflow.steps {
        let method = step.method.to_ascii_uppercase();
        if !known.iter().any(|(m, template)| *m == method && path_matches(template, &step.path)) {
            problems.push(format!(
                "step `{}` sends {method} {}, which is not in the description or the project's requests",
                step.id, step.path
            ));
        }
        for header in &step.headers {
            if matches!(
                header.name.to_ascii_lowercase().as_str(),
                "authorization" | "cookie" | "x-api-key" | "proxy-authorization"
            ) {
                problems.push(format!(
                    "step `{}` sets the credential header `{}`; credentials come from the configuration",
                    step.id, header.name
                ));
            }
        }
    }
    let yaml = match render(workflow, provider) {
        Ok(yaml) => yaml,
        Err(problem) => {
            problems.push(problem);
            String::new()
        }
    };
    if !yaml.is_empty() {
        match scenario::parse_workflows(&yaml, Path::new("proposed.yaml"), "proposed.yaml") {
            Ok(parsed) => {
                for scenario in &parsed {
                    if let Some((step, variable)) = scenario.undefined_variables(&[]).into_iter().next() {
                        problems.push(format!("step `{step}` uses `{{{{{variable}}}}}`, which nothing before it defines"));
                    }
                }
            }
            Err(error) => problems.push(format!("it is not a valid workflow: {}", error.message)),
        }
    }
    Reviewed {
        name: workflow.name.clone(),
        yaml,
        problems,
        writes: workflow.steps.iter().filter(|s| !scenario::is_safe_method(&s.method)).count(),
        assumptions: workflow.assumptions.len(),
    }
}

/// A file name for a workflow: lower-case words joined by hyphens.
pub fn file_stem(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "workflow".to_string()
    } else {
        trimmed.chars().take(60).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHOP: &str = r##"
openapi: 3.0.3
info: { title: t, version: "1" }
paths:
  /customers:
    post:
      requestBody:
        content:
          application/json:
            schema: { $ref: "#/components/schemas/NewCustomer" }
      responses:
        "201": { description: ok, content: { application/json: { schema: { type: object, properties: { id: { type: string } } } } } }
  /customers/{id}:
    get: { responses: { "200": { description: ok } } }
    delete: { responses: { "204": { description: gone } } }
  /orders:
    post:
      requestBody:
        content:
          application/json:
            schema:
              type: object
              required: [customer_id, items]
              properties:
                customer_id: { type: string, example: cus_real_looking_1 }
                items: { type: array, items: { type: object, required: [sku], properties: { sku: { type: string, enum: [A-1] } } } }
      responses: { "201": { description: ok } }
  /orders/{id}:
    get: { responses: { "200": { description: ok } } }
  /orders/{id}/payments:
    get: { responses: { "200": { description: ok } } }
  /payments:
    post:
      parameters:
        - { name: Idempotency-Key, in: header, schema: { type: string } }
        - { name: Authorization, in: header, schema: { type: string } }
      requestBody:
        content:
          application/json:
            schema: { type: object, required: [order_id, amount], properties: { order_id: { type: string }, amount: { type: number, minimum: 0.01 } } }
      responses: { "201": { description: ok } }
components:
  schemas:
    NewCustomer:
      type: object
      required: [name, email]
      properties: { name: { type: string }, email: { type: string, format: email, example: someone.real@corp.example } }
"##;

    fn shop() -> Value {
        serde_yaml_ng::from_str(SHOP).unwrap()
    }

    fn observed() -> Vec<Scenario> {
        scenario::parse_workflows(
            "name: Recorded\nsteps:\n  - request:\n      method: POST\n      path: /notes\n      headers: { X-Trace: abc-secret-trace }\n      body: { title: Quarterly numbers, owner: { email: cfo@corp.example }, tags: [finance] }\n",
            Path::new("w.yaml"),
            "w.yaml",
        )
        .unwrap()
    }

    /// What leaves the machine is the description and the shape of requests: no values from
    /// recorded requests, no header values, no credential parameters, and no examples unless asked.
    #[test]
    fn the_digest_withholds_values() {
        let sent = digest(
            &[shop()],
            &observed(),
            &["POST /payments".into()],
            &DigestOptions {
                examples: false,
                recorded_names: true,
            },
        );
        let text = sent.to_string();
        for private in [
            "Quarterly numbers",
            "cfo@corp.example",
            "abc-secret-trace",
            "finance",
            "someone.real@corp.example",
            "cus_real_looking_1",
        ] {
            assert!(!text.contains(private), "{private} is in the digest");
        }
        assert!(!text.contains("Authorization"), "credential parameters are not described");
        let note = sent["observed_requests"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["path"] == "/notes")
            .unwrap();
        assert_eq!(
            note["body_shape"],
            json!({"title": "string", "owner": {"email": "string"}, "tags": ["string"]})
        );
        assert_eq!(note["headers"], json!(["X-Trace"]));
        // References are inlined, so the digest can be read on its own.
        let create = sent["operations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|o| o["path"] == "/customers")
            .unwrap();
        assert_eq!(create["request_body"]["required"], json!(["name", "email"]));
        assert_eq!(sent["not_reached"], json!(["POST /payments"]));
        // With examples allowed, the description's own examples are kept; recorded values still are not.
        let with = digest(
            &[shop()],
            &observed(),
            &[],
            &DigestOptions {
                examples: true,
                recorded_names: true,
            },
        )
        .to_string();
        assert!(with.contains("cus_real_looking_1") && !with.contains("Quarterly numbers"));
    }

    /// The rules find the three-step chain the generator does not: customer → order → payment,
    /// the payment sent twice with one key, and the order's payments listed.
    #[tokio::test]
    async fn the_offline_provider_proposes_the_idempotency_workflow() {
        let sent = digest(
            &[shop()],
            &[],
            &[],
            &DigestOptions {
                examples: true,
                ..Default::default()
            },
        );
        let answer = Heuristic.propose(&sent).await.unwrap();
        assert!(answer.usage.is_none());
        let payment = answer
            .proposal
            .workflows
            .iter()
            .find(|w| w.name.contains("Idempotency-Key"))
            .expect("an idempotency workflow");
        let lines: Vec<String> = payment
            .steps
            .iter()
            .map(|s| format!("{} {} {}", s.role, s.method, s.path))
            .collect();
        assert_eq!(
            lines,
            [
                "setup POST /customers",
                "setup POST /orders",
                "step POST /payments",
                "step POST /payments",
                "step GET /orders/{{order_id}}/payments",
                "teardown DELETE /customers/{{customer_id}}",
            ]
        );
        assert_eq!(payment.steps[2].headers, payment.steps[3].headers, "the same key twice");
        assert!(payment.steps[1].body_json.as_deref().unwrap().contains("{{customer_id}}"));
        assert!(payment.assumptions.iter().any(|a| a.contains("must not create a second payment")));
        assert!(payment
            .assumptions
            .iter()
            .any(|a| a.contains("`order_id`") && a.contains("POST /orders")));
        assert!(
            payment.assumptions.iter().any(|a| a.contains("POST /orders") && a.contains("$.id")),
            "{:?}",
            payment.assumptions
        );

        let reviewed = review(payment, &sent, &Heuristic.label());
        assert_eq!(reviewed.problems, Vec::<String>::new(), "{}", reviewed.yaml);
        assert_eq!(reviewed.writes, 5);
        assert!(reviewed.yaml.starts_with("# PROPOSED by built-in rules"));
        assert!(reviewed.yaml.contains("It makes 5 writing requests"));
        assert!(reviewed.yaml.contains("Assumptions beyond the API description"));
        // The file is an ordinary workflow: the real parser reads it, and it is deterministic.
        let parsed = scenario::parse_workflows(&reviewed.yaml, Path::new("p.yaml"), "p.yaml").unwrap();
        assert_eq!(parsed[0].setup.len(), 2);
        assert_eq!(parsed[0].steps.len(), 3);
        assert_eq!(review(payment, &sent, &Heuristic.label()).yaml, reviewed.yaml);
    }

    /// A provider's answer is data. An invented endpoint, a credential header, a variable
    /// nothing defines and a body that is not JSON are each rejected, by name.
    #[test]
    fn proposals_that_leave_the_description_are_rejected() {
        let sent = digest(&[shop()], &[], &[], &DigestOptions::default());
        let step = |id: &str, method: &str, path: &str| ProposedStep {
            id: id.into(),
            name: id.into(),
            role: "step".into(),
            method: method.into(),
            path: path.into(),
            ..Default::default()
        };
        let workflow = |steps: Vec<ProposedStep>| ProposedWorkflow {
            name: "x".into(),
            kind: "positive".into(),
            steps,
            ..Default::default()
        };
        let problems = |w: &ProposedWorkflow| review(w, &sent, "test").problems.join(" | ");

        assert!(problems(&workflow(vec![step("a", "POST", "/admin/wipe")])).contains("not in the description"));
        assert!(
            problems(&workflow(vec![step("a", "DELETE", "/orders/{{order_id}}")])).contains("not in the description"),
            "wrong method"
        );
        assert!(problems(&workflow(vec![step("a", "GET", "/orders/{{order_id}}")])).contains("nothing before it defines"));
        let mut with_credentials = step("a", "GET", "/orders/ord_1");
        with_credentials.headers.push(NamedValue {
            name: "Authorization".into(),
            value: "Bearer x".into(),
        });
        assert!(problems(&workflow(vec![with_credentials])).contains("credential header"));
        let mut bad_body = step("a", "POST", "/customers");
        bad_body.body_json = Some("{not json".into());
        assert!(problems(&workflow(vec![bad_body])).contains("not JSON"));
        let mut only_setup = step("a", "POST", "/customers");
        only_setup.role = "setup".into();
        assert!(problems(&workflow(vec![only_setup])).contains("no compared step"));
        // And a plain, valid one passes.
        assert_eq!(problems(&workflow(vec![step("a", "GET", "/orders/ord_1")])), "");
    }

    /// F92, the repair: a name reads as a word, and a recorded address does not say whether
    /// `/users/berlin` names a route or a customer. What is sent as written is what the API
    /// description itself writes: an address that is one of its operations is sent as its
    /// path template, and of any other address, of the headers and of a body's members, the
    /// words the description uses. A person's name, a tenant's slug, a short identifier, a
    /// member that is an e-mail address and a header that carries a tenant in its name are
    /// not among them.
    #[test]
    fn a_recorded_request_is_described_in_the_words_of_the_description() {
        let values = [
            "ada.lovelace",
            "johnsmith",
            "acme-corp",
            "a17",
            "u42",
            "AB12",
            "inv-7",
            "berlin",
            "q3-forecast",
            "margaret_hamilton",
            "x7",
            "stjohns-hospital",
            "r2d2",
            "Ada",
            "jdoe",
            "ACME",
            "sess1",
            "v2",
        ];
        let mut requests = String::from("requests:\n");
        for (n, value) in values.iter().enumerate() {
            // One of the description's operations, a path it does not have, and a last segment.
            requests.push_str(&format!("  - {{ name: a{n}, path: /orders/{value}/payments }}\n"));
            requests.push_str(&format!("  - {{ name: b{n}, path: /api/users/{value}/invoices }}\n"));
            requests.push_str(&format!("  - {{ name: c{n}, path: /api/tenants/t-{value} }}\n"));
        }
        requests.push_str("  - { name: lone, path: /api/people/grace.hopper/profile }\n");
        requests.push_str("  - { name: hdr, path: /payments, method: POST, headers: { X-Tenant-acme-corp: '1', Idempotency-Key: k1, X-Trace: t }, body: { order_id: o1, amount: 2, \"ada.lovelace@corp.example\": { \"ssn-123-45-6789\": 1 }, nickname: x } }\n");
        let known = scenario::parse_requests(&requests, Path::new("r.yaml"), "r.yaml").unwrap();
        let sent = digest(&[shop()], &known, &[], &DigestOptions::default());
        let text = sent.to_string();
        for value in values.iter().filter(|value| **value != "v2") {
            for form in [format!("/{value}/"), format!("/{value}\"")] {
                assert!(!text.contains(&form), "`{value}` is in the digest: {text}");
            }
        }
        for private in [
            "grace.hopper",
            "ada.lovelace@corp.example",
            "ssn-123-45-6789",
            "X-Tenant-acme-corp",
            "nickname",
            "X-Trace",
        ] {
            assert!(!text.contains(private), "`{private}` is in the digest: {text}");
        }
        let observed = sent["observed_requests"].as_array().unwrap();
        let paths: Vec<&str> = observed.iter().map(|r| r["path"].as_str().unwrap()).collect();
        assert_eq!(
            paths,
            [
                "/orders/{id}/payments",
                "/{value}/{value}/{value}/{value}",
                "/{value}/{value}/{value}",
                "/payments"
            ],
            "{text}"
        );
        let payment = observed.iter().find(|r| r["path"] == "/payments").unwrap();
        assert_eq!(payment["headers"], json!(["Idempotency-Key"]));
        assert_eq!(payment["other_headers"], json!(2));
        assert_eq!(
            payment["body_shape"],
            json!({"order_id": "string", "amount": "number", "{member}": {"{member}": "number"}, "{member} 2": "string"})
        );
        // A proposal against the description's own path is still one of the project's requests.
        let step = ProposedStep {
            id: "a".into(),
            name: "a".into(),
            role: "step".into(),
            method: "GET".into(),
            path: "/orders/ord_1/payments".into(),
            ..Default::default()
        };
        let workflow = ProposedWorkflow {
            name: "x".into(),
            kind: "positive".into(),
            steps: vec![step],
            ..Default::default()
        };
        assert_eq!(review(&workflow, &sent, "test").problems, Vec::<String>::new());

        // When a person allows names, words are sent: but not where the recording itself
        // shows that a position holds values, and not a segment with a digit in it.
        let named = digest(
            &[shop()],
            &known,
            &[],
            &DigestOptions {
                examples: false,
                recorded_names: true,
            },
        );
        let text = named.to_string();
        let paths: Vec<&str> = named["observed_requests"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["path"].as_str().unwrap())
            .collect();
        assert!(paths.contains(&"/api/users/{value}/invoices"), "{paths:?}");
        for value in ["johnsmith", "berlin", "margaret_hamilton", "acme-corp", "stjohns-hospital"] {
            assert!(!text.contains(&format!("/users/{value}/")), "`{value}` is in the digest: {text}");
        }
        for value in ["a17", "u42", "AB12", "r2d2", "sess1", "x7"] {
            assert!(!text.contains(&format!("/{value}")), "`{value}` is in the digest: {text}");
        }
        assert!(
            !text.contains("ada.lovelace@corp.example") && !text.contains("ssn-123-45-6789"),
            "{text}"
        );
    }

    /// F92: a recorded address names a route and, in it, values: a token, an identifier, an
    /// e-mail address, a key in the query. The digest carries the route. A proposal written
    /// against that route is still recognised as one of the project's requests.
    #[test]
    fn recorded_addresses_leave_the_machine_as_routes() {
        let known = scenario::parse_requests(
            "requests:\n  - { name: a, path: /api/reset/PATHTOK-u1u1v2v2w3w3x4x4 }\n  - { name: b, path: '/api/groups?auth=INPATHQ-0a0a1b1b2c2c3d3d', headers: { X-Auth: HEADERVAL-1b2c3d4e } }\n  - { name: c, path: /api/v2/users/ada.lovelace@corp.example/orders/1042 }\n  - { name: d, path: '/api/sessions/{{session_id}}/items/550e8400-e29b-41d4-a716-446655440000' }\n  - { name: e, path: /api/keys/kqzjxwvbnmtrplkd }\n  - { name: f, path: /api/positions }\n  - { name: g, path: /oauth2/userProfiles/customers }\n",
            Path::new("r.yaml"),
            "r.yaml",
        )
        .unwrap();
        let sent = digest(
            &[shop()],
            &known,
            &[],
            &DigestOptions {
                examples: false,
                recorded_names: true,
            },
        );
        let text = sent.to_string();
        for private in [
            "PATHTOK-u1u1v2v2w3w3x4x4",
            "INPATHQ-0a0a1b1b2c2c3d3d",
            "HEADERVAL-1b2c3d4e",
            "ada.lovelace@corp.example",
            "1042",
            "550e8400-e29b-41d4-a716-446655440000",
            "kqzjxwvbnmtrplkd",
        ] {
            assert!(!text.contains(private), "{private} is in the digest: {text}");
        }
        let paths: Vec<&str> = sent["observed_requests"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["path"].as_str().unwrap())
            .collect();
        assert_eq!(
            paths,
            [
                "/api/reset/{value}",
                "/api/groups",
                "/api/v2/users/{value}/orders/{value}",
                "/api/sessions/{session_id}/items/{value}",
                "/api/keys/{value}",
                "/api/positions",
                // A segment with a digit in it is a value unless the description writes it.
                "/{value}/userProfiles/customers",
            ]
        );
        // A step that reads one of those items is still one of the project's requests.
        let step = ProposedStep {
            id: "a".into(),
            name: "a".into(),
            role: "step".into(),
            method: "GET".into(),
            path: "/api/reset/abc".into(),
            ..Default::default()
        };
        let workflow = ProposedWorkflow {
            name: "x".into(),
            kind: "positive".into(),
            steps: vec![step],
            ..Default::default()
        };
        assert_eq!(review(&workflow, &sent, "test").problems, Vec::<String>::new());
        // A segment the description itself writes is a route, whatever it looks like.
        let routes: std::collections::HashSet<String> = ["x9k2m4p7q1".to_string()].into();
        assert_eq!(route_of("/x9k2m4p7q1/x9k2m4p7q2", &routes), "/x9k2m4p7q1/{value}");
    }

    #[test]
    fn the_model_request_is_well_formed_and_carries_no_key() {
        let provider = Anthropic {
            api_key: "sk-ant-test-0000000000000000000000000000".into(),
            model: Anthropic::DEFAULT_MODEL.into(),
            base_url: Anthropic::DEFAULT_BASE_URL.into(),
        };
        let body = provider.request_body(&json!({"operations": []}));
        assert_eq!(body["model"], "claude-opus-5-5");
        assert_eq!(body["output_config"]["format"]["type"], "json_schema");
        assert!(
            !body.to_string().contains("sk-ant-test"),
            "the key travels in a header, never in the body"
        );
        // Structured outputs need every object closed.
        fn closed(schema: &Value) {
            if schema.get("type") == Some(&json!("object")) {
                assert_eq!(schema.get("additionalProperties"), Some(&json!(false)), "{schema}");
            }
            match schema {
                Value::Object(map) => map.values().for_each(closed),
                Value::Array(items) => items.iter().for_each(closed),
                _ => {}
            }
        }
        closed(&answer_schema());
        // The schema and the types agree: a value the schema allows deserialises.
        let sample: Proposal = serde_json::from_value(json!({"workflows": [{"name": "n", "purpose": "p", "kind": "positive", "assumptions": [], "variables": [],
            "steps": [{"id": "a", "name": "a", "role": "step", "method": "GET", "path": "/x", "headers": [], "body_json": null, "extract": [], "expect_status": [200]}]}]}))
        .unwrap();
        assert_eq!(sample.workflows[0].steps[0].expect_status, vec![200]);
    }

    #[test]
    fn file_names_are_safe() {
        assert_eq!(
            file_stem("payments retried with the same Idempotency-Key"),
            "payments-retried-with-the-same-idempotency-key"
        );
        assert_eq!(file_stem("../../etc/passwd"), "etc-passwd");
        assert_eq!(file_stem("  "), "workflow");
    }
}
