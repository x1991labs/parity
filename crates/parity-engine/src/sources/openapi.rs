//! Scenario generation from OpenAPI 3.x documents.
//!
//! For every operation the generator builds one valid request and then varies
//! it one aspect at a time: drop a required field, send null, step over a
//! numeric or length boundary, use a value outside an enum, send the wrong
//! type, empty a collection. Each variation is a separate single-request
//! scenario with a stable id.
//!
//! The output is a bounded, reproducible *sample* of the input space. It says
//! nothing about inputs it did not try, and stateless requests cannot reach
//! behaviour that depends on earlier calls — that is what workflows are for.

use crate::config::{ConfigError, Generation, Variation};
use crate::jsonpath::JsonPath;
use crate::rng::Rng;
use crate::scenario::{Body, ExtractFrom, RequestSpec, Scenario, Source, SourceKind, Step};
use indexmap::IndexMap;
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use serde_json::{json, Map, Value};

const PATH_VALUE: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'.').remove(b'_').remove(b'~');
const METHODS: [&str; 7] = ["get", "put", "post", "delete", "patch", "head", "options"];
const INVALID_ENUM: &str = "__parity_invalid_enum__";

#[derive(Debug, Clone, Default)]
pub struct Filter {
    pub include: Vec<String>,
    pub exclude: Vec<String>,
}

impl Filter {
    pub fn allows(&self, subject: &str) -> bool {
        let included = self.include.is_empty() || self.include.iter().any(|p| glob_match(p, subject));
        included && !self.exclude.iter().any(|p| glob_match(p, subject))
    }
}

/// `*` matches any run of characters; matching is case-insensitive.
pub fn glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.to_lowercase().chars().collect();
    let t: Vec<char> = text.to_lowercase().chars().collect();
    let (mut pi, mut ti, mut star, mut mark) = (0usize, 0usize, None::<usize>, 0usize);
    while ti < t.len() {
        if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            mark = ti;
            pi += 1;
        } else if pi < p.len() && p[pi] == t[ti] {
            pi += 1;
            ti += 1;
        } else if let Some(s) = star {
            pi = s + 1;
            mark += 1;
            ti = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

#[derive(Debug, Clone)]
enum Seg {
    Key(String),
    Index(usize),
}

fn render_path(root: &str, path: &[Seg]) -> String {
    let mut out = root.to_string();
    for seg in path {
        match seg {
            Seg::Key(k) => {
                if !out.is_empty() {
                    out.push('.');
                }
                out.push_str(k);
            }
            Seg::Index(i) => out.push_str(&format!("[{i}]")),
        }
    }
    out
}

fn get_at<'a>(value: &'a Value, path: &[Seg]) -> Option<&'a Value> {
    let mut current = value;
    for seg in path {
        current = match seg {
            Seg::Key(k) => current.as_object()?.get(k)?,
            Seg::Index(i) => current.as_array()?.get(*i)?,
        };
    }
    Some(current)
}

/// Replaces (or with `None`, removes) the value at `path`.
fn set_at(value: &mut Value, path: &[Seg], new: Option<Value>) {
    let Some((last, parents)) = path.split_last() else {
        if let Some(v) = new {
            *value = v;
        }
        return;
    };
    let mut current = value;
    for seg in parents {
        let next = match seg {
            Seg::Key(k) => current.as_object_mut().and_then(|m| m.get_mut(k)),
            Seg::Index(i) => current.as_array_mut().and_then(|a| a.get_mut(*i)),
        };
        match next {
            Some(n) => current = n,
            None => return,
        }
    }
    match (last, new) {
        (Seg::Key(k), Some(v)) => {
            if let Some(map) = current.as_object_mut() {
                map.insert(k.clone(), v);
            }
        }
        (Seg::Key(k), None) => {
            if let Some(map) = current.as_object_mut() {
                map.shift_remove(k);
            }
        }
        (Seg::Index(i), Some(v)) => {
            if let Some(slot) = current.as_array_mut().and_then(|a| a.get_mut(*i)) {
                *slot = v;
            }
        }
        (Seg::Index(i), None) => {
            if let Some(items) = current.as_array_mut() {
                if *i < items.len() {
                    items.remove(*i);
                }
            }
        }
    }
}

struct Spec<'a> {
    root: &'a Value,
}

impl<'a> Spec<'a> {
    /// Follows local `$ref`s. Remote references are not fetched.
    fn deref(&self, value: &'a Value) -> &'a Value {
        let mut current = value;
        for _ in 0..32 {
            let Some(reference) = current.get("$ref").and_then(Value::as_str) else {
                return current;
            };
            let Some(pointer) = reference.strip_prefix('#') else {
                return &Value::Null;
            };
            match self.root.pointer(pointer) {
                Some(target) => current = target,
                None => return &Value::Null,
            }
        }
        &Value::Null
    }

    /// A schema with references resolved and `allOf` merged at the top level;
    /// `oneOf`/`anyOf` are represented by their first alternative.
    fn schema(&self, value: &'a Value, depth: usize) -> Value {
        let resolved = self.deref(value);
        if depth > 16 || !resolved.is_object() {
            return resolved.clone();
        }
        let mut out = resolved.clone();
        if let Some(parts) = resolved.get("allOf").and_then(Value::as_array) {
            let mut merged = Map::new();
            let mut properties = Map::new();
            let mut required: Vec<Value> = Vec::new();
            for part in parts.iter().chain(std::iter::once(resolved)) {
                let part = if std::ptr::eq(part, resolved) {
                    resolved.clone()
                } else {
                    self.schema(part, depth + 1)
                };
                if let Some(obj) = part.as_object() {
                    for (k, v) in obj {
                        match k.as_str() {
                            "allOf" => {}
                            "properties" => {
                                if let Some(props) = v.as_object() {
                                    for (pk, pv) in props {
                                        properties.insert(pk.clone(), pv.clone());
                                    }
                                }
                            }
                            "required" => {
                                for r in v.as_array().into_iter().flatten() {
                                    if !required.contains(r) {
                                        required.push(r.clone());
                                    }
                                }
                            }
                            _ => {
                                merged.insert(k.clone(), v.clone());
                            }
                        }
                    }
                }
            }
            if !properties.is_empty() {
                merged.insert("properties".into(), Value::Object(properties));
                merged.entry("type").or_insert(json!("object"));
            }
            if !required.is_empty() {
                merged.insert("required".into(), Value::Array(required));
            }
            out = Value::Object(merged);
        }
        for key in ["oneOf", "anyOf"] {
            if let Some(first) = resolved.get(key).and_then(Value::as_array).and_then(|a| a.first()) {
                let alt = self.schema(first, depth + 1);
                if let (Some(base), Some(alt)) = (out.as_object_mut(), alt.as_object()) {
                    base.shift_remove(key);
                    for (k, v) in alt {
                        base.entry(k.clone()).or_insert(v.clone());
                    }
                }
            }
        }
        out
    }
}

fn schema_type(schema: &Value) -> &str {
    match schema.get("type") {
        Some(Value::String(t)) => t.as_str(),
        // OpenAPI 3.1: `type: [string, "null"]`
        Some(Value::Array(types)) => types.iter().filter_map(Value::as_str).find(|t| *t != "null").unwrap_or("null"),
        _ => {
            if schema.get("properties").is_some() {
                "object"
            } else if schema.get("items").is_some() {
                "array"
            } else if schema.get("enum").is_some() {
                "string"
            } else {
                ""
            }
        }
    }
}

fn number(schema: &Value, key: &str) -> Option<f64> {
    schema.get(key).and_then(Value::as_f64)
}

/// Inclusive numeric bounds, accounting for both the 3.0 (boolean) and 3.1 (numeric) `exclusive*` forms.
fn bounds(schema: &Value, integer: bool) -> (Option<f64>, Option<f64>) {
    let step = if integer { 1.0 } else { 0.01 };
    let mut min = number(schema, "minimum");
    let mut max = number(schema, "maximum");
    match schema.get("exclusiveMinimum") {
        Some(Value::Bool(true)) => min = min.map(|m| m + step),
        Some(Value::Number(n)) => min = n.as_f64().map(|m| m + step),
        _ => {}
    }
    match schema.get("exclusiveMaximum") {
        Some(Value::Bool(true)) => max = max.map(|m| m - step),
        Some(Value::Number(n)) => max = n.as_f64().map(|m| m - step),
        _ => {}
    }
    (min, max)
}

fn num_value(v: f64, integer: bool) -> Value {
    if integer {
        return json!(v.round() as i64);
    }
    serde_json::Number::from_f64(v).map(Value::Number).unwrap_or(json!(0))
}

fn string_of_len(len: usize, rng: Option<&mut Rng>) -> String {
    match rng {
        Some(rng) => rng.alnum(len),
        None => "parity".chars().cycle().take(len).collect(),
    }
}

struct Sampler<'a, 's> {
    spec: &'s Spec<'a>,
    max_depth: usize,
}

impl<'a, 's> Sampler<'a, 's> {
    /// Builds a value that satisfies `schema` as far as the keywords we understand go.
    fn sample_resolved(&self, schema: &Value, rng: &mut Option<&mut Rng>, depth: usize) -> Value {
        if rng.is_none() {
            if let Some(example) = schema.get("example") {
                return example.clone();
            }
            if let Some(first) = schema.get("examples").and_then(Value::as_array).and_then(|a| a.first()) {
                return first.clone();
            }
            if let Some(default) = schema.get("default") {
                return default.clone();
            }
        }
        if let Some(constant) = schema.get("const") {
            return constant.clone();
        }
        if let Some(options) = schema.get("enum").and_then(Value::as_array).filter(|a| !a.is_empty()) {
            return match rng {
                Some(rng) => rng.pick(options).cloned().unwrap_or(Value::Null),
                None => options[0].clone(),
            };
        }
        match schema_type(schema) {
            "object" => {
                let mut out = Map::new();
                let required: Vec<&str> = schema
                    .get("required")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect();
                if let Some(props) = schema.get("properties").and_then(Value::as_object) {
                    for (name, prop) in props {
                        let is_required = required.contains(&name.as_str());
                        let prop = self.spec_schema_owned(prop);
                        if prop.get("readOnly").and_then(Value::as_bool) == Some(true) {
                            continue;
                        }
                        // Optional members: always present in the canonical request, coin-flipped in random ones.
                        let include = is_required || depth < self.max_depth && rng.as_mut().map(|r| r.chance(0.6)).unwrap_or(true);
                        if include {
                            out.insert(name.clone(), self.sample_resolved(&prop, rng, depth + 1));
                        }
                    }
                }
                Value::Object(out)
            }
            "array" => {
                let min = schema.get("minItems").and_then(Value::as_u64).unwrap_or(1).clamp(0, 3) as usize;
                let count = if depth >= self.max_depth + 2 { 0 } else { min.max(1) };
                let items = schema.get("items").map(|i| self.spec_schema_owned(i)).unwrap_or(json!({}));
                Value::Array((0..count).map(|_| self.sample_resolved(&items, rng, depth + 1)).collect())
            }
            "integer" => {
                let (min, max) = bounds(schema, true);
                let (lo, hi) = (min.unwrap_or(1.0).max(-1e15), max.unwrap_or(min.unwrap_or(1.0) + 100.0).min(1e15));
                let value = match rng {
                    Some(rng) => rng.range_i64(lo as i64, hi.max(lo) as i64) as f64,
                    None => 1f64.clamp(lo, hi.max(lo)),
                };
                let value = match number(schema, "multipleOf").filter(|m| *m > 0.0) {
                    Some(m) => ((value / m).ceil() * m).clamp(lo, hi.max(lo)),
                    None => value,
                };
                num_value(value, true)
            }
            "number" => {
                let (min, max) = bounds(schema, false);
                let (lo, hi) = (min.unwrap_or(0.0), max.unwrap_or(min.unwrap_or(0.0) + 100.0));
                let value = match rng {
                    Some(rng) => ((lo + rng.unit_f64() * (hi - lo)) * 100.0).round() / 100.0,
                    None => 1.5f64.clamp(lo, hi.max(lo)),
                };
                num_value(value.clamp(lo, hi.max(lo)), false)
            }
            "boolean" => Value::Bool(rng.as_mut().map(|r| r.chance(0.5)).unwrap_or(true)),
            "null" => Value::Null,
            _ => Value::String(self.sample_string(schema, rng)),
        }
    }

