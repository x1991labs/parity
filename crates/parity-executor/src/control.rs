//! The executor's only conversation: outbound HTTPS to the control plane.
//!
//! The executor opens every connection. It long-polls for work, and posts progress and results.
//! There is no listener, so there is no inbound port to protect, scan or authenticate.
//!
//! * Each request is signed with the executor's Ed25519 key over the method, path and body; the
//!   body carries a timestamp and a nonce so the control plane can refuse stale or repeated ones.
//! * What comes back is not trusted for being on that connection: every job and cancellation is
//!   an envelope signed by the control plane's dispatch key and verified by [`crate::job`].
//! * A poll is always in flight, including while runs are active, so a cancellation is delivered
//!   as soon as the control plane has it.
//! * If the control plane cannot be reached for `control_loss`, running jobs are cancelled: an
//!   executor nobody can stop should not keep sending requests.

use crate::job::{sign, Envelope, PROBE_RESULT_CONTEXT, REQUEST_CONTEXT, RESULT_CONTEXT};
use crate::settings::Settings;
use crate::supervisor::{CancelReason, Outcome, ProbeOutcome, ProbeResult, Progress, Supervisor};
use ed25519_dalek::SigningKey;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

pub const POLL_PATH: &str = "/v1/executor/poll";
pub const RESULT_PATH: &str = "/v1/executor/results";
pub const PROGRESS_PATH: &str = "/v1/executor/progress";
pub const PROBE_RESULT_PATH: &str = "/v1/executor/probe-results";
/// What this executor tells the control plane it can do besides runs.
pub const PROBE_CAPABILITY: &str = "probe";
/// Largest poll response read, in bytes.
const MAX_POLL_RESPONSE: usize = 16 * 1024 * 1024;

