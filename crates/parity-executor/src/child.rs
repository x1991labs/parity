//! The run process: one job, one process, then exit.
//!
//! Started by the supervisor as `parity-executor run-job` with an empty environment and a
//! working directory that holds this job's plan files and nothing else. The job and its
//! credentials arrive on standard input as one line of JSON; they are never in the argument
//! list, the environment or a file. Progress and the result leave on standard output as JSON
//! lines. A line reading `cancel`, or standard input closing (the supervisor died), cancels
//! the run.
//!
//! This process holds only its own job's credentials and no long-term key.

use crate::destination::{Authorisation, HostRules, RefusalCode};
use crate::guard::{GuardOptions, GuardedTransport};
use crate::job::{open_job, Credentials, Envelope, Job};
use crate::limits::{Budget, Consumption, LimitKind, Limits};
use crate::netpolicy::{Cidr, NetPolicy};
use crate::resolve::Lookup;
use parity_engine::config::{Config, RequestsSource};
use parity_engine::runner::{self, Event, RunOptions};
use parity_engine::scenario::Scenario;
use parity_engine::transport::HttpOptions;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncBufReadExt as _;
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

/// Everything the run process is told, except the credentials, which sit beside it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChildSetup {
    pub envelope: Envelope,
    /// The control plane's public keys, base64. The run process verifies the job again itself.
    pub control_keys: Vec<String>,
    pub executor_id: String,
    /// The executor's own maximums.
    pub caps: Limits,
    pub denied_cidrs: Vec<String>,
    pub denied_host_suffixes: Vec<String>,
    pub user_agent: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ChildInput {
    setup: ChildSetup,
    credentials: BTreeMap<String, String>,
}