    fn spec_schema_owned(&self, schema: &Value) -> Value {
        // `schema` borrows from an owned, already-merged parent, so resolve against the root by pointer.
        match schema.get("$ref").and_then(Value::as_str).and_then(|r| r.strip_prefix('#')) {
            Some(pointer) => match self.spec.root.pointer(pointer) {
                Some(target) => self.spec.schema(target, 0),
                None => Value::Null,
            },
            None => {
                if schema.get("allOf").is_some() || schema.get("oneOf").is_some() || schema.get("anyOf").is_some() {
                    // Inline composition: resolve nested references by walking a clone.
                    resolve_inline(self.spec, schema, 0)
                } else {
                    schema.clone()
                }
            }
        }
    }

    fn sample_string(&self, schema: &Value, rng: &mut Option<&mut Rng>) -> String {
        let min = schema.get("minLength").and_then(Value::as_u64).unwrap_or(0) as usize;
        let max = schema.get("maxLength").and_then(Value::as_u64).map(|m| m as usize);
        let base = match schema.get("format").and_then(Value::as_str).unwrap_or("") {
            "date-time" => "2024-01-15T09:30:00Z".to_string(),
            "date" => "2024-01-15".to_string(),
            "time" => "09:30:00Z".to_string(),
            "email" => match rng {
                Some(rng) => format!("{}@example.test", rng.alnum(8)),
                None => "user@example.test".to_string(),
            },
            "uuid" => match rng {
                Some(rng) => rng.uuid(),
                None => "3f2b8c1e-7a4d-4e6f-9b0a-1c2d3e4f5a6b".to_string(),
            },
            "uri" | "url" => "https://example.test/resource".to_string(),
            "hostname" => "example.test".to_string(),
            "ipv4" => "192.0.2.1".to_string(),
            "ipv6" => "2001:db8::1".to_string(),
            "byte" => "cGFyaXR5".to_string(),
            _ => match rng {
                Some(rng) => rng.alnum(min.max(8).min(max.unwrap_or(usize::MAX))),
                None => "string".to_string(),
            },
        };
        let mut out = base;
        if out.chars().count() < min {
            let pad = string_of_len(min - out.chars().count(), rng.as_deref_mut());
            out.push_str(&pad);
        }
        if let Some(max) = max {
            if out.chars().count() > max {
                out = out.chars().take(max).collect();
            }
        }
        out
    }
}

fn resolve_inline(spec: &Spec<'_>, schema: &Value, depth: usize) -> Value {
    if depth > 16 {
        return schema.clone();
    }
    let mut merged = Map::new();
    let mut properties = Map::new();
    let mut required: Vec<Value> = Vec::new();
    let mut absorb = |part: &Value| {
        if let Some(obj) = part.as_object() {
            for (k, v) in obj {
                match k.as_str() {
                    "allOf" | "oneOf" | "anyOf" | "$ref" => {}
                    "properties" => {
                        if let Some(props) = v.as_object() {
                            for (pk, pv) in props {
                                properties.insert(pk.clone(), pv.clone());
                            }
                        }
                    }
                    "required" => {
                        for r in v.as_array().into_iter().flatten() {
                            if !required.contains(r) {
                                required.push(r.clone());
                            }
                        }
                    }
                    _ => {
                        merged.entry(k.clone()).or_insert(v.clone());
                    }
                }
            }
        }
    };
    let resolve_part = |part: &Value| -> Value {
        match part.get("$ref").and_then(Value::as_str).and_then(|r| r.strip_prefix('#')) {
            Some(pointer) => spec.root.pointer(pointer).map(|t| spec.schema(t, 0)).unwrap_or(Value::Null),
            None => resolve_inline(spec, part, depth + 1),
        }
    };
    absorb(schema);
    for part in schema.get("allOf").and_then(Value::as_array).into_iter().flatten() {
        absorb(&resolve_part(part));
    }
    for key in ["oneOf", "anyOf"] {
        if let Some(first) = schema.get(key).and_then(Value::as_array).and_then(|a| a.first()) {
            absorb(&resolve_part(first));
        }
    }
    if !properties.is_empty() {
        merged.insert("properties".into(), Value::Object(properties));
        merged.entry("type").or_insert(json!("object"));
    }
    if !required.is_empty() {
        merged.insert("required".into(), Value::Array(required));
    }
    Value::Object(merged)
}

// ───────────────────────────── variations ─────────────────────────────

struct Candidate {
    category: Variation,
    /// Machine label, e.g. `missing_required:body.items[0].sku`.
    label: String,
    /// Human description, e.g. "`items[0].sku` omitted".
    title: String,
    params: IndexMap<String, Param>,
    body: Option<Value>,
}

#[derive(Debug, Clone)]
struct Param {
    location: String,
    value: Option<Value>,
}

/// (category, kind, title, location, replacement value — `None` removes the member)
type VariationEntry = (Variation, String, String, Vec<Seg>, Option<Value>);

struct Variations<'x, 'a, 's> {
    sampler: &'x Sampler<'a, 's>,
    max_depth: usize,
    out: Vec<VariationEntry>,
}

impl Variations<'_, '_, '_> {
    fn push(&mut self, category: Variation, kind: &str, title: String, path: &[Seg], value: Option<Value>) {
        self.out.push((category, kind.to_string(), title, path.to_vec(), value));
    }

    /// Variations of the value at `path`, which is described by `schema`.
    fn value(&mut self, schema: &Value, current: &Value, path: &[Seg], name: &str) {
        let field = format!("`{name}`");
        self.push(Variation::Null, "null", format!("{field} is null"), path, Some(Value::Null));
        if let Some(options) = schema.get("enum").and_then(Value::as_array) {
            if !options.is_empty() {
                self.push(
                    Variation::InvalidEnum,
                    "invalid_enum",
                    format!("{field} outside its enum"),
                    path,
                    Some(json!(INVALID_ENUM)),
                );
            }
        }
        match schema_type(schema) {
            kind @ ("integer" | "number") => {
                let integer = kind == "integer";
                let step = if integer { 1.0 } else { 0.01 };
                let (min, max) = bounds(schema, integer);
                if let Some(min) = min {
                    self.push(
                        Variation::NumericBoundary,
                        "at_minimum",
                        format!("{field} at its minimum ({})", num_value(min, integer)),
                        path,
                        Some(num_value(min, integer)),
                    );
                    self.push(
                        Variation::NumericBoundary,
                        "below_minimum",
                        format!("{field} below its minimum ({})", num_value(min - step, integer)),
                        path,
                        Some(num_value(min - step, integer)),
                    );
                }
                if let Some(max) = max {
                    self.push(
                        Variation::NumericBoundary,
                        "at_maximum",
                        format!("{field} at its maximum ({})", num_value(max, integer)),
                        path,
                        Some(num_value(max, integer)),
                    );
                    self.push(
                        Variation::NumericBoundary,
                        "above_maximum",
                        format!("{field} above its maximum ({})", num_value(max + step, integer)),
                        path,
                        Some(num_value(max + step, integer)),
                    );
                }
                if min.is_none() {
                    self.push(Variation::NumericBoundary, "zero", format!("{field} is 0"), path, Some(json!(0)));
                    self.push(
                        Variation::NumericBoundary,
                        "negative",
                        format!("{field} is negative"),
                        path,
                        Some(json!(-1)),
                    );
                }
                if max.is_none() {
                    self.push(
                        Variation::NumericBoundary,
                        "large",
                        format!("{field} is very large"),
                        path,
                        Some(json!(2147483648u64)),
                    );
                }
                self.push(
                    Variation::InvalidType,
                    "invalid_type",
                    format!("{field} sent as a string"),
                    path,
                    Some(json!("not-a-number")),
                );
            }
            "boolean" => {
                self.push(
                    Variation::InvalidType,
                    "invalid_type",
                    format!("{field} sent as a string"),
                    path,
                    Some(json!("true")),
                );
            }
            "array" => {
                self.push(
                    Variation::Empty,
                    "empty",
                    format!("{field} is an empty array"),
                    path,
                    Some(json!([])),
                );
                self.push(
                    Variation::InvalidType,
                    "invalid_type",
                    format!("{field} sent as an object"),
                    path,
                    Some(json!({})),
                );
                if path.len() < self.max_depth * 2 {
                    if let (Some(items), Some(first)) = (schema.get("items"), current.as_array().and_then(|a| a.first())) {
                        let items = self.sampler.spec_schema_owned(items);
                        let mut child = path.to_vec();
                        child.push(Seg::Index(0));
                        self.nested(&items, first, &child, &format!("{name}[0]"));
                    }
                }
            }
            "object" => {
                self.push(
                    Variation::Empty,
                    "empty",
                    format!("{field} is an empty object"),
                    path,
                    Some(json!({})),
                );
                self.push(
                    Variation::InvalidType,
                    "invalid_type",
                    format!("{field} sent as a string"),
                    path,
                    Some(json!("not-an-object")),
                );
                self.nested(schema, current, path, name);
            }
            _ => {
                let min = schema.get("minLength").and_then(Value::as_u64);
                let max = schema.get("maxLength").and_then(Value::as_u64);
                if schema.get("enum").is_none() {
                    self.push(
                        Variation::Empty,
                        "empty",
                        format!("{field} is an empty string"),
                        path,
                        Some(json!("")),
                    );
                    if let Some(min) = min.filter(|m| *m > 0) {
                        self.push(
                            Variation::StringLength,
                            "at_min_length",
                            format!("{field} at its minimum length ({min})"),
                            path,
                            Some(json!(string_of_len(min as usize, None))),
                        );
                        if min > 1 {
                            self.push(
                                Variation::StringLength,
                                "below_min_length",
                                format!("{field} below its minimum length ({})", min - 1),
                                path,
                                Some(json!(string_of_len(min as usize - 1, None))),
                            );
                        }
                    }
                    if let Some(max) = max.filter(|m| *m < 100_000) {
                        self.push(
                            Variation::StringLength,
                            "at_max_length",
                            format!("{field} at its maximum length ({max})"),
                            path,
                            Some(json!(string_of_len(max as usize, None))),
                        );
                        self.push(
                            Variation::StringLength,
                            "above_max_length",
                            format!("{field} above its maximum length ({})", max + 1),
                            path,
                            Some(json!(string_of_len(max as usize + 1, None))),
                        );
                    }
                }
                self.push(
                    Variation::InvalidType,
                    "invalid_type",
                    format!("{field} sent as a number"),
                    path,
                    Some(json!(12345)),
                );
            }
        }
    }

    /// Variations of the members of an object.
    fn nested(&mut self, schema: &Value, current: &Value, path: &[Seg], prefix: &str) {
        let depth = path.iter().filter(|s| matches!(s, Seg::Key(_))).count();
        if depth >= self.max_depth {
            return;
        }
        let required: Vec<&str> = schema
            .get("required")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let Some(props) = schema.get("properties").and_then(Value::as_object) else {
            return;
        };
        for (name, prop) in props {
            let mut child = path.to_vec();
            child.push(Seg::Key(name.clone()));
            let Some(value) = get_at(current, &[Seg::Key(name.clone())]) else {
                continue;
            };
            let display = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}.{name}")
            };
            if required.contains(&name.as_str()) {
                self.push(
                    Variation::MissingRequired,
                    "missing_required",
                    format!("`{display}` omitted"),
                    &child,
                    None,
                );
            }
            let prop = self.sampler.spec_schema_owned(prop);
            self.value(&prop, value, &child, &display);
        }
    }
}

