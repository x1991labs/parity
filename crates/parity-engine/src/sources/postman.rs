//! Postman Collection v2.x import.
//!
//! Every request in the collection becomes a single-request scenario. Folder
//! structure is kept in the scenario id and tags. Scripts, auth helpers and
//! per-request tests are not executed; authentication comes from each
//! environment's configuration instead, so the credentials stored in the
//! collection (an `Authorization` header, an API key in a header or in the
//! query string) are dropped, and the import says which. What is kept is the fact: a request
//! that carried a credential (an `auth` block of its own, its folder's or the collection's, a
//! credential header, a key in its query) is marked as needing credentials, without the value.
//! A collection's `{{variables}}` are its own; it cannot read the environment of the process.

use crate::config::ConfigError;
use crate::scenario::{slug, Body, RequestSpec, Scenario, Source, SourceKind, Step};
use indexmap::IndexMap;
use serde_json::Value;

/// Headers the client sets itself.
const DROPPED_HEADERS: [&str; 2] = ["host", "content-length"];

/// The credentials taken out of a collection, each with a name for it: what the rest of the
/// collection is then searched for.
#[derive(Default)]
struct Taken {
    /// A value, and what it was called where it was found (`X-Api-Key`, `bearer token`).
    found: Vec<(String, String)>,
    /// The collection's own variables: a name given to a credential is none of them.
    variables: Vec<String>,
}

impl Taken {
    fn take(&mut self, value: &str, called: &str) {
        if !value.is_empty() && !value.starts_with("{{") && !self.found.iter().any(|(known, _)| known == value) {
            self.found.push((value.to_string(), called.to_string()));
        }
    }

    /// What is searched for in the rest of the collection: the values made the way a token is
    /// ([`crate::redact::token_like`]), each with a name of its own. A password that is a
    /// word, the name of a header and the user of a Basic helper are not: they are in a
    /// collection for other reasons, and are left out only where they were found.
    fn elsewhere(&self) -> Vec<(String, String)> {
        let mut names: Vec<String> = Vec::new();
        let mut out = Vec::new();
        for (value, called) in self.found.iter().filter(|(value, _)| crate::redact::token_like(value)) {
            let base = variable_name(called);
            let mut name = base.clone();
            let mut count = 1;
            while names.contains(&name) || self.variables.contains(&name) {
                count += 1;
                name = format!("{base}_{count}");
            }
            names.push(name.clone());
            out.push((value.clone(), name));
        }
        out
    }
}

/// A name a variable can have, from what a credential was called: `X-Api-Key` is `x_api_key`.
fn variable_name(called: &str) -> String {
    let mut name = String::new();
    for c in called.chars() {
        if c.is_ascii_alphanumeric() {
            name.push(c.to_ascii_lowercase());
        } else if !name.is_empty() && !name.ends_with('_') {
            name.push('_');
        }
    }
    let name = name.trim_end_matches('_');
    if name.is_empty() {
        "credential".to_string()
    } else {
        name.to_string()
    }
}

/// Members of a collection that say what something is called or what kind of thing it is.
/// They are not searched for credentials: a header is still called `X-Api-Key`, and a form
/// field `password`, whatever was taken out of their values.
const NAMING: [&str; 10] = [
    "key",
    "type",
    "mode",
    "method",
    "protocol",
    "listen",
    "language",
    "schema",
    "id",
    "_postman_id",
];

/// Members that hold text about a request and are never sent: what stands for a credential
/// there is written as words, not as a reference.
const ABOUT: [&str; 2] = ["name", "description"];

