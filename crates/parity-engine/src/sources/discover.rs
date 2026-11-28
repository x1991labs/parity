//! Finding an API description without being told where it is.
//!
//! Frameworks publish their OpenAPI or Swagger document at a handful of
//! conventional addresses. `parity init` asks the baseline for each in turn and
//! keeps the first answer that really is a description. It sends plain GET
//! requests to the server the person named, nothing else, and stops at the first
//! hit.

use crate::config::ConfigError;
use serde_json::Value;
use std::time::Duration;

/// Conventional locations, most common first.
pub const LOCATIONS: [&str; 16] = [
    "/openapi.json",
    "/openapi.yaml",
    "/openapi.yml",
    "/swagger.json",
    "/swagger.yaml",
    "/v3/api-docs",
    "/v2/api-docs",
    "/api-docs",
    "/api/openapi.json",
    "/api/swagger.json",
    "/api/docs/openapi.json",
    "/docs/openapi.json",
    "/swagger/v1/swagger.json",
    "/api/schema",
    "/api-docs.json",
    "/.well-known/openapi.json",
];

const MAX_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct Discovered {
    /// Where it was found, relative to the base URL.
    pub location: String,
    /// The document exactly as served.
    pub text: String,
    pub swagger2: bool,
    pub operations: usize,
    /// `json` or `yaml`, for the file it is saved to.
    pub extension: &'static str,
}

/// Whether a body is an API description, and how many operations it lists.
pub fn recognise(text: &str) -> Option<(bool, usize)> {
    let value: Value = serde_yaml_ng::from_str(text).ok()?;
    let object = value.as_object()?;
    let swagger2 = object.get("swagger").is_some();
    if !swagger2 && !object.get("openapi").and_then(Value::as_str).is_some_and(|v| v.starts_with("3.")) {
        return None;
    }
    let operations = object
        .get("paths")
        .and_then(Value::as_object)
        .map(|paths| {
            paths
                .values()
                .filter_map(Value::as_object)
                .map(|item| {
                    item.keys()
                        .filter(|k| matches!(k.as_str(), "get" | "put" | "post" | "delete" | "patch" | "head" | "options"))
                        .count()
                })
                .sum()
        })
        .unwrap_or(0);
    Some((swagger2, operations))
}

/// Asks `base` for a description at each conventional location. `headers` are the
/// environment's own (credentials included), because many APIs only describe themselves
/// to authenticated callers. Returns `Ok(None)` when none of the locations has one.
pub async fn discover(base: &str, headers: &[(String, String)], timeout: Duration) -> Result<Option<Discovered>, ConfigError> {
    let parsed = url::Url::parse(base).map_err(|e| ConfigError::new(format!("`{base}` is not a URL: {e}")))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(ConfigError::new(format!("`{base}` must be an http or https URL")));
    }
    let client = reqwest::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::limited(3))
        .build()
        .map_err(|e| ConfigError::new(format!("cannot create an HTTP client: {e}")))?;
    let root = base.trim_end_matches('/');
    let mut reachable = false;
    for location in LOCATIONS {
        let mut request = client
            .get(format!("{root}{location}"))
            .header("accept", "application/json, application/yaml, text/yaml, */*");
        for (name, value) in headers {
            request = request.header(name.as_str(), value.as_str());
        }
        let Ok(response) = request.send().await else { continue };
        reachable = true;
        if !response.status().is_success() {
            continue;
        }
        let Ok(bytes) = response.bytes().await else { continue };
        if bytes.len() > MAX_BYTES {
            continue;
        }
        let Ok(text) = String::from_utf8(bytes.to_vec()) else { continue };
        if let Some((swagger2, operations)) = recognise(&text) {
            let extension = if text.trim_start().starts_with('{') { "json" } else { "yaml" };
            return Ok(Some(Discovered {
                location: location.to_string(),
                text,
                swagger2,
                operations,
                extension,
            }));
        }
    }
    if !reachable {
        return Err(ConfigError::new(format!("{base} did not answer")).hint("start the baseline first, or pass --no-discover"));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_api_descriptions_are_recognised() {
        assert_eq!(
            recognise("openapi: 3.1.0\npaths:\n  /a: { get: {}, post: {} }\n  /b: { get: {} }\n"),
            Some((false, 3))
        );
        assert_eq!(recognise("{\"swagger\":\"2.0\",\"paths\":{\"/a\":{\"get\":{}}}}"), Some((true, 1)));
        assert_eq!(recognise("<!doctype html><title>Swagger UI</title>"), None);
        assert_eq!(recognise("{\"status\":\"ok\"}"), None);
    }
}
