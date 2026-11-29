//! Running the two engines against a target and reading the result with the same ledger.
//!
//! A target is a directory with a `parity.yaml` and the description it names, exactly what the
//! previous engine's binary is given. The model is built from the same files through the
//! engine's own loader, so both columns of a comparison start from one description and one
//! generator.

use crate::bench::{Api, InProcess, Seen};
use crate::candidates::Rungs;
use crate::ledger::{self, Controls, Ledger, Report};
use crate::model::{ApiModel, Segment};
use crate::probe::{explore_reads, Env, Exchange, Exploration, Guard, Limits, Meta, Purpose, Refused, ABSENT_NUMBER, ABSENT_TEXT};
use crate::reach::shape;
use parity_engine::config::{Auth, Config, Environment};
use parity_engine::sources;
use parity_engine::transport::{HttpOptions, HttpTransport, Side, Transport};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

pub struct Target {
    pub name: String,
    pub dir: PathBuf,
    pub model: ApiModel,
    pub baseline: Env,
    pub candidate: Env,
    pub warnings: Vec<String>,
}

fn headers_of(environment: &Environment) -> Vec<(String, String)> {
    use base64::Engine;
    let mut headers: Vec<(String, String)> = environment.headers.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    match &environment.auth {
        Some(Auth::Bearer(token)) => headers.push(("authorization".to_string(), format!("Bearer {token}"))),
        Some(Auth::Basic { username, password }) => {
            let encoded = base64::engine::general_purpose::STANDARD.encode(format!("{username}:{password}"));
            headers.push(("authorization".to_string(), format!("Basic {encoded}")));
        }
        Some(Auth::Header { name, value }) => headers.push((name.clone(), value.clone())),
        None => {}
    }
    headers
}

/// Loads a target directory through the engine's own configuration and source loaders.
/// `environment` supplies the variables the configuration names.
pub fn load(dir: &Path, name: &str, environment: &dyn Fn(&str) -> Option<String>) -> Result<Target, String> {
    let file = dir.join("parity.yaml");
    let raw = std::fs::read_to_string(&file).map_err(|e| format!("{}: {e}", file.display()))?;
    let config = Config::parse(&raw, &file, dir.to_path_buf(), environment).map_err(|e| e.message)?;
    let documents = sources::openapi_documents(&config).map_err(|e| e.message)?;
    let (_, document) = documents.first().ok_or("the configuration names no API description")?;
    let loaded = sources::load(&config).map_err(|e| e.message)?;
    let mut model = ApiModel::from_openapi(document);
    model.attach_described(&loaded.scenarios);
    let env = |environment: &Environment| {
        Env::new(
            &environment.url,
            &model.base_path,
            headers_of(environment),
            environment.query.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
        )
    };
    Ok(Target {
        name: name.to_string(),
        dir: dir.to_path_buf(),
        baseline: env(&config.environments.baseline)?,
        candidate: env(&config.environments.candidate)?,
        model,
        warnings: loaded.warnings,
    })
}

/// Only the model, from a description file alone. For reading saved reports.
pub fn model_of(description: &Path) -> Result<ApiModel, String> {
    let yaml = format!(
        "version: 1\nenvironments:\n  baseline:\n    url: http://127.0.0.1:9\n  candidate:\n    url: http://127.0.0.1:10\nsources:\n  - openapi: {}\n",
        serde_json::to_string(&description.display().to_string()).map_err(|e| e.to_string())?
    );
    let dir = description.parent().unwrap_or(Path::new(".")).to_path_buf();
    let config = Config::parse(&yaml, Path::new("parity.yaml"), dir, &|_| None).map_err(|e| e.message)?;
    let documents = sources::openapi_documents(&config).map_err(|e| e.message)?;
    let (_, document) = documents.first().ok_or("no description")?;
    Ok(ApiModel::from_openapi(document))
}

static TARGETS: AtomicUsize = AtomicUsize::new(0);

