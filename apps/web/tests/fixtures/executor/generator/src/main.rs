//! Writes test vectors for the control plane (apps/web) from the executor crate as it is.
//!
//! Everything signed here is signed by `parity_executor::job::sign`, sealed by
//! `parity_executor::job::seal_credentials` and serialised by the crate's own serde
//! definitions, so a TypeScript implementation that reproduces these bytes speaks the
//! executor's wire format. Keys are fixed test seeds and protect nothing.
//!
//!   generate            print the vectors as JSON
//!   check <file.json>   verify artefacts made by the TypeScript side with the executor's own
//!                       verifier: a signed job (admitted), its sealed credentials (opened),
//!                       a signed cancellation, and (when given) a signed verification probe
use ed25519_dalek::SigningKey;
use parity_executor::child::CredentialCheckNote;
use parity_executor::control::{
    request_signing_payload, PollRequest, ProgressReport, ResultMessage, POLL_PATH, PROBE_CAPABILITY, PROBE_RESULT_PATH, PROGRESS_PATH, RESULT_PATH,
};
use parity_executor::destination::Destination;
use parity_executor::job::{
    open, seal_credentials, sign, Cancel, Envelope, Job, JobVerifier, Plan, Probe, ProbeOrigin, SealedCredentials, CANCEL_CONTEXT, JOB_CONTEXT,
    JOB_VERSION, PROBE_CONTEXT, PROBE_RESULT_CONTEXT, PROBE_VERSION, REQUEST_CONTEXT, RESULT_CONTEXT,
};
use parity_executor::keys::{b64, key_id, unb64};
use parity_executor::limits::{LimitKind, Limits};
use parity_executor::probe::ProbeFailure;
use parity_executor::supervisor::{Fault, ProbeResult, Rejection, RunResult, RunStatus, Usage, PROBE_RESULT_KIND, RESULT_VERSION};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

const DISPATCH_SEED: [u8; 32] = [1; 32];
const EXECUTOR_SEED: [u8; 32] = [2; 32];
const SEALING_SECRET: [u8; 32] = [3; 32];
const EXECUTOR: &str = "exec-vectors-1";
const NOW: u64 = 1_800_000_000;

fn envelope(e: &Envelope) -> Value {
    json!({ "key_id": e.key_id, "payload": e.payload, "signature": e.signature })
}

fn job() -> Job {
    let mut files = BTreeMap::new();
    files.insert("workflows/orders.yaml".to_string(), "name: orders\n".to_string());
    files.insert("requests.yaml".to_string(), "- {name: \"caf\u{e9} \u{2603}\", path: /orders}\n".to_string());
    Job {
        version: JOB_VERSION,
        job_id: "mrun_0123456789abcdef".to_string(),
        tenant_id: "org_vectors".to_string(),
        executor_id: EXECUTOR.to_string(),
        issued_at: NOW,
        expires_at: NOW + 60,
        nonce: "00112233445566778899aabbccddeeff".to_string(),
        destinations: vec![
            Destination {
                scheme: "https".to_string(),
                host: "api.acme-shop.com".to_string(),
                port: 443,
                verified_until: NOW + 86_400,
                method: Some("dns".to_string()),
            },
            Destination {
                scheme: "https".to_string(),
                host: "staging.acme-shop.com".to_string(),
                port: 8443,
                verified_until: NOW + 3_600,
                method: Some("http".to_string()),
            },
        ],
        limits: Limits {
            max_duration_ms: 900_000,
            max_requests: 10_000,
            max_response_bytes: 1_048_576,
            max_total_response_bytes: 536_870_912,
            max_scenarios: 1_000,
            concurrency: 8,
            requests_per_second: 20,
            request_timeout_ms: 30_000,
        },
        allow_mutations: false,
        share: parity_executor::job::Disclosure::Differences,
        plan: Plan {
            config: "version: 1\n# \"quoted\" \\ back\tslash <html> \u{1f600}\n".to_string(),
            files,
        },
        sealed_credentials: None,
    }
}

