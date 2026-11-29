//! Executes scenarios against both environments and classifies the result.
//!
//! Invariants this module exists to protect:
//!
//! * Each environment has its own variable context. A value extracted from the
//!   baseline is never used to build a candidate request, or vice versa.
//! * A behavioural difference, an infrastructure failure and an inconclusive
//!   comparison are three different outcomes and are never folded together.
//! * Mutating requests are only sent where that has been authorised.
//! * Nothing leaves this module un-redacted.

use crate::config::{Auth, CompiledComparison, Config, Environment, NondeterminismCheck};
use crate::diff::{self, Correlation, Difference, DifferenceKind, Location, Observed, ObservedBody};
use crate::redact::Redactor;
use crate::report::*;
use crate::scenario::{Body, ExtractFrom, Scenario, Step};
use crate::template::{TemplateContext, TemplateError, Vars};
use crate::transport::{PreparedRequest, RawResponse, Side, Transport, TransportError};
use base64::Engine as _;
use futures::StreamExt;
use indexmap::IndexMap;
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

const PATH_VALUE: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'.').remove(b'_').remove(b'~');
const TEARDOWN_GRACE: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Default)]
pub struct RunOptions {
    /// Plan only: list what would run, send nothing.
    pub dry_run: bool,
    /// Explicit authorisation (e.g. `--allow-mutations`) for both environments.
    pub allow_mutations: bool,
    /// Pin the per-run nonce to reproduce a previous run exactly.
    pub nonce: Option<String>,
    pub git: Option<GitInfo>,
}

#[derive(Debug, Clone)]
pub enum Event {
    Started {
        total: usize,
    },
    ScenarioFinished {
        index: usize,
        completed: usize,
        total: usize,
        outcome: Outcome,
        name: String,
        differences: usize,
    },
}

struct Ctx<'a, T: Transport> {
    config: &'a Config,
    transport: &'a T,
    redactor: Redactor,
    rules: CompiledComparison,
    options: &'a RunOptions,
    cancel: &'a CancellationToken,
    nonce: String,
    now: String,
    requests: AtomicUsize,
    pace: &'a Pace,
}

pub fn now_rfc3339() -> String {
    time::OffsetDateTime::now_utc()
        .replace_nanosecond(0)
        .ok()
        .and_then(|t| t.format(&time::format_description::well_known::Rfc3339).ok())
        .unwrap_or_else(|| "1970-01-01T00:00:00Z".to_string())
}

fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    if getrandom::fill(&mut buf).is_err() {
        // Extremely unlikely; fall back to time-derived entropy rather than failing the run.
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let digest = Sha256::digest(nanos.to_le_bytes());
        buf.copy_from_slice(&digest[..bytes.min(32)]);
    }
    hex::encode(buf)
}

/// sha256 over the settings that decide what is compared and how.
pub fn config_fingerprint(config: &Config) -> String {
    // Everything that decides which scenarios exist and what counts as a difference: the
    // sources with their filters and scoped rules, the global rules, generation and state.
    let doc = serde_json::json!({
        "version": config.version,
        "comparison": config.comparison,
        "identity": config.identity,
        "rules": config.approved,
        "generation": config.generation,
        "sources": format!("{:?}", config.sources),
        "state": config.state,
        "replay_mutating": config.execution.replay_mutating,
    });
    format!("sha256:{}", hex::encode(Sha256::digest(doc.to_string().as_bytes())))
}

/// Runs every scenario and returns the finished, redacted report.
pub async fn run<T: Transport>(
    config: &Config,
    scenarios: &[Scenario],
    transport: &T,
    options: &RunOptions,
    cancel: &CancellationToken,
    on_event: &(dyn Fn(Event) + Sync),
) -> Result<Report, crate::config::ConfigError> {
    let started = Instant::now();
    let started_at = now_rfc3339();
    let pace = &Pace::begin(started, config.execution.concurrency);
    // Every comparison rule compiled during the run knows the two environments' own addresses.
    let config = &{
        let mut with_addresses = config.clone();
        with_addresses.comparison.addresses = Some((config.environments.baseline.url.clone(), config.environments.candidate.url.clone()));
        // An approved natural key is a declared one.
        for rule in config.approved.iter().filter(|r| r.kind == crate::rules::RuleKind::NaturalKey) {
            if !with_addresses
                .identity
                .resources
                .iter()
                .any(|r| r.request == rule.operation && r.key == rule.key)
            {
                with_addresses.identity.resources.push(crate::identity::ResourceRule {
                    name: rule.resource.clone().unwrap_or_else(|| rule.operation.clone()),
                    request: rule.operation.clone(),
                    items: None,
                    id: None,
                    key: rule.key.clone(),
                });
            }
        }
        with_addresses
    };
    let nonce = options.nonce.clone().unwrap_or_else(|| random_hex(4));
    // Preparation runs under the rules as written. What it learns about identity is then part
    // of the rules everything else is compared under.
    let preparing = Ctx {
        config,
        transport,
        redactor: Redactor::new(&config.redaction, &config.secrets)?,
        rules: config.comparison.compile()?,
        options,
        cancel,
        nonce: nonce.clone(),
        now: started_at.clone(),
        requests: AtomicUsize::new(0),
        pace,
    };

    let deadline = config.execution.max_duration_s.map(|s| {
        let cancel = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(s)).await;
            cancel.cancel();
        })
    });

    let total = scenarios.len();
    let state = if options.dry_run {
        None
    } else {
        prepare_state(&preparing, scenarios.iter().any(|s| s.is_mutating())).await?
    };
    let prepared = !matches!(state.as_ref().map(|s| s.status), Some(StateStatus::Differs | StateStatus::Failed));
    let credentials = if options.dry_run || !prepared || !config.execution.preflight {
        None
    } else {
        check_credentials(&preparing, scenarios).await
    };
    // The check stops the run only when an environment rejected the credentials.
    let preflight = credentials.as_ref().and_then(|check| {
        use crate::report::CredentialOutcome::Rejected;
        let rejected: Vec<String> = [("baseline", check.baseline), ("candidate", check.candidate)]
            .into_iter()
            .filter(|(_, outcome)| *outcome == Rejected)
            .map(|(name, _)| name.to_string())
            .collect();
        (!rejected.is_empty()).then(|| crate::report::Preflight {
            rejected,
            message: check.message.clone(),
            probes: check.probes.clone(),
        })
    });
    let prepared = prepared && preflight.is_none();
    let identity = if options.dry_run || !prepared || config.identity.mode == crate::identity::IdentityMode::Off {
        None
    } else {
        Some(std::sync::Arc::new(discover_identity(&preparing, scenarios).await?))
    };
    let config = &{
        let mut with_identity = config.clone();
        with_identity.comparison.identity = identity.clone().map(crate::config::SharedIdentity);
        with_identity
    };
    let ctx = Ctx {
        config,
        transport,
        redactor: Redactor::new(&config.redaction, &config.secrets)?,
        rules: config.comparison.compile()?,
        options,
        cancel,
        nonce,
        now: started_at.clone(),
        requests: AtomicUsize::new(preparing.requests.load(Ordering::SeqCst)),
        pace,
    };
    let stopped: Option<(ReasonCode, String)> = state
        .as_ref()
        .and_then(|s| match s.status {
            StateStatus::Differs => Some((
                ReasonCode::StateDiffers,
                "Not run: the two environments did not start from the same state, so a difference could not be attributed to the candidate.".to_string(),
            )),
            StateStatus::Failed => Some((
                ReasonCode::StatePreparationFailed,
                "Not run: the environments could not be prepared.".to_string(),
            )),
            _ => None,
        })
        .or_else(|| preflight.as_ref().map(|p| (ReasonCode::PreflightRejected, format!("Not run: {}", p.message))));
    on_event(Event::Started { total });
    let completed = AtomicUsize::new(0);
    let mut results: Vec<Option<ScenarioResult>> = (0..total).map(|_| None).collect();
    let finish = |index: usize, result: &ScenarioResult| {
        let done = completed.fetch_add(1, Ordering::SeqCst) + 1;
        on_event(Event::ScenarioFinished {
            index,
            completed: done,
            total,
            outcome: result.outcome,
            name: result.name.clone(),
            differences: result.difference_count(),
        });
    };

    // Serial scenarios first, one at a time.
    if let Some((code, reason)) = &stopped {
        for (index, scenario) in scenarios.iter().enumerate() {
            let result = skeleton(scenario, Outcome::Skipped, *code, reason.to_string(), Vec::new());
            finish(index, &result);
            results[index] = Some(result);
        }
    }
    for (index, scenario) in scenarios.iter().enumerate().filter(|(_, s)| s.serial && stopped.is_none()) {
        let result = run_scenario(&ctx, scenario, None).await;
        finish(index, &result);
        results[index] = Some(result);
    }
    // Then two phases, so that no scenario observes another's writes. A request that lists a
    // collection while other scenarios add to it sees whatever happened to be there, and the
    // two environments need not interleave the same way: identical systems, different answers.
    //
    //   1. Scenarios that only read, together. Nothing is writing, so what they see is fixed.
    //   2. Scenarios that write, `execution.mutating_concurrency` at a time (one, by default).
    for (mutating, limit) in [(false, config.execution.concurrency), (true, config.execution.mutating_concurrency)] {
        let phase = scenarios
            .iter()
            .enumerate()
            .filter(|(_, s)| !s.serial && stopped.is_none() && s.is_mutating() == mutating);
        // Scenarios that only read take their place from `pace`, and give it up while they
        // wait to look at an answer a second time: the wait is then one for the run, not one
        // for each of them. So all of them are started here, and `pace` bounds how many are
        // sending requests.
        let in_progress = if mutating { limit.max(1) } else { total.max(1) };
        let mut stream = futures::stream::iter(phase)
            .map(|(index, scenario)| {
                let ctx = &ctx;
                async move {
                    let place = if mutating { None } else { ctx.pace.reads.acquire().await.ok() };
                    (index, run_scenario(ctx, scenario, place).await)
                }
            })
            .buffer_unordered(in_progress);
        while let Some((index, result)) = stream.next().await {
            finish(index, &result);
            results[index] = Some(result);
        }
    }
    if let Some(handle) = deadline {
        handle.abort();
    }

    let mut scenarios: Vec<ScenarioResult> = results.into_iter().flatten().collect();
    let cancelled = cancel.is_cancelled();
    let (suggestions, applied_rules) = propose_rules(config, &mut scenarios, identity.as_deref());
    let summary = Summary::from_scenarios(&scenarios, ctx.requests.load(Ordering::SeqCst));
    let policy = PolicyResult::evaluate(&config.policy, &summary, state.as_ref(), cancelled, options.dry_run);
    let mut policy = policy;
    let pages = scenarios
        .iter()
        .filter(|s| s.reason_code == Some(ReasonCode::NotTheOperation))
        .count();
    if pages > 0 {
        policy.warnings.push(format!(
            "{pages} of {} scenarios were answered with a web page where the description says JSON, by both environments: those operations were not reached. The API is probably served under a different path than the requests were sent to",
            scenarios.len()
        ));
    }
    for rule in applied_rules.iter().filter(|r| r.applied == 0) {
        policy.warnings.push(format!(
            "approved rule {} ({} at `{}`{}) decided nothing in this run; {} (`parity rules remove {}`)",
            rule.id,
            rule.kind.as_str(),
            rule.operation,
            if rule.path.is_empty() {
                String::new()
            } else {
                format!(" {}", rule.path)
            },
            rule.unused_because
                .as_deref()
                .unwrap_or("the operation or the location it names may no longer exist"),
            rule.id
        ));
    }
    if !suggestions.is_empty() {
        policy.warnings.push(format!(
            "{} proposed for differences that may not be behaviour; none was applied (`parity rules`)",
            if suggestions.len() == 1 {
                "1 rule is".to_string()
            } else {
                format!("{} rules are", suggestions.len())
            }
        ));
    }
    if let Some(check) = credentials.as_ref().filter(|_| preflight.is_none()) {
        use crate::report::CredentialOutcome::NotEstablished;
        let configured = config.environments.baseline.auth.is_some() || config.environments.candidate.auth.is_some();
        if configured && (check.baseline == NotEstablished || check.candidate == NotEstablished) {
            policy.warnings.push(check.message.clone());
        }
    }
    if let Some(preflight) = &preflight {
        policy.violations.push(preflight.message.clone());
        if policy.exit_code == exit::PASS || policy.exit_code == exit::INCONCLUSIVE {
            policy.exit_code = exit::ENVIRONMENT;
        }
        policy.verdict = crate::report::Verdict::Fail;
    }
    let report = Report {
        schema: REPORT_SCHEMA.to_string(),
        run: RunInfo {
            id: format!("run_{}", random_hex(12)),
            started_at,
            finished_at: now_rfc3339(),
            duration_ms: started.elapsed().as_millis() as u64,
            seed: config.generation.seed,
            nonce: ctx.nonce.clone(),
            tool: ToolInfo {
                name: "parity".to_string(),
                version: env!("CARGO_PKG_VERSION").to_string(),
            },
            config_fingerprint: config_fingerprint(config),
            cancelled,
            dry_run: options.dry_run,
            baseline: EnvironmentInfo {
                name: "baseline".to_string(),
                url: display_url(&ctx.redactor, &config.environments.baseline.url),
                revision: config.environments.baseline.revision.clone(),
            },
            candidate: EnvironmentInfo {
                name: "candidate".to_string(),
                url: display_url(&ctx.redactor, &config.environments.candidate.url),
                revision: config.environments.candidate.revision.clone(),
            },
            git: options.git.clone().filter(|g| !g.is_empty()),
            shared: None,
        },
        summary,
        policy,
        comparison: config.comparison.clone(),
        identity: identity.as_ref().filter(|map| !map.is_empty() || map.requests > 0).map(|map| {
            let mut shown = map.report();
            shown.unresolved_scenarios = scenarios
                .iter()
                .filter(|s| s.reason_code == Some(ReasonCode::IdentityUnresolved))
                .count();
            // Identifiers are not secrets, but a variable named like one may hold one.
            for mapping in &mut shown.mappings {
                for value in [&mut mapping.baseline, &mut mapping.candidate] {
                    if let Value::String(text) = value {
                        *text = ctx.redactor.text(text);
                    }
                }
            }
            shown
        }),
        rules: applied_rules,
        suggestions,
        preflight,
        credentials,
        state,
        scenarios,
    };
    Ok(scrubbed(report, &ctx.redactor))
}

/// An environment URL for display: credentials stripped, no trailing slash the user did not write.
pub fn display_url(redactor: &Redactor, raw: &str) -> String {
    let shown = redactor.url(raw);
    if raw.ends_with('/') {
        shown
    } else {
        shown.trim_end_matches('/').to_string()
    }
}

/// Final pass: no known secret, and nothing shaped like a credential, survives serialisation,
/// wherever it ended up (a scenario named after a URL that carries a key, for one).
fn scrubbed(report: Report, redactor: &Redactor) -> Report {
    if !redactor.scrubs() {
        return report;
    }
    let Ok(mut value) = serde_json::to_value(&report) else {
        return report;
    };
    redactor.scrub(&mut value);
    serde_json::from_value(value).unwrap_or(report)
}

// ───────────────────────────── credentials, before anything else ─────────────────────────────

