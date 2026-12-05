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
    /// One environment rejected the credentials and the other did not.
    CredentialsRejected,
    /// The environments did not start from the same state, so nothing was compared.
    StateDiffers,
    /// Preparing the environments (reset or seed) failed.
    StatePreparationFailed,
    /// Identifiers differ between the environments and could not be paired.
    IdentityUnresolved,
    /// A compared step was answered with a success status and something other than what the
    /// operation gives: a web page where an API answer is expected, no content or content that
    /// is not JSON where JSON is promised. By both environments, or by one where the step's
    /// own `compare` rules leave out what differs. The request did not reach the operation,
    /// and a status the step names with `expect` does not change that.
    NotTheOperation,
    /// The only differences are of a kind that exists between any two environments (a secret,
    /// a clock, a recorded time), and no approved rule settles them.
    RuleNeeded,
    /// An environment rejected the credentials before any scenario ran.
    PreflightRejected,
    /// The request reads one item of a list that holds nothing in either environment.
    PrerequisiteMissing,
    /// No step of the scenario is compared, so it says nothing about the two environments.
    NothingCompared,
    /// Baseline and candidate are one and the same environment: the answer was compared
    /// with another answer from the same place.
    SameEnvironment,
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
    /// The address as the scenario wrote it, when the request that was sent differs from it:
    /// the scenario names a resource by the baseline's identifier and the candidate was sent
    /// its own identifier for the same resource.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub written: Option<String>,
    /// Each identifier that was resolved, and the established pair it was resolved through.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub resolved: Vec<String>,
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
    /// The body and headers were recorded locally and left out of this copy of the report.
    #[serde(default, skip_serializing_if = "is_false")]
    pub withheld: bool,
    pub duration_ms: u64,
}

/// How much of what the two environments returned a copy of the report carries. The report
/// written to disk is always `full`; this decides what a hosted workspace is sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Disclosure {
    /// Everything in the local report: requests, responses, headers, extracted values.
    Full,
    /// What differed, with the differing values, and nothing else the APIs returned.
    #[default]
    Differences,
    /// Where things differed and how, without any returned value.
    Outline,
}

impl Disclosure {
    pub fn as_str(self) -> &'static str {
        match self {
            Disclosure::Full => "full",
            Disclosure::Differences => "differences",
            Disclosure::Outline => "outline",
        }
    }
}

fn is_false(b: &bool) -> bool {
    !*b
}

fn is_zero(n: &usize) -> bool {
    *n == 0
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
    /// The statuses the step's author named with `expect`: what was said to be the behaviour
    /// under test. Empty when the step names none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub expected_status: Vec<u16>,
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
    /// What the normalisation rules treated as equal in this step. Absent when nothing was.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub normalized: Option<crate::diff::Normalized>,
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
    /// For an unchanged scenario: what the two environments agreed on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matched: Option<Matched>,
    /// For a scenario unchanged on a success: it is one only because a step's `expect` names
    /// the status both environments answered with (a redirect, an answer without content, "not
    /// modified"). Nothing its operation's source promises was compared. What matched is what
    /// its author declared, as with an error a step expects: it is counted with those
    /// (`summary.declared`), and it is not the success a run passes on whatever else it holds
    /// (`Summary::hollow`).
    #[serde(default, skip_serializing_if = "is_false")]
    pub on_named_status: bool,
    /// For an unchanged scenario: on what the two answers were found equivalent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub equivalence: Option<Equivalence>,
    /// For a scenario with differences: whether they were checked against the baseline's own variation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub noise_check: Option<NoiseCheck>,
    #[serde(default)]
    pub steps: Vec<StepResult>,
}

