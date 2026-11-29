//! Importers: turning requests that already work into scenarios.
//!
//! Generating requests from a description is guesswork about which inputs are
//! valid. A request somebody actually sent — recorded by a browser (HAR),
//! copied as cURL, saved in a Postman collection — is known to work, so these
//! are the preferred starting point, with or without an OpenAPI document.
//!
//! Every importer produces the same thing: the YAML Parity itself reads
//! (`requests:` and `workflows:` files). Imported scenarios are therefore
//! ordinary files a person can read, edit, review and commit; nothing is kept
//! in a private format.
//!
//! Credentials are never imported. `Authorization`, cookies and API-key
//! headers are dropped and reported, because scenario files are meant to be
//! committed; credentials belong in each environment's `auth`.

use crate::config::ConfigError;
use indexmap::IndexMap;
use serde_json::{json, Map, Value};

/// What a file turned out to be.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    OpenApi3,
    Swagger2,
    Postman,
    Har,
    Curl,
    Requests,
    Workflows,
}

impl Kind {
    pub fn label(&self) -> &'static str {
        match self {
            Kind::OpenApi3 => "OpenAPI 3",
            Kind::Swagger2 => "Swagger 2",
            Kind::Postman => "Postman collection",
            Kind::Har => "HAR recording",
            Kind::Curl => "cURL commands",
            Kind::Requests => "Parity requests",
            Kind::Workflows => "Parity workflows",
        }
    }
}

/// Recognises a file by its content, not its name.
pub fn detect(text: &str) -> Option<Kind> {
    let trimmed = text.trim_start();
    if let Ok(value) = serde_yaml_ng::from_str::<Value>(text) {
        if let Some(object) = value.as_object() {
            if object.get("openapi").and_then(Value::as_str).is_some_and(|v| v.starts_with("3.")) {
                return Some(Kind::OpenApi3);
            }
            if object.contains_key("swagger") {
                return Some(Kind::Swagger2);
            }
            if object.get("log").and_then(|l| l.get("entries")).is_some() {
                return Some(Kind::Har);
            }
            if object
                .get("info")
                .and_then(|i| i.get("_postman_id").or_else(|| i.get("schema")))
                .is_some()
                && object.contains_key("item")
            {
                return Some(Kind::Postman);
            }
            if object.contains_key("requests") {
                return Some(Kind::Requests);
            }
            if object.contains_key("workflows") || (object.contains_key("steps") && object.contains_key("name")) {
                return Some(Kind::Workflows);
            }
        }
    }
    let first = trimmed.lines().find(|l| !l.trim().is_empty() && !l.trim_start().starts_with('#'))?;
    first.trim_start().starts_with("curl ").then_some(Kind::Curl)
}

/// One imported request, before it is written as YAML.
#[derive(Debug, Clone, PartialEq)]
pub struct Imported {
    pub name: String,
    pub method: String,
    pub path: String,
    pub query: Vec<(String, String)>,
    pub headers: Vec<(String, String)>,
    pub body: Option<Value>,
    pub body_text: Option<String>,
    /// The status the recording saw, when there is one.
    pub status: Option<u16>,
    /// The media type of the answer the recording saw, when it names one. With the status it
    /// is written to the scenario as `recorded`: the kind of answer to expect, never a value
    /// to compare.
    pub content_type: Option<String>,
    /// The recorded JSON response, used only to find identifiers that later requests reuse.
    pub response: Option<Value>,
    /// The request was recorded carrying a credential (an `Authorization` header, a cookie, an
    /// API key, `curl -u`). The credential itself is never kept; that it was there is, because
    /// it is the only evidence of which operations need one.
    pub credentialed: bool,
}

/// The result of an import: files to write, and what the person should know.
#[derive(Debug, Clone, Default)]
pub struct Outcome {
    /// A `requests:` document, when there are stand-alone requests.
    pub requests_yaml: Option<String>,
    /// A `workflows:` document, when requests were found to depend on each other.
    pub workflows_yaml: Option<String>,
    pub requests: usize,
    pub workflows: usize,
    pub notes: Vec<String>,
}

/// Headers that carry credentials. Never written to a scenario file.
pub(crate) fn is_credential(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    matches!(n.as_str(), "authorization" | "proxy-authorization" | "cookie" | "set-cookie")
        || n.contains("api-key")
        || n.contains("apikey")
        || n.contains("auth-token")
        || n.contains("csrf")
        || n.ends_with("-token")
        || n.ends_with("-secret")
}

/// Whether a request carried a credential somewhere other than a header: in the userinfo of
/// its address (`https://user:secret@host`), or in a query parameter named like a secret.
fn carried_in_the_address(raw_url: &str, query: &[(String, String)]) -> bool {
    url::Url::parse(raw_url).is_ok_and(|parsed| !parsed.username().is_empty() || parsed.password().is_some())
        || query.iter().any(|(name, _)| crate::redact::is_default_sensitive_field(name))
}

/// Headers a client adds on its own; they say nothing about the request's meaning.
fn is_transport_noise(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n.starts_with(':')
        || n.starts_with("sec-")
        || n.starts_with("if-")
        || matches!(
            n.as_str(),
            "host"
                | "user-agent"
                | "accept"
                | "accept-encoding"
                | "accept-language"
                | "content-length"
                | "content-type"
                | "connection"
                | "origin"
                | "referer"
                | "cache-control"
                | "pragma"
                | "dnt"
                | "te"
                | "priority"
                | "upgrade-insecure-requests"
                | "x-requested-with"
        )
}