/// Writes the two files of a target for a synthetic API: its description, and a configuration
/// that reads only (`methods: [GET]`), with the seed of round 1 and bodies kept in the report.
pub fn write_target<A: Api>(api: &A, dir: &Path, baseline: &str, candidate: &str) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    std::fs::write(dir.join("openapi.json"), serde_json::to_vec_pretty(&api.description())?)?;
    std::fs::write(
        dir.join("parity.yaml"),
        format!(
            "version: 1\nenvironments:\n  baseline:\n    url: {baseline}\n  candidate:\n    url: {candidate}\nsources:\n  - openapi: ./openapi.json\ngeneration:\n  methods: [GET]\n  seed: 42\nreport:\n  include_unchanged_bodies: true\n"
        ),
    )
}

/// A scratch directory of this process, under the system's temporary directory.
pub fn scratch(label: &str) -> PathBuf {
    let n = TARGETS.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!("parity-explore-{}-{n}-{label}", std::process::id()))
}

pub struct Run {
    pub model: ApiModel,
    pub exploration: Exploration,
    pub ledger: Ledger,
    pub transcript: Vec<Arc<Exchange>>,
    pub refused: Vec<(Side, Refused)>,
    /// The server-side log, for a synthetic API.
    pub seen: Vec<Seen>,
    pub wall: Duration,
}

/// Explores `target` through `transport` and reads the transcript with the ledger.
pub async fn explore<T: Transport>(target: &Target, transport: T, rungs: Rungs, limits: Limits) -> (Run, Guard<T>) {
    let started = std::time::Instant::now();
    let guard = Guard::new(transport, target.baseline.clone(), target.candidate.clone(), limits);
    let exploration = explore_reads(&target.model, &guard, rungs).await;
    let wall = started.elapsed();
    let transcript = guard.transcript();
    let ledger = ledger::from_transcript(&target.model, &transcript, &exploration, [&target.baseline, &target.candidate], &target.name);
    let run = Run {
        model: target.model.clone(),
        exploration,
        ledger,
        transcript,
        refused: guard.refused(),
        seen: Vec::new(),
        wall,
    };
    (run, guard)
}

/// A synthetic API as a target, in process: nothing listens anywhere.
pub fn synthetic_target<A: Api>(api: &A) -> Target {
    let name = api.name();
    let dir = scratch(&name);
    let (baseline, candidate) = (crate::bench::origin(&name, Side::Baseline), crate::bench::origin(&name, Side::Candidate));
    write_target(api, &dir, &baseline, &candidate).expect("the scratch directory can be written");
    let target = load(&dir, &name, &|_| None).expect("a synthetic target loads");
    let _ = std::fs::remove_dir_all(&dir);
    target
}

/// Explores a synthetic API in process, on a runtime of its own, one request at a time.
pub fn run_in_process<A: Api>(api: A, rungs: Rungs, limits: Limits) -> Run {
    let target = synthetic_target(&api);
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("a runtime");
    let (mut run, guard) = runtime.block_on(explore(&target, InProcess::new(api), rungs, limits));
    run.seen = guard.inner().seen();
    run
}

pub fn http() -> Result<HttpTransport, String> {
    HttpTransport::new(HttpOptions {
        timeout: Duration::from_secs(15),
        baseline_timeout: None,
        candidate_timeout: None,
        max_response_bytes: 16 * 1024 * 1024,
        connect_retries: 1,
    })
}

pub fn sha256_of(file: &Path) -> Result<String, String> {
    let bytes = std::fs::read(file).map_err(|e| format!("{}: {e}", file.display()))?;
    Ok(hex::encode(Sha256::digest(&bytes)))
}

pub fn read_report(file: &Path) -> Result<Report, String> {
    let bytes = std::fs::read(file).map_err(|e| format!("{}: {e}", file.display()))?;
    let bytes = if file.extension().is_some_and(|e| e == "gz") {
        use std::io::Read;
        let mut out = Vec::new();
        flate2::read::GzDecoder::new(&bytes[..]).read_to_end(&mut out).map_err(|e| format!("{}: {e}", file.display()))?;
        out
    } else {
        bytes
    };
    serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", file.display()))
}