/// What an unchanged scenario actually showed. Two identical error responses are
/// equal, but they are not evidence that the behaviour behind them is the same.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Matched {
    /// Both environments gave the answer the operation promises, and the two are equal: its
    /// content as promised, or no content where none is. Or the answer the step's `expect`
    /// names where the status is all that names it (a redirect, an answer without content):
    /// the scenario then says so (`on_named_status`), and it counts toward a pass as a
    /// declared status does and not as a substantive success.
    Success,
    /// Both returned the same error, and an error is what the scenario asked for.
    ExpectedError,
    /// Both returned the same client error for an edge case (null, zero, empty, a random
    /// sample) whose validity the source does not settle. The rejection is the same; whether
    /// rejecting is right is not something the comparison can say.
    UnsettledError,
    /// Both returned the same error where the scenario meant the request to work.
    UnexpectedError,
    /// Both redirected to the same place, and nothing names a redirect as the operation's
    /// answer. Redirects are not followed, so the operation behind it was not exercised.
    Redirect,
    /// Both answered with the same status and nothing else was compared: a `HEAD` request
    /// with no header compared, a read answered without content where nothing says it has
    /// none, content the step's own `compare` rules leave out, a write acknowledged without
    /// the document promised for it, 304. Never a success, and not where the step names the
    /// status either: a server that knows nothing of the operation matches a status as well.
    StatusOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NoiseCheck {
    /// The baseline was replayed and the differences were compared with its own variation.
    Checked,
    /// Not replayed: the scenario makes mutating requests and `execution.replay_mutating` is off.
    NotRunMutating,
    /// The replay could not be completed, so nothing can be said about noise.
    Failed,
    /// `execution.nondeterminism_check` is off.
    Off,
}

impl StepResult {
    /// Both environments answered with a status the step's `expect` names.
    pub fn as_declared(&self) -> bool {
        let statuses: Vec<u16> = [&self.baseline, &self.candidate]
            .into_iter()
            .flatten()
            .filter_map(|exchange| exchange.response.as_ref().map(|response| response.status))
            .collect();
        statuses.len() == 2 && statuses.iter().all(|status| self.expected_status.contains(status))
    }
}

impl ScenarioResult {
    pub fn difference_count(&self) -> usize {
        self.steps.iter().map(|s| s.differences.len()).sum()
    }

    /// The compared steps that were answered.
    fn answered(&self) -> impl Iterator<Item = &StepResult> {
        self.steps
            .iter()
            .filter(|step| step.compared && step.phase != Phase::Teardown && step.baseline.as_ref().is_some_and(|e| e.response.is_some()))
    }

    /// Unchanged, and every compared step answered with a status its `expect` names: what
    /// matched is what the scenario's author said the behaviour under test is, and nothing
    /// else.
    pub fn as_declared(&self) -> bool {
        let mut compared = self.answered().peekable();
        self.outcome == Outcome::Unchanged && compared.peek().is_some() && compared.all(StepResult::as_declared)
    }

