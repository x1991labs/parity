//! Report renderers that are safe to hand untrusted content: Markdown for
//! GitHub job summaries, JUnit XML for CI test reporters, and a self-contained
//! HTML viewer for local use.
//!
//! Everything in a report (scenario names, field values, response bodies)
//! originates from user configuration or from the APIs under test, so every
//! renderer escapes for its target format.

use crate::diff::Difference;
use crate::report::{Outcome, Report, ScenarioResult, Verdict};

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
    if s.changed > 0 {
        format!("Behaviour changed in {} of {}", s.changed, plural(s.total, "scenario", "scenarios"))
    } else if s.errors > 0 {
        format!("{} could not be executed", plural(s.errors, "scenario", "scenarios"))
    } else if s.unchanged == 0 {
        "Nothing was compared".to_string()
    } else if s.inconclusive > 0 {
        format!("No behavioural changes; {} inconclusive", s.inconclusive)
    } else {
        format!("No behavioural changes across {}", plural(s.total, "scenario", "scenarios"))
    }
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
    let skipped = of(Outcome::Skipped);
    if !skipped.is_empty() && !report.run.dry_run {
        md_section(&mut out, "Skipped", &skipped, false);
    }

    if !report.policy.violations.is_empty() {
        out.push_str("\n**Policy violated:** ");
        out.push_str(&md_escape(&report.policy.violations.join("; ")));
        out.push_str(&format!(" (exit code {}).\n", report.policy.exit_code));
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
        s.inconclusive + s.skipped,
        report.run.duration_ms as f64 / 1000.0
    ));
    out.push_str(&format!(
        "  <testsuite name=\"parity\" tests=\"{}\" failures=\"{}\" errors=\"{}\" skipped=\"{}\" timestamp=\"{}\">\n",
        s.total,
        s.changed,
        s.errors,
        s.inconclusive + s.skipped,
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
