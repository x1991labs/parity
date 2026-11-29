//! The scenario model every source compiles into, plus the YAML formats for
//! stateful workflows and manually defined requests.

use crate::config::{ComparisonOverride, ConfigError};
use crate::jsonpath::JsonPath;
use crate::template;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceKind {
    Openapi,
    Workflow,
    Request,
    Postman,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Source {
    pub kind: SourceKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variation: Option<String>,
}

/// What a scenario is meant to provoke. It never affects whether two responses
/// are equal; it decides how a *match* is described — two identical errors are
/// only reassuring when an error is what the scenario asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Expectation {
    /// The request is meant to work. Matching errors mean the behaviour was not exercised.
    #[default]
    Success,
    /// The request is deliberately invalid; a client error is the behaviour under test.
    ClientError,
    /// An edge case whose validity the source does not determine; either result is acceptable.
    Any,
}

#[derive(Debug, Clone)]
pub struct Scenario {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub source: Source,
    pub tags: Vec<String>,
    /// Initial variables, copied into each environment's own context.
    pub variables: IndexMap<String, Value>,
    pub setup: Vec<Step>,
    pub steps: Vec<Step>,
    pub teardown: Vec<Step>,
    pub comparison: Option<ComparisonOverride>,
    /// Run alone, before the concurrent scenarios (for workflows that reset shared state).
    pub serial: bool,
    pub expects: Expectation,
    /// Variables to fill, once it is known what exists, with the identifier of a resource
    /// that is present in both environments.
    pub bindings: Vec<Binding>,
    /// The description says this operation needs credentials.
    pub secured: bool,
}

/// "Use a resource that already exists." A read of one item needs the identifier of an item,
/// and a made-up one is answered with 404 by every version of every API. When the collection
/// the item belongs to was read while establishing [identity](crate::identity), the variable
/// gets the identifier of one resource found in both environments: each environment's own.
/// When nothing was found it gets `fallback`, the value the description suggested.
#[derive(Debug, Clone)]
pub struct Binding {
    pub var: String,
    /// The read-only request that lists the collection, as `GET /path`.
    pub collection: String,
    /// The path parameter the variable fills. Which member of a listed item it takes is
    /// decided by this name: a member of the same name, or the item's identifier when the
    /// parameter is named as one.
    pub param: String,
    pub fallback: Value,
}

#[derive(Debug, Clone)]
pub struct Step {
    pub id: String,
    pub name: String,
    pub request: RequestSpec,
    pub extract: IndexMap<String, Extract>,
    pub compare: bool,
    pub comparison: Option<ComparisonOverride>,
    /// Statuses this step is expected to produce. When neither environment
    /// produces one, the scenario is inconclusive rather than "unchanged".
    pub expect_status: Option<Vec<u16>>,
    pub assertions: Vec<Assertion>,
    /// What the step's source knows about the answers its operation gives: the responses a
    /// description declares, or the kind of answer a recording saw. The default is that
    /// nothing is known. An answer of another kind is not that operation's success.
    pub promise: crate::answer::Promise,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Body {
    None,
    Json(Value),
    Text(String),
}

#[derive(Debug, Clone)]
pub struct RequestSpec {
    pub method: String,
    pub path: String,
    pub query: Vec<(String, Value)>,
    pub headers: Vec<(String, String)>,
    pub body: Body,
}

#[derive(Debug, Clone)]
pub enum ExtractFrom {
    Body(JsonPath),
    Header(String),
    Status,
}

#[derive(Debug, Clone)]
pub struct Extract {
    pub from: ExtractFrom,
    /// Treat this value as "the same thing" in both environments when it
    /// shows up in later responses (generated IDs, tokens, …).
    pub correlate: bool,
    /// When the value is absent the step carries on. Used for identifiers a generated request
    /// may or may not produce (a rejected create returns none).
    pub optional: bool,
    /// Set where a generated scenario takes the identifier of the resource its request
    /// creates: the kind of resource (`customer` for `POST /customers`). Such a value is taken
    /// only from an answer that reports success, is the same thing in both environments only
    /// where that resource's identifier is expected, and only once a later request of the
    /// scenario has been answered under it by both. `None` for a value a workflow captures
    /// with `extract`, which keeps the meaning the documentation gives it.
    pub created: Option<String>,
}

#[derive(Debug, Clone)]
pub enum Check {
    Equals(Value),
    Exists(bool),
    Length(usize),
}

#[derive(Debug, Clone)]
pub struct Assertion {
    pub path: JsonPath,
    pub check: Check,
}

impl Assertion {
    pub fn describe(&self) -> String {
        match &self.check {
            Check::Equals(v) => format!("{} equals {}", self.path, v),
            Check::Exists(true) => format!("{} exists", self.path),
            Check::Exists(false) => format!("{} does not exist", self.path),
            Check::Length(n) => format!("{} has length {}", self.path, n),
        }
    }

