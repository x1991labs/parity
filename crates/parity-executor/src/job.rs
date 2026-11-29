//! Signed job dispatch.
//!
//! The control plane signs; the executor verifies against pinned public keys before it reads a
//! single field. Signatures are over the exact payload bytes carried in the envelope, prefixed
//! with a context string per message kind, so a signed cancellation can never be presented as a
//! job and nothing depends on JSON canonicalisation.
//!
//! A job is accepted once: its id and nonce are remembered until it expires, and a job issued
//! before this process started is refused outright, so a restart does not reopen the window.
//!
//! Credentials travel as a sealed box (X25519 + XSalsa20-Poly1305, libsodium's `crypto_box_seal`)
//! addressed to the executor. The queue, the poll response and every log on the way hold
//! ciphertext. The plaintext repeats the job id, tenant id and nonce, and is refused if they do
//! not match the signed job, so a sealed box cannot be moved to another job.

use crate::destination::Destination;
use crate::keys::{b64, key_id, unb64};
use crate::limits::Limits;
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
pub use parity_engine::report::Disclosure;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::sync::Mutex;
use zeroize::{Zeroize, Zeroizing};

pub const JOB_VERSION: u32 = 1;
pub const JOB_CONTEXT: &[u8] = b"parity-executor/job/v1\n";
pub const CANCEL_CONTEXT: &[u8] = b"parity-executor/cancel/v1\n";
pub const RESULT_CONTEXT: &[u8] = b"parity-executor/result/v1\n";
pub const REQUEST_CONTEXT: &[u8] = b"parity-executor/request/v1\n";
/// A verification probe. Its own context: a signed probe is never a job or a cancellation.
pub const PROBE_CONTEXT: &[u8] = b"parity-executor/probe/v1\n";
/// A probe's result. Its own context: it is never a run's result.
pub const PROBE_RESULT_CONTEXT: &[u8] = b"parity-executor/probe-result/v1\n";
pub const PROBE_VERSION: u32 = 1;

/// Largest payload accepted, in bytes.
pub const MAX_PAYLOAD_BYTES: usize = 4 * 1024 * 1024;
/// Longest time between a job being issued and expiring.
pub const MAX_LIFETIME_S: u64 = 15 * 60;
/// Tolerated difference between the control plane's clock and this one.
pub const CLOCK_LEEWAY_S: u64 = 60;
/// Longest time between a probe being issued and expiring.
pub const MAX_PROBE_LIFETIME_S: u64 = 300;
/// The executor's own maximums for a probe, whatever the signed probe asks for.
pub const MAX_PROBE_TIMEOUT_MS: u64 = 10_000;
pub const MAX_PROBE_BODY_BYTES: u64 = 4_096;

/// A signed message. `payload` is base64 of the exact bytes that were signed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Envelope {
    pub key_id: String,
    pub payload: String,
    pub signature: String,
}

/// What the engine is to run: a configuration and the files it names.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Plan {
    /// `parity.yaml` text. `${NAME}` refers to a credential of this run and to nothing else.
    pub config: String,
    /// Source files by relative path (`requests.yaml`, `workflows/orders.yaml`).
    #[serde(default)]
    pub files: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Job {
    pub version: u32,
    pub job_id: String,
    /// The workspace the run belongs to. Results carry this value and no other.
    pub tenant_id: String,
    /// The executor this job is for.
    pub executor_id: String,
    /// Unix seconds.
    pub issued_at: u64,
    /// Unix seconds. The job must start before this; a run in progress is not affected.
    pub expires_at: u64,
    pub nonce: String,
    pub destinations: Vec<Destination>,
    pub limits: Limits,
    /// Whether methods other than GET and HEAD may be sent (the three authorisations of
    /// MANAGED_EXECUTION.md §6 are the control plane's to check before it sets this).
    pub allow_mutations: bool,
    /// How much of what the two environments returned the report in the result carries:
    /// `full`, `differences` (what differed, with the differing values, and nothing else the
    /// APIs returned) or `outline` (where things differed, without any returned value). The
    /// engine's own reduction (`parity_engine::upload::disclose`) is applied in the run
    /// process, before the report leaves it: what the job did not ask for is never sent to
    /// the control plane. Required: a job that does not say is malformed.
    pub share: Disclosure,
    pub plan: Plan,
    /// Base64 sealed box holding [`SealedCredentials`], or absent when the run needs none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed_credentials: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Cancel {
    pub version: u32,
    pub job_id: String,
    pub executor_id: String,
    pub issued_at: u64,
    pub expires_at: u64,
}

/// The exact origin a probe is for. `scheme` is always `https`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProbeOrigin {
    pub scheme: String,
    pub host: String,
    pub port: u16,
}

/// A verification probe: one GET of the well-known challenge URL of one origin.
///
/// There is no credential, no header, no URL and no path in it, and `deny_unknown_fields`
/// keeps it that way: the executor builds the URL from the origin and the challenge id. The
/// probe carries the SHA-256 of the token, never the token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Probe {
    pub version: u32,
    pub probe_id: String,
    /// The organisation the probe is for. The result carries this value and no other.
    pub tenant_id: String,
    pub executor_id: String,
    /// Unix seconds.
    pub issued_at: u64,
    pub expires_at: u64,
    pub nonce: String,
    pub origin: ProbeOrigin,
    /// Exactly 32 lower-case hex digits: the last segment of the URL.
    pub challenge_id: String,
    /// Exactly 64 lower-case hex digits: SHA-256 of the token the body must equal.
    pub expected_body_sha256: String,
    /// Whole-request timeout. Capped at [`MAX_PROBE_TIMEOUT_MS`].
    pub timeout_ms: u64,
    /// Capped at [`MAX_PROBE_BODY_BYTES`].
    pub max_body_bytes: u64,
}