    /// Unchanged, and a compared step answered with a status its `expect` names: something
    /// of what matched is what the scenario's author said to expect. (Another compared step
    /// may name nothing: a `HEAD` request matched on its status beside a "not found" that is
    /// expected.)
    pub fn names_what_matched(&self) -> bool {
        self.outcome == Outcome::Unchanged && self.answered().any(StepResult::as_declared)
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
    /// The source revision the program was built from, where the program that ran the
    /// comparison records one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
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
    /// Set on a copy that was reduced before leaving the machine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shared: Option<Disclosure>,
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
    /// How the unchanged scenarios break down. `unchanged` is their sum.
    #[serde(default)]
    pub matched: MatchedCounts,
    /// Unchanged scenarios in which a compared step answered with a status its `expect` names,
    /// matched on a success, on an expected error, or on that status alone. Without a
    /// substantive success a run can pass only on these (`Summary::hollow`): the author said
    /// what the behaviour under test is, and that is what both environments did. Naming a
    /// status says nothing about content: a scenario answered with a page under a named status
    /// is inconclusive, and not counted.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub declared: usize,
    /// Of the scenarios matched on a success (`matched.success`), those that are one only
    /// because a step's `expect` names the status that was answered (`on_named_status` on the
    /// scenario). They are among `declared`. The rest are the substantive successes: the
    /// answer the operation promises by what its source knows of it.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub success_on_named_status: usize,
    /// The unchanged scenarios again, by what their equivalence rests on.
    #[serde(default)]
    pub equivalence: EquivalenceCounts,
    /// Across the run: values that differed and were treated as equal by a normalisation rule.
    #[serde(default, skip_serializing_if = "crate::diff::Normalized::is_empty")]
    pub normalized: crate::diff::Normalized,
}

/// On what an unchanged scenario's two answers were found equivalent. The strongest claim is
/// the first: each later one rests on something beyond what was observed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Equivalence {
    /// The answers are the same, value for value.
    Observed,
    /// Some values differ, and each difference is a correspondence that can be checked: the
    /// environment's own address, an identifier the scenario itself created on each side, a
    /// stated mapping, a declared natural key.
    Verified,
    /// Some values differ, and a rule a person approved says those differences are not
    /// behaviour.
    Approved,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct EquivalenceCounts {
    pub observed: usize,
    pub verified: usize,
    pub approved: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct MatchedCounts {
    pub success: usize,
    pub expected_error: usize,
    #[serde(default)]
    pub unsettled_error: usize,
    pub unexpected_error: usize,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub redirect: usize,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub status_only: usize,
}

impl MatchedCounts {
    /// Unchanged scenarios that say nothing about the operation they name: the same
    /// undeclared error, or the same undeclared redirect, from both environments.
    pub fn not_exercised(&self) -> usize {
        self.unexpected_error + self.redirect
    }
}

/// Whether the two environments started from the same state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StateStatus {
    /// Nothing in the run changes or depends on state that Parity can see.
    NotNeeded,
    /// Reset and seed steps ran on both environments; no probe compared the result.
    Prepared,
    /// The `state.verify` probes returned the same answers from both environments.
    Equivalent,
    /// The probes differ. Scenarios were not run: any difference could be the data, not the code.
    Differs,
    /// A reset or seed step failed.
    Failed,
    /// Scenarios change state and nothing was configured to prepare or check it.
    NotVerified,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StateStep {
    /// `reset`, `seed` or `verify`.
    pub phase: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub candidate: Option<String>,
    pub ok: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StateReport {
    pub status: StateStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub steps: Vec<StateStep>,
    /// Where the `verify` probes differ.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub differences: Vec<Difference>,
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
                Outcome::Unchanged => {
                    s.unchanged += 1;
                    match scenario.equivalence {
                        Some(Equivalence::Approved) => s.equivalence.approved += 1,
                        Some(Equivalence::Verified) => s.equivalence.verified += 1,
                        _ => s.equivalence.observed += 1,
                    }
                    // Every class by name: one added later is not counted as a success by default.
                    match scenario.matched {
                        Some(Matched::ExpectedError) => s.matched.expected_error += 1,
                        Some(Matched::UnsettledError) => s.matched.unsettled_error += 1,
                        Some(Matched::UnexpectedError) => s.matched.unexpected_error += 1,
                        Some(Matched::Redirect) => s.matched.redirect += 1,
                        Some(Matched::StatusOnly) => s.matched.status_only += 1,
                        // A report written before the classes existed says only "unchanged".
                        Some(Matched::Success) | None => s.matched.success += 1,
                    }
                    // Declared, and matched on what was declared: an answer that is not the
                    // operation's under a named status is not what its author named.
                    if scenario.names_what_matched()
                        && matches!(
                            scenario.matched,
                            Some(Matched::Success | Matched::ExpectedError | Matched::StatusOnly) | None
                        )
                    {
                        s.declared += 1;
                    }
                    if scenario.on_named_status && matches!(scenario.matched, Some(Matched::Success)) {
                        s.success_on_named_status += 1;
                    }
                }
                Outcome::Changed => s.changed += 1,
                Outcome::Error => s.errors += 1,
                Outcome::Inconclusive => s.inconclusive += 1,
                Outcome::Skipped => s.skipped += 1,
            }
            s.differences += scenario.difference_count();
            for step in &scenario.steps {
                if let Some(normalized) = &step.normalized {
                    s.normalized.add(normalized);
                }
            }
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
    #[serde(default = "warn")]
    pub unexpected_errors: PolicyAction,
    pub verdict: Verdict,
    pub exit_code: i32,
    pub violations: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

fn warn() -> PolicyAction {
    PolicyAction::Warn
}

fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// Why a run that no policy fails is still not a pass: what its scenarios add up to is not a
/// comparison of the two environments' behaviour.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Hollow {
    /// There were no scenarios.
    NoScenarios,
    /// No scenario was compared: every one was inconclusive, an error or skipped.
    NothingCompared,
    /// Nothing matched on a substantive success, and requests that were meant to work were
    /// answered by both environments with the same error, or the same redirect that nothing
    /// names.
    NotExercised,
    /// Nothing matched on a substantive success or on a status its author named: only errors
    /// the scenarios were generated to provoke, or statuses with nothing behind them.
    NothingVerified,
}

impl Hollow {
    fn said(self, summary: &Summary) -> String {
        const NOTHING: &str = "no scenario matched on a successful response; nothing about working behaviour was verified";
        match self {
            Hollow::NoScenarios => "no scenarios were found — nothing was compared".to_string(),
            Hollow::NothingCompared => "no scenario produced a comparison — nothing was verified".to_string(),
            Hollow::NotExercised if summary.declared > 0 => format!(
                "{NOTHING}. {} matched on a status {} (`expect`), and {} that {} meant to work got the same error or redirect from both environments: what was expected of the first does not show that the API is served",
                plural(summary.declared, "scenario", "scenarios"),
                if summary.declared == 1 { "its step names" } else { "their steps name" },
                plural(summary.matched.not_exercised(), "request", "requests"),
                if summary.matched.not_exercised() == 1 { "was" } else { "were" },
            ),
            Hollow::NotExercised | Hollow::NothingVerified => NOTHING.to_string(),
        }
    }
}

impl Summary {
    /// Unchanged scenarios matched on a substantive success: both environments gave the
    /// answer the operation promises by what its source knows of it (its content, or none
    /// where none is promised), and the two are equal. A success that is one only because a
    /// step's `expect` names the status is not among them: it is a declared expectation.
    pub fn substantive(&self) -> usize {
        self.matched.success.saturating_sub(self.success_on_named_status)
    }

    /// The pass rule: whether what the scenarios add up to may be called a pass, once no
    /// policy has failed the run. A run passes only when something substantive was compared
    /// and matched, and nothing says that the comparison is hollow.
    ///
    /// It is decided from what became of the scenarios and from nothing else: not from the
    /// bytes of any answer, and not from how the answers to different requests compare with
    /// each other. Two runs in which every scenario ends the same end the same.
    ///
    /// Read from the top; the first line that applies decides.
    ///
    /// | What the run holds | May it pass |
    /// |---|---|
    /// | scenarios reported as changed | yes: the run compared something and reported it, and whether changes fail a run is what `policy.unexpected_changes` says |
    /// | no scenarios | no |
    /// | no scenario unchanged (all inconclusive, errors or skipped) | no: nothing was compared |
    /// | a scenario unchanged on a substantive success | yes |
    /// | a scenario unchanged on an error, or a redirect, that nothing declares, where the request was meant to work | no: equal errors never add up to a pass, whatever else matched on a status its author named |
    /// | no scenario unchanged on a status its author named (`expect`) | no: errors the scenarios were generated to provoke, and statuses with nothing behind them, verify nothing on their own |
    /// | otherwise: scenarios unchanged on statuses their steps name (an error, a redirect, an answer without content), and no request that was meant to work answered alike with an error or a redirect | yes: what was compared is what the author said the behaviour under test is |
    ///
    /// The last line is what the rule cannot see behind: two servers that serve nothing answer
    /// a request that expects "not found" exactly as two working copies do, with the same
    /// status and often the same document. Such a run passes, as it always did; it is told
    /// from a working pair only by a request that both environments answer successfully.
    ///
    /// No policy changes any "no": `inconclusive: ignore` is about scenarios, not about a run
    /// with nothing in it. Inconclusive scenarios and environment errors beside a pass are
    /// what `policy.inconclusive` and `policy.environment_errors` are for.
    pub fn hollow(&self) -> Option<Hollow> {
        if self.changed > 0 {
            None
        } else if self.total == 0 {
            Some(Hollow::NoScenarios)
        } else if self.unchanged == 0 {
            Some(Hollow::NothingCompared)
        } else if self.substantive() > 0 {
            None
        } else if self.matched.not_exercised() > 0 {
            Some(Hollow::NotExercised)
        } else if self.declared == 0 {
            Some(Hollow::NothingVerified)
        } else {
            None
        }
    }
}

impl PolicyResult {
    /// Applies `policy` to a summary. Behavioural changes take precedence over
    /// environment errors, which take precedence over inconclusive results, so
    /// the exit code always names the most actionable problem.
    pub fn evaluate(policy: &Policy, summary: &Summary, state: Option<&StateReport>, cancelled: bool, dry_run: bool) -> PolicyResult {
        Self::evaluate_with_codes(policy, summary, state, cancelled, dry_run).0
    }

    /// The same, with the exit code each violation gives a run on its own, in the order of
    /// the violations: a run says one exit code, and each thing that failed it has its own.
    fn evaluate_with_codes(
        policy: &Policy,
        summary: &Summary,
        state: Option<&StateReport>,
        cancelled: bool,
        dry_run: bool,
    ) -> (PolicyResult, Vec<i32>) {
        let mut violations: Vec<(String, i32)> = Vec::new();
        let mut warnings = Vec::new();
        let mut exit_code = exit::PASS;
        let mut apply = |action: PolicyAction, count: usize, text: String, code: i32, exit_code: &mut i32| {
            if count == 0 {
                return;
            }
            match action {
                PolicyAction::Fail => {
                    violations.push((text, code));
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
        apply(
            policy.unexpected_errors,
            summary.matched.unexpected_error,
            format!(
                "{} matched only on an error response that nothing declared as expected; the behaviour behind {} was not exercised",
                plural(summary.matched.unexpected_error, "scenario", "scenarios"),
                if summary.matched.unexpected_error == 1 { "it" } else { "them" }
            ),
            exit::INCONCLUSIVE,
            &mut exit_code,
        );
        apply(
            policy.unexpected_errors,
            summary.matched.redirect,
            format!(
                "{} matched only on a redirect that nothing names as the operation's answer; redirects are not followed, so the operation behind {} was not exercised",
                plural(summary.matched.redirect, "scenario", "scenarios"),
                if summary.matched.redirect == 1 { "it" } else { "them" }
            ),
            exit::INCONCLUSIVE,
            &mut exit_code,
        );
        match state {
            Some(s) if s.status == StateStatus::Differs => {
                violations.push((
                    "the two environments did not start from the same state, so nothing was compared".to_string(),
                    exit::INCONCLUSIVE,
                ));
                exit_code = exit::INCONCLUSIVE;
            }
            Some(s) if s.status == StateStatus::Failed => {
                violations.push((
                    format!(
                        "the environments could not be prepared{}",
                        s.message.as_deref().map(|m| format!(": {m}")).unwrap_or_default()
                    ),
                    exit::ENVIRONMENT,
                ));
                exit_code = exit::ENVIRONMENT;
            }
            Some(s) if s.status == StateStatus::NotVerified => warnings.push(
                "scenarios change state and nothing establishes that both environments started from the same state (see `state` in the configuration)"
                    .to_string(),
            ),
            _ => {}
        }
        let state_stopped = state.is_some_and(|s| matches!(s.status, StateStatus::Differs | StateStatus::Failed));
        if !dry_run && !state_stopped {
            // What no policy decides: whether the run compared anything a pass can rest on.
            let hollow = if exit_code == exit::PASS { summary.hollow() } else { None };
            if let Some(hollow) = hollow {
                violations.push((hollow.said(summary), exit::INCONCLUSIVE));
                exit_code = exit::INCONCLUSIVE;
            }
            if summary.skipped > 0 && !matches!(hollow, Some(Hollow::NoScenarios | Hollow::NothingCompared)) {
                warnings.push(format!("{} skipped", plural(summary.skipped, "scenario was", "scenarios were")));
            }
        }
        if !summary.normalized.points_at_baseline.is_empty() {
            let places = &summary.normalized.points_at_baseline;
            warnings.push(format!(
                "the candidate's answers contain the baseline's address in {} (first: {}); the two answers are identical there, so nothing was reported as changed. If the candidate should refer to itself, that is a defect",
                plural(places.len(), "place", "places"),
                places[0]
            ));
        }
        if cancelled {
            violations.push(("the run was cancelled before it finished".to_string(), exit::CANCELLED));
            exit_code = exit::CANCELLED;
        }
        let (violations, codes): (Vec<String>, Vec<i32>) = violations.into_iter().unzip();
        (
            PolicyResult {
                unexpected_changes: policy.unexpected_changes,
                environment_errors: policy.environment_errors,
                inconclusive: policy.inconclusive,
                unexpected_errors: policy.unexpected_errors,
                verdict: if violations.is_empty() { Verdict::Pass } else { Verdict::Fail },
                exit_code,
                violations,
                warnings,
            },
            codes,
        )
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Report {
    pub schema: String,
    pub run: RunInfo,
    pub summary: Summary,
    pub policy: PolicyResult,
    pub comparison: Comparison,
    /// Which resources were established to be the same under different identifiers, on what
    /// evidence, and what could not be established.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity: Option<crate::identity::IdentityReport>,
    /// The approved rules in force, and how often each decided something in this run.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub rules: Vec<crate::rules::AppliedRule>,
    /// Rules proposed by this run. None of them was applied.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub suggestions: Vec<crate::rules::Suggestion>,
    /// The credential check made before any scenario ran, when it stopped the run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preflight: Option<Preflight>,
    /// What that check established for each environment, whether or not it stopped the run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credentials: Option<CredentialCheck>,
    /// Whether both environments started from the same state.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<StateReport>,
    pub scenarios: Vec<ScenarioResult>,
}

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Preflight {
    /// The environments that rejected the credentials: `baseline`, `candidate`, or both.
    pub rejected: Vec<String>,
    pub message: String,
    pub probes: Vec<PreflightProbe>,
}

/// What the check made before a run established about the credentials of one environment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CredentialOutcome {
    /// The environment refuses the credentials where it refuses a caller that has none. The
    /// run stops.
    Rejected,
    /// The same request is answered with the credentials and refused without them, by this
    /// environment: they work.
    Accepted,
    /// Neither. What was asked, and why it decided nothing, is in the reason. This is not a
    /// successful check.
    NotEstablished,
}

/// Why the check ended as it did for one environment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CredentialReason {
    /// Accepted: an operation it refuses without the credentials, it answers with them.
    AnsweredWithRefusedWithout,
    /// Rejected: refused on two or more operations, and nothing it was asked accepted them.
    RefusedTwice,
    /// Rejected: refused on an operation the other environment answers to its own credentials
    /// and refuses without them.
    RefusedWhereTheOtherAccepts,
    /// Rejected: answered 401 with its credentials on an operation that is there to be had:
    /// one it answers itself to a caller without any or, for the candidate, one the baseline
    /// answers.
    UnauthorizedWhereAnswered,
    /// Rejected: answered 401 on the one read the run has, or on the only operation the run
    /// says needs credentials.
    RefusedOnTheOnlyOperation,
    /// Rejected: no credentials are configured for it, and it refuses what was asked.
    NoneConfiguredAndRefused,
    /// Not established: no credentials are configured for it. Nothing to check.
    NoneConfigured,
    /// Not established: no scenario is a read that can be asked on its own.
    NoOperationToAsk,
    /// Not established: everything that was asked answers a caller without credentials.
    OnlyOpenOperations,
    /// Not established: it was answered the same with and without the credentials, in a way
    /// that is not a plain refusal (a redirect, a page, an error document, "not found").
    NoDifference,
    /// Not established: it was refused, and that alone decides nothing (one refusal with
    /// more to ask and no request left, or operations that also refuse credentials another
    /// environment has had accepted).
    RefusedNotDecisive,
    /// Not established: the credentials changed the answer (401 without, 403 or 404 with),
    /// and nothing was answered.
    RecognisedNotAnswered,
    /// Not established: answered with the credentials, with no request left to ask it the
    /// same without them.
    Unconfirmed,
    /// Not established: it answers without credentials what the other environment refuses.
    AnswersAnyone,
    /// Not established: it did not answer (a server error, too many requests, no response).
    NoAnswer,
}

/// What one answer was, as the check reads it. A status alone does not say: a `200` may be
/// the operation's answer, a sign-in page or an error document. Whether an answer with a
/// success status is the operation's own is what the run's one classification of answers
/// says of it (`answer::classify`), as for every scenario.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnswerKind {
    /// A 2xx with the content the operation promises: not a page, not an error document,
    /// and JSON where JSON is promised.
    Answered,
    /// 401.
    Unauthorized,
    /// 403.
    Forbidden,
    /// 3xx. Redirects are not followed.
    Redirect,
    /// A 2xx whose body is a web page.
    Page,
    /// A 2xx with no body.
    Empty,
    /// A 2xx whose content is not the JSON document that a description or a recording
    /// promises for it.
    NotJson,
    /// A 2xx whose body is an error document.
    ErrorDocument,
    /// 404 or 410.
    NotFound,
    /// Another 4xx.
    ClientError,
    /// A server error, 429, or no response at all: evidence of nothing.
    NoAnswer,
}

/// The credential check of a run, whatever it found.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CredentialCheck {
    pub baseline: CredentialOutcome,
    pub candidate: CredentialOutcome,
    /// Why, for each environment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_reason: Option<CredentialReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub candidate_reason: Option<CredentialReason>,
    /// In words: what was asked, what that showed and did not show, and what can be done.
    pub message: String,
    pub probes: Vec<PreflightProbe>,
    /// Requests the check sent (never more than six).
    pub requests: usize,
}

/// One operation as the check asked it: with the configured credentials, or with everything
/// that identifies the caller taken off. An environment that was not asked has no status and
/// no answer here.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PreflightProbe {
    pub request: String,
    /// Whether the request was sent with the configured credentials (`false` for the one sent
    /// without them, to find out whether the operation answers anyone).
    #[serde(default = "yes")]
    pub with_credentials: bool,
    /// Whether the description, or the recording it was imported from, says this operation
    /// needs credentials.
    pub secured: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub candidate: Option<u16>,
    /// What each answer was. Present for an environment that was asked, also when it gave
    /// no response.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_answer: Option<AnswerKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub candidate_answer: Option<AnswerKind>,
}

impl Report {
    /// For each of `policy.violations`, in their order: the exit code it gives a run on its
    /// own. `policy.exit_code` is the one the run ended with, and a run that broke two rules
    /// has one code: behavioural changes come before environment errors, and those before
    /// inconclusive results. `None` for a sentence this version does not know (a report
    /// written by another).
    ///
    /// Nothing is stored for it: the policy is applied again to what the report holds, and
    /// each sentence is looked up among the ones that gives. The two that a run adds itself
    /// are known by what the report holds beside them: the credential check that stopped the
    /// run, and scenarios that say both names stand for one environment.
    pub fn violation_codes(&self) -> Vec<Option<i32>> {
        let policy = Policy {
            unexpected_changes: self.policy.unexpected_changes,
            environment_errors: self.policy.environment_errors,
            inconclusive: self.policy.inconclusive,
            unexpected_errors: self.policy.unexpected_errors,
        };
        let (again, codes) =
            PolicyResult::evaluate_with_codes(&policy, &self.summary, self.state.as_ref(), self.run.cancelled, self.run.dry_run);
        let one_environment = self
            .scenarios
            .iter()
            .any(|scenario| scenario.reason_code == Some(ReasonCode::SameEnvironment));
        self.policy
            .violations
            .iter()
            .enumerate()
            .map(|(index, violation)| {
                if let Some(at) = again.violations.iter().position(|known| known == violation) {
                    Some(codes[at])
                } else if self.preflight.as_ref().is_some_and(|preflight| &preflight.message == violation) {
                    Some(exit::ENVIRONMENT)
                } else if index == 0 && one_environment {
                    Some(exit::INCONCLUSIVE)
                } else {
                    None
                }
            })
            .collect()
    }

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
            declared: 0,
            success_on_named_status: 0,
            matched: MatchedCounts {
                success: unchanged,
                ..Default::default()
            },
            equivalence: Default::default(),
            normalized: Default::default(),
        }
    }

