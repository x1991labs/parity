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

/// Conventional locations, most common first. Each is where some widely used framework or
/// product publishes its description by default.
pub const LOCATIONS: [&str; 30] = [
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
    // ASP.NET Core 9, Quarkus, gin-swagger, Flasgger, Django REST (drf-spectacular, drf-yasg).
    "/openapi/v1.json",
    "/q/openapi",
    "/swagger/doc.json",
    "/apispec_1.json",
    "/api/schema/",
    "/swagger.json/",
    // Versioned prefixes, and products that name the file after the version.
    "/api/v1/openapi.json",
    "/api/v1/swagger.json",
    "/api/v2/openapi.json",
    "/api/v3/openapi.json",
    "/swagger.v1.json",
    "/api/openapi.yaml",
    "/api/openapi",
    "/server/specs/oas",
];

/// Pages that document an API for people. When no conventional location answers, each is
/// read for a link to the description it renders.
const PAGES: [&str; 10] = [
    "/api/swagger",
    "/swagger",
    "/swagger/index.html",
    "/swagger-ui",
    "/swagger-ui/index.html",
    "/docs",
    "/api/docs",
    "/api-docs/",
    "/redoc",
    "/api",
];

/// Quoted strings in a documentation page that look like the address of a description.
/// Same origin only: a page is not allowed to send discovery, and the credentials it carries,
/// somewhere else.
fn linked_descriptions(page: &str, page_url: &url::Url) -> Vec<url::Url> {
    let mut found: Vec<url::Url> = Vec::new();
    for quote in ['"', '\''] {
        for piece in page.split(quote).skip(1).step_by(2) {
            let lower = piece.to_ascii_lowercase();
            let named = ["openapi", "swagger", "api-docs", "apispec", "/schema", "/specs/"]
                .iter()
                .any(|word| lower.contains(word));
            let file = [".json", ".yaml", ".yml"]
                .iter()
                .any(|ext| lower.split(['?', '#']).next().unwrap_or_default().ends_with(ext));
            if piece.len() > 300
                || piece.starts_with('#')
                || piece.contains(char::is_whitespace)
                || piece.contains('<')
                || !(named && (file || !lower.contains('.')))
            {
                continue;
            }
            let Ok(resolved) = page_url.join(piece) else { continue };
            let same_origin = resolved.scheme() == page_url.scheme()
                && resolved.host_str() == page_url.host_str()
                && resolved.port_or_known_default() == page_url.port_or_known_default();
            if same_origin && !found.contains(&resolved) && found.len() < 6 {
                found.push(resolved);
            }
        }
    }
    found
}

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
    // Redirects are followed only within the server that was named. The request carries the
    // environment's credentials, and a custom header such as an API key would otherwise be
    // sent to wherever a redirect points.
    let origin = (
        parsed.scheme().to_string(),
        parsed.host_str().map(str::to_string),
        parsed.port_or_known_default(),
    );
    let client = reqwest::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::custom(move |attempt| {
            let next = attempt.url();
            let same = (
                next.scheme().to_string(),
                next.host_str().map(str::to_string),
                next.port_or_known_default(),
            ) == origin;
            if same && attempt.previous().len() < 3 {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .build()
        .map_err(|e| ConfigError::new(format!("cannot create an HTTP client: {e}")))?;
    let root = base.trim_end_matches('/');
    let reachable = std::cell::Cell::new(false);
    let fetch = |target: String, accept: &'static str| {
        let mut request = client.get(target).header("accept", accept);
        for (name, value) in headers {
            request = request.header(name.as_str(), value.as_str());
        }
        let reachable = &reachable;
        async move {
            let response = request.send().await.ok()?;
            reachable.set(true);
            if !response.status().is_success() {
                return None;
            }
            let bytes = response.bytes().await.ok()?;
            if bytes.len() > MAX_BYTES {
                return None;
            }
            String::from_utf8(bytes.to_vec()).ok()
        }
    };
    let describe = |location: String, text: String| {
        recognise(&text).map(|(swagger2, operations)| Discovered {
            location,
            extension: if text.trim_start().starts_with('{') { "json" } else { "yaml" },
            text,
            swagger2,
            operations,
        })
    };
    for location in LOCATIONS {
        let Some(text) = fetch(format!("{root}{location}"), "application/json, application/yaml, text/yaml, */*").await else {
            continue;
        };
        if let Some(found) = describe(location.to_string(), text) {
            return Ok(Some(found));
        }
    }
    // Nothing at a conventional address: ask the pages people read where the description is.
    for page in PAGES {
        let Ok(page_url) = url::Url::parse(&format!("{root}{page}")) else {
            continue;
        };
        let Some(html) = fetch(page_url.to_string(), "text/html, */*").await else {
            continue;
        };
        for link in linked_descriptions(&html, &page_url) {
            let Some(text) = fetch(link.to_string(), "application/json, application/yaml, text/yaml, */*").await else {
                continue;
            };
            let location = link[url::Position::BeforePath..].to_string();
            if let Some(found) = describe(location, text) {
                return Ok(Some(found));
            }
        }
    }
    if !reachable.get() {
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

    #[test]
    fn a_documentation_page_names_its_description() {
        let page = url::Url::parse("http://api.test:3000/api/swagger").unwrap();
        let html = r#"<script>window.ui = SwaggerUIBundle({ url: "/swagger.v1.json", dom_id: '#swagger-ui' })</script>
            <link href="/assets/swagger.css"> <a href='https://evil.example/openapi.json'>x</a> <a href="openapi/v2.yaml?x=1">y</a>"#;
        let links: Vec<String> = linked_descriptions(html, &page).iter().map(|u| u.to_string()).collect();
        assert_eq!(
            links,
            [
                "http://api.test:3000/swagger.v1.json",
                "http://api.test:3000/api/openapi/v2.yaml?x=1"
            ]
        );
    }
}