/// Before any scenario: whether each environment accepts the configured credentials. At most
/// six requests. Three answers are possible for an environment, and they are kept apart:
///
/// * **rejected**: it does not recognise the caller on what the run depends on. The run stops.
///   That is: 401 to every operation known to need credentials, where those are most of the
///   run or credentials are configured; or, where nothing says which operations need
///   credentials, 401 to most of what was asked with credentials configured; or it refuses
///   what the other environment accepts.
/// * **accepted**: an operation that needs credentials was answered. Known to need them from
///   the description or the recording, or shown to by the same request being refused without
///   them.
/// * **not established**: neither. An operation that answers anyone answering proves nothing
///   about the credentials, and is never reported as a successful check.
///
/// A run is not stopped by 403 on both sides (signed in, not allowed: possibly the behaviour
/// under test), nor when the protected operations are a minority of an API that is otherwise
/// open and no credentials are configured.
async fn check_credentials<T: Transport>(ctx: &Ctx<'_, T>, scenarios: &[Scenario]) -> Option<crate::report::CredentialCheck> {
    use crate::report::{CredentialCheck, CredentialOutcome, PreflightProbe};
    let environments = &ctx.config.environments;
    let mut seen = std::collections::HashSet::new();
    let mut reads: Vec<(&Scenario, &Step, String)> = scenarios
        .iter()
        .filter(|s| !s.is_mutating() && s.expects == crate::scenario::Expectation::Success && s.setup.is_empty() && s.bindings.is_empty())
        .filter_map(|s| {
            let step = s.steps.first()?;
            if !step.request.method.eq_ignore_ascii_case("GET") || step.expect_status.is_some() {
                return None;
            }
            let vars = initial_vars(ctx, s, &environments.baseline);
            let built = build_request(ctx, s, step, &environments.baseline, &vars).ok()?;
            seen.insert(built.prepared.url.clone()).then_some((s, step, built.prepared.url))
        })
        .collect();
    if reads.is_empty() {
        return None;
    }
    // What is known about an operation needing credentials: a description that declares it is
    // evidence; a recording in which the request carried a credential is a hint (people send
    // their token with every request, public ones included).
    let declared = |s: &Scenario| s.secured && s.source.kind == crate::scenario::SourceKind::Openapi;
    let rank = |s: &Scenario| {
        if declared(s) {
            0
        } else if s.secured {
            1
        } else {
            2
        }
    };
    // Declared first, then hinted, then the rest; the shortest address among equals.
    reads.sort_by(|a, b| rank(a.0).cmp(&rank(b.0)).then(a.2.len().cmp(&b.2.len())).then(a.2.cmp(&b.2)));
    let knows = reads.iter().any(|r| declared(r.0));
    let mostly_protected = reads.iter().filter(|r| declared(r.0)).count() * 2 > reads.len();
    let configured = |env: &Environment| env.auth.is_some();
    let any_configured = configured(&environments.baseline) || configured(&environments.candidate);

    let mut requests = 0usize;
    let mut probes: Vec<PreflightProbe> = Vec::new();
    // Sends one read to both environments, with or without their credentials.
    let ask = |scenario: &'_ Scenario, step: &'_ Step, with_credentials: bool| {
        let (mut b_env, mut c_env) = (environments.baseline.clone(), environments.candidate.clone());
        if !with_credentials {
            b_env.auth = None;
            c_env.auth = None;
        }
        let secured = declared(scenario);
        let request = format!("{} {}", step.request.method, step.request.path);
        let (scenario, step) = (scenario.clone(), step.clone());
        async move {
            let vars_b = initial_vars(ctx, &scenario, &environments.baseline);
            let vars_c = initial_vars(ctx, &scenario, &environments.candidate);
            let built_b = build_request(ctx, &scenario, &step, &b_env, &vars_b).ok()?;
            let built_c = build_request(ctx, &scenario, &step, &c_env, &vars_c).ok()?;
            let (raw_b, raw_c) = tokio::join!(
                send(ctx, Side::Baseline, &built_b.prepared, false),
                send(ctx, Side::Candidate, &built_c.prepared, false)
            );
            Some(PreflightProbe {
                request,
                with_credentials,
                secured,
                baseline: raw_b.ok().map(|r| r.status),
                candidate: raw_c.ok().map(|r| r.status),
            })
        }
    };
    let answered = |status: Option<u16>| matches!(status, Some(s) if s < 400);

    if knows || !any_configured {
        // The description (or the recording) says which operations need credentials, or there
        // are no credentials to learn anything about: ask up to three, protected ones first.
        for (scenario, step, _) in reads.iter().take(3) {
            if let Some(probe) = ask(scenario, step, true).await {
                requests += 2;
                probes.push(probe);
            }
        }
    } else {
        // Nothing says which operations need credentials. Ask one; if it answers, ask it again
        // without credentials, to learn whether it answers anyone; then ask another.
        let mut candidates = reads.iter();
        let mut controlled = false;
        while requests < 6 {
            let Some((scenario, step, _)) = candidates.next() else { break };
            let Some(probe) = ask(scenario, step, true).await else { continue };
            requests += 2;
            let worth_a_control = !controlled && requests < 6 && (answered(probe.baseline) || answered(probe.candidate));
            probes.push(probe);
            if worth_a_control {
                if let Some(control) = ask(scenario, step, false).await {
                    requests += 2;
                    controlled = true;
                    probes.push(control);
                }
            }
        }
    }
    if probes.is_empty() {
        return None;
    }

    let judge = |of: &dyn Fn(&PreflightProbe) -> Option<u16>,
                 other: &dyn Fn(&PreflightProbe) -> Option<u16>,
                 has_credentials: bool|
     -> CredentialOutcome {
        let with: Vec<&PreflightProbe> = probes.iter().filter(|p| p.with_credentials).collect();
        let relevant: Vec<&PreflightProbe> = with.iter().copied().filter(|p| !knows || p.secured).collect();
        if relevant.is_empty() {
            return CredentialOutcome::NotEstablished;
        }
        // It refuses what the other environment accepts.
        if relevant.iter().all(|p| matches!(of(p), Some(401 | 403)) && answered(other(p))) {
            return CredentialOutcome::Rejected;
        }
        let unrecognised = relevant.iter().filter(|p| of(p) == Some(401)).count();
        if knows {
            // An operation declared to need credentials was answered, with credentials sent.
            if has_credentials && relevant.iter().any(|p| answered(of(p))) {
                return CredentialOutcome::Accepted;
            }
            if unrecognised == relevant.len() && (mostly_protected || has_credentials) {
                return CredentialOutcome::Rejected;
            }
            return if has_credentials && unrecognised > 0 {
                CredentialOutcome::Rejected
            } else {
                CredentialOutcome::NotEstablished
            };
        }
        if has_credentials {
            // Answered with credentials and refused without: the operation needs them, and has them.
            let shown = with.iter().any(|p| {
                answered(of(p))
                    && probes
                        .iter()
                        .any(|control| !control.with_credentials && control.request == p.request && matches!(of(control), Some(401 | 403)))
            });
            if shown {
                return CredentialOutcome::Accepted;
            }
            // Working credentials are never answered with "who are you?". One 401 with the
            // credentials sent, and nothing showing them accepted anywhere, is a rejection:
            // an operation that answers anyone answering as well does not change that.
            return if unrecognised > 0 {
                CredentialOutcome::Rejected
            } else {
                CredentialOutcome::NotEstablished
            };
        }
        // No credentials configured, nothing known: only a wall of 401 says anything.
        if unrecognised == relevant.len() {
            CredentialOutcome::Rejected
        } else {
            CredentialOutcome::NotEstablished
        }
    };
    let baseline = judge(&|p| p.baseline, &|p| p.candidate, configured(&environments.baseline));
    let candidate = judge(&|p| p.candidate, &|p| p.baseline, configured(&environments.candidate));

    let asked: Vec<String> = {
        let mut seen: Vec<String> = Vec::new();
        for probe in probes.iter().filter(|p| p.with_credentials) {
            if !seen.contains(&probe.request) {
                seen.push(probe.request.clone());
            }
        }
        seen
    };
    let rejected: Vec<&str> = [("baseline", baseline), ("candidate", candidate)]
        .into_iter()
        .filter(|(_, outcome)| *outcome == CredentialOutcome::Rejected)
        .map(|(name, _)| name)
        .collect();
    let message = if !rejected.is_empty() {
        let who = match rejected.as_slice() {
            [one] => format!("the {one} environment rejects"),
            _ => "both environments reject".to_string(),
        };
        format!(
            "{who} the credentials (asked: {}). No scenario was run. Check `auth` under `environments` for {}; an API that issues a token per installation needs a different one for each. To run anyway: `execution.preflight: false`.",
            asked.join(", "),
            if rejected.len() == 1 { format!("the {}", rejected[0]) } else { "each environment".to_string() }
        )
    } else if baseline == CredentialOutcome::Accepted && candidate == CredentialOutcome::Accepted {
        format!(
            "both environments accepted the credentials on an operation that needs them (asked: {})",
            asked.join(", ")
        )
    } else if !any_configured {
        format!(
            "no credentials are configured, so there was nothing to check (asked: {}). Operations that need them will say so in their own results",
            asked.join(", ")
        )
    } else {
        format!(
            "whether the credentials work was not established: {} answered, and nothing shows that {} credentials. An operation that answers anyone proves nothing about them. Scenarios that are refused will say so in their own results",
            asked.join(", "),
            if asked.len() == 1 { "it needs" } else { "they need" }
        )
    };
    Some(CredentialCheck {
        baseline,
        candidate,
        message,
        probes,
        requests,
    })
}

// ───────────────────────────── rules: what is in force, and what is proposed ─────────────────────────────

/// Builds the proposals of a run from its differences, marks each difference with the rule
/// that would settle it, and counts what the approved rules decided.
fn propose_rules(
    config: &Config,
    scenarios: &mut [ScenarioResult],
    identity: Option<&crate::identity::IdentityMap>,
) -> (Vec<crate::rules::Suggestion>, Vec<crate::rules::AppliedRule>) {
    use crate::diff::Unsettled;
    use crate::rules::{rule_id, AppliedRule, Rule, RuleKind, Suggestion};
    let operation_of = |scenario: &ScenarioResult, step: &StepResult| match &scenario.source.operation {
        Some(operation) if step.id == "request" => operation.clone(),
        _ => step.name.clone(),
    };
    // What a difference could be given a rule for. A rule about a value is proposed only for
    // one scalar JSON value: never for an answer, an object, a list or a body that is not JSON
    // (a page, a calendar export), however the difference came about.
    let scalar = |v: &Option<Value>| matches!(v, Some(Value::String(_) | Value::Number(_) | Value::Bool(_)));
    let kind_of = |difference: &Difference| -> Option<RuleKind> {
        if difference.location != diff::Location::Body {
            return None;
        }
        let kind = match difference.unsettled {
            Some(Unsettled::Secret) => RuleKind::Secret,
            Some(Unsettled::Clock) => RuleKind::Clock,
            Some(Unsettled::RecordedTime) => RuleKind::RecordedTime,
            // A time that is a number: nothing that would settle it is safe to propose.
            Some(Unsettled::NumericTime) => return None,
            // The candidate varies and the baseline does not: nothing to set aside.
            Some(Unsettled::Intermittent) => return None,
            // An identifier that is new on every request is a value that varies, not a resource.
            Some(Unsettled::Identity) if difference.nondeterministic => RuleKind::Volatile,
            Some(Unsettled::Identity) => return None,
            None if difference.kind == DifferenceKind::OrderChanged => RuleKind::Unordered,
            // A value that is new on every request, and nothing else about it is known.
            None if difference.nondeterministic => RuleKind::Volatile,
            None => return None,
        };
        if kind.about_a_value() && !(scalar(&difference.baseline) && scalar(&difference.candidate)) {
            return None;
        }
        // Kinds that a different value of the same kind would also satisfy are proposed only
        // where the configuration asks for them.
        (!kind.experimental() || config.experimental_rules.contains(&kind)).then_some(kind)
    };
    let mut found: IndexMap<String, Suggestion> = IndexMap::new();
    // What was observed at each location a `clock` rule is proposed for, over every
    // difference it would cover: the evidence is written from all of it, not from the first.
    let mut clocks: IndexMap<String, ClockEvidence> = IndexMap::new();
    // Approved `clock` rules whose location holds something a clock rule does not settle.
    let mut unused: std::collections::BTreeMap<String, String> = std::collections::BTreeMap::new();
    // `clock` rules that are not proposed: at their location the candidate, asked again, gave
    // another time where the baseline gave the same one. A rule that allowed for two clocks
    // there would hide exactly that.
    let mut stamped: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    for scenario in scenarios.iter_mut() {
        let source = scenario.clone();
        for step in &mut scenario.steps {
            let operation = operation_of(&source, step);
            for difference in &mut step.differences {
                if difference.location == diff::Location::Body && difference.message.contains(CANDIDATE_STAMPS) {
                    stamped.insert(rule_id(RuleKind::Clock, &operation, &generalise(&difference.path), &[]));
                }
                if difference.location == diff::Location::Body && config.approved.iter().any(|rule| rule.kind == RuleKind::Clock) {
                    // The approved `clock` rule for this operation and location, whatever
                    // identifier it was given: one written by hand need not have the engine's.
                    let at = generalise(&difference.path);
                    let id = rule_id(RuleKind::Clock, &operation, &at, &[]);
                    let in_force = |rule: &&Rule| {
                        rule.kind == RuleKind::Clock && (rule.id == id || (rule.operation == operation && generalise(&rule.path) == at))
                    };
                    if let Some(rule) = config.approved.iter().find(in_force) {
                        // Why the rule did not settle what is there.
                        let why = match difference.unsettled {
                            Some(Unsettled::NumericTime) if matches!(difference.baseline, Some(Value::Number(_))) => {
                                "the location holds a number, and a `clock` rule settles times written as text; a tolerance can be written by hand, as the difference there says".to_string()
                            }
                            Some(Unsettled::NumericTime) => {
                                "the location holds a time that is not, by itself, text in a format the engine reads (digits under a member not named as a time, a time inside a longer text, or values withheld), and a `clock` rule settles only that; the difference there says what can be written by hand".to_string()
                            }
                            Some(Unsettled::Clock) => format!(
                                "the times there are not {} written the same way on both sides",
                                rule.format
                                    .as_deref()
                                    .and_then(diff::TimeFormat::describe)
                                    .unwrap_or("times of one format")
                            ),
                            _ => "what the location holds is not two times written the same way and no further apart than the rule allows, so the difference there is reported as what it is".to_string(),
                        };
                        unused.entry(rule.id.clone()).or_insert(why);
                        // A rule for this location is in force; it cannot be proposed again.
                        if matches!(difference.unsettled, Some(Unsettled::Clock | Unsettled::NumericTime)) {
                            continue;
                        }
                    }
                }
                let Some(kind) = kind_of(difference) else { continue };
                let path = generalise(&difference.path);
                let mut rule = Rule::new(kind, &operation, &path);
                // Too broad to be a rule (a whole answer, every element of a list), or, for a
                // value that varies, without a format that both observed values share: no
                // proposal. The difference stays reported as it is.
                if rule.check().is_err() {
                    continue;
                }
                if kind == RuleKind::Volatile {
                    let (b, c) = (
                        difference.baseline.as_ref().and_then(crate::rules::format_of),
                        difference.candidate.as_ref().and_then(crate::rules::format_of),
                    );
                    match (b, c) {
                        (Some(b), Some(c)) if b == c => rule.format = Some(b),
                        _ => continue,
                    }
                }
                let id = rule_id(kind, &operation, &path, &[]);
                if config.refused.contains(&id) {
                    continue;
                }
                difference.proposal = Some(id.clone());
                if kind == RuleKind::Clock {
                    clocks
                        .entry(id.clone())
                        .or_default()
                        .saw(difference, source.noise_check, source.mutating);
                }
                let entry = found.entry(id).or_insert_with(|| {
                    if kind == RuleKind::Clock {
                        rule.seconds = Some(crate::rules::DEFAULT_CLOCK_SECONDS);
                        // The format the two values are written in, which the rule then
                        // requires. Not known where the values are withheld from the report.
                        let member = difference.path.rsplit('.').next().map(|last| last.split('[').next().unwrap_or(last));
                        rule.format = difference
                            .baseline
                            .as_ref()
                            .filter(|_| !difference.redacted)
                            .and_then(|value| diff::text_time_format(value, member))
                            .map(str::to_string);
                    }
                    rule.evidence = match kind {
                        RuleKind::Volatile => "The value also differs between two requests to the baseline alone.".to_string(),
                        RuleKind::Secret => "The member is named as a secret and both environments hold a value of the same type.".to_string(),
                        // Written below, from every difference the rule would cover.
                        RuleKind::Clock => String::new(),
                        RuleKind::RecordedTime => {
                            "Both values are times written the same way, further apart than two clocks explain, on a resource that is established to be the same one under a different identifier in each environment. Whether they record what happened to each copy, or are worked out by the application, was not observed.".to_string()
                        }
                        RuleKind::Unordered if difference.nondeterministic => {
                            "The list holds the same elements in a different order, and its order also differs between two requests to the baseline alone.".to_string()
                        }
                        RuleKind::Unordered => "The list holds the same elements on both sides, in a different order.".to_string(),
                        RuleKind::NaturalKey => String::new(),
                    };
                    Suggestion {
                        semantics: kind.semantics(&rule),
                        caution: kind.caution().to_string(),
                        disregards: kind.disregards(&rule),
                        rule,
                        differences: 0,
                        scenarios: Vec::new(),
                        would_settle: 0,
                        example: match (&difference.baseline, &difference.candidate) {
                            (Some(b), Some(c)) if kind != RuleKind::Unordered => Some((b.clone(), c.clone())),
                            _ => None,
                        },
                    }
                });
                entry.differences += 1;
                if !entry.scenarios.contains(&source.id) {
                    entry.scenarios.push(source.id.clone());
                }
            }
        }
    }
    for (id, seen) in &clocks {
        if let Some(entry) = found.get_mut(id) {
            entry.rule.evidence = seen.evidence();
        }
    }
    if !stamped.is_empty() {
        found.retain(|id, _| !stamped.contains(id));
        for difference in scenarios.iter_mut().flat_map(|s| &mut s.steps).flat_map(|s| &mut s.differences) {
            if difference.proposal.as_ref().is_some_and(|id| stamped.contains(id)) {
                difference.proposal = None;
            }
        }
    }
    // A scenario is settled by a rule when the rule covers every difference it has.
    for scenario in scenarios.iter() {
        let all: Vec<&Difference> = scenario.steps.iter().flat_map(|s| &s.differences).collect();
        if let Some(first) = all.first().and_then(|d| d.proposal.clone()) {
            if all.iter().all(|d| d.proposal.as_ref() == Some(&first)) {
                if let Some(entry) = found.get_mut(&first) {
                    entry.would_settle += 1;
                }
            }
        }
    }
    // A key that would pair resources whose identifiers differ.
    if let Some(identity) = identity {
        let unresolved: Vec<String> = scenarios
            .iter()
            .filter(|s| {
                s.reason_code == Some(ReasonCode::IdentityUnresolved)
                    || s.steps.iter().flat_map(|x| &x.differences).any(|d| d.unresolved_identity)
            })
            .map(|s| s.id.clone())
            .collect();
        for proposal in &identity.report().proposals {
            let mut rule = Rule::natural_key(&proposal.resource, &proposal.request, std::slice::from_ref(&proposal.key));
            if config.refused.contains(&rule.id) {
                continue;
            }
            rule.evidence = format!(
                "`{}` is present on all {} resources listed in the baseline and all {} in the candidate, is unique in both, and has the same value for {} whose identifiers differ.",
                proposal.key, proposal.baseline, proposal.candidate, proposal.pairs
            );
            found.insert(
                rule.id.clone(),
                Suggestion {
                    semantics: format!(
                        "{} It would pair {} of the resources. What that settles is known only by running again: {} currently unresolved for identity.",
                        RuleKind::NaturalKey.semantics(&rule),
                        proposal.pairs,
                        if unresolved.len() == 1 { "1 scenario is".to_string() } else { format!("{} scenarios are", unresolved.len()) }
                    ),
                    caution: RuleKind::NaturalKey.caution().to_string(),
                    disregards: RuleKind::NaturalKey.disregards(&rule),
                    rule,
                    differences: 0,
                    scenarios: unresolved.iter().take(50).cloned().collect(),
                    would_settle: 0,
                    example: None,
                },
            );
        }
    }
    for suggestion in found.values_mut() {
        suggestion.scenarios.truncate(50);
    }
    // What the approved rules decided.
    let mut decided: std::collections::BTreeMap<String, usize> = std::collections::BTreeMap::new();
    for step in scenarios.iter().flat_map(|s| &s.steps) {
        if let Some(normalized) = &step.normalized {
            for (id, count) in &normalized.approved {
                *decided.entry(id.clone()).or_default() += count;
            }
        }
    }
    let mappings = identity.map(|i| i.report().mappings).unwrap_or_default();
    let applied = config
        .approved
        .iter()
        .map(|rule| AppliedRule {
            id: rule.id.clone(),
            kind: rule.kind,
            operation: rule.operation.clone(),
            path: rule.path.clone(),
            applied: if rule.kind == RuleKind::NaturalKey {
                mappings
                    .iter()
                    .filter(|m| m.evidence == crate::identity::Evidence::NaturalKey && m.source.as_deref() == Some(rule.operation.as_str()))
                    .map(|m| m.applied.max(1))
                    .sum()
            } else {
                decided.get(&rule.id).copied().unwrap_or(0)
            },
            unused_because: unused.get(&rule.id).filter(|_| !decided.contains_key(&rule.id)).cloned(),
        })
        .collect();
    (found.into_values().collect(), applied)
}