/// The plaintext inside the sealed box.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SealedCredentials {
    pub job_id: String,
    pub tenant_id: String,
    pub nonce: String,
    /// Name to value. A plan refers to a value as `${NAME}`.
    pub values: BTreeMap<String, String>,
}

impl Drop for SealedCredentials {
    fn drop(&mut self) {
        for value in self.values.values_mut() {
            value.zeroize();
        }
    }
}

/// A run's credentials in memory. Values are wiped when this is dropped.
#[derive(Default)]
pub struct Credentials(BTreeMap<String, Zeroizing<String>>);

impl Credentials {
    pub fn get(&self, name: &str) -> Option<&str> {
        self.0.get(name).map(|value| value.as_str())
    }

    pub fn values(&self) -> impl Iterator<Item = &str> {
        self.0.values().map(|value| value.as_str())
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn from_map(map: BTreeMap<String, String>) -> Self {
        Credentials(map.into_iter().map(|(name, value)| (name, Zeroizing::new(value))).collect())
    }

    /// Replaces every credential value in `text` with a marker.
    pub fn scrub(&self, text: &str) -> String {
        let mut out = text.to_string();
        for value in self.values().filter(|value| value.len() >= 4) {
            if out.contains(value) {
                out = out.replace(value, "[redacted]");
            }
        }
        out
    }

    /// JSON object of name to value, in a buffer that is wiped on drop.
    pub fn to_json(&self) -> Zeroizing<String> {
        let mut out = Zeroizing::new(String::from("{"));
        for (index, (name, value)) in self.0.iter().enumerate() {
            if index > 0 {
                out.push(',');
            }
            out.push_str(&serde_json::Value::String(name.clone()).to_string());
            out.push(':');
            let encoded = Zeroizing::new(serde_json::Value::String(value.as_str().to_string()).to_string());
            out.push_str(&encoded);
        }
        out.push('}');
        out
    }
}

impl std::fmt::Debug for Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Credentials({} values, not shown)", self.0.len())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobErrorCode {
    Malformed,
    TooLarge,
    UnknownKey,
    BadSignature,
    UnsupportedVersion,
    WrongExecutor,
    NotYetValid,
    Expired,
    LifetimeTooLong,
    IssuedBeforeStart,
    Replayed,
    Credentials,
}

/// Why a signed message was not accepted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JobError {
    pub code: JobErrorCode,
    pub message: String,
}