// ───────────────────────────── operations ─────────────────────────────

fn is_json_media(media: &str) -> bool {
    let m = media.to_ascii_lowercase();
    m.contains("json")
}

struct OperationPlan {
    operation: String,
    tags: Vec<String>,
    candidates: Vec<Candidate>,
    /// The JSON schema of the operation's success response, when it declares one.
    response: Option<Value>,
    /// Every response the operation declares, as the kind of answer to expect.
    promise: crate::answer::Promise,
    /// The named schema the operation's success response refers to, when it refers to one.
    component: Option<String>,
    /// `x-parity-chain: false` on the operation: send it exactly as described.
    unchained: bool,
    /// The operation's own `security`, or the document's, asks for credentials.
    secured: bool,
}

fn param_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

#[allow(clippy::too_many_arguments)]
fn build_scenario(
    label: &str,
    method: &str,
    path_template: &str,
    plan_tags: &[String],
    extra_tags: &[String],
    candidate: &Candidate,
    chain: Option<&Chain>,
    existing: Option<&str>,
    promise: &crate::answer::Promise,
) -> Scenario {
    // A request that deliberately breaks the very value a chain would supply keeps its own value.
    let varies = |what: &str| candidate.category != Variation::Valid && candidate.label.contains(what);
    let mut path = path_template.to_string();
    let mut query = Vec::new();
    let mut headers = Vec::new();
    let mut bindings = Vec::new();
    for (name, param) in &candidate.params {
        let Some(value) = &param.value else { continue };
        match param.location.as_str() {
            "path" => {
                let chained = chain
                    .and_then(|c| c.path_var.as_ref())
                    .filter(|(param, _)| param == name && !varies(&format!("path.{name}")));
                // A read of one item, with nothing to create it first: ask for an item that exists.
                let bound = existing.filter(|_| chained.is_none() && !varies(&format!("path.{name}")));
                let rendered = match (chained, bound) {
                    (Some((_, var)), _) => format!("{{{{{var}}}}}"),
                    (None, Some(collection)) => {
                        bindings.push(crate::scenario::Binding {
                            var: "existing_id".to_string(),
                            collection: format!("GET {collection}"),
                            param: name.clone(),
                            // A variable's value is substituted, never rendered: as it was written.
                            fallback: Value::String(crate::template::unliteral(&param_text(value))),
                        });
                        "{{existing_id}}".to_string()
                    }
                    (None, None) => utf8_percent_encode(&crate::template::unliteral(&param_text(value)), PATH_VALUE).to_string(),
                };
                path = path.replace(&format!("{{{name}}}"), &rendered);
            }
            "query" => query.push((name.clone(), value.clone())),
            "header" => headers.push((name.clone(), param_text(value))),
            _ => {}
        }
    }
    let operation = format!("{method} {path_template}");
    let mut tags: Vec<String> = plan_tags.to_vec();
    tags.extend(extra_tags.iter().cloned());
    tags.push(candidate.category.as_str().to_string());

    // The body, with references to other resources pointed at the ones the setup creates.
    let mut body = candidate.body.clone();
    let mut setup: Vec<Step> = Vec::new();
    let mut teardown: Vec<Step> = Vec::new();
    let mut after: Vec<Step> = Vec::new();
    let mut extract = IndexMap::new();
    let mut used = false;
    if let Some(chain) = chain {
        for (member, var) in &chain.body_vars {
            if varies(&format!("body.{member}")) {
                continue;
            }
            if let Some(slot) = body.as_mut().and_then(|b| b.get_mut(member)) {
                *slot = Value::String(format!("{{{{{var}}}}}"));
                used = true;
            }
        }
        used |= chain
            .path_var
            .as_ref()
            .is_some_and(|(_, var)| path.contains(&format!("{{{{{var}}}}}")));
        if used {
            setup = chain.setup.clone();
            tags.push("chained".to_string());
        }
        let valid = candidate.category == Variation::Valid && candidate.label == "valid";
        // Every variation of a creating request, not only the valid one: two variations that
        // send the same e-mail address race each other under concurrency, and the two
        // environments need not settle the race the same way. The member a variation is
        // about keeps the value that variation gave it.
        if let (Some(_), Some(body)) = (&chain.creates, body.as_mut()) {
            make_unique(body, &|member| varies(&format!("body.{member}")));
        }
        if let Some(created) = &chain.creates {
            // This request creates a resource, in whatever variation the application accepts.
            // It is read back by the identifier the answer gave: what was stored is compared
            // too, and the identifier is confirmed by a second answer from each environment,
            // which is what lets two different identifiers be called the same resource. A
            // variation the application rejects creates nothing: the identifier is then
            // absent, and the steps that need it are not run.
            extract.insert(
                created.var.clone(),
                crate::scenario::Extract {
                    from: ExtractFrom::Body(created.pointer.clone()),
                    correlate: true,
                    optional: !valid,
                    created: Some(created.kind.clone()),
                },
            );
            after.push(plain_step("read-back", "GET", &created.read_path));
            if let Some(path) = &created.delete_path {
                teardown.push(Step {
                    compare: false,
                    ..plain_step("cleanup", "DELETE", path)
                });
            }
            if valid {
                tags.push("chained".to_string());
            }
        } else if used && valid && !crate::scenario::is_safe_method(method) && method != "DELETE" {
            // A write to an existing resource: read the resource back afterwards.
            if let Some(read) = &chain.read_back {
                after.push(plain_step("read-back", "GET", read));
            }
        }
        if used && method != "DELETE" {
            teardown.extend(chain.teardown.iter().cloned());
        }
    }

    // Nothing is taken from the answer of any other write. An update, a request on a fixed
    // address and an action create no resource, so an identifier in their answer is compared
    // like any value; and a request that does create one, with no address to read it back at,
    // has no later step that could use its identifier (the runner says so where the two
    // environments answer with different ones).

    let mut steps = vec![Step {
        id: "request".to_string(),
        name: operation.clone(),
        request: RequestSpec {
            method: method.to_string(),
            path,
            query,
            headers,
            body: match body {
                Some(v) => Body::Json(v),
                None => Body::None,
            },
        },
        extract,
        compare: true,
        comparison: None,
        expect_status: None,
        assertions: Vec::new(),
        promise: crate::answer::Promise {
            // Only where this very request names the resource by that variable.
            resource: chain.and_then(|chain| chain.answered.clone()).filter(|_| used),
            ..promise.clone()
        },
    }];
    steps.extend(after);
    Scenario {
        id: format!("openapi:{operation}#{}", candidate.label),
        name: format!("{operation} · {}", candidate.title),
        description: None,
        source: Source {
            kind: SourceKind::Openapi,
            file: Some(label.to_string()),
            operation: Some(operation.clone()),
            variation: Some(candidate.label.clone()),
        },
        tags,
        variables: IndexMap::new(),
        setup,
        steps,
        teardown,
        comparison: None,
        serial: false,
        expects: expectation(candidate),
        bindings,
        secured: false,
    }
}

/// For a read whose address has exactly one parameter: the collection that parameter names an
/// item of, when the description has a `GET` for it. `/users/{id}` and `/users/{id}/roles`
/// both belong to `/users`; `/message/{ID}` belongs to `/messages`. This is structure only.
/// Whether the parameter can actually be filled from the list is decided when the list has
/// been read, from the parameter's name and the items' members.
fn collection_of(plans: &Plans, method: &str, path: &str) -> Option<String> {
    if !crate::scenario::is_safe_method(method) || path.matches('{').count() != 1 {
        return None;
    }
    let prefix = &path[..path.find('{')?];
    let collection = prefix.trim_end_matches('/');
    if collection.is_empty() || !prefix.ends_with('/') {
        return None;
    }
    let lists = |candidate: &str| plans.iter().any(|(m, p, _)| m == "GET" && p == candidate && !p.contains('{'));
    if lists(collection) {
        return Some(collection.to_string());
    }
    // `/message/{ID}` beside `/messages`: the same parent, the same noun, one in the plural.
    let (parent, noun) = collection.rsplit_once('/')?;
    plans
        .iter()
        .filter(|(m, p, _)| m == "GET" && !p.contains('{'))
        .map(|(_, p, _)| p.as_str())
        .find(|p| {
            p.rsplit_once('/')
                .is_some_and(|(other_parent, other)| other_parent == parent && other != noun && singular(other) == singular(noun))
        })
        .map(str::to_string)
}

// ───────────────────────────── chaining ─────────────────────────────

/// What has to exist before a request can mean anything, inferred from the
/// description: `GET /orders/{id}` needs an order, and `POST /orders` with a
/// `customer_id` needs a customer.
///
/// The inference uses only the shape of the paths and the names of the members:
/// a collection path with a `POST` is taken to create the resource whose item
/// path is `<collection>/{param}`, and a body member named `<thing>_id` is taken
/// to refer to the collection `/<thing>s`. Where the shape does not say, nothing
/// is inferred and the request is sent as before. This is a way to reach the
/// success path of more operations — not a claim that every dependency of an API
/// has been understood.
#[derive(Debug, Clone, Default)]
struct Chain {
    /// Requests that create the prerequisites, in order. Not compared.
    setup: Vec<Step>,
    /// The path parameter the first created resource fills, and the variable holding its identifier.
    path_var: Option<(String, String)>,
    /// Body members that refer to created resources.
    body_vars: Vec<(String, String)>,
    /// Where the resource this request acts on can be read back.
    read_back: Option<String>,
    /// For a request that itself creates a resource.
    creates: Option<Created>,
    /// The variable that holds the identifier of the resource this request is answered
    /// with, where the description says so: see [`answered_with`].
    answered: Option<String>,
    /// Deletes what the setup created. Not compared.
    teardown: Vec<Step>,
}

#[derive(Debug, Clone)]
struct Created {
    var: String,
    /// The kind of resource created: `order` for `POST /orders`.
    kind: String,
    pointer: JsonPath,
    read_path: String,
    delete_path: Option<String>,
}

