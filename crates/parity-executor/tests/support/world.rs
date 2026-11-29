//! Keys, jobs and a supervisor wired to the real `parity-executor` binary.
#![allow(dead_code)]

use ed25519_dalek::SigningKey;
use parity_executor::destination::Destination;
use parity_executor::job::{
    seal_credentials, sign, Cancel, Envelope, Job, JobVerifier, Plan, Probe, ProbeOrigin, SealedCredentials, CANCEL_CONTEXT, JOB_CONTEXT,
    JOB_VERSION, PROBE_CONTEXT, PROBE_VERSION,
};
use parity_executor::keys;
use parity_executor::limits::Limits;
use parity_executor::supervisor::{Outcome, RunResult, Supervisor, SupervisorSettings};
use std::path::PathBuf;
use std::time::Duration;

pub const EXECUTOR: &str = "exec-local-test";
pub const BIN: &str = env!("CARGO_BIN_EXE_parity-executor");
pub const CHALLENGE_ID: &str = "0123456789abcdef0123456789abcdef";
pub const CHALLENGE_PATH: &str = "/.well-known/parity-challenge/0123456789abcdef0123456789abcdef";

/// A directory under the system temporary directory, removed on drop.
pub struct TempDir(pub PathBuf);

impl TempDir {
    pub fn new(label: &str) -> TempDir {
        let path = std::env::temp_dir().join(format!("parity-executor-{label}-{}", keys::random_hex(8).unwrap()));
        std::fs::create_dir_all(&path).unwrap();
        TempDir(path)
    }

