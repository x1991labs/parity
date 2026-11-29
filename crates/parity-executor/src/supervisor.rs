//! Admits verified jobs and runs each in its own process.
//!
//! For every job: verify the envelope (signature, executor, time window, replay), wait for a run
//! slot, open the sealed credentials, create a fresh working directory holding the plan's files,
//! start `parity-executor run-job` with an empty environment, hand it the job and credentials on
//! standard input, relay progress, enforce the deadline, deliver cancellation, measure the
//! runner time, delete the directory, and assemble the result.
//!
//! The result's tenant id is copied from the signed job. Nothing the run process prints can
//! change which tenant a result belongs to.
//!
//! A verification probe ([`Supervisor::execute_probe`]) is handled the same way, smaller: verify
//! the envelope, start `parity-executor run-probe` with an empty environment, read four facts,
//! and build the result from the verified probe and those facts. Probes take no run slot.

use crate::child::{input_line, safe_relative_path, ChildEvent, ChildResult, ChildSetup, ChildStatus, CredentialCheckNote, RefusedRecord};
use crate::job::{Envelope, Job, JobError, JobErrorCode, JobVerifier, Probe, ProbeOrigin, MAX_PROBE_TIMEOUT_MS, PROBE_VERSION};
use crate::keys::b64;
use crate::limits::{Consumption, LimitKind, Limits};
use crate::probe::{ProbeFacts, ProbeFailure, ProbeSetup};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

pub const RESULT_VERSION: u32 = 1;

#[derive(Debug, Clone)]
pub struct SupervisorSettings {
    /// The program started for each run; normally this executable.
    pub child_program: PathBuf,
    /// Run directories are created under this one. It must belong to the executor alone.
    pub work_root: PathBuf,
    pub max_concurrent_runs: usize,
    /// The executor's own maximums for every per-run limit.
    pub caps: Limits,
    /// How long a run has to stop after a cancellation or its deadline before it is killed.
    pub cancel_grace: Duration,
    pub denied_cidrs: Vec<String>,
    pub denied_host_suffixes: Vec<String>,
    pub user_agent: String,
    /// Most bytes a run process may print before it is treated as broken.
    pub max_output_bytes: usize,
    /// Unix only: start run processes as this user and group (needs CAP_SETUID and CAP_SETGID).
    pub run_uid: Option<u32>,
    pub run_gid: Option<u32>,
    /// Verification probes carried out at once. They are outside the run slots.
    pub max_concurrent_probes: usize,
    /// TEST BUILDS ONLY: environment variables passed to the run process.
    #[cfg(feature = "test-hooks")]
    pub test_child_env: Vec<(String, String)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    Completed,
    Cancelled,
    LimitExceeded,
    Refused,
    Failed,
}

/// Who a failure is attributable to. Only `none` can be billed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Fault {
    None,
    /// The job as dispatched could not be run (plan, destinations, limits, credentials).
    Job,
    /// The executor or its infrastructure failed.
    Executor,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Usage {
    /// Wall-clock milliseconds from the start of the run process to its end. Time spent
    /// waiting for a run slot is not included. This is the quantity to bill.
    pub runner_ms: u64,
    /// Milliseconds the job waited for a run slot. Never billed.
    pub queued_ms: u64,
    pub requests: u64,
    pub response_bytes: u64,
    pub refused_requests: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunResult {
    pub version: u32,
    pub job_id: String,
    pub tenant_id: String,
    pub executor_id: String,
    /// The job's nonce, so a result can be matched to exactly one dispatch.
    pub nonce: String,
    pub status: RunStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<LimitKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refusal: Option<String>,
    pub fault: Fault,
    /// False whenever the run did not do billable work or the failure was the executor's.
    pub billable: bool,
    pub usage: Usage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limits: Option<Limits>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub refused_requests: Vec<RefusedRecord>,
    /// `nothing_to_ask` when the engine ran and its credential check had nothing to ask in
    /// this plan (`child::credential_check_can_ask`). Absent otherwise: what a check found is
    /// in the report.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_check: Option<CredentialCheckNote>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report: Option<serde_json::Value>,
}

/// A message that was not accepted as a job. There is no trustworthy tenant to attach it to.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Rejection {
    pub version: u32,
    pub executor_id: String,
    pub code: JobErrorCode,
    pub message: String,
    /// SHA-256 of the envelope's payload text, so the control plane can find what it sent.
    pub payload_sha256: String,
}

