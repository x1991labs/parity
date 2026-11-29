//! `{{variable}}` substitution for requests.
//!
//! Each environment owns its own [`Vars`]; nothing here can read the other
//! side's context, which is what keeps generated IDs from leaking across.

use crate::rng::Rng;
use indexmap::IndexMap;
use serde_json::Value;
use std::cell::{Cell, RefCell};

pub type Vars = IndexMap<String, Value>;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum TemplateError {
    #[error("variable `{0}` is not defined in this environment's context")]
    Undefined(String),
    #[error("unterminated `{{{{` in `{0}`")]
    Unterminated(String),
    #[error("unknown built-in `{0}` (available: $run, $seed, $now, $uuid, $unique, $open, $env.NAME)")]
    UnknownBuiltin(String),
    /// A place a credential was left out of when a collection was imported, with nothing
    /// supplied for it.
    #[error("a credential stood here and was left out when the collection was imported; the request is not sent until both environments define `{0}` under `variables` in parity.yaml (for a value kept in the environment of the process: `{0}: ${{NAME}}`)")]
    LeftOut(String),
    #[error("environment variable `{0}` referenced by `$env` is not set")]
    MissingEnv(String),
    /// `$env` in text that a person did not write for Parity: an API description, a collection.
    #[error("`$env.{0}` is not read here: only parity.yaml, workflow files and request files may read the process environment, never a value that came from an API description or an imported collection")]
    EnvNotAllowed(String),
    /// The address would not stay where the environment's URL puts it.
    #[error("{0}")]
    Destination(String),
}

/// How the reference begins that an import writes where a credential stood in a collection:
/// `{{$left_out.NAME}}`. See [`left_out`].
const LEFT_OUT: &str = "left_out.";

/// What an import writes in a collection where a credential stood that it left out: a
/// reference that nothing has to define for the collection to load, that makes the one
/// request it is in impossible to send until both environments define `name`, and that says
/// so. (A collection cannot read the environment of the process, so `$env` is not it.)
pub fn left_out(name: &str) -> String {
    format!("{{{{${LEFT_OUT}{name}}}}}")
}

/// The name under which a variable context lists the variables that wait for a credential an
/// import left out, each with the name that has to be defined. It begins with `$`, so no
/// template can read it and no scenario can define it.
const WAITING: &str = "$waiting";

/// Marks the variable `name` as one whose own value is a place a credential was left out of
/// ([`left_out`]) for which nothing was supplied: `missing` is what has to be defined. A
/// request that uses the variable is then not sent, for that reason, where the text of the
/// reference would otherwise be sent in its place.
pub fn waits_for(vars: &mut Vars, name: &str, missing: &str) {
    let entry = vars
        .entry(WAITING.to_string())
        .or_insert_with(|| Value::Object(serde_json::Map::new()));
    if let Value::Object(waiting) = entry {
        waiting.insert(name.to_string(), Value::String(missing.to_string()));
    }
}

/// The name under which a variable context lists the variables whose values are withheld from
/// everything that is written. It begins with `$`, so no template can read it and no scenario
/// can define it.
const WITHHELD: &str = "$withheld";

/// Marks `name` as holding a value that must not be written anywhere: one an environment
/// returned at a redacted location, or one read from the process environment. The value is
/// still sent wherever the scenario uses it; what is recorded shows `[REDACTED]` in its place.
pub fn withhold(vars: &mut Vars, name: &str) {
    let entry = vars.entry(WITHHELD.to_string()).or_insert_with(|| Value::Array(Vec::new()));
    if let Value::Array(names) = entry {
        if !names.iter().any(|known| known.as_str() == Some(name)) {
            names.push(Value::String(name.to_string()));
        }
    }
}

/// Whether [`withhold`] was called for `name` in this context.
pub fn is_withheld(vars: &Vars, name: &str) -> bool {
    matches!(vars.get(WITHHELD), Some(Value::Array(names)) if names.iter().any(|known| known.as_str() == Some(name)))
}

/// Writes text that is data so that rendering gives it back unchanged: every `{{` becomes
/// `{{$open}}`. A value from an API description, a recording or an answer is data. It is never
/// a template, whatever it contains.
pub fn literal(text: &str) -> String {
    if text.contains("{{") {
        text.replace("{{", "{{$open}}")
    } else {
        text.to_string()
    }
}

