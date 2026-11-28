//! Whole runs through the real `parity-executor` binary: signed job in, one process per run,
//! result out. No cloud resource is involved; every server is on loopback (see `tests/guard.rs`
//! for how a loopback server stands in for a public one).

mod support;
#[path = "support/world.rs"]
mod world;

use parity_executor::job::JobErrorCode;
use parity_executor::limits::LimitKind;
use parity_executor::supervisor::{Fault, Outcome, RunStatus};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use support::{loopback_pair, Reply, Server};
use world::{config, outcomes, run, World, EXECUTOR};

const A_BASE: &str = "api.acme-shop.com";
const A_CAND: &str = "staging.acme-shop.com";
const B_BASE: &str = "api.globex-pay.com";
const B_CAND: &str = "next.globex-pay.com";

fn resolve_all() -> String {
    format!("{A_BASE}=127.0.0.1;{A_CAND}=127.0.0.1;{B_BASE}=127.0.0.1;{B_CAND}=127.0.0.1")
}

/// Answers `/orders` with a body that differs between baseline and candidate, echoes the
/// Authorization header on `/whoami`, and answers everything else identically.
fn api(variant: &'static str, delay: Duration) -> support::Handler {
    Arc::new(move |hit| {
        let reply = match hit.path.as_str() {
            "/orders" => Reply::json(200, &format!("{{\"total\":{}}}", if variant == "candidate" { 41 } else { 42 })),
            "/whoami" => Reply::json(
                200,
                &format!("{{\"saw\":\"{}\"}}", hit.header("authorization").unwrap_or("nothing")),
            ),
            "/moved" => Reply::redirect("http://169.254.169.254/latest/meta-data/"),
            "/big" => Reply::json(200, &format!("\"{}\"", "x".repeat(400_000))),
            _ => Reply::json(200, "{\"ok\":true}"),
        };
        reply.after(delay)
    })
}

async fn pair(delay: Duration) -> (Server, Server) {
    (
        Server::start("127.0.0.1:0", api("baseline", delay)).await,
        Server::start("127.0.0.1:0", api("candidate", delay)).await,
    )
}

// ───────────────────────────────── a run, end to end ─────────────────────────────────

#[tokio::test]
async fn a_signed_job_runs_in_its_own_process_and_returns_a_report() {
    let world = World::new();
    let (baseline, candidate) = pair(Duration::ZERO).await;
    let supervisor = world.supervisor(&resolve_all());
    let plan = config(
        (A_BASE, baseline.port()),
        (A_CAND, candidate.port()),
        &["/orders", "/health"],
        false,
    );
    let job = world.job(
        "job_e2e",
        "ws_acme",
        [(A_BASE, baseline.port()), (A_CAND, candidate.port())],
        &plan,
        &[],
    );
    let result = run(&supervisor, &world.sign(&job)).await;

    assert_eq!(result.status, RunStatus::Completed, "{:?}", result.detail);
    assert_eq!(result.fault, Fault::None);
    assert!(result.billable);
    assert_eq!(
        (result.job_id.as_str(), result.tenant_id.as_str(), result.executor_id.as_str()),
        ("job_e2e", "ws_acme", EXECUTOR)
    );
    assert_eq!(result.nonce, job.nonce);
    assert!(result.usage.runner_ms > 0);
    assert_eq!(result.usage.requests, 4);
    let report = result.report.expect("a report");
    assert_eq!(report["schema"], "parity.report/v1");
    assert_eq!(report["run"]["cancelled"], false);
    assert_eq!(
        outcomes(&report),
        vec![
            ("request-0".to_string(), "changed".to_string()),
            ("request-1".to_string(), "unchanged".to_string())
        ]
    );
    assert_eq!(baseline.hits().len(), 2);
    assert_eq!(candidate.hits().len(), 2);
    assert_eq!(baseline.hits()[0].header("x-parity-run"), Some("job_e2e"));
    assert!(
        world.work.entries().is_empty(),
        "the run directory is gone: {:?}",
        world.work.entries()
    );
}

#[tokio::test]
async fn the_executor_reaches_the_same_verdicts_as_the_engine_run_directly() {
    // The CLI's path: the engine with its plain transport, pointed straight at the servers.
    let world = World::new();
    let (baseline, candidate) = pair(Duration::ZERO).await;
    let paths = ["/orders", "/health", "/whoami", "/moved"];
    let direct = {
        let text = config(("127.0.0.1", baseline.port()), ("127.0.0.1", candidate.port()), &paths, false);
        let parsed =
            parity_engine::config::Config::parse(&text, std::path::Path::new("parity.yaml"), std::env::temp_dir(), &|_| None).unwrap();
        let loaded = parity_engine::sources::load(&parsed).unwrap();
        let transport = parity_engine::transport::HttpTransport::new(parity_engine::transport::HttpOptions {
            timeout: Duration::from_secs(5),
            baseline_timeout: None,
            candidate_timeout: None,
            max_response_bytes: 1024 * 1024,
            connect_retries: 0,
        })
        .unwrap();
        let report = parity_engine::runner::run(
            &parsed,
            &loaded.scenarios,
            &transport,
            &Default::default(),
            &tokio_util::sync::CancellationToken::new(),
            &|_| {},
        )
        .await
        .unwrap();
        serde_json::to_value(&report).unwrap()
    };
    let managed = {
        let supervisor = world.supervisor(&resolve_all());
        let plan = config((A_BASE, baseline.port()), (A_CAND, candidate.port()), &paths, false);
        let job = world.job(
            "job_same",
            "ws_acme",
            [(A_BASE, baseline.port()), (A_CAND, candidate.port())],
            &plan,
            &[],
        );
        run(&supervisor, &world.sign(&job)).await.report.expect("a report")
    };
    assert_eq!(outcomes(&direct), outcomes(&managed));
    assert_eq!(direct["summary"], managed["summary"]);
    let differences = |report: &serde_json::Value| -> Vec<serde_json::Value> {
        report["scenarios"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| {
                serde_json::json!([
                    s["id"],
                    s["outcome"],
                    s["reason_code"],
                    s["steps"]
                        .as_array()
                        .map(|steps| steps.iter().map(|step| step["differences"].clone()).collect::<Vec<_>>())
                ])
            })
            .collect()
    };
    assert_eq!(differences(&direct), differences(&managed));
}