    #[test]
    fn exit_codes_name_the_most_actionable_problem() {
        let policy = Policy::default();
        assert_eq!(
            PolicyResult::evaluate(&policy, &summary(5, 0, 0, 0, 0), None, false, false).exit_code,
            exit::PASS
        );
        assert_eq!(
            PolicyResult::evaluate(&policy, &summary(5, 1, 1, 1, 0), None, false, false).exit_code,
            exit::CHANGES
        );
        assert_eq!(
            PolicyResult::evaluate(&policy, &summary(5, 0, 1, 1, 0), None, false, false).exit_code,
            exit::ENVIRONMENT
        );
        // Inconclusive only warns by default.
        let r = PolicyResult::evaluate(&policy, &summary(5, 0, 0, 2, 0), None, false, false);
        assert_eq!((r.exit_code, r.verdict, r.warnings.len()), (exit::PASS, Verdict::Pass, 1));
        assert_eq!(
            PolicyResult::evaluate(&policy, &summary(5, 0, 0, 0, 0), None, true, false).exit_code,
            exit::CANCELLED
        );
    }

    #[test]
    fn each_violation_has_the_exit_code_it_gives_on_its_own() {
        let codes =
            |summary: &Summary, cancelled: bool| PolicyResult::evaluate_with_codes(&Policy::default(), summary, None, cancelled, false);
        // Changes beside environment errors: the run exits 1, and the errors alone are 2.
        let (policy, own) = codes(&summary(5, 1, 3, 0, 0), false);
        assert_eq!(policy.exit_code, exit::CHANGES);
        assert_eq!(
            policy.violations.iter().map(String::as_str).zip(own).collect::<Vec<_>>(),
            [
                ("1 scenario with behavioural changes", exit::CHANGES),
                ("3 scenarios could not be executed (environment errors)", exit::ENVIRONMENT)
            ]
        );
        // Cancelled before anything was compared: nothing verified is 4, cancelled is 130.
        let (policy, own) = codes(&summary(0, 0, 0, 0, 2), true);
        assert_eq!(policy.exit_code, exit::CANCELLED);
        assert_eq!(own, [exit::INCONCLUSIVE, exit::CANCELLED]);
        // A state that could not be prepared is an environment error.
        let state = StateReport {
            status: StateStatus::Failed,
            message: None,
            steps: Vec::new(),
            differences: Vec::new(),
        };
        let (_, own) = PolicyResult::evaluate_with_codes(&Policy::default(), &summary(0, 0, 0, 0, 2), Some(&state), false, false);
        assert_eq!(own, [exit::ENVIRONMENT]);
    }

