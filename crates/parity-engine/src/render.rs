//! Report renderers that are safe to hand untrusted content: Markdown for
//! GitHub job summaries, JUnit XML for CI test reporters, and a self-contained
//! HTML viewer for local use.
//!
//! Everything in a report (scenario names, field values, response bodies)
//! originates from user configuration or from the APIs under test, so every
//! renderer escapes for its target format.

use crate::diff::Difference;
use crate::report::{Matched, Outcome, Report, ScenarioResult, StateStatus, Verdict};

const MAX_SCENARIOS_PER_SECTION: usize = 25;
const MAX_DIFFERENCES_PER_SCENARIO: usize = 12;

// ───────────────────────────── Markdown ─────────────────────────────

/// Escapes text for use inside Markdown prose or a table cell.
pub fn md_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for c in input.chars() {
        match c {
            '\\' | '`' | '*' | '_' | '[' | ']' | '|' | '#' | '~' => {
                out.push('\\');
                out.push(c);
            }
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '&' => out.push_str("&amp;"),
            // Never let report content mention users or teams.
            '@' => out.push_str("@&#8203;"),
            '\n' | '\r' | '\t' => out.push(' '),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}

/// Inline code that cannot break out of its backticks.
fn md_code(input: &str) -> String {
    let cleaned: String = input
        .chars()
        .filter(|c| !c.is_control())
        .map(|c| if c == '`' { '\'' } else { c })
        .collect();
    let cleaned = cleaned.replace('|', "\\|").replace('<', "&lt;");
    format!("`{}`", if cleaned.is_empty() { " " } else { cleaned.as_str() })
}

fn short_revision(revision: &str) -> String {
    if revision.len() >= 12 && revision.chars().all(|c| c.is_ascii_hexdigit()) {
        revision[..7].to_string()
    } else {
        revision.chars().take(40).collect()
    }
}

fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

pub fn headline(report: &Report) -> String {
    let s = &report.summary;
    if report.run.dry_run {
        return format!("Dry run — {} planned", plural(s.total, "scenario", "scenarios"));
    }
    if report.run.cancelled {
        return "Run cancelled".to_string();
    }
    if let Some(said) = unanswered(report) {
        return said.to_string();
    }
    match report.state.as_ref().map(|s| s.status) {
        Some(StateStatus::Differs) => return "The environments did not start from the same state; nothing was compared".to_string(),
        Some(StateStatus::Failed) => return "The environments could not be prepared; nothing was compared".to_string(),
        _ => {}
    }
    if s.changed > 0 {
        // What could not be executed says nothing about behaviour, and a run in which most
        // of the scenarios did not run is not only "changed in 9".
        let unexecuted = match s.errors {
            0 => String::new(),
            errors => format!("; {errors} could not be executed"),
        };
        format!(
            "Behaviour changed in {} of {}{unexecuted}",
            s.changed,
            plural(s.total, "scenario", "scenarios")
        )
    } else if s.errors > 0 {
        format!("{} could not be executed", plural(s.errors, "scenario", "scenarios"))
    } else if s.unchanged == 0 {
        "Nothing was compared".to_string()
    } else if s.hollow().is_some() {
        // Equal errors, equal redirects and equal statuses with nothing behind them are not a
        // result worth the words "no changes", whatever matched on a status its author named
        // beside them.
        let m = &s.matched;
        let only = |n: usize| n == s.unchanged;
        let what = if only(m.unexpected_error) || (m.unexpected_error > 0 && m.redirect + m.status_only == 0) {
            format!(
                "{} matched only on error responses",
                plural(m.unexpected_error, "scenario", "scenarios")
            )
        } else if only(m.redirect) || (m.redirect > 0 && m.unexpected_error + m.status_only == 0) {
            format!("{} matched only on a redirect", plural(m.redirect, "scenario", "scenarios"))
        } else if only(m.status_only) {
            format!("{} matched on a status alone", plural(m.status_only, "scenario", "scenarios"))
        } else if only(m.expected_error) {
            format!(
                "{} matched only on the errors they were built to provoke",
                plural(s.unchanged, "scenario", "scenarios")
            )
        } else if only(m.unsettled_error) {
            format!(
                "{} matched only on errors for edge cases whose validity nothing settles",
                plural(s.unchanged, "scenario", "scenarios")
            )
        } else {
            format!("no scenario of {} matched on a successful response", s.unchanged)
        };
        format!("Nothing was verified: {what}")
    } else {
        let mut text = if s.inconclusive > 0 {
            format!("No behavioural changes; {} inconclusive", s.inconclusive)
        } else {
            format!("No behavioural changes across {}", plural(s.total, "scenario", "scenarios"))
        };
        if s.matched.unexpected_error > 0 {
            text.push_str(&format!("; {} matched only on an unexpected error", s.matched.unexpected_error));
        }
        if s.matched.redirect > 0 {
            text.push_str(&format!("; {} matched only on a redirect", s.matched.redirect));
        }
        text
    }
}

/// What the one sentence of a run that an absent environment ended says that environment did.
pub(crate) const DID_NOT_ANSWER: &str = " did not answer: ";

/// A run in which nothing was compared because an environment could not be reached: the one
/// sentence every scenario that could not be executed gives as its reason (which environment,
/// and how it failed). `None` for any other run: one in which something was compared, or in
/// which the scenarios failed in more than one way, says how many could not be executed.
pub fn unanswered(report: &Report) -> Option<&str> {
    use crate::report::ReasonCode::{BaselineUnreachable, BothUnreachable, CandidateUnreachable, Timeout};
    let s = &report.summary;
    if s.errors == 0 || s.unchanged + s.changed + s.inconclusive > 0 {
        return None;
    }
    let mut errors = report.scenarios.iter().filter(|scenario| scenario.outcome == Outcome::Error);
    let first = errors.next()?;
    let said = first.reason.as_deref()?;
    // Where every request took too long the code is `timeout`, as it is for a single scenario
    // whose requests did: the sentence is then told by what it says of the environment.
    let absent = match first.reason_code {
        Some(BaselineUnreachable | CandidateUnreachable | BothUnreachable) => true,
        Some(Timeout) => said.contains(DID_NOT_ANSWER),
        _ => false,
    };
    (absent && errors.all(|scenario| scenario.reason_code == first.reason_code && scenario.reason.as_deref() == Some(said))).then_some(said)
}

/// What the unchanged scenarios agreed on, in words. Empty when every one matched on a
/// substantive success.
pub fn matched_breakdown(report: &Report) -> Option<String> {
    let m = &report.summary.matched;
    let named = report.summary.success_on_named_status;
    if report.summary.unchanged == 0
        || (m.expected_error == 0
            && m.unsettled_error == 0
            && m.unexpected_error == 0
            && m.redirect == 0
            && m.status_only == 0
            && named == 0)
    {
        return None;
    }
    let mut parts = vec![format!("{} on a successful response", report.summary.substantive())];
    // A success only because the step names the status is said apart: it is not what a run
    // passes on beside requests that failed alike, and "a successful response" beside "no
    // scenario matched on a successful response" would contradict it.
    if named > 0 {
        parts.push(format!(
            "{named} on a status the step names (a redirect or an answer without content, `expect`)"
        ));
    }
    if m.expected_error > 0 {
        parts.push(format!("{} on an expected error", m.expected_error));
    }
    if m.unsettled_error > 0 {
        parts.push(format!("{} on an edge-case error (validity not settled)", m.unsettled_error));
    }
    if m.unexpected_error > 0 {
        parts.push(format!("{} on an unexpected error (not exercised)", m.unexpected_error));
    }
    if m.redirect > 0 {
        parts.push(format!("{} on a redirect nothing declares (not exercised)", m.redirect));
    }
    if m.status_only > 0 {
        parts.push(format!("{} on a status alone (nothing else to compare)", m.status_only));
    }
    Some(parts.join(" · "))
}

/// One line on values that differed and were found equivalent on evidence that can be
/// checked. `None` when there were none.
pub fn normalized_line(report: &Report) -> Option<String> {
    let n = &report.summary.normalized;
    let mut parts = Vec::new();
    if n.address > 0 {
        parts.push(format!(
            "{} that differ only by each environment's own address",
            plural(n.address, "value", "values")
        ));
    }
    if n.created > 0 {
        parts.push(format!(
            "{} issued to each environment by the same request of a scenario",
            plural(n.created, "identifier", "identifiers")
        ));
    }
    if n.identity > 0 {
        parts.push(format!(
            "{} naming the same resource by a stated mapping or a declared key",
            plural(n.identity, "identifier", "identifiers")
        ));
    }
    (!parts.is_empty()).then(|| parts.join(" · "))
}

/// One line on values that differed and were settled by a rule a person approved: the rules
/// file, or a normalisation switched on in the configuration.
pub fn approved_line(report: &Report) -> Option<String> {
    let n = &report.summary.normalized;
    let mut parts = Vec::new();
    let by_rule: usize = n.approved.values().sum();
    if by_rule > 0 {
        parts.push(format!(
            "{} by {}",
            plural(by_rule, "value", "values"),
            plural(n.approved.len(), "rule of the rules file", "rules of the rules file")
        ));
    }
    if n.clock > 0 {
        parts.push(format!(
            "{} within the clock skew (`normalize: [clock]`)",
            plural(n.clock, "timestamp", "timestamps")
        ));
    }
    if n.secrets > 0 {
        parts.push(format!(
            "{} named as secrets (`normalize: [secrets]`)",
            plural(n.secrets, "value", "values")
        ));
    }
    if n.resource_times > 0 {
        parts.push(format!(
            "{} recorded by each environment (`normalize: [resource_times]`)",
            plural(n.resource_times, "timestamp", "timestamps")
        ));
    }
    (!parts.is_empty()).then(|| parts.join(" · "))
}

/// How the unchanged scenarios divide by what their equivalence rests on. `None` when every
/// one of them was observed equal, value for value.
pub fn equivalence_line(report: &Report) -> Option<String> {
    let e = &report.summary.equivalence;
    (e.verified + e.approved > 0).then(|| {
        format!(
            "{} observed equal · {} on verified correspondence · {} under approved rules",
            e.observed, e.verified, e.approved
        )
    })
}

/// The rules this run proposed, most useful first, as lines for a summary.
pub fn proposal_lines(report: &Report, limit: usize) -> Vec<String> {
    let mut proposals: Vec<&crate::rules::Suggestion> = report.suggestions.iter().collect();
    proposals.sort_by_key(|s| std::cmp::Reverse((s.would_settle, s.scenarios.len(), s.differences)));
    let mut lines: Vec<String> = proposals
        .iter()
        .take(limit)
        .map(|s| {
            format!(
                "{}  {} at {} ({})",
                s.rule.id,
                s.rule.kind.as_str().replace('_', " "),
                s.rule.scope(),
                if s.rule.kind == crate::rules::RuleKind::NaturalKey {
                    plural(s.scenarios.len(), "scenario unresolved", "scenarios unresolved")
                } else {
                    plural(s.scenarios.len(), "scenario", "scenarios")
                }
            )
        })
        .collect();
    if proposals.len() > limit {
        lines.push(format!("and {} more", proposals.len() - limit));
    }
    lines
}

/// What was established about which resource is which, in a few lines. Empty when identity
/// decided nothing and left nothing open.
pub fn identity_lines(report: &Report) -> Vec<String> {
    let mut lines = identity_established_lines(report);
    lines.extend(identity_open_lines(report));
    lines
}

/// The lines about identity that ask nothing of the reader: what was paired, and that the
/// environments generated their own identifiers.
fn identity_established_lines(report: &Report) -> Vec<String> {
    let Some(identity) = &report.identity else { return Vec::new() };
    let mut lines = Vec::new();
    if identity.mappings_total > 0 {
        let applied = identity.mappings.iter().filter(|m| m.applied > 0).count();
        let examples: Vec<&str> = identity
            .mappings
            .iter()
            .filter(|m| m.applied > 0)
            .take(3)
            .map(|m| m.label.as_str())
            .collect();
        lines.push(format!(
            "{} paired under a different identifier in each environment, {applied} of them applied{}",
            plural(identity.mappings_total, "resource", "resources"),
            if examples.is_empty() {
                String::new()
            } else {
                format!(" (such as {})", examples.join(", "))
            }
        ));
    }
    if identity.environments == "independent" && identity.mappings_total == 0 {
        lines.push(format!("the environments generated their own identifiers: {}", identity.basis));
    }
    lines
}

/// The lines about identity that leave something open: resources that could not be told
/// apart, conflicts, what could not be looked up, scenarios left inconclusive for it. What
/// a run says of identity whether or not it was asked to say everything.
pub fn identity_open_lines(report: &Report) -> Vec<String> {
    let Some(identity) = &report.identity else { return Vec::new() };
    let mut lines = Vec::new();
    if let Some(first) = identity.ambiguous.first() {
        lines.push(format!(
            "{} could not be told apart (first: {} at {}: {} in the baseline and {} in the candidate share {})",
            plural(identity.ambiguous.len(), "group of resources", "groups of resources"),
            first.source,
            first.path,
            first.baseline,
            first.candidate,
            first.shared
        ));
    }
    if let Some(first) = identity.conflicts.first() {
        lines.push(format!(
            "{} in what identifies a resource (first: {})",
            plural(identity.conflicts.len(), "conflict", "conflicts"),
            first.explanation
        ));
    }
    for problem in &identity.problems {
        lines.push(problem.clone());
    }
    if identity.unresolved_scenarios > 0 {
        lines.push(format!(
            "{} inconclusive because identifiers differ and could not be paired; declare what identifies the resource under `identity.resources`, or state the pair under `identity.map`",
            plural(identity.unresolved_scenarios, "scenario is", "scenarios are")
        ));
    }
    lines
}

/// One line on whether the environments started from the same state. `None` when there is nothing to say.
pub fn state_line(report: &Report) -> Option<String> {
    let state = report.state.as_ref()?;
    Some(match state.status {
        StateStatus::NotNeeded => return None,
        StateStatus::Prepared => "prepared (reset and seed ran on both environments; not verified by a probe)".to_string(),
        StateStatus::Equivalent => "the same on the configured probes (state they do not read was not compared)".to_string(),
        StateStatus::Differs => "differs (verify probes returned different answers)".to_string(),
        StateStatus::Failed => format!("could not be prepared — {}", state.message.as_deref().unwrap_or("a step failed")),
        StateStatus::NotVerified => "not verified (scenarios change state; nothing resets, seeds or checks it)".to_string(),
    })
}

/// One line on what the check made before the run established about the credentials of each
/// environment. `None` when no check was made or no credentials are configured: there is
/// nothing to say then. "Not established" is never worded as a success.
pub fn credentials_line(report: &Report) -> Option<String> {
    use crate::report::{CredentialOutcome, CredentialReason};
    let check = report.credentials.as_ref()?;
    let word = |outcome: CredentialOutcome, reason: Option<CredentialReason>| match (outcome, reason) {
        (CredentialOutcome::Accepted, _) => "accepted",
        (CredentialOutcome::Rejected, Some(CredentialReason::NoneConfiguredAndRefused)) => "none configured, and it asks for them",
        (CredentialOutcome::Rejected, _) => "rejected",
        (CredentialOutcome::NotEstablished, Some(CredentialReason::NoneConfigured)) => "none configured",
        (CredentialOutcome::NotEstablished, Some(CredentialReason::NoOperationToAsk)) => "not checked",
        (CredentialOutcome::NotEstablished, _) => "not established",
    };
    let (baseline, candidate) = (
        word(check.baseline, check.baseline_reason),
        word(check.candidate, check.candidate_reason),
    );
    if baseline == "none configured" && candidate == "none configured" {
        return None;
    }
    let requests = match check.requests {
        0 => "no request sent".to_string(),
        1 => "1 request before the run".to_string(),
        n => format!("{n} requests before the run"),
    };
    Some(if baseline == candidate {
        match baseline {
            "accepted" => format!("accepted by both environments ({requests})"),
            "rejected" => format!("rejected by both environments ({requests})"),
            other => format!("{other}, for either environment ({requests})"),
        }
    } else {
        format!("baseline: {baseline}; candidate: {candidate} ({requests})")
    })
}

/// The statuses an unexpected-error match agreed on, e.g. `404 / 404`.
pub fn matched_statuses(scenario: &ScenarioResult) -> String {
    scenario
        .steps
        .iter()
        .rev()
        .find_map(|step| {
            let status = |e: &Option<crate::report::Exchange>| e.as_ref().and_then(|e| e.response.as_ref()).map(|r| r.status);
            match (status(&step.baseline), status(&step.candidate)) {
                (Some(b), Some(c)) if b >= 400 || c >= 400 => Some(format!("{b} / {c}")),
                (Some(b), Some(c)) if scenario.matched == Some(Matched::Redirect) && (300..400).contains(&b) => Some(format!("{b} / {c}")),
                _ => None,
            }
        })
        .unwrap_or_default()
}

/// Unchanged, and nothing of the operation it names was exercised: the same undeclared
/// error, or the same undeclared redirect, from both environments.
pub fn not_exercised(scenario: &ScenarioResult) -> bool {
    matches!(scenario.matched, Some(Matched::UnexpectedError | Matched::Redirect))
}

fn md_section(out: &mut String, title: &str, scenarios: &[&ScenarioResult], with_differences: bool) {
    if scenarios.is_empty() {
        return;
    }
    out.push_str(&format!("\n### {title} ({})\n\n", scenarios.len()));
    for scenario in scenarios.iter().take(MAX_SCENARIOS_PER_SECTION) {
        if with_differences {
            let count = scenario.difference_count();
            out.push_str(&format!(
                "<details><summary><b>{}</b> — {}</summary>\n\n",
                md_escape(&scenario.name),
                plural(count, "difference", "differences")
            ));
            if let Some(reason) = &scenario.reason {
                out.push_str(&format!("{}\n\n", md_escape(reason)));
            }
            out.push_str("| Step | Where | What changed |\n|---|---|---|\n");
            let mut shown = 0;
            'steps: for step in &scenario.steps {
                for d in &step.differences {
                    if shown == MAX_DIFFERENCES_PER_SCENARIO {
                        break 'steps;
                    }
                    out.push_str(&format!(
                        "| {} | {} | {} |\n",
                        md_escape(&step.name),
                        md_code(&d.path),
                        md_escape(&d.message)
                    ));
                    shown += 1;
                }
            }
            if count > shown {
                out.push_str(&format!("\n…and {} more.\n", count - shown));
            }
            out.push_str("\n</details>\n");
        } else {
            out.push_str(&format!(
                "- **{}** — {}\n",
                md_escape(&scenario.name),
                md_escape(scenario.reason.as_deref().unwrap_or("no further detail"))
            ));
        }
    }
    if scenarios.len() > MAX_SCENARIOS_PER_SECTION {
        out.push_str(&format!(
            "\n…and {} more. See the full report artifact.\n",
            scenarios.len() - MAX_SCENARIOS_PER_SECTION
        ));
    }
}