/// Runs the previous engine's binary on a target directory and returns its report. The binary
/// is given the configuration as written: `GET` only, seed 42, and a pinned nonce.
pub async fn previous_engine(binary: &Path, dir: &Path, environment: &[(String, String)]) -> Result<(Report, Duration, i32), String> {
    let report = dir.join("report.json");
    let _ = std::fs::remove_file(&report);
    let started = std::time::Instant::now();
    let mut command = tokio::process::Command::new(binary);
    command
        .current_dir(dir)
        .args(["compare", "--config", "parity.yaml", "--output", "report.json", "--nonce", "ex1before", "--quiet", "--no-color"])
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap_or_default())
        .env("HOME", std::env::var("HOME").unwrap_or_default())
        .env("NO_COLOR", "1");
    for (name, value) in environment {
        command.env(name, value);
    }
    let output = command.output().await.map_err(|e| format!("{}: {e}", binary.display()))?;
    let wall = started.elapsed();
    let code = output.status.code().unwrap_or(-1);
    if !report.exists() {
        return Err(format!(
            "the previous engine wrote no report (exit {code}): {}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok((read_report(&report)?, wall, code))
}

/// What the measuring rig asks, for a report of the previous engine: for each read the report
/// shows answered with a 2xx, one `GET` per side to an absent sibling of the address that was
/// sent. Sent through the same guard as the probe, so it is a `GET` inside origin and base path.
pub async fn controls_for_report<T: Transport>(target: &Target, report: &Report, guard: &Guard<T>) -> Controls {
    let mut controls = Controls::new();
    for operation in target.model.reads() {
        if operation.slots.is_empty() && operation.promise.is_strong() {
            continue;
        }
        let scenario = report
            .scenarios
            .iter()
            .find(|s| s.source.operation.as_deref() == Some(operation.id.as_str()) && s.source.variation.as_deref() == Some("valid"));
        let Some(step) = scenario.and_then(|s| s.steps.iter().find(|step| step.id == "request").or_else(|| s.steps.iter().rev().find(|step| step.phase == "step"))) else {
            continue;
        };
        for (index, side) in [Side::Baseline, Side::Candidate].into_iter().enumerate() {
            let exchange = if index == 0 { step.baseline.as_ref() } else { step.candidate.as_ref() };
            let Some((request, response)) = exchange.and_then(|e| e.request.as_ref().zip(e.response.as_ref())) else { continue };
            if !(200..300).contains(&response.status) {
                continue;
            }
            let Ok(url) = url::Url::parse(&request.url) else { continue };
            let Some(mut segments) = crate::bench::segments_below(url.path(), &guard.env(side).base) else { continue };
            let own = operation.segments.len();
            if segments.len() < own {
                continue;
            }
            let offset = segments.len() - own;
            match operation.slots.len().checked_sub(1).and_then(|last| operation.slot_position(last).map(|p| (last, p))) {
                Some((last, position)) => {
                    let absent = if matches!(operation.slots[last].json_type.as_str(), "integer" | "number") {
                        ABSENT_NUMBER
                    } else {
                        ABSENT_TEXT
                    };
                    if let Segment::Slot { prefix, suffix, .. } = &operation.segments[position] {
                        segments[offset + position] = format!("{prefix}{absent}{suffix}");
                    }
                }
                None => {
                    segments.pop();
                    segments.push(ABSENT_TEXT.to_string());
                }
            }
            let query: Vec<(String, String)> = url.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
            let meta = Meta {
                purpose: Purpose::Control,
                operation: operation.id.clone(),
                on_behalf: operation.id.clone(),
                inputs: Vec::new(),
            };
            if let Ok(seq) = guard.get(side, &segments, &query, meta).await {
                let answer = guard.exchange(seq);
                if let Some(status) = answer.status {
                    controls.insert((operation.id.clone(), index), (status, shape(answer.content_type.as_deref(), &answer.body)));
                }
            }
        }
    }
    controls
}

/// The previous engine on a target, read by the ledger. Returns the ledger, the wall time of
/// the binary and the number of control requests the rig added per side.
pub async fn before<T: Transport>(target: &Target, binary: &Path, transport: T, environment: &[(String, String)], engine: &str) -> Result<(Ledger, Duration, [usize; 2]), String> {
    let (report, wall, _) = previous_engine(binary, &target.dir, environment).await?;
    let guard = Guard::new(transport, target.baseline.clone(), target.candidate.clone(), Limits::default());
    let controls = controls_for_report(target, &report, &guard).await;
    let ledger = ledger::from_report(&report, &target.model, &controls, &target.name, engine);
    Ok((ledger, wall, [guard.sent(Side::Baseline), guard.sent(Side::Candidate)]))
}