/// What a collection must not keep when it is copied into a project: the values of its `auth`
/// helpers, of headers, query parameters and members of a body that are credentials by their
/// name, and of variables named as secrets; saved responses and scripts, which Parity never
/// reads and which hold whatever was on the screen when they were saved. And then every other
/// place of the collection that holds one of the credentials that were taken out, or a value
/// that is a credential by its shape: a description, another request's address, a body.
///
/// There a reference is written, `{{$left_out.NAME}}`, one name for each credential. The
/// collection still loads, every other request is sent as before, and the request that holds
/// the reference is not sent until both environments define `NAME`: it is reported as
/// inconclusive, with that as the reason. What is searched for is narrow on purpose, see
/// [`Taken::elsewhere`]: replacing a word wherever it stands would turn requests that hold no
/// credential into requests that cannot be sent.
///
/// Returns the copy and what was left out.
pub fn without_credentials(root: &Value) -> (Value, Vec<String>) {
    fn note(left_out: &mut Vec<String>, what: String) {
        if !left_out.contains(&what) {
            left_out.push(what);
        }
    }
    /// Empties a value in place. `called`: what it is called, when it is a credential that
    /// the rest of the collection is searched for.
    fn blank(value: &mut Value, called: Option<&str>, taken: &mut Taken) {
        match value {
            Value::String(text) => {
                if let Some(called) = called {
                    taken.take(text, called);
                }
                text.clear();
            }
            Value::Number(_) => *value = Value::String(String::new()),
            Value::Array(items) => items.iter_mut().for_each(|item| blank(item, called, taken)),
            Value::Object(map) => map.values_mut().for_each(|item| blank(item, called, taken)),
            _ => {}
        }
    }
    /// The settings of an `auth` helper: none is kept, since Parity runs no helper. The ones
    /// that are the helper's secrets are credentials of the collection: a setting named as
    /// one (`password`, `token`, `clientSecret`), and the `value` of an API key. The user of
    /// a Basic helper, the name of the header a key travels in and the word `header` are not.
    fn settings(value: &mut Value, kind: &str, taken: &mut Taken) {
        let secret = |name: &str| crate::redact::credential_member(name) || (kind == "apikey" && name == "value");
        match value {
            // Collection v2.1: a list of `{ key, value, type }`. `key` and `type` say which
            // setting it is; `value` holds it.
            Value::Array(entries) => {
                for entry in entries {
                    let name = entry.get("key").and_then(Value::as_str).map(str::to_string);
                    let Value::Object(members) = entry else {
                        blank(entry, None, taken);
                        continue;
                    };
                    for (member, item) in members.iter_mut().filter(|(member, _)| *member != "key" && *member != "type") {
                        let called = name
                            .as_deref()
                            .filter(|name| member == "value" && secret(name))
                            .map(|name| format!("{kind} {name}"));
                        blank(item, called.as_deref(), taken);
                    }
                }
            }
            // Collection v2.0: `{ name: value }`.
            Value::Object(map) => {
                for (name, setting) in map.iter_mut() {
                    let called = secret(name).then(|| format!("{kind} {name}"));
                    blank(setting, called.as_deref(), taken);
                }
            }
            other => blank(other, None, taken),
        }
    }
    fn named(entries: &mut Value, credential: &dyn Fn(&str) -> bool, kind: &str, left_out: &mut Vec<String>, taken: &mut Taken) {
        for entry in entries.as_array_mut().into_iter().flatten() {
            let Some(key) = entry.get("key").and_then(Value::as_str).map(str::to_string) else {
                continue;
            };
            let shaped = entry
                .get("value")
                .and_then(Value::as_str)
                .is_some_and(crate::redact::looks_like_a_credential);
            if credential(&key) || shaped {
                if let Some(value) = entry.get_mut("value") {
                    if value.as_str().is_some_and(|text| !text.is_empty() && !text.starts_with("{{")) {
                        taken.take(value.as_str().unwrap_or_default(), &key);
                        *value = Value::String(String::new());
                        note(left_out, format!("{kind} `{key}`"));
                    }
                }
            }
        }
    }
    /// The members of a JSON body that are credentials by their name, blanked.
    fn members(value: &mut Value, left_out: &mut Vec<String>, taken: &mut Taken) -> bool {
        let mut changed = false;
        match value {
            Value::Object(map) => {
                for (name, item) in map.iter_mut() {
                    if crate::redact::credential_member(name) && !item.is_null() && !item.is_boolean() {
                        let templated = item.as_str().is_some_and(|text| text.starts_with("{{"));
                        if !templated {
                            blank(item, Some(name), taken);
                            note(left_out, format!("body member `{name}`"));
                            changed = true;
                        }
                    } else {
                        changed |= members(item, left_out, taken);
                    }
                }
            }
            Value::Array(items) => {
                for item in items {
                    changed |= members(item, left_out, taken);
                }
            }
            _ => {}
        }
        changed
    }
    /// A body written as JSON in a string (`raw`, the variables of a GraphQL request).
    fn json_text(text: &mut String, left_out: &mut Vec<String>, taken: &mut Taken) {
        if let Ok(mut parsed) = serde_json::from_str::<Value>(text) {
            if members(&mut parsed, left_out, taken) {
                *text = parsed.to_string();
            }
        }
    }
    fn walk(value: &mut Value, left_out: &mut Vec<String>, taken: &mut Taken) {
        let Value::Object(map) = value else {
            if let Value::Array(items) = value {
                items.iter_mut().for_each(|item| walk(item, left_out, taken));
            }
            return;
        };
        for dropped in ["response", "event"] {
            if map
                .shift_remove(dropped)
                .is_some_and(|v| v.as_array().is_some_and(|a| !a.is_empty()))
            {
                note(
                    left_out,
                    if dropped == "response" { "saved responses" } else { "scripts" }.to_string(),
                );
            }
        }
        if let Some(auth) = map.get_mut("auth") {
            if let Some(kind) = auth.get("type").and_then(Value::as_str).map(str::to_string) {
                if let Some(helper) = auth.get_mut(kind.as_str()) {
                    settings(helper, &kind, taken);
                    note(left_out, format!("`auth` ({kind})"));
                }
            }
        }
        if let Some(headers) = map.get_mut("header") {
            // What a header holds besides its whole value: the token after a scheme word, and
            // of a cookie header each cookie, under the cookie's own name.
            for entry in headers.as_array().into_iter().flatten() {
                if let (Some(key), Some(value)) = (entry.get("key").and_then(Value::as_str), entry.get("value").and_then(Value::as_str)) {
                    if crate::redact::credential_header(key) && !value.starts_with("{{") {
                        for (called, part) in crate::redact::header_credentials(key, value) {
                            taken.take(&part, &called);
                        }
                    }
                }
            }
            named(headers, &crate::redact::credential_header, "header", left_out, taken);
        }
        if let Some(variables) = map.get_mut("variable") {
            for entry in variables.as_array().into_iter().flatten() {
                if let Some(key) = entry.get("key").and_then(Value::as_str) {
                    taken.variables.push(key.to_string());
                }
            }
            named(variables, &crate::redact::credential_member, "variable", left_out, taken);
        }
        // A body, in each of the forms a collection writes one.
        if let Some(body) = map.get_mut("body").and_then(Value::as_object_mut) {
            let credential = |name: &str| crate::redact::credential_member(name) || crate::redact::credential_query(name);
            for form in ["urlencoded", "formdata"] {
                if let Some(entries) = body.get_mut(form) {
                    named(entries, &credential, "body member", left_out, taken);
                }
            }
            if let Some(Value::String(raw)) = body.get_mut("raw") {
                json_text(raw, left_out, taken);
            }
            if let Some(Value::String(variables)) = body.get_mut("graphql").and_then(|graphql| graphql.get_mut("variables")) {
                json_text(variables, left_out, taken);
            }
        }
        if let Some(url) = map.get_mut("url") {
            let mut removed: Vec<String> = Vec::new();
            if let Some(query) = url.get_mut("query") {
                let before = left_out.len();
                named(query, &crate::redact::credential_query, "query parameter", left_out, taken);
                removed.extend(left_out[before..].iter().cloned());
                // The same pairs are written out again in `raw`.
                for entry in query.as_array().into_iter().flatten() {
                    if let (Some(key), Some("")) = (entry.get("key").and_then(Value::as_str), entry.get("value").and_then(Value::as_str)) {
                        if crate::redact::credential_query(key) {
                            removed.push(key.to_string());
                        }
                    }
                }
            }
            let raw = match url {
                Value::String(raw) => Some(raw),
                Value::Object(parts) => match parts.get_mut("raw") {
                    Some(Value::String(raw)) => Some(raw),
                    _ => None,
                },
                _ => None,
            };
            if let Some(raw) = raw {
                if let Ok(parsed) = url::Url::parse(raw) {
                    if let Some(password) = parsed.password() {
                        taken.take(&percent_encoding::percent_decode_str(password).decode_utf8_lossy(), "url password");
                    }
                }
                // A key in the query of an address written as one string.
                if let Some((_, query)) = raw.split_once('?') {
                    let query = query.split('#').next().unwrap_or_default();
                    for (name, value) in url::form_urlencoded::parse(query.as_bytes()) {
                        if crate::redact::credential_query(&name) {
                            taken.take(&value, &name);
                        }
                    }
                }
                let (address, credentials) = raw_without_credentials(raw);
                if credentials {
                    note(left_out, "credentials in a request's address".to_string());
                }
                *raw = address;
            }
        }
        for item in map.values_mut() {
            walk(item, left_out, taken);
        }
    }
    /// Every string of the copy that is a value or text, without the credentials that were
    /// taken out and without anything that is a credential by its shape. `about`: inside text
    /// about a request, which is never sent.
    fn everywhere(value: &mut Value, about: bool, scrub: &dyn Fn(&str, bool) -> Option<String>, found: &mut bool) {
        match value {
            Value::String(text) => {
                if let Some(next) = scrub(text, about) {
                    *text = next;
                    *found = true;
                }
            }
            Value::Array(items) => items.iter_mut().for_each(|item| everywhere(item, about, scrub, found)),
            Value::Object(map) => {
                for (member, item) in map.iter_mut() {
                    if !NAMING.contains(&member.as_str()) {
                        everywhere(item, about || ABOUT.contains(&member.as_str()), scrub, found);
                    }
                }
            }
            _ => {}
        }
    }
    let mut copy = root.clone();
    let mut left_out = Vec::new();
    let mut taken = Taken::default();
    walk(&mut copy, &mut left_out, &mut taken);
    let elsewhere = taken.elsewhere();
    let in_words = |name: &str| format!("{{left out: {name}}}");
    let sent = crate::redact::Replacements::new(
        elsewhere
            .iter()
            .map(|(value, name)| (value.clone(), crate::template::left_out(name))),
    );
    let said = crate::redact::Replacements::new(elsewhere.iter().map(|(value, name)| (value.clone(), in_words(name))));
    let scrub = |text: &str, about: bool| -> Option<String> {
        let values = if about { &said } else { &sent };
        let mut out = (!values.is_empty()).then(|| values.apply(text)).flatten();
        let shaped = if about {
            in_words(SHAPED)
        } else {
            crate::template::left_out(SHAPED)
        };
        if let Some(next) = crate::redact::without_credential_shapes(out.as_deref().unwrap_or(text), &shaped) {
            out = Some(next);
        }
        out
    };
    let mut found = false;
    everywhere(&mut copy, false, &scrub, &mut found);
    if found {
        note(
            &mut left_out,
            "the same values where the collection repeats them (written `{{$left_out.…}}`: a request that holds one is not sent until both environments define that variable under `variables`)"
                .to_string(),
        );
    }
    (copy, left_out)
}

