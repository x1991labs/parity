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
    let doc = serde_json::json!({
        "version": config.version,
        "comparison": config.comparison,
        "generation": config.generation,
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
    let redactor = Redactor::new(&config.redaction, &config.secrets)?;
    let ctx = Ctx {
        config,
        transport,
        redactor,
        rules: config.comparison.compile()?,
        options,
        cancel,
        nonce: options.nonce.clone().unwrap_or_else(|| random_hex(4)),
        now: started_at.clone(),
        requests: AtomicUsize::new(0),
    };

    let deadline = config.execution.max_duration_s.map(|s| {
        let cancel = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(s)).await;
            cancel.cancel();
        })
    });

    let total = scenarios.len();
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

    // Serial scenarios first, one at a time; then everything else with bounded concurrency.
    for (index, scenario) in scenarios.iter().enumerate().filter(|(_, s)| s.serial) {
        let result = run_scenario(&ctx, scenario).await;
        finish(index, &result);
        results[index] = Some(result);
    }
    let concurrent = scenarios.iter().enumerate().filter(|(_, s)| !s.serial);
    let mut stream = futures::stream::iter(concurrent)
        .map(|(index, scenario)| {
            let ctx = &ctx;
            async move { (index, run_scenario(ctx, scenario).await) }
        })
        .buffer_unordered(config.execution.concurrency.max(1));
    while let Some((index, result)) = stream.next().await {
        finish(index, &result);
        results[index] = Some(result);
    }
    drop(stream);
    if let Some(handle) = deadline {
        handle.abort();
    }

    let scenarios: Vec<ScenarioResult> = results.into_iter().flatten().collect();
    let cancelled = cancel.is_cancelled();
    let summary = Summary::from_scenarios(&scenarios, ctx.requests.load(Ordering::SeqCst));
    let policy = PolicyResult::evaluate(&config.policy, &summary, cancelled, options.dry_run);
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
        },
        summary,
        policy,
        comparison: config.comparison.clone(),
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

/// Final pass: no literal secret survives serialisation, wherever it ended up.
fn scrubbed(report: Report, redactor: &Redactor) -> Report {
    if !redactor.has_secrets() {
        return report;
    }
    let Ok(mut value) = serde_json::to_value(&report) else {
        return report;
    };
    redactor.scrub(&mut value);
    serde_json::from_value(value).unwrap_or(report)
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
    }
}

