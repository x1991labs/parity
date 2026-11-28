//! `{{variable}}` substitution for requests.
//!
//! Each environment owns its own [`Vars`]; nothing here can read the other
//! side's context, which is what keeps generated IDs from leaking across.

use crate::rng::Rng;
use indexmap::IndexMap;
use serde_json::Value;
use std::cell::Cell;

pub type Vars = IndexMap<String, Value>;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum TemplateError {
    #[error("variable `{0}` is not defined in this environment's context")]
    Undefined(String),
    #[error("unterminated `{{{{` in `{0}`")]
    Unterminated(String),
    #[error("unknown built-in `{0}` (available: $run, $seed, $now, $uuid, $unique, $env.NAME)")]
    UnknownBuiltin(String),
    #[error("environment variable `{0}` referenced by `$env` is not set")]
    MissingEnv(String),
}

/// Values shared by both environments for one step of one scenario.
pub struct TemplateContext<'a> {
    pub vars: &'a Vars,
    /// Per-run nonce; also the value of `{{$run}}`.
    pub run: &'a str,
    pub seed: u64,
    pub now: &'a str,
    /// Stable label (scenario id + step id) that scopes `$uuid` / `$unique`.
    pub scope: &'a str,
    counter: Cell<u32>,
}

impl<'a> TemplateContext<'a> {
    pub fn new(vars: &'a Vars, run: &'a str, seed: u64, now: &'a str, scope: &'a str) -> Self {
        TemplateContext {
            vars,
            run,
            seed,
            now,
            scope,
            counter: Cell::new(0),
        }
    }

    fn next_rng(&self) -> Rng {
        let n = self.counter.get();
        self.counter.set(n + 1);
        Rng::derive(self.seed, &format!("{}\u{1f}{}\u{1f}{}", self.run, self.scope, n))
    }

    fn resolve(&self, expr: &str) -> Result<Value, TemplateError> {
        let expr = expr.trim();
        if let Some(builtin) = expr.strip_prefix('$') {
            return match builtin {
                "run" => Ok(Value::String(self.run.to_string())),
                "seed" => Ok(Value::from(self.seed)),
                "now" => Ok(Value::String(self.now.to_string())),
                "uuid" => Ok(Value::String(self.next_rng().uuid())),
                "unique" => Ok(Value::String(self.next_rng().alnum(10))),
                other => match other.strip_prefix("env.") {
                    Some(name) => std::env::var(name)
                        .map(Value::String)
                        .map_err(|_| TemplateError::MissingEnv(name.to_string())),
                    None => Err(TemplateError::UnknownBuiltin(expr.to_string())),
                },
            };
        }
        let mut parts = expr.split('.');
        let root = parts.next().unwrap_or_default();
        let mut current = self.vars.get(root).ok_or_else(|| TemplateError::Undefined(root.to_string()))?;
        for part in parts {
            current = match current {
                Value::Object(map) => map.get(part),
                Value::Array(items) => part.parse::<usize>().ok().and_then(|i| items.get(i)),
                _ => None,
            }
            .ok_or_else(|| TemplateError::Undefined(expr.to_string()))?;
        }
        Ok(current.clone())
    }

    /// Renders a string. A string that is exactly one `{{expr}}` keeps the
    /// variable's JSON type; anything else is interpolated as text.
    pub fn render(&self, input: &str) -> Result<Value, TemplateError> {
        self.render_with(input, &|s| s.to_string())
    }

    /// Like [`render`], but always returns text and passes each substituted value through `encode`.
    pub fn render_text(&self, input: &str, encode: &dyn Fn(&str) -> String) -> Result<String, TemplateError> {
        match self.render_with(input, encode)? {
            Value::String(s) => Ok(s),
            other => Ok(encode(&other.to_string())),
        }
    }

    fn render_with(&self, input: &str, encode: &dyn Fn(&str) -> String) -> Result<Value, TemplateError> {
        if !input.contains("{{") {
            return Ok(Value::String(input.to_string()));
        }
        let trimmed = input.trim();
        if trimmed.starts_with("{{") && trimmed.ends_with("}}") && trimmed.matches("{{").count() == 1 {
            let value = self.resolve(&trimmed[2..trimmed.len() - 2])?;
            return Ok(match value {
                Value::String(s) => Value::String(encode(&s)),
                other => other,
            });
        }
        let mut out = String::with_capacity(input.len());
        let mut rest = input;
        while let Some(start) = rest.find("{{") {
            out.push_str(&rest[..start]);
            let after = &rest[start + 2..];
            let end = after.find("}}").ok_or_else(|| TemplateError::Unterminated(input.to_string()))?;
            match self.resolve(&after[..end])? {
                Value::String(s) => out.push_str(&encode(&s)),
                other => out.push_str(&encode(&other.to_string())),
            }
            rest = &after[end + 2..];
        }
        out.push_str(rest);
        Ok(Value::String(out))
    }