fn keep_headers(headers: Vec<(String, String)>, dropped: &mut Vec<String>) -> Vec<(String, String)> {
    headers
        .into_iter()
        .filter(|(name, _)| {
            if is_credential(name) {
                let lower = name.to_ascii_lowercase();
                if !dropped.contains(&lower) {
                    dropped.push(lower);
                }
                return false;
            }
            !is_transport_noise(name)
        })
        .collect()
}

/// Host (with port), path and query pairs of a URL.
type UrlParts = (String, String, Vec<(String, String)>);

fn split_url(raw: &str) -> Option<UrlParts> {
    let parsed = url::Url::parse(raw).ok()?;
    let host = match parsed.port() {
        Some(port) => format!("{}:{port}", parsed.host_str()?),
        None => parsed.host_str()?.to_string(),
    };
    let query = parsed.query_pairs().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    Some((host, parsed.path().to_string(), query))
}

fn body_from(text: &str, content_type: &str) -> (Option<Value>, Option<String>) {
    if text.is_empty() {
        return (None, None);
    }
    let looks_json = content_type.contains("json") || matches!(text.trim_start().as_bytes().first(), Some(b'{') | Some(b'['));
    match looks_json.then(|| serde_json::from_str::<Value>(text).ok()).flatten() {
        Some(json) => (Some(json), None),
        None => (None, Some(text.to_string())),
    }
}

// ───────────────────────────── HAR ─────────────────────────────

const STATIC_EXTENSIONS: [&str; 16] = [
    ".js", ".mjs", ".css", ".map", ".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".webp", ".woff", ".woff2", ".ttf", ".html", ".htm",
];

/// Requests recorded by a browser or a proxy. `host` narrows the recording to one
/// API (normally the baseline's host); without it the most frequent host is taken.
pub fn from_har(text: &str, host: Option<&str>) -> Result<(Vec<Imported>, Vec<String>), ConfigError> {
    let root: Value = serde_json::from_str(text).map_err(|e| ConfigError::new(format!("not a HAR file: {e}")))?;
    let entries = root
        .get("log")
        .and_then(|l| l.get("entries"))
        .and_then(Value::as_array)
        .ok_or_else(|| ConfigError::new("not a HAR file: `log.entries` is missing"))?;
    let mut notes = Vec::new();
    let mut dropped = Vec::new();

    struct Entry {
        host: String,
        imported: Imported,
    }
    let mut parsed: Vec<Entry> = Vec::new();
    for entry in entries {
        let Some(request) = entry.get("request") else { continue };
        let (Some(method), Some(url)) = (
            request.get("method").and_then(Value::as_str),
            request.get("url").and_then(Value::as_str),
        ) else {
            continue;
        };
        if !matches!(method, "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD") {
            continue;
        }
        let Some((entry_host, path, query)) = split_url(url) else {
            continue;
        };
        let response = entry.get("response");
        let mime = response
            .and_then(|r| r.get("content"))
            .and_then(|c| c.get("mimeType"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_ascii_lowercase();
        let lower_path = path.to_ascii_lowercase();
        let post = request.get("postData");
        let post_mime = post
            .and_then(|p| p.get("mimeType"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_ascii_lowercase();
        // An API call: it answered with JSON, or it sent JSON, or it changes something. Pages, scripts
        // and images are the application around the API, not the API.
        let api = mime.contains("json") || post_mime.contains("json") || (method != "GET" && !mime.contains("html"));
        if !api || STATIC_EXTENSIONS.iter().any(|ext| lower_path.ends_with(ext)) {
            continue;
        }
        let headers: Vec<(String, String)> = request
            .get("headers")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|h| Some((h.get("name")?.as_str()?.to_string(), h.get("value")?.as_str()?.to_string())))
            .collect();
        let (body, body_text) = body_from(
            post.and_then(|p| p.get("text")).and_then(Value::as_str).unwrap_or_default(),
            &post_mime,
        );
        let status = response
            .and_then(|r| r.get("status"))
            .and_then(Value::as_u64)
            .map(|s| s as u16)
            .filter(|s| *s > 0);
        let recorded = response
            .and_then(|r| r.get("content"))
            .and_then(|c| c.get("text"))
            .and_then(Value::as_str)
            .and_then(|t| serde_json::from_str::<Value>(t).ok());
        parsed.push(Entry {
            host: entry_host,
            imported: Imported {
                name: format!("{method} {path}"),
                method: method.to_string(),
                path,
                credentialed: headers.iter().any(|(name, _)| is_credential(name)) || carried_in_the_address(url, &query),
                query,
                headers: keep_headers(headers, &mut dropped),
                body,
                body_text,
                status,
                content_type: Some(mime.split(';').next().unwrap_or_default().trim().to_string()).filter(|kind| !kind.is_empty()),
                response: recorded,
            },
        });
    }
    if parsed.is_empty() {
        return Err(ConfigError::new("the recording contains no API requests")
            .hint("record while using the application, with the network panel's \"Fetch/XHR\" requests included, then export as HAR"));
    }

    let chosen = match host {
        Some(wanted) if parsed.iter().any(|e| e.host == wanted) => wanted.to_string(),
        _ => {
            let mut counts: IndexMap<&str, usize> = IndexMap::new();
            for entry in &parsed {
                *counts.entry(entry.host.as_str()).or_default() += 1;
            }
            let (top, _) = counts.iter().max_by_key(|(_, n)| **n).expect("at least one entry");
            if counts.len() > 1 {
                notes.push(format!(
                    "the recording covers {} hosts; requests to {top} were imported (the one called most)",
                    counts.len()
                ));
            }
            top.to_string()
        }
    };
    let mut out: Vec<Imported> = Vec::new();
    for entry in parsed.into_iter().filter(|e| e.host == chosen) {
        // The same call recorded twice is one scenario.
        let duplicate = out.iter().any(|known| {
            known.method == entry.imported.method
                && known.path == entry.imported.path
                && known.query == entry.imported.query
                && known.body == entry.imported.body
                && known.body_text == entry.imported.body_text
        });
        if !duplicate {
            out.push(entry.imported);
        }
    }
    if !dropped.is_empty() {
        notes.push(format!(
            "credentials were not imported ({}); set `auth` for each environment instead",
            dropped.join(", ")
        ));
    }
    Ok((out, notes))
}

// ───────────────────────────── cURL ─────────────────────────────

/// Splits a shell command into words: single quotes, double quotes, `$'…'` and backslashes.
fn shell_words(command: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut current = String::new();
    let mut started = false;
    let mut chars = command.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\'' => {
                started = true;
                for q in chars.by_ref() {
                    if q == '\'' {
                        break;
                    }
                    current.push(q);
                }
            }
            '"' => {
                started = true;
                while let Some(q) = chars.next() {
                    match q {
                        '"' => break,
                        '\\' => {
                            if let Some(next) = chars.next() {
                                if !matches!(next, '"' | '\\' | '$' | '`') {
                                    current.push('\\');
                                }
                                if next != '\n' {
                                    current.push(next);
                                }
                            }
                        }
                        other => current.push(other),
                    }
                }
            }
            '$' if chars.peek() == Some(&'\'') => {
                chars.next();
                started = true;
                while let Some(q) = chars.next() {
                    match q {
                        '\'' => break,
                        '\\' => match chars.next() {
                            Some('n') => current.push('\n'),
                            Some('t') => current.push('\t'),
                            Some('r') => current.push('\r'),
                            Some(other) => current.push(other),
                            None => {}
                        },
                        other => current.push(other),
                    }
                }
            }
            '\\' => {
                if let Some(next) = chars.next() {
                    if next != '\n' {
                        started = true;
                        current.push(next);
                    }
                }
            }
            c if c.is_whitespace() => {
                if started {
                    words.push(std::mem::take(&mut current));
                    started = false;
                }
            }
            other => {
                started = true;
                current.push(other);
            }
        }
    }
    if started {
        words.push(current);
    }
    words
}

/// Joins continuation lines and returns one string per `curl` command.
fn curl_commands(text: &str) -> Vec<String> {
    let mut commands = Vec::new();
    let mut current = String::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if current.is_empty() && (trimmed.is_empty() || trimmed.starts_with('#')) {
            continue;
        }
        let continued = trimmed.ends_with('\\') || trimmed.ends_with('^');
        current.push_str(if continued { &trimmed[..trimmed.len() - 1] } else { trimmed });
        current.push(' ');
        if !continued {
            commands.push(std::mem::take(&mut current));
        }
    }
    if !current.trim().is_empty() {
        commands.push(current);
    }
    commands.into_iter().filter(|c| c.trim_start().starts_with("curl")).collect()
}