#[derive(Debug, Serialize, Deserialize)]
pub struct PollRequest {
    pub executor_id: String,
    pub sent_at: u64,
    pub nonce: String,
    pub free_slots: usize,
    /// Jobs queued or running here, so the control plane can notice one that was lost.
    pub active: Vec<String>,
    /// How long the control plane may hold this request open, in seconds.
    pub wait_s: u64,
    pub version: String,
    /// What this executor can do besides runs. `probe`: verification probes. The control plane
    /// hands probes only to a poll that names it.
    #[serde(default)]
    pub capabilities: Vec<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct PollResponse {
    #[serde(default)]
    pub jobs: Vec<Envelope>,
    #[serde(default)]
    pub cancels: Vec<Envelope>,
    /// Signed verification probes. Each is verified by [`crate::job`] like a job.
    #[serde(default)]
    pub probes: Vec<Envelope>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ProgressReport {
    pub executor_id: String,
    pub sent_at: u64,
    pub nonce: String,
    pub job_id: String,
    pub tenant_id: String,
    pub completed: usize,
    pub total: usize,
}

/// What a result post carries: a run's result or the rejection of something that was not a job.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ResultMessage {
    Result(Box<crate::supervisor::RunResult>),
    Rejection(crate::supervisor::Rejection),
}

/// The bytes a request signature covers.
pub fn request_signing_payload(method: &str, path: &str, body: &[u8]) -> Vec<u8> {
    let mut payload = format!("{method} {path}\n").into_bytes();
    payload.extend_from_slice(body);
    payload
}

/// One structured line on standard error. Never called with a payload, a header or a credential.
pub fn log(event: &str, fields: &[(&str, &str)]) {
    let mut line = serde_json::Map::new();
    line.insert("at".to_string(), crate::unix_now().into());
    line.insert("event".to_string(), event.into());
    for (name, value) in fields {
        line.insert(name.to_string(), (*value).into());
    }
    eprintln!("{}", serde_json::Value::Object(line));
}

pub struct ControlClient {
    http: reqwest::Client,
    base: String,
    executor_id: String,
    key: SigningKey,
}

impl ControlClient {
    pub fn new(base: &str, executor_id: &str, key: SigningKey) -> Result<ControlClient, String> {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .connect_timeout(Duration::from_secs(10))
            .user_agent(concat!("parity-executor/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| format!("cannot initialise the control-plane client: {e}"))?;
        Ok(ControlClient {
            http,
            base: base.trim_end_matches('/').to_string(),
            executor_id: executor_id.to_string(),
            key,
        })
    }

    /// Posts a signed request and returns the status and at most `limit` bytes of the body.
    pub async fn post(&self, path: &str, body: Vec<u8>, timeout: Duration, limit: usize) -> Result<(u16, Vec<u8>), String> {
        let envelope = sign(REQUEST_CONTEXT, &request_signing_payload("POST", path, &body), &self.key);
        let exchange = async {
            let mut response = self
                .http
                .post(format!("{}{path}", self.base))
                .header("content-type", "application/json")
                .header("x-parity-executor", &self.executor_id)
                .header("x-parity-key-id", &envelope.key_id)
                .header("x-parity-signature", &envelope.signature)
                .body(body)
                .send()
                .await
                .map_err(|e| format!("request failed: {}", describe(&e)))?;
            let status = response.status().as_u16();
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|e| format!("response failed: {}", describe(&e)))? {
                if bytes.len() + chunk.len() > limit {
                    return Err("the response is larger than this executor accepts".to_string());
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok((status, bytes))
        };
        tokio::time::timeout(timeout, exchange).await.map_err(|_| "timed out".to_string())?
    }

    fn stamp(&self) -> Result<(u64, String), String> {
        Ok((crate::unix_now(), crate::keys::random_hex(12)?))
    }

    pub async fn poll(&self, free_slots: usize, active: Vec<String>, wait: Duration) -> Result<PollResponse, String> {
        let (sent_at, nonce) = self.stamp()?;
        let request = PollRequest {
            executor_id: self.executor_id.clone(),
            sent_at,
            nonce,
            free_slots,
            active,
            wait_s: wait.as_secs(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            capabilities: vec![PROBE_CAPABILITY.to_string()],
        };
        let body = serde_json::to_vec(&request).map_err(|e| e.to_string())?;
        let (status, bytes) = self
            .post(POLL_PATH, body, wait + Duration::from_secs(10), MAX_POLL_RESPONSE)
            .await?;
        match status {
            204 => Ok(PollResponse::default()),
            200 => serde_json::from_slice(&bytes).map_err(|e| format!("the poll response was not well formed: {e}")),
            other => Err(format!("the control plane answered {other}")),
        }
    }

    /// Posts a result, signed twice: as a request, and as a result envelope that stays valid
    /// wherever the control plane stores it.
    pub async fn post_result(&self, message: &ResultMessage) -> Result<(), String> {
        let payload = serde_json::to_vec(message).map_err(|e| e.to_string())?;
        let envelope = sign(RESULT_CONTEXT, &payload, &self.key);
        let body = serde_json::to_vec(&envelope).map_err(|e| e.to_string())?;
        let (status, _) = self.post(RESULT_PATH, body, Duration::from_secs(30), 64 * 1024).await?;
        if (200..300).contains(&status) {
            Ok(())
        } else {
            Err(format!("the control plane answered {status}"))
        }
    }

    /// Posts a probe's result: signed as a request, and as an envelope under its own context,
    /// so it can never be presented as a run's result.
    pub async fn post_probe_result(&self, result: &ProbeResult) -> Result<(), String> {
        let payload = serde_json::to_vec(result).map_err(|e| e.to_string())?;
        let envelope = sign(PROBE_RESULT_CONTEXT, &payload, &self.key);
        let body = serde_json::to_vec(&envelope).map_err(|e| e.to_string())?;
        let (status, _) = self.post(PROBE_RESULT_PATH, body, Duration::from_secs(30), 64 * 1024).await?;
        if (200..300).contains(&status) {
            Ok(())
        } else {
            Err(format!("the control plane answered {status}"))
        }
    }

    pub async fn post_progress(&self, job_id: &str, tenant_id: &str, progress: Progress) -> Result<(), String> {
        let (sent_at, nonce) = self.stamp()?;
        let report = ProgressReport {
            executor_id: self.executor_id.clone(),
            sent_at,
            nonce,
            job_id: job_id.to_string(),
            tenant_id: tenant_id.to_string(),
            completed: progress.completed,
            total: progress.total,
        };
        let body = serde_json::to_vec(&report).map_err(|e| e.to_string())?;
        self.post(PROGRESS_PATH, body, Duration::from_secs(10), 64 * 1024).await.map(|_| ())
    }
}

fn describe(error: &reqwest::Error) -> String {
    // The URL is the control plane's and carries no secret, but leave it out of logs anyway.
    let mut text = error.to_string();
    if let Some(url) = error.url() {
        text = text.replace(url.as_str(), "the control plane");
    }
    text
}

/// A result is retried for this long before it is given up on.
const RESULT_RETRY_FOR: Duration = Duration::from_secs(15 * 60);

/// Something to deliver to the control plane until it acknowledges it.
enum Delivery {
    Run(ResultMessage),
    Probe(Box<ProbeResult>),
}

async fn deliver(client: &ControlClient, message: Delivery, shutdown: &CancellationToken) {
    let started = Instant::now();
    let mut delay = Duration::from_millis(250);
    loop {
        let posted = match &message {
            Delivery::Run(message) => client.post_result(message).await,
            Delivery::Probe(result) => client.post_probe_result(result).await,
        };
        match posted {
            Ok(()) => return,
            Err(error) => {
                log("result_delivery_failed", &[("error", &error)]);
                if started.elapsed() > RESULT_RETRY_FOR || (shutdown.is_cancelled() && started.elapsed() > Duration::from_secs(10)) {
                    log("result_dropped", &[]);
                    return;
                }
                tokio::time::sleep(delay).await;
                delay = (delay * 2).min(Duration::from_secs(30));
            }
        }
    }
}

/// Runs until `shutdown` is cancelled, then cancels running jobs, delivers their results and
/// returns.
pub async fn serve(settings: Settings, shutdown: CancellationToken) -> Result<(), String> {
    let started_at = crate::unix_now();
    let client = Arc::new(ControlClient::new(
        &settings.control_url,
        &settings.executor_id,
        settings.signing_key.clone(),
    )?);
    let verifier = crate::job::JobVerifier::new(
        settings.control_keys.clone(),
        settings.executor_id.clone(),
        Some(settings.sealing_key.clone()),
        started_at,
    );
    let supervisor = Arc::new(Supervisor::new(settings.supervisor.clone(), verifier));
    log(
        "started",
        &[
            ("executor_id", &settings.executor_id),
            ("version", env!("CARGO_PKG_VERSION")),
            (
                "test_hooks",
                if crate::TEST_HOOKS {
                    "COMPILED IN: NOT A PRODUCTION BUILD"
                } else {
                    "off"
                },
            ),
        ],
    );
    if settings.supervisor.denied_cidrs.is_empty() {
        log(
            "warning",
            &[(
                "message",
                "PARITY_EXECUTOR_DENY_CIDRS is empty: this executor's own public addresses are not refused",
            )],
        );
    }

    // Progress is best effort: the newest count per job, at most twice a second.
    let (progress_tx, mut progress_rx) = tokio::sync::mpsc::unbounded_channel::<(String, String, Progress)>();
    let progress_task = {
        let client = client.clone();
        tokio::spawn(async move {
            let mut last: HashMap<String, Instant> = HashMap::new();
            while let Some((job_id, tenant_id, progress)) = progress_rx.recv().await {
                let due = last.get(&job_id).map_or(true, |at| at.elapsed() >= Duration::from_millis(500));
                if due || progress.completed == progress.total {
                    last.insert(job_id.clone(), Instant::now());
                    let _ = client.post_progress(&job_id, &tenant_id, progress).await;
                }
                if progress.completed == progress.total {
                    last.remove(&job_id);
                }
            }
        })
    };

    let mut tasks = tokio::task::JoinSet::new();
    let mut last_contact = Instant::now();
    let mut failures = 0u32;
    while !shutdown.is_cancelled() {
        while tasks.try_join_next().is_some() {}
        let poll = tokio::select! {
            poll = client.poll(supervisor.free_slots(), supervisor.active(), settings.poll_wait) => poll,
            _ = shutdown.cancelled() => break,
        };
        match poll {
            Ok(response) => {
                last_contact = Instant::now();
                failures = 0;
                for cancel in &response.cancels {
                    match supervisor.cancel(cancel) {
                        Ok(signalled) => log("cancel", &[("signalled", if signalled { "true" } else { "false" })]),
                        Err(error) => log("cancel_refused", &[("code", &format!("{:?}", error.code))]),
                    }
                }
                for envelope in response.jobs {
                    let (supervisor, client, progress_tx, shutdown) =
                        (supervisor.clone(), client.clone(), progress_tx.clone(), shutdown.clone());
                    tasks.spawn(async move {
                        let outcome = supervisor
                            .execute(&envelope, &|job, progress| {
                                let _ = progress_tx.send((job.job_id.clone(), job.tenant_id.clone(), progress));
                            })
                            .await;
                        let message = match outcome {
                            Outcome::Ran(result) => {
                                log(
                                    "run_finished",
                                    &[
                                        ("job_id", &result.job_id),
                                        ("tenant_id", &result.tenant_id),
                                        ("status", &format!("{:?}", result.status)),
                                        ("fault", &format!("{:?}", result.fault)),
                                        ("runner_ms", &result.usage.runner_ms.to_string()),
                                        ("requests", &result.usage.requests.to_string()),
                                    ],
                                );
                                ResultMessage::Result(result)
                            }
                            Outcome::Rejected(rejection) => {
                                log("job_rejected", &[("code", &format!("{:?}", rejection.code))]);
                                ResultMessage::Rejection(rejection)
                            }
                        };
                        deliver(&client, Delivery::Run(message), &shutdown).await;
                    });
                }
                for envelope in response.probes {
                    let (supervisor, client, shutdown) = (supervisor.clone(), client.clone(), shutdown.clone());
                    tasks.spawn(async move {
                        // Logged: who the probe is for, where it goes and its failure class. Never
                        // the expected digest, and never anything of the response.
                        let message = match supervisor.execute_probe(&envelope).await {
                            ProbeOutcome::Ran(result) => {
                                log(
                                    "probe_finished",
                                    &[
                                        ("probe_id", &result.probe_id),
                                        ("tenant_id", &result.tenant_id),
                                        ("host", &result.origin.host),
                                        ("matched", if result.matched { "true" } else { "false" }),
                                        (
                                            "failure",
                                            serde_json::to_value(result.failure)
                                                .ok()
                                                .as_ref()
                                                .and_then(|v| v.as_str())
                                                .unwrap_or("unknown"),
                                        ),
                                    ],
                                );
                                Delivery::Probe(result)
                            }
                            ProbeOutcome::Rejected(rejection) => {
                                log("probe_rejected", &[("code", &format!("{:?}", rejection.code))]);
                                Delivery::Run(ResultMessage::Rejection(rejection))
                            }
                        };
                        deliver(&client, message, &shutdown).await;
                    });
                }
            }
            Err(error) => {
                failures += 1;
                log("poll_failed", &[("error", &error), ("failures", &failures.to_string())]);
                if last_contact.elapsed() >= settings.control_loss {
                    let cancelled = supervisor.cancel_all(CancelReason::ControlLost);
                    if cancelled > 0 {
                        log("control_lost", &[("cancelled", &cancelled.to_string())]);
                    }
                }
                let delay = Duration::from_millis(250 * 2u64.pow(failures.min(6))).min(Duration::from_secs(15));
                tokio::select! {
                    _ = tokio::time::sleep(delay) => {}
                    _ = shutdown.cancelled() => break,
                }
            }
        }
    }
    let cancelled = supervisor.cancel_all(CancelReason::Shutdown);
    log("stopping", &[("cancelled", &cancelled.to_string())]);
    while tasks.join_next().await.is_some() {}
    progress_task.abort();
    Ok(())
}