#[tokio::test]
async fn a_redirect_to_the_metadata_address_is_compared_and_never_followed() {
    let world = World::new();
    let (baseline, candidate) = pair(Duration::ZERO).await;
    let supervisor = world.supervisor(&resolve_all());
    let plan = config((A_BASE, baseline.port()), (A_CAND, candidate.port()), &["/moved"], false);
    let job = world.job(
        "job_redirect",
        "ws_acme",
        [(A_BASE, baseline.port()), (A_CAND, candidate.port())],
        &plan,
        &[],
    );
    let result = run(&supervisor, &world.sign(&job)).await;
    assert_eq!(result.status, RunStatus::Completed);
    let report = result.report.unwrap();
    assert_eq!(outcomes(&report), vec![("request-0".to_string(), "unchanged".to_string())]);
    assert!(report.to_string().contains("\"status\":302"), "the 302 is what was compared");
    assert_eq!(
        result.usage.requests, 2,
        "one request per environment and nothing after the redirect"
    );
    assert_eq!(baseline.hits().len() + candidate.hits().len(), 2);
}

#[tokio::test]
async fn dns_rebinding_through_the_whole_executor_never_reaches_the_private_address() {
    let world = World::new();
    let (public, canary) = loopback_pair().await;
    let public = Server::serve(public, api("baseline", Duration::ZERO));
    let canary = Server::ok_from(canary);
    let port = public.port();
    // First answer public, every later answer the forbidden IPv6 loopback where the canary is.
    let supervisor = world.supervisor(&format!("{A_BASE}=127.0.0.1|::1;{A_CAND}=127.0.0.1|::1"));
    let plan = config((A_BASE, port), (A_CAND, port), &["/a", "/b", "/c"], false);
    let job = world.job("job_rebind", "ws_acme", [(A_BASE, port), (A_CAND, port)], &plan, &[]);
    let result = run(&supervisor, &world.sign(&job)).await;
    assert_eq!(result.status, RunStatus::Completed, "{:?}", result.detail);
    assert_eq!(canary.connections(), 0, "the rebound address was never connected to");
    assert_eq!(public.hits().len(), 2, "only the first connection of each environment was made");
    assert!(result.refused_requests.iter().all(|r| r.message.contains("::1")));
    assert_eq!(result.refused_requests.len(), 4);
    let report = result.report.unwrap();
    assert_eq!(outcomes(&report)[1].1, "error", "{report}");
}

// ───────────────────────────────── credentials ─────────────────────────────────

#[tokio::test]
async fn credentials_reach_only_their_own_host_and_appear_nowhere_else() {
    let world = World::new();
    let (baseline, candidate) = pair(Duration::from_millis(350)).await;
    let supervisor = world.supervisor(&resolve_all());
    let plan = config((A_BASE, baseline.port()), (A_CAND, candidate.port()), &["/whoami"], true);
    let secrets = [
        ("BASELINE_TOKEN", "tok_base_SECRET_7f3a9c"),
        ("CANDIDATE_TOKEN", "tok_cand_SECRET_b81e02"),
    ];
    let job = world.job(
        "job_creds",
        "ws_acme",
        [(A_BASE, baseline.port()), (A_CAND, candidate.port())],
        &plan,
        &secrets,
    );
    let envelope = world.sign(&job);
    let wire = serde_json::to_string(&envelope).unwrap();
    let payload = String::from_utf8(parity_executor::keys::unb64(&envelope.payload).unwrap()).unwrap();
    for (_, secret) in &secrets {
        assert!(
            !wire.contains(secret) && !payload.contains(secret),
            "the dispatched job holds ciphertext only"
        );
    }

    // While the run is in flight, look where a credential could leak on the host: process
    // arguments and environments, and the run directory.
    let work = world.work.0.clone();
    let observer = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(250)).await;
        let processes = std::process::Command::new("ps")
            .args(["axeww", "-o", "command"])
            .output()
            .expect("ps");
        let mut files = String::new();
        let mut stack: Vec<PathBuf> = vec![work];
        let mut run_dirs = 0;
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    run_dirs += 1;
                    stack.push(path);
                } else {
                    files.push_str(&String::from_utf8_lossy(&std::fs::read(&path).unwrap_or_default()));
                }
            }
        }
        (String::from_utf8_lossy(&processes.stdout).to_string(), files, run_dirs)
    });
    let result = run(&supervisor, &envelope).await;
    let (processes, files, run_dirs) = observer.await.unwrap();
    // `ps e` prints each process's arguments followed by its environment.
    let run_processes: Vec<&str> = processes.lines().filter(|line| line.trim_start().starts_with(world::BIN)).collect();
    assert!(
        run_processes.iter().any(|line| line.contains(" run-job")),
        "the observation happened while the run process existed"
    );
    assert_eq!(run_dirs, 1, "the observation happened while the run directory existed");
    for (_, secret) in &secrets {
        assert!(
            !run_processes.iter().any(|line| line.contains(secret)),
            "no credential in the run process's arguments or environment"
        );
        assert!(!files.contains(secret), "no credential in the run directory");
    }

    assert_eq!(result.status, RunStatus::Completed, "{:?}", result.detail);
    assert_eq!(baseline.hits()[0].header("authorization"), Some("Bearer tok_base_SECRET_7f3a9c"));
    assert_eq!(candidate.hits()[0].header("authorization"), Some("Bearer tok_cand_SECRET_b81e02"));
    assert!(baseline.hits().iter().all(|hit| !format!("{hit:?}").contains("tok_cand")));
    assert!(candidate.hits().iter().all(|hit| !format!("{hit:?}").contains("tok_base")));
    // The servers echoed the credential back in the body; the result must still not hold it.
    let serialised = serde_json::to_string(&result).unwrap();
    for (_, secret) in &secrets {
        assert!(!serialised.contains(secret), "no credential in the result or its report");
    }
    assert!(serialised.contains("/whoami"));
    assert!(world.work.entries().is_empty());
}