/// One request per `curl` command, as copied from a terminal, documentation or a browser's
/// "Copy as cURL".
pub fn from_curl(text: &str) -> Result<(Vec<Imported>, Vec<String>), ConfigError> {
    let mut out = Vec::new();
    let mut notes = Vec::new();
    let mut dropped = Vec::new();
    let mut hosts: Vec<String> = Vec::new();
    for (index, command) in curl_commands(text).iter().enumerate() {
        let words = shell_words(command);
        let mut method: Option<String> = None;
        let mut url: Option<String> = None;
        let mut headers: Vec<(String, String)> = Vec::new();
        let mut data: Vec<String> = Vec::new();
        let mut json_flag = false;
        let mut get = false;
        // `-u` and `-b`: a credential that is not a header.
        let mut carried = false;
        let mut i = 1;
        while i < words.len() {
            let word = words[i].as_str();
            let value = |i: &mut usize| -> Option<String> {
                *i += 1;
                words.get(*i).cloned()
            };
            match word {
                "-X" | "--request" => method = value(&mut i).map(|m| m.to_ascii_uppercase()),
                "-H" | "--header" => {
                    if let Some((name, v)) = value(&mut i).as_deref().and_then(|h| h.split_once(':')) {
                        headers.push((name.trim().to_string(), v.trim().to_string()));
                    }
                }
                "-d" | "--data" | "--data-raw" | "--data-binary" | "--data-ascii" | "--data-urlencode" => {
                    if let Some(v) = value(&mut i) {
                        data.push(v);
                    }
                }
                "--json" => {
                    json_flag = true;
                    if let Some(v) = value(&mut i) {
                        data.push(v);
                    }
                }
                "--url" => url = value(&mut i),
                "-G" | "--get" => get = true,
                "-I" | "--head" => method = Some("HEAD".to_string()),
                "-u" | "--user" => {
                    carried = true;
                    value(&mut i);
                    if !dropped.contains(&"-u".to_string()) {
                        dropped.push("-u".to_string());
                    }
                }
                "-b" | "--cookie" => {
                    carried = true;
                    value(&mut i);
                    if !dropped.contains(&"cookie".to_string()) {
                        dropped.push("cookie".to_string());
                    }
                }
                // Options that take a value and do not change what is sent.
                "-A" | "--user-agent" | "-e" | "--referer" | "-o" | "--output" | "-m" | "--max-time" | "--connect-timeout" | "-w"
                | "--write-out" | "--cacert" | "--cert" | "--key" | "-x" | "--proxy" | "--retry" => {
                    value(&mut i);
                }
                flag if flag.starts_with('-') => {
                    // `-XPOST`, `-HName: value`, `-d{...}` written without a space.
                    if let Some(rest) = flag.strip_prefix("-X") {
                        method = Some(rest.to_ascii_uppercase());
                    } else if let Some((name, v)) = flag.strip_prefix("-H").and_then(|h| h.split_once(':')) {
                        headers.push((name.trim().to_string(), v.trim().to_string()));
                    } else if let Some(rest) = flag.strip_prefix("-d").filter(|r| !r.is_empty()) {
                        data.push(rest.to_string());
                    }
                }
                other => {
                    if url.is_none() {
                        url = Some(other.to_string());
                    }
                }
            }
            i += 1;
        }
        let Some(raw_url) = url else {
            notes.push(format!("command {} has no URL and was skipped", index + 1));
            continue;
        };
        let with_scheme = if raw_url.contains("://") {
            raw_url.clone()
        } else {
            format!("http://{raw_url}")
        };
        let Some((host, path, mut query)) = split_url(&with_scheme) else {
            notes.push(format!("command {}: `{raw_url}` is not a URL and was skipped", index + 1));
            continue;
        };
        if !hosts.contains(&host) {
            hosts.push(host);
        }
        let content_type = headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case("content-type"))
            .map(|(_, v)| v.to_ascii_lowercase())
            .unwrap_or_else(|| if json_flag { "application/json".to_string() } else { String::new() });
        let joined = data.join("&");
        let (body, body_text) = if get {
            for pair in joined.split('&').filter(|p| !p.is_empty()) {
                let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
                query.push((k.to_string(), v.to_string()));
            }
            (None, None)
        } else {
            body_from(&joined, &content_type)
        };
        let method = method.unwrap_or_else(|| {
            if !data.is_empty() && !get {
                "POST".to_string()
            } else {
                "GET".to_string()
            }
        });
        out.push(Imported {
            name: format!("{method} {path}"),
            method,
            path,
            credentialed: carried || headers.iter().any(|(name, _)| is_credential(name)) || carried_in_the_address(&with_scheme, &query),
            query,
            headers: keep_headers(headers, &mut dropped),
            body,
            body_text,
            status: None,
            content_type: None,
            response: None,
        });
    }
    if out.is_empty() {
        return Err(ConfigError::new("no `curl` command found").hint("paste one command per request; each must start with `curl`"));
    }
    if hosts.len() > 1 {
        notes.push(format!(
            "the commands address {} hosts ({}); every request will be sent to the baseline and the candidate you configure",
            hosts.len(),
            hosts.join(", ")
        ));
    }
    if !dropped.is_empty() {
        notes.push(format!(
            "credentials were not imported ({}); set `auth` for each environment instead",
            dropped.join(", ")
        ));
    }
    Ok((out, notes))
}

