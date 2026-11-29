//! The operation model that is kept after generation.
//!
//! Today's engine chooses every request value while loading its sources and then drops what it
//! knew about the operations. This model keeps it: each operation's address, its slots, what
//! its description promises to answer, and where it sits in the address tree. The request "as
//! described" is not rebuilt here. It is taken from the engine's own generator, so the request
//! a parameterless read sends is the frozen generator's.

use parity_engine::scenario::Scenario;
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

pub const METHODS: [&str; 7] = ["get", "put", "post", "delete", "patch", "head", "options"];

/// One piece of a path template between two slashes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub enum Segment {
    Literal(String),
    /// A path parameter, with whatever literal text the template writes around it
    /// (`{ID}.html` has the suffix `.html`).
    Slot { index: usize, prefix: String, suffix: String },
}

/// An input of an operation that names a resource. A path parameter is always one: no value is
/// ever generated for it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Slot {
    pub name: String,
    pub json_type: String,
    /// What the description itself gives: `example`, `examples`, `default`, `const`.
    pub declared: Vec<Value>,
    /// The description's `enum`, in its order.
    pub enumeration: Vec<Value>,
}

/// The members an error response of an operation declares: what the description says a
/// failure looks like.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ErrorDocument {
    pub required: Vec<String>,
    pub properties: Vec<String>,
}

/// What the description says a successful answer looks like.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub enum Promise {
    Json {
        top: Option<String>,
        required: Vec<String>,
        properties: Vec<String>,
        /// For an array: the members its items declare.
        item_properties: Vec<String>,
        /// For a top-level member the description lists the values of (`enum`, `const`): those
        /// values, each as JSON text.
        allowed: Vec<(String, Vec<String>)>,
        /// The error documents the same operation declares (`4xx`, `5xx`, `default`).
        errors: Vec<ErrorDocument>,
    },
    /// Another media type, such as `text/html`.
    Media(String),
    /// An answer declared to have no body.
    Empty,
    /// A success status with nothing said about the body.
    Undeclared,
}