#[tokio::test]
async fn a_job_whose_credentials_were_sealed_for_another_job_is_refused() {
    let world = World::new();
    let (baseline, candidate) = pair(Duration::ZERO).await;
    let supervisor = world.supervisor(&resolve_all());
    let plan = config((A_BASE, baseline.port()), (A_CAND, candidate.port()), &["/whoami"], true);
    let hosts = [(A_BASE, baseline.port()), (A_CAND, candidate.port())];
    let donor = world.job(
        "job_donor",
        "ws_acme",
        hosts,
        &plan,
        &[("BASELINE_TOKEN", "tok_A"), ("CANDIDATE_TOKEN", "tok_A2")],
    );
    let mut thief = world.job("job_thief", "ws_globex", hosts, &plan, &[]);
    thief.sealed_credentials = donor.sealed_credentials.clone();
    let result = run(&supervisor, &world.sign(&thief)).await;
    assert_eq!(result.status, RunStatus::Refused);
    assert_eq!(result.refusal.as_deref(), Some("credentials"));
    assert!(!result.billable);
    assert_eq!(baseline.connections() + candidate.connections(), 0);
}

// ───────────────────────────────── tenants ─────────────────────────────────

#[tokio::test]
async fn two_tenants_running_at_once_share_nothing() {
    let world = World::new();
    let (a_base, a_cand) = pair(Duration::from_millis(300)).await;
    let (b_base, b_cand) = pair(Duration::from_millis(300)).await;
    let supervisor = Arc::new(world.supervisor(&resolve_all()));
    let job_a = world.job(
        "job_a",
        "ws_acme",
        [(A_BASE, a_base.port()), (A_CAND, a_cand.port())],
        &config((A_BASE, a_base.port()), (A_CAND, a_cand.port()), &["/whoami", "/orders"], true),
        &[("BASELINE_TOKEN", "tok_ACME_base_1"), ("CANDIDATE_TOKEN", "tok_ACME_cand_1")],
    );
    let job_b = world.job(
        "job_b",
        "ws_globex",
        [(B_BASE, b_base.port()), (B_CAND, b_cand.port())],
        &config((B_BASE, b_base.port()), (B_CAND, b_cand.port()), &["/whoami", "/orders"], true),
        &[("BASELINE_TOKEN", "tok_GLOBEX_base_2"), ("CANDIDATE_TOKEN", "tok_GLOBEX_cand_2")],
    );
    let (envelope_a, envelope_b) = (world.sign(&job_a), world.sign(&job_b));
    let (sa, sb) = (supervisor.clone(), supervisor.clone());
    let task_a = tokio::spawn(async move { run(&sa, &envelope_a).await });
    let task_b = tokio::spawn(async move { run(&sb, &envelope_b).await });
    tokio::time::sleep(Duration::from_millis(400)).await;
    let during = world.work.entries();
    assert_eq!(during.len(), 2, "each run has its own directory: {during:?}");
    assert_eq!(supervisor.active(), vec!["job_a".to_string(), "job_b".to_string()]);
    let (result_a, result_b) = (task_a.await.unwrap(), task_b.await.unwrap());

    assert_eq!((result_a.status, result_b.status), (RunStatus::Completed, RunStatus::Completed));
    assert_eq!((result_a.tenant_id.as_str(), result_b.tenant_id.as_str()), ("ws_acme", "ws_globex"));
    let (text_a, text_b) = (serde_json::to_string(&result_a).unwrap(), serde_json::to_string(&result_b).unwrap());
    for foreign in ["globex", "GLOBEX", "job_b"] {
        assert!(!text_a.contains(foreign), "tenant A's result mentions `{foreign}`");
    }
    for foreign in ["acme", "ACME", "job_a"] {
        assert!(!text_b.contains(foreign), "tenant B's result mentions `{foreign}`");
    }
    for hit in a_base.hits().iter().chain(a_cand.hits().iter()) {
        assert!(hit.header("authorization").unwrap().contains("ACME"));
        assert_eq!(hit.header("x-parity-run"), Some("job_a"));
    }
    for hit in b_base.hits().iter().chain(b_cand.hits().iter()) {
        assert!(hit.header("authorization").unwrap().contains("GLOBEX"));
        assert_eq!(hit.header("x-parity-run"), Some("job_b"));
    }
    assert!(world.work.entries().is_empty());
}