/// The one line the supervisor writes to the run process.
pub fn input_line(setup: &ChildSetup, credentials: &Credentials) -> Result<Zeroizing<String>, String> {
    let setup = serde_json::to_string(setup).map_err(|e| e.to_string())?;
    let mut line = Zeroizing::new(String::with_capacity(setup.len() + 64));
    line.push_str("{\"setup\":");
    line.push_str(&setup);
    line.push_str(",\"credentials\":");
    line.push_str(&credentials.to_json());
    line.push_str("}\n");
    Ok(line)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChildStatus {
    /// The engine ran to the end. The report says what it found.
    Completed,
    /// Stopped on request. The report, when present, is partial and marked cancelled.
    Cancelled,
    /// Stopped by a limit, which is named.
    LimitExceeded,
    /// Nothing ran: the job's plan or destinations were not acceptable.
    Refused,
    /// The executor itself failed.
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RefusedRecord {
    pub side: String,
    pub code: RefusalCode,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChildResult {
    pub status: ChildStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<LimitKind>,
    /// Why the job was refused, as a stable code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refusal: Option<String>,
    /// True when the failure is the executor's own and the run must not be billed.
    #[serde(default)]
    pub executor_fault: bool,
    #[serde(default)]
    pub consumption: Consumption,
    /// The limits that applied, after the executor's caps.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limits: Option<Limits>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub refused_requests: Vec<RefusedRecord>,
    /// A `parity.report/v1` document, already redacted by the engine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report: Option<serde_json::Value>,
}

impl ChildResult {
    fn bare(status: ChildStatus, detail: impl Into<String>) -> ChildResult {
        ChildResult {
            status,
            detail: Some(detail.into()),
            limit: None,
            refusal: None,
            executor_fault: false,
            consumption: Consumption::default(),
            limits: None,
            refused_requests: Vec::new(),
            report: None,
        }
    }

    fn refused(code: &str, detail: impl Into<String>) -> ChildResult {
        ChildResult {
            refusal: Some(code.to_string()),
            ..ChildResult::bare(ChildStatus::Refused, detail)
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ChildEvent {
    Progress { completed: usize, total: usize },
    Result(Box<ChildResult>),
}

/// A plan file name is a relative path of plain segments: no `..`, no leading dot, no
/// absolute path, at most four levels.
pub fn safe_relative_path(name: &str) -> bool {
    let segments: Vec<&str> = name.split('/').collect();
    !name.is_empty()
        && name.len() <= 200
        && segments.len() <= 4
        && segments.iter().all(|segment| {
            !segment.is_empty()
                && !segment.starts_with('.')
                && segment.len() <= 100
                && segment
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        })
}

/// A plan the engine is ready to run.
pub struct Prepared {
    pub config: Config,
    pub scenarios: Vec<Scenario>,
    pub limits: Limits,
    pub authorisation: Authorisation,
}

/// Turns a verified job into an engine configuration, or says why not. Sends nothing.
///
/// What a managed plan may not do that a local one may: run commands, read files outside the
/// job, read this process's environment, write anywhere, or exceed the job's limits.
pub fn prepare(
    job: &Job,
    credentials: &Credentials,
    caps: &Limits,
    hosts: HostRules,
    dir: &Path,
    now: u64,
) -> Result<Prepared, Box<ChildResult>> {
    let limits = job.limits.capped(caps).map_err(|e| Box::new(ChildResult::refused("limits", e)))?;
    for name in job.plan.files.keys() {
        if !safe_relative_path(name) {
            return Err(Box::new(ChildResult::refused(
                "plan",
                "a plan file has a name that is not a plain relative path",
            )));
        }
    }
    // `${NAME}` resolves to this run's credentials and to nothing else; the values it yields
    // are registered with the engine's redactor by the parser.
    let mut config = Config::parse(&job.plan.config, Path::new("parity.yaml"), dir.to_path_buf(), &|name| {
        credentials.get(name).map(str::to_string)
    })
    .map_err(|e| Box::new(ChildResult::refused("plan", credentials.scrub(&e.to_string()))))?;
    for value in credentials.values() {
        config.add_secret(value);
    }
    config
        .require_urls()
        .map_err(|e| Box::new(ChildResult::refused("plan", credentials.scrub(&e.to_string()))))?;

    // The credential preflight is part of every managed comparison: a run with credentials an
    // environment rejects stops after a handful of reads instead of running to its time limit.
    if !config.execution.preflight {
        return Err(Box::new(ChildResult::refused(
            "preflight_disabled",
            "`execution.preflight: false` is not available in managed execution: the credential preflight is mandatory. Remove the setting",
        )));
    }

    let commands = [&config.state.reset, &config.state.seed, &config.state.verify]
        .into_iter()
        .flatten()
        .any(|action| action.command.is_some());
    if commands {
        return Err(Box::new(ChildResult::refused(
            "plan",
            "state steps that run a command are not available in managed execution; use a request",
        )));
    }
    for source in &config.sources {
        let mut paths: Vec<&String> = [&source.openapi, &source.workflows, &source.postman, &source.har, &source.curl]
            .into_iter()
            .flatten()
            .collect();
        if let Some(RequestsSource::File(file)) = &source.requests {
            paths.push(file);
        }
        for path in paths {
            let wanted = path.trim_start_matches("./").trim_end_matches('/');
            let present = job
                .plan
                .files
                .keys()
                .any(|name| name == wanted || name.starts_with(&format!("{wanted}/")));
            if !safe_relative_path(wanted) || !present {
                return Err(Box::new(ChildResult::refused(
                    "plan",
                    format!("source `{}` is not a file of this job", credentials.scrub(path)),
                )));
            }
        }
    }

    let authorisation = Authorisation::new(
        &config.environments.baseline.url,
        &config.environments.candidate.url,
        &job.destinations,
        hosts,
        now,
    )
    .map_err(|refusal| {
        Box::new(ChildResult::refused(
            serde_json::to_value(refusal.code)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_default()
                .as_str(),
            credentials.scrub(&refusal.message),
        ))
    })?;

    // The job decides whether writes are allowed; the plan's own setting is not consulted.
    config.environments.baseline.allow_mutations = Some(job.allow_mutations);
    config.environments.candidate.allow_mutations = Some(job.allow_mutations);
    let execution = &mut config.execution;
    execution.concurrency = execution.concurrency.clamp(1, limits.concurrency as usize);
    execution.mutating_concurrency = execution.mutating_concurrency.clamp(1, limits.concurrency as usize);
    execution.timeout_ms = execution.timeout_ms.clamp(1, limits.request_timeout_ms);
    execution.max_response_bytes = execution.max_response_bytes.min(limits.max_response_bytes as usize);
    execution.retries = execution.retries.min(1);
    // The deadline is this process's, in milliseconds, so that it is the limit that gets named.
    execution.max_duration_s = None;
    for environment in [&mut config.environments.baseline, &mut config.environments.candidate] {
        environment.timeout_ms = environment.timeout_ms.map(|ms| ms.clamp(1, limits.request_timeout_ms));
    }

    let loaded =
        parity_engine::sources::load(&config).map_err(|e| Box::new(ChildResult::refused("plan", credentials.scrub(&e.to_string()))))?;
    if loaded.scenarios.len() as u64 > limits.max_scenarios {
        return Err(Box::new(ChildResult {
            limit: Some(LimitKind::Scenarios),
            limits: Some(limits),
            ..ChildResult::bare(
                ChildStatus::LimitExceeded,
                format!(
                    "{} ({} in the plan); nothing was sent",
                    LimitKind::Scenarios.describe(&limits),
                    loaded.scenarios.len()
                ),
            )
        }));
    }
    if loaded.scenarios.is_empty() {
        return Err(Box::new(ChildResult::refused("plan", "the plan contains no scenarios")));
    }
    Ok(Prepared {
        config,
        scenarios: loaded.scenarios,
        limits,
        authorisation,
    })
}

fn emit(event: &ChildEvent) {
    let mut out = std::io::stdout().lock();
    if let Ok(line) = serde_json::to_string(event) {
        let _ = writeln!(out, "{line}");
        let _ = out.flush();
    }
}

/// TEST BUILDS ONLY: what the loopback test-suite tells a run or probe process.
#[cfg(feature = "test-hooks")]
pub(crate) struct TestEnvironment {
    pub(crate) lookup: Option<Arc<dyn Lookup>>,
    pub(crate) public: Vec<std::net::IpAddr>,
    pub(crate) root: Option<Vec<u8>>,
    /// Accept `http` destinations (loopback servers that speak no TLS). Run processes only.
    pub(crate) plain_http: bool,
}

#[cfg(feature = "test-hooks")]
pub(crate) fn test_environment() -> Result<TestEnvironment, String> {
    let lookup = match std::env::var("PARITY_EXECUTOR_TEST_RESOLVE") {
        Ok(script) => Some(Arc::new(crate::resolve::ScriptedLookup::parse(&script)?) as Arc<dyn Lookup>),
        Err(_) => None,
    };
    let mut public = Vec::new();
    if let Ok(list) = std::env::var("PARITY_EXECUTOR_TEST_PUBLIC") {
        for address in list.split(',').filter(|a| !a.is_empty()) {
            public.push(address.parse().map_err(|_| format!("`{address}` is not an address"))?);
        }
    }
    let root = match std::env::var("PARITY_EXECUTOR_TEST_ROOT_CA") {
        Ok(path) => Some(std::fs::read(&path).map_err(|e| format!("cannot read {path}: {e}"))?),
        Err(_) => None,
    };
    let plain_http = std::env::var("PARITY_EXECUTOR_TEST_PLAIN_HTTP").is_ok_and(|value| value == "1");
    Ok(TestEnvironment {
        lookup,
        public,
        root,
        plain_http,
    })
}

async fn execute(setup: ChildSetup, credentials: Credentials, cancel: CancellationToken, requested: Arc<AtomicBool>) -> ChildResult {
    let mut keys = Vec::new();
    for key in &setup.control_keys {
        match crate::keys::verifying_key(key) {
            Ok(key) => keys.push(key),
            Err(e) => {
                return ChildResult {
                    executor_fault: true,
                    ..ChildResult::bare(ChildStatus::Failed, e)
                }
            }
        }
    }
    let job = match open_job(&setup.envelope, &keys, &setup.executor_id) {
        Ok(job) => job,
        Err(e) => return ChildResult::refused("job", e.message),
    };
    let share = job.share;
    let dir = match std::env::current_dir() {
        Ok(dir) => dir,
        Err(e) => {
            return ChildResult {
                executor_fault: true,
                ..ChildResult::bare(ChildStatus::Failed, format!("no working directory: {e}"))
            }
        }
    };
    let hosts = HostRules::default().with_denied_suffixes(setup.denied_host_suffixes.iter().cloned());
    #[cfg(feature = "test-hooks")]
    let test = match test_environment() {
        Ok(test) => test,
        Err(e) => {
            return ChildResult {
                executor_fault: true,
                ..ChildResult::bare(ChildStatus::Failed, e)
            }
        }
    };
    #[cfg(feature = "test-hooks")]
    let hosts = if test.plain_http { hosts.with_test_plain_http() } else { hosts };
    let prepared = match prepare(&job, &credentials, &setup.caps, hosts, &dir, crate::unix_now()) {
        Ok(prepared) => prepared,
        Err(result) => return *result,
    };
    let limits = prepared.limits;

    let mut blocks = Vec::new();
    for block in &setup.denied_cidrs {
        match Cidr::parse(block) {
            Ok(block) => blocks.push(block),
            Err(e) => {
                return ChildResult {
                    executor_fault: true,
                    ..ChildResult::bare(ChildStatus::Failed, e)
                }
            }
        }
    }
    let policy = NetPolicy::new().with_denied(blocks);
    let lookup: Arc<dyn Lookup> = Arc::new(crate::resolve::SystemLookup);
    #[cfg(feature = "test-hooks")]
    let (lookup, policy, test_root_certificate) = (test.lookup.unwrap_or(lookup), policy.with_test_public(test.public), test.root);

    let budget = Arc::new(Budget::new(limits, cancel.clone()));
    let config = &prepared.config;
    let authorised_until = prepared.authorisation.authorised_until();
    let transport = match GuardedTransport::new(
        prepared.authorisation,
        lookup,
        Arc::new(policy),
        budget.clone(),
        GuardOptions {
            http: HttpOptions {
                timeout: Duration::from_millis(config.execution.timeout_ms),
                baseline_timeout: config.environments.baseline.timeout_ms.map(Duration::from_millis),
                candidate_timeout: config.environments.candidate.timeout_ms.map(Duration::from_millis),
                max_response_bytes: config.execution.max_response_bytes,
                connect_retries: config.execution.retries,
            },
            allow_mutations: job.allow_mutations,
            user_agent: setup.user_agent.clone(),
            run_label: job.job_id.clone(),
            #[cfg(feature = "test-hooks")]
            test_root_certificate,
        },
    ) {
        Ok(transport) => transport,
        Err(e) => {
            return ChildResult {
                executor_fault: true,
                ..ChildResult::bare(ChildStatus::Failed, e)
            }
        }
    };

    let deadline = {
        let budget = budget.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(limits.max_duration_ms)).await;
            budget.trip(LimitKind::Duration);
        })
    };
    // The guard refuses every request from the moment an authorisation ends. This ends the run
    // at that moment too, so it does not sit out a pause or a slow response first.
    let expiry = {
        let budget = budget.clone();
        tokio::spawn(async move {
            loop {
                let now = crate::unix_now();
                if now >= authorised_until {
                    budget.trip(LimitKind::VerificationExpired);
                    return;
                }
                // Re-read the clock at least once a second: the deadline is a wall-clock moment.
                tokio::time::sleep(Duration::from_millis((authorised_until - now).saturating_mul(1_000).min(1_000))).await;
            }
        })
    };
    let on_event = |event: Event| {
        if let Event::ScenarioFinished { completed, total, .. } = event {
            emit(&ChildEvent::Progress { completed, total });
        }
    };
    let outcome = runner::run(config, &prepared.scenarios, &transport, &RunOptions::default(), &cancel, &on_event).await;
    deadline.abort();
    expiry.abort();

    let refused_requests = transport
        .refusals()
        .into_iter()
        .map(|r| RefusedRecord {
            side: r.side.to_string(),
            code: r.code,
            message: credentials.scrub(&r.message),
        })
        .collect();
    let mut result = ChildResult {
        status: ChildStatus::Completed,
        detail: None,
        limit: None,
        refusal: None,
        executor_fault: false,
        consumption: budget.consumption(),
        limits: Some(limits),
        refused_requests,
        report: None,
    };
    match outcome {
        // The report leaves this process reduced to what the job asked for: the engine's own
        // reduction, the one an upload from the command line goes through.
        Ok(report) => match serde_json::to_value(parity_engine::upload::disclose(&report, share)) {
            Ok(value) => result.report = Some(value),
            Err(e) => {
                result.status = ChildStatus::Failed;
                result.executor_fault = true;
                result.detail = Some(format!("the report could not be serialised: {e}"));
                return result;
            }
        },
        Err(e) => {
            result.status = ChildStatus::Refused;
            result.refusal = Some("plan".to_string());
            result.detail = Some(credentials.scrub(&e.to_string()));
            return result;
        }
    }
    if let Some(fault) = budget.faulted() {
        result.status = ChildStatus::Failed;
        result.executor_fault = true;
        result.detail = Some(credentials.scrub(&fault));
        // What was compared before the fault is not a result anyone should act on.
        result.report = None;
    } else if let Some(kind) = budget.tripped() {
        result.status = ChildStatus::LimitExceeded;
        result.limit = Some(kind);
        result.detail = Some(kind.describe(&limits));
    } else if requested.load(Ordering::SeqCst) {
        result.status = ChildStatus::Cancelled;
        result.detail = Some("cancelled on request".to_string());
    }
    result
}

/// Entry point of `parity-executor run-job`. Returns the process exit code.
pub async fn main() -> i32 {
    // A panic message could quote data from a response; say where, not what.
    std::panic::set_hook(Box::new(|info| {
        let location = info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_default();
        eprintln!("internal error at {location}");
    }));
    let mut lines = tokio::io::BufReader::new(tokio::io::stdin()).lines();
    let first = match lines.next_line().await {
        Ok(Some(line)) => Zeroizing::new(line),
        _ => {
            emit(&ChildEvent::Result(Box::new(ChildResult {
                executor_fault: true,
                ..ChildResult::bare(ChildStatus::Failed, "no job was provided")
            })));
            return 2;
        }
    };
    let input: ChildInput = match serde_json::from_str(&first) {
        Ok(input) => input,
        Err(_) => {
            emit(&ChildEvent::Result(Box::new(ChildResult {
                executor_fault: true,
                ..ChildResult::bare(ChildStatus::Failed, "the job input was not well formed")
            })));
            return 2;
        }
    };
    drop(first);
    let credentials = Credentials::from_map(input.credentials);

    let cancel = CancellationToken::new();
    let requested = Arc::new(AtomicBool::new(false));
    {
        let (cancel, requested) = (cancel.clone(), requested.clone());
        tokio::spawn(async move {
            loop {
                match lines.next_line().await {
                    Ok(Some(line)) if line.trim() == "cancel" => break,
                    Ok(Some(_)) => continue,
                    // The supervisor went away: stop, there is nobody to report to.
                    _ => break,
                }
            }
            requested.store(true, Ordering::SeqCst);
            cancel.cancel();
        });
    }
    let result = execute(input.setup, credentials, cancel, requested).await;
    let code = if result.status == ChildStatus::Failed { 1 } else { 0 };
    emit(&ChildEvent::Result(Box::new(result)));
    code
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::destination::Destination;
    use crate::job::{Plan, JOB_VERSION};

    const NOW: u64 = 1_800_000_000;

    fn job(config: &str, files: &[(&str, &str)]) -> Job {
        Job {
            version: JOB_VERSION,
            job_id: "job_1".to_string(),
            tenant_id: "ws_acme".to_string(),
            executor_id: "exec".to_string(),
            issued_at: NOW,
            expires_at: NOW + 60,
            nonce: "0123456789abcdef".to_string(),
            destinations: ["api.acme-shop.com", "staging.acme-shop.com"]
                .iter()
                .map(|host| Destination {
                    scheme: "https".to_string(),
                    host: host.to_string(),
                    port: 443,
                    verified_until: NOW + 3600,
                    method: None,
                })
                .collect(),
            limits: Limits {
                max_scenarios: 2,
                ..Limits::default_caps()
            },
            allow_mutations: false,
            share: crate::job::Disclosure::Differences,
            plan: Plan {
                config: config.to_string(),
                files: files.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(),
            },
            sealed_credentials: None,
        }
    }

    const BASE: &str = "version: 1\nenvironments:\n  baseline:\n    url: https://api.acme-shop.com\n  candidate:\n    url: https://staging.acme-shop.com\n";

    fn refusal(config: &str, files: &[(&str, &str)]) -> ChildResult {
        let dir = std::env::temp_dir();
        match prepare(
            &job(config, files),
            &Credentials::default(),
            &Limits::default_caps(),
            HostRules::default(),
            &dir,
            NOW,
        ) {
            Ok(_) => panic!("the plan was accepted"),
            Err(result) => *result,
        }
    }

    #[test]
    fn a_plan_with_a_state_command_is_refused() {
        let config = format!("{BASE}sources:\n  - requests:\n      - {{name: health, path: /health}}\nstate:\n  reset:\n    - command: curl http://169.254.169.254/\n");
        let result = refusal(&config, &[]);
        assert_eq!(result.status, ChildStatus::Refused);
        assert!(result.detail.unwrap().contains("command"));
    }

    #[test]
    fn a_plan_cannot_name_files_outside_the_job() {
        for path in [
            "/etc/passwd",
            "../../etc/passwd",
            "../other-run/requests.yaml",
            "missing.yaml",
            ".ssh/id_ed25519",
            "a/../../b.yaml",
        ] {
            for key in ["openapi", "requests", "workflows", "postman", "har", "curl"] {
                let config = format!("{BASE}sources:\n  - {key}: {path}\n");
                let result = refusal(&config, &[("requests.yaml", "requests:\n  - {name: health, path: /health}\n")]);
                assert_eq!(result.status, ChildStatus::Refused, "{key}: {path}");
                assert!(result.detail.unwrap().contains("not a file of this job"), "{key}: {path}");
            }
        }
    }

    #[test]
    fn plan_file_names_must_be_plain_relative_paths() {
        for name in [
            "../x.yaml",
            "/abs.yaml",
            ".hidden",
            "a//b",
            "a/./b",
            "a/b/c/d/e",
            "",
            "sp ace.yaml",
            "back\\slash",
        ] {
            assert!(!safe_relative_path(name), "{name}");
        }
        for name in ["requests.yaml", "workflows/orders.yaml", "openapi.json", "a/b/c/d.yml"] {
            assert!(safe_relative_path(name), "{name}");
        }
        let config = format!("{BASE}sources:\n  - requests:\n      - {{name: health, path: /health}}\n");
        assert_eq!(refusal(&config, &[("../escape.yaml", "x")]).status, ChildStatus::Refused);
    }

    #[test]
    fn an_environment_that_was_not_verified_refuses_the_job_with_the_reason() {
        let config = "version: 1\nenvironments:\n  baseline:\n    url: https://api.acme-shop.com\n  candidate:\n    url: https://payments.example.org\nsources:\n  - requests:\n      - {name: health, path: /health}\n";
        let result = refusal(config, &[]);
        assert_eq!(result.status, ChildStatus::Refused);
        assert_eq!(result.refusal.as_deref(), Some("not_authorised"));
        let literal = "version: 1\nenvironments:\n  baseline:\n    url: https://api.acme-shop.com\n  candidate:\n    url: https://169.254.169.254\nsources:\n  - requests:\n      - {name: health, path: /health}\n";
        assert_eq!(refusal(literal, &[]).refusal.as_deref(), Some("address_literal"));
        // Plain http is refused as such, whatever the host: here the metadata address.
        let plain = literal.replace("https://169.254.169.254", "http://169.254.169.254");
        assert_eq!(refusal(&plain, &[]).refusal.as_deref(), Some("scheme"));
        let plain = literal.replace("https://169.254.169.254", "http://staging.acme-shop.com");
        assert_eq!(refusal(&plain, &[]).refusal.as_deref(), Some("scheme"));
    }

    #[test]
    fn a_plan_that_switches_the_credential_preflight_off_is_refused() {
        for setting in ["preflight: false", "preflight: False", "\"preflight\": false", "{preflight: false}"] {
            let execution = if setting.starts_with('{') {
                format!("execution: {setting}\n")
            } else {
                format!("execution:\n  {setting}\n")
            };
            let config = format!("{BASE}{execution}sources:\n  - requests:\n      - {{name: health, path: /health}}\n");
            let result = refusal(&config, &[]);
            assert_eq!(result.status, ChildStatus::Refused, "{setting}");
            assert_eq!(result.refusal.as_deref(), Some("preflight_disabled"), "{setting}");
            assert!(result.detail.unwrap().contains("mandatory"), "{setting}");
        }
        // Left alone, or switched on, it is on.
        for execution in ["", "execution:\n  preflight: true\n"] {
            let config = format!("{BASE}{execution}sources:\n  - requests:\n      - {{name: health, path: /health}}\n");
            let prepared = match prepare(
                &job(&config, &[]),
                &Credentials::default(),
                &Limits::default_caps(),
                HostRules::default(),
                &std::env::temp_dir(),
                NOW,
            ) {
                Ok(prepared) => prepared,
                Err(result) => panic!("{result:?}"),
            };
            assert!(prepared.config.execution.preflight);
        }
    }

    #[test]
    fn other_spellings_of_false_are_an_invalid_plan_and_never_a_way_around_the_preflight() {
        // The engine's parser reads `true` and `false` (in three capitalisations) as booleans and
        // nothing else: what YAML 1.1 called false (`no`, `off`), a quoted word, a number and a
        // null are not a setting it accepts. So none of them switches the check off: the plan is
        // refused as a plan, and the control plane's admission check (which refuses the same
        // spellings earlier) is not what the rule rests on.
        for setting in [
            "preflight: no",
            "preflight: off",
            "preflight: \"false\"",
            "preflight: 'false'",
            "preflight: 0",
            "preflight: ~",
            "preflight:",
            "preflight: yes",
            "preflight: on",
            "preflight: 1",
        ] {
            let config = format!("{BASE}execution:\n  {setting}\nsources:\n  - requests:\n      - {{name: health, path: /health}}\n");
            let result = refusal(&config, &[]);
            assert_eq!(result.status, ChildStatus::Refused, "{setting}");
            assert_eq!(result.refusal.as_deref(), Some("plan"), "{setting}");
            assert!(
                result.detail.as_deref().unwrap().contains("preflight"),
                "{setting}: {:?}",
                result.detail
            );
        }
        for setting in [
            "preflight: false",
            "preflight: False",
            "preflight: FALSE",
            "preflight: !!bool false",
        ] {
            let config = format!("{BASE}execution:\n  {setting}\nsources:\n  - requests:\n      - {{name: health, path: /health}}\n");
            assert_eq!(refusal(&config, &[]).refusal.as_deref(), Some("preflight_disabled"), "{setting}");
        }
    }

    #[test]
    fn the_setting_is_read_by_the_engines_parser_whatever_another_parser_would_make_of_the_text() {
        // The engine's YAML parser takes U+2028, U+2029 and U+0085 for line breaks (YAML 1.1); a
        // YAML 1.2 parser, such as the control plane's, takes them for ordinary characters and
        // sees one long key here instead of `execution` and `preflight`. Which is why the refusal
        // is made in this process, with the parser that will run the plan.
        for separator in ['\u{2028}', '\u{2029}', '\u{0085}'] {
            let config = format!(
                "{BASE}execution:{separator}  preflight: false\nsources:\n  - requests:\n      - {{name: health, path: /health}}\n"
            );
            let result = refusal(&config, &[]);
            assert_eq!(result.refusal.as_deref(), Some("preflight_disabled"), "U+{:04X}", separator as u32);
        }
    }

    #[test]
    fn a_member_named_preflight_anywhere_else_in_a_plan_is_not_the_setting() {
        // A header, a query parameter and a body member of that name, with every value that would
        // be refused under `execution`: the plan is accepted and the check stays on.
        let config = format!(
            "{BASE}execution:\n  concurrency: 2\nsources:\n  - requests:\n      - {{name: cors, method: OPTIONS, path: /orders, headers: {{preflight: \"false\"}}, query: {{preflight: false}}}}\n      - {{name: flags, path: /flags, query: {{preflight: no, dry_run: off}}, body: {{preflight: false, nested: {{preflight: 0}}}}}}\n"
        );
        let prepared = match prepare(
            &job(&config, &[]),
            &Credentials::default(),
            &Limits::default_caps(),
            HostRules::default(),
            &std::env::temp_dir(),
            NOW,
        ) {
            Ok(prepared) => prepared,
            Err(result) => panic!("{result:?}"),
        };
        assert!(prepared.config.execution.preflight);
        assert_eq!(prepared.scenarios.len(), 2);
    }

    #[test]
    fn too_many_scenarios_is_a_named_limit_and_nothing_runs() {
        let config = format!(
            "{BASE}sources:\n  - requests:\n      - {{name: a, path: /a}}\n      - {{name: b, path: /b}}\n      - {{name: c, path: /c}}\n"
        );
        let result = refusal(&config, &[]);
        assert_eq!(result.status, ChildStatus::LimitExceeded);
        assert_eq!(result.limit, Some(LimitKind::Scenarios));
    }

    #[test]
    fn the_plan_cannot_raise_its_own_limits_or_allow_its_own_writes() {
        let config = "version: 1\nenvironments:\n  baseline:\n    url: https://api.acme-shop.com\n    allow_mutations: true\n    timeout_ms: 9999999\n  candidate:\n    url: https://staging.acme-shop.com\n    allow_mutations: true\nexecution:\n  concurrency: 200\n  timeout_ms: 9999999\n  max_response_bytes: 999999999\n  retries: 50\n  max_duration_s: 999999\nsources:\n  - requests:\n      - {name: a, path: /a}\n";
        let mut j = job(config, &[]);
        j.limits.concurrency = 3;
        j.limits.request_timeout_ms = 2_000;
        j.limits.max_response_bytes = 4_096;
        let prepared = match prepare(
            &j,
            &Credentials::default(),
            &Limits::default_caps(),
            HostRules::default(),
            &std::env::temp_dir(),
            NOW,
        ) {
            Ok(prepared) => prepared,
            Err(result) => panic!("{result:?}"),
        };
        let config = prepared.config;
        assert_eq!(config.execution.concurrency, 3);
        assert_eq!(config.execution.timeout_ms, 2_000);
        assert_eq!(config.execution.max_response_bytes, 4_096);
        assert_eq!(config.execution.retries, 1);
        assert_eq!(config.execution.max_duration_s, None);
        assert_eq!(config.environments.baseline.timeout_ms, Some(2_000));
        assert_eq!(config.environments.baseline.allow_mutations, Some(false));
        assert_eq!(config.environments.candidate.allow_mutations, Some(false));
    }

    #[test]
    fn credentials_reach_the_plan_only_by_name_and_are_registered_as_secrets() {
        let config = "version: 1\nenvironments:\n  baseline:\n    url: https://api.acme-shop.com\n    auth:\n      bearer: ${BASELINE_TOKEN}\n  candidate:\n    url: https://staging.acme-shop.com\nsources:\n  - requests:\n      - {name: a, path: /a}\n";
        let credentials = Credentials::from_map(
            [
                ("BASELINE_TOKEN".to_string(), "tok_SECRET_1".to_string()),
                ("UNUSED".to_string(), "tok_SECRET_2".to_string()),
            ]
            .into_iter()
            .collect(),
        );
        let prepared = match prepare(
            &job(config, &[]),
            &credentials,
            &Limits::default_caps(),
            HostRules::default(),
            &std::env::temp_dir(),
            NOW,
        ) {
            Ok(prepared) => prepared,
            Err(result) => panic!("{result:?}"),
        };
        assert!(prepared.config.secrets.contains(&"tok_SECRET_1".to_string()));
        assert!(prepared.config.secrets.contains(&"tok_SECRET_2".to_string()));
        // A name that is not a credential of this run is an error, not a read of the environment.
        let missing = config.replace("BASELINE_TOKEN", "PATH");
        let result = match prepare(
            &job(&missing, &[]),
            &credentials,
            &Limits::default_caps(),
            HostRules::default(),
            &std::env::temp_dir(),
            NOW,
        ) {
            Ok(_) => panic!("accepted"),
            Err(result) => *result,
        };
        assert_eq!(result.status, ChildStatus::Refused);
        assert!(result.detail.unwrap().contains("PATH"));
    }
}