impl Promise {
    /// A promise an answer can be held to: members are declared. Anything weaker is treated as
    /// no promise, and the answer must then differ from the answer to an absent sibling address.
    pub fn is_strong(&self) -> bool {
        match self {
            Promise::Json {
                top,
                required,
                properties,
                item_properties,
                ..
            } => {
                if top.as_deref() == Some("array") {
                    !item_properties.is_empty()
                } else {
                    !required.is_empty() || !properties.is_empty()
                }
            }
            Promise::Empty => true,
            Promise::Media(_) | Promise::Undeclared => false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Role {
    /// No parameter in the address and no item address below it.
    Plain,
    /// An item address exists directly below this one.
    Collection,
    /// The address ends in a parameter.
    Item,
    /// A literal segment below an item.
    SubResource,
}

/// The request the frozen generator would send for the operation's `valid` scenario.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Described {
    pub path: String,
    pub query: Vec<(String, Value)>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Operation {
    /// `GET /orders/{id}`, as the engine names it.
    pub id: String,
    pub method: String,
    pub template: String,
    pub segments: Vec<Segment>,
    /// Path parameters, in the order they appear in the address.
    pub slots: Vec<Slot>,
    pub promise: Promise,
    pub role: Role,
    pub described: Option<Described>,
    /// The template cannot be addressed safely (two parameters in one segment, a parameter the
    /// description does not define).
    pub unsupported: Option<String>,
}

impl Operation {
    pub fn is_read(&self) -> bool {
        self.method == "GET"
    }

    /// The address up to and including path parameter `slot`, with parameter names erased:
    /// `/orgs/{}/teams/{}`. A binding is keyed by this and the parameter's name.
    pub fn address(&self, slot: usize) -> String {
        let mut out = String::new();
        for segment in &self.segments {
            out.push('/');
            match segment {
                Segment::Literal(text) => out.push_str(text),
                Segment::Slot { index, prefix, suffix } => {
                    out.push_str(prefix);
                    out.push_str("{}");
                    out.push_str(suffix);
                    if *index == slot {
                        return out;
                    }
                }
            }
        }
        out
    }

    /// The whole address with parameter names erased.
    pub fn full_address(&self) -> String {
        erase(&self.template)
    }

    /// Position of the segment that holds path parameter `slot`.
    pub fn slot_position(&self, slot: usize) -> Option<usize> {
        self.segments
            .iter()
            .position(|s| matches!(s, Segment::Slot { index, .. } if *index == slot))
    }
}

fn erase(template: &str) -> String {
    let mut out = String::new();
    let mut inside = false;
    for c in template.chars() {
        match c {
            '{' => {
                inside = true;
                out.push_str("{}");
            }
            '}' => inside = false,
            _ if inside => {}
            _ => out.push(c),
        }
    }
    out
}

#[derive(Debug, Clone, Serialize)]
pub struct ApiModel {
    pub operations: Vec<Operation>,
    /// The path every request is sent under, as the engine resolved it for these environments.
    pub base_path: String,
}

/// One node of the address tree: an address, the operations served at it and what lies below.
#[derive(Debug, Clone, Default, Serialize)]
pub struct Address {
    pub operations: Vec<String>,
    pub parent: Option<String>,
    pub children: Vec<String>,
}

/// The address tree: every prefix of every template, with parameter names erased.
pub fn addresses(model: &ApiModel) -> BTreeMap<String, Address> {
    let mut tree: BTreeMap<String, Address> = BTreeMap::new();
    tree.entry("/".to_string()).or_default();
    for operation in &model.operations {
        let erased = operation.full_address();
        let parts: Vec<&str> = erased.split('/').filter(|p| !p.is_empty()).collect();
        let mut parent = "/".to_string();
        for depth in 1..=parts.len() {
            let here = format!("/{}", parts[..depth].join("/"));
            let node = tree.entry(here.clone()).or_default();
            if node.parent.is_none() {
                node.parent = Some(parent.clone());
            }
            let above = tree.entry(parent.clone()).or_default();
            if !above.children.contains(&here) {
                above.children.push(here.clone());
            }
            parent = here;
        }
        tree.entry(parent).or_default().operations.push(operation.id.clone());
    }
    tree
}

struct Spec<'a> {
    root: &'a Value,
}

impl<'a> Spec<'a> {
    fn deref(&self, mut value: &'a Value) -> &'a Value {
        for _ in 0..16 {
            match value.get("$ref").and_then(Value::as_str).and_then(|r| r.strip_prefix('#')) {
                Some(pointer) => match self.root.pointer(pointer) {
                    Some(target) => value = target,
                    None => return &Value::Null,
                },
                None => return value,
            }
        }
        &Value::Null
    }

    fn schema_type(&self, schema: &'a Value) -> Option<String> {
        match schema.get("type") {
            Some(Value::String(t)) => Some(t.clone()),
            Some(Value::Array(types)) => types.iter().filter_map(Value::as_str).find(|t| *t != "null").map(str::to_string),
            _ if schema.get("properties").is_some() => Some("object".to_string()),
            _ if schema.get("items").is_some() => Some("array".to_string()),
            _ => None,
        }
    }

    /// Declared member names and required members of an object schema, through `allOf`.
    fn members(&self, schema: &'a Value, properties: &mut Vec<String>, required: &mut Vec<String>, depth: usize) {
        if depth > 8 {
            return;
        }
        let schema = self.deref(schema);
        if let Some(map) = schema.get("properties").and_then(Value::as_object) {
            for name in map.keys() {
                if !properties.contains(name) {
                    properties.push(name.clone());
                }
            }
        }
        for name in schema.get("required").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
            if !required.iter().any(|r| r == name) {
                required.push(name.to_string());
            }
        }
        for part in schema.get("allOf").and_then(Value::as_array).into_iter().flatten() {
            self.members(part, properties, required, depth + 1);
        }
    }

    /// A success declared without a body is an empty answer for a write, which commonly has
    /// none. For a read it is no promise at all: descriptions leave the body out of laziness,
    /// and a read that returns nothing has not been reached.
    fn promise(&self, operation: &'a Value, read: bool) -> Promise {
        let Some(responses) = operation.get("responses").and_then(Value::as_object) else {
            return Promise::Undeclared;
        };
        let mut success: Vec<(&String, &Value)> = responses
            .iter()
            .filter(|(code, _)| code.starts_with('2'))
            .map(|(code, response)| (code, self.deref(response)))
            .collect();
        success.sort_by(|a, b| a.0.cmp(b.0));
        let Some((code, response)) = success.first() else {
            return Promise::Undeclared;
        };
        let Some(content) = response.get("content").and_then(Value::as_object).filter(|c| !c.is_empty()) else {
            return if code.as_str() == "204" || !read { Promise::Empty } else { Promise::Undeclared };
        };
        let json = content.iter().find(|(media, _)| media.contains("json") || media.as_str() == "*/*");
        let Some((_, media)) = json else {
            return Promise::Media(content.keys().next().cloned().unwrap_or_default().to_ascii_lowercase());
        };
        let Some(schema) = media.get("schema").map(|s| self.deref(s)) else {
            return Promise::Undeclared;
        };
        let mut top = self.schema_type(schema);
        let (mut properties, mut required) = (Vec::new(), Vec::new());
        self.members(schema, &mut properties, &mut required, 0);
        if top.is_none() && schema.get("allOf").is_some() && !properties.is_empty() {
            top = Some("object".to_string());
        }
        let mut item_properties = Vec::new();
        if top.as_deref() == Some("array") {
            if let Some(items) = schema.get("items") {
                let mut unused = Vec::new();
                self.members(items, &mut item_properties, &mut unused, 0);
            }
        }
        let mut allowed = Vec::new();
        self.allowed(schema, &mut allowed, 0);
        // What the same operation says an error looks like.
        let mut errors: Vec<ErrorDocument> = Vec::new();
        for (code, response) in responses {
            if code.starts_with('2') {
                continue;
            }
            let content = self.deref(response).get("content").and_then(Value::as_object);
            let schema = content
                .and_then(|c| c.iter().find(|(media, _)| media.contains("json") || media.as_str() == "*/*"))
                .and_then(|(_, media)| media.get("schema"));
            let Some(schema) = schema else { continue };
            let (mut properties, mut required) = (Vec::new(), Vec::new());
            self.members(schema, &mut properties, &mut required, 0);
            let document = ErrorDocument { required, properties };
            if !document.properties.is_empty() && !errors.contains(&document) {
                errors.push(document);
            }
        }
        Promise::Json {
            top,
            required,
            properties,
            item_properties,
            allowed,
            errors,
        }
    }

    /// The values the description lists for each top-level member of an object schema, through
    /// `allOf`: `enum`, or the one value of `const`.
    fn allowed(&self, schema: &'a Value, out: &mut Vec<(String, Vec<String>)>, depth: usize) {
        if depth > 8 {
            return;
        }
        let schema = self.deref(schema);
        if let Some(map) = schema.get("properties").and_then(Value::as_object) {
            for (name, member) in map {
                let member = self.deref(member);
                let values: Option<Vec<String>> = match (member.get("enum").and_then(Value::as_array), member.get("const")) {
                    (Some(values), _) if !values.is_empty() => Some(values.iter().map(Value::to_string).collect()),
                    (_, Some(value)) => Some(vec![value.to_string()]),
                    _ => None,
                };
                if let Some(values) = values {
                    if !out.iter().any(|(known, _)| known == name) {
                        out.push((name.clone(), values));
                    }
                }
            }
        }
        for part in schema.get("allOf").and_then(Value::as_array).into_iter().flatten() {
            self.allowed(part, out, depth + 1);
        }
    }

    fn slot(&self, name: &str, params: &[&'a Value]) -> Option<Slot> {
        let param = params
            .iter()
            .rev()
            .find(|p| p.get("in").and_then(Value::as_str) == Some("path") && p.get("name").and_then(Value::as_str) == Some(name))?;
        let schema = param.get("schema").map(|s| self.deref(s)).unwrap_or(&Value::Null);
        let mut declared = Vec::new();
        let mut push = |value: Option<&Value>| {
            if let Some(value) = value {
                if !declared.contains(value) {
                    declared.push(value.clone());
                }
            }
        };
        push(param.get("example"));
        for example in param.get("examples").and_then(Value::as_object).into_iter().flat_map(|m| m.values()) {
            push(self.deref(example).get("value"));
        }
        push(schema.get("example"));
        push(schema.get("examples").and_then(Value::as_array).and_then(|a| a.first()));
        push(schema.get("default"));
        push(schema.get("const"));
        Some(Slot {
            name: name.to_string(),
            json_type: self.schema_type(schema).unwrap_or_else(|| "string".to_string()),
            declared,
            enumeration: schema.get("enum").and_then(Value::as_array).cloned().unwrap_or_default(),
        })
    }
}

/// Splits a template into segments and names the parameters in order.
fn parse_template(template: &str) -> Result<(Vec<Segment>, Vec<String>), String> {
    let mut segments = Vec::new();
    let mut names = Vec::new();
    for part in template.split('/').filter(|p| !p.is_empty()) {
        match (part.find('{'), part.find('}')) {
            (None, None) => segments.push(Segment::Literal(part.to_string())),
            (Some(open), Some(close)) if open < close => {
                let (prefix, name, suffix) = (&part[..open], &part[open + 1..close], &part[close + 1..]);
                if suffix.contains('{') || suffix.contains('}') || name.is_empty() {
                    return Err(format!("segment `{part}` holds more than one parameter"));
                }
                segments.push(Segment::Slot {
                    index: names.len(),
                    prefix: prefix.to_string(),
                    suffix: suffix.to_string(),
                });
                names.push(name.to_string());
            }
            _ => return Err(format!("segment `{part}` is not a well-formed parameter")),
        }
    }
    Ok((segments, names))
}

impl ApiModel {
    /// Builds the model from an OpenAPI 3 document whose references are local. The engine's
    /// `sources::openapi_documents` gives such a document, Swagger 2 converted.
    pub fn from_openapi(document: &Value) -> ApiModel {
        let spec = Spec { root: document };
        let mut operations = Vec::new();
        let empty = serde_json::Map::new();
        let paths = document.get("paths").and_then(Value::as_object).unwrap_or(&empty);
        for (template, item) in paths {
            let item = spec.deref(item);
            let shared: Vec<&Value> = item
                .get("parameters")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(|p| spec.deref(p))
                .collect();
            for method in METHODS {
                let Some(operation) = item.get(method) else { continue };
                let mut params = shared.clone();
                params.extend(
                    operation
                        .get("parameters")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .map(|p| spec.deref(p)),
                );
                let method = method.to_ascii_uppercase();
                let mut unsupported = None;
                let (segments, names) = match parse_template(template) {
                    Ok(parsed) => parsed,
                    Err(why) => {
                        unsupported = Some(why);
                        (Vec::new(), Vec::new())
                    }
                };
                let mut slots = Vec::new();
                for name in &names {
                    match spec.slot(name, &params) {
                        Some(slot) => slots.push(slot),
                        None => {
                            // The address names a parameter the description never defines.
                            slots.push(Slot {
                                name: name.clone(),
                                json_type: "string".to_string(),
                                declared: Vec::new(),
                                enumeration: Vec::new(),
                            });
                        }
                    }
                }
                let promise = spec.promise(operation, method == "GET");
                operations.push(Operation {
                    id: format!("{method} {template}"),
                    method,
                    template: template.clone(),
                    segments,
                    slots,
                    promise,
                    role: Role::Plain,
                    described: None,
                    unsupported,
                });
            }
        }
        let erased: BTreeSet<String> = operations.iter().map(|o| o.full_address()).collect();
        for operation in &mut operations {
            let here = operation.full_address();
            let has_item_below = erased.contains(&format!("{here}/{{}}"));
            operation.role = match operation.segments.last() {
                Some(Segment::Slot { .. }) => Role::Item,
                _ if has_item_below => Role::Collection,
                _ if operation.slots.is_empty() => Role::Plain,
                _ => Role::SubResource,
            };
        }
        ApiModel {
            operations,
            base_path: String::new(),
        }
    }

    /// Attaches, to each operation, the request of its `valid` scenario as the engine's own
    /// generator wrote it, and takes the base path from where the engine put those requests.
    pub fn attach_described(&mut self, scenarios: &[Scenario]) {
        let mut base: Option<String> = None;
        for scenario in scenarios {
            if scenario.source.variation.as_deref() != Some("valid") {
                continue;
            }
            let Some(name) = scenario.source.operation.as_deref() else { continue };
            let Some(step) = scenario.steps.last() else { continue };
            let Some(operation) = self.operations.iter_mut().find(|o| o.id == name) else { continue };
            let sent: Vec<&str> = step.request.path.split('/').filter(|p| !p.is_empty()).collect();
            let own = operation.template.split('/').filter(|p| !p.is_empty()).count();
            if sent.len() >= own && base.is_none() {
                let prefix = &sent[..sent.len() - own];
                base = Some(if prefix.is_empty() { String::new() } else { format!("/{}", prefix.join("/")) });
            }
            operation.described = Some(Described {
                path: step.request.path.clone(),
                query: step.request.query.clone(),
            });
        }
        self.base_path = base.unwrap_or_default();
    }

    pub fn reads(&self) -> impl Iterator<Item = &Operation> {
        self.operations.iter().filter(|o| o.is_read())
    }

    pub fn operation(&self, id: &str) -> Option<&Operation> {
        self.operations.iter().find(|o| o.id == id)
    }

    /// The values that would turn path parameter `slot` of `operation` into a literal segment
    /// another template has at the same place under the same parent. A harvested value equal
    /// to one of them would address another operation, so it is refused. The comparison is
    /// made on the segment as it would be sent: for `/exports/{id}.csv` beside
    /// `/exports/purge.csv` the value to refuse is `purge`.
    pub fn sibling_literals(&self, operation: &Operation, slot: usize) -> BTreeSet<String> {
        let mut out = BTreeSet::new();
        let Some(position) = operation.slot_position(slot) else { return out };
        let Segment::Slot { prefix, suffix, .. } = &operation.segments[position] else { return out };
        let parent: Vec<String> = erase_segments(&operation.segments[..position]);
        for other in &self.operations {
            if other.segments.len() <= position || erase_segments(&other.segments[..position]) != parent {
                continue;
            }
            let Segment::Literal(text) = &other.segments[position] else { continue };
            // Routes are matched without regard to case by some servers: so is this.
            let lower = text.to_ascii_lowercase();
            let (before, after) = (prefix.to_ascii_lowercase(), suffix.to_ascii_lowercase());
            if lower.len() >= before.len() + after.len() && lower.starts_with(&before) && lower.ends_with(&after) && text.is_char_boundary(before.len()) && text.is_char_boundary(text.len() - after.len()) {
                out.insert(text[before.len()..text.len() - after.len()].to_string());
            }
        }
        out
    }
}

impl ApiModel {
    /// Whether one of `values`, the path values of a request of `operation`, turns the address
    /// into a literal address the description gives another operation: see
    /// [`ApiModel::sibling_literals`]. Such a request is that other operation's address being
    /// asked, not this operation with an identifier.
    pub fn names_another_operation(&self, operation: &Operation, values: &[String]) -> bool {
        values
            .iter()
            .enumerate()
            .any(|(slot, value)| self.sibling_literals(operation, slot).iter().any(|literal| literal.eq_ignore_ascii_case(value)))
    }
}

fn erase_segments(segments: &[Segment]) -> Vec<String> {
    segments
        .iter()
        .map(|s| match s {
            Segment::Literal(text) => text.clone(),
            Segment::Slot { prefix, suffix, .. } => format!("{prefix}{{}}{suffix}"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn document() -> Value {
        json!({
            "openapi": "3.0.3",
            "paths": {
                "/orgs": { "get": { "responses": { "200": { "content": { "application/json": { "schema": {
                    "type": "array", "items": { "$ref": "#/components/schemas/Org" } } } } } } } },
                "/orgs/{orgKey}": {
                    "parameters": [{ "name": "orgKey", "in": "path", "required": true, "schema": { "type": "string", "example": "acme" } }],
                    "get": { "responses": { "200": { "content": { "application/json": { "schema": { "$ref": "#/components/schemas/Org" } } } } } },
                    "delete": { "responses": { "204": { "description": "gone" } } }
                },
                "/orgs/search": { "get": { "responses": { "200": { "description": "ok" } } } },
                "/view/{ID}.html": {
                    "get": {
                        "parameters": [{ "name": "ID", "in": "path", "required": true, "schema": { "type": "string" } }],
                        "responses": { "200": { "content": { "text/html": { "schema": { "type": "string" } } } } }
                    }
                }
            },
            "components": { "schemas": { "Org": { "type": "object", "required": ["id"], "properties": { "id": { "type": "string" }, "title": { "type": "string" } } } } }
        })
    }

    #[test]
    fn operations_slots_promises_and_roles_are_read_from_the_description() {
        let model = ApiModel::from_openapi(&document());
        let list = model.operation("GET /orgs").unwrap();
        assert_eq!(list.role, Role::Collection);
        assert!(list.promise.is_strong());
        let item = model.operation("GET /orgs/{orgKey}").unwrap();
        assert_eq!(item.role, Role::Item);
        assert_eq!(item.slots[0].declared, vec![json!("acme")]);
        assert_eq!(item.address(0), "/orgs/{}");
        assert_eq!(model.operation("DELETE /orgs/{orgKey}").unwrap().promise, Promise::Empty);
        assert_eq!(model.operation("GET /orgs/search").unwrap().promise, Promise::Undeclared);
        let page = model.operation("GET /view/{ID}.html").unwrap();
        assert_eq!(page.promise, Promise::Media("text/html".to_string()));
        assert_eq!(
            page.segments[1],
            Segment::Slot {
                index: 0,
                prefix: String::new(),
                suffix: ".html".to_string()
            }
        );
    }

    #[test]
    fn a_sibling_route_name_is_known_for_each_slot() {
        let model = ApiModel::from_openapi(&document());
        let item = model.operation("GET /orgs/{orgKey}").unwrap();
        assert!(model.sibling_literals(item, 0).contains("search"));
    }

    #[test]
    fn a_sibling_route_is_compared_with_the_segment_as_it_would_be_sent() {
        let mut document = document();
        document["paths"]["/view/latest.html"] = json!({ "get": { "responses": { "200": { "description": "ok" } } } });
        document["paths"]["/view/PURGE.HTML"] = json!({ "post": { "responses": { "204": { "description": "gone" } } } });
        document["paths"]["/view/index"] = json!({ "get": { "responses": { "200": { "description": "ok" } } } });
        let model = ApiModel::from_openapi(&document);
        let page = model.operation("GET /view/{ID}.html").unwrap();
        let refused = model.sibling_literals(page, 0);
        // `latest` and `PURGE` would become those routes once `.html` is added. `index` would
        // not: `/view/index.html` is no described address.
        assert_eq!(refused.into_iter().collect::<Vec<_>>(), vec!["PURGE".to_string(), "latest".to_string()]);
    }

    #[test]
    fn the_address_tree_links_each_address_to_its_parent() {
        let model = ApiModel::from_openapi(&document());
        let tree = addresses(&model);
        assert_eq!(tree["/orgs/{}"].parent.as_deref(), Some("/orgs"));
        assert!(tree["/orgs"].children.contains(&"/orgs/{}".to_string()));
        assert_eq!(tree["/orgs/{}"].operations.len(), 2);
    }
}