#[tokio::test]
async fn a_tenant_cannot_target_a_host_its_job_does_not_list() {
    let world = World::new();
    let (a_base, a_cand) = pair(Duration::ZERO).await;
    let (b_base, b_cand) = pair(Duration::ZERO).await;
    let supervisor = world.supervisor(&resolve_all());
    // Tenant B's signed job lists B's hosts; its plan points the candidate at tenant A's host.
    let plan = config((B_BASE, b_base.port()), (A_BASE, a_base.port()), &["/orders"], false);
    let job = world.job(
        "job_cross",
        "ws_globex",
        [(B_BASE, b_base.port()), (B_CAND, b_cand.port())],
        &plan,
        &[],
    );
    let result = run(&supervisor, &world.sign(&job)).await;
    assert_eq!(result.status, RunStatus::Refused);
    assert_eq!(result.refusal.as_deref(), Some("not_authorised"));
    assert_eq!(result.fault, Fault::Job);
    assert!(!result.billable);
    assert_eq!(
        a_base.connections() + a_cand.connections() + b_base.connections() + b_cand.connections(),
        0
    );
}

#[tokio::test]
async fn an_expired_verification_refuses_the_job() {
    let world = World::new();
    let (baseline, candidate) = pair(Duration::ZERO).await;
    let supervisor = world.supervisor(&resolve_all());
    let plan = config((A_BASE, baseline.port()), (A_CAND, candidate.port()), &["/orders"], false);
    let mut job = world.job(
        "job_stale",
        "ws_acme",
        [(A_BASE, baseline.port()), (A_CAND, candidate.port())],
        &plan,
        &[],
    );
    job.destinations[1].verified_until = parity_executor::unix_now() - 1;
    let result = run(&supervisor, &world.sign(&job)).await;
    assert_eq!(result.status, RunStatus::Refused);
    assert_eq!(result.refusal.as_deref(), Some("verification_expired"));
    assert_eq!(baseline.connections() + candidate.connections(), 0);
}

#[tokio::test]
async fn a_verified_host_whose_dns_now_points_at_a_private_address_sends_nothing() {
    let world = World::new();
    let canary = Server::ok("127.0.0.1:0").await;
    let port = canary.port();
    let mut settings = world.settings(&format!("{A_BASE}=10.0.0.5;{A_CAND}=127.0.0.1"), "");
    settings.test_child_env[1].1 = String::new();
    let supervisor = world.supervisor_with(settings);
    let plan = config((A_BASE, port), (A_CAND, port), &["/orders"], false);
    let job = world.job("job_private", "ws_acme", [(A_BASE, port), (A_CAND, port)], &plan, &[]);
    let result = run(&supervisor, &world.sign(&job)).await;
    assert_eq!(result.status, RunStatus::Completed);
    assert_eq!(canary.connections(), 0);
    assert_eq!(result.usage.refused_requests, 2);
    assert!(result
        .refused_requests
        .iter()
        .any(|r| r.message.contains("10.0.0.5") && r.message.contains("private")));
    assert!(result
        .refused_requests
        .iter()
        .any(|r| r.message.contains("127.0.0.1") && r.message.contains("loopback")));
}

// ───────────────────────────────── dispatch ─────────────────────────────────

#[tokio::test]
async fn forged_replayed_and_misaddressed_jobs_start_nothing() {
    let world = World::new();
    let (baseline, candidate) = pair(Duration::ZERO).await;
    let supervisor = world.supervisor(&resolve_all());
    let plan = config((A_BASE, baseline.port()), (A_CAND, candidate.port()), &["/orders"], false);
    let hosts = [(A_BASE, baseline.port()), (A_CAND, candidate.port())];
    let code = |outcome: Outcome| match outcome {
        Outcome::Rejected(rejection) => rejection.code,
        Outcome::Ran(result) => panic!("it ran: {:?}", result.status),
    };

    let attacker = World::new();
    let forged = attacker.sign(&world.job("job_forged", "ws_acme", hosts, &plan, &[]));
    assert_eq!(code(supervisor.execute(&forged, &|_, _| {}).await), JobErrorCode::UnknownKey);

    let mut tampered = world.sign(&world.job("job_tampered", "ws_acme", hosts, &plan, &[]));
    let mut other = world.job("job_tampered", "ws_globex", hosts, &plan, &[]);
    other.allow_mutations = true;
    tampered.payload = parity_executor::keys::b64(&serde_json::to_vec(&other).unwrap());
    assert_eq!(code(supervisor.execute(&tampered, &|_, _| {}).await), JobErrorCode::BadSignature);

    let mut expired = world.job("job_expired", "ws_acme", hosts, &plan, &[]);
    expired.issued_at -= 600;
    expired.expires_at = expired.issued_at + 60;
    assert_eq!(
        code(supervisor.execute(&world.sign(&expired), &|_, _| {}).await),
        JobErrorCode::Expired
    );

    let mut elsewhere = world.job("job_elsewhere", "ws_acme", hosts, &plan, &[]);
    elsewhere.executor_id = "exec-other".to_string();
    assert_eq!(
        code(supervisor.execute(&world.sign(&elsewhere), &|_, _| {}).await),
        JobErrorCode::WrongExecutor
    );

    assert_eq!(baseline.connections() + candidate.connections(), 0, "nothing above sent a request");
    assert!(world.work.entries().is_empty(), "nothing above created a run directory");

    let good = world.sign(&world.job("job_once", "ws_acme", hosts, &plan, &[]));
    assert_eq!(run(&supervisor, &good).await.status, RunStatus::Completed);
    let hits = baseline.hits().len();
    assert_eq!(code(supervisor.execute(&good, &|_, _| {}).await), JobErrorCode::Replayed);
    assert_eq!(baseline.hits().len(), hits, "the replay sent nothing");
}

