//! Postman Collection v2.x import.
//!
//! Every request in the collection becomes a single-request scenario. Folder
//! structure is kept in the scenario id and tags. Scripts, auth helpers and
//! per-request tests are not executed; authentication comes from each
//! environment's configuration instead, so the credentials stored in the
//! collection (an `Authorization` header, an API key in a header or in the
//! query string) are dropped, and the import says which. A collection's
//! `{{variables}}` are its own; it cannot read the environment of the process.

use crate::config::ConfigError;
use crate::scenario::{slug, Body, RequestSpec, Scenario, Source, SourceKind, Step};
use indexmap::IndexMap;
use serde_json::Value;

/// Headers the client sets itself.
const DROPPED_HEADERS: [&str; 2] = ["host", "content-length"];

/// What a collection must not keep when it is copied into a project: the values of its `auth`
/// helpers, of headers, query parameters and members of a body that are credentials by their
/// name, and of variables named as secrets; saved responses and scripts, which Parity never
/// reads and which hold whatever was on the screen when they were saved. And then every other
/// place of the collection that holds one of the values that were taken out, or a value that
/// is a credential by its shape: a description, another request's address, a body. Returns the
/// copy and what was left out.
pub fn without_credentials(root: &Value) -> (Value, Vec<String>) {
    /// What a copy says where a credential stood inside other text. Written as a variable of
    /// the collection that nothing defines: the request is not sent until someone supplies it.
    const LEFT_OUT: &str = "{{credential_left_out}}";
    fn note(left_out: &mut Vec<String>, what: String) {
        if !left_out.contains(&what) {
            left_out.push(what);
        }
    }
    /// A value that is taken out, remembered so that it is taken out everywhere else too.
    fn taken(text: &str, values: &mut Vec<String>) {
        if !text.is_empty() && !text.starts_with("{{") && !values.iter().any(|known| known == text) {
            values.push(text.to_string());
        }
    }
    fn blank(value: &mut Value, values: &mut Vec<String>) {
        match value {
            Value::String(text) => {
                taken(text, values);
                text.clear();
            }
            Value::Number(_) => *value = Value::String(String::new()),
            Value::Array(items) => items.iter_mut().for_each(|item| blank(item, values)),
            Value::Object(map) => {
                for (key, item) in map.iter_mut() {
                    // `key` and `type` name the setting; `value` holds it.
                    if key != "key" && key != "type" {
                        blank(item, values);
                    }
                }
            }
            _ => {}
        }
    }
    fn named(entries: &mut Value, credential: &dyn Fn(&str) -> bool, kind: &str, left_out: &mut Vec<String>, values: &mut Vec<String>) {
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
                        taken(value.as_str().unwrap_or_default(), values);
                        *value = Value::String(String::new());
                        note(left_out, format!("{kind} `{key}`"));
                    }
                }
            }
        }
    }
    /// The members of a JSON body that are credentials by their name, blanked.
    fn members(value: &mut Value, left_out: &mut Vec<String>, values: &mut Vec<String>) -> bool {
        let mut changed = false;
        match value {
            Value::Object(map) => {
                for (name, item) in map.iter_mut() {
                    if crate::redact::credential_member(name) && !item.is_null() && !item.is_boolean() {
                        let templated = item.as_str().is_some_and(|text| text.starts_with("{{"));
                        if !templated {
                            blank(item, values);
                            note(left_out, format!("body member `{name}`"));
                            changed = true;
                        }
                    } else {
                        changed |= members(item, left_out, values);
                    }
                }
            }
            Value::Array(items) => {
                for item in items {
                    changed |= members(item, left_out, values);
                }
            }
            _ => {}
        }
        changed
    }
    /// A body written as JSON in a string (`raw`, the variables of a GraphQL request).
    fn json_text(text: &mut String, left_out: &mut Vec<String>, values: &mut Vec<String>) {
        if let Ok(mut parsed) = serde_json::from_str::<Value>(text) {
            if members(&mut parsed, left_out, values) {
                *text = parsed.to_string();
            }
        }
    }
    fn walk(value: &mut Value, left_out: &mut Vec<String>, values: &mut Vec<String>) {
        let Value::Object(map) = value else {
            if let Value::Array(items) = value {
                items.iter_mut().for_each(|item| walk(item, left_out, values));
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
                if let Some(settings) = auth.get_mut(kind.as_str()) {
                    blank(settings, values);
                    note(left_out, format!("`auth` ({kind})"));
                }
            }
        }
        if let Some(headers) = map.get_mut("header") {
            // What a cookie header holds is remembered cookie by cookie.
            for entry in headers.as_array().into_iter().flatten() {
                if let (Some(key), Some(value)) = (entry.get("key").and_then(Value::as_str), entry.get("value").and_then(Value::as_str)) {
                    if crate::redact::credential_header(key) && !value.starts_with("{{") {
                        for part in crate::redact::header_values(key, value) {
                            taken(&part, values);
                        }
                    }
                }
            }
            named(headers, &crate::redact::credential_header, "header", left_out, values);
        }
        if let Some(variables) = map.get_mut("variable") {
            named(variables, &crate::redact::credential_member, "variable", left_out, values);
        }
        // A body, in each of the forms a collection writes one.
        if let Some(body) = map.get_mut("body").and_then(Value::as_object_mut) {
            let credential = |name: &str| crate::redact::credential_member(name) || crate::redact::credential_query(name);
            for form in ["urlencoded", "formdata"] {
                if let Some(entries) = body.get_mut(form) {
                    named(entries, &credential, "body member", left_out, values);
                }
            }
            if let Some(Value::String(raw)) = body.get_mut("raw") {
                json_text(raw, left_out, values);
            }
            if let Some(Value::String(variables)) = body.get_mut("graphql").and_then(|graphql| graphql.get_mut("variables")) {
                json_text(variables, left_out, values);
            }
        }
        if let Some(url) = map.get_mut("url") {
            let mut removed: Vec<String> = Vec::new();
            if let Some(query) = url.get_mut("query") {
                let before = left_out.len();
                named(query, &crate::redact::credential_query, "query parameter", left_out, values);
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
                        taken(&percent_encoding::percent_decode_str(password).decode_utf8_lossy(), values);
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
            walk(item, left_out, values);
        }
    }
    /// Every string of the copy, without the values that were taken out and without anything
    /// that is a credential by its shape.
    fn everywhere(value: &mut Value, scrub: &dyn Fn(&str) -> Option<String>, found: &mut bool) {
        match value {
            Value::String(text) => {
                if let Some(next) = scrub(text) {
                    *text = next;
                    *found = true;
                }
            }
            Value::Array(items) => items.iter_mut().for_each(|item| everywhere(item, scrub, found)),
            Value::Object(map) => map.values_mut().for_each(|item| everywhere(item, scrub, found)),
            _ => {}
        }
    }
    let mut copy = root.clone();
    let mut left_out = Vec::new();
    let mut values = Vec::new();
    walk(&mut copy, &mut left_out, &mut values);
    // A credential somebody typed is one from six bytes; shorter, it is a word.
    let replacements = crate::redact::Replacements::new(
        values
            .into_iter()
            .filter(|value| value.len() >= 6)
            .map(|value| (value, LEFT_OUT.to_string())),
    );
    let scrub = |text: &str| -> Option<String> {
        let mut out = (!replacements.is_empty()).then(|| replacements.apply(text)).flatten();
        if let Some(next) = crate::redact::without_credential_shapes(out.as_deref().unwrap_or(text), LEFT_OUT) {
            out = Some(next);
        }
        out
    };
    let mut found = false;
    everywhere(&mut copy, &scrub, &mut found);
    if found {
        note(
            &mut left_out,
            "the same values where the collection repeats them (written `{{credential_left_out}}`)".to_string(),
        );
    }
    (copy, left_out)
}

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

