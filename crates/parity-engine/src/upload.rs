//! Optional upload of a finished (already redacted) report to a hosted Parity workspace.
//!
//! Nothing in the engine requires this. The hosted service receives results;
//! it never receives credentials for, or network access to, the APIs under test.

use crate::diff::Difference;
use crate::identity::{Ambiguity, Conflict, IdentityReport, Mapping};
use crate::redact::REDACTED;
use crate::report::{
    CredentialCheck, Disclosure, Exchange, ExchangeError, PolicyResult, Preflight, PreflightProbe, Report, RequestRecord, ResponseRecord,
    ScenarioResult, StateReport, StateStep, StepResult,
};
use crate::rules::{AppliedRule, Rule, Suggestion};
use serde_json::Value;
use std::time::Duration;

/// The copy of a report that leaves the machine.
///
/// Redaction recognises secrets by name, by known value and by shape, and none of those is
/// proof that a response holds nothing sensitive. So the default is not to send what was not
/// needed: the differences are sent, the bodies and headers they were found in are not.
///
/// Below `full`, every structure that can hold something an environment returned or a pair
/// was made on is taken apart field by field, with no field left unnamed: a scenario, a step,
/// an exchange, a request, an answer, a difference, the identity report and what is in it,
/// the state report, a proposed rule and an applied one, the verdict, the credential check
/// and its probes. A field added to one of them does not compile here until someone has
/// decided whether it leaves the machine. Three members of a report are passed on whole
/// because the engine or the configuration wrote every word of them: the run's own record
/// (`run`), the counts (`summary`) and the comparison settings (`comparison`).
pub fn disclose(report: &Report, level: Disclosure) -> Report {
    let mut out = report.clone();
    out.run.shared = Some(level);
    if level == Disclosure::Full {
        return out;
    }
    let outline = level == Disclosure::Outline;
    let Report {
        // Written by the engine or by the configuration: no value an environment returned.
        schema: _,
        run: _,
        summary: _,
        comparison: _,
        rules,
        preflight,
        credentials,
        policy,
        identity,
        suggestions,
        state,
        scenarios,
    } = &mut out;
    let labels = match identity {
        Some(identity) => reduce_identity(identity),
        None => Labels::default(),
    };
    // A rule names an operation and a place in its answer, in the project's own words.
    let rule = |rule: &Rule| {
        let Rule {
            id: _,
            kind: _,
            operation: _,
            path: _,
            seconds: _,
            resource: _,
            key: _,
            format: _,
            evidence: _,
            decided: _,
        } = rule;
    };
    for applied in rules.iter() {
        let AppliedRule {
            id: _,
            kind: _,
            operation: _,
            path: _,
            applied: _,
        } = applied;
    }
    for suggestion in suggestions.iter_mut() {
        let Suggestion {
            rule: proposed,
            // Sentences the engine wrote about the rule, and counts.
            semantics: _,
            caution: _,
            disregards: _,
            differences: _,
            scenarios: _,
            would_settle: _,
            example,
        } = suggestion;
        rule(proposed);
        if outline {
            // A proposal's example is the two values of one difference.
            *example = None;
        }
    }
    // The credential check: which operations were asked, and the statuses that answered.
    let probe = |probe: &PreflightProbe| {
        let PreflightProbe {
            request: _,
            with_credentials: _,
            secured: _,
            baseline: _,
            candidate: _,
            // What kind of answer each gave: one word of a fixed list, nothing of the answer.
            baseline_answer: _,
            candidate_answer: _,
        } = probe;
    };
    if let Some(Preflight {
        rejected: _,
        message: _,
        probes,
    }) = preflight
    {
        probes.iter().for_each(probe);
    }
    if let Some(CredentialCheck {
        baseline: _,
        candidate: _,
        // Why nothing was established for an environment: a code of a fixed list.
        baseline_reason: _,
        candidate_reason: _,
        message: _,
        probes,
        requests: _,
    }) = credentials
    {
        probes.iter().for_each(probe);
    }
    let PolicyResult {
        // What the policy is, and what it came to.
        unexpected_changes: _,
        environment_errors: _,
        inconclusive: _,
        unexpected_errors: _,
        verdict: _,
        exit_code: _,
        violations,
        warnings,
    } = policy;
    if let Some(state) = state {
        // The verdict's own sentences quote what preparing the environments said.
        for (printed, reduced) in reduce_state(state, &labels, outline) {
            for sentence in violations.iter_mut().chain(warnings.iter_mut()) {
                if sentence.contains(printed.as_str()) {
                    *sentence = sentence.replace(printed.as_str(), &reduced);
                }
            }
        }
    }
    for scenario in scenarios.iter_mut() {
        let ScenarioResult {
            id: _,
            name: _,
            description: _,
            source: _,
            tags: _,
            outcome: _,
            reason_code: _,
            duration_ms: _,
            mutating: _,
            state_verified: _,
            matched: _,
            // Whether a success rests on a status the step's `expect` names: a fact about
            // the project's own words, like the match class.
            on_named_status: _,
            equivalence: _,
            noise_check: _,
            reason,
            steps,
        } = scenario;
        // What is said of a scenario that both environments answered with a redirect names
        // where the redirect led: a header of the answer. Like every header that is not a
        // difference it stays on the machine, and the sentence goes without it.
        let targets = redirect_targets(steps);
        if let Some(reason) = reason {
            without_targets(reason, &targets);
            labels.text(reason);
        }
        for step in steps.iter_mut() {
            let StepResult {
                id: _,
                name: _,
                phase: _,
                compared: _,
                // The statuses the step's author named with `expect`: the project's own words.
                expected_status: _,
                outcome: _,
                // Counts.
                normalized: _,
                reason,
                baseline,
                candidate,
                differences,
                extracted,
            } = step;
            if let Some(reason) = reason {
                without_targets(reason, &targets);
                labels.text(reason);
            }
            for exchange in [baseline, candidate].into_iter().flatten() {
                reduce_exchange(exchange, &labels);
            }
            for difference in differences.iter_mut() {
                reduce_difference(difference, &labels, outline);
            }
            // Values taken from answers.
            *extracted = None;
        }
    }
    out
}