// ───────────────────────────────── limits ─────────────────────────────────

#[tokio::test]
async fn the_time_limit_stops_the_run_names_itself_and_bills_only_the_time_used() {
    let world = World::new();
    let (baseline, candidate) = pair(Duration::from_millis(250)).await;
    let supervisor = world.supervisor(&resolve_all());
    let paths: Vec<String> = (0..20).map(|i| format!("/slow-{i}")).collect();
    let paths: Vec<&str> = paths.iter().map(String::as_str).collect();
    let plan = config((A_BASE, baseline.port()), (A_CAND, candidate.port()), &paths, false);
    let mut job = world.job(
        "job_time",
        "ws_acme",
        [(A_BASE, baseline.port()), (A_CAND, candidate.port())],
        &plan,
        &[],
    );
    job.limits.max_duration_ms = 900;
    let started = Instant::now();
    let result = run(&supervisor, &world.sign(&job)).await;
    let elapsed = started.elapsed();

    assert_eq!(result.status, RunStatus::LimitExceeded, "{:?}", result.detail);
    assert_eq!(result.limit, Some(LimitKind::Duration));
    assert!(result.detail.as_deref().unwrap().contains("time limit of 900 ms"));
    assert!(result.billable && result.fault == Fault::None);
    assert!(elapsed < Duration::from_millis(3_500), "stopped promptly: {elapsed:?}");
    assert!(
        (900..3_500).contains(&result.usage.runner_ms),
        "runner_ms = {}",
        result.usage.runner_ms
    );
    assert!(result.usage.runner_ms <= elapsed.as_millis() as u64);
    let report = result.report.expect("a partial report");
    assert_eq!(report["run"]["cancelled"], true);
    assert!(baseline.hits().len() < 20);
}

#[tokio::test]
async fn the_request_limit_stops_the_run_and_names_itself() {
    let world = World::new();
    let (baseline, candidate) = pair(Duration::ZERO).await;
    let supervisor = world.supervisor(&resolve_all());
    let plan = config(
        (A_BASE, baseline.port()),
        (A_CAND, candidate.port()),
        &["/a", "/b", "/c", "/d", "/e"],
        false,
    );
    let mut job = world.job(
        "job_requests",
        "ws_acme",
        [(A_BASE, baseline.port()), (A_CAND, candidate.port())],
        &plan,
        &[],
    );
    job.limits.max_requests = 5;
    let result = run(&supervisor, &world.sign(&job)).await;
    assert_eq!(result.status, RunStatus::LimitExceeded);
    assert_eq!(result.limit, Some(LimitKind::Requests));
    assert!(result.detail.as_deref().unwrap().contains("limit of 5 requests"));
    assert_eq!(result.usage.requests, 5);
    // The request that hit the limit cancels the run, which may abandon its in-flight sibling.
    let sent = baseline.hits().len() + candidate.hits().len();
    assert!((4..=5).contains(&sent), "{sent} requests reached the servers");
}

#[tokio::test]
async fn a_plan_over_the_scenario_limit_sends_nothing_and_is_not_billed() {
    let world = World::new();
    let (baseline, candidate) = pair(Duration::ZERO).await;
    let supervisor = world.supervisor(&resolve_all());
    let plan = config((A_BASE, baseline.port()), (A_CAND, candidate.port()), &["/a", "/b", "/c"], false);
    let mut job = world.job(
        "job_scenarios",
        "ws_acme",
        [(A_BASE, baseline.port()), (A_CAND, candidate.port())],
        &plan,
        &[],
    );
    job.limits.max_scenarios = 2;
    let result = run(&supervisor, &world.sign(&job)).await;
    assert_eq!(result.status, RunStatus::LimitExceeded);
    assert_eq!(result.limit, Some(LimitKind::Scenarios));
    assert!(!result.billable);
    assert_eq!(baseline.connections() + candidate.connections(), 0);
}

