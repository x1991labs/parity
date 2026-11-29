//! A local stand-in for the Cloudflare control plane, used only by tests.
//!
//! It does what the real one must: authenticate every executor request by its signature,
//! refuse stale or repeated requests, hold a poll open until there is work, hand out signed
//! jobs and cancellations, and verify the signature on every result.
#![allow(dead_code)]

use crate::support::read_request;
use ed25519_dalek::VerifyingKey;
use parity_executor::control::{
    request_signing_payload, PollRequest, PollResponse, ProgressReport, ResultMessage, POLL_PATH, PROBE_CAPABILITY, PROBE_RESULT_PATH,
    PROGRESS_PATH, RESULT_PATH,
};
use parity_executor::job::{open, Envelope, PROBE_RESULT_CONTEXT, REQUEST_CONTEXT, RESULT_CONTEXT};
use parity_executor::keys::b64;
use std::collections::{HashSet, VecDeque};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;
use tokio::sync::Notify;

#[derive(Default)]
pub struct State {
    pub jobs: Mutex<VecDeque<Envelope>>,
    pub cancels: Mutex<VecDeque<Envelope>>,
    pub probes: Mutex<VecDeque<Envelope>>,
    pub results: Mutex<Vec<ResultMessage>>,
    /// Probe results, as the JSON that was signed (parsed strictly by the tests).
    pub probe_results: Mutex<Vec<serde_json::Value>>,
    pub progress: Mutex<Vec<ProgressReport>>,
    pub polls: Mutex<Vec<PollRequest>>,
    /// Requests refused for a missing, wrong, stale or repeated signature.
    pub unauthenticated: AtomicUsize,
    nonces: Mutex<HashSet<String>>,
    work: Notify,
    arrived: Notify,
}