/// What stands for a value that is a credential by its shape, wherever it was found.
const SHAPED: &str = "credential";

/// A URL as a collection writes it, without the user and password before its host and
/// without the values of query parameters that are credentials by their name.
fn raw_without_credentials(raw: &str) -> (String, bool) {
    let mut found = false;
    let (address, query) = match raw.split_once('?') {
        Some((address, query)) => (address, Some(query)),
        None => (raw, None),
    };
    let mut out = crate::redact::without_url_credentials(address);
    found |= out != address;
    if let Some(query) = query {
        let pairs: Vec<String> = query
            .split('&')
            .map(|pair| match pair.split_once('=') {
                Some((name, value)) if !value.is_empty() && !value.starts_with("{{") && crate::redact::credential_query(name) => {
                    found = true;
                    format!("{name}=")
                }
                _ => pair.to_string(),
            })
            .collect();
        out.push('?');
        out.push_str(&pairs.join("&"));
    }
    (out, found)
}

pub fn import(root: &Value, label: &str) -> Result<(Vec<Scenario>, Vec<String>), ConfigError> {
    let schema = root.pointer("/info/schema").and_then(Value::as_str).unwrap_or_default();
    if !schema.contains("/collection/v2") || root.get("item").and_then(Value::as_array).is_none() {
        return Err(ConfigError::new(format!("{label} is not a Postman Collection v2.0/v2.1 export"))
            .hint("in Postman choose Export → Collection v2.1"));
    }
    let mut variables = IndexMap::new();
    for var in root.get("variable").and_then(Value::as_array).into_iter().flatten() {
        if let (Some(key), Some(value)) = (var.get("key").and_then(Value::as_str), var.get("value")) {
            variables.insert(
                key.to_string(),
                match value {
                    Value::String(text) => Value::String(translate(text)),
                    other => other.clone(),
                },
            );
        }
    }
    let mut out = Vec::new();
    let mut warnings = Vec::new();
    let mut folders = Vec::new();
    walk(
        root.get("item").and_then(Value::as_array).map(|v| v.as_slice()).unwrap_or(&[]),
        &mut folders,
        sends_credentials(root.get("auth")).unwrap_or(false),
        label,
        &variables,
        &mut out,
        &mut warnings,
    );
    // Ids must be unique even when a collection reuses request names.
    let mut seen: IndexMap<String, usize> = IndexMap::new();
    for scenario in &mut out {
        let count = seen.entry(scenario.id.clone()).or_insert(0);
        *count += 1;
        if *count > 1 {
            scenario.id = format!("{}-{}", scenario.id, count);
        }
    }
    Ok((out, warnings))
}

/// What an `auth` member says: `Some(true)` for a scheme that sends a credential,
/// `Some(false)` for `noauth`, `None` when there is none and the enclosing folder's or the
/// collection's applies.
fn sends_credentials(auth: Option<&Value>) -> Option<bool> {
    let kind = auth?.get("type").and_then(Value::as_str)?;
    Some(!kind.eq_ignore_ascii_case("noauth"))
}