#[derive(Debug, Clone)]
pub enum Outcome {
    Ran(Box<RunResult>),
    Rejected(Rejection),
}

/// What a verification probe found, as it is signed and delivered. Exactly these twelve fields:
/// the identifiers are copied from the verified probe by the supervisor, and the rest is four
/// facts. Nothing of the response is here: no status code, no header, no body, no error text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProbeResult {
    /// Always `probe_result`.
    pub kind: String,
    pub version: u32,
    pub probe_id: String,
    pub tenant_id: String,
    pub executor_id: String,
    pub nonce: String,
    pub origin: ProbeOrigin,
    pub challenge_id: String,
    pub answered: bool,
    pub matched: bool,
    pub address: Option<std::net::IpAddr>,
    pub failure: ProbeFailure,
}

pub const PROBE_RESULT_KIND: &str = "probe_result";

#[derive(Debug, Clone)]
pub enum ProbeOutcome {
    Ran(Box<ProbeResult>),
    Rejected(Rejection),
}

/// After a probe's own timeout, how long its process has to exit before it is killed.
const PROBE_KILL_MARGIN: Duration = Duration::from_secs(5);
/// A probe process prints one short line.
const MAX_PROBE_OUTPUT_BYTES: usize = 4 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CancelReason {
    /// The control plane asked, with a signed cancellation.
    Requested,
    /// The control plane has been unreachable for too long.
    ControlLost,
    /// The executor is shutting down.
    Shutdown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Progress {
    pub completed: usize,
    pub total: usize,
}

struct RunHandle {
    cancel: CancellationToken,
    reason: Arc<Mutex<Option<CancelReason>>>,
}

pub struct Supervisor {
    settings: SupervisorSettings,
    verifier: JobVerifier,
    slots: Arc<Semaphore>,
    probe_slots: Semaphore,
    runs: Mutex<HashMap<String, RunHandle>>,
    /// Cancellations that arrived before their job did, with their expiry.
    early_cancels: Mutex<HashMap<String, u64>>,
}

/// Removes the run directory when the run ends, however it ends.
struct RunDir(PathBuf);

impl Drop for RunDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

enum Killed {
    Deadline,
    CancelGrace,
    Output,
}

struct ChildRun {
    result: Option<ChildResult>,
    killed: Option<Killed>,
    runner: Duration,
    exit: String,
}

impl Supervisor {
    pub fn new(settings: SupervisorSettings, verifier: JobVerifier) -> Supervisor {
        Supervisor {
            slots: Arc::new(Semaphore::new(settings.max_concurrent_runs.max(1))),
            probe_slots: Semaphore::new(settings.max_concurrent_probes.max(1)),
            settings,
            verifier,
            runs: Mutex::new(HashMap::new()),
            early_cancels: Mutex::new(HashMap::new()),
        }
    }

    pub fn executor_id(&self) -> &str {
        self.verifier.executor_id()
    }

    pub fn free_slots(&self) -> usize {
        self.slots.available_permits()
    }

    /// Ids of jobs that are queued or running.
    pub fn active(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.runs.lock().unwrap_or_else(|p| p.into_inner()).keys().cloned().collect();
        ids.sort();
        ids
    }

    fn signal(&self, job_id: &str, reason: CancelReason) -> bool {
        let runs = self.runs.lock().unwrap_or_else(|p| p.into_inner());
        match runs.get(job_id) {
            Some(handle) => {
                let mut slot = handle.reason.lock().unwrap_or_else(|p| p.into_inner());
                if slot.is_none() {
                    *slot = Some(reason);
                }
                handle.cancel.cancel();
                true
            }
            None => false,
        }
    }

    /// Applies a signed cancellation. Returns whether a queued or running job was signalled.
    pub fn cancel(&self, envelope: &Envelope) -> Result<bool, JobError> {
        let now = crate::unix_now();
        let job_id = self.verifier.cancellation(envelope, now)?;
        if self.signal(&job_id, CancelReason::Requested) {
            return Ok(true);
        }
        let mut early = self.early_cancels.lock().unwrap_or_else(|p| p.into_inner());
        early.retain(|_, expires| *expires > now);
        early.insert(job_id, now + crate::job::MAX_LIFETIME_S);
        Ok(false)
    }

    /// Cancels everything, for a reason that is the executor's own.
    pub fn cancel_all(&self, reason: CancelReason) -> usize {
        let ids = self.active();
        ids.iter().filter(|id| self.signal(id, reason)).count()
    }

    fn rejection(&self, envelope: &Envelope, error: JobError) -> Outcome {
        Outcome::Rejected(Rejection {
            version: RESULT_VERSION,
            executor_id: self.executor_id().to_string(),
            code: error.code,
            message: error.message,
            payload_sha256: hex::encode(Sha256::digest(envelope.payload.as_bytes())),
        })
    }

    fn result(&self, job: &Job, status: RunStatus, fault: Fault, detail: impl Into<String>) -> RunResult {
        RunResult {
            version: RESULT_VERSION,
            job_id: job.job_id.clone(),
            tenant_id: job.tenant_id.clone(),
            executor_id: self.executor_id().to_string(),
            nonce: job.nonce.clone(),
            status,
            detail: Some(detail.into()),
            limit: None,
            refusal: None,
            fault,
            billable: false,
            usage: Usage::default(),
            limits: None,
            refused_requests: Vec::new(),
            credential_check: None,
            report: None,
        }
    }

    /// Verifies and runs one job to its end.
    pub async fn execute(&self, envelope: &Envelope, on_progress: &(dyn Fn(&Job, Progress) + Send + Sync)) -> Outcome {
        let now = crate::unix_now();
        let job = match self.verifier.admit(envelope, now) {
            Ok(job) => job,
            Err(error) => return self.rejection(envelope, error),
        };
        let handle_cancel = CancellationToken::new();
        let reason = Arc::new(Mutex::new(None));
        self.runs.lock().unwrap_or_else(|p| p.into_inner()).insert(
            job.job_id.clone(),
            RunHandle {
                cancel: handle_cancel.clone(),
                reason: reason.clone(),
            },
        );
        if self
            .early_cancels
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&job.job_id)
            .is_some()
        {
            self.signal(&job.job_id, CancelReason::Requested);
        }
        let result = self.run(envelope, &job, &handle_cancel, &reason, on_progress).await;
        self.runs.lock().unwrap_or_else(|p| p.into_inner()).remove(&job.job_id);
        Outcome::Ran(Box::new(result))
    }

    async fn run(
        &self,
        envelope: &Envelope,
        job: &Job,
        cancel: &CancellationToken,
        reason: &Mutex<Option<CancelReason>>,
        on_progress: &(dyn Fn(&Job, Progress) + Send + Sync),
    ) -> RunResult {
        let cancelled_result = |this: &Supervisor, usage: Usage, child: Option<&ChildResult>| {
            let why = reason.lock().unwrap_or_else(|p| p.into_inner()).unwrap_or(CancelReason::Requested);
            let (fault, detail) = match why {
                CancelReason::Requested => (Fault::None, "cancelled on request"),
                CancelReason::ControlLost => (Fault::Executor, "cancelled: the control plane was unreachable"),
                CancelReason::Shutdown => (Fault::Executor, "cancelled: the executor was shutting down"),
            };
            let mut result = this.result(job, RunStatus::Cancelled, fault, detail);
            result.usage = usage;
            result.billable = fault == Fault::None && usage.runner_ms > 0;
            if let Some(child) = child {
                result.report = child.report.clone();
                result.limits = child.limits;
                result.refused_requests = child.refused_requests.clone();
                result.credential_check = child.credential_check;
            }
            result
        };

        // Waiting for a slot is queue time, not runner time.
        let queued = Instant::now();
        let _slot = tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                let usage = Usage { queued_ms: queued.elapsed().as_millis() as u64, ..Usage::default() };
                return cancelled_result(self, usage, None);
            }
            permit = self.slots.acquire() => permit.expect("the semaphore is never closed"),
        };
        let queued_ms = queued.elapsed().as_millis() as u64;

        let limits = match job.limits.capped(&self.settings.caps) {
            Ok(limits) => limits,
            Err(e) => {
                let mut result = self.result(job, RunStatus::Refused, Fault::Job, e);
                result.refusal = Some("limits".to_string());
                result.usage.queued_ms = queued_ms;
                return result;
            }
        };
        let credentials = match self.verifier.unseal(job) {
            Ok(credentials) => credentials,
            Err(e) => {
                let mut result = self.result(job, RunStatus::Refused, Fault::Job, e.message);
                result.refusal = Some("credentials".to_string());
                result.usage.queued_ms = queued_ms;
                return result;
            }
        };
        let executor_failure = |this: &Supervisor, detail: String, runner_ms: u64| {
            let mut result = this.result(job, RunStatus::Failed, Fault::Executor, detail);
            result.usage = Usage {
                runner_ms,
                queued_ms,
                ..Usage::default()
            };
            result.limits = Some(limits);
            result
        };

        let dir = match self.create_run_dir(job) {
            Ok(dir) => dir,
            Err(e) => return executor_failure(self, format!("could not prepare the run directory: {e}"), 0),
        };
        let setup = ChildSetup {
            envelope: envelope.clone(),
            control_keys: self.verifier.keys().iter().map(|key| b64(key.as_bytes())).collect(),
            executor_id: self.executor_id().to_string(),
            caps: self.settings.caps,
            denied_cidrs: self.settings.denied_cidrs.clone(),
            denied_host_suffixes: self.settings.denied_host_suffixes.clone(),
            user_agent: self.settings.user_agent.clone(),
        };
        let line = match input_line(&setup, &credentials) {
            Ok(line) => line,
            Err(e) => return executor_failure(self, e, 0),
        };
        drop(credentials);

        let run = match self
            .run_child(&dir.0, line, &limits, cancel, &|progress| on_progress(job, progress))
            .await
        {
            Ok(run) => run,
            Err(e) => return executor_failure(self, e, 0),
        };
        drop(dir);

        let runner_ms = run.runner.as_millis().max(1) as u64;
        let consumption = run.result.as_ref().map(|r| r.consumption).unwrap_or_default();
        let usage = usage(runner_ms, queued_ms, consumption);
        match (run.killed, run.result) {
            (Some(Killed::Output), _) => executor_failure(self, "the run process produced more output than allowed".to_string(), runner_ms),
            (Some(Killed::Deadline), _) => {
                let mut result = self.result(job, RunStatus::LimitExceeded, Fault::None, LimitKind::Duration.describe(&limits));
                result.limit = Some(LimitKind::Duration);
                result.usage = usage;
                result.limits = Some(limits);
                result.billable = true;
                result
            }
            (Some(Killed::CancelGrace), _) => cancelled_result(self, usage, None),
            (None, None) => executor_failure(self, format!("the run process ended without a result ({})", run.exit), runner_ms),
            (None, Some(child)) => match child.status {
                ChildStatus::Cancelled => {
                    let mut result = cancelled_result(self, usage, Some(&child));
                    result.limits = Some(limits);
                    result
                }
                ChildStatus::Failed => {
                    let mut result = executor_failure(self, child.detail.unwrap_or_else(|| "the run failed".to_string()), runner_ms);
                    result.usage = usage;
                    result
                }
                ChildStatus::Refused => {
                    let mut result = self.result(
                        job,
                        RunStatus::Refused,
                        Fault::Job,
                        child.detail.unwrap_or_else(|| "the job was refused".to_string()),
                    );
                    result.refusal = child.refusal;
                    result.usage = usage;
                    result.limits = Some(limits);
                    result
                }
                ChildStatus::Completed | ChildStatus::LimitExceeded => {
                    let status = if child.status == ChildStatus::Completed {
                        RunStatus::Completed
                    } else {
                        RunStatus::LimitExceeded
                    };
                    let mut result = self.result(job, status, Fault::None, child.detail.clone().unwrap_or_default());
                    result.detail = child.detail;
                    result.limit = child.limit;
                    result.usage = usage;
                    result.limits = Some(limits);
                    result.refused_requests = child.refused_requests;
                    result.credential_check = child.credential_check;
                    result.report = child.report;
                    // A plan refused for its size sent nothing: there is nothing to bill.
                    result.billable = child.limit != Some(LimitKind::Scenarios);
                    result
                }
            },
        }
    }

    /// Verifies one probe and carries it out in its own process. Takes no run slot.
    ///
    /// Everything in the result that says WHOSE probe this was (probe id, tenant, nonce, origin,
    /// challenge) is copied from the verified probe here. The probe process contributes four
    /// facts and cannot change any of them.
    pub async fn execute_probe(&self, envelope: &Envelope) -> ProbeOutcome {
        let probe = match self.verifier.admit_probe(envelope, crate::unix_now()) {
            Ok(probe) => probe,
            Err(error) => {
                let Outcome::Rejected(rejection) = self.rejection(envelope, error) else {
                    unreachable!("a rejection is a rejection")
                };
                return ProbeOutcome::Rejected(rejection);
            }
        };
        let facts = {
            let _slot = self.probe_slots.acquire().await.expect("the semaphore is never closed");
            self.run_probe_process(envelope, &probe).await
        };
        // A process that printed facts that contradict each other is broken, not informative.
        let facts = if facts.consistent() { facts } else { ProbeFacts::executor() };
        ProbeOutcome::Ran(Box::new(ProbeResult {
            kind: PROBE_RESULT_KIND.to_string(),
            version: PROBE_VERSION,
            probe_id: probe.probe_id,
            tenant_id: probe.tenant_id,
            executor_id: self.executor_id().to_string(),
            nonce: probe.nonce,
            origin: probe.origin,
            challenge_id: probe.challenge_id,
            answered: facts.answered,
            matched: facts.matched,
            address: facts.address,
            failure: facts.failure,
        }))
    }

    /// Starts `run-probe` with an empty environment, hands it the probe on standard input and
    /// reads one line of facts. Anything else that happens is the executor's own failure.
    async fn run_probe_process(&self, envelope: &Envelope, probe: &Probe) -> ProbeFacts {
        let setup = ProbeSetup {
            envelope: envelope.clone(),
            control_keys: self.verifier.keys().iter().map(|key| b64(key.as_bytes())).collect(),
            executor_id: self.executor_id().to_string(),
            denied_cidrs: self.settings.denied_cidrs.clone(),
            denied_host_suffixes: self.settings.denied_host_suffixes.clone(),
        };
        let Ok(mut line) = serde_json::to_string(&setup) else {
            return ProbeFacts::executor();
        };
        line.push('\n');
        let mut command = tokio::process::Command::new(&self.settings.child_program);
        command
            .arg("run-probe")
            // Nothing is inherited: no proxy settings, no keys, no paths.
            .env_clear()
            .current_dir(&self.settings.work_root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(unix)]
        {
            if let Some(gid) = self.settings.run_gid {
                command.gid(gid);
            }
            if let Some(uid) = self.settings.run_uid {
                command.uid(uid);
            }
        }
        #[cfg(feature = "test-hooks")]
        for (name, value) in &self.settings.test_child_env {
            command.env(name, value);
        }
        let Ok(mut child) = command.spawn() else {
            return ProbeFacts::executor();
        };
        let (Some(mut stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            return ProbeFacts::executor();
        };
        let exchange = async {
            stdin.write_all(line.as_bytes()).await.ok()?;
            stdin.flush().await.ok()?;
            let mut output = Vec::new();
            stdout.take(MAX_PROBE_OUTPUT_BYTES as u64 + 1).read_to_end(&mut output).await.ok()?;
            if output.len() > MAX_PROBE_OUTPUT_BYTES {
                return None;
            }
            // Exactly one line, and exactly the four facts (unknown fields are refused).
            let text = std::str::from_utf8(&output).ok()?;
            let text = text.strip_suffix('\n').unwrap_or(text);
            if text.contains('\n') {
                return None;
            }
            serde_json::from_str::<ProbeFacts>(text).ok()
        };
        let limit = Duration::from_millis(probe.timeout_ms.clamp(1, MAX_PROBE_TIMEOUT_MS)) + PROBE_KILL_MARGIN;
        let facts = tokio::time::timeout(limit, exchange).await.ok().flatten();
        // Whatever happened, the process does not outlive its probe.
        let _ = child.start_kill();
        let _ = child.wait().await;
        facts.unwrap_or_else(ProbeFacts::executor)
    }

    /// A new directory that holds this job's plan files, readable by the run process only.
    fn create_run_dir(&self, job: &Job) -> Result<RunDir, String> {
        let name = format!("run-{}", crate::keys::random_hex(12)?);
        let path = self.settings.work_root.join(name);
        let shared = self.settings.run_gid.is_some();
        make_dir(&path, if shared { 0o750 } else { 0o700 }, self.settings.run_gid)?;
        let dir = RunDir(path);
        for (name, content) in &job.plan.files {
            if !safe_relative_path(name) {
                return Err("a plan file has a name that is not a plain relative path".to_string());
            }
            let target = dir.0.join(name);
            let mut parent = dir.0.clone();
            let segments: Vec<&str> = name.split('/').collect();
            for segment in &segments[..segments.len() - 1] {
                parent = parent.join(segment);
                if !parent.is_dir() {
                    make_dir(&parent, if shared { 0o750 } else { 0o700 }, self.settings.run_gid)?;
                }
            }
            write_file(
                &target,
                content.as_bytes(),
                if shared { 0o640 } else { 0o600 },
                self.settings.run_gid,
            )?;
        }
        Ok(dir)
    }

    async fn run_child(
        &self,
        dir: &Path,
        line: zeroize::Zeroizing<String>,
        limits: &Limits,
        cancel: &CancellationToken,
        on_progress: &(dyn Fn(Progress) + Send + Sync),
    ) -> Result<ChildRun, String> {
        let mut command = tokio::process::Command::new(&self.settings.child_program);
        command
            .arg("run-job")
            // Nothing is inherited: no proxy settings, no keys, no paths.
            .env_clear()
            .current_dir(dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        {
            if let Some(gid) = self.settings.run_gid {
                command.gid(gid);
            }
            if let Some(uid) = self.settings.run_uid {
                command.uid(uid);
            }
        }
        #[cfg(feature = "test-hooks")]
        for (name, value) in &self.settings.test_child_env {
            command.env(name, value);
        }
        let mut child = command.spawn().map_err(|e| format!("could not start the run process: {e}"))?;
        // Runner time starts here: the run process exists and is about to receive its job.
        let started = Instant::now();
        let mut stdin = child.stdin.take().ok_or("the run process has no standard input")?;
        let mut stdout = child.stdout.take().ok_or("the run process has no standard output")?;
        let stderr = child.stderr.take();
        // Diagnostics are drained and dropped; they are not a channel for results.
        let drain = tokio::spawn(async move {
            if let Some(mut stderr) = stderr {
                let mut sink = [0u8; 4096];
                while matches!(stderr.read(&mut sink).await, Ok(n) if n > 0) {}
            }
        });
        if stdin.write_all(line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
            let _ = child.start_kill();
        }
        drop(line);

        let hard_deadline = started + Duration::from_millis(limits.max_duration_ms) + self.settings.cancel_grace;
        let mut cancel_sent: Option<Instant> = None;
        let mut killed = None;
        let mut result = None;
        let mut buffer: Vec<u8> = Vec::new();
        let mut total = 0usize;
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            let kill_at = match cancel_sent {
                Some(at) => (at + self.settings.cancel_grace).min(hard_deadline),
                None => hard_deadline,
            };
            tokio::select! {
                read = stdout.read(&mut chunk) => {
                    let read = match read { Ok(0) | Err(_) => break, Ok(n) => n };
                    total += read;
                    if total > self.settings.max_output_bytes {
                        killed = Some(Killed::Output);
                        let _ = child.start_kill();
                        break;
                    }
                    buffer.extend_from_slice(&chunk[..read]);
                    while let Some(end) = buffer.iter().position(|b| *b == b'\n') {
                        let line: Vec<u8> = buffer.drain(..=end).collect();
                        match serde_json::from_slice::<ChildEvent>(&line) {
                            Ok(ChildEvent::Progress { completed, total }) => on_progress(Progress { completed, total }),
                            Ok(ChildEvent::Result(found)) => result = Some(*found),
                            Err(_) => {}
                        }
                    }
                }
                _ = cancel.cancelled(), if cancel_sent.is_none() => {
                    cancel_sent = Some(Instant::now());
                    let _ = stdin.write_all(b"cancel\n").await;
                    let _ = stdin.flush().await;
                }
                _ = tokio::time::sleep_until(kill_at.into()) => {
                    killed = Some(if cancel_sent.is_some() && kill_at < hard_deadline { Killed::CancelGrace } else { Killed::Deadline });
                    let _ = child.start_kill();
                    break;
                }
            }
        }
        let exit = match child.wait().await {
            Ok(status) => status.to_string(),
            Err(e) => format!("wait failed: {e}"),
        };
        let runner = started.elapsed();
        drain.abort();
        // A result printed just before a kill is not trusted: the kill is what happened.
        if killed.is_some() {
            result = None;
        }
        Ok(ChildRun {
            result,
            killed,
            runner,
            exit,
        })
    }
}