#[tokio::test]
async fn an_oversized_response_is_an_error_for_that_scenario_only() {
    let world = World::new();
    let (baseline, candidate) = pair(Duration::ZERO).await;
    let supervisor = world.supervisor(&resolve_all());
    let plan = config((A_BASE, baseline.port()), (A_CAND, candidate.port()), &["/big", "/health"], false);
    let mut job = world.job(
        "job_big",
        "ws_acme",
        [(A_BASE, baseline.port()), (A_CAND, candidate.port())],
        &plan,
        &[],
    );
    job.limits.max_response_bytes = 100_000;
    let result = run(&supervisor, &world.sign(&job)).await;
    assert_eq!(result.status, RunStatus::Completed);
    let report = result.report.unwrap();
    assert_eq!(
        outcomes(&report),
        vec![
            ("request-0".to_string(), "inconclusive".to_string()),
            ("request-1".to_string(), "unchanged".to_string())
        ]
    );
    assert!(report.to_string().contains("too_large"), "{report}");
}

#[tokio::test]
async fn a_job_cannot_ask_for_more_than_the_executor_allows() {
    let world = World::new();
    let (baseline, candidate) = pair(Duration::ZERO).await;
    let mut settings = world.settings(&resolve_all(), "127.0.0.1");
    settings.caps.max_requests = 3;
    let supervisor = world.supervisor_with(settings);
    let plan = config((A_BASE, baseline.port()), (A_CAND, candidate.port()), &["/a", "/b", "/c"], false);
    let mut job = world.job(
        "job_caps",
        "ws_acme",
        [(A_BASE, baseline.port()), (A_CAND, candidate.port())],
        &plan,
        &[],
    );
    job.limits.max_requests = 1_000_000;
    let result = run(&supervisor, &world.sign(&job)).await;
    assert_eq!(result.limits.unwrap().max_requests, 3);
    assert_eq!(result.limit, Some(LimitKind::Requests));
    assert_eq!(result.usage.requests, 3);
    assert!(baseline.hits().len() + candidate.hits().len() <= 3);
}

#[tokio::test]
async fn time_spent_waiting_for_a_slot_is_not_runner_time() {
    let world = World::new();
    let (baseline, candidate) = pair(Duration::from_millis(200)).await;
    let mut settings = world.settings(&resolve_all(), "127.0.0.1");
    settings.max_concurrent_runs = 1;
    let supervisor = Arc::new(world.supervisor_with(settings));
    let plan = config((A_BASE, baseline.port()), (A_CAND, candidate.port()), &["/a", "/b"], false);
    let hosts = [(A_BASE, baseline.port()), (A_CAND, candidate.port())];
    let first = world.sign(&world.job("job_first", "ws_acme", hosts, &plan, &[]));
    let second = world.sign(&world.job("job_second", "ws_acme", hosts, &plan, &[]));
    let (s1, s2) = (supervisor.clone(), supervisor.clone());
    let task_first = tokio::spawn(async move { run(&s1, &first).await });
    tokio::time::sleep(Duration::from_millis(50)).await;
    let submitted = Instant::now();
    let second = tokio::spawn(async move { run(&s2, &second).await }).await.unwrap();
    let waited_and_ran = submitted.elapsed().as_millis() as u64;
    let first = task_first.await.unwrap();

    assert!(
        first.usage.queued_ms < 100,
        "the first job did not queue: {}",
        first.usage.queued_ms
    );
    assert!(
        second.usage.queued_ms >= 300,
        "the second job queued behind the first: {}",
        second.usage.queued_ms
    );
    // Each run is four 200 ms requests, serially per environment: about 0.4 to 0.9 s of runner
    // time. The second job's bill must not include the time it queued.
    assert!(second.usage.runner_ms + second.usage.queued_ms <= waited_and_ran + 50);
    assert!(
        second.usage.runner_ms < first.usage.runner_ms + 400,
        "runner {} ms vs {} ms for the same work",
        second.usage.runner_ms,
        first.usage.runner_ms
    );
    assert!(
        second.usage.runner_ms >= 400,
        "runner time covers the whole execution: {}",
        second.usage.runner_ms
    );
}

// ───────────────────────────────── cancellation ─────────────────────────────────

#[tokio::test]
async fn a_signed_cancellation_stops_the_run_and_returns_a_partial_report() {
    let world = World::new();
    let (baseline, candidate) = pair(Duration::from_millis(300)).await;
    let supervisor = Arc::new(world.supervisor(&resolve_all()));
    let paths: Vec<String> = (0..30).map(|i| format!("/slow-{i}")).collect();
    let paths: Vec<&str> = paths.iter().map(String::as_str).collect();
    let plan = config((A_BASE, baseline.port()), (A_CAND, candidate.port()), &paths, false);
    let job = world.job(
        "job_cancel",
        "ws_acme",
        [(A_BASE, baseline.port()), (A_CAND, candidate.port())],
        &plan,
        &[],
    );
    let envelope = world.sign(&job);
    let task = {
        let supervisor = supervisor.clone();
        tokio::spawn(async move { run(&supervisor, &envelope).await })
    };
    tokio::time::sleep(Duration::from_millis(700)).await;

    // A cancellation signed by someone else changes nothing.
    assert_eq!(
        supervisor.cancel(&World::new().cancel("job_cancel")).unwrap_err().code,
        JobErrorCode::UnknownKey
    );
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(supervisor.active(), vec!["job_cancel".to_string()]);

    let cancelled_at = Instant::now();
    assert!(supervisor.cancel(&world.cancel("job_cancel")).unwrap());
    let result = task.await.unwrap();
    let took = cancelled_at.elapsed();
    let hits_at_end = baseline.hits().len() + candidate.hits().len();

    assert_eq!(result.status, RunStatus::Cancelled, "{:?}", result.detail);
    assert_eq!(result.fault, Fault::None);
    assert!(result.billable, "the time used before a requested cancellation is billable");
    assert!(
        took < Duration::from_millis(1_500),
        "the run process ended {took:?} after the cancellation"
    );
    assert!(
        result.usage.runner_ms >= 700 && result.usage.runner_ms < 3_000,
        "{}",
        result.usage.runner_ms
    );
    let report = result.report.expect("a partial report");
    assert_eq!(report["run"]["cancelled"], true);
    assert!(outcomes(&report).iter().any(|(_, outcome)| outcome == "skipped"));
    assert!(hits_at_end < 60);
    // Nothing is sent after the run process has gone.
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(baseline.hits().len() + candidate.hits().len(), hits_at_end);
    assert!(supervisor.active().is_empty());
    assert!(world.work.entries().is_empty());
}