/// Where the answers of a scenario's steps redirected to, as the report records them: the
/// longest first, so that one that holds another is taken out whole.
fn redirect_targets(steps: &[StepResult]) -> Vec<String> {
    let mut targets: Vec<String> = steps
        .iter()
        .flat_map(|step| [&step.baseline, &step.candidate])
        .flatten()
        .filter_map(|exchange| exchange.response.as_ref())
        .filter_map(|response| response.headers.get("location"))
        .filter(|target| !target.is_empty())
        .cloned()
        .collect();
    targets.sort_by_key(|target| std::cmp::Reverse(target.len()));
    targets.dedup();
    targets
}

/// A sentence the run wrote, without the redirect targets it quotes.
fn without_targets(text: &mut String, targets: &[String]) {
    for target in targets {
        if text.contains(target.as_str()) {
            *text = text.replace(target.as_str(), "…");
        }
    }
}

/// What the uploaded copy knows about the pairs of a run: enough to say "a user", never which.
#[derive(Default)]
struct Labels {
    /// Each listed pair's label and what it is reduced to, longest first, so that a label
    /// containing another is replaced whole.
    known: Vec<(String, String)>,
    /// The names of the resources that were paired (`users`), longest first.
    resources: Vec<String>,
    /// Whether every pair of the run is listed. A report lists a few hundred; past that, a
    /// text can name a pair this copy has never heard of.
    complete: bool,
}

const NOT_UPLOADED: &str = "The explanation names resources by what identifies them, and was not uploaded. It is in the local report.";

impl Labels {
    fn reduced(&self, text: &str) -> String {
        let mut out = text.to_string();
        for (label, reduced) in &self.known {
            if out.contains(label.as_str()) {
                out = out.replace(label.as_str(), reduced);
            }
        }
        out
    }

    /// Whether `text` still names a resource by something other than its kind.
    fn names_a_pair(&self, text: &str) -> bool {
        self.resources.iter().any(|resource| {
            let opening = format!("{resource}[");
            text.match_indices(opening.as_str())
                .any(|(at, _)| !text[at + opening.len()..].starts_with("…]"))
        })
    }

    /// A reason, or any other sentence the run wrote.
    fn text(&self, text: &mut String) {
        let reduced = self.reduced(text);
        *text = if self.names_a_pair(&reduced) {
            NOT_UPLOADED.to_string()
        } else {
            reduced
        };
    }