fn generate() {
    let dispatch = SigningKey::from_bytes(&DISPATCH_SEED);
    let executor = SigningKey::from_bytes(&EXECUTOR_SEED);
    let sealing = crypto_box::SecretKey::from(SEALING_SECRET);

    // A job without credentials: every byte is deterministic, so TypeScript must reproduce
    // the payload and the signature exactly.
    let plain_job = job();
    let plain_payload = serde_json::to_vec(&plain_job).unwrap();
    let plain_envelope = sign(JOB_CONTEXT, &plain_payload, &dispatch);

    // The same job with credentials sealed by the crate (a random ephemeral key: TypeScript
    // must open it, not reproduce it).
    let credentials = SealedCredentials {
        job_id: plain_job.job_id.clone(),
        tenant_id: plain_job.tenant_id.clone(),
        nonce: plain_job.nonce.clone(),
        values: [
            ("BASELINE_TOKEN".to_string(), "tok_vector_SECRET_base".to_string()),
            ("CANDIDATE_TOKEN".to_string(), "tok_vector_SECRET_cand \u{e9}".to_string()),
        ]
        .into_iter()
        .collect(),
    };
    let sealed_plaintext = String::from_utf8(serde_json::to_vec(&credentials).unwrap()).unwrap();
    let sealed = seal_credentials(&sealing.public_key(), &credentials).unwrap();
    let mut sealed_job = job();
    sealed_job.sealed_credentials = Some(sealed.clone());
    let sealed_payload = serde_json::to_vec(&sealed_job).unwrap();
    let sealed_envelope = sign(JOB_CONTEXT, &sealed_payload, &dispatch);

    let cancel = Cancel {
        version: JOB_VERSION,
        job_id: plain_job.job_id.clone(),
        executor_id: EXECUTOR.to_string(),
        issued_at: NOW + 5,
        expires_at: NOW + 65,
    };
    let cancel_payload = serde_json::to_vec(&cancel).unwrap();
    let cancel_envelope = sign(CANCEL_CONTEXT, &cancel_payload, &dispatch);

    // Executor requests, signed exactly as `ControlClient::post` signs them.
    let poll = PollRequest {
        executor_id: EXECUTOR.to_string(),
        sent_at: NOW + 1,
        nonce: "0a1b2c3d4e5f60718293a4b5".to_string(),
        free_slots: 2,
        active: vec!["mrun_0123456789abcdef".to_string()],
        wait_s: 25,
        version: "0.1.0".to_string(),
        capabilities: vec![PROBE_CAPABILITY.to_string()],
    };
    let poll_body = serde_json::to_vec(&poll).unwrap();
    let poll_signature = sign(REQUEST_CONTEXT, &request_signing_payload("POST", POLL_PATH, &poll_body), &executor);
    let progress = ProgressReport {
        executor_id: EXECUTOR.to_string(),
        sent_at: NOW + 2,
        nonce: "bbbbbbbbbbbbbbbbbbbbbbbb".to_string(),
        job_id: plain_job.job_id.clone(),
        tenant_id: plain_job.tenant_id.clone(),
        completed: 3,
        total: 20,
    };
    let progress_body = serde_json::to_vec(&progress).unwrap();
    let progress_signature = sign(REQUEST_CONTEXT, &request_signing_payload("POST", PROGRESS_PATH, &progress_body), &executor);

    let result = RunResult {
        version: RESULT_VERSION,
        job_id: plain_job.job_id.clone(),
        tenant_id: plain_job.tenant_id.clone(),
        executor_id: EXECUTOR.to_string(),
        nonce: plain_job.nonce.clone(),
        status: RunStatus::LimitExceeded,
        detail: Some(LimitKind::Duration.describe(&plain_job.limits)),
        limit: Some(LimitKind::Duration),
        refusal: None,
        fault: Fault::None,
        billable: true,
        usage: Usage {
            runner_ms: 41_250,
            queued_ms: 1_200,
            requests: 40,
            response_bytes: 8_192,
            refused_requests: 0,
        },
        limits: Some(plain_job.limits),
        refused_requests: Vec::new(),
        // The one thing a run process adds about the engine's credential check: that the plan
        // gave it nothing to ask. The control plane reads this word (executor.ts).
        credential_check: Some(CredentialCheckNote::NothingToAsk),
        report: Some(json!({ "schema": "parity.report/v1" })),
    };
    let result_payload = serde_json::to_vec(&ResultMessage::Result(Box::new(result))).unwrap();
    let result_envelope = sign(RESULT_CONTEXT, &result_payload, &executor);
    let result_body = serde_json::to_vec(&result_envelope).unwrap();
    let result_signature = sign(REQUEST_CONTEXT, &request_signing_payload("POST", RESULT_PATH, &result_body), &executor);

    let rejection = Rejection {
        version: RESULT_VERSION,
        executor_id: EXECUTOR.to_string(),
        code: parity_executor::job::JobErrorCode::IssuedBeforeStart,
        message: "the job was issued before this executor started; dispatch it again".to_string(),
        payload_sha256: hex::encode(Sha256::digest(plain_envelope.payload.as_bytes())),
    };
    let rejection_payload = serde_json::to_vec(&ResultMessage::Rejection(rejection)).unwrap();
    let rejection_envelope = sign(RESULT_CONTEXT, &rejection_payload, &executor);

    // A verification probe, and the two results it can have: a match and a failure with no address.
    let probe = Probe {
        version: PROBE_VERSION,
        probe_id: "prb_0123456789abcdef01234567".to_string(),
        tenant_id: "org_vectors".to_string(),
        executor_id: EXECUTOR.to_string(),
        issued_at: NOW + 3,
        expires_at: NOW + 63,
        nonce: "ffeeddccbbaa99887766554433221100".to_string(),
        origin: ProbeOrigin {
            scheme: "https".to_string(),
            host: "preview-git-main-acme.vercel.app".to_string(),
            port: 8443,
        },
        challenge_id: "0123456789abcdef0123456789abcdef".to_string(),
        expected_body_sha256: hex::encode(Sha256::digest(b"pc1_00112233445566778899aabbccddeeff_vector-token")),
        timeout_ms: 5_000,
        max_body_bytes: 1_024,
    };
    let probe_payload = serde_json::to_vec(&probe).unwrap();
    let probe_envelope = sign(PROBE_CONTEXT, &probe_payload, &dispatch);
    let probe_result = |answered: bool, matched: bool, address: Option<&str>, failure: ProbeFailure| ProbeResult {
        kind: PROBE_RESULT_KIND.to_string(),
        version: PROBE_VERSION,
        probe_id: probe.probe_id.clone(),
        tenant_id: probe.tenant_id.clone(),
        executor_id: EXECUTOR.to_string(),
        nonce: probe.nonce.clone(),
        origin: probe.origin.clone(),
        challenge_id: probe.challenge_id.clone(),
        answered,
        matched,
        address: address.map(|a| a.parse().unwrap()),
        failure,
    };
    let matched_payload = serde_json::to_vec(&probe_result(true, true, Some("2606:2800:220:1::1"), ProbeFailure::None)).unwrap();
    let matched_envelope = sign(PROBE_RESULT_CONTEXT, &matched_payload, &executor);
    let matched_body = serde_json::to_vec(&matched_envelope).unwrap();
    let matched_signature = sign(REQUEST_CONTEXT, &request_signing_payload("POST", PROBE_RESULT_PATH, &matched_body), &executor);
    let refused_payload = serde_json::to_vec(&probe_result(false, false, None, ProbeFailure::AddressNotPublic)).unwrap();
    let refused_envelope = sign(PROBE_RESULT_CONTEXT, &refused_payload, &executor);
    let failures: Vec<Value> = [
        ProbeFailure::None,
        ProbeFailure::DestinationRefused,
        ProbeFailure::NoAddress,
        ProbeFailure::AddressNotPublic,
        ProbeFailure::DnsUnavailable,
        ProbeFailure::Connect,
        ProbeFailure::Tls,
        ProbeFailure::Timeout,
        ProbeFailure::Redirect,
        ProbeFailure::HttpStatus,
        ProbeFailure::ContentType,
        ProbeFailure::BodyTooLarge,
        ProbeFailure::TokenMismatch,
        ProbeFailure::Executor,
    ]
    .iter()
    .map(|failure| serde_json::to_value(failure).unwrap())
    .collect();

    let request = |path: &str, body: &[u8], signature: &Envelope| {
        json!({
            "path": path,
            "body": String::from_utf8(body.to_vec()).unwrap(),
            "headers": { "x-parity-executor": EXECUTOR, "x-parity-key-id": signature.key_id, "x-parity-signature": signature.signature },
        })
    };
    let vectors = json!({
        "about": "Generated by tests/fixtures/executor/generator from crates/parity-executor. Test keys: they protect nothing.",
        "contexts": {
            "job": String::from_utf8_lossy(JOB_CONTEXT),
            "cancel": String::from_utf8_lossy(CANCEL_CONTEXT),
            "result": String::from_utf8_lossy(RESULT_CONTEXT),
            "request": String::from_utf8_lossy(REQUEST_CONTEXT),
            "probe": String::from_utf8_lossy(PROBE_CONTEXT),
            "probe_result": String::from_utf8_lossy(PROBE_RESULT_CONTEXT),
        },
        "paths": { "poll": POLL_PATH, "progress": PROGRESS_PATH, "results": RESULT_PATH, "probeResults": PROBE_RESULT_PATH },
        "probe_capability": PROBE_CAPABILITY,
        "executor_id": EXECUTOR,
        "now": NOW,
        "keys": {
            "dispatch": { "seed": b64(&DISPATCH_SEED), "public": b64(dispatch.verifying_key().as_bytes()), "key_id": key_id(dispatch.verifying_key().as_bytes()) },
            "executor": { "seed": b64(&EXECUTOR_SEED), "public": b64(executor.verifying_key().as_bytes()), "key_id": key_id(executor.verifying_key().as_bytes()) },
            "sealing": { "secret": b64(&SEALING_SECRET), "public": b64(sealing.public_key().as_bytes()) },
        },
        "job": { "value": serde_json::to_value(&plain_job).unwrap(), "payload_utf8": String::from_utf8(plain_payload).unwrap(), "envelope": envelope(&plain_envelope),
                 "payload_sha256": hex::encode(Sha256::digest(plain_envelope.payload.as_bytes())) },
        "sealed_job": { "envelope": envelope(&sealed_envelope), "sealed_credentials": sealed, "plaintext_utf8": sealed_plaintext },
        "cancel": { "value": serde_json::to_value(&cancel).unwrap(), "payload_utf8": String::from_utf8(cancel_payload).unwrap(), "envelope": envelope(&cancel_envelope) },
        "requests": {
            "poll": request(POLL_PATH, &poll_body, &poll_signature),
            "progress": request(PROGRESS_PATH, &progress_body, &progress_signature),
            "result": request(RESULT_PATH, &result_body, &result_signature),
            "probe_result": request(PROBE_RESULT_PATH, &matched_body, &matched_signature),
        },
        "probe": { "value": serde_json::to_value(&probe).unwrap(), "payload_utf8": String::from_utf8(probe_payload).unwrap(), "envelope": envelope(&probe_envelope),
                   "payload_sha256": hex::encode(Sha256::digest(probe_envelope.payload.as_bytes())) },
        "probe_result": { "envelope": envelope(&matched_envelope), "payload_utf8": String::from_utf8(matched_payload).unwrap() },
        "probe_result_refused": { "envelope": envelope(&refused_envelope), "payload_utf8": String::from_utf8(refused_payload).unwrap() },
        "probe_failures": failures,
        "result": { "envelope": envelope(&result_envelope), "payload_utf8": String::from_utf8(result_payload).unwrap() },
        "rejection": { "envelope": envelope(&rejection_envelope), "payload_utf8": String::from_utf8(rejection_payload).unwrap() },
    });
    println!("{}", serde_json::to_string_pretty(&vectors).unwrap());
}

