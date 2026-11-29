//! Optional upload of a finished (already redacted) report to a hosted Parity workspace.
//!
//! Nothing in the engine requires this. The hosted service receives results;
//! it never receives credentials for, or network access to, the APIs under test.

use crate::redact::REDACTED;
use crate::report::{Disclosure, Exchange, Report};
use serde_json::Value;
use std::time::Duration;

/// The copy of a report that leaves the machine.
///
/// Redaction recognises secrets by name, by known value and by shape, and none of those is
/// proof that a response holds nothing sensitive. So the default is not to send what was not
/// needed: the differences are sent, the bodies and headers they were found in are not.
pub fn disclose(report: &Report, level: Disclosure) -> Report {
    let mut out = report.clone();
    out.run.shared = Some(level);
    if level == Disclosure::Full {
        return out;
    }
    let exchange = |exchange: &mut Option<Exchange>| {
        let Some(exchange) = exchange else { return };
        if let Some(request) = &mut exchange.request {
            request.headers.retain(|name, _| name == "content-type");
            request.body = None;
            request.body_text = None;
        }
        if let Some(response) = &mut exchange.response {
            response.headers.retain(|name, _| name == "content-type");
            response.withheld = response.body.is_some() || response.body_text.is_some() || response.body_bytes > 0;
            response.body = None;
            response.body_text = None;
        }
    };
    // Which resource is which was worked out from the bodies. What it rests on (an email, a
    // name) and the identifiers themselves are body content that is not a difference, so they
    // stay behind: the copy says how many pairs there were, of what, and on what kind of evidence.
    let mut labels: Vec<(String, String)> = Vec::new();
    if let Some(identity) = &mut out.identity {
        for mapping in &mut identity.mappings {
            let reduced = match mapping.label.split_once('[') {
                Some((resource, _)) => format!("{resource}[…]"),
                None => mapping.label.clone(),
            };
            labels.push((std::mem::replace(&mut mapping.label, reduced.clone()), reduced));
            mapping.baseline = Value::String(REDACTED.to_string());
            mapping.candidate = Value::String(REDACTED.to_string());
            mapping.basis = match mapping.evidence {
                crate::identity::Evidence::Explicit => "stated in `identity.map`",
                crate::identity::Evidence::Variable => "an environment variable with a value per environment",
                crate::identity::Evidence::NaturalKey => "a declared natural key",
                crate::identity::Evidence::SemanticKey => "a member that identifies by meaning, unique in its list",
                crate::identity::Evidence::Content => "the whole content, unique in its list",
                crate::identity::Evidence::Derived => "a further identifier of an established resource, seen consistently in two requests",
            }
            .to_string();
        }
        for ambiguity in &mut identity.ambiguous {
            ambiguity.shared = "content that was not uploaded".to_string();
        }
        for conflict in &mut identity.conflicts {
            conflict.value = Value::String(REDACTED.to_string());
            conflict.claims = Vec::new();
            conflict.explanation = "two pieces of evidence disagree about one identifier; it is paired with neither".to_string();
        }
    }
    if level == Disclosure::Outline {
        for suggestion in &mut out.suggestions {
            suggestion.example = None;
        }
    }
    // Longest first, so a label that contains another is replaced whole.
    labels.sort_by_key(|(label, _)| std::cmp::Reverse(label.len()));
    for scenario in &mut out.scenarios {
        if let Some(reason) = &mut scenario.reason {
            for (label, reduced) in &labels {
                if reason.contains(label.as_str()) {
                    *reason = reason.replace(label.as_str(), reduced);
                }
            }
        }
        for step in &mut scenario.steps {
            for difference in &mut step.differences {
                for (label, reduced) in &labels {
                    if difference.message.contains(label.as_str()) {
                        difference.message = difference.message.replace(label.as_str(), reduced);
                    }
                }
            }
            exchange(&mut step.baseline);
            exchange(&mut step.candidate);
            step.extracted = None;
            if level == Disclosure::Outline {
                for difference in &mut step.differences {
                    // Absent stays absent and null stays null: that is the shape of the
                    // difference, not a value anyone returned.
                    for side in [&mut difference.baseline, &mut difference.candidate] {
                        if side.as_ref().is_some_and(|v| !v.is_null()) {
                            *side = Some(Value::String(REDACTED.to_string()));
                        }
                    }
                    difference.delta = None;
                    difference.redacted = true;
                    difference.message = format!("`{}` differs (values were not uploaded).", difference.path);
                }
            }
        }
    }
    out
}

#[derive(Debug)]
pub struct Uploaded {
    pub run_url: Option<String>,
    pub duplicate: bool,
}

pub async fn upload(report: &Report, level: Disclosure, api_url: &str, token: &str) -> Result<Uploaded, String> {
    let report = &disclose(report, level);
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