/// What a run observed at one location a `clock` rule is proposed for. The evidence of the
/// proposal states these observations and nothing that was not observed.
#[derive(Default)]
struct ClockEvidence {
    pairs: usize,
    /// Pairs whose two values were the same reading.
    equal: usize,
    /// Pairs of which each value lies within the run on the clock of the server that gave it.
    in_run: usize,
    /// Such pairs of which both environments, asked again later, gave the same value again.
    held: usize,
    /// Such pairs that both environments gave again and that the run can have made them
    /// record: each value lies within the time of a request of this run that changes state.
    recorded: usize,
    /// Pairs whose values are withheld from the report, of which nothing more is said.
    withheld: usize,
    /// Asked again, the baseline gave another value.
    varied: usize,
    /// Asked again, the candidate gave another value and the baseline did not.
    candidate_varied: usize,
    /// Asked again, at once and more than a second later, the baseline gave the same value.
    steady: usize,
    /// In a scenario that writes, run a second time at once: the baseline gave the same value.
    steady_writes: usize,
    /// Not asked again, by reason.
    writes: usize,
    off: usize,
    failed: usize,
}

impl ClockEvidence {
    fn saw(&mut self, difference: &Difference, noise_check: Option<NoiseCheck>, writes: bool) {
        self.pairs += 1;
        if difference.redacted {
            self.withheld += 1;
        } else {
            if difference.baseline == difference.candidate {
                self.equal += 1;
            }
            if difference.message.contains(diff::SEEN_RECORDED) {
                self.recorded += 1;
            } else if difference.message.contains(diff::WITHIN_RUN) {
                self.in_run += 1;
            } else if difference.message.contains(diff::SEEN_STORED) {
                self.held += 1;
            }
        }
        if difference.candidate_varies && !difference.nondeterministic {
            self.candidate_varied += 1;
        }
        match noise_check {
            _ if difference.nondeterministic => self.varied += 1,
            Some(NoiseCheck::Checked) if writes => self.steady_writes += 1,
            Some(NoiseCheck::Checked) => self.steady += 1,
            Some(NoiseCheck::NotRunMutating) => self.writes += 1,
            Some(NoiseCheck::Off) | None => self.off += 1,
            Some(NoiseCheck::Failed) => self.failed += 1,
        }
    }

    fn evidence(&self) -> String {
        let of = |count: usize| {
            if count == self.pairs {
                if self.pairs == 1 {
                    "the pair".to_string()
                } else {
                    format!("all {} pairs", self.pairs)
                }
            } else {
                format!("{count} of {} pairs", self.pairs)
            }
        };
        let seen = self.pairs - self.withheld;
        let mut text = format!(
            "{} of times written the same way at this location in this run, {}.",
            if self.pairs == 1 {
                "One pair".to_string()
            } else {
                format!("{} pairs", self.pairs)
            },
            if seen > 0 && self.equal == seen {
                "the same reading on both sides"
            } else if self.equal > 0 {
                "the same reading on both sides or no more than a minute apart"
            } else {
                "no more than a minute apart"
            }
        );
        // What one answer shows of a value: where it lies on the clock of the server that
        // gave it, as far as that clock can be read. Whether it was taken from that clock
        // while answering is not something one answer shows, and is not said.
        const CLOCK_READ: &str = "on the clock of the server that gave it, read from the `Date` header of its answer (from the engine's own clock where there is none)";
        if self.in_run > 0 {
            text.push_str(&format!(
                " For {}, each value lies between the start of this run and its own answer {CLOCK_READ}. A time taken from that clock while answering looks like this, and two environments that each take their own agree only by coincidence; a time recorded in the few seconds before the run began looks like this too.",
                of(self.in_run)
            ));
        }
        if self.held > 0 {
            text.push_str(&format!(
                " For {}, each value lies between the start of this run and its own answer {CLOCK_READ}, and each environment, asked again more than a second later, gave the same value again: a time both environments hold, recorded about when the run began, not the time of the request.",
                of(self.held)
            ));
        }
        if self.recorded > 0 {
            text.push_str(&format!(
                " For {}, each value lies between the start of this run and its own answer {CLOCK_READ}, and each environment, asked again more than a second later, gave the same value again; each also lies within the time of a request of this run that changes state (what the run did to reset the environment, or a write): a time each environment recorded for itself during this run, as far as a clock can tell, and not the time of the request.",
                of(self.recorded)
            ));
        }
        if seen > self.in_run + self.held + self.recorded {
            text.push_str(&format!(
                " For {}, at least one value lies outside this run on the clock of the server that gave it: it was recorded before the run, or does not follow that clock.",
                of(seen - self.in_run - self.held - self.recorded)
            ));
        }
        if self.varied > 0 {
            text.push_str(&format!(
                " Asked again, the baseline gave another value for {}: there it changes from one request to the next.",
                of(self.varied)
            ));
        }
        if self.steady > 0 {
            text.push_str(&format!(
                " Asked again, at once and more than a second later, the baseline gave the same value for {}: there it does not change from one request to the next, unless it changes less often than that.",
                of(self.steady)
            ));
        }
        if self.candidate_varied > 0 {
            text.push_str(&format!(
                " Asked again, the candidate gave another value for {} where the baseline gave the same one.",
                of(self.candidate_varied)
            ));
        }
        if self.steady_writes > 0 {
            text.push_str(&format!(
                " Run a second time at once (`execution.replay_mutating`), the baseline gave the same value for {}; a clock that counts in whole seconds would look the same.",
                of(self.steady_writes)
            ));
        }
        let unasked: Vec<String> = [
            (
                self.writes,
                "the scenario writes, and is not sent twice unless `execution.replay_mutating` says so",
            ),
            (self.off, "`execution.nondeterminism_check` is off"),
            (self.failed, "the request could not be made again"),
        ]
        .iter()
        .filter(|(count, _)| *count > 0)
        .map(|(count, why)| format!("{} ({why})", of(*count)))
        .collect();
        if !unasked.is_empty() {
            text.push_str(&format!(
                " The baseline was not asked again for {}, so whether the value changes from one request to the next was not observed there.",
                unasked.join(" and ")
            ));
        }
        text
    }
}

// ───────────────────────────── identity ─────────────────────────────

/// Looks, before anything is compared, for resources that exist in both environments, and
/// establishes which identifier in one is which in the other. Read-only requests only: the
/// ones declared under `identity.resources`, then the plain reads the scenarios already make.
async fn discover_identity<T: Transport>(
    ctx: &Ctx<'_, T>,
    scenarios: &[Scenario],
) -> Result<crate::identity::IdentityMap, crate::config::ConfigError> {
    use crate::config::ConfigError;
    let settings = &ctx.config.identity;
    let environments = &ctx.config.environments;
    let sensitive = |name: &str| ctx.redactor.is_sensitive_field(name);
    let mut builder = crate::identity::Builder::new(settings, &sensitive);
    builder.variables(&environments.baseline.variables, &environments.candidate.variables);
    let holder = Scenario {
        id: "identity".to_string(),
        name: "identity".to_string(),
        description: None,
        source: crate::scenario::Source {
            kind: crate::scenario::SourceKind::Workflow,
            file: None,
            operation: None,
            variation: None,
        },
        tags: Vec::new(),
        variables: IndexMap::new(),
        setup: Vec::new(),
        steps: Vec::new(),
        teardown: Vec::new(),
        comparison: None,
        serial: true,
        expects: crate::scenario::Expectation::Success,
        bindings: Vec::new(),
        secured: false,
    };
    let step_for = |request: crate::scenario::RequestSpec, index: usize| Step {
        id: format!("identity-{}", index + 1),
        name: format!("{} {}", request.method, request.path),
        request,
        extract: IndexMap::new(),
        compare: false,
        comparison: None,
        expect_status: None,
        assertions: Vec::new(),
        promises_json: false,
    };
    for (index, rule) in settings.resources.iter().enumerate() {
        let context = format!("identity.resources[{index}]");
        let line = if rule.request.trim().contains(char::is_whitespace) {
            rule.request.trim().to_string()
        } else {
            format!("GET {}", rule.request.trim())
        };
        let request = crate::scenario::parse_request(&Value::String(line), &context)?;
        if !crate::scenario::is_safe_method(&request.method) {
            return Err(
                ConfigError::new(format!("{context}: `{}` is not a read-only request", rule.request))
                    .hint("identity is established with GET requests only; nothing is written to find out what exists"),
            );
        }
        if rule.key.is_empty() {
            return Err(ConfigError::new(format!("{context}: `key` needs at least one member")));
        }
        builder.note_request();
        match fetch_pair(ctx, &holder, &step_for(request, index)).await {
            Some((b, c)) => {
                if let Err(problem) = builder.observe_rule(rule, &b, &c) {
                    builder.problem(problem);
                }
            }
            None => builder.problem(format!(
                "`{}` was not answered with JSON and a 2xx status by both environments, so `{}` could not be paired",
                rule.request, rule.name
            )),
        }
    }

    if settings.discover > 0 {
        // Plain reads the run is going to make anyway, shortest address first: collections
        // before the things in them.
        let mut reads: Vec<(String, &Scenario, &Step)> = Vec::new();
        let mut seen = std::collections::HashSet::new();
        // Lists that some scenario needs an existing item of come first, whatever their length.
        let wanted: std::collections::HashSet<&str> = scenarios.iter().flat_map(|s| &s.bindings).map(|b| b.collection.as_str()).collect();
        for scenario in scenarios {
            // A scenario that itself waits for an existing item has nothing to offer yet.
            if scenario.is_mutating()
                || scenario.expects != crate::scenario::Expectation::Success
                || !scenario.setup.is_empty()
                || !scenario.bindings.is_empty()
            {
                continue;
            }
            let Some(step) = scenario.steps.first() else { continue };
            if !step.request.method.eq_ignore_ascii_case("GET") {
                continue;
            }
            let vars = initial_vars(ctx, scenario, &environments.baseline);
            let Ok(built) = build_request(ctx, scenario, step, &environments.baseline, &vars) else {
                continue;
            };
            if seen.insert(built.prepared.url.clone()) {
                reads.push((built.prepared.url, scenario, step));
            }
        }
        let needed = |step: &Step| !wanted.contains(format!("{} {}", step.request.method, step.request.path).as_str());
        reads.sort_by(|a, b| needed(a.2).cmp(&needed(b.2)).then(a.0.len().cmp(&b.0.len())).then(a.0.cmp(&b.0)));
        reads.truncate(settings.discover);
        let answers: Vec<(String, Option<(Value, Value)>)> = futures::stream::iter(reads)
            .map(|(_, scenario, step)| async move {
                let source = format!("{} {}", step.request.method, step.request.path);
                (source, fetch_pair(ctx, scenario, step).await)
            })
            .buffered(ctx.config.execution.concurrency.max(1))
            .collect()
            .await;
        for (source, answer) in answers {
            builder.note_request();
            if let Some((b, c)) = answer {
                builder.observe(&source, &b, &c);
            }
        }
    }
    Ok(builder.finish())
}

/// Both answers to one read, as JSON, when both environments gave one with a 2xx status.
async fn fetch_pair<T: Transport>(ctx: &Ctx<'_, T>, scenario: &Scenario, step: &Step) -> Option<(Value, Value)> {
    let environments = &ctx.config.environments;
    let vars_b = initial_vars(ctx, scenario, &environments.baseline);
    let vars_c = initial_vars(ctx, scenario, &environments.candidate);
    let built_b = build_request(ctx, scenario, step, &environments.baseline, &vars_b).ok()?;
    let built_c = build_request(ctx, scenario, step, &environments.candidate, &vars_c).ok()?;
    let (raw_b, raw_c) = tokio::join!(
        send(ctx, Side::Baseline, &built_b.prepared, false),
        send(ctx, Side::Candidate, &built_c.prepared, false)
    );
    let json = |raw: Result<RawResponse, TransportError>| {
        let raw = raw.ok().filter(|r| (200..300).contains(&r.status))?;
        match observe(&raw).body {
            ObservedBody::Json(value) => Some(value),
            _ => None,
        }
    };
    Some((json(raw_b)?, json(raw_c)?))
}

// ───────────────────────────── one scenario ─────────────────────────────

struct Abort {
    outcome: Outcome,
    code: ReasonCode,
    message: String,
}

/// What we keep per compared step for the nondeterminism check.
struct Kept {
    step_index: usize,
    baseline: Observed,
    candidate: Option<Observed>,
    /// The differences of the step that were reported because both values lie within the run
    /// on their server's clock, with what each is if asking again shows it to be stored.
    readings: Vec<diff::InRunReading>,
}

fn skeleton(scenario: &Scenario, outcome: Outcome, code: ReasonCode, reason: String, steps: Vec<StepResult>) -> ScenarioResult {
    ScenarioResult {
        id: scenario.id.clone(),
        name: scenario.name.clone(),
        description: scenario.description.clone(),
        source: scenario.source.clone(),
        tags: scenario.tags.clone(),
        outcome,
        reason: Some(reason),
        reason_code: Some(code),
        duration_ms: 0,
        mutating: scenario.is_mutating(),
        state_verified: scenario.state_verified(),
        matched: None,
        equivalence: None,
        noise_check: None,
        steps,
    }
}

fn phases(scenario: &Scenario) -> impl Iterator<Item = (Phase, &Step)> {
    scenario
        .setup
        .iter()
        .map(|s| (Phase::Setup, s))
        .chain(scenario.steps.iter().map(|s| (Phase::Step, s)))
        .chain(scenario.teardown.iter().map(|s| (Phase::Teardown, s)))
}

fn skipped_step(phase: Phase, step: &Step, reason: Option<String>) -> StepResult {
    StepResult {
        id: step.id.clone(),
        name: step.name.clone(),
        phase,
        compared: step.compare,
        outcome: Outcome::Skipped,
        reason,
        baseline: None,
        candidate: None,
        differences: Vec::new(),
        extracted: None,
        normalized: None,
    }
}

/// The name a rule knows a step by: the operation the scenario was generated from, for its
/// own request; otherwise the step's name.
fn rule_operation(scenario: &Scenario, step_id: &str, step_name: &str) -> String {
    match &scenario.source.operation {
        Some(operation) if step_id == "request" => operation.clone(),
        _ => step_name.to_string(),
    }
}

/// The comparison rules for one step (or for a scenario as a whole), with the approved rules
/// that name its operation.
fn compiled_for<T: Transport>(ctx: &Ctx<'_, T>, scenario: &Scenario, step: Option<&Step>) -> CompiledComparison {
    let mut base = match &scenario.comparison {
        Some(over) => ctx.config.comparison.with(over),
        None => ctx.config.comparison.clone(),
    };
    if let Some(over) = step.and_then(|s| s.comparison.as_ref()) {
        base = base.with(over);
    }
    let operation = match step {
        Some(step) => Some(rule_operation(scenario, &step.id, &step.name)),
        None => scenario.source.operation.clone(),
    };
    base.approved = ctx
        .config
        .approved
        .iter()
        .filter(|rule| Some(&rule.operation) == operation.as_ref())
        // A kind that is switched off has no effect, however the rule reached the configuration.
        .filter(|rule| !rule.kind.experimental() || ctx.config.experimental_rules.contains(&rule.kind))
        .cloned()
        .collect();
    base.compile().unwrap_or_else(|_| ctx.rules.clone())
}