    pub fn entries(&self) -> Vec<PathBuf> {
        std::fs::read_dir(&self.0).unwrap().flatten().map(|e| e.path()).collect()
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub struct World {
    pub control: SigningKey,
    pub sealing: crypto_box::SecretKey,
    pub signing: SigningKey,
    pub work: TempDir,
}

pub fn limits() -> Limits {
    Limits {
        max_duration_ms: 20_000,
        max_requests: 500,
        max_response_bytes: 256 * 1024,
        max_total_response_bytes: 8 * 1024 * 1024,
        max_scenarios: 50,
        concurrency: 4,
        requests_per_second: 20,
        request_timeout_ms: 5_000,
    }
}

impl World {
    pub fn new() -> World {
        World {
            control: SigningKey::from_bytes(&keys::random_bytes().unwrap()),
            sealing: crypto_box::SecretKey::from(*keys::random_bytes().unwrap()),
            signing: SigningKey::from_bytes(&keys::random_bytes().unwrap()),
            work: TempDir::new("work"),
        }
    }

    pub fn settings(&self, resolve: &str, public: &str) -> SupervisorSettings {
        SupervisorSettings {
            child_program: PathBuf::from(BIN),
            work_root: self.work.0.clone(),
            max_concurrent_runs: 2,
            caps: Limits::default_caps(),
            cancel_grace: Duration::from_secs(8),
            denied_cidrs: vec!["203.0.114.7".to_string()],
            denied_host_suffixes: vec!["x1991labs.com".to_string()],
            user_agent: "parity-managed-test/0".to_string(),
            max_output_bytes: 64 * 1024 * 1024,
            run_uid: None,
            run_gid: None,
            max_concurrent_probes: 4,
            test_child_env: vec![
                ("PARITY_EXECUTOR_TEST_RESOLVE".to_string(), resolve.to_string()),
                ("PARITY_EXECUTOR_TEST_PUBLIC".to_string(), public.to_string()),
                // The stub APIs of these tests speak plain http on loopback, which only a test
                // build can be told to accept.
                ("PARITY_EXECUTOR_TEST_PLAIN_HTTP".to_string(), "1".to_string()),
            ],
        }
    }

    pub fn supervisor_with(&self, settings: SupervisorSettings) -> Supervisor {
        let verifier = JobVerifier::new(
            vec![self.control.verifying_key()],
            EXECUTOR,
            Some(self.sealing.clone()),
            parity_executor::unix_now() - 1,
        );
        Supervisor::new(settings, verifier)
    }

    pub fn supervisor(&self, resolve: &str) -> Supervisor {
        self.supervisor_with(self.settings(resolve, "127.0.0.1"))
    }

    /// An unsigned job for two `http` environments on loopback ports.
    pub fn job(&self, id: &str, tenant: &str, hosts: [(&str, u16); 2], config: &str, credentials: &[(&str, &str)]) -> Job {
        let now = parity_executor::unix_now();
        let nonce = keys::random_hex(16).unwrap();
        let sealed = if credentials.is_empty() {
            None
        } else {
            Some(
                seal_credentials(
                    &self.sealing.public_key(),
                    &SealedCredentials {
                        job_id: id.to_string(),
                        tenant_id: tenant.to_string(),
                        nonce: nonce.clone(),
                        values: credentials.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(),
                    },
                )
                .unwrap(),
            )
        };
        Job {
            version: JOB_VERSION,
            job_id: id.to_string(),
            tenant_id: tenant.to_string(),
            executor_id: EXECUTOR.to_string(),
            issued_at: now,
            expires_at: now + 300,
            nonce,
            destinations: hosts
                .iter()
                .map(|(host, port)| Destination {
                    scheme: "http".to_string(),
                    host: host.to_string(),
                    port: *port,
                    verified_until: now + 3600,
                    method: Some("http".to_string()),
                })
                .collect(),
            limits: limits(),
            allow_mutations: false,
            plan: Plan {
                config: config.to_string(),
                files: Default::default(),
            },
            sealed_credentials: sealed,
        }
    }

    /// An unsigned probe for `https://host:port`, expecting `token` as the body.
    pub fn probe(&self, id: &str, tenant: &str, host: &str, port: u16, token: &str) -> Probe {
        use sha2::Digest;
        let now = parity_executor::unix_now();
        Probe {
            version: PROBE_VERSION,
            probe_id: id.to_string(),
            tenant_id: tenant.to_string(),
            executor_id: EXECUTOR.to_string(),
            issued_at: now,
            expires_at: now + 60,
            nonce: keys::random_hex(16).unwrap(),
            origin: ProbeOrigin {
                scheme: "https".to_string(),
                host: host.to_string(),
                port,
            },
            challenge_id: CHALLENGE_ID.to_string(),
            expected_body_sha256: hex::encode(sha2::Sha256::digest(token.as_bytes())),
            timeout_ms: 5_000,
            max_body_bytes: 1_024,
        }
    }

    pub fn sign_probe(&self, probe: &Probe) -> Envelope {
        sign(PROBE_CONTEXT, &serde_json::to_vec(probe).unwrap(), &self.control)
    }

    pub fn sign(&self, job: &Job) -> Envelope {
        sign(JOB_CONTEXT, &serde_json::to_vec(job).unwrap(), &self.control)
    }

    pub fn cancel(&self, job_id: &str) -> Envelope {
        let now = parity_executor::unix_now();
        let cancel = Cancel {
            version: JOB_VERSION,
            job_id: job_id.to_string(),
            executor_id: EXECUTOR.to_string(),
            issued_at: now,
            expires_at: now + 60,
        };
        sign(CANCEL_CONTEXT, &serde_json::to_vec(&cancel).unwrap(), &self.control)
    }
}

/// A plan with one inline request per path, bearer credentials optional per environment.
pub fn config(baseline: (&str, u16), candidate: (&str, u16), paths: &[&str], auth: bool) -> String {
    let mut text = String::from("version: 1\nenvironments:\n");
    for (label, (host, port), token) in [
        ("baseline", baseline, "BASELINE_TOKEN"),
        ("candidate", candidate, "CANDIDATE_TOKEN"),
    ] {
        text.push_str(&format!("  {label}:\n    url: http://{host}:{port}\n"));
        if auth {
            text.push_str(&format!("    auth:\n      bearer: ${{{token}}}\n"));
        }
    }
    // Replays and the reads made to establish identity are switched off. The credential
    // preflight cannot be: it is mandatory in managed execution, and reads up to three of the
    // plan's distinct paths on each environment before the scenarios run (`preflight_requests`).
    text.push_str("identity:\n  discover: 0\nexecution:\n  nondeterminism_check: \"off\"\n  concurrency: 1\nsources:\n  - requests:\n");
    for (index, path) in paths.iter().enumerate() {
        text.push_str(&format!("      - {{name: request-{index}, path: {path}}}\n"));
    }
    text
}

/// Requests the mandatory credential preflight sends for a plan of `paths` distinct reads:
/// up to three of them, once to each environment.
pub fn preflight_requests(paths: usize) -> u64 {
    2 * paths.min(3) as u64
}

pub async fn run(supervisor: &Supervisor, envelope: &Envelope) -> RunResult {
    match supervisor.execute(envelope, &|_, _| {}).await {
        Outcome::Ran(result) => *result,
        Outcome::Rejected(rejection) => panic!("rejected: {rejection:?}"),
    }
}

/// Scenario outcomes of a report, by scenario name.
pub fn outcomes(report: &serde_json::Value) -> Vec<(String, String)> {
    report["scenarios"]
        .as_array()
        .expect("the report has scenarios")
        .iter()
        .map(|s| {
            (
                s["name"].as_str().unwrap_or_default().to_string(),
                s["outcome"].as_str().unwrap_or_default().to_string(),
            )
        })
        .collect()
}