impl JobError {
    fn new(code: JobErrorCode, message: impl Into<String>) -> Self {
        JobError {
            code,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for JobError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

fn signing_input(context: &[u8], payload: &[u8]) -> Vec<u8> {
    let mut input = Vec::with_capacity(context.len() + payload.len());
    input.extend_from_slice(context);
    input.extend_from_slice(payload);
    input
}

/// Signs `payload` for `context`. The control plane does this for jobs and cancellations; the
/// executor does it for results and its own requests.
pub fn sign(context: &[u8], payload: &[u8], key: &SigningKey) -> Envelope {
    Envelope {
        key_id: key_id(key.verifying_key().as_bytes()),
        payload: b64(payload),
        signature: b64(&key.sign(&signing_input(context, payload)).to_bytes()),
    }
}

/// Verifies an envelope against a set of pinned keys and returns the signed bytes.
pub fn open(context: &[u8], envelope: &Envelope, keys: &[VerifyingKey]) -> Result<Vec<u8>, JobError> {
    if envelope.payload.len() > MAX_PAYLOAD_BYTES / 3 * 4 + 4 {
        return Err(JobError::new(
            JobErrorCode::TooLarge,
            "the payload is larger than this executor accepts",
        ));
    }
    let key = keys
        .iter()
        .find(|key| key_id(key.as_bytes()) == envelope.key_id)
        .ok_or_else(|| JobError::new(JobErrorCode::UnknownKey, "signed with a key this executor does not trust"))?;
    let payload = unb64(&envelope.payload).map_err(|_| JobError::new(JobErrorCode::Malformed, "the payload is not base64"))?;
    let signature = unb64(&envelope.signature)
        .ok()
        .and_then(|bytes| Signature::from_slice(&bytes).ok())
        .ok_or_else(|| JobError::new(JobErrorCode::BadSignature, "the signature is not well formed"))?;
    key.verify_strict(&signing_input(context, &payload), &signature)
        .map_err(|_| JobError::new(JobErrorCode::BadSignature, "the signature does not match"))?;
    Ok(payload)
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Verifies a job's signature and structure. Says nothing about time or replay; see
/// [`JobVerifier::admit`].
pub fn open_job(envelope: &Envelope, keys: &[VerifyingKey], executor_id: &str) -> Result<Job, JobError> {
    let payload = open(JOB_CONTEXT, envelope, keys)?;
    let job: Job =
        serde_json::from_slice(&payload).map_err(|e| JobError::new(JobErrorCode::Malformed, format!("the job is not well formed: {e}")))?;
    if job.version != JOB_VERSION {
        return Err(JobError::new(
            JobErrorCode::UnsupportedVersion,
            format!("job version {} is not supported", job.version),
        ));
    }
    if !valid_id(&job.job_id) || !valid_id(&job.tenant_id) {
        return Err(JobError::new(
            JobErrorCode::Malformed,
            "the job or tenant id is not a valid identifier",
        ));
    }
    if job.nonce.len() < 16 || job.nonce.len() > 128 {
        return Err(JobError::new(JobErrorCode::Malformed, "the nonce must be 16 to 128 characters"));
    }
    if job.executor_id != executor_id {
        return Err(JobError::new(
            JobErrorCode::WrongExecutor,
            "the job is addressed to a different executor",
        ));
    }
    Ok(job)
}

fn lower_hex(text: &str, length: usize) -> bool {
    text.len() == length && text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Verifies a probe's signature and structure. Says nothing about time or replay; see
/// [`JobVerifier::admit_probe`].
pub fn open_probe(envelope: &Envelope, keys: &[VerifyingKey], executor_id: &str) -> Result<Probe, JobError> {
    let payload = open(PROBE_CONTEXT, envelope, keys)?;
    let malformed = |why: &str| JobError::new(JobErrorCode::Malformed, format!("the probe is not well formed: {why}"));
    let probe: Probe = serde_json::from_slice(&payload).map_err(|e| malformed(&e.to_string()))?;
    if probe.version != PROBE_VERSION {
        return Err(JobError::new(
            JobErrorCode::UnsupportedVersion,
            format!("probe version {} is not supported", probe.version),
        ));
    }
    if !valid_id(&probe.probe_id) || !valid_id(&probe.tenant_id) {
        return Err(malformed("the probe or tenant id is not a valid identifier"));
    }
    if probe.nonce.len() < 16 || probe.nonce.len() > 128 {
        return Err(malformed("the nonce must be 16 to 128 characters"));
    }
    if probe.executor_id != executor_id {
        return Err(JobError::new(
            JobErrorCode::WrongExecutor,
            "the probe is addressed to a different executor",
        ));
    }
    // Plain http is never probed: anyone on the network path could answer for the host.
    if probe.origin.scheme != "https" {
        return Err(malformed("the origin is not https"));
    }
    if probe.origin.host.is_empty() || probe.origin.host.len() > 253 || probe.origin.port == 0 {
        return Err(malformed("the origin has no host or no port"));
    }
    // Hex digits only, so the last segment of the URL cannot carry a path, a query or a dot.
    if !lower_hex(&probe.challenge_id, 32) {
        return Err(malformed("the challenge id is not 32 lower-case hex digits"));
    }
    if !lower_hex(&probe.expected_body_sha256, 64) {
        return Err(malformed("the expected digest is not 64 lower-case hex digits"));
    }
    if probe.timeout_ms == 0 || probe.max_body_bytes == 0 {
        return Err(malformed("a limit is zero"));
    }
    Ok(probe)
}

#[derive(Default)]
struct Seen {
    job_ids: HashMap<String, u64>,
    nonces: HashMap<String, u64>,
}

/// Verifies jobs and cancellations and remembers which jobs were already accepted.
pub struct JobVerifier {
    keys: Vec<VerifyingKey>,
    executor_id: String,
    sealing_key: Option<crypto_box::SecretKey>,
    /// Jobs issued before this moment are refused: the memory of accepted jobs starts here.
    floor: u64,
    seen: Mutex<Seen>,
}

impl JobVerifier {
    /// `started_at` is when this executor process started, in Unix seconds.
    pub fn new(
        keys: Vec<VerifyingKey>,
        executor_id: impl Into<String>,
        sealing_key: Option<crypto_box::SecretKey>,
        started_at: u64,
    ) -> Self {
        JobVerifier {
            keys,
            executor_id: executor_id.into(),
            sealing_key,
            floor: started_at,
            seen: Mutex::new(Seen::default()),
        }
    }

    pub fn keys(&self) -> &[VerifyingKey] {
        &self.keys
    }

    pub fn executor_id(&self) -> &str {
        &self.executor_id
    }

    /// Accepts a job at most once. Every failure is a refusal before anything runs.
    pub fn admit(&self, envelope: &Envelope, now: u64) -> Result<Job, JobError> {
        let job = open_job(envelope, &self.keys, &self.executor_id)?;
        if job.expires_at <= job.issued_at || job.expires_at - job.issued_at > MAX_LIFETIME_S {
            return Err(JobError::new(
                JobErrorCode::LifetimeTooLong,
                format!("a job must expire within {MAX_LIFETIME_S} seconds of being issued"),
            ));
        }
        if job.issued_at > now + CLOCK_LEEWAY_S {
            return Err(JobError::new(JobErrorCode::NotYetValid, "the job is dated in the future"));
        }
        if job.expires_at <= now {
            return Err(JobError::new(JobErrorCode::Expired, "the job has expired"));
        }
        if job.issued_at < self.floor {
            return Err(JobError::new(
                JobErrorCode::IssuedBeforeStart,
                "the job was issued before this executor started; dispatch it again",
            ));
        }
        let mut seen = self.seen.lock().unwrap_or_else(|p| p.into_inner());
        seen.job_ids.retain(|_, expires| *expires > now);
        seen.nonces.retain(|_, expires| *expires > now);
        if seen.job_ids.contains_key(&job.job_id) || seen.nonces.contains_key(&job.nonce) {
            return Err(JobError::new(JobErrorCode::Replayed, "this job was already accepted"));
        }
        seen.job_ids.insert(job.job_id.clone(), job.expires_at);
        seen.nonces.insert(job.nonce.clone(), job.expires_at);
        Ok(job)
    }

    /// Accepts a probe at most once, by the same rules as [`JobVerifier::admit`]. Probe ids and
    /// nonces share the memory of jobs, so one can never stand in for the other.
    pub fn admit_probe(&self, envelope: &Envelope, now: u64) -> Result<Probe, JobError> {
        let probe = open_probe(envelope, &self.keys, &self.executor_id)?;
        if probe.expires_at <= probe.issued_at || probe.expires_at - probe.issued_at > MAX_PROBE_LIFETIME_S {
            return Err(JobError::new(
                JobErrorCode::LifetimeTooLong,
                format!("a probe must expire within {MAX_PROBE_LIFETIME_S} seconds of being issued"),
            ));
        }
        if probe.issued_at > now + CLOCK_LEEWAY_S {
            return Err(JobError::new(JobErrorCode::NotYetValid, "the probe is dated in the future"));
        }
        if probe.expires_at <= now {
            return Err(JobError::new(JobErrorCode::Expired, "the probe has expired"));
        }
        if probe.issued_at < self.floor {
            return Err(JobError::new(
                JobErrorCode::IssuedBeforeStart,
                "the probe was issued before this executor started; dispatch it again",
            ));
        }
        let mut seen = self.seen.lock().unwrap_or_else(|p| p.into_inner());
        seen.job_ids.retain(|_, expires| *expires > now);
        seen.nonces.retain(|_, expires| *expires > now);
        if seen.job_ids.contains_key(&probe.probe_id) || seen.nonces.contains_key(&probe.nonce) {
            return Err(JobError::new(JobErrorCode::Replayed, "this probe was already accepted"));
        }
        seen.job_ids.insert(probe.probe_id.clone(), probe.expires_at);
        seen.nonces.insert(probe.nonce.clone(), probe.expires_at);
        Ok(probe)
    }

    /// Verifies a cancellation and returns the job it names.
    pub fn cancellation(&self, envelope: &Envelope, now: u64) -> Result<String, JobError> {
        let payload = open(CANCEL_CONTEXT, envelope, &self.keys)?;
        let cancel: Cancel = serde_json::from_slice(&payload)
            .map_err(|e| JobError::new(JobErrorCode::Malformed, format!("the cancellation is not well formed: {e}")))?;
        if cancel.version != JOB_VERSION {
            return Err(JobError::new(JobErrorCode::UnsupportedVersion, "unsupported cancellation version"));
        }
        if cancel.executor_id != self.executor_id {
            return Err(JobError::new(
                JobErrorCode::WrongExecutor,
                "the cancellation is addressed to a different executor",
            ));
        }
        if cancel.issued_at > now + CLOCK_LEEWAY_S {
            return Err(JobError::new(JobErrorCode::NotYetValid, "the cancellation is dated in the future"));
        }
        if cancel.expires_at <= now {
            return Err(JobError::new(JobErrorCode::Expired, "the cancellation has expired"));
        }
        Ok(cancel.job_id)
    }

    /// Opens the job's sealed credentials and checks they belong to this job.
    pub fn unseal(&self, job: &Job) -> Result<Credentials, JobError> {
        let Some(sealed) = &job.sealed_credentials else {
            return Ok(Credentials::default());
        };
        let refuse = |why: &str| JobError::new(JobErrorCode::Credentials, format!("the job's credentials could not be used: {why}"));
        let key = self
            .sealing_key
            .as_ref()
            .ok_or_else(|| refuse("this executor has no sealing key"))?;
        let ciphertext = unb64(sealed).map_err(|_| refuse("not base64"))?;
        let plaintext = Zeroizing::new(key.unseal(&ciphertext).map_err(|_| refuse("not sealed to this executor"))?);
        let mut opened: SealedCredentials = serde_json::from_slice(&plaintext).map_err(|_| refuse("not well formed"))?;
        if opened.job_id != job.job_id || opened.tenant_id != job.tenant_id || opened.nonce != job.nonce {
            return Err(refuse("sealed for a different job"));
        }
        if opened
            .values
            .keys()
            .any(|name| name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))
        {
            return Err(refuse("a credential name is not a valid identifier"));
        }
        Ok(Credentials::from_map(std::mem::take(&mut opened.values)))
    }
}

/// Seals credentials to an executor. This is the control plane's half; it lives here so the
/// local stand-in and the tests use the same format the executor opens.
pub fn seal_credentials(executor_key: &crypto_box::PublicKey, credentials: &SealedCredentials) -> Result<String, String> {
    let plaintext = Zeroizing::new(serde_json::to_vec(credentials).map_err(|e| e.to_string())?);
    let sealed = executor_key
        .seal(&mut crypto_box::aead::OsRng, &plaintext)
        .map_err(|_| "sealing failed".to_string())?;
    Ok(b64(&sealed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys;

    const NOW: u64 = 1_800_000_000;
    const EXECUTOR: &str = "exec-test-1";

    struct Fixture {
        control: SigningKey,
        sealing: crypto_box::SecretKey,
        verifier: JobVerifier,
    }

    fn fixture() -> Fixture {
        let control = SigningKey::from_bytes(&keys::random_bytes().unwrap());
        let sealing = crypto_box::SecretKey::from(*keys::random_bytes().unwrap());
        let verifier = JobVerifier::new(vec![control.verifying_key()], EXECUTOR, Some(sealing.clone()), NOW - 10);
        Fixture {
            control,
            sealing,
            verifier,
        }
    }

    fn job(id: &str) -> Job {
        Job {
            version: JOB_VERSION,
            job_id: id.to_string(),
            tenant_id: "ws_acme".to_string(),
            executor_id: EXECUTOR.to_string(),
            issued_at: NOW,
            expires_at: NOW + 300,
            nonce: format!("nonce-for-{id}-0123456789"),
            destinations: vec![Destination {
                scheme: "https".to_string(),
                host: "api.acme-shop.com".to_string(),
                port: 443,
                verified_until: NOW + 86_400,
                method: Some("dns".to_string()),
            }],
            limits: Limits::default_caps(),
            allow_mutations: false,
            share: Disclosure::Differences,
            plan: Plan {
                config: "version: 1\n".to_string(),
                files: BTreeMap::new(),
            },
            sealed_credentials: None,
        }
    }

    fn signed(job: &Job, key: &SigningKey) -> Envelope {
        sign(JOB_CONTEXT, &serde_json::to_vec(job).unwrap(), key)
    }

    fn code(result: Result<Job, JobError>) -> JobErrorCode {
        result.unwrap_err().code
    }

    #[test]
    fn a_job_must_say_how_much_of_the_responses_its_report_carries() {
        let Fixture { control, verifier, .. } = fixture();
        // Each level, as the control plane writes it.
        for (index, (text, level)) in [
            ("full", Disclosure::Full),
            ("differences", Disclosure::Differences),
            ("outline", Disclosure::Outline),
        ]
        .into_iter()
        .enumerate()
        {
            let mut value = serde_json::to_value(job(&format!("job_share_{index}"))).unwrap();
            value["nonce"] = serde_json::json!(format!("nonce-share-{index}-0123456789"));
            value["share"] = serde_json::json!(text);
            let envelope = sign(JOB_CONTEXT, &serde_json::to_vec(&value).unwrap(), &control);
            assert_eq!(verifier.admit(&envelope, NOW).unwrap().share, level, "{text}");
        }
        // A job that does not say, or says something else, is malformed: there is no default
        // that could send more than was asked for.
        let mut silent = serde_json::to_value(job("job_share_silent")).unwrap();
        silent.as_object_mut().unwrap().remove("share");
        let envelope = sign(JOB_CONTEXT, &serde_json::to_vec(&silent).unwrap(), &control);
        assert_eq!(code(verifier.admit(&envelope, NOW)), JobErrorCode::Malformed);
        for other in ["everything", "Full", "", "none"] {
            let mut value = serde_json::to_value(job("job_share_other")).unwrap();
            value["share"] = serde_json::json!(other);
            let envelope = sign(JOB_CONTEXT, &serde_json::to_vec(&value).unwrap(), &control);
            assert_eq!(code(verifier.admit(&envelope, NOW)), JobErrorCode::Malformed, "{other:?}");
        }
        // On the wire it sits after `allow_mutations`, in words.
        let text = serde_json::to_string(&job("job_share_wire")).unwrap();
        assert!(
            text.contains("\"allow_mutations\":false,\"share\":\"differences\",\"plan\":"),
            "{text}"
        );
    }

    #[test]
    fn a_correctly_signed_job_is_accepted_once() {
        let f = fixture();
        let envelope = signed(&job("job_1"), &f.control);
        assert_eq!(f.verifier.admit(&envelope, NOW).unwrap().tenant_id, "ws_acme");
        assert_eq!(code(f.verifier.admit(&envelope, NOW + 1)), JobErrorCode::Replayed);
    }

    #[test]
    fn a_job_signed_by_another_key_is_refused() {
        let f = fixture();
        let other = SigningKey::from_bytes(&keys::random_bytes().unwrap());
        assert_eq!(
            code(f.verifier.admit(&signed(&job("job_1"), &other), NOW)),
            JobErrorCode::UnknownKey
        );
        // The attacker claims the trusted key's id but signs with their own key.
        let mut forged = signed(&job("job_1"), &other);
        forged.key_id = key_id(f.control.verifying_key().as_bytes());
        assert_eq!(code(f.verifier.admit(&forged, NOW)), JobErrorCode::BadSignature);
    }

    #[test]
    fn any_change_to_a_signed_job_is_refused() {
        let f = fixture();
        let original = signed(&job("job_1"), &f.control);
        // Swap the payload for one naming another tenant and another host, keeping the signature.
        let mut altered = job("job_1");
        altered.tenant_id = "ws_other".to_string();
        altered.destinations[0].host = "internal.acme-shop.com".to_string();
        let mut tampered = original.clone();
        tampered.payload = b64(&serde_json::to_vec(&altered).unwrap());
        assert_eq!(code(f.verifier.admit(&tampered, NOW)), JobErrorCode::BadSignature);
        // One flipped bit in the signature.
        let mut bytes = unb64(&original.signature).unwrap();
        bytes[5] ^= 1;
        let mut flipped = original.clone();
        flipped.signature = b64(&bytes);
        assert_eq!(code(f.verifier.admit(&flipped, NOW)), JobErrorCode::BadSignature);
        let mut empty = original.clone();
        empty.signature = String::new();
        assert_eq!(code(f.verifier.admit(&empty, NOW)), JobErrorCode::BadSignature);
        // And the untouched original is still good: the refusals above did not consume it.
        assert!(f.verifier.admit(&original, NOW).is_ok());
    }

    #[test]
    fn a_signed_cancellation_is_not_a_job_and_a_job_is_not_a_cancellation() {
        let f = fixture();
        let payload = serde_json::to_vec(&job("job_1")).unwrap();
        let as_cancel = sign(CANCEL_CONTEXT, &payload, &f.control);
        assert_eq!(code(f.verifier.admit(&as_cancel, NOW)), JobErrorCode::BadSignature);
        let as_job = sign(JOB_CONTEXT, &payload, &f.control);
        assert_eq!(f.verifier.cancellation(&as_job, NOW).unwrap_err().code, JobErrorCode::BadSignature);
    }

    #[test]
    fn expired_future_and_overlong_jobs_are_refused() {
        let f = fixture();
        let mut expired = job("job_1");
        expired.issued_at = NOW - 5;
        expired.expires_at = NOW;
        assert_eq!(code(f.verifier.admit(&signed(&expired, &f.control), NOW)), JobErrorCode::Expired);

        let mut future = job("job_2");
        future.issued_at = NOW + CLOCK_LEEWAY_S + 1;
        future.expires_at = future.issued_at + 60;
        assert_eq!(code(f.verifier.admit(&signed(&future, &f.control), NOW)), JobErrorCode::NotYetValid);

        let mut long = job("job_3");
        long.expires_at = long.issued_at + MAX_LIFETIME_S + 1;
        assert_eq!(
            code(f.verifier.admit(&signed(&long, &f.control), NOW)),
            JobErrorCode::LifetimeTooLong
        );

        let mut backwards = job("job_4");
        backwards.expires_at = backwards.issued_at;
        assert_eq!(
            code(f.verifier.admit(&signed(&backwards, &f.control), NOW)),
            JobErrorCode::LifetimeTooLong
        );
    }

    #[test]
    fn a_job_from_before_a_restart_is_refused() {
        let f = fixture();
        let envelope = signed(&job("job_1"), &f.control);
        assert!(f.verifier.admit(&envelope, NOW).is_ok());
        // The executor restarts and forgets what it accepted. The same envelope, still inside
        // its validity window, must not run a second time.
        let restarted = JobVerifier::new(vec![f.control.verifying_key()], EXECUTOR, Some(f.sealing.clone()), NOW + 5);
        assert_eq!(code(restarted.admit(&envelope, NOW + 6)), JobErrorCode::IssuedBeforeStart);
    }

    #[test]
    fn the_same_nonce_under_a_new_job_id_is_a_replay() {
        let f = fixture();
        let first = job("job_1");
        let mut second = job("job_2");
        second.nonce = first.nonce.clone();
        assert!(f.verifier.admit(&signed(&first, &f.control), NOW).is_ok());
        assert_eq!(code(f.verifier.admit(&signed(&second, &f.control), NOW)), JobErrorCode::Replayed);
    }

    #[test]
    fn a_job_for_another_executor_or_version_is_refused() {
        let f = fixture();
        let mut elsewhere = job("job_1");
        elsewhere.executor_id = "exec-other".to_string();
        assert_eq!(
            code(f.verifier.admit(&signed(&elsewhere, &f.control), NOW)),
            JobErrorCode::WrongExecutor
        );
        let mut newer = job("job_2");
        newer.version = 2;
        assert_eq!(
            code(f.verifier.admit(&signed(&newer, &f.control), NOW)),
            JobErrorCode::UnsupportedVersion
        );
    }

    #[test]
    fn malformed_jobs_are_refused() {
        let f = fixture();
        let garbage = sign(JOB_CONTEXT, b"{\"version\":1}", &f.control);
        assert_eq!(code(f.verifier.admit(&garbage, NOW)), JobErrorCode::Malformed);
        let mut bad_id = job("job_1");
        bad_id.tenant_id = "../ws_other".to_string();
        assert_eq!(code(f.verifier.admit(&signed(&bad_id, &f.control), NOW)), JobErrorCode::Malformed);
        let mut unknown_field = serde_json::to_value(job("job_3")).unwrap();
        unknown_field["shell"] = serde_json::json!("rm -rf /");
        let envelope = sign(JOB_CONTEXT, &serde_json::to_vec(&unknown_field).unwrap(), &f.control);
        assert_eq!(code(f.verifier.admit(&envelope, NOW)), JobErrorCode::Malformed);
    }

    fn sealed(f: &Fixture, job: &Job, values: &[(&str, &str)]) -> String {
        seal_credentials(
            &f.sealing.public_key(),
            &SealedCredentials {
                job_id: job.job_id.clone(),
                tenant_id: job.tenant_id.clone(),
                nonce: job.nonce.clone(),
                values: values.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(),
            },
        )
        .unwrap()
    }

    #[test]
    fn credentials_are_ciphertext_in_the_job_and_open_only_for_their_job() {
        let f = fixture();
        let mut first = job("job_1");
        first.sealed_credentials = Some(sealed(&f, &first, &[("BASELINE_TOKEN", "tok_live_SECRET_abc123")]));
        let wire = serde_json::to_string(&signed(&first, &f.control)).unwrap();
        assert!(!wire.contains("tok_live_SECRET_abc123"));
        let payload = String::from_utf8(unb64(&signed(&first, &f.control).payload).unwrap()).unwrap();
        assert!(!payload.contains("tok_live_SECRET_abc123"));

        let opened = f.verifier.unseal(&first).unwrap();
        assert_eq!(opened.get("BASELINE_TOKEN"), Some("tok_live_SECRET_abc123"));
        assert!(!format!("{opened:?}").contains("SECRET"));

        // The same sealed box attached to another tenant's job is refused.
        let mut second = job("job_2");
        second.tenant_id = "ws_other".to_string();
        second.sealed_credentials = first.sealed_credentials.clone();
        assert_eq!(f.verifier.unseal(&second).unwrap_err().code, JobErrorCode::Credentials);
    }

    #[test]
    fn credentials_sealed_to_another_executor_do_not_open() {
        let f = fixture();
        let other = crypto_box::SecretKey::from(*keys::random_bytes().unwrap());
        let mut j = job("job_1");
        j.sealed_credentials = Some(
            seal_credentials(
                &other.public_key(),
                &SealedCredentials {
                    job_id: j.job_id.clone(),
                    tenant_id: j.tenant_id.clone(),
                    nonce: j.nonce.clone(),
                    values: BTreeMap::new(),
                },
            )
            .unwrap(),
        );
        assert_eq!(f.verifier.unseal(&j).unwrap_err().code, JobErrorCode::Credentials);
        j.sealed_credentials = Some("AAAA".to_string());
        assert_eq!(f.verifier.unseal(&j).unwrap_err().code, JobErrorCode::Credentials);
    }

    #[test]
    fn cancellations_are_verified() {
        let f = fixture();
        let cancel = Cancel {
            version: JOB_VERSION,
            job_id: "job_1".to_string(),
            executor_id: EXECUTOR.to_string(),
            issued_at: NOW,
            expires_at: NOW + 60,
        };
        let envelope = sign(CANCEL_CONTEXT, &serde_json::to_vec(&cancel).unwrap(), &f.control);
        assert_eq!(f.verifier.cancellation(&envelope, NOW).unwrap(), "job_1");
        assert_eq!(
            f.verifier.cancellation(&envelope, NOW + 60).unwrap_err().code,
            JobErrorCode::Expired
        );
        let other = SigningKey::from_bytes(&keys::random_bytes().unwrap());
        let forged = sign(CANCEL_CONTEXT, &serde_json::to_vec(&cancel).unwrap(), &other);
        assert_eq!(f.verifier.cancellation(&forged, NOW).unwrap_err().code, JobErrorCode::UnknownKey);
    }

    fn probe(id: &str) -> Probe {
        Probe {
            version: PROBE_VERSION,
            probe_id: id.to_string(),
            tenant_id: "ws_acme".to_string(),
            executor_id: EXECUTOR.to_string(),
            issued_at: NOW,
            expires_at: NOW + 60,
            nonce: format!("nonce-for-{id}-0123456789"),
            origin: ProbeOrigin {
                scheme: "https".to_string(),
                host: "api.acme-shop.com".to_string(),
                port: 443,
            },
            challenge_id: "0123456789abcdef0123456789abcdef".to_string(),
            expected_body_sha256: "ab".repeat(32),
            timeout_ms: 5_000,
            max_body_bytes: 1_024,
        }
    }

    fn signed_probe(probe: &Probe, key: &SigningKey) -> Envelope {
        sign(PROBE_CONTEXT, &serde_json::to_vec(probe).unwrap(), key)
    }

    fn probe_code(result: Result<Probe, JobError>) -> JobErrorCode {
        result.unwrap_err().code
    }

    #[test]
    fn a_probe_is_not_a_job() {
        let f = fixture();
        // The same bytes are accepted only as what they were signed as.
        let probe_bytes = serde_json::to_vec(&probe("prb_1")).unwrap();
        let job_bytes = serde_json::to_vec(&job("job_1")).unwrap();
        for context in [JOB_CONTEXT, CANCEL_CONTEXT, RESULT_CONTEXT, REQUEST_CONTEXT, PROBE_RESULT_CONTEXT] {
            let envelope = sign(context, &probe_bytes, &f.control);
            assert_eq!(probe_code(f.verifier.admit_probe(&envelope, NOW)), JobErrorCode::BadSignature);
        }
        let as_probe = sign(PROBE_CONTEXT, &probe_bytes, &f.control);
        assert_eq!(code(f.verifier.admit(&as_probe, NOW)), JobErrorCode::BadSignature);
        assert_eq!(
            f.verifier.cancellation(&as_probe, NOW).unwrap_err().code,
            JobErrorCode::BadSignature
        );
        // A job's bytes signed as a probe verify, and are then not a probe.
        let job_as_probe = sign(PROBE_CONTEXT, &job_bytes, &f.control);
        assert_eq!(probe_code(f.verifier.admit_probe(&job_as_probe, NOW)), JobErrorCode::Malformed);
        // None of the refusals consumed it.
        assert_eq!(f.verifier.admit_probe(&as_probe, NOW).unwrap().tenant_id, "ws_acme");
    }

    #[test]
    fn a_probe_has_no_field_for_a_credential_a_header_or_a_path() {
        let f = fixture();
        for (index, (field, value)) in [
            ("sealed_credentials", serde_json::json!("AAAA")),
            ("credentials", serde_json::json!({"TOKEN": "x"})),
            ("headers", serde_json::json!({"authorization": "Bearer x"})),
            ("path", serde_json::json!("/admin")),
            ("url", serde_json::json!("https://internal.acme-shop.com/")),
            ("method", serde_json::json!("POST")),
        ]
        .into_iter()
        .enumerate()
        {
            let mut value_with = serde_json::to_value(probe(&format!("prb_{index}"))).unwrap();
            value_with[field] = value;
            let envelope = sign(PROBE_CONTEXT, &serde_json::to_vec(&value_with).unwrap(), &f.control);
            assert_eq!(
                probe_code(f.verifier.admit_probe(&envelope, NOW)),
                JobErrorCode::Malformed,
                "{field}"
            );
        }
        // Nor can the origin carry one.
        let mut with_path = serde_json::to_value(probe("prb_origin")).unwrap();
        with_path["origin"]["path"] = serde_json::json!("/admin");
        let envelope = sign(PROBE_CONTEXT, &serde_json::to_vec(&with_path).unwrap(), &f.control);
        assert_eq!(probe_code(f.verifier.admit_probe(&envelope, NOW)), JobErrorCode::Malformed);
    }

    #[test]
    fn a_probe_must_be_https_with_a_hex_challenge_and_digest() {
        let f = fixture();
        type Change = Box<dyn Fn(&mut Probe)>;
        let cases: Vec<Change> = vec![
            Box::new(|p| p.origin.scheme = "http".to_string()),
            Box::new(|p| p.origin.scheme = "HTTPS".to_string()),
            Box::new(|p| p.origin.host = String::new()),
            Box::new(|p| p.origin.port = 0),
            Box::new(|p| p.challenge_id = "../../../../etc/passwd/0123456789ab".to_string()),
            Box::new(|p| p.challenge_id = "0123456789abcdef0123456789abcde?".to_string()),
            Box::new(|p| p.challenge_id = "0123456789ABCDEF0123456789ABCDEF".to_string()),
            Box::new(|p| p.challenge_id = "0123456789abcdef".to_string()),
            Box::new(|p| p.expected_body_sha256 = "zz".repeat(32)),
            Box::new(|p| p.expected_body_sha256 = "ab".repeat(31)),
            Box::new(|p| p.timeout_ms = 0),
            Box::new(|p| p.max_body_bytes = 0),
            Box::new(|p| p.tenant_id = "../ws_other".to_string()),
            Box::new(|p| p.probe_id = String::new()),
            Box::new(|p| p.nonce = "short".to_string()),
        ];
        for (index, change) in cases.iter().enumerate() {
            let mut p = probe(&format!("prb_{index}"));
            change(&mut p);
            assert_eq!(
                probe_code(f.verifier.admit_probe(&signed_probe(&p, &f.control), NOW)),
                JobErrorCode::Malformed,
                "case {index}"
            );
        }
    }

    #[test]
    fn forged_expired_future_replayed_and_misaddressed_probes_are_refused() {
        let f = fixture();
        let other = SigningKey::from_bytes(&keys::random_bytes().unwrap());
        assert_eq!(
            probe_code(f.verifier.admit_probe(&signed_probe(&probe("prb_1"), &other), NOW)),
            JobErrorCode::UnknownKey
        );
        let mut forged = signed_probe(&probe("prb_1"), &other);
        forged.key_id = key_id(f.control.verifying_key().as_bytes());
        assert_eq!(probe_code(f.verifier.admit_probe(&forged, NOW)), JobErrorCode::BadSignature);
        // Another origin under the original signature.
        let mut altered = probe("prb_1");
        altered.origin.host = "internal.acme-shop.com".to_string();
        let mut tampered = signed_probe(&probe("prb_1"), &f.control);
        tampered.payload = b64(&serde_json::to_vec(&altered).unwrap());
        assert_eq!(probe_code(f.verifier.admit_probe(&tampered, NOW)), JobErrorCode::BadSignature);

        let mut expired = probe("prb_2");
        expired.issued_at = NOW - 5;
        expired.expires_at = NOW;
        assert_eq!(
            probe_code(f.verifier.admit_probe(&signed_probe(&expired, &f.control), NOW)),
            JobErrorCode::Expired
        );
        let mut future = probe("prb_3");
        future.issued_at = NOW + CLOCK_LEEWAY_S + 1;
        future.expires_at = future.issued_at + 60;
        assert_eq!(
            probe_code(f.verifier.admit_probe(&signed_probe(&future, &f.control), NOW)),
            JobErrorCode::NotYetValid
        );
        let mut long = probe("prb_4");
        long.expires_at = long.issued_at + MAX_PROBE_LIFETIME_S + 1;
        assert_eq!(
            probe_code(f.verifier.admit_probe(&signed_probe(&long, &f.control), NOW)),
            JobErrorCode::LifetimeTooLong
        );
        let mut elsewhere = probe("prb_5");
        elsewhere.executor_id = "exec-other".to_string();
        assert_eq!(
            probe_code(f.verifier.admit_probe(&signed_probe(&elsewhere, &f.control), NOW)),
            JobErrorCode::WrongExecutor
        );
        let mut newer = probe("prb_6");
        newer.version = 2;
        assert_eq!(
            probe_code(f.verifier.admit_probe(&signed_probe(&newer, &f.control), NOW)),
            JobErrorCode::UnsupportedVersion
        );

        // Accepted once; the same envelope, the same id and the same nonce are replays.
        let first = probe("prb_7");
        let envelope = signed_probe(&first, &f.control);
        assert!(f.verifier.admit_probe(&envelope, NOW).is_ok());
        assert_eq!(probe_code(f.verifier.admit_probe(&envelope, NOW + 1)), JobErrorCode::Replayed);
        let mut same_nonce = probe("prb_8");
        same_nonce.nonce = first.nonce.clone();
        assert_eq!(
            probe_code(f.verifier.admit_probe(&signed_probe(&same_nonce, &f.control), NOW)),
            JobErrorCode::Replayed
        );
        // After a restart the envelope is still inside its validity window, and is refused.
        let restarted = JobVerifier::new(vec![f.control.verifying_key()], EXECUTOR, None, NOW + 5);
        assert_eq!(
            probe_code(restarted.admit_probe(&envelope, NOW + 6)),
            JobErrorCode::IssuedBeforeStart
        );
    }

    #[test]
    fn probes_and_jobs_share_one_replay_memory() {
        let f = fixture();
        // A probe that takes a job's id or nonce is a replay, and the reverse.
        let first = job("shared_id_1");
        assert!(f.verifier.admit(&signed(&first, &f.control), NOW).is_ok());
        assert_eq!(
            probe_code(f.verifier.admit_probe(&signed_probe(&probe("shared_id_1"), &f.control), NOW)),
            JobErrorCode::Replayed
        );
        let mut same_nonce = probe("prb_other");
        same_nonce.nonce = first.nonce.clone();
        assert_eq!(
            probe_code(f.verifier.admit_probe(&signed_probe(&same_nonce, &f.control), NOW)),
            JobErrorCode::Replayed
        );
        assert!(f
            .verifier
            .admit_probe(&signed_probe(&probe("shared_id_2"), &f.control), NOW)
            .is_ok());
        assert_eq!(
            code(f.verifier.admit(&signed(&job("shared_id_2"), &f.control), NOW)),
            JobErrorCode::Replayed
        );
    }

    #[test]
    fn scrub_removes_credential_values() {
        let credentials = Credentials::from_map([("T".to_string(), "tok_live_SECRET".to_string())].into_iter().collect());
        assert_eq!(
            credentials.scrub("failed with tok_live_SECRET in it"),
            "failed with [redacted] in it"
        );
    }
}