/// What [`literal`] was given: for the places data goes without being rendered at all.
pub fn unliteral(text: &str) -> String {
    text.replace("{{$open}}", "{{")
}

/// [`literal`] for every string inside a JSON document (member names are never rendered).
pub fn literal_json(value: &Value) -> Value {
    match value {
        Value::String(s) => Value::String(literal(s)),
        Value::Array(items) => Value::Array(items.iter().map(literal_json).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(k, v)| (k.clone(), literal_json(v))).collect()),
        other => other.clone(),
    }
}

/// What a template renders to: what is sent, and what may be written about it. The two differ
/// only where a withheld variable or the process environment was substituted.
#[derive(Debug, Clone, PartialEq)]
pub struct Rendered<T> {
    pub sent: T,
    pub shown: T,
}

impl<T: Clone> Rendered<T> {
    fn same(value: T) -> Self {
        Rendered {
            shown: value.clone(),
            sent: value,
        }
    }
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
    /// Whether `$env.NAME` may be read. Only for text a person wrote for Parity.
    env_allowed: bool,
    /// Every value read from the process environment while rendering, and every value
    /// supplied where an import left a credential out.
    env_read: RefCell<Vec<String>>,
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
            env_allowed: true,
            env_read: RefCell::new(Vec::new()),
        }
    }

    /// For scenarios built from text nobody wrote for Parity (an API description, a
    /// collection): `$env` is refused there, so such text cannot ask for the environment of
    /// the process and have it sent to an API.
    pub fn without_process_environment(mut self) -> Self {
        self.env_allowed = false;
        self
    }

    /// The values read from the process environment since the context was made, and those
    /// supplied where an import left a credential out. They are secrets by where they are
    /// kept, whatever they are sent as.
    pub fn environment_values(&self) -> Vec<String> {
        self.env_read.borrow().clone()
    }

    fn next_rng(&self) -> Rng {
        let n = self.counter.get();
        self.counter.set(n + 1);
        Rng::derive(self.seed, &format!("{}\u{1f}{}\u{1f}{}", self.run, self.scope, n))
    }

    /// The value of one expression, and whether it is withheld from what is written.
    fn resolve(&self, expr: &str) -> Result<(Value, bool), TemplateError> {
        let expr = expr.trim();
        if let Some(builtin) = expr.strip_prefix('$') {
            let plain = |value: Value| Ok((value, false));
            return match builtin {
                "run" => plain(Value::String(self.run.to_string())),
                "seed" => plain(Value::from(self.seed)),
                "now" => plain(Value::String(self.now.to_string())),
                "uuid" => plain(Value::String(self.next_rng().uuid())),
                "unique" => plain(Value::String(self.next_rng().alnum(10))),
                // A literal `{{`: how data that contains one is written (see [`literal`]).
                "open" => plain(Value::String("{{".to_string())),
                other => match other.strip_prefix("env.") {
                    Some(name) if !self.env_allowed => Err(TemplateError::EnvNotAllowed(name.to_string())),
                    Some(name) => {
                        let value = std::env::var(name).map_err(|_| TemplateError::MissingEnv(name.to_string()))?;
                        self.env_read.borrow_mut().push(value.clone());
                        Ok((Value::String(value), true))
                    }
                    None => match other.strip_prefix(LEFT_OUT) {
                        // What an import wrote where a credential stood: the variable of that
                        // name when the configuration supplies one, and no request otherwise.
                        // It reads nothing a plain `{{name}}` could not read; it differs in
                        // that nothing has to define it for the file to load, and in that
                        // what it yields is withheld from everything written.
                        Some(name) => match self.vars.get(name.trim()) {
                            Some(Value::String(value)) if !value.is_empty() => {
                                self.env_read.borrow_mut().push(value.clone());
                                Ok((Value::String(value.clone()), true))
                            }
                            Some(Value::Number(value)) => {
                                self.env_read.borrow_mut().push(value.to_string());
                                Ok((Value::Number(value.clone()), true))
                            }
                            _ => Err(TemplateError::LeftOut(name.trim().to_string())),
                        },
                        None => Err(TemplateError::UnknownBuiltin(expr.to_string())),
                    },
                },
            };
        }
        let mut parts = expr.split('.');
        let root = parts.next().unwrap_or_default();
        // A variable whose own value waits for a credential that was left out (`waits_for`).
        if let Some(missing) = self.vars.get(WAITING).and_then(|waiting| waiting.get(root)).and_then(Value::as_str) {
            return Err(TemplateError::LeftOut(missing.to_string()));
        }
        let mut current = self.vars.get(root).ok_or_else(|| TemplateError::Undefined(root.to_string()))?;
        for part in parts {
            current = match current {
                Value::Object(map) => map.get(part),
                Value::Array(items) => part.parse::<usize>().ok().and_then(|i| items.get(i)),
                _ => None,
            }
            .ok_or_else(|| TemplateError::Undefined(expr.to_string()))?;
        }
        Ok((current.clone(), is_withheld(self.vars, root)))
    }

    /// Renders a string. A string that is exactly one `{{expr}}` keeps the
    /// variable's JSON type; anything else is interpolated as text.
    pub fn render(&self, input: &str) -> Result<Value, TemplateError> {
        Ok(self.render_with(input, &|s| s.to_string())?.sent)
    }

    /// Like [`TemplateContext::render`], but always returns text and passes each substituted value through `encode`.
    pub fn render_text(&self, input: &str, encode: &dyn Fn(&str) -> String) -> Result<String, TemplateError> {
        Ok(self.render_text_shown(input, encode)?.sent)
    }

    /// [`TemplateContext::render_text`], with the form that may be written.
    pub fn render_text_shown(&self, input: &str, encode: &dyn Fn(&str) -> String) -> Result<Rendered<String>, TemplateError> {
        let rendered = self.render_with(input, encode)?;
        let text = |value: Value| match value {
            Value::String(s) => s,
            other => encode(&other.to_string()),
        };
        Ok(Rendered {
            sent: text(rendered.sent),
            shown: text(rendered.shown),
        })
    }

    fn render_with(&self, input: &str, encode: &dyn Fn(&str) -> String) -> Result<Rendered<Value>, TemplateError> {
        if !input.contains("{{") {
            return Ok(Rendered::same(Value::String(input.to_string())));
        }
        let withheld = || Value::String(crate::redact::REDACTED.to_string());
        let trimmed = input.trim();
        // Exactly one expression and nothing else: the string is the variable.
        if trimmed.starts_with("{{") && trimmed.find("}}") == Some(trimmed.len() - 2) && trimmed.matches("{{").count() == 1 {
            let (value, hidden) = self.resolve(&trimmed[2..trimmed.len() - 2])?;
            let sent = match value {
                Value::String(s) => Value::String(encode(&s)),
                other => other,
            };
            return Ok(Rendered {
                shown: if hidden { withheld() } else { sent.clone() },
                sent,
            });
        }
        let mut sent = String::with_capacity(input.len());
        let mut shown = String::with_capacity(input.len());
        let mut rest = input;
        while let Some(start) = rest.find("{{") {
            sent.push_str(&rest[..start]);
            shown.push_str(&rest[..start]);
            let after = &rest[start + 2..];
            let end = after.find("}}").ok_or_else(|| TemplateError::Unterminated(input.to_string()))?;
            let (value, hidden) = self.resolve(&after[..end])?;
            let text = match value {
                Value::String(s) => encode(&s),
                other => encode(&other.to_string()),
            };
            shown.push_str(if hidden { crate::redact::REDACTED } else { &text });
            sent.push_str(&text);
            rest = &after[end + 2..];
        }
        sent.push_str(rest);
        shown.push_str(rest);
        Ok(Rendered {
            sent: Value::String(sent),
            shown: Value::String(shown),
        })
    }

    /// Renders every string inside a JSON document (member names are left alone).
    pub fn render_json(&self, value: &Value) -> Result<Value, TemplateError> {
        Ok(self.render_json_shown(value)?.sent)
    }

    /// [`TemplateContext::render_json`], with the form that may be written.
    pub fn render_json_shown(&self, value: &Value) -> Result<Rendered<Value>, TemplateError> {
        Ok(match value {
            Value::String(s) => self.render_with(s, &|s| s.to_string())?,
            Value::Array(items) => {
                let (mut sent, mut shown) = (Vec::with_capacity(items.len()), Vec::with_capacity(items.len()));
                for item in items {
                    let rendered = self.render_json_shown(item)?;
                    sent.push(rendered.sent);
                    shown.push(rendered.shown);
                }
                Rendered {
                    sent: Value::Array(sent),
                    shown: Value::Array(shown),
                }
            }
            Value::Object(map) => {
                let (mut sent, mut shown) = (serde_json::Map::with_capacity(map.len()), serde_json::Map::with_capacity(map.len()));
                for (k, v) in map {
                    let rendered = self.render_json_shown(v)?;
                    sent.insert(k.clone(), rendered.sent);
                    shown.insert(k.clone(), rendered.shown);
                }
                Rendered {
                    sent: Value::Object(sent),
                    shown: Value::Object(shown),
                }
            }
            other => Rendered::same(other.clone()),
        })
    }
}

