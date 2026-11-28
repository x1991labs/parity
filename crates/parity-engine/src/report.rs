//! `parity.report/v1` — the structured result of a run.
//!
//! Mirrored for TypeScript consumers in `packages/report/src/index.ts`.

use crate::config::{Comparison, Policy, PolicyAction};
use crate::diff::Difference;
use crate::scenario::Source;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const REPORT_SCHEMA: &str = "parity.report/v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Unchanged,
    Changed,
    Error,
    Inconclusive,
    Skipped,
}

impl Outcome {
    pub fn as_str(&self) -> &'static str {
        match self {
            Outcome::Unchanged => "unchanged",
            Outcome::Changed => "changed",
            Outcome::Error => "error",
            Outcome::Inconclusive => "inconclusive",
            Outcome::Skipped => "skipped",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReasonCode {
    BaselineUnreachable,
    CandidateUnreachable,
    BothUnreachable,
    Timeout,
    GatewayError,
    AuthRejected,
    RateLimited,
    Nondeterministic,
    ExtractionFailed,
    ExpectationUnmet,
    ResponseTooLarge,
    Cancelled,
    MutationBlocked,
    TemplateError,
    DryRun,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransportErrorKind {
    Connect,
    Timeout,
    Dns,
    Tls,
    Protocol,
    TooLarge,
    Cancelled,
    Template,
    Blocked,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExchangeError {
    pub kind: TransportErrorKind,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RequestRecord {
    pub method: String,
    pub url: String,
    pub headers: IndexMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "crate::diff::present")]
    pub body: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResponseRecord {
    pub status: u16,
    pub headers: IndexMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "crate::diff::present")]
    pub body: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_text: Option<String>,
    pub body_bytes: usize,
    #[serde(default, skip_serializing_if = "is_false")]
    pub truncated: bool,
    pub duration_ms: u64,
}

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Exchange {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request: Option<RequestRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response: Option<ResponseRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ExchangeError>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Setup,
    Step,
    Teardown,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Extracted {
    pub baseline: IndexMap<String, Value>,
    pub candidate: IndexMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StepResult {
    pub id: String,
    pub name: String,
    pub phase: Phase,
    pub compared: bool,
    pub outcome: Outcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline: Option<Exchange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub candidate: Option<Exchange>,
    #[serde(default)]
    pub differences: Vec<Difference>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extracted: Option<Extracted>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScenarioResult {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub source: Source,
    #[serde(default)]
    pub tags: Vec<String>,
    pub outcome: Outcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<ReasonCode>,
    pub duration_ms: u64,
    pub mutating: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_verified: Option<bool>,
    #[serde(default)]
    pub steps: Vec<StepResult>,
}

impl ScenarioResult {
    pub fn difference_count(&self) -> usize {
        self.steps.iter().map(|s| s.differences.len()).sum()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EnvironmentInfo {
    pub name: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct GitInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(default, rename = "ref", skip_serializing_if = "Option::is_none")]
    pub git_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pull_request: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_run_url: Option<String>,
}

impl GitInfo {
    pub fn is_empty(&self) -> bool {
        self.repository.is_none() && self.git_ref.is_none() && self.pull_request.is_none() && self.workflow_run_url.is_none()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolInfo {
    pub name: String,
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunInfo {
    pub id: String,
    pub started_at: String,
    pub finished_at: String,
    pub duration_ms: u64,
    pub seed: u64,
    pub nonce: String,
    pub tool: ToolInfo,
    pub config_fingerprint: String,
    pub cancelled: bool,
    pub dry_run: bool,
    pub baseline: EnvironmentInfo,
    pub candidate: EnvironmentInfo,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git: Option<GitInfo>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Summary {
    pub total: usize,
    pub unchanged: usize,
    pub changed: usize,
    pub errors: usize,
    pub inconclusive: usize,
    pub skipped: usize,
    pub differences: usize,
    pub requests: usize,
}

impl Summary {
    pub fn from_scenarios(scenarios: &[ScenarioResult], requests: usize) -> Summary {
        let mut s = Summary {
            total: scenarios.len(),
            requests,
            ..Default::default()
        };
        for scenario in scenarios {
            match scenario.outcome {
                Outcome::Unchanged => s.unchanged += 1,
                Outcome::Changed => s.changed += 1,
                Outcome::Error => s.errors += 1,
                Outcome::Inconclusive => s.inconclusive += 1,
                Outcome::Skipped => s.skipped += 1,
            }
            s.differences += scenario.difference_count();
        }
        s
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Verdict {
    Pass,
    Fail,
}

/// Exit codes shared by the CLI and the GitHub Action.
pub mod exit {
    pub const PASS: i32 = 0;
    /// Behavioural changes were found and policy says fail.
    pub const CHANGES: i32 = 1;
    /// Environment/infrastructure errors and policy says fail (no behavioural changes).
    pub const ENVIRONMENT: i32 = 2;
    /// Invalid configuration or usage.
    pub const CONFIG: i32 = 3;
    /// Inconclusive results (or nothing compared) and policy says fail.
    pub const INCONCLUSIVE: i32 = 4;
    pub const CANCELLED: i32 = 130;
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PolicyResult {
    pub unexpected_changes: PolicyAction,
    pub environment_errors: PolicyAction,
    pub inconclusive: PolicyAction,
    pub verdict: Verdict,
    pub exit_code: i32,
    pub violations: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

impl PolicyResult {
    /// Applies `policy` to a summary. Behavioural changes take precedence over
    /// environment errors, which take precedence over inconclusive results, so
    /// the exit code always names the most actionable problem.
    pub fn evaluate(policy: &Policy, summary: &Summary, cancelled: bool, dry_run: bool) -> PolicyResult {
        let mut violations = Vec::new();
        let mut warnings = Vec::new();
        let mut exit_code = exit::PASS;
        let mut apply = |action: PolicyAction, count: usize, text: String, code: i32, exit_code: &mut i32| {
            if count == 0 {
                return;
            }
            match action {
                PolicyAction::Fail => {
                    violations.push(text);
                    if *exit_code == exit::PASS {
                        *exit_code = code;
                    }
                }
                PolicyAction::Warn => warnings.push(text),
                PolicyAction::Ignore => {}
            }
        };
        apply(
            policy.unexpected_changes,
            summary.changed,
            format!("{} with behavioural changes", plural(summary.changed, "scenario", "scenarios")),
            exit::CHANGES,
            &mut exit_code,
        );
        apply(
            policy.environment_errors,
            summary.errors,
            format!(
                "{} could not be executed (environment errors)",
                plural(summary.errors, "scenario", "scenarios")
            ),
            exit::ENVIRONMENT,
            &mut exit_code,
        );
        apply(
            policy.inconclusive,
            summary.inconclusive,
            format!("{} inconclusive", plural(summary.inconclusive, "scenario was", "scenarios were")),
            exit::INCONCLUSIVE,
            &mut exit_code,
        );
        if !dry_run {
            let compared = summary.unchanged + summary.changed;
            if compared == 0 && exit_code == exit::PASS {
                // "0 changes" from a run that compared nothing must never look like a pass.
                let text = if summary.total == 0 {
                    "no scenarios were found — nothing was compared".to_string()
                } else {
                    "no scenario produced a comparison — nothing was verified".to_string()
                };
                match policy.inconclusive {
                    PolicyAction::Ignore => warnings.push(text),
                    _ => {
                        violations.push(text);
                        exit_code = exit::INCONCLUSIVE;
                    }
                }
            } else if summary.skipped > 0 {
                warnings.push(format!("{} skipped", plural(summary.skipped, "scenario was", "scenarios were")));
            }
        }
        if cancelled {
            violations.push("the run was cancelled before it finished".to_string());
            exit_code = exit::CANCELLED;
        }
        PolicyResult {
            unexpected_changes: policy.unexpected_changes,
            environment_errors: policy.environment_errors,
            inconclusive: policy.inconclusive,
            verdict: if violations.is_empty() { Verdict::Pass } else { Verdict::Fail },
            exit_code,
            violations,
            warnings,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Report {
    pub schema: String,
    pub run: RunInfo,
    pub summary: Summary,
    pub policy: PolicyResult,
    pub comparison: Comparison,
    pub scenarios: Vec<ScenarioResult>,
}

impl Report {
    pub fn from_json(text: &str) -> Result<Report, String> {
        let probe: Value = serde_json::from_str(text).map_err(|e| format!("not valid JSON: {e}"))?;
        match probe.get("schema").and_then(Value::as_str) {
            Some(REPORT_SCHEMA) => {}
            Some(other) => return Err(format!("unsupported report schema `{other}` (expected `{REPORT_SCHEMA}`)")),
            None => return Err("not a Parity report (missing `schema`)".to_string()),
        }
        serde_json::from_value(probe).map_err(|e| format!("malformed report: {e}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn summary(unchanged: usize, changed: usize, errors: usize, inconclusive: usize, skipped: usize) -> Summary {
        Summary {
            total: unchanged + changed + errors + inconclusive + skipped,
            unchanged,
            changed,
            errors,
            inconclusive,
            skipped,
            differences: changed,
            requests: 0,
        }
    }

    #[test]
    fn exit_codes_name_the_most_actionable_problem() {
        let policy = Policy::default();
        assert_eq!(
            PolicyResult::evaluate(&policy, &summary(5, 0, 0, 0, 0), false, false).exit_code,
            exit::PASS
        );
        assert_eq!(
            PolicyResult::evaluate(&policy, &summary(5, 1, 1, 1, 0), false, false).exit_code,
            exit::CHANGES
        );
        assert_eq!(
            PolicyResult::evaluate(&policy, &summary(5, 0, 1, 1, 0), false, false).exit_code,
            exit::ENVIRONMENT
        );
        // Inconclusive only warns by default.
        let r = PolicyResult::evaluate(&policy, &summary(5, 0, 0, 2, 0), false, false);
        assert_eq!((r.exit_code, r.verdict, r.warnings.len()), (exit::PASS, Verdict::Pass, 1));
        assert_eq!(
            PolicyResult::evaluate(&policy, &summary(5, 0, 0, 0, 0), true, false).exit_code,
            exit::CANCELLED
        );
    }

    #[test]
    fn policies_are_configurable() {
        let lenient = Policy {
            unexpected_changes: PolicyAction::Warn,
            environment_errors: PolicyAction::Ignore,
            inconclusive: PolicyAction::Fail,
        };
        let r = PolicyResult::evaluate(&lenient, &summary(3, 2, 2, 0, 0), false, false);
        assert_eq!((r.exit_code, r.verdict), (exit::PASS, Verdict::Pass));
        assert_eq!(r.warnings.len(), 1);
        let r = PolicyResult::evaluate(&lenient, &summary(3, 0, 0, 1, 0), false, false);
        assert_eq!(r.exit_code, exit::INCONCLUSIVE);
    }

    #[test]
    fn a_run_that_compared_nothing_is_not_a_pass() {
        let policy = Policy::default();
        let r = PolicyResult::evaluate(&policy, &summary(0, 0, 0, 0, 0), false, false);
        assert_eq!((r.exit_code, r.verdict), (exit::INCONCLUSIVE, Verdict::Fail));
        let r = PolicyResult::evaluate(&policy, &summary(0, 0, 0, 0, 7), false, false);
        assert_eq!(r.exit_code, exit::INCONCLUSIVE);
        // …but a dry run is allowed to compare nothing.
        assert_eq!(
            PolicyResult::evaluate(&policy, &summary(0, 0, 0, 0, 7), false, true).exit_code,
            exit::PASS
        );
    }
}
