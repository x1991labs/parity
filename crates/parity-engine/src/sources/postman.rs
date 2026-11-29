//! Postman Collection v2.x import.
//!
//! Every request in the collection becomes a single-request scenario. Folder
//! structure is kept in the scenario id and tags. Scripts, auth helpers and
//! per-request tests are not executed; authentication comes from each
//! environment's `auth` block instead, so `Authorization` headers stored in
//! the collection are dropped. What is kept is the fact: a request that carried a credential
//! (an `auth` block of its own, its folder's or the collection's, a credential header, a key
//! in its query) is marked as needing credentials, without the value.

use crate::config::ConfigError;
use crate::scenario::{slug, Body, RequestSpec, Scenario, Source, SourceKind, Step};
use indexmap::IndexMap;
use serde_json::Value;

const DROPPED_HEADERS: [&str; 4] = ["authorization", "host", "content-length", "cookie"];

pub fn import(root: &Value, label: &str) -> Result<(Vec<Scenario>, Vec<String>), ConfigError> {
    let schema = root.pointer("/info/schema").and_then(Value::as_str).unwrap_or_default();
    if !schema.contains("/collection/v2") || root.get("item").and_then(Value::as_array).is_none() {
        return Err(ConfigError::new(format!("{label} is not a Postman Collection v2.0/v2.1 export"))
            .hint("in Postman choose Export → Collection v2.1"));
    }
    let mut variables = IndexMap::new();
    for var in root.get("variable").and_then(Value::as_array).into_iter().flatten() {
        if let (Some(key), Some(value)) = (var.get("key").and_then(Value::as_str), var.get("value")) {
            variables.insert(key.to_string(), value.clone());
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
        match convert(&name, request, folders, inherited, label, variables) {
            Ok(scenario) => out.push(scenario),
            Err(reason) => warnings.push(format!("{label}: skipped request `{name}` — {reason}")),
        }
    }
}

/// Postman dynamic variables with a direct equivalent.
fn translate(text: &str) -> String {
    text.replace("{{$guid}}", "{{$uuid}}")
        .replace("{{$randomUUID}}", "{{$uuid}}")
        .replace("{{$isoTimestamp}}", "{{$now}}")
}

fn convert(
    name: &str,
    request: &Value,
    folders: &[String],
    inherited: bool,
    label: &str,
    variables: &IndexMap<String, Value>,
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
    let mut credentialed = sends_credentials(request.get("auth")).unwrap_or(inherited)
        || query.iter().any(|(name, _)| crate::redact::is_default_sensitive_field(name));
    let mut headers = Vec::new();
    for header in request.get("header").and_then(Value::as_array).into_iter().flatten() {
        if header.get("disabled").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        if let (Some(key), Some(value)) = (
            header.get("key").and_then(Value::as_str),
            header.get("value").and_then(Value::as_str),
        ) {
            credentialed |= crate::sources::import::is_credential(key);
            if !DROPPED_HEADERS.contains(&key.to_ascii_lowercase().as_str()) {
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
        assert_eq!(warnings.len(), 1);
        assert!(warnings[0].contains("Upload"));
    }

    #[test]
    fn rejects_other_documents() {
        assert!(import(&json!({"openapi": "3.0.0"}), "x.json").is_err());
    }
}