/// Whether a request still goes where its environment's URL says, once its path is rendered.
///
/// A path is made of what the scenario wrote and of values: an example from a description, a
/// recorded address, an identifier an environment returned. A value of `..` (or `%2e%2e`:
/// clients resolve the encoded form too) would walk out of the path the environment's URL
/// names, and a value that reads as part of a host would change the host. Neither is sent.
/// `base` is the environment's URL without credentials, `path` the rendered path, `shown` the
/// form of it that may be written, `url` the two put together.
pub fn check_destination(base: &str, path: &str, shown: &str, url: &str) -> Result<(), TemplateError> {
    let address = path.split(['?', '#']).next().unwrap_or_default();
    let climbs = address
        .split(['/', '\\'])
        .any(|segment| percent_encoding::percent_decode_str(segment).decode_utf8_lossy() == "..");
    if climbs {
        return Err(TemplateError::Destination(format!(
            "the address `{shown}` has a `..` segment, which would lead out of the path the environment's URL names; the request was not sent"
        )));
    }
    let (Ok(base), Ok(full)) = (url::Url::parse(base), url::Url::parse(url)) else {
        // Not an address any client can use: sending it fails, and that is reported as such.
        return Ok(());
    };
    let same_host = base.scheme() == full.scheme()
        && base.host_str() == full.host_str()
        && base.port_or_known_default() == full.port_or_known_default();
    if !same_host || !full.username().is_empty() || full.password().is_some() {
        return Err(TemplateError::Destination(format!(
            "the address `{shown}` would be sent to a host other than the environment's; the request was not sent"
        )));
    }
    let under = base.path().trim_end_matches('/');
    if !under.is_empty() && full.path() != under && !full.path().starts_with(&format!("{under}/")) {
        return Err(TemplateError::Destination(format!(
            "the address `{shown}` would leave `{under}`, the path the environment's URL names; the request was not sent"
        )));
    }
    Ok(())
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

    /// What an import writes where it left a credential out of a collection. Nothing has to
    /// define it for the collection to load; rendering it fails, by name, until the variable
    /// is supplied; and what is supplied is sent and never shown. It reads no more than a
    /// plain variable does, so text that may not read the process environment may use it.
    #[test]
    fn a_place_a_credential_was_left_out_of_waits_for_its_variable() {
        let reference = left_out("x_session");
        assert_eq!(reference, "{{$left_out.x_session}}");
        let mut used = Vec::new();
        references(&format!("/keys/{reference}/rotate"), &mut used);
        assert!(used.is_empty(), "{used:?}");

        let mut v = vars();
        for context in [
            TemplateContext::new(&v, "r1", 42, "now", "s/1"),
            TemplateContext::new(&v, "r1", 42, "now", "s/1").without_process_environment(),
        ] {
            assert_eq!(context.render(&reference), Err(TemplateError::LeftOut("x_session".into())));
            let said = context.render(&reference).unwrap_err().to_string();
            assert!(
                said.contains("left out") && said.contains("`x_session`") && said.contains("both environments"),
                "{said}"
            );
        }
        // An empty value is not a credential.
        v.insert("x_session".into(), json!(""));
        let context = TemplateContext::new(&v, "r1", 42, "now", "s/1");
        assert_eq!(context.render(&reference), Err(TemplateError::LeftOut("x_session".into())));

        v.insert("x_session".into(), json!("SESSION-1a2b3c4d5e"));
        let context = TemplateContext::new(&v, "r1", 42, "now", "s/1").without_process_environment();
        let rendered = context
            .render_text_shown(&format!("/keys/{reference}/rotate"), &|s| s.to_string())
            .unwrap();
        assert_eq!(rendered.sent, "/keys/SESSION-1a2b3c4d5e/rotate");
        assert_eq!(rendered.shown, "/keys/[REDACTED]/rotate");
        let whole = context.render_json_shown(&json!({"key": reference})).unwrap();
        assert_eq!(whole.sent, json!({"key": "SESSION-1a2b3c4d5e"}));
        assert_eq!(whole.shown, json!({"key": "[REDACTED]"}));
        assert!(context.environment_values().contains(&"SESSION-1a2b3c4d5e".to_string()));

        // A variable whose own value is such a place: what uses the variable waits with it.
        let mut v = vars();
        waits_for(&mut v, "key", "x_session");
        let context = TemplateContext::new(&v, "r1", 42, "now", "s/1");
        assert_eq!(
            context.render("/keys/{{key}}/rotate"),
            Err(TemplateError::LeftOut("x_session".into()))
        );
        assert_eq!(context.render("{{name}}").unwrap(), json!("Ada"));
        assert!(matches!(context.render("{{$waiting}}"), Err(TemplateError::UnknownBuiltin(_))));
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

    /// Data is written so that rendering gives it back: whatever reads as a template in it
    /// is text. A whole value, part of one, nested, and beside a real template.
    #[test]
    fn what_is_data_renders_to_itself() {
        let v = vars();
        let ctx = TemplateContext::new(&v, "r1", 42, "now", "s/1").without_process_environment();
        for data in [
            "{{$env.HOME}}",
            "{{id}}",
            "hello {{name}} and {{$env.PATH}}",
            "{{",
            "{{{{",
            "}} {{ }}",
            "{{$open}}",
            "a {{$uuid}} b",
            "{{unterminated",
            "plain",
        ] {
            assert_eq!(ctx.render(&literal(data)).unwrap(), json!(data), "{data}");
            assert_eq!(unliteral(&literal(data)), data);
            let mut names = Vec::new();
            references(&literal(data), &mut names);
            assert!(names.is_empty(), "{data}: {names:?}");
        }
        // Beside a template the engine wrote, the template is still one.
        assert_eq!(
            ctx.render(&format!("{} is {{{{id}}}}", literal("{{id}}"))).unwrap(),
            json!("{{id}} is 17")
        );
        assert_eq!(
            ctx.render_json(&literal_json(&json!({"a": ["{{id}}", 3], "{{id}}": "x{{name}}"})))
                .unwrap(),
            json!({"a": ["{{id}}", 3], "{{id}}": "x{{name}}"})
        );
    }

    /// `$env` reads the process environment only where a person wrote the template for
    /// Parity; elsewhere it is an error, never a value. What it read is reported, and is shown
    /// as withheld.
    #[test]
    fn the_process_environment_is_read_only_where_it_is_allowed() {
        std::env::set_var("PARITY_TEMPLATE_TEST_VALUE", "from-the-environment");
        let v = vars();
        let trusted = TemplateContext::new(&v, "r1", 42, "now", "s/1");
        let rendered = trusted
            .render_text_shown("key={{$env.PARITY_TEMPLATE_TEST_VALUE}}&id={{id}}", &|s| s.to_string())
            .unwrap();
        assert_eq!(rendered.sent, "key=from-the-environment&id=17");
        assert_eq!(rendered.shown, "key=[REDACTED]&id=17");
        assert_eq!(trusted.environment_values(), ["from-the-environment".to_string()]);

        let data = TemplateContext::new(&v, "r1", 42, "now", "s/1").without_process_environment();
        assert_eq!(
            data.render("{{$env.PARITY_TEMPLATE_TEST_VALUE}}"),
            Err(TemplateError::EnvNotAllowed("PARITY_TEMPLATE_TEST_VALUE".into()))
        );
        assert!(data.environment_values().is_empty());
        // The other built-ins are the engine's own and stay available.
        assert_eq!(data.render("{{$run}}").unwrap(), json!("r1"));
    }

    /// A variable that is withheld is sent as it is and shown as `[REDACTED]`, wherever it is
    /// substituted: alone (whatever its type), inside text, encoded, inside a document. No
    /// other variable is affected, and the marker cannot be read by a template.
    #[test]
    fn a_withheld_variable_is_sent_and_not_shown() {
        let mut v = vars();
        v.insert("token".into(), json!("tok/1 2"));
        v.insert("pin".into(), json!(1234));
        withhold(&mut v, "token");
        withhold(&mut v, "pin");
        withhold(&mut v, "pin");
        assert!(is_withheld(&v, "token") && is_withheld(&v, "pin") && !is_withheld(&v, "id"));
        let ctx = TemplateContext::new(&v, "r1", 42, "now", "s/1");
        let encode = |s: &str| s.replace('/', "%2F").replace(' ', "%20");
        let path = ctx.render_text_shown("/reset/{{token}}/of/{{id}}", &encode).unwrap();
        assert_eq!(path.sent, "/reset/tok%2F1%202/of/17");
        assert_eq!(path.shown, "/reset/[REDACTED]/of/17");
        let whole = ctx
            .render_json_shown(&json!({"pin": "{{pin}}", "note": "pin {{pin}} for {{name}}", "n": ["{{token}}", "{{id}}"]}))
            .unwrap();
        assert_eq!(whole.sent, json!({"pin": 1234, "note": "pin 1234 for Ada", "n": ["tok/1 2", 17]}));
        assert_eq!(
            whole.shown,
            json!({"pin": "[REDACTED]", "note": "pin [REDACTED] for Ada", "n": ["[REDACTED]", 17]})
        );
        assert!(matches!(ctx.render("{{$withheld}}"), Err(TemplateError::UnknownBuiltin(_))));
        // The plain renderers give what is sent, as before.
        assert_eq!(ctx.render("{{token}}").unwrap(), json!("tok/1 2"));
    }

    /// A string that begins and ends with braces is one expression only if it is one.
    #[test]
    fn two_expressions_are_not_one() {
        let v = vars();
        let ctx = TemplateContext::new(&v, "r1", 42, "now", "s/1");
        assert_eq!(ctx.render("{{id}}").unwrap(), json!(17));
        assert_eq!(ctx.render("{{id}} and }}").unwrap(), json!("17 and }}"));
        assert_eq!(ctx.render("{{$open}}id}}").unwrap(), json!("{{id}}"));
    }

    /// An address stays where the environment's URL puts it.
    #[test]
    fn an_address_cannot_leave_its_environment() {
        let check = |base: &str, path: &str| check_destination(base, path, path, &format!("{base}{path}"));
        for path in [
            "/users/1",
            "/users/a.b/..c/d..",
            "/users/.../x",
            "/a/./b",
            "/x?next=../../y",
            "/x#../..",
        ] {
            assert_eq!(check("http://api.test/v1", path), Ok(()), "{path}");
        }
        for path in [
            "/users/../admin",
            "/users/%2e%2e/admin",
            "/users/%2E./admin",
            "/users/.%2e",
            "/..",
            "/a\\..\\b",
            "/users/..?x=1",
        ] {
            let error = check("http://api.test/v1", path).expect_err(path);
            assert!(
                error.to_string().contains("`..` segment") && error.to_string().contains("was not sent"),
                "{error}"
            );
        }
        // What would read as part of the host, or as credentials, changes where it is sent.
        for path in ["@evil.test/x", ".evil.test/x", ":x@evil.test/"] {
            let error = check("http://api.test", path).expect_err(path);
            assert!(
                error.to_string().contains("another") || error.to_string().contains("other than"),
                "{error}"
            );
        }
        // What is written about a refusal is the form that may be written.
        let error = check_destination("http://api.test", "/a/../SECRET", "/a/../[REDACTED]", "http://api.test/a/../SECRET").unwrap_err();
        assert!(!error.to_string().contains("SECRET") && error.to_string().contains("[REDACTED]"));
    }

    #[test]
    fn collects_references() {
        let mut out = Vec::new();
        references("/orders/{{order_id}}?c={{customer.id}}&r={{$run}}", &mut out);
        assert_eq!(out, vec!["order_id".to_string(), "customer".to_string()]);
    }
}