/// Input: `{ dispatch_public, sealing_secret, executor_id, now, job: envelope, cancel: envelope, credentials: {..} }`.
fn check(path: &str) -> Result<(), String> {
    let input: Value = serde_json::from_slice(&std::fs::read(path).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let text = |name: &str| input[name].as_str().map(str::to_string).ok_or(format!("`{name}` is missing"));
    let key = parity_executor::keys::verifying_key(&text("dispatch_public")?)?;
    let sealing = parity_executor::keys::sealing_secret(&text("sealing_secret")?)?;
    let now = input["now"].as_u64().ok_or("`now` is missing")?;
    let verifier = JobVerifier::new(vec![key], text("executor_id")?, Some(sealing), now - 1);
    let job_envelope: Envelope = serde_json::from_value(input["job"].clone()).map_err(|e| e.to_string())?;
    let job = verifier.admit(&job_envelope, now).map_err(|e| format!("job refused: {:?}: {}", e.code, e.message))?;
    let credentials = verifier.unseal(&job).map_err(|e| format!("credentials refused: {}", e.message))?;
    let expected = input["credentials"].as_object().ok_or("`credentials` is missing")?;
    for (name, value) in expected {
        if credentials.get(name) != value.as_str() {
            return Err(format!("credential `{name}` did not open to the value that was sealed"));
        }
    }
    if credentials.values().count() != expected.len() {
        return Err("the sealed box holds a different number of credentials".to_string());
    }
    let cancel_envelope: Envelope = serde_json::from_value(input["cancel"].clone()).map_err(|e| e.to_string())?;
    let cancelled = verifier
        .cancellation(&cancel_envelope, now)
        .map_err(|e| format!("cancellation refused: {:?}: {}", e.code, e.message))?;
    if cancelled != job.job_id {
        return Err("the cancellation names another job".to_string());
    }
    // A second admission of the same envelope must be a replay.
    if verifier.admit(&job_envelope, now).is_ok() {
        return Err("the same job was admitted twice".to_string());
    }
    let _ = unb64(&job_envelope.payload)?;
    let mut summary = json!({ "ok": true, "job_id": job.job_id, "tenant_id": job.tenant_id, "destinations": job.destinations.len(), "credentials": expected.len() });
    // Optional: a verification probe signed by the TypeScript side.
    if !input["probe"].is_null() {
        let probe_envelope: Envelope = serde_json::from_value(input["probe"].clone()).map_err(|e| e.to_string())?;
        // A probe is not a job, and the job above is not a probe.
        if verifier.admit(&probe_envelope, now).is_ok() || verifier.admit_probe(&job_envelope, now).is_ok() {
            return Err("a probe and a job were interchangeable".to_string());
        }
        let probe = verifier
            .admit_probe(&probe_envelope, now)
            .map_err(|e| format!("probe refused: {:?}: {}", e.code, e.message))?;
        if verifier.admit_probe(&probe_envelope, now).is_ok() {
            return Err("the same probe was admitted twice".to_string());
        }
        summary["probe"] = json!({ "probe_id": probe.probe_id, "tenant_id": probe.tenant_id, "host": probe.origin.host, "port": probe.origin.port,
                                   "challenge_id": probe.challenge_id, "expected_body_sha256": probe.expected_body_sha256 });
    }
    // Optional: a probe result signed by the crate's key holder (here: the test), to show the context is the crate's.
    if let (Some(result), Some(public)) = (input.get("probe_result").filter(|v| !v.is_null()), input["executor_public"].as_str()) {
        let result: Envelope = serde_json::from_value(result.clone()).map_err(|e| e.to_string())?;
        let key = parity_executor::keys::verifying_key(public)?;
        let payload = open(PROBE_RESULT_CONTEXT, &result, &[key]).map_err(|e| format!("probe result refused: {:?}", e.code))?;
        let parsed: ProbeResult = serde_json::from_slice(&payload).map_err(|e| format!("probe result not well formed: {e}"))?;
        summary["probe_result"] = json!({ "probe_id": parsed.probe_id, "matched": parsed.matched });
    }
    println!("{summary}");
    Ok(())
}

fn main() {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let outcome = match arguments.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["generate"] => {
            generate();
            Ok(())
        }
        ["check", path] => check(path),
        _ => Err("usage: parity-executor-vectors <generate | check <file.json>>".to_string()),
    };
    if let Err(message) = outcome {
        eprintln!("parity-executor-vectors: {message}");
        std::process::exit(1);
    }
}