async fn run_scenario<T: Transport>(
    ctx: &Ctx<'_, T>,
    scenario: &Scenario,
    mut place: Option<tokio::sync::SemaphorePermit<'_>>,
) -> ScenarioResult {
    let started = Instant::now();
    let environments = &ctx.config.environments;

    if ctx.options.dry_run {
        let steps = phases(scenario)
            .map(|(phase, step)| {
                let mut planned = skipped_step(phase, step, None);
                let plan = |env: &Environment| Exchange {
                    request: Some(RequestRecord {
                        method: step.request.method.clone(),
                        // Shown as written: the path still contains unrendered `{{variables}}`, so it is not parsed as a URL.
                        url: format!("{}{}", display_url(&ctx.redactor, &env.url), ctx.redactor.text(&step.request.path)),
                        headers: IndexMap::new(),
                        body: match &step.request.body {
                            Body::Json(v) => Some(ctx.redactor.body(v)),
                            _ => None,
                        },
                        body_text: match &step.request.body {
                            Body::Text(t) => Some(ctx.redactor.text(t)),
                            _ => None,
                        },
                        written: None,
                        resolved: Vec::new(),
                    }),
                    response: None,
                    error: None,
                };
                planned.baseline = Some(plan(&environments.baseline));
                planned.candidate = Some(plan(&environments.candidate));
                planned
            })
            .collect();
        return skeleton(
            scenario,
            Outcome::Skipped,
            ReasonCode::DryRun,
            "Dry run: no requests were sent.".to_string(),
            steps,
        );
    }

    if ctx.cancel.is_cancelled() {
        return skeleton(
            scenario,
            Outcome::Skipped,
            ReasonCode::Cancelled,
            "The run was cancelled before this scenario started.".to_string(),
            Vec::new(),
        );
    }

    if scenario.is_mutating() && !ctx.options.allow_mutations {
        let blocked: Vec<&str> = [("baseline", &environments.baseline), ("candidate", &environments.candidate)]
            .iter()
            .filter(|(_, env)| !env.mutations_allowed())
            .map(|(name, _)| *name)
            .collect();
        if !blocked.is_empty() {
            let reason = format!(
                "Not sent: this scenario makes mutating requests and the {} environment is not a local address. \
                 Point Parity at a disposable test environment, then set `allow_mutations: true` on that environment or pass --allow-mutations.",
                blocked.join(" and ")
            );
            return skeleton(scenario, Outcome::Skipped, ReasonCode::MutationBlocked, reason, Vec::new());
        }
    }

    // A read of one item, when the list it belongs to was read and offers no item to ask for.
    if let Some(identity) = &ctx.config.comparison.identity {
        for binding in &scenario.bindings {
            if identity.0.existing_for(&binding.collection, &binding.param).is_some() {
                continue;
            }
            match identity.0.listed(&binding.collection) {
                Some((0, 0)) => {
                    return skeleton(
                        scenario,
                        Outcome::Inconclusive,
                        ReasonCode::PrerequisiteMissing,
                        format!(
                            "Not sent: `{}` lists nothing in either environment, so there is no item to read. This operation is not covered until both environments hold one.",
                            binding.collection
                        ),
                        Vec::new(),
                    );
                }
                Some((b, c)) if identity.0.none_in_common(&binding.collection) => {
                    return skeleton(
                        scenario,
                        Outcome::Inconclusive,
                        ReasonCode::IdentityUnresolved,
                        format!(
                            "Not sent: `{}` lists {b} resources in the baseline and {c} in the candidate, and nothing establishes that any of them is the same resource in both, so there is no item to ask both environments for. Declare what identifies the resource under `identity.resources` (a key is proposed where one is evident: `parity rules`).",
                            binding.collection
                        ),
                        Vec::new(),
                    );
                }
                // The list was not read, holds something on one side only, or the parameter
                // is not one its items can fill: the request goes out as the description
                // wrote it, and is compared as any other.
                _ => {}
            }
        }
    }

    // Two contexts. They never touch.
    let mut vars_b: Vars = initial_vars(ctx, scenario, &environments.baseline);
    let mut vars_c: Vars = initial_vars(ctx, scenario, &environments.candidate);
    let mut corr = Correlation::default();
    let mut abort: Option<Abort> = None;
    let mut unmet: Vec<String> = Vec::new();
    let mut steps: Vec<StepResult> = Vec::new();
    let mut kept: Vec<Kept> = Vec::new();

    for (phase, step) in phases(scenario) {
        let teardown = phase == Phase::Teardown;
        if !teardown && (abort.is_some() || ctx.cancel.is_cancelled()) {
            steps.push(skipped_step(phase, step, None));
            continue;
        }
        let step_rules = compiled_for(ctx, scenario, Some(step));
        let executed = execute_step(ctx, scenario, phase, step, &step_rules, &mut vars_b, &mut vars_c, &mut corr).await;
        if let Some(observed) = executed.baseline_observed {
            if step.compare {
                kept.push(Kept {
                    step_index: steps.len(),
                    baseline: observed,
                    candidate: executed.candidate_observed,
                    readings: executed.readings,
                });
            }
        }
        unmet.extend(executed.unmet);
        if !teardown {
            if let Some(a) = executed.abort {
                abort = Some(a);
            }
        }
        steps.push(executed.result);
    }

    let cancelled_midway = ctx.cancel.is_cancelled() && steps.iter().any(|s| s.outcome == Outcome::Skipped && s.phase != Phase::Teardown);
    let mut difference_count: usize = steps.iter().map(|s| s.differences.len()).sum();

    // Fields that vary between two baseline runs cannot be blamed on the candidate. Whether that
    // check ran is part of the result: a difference that was never checked is not the same claim.
    let mut noise_check = None;
    // Time spent waiting to look a second time, which is not time the scenario took.
    let mut waited = Duration::ZERO;
    if difference_count > 0 && !cancelled_midway && abort.as_ref().map(|a| a.outcome != Outcome::Error).unwrap_or(true) {
        noise_check = Some(if ctx.config.execution.nondeterminism_check == NondeterminismCheck::Off {
            NoiseCheck::Off
        } else if scenario.is_mutating() && !ctx.config.execution.replay_mutating {
            NoiseCheck::NotRunMutating
        } else if mark_nondeterministic(ctx, scenario, &corr, &kept, &mut steps, &mut place, &mut waited).await {
            NoiseCheck::Checked
        } else {
            NoiseCheck::Failed
        });
    }
    // Asking again can withdraw a difference: a time that lies within the run, equal on both
    // sides, that both environments were seen to hold.
    difference_count = steps.iter().map(|s| s.differences.len()).sum();
    // A run cancelled while a scenario that only reads was still being looked at again: what
    // it would have been called is not known, and it is reported as cut short, not as changed.
    let cancelled_midway =
        cancelled_midway || (noise_check == Some(NoiseCheck::Failed) && !scenario.is_mutating() && ctx.cancel.is_cancelled());
    // A match on a response that varies is not evidence that the behaviour is the same: the two
    // answers agreed this once. So a read-only scenario that matched is asked again too.
    let mut unstable_match: Vec<String> = Vec::new();
    if difference_count == 0
        && abort.is_none()
        && !cancelled_midway
        && !kept.is_empty()
        && !scenario.is_mutating()
        && ctx.config.execution.nondeterminism_check == NondeterminismCheck::Auto
        && !ctx.options.dry_run
    {
        match baseline_stability(ctx, scenario, &kept, &mut place).await {
            Some(varied) => {
                noise_check = Some(NoiseCheck::Checked);
                unstable_match = varied;
            }
            None => noise_check = Some(NoiseCheck::Failed),
        }
    }
    // An identifier that could not be paired is neither a change nor noise.
    let unresolved: Vec<String> = {
        let mut paths: Vec<String> = steps
            .iter()
            .flat_map(|s| &s.differences)
            .filter(|d| d.unresolved_identity && !d.nondeterministic)
            .map(|d| generalise(&d.path))
            .collect();
        paths.sort();
        paths.dedup();
        paths
    };
    // Nor is a secret, a clock or a recorded time that differs with no rule on record for it.
    let places = |wanted: &dyn Fn(&Difference) -> bool| -> Vec<String> {
        let mut paths: Vec<String> = steps
            .iter()
            .flat_map(|s| &s.differences)
            .filter(|d| !d.nondeterministic && wanted(d))
            .map(|d| generalise(&d.path))
            .collect();
        paths.sort();
        paths.dedup();
        paths
    };
    let intermittent = |d: &Difference| d.unsettled == Some(diff::Unsettled::Intermittent);
    let unsettled = places(&|d| d.unsettled.is_some() && !d.unresolved_identity && !intermittent(d));
    // Times that are numbers: unsettled like the rest, and nothing is proposed for them.
    let by_hand = places(&|d| d.unsettled == Some(diff::Unsettled::NumericTime));
    // Of those, the ones that are text: digits, or a time inside a longer text.
    let by_hand_text = places(&|d| d.unsettled == Some(diff::Unsettled::NumericTime) && matches!(d.baseline, Some(Value::String(_))));
    // Where the candidate, asked again, gave the baseline's answer: it varies, and one of its
    // answers is the baseline's.
    let wavering = places(&intermittent);
    let deterministic = steps
        .iter()
        .flat_map(|s| &s.differences)
        .filter(|d| !d.nondeterministic && d.unsettled.is_none())
        .count();
    let noisy: Vec<String> = {
        let mut paths: Vec<String> = steps
            .iter()
            .flat_map(|s| &s.differences)
            .filter(|d| d.nondeterministic)
            .map(|d| generalise(&d.path))
            .collect();
        paths.sort();
        paths.dedup();
        paths
    };
    for step in &mut steps {
        if !step.differences.is_empty() && step.outcome == Outcome::Unchanged {
            step.outcome = Outcome::Changed;
        }
    }
    difference_count = difference_count.max(deterministic);

    let (outcome, code, reason) = if cancelled_midway {
        (
            Outcome::Skipped,
            Some(ReasonCode::Cancelled),
            Some("The run was cancelled while this scenario was in progress.".to_string()),
        )
    } else if let Some(a) = abort.as_ref().filter(|a| a.outcome == Outcome::Error) {
        (Outcome::Error, Some(a.code), Some(a.message.clone()))
    } else if deterministic > 0 {
        let mut notes: Vec<String> = abort.iter().map(|a| format!("The workflow stopped early: {}", a.message)).collect();
        if one_sided_conflict(&steps) {
            notes.push(
                "One environment reported a conflict (409) and the other did not. That usually means the two did not begin from the same starting state, not that behaviour changed; see `state` in the configuration."
                    .to_string(),
            );
        }
        let unstable: Vec<String> = {
            let mut paths: Vec<String> = steps
                .iter()
                .flat_map(|s| &s.differences)
                .filter(|d| d.candidate_varies && !d.nondeterministic)
                .map(|d| generalise(&d.path))
                .collect();
            paths.sort();
            paths.dedup();
            paths
        };
        if !unsettled.is_empty() {
            notes.push(format!(
                "Also: the differences at {} are of a kind that needs a rule and are not counted as changes.",
                unsettled.join(", ")
            ));
        }
        if !wavering.is_empty() {
            notes.push(format!(
                "Also: at {} the candidate, asked again, answered as the baseline does, so those are not counted as changes.",
                wavering.join(", ")
            ));
        }
        if !unresolved.is_empty() {
            notes.push(format!(
                "Also: the identifiers at {} differ and could not be paired, so those are not counted as changes.",
                unresolved.join(", ")
            ));
        }
        if !unstable.is_empty() {
            notes.push(format!(
                "The candidate gave different answers to the same request sent twice at {}; the baseline did not. That is a change in itself, and the values reported are one sample of it.",
                unstable.join(", ")
            ));
        }
        match noise_check {
            Some(NoiseCheck::NotRunMutating) => notes.push(
                "Not checked for nondeterminism: the scenario makes mutating requests (set `execution.replay_mutating` to check it)."
                    .to_string(),
            ),
            Some(NoiseCheck::Failed) => {
                notes.push("The nondeterminism check could not be completed: replaying the baseline failed.".to_string())
            }
            _ => {}
        }
        (Outcome::Changed, None, if notes.is_empty() { None } else { Some(notes.join(" ")) })
    } else if !unresolved.is_empty() {
        (
            Outcome::Inconclusive,
            Some(ReasonCode::IdentityUnresolved),
            Some(format!(
                "The two environments hold different identifiers at {}, and nothing establishes whether they name the same resources, so this is neither a match nor a change. Declare what identifies the resource under `identity.resources` (a natural key such as an email or a slug), or state the pair under `identity.map`.",
                unresolved.join(", ")
            )),
        )
    } else if !unsettled.is_empty() {
        // What a person can do about it differs: a rule is proposed for a time written as
        // text; for a number that is a time nothing is, and a tolerance is written by hand.
        let (which, written) = if by_hand_text.is_empty() {
            (
                "a number that is a time",
                "a tolerance for it is written by hand, as each difference says",
            )
        } else {
            (
                "a time that is a number, or that is digits or part of a longer text",
                "each difference says what can be written by hand for it",
            )
        };
        let remedy = if by_hand.is_empty() {
            "A rule is proposed for each: `parity rules`.".to_string()
        } else if by_hand.len() == unsettled.len() {
            format!("No rule is proposed for {which}: {written}.")
        } else {
            format!(
                "Rules are proposed for the others (`parity rules`); no rule is proposed for {which} ({}): {written}.",
                by_hand.join(", ")
            )
        };
        (
            Outcome::Inconclusive,
            Some(ReasonCode::RuleNeeded),
            Some(format!(
                "At {}, the two answers hold what two environments hold differently without any difference in their code (a secret, a clock, a recorded time). Nothing on record says how to compare those locations, so this is neither a match nor a change. {remedy}",
                unsettled.join(", ")
            )),
        )
    } else if !wavering.is_empty() {
        (
            Outcome::Inconclusive,
            Some(ReasonCode::Nondeterministic),
            Some(format!(
                "The candidate answers this request differently from one moment to the next at {}, and at least one of its answers there is the baseline's own, which did not vary. One sample of an answer that varies is neither a change nor a match.{}",
                wavering.join(", "),
                if noisy.is_empty() {
                    String::new()
                } else {
                    format!(" The baseline itself varies at {}.", noisy.join(", "))
                }
            )),
        )
    } else if difference_count > 0 {
        (
            Outcome::Inconclusive,
            Some(ReasonCode::Nondeterministic),
            Some(format!(
                "Every difference also appears between two runs of the baseline, so it cannot be attributed to the candidate. Add ignore rules for: {}.",
                noisy.join(", ")
            )),
        )
    } else if !unstable_match.is_empty() {
        (
            Outcome::Inconclusive,
            Some(ReasonCode::Nondeterministic),
            Some(format!(
                "Both environments gave the same answer, but the baseline answers this request differently from one moment to the next (at {}). One matching sample of a response that varies is not evidence that the behaviour is the same. Add ignore rules for those locations, or exclude the request.",
                unstable_match.join(", ")
            )),
        )
    } else if let Some(a) = abort {
        (a.outcome, Some(a.code), Some(a.message))
    } else if !unmet.is_empty() {
        (Outcome::Inconclusive, Some(ReasonCode::ExpectationUnmet), Some(unmet.join(" ")))
    } else {
        (Outcome::Unchanged, None, None)
    };

    let matched = (outcome == Outcome::Unchanged).then(|| classify_match(scenario, &steps));
    let equivalence = (outcome == Outcome::Unchanged).then(|| {
        let mut all = diff::Normalized::default();
        for step in &steps {
            if let Some(normalized) = &step.normalized {
                all.add(normalized);
            }
        }
        if all.by_approval() > 0 {
            crate::report::Equivalence::Approved
        } else if all.verified() > 0 {
            crate::report::Equivalence::Verified
        } else {
            crate::report::Equivalence::Observed
        }
    });
    if outcome == Outcome::Unchanged && !ctx.config.report.include_unchanged_bodies {
        for step in &mut steps {
            for exchange in [&mut step.baseline, &mut step.candidate].into_iter().flatten() {
                if let Some(response) = &mut exchange.response {
                    response.body = None;
                    response.body_text = None;
                }
            }
        }
    }

    ScenarioResult {
        id: scenario.id.clone(),
        name: scenario.name.clone(),
        description: scenario.description.clone(),
        source: scenario.source.clone(),
        tags: scenario.tags.clone(),
        outcome,
        reason,
        reason_code: code,
        duration_ms: started.elapsed().saturating_sub(waited).as_millis() as u64,
        mutating: scenario.is_mutating(),
        state_verified: scenario.state_verified(),
        matched,
        equivalence,
        noise_check,
        steps,
    }
}

/// What an unchanged scenario's environments agreed on. Judged per compared step:
/// a status the step declared with `expect` is as intended; otherwise a 2xx/3xx is
/// a success, and a 4xx/5xx is as intended only when the scenario was built to
/// provoke one. One unexpected error makes the whole scenario unexpected, because
/// whatever came after it was not exercised.
fn classify_match(scenario: &Scenario, steps: &[StepResult]) -> Matched {
    use crate::scenario::Expectation;
    let declared: Vec<Option<&Vec<u16>>> = phases(scenario).map(|(_, step)| step.expect_status.as_ref()).collect();
    let (mut successes, mut expected_errors, mut unsettled) = (0usize, 0usize, 0usize);
    for (index, step) in steps.iter().enumerate() {
        if step.phase != Phase::Step || !step.compared {
            continue;
        }
        let statuses: Vec<u16> = [&step.baseline, &step.candidate]
            .into_iter()
            .flatten()
            .filter_map(|e| e.response.as_ref().map(|r| r.status))
            .collect();
        let Some(worst) = statuses.iter().copied().max() else { continue };
        let was_declared = declared
            .get(index)
            .copied()
            .flatten()
            .is_some_and(|list| statuses.iter().all(|s| list.contains(s)));
        if worst < 400 {
            successes += 1;
        } else if was_declared || (worst < 500 && scenario.expects == Expectation::ClientError) {
            expected_errors += 1;
        } else if worst < 500 && scenario.expects == Expectation::Any {
            unsettled += 1;
        } else {
            return Matched::UnexpectedError;
        }
    }
    if successes == 0 && unsettled > 0 {
        Matched::UnsettledError
    } else if successes == 0 && expected_errors > 0 {
        Matched::ExpectedError
    } else {
        Matched::Success
    }
}

fn one_sided_conflict(steps: &[StepResult]) -> bool {
    steps.iter().any(|step| {
        let status = |e: &Option<Exchange>| e.as_ref().and_then(|e| e.response.as_ref()).map(|r| r.status);
        matches!((status(&step.baseline), status(&step.candidate)), (Some(b), Some(c)) if (b == 409) != (c == 409))
    })
}

// ───────────────────────────── starting state ─────────────────────────────