// ───────────────────────────── writing scenarios ─────────────────────────────

fn slug(text: &str) -> String {
    let mut out = String::new();
    for c in text.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    out.trim_end_matches('-').to_string()
}

/// A value that identifies something: long enough, or numeric enough, not to appear by accident.
fn identifier_text(value: &Value) -> Option<String> {
    match value {
        Value::String(s) if s.len() >= 4 && s.len() <= 128 && !s.contains(' ') => Some(s.clone()),
        Value::Number(n) if n.as_u64().is_some_and(|n| n >= 1000) => Some(n.to_string()),
        _ => None,
    }
}

/// Identifiers in a recorded response: members named `id`, `…_id`, `…Id` or `uuid`, at the
/// top level and one level down.
fn recorded_identifiers(response: &Value) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let named = |key: &str| {
        let lower = key.to_ascii_lowercase();
        lower == "id" || lower == "uuid" || lower.ends_with("_id") || key.ends_with("Id") || key.ends_with("ID")
    };
    let mut visit = |prefix: &str, object: &Map<String, Value>| {
        for (key, value) in object {
            if named(key) {
                if let Some(text) = identifier_text(value) {
                    out.push((format!("{prefix}.{key}"), text));
                }
            }
        }
    };
    if let Some(object) = response.as_object() {
        visit("$", object);
        for (key, value) in object {
            if let Some(inner) = value.as_object() {
                visit(&format!("$.{key}"), inner);
            }
        }
    }
    out
}

fn replace_in_value(value: &mut Value, needle: &str, template: &str) -> bool {
    match value {
        Value::String(s) if s == needle => {
            *s = template.to_string();
            true
        }
        Value::Number(n) if n.to_string() == needle => {
            *value = Value::String(template.to_string());
            true
        }
        Value::Array(items) => items
            .iter_mut()
            .fold(false, |hit, item| replace_in_value(item, needle, template) | hit),
        Value::Object(map) => map
            .values_mut()
            .fold(false, |hit, item| replace_in_value(item, needle, template) | hit),
        _ => false,
    }
}

/// Replaces a recorded identifier wherever a request uses it. Returns whether it did.
fn use_identifier(request: &mut Imported, needle: &str, variable: &str) -> bool {
    let template = format!("{{{{{variable}}}}}");
    let mut hit = false;
    let segments: Vec<String> = request
        .path
        .split('/')
        .map(|segment| {
            if segment == needle {
                hit = true;
                template.clone()
            } else {
                segment.to_string()
            }
        })
        .collect();
    request.path = segments.join("/");
    for (_, value) in &mut request.query {
        if value == needle {
            *value = template.clone();
            hit = true;
        }
    }
    if let Some(body) = request.body.as_mut() {
        hit |= replace_in_value(body, needle, &template);
    }
    hit
}

