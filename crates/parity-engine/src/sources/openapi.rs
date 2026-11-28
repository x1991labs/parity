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
use crate::rng::Rng;
use crate::scenario::{Body, RequestSpec, Scenario, Source, SourceKind, Step};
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
}

fn param_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn build_scenario(
    label: &str,
    method: &str,
    path_template: &str,
    plan_tags: &[String],
    extra_tags: &[String],
    candidate: &Candidate,
) -> Scenario {
    let mut path = path_template.to_string();
    let mut query = Vec::new();
    let mut headers = Vec::new();
    for (name, param) in &candidate.params {
        let Some(value) = &param.value else { continue };
        match param.location.as_str() {
            "path" => {
                let encoded = utf8_percent_encode(&param_text(value), PATH_VALUE).to_string();
                path = path.replace(&format!("{{{name}}}"), &encoded);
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
        setup: Vec::new(),
        steps: vec![Step {
            id: "request".to_string(),
            name: operation,
            request: RequestSpec {
                method: method.to_string(),
                path,
                query,
                headers,
                body: match &candidate.body {
                    Some(v) => Body::Json(v.clone()),
                    None => Body::None,
                },
            },
            extract: IndexMap::new(),
            compare: true,
            comparison: None,
            expect_status: None,
            assertions: Vec::new(),
        }],
        teardown: Vec::new(),
        comparison: None,
        serial: false,
        expects: expectation(candidate),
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
    let dir = if dir.as_os_str().is_empty() { std::path::PathBuf::from(".") } else { dir };
    let boundary = dir.canonicalize().map_err(|e| ConfigError::new(format!("cannot resolve the document's directory: {e}")))?;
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
                        return Err(ConfigError::new(format!("the description references more than {MAX_EXTERNAL_FILES} files")));
                    }
                    let size = std::fs::metadata(&target).map(|m| m.len()).unwrap_or(0);
                    if size > MAX_EXTERNAL_FILE_BYTES {
                        return Err(refuse(&format!("is larger than {} MiB", MAX_EXTERNAL_FILE_BYTES / 1024 / 1024)));
                    }
                    let raw = std::fs::read_to_string(&target).map_err(|e| ConfigError::new(format!("reference `{reference}` cannot be read: {e}")))?;
                    let parsed: Value =
                        serde_yaml_ng::from_str(&raw).map_err(|e| ConfigError::new(format!("reference `{reference}` is not valid YAML or JSON: {e}")))?;
                    loaded.push((target.clone(), parsed));
                    pending.push((Some(loaded.len() - 1), target.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| boundary.clone())));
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
                    return Err(ConfigError::new(format!("reference `{reference}` does not resolve to anything in the document")));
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
        for candidate in kept {
            scenarios.push(build_scenario(label, method, path_template, &plan.tags, extra_tags, candidate));
        }
    }
    Ok(scenarios)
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
