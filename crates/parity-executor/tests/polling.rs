//! The outbound-only design, end to end: the real `parity-executor serve` process against a
//! local stand-in for the control plane. The executor opens every connection; the tests check
//! that it listens on nothing.

#[path = "support/control_plane.rs"]
mod control_plane;
mod support;
#[path = "support/world.rs"]
mod world;

use control_plane::ControlPlane;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use support::{Reply, Server};
use world::{config, World, BIN, EXECUTOR};

const BASE: &str = "api.acme-shop.com";
const CAND: &str = "staging.acme-shop.com";

struct Service {
    child: tokio::process::Child,
    /// Everything the service has written to standard error: its log.
    log: Arc<std::sync::Mutex<String>>,
    _keys: world::TempDir,
}

impl Service {
    fn pid(&self) -> u32 {
        self.child.id().expect("the service is running")
    }
}

fn serve(world: &World, control_url: &str, signing: &ed25519_dalek::SigningKey, extra: &[(&str, &str)]) -> Service {
    let keys = world::TempDir::new("keys");
    let write = |name: &str, bytes: &[u8]| {
        let path = keys.0.join(name);
        std::fs::write(&path, parity_executor::keys::b64(bytes)).unwrap();
        path
    };
    let sealing = write("sealing.key", &world.sealing.to_bytes());
    let signing = write("signing.key", &signing.to_bytes());
    let dispatch = write("dispatch.pub", world.control.verifying_key().as_bytes());
    let mut command = tokio::process::Command::new(BIN);
    command
        .arg("serve")
        .env_clear()
        .env("PARITY_EXECUTOR_ID", EXECUTOR)
        .env("PARITY_EXECUTOR_CONTROL_URL", control_url)
        .env("PARITY_EXECUTOR_CONTROL_PUBLIC_KEYS_FILE", dispatch)
        .env("PARITY_EXECUTOR_SEALING_KEY_FILE", sealing)
        .env("PARITY_EXECUTOR_SIGNING_KEY_FILE", signing)
        .env("PARITY_EXECUTOR_WORK_DIR", &world.work.0)
        .env("PARITY_EXECUTOR_DENY_CIDRS", "203.0.114.7")
        .env("PARITY_EXECUTOR_POLL_WAIT_S", "1")
        .env("PARITY_EXECUTOR_CANCEL_GRACE_MS", "3000")
        .env("PARITY_EXECUTOR_TEST_RESOLVE", format!("{BASE}=127.0.0.1;{CAND}=127.0.0.1"))
        .env("PARITY_EXECUTOR_TEST_PUBLIC", "127.0.0.1")
        // The stub APIs of these tests speak plain http, which only a test build can be told to accept.
        .env("PARITY_EXECUTOR_TEST_PLAIN_HTTP", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (name, value) in extra {
        command.env(name, value);
    }
    let mut child = command.spawn().expect("the executor starts");
    let log = Arc::new(std::sync::Mutex::new(String::new()));
    let mut stderr = child.stderr.take().unwrap();
    {
        let log = log.clone();
        tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            let mut chunk = [0u8; 4096];
            while let Ok(read) = stderr.read(&mut chunk).await {
                if read == 0 {
                    break;
                }
                log.lock().unwrap().push_str(&String::from_utf8_lossy(&chunk[..read]));
            }
        });
    }
    Service { child, log, _keys: keys }
}

async fn slow_pair(delay: Duration) -> (Server, Server) {
    let handler = move || -> support::Handler { Arc::new(move |_| Reply::json(200, "{\"ok\":true}").after(delay)) };
    (
        Server::start("127.0.0.1:0", handler()).await,
        Server::start("127.0.0.1:0", handler()).await,
    )
}

fn many(count: usize) -> Vec<String> {
    (0..count).map(|i| format!("/item-{i}")).collect()
}

/// TCP sockets a process is listening on, or `None` when `lsof` is not installed.
fn listening_sockets(pid: u32) -> Option<Vec<String>> {
    let output = std::process::Command::new("lsof")
        .args(["-a", "-p", &pid.to_string(), "-iTCP", "-sTCP:LISTEN", "-n", "-P"])
        .output()
        .ok()?;
    Some(
        String::from_utf8_lossy(&output.stdout)
            .lines()
            .skip(1)
            .map(str::to_string)
            .collect(),
    )
}