/// Runs `state.reset` and `state.seed` on both environments, then compares the
/// `state.verify` probes. Returns `None` when there is nothing to prepare and
/// nothing in the run depends on state.
async fn prepare_state<T: Transport>(ctx: &Ctx<'_, T>, any_mutating: bool) -> Result<Option<StateReport>, crate::config::ConfigError> {
    use crate::config::{ConfigError, EnvironmentName, StateAction};
    let plan = &ctx.config.state;
    if plan.is_empty() {
        return Ok(any_mutating.then(|| StateReport {
            status: StateStatus::NotVerified,
            message: Some(
                "Scenarios change state, and nothing resets, seeds or verifies it. If the environments hold different data, differences can come from the data rather than the code."
                    .to_string(),
            ),
            steps: Vec::new(),
            differences: Vec::new(),
        }));
    }
    let environments = &ctx.config.environments;
    let holder = Scenario {
        id: "state".to_string(),
        name: "state".to_string(),
        description: None,
        source: crate::scenario::Source {
            kind: crate::scenario::SourceKind::Workflow,
            file: None,
            operation: None,
            variation: None,
        },
        tags: Vec::new(),
        variables: IndexMap::new(),
        setup: Vec::new(),
        steps: Vec::new(),
        teardown: Vec::new(),
        comparison: None,
        serial: true,
        expects: crate::scenario::Expectation::Success,
        bindings: Vec::new(),
        secured: false,
    };
    let mut report = StateReport {
        status: StateStatus::Prepared,
        message: None,
        steps: Vec::new(),
        differences: Vec::new(),
    };
    plan.check()?;
    let phases: [(&str, &Vec<StateAction>); 3] = [("reset", &plan.reset), ("seed", &plan.seed), ("verify", &plan.verify)];
    // Before anything is sent: every write the plan makes must be authorised on the environment
    // it goes to. Otherwise one environment would be reset and the other left as it was.
    if !ctx.options.allow_mutations {
        for (phase, actions) in phases {
            for (index, action) in actions.iter().enumerate() {
                let Some(value) = &action.request else { continue };
                let request = crate::scenario::parse_request(value, &format!("state.{phase}[{index}]"))?;
                if crate::scenario::is_safe_method(&request.method) {
                    continue;
                }
                for (side, env, label) in [
                    (EnvironmentName::Baseline, &environments.baseline, "baseline"),
                    (EnvironmentName::Candidate, &environments.candidate, "candidate"),
                ] {
                    if action.only.map_or(true, |only| only == side) && !env.mutations_allowed() {
                        let name = action
                            .name
                            .clone()
                            .unwrap_or_else(|| format!("{} {}", request.method, request.path));
                        report.steps.push(StateStep {
                            phase: phase.to_string(),
                            name: name.clone(),
                            baseline: None,
                            candidate: None,
                            ok: false,
                        });
                        report.status = StateStatus::Failed;
                        report.message = Some(format!(
                            "`{name}` is a mutating request and the {label} environment is not a local address, so nothing was sent to either environment. Set `allow_mutations: true` on it or pass --allow-mutations."
                        ));
                        return Ok(Some(report));
                    }
                }
            }
        }
    }
    for (phase, actions) in phases {
        for (index, action) in actions.iter().enumerate() {
            let context = format!("state.{phase}[{index}]");
            let request = match (&action.request, &action.command) {
                (Some(value), None) => Some(crate::scenario::parse_request(value, &context)?),
                (None, Some(_)) => None,
                _ => return Err(ConfigError::new(format!("{context} needs exactly one of `request` or `command`"))),
            };
            if phase == "verify" {
                match &request {
                    Some(r) if crate::scenario::is_safe_method(&r.method) => {}
                    _ => {
                        return Err(
                            ConfigError::new(format!("{context}: a verify step must be a read-only request (GET or HEAD)"))
                                .hint("verify steps are compared between the environments; put writes under `reset` or `seed`"),
                        )
                    }
                }
            }
            let name = action.name.clone().unwrap_or_else(|| match (&request, &action.command) {
                (Some(r), _) => format!("{} {}", r.method, r.path),
                (None, Some(c)) => c.clone(),
                _ => context.clone(),
            });
            let wanted = |side: EnvironmentName| action.only.map_or(true, |only| only == side);
            let mut step = StateStep {
                phase: phase.to_string(),
                name: name.clone(),
                baseline: None,
                candidate: None,
                ok: true,
            };
            let fail = |report: &mut StateReport, step: StateStep, message: String| {
                report.steps.push(StateStep { ok: false, ..step });
                report.status = StateStatus::Failed;
                report.message = Some(message);
            };

            let Some(request) = request else {
                // A local command, once per environment.
                let command = action.command.as_deref().unwrap_or_default();
                for (side, env, slot) in [
                    (EnvironmentName::Baseline, &environments.baseline, 0),
                    (EnvironmentName::Candidate, &environments.candidate, 1),
                ] {
                    if !wanted(side) {
                        continue;
                    }
                    let label = if slot == 0 { "baseline" } else { "candidate" };
                    let began = ctx.pace.began.elapsed();
                    let outcome = run_command(command, label, &display_url(&ctx.redactor, &env.url), &ctx.config.base_dir).await;
                    // A command that prepares an environment changes its state like a request
                    // does, and gives no answer to read that environment's clock from.
                    let side = if slot == 0 { Side::Baseline } else { Side::Candidate };
                    ctx.pace.wrote(side, None, began, ctx.pace.began.elapsed());
                    let shown = match &outcome {
                        Ok(()) => "exit 0".to_string(),
                        Err(e) => ctx.redactor.text(e),
                    };
                    if slot == 0 {
                        step.baseline = Some(shown.clone());
                    } else {
                        step.candidate = Some(shown.clone());
                    }
                    if outcome.is_err() {
                        fail(&mut report, step, format!("`{name}` failed for the {label} environment: {shown}"));
                        return Ok(Some(report));
                    }
                }
                report.steps.push(step);
                continue;
            };

            let mutating = !crate::scenario::is_safe_method(&request.method);
            let spec = Step {
                id: format!("{phase}-{}", index + 1),
                name: name.clone(),
                request,
                extract: IndexMap::new(),
                compare: phase == "verify",
                comparison: None,
                expect_status: None,
                assertions: Vec::new(),
                promises_json: false,
            };
            let mut observed: [Option<Observed>; 2] = [None, None];
            for (slot, (side, env, transport_side)) in [
                (EnvironmentName::Baseline, &environments.baseline, Side::Baseline),
                (EnvironmentName::Candidate, &environments.candidate, Side::Candidate),
            ]
            .into_iter()
            .enumerate()
            {
                if !wanted(side) {
                    continue;
                }
                let label = if slot == 0 { "baseline" } else { "candidate" };
                if mutating && !ctx.options.allow_mutations && !env.mutations_allowed() {
                    fail(
                        &mut report,
                        step,
                        format!(
                            "`{name}` is a mutating request and the {label} environment is not a local address. Set `allow_mutations: true` on it or pass --allow-mutations."
                        ),
                    );
                    return Ok(Some(report));
                }
                let built = match build_request(ctx, &holder, &spec, env, &env.variables) {
                    Ok(built) => built,
                    Err(e) => return Err(ConfigError::new(format!("{context}: {e}"))),
                };
                let left = ctx.pace.began.elapsed();
                let sent = send(ctx, transport_side, &built.prepared, false).await;
                // What a person lists to reset or seed an environment changes its state
                // whatever its method says: a reset behind a GET is a reset. (A request whose
                // method is not a safe one was noted when it was sent.)
                if phase != "verify" && !mutating {
                    ctx.pace
                        .wrote(transport_side, sent.as_ref().ok().and_then(date_of), left, ctx.pace.began.elapsed());
                }
                let (shown, ok) = match &sent {
                    Ok(raw) => (raw.status.to_string(), raw.status < 400),
                    Err(e) => (ctx.redactor.text(&e.message), false),
                };
                if slot == 0 {
                    step.baseline = Some(shown.clone());
                } else {
                    step.candidate = Some(shown.clone());
                }
                if !ok {
                    fail(
                        &mut report,
                        step,
                        format!("`{name}` did not succeed on the {label} environment ({shown})"),
                    );
                    return Ok(Some(report));
                }
                observed[slot] = sent.ok().as_ref().map(observe);
            }
            if phase == "verify" {
                if let [Some(b), Some(c)] = &observed {
                    let mut differences = diff::compare(b, c, &ctx.rules, &Correlation::default());
                    for difference in &mut differences {
                        ctx.redactor.difference(difference);
                        bound_difference(difference, ctx.config.report.max_body_bytes);
                        difference.id = fingerprint("state", &spec.id, difference);
                    }
                    step.ok = differences.is_empty();
                    report.differences.extend(differences);
                }
            }
            report.steps.push(step);
        }
    }
    if !report.differences.is_empty() {
        report.status = StateStatus::Differs;
        report.message = Some(
            "The verify probes returned different answers, so the environments hold different data. Scenarios were not run: any difference could come from the data rather than the code."
                .to_string(),
        );
    } else if !plan.verify.is_empty() {
        report.status = StateStatus::Equivalent;
    }
    Ok(Some(report))
}

/// Runs one preparation command through the platform shell.
async fn run_command(command: &str, environment: &str, url: &str, dir: &std::path::Path) -> Result<(), String> {
    let (shell, flag) = if cfg!(windows) { ("cmd", "/C") } else { ("sh", "-c") };
    let (command, environment, url, dir) = (command.to_string(), environment.to_string(), url.to_string(), dir.to_path_buf());
    let output = tokio::task::spawn_blocking(move || {
        std::process::Command::new(shell)
            .arg(flag)
            .arg(&command)
            .current_dir(if dir.as_os_str().is_empty() {
                std::path::PathBuf::from(".")
            } else {
                dir
            })
            .env("PARITY_ENVIRONMENT", &environment)
            .env("PARITY_URL", &url)
            .stdin(std::process::Stdio::null())
            .output()
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("could not start: {e}"))?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let last = stderr.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or_default();
    Err(format!(
        "exit {}{}",
        output
            .status
            .code()
            .map(|c| c.to_string())
            .unwrap_or_else(|| "by signal".to_string()),
        if last.is_empty() {
            String::new()
        } else {
            format!(": {}", last.chars().take(200).collect::<String>())
        }
    ))
}

fn initial_vars<T: Transport>(ctx: &Ctx<'_, T>, scenario: &Scenario, env: &Environment) -> Vars {
    let mut vars: Vars = env.variables.clone();
    // A resource that exists in both environments, under each one's own identifier; failing
    // that, the value the description suggested.
    let baseline_side = std::ptr::eq(env, &ctx.config.environments.baseline);
    for binding in &scenario.bindings {
        let found = ctx
            .config
            .comparison
            .identity
            .as_ref()
            .and_then(|identity| identity.0.existing_for(&binding.collection, &binding.param))
            .map(|(b, c)| if baseline_side { b } else { c });
        vars.insert(binding.var.clone(), found.unwrap_or_else(|| binding.fallback.clone()));
    }
    // Scenario variables may reference built-ins (`{{$run}}`) and earlier variables.
    for (name, value) in &scenario.variables {
        let scope = format!("{}\u{1f}vars\u{1f}{name}", scenario.id);
        let rendered = {
            let tctx = TemplateContext::new(&vars, &ctx.nonce, ctx.config.generation.seed, &ctx.now, &scope);
            tctx.render_json(value).unwrap_or_else(|_| value.clone())
        };
        vars.insert(name.clone(), rendered);
    }
    vars
}

// ───────────────────────────── one step ─────────────────────────────

struct Executed {
    result: StepResult,
    abort: Option<Abort>,
    unmet: Vec<String>,
    baseline_observed: Option<Observed>,
    candidate_observed: Option<Observed>,
    /// See [`Kept::readings`].
    readings: Vec<diff::InRunReading>,
}

struct Built {
    prepared: PreparedRequest,
    record: RequestRecord,
    /// An identifier in the request that only the baseline has, with no established counterpart.
    unresolved: Option<String>,
}

/// Resolves the identifiers a request names, for one environment.
///
/// A request written by hand, or recorded, names a resource by the identifier it has where it
/// was written: the baseline. Where each environment generated its own identifiers the
/// candidate knows that resource under another one. Only two places are looked at, a whole
/// segment of the address and a whole query value, and only as the scenario wrote them:
/// nothing that came from a variable, no header, no body, no part of a longer string, and
/// never the host or the credentials. A segment is replaced only by the candidate identifier
/// of an established pair, and the report shows both.
#[allow(clippy::type_complexity)]
fn resolve_identifiers(
    identity: Option<&crate::identity::IdentityMap>,
    request: &crate::scenario::RequestSpec,
    for_candidate: bool,
) -> (String, Vec<(String, Value)>, Vec<String>, Option<String>) {
    use crate::identity::Resolution;
    let Some(identity) = identity else {
        return (request.path.clone(), request.query.clone(), Vec::new(), None);
    };
    let mut resolved = Vec::new();
    let mut unresolved = None;
    let mut settle = |written: &str| -> Option<String> {
        if written.is_empty() || written.contains("{{") {
            return None;
        }
        match identity.resolve(written) {
            Resolution::Counterpart(counterpart, label) => {
                if for_candidate {
                    resolved.push(format!("`{written}` → `{counterpart}` ({label})"));
                    Some(counterpart)
                } else {
                    None
                }
            }
            Resolution::Unresolved => {
                unresolved.get_or_insert_with(|| written.to_string());
                None
            }
            Resolution::AsWritten => None,
        }
    };
    let (address, tail) = match request.path.split_once('?') {
        Some((address, tail)) => (address, Some(tail)),
        None => (request.path.as_str(), None),
    };
    let mut path: String = address
        .split('/')
        .map(|segment| settle(segment).unwrap_or_else(|| segment.to_string()))
        .collect::<Vec<_>>()
        .join("/");
    if let Some(tail) = tail {
        path.push('?');
        path.push_str(tail);
    }
    let query = request
        .query
        .iter()
        .map(|(name, value)| match value {
            Value::String(text) => (
                name.clone(),
                settle(text.as_str()).map(Value::String).unwrap_or_else(|| value.clone()),
            ),
            other => (name.clone(), other.clone()),
        })
        .collect();
    (path, query, resolved, unresolved)
}

fn build_request<T: Transport>(
    ctx: &Ctx<'_, T>,
    scenario: &Scenario,
    step: &Step,
    env: &Environment,
    vars: &Vars,
) -> Result<Built, TemplateError> {
    let scope = format!("{}\u{1f}{}", scenario.id, step.id);
    let tctx = TemplateContext::new(vars, &ctx.nonce, ctx.config.generation.seed, &ctx.now, &scope);
    let request = &step.request;

    // Where the scenario names a resource by the baseline's identifier, each environment is
    // asked for its own.
    let for_candidate = std::ptr::eq(env, &ctx.config.environments.candidate);
    let identity = ctx.config.comparison.identity.as_ref().map(|shared| shared.0.as_ref());
    let (resolved_path, resolved_query, resolved, unresolved) = resolve_identifiers(identity, request, for_candidate);

    let path = tctx.render_text(&resolved_path, &|s| utf8_percent_encode(s, PATH_VALUE).to_string())?;
    let mut query: Vec<(String, String)> = env.query.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    for (name, value) in &resolved_query {
        // A generated value never replaces a query parameter the environment configures (an API key, for one).
        if scenario.source.kind == crate::scenario::SourceKind::Openapi && env.query.contains_key(name) {
            continue;
        }
        match tctx.render_json(value)? {
            Value::Null => {}
            Value::Array(items) => {
                for item in items {
                    query.push((name.clone(), scalar_text(&item)));
                }
            }
            other => query.push((name.clone(), scalar_text(&other))),
        }
    }
    // Credentials embedded in the environment URL are sent as Basic auth (unless `auth` is
    // configured) and never left in the request URL, where they would end up in logs.
    let (base_owned, url_credentials) = split_credentials(&env.url);
    let base = base_owned.trim_end_matches('/');
    let mut url = format!("{base}{path}");
    if !query.is_empty() {
        let encoded: String = url::form_urlencoded::Serializer::new(String::new())
            .extend_pairs(query.iter())
            .finish();
        url.push(if url.contains('?') { '&' } else { '?' });
        url.push_str(&encoded);
    }

    let mut headers: Vec<(String, String)> = vec![("accept".to_string(), "application/json".to_string())];
    let mut set = |name: &str, value: String| {
        let lower = name.to_ascii_lowercase();
        headers.retain(|(k, _)| *k != lower);
        headers.push((lower, value));
    };
    for (name, value) in &env.headers {
        set(name, value.clone());
    }
    match &env.auth {
        Some(Auth::Bearer(token)) => set("authorization", format!("Bearer {token}")),
        Some(Auth::Basic { username, password }) => {
            let encoded = base64::engine::general_purpose::STANDARD.encode(format!("{username}:{password}"));
            set("authorization", format!("Basic {encoded}"));
        }
        Some(Auth::Header { name, value }) => set(name, value.clone()),
        None => {
            if let Some((username, password)) = &url_credentials {
                let encoded = base64::engine::general_purpose::STANDARD.encode(format!("{username}:{password}"));
                set("authorization", format!("Basic {encoded}"));
            }
        }
    }
    let mut record_body = None;
    let mut record_text = None;
    let body = match &request.body {
        Body::None => None,
        Body::Json(template) => {
            let rendered = tctx.render_json(template)?;
            set("content-type", "application/json".to_string());
            let bytes = serde_json::to_vec(&rendered).unwrap_or_default();
            record_body = Some(ctx.redactor.body(&rendered));
            Some(bytes)
        }
        Body::Text(template) => {
            let rendered = tctx.render_text(template, &|s| s.to_string())?;
            record_text = Some(ctx.redactor.text(&rendered));
            Some(rendered.into_bytes())
        }
    };
    // What the environment configures (credentials, fixed headers) is known to be right. A value
    // invented by the generator for a header the API description happens to declare is not, so it
    // never replaces one. A hand-written scenario may still override on purpose.
    let generated = scenario.source.kind == crate::scenario::SourceKind::Openapi;
    let mut configured: Vec<String> = env.headers.keys().map(|k| k.to_ascii_lowercase()).collect();
    match &env.auth {
        Some(Auth::Header { name, .. }) => configured.push(name.to_ascii_lowercase()),
        Some(_) => configured.push("authorization".to_string()),
        None if url_credentials.is_some() => configured.push("authorization".to_string()),
        None => {}
    }
    for (name, value) in &request.headers {
        if generated && configured.contains(&name.to_ascii_lowercase()) {
            continue;
        }
        let rendered = tctx.render_text(value, &|s| s.to_string())?;
        set(name, rendered);
    }

    // The address exactly as the scenario wrote it, when what was sent differs.
    let written = if resolved.is_empty() {
        None
    } else {
        let as_written = tctx.render_text(&request.path, &|s| utf8_percent_encode(s, PATH_VALUE).to_string())?;
        Some(ctx.redactor.url(&format!("{base}{as_written}")))
    };
    let record = RequestRecord {
        method: request.method.clone(),
        url: ctx.redactor.url(&url),
        headers: ctx.redactor.headers(&headers),
        body: record_body,
        body_text: record_text,
        written,
        resolved,
    };
    Ok(Built {
        prepared: PreparedRequest {
            method: request.method.clone(),
            url,
            headers,
            body,
        },
        record,
        unresolved,
    })
}

/// Splits `https://user:pass@host` into the bare URL and its credentials.
fn split_credentials(raw: &str) -> (String, Option<(String, String)>) {
    match url::Url::parse(raw) {
        Ok(mut parsed) if !parsed.username().is_empty() || parsed.password().is_some() => {
            let decode = |s: &str| percent_encoding::percent_decode_str(s).decode_utf8_lossy().into_owned();
            let credentials = (decode(parsed.username()), decode(parsed.password().unwrap_or_default()));
            let _ = parsed.set_username("");
            let _ = parsed.set_password(None);
            (parsed.to_string(), Some(credentials))
        }
        _ => (raw.to_string(), None),
    }
}

fn scalar_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn observe(raw: &RawResponse) -> Observed {
    let mut headers: Vec<(String, String)> = Vec::new();
    for (name, value) in &raw.headers {
        let lower = name.to_ascii_lowercase();
        match headers.iter_mut().find(|(k, _)| *k == lower) {
            Some((_, existing)) => {
                existing.push_str(", ");
                existing.push_str(value);
            }
            None => headers.push((lower, value.clone())),
        }
    }
    let content_type = headers
        .iter()
        .find(|(k, _)| k == "content-type")
        .map(|(_, v)| v.to_ascii_lowercase())
        .unwrap_or_default();
    let mut exact = diff::ExactNumbers::default();
    let body = if raw.body.is_empty() {
        ObservedBody::Empty
    } else {
        match std::str::from_utf8(&raw.body) {
            Ok(text) => {
                let looks_json = content_type.contains("json") || matches!(text.trim_start().as_bytes().first(), Some(b'{') | Some(b'['));
                match looks_json.then(|| serde_json::from_str::<Value>(text).ok()).flatten() {
                    Some(json) => {
                        // Reading a number into a float rounds it; the ones written with
                        // more digits than a float holds are kept as written beside it.
                        exact = diff::ExactNumbers::of(text);
                        ObservedBody::Json(json)
                    }
                    None => ObservedBody::Text(text.to_string()),
                }
            }
            Err(_) => ObservedBody::Binary(raw.body.len(), hex::encode(Sha256::digest(&raw.body))),
        }
    };
    Observed {
        status: raw.status,
        headers,
        body,
        exact,
    }
}

/// Whether a request path ends in a name that marks its answer as a secret.
fn secret_endpoint(path: &str) -> bool {
    let last = path
        .split(['?', '#'])
        .next()
        .unwrap_or_default()
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or_default();
    !last.is_empty() && !last.contains('{') && crate::redact::is_default_sensitive_field(last)
}

fn response_record<T: Transport>(ctx: &Ctx<'_, T>, raw: &RawResponse, observed: &Observed) -> ResponseRecord {
    let limit = ctx.config.report.max_body_bytes;
    let truncated = raw.body.len() > limit;
    let (body, body_text) = if truncated {
        (None, None)
    } else {
        match &observed.body {
            ObservedBody::Json(v) => (Some(ctx.redactor.body(v)), None),
            ObservedBody::Text(t) => (None, Some(ctx.redactor.text(t))),
            ObservedBody::Binary(len, hash) => (None, Some(format!("<{len} bytes of binary data, sha256:{hash}>"))),
            ObservedBody::Empty => (None, None),
        }
    };
    ResponseRecord {
        status: raw.status,
        headers: ctx.redactor.headers(&observed.headers),
        body,
        body_text,
        body_bytes: raw.body.len(),
        truncated,
        withheld: false,
        duration_ms: raw.duration.as_millis() as u64,
    }
}

fn extract_value(from: &ExtractFrom, observed: &Observed) -> Option<Value> {
    match from {
        ExtractFrom::Body(path) => observed.json().and_then(|body| path.first(body)).filter(|v| !v.is_null()).cloned(),
        ExtractFrom::Header(name) => observed.header(name).map(|v| Value::String(v.to_string())),
        ExtractFrom::Status => Some(Value::from(observed.status)),
    }
}

fn describe_extract(from: &ExtractFrom) -> String {
    match from {
        ExtractFrom::Body(path) => path.to_string(),
        ExtractFrom::Header(name) => format!("header {name}"),
        ExtractFrom::Status => "status".to_string(),
    }
}

async fn send<T: Transport>(
    ctx: &Ctx<'_, T>,
    side: Side,
    request: &PreparedRequest,
    teardown: bool,
) -> Result<RawResponse, TransportError> {
    ctx.requests.fetch_add(1, Ordering::SeqCst);
    let sent = ctx.pace.began.elapsed();
    let result = if teardown {
        // Teardown still runs after cancellation, but is not allowed to hang the exit.
        match tokio::time::timeout(
            TEARDOWN_GRACE.max(Duration::from_millis(ctx.config.execution.timeout_ms.min(5_000))),
            ctx.transport.send(side, request),
        )
        .await
        {
            Ok(result) => result,
            Err(_) => Err(TransportError::new(TransportErrorKind::Timeout, "teardown request timed out")),
        }
    } else {
        tokio::select! {
            result = ctx.transport.send(side, request) => result,
            _ = ctx.cancel.cancelled() => Err(TransportError::new(TransportErrorKind::Cancelled, "cancelled")),
        }
    };
    // A request that changes state, or may have (one that was not answered may still have
    // been carried out): what the environment holds from now on may have been recorded then.
    if !crate::scenario::is_safe_method(&request.method) {
        ctx.pace
            .wrote(side, result.as_ref().ok().and_then(date_of), sent, ctx.pace.began.elapsed());
    }
    result
}

/// The `Date` header of an answer.
fn date_of(raw: &RawResponse) -> Option<&str> {
    raw.headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("date"))
        .map(|(_, value)| value.as_str())
}