/// A concise summary suitable for `$GITHUB_STEP_SUMMARY`.
pub fn markdown(report: &Report) -> String {
    let s = &report.summary;
    let mut out = String::new();
    let mark = if report.policy.verdict == Verdict::Pass { "✓" } else { "✗" };
    out.push_str(&format!("## {mark} Parity — {}\n\n", md_escape(&headline(report))));
    out.push_str("| Unchanged | Changed | Errors | Inconclusive | Skipped | Requests | Duration |\n|---:|---:|---:|---:|---:|---:|---:|\n");
    out.push_str(&format!(
        "| {} | {} | {} | {} | {} | {} | {:.1}s |\n\n",
        s.unchanged,
        s.changed,
        s.errors,
        s.inconclusive,
        s.skipped,
        s.requests,
        report.run.duration_ms as f64 / 1000.0
    ));
    if let Some(breakdown) = matched_breakdown(report) {
        out.push_str(&format!("**Unchanged** {}\n\n", md_escape(&breakdown)));
    }
    if let Some(line) = equivalence_line(report) {
        out.push_str(&format!("**Equivalence** {}\n\n", md_escape(&line)));
    }
    if let Some(normalized) = normalized_line(report) {
        out.push_str(&format!("**Verified correspondence** {}\n\n", md_escape(&normalized)));
    }
    if let Some(approved) = approved_line(report) {
        out.push_str(&format!("**Approved rules** {}\n\n", md_escape(&approved)));
    }
    if !report.suggestions.is_empty() {
        out.push_str(&format!(
            "**Proposed rules, not applied** ({}; review with `parity rules`)\n\n",
            report.suggestions.len()
        ));
        for line in proposal_lines(report, 10) {
            out.push_str(&format!("- {}\n", md_escape(&line)));
        }
        out.push('\n');
    }
    if let Some(preflight) = &report.preflight {
        out.push_str(&format!("**Not run** {}\n\n", md_escape(&preflight.message)));
    }
    for line in identity_lines(report) {
        out.push_str(&format!("**Identity** {}\n\n", md_escape(&line)));
    }
    if let Some(state) = state_line(report) {
        out.push_str(&format!("**Starting state** {}\n\n", md_escape(&state)));
    }
    if let Some(credentials) = credentials_line(report) {
        out.push_str(&format!("**Credentials** {}\n\n", md_escape(&credentials)));
    }
    let env = |info: &crate::report::EnvironmentInfo| match &info.revision {
        Some(rev) => format!("{} at {}", md_code(&info.url), md_code(&short_revision(rev))),
        None => md_code(&info.url),
    };
    out.push_str(&format!(
        "**Baseline** {}  \n**Candidate** {}  \n",
        env(&report.run.baseline),
        env(&report.run.candidate)
    ));
    out.push_str(&format!(
        "**Seed** {} · **Run** {} · **Config** {}\n",
        report.run.seed,
        md_code(&report.run.id),
        md_code(&report.run.config_fingerprint.chars().take(19).collect::<String>())
    ));

    let of = |outcome: Outcome| -> Vec<&ScenarioResult> { report.scenarios.iter().filter(|sc| sc.outcome == outcome).collect() };
    md_section(&mut out, "Behavioural changes", &of(Outcome::Changed), true);
    md_section(&mut out, "Environment errors — not behavioural results", &of(Outcome::Error), false);
    md_section(&mut out, "Inconclusive", &of(Outcome::Inconclusive), false);
    let unexercised: Vec<&ScenarioResult> = report.scenarios.iter().filter(|s| not_exercised(s)).collect();
    if !unexercised.is_empty() {
        // The words follow what is there: errors, redirects, or both.
        let redirects = unexercised.iter().any(|s| s.matched == Some(Matched::Redirect));
        let errors = unexercised.iter().any(|s| s.matched == Some(Matched::UnexpectedError));
        let (what, said) = match (errors, redirects) {
            (true, true) => (
                "an unexpected error or redirect",
                "Both environments returned the same error, or redirected to the same place.",
            ),
            (false, true) => (
                "a redirect nothing declares",
                "Both environments redirected to the same place, and redirects are not followed.",
            ),
            _ => ("an unexpected error", "Both environments returned the same error."),
        };
        out.push_str(&format!(
            "\n### Matched only on {what} — not exercised ({})\n\n{said} That is not evidence the behaviour behind it is the same.\n\n",
            unexercised.len()
        ));
        for scenario in unexercised.iter().take(MAX_SCENARIOS_PER_SECTION) {
            out.push_str(&format!(
                "- **{}** — {}\n",
                md_escape(&scenario.name),
                md_code(&matched_statuses(scenario))
            ));
        }
        if unexercised.len() > MAX_SCENARIOS_PER_SECTION {
            out.push_str(&format!("\n…and {} more.\n", unexercised.len() - MAX_SCENARIOS_PER_SECTION));
        }
    }
    if let Some(state) = report.state.as_ref().filter(|s| !s.differences.is_empty()) {
        out.push_str("\n### Starting state differs\n\n| Probe | Where | What differs |\n|---|---|---|\n");
        for d in state.differences.iter().take(MAX_DIFFERENCES_PER_SCENARIO) {
            out.push_str(&format!("| verify | {} | {} |\n", md_code(&d.path), md_escape(&d.message)));
        }
    }
    let skipped = of(Outcome::Skipped);
    if !skipped.is_empty() && !report.run.dry_run {
        md_section(&mut out, "Skipped", &skipped, false);
    }

    if !report.policy.violations.is_empty() {
        out.push_str("\n**Policy violated:** ");
        out.push_str(&md_escape(&report.policy.violations.join("; ")));
        out.push_str(&format!(" (exit code {}).\n", report.policy.exit_code));
    }
    if let Some(identity) = report.identity.as_ref().filter(|i| i.mappings.iter().any(|m| m.applied > 0)) {
        let applied: Vec<&crate::identity::Mapping> = identity.mappings.iter().filter(|m| m.applied > 0).collect();
        out.push_str(&format!(
            "\n<details><summary>Resources treated as the same under different identifiers ({})</summary>\n\n| Resource | Baseline | Candidate | Established by | Applied |\n|---|---|---|---|---:|\n",
            applied.len()
        ));
        let show = |value: &serde_json::Value| match value {
            serde_json::Value::String(text) => md_code(text),
            other => md_code(&other.to_string()),
        };
        for mapping in applied.iter().take(40) {
            out.push_str(&format!(
                "| {} | {} | {} | {} | {} |\n",
                md_escape(&mapping.label),
                show(&mapping.baseline),
                show(&mapping.candidate),
                md_escape(&mapping.basis),
                mapping.applied
            ));
        }
        if applied.len() > 40 {
            out.push_str(&format!("\n{} more are in the JSON report under `identity`.\n", applied.len() - 40));
        }
        out.push_str("\n</details>\n");
    }
    if !report.policy.warnings.is_empty() {
        out.push_str("\n**Warnings:** ");
        out.push_str(&md_escape(&report.policy.warnings.join("; ")));
        out.push_str(".\n");
    }
    out.push_str(
        "\n<sub>Parity compares the scenarios it was given; it does not claim the two versions are equivalent beyond them.</sub>\n",
    );
    out
}