#[tokio::test]
async fn jobs_arrive_and_results_leave_over_outbound_polls_with_no_listening_socket() {
    let world = World::new();
    let control = ControlPlane::start(world.signing.verifying_key()).await;
    let (baseline, candidate) = slow_pair(Duration::from_millis(120)).await;
    let service = serve(&world, &control.url(), &world.signing, &[]);
    control.connected().await;

    let paths = many(20);
    let paths: Vec<&str> = paths.iter().map(String::as_str).collect();
    let plan = config((BASE, baseline.port()), (CAND, candidate.port()), &paths, true);
    let job = world.job(
        "job_polled",
        "ws_acme",
        [(BASE, baseline.port()), (CAND, candidate.port())],
        &plan,
        &[
            ("BASELINE_TOKEN", "tok_poll_SECRET_base"),
            ("CANDIDATE_TOKEN", "tok_poll_SECRET_cand"),
        ],
    );
    control.dispatch(world.sign(&job));
    control.active("job_polled", Duration::from_secs(10)).await;

    // While a run is in progress the executor is listening on nothing at all.
    match listening_sockets(service.pid()) {
        Some(sockets) => assert!(sockets.is_empty(), "the executor has listening sockets: {sockets:?}"),
        None => panic!("lsof is needed to check that the executor listens on nothing"),
    }

    let results = control.results(1, Duration::from_secs(20)).await;
    let result = &results[0];
    assert_eq!(result["kind"], "result");
    assert_eq!(result["status"], "completed", "{result}");
    assert_eq!(result["tenant_id"], "ws_acme");
    assert_eq!(result["job_id"], "job_polled");
    assert_eq!(result["billable"], true);
    assert!(result["usage"]["runner_ms"].as_u64().unwrap() >= 2_000, "{}", result["usage"]);
    assert_eq!(result["report"]["schema"], "parity.report/v1");
    assert!(!result.to_string().contains("tok_poll_SECRET"));
    // Each environment was sent its own credential or none, never the other's, whatever the
    // engine's credential check asked first; and each of the twenty scenarios carried it.
    world::assert_only_own_credentials(&baseline.hits(), "tok_poll_SECRET_base", &["tok_poll_SECRET_cand"], &paths);
    world::assert_only_own_credentials(&candidate.hits(), "tok_poll_SECRET_cand", &["tok_poll_SECRET_base"], &paths);

    // The service's own log names the run and its tenant, and holds no credential and no
    // part of the plan or the report.
    tokio::time::sleep(Duration::from_millis(200)).await;
    let log = service.log.lock().unwrap().clone();
    assert!(
        log.contains("\"event\":\"run_finished\"") && log.contains("\"tenant_id\":\"ws_acme\""),
        "{log}"
    );
    assert!(
        !log.contains("tok_poll_SECRET") && !log.contains("/item-") && !log.contains("acme-shop.com"),
        "{log}"
    );
    assert!(log.contains("NOT A PRODUCTION BUILD"), "a test build says so when it starts: {log}");

    // Every request the executor made was signed, fresh and accepted; progress was relayed.
    assert_eq!(control.state.unauthenticated.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert!(control.polls() >= 2);
    let progress = control.state.progress.lock().unwrap();
    assert!(!progress.is_empty());
    assert!(progress
        .iter()
        .all(|p| p.job_id == "job_polled" && p.tenant_id == "ws_acme" && p.total == 20));
}

#[tokio::test]
async fn a_cancellation_is_delivered_by_the_poll_that_is_already_open() {
    let world = World::new();
    let control = ControlPlane::start(world.signing.verifying_key()).await;
    let (baseline, candidate) = slow_pair(Duration::from_millis(300)).await;
    let _service = serve(&world, &control.url(), &world.signing, &[]);
    control.connected().await;
    let paths = many(40);
    let paths: Vec<&str> = paths.iter().map(String::as_str).collect();
    let plan = config((BASE, baseline.port()), (CAND, candidate.port()), &paths, false);
    let job = world.job(
        "job_stop",
        "ws_acme",
        [(BASE, baseline.port()), (CAND, candidate.port())],
        &plan,
        &[],
    );
    control.dispatch(world.sign(&job));
    control.active("job_stop", Duration::from_secs(10)).await;
    tokio::time::sleep(Duration::from_millis(400)).await;

    let cancelled_at = Instant::now();
    control.cancel(world.cancel("job_stop"));
    let results = control.results(1, Duration::from_secs(10)).await;
    let latency = cancelled_at.elapsed();
    assert_eq!(results[0]["status"], "cancelled", "{}", results[0]);
    assert_eq!(results[0]["fault"], "none");
    assert_eq!(results[0]["report"]["run"]["cancelled"], true);
    assert!(latency < Duration::from_millis(2_500), "cancel to result took {latency:?}");
    assert!(baseline.hits().len() < 40);
}

#[tokio::test]
async fn a_forged_job_in_a_poll_response_is_rejected_and_reported() {
    let world = World::new();
    let control = ControlPlane::start(world.signing.verifying_key()).await;
    let (baseline, candidate) = slow_pair(Duration::ZERO).await;
    let _service = serve(&world, &control.url(), &world.signing, &[]);
    control.connected().await;
    let plan = config((BASE, baseline.port()), (CAND, candidate.port()), &["/orders"], false);
    // Whoever controls the connection, or the queue behind it, but not the dispatch key.
    let attacker = World::new();
    let forged = attacker.sign(&world.job(
        "job_forged",
        "ws_acme",
        [(BASE, baseline.port()), (CAND, candidate.port())],
        &plan,
        &[],
    ));
    control.dispatch(forged);
    let results = control.results(1, Duration::from_secs(10)).await;
    assert_eq!(results[0]["kind"], "rejection");
    assert_eq!(results[0]["code"], "unknown_key");
    assert_eq!(baseline.connections() + candidate.connections(), 0);
}

#[tokio::test]
async fn an_executor_with_the_wrong_key_is_given_nothing() {
    let world = World::new();
    let control = ControlPlane::start(world.signing.verifying_key()).await;
    let (baseline, candidate) = slow_pair(Duration::ZERO).await;
    let impostor = World::new();
    let _service = serve(&world, &control.url(), &impostor.signing, &[]);
    let plan = config((BASE, baseline.port()), (CAND, candidate.port()), &["/orders"], false);
    control.dispatch(world.sign(&world.job(
        "job_kept",
        "ws_acme",
        [(BASE, baseline.port()), (CAND, candidate.port())],
        &plan,
        &[],
    )));
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    assert!(control.state.unauthenticated.load(std::sync::atomic::Ordering::SeqCst) >= 1);
    assert_eq!(control.polls(), 0);
    assert_eq!(
        control.state.jobs.lock().unwrap().len(),
        1,
        "the job is still waiting for the real executor"
    );
    assert_eq!(baseline.connections() + candidate.connections(), 0);
}

#[tokio::test]
async fn losing_the_control_plane_cancels_the_run_and_the_result_is_delivered_when_it_returns() {
    let world = World::new();
    let control = ControlPlane::start(world.signing.verifying_key()).await;
    let addr = control.addr;
    let (baseline, candidate) = slow_pair(Duration::from_millis(250)).await;
    let _service = serve(&world, &control.url(), &world.signing, &[("PARITY_EXECUTOR_CONTROL_LOSS_S", "2")]);
    control.connected().await;
    let paths = many(40);
    let paths: Vec<&str> = paths.iter().map(String::as_str).collect();
    let plan = config((BASE, baseline.port()), (CAND, candidate.port()), &paths, false);
    control.dispatch(world.sign(&world.job(
        "job_orphan",
        "ws_acme",
        [(BASE, baseline.port()), (CAND, candidate.port())],
        &plan,
        &[],
    )));
    control.active("job_orphan", Duration::from_secs(10)).await;

    // The control plane disappears. Nobody can cancel this run any more.
    let state = control.state.clone();
    drop(control);
    tokio::time::sleep(Duration::from_millis(5_500)).await;
    let hits = baseline.hits().len() + candidate.hits().len();
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert_eq!(
        baseline.hits().len() + candidate.hits().len(),
        hits,
        "the executor stopped sending on its own"
    );
    assert!(hits < 80, "the run did not simply finish: {hits} requests");

    // It comes back; the result that was waiting is delivered, and it is not billable.
    let control = ControlPlane::start_on(&addr.to_string(), world.signing.verifying_key(), state).await;
    let results = control.results(1, Duration::from_secs(40)).await;
    assert_eq!(results[0]["status"], "cancelled", "{}", results[0]);
    assert_eq!(results[0]["fault"], "executor");
    assert_eq!(results[0]["billable"], false);
    assert!(results[0]["detail"].as_str().unwrap().contains("control plane"));
}

#[tokio::test]
async fn stopping_the_service_cancels_its_runs_and_reports_them_before_exiting() {
    let world = World::new();
    let control = ControlPlane::start(world.signing.verifying_key()).await;
    let (baseline, candidate) = slow_pair(Duration::from_millis(250)).await;
    let mut service = serve(&world, &control.url(), &world.signing, &[]);
    control.connected().await;
    let paths = many(40);
    let paths: Vec<&str> = paths.iter().map(String::as_str).collect();
    let plan = config((BASE, baseline.port()), (CAND, candidate.port()), &paths, false);
    control.dispatch(world.sign(&world.job(
        "job_shutdown",
        "ws_acme",
        [(BASE, baseline.port()), (CAND, candidate.port())],
        &plan,
        &[],
    )));
    control.active("job_shutdown", Duration::from_secs(10)).await;

    let pid = service.pid().to_string();
    assert!(std::process::Command::new("kill").args(["-TERM", &pid]).status().unwrap().success());
    let results = control.results(1, Duration::from_secs(10)).await;
    assert_eq!(results[0]["status"], "cancelled", "{}", results[0]);
    assert_eq!(results[0]["fault"], "executor");
    assert_eq!(results[0]["billable"], false);
    let status = tokio::time::timeout(Duration::from_secs(10), service.child.wait())
        .await
        .expect("the service exits")
        .unwrap();
    assert!(status.success(), "{status}");
    assert!(world.work.entries().is_empty());
}

// ───────────────────────────────── verification probes ─────────────────────────────────

const PROBE_HOST: &str = "preview.acme-shop.com";
const PROBE_TOKEN: &str = "pc1_00112233445566778899aabbccddeeff_0f0e0d0c0b0a09080706050403020100";
const MARKER: &str = "MARKER_9d41c7_must_not_leave_the_probe_process";

/// The service, told to resolve the probed name to loopback and to trust `server`'s certificate.
fn serve_for_probes(
    world: &World,
    control: &ControlPlane,
    server: &support::TlsServer,
    keep: &world::TempDir,
    extra: &[(&str, &str)],
) -> Service {
    let root = keep.0.join("root.der");
    std::fs::write(&root, &server.certificate).unwrap();
    let resolve = format!("{BASE}=127.0.0.1;{CAND}=127.0.0.1;{PROBE_HOST}=127.0.0.1");
    let root = root.display().to_string();
    let mut settings: Vec<(&str, &str)> = vec![
        ("PARITY_EXECUTOR_TEST_RESOLVE", resolve.as_str()),
        ("PARITY_EXECUTOR_TEST_ROOT_CA", root.as_str()),
    ];
    settings.extend_from_slice(extra);
    serve(world, &control.url(), &world.signing, &settings)
}

#[tokio::test]
async fn a_probe_arrives_in_a_poll_and_its_result_leaves_signed() {
    let world = World::new();
    let control = ControlPlane::start(world.signing.verifying_key()).await;
    // The token at the challenge path; anything else is an answer full of things that must not
    // travel any further than the probe process.
    let server = support::TlsServer::start(
        &[PROBE_HOST],
        Arc::new(|hit| {
            if hit.path == world::CHALLENGE_PATH {
                let mut reply = Reply::text(200, Some("text/plain"), format!("{PROBE_TOKEN}\n"));
                reply.headers.push(("x-leak".to_string(), format!("{MARKER}-header")));
                reply
            } else {
                Reply::text(404, Some("text/plain"), "not found")
            }
        }),
    )
    .await;
    let keep = world::TempDir::new("probe");
    let service = serve_for_probes(&world, &control, &server, &keep, &[]);
    control.connected().await;

    // Every poll says what this executor can do.
    assert!(control
        .state
        .polls
        .lock()
        .unwrap()
        .iter()
        .all(|poll| poll.capabilities == vec!["probe".to_string()]));

    let probe = world.probe("prb_polled", "ws_acme", PROBE_HOST, server.port(), PROBE_TOKEN);
    control.probe(world.sign_probe(&probe));
    // A second probe expects another token: the same server, a different answer.
    let wrong = world.probe("prb_wrong", "ws_globex", PROBE_HOST, server.port(), "pc1_not_this_workspaces_token");
    control.probe(world.sign_probe(&wrong));

    let results = control.probe_results(2, Duration::from_secs(20)).await;
    let by_id = |id: &str| {
        results
            .iter()
            .find(|r| r["probe_id"] == id)
            .unwrap_or_else(|| panic!("no result for {id}: {results:?}"))
    };
    let good = by_id("prb_polled");
    assert_eq!(
        good,
        &serde_json::json!({
            "kind": "probe_result",
            "version": 1,
            "probe_id": "prb_polled",
            "tenant_id": "ws_acme",
            "executor_id": EXECUTOR,
            "nonce": probe.nonce,
            "origin": {"scheme": "https", "host": PROBE_HOST, "port": server.port()},
            "challenge_id": world::CHALLENGE_ID,
            "answered": true,
            "matched": true,
            "address": "127.0.0.1",
            "failure": "none",
        }),
        "exactly the twelve fields"
    );
    let bad = by_id("prb_wrong");
    assert_eq!(bad["tenant_id"], "ws_globex");
    assert_eq!(
        (&bad["answered"], &bad["matched"], &bad["failure"]),
        (&true.into(), &false.into(), &"token_mismatch".into())
    );
    assert_eq!(server.hits().len(), 2, "one request per probe");

    // Signed as a probe result (the stand-in accepted them under that context only), by a
    // request that was itself signed and fresh; nothing went to the run-result endpoint.
    assert_eq!(control.state.unauthenticated.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert!(control.state.results.lock().unwrap().is_empty());

    // Nothing of either response is in a result or in the service's log: not the body (the
    // token itself), not a header, not a status. The log names the probe, its tenant, its host
    // and the failure class, and never the expected digest.
    tokio::time::sleep(Duration::from_millis(200)).await;
    let log = service.log.lock().unwrap().clone();
    let everything = format!("{log}\n{}", serde_json::to_string(&results).unwrap());
    assert!(!everything.contains("MARKER"), "{everything}");
    assert!(!everything.contains(PROBE_TOKEN) && !everything.contains("pc1_"), "{everything}");
    assert!(!everything.contains(&probe.expected_body_sha256) && !everything.contains(&wrong.expected_body_sha256));
    assert!(!everything.contains("text/plain") && !everything.contains("x-leak"), "{everything}");
    assert!(
        log.contains("\"event\":\"probe_finished\"")
            && log.contains("\"probe_id\":\"prb_polled\"")
            && log.contains("\"failure\":\"token_mismatch\""),
        "{log}"
    );

    // A forged probe is rejected and reported like a forged job, and sends nothing.
    let attacker = World::new();
    let forged = world.probe("prb_forged", "ws_acme", PROBE_HOST, server.port(), PROBE_TOKEN);
    control.probe(attacker.sign_probe(&forged));
    let rejections = control.results(1, Duration::from_secs(10)).await;
    assert_eq!(rejections[0]["kind"], "rejection");
    assert_eq!(rejections[0]["code"], "unknown_key");
    assert_eq!(server.hits().len(), 2);
    assert_eq!(control.probe_results(2, Duration::from_secs(1)).await.len(), 2);
}

#[tokio::test]
async fn a_probe_takes_no_run_slot() {
    let world = World::new();
    let control = ControlPlane::start(world.signing.verifying_key()).await;
    let server = support::TlsServer::start(&[PROBE_HOST], Arc::new(|_| Reply::text(200, Some("text/plain"), PROBE_TOKEN))).await;
    let keep = world::TempDir::new("probe");
    // One run slot, and a run that occupies it for several seconds.
    let (baseline, candidate) = slow_pair(Duration::from_millis(200)).await;
    let _service = serve_for_probes(&world, &control, &server, &keep, &[("PARITY_EXECUTOR_MAX_CONCURRENT_RUNS", "1")]);
    control.connected().await;
    let paths = many(30);
    let paths: Vec<&str> = paths.iter().map(String::as_str).collect();
    let plan = config((BASE, baseline.port()), (CAND, candidate.port()), &paths, false);
    let job = world.job(
        "job_busy",
        "ws_acme",
        [(BASE, baseline.port()), (CAND, candidate.port())],
        &plan,
        &[],
    );
    control.dispatch(world.sign(&job));
    control.active("job_busy", Duration::from_secs(10)).await;
    let busy = control.state.polls.lock().unwrap().last().map(|poll| poll.free_slots);
    assert_eq!(busy, Some(0), "every run slot is taken");

    // The probe is carried out and answered while the run is still going.
    let probe = world.probe("prb_during", "ws_acme", PROBE_HOST, server.port(), PROBE_TOKEN);
    let sent = Instant::now();
    control.probe(world.sign_probe(&probe));
    let results = control.probe_results(1, Duration::from_secs(5)).await;
    assert_eq!(results[0]["matched"], true, "{results:?}");
    assert!(sent.elapsed() < Duration::from_secs(4), "{:?}", sent.elapsed());
    assert!(control.state.results.lock().unwrap().is_empty(), "the run had not finished");
    // The probe did not count as a run either: the slot count is unchanged, and it is not `active`.
    {
        let polls = control.state.polls.lock().unwrap();
        assert!(polls.iter().all(|poll| !poll.active.iter().any(|id| id == "prb_during")));
    }
    control.cancel(world.cancel("job_busy"));
    assert_eq!(control.results(1, Duration::from_secs(15)).await[0]["status"], "cancelled");
}