fn transport_abort(baseline: Option<&TransportError>, candidate: Option<&TransportError>) -> Abort {
    let kind_of = |e: &TransportError| e.kind;
    let first = baseline.or(candidate).expect("at least one side failed");
    if kind_of(first) == TransportErrorKind::Cancelled || candidate.map(kind_of) == Some(TransportErrorKind::Cancelled) {
        return Abort {
            outcome: Outcome::Skipped,
            code: ReasonCode::Cancelled,
            message: "The run was cancelled.".to_string(),
        };
    }
    let too_large = [baseline, candidate]
        .into_iter()
        .flatten()
        .find(|e| e.kind == TransportErrorKind::TooLarge);
    if let Some(e) = too_large {
        return Abort {
            outcome: Outcome::Inconclusive,
            code: ReasonCode::ResponseTooLarge,
            message: format!("Not compared: {}.", e.message),
        };
    }
    let all_timeouts = [baseline, candidate]
        .into_iter()
        .flatten()
        .all(|e| e.kind == TransportErrorKind::Timeout);
    let (code, message) = match (baseline, candidate) {
        (Some(b), Some(c)) => (
            if all_timeouts {
                ReasonCode::Timeout
            } else {
                ReasonCode::BothUnreachable
            },
            format!("Both environments failed — baseline: {}; candidate: {}.", b.message, c.message),
        ),
        (Some(b), None) => (
            if all_timeouts {
                ReasonCode::Timeout
            } else {
                ReasonCode::BaselineUnreachable
            },
            format!(
                "The baseline environment failed: {}. The candidate responded, so nothing can be compared.",
                b.message
            ),
        ),
        (None, Some(c)) => (
            if all_timeouts {
                ReasonCode::Timeout
            } else {
                ReasonCode::CandidateUnreachable
            },
            format!(
                "The candidate environment failed: {}. This is an infrastructure failure, not a behavioural result.",
                c.message
            ),
        ),
        (None, None) => unreachable!(),
    };
    Abort {
        outcome: Outcome::Error,
        code,
        message,
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_step<T: Transport>(
    ctx: &Ctx<'_, T>,
    scenario: &Scenario,
    phase: Phase,
    step: &Step,
    rules: &CompiledComparison,
    vars_b: &mut Vars,
    vars_c: &mut Vars,
    corr: &mut Correlation,
) -> Executed {
    let environments = &ctx.config.environments;
    let teardown = phase == Phase::Teardown;
    let mut result = StepResult {
        id: step.id.clone(),
        name: step.name.clone(),
        phase,
        compared: step.compare,
        outcome: Outcome::Unchanged,
        reason: None,
        baseline: None,
        candidate: None,
        differences: Vec::new(),
        extracted: None,
        normalized: None,
    };
    let done = |result: StepResult, abort: Option<Abort>| Executed {
        result,
        abort,
        unmet: Vec::new(),
        baseline_observed: None,
        candidate_observed: None,
        readings: Vec::new(),
    };

    // 1. Build each side's request from its own context.
    let built_b = build_request(ctx, scenario, step, &environments.baseline, vars_b);
    let built_c = build_request(ctx, scenario, step, &environments.candidate, vars_c);
    let (built_b, built_c) = match (built_b, built_c) {
        (Ok(b), Ok(c)) => (b, c),
        (b, c) => {
            let mut parts = Vec::new();
            for (name, side) in [("baseline", &b), ("candidate", &c)] {
                if let Err(e) = side {
                    parts.push(format!("{name}: {e}"));
                }
            }
            let message = format!("Step `{}` could not be built — {}.", step.name, parts.join("; "));
            for (slot, side) in [(&mut result.baseline, b), (&mut result.candidate, c)] {
                *slot = Some(match side {
                    Ok(built) => Exchange {
                        request: Some(built.record),
                        response: None,
                        error: None,
                    },
                    Err(e) => Exchange {
                        request: None,
                        response: None,
                        error: Some(ExchangeError {
                            kind: TransportErrorKind::Template,
                            message: e.to_string(),
                        }),
                    },
                });
            }
            result.outcome = if teardown { Outcome::Skipped } else { Outcome::Inconclusive };
            result.reason = Some(message.clone());
            return done(
                result,
                Some(Abort {
                    outcome: Outcome::Inconclusive,
                    code: ReasonCode::TemplateError,
                    message,
                }),
            );
        }
    };

    // A request that names a resource by an identifier only the baseline has, with nothing
    // saying which of the candidate's resources that is: sending it to the candidate would get
    // "not found", and calling that a change would be blaming the candidate for the identifier.
    if let Some(identifier) = built_b.unresolved.clone().or_else(|| built_c.unresolved.clone()) {
        let message = format!(
            "Step `{}` names a resource by the identifier `{}`, which the baseline generated for itself. Nothing establishes which of the candidate's resources is the same one, so the request was not sent to either. Declare what identifies the resource under `identity.resources` (a key is proposed where one is evident: `parity rules`), or state the pair under `identity.map`.",
            step.name,
            ctx.redactor.text(&identifier)
        );
        result.baseline = Some(Exchange {
            request: Some(built_b.record),
            response: None,
            error: None,
        });
        result.candidate = Some(Exchange {
            request: Some(built_c.record),
            response: None,
            error: None,
        });
        result.outcome = if teardown { Outcome::Skipped } else { Outcome::Inconclusive };
        result.reason = Some(message.clone());
        return done(
            result,
            Some(Abort {
                outcome: Outcome::Inconclusive,
                code: ReasonCode::IdentityUnresolved,
                message,
            }),
        );
    }

    // 2. Send both, concurrently, noting how long the run had been going when the requests
    //    left and when each answer had arrived.
    let sent_at = ctx.pace.began.elapsed();
    let ((raw_b, arrived_b), (raw_c, arrived_c)) = tokio::join!(
        async {
            (
                send(ctx, Side::Baseline, &built_b.prepared, teardown).await,
                ctx.pace.began.elapsed(),
            )
        },
        async {
            (
                send(ctx, Side::Candidate, &built_c.prepared, teardown).await,
                ctx.pace.began.elapsed(),
            )
        }
    );
    let observed_b = raw_b.as_ref().ok().map(observe);
    let observed_c = raw_c.as_ref().ok().map(observe);
    let exchange = |record: RequestRecord, raw: &Result<RawResponse, TransportError>, observed: &Option<Observed>| Exchange {
        request: Some(record),
        response: match (raw, observed) {
            (Ok(raw), Some(observed)) => Some(response_record(ctx, raw, observed)),
            _ => None,
        },
        error: raw.as_ref().err().map(|e| ExchangeError {
            kind: e.kind,
            message: ctx.redactor.text(&e.message),
        }),
    };
    result.baseline = Some(exchange(built_b.record, &raw_b, &observed_b));
    result.candidate = Some(exchange(built_c.record, &raw_c, &observed_c));
    // An endpoint named like a secret that answers in plain text (`/user/gpg_key_token`) returns
    // the secret itself, with no member name to mark it. It is withheld like one.
    let secret_text = secret_endpoint(&step.request.path);
    if secret_text {
        for side in [&mut result.baseline, &mut result.candidate] {
            if let Some(text) = side.as_mut().and_then(|e| e.response.as_mut()).and_then(|r| r.body_text.as_mut()) {
                *text = crate::redact::REDACTED.to_string();
            }
        }
    }

    let (observed_b, observed_c) = match (observed_b, observed_c) {
        (Some(b), Some(c)) => (b, c),
        _ => {
            let abort = transport_abort(raw_b.as_ref().err(), raw_c.as_ref().err());
            result.outcome = if teardown { Outcome::Unchanged } else { abort.outcome };
            result.reason = Some(abort.message.clone());
            return done(result, Some(abort));
        }
    };
    if teardown {
        return done(result, None);
    }

    // 3. Responses that say nothing about behaviour.
    let expected = |status: u16| step.expect_status.as_ref().is_some_and(|list| list.contains(&status));
    let infra = |status: u16| ctx.config.execution.infrastructure_statuses.contains(&status) && !expected(status);
    if infra(observed_b.status) || infra(observed_c.status) {
        let which = match (infra(observed_b.status), infra(observed_c.status)) {
            (true, true) => format!(
                "both environments (baseline {}, candidate {})",
                observed_b.status, observed_c.status
            ),
            (true, false) => format!("the baseline ({})", diff::status_label(observed_b.status)),
            _ => format!("the candidate ({})", diff::status_label(observed_c.status)),
        };
        let message = format!(
            "Step `{}` hit a gateway/availability error in {which}. Treated as an infrastructure failure, not a behavioural result.",
            step.name
        );
        result.outcome = Outcome::Error;
        result.reason = Some(message.clone());
        return done(
            result,
            Some(Abort {
                outcome: Outcome::Error,
                code: ReasonCode::GatewayError,
                message,
            }),
        );
    }
    let limited = |status: u16| status == 429 && !expected(status);
    if limited(observed_b.status) || limited(observed_c.status) {
        let message = format!(
            "Step `{}` was rate limited (429). Lower execution.concurrency or raise the test environment's limits.",
            step.name
        );
        result.outcome = Outcome::Inconclusive;
        result.reason = Some(message.clone());
        return done(
            result,
            Some(Abort {
                outcome: Outcome::Inconclusive,
                code: ReasonCode::RateLimited,
                message,
            }),
        );
    }
    let rejected = |status: u16| matches!(status, 401 | 403) && !expected(status);
    if rejected(observed_b.status) && rejected(observed_c.status) {
        let message = format!(
            "Step `{}` was rejected by both environments ({} / {}), so the behaviour behind authentication was never exercised. \
             Check `auth` for each environment; if this response is the behaviour under test, declare it with `expect: {{ status: {} }}`.",
            step.name, observed_b.status, observed_c.status, observed_b.status
        );
        result.outcome = Outcome::Inconclusive;
        result.reason = Some(message.clone());
        return done(
            result,
            Some(Abort {
                outcome: Outcome::Inconclusive,
                code: ReasonCode::AuthRejected,
                message,
            }),
        );
    }

    if step.expect_status.is_none() && rejected(observed_b.status) != rejected(observed_c.status) {
        // One side lets the request in and the other does not. Far more often a credential or
        // permission that differs between the environments than a change in behaviour, and the
        // bodies behind it were never comparable. Declaring the status makes it the behaviour under test.
        let (who, other, status, other_status) = if rejected(observed_c.status) {
            ("candidate", "baseline", observed_c.status, observed_b.status)
        } else {
            ("baseline", "candidate", observed_b.status, observed_c.status)
        };
        let message = format!(
            "Step `{}` was rejected by the {who} only ({status}) while the {other} answered {other_status}. \
             Check `auth` for the {who} environment. If this rejection is the change under test, declare it with `expect: {{ status: {other_status} }}` and it will be reported as a difference.",
            step.name
        );
        result.outcome = Outcome::Inconclusive;
        result.reason = Some(message.clone());
        return done(
            result,
            Some(Abort {
                outcome: Outcome::Inconclusive,
                code: ReasonCode::CredentialsRejected,
                message,
            }),
        );
    }

    // A page where the description says JSON. Servers that also host a web application answer
    // any address they do not know with its front page and a 200, so two identical pages say
    // that the address is wrong (a base path, usually), and nothing about the operation.
    let page = |observed: &Observed| {
        (200..300).contains(&observed.status)
            && matches!(observed.body, ObservedBody::Text(_))
            && observed
                .header("content-type")
                .is_some_and(|kind| kind.to_ascii_lowercase().contains("html"))
    };
    if step.promises_json && step.expect_status.is_none() && page(&observed_b) && page(&observed_c) {
        let message = format!(
            "Step `{}` was answered by both environments with a web page (`text/html`), where the description says this operation returns JSON. That is what a server does with an address it has no operation for, so the operation was not exercised. Check that the environment URLs and the description's base path (`base_path` on the source) lead to the API.",
            step.name
        );
        result.outcome = Outcome::Inconclusive;
        result.reason = Some(message.clone());
        return done(
            result,
            Some(Abort {
                outcome: Outcome::Inconclusive,
                code: ReasonCode::NotTheOperation,
                message,
            }),
        );
    }

    let mut abort: Option<Abort> = None;
    let mut unmet = Vec::new();
    let mut readings: Vec<diff::InRunReading> = Vec::new();

    let mut extraction_failure: Option<String> = None;
    // 4. Extract variables — each side from its own response, into its own context. This happens
    //    before comparing so the values generated by this very step are already correlated.
    if !step.extract.is_empty() {
        let mut extracted = Extracted::default();
        let mut missing: Vec<String> = Vec::new();
        for (name, spec) in &step.extract {
            let value_b = extract_value(&spec.from, &observed_b);
            let value_c = extract_value(&spec.from, &observed_c);
            if let (Some(b), Some(c)) = (&value_b, &value_c) {
                if spec.correlate {
                    corr.add(name, b, c);
                }
            }
            for (side, value, vars, out) in [
                ("baseline", value_b, &mut *vars_b, &mut extracted.baseline),
                ("candidate", value_c, &mut *vars_c, &mut extracted.candidate),
            ] {
                match value {
                    Some(v) => {
                        let shown = if ctx.redactor.is_sensitive_field(name) {
                            Value::String(crate::redact::REDACTED.to_string())
                        } else {
                            ctx.redactor.body(&v)
                        };
                        out.insert(name.clone(), shown);
                        vars.insert(name.clone(), v);
                    }
                    None if spec.optional => {}
                    None => missing.push(format!("`{name}` ({}) from the {side} response", describe_extract(&spec.from))),
                }
            }
        }
        result.extracted = Some(extracted);
        if !missing.is_empty() {
            extraction_failure = Some(format!(
                "Step `{}` could not extract {}; later steps depend on it.",
                step.name,
                missing.join(" and ")
            ));
        }
    }

    // 5. Compare.
    if step.compare {
        // What the run knows about the two answers: its span on each environment's own
        // clock, as the answer shows it, and what each request carried.
        let sent = |prepared: &PreparedRequest| {
            format!(
                "{}\n{}\n{}",
                prepared.url,
                percent_encoding::percent_decode_str(&prepared.url).decode_utf8_lossy(),
                prepared.body.as_deref().map(String::from_utf8_lossy).unwrap_or_default()
            )
        };
        let (sent_b, sent_c) = (sent(&built_b.prepared), sent(&built_c.prepared));
        let (wrote_b, wrote_c) = ctx.pace.writes();
        let in_run = diff::InRun {
            spans: (
                ctx.pace.span(&observed_b, sent_at, arrived_b),
                ctx.pace.span(&observed_c, sent_at, arrived_c),
            ),
            sent: (&sent_b, &sent_c),
            writes: (&wrote_b, &wrote_c),
        };
        let (mut differences, normalized, in_run_readings) = diff::compare_in_run(&observed_b, &observed_c, rules, corr, Some(in_run));
        readings = in_run_readings;
        if !normalized.is_empty() {
            result.normalized = Some(normalized);
        }
        if secret_text {
            let both_present = matches!((&observed_b.body, &observed_c.body), (ObservedBody::Text(b), ObservedBody::Text(c)) if !b.trim().is_empty() && !c.trim().is_empty());
            // Each environment issues its own. Compared by presence only where a person said
            // so: `normalize: [secrets]`, or an approved `secret` rule for this operation.
            // Otherwise two different secrets are reported, as unsettled and without their values.
            let rule = rules
                .approved_at(&[])
                .filter(|(_, kind, _)| *kind == crate::rules::RuleKind::Secret)
                .map(|(id, _, _)| id.to_string());
            let differs = |d: &Difference| both_present && d.location == diff::Location::Body && d.kind == DifferenceKind::BodyChanged;
            if rules.secrets_by_presence || rule.is_some() {
                let before = differences.len();
                differences.retain(|d| !differs(d));
                if differences.len() < before {
                    let counts = result.normalized.get_or_insert_with(Default::default);
                    match rule {
                        Some(id) => *counts.approved.entry(id).or_default() += 1,
                        None => counts.secrets += 1,
                    }
                }
            } else {
                for difference in differences.iter_mut().filter(|d| differs(d)) {
                    difference.unsettled = Some(diff::Unsettled::Secret);
                    difference.message = "The answer is a secret (the address is named as one) and differs between the environments. Each environment normally issues its own, which cannot be told from a change here.".to_string();
                }
            }
            for difference in differences
                .iter_mut()
                .chain(readings.iter_mut().filter_map(|reading| reading.if_stored.as_mut()))
                .filter(|d| d.location == diff::Location::Body)
            {
                for value in [&mut difference.baseline, &mut difference.candidate].into_iter().flatten() {
                    if value.is_string() {
                        *value = Value::String(crate::redact::REDACTED.to_string());
                    }
                }
                difference.redacted = true;
            }
        }
        if let Some(list) = &step.expect_status {
            let (ok_b, ok_c) = (list.contains(&observed_b.status), list.contains(&observed_c.status));
            let wanted = list.iter().map(|s| s.to_string()).collect::<Vec<_>>().join(" or ");
            if ok_b != ok_c && !differences.iter().any(|d| d.kind == DifferenceKind::StatusChanged) {
                differences.push(assertion_difference(&format!("status is {wanted}"), "status", ok_b, ok_c));
            } else if !ok_b && !ok_c {
                unmet.push(format!(
                    "Step `{}` expected status {wanted} but got {} in the baseline and {} in the candidate, so the intended behaviour was not exercised.",
                    step.name, observed_b.status, observed_c.status
                ));
            }
        }
        for assertion in &step.assertions {
            let (ok_b, ok_c) = (assertion.evaluate(observed_b.json()), assertion.evaluate(observed_c.json()));
            if ok_b != ok_c {
                differences.push(assertion_difference(&assertion.describe(), assertion.path.as_str(), ok_b, ok_c));
            } else if !ok_b {
                unmet.push(format!(
                    "Step `{}`: assertion `{}` fails in both environments.",
                    step.name,
                    assertion.describe()
                ));
            }
        }
        for difference in differences
            .iter_mut()
            .chain(readings.iter_mut().filter_map(|reading| reading.if_stored.as_mut()))
        {
            ctx.redactor.difference(difference);
            bound_difference(difference, ctx.config.report.max_body_bytes);
            difference.id = fingerprint(&scenario.id, &step.id, difference);
        }
        // A time that lies within the run and whose values are withheld: what is said of it
        // is still what it is, without the values, and not that the two differ (they may be
        // the same).
        for difference in differences.iter_mut().filter(|d| d.redacted && d.location == Location::Body) {
            if readings.iter().any(|reading| reading.path == difference.path) {
                difference.message = diff::withheld_reading(&difference.path);
            }
        }
        if !differences.is_empty() {
            result.outcome = Outcome::Changed;
        }
        result.differences = differences;
    } else {
        // Uncompared steps (setup, `compare: false`) must still work for the scenario to mean anything.
        let failed = |status: u16| status >= 400 && !expected(status);
        if failed(observed_b.status) || failed(observed_c.status) {
            let message = format!(
                "{} step `{}` did not succeed (baseline {}, candidate {}), so the rest of the scenario would not be testing what it claims to.",
                if phase == Phase::Setup { "Setup" } else { "Uncompared" },
                step.name,
                observed_b.status,
                observed_c.status
            );
            result.outcome = Outcome::Inconclusive;
            result.reason = Some(message.clone());
            abort = Some(Abort {
                outcome: Outcome::Inconclusive,
                code: ReasonCode::ExpectationUnmet,
                message,
            });
        }
    }

    if let Some(message) = extraction_failure {
        if abort.is_none() {
            if result.reason.is_none() {
                result.reason = Some(message.clone());
            }
            if result.differences.is_empty() {
                result.outcome = Outcome::Inconclusive;
            }
            abort = Some(Abort {
                outcome: Outcome::Inconclusive,
                code: ReasonCode::ExtractionFailed,
                message,
            });
        }
    }

    Executed {
        result,
        abort,
        unmet,
        baseline_observed: Some(observed_b),
        candidate_observed: Some(observed_c),
        readings,
    }
}

/// Keeps a difference from carrying more than `report.max_body_bytes` per side.
/// The comparison already happened on the full values; only the report is shortened.
fn bound_difference(difference: &mut Difference, limit: usize) {
    let mut shortened = false;
    for value in [&mut difference.baseline, &mut difference.candidate].into_iter().flatten() {
        let size = match value {
            Value::String(s) => s.len(),
            Value::Object(_) | Value::Array(_) => value.to_string().len(),
            _ => 0,
        };
        if size > limit {
            *value = Value::String(format!("<{size} bytes, left out of the report: larger than report.max_body_bytes>"));
            shortened = true;
        }
    }
    if shortened && !difference.message.contains("report.max_body_bytes") {
        difference
            .message
            .push_str(" The values are larger than report.max_body_bytes and were left out of the report.");
    }
}

fn assertion_difference(description: &str, path: &str, baseline_ok: bool, candidate_ok: bool) -> Difference {
    let word = |ok: bool| if ok { "holds" } else { "fails" };
    Difference {
        id: String::new(),
        kind: DifferenceKind::AssertionDiverged,
        location: Location::Assertion,
        path: path.to_string(),
        baseline: Some(Value::Bool(baseline_ok)),
        candidate: Some(Value::Bool(candidate_ok)),
        message: format!(
            "Assertion `{description}` {} in the baseline but {} in the candidate.",
            word(baseline_ok),
            word(candidate_ok)
        ),
        delta: None,
        unresolved_identity: false,
        unsettled: None,
        proposal: None,
        nondeterministic: false,
        candidate_varies: false,
        redacted: false,
    }
}

/// Stable identity of a difference: same scenario, step, location, kind and values → same id.
pub fn fingerprint(scenario_id: &str, step_id: &str, difference: &Difference) -> String {
    let mut hasher = Sha256::new();
    for part in [
        scenario_id,
        step_id,
        difference.location.as_str(),
        &difference.path,
        difference.kind.as_str(),
    ] {
        hasher.update(part.as_bytes());
        hasher.update([0x1f]);
    }
    for value in [&difference.baseline, &difference.candidate] {
        match value {
            Some(v) => hasher.update(v.to_string().as_bytes()),
            None => hasher.update(b"\x00absent"),
        }
        hasher.update([0x1f]);
    }
    format!("d_{}", hex::encode(&hasher.finalize()[..12]))
}

// ───────────────────────────── nondeterminism ─────────────────────────────

/// `$.items[3].score` → `$.items[*].score`
pub fn generalise(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    let mut chars = path.chars().peekable();
    while let Some(c) = chars.next() {
        out.push(c);
        if c == '[' && chars.peek().is_some_and(|n| n.is_ascii_digit()) {
            while chars.peek().is_some_and(|n| n.is_ascii_digit()) {
                chars.next();
            }
            out.push('*');
        }
    }
    out
}

/// When the run began, on the engine's clocks, and how many scenarios that only read may be
/// sending requests at once.
struct Pace {
    began: Instant,
    began_at: time::OffsetDateTime,
    reads: tokio::sync::Semaphore,
    /// When this run changed each environment's state (baseline, candidate): the time of each
    /// request whose method is not a safe one, and of each request and command listed to reset
    /// or seed it, on that environment's own clock.
    writes: std::sync::Mutex<(Vec<diff::RunSpan>, Vec<diff::RunSpan>)>,
}

impl Pace {
    fn begin(began: Instant, concurrency: usize) -> Pace {
        Pace {
            began,
            began_at: time::OffsetDateTime::now_utc(),
            reads: tokio::sync::Semaphore::new(concurrency.max(1)),
            writes: std::sync::Mutex::new((Vec::new(), Vec::new())),
        }
    }

    /// Notes that the run changed an environment's state, or may have: a request that left
    /// `sent` after the run began and was answered (or given up) `arrived` after it, with the
    /// `Date` header of its answer where there is one.
    fn wrote(&self, side: Side, date: Option<&str>, sent: Duration, arrived: Duration) {
        let span = diff::RunSpan::of_request(date, self.began_at, sent, arrived);
        let mut writes = self.writes.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let list = if side == Side::Baseline { &mut writes.0 } else { &mut writes.1 };
        if !list.last_mut().is_some_and(|last| last.absorb(&span)) {
            list.push(span);
        }
    }

    /// When the run has changed each environment's state so far.
    fn writes(&self) -> (Vec<diff::RunSpan>, Vec<diff::RunSpan>) {
        self.writes.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
    }

    /// The span of this run on the clock of the server that gave `observed`, for a request
    /// that left `sent` after the run began and whose answer had arrived `arrived` after it.
    fn span(&self, observed: &Observed, sent: Duration, arrived: Duration) -> diff::RunSpan {
        diff::RunSpan::of(observed.header("date"), self.began_at, sent, arrived)
    }
}

/// How many times each environment is asked again, at most, before a scenario that only
/// reads is reported as changed. A difference is a change only if the baseline gave its first
/// answer every time and the candidate never gave the baseline's.
///
/// What this leaves: a member that both environments fill at random from two values with
/// equal chance is reported as changed when the first two answers differ (1 in 2), every
/// further baseline answer repeats its first (1 in 2, `LOOKS` times) and every further
/// candidate answer differs from it (1 in 2, `LOOKS` times): 1 in 2^(2 × `LOOKS` + 1), which
/// is 1 in 2048. A member that is one value nine times in ten: about 1 in a million.
const LOOKS: usize = 5;
/// How many more times the baseline alone is asked where, after [`LOOKS`], a difference would
/// be called a change of which the candidate was seen to give different answers to the same
/// request and the baseline was not. That the candidate varies there is evidence that the
/// location is one that varies; saying that the baseline does not then takes more than six
/// answers that agree. A member that both environments fill at random from three values
/// agrees with itself six times running once in 243, and eighteen times once in 129 million.
const STEADY_LOOKS: usize = 12;
/// How many times a scenario that writes is replayed, at most (`execution.replay_mutating`).
const MAX_REPLAYS: usize = 3;
/// Pause between two looks, so values derived from a millisecond clock have moved on.
const REPLAY_PAUSE: Duration = Duration::from_millis(3);
/// The last look is taken no sooner than this after the first answers: long enough for a
/// clock that counts in whole seconds to have moved on. Scenarios wait for it without holding
/// their place, so it adds this much to a run, once, and not to each scenario.
const SECOND_LOOK: Duration = Duration::from_millis(1100);

/// What asking again could still tell about a scenario's differences.
struct Open {
    /// Differences that would make the scenario changed.
    changes: bool,
    /// Differences where the candidate was seen to give the baseline's answer some of the
    /// time, and the baseline has not been seen to vary.
    wavering: bool,
    /// Whether one of those could be the work of a clock that counts in seconds: two numbers,
    /// or two texts with digits in them, under any name.
    digits: bool,
    /// Times a moment apart, or coinciding, not yet seen to vary.
    clocks: bool,
    /// Other differences that are not counted as changes and were not seen to vary.
    other: bool,
    /// Differences that would make the scenario changed, where the candidate was seen to
    /// answer differently from one request to the next and the baseline was not.
    varying: bool,
    /// Times a moment apart, or coinciding, where the candidate was seen to give another
    /// value and the baseline was not.
    stamping: bool,
}

impl Open {
    fn of(steps: &[StepResult]) -> Open {
        use diff::Unsettled;
        let mut open = Open {
            changes: false,
            wavering: false,
            digits: false,
            clocks: false,
            other: false,
            varying: false,
            stamping: false,
        };
        // What a clock that counts in seconds could be behind: two numbers, or two texts with
        // digits in them. Not two times the engine reads that are further apart than two
        // clocks explain: a tick does not move a time by minutes.
        let ticking = |difference: &Difference| match (&difference.baseline, &difference.candidate) {
            (Some(b @ Value::Number(_)), Some(c @ Value::Number(_))) => !diff::far_apart(b, c, &difference.path),
            (Some(b @ Value::String(x)), Some(c @ Value::String(y))) => {
                let digit = |text: &str| text.bytes().any(|c| c.is_ascii_digit());
                digit(x) && digit(y) && !diff::far_apart(b, c, &difference.path)
            }
            _ => false,
        };
        for difference in steps.iter().flat_map(|s| &s.differences).filter(|d| !d.nondeterministic) {
            match difference.unsettled {
                None | Some(Unsettled::Intermittent) => {
                    if difference.unsettled.is_none() {
                        open.changes = true;
                        open.varying |= difference.candidate_varies;
                    } else {
                        open.wavering = true;
                    }
                    // Values withheld from the report cannot be looked at: taken as possible.
                    open.digits |= difference.redacted || ticking(difference);
                }
                Some(Unsettled::Clock | Unsettled::NumericTime) => {
                    open.clocks = true;
                    open.stamping |= difference.candidate_varies;
                }
                Some(_) => open.other = true,
            }
        }
        open
    }
}

/// Asks both environments again and marks every difference with what that showed: the
/// baseline varies there (`nondeterministic`), the candidate varies there and the baseline does
/// not (`candidate_varies`), the candidate's answers there include the baseline's own
/// (`Intermittent`). Returns `false` when a look that was needed could not be completed, in
/// which case the differences are left as they were found.
///
/// Where the candidate was seen to vary and the baseline was not, the baseline alone is asked
/// up to [`STEADY_LOOKS`] times more before that is called a change.
///
/// A scenario that only reads is looked at up to [`LOOKS`] times while a difference remains
/// that would be reported as a change, the last time no sooner than [`SECOND_LOOK`] after the
/// first answers where the difference is between two numbers or two texts that hold digits
/// (what a clock that counts in seconds would produce, under any name). One look is not
/// enough: two answers of one environment can agree by chance
/// where it is in fact unstable (a random pick from a short list, a clock that counts in
/// seconds read twice within the same second). A scenario whose differences are all
/// explained stops at once.
///
/// A time that is a moment from the other environment's, or coincides with it, is asked for
/// again from both environments once their clocks have moved on, whether or not it lies within
/// the run: what each environment then gives says what the time is ([`settle_readings`],
/// [`candidate_stamps`]).
///
/// A scenario that writes is replayed only where `execution.replay_mutating` says so, against
/// both environments (so that their state stays in step), as before.
async fn mark_nondeterministic<'a, T: Transport>(
    ctx: &Ctx<'a, T>,
    scenario: &Scenario,
    corr: &Correlation,
    kept: &[Kept],
    steps: &mut [StepResult],
    place: &mut Option<tokio::sync::SemaphorePermit<'a>>,
    waited: &mut Duration,
) -> bool {
    if scenario.is_mutating() {
        return replay_writes(ctx, scenario, corr, kept, steps).await;
    }
    let first_seen = Instant::now();
    let (mut looks, mut late, mut confirmed) = (0, false, false);
    loop {
        let open = Open::of(steps);
        // The baseline is asked every time while a difference is, or was, on its way to being
        // called a change: an endpoint that answers at random will have agreed with itself a
        // few times by luck, and each further answer halves, at worst, the chance of pinning
        // on the candidate what both of them do.
        let wait_for_clocks = if looks == 0 && (open.changes || open.clocks || open.other) {
            false
        } else if (open.changes || open.wavering) && looks < LOOKS {
            // The last look waits for the clocks to move on where a clock could be behind a
            // difference, or a time beside it has yet to be seen to move or to stay.
            looks + 1 == LOOKS && (open.digits || open.clocks)
        } else if open.clocks && !late {
            true
        } else if open.other && looks < 2 {
            false
        } else if open.varying && looks < LOOKS + STEADY_LOOKS {
            // Only the baseline is asked from here on: what is still to be learnt is whether
            // it varies as the candidate was seen to.
            false
        } else if open.stamping && !confirmed {
            // The candidate gave another time where the baseline had given the same one. The
            // baseline is asked once more, after the candidate: a time that both work out
            // from their clocks at a coarser grain (the start of a period) moves for both,
            // and the candidate may only have been asked just after it did.
            confirmed = true;
            false
        } else {
            if late {
                candidate_stamps(steps);
            }
            return true;
        };
        // Cut short: the looks that were still needed were not made.
        if ctx.cancel.is_cancelled() {
            return false;
        }
        let delayed = wait_for_clocks && !late;
        if delayed {
            *waited += second_look(ctx, first_seen, place).await;
            late = true;
        } else if looks > 0 {
            tokio::time::sleep(REPLAY_PAUSE).await;
        }
        looks += 1;
        if replay(ctx, scenario, Side::Baseline, corr, kept, Some(&mut *steps), place)
            .await
            .is_none()
        {
            return false;
        }
        // The candidate is asked again while something would still be called a change; and,
        // once the clocks have moved on, where a time has not been seen to move on the
        // baseline: whether the candidate holds its value too is what tells two recorded
        // times from a candidate that answers with the time of the request.
        let now = Open::of(steps);
        if ((now.changes && looks <= LOOKS) || (delayed && now.clocks))
            && replay(ctx, scenario, Side::Candidate, corr, kept, Some(&mut *steps), place)
                .await
                .is_none()
        {
            return false;
        }
        if delayed {
            settle_readings(kept, steps);
        }
    }
}

/// The difference of `step` that `reading` is about, while it is still reported as a time
/// that lies within the run.
fn reading_at(step: &StepResult, reading: &diff::InRunReading) -> Option<usize> {
    step.differences
        .iter()
        .position(|d| d.location == Location::Body && d.path == reading.path && d.message.contains(diff::WITHIN_RUN))
}

/// What is said of a time where the candidate, asked again, gave another value and the
/// baseline gave the same one.
const CANDIDATE_STAMPS: &str = " Asked again more than a second later, the baseline gave the same value again and the candidate gave another: the candidate answers here with a time it takes while answering, where the baseline holds a value. An environment that answers differently from one request to the next where the other does not has changed.";

/// After both environments were asked again with their clocks moved on: a time that lies
/// within the run and that each environment gave again was not taken from a clock while
/// answering. Both hold it.
///
/// Where each value lies within the time of a request of this run that changed its
/// environment's state, each environment recorded its own during the run, as far as a clock
/// can tell. Whether two such times agree is a matter of a tick, so the difference stays as it
/// was reported, in every run, and says what was seen.
///
/// Otherwise both were there before the run did anything (recorded in the few seconds before
/// it began, by a run that came just before this one, for instance), and they are compared as
/// any two stored values are: two equal ones are equal, and nothing is reported; two that
/// differ are reported as two recorded times a moment apart, or as a change where they are not
/// times the engine reads. What that comparison settled by a rule or a correspondence is
/// counted with it.
///
/// Where either environment gave another value, the difference stays as it was reported.
fn settle_readings(kept: &[Kept], steps: &mut [StepResult]) {
    for kept in kept {
        let step = &mut steps[kept.step_index];
        for reading in &kept.readings {
            let Some(at) = reading_at(step, reading) else { continue };
            if step.differences[at].nondeterministic || step.differences[at].candidate_varies {
                continue;
            }
            if reading.recorded_in_run {
                step.differences[at].message.push_str(diff::SEEN_RECORDED);
                continue;
            }
            match &reading.if_stored {
                Some(stored) => {
                    let mut stored = stored.clone();
                    stored.message.push_str(diff::SEEN_STORED);
                    step.differences[at] = stored;
                }
                None => {
                    step.differences.remove(at);
                }
            }
            if !reading.settled.is_empty() {
                step.normalized.get_or_insert_with(Default::default).add(&reading.settled);
            }
        }
        if step.differences.is_empty() && step.outcome == Outcome::Changed {
            step.outcome = Outcome::Unchanged;
        }
    }
}

/// Once every look was made, with the clocks moved on: a time the baseline gave again every
/// time and the candidate did not. The candidate answers with the time of the request where
/// the baseline holds a value. An environment that contradicts itself where the other does not
/// has changed, and a time is no exception: the difference is the change it is, and no rule is
/// proposed for it.
fn candidate_stamps(steps: &mut [StepResult]) {
    for difference in steps.iter_mut().flat_map(|step| &mut step.differences) {
        let time = matches!(difference.unsettled, Some(diff::Unsettled::Clock | diff::Unsettled::NumericTime));
        if time && difference.candidate_varies && !difference.nondeterministic {
            difference.unsettled = None;
            difference.message = difference.message.replace(CANDIDATE_VARIES, "");
            difference.message.push_str(CANDIDATE_STAMPS);
        }
    }
}

/// Waits until [`SECOND_LOOK`] after `first_seen`, giving up the scenario's place meanwhile.
/// Returns how long it waited.
async fn second_look<'a, T: Transport>(
    ctx: &Ctx<'a, T>,
    first_seen: Instant,
    place: &mut Option<tokio::sync::SemaphorePermit<'a>>,
) -> Duration {
    let wait = (first_seen + SECOND_LOOK).saturating_duration_since(Instant::now());
    step_aside(ctx, wait, place).await
}