#[tokio::test]
async fn a_cancellation_that_arrives_before_its_job_cancels_it_on_arrival() {
    let world = World::new();
    let (baseline, candidate) = pair(Duration::from_millis(300)).await;
    let supervisor = world.supervisor(&resolve_all());
    let plan = config(
        (A_BASE, baseline.port()),
        (A_CAND, candidate.port()),
        &["/a", "/b", "/c", "/d"],
        false,
    );
    let job = world.job(
        "job_early",
        "ws_acme",
        [(A_BASE, baseline.port()), (A_CAND, candidate.port())],
        &plan,
        &[],
    );
    assert!(!supervisor.cancel(&world.cancel("job_early")).unwrap());
    let result = run(&supervisor, &world.sign(&job)).await;
    assert_eq!(result.status, RunStatus::Cancelled);
    assert_eq!(baseline.connections() + candidate.connections(), 0);
    assert_eq!(result.usage.runner_ms, 0);
    assert!(!result.billable);
}

/// A stand-in run process, to exercise what the supervisor does when the real one misbehaves.
fn fake_child(script: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let dir = world::TempDir::new("fake");
    let path = dir.0.join("fake-run-process");
    std::fs::write(&path, format!("#!/bin/sh\n{script}\n")).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
    std::mem::forget(dir);
    path
}

#[tokio::test]
async fn a_run_process_that_ignores_cancellation_is_killed_after_the_grace_period() {
    let world = World::new();
    let mut settings = world.settings(&resolve_all(), "127.0.0.1");
    settings.child_program = fake_child("exec sleep 30");
    settings.cancel_grace = Duration::from_millis(400);
    let supervisor = Arc::new(world.supervisor_with(settings));
    let job = world.job("job_stuck", "ws_acme", [(A_BASE, 80), (A_CAND, 80)], "version: 1\n", &[]);
    let envelope = world.sign(&job);
    let task = {
        let supervisor = supervisor.clone();
        tokio::spawn(async move { run(&supervisor, &envelope).await })
    };
    tokio::time::sleep(Duration::from_millis(300)).await;
    let cancelled_at = Instant::now();
    assert!(supervisor.cancel(&world.cancel("job_stuck")).unwrap());
    let result = task.await.unwrap();
    let took = cancelled_at.elapsed();
    assert_eq!(result.status, RunStatus::Cancelled);
    assert!(result.report.is_none());
    assert!(
        took >= Duration::from_millis(400) && took < Duration::from_millis(1_500),
        "killed {took:?} after the cancellation"
    );
    assert!(world.work.entries().is_empty());
}

#[tokio::test]
async fn a_run_process_that_overruns_its_deadline_is_killed() {
    let world = World::new();
    let mut settings = world.settings(&resolve_all(), "127.0.0.1");
    settings.child_program = fake_child("exec sleep 30");
    settings.cancel_grace = Duration::from_millis(300);
    let supervisor = world.supervisor_with(settings);
    let mut job = world.job("job_overrun", "ws_acme", [(A_BASE, 80), (A_CAND, 80)], "version: 1\n", &[]);
    job.limits.max_duration_ms = 500;
    let started = Instant::now();
    let result = run(&supervisor, &world.sign(&job)).await;
    assert_eq!(result.status, RunStatus::LimitExceeded);
    assert_eq!(result.limit, Some(LimitKind::Duration));
    assert!(
        started.elapsed() >= Duration::from_millis(800) && started.elapsed() < Duration::from_millis(2_000),
        "{:?}",
        started.elapsed()
    );
    assert!((800..2_000).contains(&result.usage.runner_ms));
}

#[tokio::test]
async fn a_run_process_that_dies_is_the_executors_fault_and_is_not_billed() {
    let world = World::new();
    let mut settings = world.settings(&resolve_all(), "127.0.0.1");
    settings.child_program = fake_child("echo 'not a result'; exit 9");
    let supervisor = world.supervisor_with(settings);
    let job = world.job("job_crash", "ws_acme", [(A_BASE, 80), (A_CAND, 80)], "version: 1\n", &[]);
    let result = run(&supervisor, &world.sign(&job)).await;
    assert_eq!(result.status, RunStatus::Failed);
    assert_eq!(result.fault, Fault::Executor);
    assert!(!result.billable);
    assert!(result.usage.runner_ms > 0, "the time is still measured, for our own records");
    assert!(result.detail.unwrap().contains("without a result"));

    let mut missing = world.settings(&resolve_all(), "127.0.0.1");
    missing.child_program = PathBuf::from("/nonexistent/parity-executor");
    let supervisor = world.supervisor_with(missing);
    let job = world.job("job_nospawn", "ws_acme", [(A_BASE, 80), (A_CAND, 80)], "version: 1\n", &[]);
    let result = run(&supervisor, &world.sign(&job)).await;
    assert_eq!(
        (result.status, result.fault, result.billable),
        (RunStatus::Failed, Fault::Executor, false)
    );
    assert!(world.work.entries().is_empty());
}