async fn run_scenario<T: Transport>(ctx: &Ctx<'_, T>, scenario: &Scenario) -> ScenarioResult {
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

    let scenario_rules = match &scenario.comparison {
        Some(over) => ctx.config.comparison.with(over).compile().unwrap_or_else(|_| ctx.rules.clone()),
        None => ctx.rules.clone(),
    };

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
        let step_rules = match &step.comparison {
            Some(over) => {
                let base = match &scenario.comparison {
                    Some(s) => ctx.config.comparison.with(s),
                    None => ctx.config.comparison.clone(),
                };
                base.with(over).compile().unwrap_or_else(|_| scenario_rules.clone())
            }
            None => scenario_rules.clone(),
        };
        let executed = execute_step(ctx, scenario, phase, step, &step_rules, &mut vars_b, &mut vars_c, &mut corr).await;
        if let Some(observed) = executed.baseline_observed {
            if step.compare {
                kept.push(Kept {
                    step_index: steps.len(),
                    baseline: observed,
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

    // Fields that vary between two baseline runs cannot be blamed on the candidate.
    if difference_count > 0
        && !cancelled_midway
        && ctx.config.execution.nondeterminism_check == NondeterminismCheck::Auto
        && !scenario.is_mutating()
        && abort.as_ref().map(|a| a.outcome != Outcome::Error).unwrap_or(true)
    {
        mark_nondeterministic(ctx, scenario, &scenario_rules, &kept, &mut steps).await;
    }
    let deterministic = steps.iter().flat_map(|s| &s.differences).filter(|d| !d.nondeterministic).count();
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
        let reason = abort.as_ref().map(|a| format!("The workflow stopped early: {}", a.message));
        (Outcome::Changed, None, reason)
    } else if difference_count > 0 {
        (
            Outcome::Inconclusive,
            Some(ReasonCode::Nondeterministic),
            Some(format!(
                "Every difference also appears between two runs of the baseline, so it cannot be attributed to the candidate. Add ignore rules for: {}.",
                noisy.join(", ")
            )),
        )
    } else if let Some(a) = abort {
        (a.outcome, Some(a.code), Some(a.message))
    } else if !unmet.is_empty() {
        (Outcome::Inconclusive, Some(ReasonCode::ExpectationUnmet), Some(unmet.join(" ")))
    } else {
        (Outcome::Unchanged, None, None)
    };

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
        duration_ms: started.elapsed().as_millis() as u64,
        mutating: scenario.is_mutating(),
        state_verified: scenario.state_verified(),
        steps,
    }
}

fn initial_vars<T: Transport>(ctx: &Ctx<'_, T>, scenario: &Scenario, env: &Environment) -> Vars {
    let mut vars: Vars = env.variables.clone();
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
}

struct Built {
    prepared: PreparedRequest,
    record: RequestRecord,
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

    let path = tctx.render_text(&request.path, &|s| utf8_percent_encode(s, PATH_VALUE).to_string())?;
    let mut query: Vec<(String, String)> = env.query.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    for (name, value) in &request.query {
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
    for (name, value) in &request.headers {
        let rendered = tctx.render_text(value, &|s| s.to_string())?;
        set(name, rendered);
    }

    let record = RequestRecord {
        method: request.method.clone(),
        url: ctx.redactor.url(&url),
        headers: ctx.redactor.headers(&headers),
        body: record_body,
        body_text: record_text,
    };
    Ok(Built {
        prepared: PreparedRequest {
            method: request.method.clone(),
            url,
            headers,
            body,
        },
        record,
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
    let body = if raw.body.is_empty() {
        ObservedBody::Empty
    } else {
        match std::str::from_utf8(&raw.body) {
            Ok(text) => {
                let looks_json = content_type.contains("json") || matches!(text.trim_start().as_bytes().first(), Some(b'{') | Some(b'['));
                match looks_json.then(|| serde_json::from_str::<Value>(text).ok()).flatten() {
                    Some(json) => ObservedBody::Json(json),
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
    }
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
    if teardown {
        // Teardown still runs after cancellation, but is not allowed to hang the exit.
        return match tokio::time::timeout(
            TEARDOWN_GRACE.max(Duration::from_millis(ctx.config.execution.timeout_ms.min(5_000))),
            ctx.transport.send(side, request),
        )
        .await
        {
            Ok(result) => result,
            Err(_) => Err(TransportError::new(TransportErrorKind::Timeout, "teardown request timed out")),
        };
    }
    tokio::select! {
        result = ctx.transport.send(side, request) => result,
        _ = ctx.cancel.cancelled() => Err(TransportError::new(TransportErrorKind::Cancelled, "cancelled")),
    }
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
    };
    let done = |result: StepResult, abort: Option<Abort>| Executed {
        result,
        abort,
        unmet: Vec::new(),
        baseline_observed: None,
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

    // 2. Send both, concurrently.
    let (raw_b, raw_c) = tokio::join!(
        send(ctx, Side::Baseline, &built_b.prepared, teardown),
        send(ctx, Side::Candidate, &built_c.prepared, teardown)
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

    let mut abort: Option<Abort> = None;
    let mut unmet = Vec::new();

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
        let mut differences = diff::compare(&observed_b, &observed_c, rules, corr);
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
        for difference in &mut differences {
            ctx.redactor.difference(difference);
            difference.id = fingerprint(&scenario.id, &step.id, difference);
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
        nondeterministic: false,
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

/// How many times a read-only scenario is replayed against the baseline at most.
const MAX_REPLAYS: usize = 3;
/// Pause before the second and third replay, so values derived from a
/// millisecond clock have moved on.
const REPLAY_PAUSE: Duration = Duration::from_millis(3);

/// Replays a read-only scenario against the baseline and flags every difference
/// whose location also differs between baseline runs.
///
/// One replay is not always enough: two baseline responses can agree by chance
/// at a location that is in fact unstable (a random pick from a short list, a
/// millisecond counter read twice within the same millisecond), which would
/// report noise as a change. So while unflagged differences remain the scenario
/// is replayed again: once more if no replay has shown any variation yet, and a
/// third time only when the baseline has been seen to vary. A scenario whose
/// differences are all explained stops after the first replay.
async fn mark_nondeterministic<T: Transport>(
    ctx: &Ctx<'_, T>,
    scenario: &Scenario,
    rules: &CompiledComparison,
    kept: &[Kept],
    steps: &mut [StepResult],
) {
    let mut varied = false;
    for pass in 0..MAX_REPLAYS {
        if pass > 0 {
            let unexplained = steps.iter().flat_map(|s| &s.differences).any(|d| !d.nondeterministic);
            if !unexplained || (pass == 2 && !varied) || ctx.cancel.is_cancelled() {
                return;
            }
            tokio::time::sleep(REPLAY_PAUSE).await;
        }
        match replay_baseline(ctx, scenario, rules, kept, steps).await {
            Some(saw_variation) => varied |= saw_variation,
            None => return,
        }
    }
}

/// One replay. Returns whether the baseline differed from its first run
/// anywhere, or `None` when the replay could not be completed.
async fn replay_baseline<T: Transport>(
    ctx: &Ctx<'_, T>,
    scenario: &Scenario,
    rules: &CompiledComparison,
    kept: &[Kept],
    steps: &mut [StepResult],
) -> Option<bool> {
    let mut varied = false;
    let env = &ctx.config.environments.baseline;
    let mut vars = initial_vars(ctx, scenario, env);
    for (step_index, (phase, step)) in phases(scenario).enumerate() {
        if phase == Phase::Teardown || ctx.cancel.is_cancelled() {
            break;
        }
        let Ok(built) = build_request(ctx, scenario, step, env, &vars) else {
            return None;
        };
        let Ok(raw) = send(ctx, Side::Baseline, &built.prepared, false).await else {
            return None;
        };
        let replay = observe(&raw);
        for (name, spec) in &step.extract {
            if let Some(value) = extract_value(&spec.from, &replay) {
                vars.insert(name.clone(), value);
            }
        }
        let Some(original) = kept.iter().find(|k| k.step_index == step_index) else {
            continue;
        };
        if steps[step_index].differences.is_empty() {
            continue;
        }
        let step_rules = match &step.comparison {
            Some(over) => {
                let base = match &scenario.comparison {
                    Some(s) => ctx.config.comparison.with(s),
                    None => ctx.config.comparison.clone(),
                };
                base.with(over).compile().unwrap_or_else(|_| rules.clone())
            }
            None => rules.clone(),
        };
        let self_diff = diff::compare(&original.baseline, &replay, &step_rules, &Correlation::default());
        if self_diff.is_empty() {
            continue;
        }
        varied = true;
        for difference in &mut steps[step_index].differences {
            // Compare locations with array indices generalised: if `items[1].score` varies
            // between baseline runs, `items[0].score` is the same unstable field.
            let target = generalise(&difference.path);
            let noisy = self_diff.iter().any(|own| {
                let own_path = generalise(&own.path);
                own.location == difference.location
                    && (own_path == target || target.starts_with(&format!("{own_path}.")) || target.starts_with(&format!("{own_path}[")))
            });
            if noisy {
                difference.nondeterministic = true;
                if !difference.message.contains("baseline runs") {
                    difference.message.push_str(" This location also varies between two baseline runs.");
                }
            }
        }
    }
    Some(varied)
}
