//! Optional upload of a finished (already redacted) report to a hosted Parity workspace.
//!
//! Nothing in the engine requires this. The hosted service receives results;
//! it never receives credentials for, or network access to, the APIs under test.

use crate::report::Report;
use std::time::Duration;

#[derive(Debug)]
pub struct Uploaded {
    pub run_url: Option<String>,
    pub duplicate: bool,
}

pub async fn upload(report: &Report, api_url: &str, token: &str) -> Result<Uploaded, String> {
    let base = api_url.trim_end_matches('/');
    let parsed = url::Url::parse(base).map_err(|e| format!("`{base}` is not a valid URL: {e}"))?;
    if parsed.scheme() != "https" && !crate::config::is_local_url(base) {
        return Err("refusing to send a project token over plain HTTP to a non-local host".to_string());
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!("parity/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| e.to_string())?;
    let body = serde_json::to_vec(report).map_err(|e| e.to_string())?;
    let response = client
        .post(format!("{base}/api/v1/ingest"))
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .header("idempotency-key", report.run.id.as_str())
        .body(body)
        .send()
        .await
        .map_err(|e| format!("could not reach {base}: {}", e.without_url()))?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    let json: serde_json::Value = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
    if !status.is_success() {
        let message = json
            .pointer("/error/message")
            .and_then(|v| v.as_str())
            .unwrap_or("no further detail");
        return Err(match status.as_u16() {
            401 | 403 => format!("the project token was rejected ({status}): {message}"),
            402 => format!("the workspace plan does not allow this upload: {message}"),
            413 => format!(
                "the report is too large for the hosted service: {message}. The local report is unaffected. \
                 To upload, compare fewer scenarios in one run (--filter or --tag)"
            ),
            429 => "rate limited by the hosted service; try again shortly".to_string(),
            _ => format!("upload failed ({status}): {message}"),
        });
    }
    Ok(Uploaded {
        run_url: json.pointer("/run/url").and_then(|v| v.as_str()).map(|s| s.to_string()),
        duplicate: json.get("duplicate").and_then(|v| v.as_bool()).unwrap_or(false),
    })
}