fn walk(
    items: &[Value],
    folders: &mut Vec<String>,
    // Whether the enclosing folder, or the collection, sends a credential with its requests.
    inherited: bool,
    label: &str,
    variables: &IndexMap<String, Value>,
    out: &mut Vec<Scenario>,
    warnings: &mut Vec<String>,
) {
    for item in items {
        let name = item.get("name").and_then(Value::as_str).unwrap_or("Untitled").to_string();
        if let Some(children) = item.get("item").and_then(Value::as_array) {
            folders.push(name);
            let inherited = sends_credentials(item.get("auth")).unwrap_or(inherited);
            walk(children, folders, inherited, label, variables, out, warnings);
            folders.pop();
            continue;
        }
        let Some(request) = item.get("request") else { continue };
        let mut dropped = Vec::new();
        match convert(&name, request, folders, inherited, label, variables, &mut dropped) {
            Ok(scenario) => out.push(scenario),
            Err(reason) => warnings.push(format!("{label}: skipped request `{name}` — {reason}")),
        }
        if !dropped.is_empty() {
            // One sentence for the collection, however many requests carry the same credential.
            let text = format!(
                "{label}: credentials stored in the collection are not sent ({}); set `auth` for each environment, or `query` for a key that travels in the address",
                dropped.join(", ")
            );
            match warnings
                .iter_mut()
                .find(|w| w.starts_with(&format!("{label}: credentials stored in the collection")))
            {
                Some(existing) => {
                    let mut all: Vec<String> = existing
                        .split_once('(')
                        .and_then(|(_, rest)| rest.split_once(')'))
                        .map(|(list, _)| list.split(", ").map(str::to_string).collect())
                        .unwrap_or_default();
                    for name in dropped {
                        if !all.contains(&name) {
                            all.push(name);
                        }
                    }
                    *existing = format!(
                        "{label}: credentials stored in the collection are not sent ({}); set `auth` for each environment, or `query` for a key that travels in the address",
                        all.join(", ")
                    );
                }
                None => warnings.push(text),
            }
        }
    }
}

/// Postman dynamic variables with a direct equivalent. `$env` is not one of Postman's: a
/// collection that writes it is asking for the environment of the process that runs it, and
/// gets the text it wrote instead.
fn translate(text: &str) -> String {
    text.replace("{{$guid}}", "{{$uuid}}")
        .replace("{{$randomUUID}}", "{{$uuid}}")
        .replace("{{$isoTimestamp}}", "{{$now}}")
        .replace("{{$env.", "{{$open}}$env.")
        .replace("{{ $env.", "{{$open}} $env.")
}

fn convert(
    name: &str,
    request: &Value,
    folders: &[String],
    inherited: bool,
    label: &str,
    variables: &IndexMap<String, Value>,
    dropped: &mut Vec<String>,
) -> Result<Scenario, String> {
    // A request may be just a URL string (implicit GET).
    let (method, url) = match request {
        Value::String(url) => ("GET".to_string(), Value::String(url.clone())),
        other => (
            other.get("method").and_then(Value::as_str).unwrap_or("GET").to_ascii_uppercase(),
            other.get("url").cloned().unwrap_or(Value::Null),
        ),
    };
    if !matches!(method.as_str(), "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS") {
        return Err(format!("unsupported method {method}"));
    }
    let (path, query) = split_url(&url)?;

    // The request carried a credential: by its own `auth`, or the one it inherits; by a
    // header that is one; by a key in its query. The mark is kept, never the value.
    let mut credentialed = sends_credentials(request.get("auth")).unwrap_or(inherited);
    // A key in the query string was recorded against one environment: it is not sent to both.
    // The mark is taken here, where the key is still in the request: what is a key is one
    // question, asked once, for the mark and for what is dropped.
    let query: Vec<(String, Value)> = query
        .into_iter()
        .filter(|(name, value)| {
            let credential = crate::redact::credential_query(name) || value.as_str().is_some_and(crate::redact::looks_like_a_credential);
            if credential {
                credentialed = true;
                if !dropped.contains(&format!("query {name}")) {
                    dropped.push(format!("query {name}"));
                }
            }
            !credential
        })
        .collect();

    let mut headers = Vec::new();
    for header in request.get("header").and_then(Value::as_array).into_iter().flatten() {
        if header.get("disabled").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        if let (Some(key), Some(value)) = (
            header.get("key").and_then(Value::as_str),
            header.get("value").and_then(Value::as_str),
        ) {
            let lower = key.to_ascii_lowercase();
            credentialed |= crate::sources::import::is_credential(key);
            if crate::redact::credential_header(key) || crate::redact::looks_like_a_credential(value) {
                credentialed = true;
                if !dropped.contains(&lower) {
                    dropped.push(lower);
                }
            } else if !DROPPED_HEADERS.contains(&lower.as_str()) {
                headers.push((key.to_string(), translate(value)));
            }
        }
    }

    let body = match request.get("body") {
        Some(body) if body.get("mode").and_then(Value::as_str) == Some("raw") => {
            let raw = translate(body.get("raw").and_then(Value::as_str).unwrap_or_default());
            if raw.trim().is_empty() {
                Body::None
            } else {
                match serde_json::from_str::<Value>(&raw) {
                    Ok(json) => Body::Json(json),
                    Err(_) => Body::Text(raw),
                }
            }
        }
        Some(body) if body.get("mode").is_some() && body.get("mode").and_then(Value::as_str) != Some("none") => {
            return Err(format!(
                "body mode `{}` is not supported (only raw bodies are imported)",
                body.get("mode").and_then(Value::as_str).unwrap_or("?")
            ));
        }
        _ => Body::None,
    };

    let mut id_parts: Vec<String> = folders.iter().map(|f| slug(f)).collect();
    id_parts.push(slug(name));
    let operation = format!("{method} {path}");
    Ok(Scenario {
        id: format!("postman:{}", id_parts.join("/")),
        name: name.to_string(),
        description: request.get("description").and_then(Value::as_str).map(|s| s.to_string()),
        source: Source {
            kind: SourceKind::Postman,
            file: Some(label.to_string()),
            operation: Some(operation.clone()),
            variation: None,
        },
        tags: folders.to_vec(),
        variables: variables.clone(),
        setup: Vec::new(),
        steps: vec![Step {
            id: "request".to_string(),
            name: operation,
            request: RequestSpec {
                method,
                path,
                query,
                headers,
                body,
            },
            extract: IndexMap::new(),
            compare: true,
            comparison: None,
            expect_status: None,
            assertions: Vec::new(),
            promise: crate::answer::Promise::default(),
        }],
        teardown: Vec::new(),
        comparison: None,
        serial: false,
        expects: crate::scenario::Expectation::Success,
        bindings: Vec::new(),
        secured: credentialed,
    })
}