fn request_yaml(request: &Imported) -> Value {
    let mut out = Map::new();
    out.insert("method".into(), json!(request.method));
    out.insert("path".into(), json!(request.path));
    if !request.query.is_empty() {
        let mut query = Map::new();
        for (k, v) in &request.query {
            query.insert(k.clone(), json!(v));
        }
        out.insert("query".into(), Value::Object(query));
    }
    if !request.headers.is_empty() {
        let mut headers = Map::new();
        for (k, v) in &request.headers {
            headers.insert(k.clone(), json!(v));
        }
        out.insert("headers".into(), Value::Object(headers));
    }
    if let Some(body) = &request.body {
        out.insert("body".into(), body.clone());
    }
    if let Some(text) = &request.body_text {
        out.insert("body_text".into(), json!(text));
    }
    Value::Object(out)
}

/// What the recording saw in answer: the status and the media type, nothing of the content.
fn recorded_yaml(request: &Imported) -> Option<Value> {
    let mut out = Map::new();
    if let Some(status) = request.status {
        out.insert("status".into(), json!(status));
    }
    if let Some(kind) = &request.content_type {
        out.insert("type".into(), json!(kind));
    }
    (!out.is_empty()).then_some(Value::Object(out))
}

fn to_yaml(value: &Value, header: &str) -> String {
    format!("{header}{}", serde_yaml_ng::to_string(value).unwrap_or_default())
}

/// Turns imported requests into scenario files.
///
/// Requests that reuse an identifier a recorded response returned become one workflow:
/// the creating request first, then the requests that use what it created, in recorded
/// order, with the identifier extracted and substituted. Each environment then works
/// with its own identifier instead of one recorded somewhere else. Everything else
/// becomes a stand-alone request.
pub fn write(mut requests: Vec<Imported>, origin: &str, mut notes: Vec<String>) -> Outcome {
    let mut used = vec![false; requests.len()];
    let mut workflows: Vec<Value> = Vec::new();
    let mut variables = 0usize;

    for creator in 0..requests.len() {
        if used[creator] || matches!(requests[creator].method.as_str(), "GET" | "HEAD" | "DELETE") {
            continue;
        }
        // Follow the identifiers outwards: what the first request created, what was created
        // with that, and so on. Every request that uses one of them joins the workflow.
        let mut members: Vec<usize> = vec![creator];
        let mut extracts: IndexMap<usize, Map<String, Value>> = IndexMap::new();
        let mut cursor = 0;
        while cursor < members.len() {
            let current = members[cursor];
            cursor += 1;
            let creates = !matches!(requests[current].method.as_str(), "GET" | "HEAD" | "DELETE");
            let Some(response) = requests[current].response.clone().filter(|_| creates) else {
                continue;
            };
            for (pointer, text) in recorded_identifiers(&response) {
                let stem = slug(pointer.trim_start_matches("$.")).replace('-', "_");
                let variable = format!("{}_{}", if stem.is_empty() { "id".to_string() } else { stem }, variables + 1);
                let mut hit = false;
                for later in (current + 1)..requests.len() {
                    if used[later] {
                        continue;
                    }
                    if use_identifier(&mut requests[later], &text, &variable) {
                        hit = true;
                        if !members.contains(&later) {
                            members.push(later);
                        }
                    }
                }
                if hit {
                    variables += 1;
                    extracts.entry(current).or_default().insert(variable, json!(pointer));
                }
            }
            // Keep recorded order, so a step never runs before the one that made what it needs.
            members[cursor..].sort_unstable();
        }
        if members.len() < 2 {
            continue;
        }
        members.sort_unstable();
        let steps: Vec<Value> = members
            .iter()
            .map(|index| {
                let mut step = Map::new();
                step.insert("request".into(), request_yaml(&requests[*index]));
                if let Some(recorded) = recorded_yaml(&requests[*index]) {
                    step.insert("recorded".into(), recorded);
                }
                if let Some(extract) = extracts.get(index) {
                    step.insert("extract".into(), Value::Object(extract.clone()));
                }
                Value::Object(step)
            })
            .collect();
        for index in &members {
            used[*index] = true;
        }
        let mut workflow = json!({
            "name": format!("{} and what follows", requests[creator].name),
            "tags": ["imported"],
            "steps": steps,
        });
        if members.iter().any(|index| requests[*index].credentialed) {
            workflow["credentials"] = json!(true);
        }
        workflows.push(workflow);
    }

    let mut names: Vec<String> = Vec::new();
    let mut stand_alone: Vec<Value> = Vec::new();
    for (index, request) in requests.iter().enumerate() {
        if used[index] {
            continue;
        }
        // Names are identifiers; make repeats distinguishable.
        let mut name = request.name.clone();
        if !request.query.is_empty() {
            name.push_str(&format!(
                " ?{}",
                request.query.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>().join("&")
            ));
        }
        let mut unique = name.clone();
        let mut n = 2;
        while names.contains(&unique) {
            unique = format!("{name} ({n})");
            n += 1;
        }
        names.push(unique.clone());
        let mut item = Map::new();
        item.insert("name".into(), json!(unique));
        if let Value::Object(fields) = request_yaml(request) {
            item.extend(fields);
        }
        item.insert("tags".into(), json!(["imported"]));
        if request.credentialed {
            item.insert("credentials".into(), json!(true));
        }
        if let Some(recorded) = recorded_yaml(request) {
            item.insert("recorded".into(), recorded);
        }
        stand_alone.push(Value::Object(item));
    }

    // Names of workflows must be unique too.
    let mut seen: Vec<String> = Vec::new();
    for workflow in &mut workflows {
        let base = workflow["name"].as_str().unwrap_or_default().to_string();
        let mut unique = base.clone();
        let mut n = 2;
        while seen.contains(&unique) {
            unique = format!("{base} ({n})");
            n += 1;
        }
        seen.push(unique.clone());
        workflow["name"] = json!(unique);
    }

    let recorded_ids = requests
        .iter()
        .enumerate()
        .filter(|(index, request)| {
            !used[*index]
                && request
                    .path
                    .split('/')
                    .any(|s| s.len() >= 8 && s.chars().any(|c| c.is_ascii_digit()))
        })
        .count();
    if recorded_ids > 0 {
        notes.push(format!(
            "{recorded_ids} request{} name a specific resource in the path; they only compare real behaviour if that resource exists in both environments",
            if recorded_ids == 1 { "" } else { "s" }
        ));
    }

    let header = format!("# Imported from {origin}. Edit freely: this is an ordinary Parity file.\n# Credentials were left out on purpose; set `auth` for each environment in parity.yaml.\n");
    Outcome {
        requests: stand_alone.len(),
        workflows: workflows.len(),
        requests_yaml: (!stand_alone.is_empty()).then(|| to_yaml(&json!({ "requests": stand_alone }), &header)),
        workflows_yaml: (!workflows.is_empty()).then(|| to_yaml(&json!({ "workflows": workflows }), &header)),
        notes,
    }
}