fn walk(
    items: &[Value],
    folders: &mut Vec<String>,
    label: &str,
    variables: &IndexMap<String, Value>,
    out: &mut Vec<Scenario>,
    warnings: &mut Vec<String>,
) {
    for item in items {
        let name = item.get("name").and_then(Value::as_str).unwrap_or("Untitled").to_string();
        if let Some(children) = item.get("item").and_then(Value::as_array) {
            folders.push(name);
            walk(children, folders, label, variables, out, warnings);
            folders.pop();
            continue;
        }
        let Some(request) = item.get("request") else { continue };
        let mut dropped = Vec::new();
        match convert(&name, request, folders, label, variables, &mut dropped) {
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
    // A key in the query string was recorded against one environment: it is not sent to both.
    let query: Vec<(String, Value)> = query
        .into_iter()
        .filter(|(name, value)| {
            let credential = crate::redact::credential_query(name) || value.as_str().is_some_and(crate::redact::looks_like_a_credential);
            if credential && !dropped.contains(&format!("query {name}")) {
                dropped.push(format!("query {name}"));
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
            if crate::redact::credential_header(key) || crate::redact::looks_like_a_credential(value) {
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
            promises_json: false,
        }],
        teardown: Vec::new(),
        comparison: None,
        serial: false,
        expects: crate::scenario::Expectation::Success,
        bindings: Vec::new(),
        secured: false,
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
            "{{base}}/keys/{{credential_left_out}}/rotate",
        ] {
            assert!(text.contains(kept), "`{kept}` is not in the copy: {text}");
        }
        for named in [
            "variable `adminPass`",
            "body member `password`",
            "body member `api_key`",
            "header `X-Session`",
            "the same values where the collection repeats them (written `{{credential_left_out}}`)",
        ] {
            assert!(left_out.iter().any(|what| what == named), "{named}: {left_out:?}");
        }
        // The copy is the same collection: what could be read before can be read now.
        let (before, _) = import(&collection, "app.postman.json").unwrap();
        let (after, _) = import(&copy, "app.postman.json").unwrap();
        assert_eq!(
            after.iter().map(|s| &s.name).collect::<Vec<_>>(),
            before.iter().map(|s| &s.name).collect::<Vec<_>>()
        );
        assert!(!after.is_empty());
    }

    #[test]
    fn rejects_other_documents() {
        assert!(import(&json!({"openapi": "3.0.0"}), "x.json").is_err());
    }
}