    /// A difference's message. Each label in it is reduced to the kind of resource. A report
    /// lists a few hundred pairs; past that a message can name one this copy has never heard
    /// of, and a label is `name[what identifies it]`. So where the list was cut, a message
    /// that holds a bracket of any other origin than its own path is written again from what
    /// the difference itself carries: where, what kind, the two values.
    fn message(&self, difference: &mut Difference) {
        let reduced = self.reduced(&difference.message);
        let unknown = if self.complete {
            self.names_a_pair(&reduced)
        } else {
            reduced.replace(difference.path.as_str(), "").replace("[…]", "").contains('[')
        };
        difference.message = if unknown {
            crate::diff::message_from_values(
                difference.kind,
                &difference.path,
                difference.baseline.as_ref(),
                difference.candidate.as_ref(),
            )
            .unwrap_or_else(|| format!("`{}` differs.", difference.path))
        } else {
            reduced
        };
    }

    /// One line of a request's `resolved`: that an identifier was resolved, and through what
    /// kind of resource. Not the identifiers, and not what the pair was made on.
    fn resolved(&self, line: &str) -> String {
        let through = self
            .resources
            .iter()
            .find(|resource| line.contains(&format!("{resource}[")))
            .map(|resource| format!(" ({resource}[…])"))
            .unwrap_or_default();
        format!("an identifier in this request was resolved to this environment's own for the same resource{through}; the pair is in the local report")
    }
}

/// Which resource is which was worked out from the bodies. What it rests on (an email, a name)
/// and the identifiers themselves are body content that is not a difference, so they stay
/// behind: the copy says how many pairs there were, of what, and on what kind of evidence.
fn reduce_identity(identity: &mut IdentityReport) -> Labels {
    let IdentityReport {
        // Counts, and sentences about the configuration.
        environments: _,
        basis: _,
        requests: _,
        shared: _,
        proposals: _,
        problems: _,
        only_in_baseline: _,
        only_in_candidate: _,
        unresolved_scenarios: _,
        mappings,
        mappings_total,
        ambiguous,
        conflicts,
    } = identity;
    let mut labels = Labels {
        complete: mappings.len() >= *mappings_total,
        ..Labels::default()
    };
    for mapping in mappings.iter_mut() {
        let Mapping {
            source: _,
            applied: _,
            label,
            baseline,
            candidate,
            evidence,
            basis,
        } = mapping;
        let reduced = match label.split_once('[') {
            Some((resource, _)) => {
                if !labels.resources.iter().any(|known| known == resource) {
                    labels.resources.push(resource.to_string());
                }
                format!("{resource}[…]")
            }
            None => label.clone(),
        };
        labels.known.push((std::mem::replace(label, reduced.clone()), reduced));
        *baseline = Value::String(REDACTED.to_string());
        *candidate = Value::String(REDACTED.to_string());
        *basis = match evidence {
            crate::identity::Evidence::Explicit => "stated in `identity.map`",
            crate::identity::Evidence::Variable => "an environment variable with a value per environment",
            crate::identity::Evidence::NaturalKey => "a declared natural key",
            crate::identity::Evidence::SemanticKey => "a member that identifies by meaning, unique in its list",
            crate::identity::Evidence::Content => "the whole content, unique in its list",
            crate::identity::Evidence::Derived => "a further identifier of an established resource, seen consistently in two requests",
        }
        .to_string();
    }
    for ambiguity in ambiguous.iter_mut() {
        let Ambiguity {
            source: _,
            path: _,
            baseline: _,
            candidate: _,
            shared,
        } = ambiguity;
        *shared = "content that was not uploaded".to_string();
    }
    for conflict in conflicts.iter_mut() {
        let Conflict {
            side: _,
            value,
            claims,
            explanation,
        } = conflict;
        *value = Value::String(REDACTED.to_string());
        *claims = Vec::new();
        *explanation = "two pieces of evidence disagree about one identifier; it is paired with neither".to_string();
    }
    labels.known.sort_by_key(|(label, _)| std::cmp::Reverse(label.len()));
    labels.resources.sort_by_key(|resource| std::cmp::Reverse(resource.len()));
    labels
}

