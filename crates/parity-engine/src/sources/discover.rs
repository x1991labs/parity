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
pub const LOCATIONS: [&str; 33] = [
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
    "/spec.json",
    "/api/spec.json",
    // Servers whose whole surface is generated (PostgREST and the like) describe themselves
    // at their root. Last, because for everything else the root is a welcome page.
    "/",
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
    /// The description says the API has authentication (a security scheme, or a security
    /// requirement). Fetched without credentials, such a description may list only what an
    /// anonymous caller is allowed to see.
    pub secured: bool,
}

/// What asking a server for its description turned up.
#[derive(Debug, Clone, Default)]
pub struct Survey {
    pub found: Option<Discovered>,
    /// Conventional locations that answered 401 or 403: something is there, for a caller with
    /// credentials.
    pub gated: Vec<String>,
    /// How many locations were asked.
    pub asked: usize,
}

/// Whether a description declares authentication.
pub fn declares_security(text: &str) -> bool {
    let Ok(value) = serde_yaml_ng::from_str::<Value>(text) else {
        return false;
    };
    let non_empty = |v: Option<&Value>| match v {
        Some(Value::Object(o)) => !o.is_empty(),
        Some(Value::Array(a)) => !a.is_empty(),
        _ => false,
    };
    non_empty(value.pointer("/components/securitySchemes"))
        || non_empty(value.get("securityDefinitions"))
        || non_empty(value.get("security"))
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
    Ok(survey(base, headers, timeout).await?.found)
}

/// The client every request for a description is sent with, to the server `address` names.
fn client_for(address: &str, timeout: Duration) -> Result<reqwest::Client, ConfigError> {
    let parsed = url::Url::parse(address).map_err(|e| ConfigError::new(format!("`{address}` is not a URL: {e}")))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(ConfigError::new(format!(
            "`{}` must be an http or https URL",
            crate::redact::display_address(address)
        )));
    }
    // Redirects are followed only within the server that was named. The request carries the
    // environment's credentials, and a custom header such as an API key would otherwise be
    // sent to wherever a redirect points.
    let origin = (
        parsed.scheme().to_string(),
        parsed.host_str().map(str::to_string),
        parsed.port_or_known_default(),
    );
    reqwest::Client::builder()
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
        .map_err(|e| ConfigError::new(format!("cannot create an HTTP client: {e}")))
}

/// Reads the description at exactly `url`: an address somebody gave for it, where [`survey`]
/// asks a server at the conventional ones. The same client, so `headers` (credentials
/// included) go to the server named and nowhere a redirect points. An answer that is not an
/// API description is an error that says what the answer was.
pub async fn fetch(url: &str, headers: &[(String, String)], timeout: Duration) -> Result<Discovered, ConfigError> {
    let client = client_for(url, timeout)?;
    let shown = crate::redact::display_address(url);
    let mut request = client
        .get(url)
        .header("accept", "application/json, application/yaml, text/yaml, */*");
    for (name, value) in headers {
        request = request.header(name.as_str(), value.as_str());
    }
    let response = request
        .send()
        .await
        .map_err(|_| ConfigError::new(format!("{shown} did not answer")))?;
    let status = response.status();
    if matches!(status.as_u16(), 401 | 403) {
        return Err(ConfigError::new(format!("{shown} asked for credentials ({})", status.as_u16())));
    }
    if !status.is_success() {
        return Err(ConfigError::new(format!("{shown} answered {}, not a document", status.as_u16())));
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|_| ConfigError::new(format!("the answer of {shown} could not be read to its end")))?;
    if bytes.len() > MAX_BYTES {
        return Err(ConfigError::new(format!(
            "what {shown} returned is larger than {} MB",
            MAX_BYTES / (1024 * 1024)
        )));
    }
    let text = String::from_utf8(bytes.to_vec()).map_err(|_| ConfigError::new(format!("what {shown} returned is not text")))?;
    let (swagger2, operations) =
        recognise(&text).ok_or_else(|| ConfigError::new(format!("what {shown} returned is not an OpenAPI 3 or Swagger 2 document")))?;
    // The place on the server, without the query: a key may travel there.
    let location = url::Url::parse(url).map(|parsed| parsed.path().to_string()).unwrap_or_default();
    Ok(Discovered {
        location,
        extension: if text.trim_start().starts_with('{') { "json" } else { "yaml" },
        secured: declares_security(&text),
        text,
        swagger2,
        operations,
    })
}

/// [`discover`], also saying where the server asked for credentials.
pub async fn survey(base: &str, headers: &[(String, String)], timeout: Duration) -> Result<Survey, ConfigError> {
    let client = client_for(base, timeout)?;
    let root = base.trim_end_matches('/');
    let reachable = std::cell::Cell::new(false);
    let gated: std::cell::RefCell<Vec<String>> = std::cell::RefCell::new(Vec::new());
    let asked = std::cell::Cell::new(0usize);
    let fetch = |target: String, accept: &'static str| {
        let shown = target[root.len().min(target.len())..].to_string();
        let mut request = client.get(target).header("accept", accept);
        for (name, value) in headers {
            request = request.header(name.as_str(), value.as_str());
        }
        let (reachable, gated, asked) = (&reachable, &gated, &asked);
        async move {
            asked.set(asked.get() + 1);
            let response = request.send().await.ok()?;
            reachable.set(true);
            if matches!(response.status().as_u16(), 401 | 403) {
                gated.borrow_mut().push(shown);
            }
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
            secured: declares_security(&text),
            text,
            swagger2,
            operations,
        })
    };
    let finish = |found: Option<Discovered>| Survey {
        found,
        gated: gated.borrow().clone(),
        asked: asked.get(),
    };
    for location in LOCATIONS {
        let Some(text) = fetch(format!("{root}{location}"), "application/json, application/yaml, text/yaml, */*").await else {
            continue;
        };
        if let Some(found) = describe(location.to_string(), text) {
            return Ok(finish(Some(found)));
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
                return Ok(finish(Some(found)));
            }
        }
    }
    if !reachable.get() {
        return Err(ConfigError::new(format!("{} did not answer", crate::redact::display_address(base)))
            .hint("start the baseline first, or pass --no-discover"));
    }
    Ok(finish(None))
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
    fn a_description_that_declares_authentication_is_noticed() {
        assert!(declares_security(
            "openapi: 3.0.0\ncomponents:\n  securitySchemes:\n    token: { type: http, scheme: bearer }\npaths: {}\n"
        ));
        assert!(declares_security(
            "{\"swagger\":\"2.0\",\"securityDefinitions\":{\"k\":{\"type\":\"apiKey\"}},\"paths\":{}}"
        ));
        assert!(declares_security("openapi: 3.0.0\nsecurity: [{ token: [] }]\npaths: {}\n"));
        assert!(!declares_security(
            "openapi: 3.0.0\ncomponents: { securitySchemes: {} }\npaths: {}\n"
        ));
        assert!(!declares_security("openapi: 3.0.0\npaths: {}\n"));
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