fn plain_step(id: &str, method: &str, path: &str) -> Step {
    Step {
        id: id.to_string(),
        name: format!("{method} {path}"),
        request: RequestSpec {
            method: method.to_string(),
            path: path.to_string(),
            query: Vec::new(),
            headers: Vec::new(),
            body: Body::None,
        },
        extract: IndexMap::new(),
        compare: true,
        comparison: None,
        expect_status: None,
        assertions: Vec::new(),
        promise: crate::answer::Promise::default(),
    }
}

/// `orders` → `order`, `companies` → `company`, `addresses` → `address`.
fn singular(segment: &str) -> String {
    let s = segment.to_ascii_lowercase().replace('-', "_");
    if let Some(stem) = s.strip_suffix("ies") {
        format!("{stem}y")
    } else if s.ends_with("sses") || s.ends_with("xes") || s.ends_with("ches") || s.ends_with("shes") {
        s[..s.len() - 2].to_string()
    } else if let Some(stem) = s.strip_suffix('s').filter(|stem| !stem.ends_with('s')) {
        stem.to_string()
    } else {
        s
    }
}

/// The resource a member such as `customer_id` or `customerId` refers to.
fn referenced(member: &str) -> Option<String> {
    let lower = member
        .strip_suffix("_id")
        .or_else(|| member.strip_suffix("Id"))
        .or_else(|| member.strip_suffix("ID"))?;
    (!lower.is_empty()).then(|| singular(lower))
}

type Plans = [(String, String, OperationPlan)];

fn plan_at<'p>(plans: &'p Plans, method: &str, path: &str) -> Option<&'p OperationPlan> {
    plans.iter().find(|(m, p, _)| m == method && p == path).map(|(_, _, plan)| plan)
}

/// The collection that creates resources named `thing`, if the description has one: a path
/// whose last segment is the plural of `thing`, with a `POST` and an item path below it.
fn collection_for<'p>(plans: &'p Plans, thing: &str) -> Option<(&'p str, String)> {
    plans.iter().find_map(|(method, path, _)| {
        let last = path.rsplit('/').next()?;
        if method != "POST" || last.starts_with('{') || singular(last) != thing {
            return None;
        }
        let item = plans.iter().find_map(|(_, other, _)| {
            let rest = other.strip_prefix(path.as_str())?.strip_prefix("/{")?;
            let (param, tail) = rest.split_once('}')?;
            tail.is_empty().then(|| param.to_string())
        })?;
        Some((path.as_str(), item))
    })
}

/// Where the identifier of a created resource is in the creating response.
fn id_pointer(response: Option<&Value>, param: &str, thing: &str) -> JsonPath {
    let properties = response.and_then(|r| r.get("properties")).and_then(Value::as_object);
    let wanted = [param.to_string(), "id".to_string(), format!("{thing}_id"), format!("{thing}Id")];
    let name = properties
        .and_then(|p| wanted.iter().find(|name| p.contains_key(name.as_str())))
        .cloned()
        .unwrap_or_else(|| "id".to_string());
    JsonPath::parse(&format!("$.{name}")).unwrap_or_else(|_| JsonPath::parse("$.id").expect("a valid path"))
}

/// Many scenarios create the same kind of resource in one run, and most APIs refuse a second
/// customer with the same e-mail address or user name. Members that are unique by convention
/// get a value that is different for every scenario and the same in both environments.
fn make_unique(body: &mut Value, keep: &dyn Fn(&str) -> bool) {
    let Some(members) = body.as_object_mut() else { return };
    for (name, value) in members.iter_mut() {
        if keep(name) {
            continue;
        }
        let Some(text) = value.as_str() else { continue };
        let key = name.to_ascii_lowercase().replace(['-', '_'], "");
        if text.contains('@') || key.ends_with("email") {
            *value = Value::String("parity-{{$unique}}@example.test".to_string());
        } else if ["username", "login", "slug", "handle"].iter().any(|k| key.ends_with(k)) {
            *value = Value::String("parity-{{$unique}}".to_string());
        }
    }
}

/// Adds the steps that create one `thing` (and, first, whatever its own body refers to).
fn create_steps(plans: &Plans, thing: &str, out: &mut Chain, depth: usize, seen: &mut Vec<String>) -> Option<String> {
    let var = format!("{thing}_id");
    if seen.contains(&var) {
        return Some(var);
    }
    if depth > 3 {
        return None;
    }
    let (collection, param) = collection_for(plans, thing)?;
    let plan = plan_at(plans, "POST", collection)?;
    let valid = plan.candidates.iter().find(|c| c.label == "valid")?;
    seen.push(var.clone());
    let mut body = valid.body.clone();
    if let Some(body) = body.as_mut() {
        make_unique(body, &|_| false);
    }
    if let Some(Value::Object(members)) = body.as_mut() {
        let names: Vec<String> = members.keys().cloned().collect();
        for member in names {
            let Some(other) = referenced(&member).filter(|other| other != thing) else {
                continue;
            };
            if let Some(dependency) = create_steps(plans, &other, out, depth + 1, seen) {
                members.insert(member, Value::String(format!("{{{{{dependency}}}}}")));
            }
        }
    }
    let mut extract = IndexMap::new();
    extract.insert(
        var.clone(),
        crate::scenario::Extract {
            from: ExtractFrom::Body(id_pointer(plan.response.as_ref(), &param, thing)),
            correlate: true,
            optional: false,
            created: Some(thing.to_string()),
        },
    );
    out.setup.push(Step {
        id: format!("create-{thing}"),
        name: format!("POST {collection}"),
        request: RequestSpec {
            method: "POST".to_string(),
            path: collection.to_string(),
            query: Vec::new(),
            headers: Vec::new(),
            body: body.map(Body::Json).unwrap_or(Body::None),
        },
        extract,
        compare: false,
        comparison: None,
        expect_status: None,
        assertions: Vec::new(),
        promise: crate::answer::Promise::default(),
    });
    if plan_at(plans, "DELETE", &format!("{collection}/{{{param}}}")).is_some() {
        out.teardown.insert(
            0,
            Step {
                compare: false,
                ..plain_step(&format!("delete-{thing}"), "DELETE", &format!("{collection}/{{{{{var}}}}}"))
            },
        );
    }
    Some(var)
}

/// The chain for one operation, or `None` when nothing can be inferred for it.
fn chain_for(plans: &Plans, method: &str, path: &str) -> Option<Chain> {
    let mut chain = Chain::default();
    let mut seen = Vec::new();

    // `/orders/{id}` and anything below it acts on an order.
    if let Some((collection, rest)) = path.split_once("/{") {
        let last = collection.rsplit('/').next().unwrap_or_default();
        let thing = singular(last);
        if let Some((param, _)) = rest.split_once('}') {
            let known = collection_for(plans, &thing).is_some_and(|(found, item)| found == collection && item == param);
            if known {
                if let Some(var) = create_steps(plans, &thing, &mut chain, 0, &mut seen) {
                    let item = format!("{collection}/{{{param}}}");
                    if plan_at(plans, "GET", &item).is_some() {
                        chain.read_back = Some(format!("{collection}/{{{{{var}}}}}"));
                    }
                    chain.path_var = Some((param.to_string(), var));
                }
            }
        }
    }

    // Body members that refer to other resources.
    let own = plan_at(plans, method, path)?;
    let creates_thing = (method == "POST" && !path.contains('{')).then(|| singular(path.rsplit('/').next().unwrap_or_default()));
    if let Some(Value::Object(members)) = own.candidates.iter().find(|c| c.label == "valid").and_then(|c| c.body.as_ref()) {
        for member in members.keys() {
            let Some(other) = referenced(member) else { continue };
            if creates_thing.as_deref() == Some(other.as_str()) {
                continue;
            }
            if let Some(var) = create_steps(plans, &other, &mut chain, 0, &mut seen) {
                chain.body_vars.push((member.clone(), var));
            }
        }
    }

    // A collection `POST` creates something that can be read back.
    if let Some(thing) = creates_thing {
        if let Some((collection, param)) = collection_for(plans, &thing).filter(|(found, _)| *found == path) {
            let item = format!("{collection}/{{{param}}}");
            if plan_at(plans, "GET", &item).is_some() {
                let var = format!("created_{thing}_id");
                chain.creates = Some(Created {
                    kind: thing.clone(),
                    pointer: id_pointer(own.response.as_ref(), &param, &thing),
                    read_path: format!("{collection}/{{{{{var}}}}}"),
                    delete_path: plan_at(plans, "DELETE", &item).map(|_| format!("{collection}/{{{{{var}}}}}")),
                    var,
                });
            }
        }
    }

    if chain.creates.is_none() {
        chain.answered = answered_with(plans, own, &chain);
    }

    (chain.path_var.is_some() || !chain.body_vars.is_empty() || chain.creates.is_some()).then_some(chain)
}

/// The variable that names the resource an operation is answered with, where the description
/// says that it is: the operation's success response refers to the same named schema as the
/// read of one item of the kind of resource the request names, in its address or in its
/// body. `POST /things/{id}/publish` and `POST /publish` with a `thing_id`, both answering a
/// `Thing` as `GET /things/{id}` does, are answered with a thing.
///
/// This is what lets an answer under another identifier than the one the request named be
/// called a change: of one kind of resource, no new row has the identifier of a row that
/// exists. Where the description spells the members out instead of naming a schema, nothing
/// is said: two kinds of resource may well have the same members. (A description that uses
/// one named schema for two kinds of resource says more than is true, and is believed.)
fn answered_with(plans: &Plans, own: &OperationPlan, chain: &Chain) -> Option<String> {
    let component = own.component.as_ref()?;
    let names_it = |var: &&String| {
        let Some(thing) = var.strip_suffix("_id") else { return false };
        collection_for(plans, thing)
            .and_then(|(collection, param)| plan_at(plans, "GET", &format!("{collection}/{{{param}}}")))
            .is_some_and(|item| item.component.as_ref() == Some(component))
    };
    // One variable holds the resource of one kind, so at most one can name it.
    chain
        .path_var
        .iter()
        .map(|(_, var)| var)
        .chain(chain.body_vars.iter().map(|(_, var)| var))
        .find(names_it)
        .cloned()
}

/// The JSON schema of the first success response an operation declares, as it is written.
fn success_schema_written<'a>(spec: &Spec<'a>, operation: &'a Value) -> Option<&'a Value> {
    let responses = operation.get("responses")?.as_object()?;
    let chosen = ["201", "200", "202", "2XX", "default"]
        .iter()
        .find_map(|code| responses.get(*code))
        .or_else(|| responses.iter().find(|(code, _)| code.starts_with('2')).map(|(_, r)| r))?;
    let content = spec.deref(chosen).get("content")?.as_object()?;
    let (_, media) = content.iter().find(|(media, _)| is_json_media(media))?;
    media.get("schema")
}

/// The JSON schema of the first success response an operation declares.
fn success_schema(spec: &Spec<'_>, operation: &Value) -> Option<Value> {
    success_schema_written(spec, operation).map(|schema| spec.schema(schema, 0))
}