    #[test]
    fn policies_are_configurable() {
        let lenient = Policy {
            unexpected_changes: PolicyAction::Warn,
            environment_errors: PolicyAction::Ignore,
            inconclusive: PolicyAction::Fail,
            unexpected_errors: PolicyAction::Warn,
        };
        let r = PolicyResult::evaluate(&lenient, &summary(3, 2, 2, 0, 0), None, false, false);
        assert_eq!((r.exit_code, r.verdict), (exit::PASS, Verdict::Pass));
        assert_eq!(r.warnings.len(), 1);
        let r = PolicyResult::evaluate(&lenient, &summary(3, 0, 0, 1, 0), None, false, false);
        assert_eq!(r.exit_code, exit::INCONCLUSIVE);
    }

    #[test]
    fn a_run_that_compared_nothing_is_not_a_pass() {
        let policy = Policy::default();
        let r = PolicyResult::evaluate(&policy, &summary(0, 0, 0, 0, 0), None, false, false);
        assert_eq!((r.exit_code, r.verdict), (exit::INCONCLUSIVE, Verdict::Fail));
        let r = PolicyResult::evaluate(&policy, &summary(0, 0, 0, 0, 7), None, false, false);
        assert_eq!(r.exit_code, exit::INCONCLUSIVE);
        // …but a dry run is allowed to compare nothing.
        assert_eq!(
            PolicyResult::evaluate(&policy, &summary(0, 0, 0, 0, 7), None, false, true).exit_code,
            exit::PASS
        );
    }
}