// ───────────────────────────── JUnit ─────────────────────────────

pub fn xml_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for c in input.chars() {
        match c {
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            '\n' | '\t' => out.push(c),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}

fn difference_lines(scenario: &ScenarioResult) -> String {
    let mut lines = Vec::new();
    for step in &scenario.steps {
        for d in &step.differences {
            lines.push(format!("[{}] {}: {}", step.name, d.path, d.message));
        }
    }
    lines.join("\n")
}

pub fn junit(report: &Report) -> String {
    let s = &report.summary;
    let mut out = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    out.push_str(&format!(
        "<testsuites name=\"parity\" tests=\"{}\" failures=\"{}\" errors=\"{}\" skipped=\"{}\" time=\"{:.3}\">\n",
        s.total,
        s.changed,
        s.errors,
        s.inconclusive + s.skipped + s.matched.not_exercised() + s.matched.status_only,
        report.run.duration_ms as f64 / 1000.0
    ));
    out.push_str(&format!(
        "  <testsuite name=\"parity\" tests=\"{}\" failures=\"{}\" errors=\"{}\" skipped=\"{}\" timestamp=\"{}\">\n",
        s.total,
        s.changed,
        s.errors,
        s.inconclusive + s.skipped + s.matched.not_exercised() + s.matched.status_only,
        xml_escape(&report.run.started_at)
    ));
    for scenario in &report.scenarios {
        let class = scenario
            .source
            .file
            .clone()
            .unwrap_or_else(|| format!("{:?}", scenario.source.kind).to_lowercase());
        out.push_str(&format!(
            "    <testcase name=\"{}\" classname=\"{}\" time=\"{:.3}\"",
            xml_escape(&scenario.name),
            xml_escape(&class),
            scenario.duration_ms as f64 / 1000.0
        ));
        let reason = xml_escape(scenario.reason.as_deref().unwrap_or(""));
        match scenario.outcome {
            // Two equal errors are not a passed test: report them as not run.
            Outcome::Unchanged if scenario.matched == Some(Matched::UnexpectedError) => out.push_str(&format!(
                ">\n      <skipped message=\"not exercised: both environments returned an error ({})\"/>\n    </testcase>\n",
                xml_escape(&matched_statuses(scenario))
            )),
            // Nor are two equal redirects, or two equal statuses with nothing behind them.
            Outcome::Unchanged if scenario.matched == Some(Matched::Redirect) => out.push_str(&format!(
                ">\n      <skipped message=\"not exercised: both environments redirected ({})\"/>\n    </testcase>\n",
                xml_escape(&matched_statuses(scenario))
            )),
            Outcome::Unchanged if scenario.matched == Some(Matched::StatusOnly) => out.push_str(
                ">\n      <skipped message=\"matched on a status alone: the answers had nothing else to compare\"/>\n    </testcase>\n",
            ),
            Outcome::Unchanged => out.push_str("/>\n"),
            Outcome::Changed => out.push_str(&format!(
                ">\n      <failure type=\"behaviour_changed\" message=\"{}\">{}</failure>\n    </testcase>\n",
                xml_escape(&format!("{} behavioural difference(s)", scenario.difference_count())),
                xml_escape(&difference_lines(scenario))
            )),
            Outcome::Error => out.push_str(&format!(
                ">\n      <error type=\"environment_error\" message=\"{reason}\"/>\n    </testcase>\n"
            )),
            Outcome::Inconclusive => out.push_str(&format!(
                ">\n      <skipped message=\"inconclusive: {reason}\"/>\n    </testcase>\n"
            )),
            Outcome::Skipped => out.push_str(&format!(">\n      <skipped message=\"{reason}\"/>\n    </testcase>\n")),
        }
    }
    out.push_str("  </testsuite>\n</testsuites>\n");
    out
}

// ───────────────────────────── HTML ─────────────────────────────

const HTML_TEMPLATE: &str = include_str!("report.html");

/// A single self-contained HTML file. The report is embedded as inert JSON and
/// rendered with `textContent` only, so nothing in it can execute.
pub fn html(report: &Report) -> String {
    let json = serde_json::to_string(report).unwrap_or_else(|_| "{}".to_string());
    // Inside <script type="application/json"> only `</` and `<!--` can end the element early.
    let safe = json
        .replace("</", "<\\/")
        .replace("<!--", "<\\!--")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029");
    HTML_TEMPLATE
        .replace("__PARITY_TITLE__", &xml_escape(&headline(report)))
        .replace("\"__PARITY_REPORT__\"", &safe)
}

/// One-line description used by GitHub annotations and logs.
pub fn annotation(scenario: &ScenarioResult) -> String {
    let first: Option<&Difference> = scenario.steps.iter().flat_map(|s| &s.differences).next();
    match (scenario.outcome, first) {
        (Outcome::Changed, Some(d)) => {
            let more = scenario.difference_count() - 1;
            if more > 0 {
                format!("{} (+{more} more)", d.message)
            } else {
                d.message.clone()
            }
        }
        _ => scenario.reason.clone().unwrap_or_default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markdown_escaping_neutralises_markup_and_mentions() {
        let hostile = "<img src=x onerror=alert(1)> | **bold** [link](http://x) @octocat `code`\n# heading";
        let escaped = md_escape(hostile);
        assert!(!escaped.contains("<img"));
        assert!(!escaped.contains('\n'));
        assert!(escaped.contains("\\|"));
        assert!(escaped.contains("@&#8203;octocat"));
        assert!(escaped.contains("\\*\\*bold\\*\\*"));
        assert_eq!(md_code("a`b|c<d"), "`a'b\\|c&lt;d`");
    }

    #[test]
    fn xml_escaping() {
        assert_eq!(xml_escape("a<b>&\"'\u{0}"), "a&lt;b&gt;&amp;&quot;&apos;");
    }
}