/// Waits `wait` (or until the run is cancelled), giving up the scenario's place meanwhile, so
/// that scenarios which wait do so side by side. Returns how long it waited.
async fn step_aside<'a, T: Transport>(ctx: &Ctx<'a, T>, wait: Duration, place: &mut Option<tokio::sync::SemaphorePermit<'a>>) -> Duration {
    if wait.is_zero() {
        return wait;
    }
    let waiting = Instant::now();
    let held = place.take().is_some();
    tokio::select! {
        _ = tokio::time::sleep(wait) => {}
        _ = ctx.cancel.cancelled() => {}
    }
    if held {
        *place = ctx.pace.reads.acquire().await.ok();
    }
    waiting.elapsed()
}

/// How long an environment that refused to be asked again is left alone before it is asked
/// once more, where its answer does not say.
const REFUSAL_PAUSE: Duration = Duration::from_secs(1);
/// The longest a run waits for that. An environment that asks for more is not asked again.
const REFUSAL_PAUSE_MAX: Duration = Duration::from_secs(2);

/// What an answer that refuses a replay asks for: the seconds of its `Retry-After` header,
/// [`REFUSAL_PAUSE`] where it has none or gives a date. `None` where it asks for longer than
/// [`REFUSAL_PAUSE_MAX`].
fn refusal_pause(refused: &Observed) -> Option<Duration> {
    match refused.header("retry-after").map(|value| value.trim().parse::<u64>()) {
        Some(Ok(seconds)) => Some(Duration::from_secs(seconds)).filter(|wait| *wait <= REFUSAL_PAUSE_MAX),
        _ => Some(REFUSAL_PAUSE),
    }
}