// ───────────────────────────── Swagger 2 ─────────────────────────────

fn rewrite_swagger_refs(value: &mut Value) {
    match value {
        Value::Object(map) => {
            if let Some(Value::String(reference)) = map.get_mut("$ref") {
                for (from, to) in [
                    ("#/definitions/", "#/components/schemas/"),
                    ("#/parameters/", "#/components/parameters/"),
                    ("#/responses/", "#/components/responses/"),
                ] {
                    if let Some(rest) = reference.strip_prefix(from) {
                        *reference = format!("{to}{rest}");
                        break;
                    }
                }
            }
            for child in map.values_mut() {
                rewrite_swagger_refs(child);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(rewrite_swagger_refs),
        _ => {}
    }
}

/// Converts a Swagger 2.0 document into the OpenAPI 3 shape the generator reads: body
/// parameters become request bodies, `definitions` become component schemas, response
/// schemas move under `content`, and `basePath` is folded into the paths. Only what
/// generation uses is converted; form uploads and security definitions are left out.
pub fn swagger2_to_openapi3(mut root: Value) -> Result<Value, ConfigError> {
    if !root.get("swagger").and_then(Value::as_str).is_some_and(|v| v.starts_with("2.")) {
        return Err(ConfigError::new("not a Swagger 2.0 document"));
    }
    rewrite_swagger_refs(&mut root);
    let base = root
        .get("basePath")
        .and_then(Value::as_str)
        .map(|b| b.trim_end_matches('/').to_string())
        .filter(|b| !b.is_empty() && b != "/")
        .unwrap_or_default();

    let convert_param = |param: &Value| -> Value {
        // In OpenAPI 3 the type of a parameter lives under `schema`.
        let Some(object) = param.as_object() else { return param.clone() };
        if object.contains_key("$ref") || object.contains_key("schema") {
            return param.clone();
        }
        let mut out = Map::new();
        let mut schema = Map::new();
        for (key, value) in object {
            match key.as_str() {
                "name" | "in" | "required" | "description" => {
                    out.insert(key.clone(), value.clone());
                }
                "x-example" => {
                    out.insert("example".into(), value.clone());
                }
                _ => {
                    schema.insert(key.clone(), value.clone());
                }
            }
        }
        out.insert("schema".into(), Value::Object(schema));
        Value::Object(out)
    };
    // `produces` names the media types of an operation's answers. It is carried beside each
    // response as `x-parity-produces`, and `content` stays what it was (a response with a
    // schema is listed as JSON, one without lists nothing), so nothing that reads `content`
    // sees a different document. What the answer is expected to be is read from the two
    // together: a response without a schema declares no content of its own in Swagger 2, yet
    // many descriptions leave the schema out of answers that have content, so for those the
    // types say what the content is if there is any.
    let produced = |operation: Option<&Value>| -> Vec<Value> {
        operation
            .and_then(|operation| operation.get("produces"))
            .or_else(|| root.get("produces"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|kind| kind.is_string())
            .cloned()
            .collect()
    };
    let convert_response = |response: &Value, produces: &[Value]| -> Value {
        let Some(object) = response.as_object() else {
            return response.clone();
        };
        let mut out = Map::new();
        out.insert("description".into(), object.get("description").cloned().unwrap_or(json!("")));
        if let Some(schema) = object.get("schema") {
            out.insert("content".into(), json!({ "application/json": { "schema": schema } }));
        }
        if !produces.is_empty() {
            out.insert("x-parity-produces".into(), Value::Array(produces.to_vec()));
        }
        if object.contains_key("$ref") {
            return response.clone();
        }
        Value::Object(out)
    };
    let convert_operation = |operation: &Value| -> Value {
        let Some(object) = operation.as_object() else {
            return operation.clone();
        };
        let mut out = Map::new();
        let mut parameters = Vec::new();
        for (key, value) in object {
            match key.as_str() {
                "parameters" => {
                    for param in value.as_array().into_iter().flatten() {
                        match param.get("in").and_then(Value::as_str) {
                            Some("body") => {
                                let mut media = Map::new();
                                media.insert("schema".into(), param.get("schema").cloned().unwrap_or(json!({})));
                                if let Some(example) = param.get("x-example") {
                                    media.insert("example".into(), example.clone());
                                }
                                out.insert(
                                    "requestBody".into(),
                                    json!({ "required": param.get("required").cloned().unwrap_or(json!(false)), "content": { "application/json": media } }),
                                );
                            }
                            Some("formData") => {}
                            _ => parameters.push(convert_param(param)),
                        }
                    }
                }
                "responses" => {
                    let produces = produced(Some(operation));
                    let converted: Map<String, Value> = value
                        .as_object()
                        .into_iter()
                        .flatten()
                        .map(|(code, response)| (code.clone(), convert_response(response, &produces)))
                        .collect();
                    out.insert("responses".into(), Value::Object(converted));
                }
                "consumes" | "produces" | "schemes" => {}
                _ => {
                    out.insert(key.clone(), value.clone());
                }
            }
        }
        if !parameters.is_empty() {
            out.insert("parameters".into(), Value::Array(parameters));
        }
        Value::Object(out)
    };

    let mut paths = Map::new();
    for (path, item) in root.get("paths").and_then(Value::as_object).into_iter().flatten() {
        let mut converted = Map::new();
        for (key, value) in item.as_object().into_iter().flatten() {
            match key.as_str() {
                "parameters" => {
                    let shared: Vec<Value> = value
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|p| !matches!(p.get("in").and_then(Value::as_str), Some("body") | Some("formData")))
                        .map(convert_param)
                        .collect();
                    converted.insert(key.clone(), Value::Array(shared));
                }
                "get" | "put" | "post" | "delete" | "patch" | "head" | "options" => {
                    converted.insert(key.clone(), convert_operation(value));
                }
                _ => {
                    converted.insert(key.clone(), value.clone());
                }
            }
        }
        paths.insert(format!("{base}{path}"), Value::Object(converted));
    }

    let mut components = Map::new();
    if let Some(definitions) = root.get("definitions") {
        components.insert("schemas".into(), definitions.clone());
    }
    if let Some(parameters) = root.get("parameters").and_then(Value::as_object) {
        components.insert(
            "parameters".into(),
            Value::Object(parameters.iter().map(|(k, v)| (k.clone(), convert_param(v))).collect()),
        );
    }
    if let Some(responses) = root.get("responses").and_then(Value::as_object) {
        components.insert(
            "responses".into(),
            Value::Object(
                responses
                    .iter()
                    .map(|(k, v)| (k.clone(), convert_response(v, &produced(None))))
                    .collect(),
            ),
        );
    }
    let mut converted = json!({
        "openapi": "3.0.3",
        "info": root.get("info").cloned().unwrap_or(json!({ "title": "API", "version": "1" })),
        "paths": paths,
        "components": components,
    });
    // Which operations need credentials is written the same way in both versions, at the
    // root and on an operation, and is kept: it says which operations to ask first when the
    // credentials are checked. (The schemes themselves are not converted; nothing reads them.)
    if let Some(security) = root.get("security") {
        converted["security"] = security.clone();
    }
    Ok(converted)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn files_are_recognised_by_content() {
        assert_eq!(detect("openapi: 3.0.3\npaths: {}\n"), Some(Kind::OpenApi3));
        assert_eq!(detect("{\"swagger\": \"2.0\", \"paths\": {}}"), Some(Kind::Swagger2));
        assert_eq!(detect("{\"log\": {\"entries\": []}}"), Some(Kind::Har));
        assert_eq!(
            detect("{\"info\": {\"schema\": \"https://schema.getpostman.com/json/collection/v2.1.0/collection.json\"}, \"item\": []}"),
            Some(Kind::Postman)
        );
        assert_eq!(detect("# my calls\ncurl https://api.example.test/orders\n"), Some(Kind::Curl));
        assert_eq!(detect("requests:\n  - name: a\n    path: /a\n"), Some(Kind::Requests));
        assert_eq!(detect("hello"), None);
    }

    #[test]
    fn curl_commands_become_requests_without_their_credentials() {
        let text = r#"
# list
curl -s 'https://api.example.test/v1/orders?limit=2&status=open' -H 'Accept: application/json' -H 'Authorization: Bearer live-secret-token'

curl -X POST https://api.example.test/v1/orders \
  -H "Content-Type: application/json" \
  -H "X-Tenant: acme" \
  -H "X-Api-Key: k-123456" \
  --data-raw '{"customer_id": "cus_1", "items": [{"sku": "A \"quoted\" one", "quantity": 2}]}'

curl -G https://api.example.test/v1/search -d q=books -d limit=5 -u admin:hunter2
curl --json '{"a":1}' api.example.test/v1/things
"#;
        let (requests, notes) = from_curl(text).unwrap();
        assert_eq!(requests.len(), 4);
        assert_eq!((requests[0].method.as_str(), requests[0].path.as_str()), ("GET", "/v1/orders"));
        assert_eq!(
            requests[0].query,
            vec![("limit".into(), "2".into()), ("status".into(), "open".into())]
        );
        assert!(requests[0].headers.is_empty(), "{:?}", requests[0].headers);
        assert_eq!(requests[1].method, "POST");
        assert_eq!(requests[1].headers, vec![("X-Tenant".to_string(), "acme".to_string())]);
        assert_eq!(requests[1].body.as_ref().unwrap()["items"][0]["sku"], json!("A \"quoted\" one"));
        assert_eq!((requests[2].method.as_str(), requests[2].query.len()), ("GET", 2));
        assert_eq!((requests[3].method.as_str(), requests[3].path.as_str()), ("POST", "/v1/things"));
        let all = format!(
            "{requests:?} {}",
            write(requests.clone(), "calls.sh", notes.clone()).requests_yaml.unwrap()
        );
        for secret in ["live-secret-token", "k-123456", "hunter2"] {
            assert!(!all.contains(secret), "{secret} was imported");
        }
        assert!(notes.iter().any(|n| n.contains("credentials were not imported")), "{notes:?}");
    }

    fn har(entries: Value) -> String {
        json!({ "log": { "version": "1.2", "entries": entries } }).to_string()
    }

    fn entry(method: &str, url: &str, body: Option<Value>, status: u16, response: Value) -> Value {
        json!({
            "request": {
                "method": method,
                "url": url,
                "headers": [
                    { "name": "Cookie", "value": "session=abcdef123456" },
                    { "name": "Authorization", "value": "Bearer recorded-secret" },
                    { "name": "User-Agent", "value": "Mozilla/5.0" },
                    { "name": "X-Client-Version", "value": "7" }
                ],
                "postData": body.map(|b| json!({ "mimeType": "application/json", "text": b.to_string() })),
            },
            "response": { "status": status, "content": { "mimeType": "application/json", "text": response.to_string() } }
        })
    }

    #[test]
    fn a_recording_becomes_requests_and_workflows_that_use_their_own_identifiers() {
        let text = har(json!([
            { "request": { "method": "GET", "url": "https://app.example.test/main.js", "headers": [] }, "response": { "status": 200, "content": { "mimeType": "application/javascript" } } },
            entry("GET", "https://api.example.test/products?limit=5", None, 200, json!({"items": []})),
            entry("GET", "https://api.example.test/products?limit=5", None, 200, json!({"items": []})),
            entry("POST", "https://api.example.test/orders", Some(json!({"sku": "BOOK-1"})), 201, json!({"id": "ord_7f3a91", "status": "pending"})),
            entry("POST", "https://api.example.test/orders/ord_7f3a91/discount", Some(json!({"code": "TEN"})), 200, json!({"applied": true})),
            entry("GET", "https://api.example.test/orders/ord_7f3a91", None, 200, json!({"id": "ord_7f3a91"})),
            entry("GET", "https://telemetry.example.test/v1/ping", None, 200, json!({"ok": true})),
        ]));
        let (requests, notes) = from_har(&text, None).unwrap();
        assert_eq!(
            requests.len(),
            4,
            "the script, the duplicate and the other host are left out: {requests:?}"
        );
        assert!(requests
            .iter()
            .all(|r| r.headers == vec![("X-Client-Version".to_string(), "7".to_string())]));
        let out = write(requests, "session.har", notes);
        assert_eq!((out.requests, out.workflows), (1, 1));
        let workflows = out.workflows_yaml.unwrap();
        assert!(
            !workflows.contains("ord_7f3a91"),
            "a recorded identifier must not be replayed:\n{workflows}"
        );
        assert!(
            workflows.contains("/orders/{{id_1}}/discount") && workflows.contains("/orders/{{id_1}}"),
            "{workflows}"
        );
        // The files are ones Parity reads.
        let parsed = crate::scenario::parse_workflows(&workflows, std::path::Path::new("w.yaml"), "w.yaml").unwrap();
        assert_eq!(parsed[0].steps.len(), 3);
        assert_eq!(parsed[0].state_verified(), Some(true));
        let requests = crate::scenario::parse_requests(&out.requests_yaml.unwrap(), std::path::Path::new("r.yaml"), "r.yaml").unwrap();
        assert_eq!(requests.len(), 1);
        for secret in ["recorded-secret", "abcdef123456"] {
            assert!(!workflows.contains(secret));
        }
        assert!(out.notes.iter().any(|n| n.contains("credentials were not imported")));
        assert!(out.notes.iter().any(|n| n.contains("2 hosts")), "{:?}", out.notes);
    }

    #[test]
    fn swagger_2_is_converted_to_what_the_generator_reads() {
        let swagger: Value = serde_yaml_ng::from_str(
            r##"
swagger: "2.0"
info: { title: Inventory, version: "1" }
basePath: /api/v1
paths:
  /items:
    post:
      parameters:
        - in: body
          name: body
          required: true
          schema: { $ref: "#/definitions/Item" }
      responses:
        "201": { description: created, schema: { $ref: "#/definitions/Item" } }
  /items/{itemId}:
    parameters:
      - { name: itemId, in: path, required: true, type: string }
    get:
      parameters:
        - { name: expand, in: query, type: string, enum: [stock, none] }
      responses:
        "200": { description: ok, schema: { $ref: "#/definitions/Item" } }
definitions:
  Item:
    type: object
    required: [name]
    properties:
      id: { type: string }
      name: { type: string, example: Widget }
      quantity: { type: integer, minimum: 0, example: 3 }
"##,
        )
        .unwrap();
        let converted = swagger2_to_openapi3(swagger).unwrap();
        let scenarios = super::super::openapi::generate(
            &converted,
            "swagger.yaml",
            &crate::config::Generation::default(),
            &super::super::openapi::Filter::default(),
            &[],
        )
        .unwrap();
        let ids: Vec<&str> = scenarios.iter().map(|s| s.id.as_str()).collect();
        assert!(ids.contains(&"openapi:POST /api/v1/items#valid"), "{ids:?}");
        assert!(
            ids.contains(&"openapi:GET /api/v1/items/{itemId}#invalid_enum:query.expand"),
            "{ids:?}"
        );
        let read = scenarios
            .iter()
            .find(|s| s.id == "openapi:GET /api/v1/items/{itemId}#valid")
            .unwrap();
        assert_eq!(read.setup.len(), 1, "the item is created first");
        match &read.setup[0].request.body {
            crate::scenario::Body::Json(body) => assert_eq!((&body["name"], &body["quantity"]), (&json!("Widget"), &json!(3))),
            other => panic!("{other:?}"),
        }
    }
}