fn usage(runner_ms: u64, queued_ms: u64, consumption: Consumption) -> Usage {
    Usage {
        runner_ms,
        queued_ms,
        requests: consumption.requests,
        response_bytes: consumption.response_bytes,
        refused_requests: consumption.refused_requests,
    }
}

#[cfg(unix)]
fn make_dir(path: &Path, mode: u32, gid: Option<u32>) -> Result<(), String> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new().mode(mode).create(path).map_err(|e| e.to_string())?;
    if gid.is_some() {
        std::os::unix::fs::chown(path, None, gid).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(not(unix))]
fn make_dir(path: &Path, _mode: u32, _gid: Option<u32>) -> Result<(), String> {
    std::fs::create_dir(path).map_err(|e| e.to_string())
}

#[cfg(unix)]
fn write_file(path: &Path, content: &[u8], mode: u32, gid: Option<u32>) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode)
        .open(path)
        .map_err(|e| e.to_string())?;
    file.write_all(content).map_err(|e| e.to_string())?;
    if gid.is_some() {
        std::os::unix::fs::chown(path, None, gid).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(not(unix))]
fn write_file(path: &Path, content: &[u8], _mode: u32, _gid: Option<u32>) -> Result<(), String> {
    std::fs::write(path, content).map_err(|e| e.to_string())
}