    pub fn evaluate(&self, body: Option<&Value>) -> bool {
        let found = body.and_then(|b| self.path.first(b));
        match (&self.check, found) {
            (Check::Equals(expected), Some(actual)) => expected == actual,
            (Check::Equals(_), None) => false,
            (Check::Exists(want), found) => found.is_some() == *want,
            (Check::Length(n), Some(Value::Array(items))) => items.len() == *n,
            (Check::Length(n), Some(Value::String(s))) => s.chars().count() == *n,
            (Check::Length(n), Some(Value::Object(map))) => map.len() == *n,
            (Check::Length(_), _) => false,
        }
    }
}

pub fn is_safe_method(method: &str) -> bool {
    matches!(method.to_ascii_uppercase().as_str(), "GET" | "HEAD" | "OPTIONS" | "TRACE")
}

impl Scenario {
    pub fn all_steps(&self) -> impl Iterator<Item = &Step> {
        self.setup.iter().chain(self.steps.iter()).chain(self.teardown.iter())
    }

    pub fn is_mutating(&self) -> bool {
        self.all_steps().any(|s| !is_safe_method(&s.request.method))
    }

    /// For mutating scenarios: is state read back (and compared) after the last mutation?
    pub fn state_verified(&self) -> Option<bool> {
        let last_mutation = self.steps.iter().rposition(|s| !is_safe_method(&s.request.method))?;
        Some(
            self.steps[last_mutation + 1..]
                .iter()
                .any(|s| s.compare && is_safe_method(&s.request.method)),
        )
    }

    /// Checks that every `{{variable}}` is defined before it is used.
    pub fn undefined_variables(&self, environment_variables: &[&str]) -> Vec<(String, String)> {
        let mut defined: Vec<String> = self.variables.keys().cloned().collect();
        defined.extend(environment_variables.iter().map(|s| s.to_string()));
        defined.extend(self.bindings.iter().map(|b| b.var.clone()));
        let mut problems = Vec::new();
        for step in self.all_steps() {
            let mut used = Vec::new();
            template::references(&step.request.path, &mut used);
            for (_, v) in &step.request.query {
                template::references_json(v, &mut used);
            }
            for (_, v) in &step.request.headers {
                template::references(v, &mut used);
            }
            match &step.request.body {
                Body::Json(v) => template::references_json(v, &mut used),
                Body::Text(t) => template::references(t, &mut used),
                Body::None => {}
            }
            for name in used {
                if !defined.contains(&name) {
                    problems.push((step.id.clone(), name));
                }
            }
            defined.extend(step.extract.keys().cloned());
        }
        problems
    }
}

pub fn slug(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut dash = false;
    for c in input.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
            dash = false;
        } else if !dash && !out.is_empty() {
            out.push('-');
            dash = true;
        }
    }
    out.trim_end_matches('-').to_string()
}