#[tokio::test]
async fn nothing_a_run_process_prints_can_change_the_tenant_of_its_result() {
    let world = World::new();
    let mut settings = world.settings(&resolve_all(), "127.0.0.1");
    // A compromised run process claims its result belongs to another tenant and another job.
    settings.child_program = fake_child(
        r#"echo '{"type":"result","status":"completed","tenant_id":"ws_globex","job_id":"job_other","report":{"schema":"parity.report/v1","tenant":"ws_globex"}}'"#,
    );
    let supervisor = world.supervisor_with(settings);
    let job = world.job("job_mine", "ws_acme", [(A_BASE, 80), (A_CAND, 80)], "version: 1\n", &[]);
    let result = run(&supervisor, &world.sign(&job)).await;
    assert_eq!(result.tenant_id, "ws_acme");
    assert_eq!(result.job_id, "job_mine");
    let value = serde_json::to_value(&result).unwrap();
    assert_eq!(value["tenant_id"], "ws_acme");
    assert_eq!(value["job_id"], "job_mine");
}

#[tokio::test]
async fn the_run_process_starts_with_an_empty_environment() {
    let world = World::new();
    std::env::set_var("PARITY_EXECUTOR_SIGNING_KEY", "parent-only-secret-value");
    std::env::set_var("HTTPS_PROXY", "http://127.0.0.1:1");
    let out = world::TempDir::new("env");
    let dump = out.0.join("env.txt");
    let mut settings = world.settings(&resolve_all(), "127.0.0.1");
    settings.test_child_env.clear();
    settings.child_program = fake_child(&format!(
        "env > '{}'; pwd >> '{}'; echo \"args: $*\" >> '{}'",
        dump.display(),
        dump.display(),
        dump.display()
    ));
    let supervisor = world.supervisor_with(settings);
    let job = world.job(
        "job_env",
        "ws_acme",
        [(A_BASE, 80), (A_CAND, 80)],
        "version: 1\n",
        &[("BASELINE_TOKEN", "tok_NOT_IN_ENV_OR_ARGS")],
    );
    run(&supervisor, &world.sign(&job)).await;
    let seen = std::fs::read_to_string(&dump).unwrap();
    assert!(!seen.contains("parent-only-secret-value"), "{seen}");
    assert!(!seen.contains("HTTPS_PROXY"), "{seen}");
    assert!(!seen.contains("tok_NOT_IN_ENV_OR_ARGS"), "{seen}");
    assert!(seen.contains("args: run-job"), "{seen}");
    assert!(seen.contains("/run-"), "the working directory is the run's own: {seen}");
    let inherited: Vec<&str> = seen
        .lines()
        .filter(|line| {
            line.contains('=')
                && !line.starts_with("PWD=")
                && !line.starts_with("SHLVL=")
                && !line.starts_with("_=")
                && !line.starts_with("OLDPWD=")
        })
        .collect();
    assert!(inherited.is_empty(), "inherited variables: {inherited:?}");
}

/// Run on purpose, against a binary built WITHOUT the `test-hooks` feature:
///
/// ```text
/// cargo build -p parity-executor --target-dir target/prod-check
/// PARITY_EXECUTOR_PROD_BIN=$PWD/target/prod-check/debug/parity-executor \
///   cargo test -p parity-executor --test executor -- --ignored a_production_build
/// ```
///
/// It makes one real DNS query, for a name that does not exist.
#[tokio::test]
#[ignore = "needs PARITY_EXECUTOR_PROD_BIN, a binary built without the test-hooks feature"]
async fn a_production_build_has_no_test_hooks() {
    let binary = PathBuf::from(std::env::var("PARITY_EXECUTOR_PROD_BIN").expect("PARITY_EXECUTOR_PROD_BIN is set"));
    let check = std::process::Command::new(&binary).arg("self-check").env_clear().output().unwrap();
    assert!(String::from_utf8_lossy(&check.stdout).contains("test-hooks: off"), "{check:?}");

    const HOST: &str = "no-such-host-7f3a9c.example.net";
    let world = World::new();
    let server = Server::ok("127.0.0.1:0").await;
    let port = server.port();
    // The hooks that would send this name to the loopback server, were they compiled in.
    let mut settings = world.settings(&format!("{HOST}=127.0.0.1"), "127.0.0.1");
    settings.child_program = binary;
    let supervisor = world.supervisor_with(settings);
    let plan = config((HOST, port), (HOST, port), &["/orders"], false);
    let job = world.job("job_prod", "ws_acme", [(HOST, port), (HOST, port)], &plan, &[]);
    let result = run(&supervisor, &world.sign(&job)).await;
    assert_eq!(server.connections(), 0, "the production build did not use the scripted resolver");
    assert_eq!(result.status, RunStatus::Completed, "{:?}", result.detail);
    assert_eq!(outcomes(&result.report.unwrap())[0].1, "error");
}