/// Reduces a Postman URL to a path (relative to the environment URL) and query parameters.
fn split_url(url: &Value) -> Result<(String, Vec<(String, Value)>), String> {
    let raw = match url {
        Value::String(s) => s.clone(),
        Value::Object(_) => url.get("raw").and_then(Value::as_str).unwrap_or_default().to_string(),
        _ => return Err("request has no URL".to_string()),
    };
    let mut query = Vec::new();
    let path = if let Some(parts) = url.get("path").and_then(Value::as_array) {
        let path_vars: IndexMap<&str, &str> = url
            .get("variable")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|v| Some((v.get("key")?.as_str()?, v.get("value")?.as_str()?)))
            .collect();
        let segments: Vec<String> = parts
            .iter()
            .filter_map(Value::as_str)
            .map(|segment| match segment.strip_prefix(':').and_then(|key| path_vars.get(key)) {
                Some(value) => value.to_string(),
                None => segment.to_string(),
            })
            .collect();
        for q in url.get("query").and_then(Value::as_array).into_iter().flatten() {
            if q.get("disabled").and_then(Value::as_bool) == Some(true) {
                continue;
            }
            if let Some(key) = q.get("key").and_then(Value::as_str) {
                query.push((
                    key.to_string(),
                    Value::String(translate(q.get("value").and_then(Value::as_str).unwrap_or_default())),
                ));
            }
        }
        format!("/{}", segments.join("/"))
    } else {
        // Raw only: strip `scheme://host` or a leading `{{baseUrl}}`-style variable.
        let without_host = if let Some(idx) = raw.find("://") {
            let rest = &raw[idx + 3..];
            rest.find('/').map(|i| rest[i..].to_string()).unwrap_or_else(|| "/".to_string())
        } else if raw.starts_with("{{") {
            match raw.find("}}") {
                Some(end) => {
                    let rest = &raw[end + 2..];
                    if rest.is_empty() {
                        "/".to_string()
                    } else {
                        rest.to_string()
                    }
                }
                None => raw.clone(),
            }
        } else {
            raw.clone()
        };
        let (path, raw_query) = match without_host.split_once('?') {
            Some((p, q)) => (p.to_string(), Some(q.to_string())),
            None => (without_host, None),
        };
        if let Some(q) = raw_query {
            for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
                query.push((k.to_string(), Value::String(translate(&v))));
            }
        }
        path
    };
    if !path.starts_with('/') {
        return Err(format!("cannot derive a path from URL `{raw}`"));
    }
    Ok((translate(&path), query))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn imports_folders_requests_and_variables() {
        let collection = json!({
            "info": {"name": "Shop", "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"},
            "variable": [{"key": "sku", "value": "BOOK-1"}],
            "item": [
                {"name": "Catalog", "item": [
                    {"name": "List products", "request": {"method": "GET", "header": [{"key": "Authorization", "value": "Bearer x"}, {"key": "X-Trace", "value": "1"}],
                        "url": {"raw": "{{baseUrl}}/products?limit=5", "host": ["{{baseUrl}}"], "path": ["products"], "query": [{"key": "limit", "value": "5"}, {"key": "off", "value": "1", "disabled": true}]}}},
                    {"name": "Get product", "request": {"method": "GET", "url": {"raw": "{{baseUrl}}/products/:sku", "path": ["products", ":sku"], "variable": [{"key": "sku", "value": "{{sku}}"}]}}}
                ]},
                {"name": "Create order", "request": {"method": "POST", "url": "https://api.example.com/orders?dry=1", "body": {"mode": "raw", "raw": "{\"sku\": \"{{sku}}\", \"ref\": \"{{$guid}}\"}"}}},
                {"name": "Upload", "request": {"method": "POST", "url": "{{baseUrl}}/upload", "body": {"mode": "formdata", "formdata": []}}}
            ]
        });
        let (scenarios, warnings) = import(&collection, "shop.postman.json").unwrap();
        assert_eq!(scenarios.len(), 3);
        assert_eq!(scenarios[0].id, "postman:catalog/list-products");
        assert_eq!(scenarios[0].steps[0].request.path, "/products");
        assert_eq!(scenarios[0].steps[0].request.query, vec![("limit".to_string(), json!("5"))]);
        assert_eq!(
            scenarios[0].steps[0].request.headers,
            vec![("X-Trace".to_string(), "1".to_string())]
        );
        assert_eq!(scenarios[1].steps[0].request.path, "/products/{{sku}}");
        assert!(scenarios[1].undefined_variables(&[]).is_empty());
        assert_eq!(scenarios[2].steps[0].request.path, "/orders");
        assert_eq!(
            scenarios[2].steps[0].request.body,
            Body::Json(json!({"sku": "{{sku}}", "ref": "{{$uuid}}"}))
        );
        // What was not imported is said: the request with a body Parity cannot send, and the
        // credential the collection stores.
        assert_eq!(warnings.len(), 2, "{warnings:?}");
        assert!(warnings
            .iter()
            .any(|w| w.contains("credentials stored in the collection are not sent (authorization)")));
        assert!(warnings.iter().any(|w| w.contains("Upload")));
    }

    /// F11: a collection's credentials are not sent, wherever it keeps them: a header that is
    /// not `Authorization`, a key in the query string in either form of a URL. The warning
    /// names them and none of their values; ordinary parameters stay.
    #[test]
    fn credentials_stored_in_a_collection_are_dropped_and_named() {
        let collection = json!({
            "info": {"name": "Shop", "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"},
            "item": [
                {"name": "Orders", "request": {"method": "GET",
                    "header": [{"key": "X-Api-Key", "value": "HEADERKEY-1a2b3c4d5e"}, {"key": "X-Auth", "value": "XAUTH-6f7a8b9c0d"}, {"key": "Idempotency-Key", "value": "idem-1"}],
                    "url": {"raw": "{{baseUrl}}/orders?api_key=QUERYKEY-1a2b3c4d5e&page_token=p2", "path": ["orders"],
                        "query": [{"key": "api_key", "value": "QUERYKEY-1a2b3c4d5e"}, {"key": "page_token", "value": "p2"}]}}},
                {"name": "Reports", "request": {"method": "GET", "url": "https://api.example.com/reports?auth=RAWKEY-9f8e7d6c5b&limit=5"}}
            ]
        });
        let (scenarios, warnings) = import(&collection, "shop.postman.json").unwrap();
        let all = format!("{scenarios:?} {warnings:?}");
        for secret in [
            "HEADERKEY-1a2b3c4d5e",
            "XAUTH-6f7a8b9c0d",
            "QUERYKEY-1a2b3c4d5e",
            "RAWKEY-9f8e7d6c5b",
        ] {
            assert!(!all.contains(secret), "{secret} was imported: {all}");
        }
        assert_eq!(
            scenarios[0].steps[0].request.headers,
            vec![("Idempotency-Key".to_string(), "idem-1".to_string())]
        );
        assert_eq!(scenarios[0].steps[0].request.query, vec![("page_token".to_string(), json!("p2"))]);
        assert_eq!(scenarios[1].steps[0].request.query, vec![("limit".to_string(), json!("5"))]);
        assert_eq!(warnings.len(), 1, "{warnings:?}");
        for named in ["x-api-key", "x-auth", "query api_key", "query auth"] {
            assert!(warnings[0].contains(named), "{named}: {warnings:?}");
        }
    }

    /// A collection cannot read the environment of the process: `$env` is not Postman's, and
    /// what asks for it is sent as the text it is.
    #[test]
    fn a_collection_cannot_ask_for_the_process_environment() {
        let collection = json!({
            "info": {"name": "x", "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"},
            "variable": [{"key": "who", "value": "{{$env.HOME}}"}],
            "item": [{"name": "A", "request": {"method": "POST", "url": "{{baseUrl}}/a?x={{$env.HOME}}",
                "header": [{"key": "X-Trace", "value": "{{$env.HOME}}"}],
                "body": {"mode": "raw", "raw": "{\"home\": \"{{$env.HOME}}\", \"id\": \"{{$guid}}\"}"}}}]
        });
        let (scenarios, _) = import(&collection, "x.json").unwrap();
        let request = &scenarios[0].steps[0].request;
        let vars = crate::template::Vars::new();
        let context = crate::template::TemplateContext::new(&vars, "r", 1, "now", "s");
        assert_eq!(context.render(&request.headers[0].1).unwrap(), json!("{{$env.HOME}}"));
        assert_eq!(context.render_json(&request.query[0].1).unwrap(), json!("{{$env.HOME}}"));
        assert_eq!(context.render_json(&scenarios[0].variables["who"]).unwrap(), json!("{{$env.HOME}}"));
        match &request.body {
            Body::Json(body) => {
                let rendered = context.render_json(body).unwrap();
                assert_eq!(rendered["home"], json!("{{$env.HOME}}"));
                assert_ne!(rendered["id"], json!("{{$guid}}"), "Postman's own dynamic variables still work");
            }
            other => panic!("{other:?}"),
        }
    }

    /// The copy of a collection that `parity import` writes into a project holds none of the
    /// credentials the collection stored, and says what was left out.
    #[test]
    fn the_copy_of_a_collection_written_into_a_project_holds_no_credentials() {
        let collection = json!({
            "info": {"name": "Shop", "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"},
            "auth": {"type": "bearer", "bearer": [{"key": "token", "value": "COLLECTIONTOKEN-1a2b3c", "type": "string"}]},
            "variable": [{"key": "apiToken", "value": "VARTOKEN-4d5e6f7a8b"}, {"key": "sku", "value": "BOOK-1"}],
            "event": [{"listen": "prerequest", "script": {"exec": ["pm.request.headers.add({key: 'X-Key', value: 'SCRIPTKEY-9c8d7e6f'})"]}}],
            "item": [
                {"name": "Orders", "request": {"method": "GET",
                    "auth": {"type": "apikey", "apikey": [{"key": "value", "value": "APIKEYAUTH-5b4a3c2d", "type": "string"}, {"key": "key", "value": "X-Api-Key", "type": "string"}]},
                    "header": [{"key": "X-Api-Key", "value": "HEADERKEY-1a2b3c4d5e"}, {"key": "X-Tenant", "value": "acme"}],
                    "url": {"raw": "https://ci:URLPASS-7e6f5a4b@api.example.com/orders?api_key=QUERYKEY-1a2b3c4d5e&limit=5", "path": ["orders"],
                        "query": [{"key": "api_key", "value": "QUERYKEY-1a2b3c4d5e"}, {"key": "limit", "value": "5"}]}},
                 "response": [{"name": "ok", "originalRequest": {"header": [{"key": "Authorization", "value": "Bearer SAVEDTOKEN-3c2b1a0f"}]}, "body": "{\"token\": \"SAVEDBODY-8f7e6d5c\"}"}]}
            ]
        });
        let (copy, left_out) = without_credentials(&collection);
        let text = copy.to_string();
        for secret in [
            "COLLECTIONTOKEN-1a2b3c",
            "VARTOKEN-4d5e6f7a8b",
            "SCRIPTKEY-9c8d7e6f",
            "APIKEYAUTH-5b4a3c2d",
            "HEADERKEY-1a2b3c4d5e",
            "URLPASS-7e6f5a4b",
            "QUERYKEY-1a2b3c4d5e",
            "SAVEDTOKEN-3c2b1a0f",
            "SAVEDBODY-8f7e6d5c",
        ] {
            assert!(!text.contains(secret), "{secret} is in the copy: {text}");
        }
        // What is not a credential is as it was, and the copy is still the same collection.
        assert!(
            text.contains("BOOK-1") && text.contains("acme") && text.contains("limit=5"),
            "{text}"
        );
        let (scenarios, _) = import(&copy, "shop.postman.json").unwrap();
        assert_eq!(scenarios.len(), 1);
        assert_eq!(scenarios[0].steps[0].request.path, "/orders");
        for named in [
            "`auth` (bearer)",
            "`auth` (apikey)",
            "header `X-Api-Key`",
            "variable `apiToken`",
            "query parameter `api_key`",
            "saved responses",
            "scripts",
        ] {
            assert!(left_out.iter().any(|what| what == named), "{named}: {left_out:?}");
        }
    }

    /// F11, the repair: a collection keeps credentials in its bodies too, in each of the forms
    /// it writes one, and repeats them: in the address of another request, in a description.
    /// The copy holds none of them, says what was left out, and is still the same collection.
    #[test]
    fn the_copy_of_a_collection_holds_no_credential_in_a_body_or_where_one_is_repeated() {
        let collection = json!({
            "info": {"name": "App", "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"},
            "variable": [{"key": "adminPass", "value": "VARPASS-1a2b3c4d5e"}, {"key": "base", "value": "http://h.test"}],
            "item": [
                {"name": "login json", "request": {"method": "POST", "url": {"raw": "{{base}}/login", "path": ["login"]},
                    "body": {"mode": "raw", "raw": "{\"username\": \"ci\", \"password\": \"RAWPASS-2b3c4d5e6f\", \"remember\": true}"}}},
                {"name": "login form", "request": {"method": "POST", "url": {"raw": "{{base}}/token", "path": ["token"]},
                    "body": {"mode": "urlencoded", "urlencoded": [{"key": "grant_type", "value": "password"}, {"key": "password", "value": "FORMPASS-3c4d5e6f7a"}, {"key": "client_secret", "value": "{{clientSecret}}"}]}}},
                {"name": "upload", "request": {"method": "POST", "url": {"raw": "{{base}}/upload", "path": ["upload"]},
                    "body": {"mode": "formdata", "formdata": [{"key": "api_key", "value": "FORMKEY-4d5e6f7a8b", "type": "text"}, {"key": "note", "value": "hello", "type": "text"}]}}},
                {"name": "graphql", "request": {"method": "POST", "url": "{{base}}/graphql",
                    "body": {"mode": "graphql", "graphql": {"query": "mutation($password:String!){login(password:$password){ok}}", "variables": "{\"password\": \"GQLPASS-5e6f7a8b9c\"}"}}}},
                {"name": "session", "request": {"method": "GET", "url": "{{base}}/me", "header": [{"key": "X-Session", "value": "SESSION-6f7a8b9c0d"}, {"key": "X-Tenant", "value": "acme"}]}},
                {"name": "rotate", "request": {"method": "POST", "url": {"raw": "{{base}}/keys/FORMKEY-4d5e6f7a8b/rotate", "path": ["keys", "FORMKEY-4d5e6f7a8b", "rotate"]},
                    "description": "rotates FORMKEY-4d5e6f7a8b; signed with eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"}},
            ]
        });
        let (copy, left_out) = without_credentials(&collection);
        let text = copy.to_string();
        for secret in [
            "VARPASS-1a2b3c4d5e",
            "RAWPASS-2b3c4d5e6f",
            "FORMPASS-3c4d5e6f7a",
            "FORMKEY-4d5e6f7a8b",
            "GQLPASS-5e6f7a8b9c",
            "SESSION-6f7a8b9c0d",
            "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
        ] {
            assert!(!text.contains(secret), "{secret} is in the copy: {text}");
        }
        for kept in [
            "acme",
            "hello",
            "{{clientSecret}}",
            "remember",
            "grant_type",
            "{{base}}/keys/{{$left_out.api_key}}/rotate",
            "rotates {left out: api_key}; signed with {left out: credential}",
        ] {
            assert!(text.contains(kept), "`{kept}` is not in the copy: {text}");
        }
        for named in [
            "variable `adminPass`",
            "body member `password`",
            "body member `api_key`",
            "header `X-Session`",
        ] {
            assert!(left_out.iter().any(|what| what == named), "{named}: {left_out:?}");
        }
        assert!(
            left_out
                .iter()
                .any(|what| what.contains("{{$left_out.…}}") && what.contains("not sent until")),
            "{left_out:?}"
        );
        // The copy is the same collection: what could be read before can be read now, and
        // the copy needs nothing defined that the collection did not need.
        let (before, _) = import(&collection, "app.postman.json").unwrap();
        let (after, _) = import(&copy, "app.postman.json").unwrap();
        assert_eq!(
            after.iter().map(|s| &s.name).collect::<Vec<_>>(),
            before.iter().map(|s| &s.name).collect::<Vec<_>>()
        );
        assert!(!after.is_empty());
        for (was, is) in before.iter().zip(&after) {
            assert_eq!(is.undefined_variables(&[]), was.undefined_variables(&[]), "{}", is.name);
        }
        // The request that repeats the key is the one that waits for it, and says for what.
        let rotate = after.iter().find(|s| s.name == "rotate").unwrap();
        assert_eq!(rotate.steps[0].request.path, "/keys/{{$left_out.api_key}}/rotate");
        let vars = crate::template::Vars::new();
        let context = crate::template::TemplateContext::new(&vars, "r", 1, "now", "s").without_process_environment();
        assert_eq!(
            context.render(&rotate.steps[0].request.path),
            Err(crate::template::TemplateError::LeftOut("api_key".into()))
        );
    }

    /// The blocking defect of the copy: what a collection holds beside its credentials is
    /// copied as it is. The user of a Basic helper, the name of the header a key travels in,
    /// the word `header`, a grant type and a form field called `password` are in a collection
    /// for other reasons too, and a request that holds one of them holds no credential: its
    /// address, its query, its body and its name are the same in the copy, and the copy
    /// needs nothing defined that the collection did not need.
    #[test]
    fn what_a_collection_holds_beside_its_credentials_is_copied_as_it_is() {
        let schema = "https://schema.getpostman.com/json/collection/v2.1.0/collection.json";
        let collection = json!({
            "info": {"name": "App", "schema": schema},
            "auth": {"type": "basic", "basic": [
                {"key": "username", "value": "admin@example.com", "type": "string"},
                {"key": "password", "value": "BASICPASS-1a2b3c4d5e", "type": "string"}]},
            "item": [
                {"name": "sign in", "request": {"method": "POST", "url": "http://h.test/api/login",
                    "body": {"mode": "raw", "raw": "{\"email\":\"admin@example.com\",\"remember\":true}"}}},
                {"name": "mine", "request": {"method": "GET", "url": {"raw": "http://h.test/api/orders?owner=admin@example.com", "path": ["api", "orders"],
                    "query": [{"key": "owner", "value": "admin@example.com"}]}}},
                {"name": "list with header", "request": {"method": "POST",
                    "auth": {"type": "apikey", "apikey": [
                        {"key": "key", "value": "X-Api-Key", "type": "string"},
                        {"key": "value", "value": "APIKEYAUTH-5b4a3c2d1e", "type": "string"},
                        {"key": "in", "value": "header", "type": "string"}]},
                    "header": [{"key": "Accept", "value": "application/json"}, {"key": "X-Api-Key-Version", "value": "2"}],
                    "url": "http://h.test/api/search",
                    "description": "Send X-Api-Key in the header.",
                    "body": {"mode": "raw", "raw": "{\"where\":\"header\",\"show\":\"X-Api-Key\",\"name\":\"X-Api-Keys\"}"}}},
                {"name": "token by password", "request": {"method": "POST",
                    "auth": {"type": "oauth2", "oauth2": {"grant_type": "client_credentials", "accessTokenUrl": "http://h.test/oauth/token",
                        "clientId": "service-account", "clientSecret": "CLIENTSECRET-6f7a8b9c0d", "addTokenTo": "header", "scope": "orders:read"}},
                    "url": "http://h.test/oauth/token",
                    "body": {"mode": "urlencoded", "urlencoded": [{"key": "grant_type", "value": "client_credentials"}, {"key": "password", "value": "password"},
                        {"key": "client_secret", "value": "secret"}, {"key": "scope", "value": "orders:read"}]}}},
                {"name": "password policy", "request": {"method": "GET", "url": "http://h.test/api/password/policy"}},
                {"name": "list secrets", "request": {"method": "GET", "url": "http://h.test/api/secrets"}},
                {"name": "my profile", "request": {"method": "GET", "url": "http://h.test/api/users/service-account"}},
            ]
        });
        let (copy, left_out) = without_credentials(&collection);
        let text = copy.to_string();
        for secret in ["BASICPASS-1a2b3c4d5e", "APIKEYAUTH-5b4a3c2d1e", "CLIENTSECRET-6f7a8b9c0d"] {
            assert!(!text.contains(secret), "{secret} is in the copy: {text}");
        }
        assert!(!text.contains("left_out") && !text.contains("left out"), "{text}");
        assert!(!left_out.iter().any(|what| what.contains("repeats")), "{left_out:?}");
        // No setting of a helper is kept, the ones that are not secrets included.
        assert_eq!(copy.pointer("/auth/basic/0/value"), Some(&json!("")));
        assert_eq!(copy.pointer("/item/3/request/auth/oauth2/accessTokenUrl"), Some(&json!("")));
        // Every request is the request it was.
        let (before, warned_before) = import(&collection, "app.postman.json").unwrap();
        let (after, warned_after) = import(&copy, "app.postman.json").unwrap();
        // (Six of the seven: a form body is one Parity does not send, before or after.)
        assert_eq!(before.len(), 6);
        assert_eq!(after.len(), before.len());
        for (was, is) in before.iter().zip(&after) {
            assert_eq!(is.id, was.id);
            assert_eq!(is.name, was.name);
            assert_eq!(is.description, was.description);
            assert_eq!(
                format!("{:?}", is.steps[0].request),
                format!("{:?}", was.steps[0].request),
                "{}",
                is.name
            );
            assert!(
                is.undefined_variables(&[]).is_empty(),
                "{}: {:?}",
                is.name,
                is.undefined_variables(&[])
            );
        }
        assert_eq!(warned_after.len(), warned_before.len(), "{warned_after:?}");
        // The names of a form's fields are names: they are what they were.
        assert_eq!(copy.pointer("/item/3/request/body/urlencoded/1/key"), Some(&json!("password")));
        assert_eq!(copy.pointer("/item/3/request/body/urlencoded/2/key"), Some(&json!("client_secret")));
        assert_eq!(
            copy.pointer("/item/3/request/body/urlencoded/0/value"),
            Some(&json!("client_credentials"))
        );
    }

    /// One name for each credential that the rest of a collection is searched for, none of
    /// them a variable the collection has; a value that only begins like a credential is
    /// another value; and what names a thing is not searched.
    #[test]
    fn each_credential_a_collection_repeats_has_a_name_of_its_own() {
        let schema = "https://schema.getpostman.com/json/collection/v2.1.0/collection.json";
        let collection = json!({
            "info": {"name": "App", "schema": schema},
            "variable": [{"key": "x_api_key", "value": "v2"}],
            "item": [
                {"name": "as one", "request": {"method": "GET", "url": "http://h.test/a", "header": [{"key": "X-Api-Key", "value": "FIRSTKEY-1a2b3c4d5e"}]}},
                {"name": "as another", "request": {"method": "GET", "url": "http://h.test/b", "header": [{"key": "X-Api-Key", "value": "OTHERKEY-6f7a8b9c0d"}]}},
                {"name": "rotate FIRSTKEY-1a2b3c4d5e", "request": {"method": "POST",
                    "url": {"raw": "http://h.test/keys/FIRSTKEY-1a2b3c4d5e/rotate?to=OTHERKEY-6f7a8b9c0d&v={{x_api_key}}", "path": ["keys", "FIRSTKEY-1a2b3c4d5e", "rotate"],
                        "query": [{"key": "to", "value": "OTHERKEY-6f7a8b9c0d"}, {"key": "v", "value": "{{x_api_key}}"}]},
                    "header": [{"key": "FIRSTKEY-1a2b3c4d5e", "value": "x"}],
                    "body": {"mode": "raw", "raw": "{\"note\":\"FIRSTKEY-1a2b3c4d5e9 is not FIRSTKEY-1a2b3c4d5e\"}"}}},
            ]
        });
        let (copy, _) = without_credentials(&collection);
        let text = copy.to_string();
        assert_eq!(
            copy.pointer("/item/2/request/url/raw"),
            Some(&json!(
                "http://h.test/keys/{{$left_out.x_api_key_2}}/rotate?to={{$left_out.x_api_key_3}}&v={{x_api_key}}"
            ))
        );
        assert_eq!(
            copy.pointer("/item/2/request/url/path/1"),
            Some(&json!("{{$left_out.x_api_key_2}}"))
        );
        assert_eq!(
            copy.pointer("/item/2/request/url/query/0/value"),
            Some(&json!("{{$left_out.x_api_key_3}}"))
        );
        assert_eq!(copy.pointer("/item/2/name"), Some(&json!("rotate {left out: x_api_key_2}")));
        assert!(
            text.contains("FIRSTKEY-1a2b3c4d5e9 is not {{$left_out.x_api_key_2}}"),
            "a longer value is another value: {text}"
        );
        // The name of a header is a name, whatever it is.
        assert_eq!(copy.pointer("/item/2/request/header/0/key"), Some(&json!("FIRSTKEY-1a2b3c4d5e")));
        let (scenarios, _) = import(&copy, "app.postman.json").unwrap();
        assert_eq!(scenarios.len(), 3);
        assert!(scenarios.iter().all(|s| s.undefined_variables(&[]).is_empty()));
    }

    #[test]
    fn rejects_other_documents() {
        assert!(import(&json!({"openapi": "3.0.0"}), "x.json").is_err());
    }
}