// ───────────────────────────── YAML formats ─────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawWorkflow {
    #[serde(default)]
    id: Option<String>,
    name: String,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    variables: IndexMap<String, Value>,
    #[serde(default)]
    serial: bool,
    #[serde(default)]
    setup: Vec<RawStep>,
    steps: Vec<RawStep>,
    #[serde(default)]
    teardown: Vec<RawStep>,
    #[serde(default)]
    compare: Option<ComparisonOverride>,
    /// The requests need credentials (they were recorded carrying one, or the author says so).
    /// Used by the check made before a run to tell protected operations from public ones.
    #[serde(default)]
    credentials: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawWorkflowFile {
    workflows: Vec<RawWorkflow>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawStep {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    request: RawRequest,
    #[serde(default)]
    extract: IndexMap<String, RawExtract>,
    #[serde(default)]
    compare: Option<RawCompare>,
    #[serde(default)]
    expect: Option<RawExpect>,
    #[serde(default)]
    recorded: Option<RawRecorded>,
    #[serde(default)]
    assert: Vec<RawAssertion>,
}

/// What a recording saw in answer to a request: written by `parity import`, and read as the
/// kind of answer to expect (JSON, a page, a redirect). Never compared with anything. For a
/// cURL command, which holds no answer, `parity import` writes `type: text/html` when the
/// command's own `Accept` header asks for a web page.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawRecorded {
    #[serde(default)]
    status: Option<u16>,
    #[serde(default, rename = "type")]
    content_type: Option<String>,
}