fn reduce_exchange(exchange: &mut Exchange, labels: &Labels) {
    let Exchange { request, response, error } = exchange;
    if let Some(request) = request {
        let RequestRecord {
            method: _,
            // The address that was asked: sent, as documented, with what redaction withholds.
            url,
            headers,
            body,
            body_text,
            written,
            resolved,
        } = request;
        headers.retain(|name, _| name == "content-type");
        *body = None;
        *body_text = None;
        // The address as written holds the other environment's identifier, and what is said
        // about resolving it holds both and what the pair was made on. The copy keeps that an
        // identifier was resolved, where in the address, and through what kind of resource.
        if let Some(address) = written {
            *address = written_without_identifiers(address, url);
        }
        for line in resolved.iter_mut() {
            *line = labels.resolved(line);
        }
    }
    if let Some(response) = response {
        let ResponseRecord {
            status: _,
            body_bytes,
            truncated: _,
            duration_ms: _,
            headers,
            body,
            body_text,
            withheld,
        } = response;
        headers.retain(|name, _| name == "content-type");
        *withheld = body.is_some() || body_text.is_some() || *body_bytes > 0;
        *body = None;
        *body_text = None;
    }
    if let Some(error) = error {
        // Why a request could not be sent or answered: the transport's or the template's own words.
        let ExchangeError { kind: _, message: _ } = error;
    }
}

/// The address a scenario wrote, with each segment that differs from the address that was
/// sent left out: those are the identifiers that were resolved.
fn written_without_identifiers(written: &str, sent: &str) -> String {
    let (Ok(written), Ok(sent)) = (url::Url::parse(written), url::Url::parse(sent)) else {
        return "(not uploaded)".to_string();
    };
    let (ours, theirs): (Vec<&str>, Vec<&str>) = (written.path().split('/').collect(), sent.path().split('/').collect());
    let path = if ours.len() == theirs.len() {
        ours.iter()
            .zip(&theirs)
            .map(|(ours, theirs)| if ours == theirs { *ours } else { "…" })
            .collect::<Vec<_>>()
            .join("/")
    } else {
        "/…".to_string()
    };
    format!("{}{path}", &written[..url::Position::BeforePath])
}

fn reduce_difference(difference: &mut Difference, labels: &Labels, outline: bool) {
    let Difference {
        // What kind of difference, where, and what was decided about it.
        id: _,
        kind: _,
        location: _,
        path: _,
        nondeterministic: _,
        candidate_varies: _,
        unresolved_identity: _,
        unsettled: _,
        proposal: _,
        // The two values and what is said about them: reduced below.
        baseline: _,
        candidate: _,
        message: _,
        delta: _,
        redacted: _,
    } = &*difference;
    if !outline {
        labels.message(difference);
        return;
    }
    // Absent stays absent and null stays null: that is the shape of the difference, not a
    // value anyone returned.
    for side in [&mut difference.baseline, &mut difference.candidate] {
        if side.as_ref().is_some_and(|v| !v.is_null()) {
            *side = Some(Value::String(REDACTED.to_string()));
        }
    }
    difference.delta = None;
    difference.redacted = true;
    difference.message = format!("`{}` differs (values were not uploaded).", difference.path);
}

/// What preparing the environments left in the report. The `verify` probes are answers like
/// any other: their differences are reduced as a scenario's are. What a local command printed
/// when it failed is that command's own output, and stays here at every level below `full`.
///
/// Returns each text that was reduced with what it was reduced to, for whatever else quotes it.
fn reduce_state(state: &mut StateReport, labels: &Labels, outline: bool) -> Vec<(String, String)> {
    let mut replaced = Vec::new();
    let StateReport {
        status: _,
        message,
        steps,
        differences,
    } = state;
    for step in steps.iter_mut() {
        let StateStep {
            phase: _,
            name: _,
            ok: _,
            baseline,
            candidate,
        } = step;
        for shown in [baseline, candidate].into_iter().flatten() {
            let Some((code, _output)) = shown.split_once(':').filter(|(code, _)| code.starts_with("exit ")) else {
                continue;
            };
            let reduced = format!("{code} (the command's output was not uploaded)");
            if let Some(message) = message {
                *message = message.replace(shown.as_str(), &reduced);
            }
            replaced.push((std::mem::replace(shown, reduced.clone()), reduced));
        }
    }
    for difference in differences.iter_mut() {
        reduce_difference(difference, labels, outline);
    }
    replaced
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