pub struct ControlPlane {
    pub addr: SocketAddr,
    pub state: Arc<State>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for ControlPlane {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn fresh(state: &State, sent_at: u64, nonce: &str) -> bool {
    let now = parity_executor::unix_now();
    sent_at + 60 >= now && sent_at <= now + 60 && state.nonces.lock().unwrap().insert(nonce.to_string())
}

async fn handle(
    state: Arc<State>,
    executor_key: VerifyingKey,
    method: String,
    path: String,
    signature: Option<Envelope>,
    body: Vec<u8>,
) -> (u16, Vec<u8>) {
    let authentic = signature.is_some_and(|mut envelope| {
        envelope.payload = b64(&request_signing_payload(&method, &path, &body));
        open(REQUEST_CONTEXT, &envelope, &[executor_key]).is_ok()
    });
    if !authentic {
        state.unauthenticated.fetch_add(1, Ordering::SeqCst);
        return (401, Vec::new());
    }
    match path.as_str() {
        POLL_PATH => {
            let Ok(poll) = serde_json::from_slice::<PollRequest>(&body) else {
                return (400, Vec::new());
            };
            if !fresh(&state, poll.sent_at, &poll.nonce) {
                state.unauthenticated.fetch_add(1, Ordering::SeqCst);
                return (401, Vec::new());
            }
            let (wait, free) = (Duration::from_secs(poll.wait_s.min(2)), poll.free_slots);
            // As the real control plane: probes only for a poll that names the capability.
            let probes = poll.capabilities.iter().any(|c| c == PROBE_CAPABILITY);
            state.polls.lock().unwrap().push(poll);
            state.arrived.notify_waiters();
            let deadline = Instant::now() + wait;
            loop {
                let mut response = PollResponse::default();
                response.cancels.extend(state.cancels.lock().unwrap().drain(..));
                {
                    let mut jobs = state.jobs.lock().unwrap();
                    while response.jobs.len() < free && !jobs.is_empty() {
                        response.jobs.push(jobs.pop_front().unwrap());
                    }
                }
                if probes {
                    response.probes.extend(state.probes.lock().unwrap().drain(..));
                }
                if !response.jobs.is_empty() || !response.cancels.is_empty() || !response.probes.is_empty() {
                    return (200, serde_json::to_vec(&response).unwrap());
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return (204, Vec::new());
                }
                let _ = tokio::time::timeout(remaining.min(Duration::from_millis(50)), state.work.notified()).await;
            }
        }
        RESULT_PATH => {
            let Ok(envelope) = serde_json::from_slice::<Envelope>(&body) else {
                return (400, Vec::new());
            };
            let Ok(payload) = open(RESULT_CONTEXT, &envelope, &[executor_key]) else {
                state.unauthenticated.fetch_add(1, Ordering::SeqCst);
                return (401, Vec::new());
            };
            let Ok(message) = serde_json::from_slice::<ResultMessage>(&payload) else {
                return (400, Vec::new());
            };
            state.results.lock().unwrap().push(message);
            state.arrived.notify_waiters();
            (200, b"{}".to_vec())
        }
        PROBE_RESULT_PATH => {
            let Ok(envelope) = serde_json::from_slice::<Envelope>(&body) else {
                return (400, Vec::new());
            };
            // Under the probe-result context and no other.
            let Ok(payload) = open(PROBE_RESULT_CONTEXT, &envelope, &[executor_key]) else {
                state.unauthenticated.fetch_add(1, Ordering::SeqCst);
                return (401, Vec::new());
            };
            let Ok(message) = serde_json::from_slice::<serde_json::Value>(&payload) else {
                return (400, Vec::new());
            };
            state.probe_results.lock().unwrap().push(message);
            state.arrived.notify_waiters();
            (200, b"{}".to_vec())
        }
        PROGRESS_PATH => {
            let Ok(report) = serde_json::from_slice::<ProgressReport>(&body) else {
                return (400, Vec::new());
            };
            if !fresh(&state, report.sent_at, &report.nonce) {
                return (401, Vec::new());
            }
            state.progress.lock().unwrap().push(report);
            (200, b"{}".to_vec())
        }
        _ => (404, Vec::new()),
    }
}

impl ControlPlane {
    pub async fn start(executor_key: VerifyingKey) -> ControlPlane {
        Self::start_on("127.0.0.1:0", executor_key, Arc::new(State::default())).await
    }

    pub async fn start_on(bind: &str, executor_key: VerifyingKey, state: Arc<State>) -> ControlPlane {
        let listener = TcpListener::bind(bind).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = {
            let state = state.clone();
            tokio::spawn(async move {
                loop {
                    let Ok((mut stream, peer)) = listener.accept().await else { break };
                    let state = state.clone();
                    tokio::spawn(async move {
                        let Some(hit) = read_request(&mut stream, peer).await else { return };
                        let signature = match (hit.header("x-parity-key-id"), hit.header("x-parity-signature")) {
                            (Some(key_id), Some(signature)) => Some(Envelope {
                                key_id: key_id.to_string(),
                                payload: String::new(),
                                signature: signature.to_string(),
                            }),
                            _ => None,
                        };
                        let (status, body) = handle(
                            state,
                            executor_key,
                            hit.method.clone(),
                            hit.path.clone(),
                            signature,
                            hit.body.clone(),
                        )
                        .await;
                        let head = format!(
                            "HTTP/1.1 {status} X\r\ncontent-length: {}\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = stream.write_all(head.as_bytes()).await;
                        let _ = stream.write_all(&body).await;
                        let _ = stream.shutdown().await;
                    });
                }
            })
        };
        ControlPlane { addr, state, task }
    }

    pub fn url(&self) -> String {
        format!("http://{}", self.addr)
    }

    pub fn dispatch(&self, job: Envelope) {
        self.state.jobs.lock().unwrap().push_back(job);
        self.state.work.notify_waiters();
    }

    pub fn cancel(&self, cancel: Envelope) {
        self.state.cancels.lock().unwrap().push_back(cancel);
        self.state.work.notify_waiters();
    }

    pub fn probe(&self, probe: Envelope) {
        self.state.probes.lock().unwrap().push_back(probe);
        self.state.work.notify_waiters();
    }

    /// Waits until `count` probe results have arrived.
    pub async fn probe_results(&self, count: usize, within: Duration) -> Vec<serde_json::Value> {
        let deadline = Instant::now() + within;
        loop {
            {
                let results = self.state.probe_results.lock().unwrap();
                if results.len() >= count {
                    return results.clone();
                }
            }
            assert!(
                Instant::now() < deadline,
                "{count} probe result(s) did not arrive within {within:?}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// Waits until `count` results have arrived.
    pub async fn results(&self, count: usize, within: Duration) -> Vec<serde_json::Value> {
        let deadline = Instant::now() + within;
        loop {
            {
                let results = self.state.results.lock().unwrap();
                if results.len() >= count {
                    return results.iter().map(|r| serde_json::to_value(r).unwrap()).collect();
                }
            }
            assert!(Instant::now() < deadline, "{count} result(s) did not arrive within {within:?}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// Waits until a poll reports `job_id` as active.
    pub async fn active(&self, job_id: &str, within: Duration) {
        let deadline = Instant::now() + within;
        loop {
            if self
                .state
                .polls
                .lock()
                .unwrap()
                .iter()
                .any(|poll| poll.active.iter().any(|id| id == job_id))
            {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "`{job_id}` was not reported active within {within:?}; results so far: {:?}",
                self.state.results.lock().unwrap()
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// Waits for the executor's first poll. A real control plane signs a job when it hands it
    /// out, which is necessarily after the executor started; tests do the same.
    pub async fn connected(&self) {
        let deadline = Instant::now() + Duration::from_secs(15);
        while self.polls() == 0 {
            assert!(Instant::now() < deadline, "the executor never polled");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    pub fn polls(&self) -> usize {
        self.state.polls.lock().unwrap().len()
    }
}