    /// Renders every string inside a JSON document (member names are left alone).
    pub fn render_json(&self, value: &Value) -> Result<Value, TemplateError> {
        Ok(match value {
            Value::String(s) => self.render(s)?,
            Value::Array(items) => Value::Array(items.iter().map(|v| self.render_json(v)).collect::<Result<_, _>>()?),
            Value::Object(map) => {
                let mut out = serde_json::Map::with_capacity(map.len());
                for (k, v) in map {
                    out.insert(k.clone(), self.render_json(v)?);
                }
                Value::Object(out)
            }
            other => other.clone(),
        })
    }
}

/// Root variable names referenced by `{{…}}` expressions (built-ins excluded).
pub fn references(input: &str, out: &mut Vec<String>) {
    let mut rest = input;
    while let Some(start) = rest.find("{{") {
        let after = &rest[start + 2..];
        let Some(end) = after.find("}}") else { return };
        let expr = after[..end].trim();
        if !expr.starts_with('$') {
            let root = expr.split('.').next().unwrap_or_default().to_string();
            if !root.is_empty() && !out.contains(&root) {
                out.push(root);
            }
        }
        rest = &after[end + 2..];
    }
}

pub fn references_json(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::String(s) => references(s, out),
        Value::Array(items) => items.iter().for_each(|v| references_json(v, out)),
        Value::Object(map) => map.values().for_each(|v| references_json(v, out)),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn vars() -> Vars {
        let mut v = Vars::new();
        v.insert("id".into(), json!(17));
        v.insert("name".into(), json!("Ada"));
        v.insert("customer".into(), json!({"id": "cus_1", "tags": ["a", "b"]}));
        v
    }

    #[test]
    fn whole_string_expressions_keep_their_type() {
        let v = vars();
        let ctx = TemplateContext::new(&v, "r1", 42, "2026-01-01T00:00:00Z", "s/1");
        assert_eq!(ctx.render("{{id}}").unwrap(), json!(17));
        assert_eq!(ctx.render("order-{{id}}-{{name}}").unwrap(), json!("order-17-Ada"));
        assert_eq!(ctx.render("{{ customer.id }}").unwrap(), json!("cus_1"));
        assert_eq!(ctx.render("{{customer.tags.1}}").unwrap(), json!("b"));
        assert_eq!(ctx.render("plain").unwrap(), json!("plain"));
    }

    #[test]
    fn json_documents_are_rendered_recursively() {
        let v = vars();
        let ctx = TemplateContext::new(&v, "r1", 42, "now", "s/1");
        let out = ctx
            .render_json(&json!({"customer_id": "{{customer.id}}", "items": [{"qty": "{{id}}"}]}))
            .unwrap();
        assert_eq!(out, json!({"customer_id": "cus_1", "items": [{"qty": 17}]}));
    }

    #[test]
    fn undefined_variables_are_errors() {
        let v = vars();
        let ctx = TemplateContext::new(&v, "r1", 42, "now", "s/1");
        assert_eq!(ctx.render("{{missing}}"), Err(TemplateError::Undefined("missing".into())));
        assert!(matches!(ctx.render("{{$nope}}"), Err(TemplateError::UnknownBuiltin(_))));
        assert!(matches!(ctx.render("{{oops"), Err(TemplateError::Unterminated(_))));
    }

    #[test]
    fn builtins_are_identical_for_both_environments() {
        let (a, b) = (vars(), Vars::new());
        let left = TemplateContext::new(&a, "r1", 42, "now", "scenario/step");
        let right = TemplateContext::new(&b, "r1", 42, "now", "scenario/step");
        assert_eq!(left.render("{{$uuid}}").unwrap(), right.render("{{$uuid}}").unwrap());
        assert_eq!(left.render("{{$unique}}").unwrap(), right.render("{{$unique}}").unwrap());
        // …but successive uses differ, and so do other runs.
        assert_ne!(
            left.render("{{$uuid}}").unwrap(),
            TemplateContext::new(&a, "r1", 42, "now", "scenario/step")
                .render("{{$uuid}}")
                .unwrap()
        );
        assert_ne!(
            TemplateContext::new(&a, "r2", 42, "now", "scenario/step")
                .render("{{$uuid}}")
                .unwrap(),
            TemplateContext::new(&a, "r1", 42, "now", "scenario/step")
                .render("{{$uuid}}")
                .unwrap()
        );
        assert_eq!(left.render("{{$run}}").unwrap(), json!("r1"));
    }

    #[test]
    fn collects_references() {
        let mut out = Vec::new();
        references("/orders/{{order_id}}?c={{customer.id}}&r={{$run}}", &mut out);
        assert_eq!(out, vec!["order_id".to_string(), "customer".to_string()]);
    }
}