impl RawRecorded {
    fn promise(recorded: Option<RawRecorded>) -> crate::answer::Promise {
        match recorded {
            Some(recorded) => crate::answer::Promise::recorded(recorded.status, recorded.content_type.as_deref()),
            None => crate::answer::Promise::default(),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
#[allow(clippy::large_enum_variant)]
enum RawRequest {
    Short(String),
    Full(RawRequestFull),
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawRequestFull {
    #[serde(default = "default_method")]
    method: String,
    path: String,
    #[serde(default)]
    query: IndexMap<String, Value>,
    #[serde(default)]
    headers: IndexMap<String, String>,
    #[serde(default)]
    body: Option<Value>,
    #[serde(default)]
    body_text: Option<String>,
}

fn default_method() -> String {
    "GET".to_string()
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum RawExtract {
    Path(String),
    Detailed {
        #[serde(default)]
        path: Option<String>,
        #[serde(default)]
        header: Option<String>,
        #[serde(default)]
        status: Option<bool>,
        #[serde(default)]
        correlate: Option<bool>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum RawCompare {
    Toggle(bool),
    Rules(ComparisonOverride),
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawExpect {
    status: RawStatusList,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum RawStatusList {
    One(u16),
    Many(Vec<u16>),
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawAssertion {
    path: String,
    // `equals: null` is a real assertion, not an absent one.
    #[serde(default, deserialize_with = "crate::diff::present")]
    equals: Option<Value>,
    #[serde(default)]
    exists: Option<bool>,
    #[serde(default)]
    length: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawManualRequest {
    #[serde(default)]
    id: Option<String>,
    name: String,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default = "default_method")]
    method: String,
    path: String,
    #[serde(default)]
    query: IndexMap<String, Value>,
    #[serde(default)]
    headers: IndexMap<String, String>,
    #[serde(default)]
    body: Option<Value>,
    #[serde(default)]
    body_text: Option<String>,
    #[serde(default)]
    compare: Option<ComparisonOverride>,
    /// The request needs credentials (it was recorded carrying one, or the author says so).
    #[serde(default)]
    credentials: bool,
    #[serde(default)]
    expect: Option<RawExpect>,
    #[serde(default)]
    recorded: Option<RawRecorded>,
    #[serde(default)]
    assert: Vec<RawAssertion>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawRequestsFile {
    requests: Vec<RawManualRequest>,
}

fn build_request(raw: RawRequest, context: &str) -> Result<RequestSpec, ConfigError> {
    let full = match raw {
        RawRequest::Short(line) => {
            let (method, path) = line
                .trim()
                .split_once(char::is_whitespace)
                .ok_or_else(|| ConfigError::new(format!("{context}: request `{line}` must look like `GET /path`")))?;
            RawRequestFull {
                method: method.to_string(),
                path: path.trim().to_string(),
                query: IndexMap::new(),
                headers: IndexMap::new(),
                body: None,
                body_text: None,
            }
        }
        RawRequest::Full(full) => full,
    };
    request_from_parts(full.method, full.path, full.query, full.headers, full.body, full.body_text, context)
}

#[allow(clippy::too_many_arguments)]
fn request_from_parts(
    method: String,
    path: String,
    query: IndexMap<String, Value>,
    headers: IndexMap<String, String>,
    body: Option<Value>,
    body_text: Option<String>,
    context: &str,
) -> Result<RequestSpec, ConfigError> {
    let method = method.trim().to_ascii_uppercase();
    if !matches!(method.as_str(), "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS") {
        return Err(ConfigError::new(format!("{context}: unsupported HTTP method `{method}`")));
    }
    if !path.starts_with('/') && !path.starts_with("{{") {
        return Err(ConfigError::new(format!(
            "{context}: path `{path}` must start with `/` (it is appended to each environment's URL)"
        )));
    }
    if body.is_some() && body_text.is_some() {
        return Err(ConfigError::new(format!("{context}: use either `body` or `body_text`, not both")));
    }
    let body = match (body, body_text) {
        (Some(json), _) => Body::Json(json),
        (None, Some(text)) => Body::Text(text),
        (None, None) => Body::None,
    };
    Ok(RequestSpec {
        method,
        path,
        query: query.into_iter().collect(),
        headers: headers.into_iter().collect(),
        body,
    })
}

/// Parses a request written as `METHOD /path` or as a mapping, the same forms a workflow step accepts.
pub fn parse_request(value: &Value, context: &str) -> Result<RequestSpec, ConfigError> {
    let raw: RawRequest = serde_json::from_value(value.clone()).map_err(|e| ConfigError::new(format!("{context}: {e}")))?;
    build_request(raw, context)
}

fn build_assertions(raw: Vec<RawAssertion>, context: &str) -> Result<Vec<Assertion>, ConfigError> {
    raw.into_iter()
        .map(|a| {
            let path = JsonPath::parse(&a.path).map_err(|e| ConfigError::new(format!("{context}: {e}")))?;
            let check = match (a.equals, a.exists, a.length) {
                (Some(v), None, None) => Check::Equals(v),
                (None, Some(b), None) => Check::Exists(b),
                (None, None, Some(n)) => Check::Length(n),
                _ => {
                    return Err(ConfigError::new(format!(
                        "{context}: assertion on `{}` needs exactly one of `equals`, `exists` or `length`",
                        a.path
                    )))
                }
            };
            Ok(Assertion { path, check })
        })
        .collect()
}

fn build_step(raw: RawStep, index: usize, phase: &str, context: &str) -> Result<Step, ConfigError> {
    let label = raw
        .id
        .clone()
        .or_else(|| raw.name.clone())
        .unwrap_or_else(|| format!("{phase} {}", index + 1));
    let ctx = format!("{context}, {phase} step `{label}`");
    let request = build_request(raw.request, &ctx)?;
    let id = raw.id.clone().unwrap_or_else(|| {
        let prefix = if phase == "steps" { "step".to_string() } else { phase.to_string() };
        format!("{prefix}-{}", index + 1)
    });
    let name = raw.name.unwrap_or_else(|| format!("{} {}", request.method, request.path));
    let mut extract = IndexMap::new();
    for (var, spec) in raw.extract {
        if var.starts_with('$') || var.contains('.') || var.contains('{') {
            return Err(ConfigError::new(format!("{ctx}: `{var}` is not a valid variable name")));
        }
        let parsed = match spec {
            RawExtract::Path(p) => Extract {
                from: ExtractFrom::Body(JsonPath::parse(&p).map_err(|e| ConfigError::new(format!("{ctx}: {e}")))?),
                correlate: true,
                optional: false,
                created: None,
            },
            RawExtract::Detailed {
                path,
                header,
                status,
                correlate,
            } => {
                let from = match (path, header, status) {
                    (Some(p), None, None) => ExtractFrom::Body(JsonPath::parse(&p).map_err(|e| ConfigError::new(format!("{ctx}: {e}")))?),
                    (None, Some(h), None) => ExtractFrom::Header(h),
                    (None, None, Some(true)) => ExtractFrom::Status,
                    _ => {
                        return Err(ConfigError::new(format!(
                            "{ctx}: extract `{var}` needs exactly one of `path`, `header` or `status: true`"
                        )))
                    }
                };
                Extract {
                    from,
                    correlate: correlate.unwrap_or(true),
                    optional: false,
                    created: None,
                }
            }
        };
        extract.insert(var, parsed);
    }
    let (compare, comparison) = match raw.compare {
        None => (phase == "steps", None),
        Some(RawCompare::Toggle(b)) => (b, None),
        Some(RawCompare::Rules(rules)) => (true, Some(rules)),
    };
    Ok(Step {
        id,
        name,
        request,
        extract,
        compare,
        comparison,
        expect_status: raw.expect.map(|e| match e.status {
            RawStatusList::One(s) => vec![s],
            RawStatusList::Many(v) => v,
        }),
        assertions: build_assertions(raw.assert, &ctx)?,
        promise: RawRecorded::promise(raw.recorded),
    })
}

fn build_workflow(raw: RawWorkflow, file_label: &str, file_stem: &str, single: bool) -> Result<Scenario, ConfigError> {
    let context = format!("workflow `{}`", raw.name);
    if raw.steps.is_empty() {
        return Err(ConfigError::new(format!("{context} has no steps")));
    }
    let id = match raw.id {
        Some(id) => format!("workflow:{}", slug(&id)),
        None if single => format!("workflow:{}", slug(file_stem)),
        None => format!("workflow:{}/{}", slug(file_stem), slug(&raw.name)),
    };
    let build_all = |steps: Vec<RawStep>, phase: &str| -> Result<Vec<Step>, ConfigError> {
        steps
            .into_iter()
            .enumerate()
            .map(|(i, s)| build_step(s, i, phase, &context))
            .collect()
    };
    let scenario = Scenario {
        id,
        name: raw.name,
        description: raw.description,
        source: Source {
            kind: SourceKind::Workflow,
            file: Some(file_label.to_string()),
            operation: None,
            variation: None,
        },
        tags: raw.tags,
        variables: raw.variables,
        setup: build_all(raw.setup, "setup")?,
        steps: build_all(raw.steps, "steps")?,
        teardown: build_all(raw.teardown, "teardown")?,
        comparison: raw.compare,
        serial: raw.serial,
        expects: Expectation::Success,
        bindings: Vec::new(),
        secured: raw.credentials,
    };
    let mut seen = Vec::new();
    for step in scenario.all_steps() {
        if seen.contains(&&step.id) {
            return Err(ConfigError::new(format!("{context}: step id `{}` is used more than once", step.id)));
        }
        seen.push(&step.id);
    }
    if let Some(over) = &scenario.comparison {
        crate::config::Comparison::default().with(over).compile()?;
    }
    for step in scenario.all_steps() {
        if let Some(over) = &step.comparison {
            crate::config::Comparison::default().with(over).compile()?;
        }
    }
    Ok(scenario)
}

/// Parses one workflow file (a single workflow, or `workflows: [...]`).
pub fn parse_workflows(raw: &str, file: &Path, label: &str) -> Result<Vec<Scenario>, ConfigError> {
    let stem = file.file_stem().and_then(|s| s.to_str()).unwrap_or("workflow");
    let probe: serde_yaml_ng::Value = serde_yaml_ng::from_str(raw).map_err(|e| ConfigError::from_yaml(e, file))?;
    let is_multi = probe.as_mapping().map(|m| m.contains_key("workflows")).unwrap_or(false);
    let result = if is_multi {
        let parsed: RawWorkflowFile = serde_yaml_ng::from_str(raw).map_err(|e| ConfigError::from_yaml(e, file))?;
        parsed
            .workflows
            .into_iter()
            .map(|w| build_workflow(w, label, stem, false))
            .collect::<Result<Vec<_>, _>>()
    } else {
        let parsed: RawWorkflow = serde_yaml_ng::from_str(raw).map_err(|e| ConfigError::from_yaml(e, file))?;
        build_workflow(parsed, label, stem, true).map(|s| vec![s])
    };
    result.map_err(|e| if e.file.is_none() { e.in_file(file) } else { e })
}

fn build_manual(raw: RawManualRequest, label: Option<&str>) -> Result<Scenario, ConfigError> {
    let context = format!("request `{}`", raw.name);
    let request = request_from_parts(raw.method, raw.path, raw.query, raw.headers, raw.body, raw.body_text, &context)?;
    if let Some(over) = &raw.compare {
        crate::config::Comparison::default().with(over).compile()?;
    }
    let id = format!("request:{}", slug(raw.id.as_deref().unwrap_or(&raw.name)));
    let operation = format!("{} {}", request.method, request.path);
    Ok(Scenario {
        id,
        name: raw.name.clone(),
        description: raw.description,
        source: Source {
            kind: SourceKind::Request,
            file: label.map(|s| s.to_string()),
            operation: Some(operation),
            variation: None,
        },
        tags: raw.tags,
        variables: IndexMap::new(),
        setup: Vec::new(),
        steps: vec![Step {
            id: "request".to_string(),
            name: raw.name,
            request,
            extract: IndexMap::new(),
            compare: true,
            comparison: None,
            expect_status: raw.expect.map(|e| match e.status {
                RawStatusList::One(s) => vec![s],
                RawStatusList::Many(v) => v,
            }),
            assertions: build_assertions(raw.assert, &context)?,
            promise: RawRecorded::promise(raw.recorded),
        }],
        teardown: Vec::new(),
        comparison: raw.compare,
        serial: false,
        expects: Expectation::Success,
        bindings: Vec::new(),
        secured: raw.credentials,
    })
}

/// Parses a `requests:` file.
pub fn parse_requests(raw: &str, file: &Path, label: &str) -> Result<Vec<Scenario>, ConfigError> {
    let parsed: RawRequestsFile = serde_yaml_ng::from_str(raw).map_err(|e| ConfigError::from_yaml(e, file))?;
    parsed
        .requests
        .into_iter()
        .map(|r| build_manual(r, Some(label)))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| if e.file.is_none() { e.in_file(file) } else { e })
}

/// Parses requests written inline in `parity.yaml`.
pub fn parse_inline_requests(items: &[Value]) -> Result<Vec<Scenario>, ConfigError> {
    items
        .iter()
        .map(|item| {
            let raw: RawManualRequest =
                serde_json::from_value(item.clone()).map_err(|e| ConfigError::new(format!("inline request is invalid: {e}")))?;
            build_manual(raw, None)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const WORKFLOW: &str = r#"
name: Order lifecycle
tags: [orders]
variables:
  email: "ada+{{$run}}@example.test"
setup:
  - request: POST /__reset
steps:
  - id: create_customer
    name: Create a customer
    request:
      method: post
      path: /customers
      body: { name: Ada, email: "{{email}}" }
    extract:
      customer_id: $.id
    expect: { status: 201 }
  - id: get_customer
    request: GET /customers/{{customer_id}}
    assert:
      - path: $.name
        equals: Ada
    compare:
      ignore: [$.createdAt]
teardown:
  - request: DELETE /customers/{{customer_id}}
"#;

    #[test]
    fn parses_a_workflow() {
        let scenarios = parse_workflows(WORKFLOW, Path::new("tests/parity/order.yaml"), "tests/parity/order.yaml").unwrap();
        let s = &scenarios[0];
        assert_eq!(s.id, "workflow:order");
        assert_eq!(s.setup.len(), 1);
        assert!(!s.setup[0].compare, "setup steps are not compared by default");
        assert_eq!(s.steps[0].request.method, "POST");
        assert_eq!(s.steps[0].expect_status, Some(vec![201]));
        assert!(s.steps[0].extract.contains_key("customer_id"));
        assert_eq!(s.steps[1].name, "GET /customers/{{customer_id}}");
        assert!(s.steps[1].comparison.is_some());
        assert!(s.is_mutating());
        assert_eq!(s.state_verified(), Some(true));
        assert!(s.undefined_variables(&[]).is_empty());
    }

    #[test]
    fn detects_unverified_state_and_undefined_variables() {
        let raw = "name: w\nsteps:\n  - request: GET /a/{{nope}}\n  - request: POST /b\n";
        let s = &parse_workflows(raw, Path::new("w.yaml"), "w.yaml").unwrap()[0];
        assert_eq!(s.state_verified(), Some(false));
        assert_eq!(s.undefined_variables(&[]), vec![("step-1".to_string(), "nope".to_string())]);
        assert!(s.undefined_variables(&["nope"]).is_empty());
    }

    #[test]
    fn rejects_invalid_workflows() {
        for raw in [
            "name: w\nsteps: []\n",
            "name: w\nsteps:\n  - request: FETCH /a\n",
            "name: w\nsteps:\n  - request: GET a\n",
            "name: w\nsteps:\n  - request: GET /a\n    extract: { v: { path: $.a, header: X } }\n",
            "name: w\nsteps:\n  - id: a\n    request: GET /a\n  - id: a\n    request: GET /b\n",
            "name: w\nsteps:\n  - request: GET /a\n    surprise: true\n",
            "name: w\nsteps:\n  - request: GET /a\n    assert: [{ path: $.a }]\n",
        ] {
            assert!(parse_workflows(raw, Path::new("w.yaml"), "w.yaml").is_err(), "should reject: {raw}");
        }
    }

    #[test]
    fn parses_manual_requests() {
        let raw = "requests:\n  - name: List products\n    path: /products\n    query: { limit: 10 }\n  - name: Create\n    method: POST\n    path: /products\n    body: { name: x }\n    expect: { status: [201, 200] }\n";
        let scenarios = parse_requests(raw, Path::new("r.yaml"), "r.yaml").unwrap();
        assert_eq!(scenarios.len(), 2);
        assert_eq!(scenarios[0].id, "request:list-products");
        assert_eq!(scenarios[0].steps[0].request.query, vec![("limit".to_string(), json!(10))]);
        assert!(!scenarios[0].is_mutating());
        assert_eq!(scenarios[0].state_verified(), None);
        assert_eq!(scenarios[1].steps[0].expect_status, Some(vec![201, 200]));
    }

    #[test]
    fn assertions_evaluate() {
        let body = json!({"status": "paid", "items": [1, 2]});
        let a = |path: &str, check| Assertion {
            path: JsonPath::parse(path).unwrap(),
            check,
        };
        assert!(a("$.status", Check::Equals(json!("paid"))).evaluate(Some(&body)));
        assert!(!a("$.status", Check::Equals(json!("open"))).evaluate(Some(&body)));
        assert!(a("$.items", Check::Length(2)).evaluate(Some(&body)));
        assert!(a("$.nope", Check::Exists(false)).evaluate(Some(&body)));
        // `equals: null` parses as an assertion against JSON null.
        let parsed = &parse_workflows(
            "name: w\nsteps:\n  - request: GET /a\n    assert:\n      - { path: $.user, equals: null }\n",
            Path::new("w.yaml"),
            "w.yaml",
        )
        .unwrap()[0];
        assert!(parsed.steps[0].assertions[0].evaluate(Some(&json!({"user": null}))));
        assert!(!parsed.steps[0].assertions[0].evaluate(Some(&json!({"user": {"id": 1}}))));
        assert!(!a("$.status", Check::Exists(true)).evaluate(None));
    }
}