/// The named schema the first success response of an operation refers to
/// (`#/components/schemas/Thing`), when its schema is such a reference and nothing else.
/// Two operations that refer to one named schema are described as answering with the same
/// kind of resource; two that happen to spell out the same members are not.
fn success_component(spec: &Spec<'_>, operation: &Value) -> Option<String> {
    success_schema_written(spec, operation)?
        .get("$ref")
        .and_then(Value::as_str)
        .map(str::to_string)
}

/// What the description says the operation answers: every response it declares, with
/// references followed, each as a kind of answer.
///
/// * A JSON media type is a promise of one JSON document, with or without a schema or an
///   example. A stream of documents (`application/x-ndjson`) is not one document, and a
///   schema of bytes (`format: binary`, Swagger 2's `type: file`) is not a document at all.
/// * A media range (`*/*`, `application/*`) is such a promise only when its schema is that of
///   an object or a list, which nothing but a document can be. Otherwise it admits content of
///   any kind it covers, and names no web page: only `text/html` does.
/// * A response converted from Swagger 2 carries the operation's `produces` as
///   `x-parity-produces`, and those are its media types. One without a schema declares no
///   content of its own: the types say what its content is if it has any.
fn promise(spec: &Spec<'_>, operation: &Value) -> crate::answer::Promise {
    use crate::answer::{essence, is_json_document, Origin, Promise, Promised, Statuses};
    let structured = |schema: &Value| {
        matches!(schema.get("type").and_then(Value::as_str), Some("object" | "array"))
            || schema.get("properties").is_some()
            || schema.get("items").is_some()
    };
    let bytes = |schema: &Value| {
        schema.get("type").and_then(Value::as_str) == Some("file")
            || matches!(schema.get("format").and_then(Value::as_str), Some("binary" | "byte"))
    };
    let mut answers = Vec::new();
    for (code, response) in operation.get("responses").and_then(Value::as_object).into_iter().flatten() {
        let statuses = match code.as_str() {
            "default" => Statuses::Default,
            // A key is whatever the description's author wrote: only one of three ASCII
            // characters can be a class, and only such a one may be cut by bytes.
            class if class.len() == 3 && class.is_ascii() && class[1..].eq_ignore_ascii_case("xx") => match class[..1].parse::<u16>() {
                Ok(digit) => Statuses::Class(digit),
                Err(_) => continue,
            },
            exact => match exact.parse::<u16>() {
                Ok(status) => Statuses::Code(status),
                Err(_) => continue,
            },
        };
        let response = spec.deref(response);
        let mut promised = Promised::new(statuses);
        let content = response.get("content").and_then(Value::as_object);
        // (media type, its schema as written) for everything the response names.
        let mut named: Vec<(String, Option<&Value>)> = Vec::new();
        match response.get("x-parity-produces").and_then(Value::as_array) {
            Some(produces) => {
                let schema = content.and_then(|content| content.values().find_map(|body| body.get("schema")));
                promised.may_be_empty = schema.is_none();
                named.extend(produces.iter().filter_map(Value::as_str).map(|kind| (essence(kind), schema)));
            }
            None => named.extend(
                content
                    .into_iter()
                    .flatten()
                    .map(|(media, body)| (essence(media), body.get("schema"))),
            ),
        }
        for (kind, written) in named {
            let schema = written.map(|schema| spec.schema(schema, 0));
            let range = kind == "*/*" || kind == "application/*";
            let document =
                !schema.as_ref().is_some_and(bytes) && (is_json_document(&kind) || (range && schema.as_ref().is_some_and(structured)));
            if !document {
                // Bytes listed under a JSON media type are bytes: no document is promised, and
                // no page either.
                let kind = if is_json_document(&kind) {
                    "application/octet-stream".to_string()
                } else {
                    kind
                };
                if !promised.other.contains(&kind) {
                    promised.other.push(kind);
                }
                continue;
            }
            promised.json = true;
            // The members one object must have. Alternatives (`oneOf`, `anyOf`) require
            // nothing that every answer has.
            let alternatives = written
                .map(|schema| spec.deref(schema))
                .is_some_and(|schema| schema.get("oneOf").is_some() || schema.get("anyOf").is_some());
            let object = schema.as_ref().filter(|schema| {
                !alternatives && (schema.get("type").and_then(Value::as_str) == Some("object") || schema.get("properties").is_some())
            });
            for member in object
                .and_then(|schema| schema.get("required"))
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                if !promised.required.iter().any(|known| known == member) {
                    promised.required.push(member.to_string());
                }
            }
        }
        answers.push(promised);
    }
    Promise {
        origin: if answers.is_empty() { Origin::Nothing } else { Origin::Description },
        answers,
        resource: None,
    }
}

/// Whether a generated request is meant to work. Only what the description itself
/// determines is claimed: a value outside its declared range or enum, of the wrong
/// type, or a missing required member is invalid; the documented example at a
/// declared bound is valid; everything else (null, zero, empty, random samples) is
/// an edge case the description does not settle.
fn expectation(candidate: &Candidate) -> crate::scenario::Expectation {
    use crate::scenario::Expectation;
    let kind = candidate.label.rsplit('=').next().unwrap_or_default();
    match candidate.category {
        Variation::Valid if candidate.label.starts_with("valid:random") => Expectation::Any,
        Variation::Valid => Expectation::Success,
        Variation::MissingRequired | Variation::InvalidEnum | Variation::InvalidType => Expectation::ClientError,
        _ if matches!(kind, "below_minimum" | "above_maximum" | "too_short" | "too_long") => Expectation::ClientError,
        _ if matches!(kind, "at_minimum" | "at_maximum") => Expectation::Success,
        _ => Expectation::Any,
    }
}

// ───────────────────────────── references ─────────────────────────────

/// Limits for references that leave the document.
const MAX_EXTERNAL_FILES: usize = 64;
const MAX_EXTERNAL_FILE_BYTES: u64 = 4 * 1024 * 1024;
/// Where the contents of referenced files are mounted inside the root document.
const EXTERNAL_MOUNT: &str = "x-parity-external";

/// Makes a document self-contained: every `$ref` to another file is loaded and
/// rewritten to a local reference, and every reference is checked to resolve.
///
/// Only relative file references are followed, and only to files inside the
/// directory of the root document (after resolving symlinks). A reference to a
/// URL, to an absolute path or to a file outside that directory is an error —
/// a description that came from somewhere else must not be able to make this
/// program read arbitrary files or reach the network. Nothing is ever guessed:
/// a reference that cannot be resolved stops the run and names itself.
pub fn bundle(mut root: Value, path: &std::path::Path) -> Result<Value, ConfigError> {
    let dir = path.parent().map(|p| p.to_path_buf()).unwrap_or_default();
    let dir = if dir.as_os_str().is_empty() {
        std::path::PathBuf::from(".")
    } else {
        dir
    };
    let boundary = dir
        .canonicalize()
        .map_err(|e| ConfigError::new(format!("cannot resolve the document's directory: {e}")))?;
    let mut loaded: Vec<(std::path::PathBuf, Value)> = Vec::new();
    // Files still to be rewritten: (index in `loaded`, or None for the root; directory its references are relative to).
    let mut pending: Vec<(Option<usize>, std::path::PathBuf)> = vec![(None, boundary.clone())];
    while let Some((index, base)) = pending.pop() {
        let mut document = match index {
            None => std::mem::take(&mut root),
            Some(i) => std::mem::take(&mut loaded[i].1),
        };
        let prefix = index.map(|i| format!("#/{EXTERNAL_MOUNT}/f{i}"));
        rewrite_refs(&mut document, &mut |reference: &str| -> Result<String, ConfigError> {
            if let Some(pointer) = reference.strip_prefix('#') {
                // A local reference inside an external file points into that file.
                return Ok(match &prefix {
                    Some(prefix) => format!("{prefix}{pointer}"),
                    None => reference.to_string(),
                });
            }
            let (file, pointer) = reference.split_once('#').unwrap_or((reference, ""));
            let refuse = |why: &str| {
                ConfigError::new(format!("reference `{reference}` {why}"))
                    .hint("only relative references to files inside the OpenAPI document's directory are followed; bundle the description into one file to use others")
            };
            if file.contains("://") || file.starts_with("//") {
                return Err(refuse("points at a URL; remote references are not fetched"));
            }
            if std::path::Path::new(file).is_absolute() {
                return Err(refuse("is an absolute path"));
            }
            let target = base
                .join(file)
                .canonicalize()
                .map_err(|e| ConfigError::new(format!("reference `{reference}` cannot be read: {e}")))?;
            if !target.starts_with(&boundary) {
                return Err(refuse("leaves the document's directory"));
            }
            let at = match loaded.iter().position(|(known, _)| *known == target) {
                Some(at) => at,
                None => {
                    if loaded.len() >= MAX_EXTERNAL_FILES {
                        return Err(ConfigError::new(format!(
                            "the description references more than {MAX_EXTERNAL_FILES} files"
                        )));
                    }
                    let size = std::fs::metadata(&target).map(|m| m.len()).unwrap_or(0);
                    if size > MAX_EXTERNAL_FILE_BYTES {
                        return Err(refuse(&format!("is larger than {} MiB", MAX_EXTERNAL_FILE_BYTES / 1024 / 1024)));
                    }
                    let raw = std::fs::read_to_string(&target)
                        .map_err(|e| ConfigError::new(format!("reference `{reference}` cannot be read: {e}")))?;
                    let parsed: Value = serde_yaml_ng::from_str(&raw)
                        .map_err(|e| ConfigError::new(format!("reference `{reference}` is not valid YAML or JSON: {e}")))?;
                    loaded.push((target.clone(), parsed));
                    pending.push((
                        Some(loaded.len() - 1),
                        target.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| boundary.clone()),
                    ));
                    loaded.len() - 1
                }
            };
            Ok(format!("#/{EXTERNAL_MOUNT}/f{at}{pointer}"))
        })?;
        match index {
            None => root = document,
            Some(i) => loaded[i].1 = document,
        }
    }
    if !loaded.is_empty() {
        let mount: Map<String, Value> = loaded.into_iter().enumerate().map(|(i, (_, doc))| (format!("f{i}"), doc)).collect();
        if let Some(object) = root.as_object_mut() {
            object.insert(EXTERNAL_MOUNT.to_string(), Value::Object(mount));
        }
    }
    check_refs(&root, &root)?;
    Ok(root)
}