/// An environment that limited the rate of a replay, or was unavailable for it, is asked once
/// more after a pause ([`refusal_pause`]): a look that could not be made says nothing, and a
/// difference that was never looked at again is reported on one sample. Returns the second
/// answer, whatever it is; `None` where the request was not made again.
async fn asked_once_more<'a, T: Transport>(
    ctx: &Ctx<'a, T>,
    side: Side,
    request: &PreparedRequest,
    refused: &Observed,
    place: &mut Option<tokio::sync::SemaphorePermit<'a>>,
) -> Option<Observed> {
    let wait = refusal_pause(refused)?;
    step_aside(ctx, wait, place).await;
    if ctx.cancel.is_cancelled() {
        return None;
    }
    send(ctx, side, request, false).await.ok().as_ref().map(observe)
}

/// `execution.replay_mutating`: a scenario that writes is run again against both environments.
/// The candidate's replay is compared with its own first run: a location where the candidate
/// disagrees with itself and the baseline does not is a change of a particular kind, and the
/// report should say which.
async fn replay_writes<T: Transport>(
    ctx: &Ctx<'_, T>,
    scenario: &Scenario,
    corr: &Correlation,
    kept: &[Kept],
    steps: &mut [StepResult],
) -> bool {
    let mut varied = false;
    for pass in 0..MAX_REPLAYS {
        if pass > 0 {
            let unexplained = steps.iter().flat_map(|s| &s.differences).any(|d| !d.nondeterministic);
            if !unexplained || (pass == 2 && !varied) || ctx.cancel.is_cancelled() {
                return true;
            }
            tokio::time::sleep(REPLAY_PAUSE).await;
        }
        // A scenario that writes holds no place among those that only read.
        if replay(ctx, scenario, Side::Candidate, corr, kept, Some(&mut *steps), &mut None)
            .await
            .is_none()
        {
            return false;
        }
        match replay(ctx, scenario, Side::Baseline, corr, kept, Some(&mut *steps), &mut None).await {
            Some(saw_variation) => varied |= saw_variation,
            None => return pass > 0,
        }
    }
    true
}

/// The rules one environment's answers are compared with each other under: the step's own,
/// approved ones included, without the correspondence between the two environments'
/// identifiers. That correspondence says which baseline identifier is which candidate one; it
/// means nothing between two answers of the same environment, and applying it there finds
/// every paired resource "missing".
fn own_rules<T: Transport>(ctx: &Ctx<'_, T>, scenario: &Scenario, step: &Step) -> CompiledComparison {
    let mut rules = compiled_for(ctx, scenario, Some(step));
    rules.identity = None;
    rules
}

/// Whether an answer to a replay says nothing about the behaviour asked about: the environment
/// limited the rate or was unavailable, where it had answered the first time.
fn replay_refused<T: Transport>(ctx: &Ctx<'_, T>, first: u16, replayed: u16) -> bool {
    replayed != first && (replayed == 429 || ctx.config.execution.infrastructure_statuses.contains(&replayed))
}

/// Asks the baseline once more for a read-only scenario and says where its answers differ from
/// the first time. Empty: steady, as far as two samples show. `None`: the replay could not be made.
async fn baseline_stability<'a, T: Transport>(
    ctx: &Ctx<'a, T>,
    scenario: &Scenario,
    kept: &[Kept],
    place: &mut Option<tokio::sync::SemaphorePermit<'a>>,
) -> Option<Vec<String>> {
    let env = &ctx.config.environments.baseline;
    let mut vars = initial_vars(ctx, scenario, env);
    let mut varied: Vec<String> = Vec::new();
    for (step_index, (phase, step)) in phases(scenario).enumerate() {
        if phase == Phase::Teardown || ctx.cancel.is_cancelled() {
            break;
        }
        let built = build_request(ctx, scenario, step, env, &vars).ok()?;
        let raw = send(ctx, Side::Baseline, &built.prepared, false).await.ok()?;
        let mut replayed = observe(&raw);
        let original = kept.iter().find(|k| k.step_index == step_index);
        if original.is_some_and(|original| replay_refused(ctx, original.baseline.status, replayed.status)) {
            replayed = asked_once_more(ctx, Side::Baseline, &built.prepared, &replayed, place).await?;
        }
        for (name, spec) in &step.extract {
            if let Some(value) = extract_value(&spec.from, &replayed) {
                vars.insert(name.clone(), value);
            }
        }
        let Some(original) = original else {
            continue;
        };
        if replay_refused(ctx, original.baseline.status, replayed.status) {
            return None;
        }
        for difference in diff::compare(
            &original.baseline,
            &replayed,
            &own_rules(ctx, scenario, step),
            &Correlation::default(),
        ) {
            let place = match difference.location {
                diff::Location::Status => "status".to_string(),
                diff::Location::Header => format!("header {}", difference.path),
                _ => generalise(&difference.path),
            };
            if !varied.contains(&place) && varied.len() < 12 {
                varied.push(place);
            }
        }
    }
    Some(varied)
}

const CANDIDATE_VARIES: &str = " The candidate answered differently here when asked twice; the values are one sample.";
const INTERMITTENT: &str = " Asked again, the candidate answered here as the baseline does: it gives this answer some of the time. That is neither a change nor a match.";

/// Whether a difference the baseline shows against itself explains a candidate difference.
///
/// The same location (array indices generalised) always does. A location *above* it
/// does only when the baseline's own difference replaced that whole value: if the
/// baseline's `$.user` is sometimes an object and sometimes null, anything under it is
/// unstable too. A list that merely gained or lost an element, or was reordered, says
/// nothing about the members of the elements that stayed.
fn explains(own: &Difference, candidate: &Difference) -> bool {
    if own.location != candidate.location {
        return false;
    }
    let (own_path, target) = (generalise(&own.path), generalise(&candidate.path));
    if own_path == target {
        return true;
    }
    let below = target.starts_with(&format!("{own_path}.")) || target.starts_with(&format!("{own_path}["));
    below
        && !matches!(
            own.kind,
            DifferenceKind::ElementAdded | DifferenceKind::ElementRemoved | DifferenceKind::OrderChanged
        )
}

/// Whether an environment gave the same answer twice: status, body, and every header but the
/// date of the answer.
fn same_answer(first: &Observed, again: &Observed) -> bool {
    let headers = |observed: &Observed| -> Vec<(String, String)> {
        let mut headers: Vec<(String, String)> = observed
            .headers
            .iter()
            .filter(|(name, _)| !name.eq_ignore_ascii_case("date"))
            .map(|(name, value)| (name.to_ascii_lowercase(), value.clone()))
            .collect();
        headers.sort();
        headers
    };
    first.status == again.status && first.body == again.body && first.exact == again.exact && headers(first) == headers(again)
}

/// One replay against one environment. With `steps`, the replayed answers are compared with
/// the first ones and the differences of the scenario are marked: for the baseline, the ones
/// its own variation explains; for the candidate, the ones where it disagrees with itself,
/// and (for a scenario that only reads) the ones where it now agrees with the baseline. The
/// return value says whether the baseline varied anywhere. `None` means the replay could not
/// be completed.
async fn replay<'a, T: Transport>(
    ctx: &Ctx<'a, T>,
    scenario: &Scenario,
    side: Side,
    corr: &Correlation,
    kept: &[Kept],
    mut steps: Option<&mut [StepResult]>,
    place: &mut Option<tokio::sync::SemaphorePermit<'a>>,
) -> Option<bool> {
    let mut varied = false;
    let env = if side == Side::Baseline {
        &ctx.config.environments.baseline
    } else {
        &ctx.config.environments.candidate
    };
    let mut vars = initial_vars(ctx, scenario, env);
    let mut completed = true;
    for (step_index, (phase, step)) in phases(scenario).enumerate() {
        let teardown = phase == Phase::Teardown;
        // A read-only replay has nothing to clean up; one that mutates must leave nothing behind,
        // even when it could not finish.
        if teardown && !scenario.is_mutating() {
            break;
        }
        if !teardown && (!completed || ctx.cancel.is_cancelled()) {
            continue;
        }
        let Ok(built) = build_request(ctx, scenario, step, env, &vars) else {
            completed = false;
            continue;
        };
        let Ok(raw) = send(ctx, side, &built.prepared, teardown).await else {
            completed = false;
            continue;
        };
        if teardown {
            continue;
        }
        let mut replayed = observe(&raw);
        let original = kept.iter().find(|k| k.step_index == step_index);
        // An environment that limits the rate of a replay, or is unavailable for it, has not
        // shown that its answer varies: the look could not be made. It is asked once more
        // after a pause (a request that only reads; a write that was refused is not sent
        // again), and where it refuses again the look is one that was not made.
        let first = original.and_then(|original| match side {
            Side::Baseline => Some(original.baseline.status),
            Side::Candidate => original.candidate.as_ref().map(|c| c.status),
        });
        let refused = |answer: &Observed| first.is_some_and(|first| replay_refused(ctx, first, answer.status));
        if refused(&replayed) && crate::scenario::is_safe_method(&built.prepared.method) {
            if let Some(answer) = asked_once_more(ctx, side, &built.prepared, &replayed, place).await {
                replayed = answer;
            }
        }
        if refused(&replayed) {
            completed = false;
            continue;
        }
        for (name, spec) in &step.extract {
            if let Some(value) = extract_value(&spec.from, &replayed) {
                vars.insert(name.clone(), value);
            }
        }
        let Some(steps) = steps.as_deref_mut() else { continue };
        let Some(original) = original else {
            continue;
        };
        if steps[step_index].differences.is_empty() {
            continue;
        }
        // One environment's answers are compared with each other under the step's rules,
        // approved ones included, and without the pairing of the two environments' identifiers.
        let own = own_rules(ctx, scenario, step);
        if side == Side::Candidate {
            let Some(first) = &original.candidate else { continue };
            let self_diff = diff::compare(first, &replayed, &own, &Correlation::default());
            // What this answer of the candidate differs in from the baseline's first: the
            // two environments compared as they were for the report, with every judgement
            // made there. Not asked where the candidate gave its first answer again: what
            // was found between that answer and the baseline's is then all still there, and
            // nothing can be said to have gone.
            let again = (!scenario.is_mutating() && !same_answer(first, &replayed))
                .then(|| diff::compare_again(&original.baseline, &replayed, &compiled_for(ctx, scenario, Some(step)), corr));
            for difference in &mut steps[step_index].differences {
                if difference.nondeterministic {
                    continue;
                }
                if !difference.candidate_varies && self_diff.iter().any(|own| explains(own, difference)) {
                    difference.candidate_varies = true;
                    difference.message.push_str(CANDIDATE_VARIES);
                }
                // A difference that is gone when the candidate is asked again: the candidate
                // gives the baseline's answer some of the time. Not a change, and not a match.
                let gone = again
                    .as_ref()
                    .is_some_and(|again| !again.iter().any(|now| explains(now, difference)));
                if gone && difference.unsettled.is_none() && difference.location != Location::Assertion {
                    difference.unsettled = Some(diff::Unsettled::Intermittent);
                    difference.candidate_varies = true;
                    difference.message = difference.message.replace(CANDIDATE_VARIES, "");
                    difference.message.push_str(INTERMITTENT);
                }
            }
            continue;
        }
        let self_diff = diff::compare(&original.baseline, &replayed, &own, &Correlation::default());
        if self_diff.is_empty() {
            continue;
        }
        varied = true;
        for difference in &mut steps[step_index].differences {
            if self_diff.iter().any(|own| explains(own, difference)) {
                if difference.candidate_varies {
                    // Both vary here: that is ordinary noise, not something the candidate brought.
                    difference.candidate_varies = false;
                    difference.message = difference.message.replace(CANDIDATE_VARIES, "").replace(INTERMITTENT, "");
                    if difference.unsettled == Some(diff::Unsettled::Intermittent) {
                        difference.unsettled = None;
                    }
                }
                difference.nondeterministic = true;
                if !difference.message.contains("baseline runs") {
                    difference.message.push_str(" This location also varies between two baseline runs.");
                }
            }
        }
    }
    completed.then_some(varied)
}