fn rewrite_refs(value: &mut Value, resolve: &mut dyn FnMut(&str) -> Result<String, ConfigError>) -> Result<(), ConfigError> {
    match value {
        Value::Object(map) => {
            if let Some(Value::String(reference)) = map.get("$ref") {
                let rewritten = resolve(reference)?;
                map.insert("$ref".to_string(), Value::String(rewritten));
            }
            for (key, child) in map.iter_mut() {
                // `example` and `examples` hold data, not schema: a `$ref` key inside them is just a key.
                if key != "$ref" && key != "example" && key != "examples" && key != "default" && key != "enum" {
                    rewrite_refs(child, resolve)?;
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                rewrite_refs(item, resolve)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// Every reference must lead somewhere. A dangling one used to become "any value".
fn check_refs(value: &Value, root: &Value) -> Result<(), ConfigError> {
    match value {
        Value::Object(map) => {
            if let Some(Value::String(reference)) = map.get("$ref") {
                let resolves = reference.strip_prefix('#').is_some_and(|pointer| root.pointer(pointer).is_some());
                if !resolves {
                    return Err(ConfigError::new(format!(
                        "reference `{reference}` does not resolve to anything in the document"
                    )));
                }
            }
            for (key, child) in map {
                if key != "example" && key != "examples" && key != "default" && key != "enum" {
                    check_refs(child, root)?;
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                check_refs(item, root)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// Generates scenarios from a parsed OpenAPI document.
pub fn generate(
    root: &Value,
    label: &str,
    generation: &Generation,
    filter: &Filter,
    extra_tags: &[String],
) -> Result<Vec<Scenario>, ConfigError> {
    // Every value of a description is data. Generated requests are rendered as templates
    // (the engine writes `{{variables}}` into them), so anything in the description that reads
    // as a template is written here in the form that renders back to itself.
    let literal = crate::template::literal_json(root);
    let root = &literal;
    let version = root.get("openapi").and_then(Value::as_str).unwrap_or_default();
    if !version.starts_with("3.") {
        let hint = if root.get("swagger").is_some() {
            "this is a Swagger 2.0 document; convert it to OpenAPI 3.x first (for example with swagger2openapi)"
        } else {
            "the document must declare `openapi: 3.x`"
        };
        return Err(ConfigError::new(format!("{label} is not an OpenAPI 3.x document")).hint(hint));
    }
    let spec = Spec { root };
    let sampler = Sampler {
        spec: &spec,
        max_depth: generation.max_depth,
    };
    let enabled = |v: Variation| generation.variations.contains(&v);
    let methods: Option<Vec<String>> = generation
        .methods
        .as_ref()
        .map(|m| m.iter().map(|s| s.to_ascii_uppercase()).collect());
    let mut plans: Vec<(String, String, OperationPlan)> = Vec::new();

    let empty = Map::new();
    let paths = root.get("paths").and_then(Value::as_object).unwrap_or(&empty);
    for (path_template, item) in paths {
        let item = spec.deref(item);
        let shared_params: Vec<&Value> = item.get("parameters").and_then(Value::as_array).into_iter().flatten().collect();
        for method in METHODS {
            let Some(operation) = item.get(method) else { continue };
            let method_upper = method.to_ascii_uppercase();
            let operation_name = format!("{method_upper} {path_template}");
            if operation.get("x-parity-skip").and_then(Value::as_bool) == Some(true) {
                continue;
            }
            if methods.as_ref().is_some_and(|m| !m.contains(&method_upper)) || !filter.allows(&operation_name) {
                continue;
            }

            // Parameters: operation-level definitions override path-level ones with the same name + location.
            let mut params: IndexMap<String, (String, Value, bool)> = IndexMap::new();
            let own_params: Vec<&Value> = operation
                .get("parameters")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .collect();
            for raw in shared_params.iter().chain(own_params.iter()) {
                let param = spec.deref(raw);
                let (Some(name), Some(location)) = (param.get("name").and_then(Value::as_str), param.get("in").and_then(Value::as_str))
                else {
                    continue;
                };
                if location == "cookie"
                    || (location == "header" && matches!(name.to_ascii_lowercase().as_str(), "authorization" | "content-type" | "accept"))
                {
                    continue;
                }
                let required = location == "path" || param.get("required").and_then(Value::as_bool).unwrap_or(false);
                let mut schema = param.get("schema").map(|s| spec.schema(s, 0)).unwrap_or(json!({"type": "string"}));
                if let (Some(example), Some(obj)) = (param.get("example"), schema.as_object_mut()) {
                    obj.insert("example".into(), example.clone());
                }
                params.insert(format!("{location}:{name}"), (location.to_string(), schema, required));
            }

            let body_schema: Option<Value> = operation
                .get("requestBody")
                .map(|b| spec.deref(b))
                .and_then(|b| b.get("content"))
                .and_then(Value::as_object)
                .and_then(|content| content.iter().find(|(media, _)| is_json_media(media)))
                .and_then(|(_, media)| {
                    let schema = media.get("schema").map(|s| spec.schema(s, 0));
                    match (media.get("example"), schema) {
                        (Some(example), Some(mut schema)) => {
                            if let Some(obj) = schema.as_object_mut() {
                                obj.insert("example".into(), example.clone());
                            }
                            Some(schema)
                        }
                        (_, schema) => schema,
                    }
                });

            let base_params = |rng: &mut Option<&mut Rng>, all_optional: bool| -> IndexMap<String, Param> {
                params
                    .iter()
                    .map(|(key, (location, schema, required))| {
                        let name = key.split_once(':').map(|(_, n)| n).unwrap_or(key).to_string();
                        let include = *required || all_optional || rng.as_mut().map(|r| r.chance(0.5)).unwrap_or(false);
                        let value = include.then(|| sampler.sample_resolved(schema, rng, 0));
                        (
                            name,
                            Param {
                                location: location.clone(),
                                value,
                            },
                        )
                    })
                    .collect()
            };

            let mut candidates: Vec<Candidate> = Vec::new();
            let valid_params = base_params(&mut None, false);
            let valid_body = body_schema.as_ref().map(|s| sampler.sample_resolved(s, &mut None, 0));
            if enabled(Variation::Valid) {
                candidates.push(Candidate {
                    category: Variation::Valid,
                    label: "valid".to_string(),
                    title: "valid request".to_string(),
                    params: valid_params.clone(),
                    body: valid_body.clone(),
                });
                if params.values().any(|(_, _, required)| !required) {
                    candidates.push(Candidate {
                        category: Variation::Valid,
                        label: "valid:all_parameters".to_string(),
                        title: "valid request with every optional parameter".to_string(),
                        params: base_params(&mut None, true),
                        body: valid_body.clone(),
                    });
                }
                let has_inputs = !params.is_empty() || body_schema.is_some();
                for n in 1..=generation.random_valid {
                    if !has_inputs {
                        break;
                    }
                    let mut rng = Rng::derive(generation.seed, &format!("{operation_name}\u{1f}random\u{1f}{n}"));
                    let mut slot = Some(&mut rng);
                    let random_params = base_params(&mut slot, false);
                    let random_body = body_schema.as_ref().map(|s| sampler.sample_resolved(s, &mut slot, 0));
                    candidates.push(Candidate {
                        category: Variation::Valid,
                        label: format!("valid:random-{n}"),
                        title: format!("valid request, seeded sample {n}"),
                        params: random_params,
                        body: random_body,
                    });
                }
            }

            // Parameter variations.
            for (key, (location, schema, required)) in &params {
                let name = key.split_once(':').map(|(_, n)| n).unwrap_or(key);
                let display = format!("{location}.{name}");
                if *required && location != "path" && enabled(Variation::MissingRequired) {
                    let mut varied = valid_params.clone();
                    varied.insert(
                        name.to_string(),
                        Param {
                            location: location.clone(),
                            value: None,
                        },
                    );
                    candidates.push(Candidate {
                        category: Variation::MissingRequired,
                        label: format!("missing_required:{display}"),
                        title: format!("`{name}` {location} parameter omitted"),
                        params: varied,
                        body: valid_body.clone(),
                    });
                }
                let current = valid_params
                    .get(name)
                    .and_then(|p| p.value.clone())
                    .unwrap_or_else(|| sampler.sample_resolved(schema, &mut None, 0));
                let mut variations = Variations {
                    sampler: &sampler,
                    max_depth: 0,
                    out: Vec::new(),
                };
                variations.value(schema, &current, &[], name);
                for (category, kind, title, _, value) in variations.out {
                    // Null and container shapes have no faithful encoding in a URL; skip them for parameters.
                    let Some(value) = value.filter(|v| !v.is_null() && !v.is_object() && !v.is_array()) else {
                        continue;
                    };
                    if !enabled(category) || (location == "path" && value.as_str() == Some("")) {
                        continue;
                    }
                    let mut varied = valid_params.clone();
                    varied.insert(
                        name.to_string(),
                        Param {
                            location: location.clone(),
                            value: Some(value),
                        },
                    );
                    candidates.push(Candidate {
                        category,
                        label: format!(
                            "{}:{display}{}",
                            category.as_str(),
                            if category.as_str() == kind {
                                String::new()
                            } else {
                                format!("={kind}")
                            }
                        ),
                        title: format!("{location} parameter {title}"),
                        params: varied,
                        body: valid_body.clone(),
                    });
                }
            }

            // Body variations.
            if let (Some(schema), Some(base)) = (&body_schema, &valid_body) {
                let mut variations = Variations {
                    sampler: &sampler,
                    max_depth: generation.max_depth,
                    out: Vec::new(),
                };
                if schema_type(schema) == "object" {
                    if enabled(Variation::Empty) {
                        candidates.push(Candidate {
                            category: Variation::Empty,
                            label: "empty:body".to_string(),
                            title: "body is an empty object".to_string(),
                            params: valid_params.clone(),
                            body: Some(json!({})),
                        });
                    }
                    variations.nested(schema, base, &[], "");
                } else {
                    variations.value(schema, base, &[], "body");
                }
                for (category, kind, title, path, value) in variations.out {
                    if !enabled(category) {
                        continue;
                    }
                    let mut body = base.clone();
                    set_at(&mut body, &path, value);
                    let location = render_path("body", &path);
                    candidates.push(Candidate {
                        category,
                        label: format!(
                            "{}:{location}{}",
                            category.as_str(),
                            if category.as_str() == kind {
                                String::new()
                            } else {
                                format!("={kind}")
                            }
                        ),
                        title,
                        params: valid_params.clone(),
                        body: Some(body),
                    });
                }
            }

            // De-duplicate labels defensively (two schema routes to the same field).
            let mut seen = std::collections::HashSet::new();
            candidates.retain(|c| seen.insert(c.label.clone()));

            let tags: Vec<String> = operation
                .get("tags")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(|s| s.to_string())
                .collect();
            let candidates = bound_operation(candidates, generation, &operation_name);
            plans.push((
                method_upper,
                path_template.clone(),
                OperationPlan {
                    operation: operation_name,
                    tags,
                    candidates,
                    response: success_schema(&spec, operation),
                    promise: promise(&spec, operation),
                    component: success_component(&spec, operation),
                    unchained: operation.get("x-parity-chain").and_then(Value::as_bool) == Some(false),
                    secured: requires_credentials(operation.get("security"))
                        .or_else(|| requires_credentials(root.get("security")))
                        .unwrap_or(false),
                },
            ));
        }
    }

    // Global bound: take from every operation in turn so no endpoint is starved.
    let total: usize = plans.iter().map(|(_, _, p)| p.candidates.len()).sum();
    let mut keep: Vec<usize> = plans.iter().map(|(_, _, p)| p.candidates.len()).collect();
    if total > generation.max_scenarios {
        keep = vec![0; plans.len()];
        let mut remaining = generation.max_scenarios;
        let mut progressed = true;
        while remaining > 0 && progressed {
            progressed = false;
            for (i, (_, _, plan)) in plans.iter().enumerate() {
                if remaining == 0 {
                    break;
                }
                if keep[i] < plan.candidates.len() {
                    keep[i] += 1;
                    remaining -= 1;
                    progressed = true;
                }
            }
        }
    }

    let mut scenarios = Vec::new();
    for (i, (method, path_template, plan)) in plans.iter().enumerate() {
        debug_assert_eq!(plan.operation, format!("{method} {path_template}"));
        // `candidates` is in priority order; emit the kept prefix in a stable, readable order.
        let mut kept: Vec<&Candidate> = plan.candidates.iter().take(keep[i]).collect();
        kept.sort_by(|a, b| a.category.cmp(&b.category).then(a.label.cmp(&b.label)));
        let chain = if generation.chain && !plan.unchained {
            chain_for(&plans, method, path_template)
        } else {
            None
        };
        let existing = collection_of(&plans, method, path_template);
        for candidate in kept {
            scenarios.push(build_scenario(
                label,
                method,
                path_template,
                &plan.tags,
                extra_tags,
                candidate,
                chain.as_ref(),
                existing.as_deref(),
                &plan.promise,
            ));
            if let Some(last) = scenarios.last_mut() {
                last.secured = plan.secured;
            }
        }
    }
    Ok(scenarios)
}

/// What a `security` member says: `Some(true)` when credentials are required, `Some(false)`
/// when the member is there and they are not, `None` when it is absent or not a list (the
/// operation then takes the document's).
///
/// The list holds alternatives, and any one of them satisfies it. An empty list asks for
/// nothing. So does a list with an empty alternative (`{}`) among the others: the operation
/// may be called with credentials, and answers without them.
fn requires_credentials(security: Option<&Value>) -> Option<bool> {
    let alternatives = security.and_then(Value::as_array)?;
    Some(
        !alternatives.is_empty()
            && alternatives
                .iter()
                .all(|entry| entry.as_object().is_some_and(|schemes| !schemes.is_empty())),
    )
}

/// Applies `max_per_operation` and returns candidates in priority order:
/// valid requests first, then one from each category in turn. Within a
/// category the order is a seeded shuffle, so which variations survive the
/// cut depends only on the seed.
fn bound_operation(candidates: Vec<Candidate>, generation: &Generation, operation: &str) -> Vec<Candidate> {
    let mut valid = Vec::new();
    let mut buckets: Vec<(Variation, Vec<Candidate>)> = Variation::ALL
        .iter()
        .filter(|v| **v != Variation::Valid)
        .map(|v| (*v, Vec::new()))
        .collect();
    for candidate in candidates {
        if candidate.category == Variation::Valid {
            valid.push(candidate);
        } else if let Some((_, bucket)) = buckets.iter_mut().find(|(v, _)| *v == candidate.category) {
            bucket.push(candidate);
        }
    }
    for (category, bucket) in &mut buckets {
        let mut rng = Rng::derive(generation.seed, &format!("{operation}\u{1f}order\u{1f}{}", category.as_str()));
        rng.shuffle(bucket);
        bucket.reverse(); // so we can pop from the end
    }
    let mut ordered = valid;
    loop {
        let mut progressed = false;
        for (_, bucket) in &mut buckets {
            if let Some(candidate) = bucket.pop() {
                ordered.push(candidate);
                progressed = true;
            }
        }
        if !progressed {
            break;
        }
    }
    ordered.truncate(generation.max_per_operation.max(1));
    ordered
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec() -> Value {
        serde_yaml_ng::from_str(
            r##"
openapi: 3.0.3
info: { title: Shop, version: "1" }
paths:
  /products:
    get:
      tags: [catalog]
      parameters:
        - { name: limit, in: query, schema: { type: integer, minimum: 1, maximum: 100 } }
        - { name: category, in: query, schema: { type: string, enum: [books, games] } }
      responses: { "200": { description: ok } }
  /orders/{orderId}:
    parameters:
      - { name: orderId, in: path, required: true, schema: { type: string }, example: ord_1 }
    get:
      responses: { "200": { description: ok } }
  /orders:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema: { $ref: "#/components/schemas/NewOrder" }
      responses: { "201": { description: created } }
  /internal/metrics:
    get:
      x-parity-skip: true
      responses: { "200": { description: ok } }
components:
  schemas:
    NewOrder:
      type: object
      required: [customer_id, items]
      properties:
        customer_id: { type: string, minLength: 3, maxLength: 12, example: cus_1 }
        note: { type: string, nullable: true }
        priority: { type: string, enum: [low, high] }
        items:
          type: array
          minItems: 1
          items:
            type: object
            required: [sku, quantity]
            properties:
              sku: { type: string }
              quantity: { type: integer, minimum: 1, maximum: 10 }
        shipping:
          allOf:
            - $ref: "#/components/schemas/Address"
            - type: object
              properties:
                express: { type: boolean }
    Address:
      type: object
      required: [city]
      properties:
        city: { type: string }
        zip: { type: string, maxLength: 10 }
"##,
        )
        .unwrap()
    }

    fn gen(spec: &Value, generation: &Generation) -> Vec<Scenario> {
        generate(spec, "openapi.yaml", generation, &Filter::default(), &[]).unwrap()
    }

    fn ids(scenarios: &[Scenario]) -> Vec<&str> {
        scenarios.iter().map(|s| s.id.as_str()).collect()
    }

    fn body_of(scenarios: &[Scenario], id: &str) -> Value {
        let scenario = scenarios
            .iter()
            .find(|s| s.id == id)
            .unwrap_or_else(|| panic!("missing scenario {id}"));
        match &scenario.steps[0].request.body {
            Body::Json(v) => v.clone(),
            other => panic!("unexpected body {other:?}"),
        }
    }

    #[test]
    fn covers_every_documented_variation_kind() {
        let scenarios = gen(
            &spec(),
            &Generation {
                // Variations are about one request; chaining has its own test below.
                chain: false,
                max_per_operation: 500,
                ..Default::default()
            },
        );
        let all = ids(&scenarios);
        for expected in [
            "openapi:GET /products#valid",
            "openapi:GET /products#valid:all_parameters",
            "openapi:GET /products#numeric_boundary:query.limit=below_minimum",
            "openapi:GET /products#numeric_boundary:query.limit=above_maximum",
            "openapi:GET /products#invalid_enum:query.category",
            "openapi:GET /products#invalid_type:query.limit",
            "openapi:GET /orders/{orderId}#valid",
            "openapi:POST /orders#valid",
            "openapi:POST /orders#valid:random-1",
            "openapi:POST /orders#empty:body",
            "openapi:POST /orders#missing_required:body.customer_id",
            "openapi:POST /orders#missing_required:body.items",
            "openapi:POST /orders#missing_required:body.items[0].sku",
            "openapi:POST /orders#null:body.note",
            "openapi:POST /orders#invalid_enum:body.priority",
            "openapi:POST /orders#empty:body.items",
            "openapi:POST /orders#string_length:body.customer_id=above_max_length",
            "openapi:POST /orders#string_length:body.customer_id=below_min_length",
            "openapi:POST /orders#numeric_boundary:body.items[0].quantity=below_minimum",
            "openapi:POST /orders#numeric_boundary:body.items[0].quantity=above_maximum",
            "openapi:POST /orders#invalid_type:body.items[0].quantity",
            "openapi:POST /orders#missing_required:body.shipping.city",
            "openapi:POST /orders#string_length:body.shipping.zip=above_max_length",
        ] {
            assert!(all.contains(&expected), "missing {expected}\nhave: {all:#?}");
        }
        assert!(!all.iter().any(|id| id.contains("/internal/metrics")), "x-parity-skip is honoured");

        let valid = body_of(&scenarios, "openapi:POST /orders#valid");
        assert_eq!(valid["customer_id"], json!("cus_1"));
        assert_eq!(valid["items"][0]["quantity"], json!(1));
        assert_eq!(valid["shipping"]["city"], json!("string"));
        let below = body_of(
            &scenarios,
            "openapi:POST /orders#numeric_boundary:body.items[0].quantity=below_minimum",
        );
        assert_eq!(below["items"][0]["quantity"], json!(0));
        let missing = body_of(&scenarios, "openapi:POST /orders#missing_required:body.items[0].sku");
        assert!(missing["items"][0].get("sku").is_none());
        assert_eq!(missing["customer_id"], json!("cus_1"), "only one aspect varies at a time");
        let long = body_of(&scenarios, "openapi:POST /orders#string_length:body.customer_id=above_max_length");
        assert_eq!(long["customer_id"].as_str().unwrap().len(), 13);

        let get_order = scenarios.iter().find(|s| s.id == "openapi:GET /orders/{orderId}#valid").unwrap();
        assert_eq!(get_order.steps[0].request.path, "/orders/ord_1");
        let limited = scenarios.iter().find(|s| s.id.ends_with("query.limit=above_maximum")).unwrap();
        assert_eq!(limited.steps[0].request.query, vec![("limit".to_string(), json!(101))]);
    }

    const CHAINED: &str = r#"
openapi: 3.0.3
info: { title: Chained, version: "1" }
paths:
  /customers:
    post:
      requestBody:
        content:
          application/json:
            schema:
              type: object
              required: [name, email]
              properties:
                name: { type: string, example: Ada }
                email: { type: string, format: email }
      responses:
        "201":
          description: created
          content:
            application/json:
              schema: { type: object, properties: { id: { type: string } } }
  /customers/{id}:
    get: { parameters: [{ name: id, in: path, required: true, schema: { type: string } }], responses: { "200": { description: ok } } }
    delete: { parameters: [{ name: id, in: path, required: true, schema: { type: string } }], responses: { "204": { description: gone } } }
  /orders:
    post:
      requestBody:
        content:
          application/json:
            schema:
              type: object
              required: [customer_id]
              properties:
                customer_id: { type: string, example: cus_demo }
                note: { type: string, maxLength: 10 }
      responses: { "201": { description: created } }
  /orders/{orderId}:
    parameters: [{ name: orderId, in: path, required: true, schema: { type: string }, example: ord_unknown }]
    get: { responses: { "200": { description: ok } } }
  /orders/{orderId}/discount:
    parameters: [{ name: orderId, in: path, required: true, schema: { type: string } }]
    post:
      requestBody: { content: { application/json: { schema: { type: object, properties: { code: { type: string, example: TEN } } } } } }
      responses: { "200": { description: ok } }
  /products/{sku}:
    get: { parameters: [{ name: sku, in: path, required: true, schema: { type: string }, example: BOOK-1 }], responses: { "200": { description: ok } } }
  /reports/{name}:
    get:
      x-parity-chain: false
      parameters: [{ name: name, in: path, required: true, schema: { type: string } }]
      responses: { "200": { description: ok } }
"#;

    fn chained(id: &str) -> Scenario {
        let spec: Value = serde_yaml_ng::from_str(CHAINED).unwrap();
        gen(&spec, &Generation::default())
            .into_iter()
            .find(|s| s.id == id)
            .unwrap_or_else(|| panic!("missing {id}"))
    }

    fn lines(steps: &[Step]) -> Vec<String> {
        steps.iter().map(|s| format!("{} {}", s.request.method, s.request.path)).collect()
    }

    /// REMEDIATION.md D3: a request that acts on a resource creates that resource first.
    #[test]
    fn requests_act_on_resources_that_exist() {
        // Reading an order needs an order, which needs a customer.
        let read = chained("openapi:GET /orders/{orderId}#valid");
        assert_eq!(lines(&read.setup), ["POST /customers", "POST /orders"]);
        assert_eq!(lines(&read.steps), ["GET /orders/{{order_id}}"]);
        assert!(
            read.setup.iter().all(|s| !s.compare),
            "prerequisites are not what is being compared"
        );
        match &read.setup[1].request.body {
            Body::Json(body) => assert_eq!(body["customer_id"], json!("{{customer_id}}")),
            other => panic!("{other:?}"),
        }
        // Customers are deleted afterwards because the description says how.
        assert_eq!(lines(&read.teardown), ["DELETE /customers/{{customer_id}}"]);

        // A write to an existing resource is followed by a read of that resource.
        let discount = chained("openapi:POST /orders/{orderId}/discount#valid");
        assert_eq!(
            lines(&discount.steps),
            ["POST /orders/{{order_id}}/discount", "GET /orders/{{order_id}}"]
        );
        assert_eq!(discount.state_verified(), Some(true));

        // Creating a resource reads it back, and unique members do not collide between scenarios.
        let create = chained("openapi:POST /customers#valid");
        assert_eq!(lines(&create.steps), ["POST /customers", "GET /customers/{{created_customer_id}}"]);
        match &create.steps[0].request.body {
            Body::Json(body) => assert_eq!(body["email"], json!("parity-{{$unique}}@example.test")),
            other => panic!("{other:?}"),
        }

        // A body member that names another resource points at one that exists.
        let order = chained("openapi:POST /orders#valid");
        assert_eq!(lines(&order.setup), ["POST /customers"]);
        // …except in the request whose point is to break that very member.
        let broken = chained("openapi:POST /orders#missing_required:body.customer_id");
        assert!(broken.setup.is_empty(), "{:?}", lines(&broken.setup));
    }

    /// Found by CI on 9002d25: two identical environments were reported as different because
    /// two variations of `POST /customers` sent the same e-mail address and the environments
    /// settled the race in a different order. No two generated requests may share a value the
    /// API is likely to require to be unique, unless that value is what the variation is about.
    #[test]
    fn variations_of_a_creating_request_do_not_collide() {
        let spec: Value = serde_yaml_ng::from_str(CHAINED).unwrap();
        let scenarios = gen(&spec, &Generation::default());
        let mut seen = 0;
        for scenario in scenarios.iter().filter(|s| s.id.starts_with("openapi:POST /customers#")) {
            let Body::Json(body) = &scenario.steps[0].request.body else {
                continue;
            };
            let Some(email) = body.get("email").and_then(Value::as_str) else {
                continue;
            };
            if scenario.id.contains("body.email") {
                continue;
            }
            seen += 1;
            assert_eq!(email, "parity-{{$unique}}@example.test", "{}", scenario.id);
        }
        assert!(seen > 3, "expected several variations, saw {seen}");
    }

    /// F71: where a description names one schema for the answer of an operation and for the
    /// read of the resource its request names, the generated request says which variable
    /// names the resource it is answered with. Where the description spells the members out
    /// or names another schema, or the request creates the resource, nothing is said.
    #[test]
    fn a_description_says_which_resource_an_operation_is_answered_with() {
        let document = |publish: &str, votes: &str| -> Value {
            serde_yaml_ng::from_str(&format!(
                r##"
openapi: 3.0.3
info: {{ title: Things, version: "1" }}
paths:
  /things:
    post:
      requestBody: {{ required: true, content: {{ application/json: {{ schema: {{ type: object, required: [name], properties: {{ name: {{ type: string, example: widget }} }} }} }} }} }}
      responses: {{ "201": {{ description: created, content: {{ application/json: {{ schema: {{ $ref: "#/components/schemas/Thing" }} }} }} }} }}
  /things/{{id}}:
    parameters: [ {{ name: id, in: path, required: true, schema: {{ type: integer }} }} ]
    get:
      responses: {{ "200": {{ description: ok, content: {{ application/json: {{ schema: {{ $ref: "#/components/schemas/Thing" }} }} }} }} }}
  /things/{{id}}/publish:
    parameters: [ {{ name: id, in: path, required: true, schema: {{ type: integer }} }} ]
    post:
      responses: {{ "201": {{ description: published, content: {{ application/json: {{ schema: {publish} }} }} }} }}
  /things/{{id}}/votes:
    parameters: [ {{ name: id, in: path, required: true, schema: {{ type: integer }} }} ]
    post:
      responses: {{ "201": {{ description: counted, content: {{ application/json: {{ schema: {votes} }} }} }} }}
  /merges:
    post:
      requestBody: {{ required: true, content: {{ application/json: {{ schema: {{ type: object, required: [thing_id], properties: {{ thing_id: {{ type: integer }} }} }} }} }} }}
      responses: {{ "201": {{ description: merged, content: {{ application/json: {{ schema: {{ $ref: "#/components/schemas/Thing" }} }} }} }} }}
components:
  schemas:
    Thing: {{ type: object, properties: {{ id: {{ type: integer }}, name: {{ type: string }} }} }}
    Vote: {{ type: object, properties: {{ id: {{ type: integer }}, name: {{ type: string }} }} }}
"##
            ))
            .unwrap()
        };
        let named = r##"{ $ref: "#/components/schemas/Thing" }"##;
        let other = r##"{ $ref: "#/components/schemas/Vote" }"##;
        let spelt = "{ type: object, properties: { id: { type: integer }, name: { type: string } } }";
        let answered = |spec: &Value, id: &str| -> Option<String> {
            let scenarios = gen(spec, &Generation::default());
            let scenario = scenarios.iter().find(|s| s.id == id).unwrap_or_else(|| panic!("no scenario {id}"));
            scenario.steps[0].promise.resource.clone()
        };
        let spec = document(named, other);
        // The action is answered with a thing, as the read of a thing is: the thing its
        // address names.
        assert_eq!(
            answered(&spec, "openapi:POST /things/{id}/publish#valid"),
            Some("thing_id".to_string())
        );
        // And so is a request that names the thing in its body.
        assert_eq!(answered(&spec, "openapi:POST /merges#valid"), Some("thing_id".to_string()));
        // A vote is another schema, although its members are the same.
        assert_eq!(answered(&spec, "openapi:POST /things/{id}/votes#valid"), None);
        // The request that creates the thing is answered with a new one, and the read of
        // the thing is addressed to it: nothing needs saying.
        assert_eq!(answered(&spec, "openapi:POST /things#valid"), None);
        // Members spelt out name no schema, whatever they are.
        let spec = document(spelt, spelt);
        assert_eq!(answered(&spec, "openapi:POST /things/{id}/publish#valid"), None);
        assert_eq!(answered(&spec, "openapi:POST /things/{id}/votes#valid"), None);
        // Every other step of a scenario says nothing.
        let spec = document(named, other);
        for scenario in gen(&spec, &Generation::default()) {
            for step in scenario.setup.iter().chain(scenario.steps.iter().skip(1)).chain(&scenario.teardown) {
                assert_eq!(step.promise.resource, None, "{} {}", scenario.id, step.id);
            }
        }
    }

    /// Nothing is inferred where the description does not say how a resource comes to exist.
    #[test]
    fn chaining_does_not_guess() {
        let product = chained("openapi:GET /products/{sku}#valid");
        assert!(product.setup.is_empty());
        assert_eq!(lines(&product.steps), ["GET /products/BOOK-1"]);
        let opted_out = chained("openapi:GET /reports/{name}#valid");
        assert!(opted_out.setup.is_empty());

        let spec: Value = serde_yaml_ng::from_str(CHAINED).unwrap();
        let off = gen(
            &spec,
            &Generation {
                chain: false,
                ..Generation::default()
            },
        );
        let read = off.iter().find(|s| s.id == "openapi:GET /orders/{orderId}#valid").unwrap();
        assert!(read.setup.is_empty());
        assert_eq!(lines(&read.steps), ["GET /orders/ord_unknown"]);
    }

    #[test]
    fn generation_is_reproducible_and_seed_dependent() {
        let spec = spec();
        let fingerprint = |generation: &Generation| -> String {
            gen(&spec, generation)
                .iter()
                .map(|s| {
                    format!(
                        "{}|{}|{:?}|{:?}",
                        s.id, s.steps[0].request.path, s.steps[0].request.query, s.steps[0].request.body
                    )
                })
                .collect::<Vec<_>>()
                .join("\n")
        };
        let a = Generation {
            seed: 42,
            ..Default::default()
        };
        assert_eq!(fingerprint(&a), fingerprint(&a.clone()));
        let b = Generation {
            seed: 43,
            ..Default::default()
        };
        assert_ne!(fingerprint(&a), fingerprint(&b), "random valid samples depend on the seed");
    }

    #[test]
    fn bounds_are_respected_and_keep_valid_requests() {
        let spec = spec();
        let per_op = gen(
            &spec,
            &Generation {
                max_per_operation: 5,
                ..Default::default()
            },
        );
        for op in ["GET /products", "POST /orders"] {
            let of_op: Vec<_> = per_op.iter().filter(|s| s.source.operation.as_deref() == Some(op)).collect();
            assert!(of_op.len() <= 5, "{op} has {}", of_op.len());
            assert!(of_op.iter().any(|s| s.id.ends_with("#valid")));
        }
        let global = gen(
            &spec,
            &Generation {
                max_scenarios: 7,
                ..Default::default()
            },
        );
        assert_eq!(global.len(), 7);
        for op in ["GET /products", "GET /orders/{orderId}", "POST /orders"] {
            assert!(global.iter().any(|s| s.source.operation.as_deref() == Some(op)), "{op} starved");
        }
        // The same seed keeps the same subset.
        assert_eq!(
            ids(&global),
            ids(&gen(
                &spec,
                &Generation {
                    max_scenarios: 7,
                    ..Default::default()
                }
            ))
        );
    }

    #[test]
    fn filters_methods_and_variation_kinds() {
        let spec = spec();
        let only_valid = gen(
            &spec,
            &Generation {
                variations: vec![Variation::Valid],
                random_valid: 0,
                ..Default::default()
            },
        );
        assert!(only_valid.iter().all(|s| s.id.contains("#valid")));
        let gets = gen(
            &spec,
            &Generation {
                methods: Some(vec!["get".into()]),
                ..Default::default()
            },
        );
        assert!(gets.iter().all(|s| s.steps[0].request.method == "GET"));
        let filtered = generate(
            &spec,
            "o.yaml",
            &Generation::default(),
            &Filter {
                include: vec!["* /orders*".into()],
                exclude: vec!["POST *".into()],
            },
            &["smoke".into()],
        )
        .unwrap();
        assert!(!filtered.is_empty());
        assert!(filtered
            .iter()
            .all(|s| s.source.operation.as_deref() == Some("GET /orders/{orderId}")));
        assert!(filtered[0].tags.contains(&"smoke".to_string()));
    }

    #[test]
    fn rejects_non_openapi_3_documents() {
        let err = generate(
            &json!({"swagger": "2.0"}),
            "old.yaml",
            &Generation::default(),
            &Filter::default(),
            &[],
        )
        .unwrap_err();
        assert!(err.hint.unwrap().contains("Swagger 2.0"));
    }

    #[test]
    fn glob_matching() {
        assert!(glob_match("GET /orders*", "GET /orders/{id}"));
        assert!(glob_match("* /orders", "post /orders"));
        assert!(!glob_match("GET /orders", "GET /orders/1"));
        assert!(glob_match("*", "anything"));
    }
}
