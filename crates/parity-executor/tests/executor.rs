//! Whole runs through the real `parity-executor` binary: signed job in, one process per run,
//! result out. No cloud resource is involved; every server is on loopback (see `tests/guard.rs`
//! for how a loopback server stands in for a public one).

mod support;
#[path = "support/world.rs"]
mod world;

use parity_executor::child::{CredentialCheckNote, PLAN_READ_LIMIT};
use parity_executor::job::JobErrorCode;
use parity_executor::limits::LimitKind;
use parity_executor::probe::ProbeFailure;
use parity_executor::supervisor::{Fault, Outcome, ProbeOutcome, ProbeResult, RunStatus};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use support::{loopback_pair, Reply, Server, TlsServer};
use world::{
    assert_accounted, assert_only_own_credentials, config, config_of, outcomes, run, World, CHALLENGE_ID, CHALLENGE_PATH, EXECUTOR,
};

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
    // Two scenarios on two environments, and whatever the mandatory credential preflight read
    // before them: every request counted is one a server saw, within the job's limit.
    assert_accounted(&result, baseline.hits().len() + candidate.hits().len(), 4);
    let report = result.report.clone().expect("a report");
    assert!(report.get("preflight").is_none(), "the preflight found nothing to stop for");
    // This plan's reads are ones the check can use: the result does not say it asked nothing.
    assert_eq!(result.credential_check, None);
    assert_eq!(report["schema"], "parity.report/v1");
    assert_eq!(report["run"]["cancelled"], false);
    assert_eq!(
        outcomes(&report),
        vec![
            ("request-0".to_string(), "changed".to_string()),
            ("request-1".to_string(), "unchanged".to_string())
        ]
    );
    // Each environment was asked for each scenario's path, for nothing the plan does not name,
    // and every request says which run it belongs to.
    for server in [&baseline, &candidate] {
        let hits = server.hits();
        for path in ["/orders", "/health"] {
            assert!(hits.iter().any(|hit| hit.path == path), "{path} was not requested");
        }
        assert!(hits
            .iter()
            .all(|hit| hit.method == "GET" && (hit.path == "/orders" || hit.path == "/health")));
        assert!(hits.iter().all(|hit| hit.header("x-parity-run") == Some("job_e2e")));
    }
    assert!(
        world.work.entries().is_empty(),
        "the run directory is gone: {:?}",
        world.work.entries()
    );
}

#[tokio::test]
async fn the_report_carries_what_the_job_asked_for_and_no_more_of_what_the_apis_returned() {
    use parity_executor::job::Disclosure;
    let world = World::new();
    let (baseline, candidate) = pair(Duration::ZERO).await;
    let supervisor = world.supervisor(&resolve_all());
    let plan = config(
        (A_BASE, baseline.port()),
        (A_CAND, candidate.port()),
        &["/orders", "/health"],
        false,
    );
    let mut verdicts = Vec::new();
    for (name, share) in [
        ("full", Disclosure::Full),
        ("differences", Disclosure::Differences),
        ("outline", Disclosure::Outline),
    ] {
        let mut job = world.job(
            &format!("job_share_{name}"),
            "ws_acme",
            [(A_BASE, baseline.port()), (A_CAND, candidate.port())],
            &plan,
            &[],
        );
        job.share = share;
        let result = run(&supervisor, &world.sign(&job)).await;
        assert_eq!(result.status, RunStatus::Completed, "{name}: {:?}", result.detail);
        let report = result.report.expect("a report");
        // The report says which copy it is.
        assert_eq!(report["run"]["shared"], name);
        verdicts.push(outcomes(&report));

        // `/orders` differs in one member: 42 on the baseline, 41 on the candidate.
        let changed = &report["scenarios"][0]["steps"][0];
        let difference = &changed["differences"][0];
        assert_eq!(difference["path"], "$.total", "{name}: {difference}");
        let bodies = [&changed["baseline"]["response"]["body"], &changed["candidate"]["response"]["body"]];
        let values = (&difference["baseline"], &difference["candidate"]);
        let withheld = &changed["baseline"]["response"]["withheld"];
        match share {
            Disclosure::Full => {
                // The whole exchange, as the engine redacted it.
                assert_eq!(*bodies[0], serde_json::json!({"total": 42}));
                assert_eq!(*bodies[1], serde_json::json!({"total": 41}));
                assert_eq!(values, (&serde_json::json!(42), &serde_json::json!(41)));
                assert_ne!(*withheld, true);
            }
            Disclosure::Differences => {
                // What differed, with the differing values; not the bodies they were found in.
                assert!(bodies.iter().all(|body| body.is_null()), "{name}: {changed}");
                assert_eq!(*withheld, true, "the report says a body was kept back");
                assert_eq!(values, (&serde_json::json!(42), &serde_json::json!(41)));
            }
            Disclosure::Outline => {
                // Where it differed, and no value either environment returned.
                assert!(bodies.iter().all(|body| body.is_null()), "{name}: {changed}");
                assert_eq!(*withheld, true);
                let hidden = serde_json::json!(parity_engine::redact::REDACTED);
                assert_eq!(values, (&hidden, &hidden));
                // (Compared member by member: the step also holds a port and timings, which
                // can contain any two digits by chance.)
                assert!(difference["delta"].is_null(), "{name}: {difference}");
                assert_eq!(difference["redacted"], true);
            }
        }
    }
    // The verdicts do not depend on how much is returned.
    assert_eq!(verdicts[0], verdicts[1]);
    assert_eq!(verdicts[0], verdicts[2]);
    assert_eq!(
        verdicts[0],
        vec![
            ("request-0".to_string(), "changed".to_string()),
            ("request-1".to_string(), "unchanged".to_string())
        ]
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
    let report = result.report.clone().unwrap();
    assert_eq!(outcomes(&report), vec![("request-0".to_string(), "unchanged".to_string())]);
    assert!(report.to_string().contains("\"status\":302"), "the 302 is what was compared");
    // The scenario's read on each environment, the preflight's reads of the same path, and
    // nothing after any redirect: no request for another path reached either server, and the
    // run counted exactly the requests the servers saw.
    assert_accounted(&result, baseline.hits().len() + candidate.hits().len(), 2);
    assert!(baseline
        .hits()
        .iter()
        .chain(candidate.hits().iter())
        .all(|hit| hit.path == "/moved"));
    assert_eq!(result.usage.refused_requests, 0);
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
    // Whichever request was first on each environment (a read of the preflight, or of a
    // scenario if the preflight sent none) is the only one that got through. Everything after
    // it met the rebound answer and was refused: at least two of the three scenarios on each
    // environment, and every refusal is counted.
    assert!(result.refused_requests.len() >= 4, "{:?}", result.refused_requests);
    assert_eq!(result.usage.refused_requests as usize, result.refused_requests.len());
    // A request refused when its name is resolved is counted as started and as refused: what
    // got through is the difference, and it is exactly what the public server saw.
    assert_eq!(result.usage.requests - result.usage.refused_requests, 2);
    let report = result.report.unwrap();
    let errors = outcomes(&report).iter().filter(|(_, outcome)| outcome == "error").count();
    assert!(errors >= 2, "{report}");
    assert!(
        outcomes(&report).iter().all(|(_, outcome)| outcome != "changed"),
        "nothing was compared with an answer from the forbidden address: {report}"
    );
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
    // Each credential reached its own environment and only that one, and the scenario's own
    // request carried it. (Before the scenario, a request without any credential is allowed:
    // the preflight may ask an operation once that way.)
    assert_only_own_credentials(&baseline.hits(), "tok_base_SECRET_7f3a9c", &["tok_cand"], &["/whoami"]);
    assert_only_own_credentials(&candidate.hits(), "tok_cand_SECRET_b81e02", &["tok_base"], &["/whoami"]);
    // The servers echoed the credential back in the body; the result must still not hold it.
    let serialised = serde_json::to_string(&result).unwrap();
    for (_, secret) in &secrets {
        assert!(!serialised.contains(secret), "no credential in the result or its report");
    }
    assert!(serialised.contains("/whoami"));
    assert!(world.work.entries().is_empty());
}

/// A request as a test server records it, for the tests of the assertion below.
fn seen(path: &str, authorization: Option<&str>) -> support::Hit {
    support::Hit {
        method: "GET".to_string(),
        path: path.to_string(),
        headers: authorization
            .map(|value| ("authorization".to_string(), value.to_string()))
            .into_iter()
            .collect(),
        body: Vec::new(),
        peer: "127.0.0.1:1".parse().unwrap(),
    }
}

#[test]
#[should_panic(expected = "a scenario's own request did not carry this environment's credential")]
fn the_credential_assertion_notices_scenarios_sent_without_the_credential_the_check_was_sent_with() {
    // The credential check asked `/orders` with the credential and once without. Then the two
    // scenarios ran, and their requests went out with no credential at all. Every request is
    // "this environment's credential or none", and one carried it: that is not enough.
    let hits = [
        seen("/orders", Some("Bearer tok_own")),
        seen("/orders", None),
        seen("/whoami", None),
        seen("/orders", None),
    ];
    assert_only_own_credentials(&hits, "tok_own", &["tok_other"], &["/whoami", "/orders"]);
}

#[test]
#[should_panic(expected = "a scenario's own request did not carry this environment's credential")]
fn the_credential_assertion_notices_one_scenario_sent_without_its_credential() {
    let hits = [
        seen("/orders", Some("Bearer tok_own")),
        seen("/whoami", Some("Bearer tok_own")),
        seen("/orders", None),
    ];
    assert_only_own_credentials(&hits, "tok_own", &["tok_other"], &["/whoami", "/orders"]);
}

#[test]
fn the_credential_assertion_accepts_a_check_that_asked_once_without_credentials() {
    // What the engine may do: ask an operation once without credentials, before any scenario.
    let hits = [
        seen("/orders", Some("Bearer tok_own")),
        seen("/orders", None),
        seen("/whoami", Some("Bearer tok_own")),
        seen("/orders", Some("Bearer tok_own")),
    ];
    assert_only_own_credentials(&hits, "tok_own", &["tok_other"], &["/whoami", "/orders"]);
    // A run stopped before any scenario has no scenario request to look at.
    assert_only_own_credentials(&hits[..2], "tok_own", &["tok_other"], &[]);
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
    // Tenant isolation, strictly: every request a tenant's server saw belongs to that tenant's
    // job, carries that environment's own credential or none at all, and holds nothing of the
    // other tenant (its tokens, its host names, its job) and nothing of the tenant's own other
    // environment's token. A request without credentials is allowed before the scenarios (the
    // preflight may send one); a request with anyone else's credential is not, and each
    // scenario's own request carries its environment's.
    for (server, own, job, foreign) in [
        (&a_base, "tok_ACME_base_1", "job_a", ["GLOBEX", "globex", "job_b", "tok_ACME_cand"]),
        (&a_cand, "tok_ACME_cand_1", "job_a", ["GLOBEX", "globex", "job_b", "tok_ACME_base"]),
        (&b_base, "tok_GLOBEX_base_2", "job_b", ["ACME", "acme", "job_a", "tok_GLOBEX_cand"]),
        (&b_cand, "tok_GLOBEX_cand_2", "job_b", ["ACME", "acme", "job_a", "tok_GLOBEX_base"]),
    ] {
        let hits = server.hits();
        assert_only_own_credentials(&hits, own, &foreign, &["/whoami", "/orders"]);
        assert!(hits.iter().all(|hit| hit.header("x-parity-run") == Some(job)));
        for path in ["/whoami", "/orders"] {
            assert!(hits.iter().any(|hit| hit.path == path), "{job}: {path} was not requested");
        }
    }
    // Each run accounts for its own requests and for none of the other's.
    assert_accounted(&result_a, a_base.hits().len() + a_cand.hits().len(), 4);
    assert_accounted(&result_b, b_base.hits().len() + b_cand.hits().len(), 4);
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
    // Every request was refused before a connection: the scenario's on each environment at
    // least, and whatever the preflight tried. Nothing was sent, and every refusal is counted.
    assert!(result.usage.refused_requests >= 2, "{:?}", result.refused_requests);
    assert_eq!(result.usage.refused_requests as usize, result.refused_requests.len());
    assert_eq!(result.usage.requests, result.usage.refused_requests, "nothing got through");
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

// ───────────────────── authorisation expiry, and the mandatory preflight ─────────────────────

#[tokio::test]
async fn a_verification_that_expires_during_a_run_ends_the_run_promptly_and_bills_the_time_used() {
    let world = World::new();
    let (baseline, candidate) = pair(Duration::from_millis(200)).await;
    let supervisor = world.supervisor(&resolve_all());
    let paths: Vec<String> = (0..40).map(|i| format!("/slow-{i}")).collect();
    let paths: Vec<&str> = paths.iter().map(String::as_str).collect();
    let plan = config((A_BASE, baseline.port()), (A_CAND, candidate.port()), &paths, false);
    let mut job = world.job(
        "job_expiring",
        "ws_acme",
        [(A_BASE, baseline.port()), (A_CAND, candidate.port())],
        &plan,
        &[],
    );
    // Valid when the job starts; the candidate's authorisation (a shared-platform host name,
    // say, verified almost eight hours ago) ends within three seconds. The whole plan would
    // take about nine.
    let until = parity_executor::unix_now() + 3;
    job.destinations[1].verified_until = until;
    let started = Instant::now();
    let result = run(&supervisor, &world.sign(&job)).await;
    let elapsed = started.elapsed();

    assert_eq!(result.status, RunStatus::LimitExceeded, "{:?}", result.detail);
    assert_eq!(result.limit, Some(LimitKind::VerificationExpired));
    let detail = result.detail.clone().unwrap();
    assert!(detail.contains("verification of a destination expired during the run"), "{detail}");
    // The customer's to fix (verify again), not the executor's fault; billed for the time used.
    assert_eq!(result.fault, Fault::None);
    assert!(result.billable);
    assert!(elapsed < Duration::from_millis(5_500), "ended promptly: {elapsed:?}");
    assert!(
        (1_500..5_500).contains(&result.usage.runner_ms) && result.usage.runner_ms <= elapsed.as_millis() as u64,
        "runner_ms = {} of {elapsed:?}",
        result.usage.runner_ms
    );
    let report = result.report.expect("a partial report");
    assert_eq!(report["run"]["cancelled"], true);

    // Nothing was sent to either destination after the moment the authorisation ended, and
    // nothing is sent later.
    let sent = baseline.hits().len() + candidate.hits().len();
    assert!(sent > 0 && sent < 60, "{sent} requests were sent");
    // Usage counts what was started: what the servers saw, and at most the one request per
    // environment that was abandoned in flight when the run was stopped.
    let counted = result.usage.requests as usize;
    assert!(
        (sent..=sent + 2).contains(&counted),
        "{counted} counted, {sent} seen by the servers"
    );
    // Whichever notices first ends the run: the guard, refusing the first request after the
    // moment (one refusal), or the run process's own clock (none). Not one refusal per scenario.
    assert!(result.usage.refused_requests <= 1, "{:?}", result.refused_requests);
    assert!(
        parity_executor::unix_now() >= until,
        "the run did not end before the authorisation did"
    );
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(baseline.hits().len() + candidate.hits().len(), sent);
    assert!(world.work.entries().is_empty());
}

#[tokio::test]
async fn credentials_an_environment_rejects_stop_the_run_before_any_scenario_and_only_that_time_is_billed() {
    let world = World::new();
    // The baseline wants its own token; the candidate accepts anything.
    let guarded: support::Handler = Arc::new(|hit| {
        if hit.header("authorization") == Some("Bearer tok_base_RIGHT_1234") {
            Reply::json(200, "{\"ok\":true}")
        } else {
            Reply::json(401, "{\"error\":\"unauthorized\"}")
        }
    });
    let baseline = Server::start("127.0.0.1:0", guarded).await;
    let candidate = Server::ok("127.0.0.1:0").await;
    let supervisor = world.supervisor(&resolve_all());
    let paths: Vec<String> = (0..25).map(|i| format!("/orders/{i}")).collect();
    let paths: Vec<&str> = paths.iter().map(String::as_str).collect();
    let plan = config((A_BASE, baseline.port()), (A_CAND, candidate.port()), &paths, true);
    let job = world.job(
        "job_bad_creds",
        "ws_acme",
        [(A_BASE, baseline.port()), (A_CAND, candidate.port())],
        &plan,
        &[
            ("BASELINE_TOKEN", "tok_base_WRONG_9876"),
            ("CANDIDATE_TOKEN", "tok_cand_SECRET_5555"),
        ],
    );
    let started = Instant::now();
    let result = run(&supervisor, &world.sign(&job)).await;
    let elapsed = started.elapsed();

    // The engine ran, stopped at its credential check, and said why. The process's time is
    // runner time like any other: billable, with no fault of the executor's, and it is the time
    // of the check alone, because nothing else happened.
    assert_eq!(result.status, RunStatus::Completed, "{:?}", result.detail);
    assert_eq!(result.fault, Fault::None);
    assert!(result.billable);
    assert!(result.usage.runner_ms > 0 && result.usage.runner_ms <= elapsed.as_millis() as u64);

    // The run stopped before any scenario. The report says so in its structure: the check names
    // the environment that rejected, and not one scenario has a verdict about behaviour.
    let report = result.report.clone().expect("a report that says what happened");
    assert_eq!(report["preflight"]["rejected"], serde_json::json!(["baseline"]));
    let verdicts = outcomes(&report);
    assert_eq!(verdicts.len(), 25);
    assert!(
        verdicts.iter().all(|(_, outcome)| outcome != "unchanged" && outcome != "changed"),
        "{verdicts:?}"
    );
    // And the servers agree: the twenty-five scenarios need fifty requests, and each environment
    // was asked for fewer of the plan's paths than a single pass over them would have asked.
    // How many reads the check made, and in which order, is the engine's business.
    let seen = baseline.hits().len() + candidate.hits().len();
    assert_accounted(&result, seen, 1);
    assert!(seen < 50, "{seen} requests were sent");
    for server in [&baseline, &candidate] {
        let distinct: std::collections::HashSet<String> = server.hits().iter().map(|hit| hit.path.clone()).collect();
        assert!(distinct.len() < 25, "{} of the 25 paths were requested", distinct.len());
    }

    // The diagnostic names the environment whose credentials were rejected, and holds no
    // credential. Its wording is the engine's and is not pinned here.
    let message = report["preflight"]["message"].as_str().unwrap();
    assert!(message.contains("baseline"), "{message}");
    let serialised = serde_json::to_string(&result).unwrap();
    assert!(!serialised.contains("tok_base_WRONG_9876") && !serialised.contains("tok_cand_SECRET_5555"));
    // Each environment was sent its own credential or none, never the other's.
    assert_only_own_credentials(&baseline.hits(), "tok_base_WRONG_9876", &["tok_cand"], &[]);
    assert_only_own_credentials(&candidate.hits(), "tok_cand_SECRET_5555", &["tok_base"], &[]);
    // The check had something to ask, so the result has nothing to add about it.
    assert!(serde_json::to_value(&result).unwrap().get("credential_check").is_none());
}

#[tokio::test]
async fn a_plan_that_gives_the_credential_check_nothing_to_ask_is_run_and_its_result_says_so() {
    let world = World::new();
    // As in the test above: the baseline wants its own token and is given another.
    let guarded: support::Handler = Arc::new(|hit| {
        if hit.header("authorization") == Some("Bearer tok_base_RIGHT_1234") {
            Reply::json(200, "{\"ok\":true}")
        } else {
            Reply::json(401, "{\"error\":\"unauthorized\"}")
        }
    });
    let baseline = Server::start("127.0.0.1:0", guarded).await;
    let candidate = Server::ok("127.0.0.1:0").await;
    let supervisor = world.supervisor(&resolve_all());
    // Six reads, and each says which status it expects. The engine's credential check is made
    // with the plan's own reads that do NOT pin a status, so this plan gives it nothing to ask.
    let requests: Vec<String> = (0..6)
        .map(|i| format!("{{name: request-{i}, path: /orders/{i}, expect: {{status: 200}}}}"))
        .collect();
    let plan = world::config_of((A_BASE, baseline.port()), (A_CAND, candidate.port()), &requests, true);
    let job = world.job(
        "job_unchecked",
        "ws_acme",
        [(A_BASE, baseline.port()), (A_CAND, candidate.port())],
        &plan,
        &[
            ("BASELINE_TOKEN", "tok_base_WRONG_9876"),
            ("CANDIDATE_TOKEN", "tok_cand_SECRET_5555"),
        ],
    );
    let result = run(&supervisor, &world.sign(&job)).await;

    // The setting is on and the run was not stopped: the check asked nothing, so nothing
    // rejected the credentials before the scenarios, and every scenario was sent to both
    // environments. Exactly those requests: twelve, and none before them.
    assert_eq!(result.status, RunStatus::Completed, "{:?}", result.detail);
    assert_eq!(result.fault, Fault::None);
    assert!(result.billable);
    let report = result.report.clone().expect("a report");
    assert!(
        report.get("preflight").is_none(),
        "the engine's credential check asked something of a plan in which no read is one it uses, by \
         `child::credential_check_can_ask`: that rule no longer matches the engine and must be brought \
         into line with it ({})",
        report["preflight"]
    );
    assert_eq!(outcomes(&report).len(), 6);
    for server in [&baseline, &candidate] {
        let paths: Vec<String> = server.hits().iter().map(|hit| hit.path.clone()).collect();
        let expected: Vec<String> = (0..6).map(|i| format!("/orders/{i}")).collect();
        assert_eq!(paths, expected, "each scenario once, and nothing before them");
    }
    assert_accounted(&result, baseline.hits().len() + candidate.hits().len(), 12);

    // So the result says it, in a member of its own: the credentials were not checked. Without
    // it, this run could not be told from one whose check found nothing wrong.
    assert_eq!(result.credential_check, Some(CredentialCheckNote::NothingToAsk));
    assert_eq!(serde_json::to_value(&result).unwrap()["credential_check"], "nothing_to_ask");
    // The scenarios went out with each environment's own credential, all six.
    let scenario_paths: Vec<String> = (0..6).map(|i| format!("/orders/{i}")).collect();
    let scenario_paths: Vec<&str> = scenario_paths.iter().map(String::as_str).collect();
    assert_only_own_credentials(&baseline.hits(), "tok_base_WRONG_9876", &["tok_cand"], &scenario_paths);
    assert_only_own_credentials(&candidate.hits(), "tok_cand_SECRET_5555", &["tok_base"], &scenario_paths);
    let serialised = serde_json::to_string(&result).unwrap();
    assert!(!serialised.contains("tok_base_WRONG_9876") && !serialised.contains("tok_cand_SECRET_5555"));
}

#[tokio::test]
async fn the_time_limit_covers_the_preflight_too() {
    // The run's maximum duration is what the customer's reservation was sized from. It starts
    // with the run process, so a slow preflight cannot run past it. Here every answer takes
    // 400 ms and the limit is 600 ms. The one thing assumed about the preflight: with
    // credentials configured, it asks an environment something before any scenario runs. That
    // read takes 400 ms, so no scenario (another 400 ms) can be compared within the limit.
    let world = World::new();
    let (baseline, candidate) = pair(Duration::from_millis(400)).await;
    let supervisor = world.supervisor(&resolve_all());
    let plan = config(
        (A_BASE, baseline.port()),
        (A_CAND, candidate.port()),
        &["/a", "/b", "/c", "/d", "/e", "/f"],
        true,
    );
    let mut job = world.job(
        "job_slow_preflight",
        "ws_acme",
        [(A_BASE, baseline.port()), (A_CAND, candidate.port())],
        &plan,
        &[("BASELINE_TOKEN", "tok_base_slow"), ("CANDIDATE_TOKEN", "tok_cand_slow")],
    );
    job.limits.max_duration_ms = 600;
    let started = Instant::now();
    let result = run(&supervisor, &world.sign(&job)).await;
    assert_eq!(result.status, RunStatus::LimitExceeded, "{:?}", result.detail);
    assert_eq!(result.limit, Some(LimitKind::Duration));
    assert!(result.billable && result.fault == Fault::None);
    assert!(started.elapsed() < Duration::from_millis(3_000), "{:?}", started.elapsed());
    // Runner time is the life of the run process, preflight included.
    assert!(
        (600..3_000).contains(&result.usage.runner_ms),
        "runner_ms = {}",
        result.usage.runner_ms
    );
    // Something was sent, and far less than the plan: its six scenarios alone need twelve
    // requests. A request the engine had already reserved when it was stopped is counted in the
    // usage and abandoned before it is sent, so the count is at least what the servers saw.
    let seen = baseline.hits().len() + candidate.hits().len();
    assert!((1..12).contains(&seen), "{seen} requests reached the servers");
    assert!(
        result.usage.requests >= seen as u64 && result.usage.requests < 12,
        "{} requests counted, {seen} seen",
        result.usage.requests
    );
    // No scenario was compared.
    let report = result.report.expect("a partial report");
    assert_eq!(report["run"]["cancelled"], true);
    assert!(
        outcomes(&report)
            .iter()
            .all(|(_, outcome)| outcome != "unchanged" && outcome != "changed"),
        "{:?}",
        outcomes(&report)
    );
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(
        baseline.hits().len() + candidate.hits().len(),
        seen,
        "nothing was sent after the limit"
    );
}

#[tokio::test]
async fn a_plan_that_switches_the_preflight_off_is_refused_and_sends_nothing() {
    let world = World::new();
    let (baseline, candidate) = pair(Duration::ZERO).await;
    let supervisor = world.supervisor(&resolve_all());
    let plan = config((A_BASE, baseline.port()), (A_CAND, candidate.port()), &["/orders"], false)
        .replace("execution:\n", "execution:\n  preflight: false\n");
    assert!(plan.contains("preflight: false"));
    let job = world.job(
        "job_no_preflight",
        "ws_acme",
        [(A_BASE, baseline.port()), (A_CAND, candidate.port())],
        &plan,
        &[],
    );
    let result = run(&supervisor, &world.sign(&job)).await;
    assert_eq!(result.status, RunStatus::Refused);
    assert_eq!(result.fault, Fault::Job);
    assert_eq!(result.refusal.as_deref(), Some("preflight_disabled"));
    assert!(result.detail.unwrap().contains("the credential preflight is mandatory"));
    assert!(!result.billable);
    assert_eq!(result.usage.requests, 0);
    assert_eq!(baseline.connections() + candidate.connections(), 0);
}

#[tokio::test]
async fn a_plan_that_cannot_be_read_promptly_is_refused_promptly_and_sends_nothing() {
    // The engine's YAML parser takes time quadratic in the depth of nested flow sequences before
    // it says "recursion limit exceeded": for the nesting below, inside the 256 KiB a plan's
    // configuration may be, 101 seconds in this unoptimised build when it was measured (the
    // independent review measured 31 for the parser alone, optimised, on a little more nesting).
    // A refused plan is not billed, so without a limit of its own on reading, such a plan held
    // a run process's processor until the parser was done, or until the run's whole time
    // limit, at nobody's expense. The run process now gives reading ten seconds.
    let world = World::new();
    let (baseline, candidate) = pair(Duration::ZERO).await;
    let supervisor = world.supervisor(&resolve_all());
    let depth = 110_000;
    let request = format!(
        "{{name: deep, method: POST, path: /deep, body: {}1{}}}",
        "[".repeat(depth),
        "]".repeat(depth)
    );
    let plan = config_of((A_BASE, baseline.port()), (A_CAND, candidate.port()), &[request], false);
    assert!(plan.len() < 256 * 1024, "{}", plan.len());
    let mut job = world.job(
        "job_slow_to_read",
        "ws_acme",
        [(A_BASE, baseline.port()), (A_CAND, candidate.port())],
        &plan,
        &[],
    );
    // Long enough that it is not the run's own time limit that ends it.
    job.limits.max_duration_ms = 300_000;
    let started = Instant::now();
    let result = run(&supervisor, &world.sign(&job)).await;
    let elapsed = started.elapsed();
    assert_eq!(result.status, RunStatus::Refused, "{:?}", result.detail);
    assert_eq!(result.fault, Fault::Job);
    assert_eq!(result.refusal.as_deref(), Some("plan"));
    let detail = result.detail.unwrap();
    assert!(detail.contains("reading the plan took more than 10 seconds"), "{detail}");
    assert!(!result.billable);
    assert_eq!(result.usage.requests, 0);
    assert_eq!(baseline.connections() + candidate.connections(), 0);
    // Promptly: the limit, and neither the hundred seconds the parser wanted nor the run's five minutes.
    assert!(
        elapsed >= PLAN_READ_LIMIT && elapsed < PLAN_READ_LIMIT + Duration::from_secs(20),
        "{elapsed:?}"
    );
}

// ───────────────────────────────── verification probes ─────────────────────────────────

const PROBE_HOST: &str = "preview.acme-shop.com";
const PROBE_TOKEN: &str = "pc1_00112233445566778899aabbccddeeff_0f0e0d0c0b0a09080706050403020100";

fn token_server_handler() -> support::Handler {
    Arc::new(|hit| {
        if hit.path == CHALLENGE_PATH {
            Reply::text(200, Some("text/plain"), format!("{PROBE_TOKEN}\n"))
        } else {
            Reply::text(404, Some("text/plain"), "not found")
        }
    })
}

/// Settings for probes against `server`: the name resolves to loopback, loopback counts as
/// public, and the server's own certificate is the only trusted root.
fn probe_settings(world: &World, server: &TlsServer, keep: &world::TempDir) -> parity_executor::supervisor::SupervisorSettings {
    let root = keep.0.join("root.der");
    std::fs::write(&root, &server.certificate).unwrap();
    let mut settings = world.settings(&format!("{PROBE_HOST}=127.0.0.1"), "127.0.0.1");
    settings
        .test_child_env
        .push(("PARITY_EXECUTOR_TEST_ROOT_CA".to_string(), root.display().to_string()));
    settings
}

/// The complete wire form of the result of `probe`: the identifiers copied from the signed probe
/// and the four facts. Comparing a result with this value, rather than searching its text, shows
/// that it has these twelve members with these values and no other.
fn wire_result(
    probe: &parity_executor::job::Probe,
    answered: bool,
    matched: bool,
    address: Option<&str>,
    failure: &str,
) -> serde_json::Value {
    serde_json::json!({
        "kind": "probe_result",
        "version": 1,
        "probe_id": probe.probe_id,
        "tenant_id": probe.tenant_id,
        "executor_id": EXECUTOR,
        "nonce": probe.nonce,
        "origin": {"scheme": probe.origin.scheme, "host": probe.origin.host, "port": probe.origin.port},
        "challenge_id": probe.challenge_id,
        "answered": answered,
        "matched": matched,
        "address": address,
        "failure": failure,
    })
}

async fn run_probe(supervisor: &parity_executor::supervisor::Supervisor, envelope: &parity_executor::job::Envelope) -> ProbeResult {
    match supervisor.execute_probe(envelope).await {
        ProbeOutcome::Ran(result) => *result,
        ProbeOutcome::Rejected(rejection) => panic!("rejected: {rejection:?}"),
    }
}

#[tokio::test]
async fn a_signed_probe_runs_in_its_own_process_and_returns_exactly_the_specified_fields() {
    let world = World::new();
    let server = TlsServer::start(&[PROBE_HOST], token_server_handler()).await;
    let keep = world::TempDir::new("probe");
    let supervisor = world.supervisor_with(probe_settings(&world, &server, &keep));
    let probe = world.probe("prb_e2e", "ws_acme", PROBE_HOST, server.port(), PROBE_TOKEN);
    let result = run_probe(&supervisor, &world.sign_probe(&probe)).await;

    assert!(result.answered && result.matched, "{result:?}");
    assert_eq!(result.failure, ProbeFailure::None);
    assert_eq!(result.address, Some(server.addr.ip()));
    assert_eq!(server.hits().len(), 1);
    assert_eq!(server.hits()[0].path, CHALLENGE_PATH);
    assert_eq!(server.names(), vec![Some(PROBE_HOST.to_string())]);

    // The wire form: these twelve fields, in this order, and no other.
    let value = serde_json::to_value(&result).unwrap();
    let keys: Vec<&str> = value.as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(
        keys,
        [
            "kind",
            "version",
            "probe_id",
            "tenant_id",
            "executor_id",
            "nonce",
            "origin",
            "challenge_id",
            "answered",
            "matched",
            "address",
            "failure"
        ]
    );
    assert_eq!(value["kind"], "probe_result");
    assert_eq!(value["version"], 1);
    assert_eq!(value["probe_id"], "prb_e2e");
    assert_eq!(value["tenant_id"], "ws_acme");
    assert_eq!(value["executor_id"], EXECUTOR);
    assert_eq!(value["nonce"], probe.nonce.as_str());
    assert_eq!(
        value["origin"],
        serde_json::json!({"scheme": "https", "host": PROBE_HOST, "port": server.port()})
    );
    assert_eq!(value["challenge_id"], CHALLENGE_ID);
    assert_eq!(value["address"], "127.0.0.1");
    assert_eq!(value["failure"], "none");
    assert!(world.work.entries().is_empty(), "a probe leaves nothing behind");

    // A server that answers something else verifies nothing, and nothing of what it said is
    // in the result: not the status, not a header, not the body.
    let marker = "MARKER_e2c1f7_must_not_leave_the_probe_process";
    let mut reply = Reply::text(418, Some("text/plain"), format!("{marker} body"));
    reply.headers.push(("x-leak".to_string(), format!("{marker}-header")));
    reply.headers.push(("set-cookie".to_string(), format!("session={marker}")));
    let other = TlsServer::start(&[PROBE_HOST], Arc::new(move |_| reply.clone())).await;
    let supervisor = world.supervisor_with(probe_settings(&world, &other, &keep));
    let probe = world.probe("prb_wrong", "ws_acme", PROBE_HOST, other.port(), PROBE_TOKEN);
    let result = run_probe(&supervisor, &world.sign_probe(&probe)).await;
    assert_eq!(
        (result.answered, result.matched, result.failure),
        (true, false, ProbeFailure::HttpStatus)
    );
    // Every member is compared with the value it must have, so there is no member left in which
    // the status, a header or the body could travel. (Searching the text for "418" would prove
    // less and fail by chance: the nonce is random hexadecimal and the port is ephemeral.)
    assert_eq!(
        serde_json::to_value(&result).unwrap(),
        wire_result(&probe, true, false, Some("127.0.0.1"), "http_status")
    );
    assert!(!serde_json::to_string(&result).unwrap().contains("MARKER"));
}

#[tokio::test]
async fn forged_replayed_expired_and_misdirected_probes_start_nothing() {
    let world = World::new();
    let server = TlsServer::start(&[PROBE_HOST], token_server_handler()).await;
    let keep = world::TempDir::new("probe");
    let supervisor = world.supervisor_with(probe_settings(&world, &server, &keep));
    let code = |outcome: ProbeOutcome| match outcome {
        ProbeOutcome::Rejected(rejection) => rejection.code,
        ProbeOutcome::Ran(result) => panic!("carried out: {result:?}"),
    };
    let probe = world.probe("prb_forged", "ws_acme", PROBE_HOST, server.port(), PROBE_TOKEN);

    // Signed by a key the executor does not trust.
    let attacker = World::new();
    assert_eq!(
        code(supervisor.execute_probe(&attacker.sign_probe(&probe)).await),
        JobErrorCode::UnknownKey
    );
    // Another origin under the original signature.
    let mut altered = probe.clone();
    altered.origin.host = "internal.acme-shop.com".to_string();
    let mut tampered = world.sign_probe(&probe);
    tampered.payload = parity_executor::keys::b64(&serde_json::to_vec(&altered).unwrap());
    assert_eq!(code(supervisor.execute_probe(&tampered).await), JobErrorCode::BadSignature);
    // A probe's bytes signed as a job are not a probe, and a signed probe is not a job.
    let as_job = parity_executor::job::sign(
        parity_executor::job::JOB_CONTEXT,
        &serde_json::to_vec(&probe).unwrap(),
        &world.control,
    );
    assert_eq!(code(supervisor.execute_probe(&as_job).await), JobErrorCode::BadSignature);
    match supervisor.execute(&world.sign_probe(&probe), &|_, _| {}).await {
        Outcome::Rejected(rejection) => assert_eq!(rejection.code, JobErrorCode::BadSignature),
        Outcome::Ran(result) => panic!("a probe ran as a job: {result:?}"),
    }
    // For another executor; expired; plain http.
    let mut elsewhere = probe.clone();
    elsewhere.executor_id = "exec-other".to_string();
    assert_eq!(
        code(supervisor.execute_probe(&world.sign_probe(&elsewhere)).await),
        JobErrorCode::WrongExecutor
    );
    let mut expired = probe.clone();
    expired.issued_at -= 120;
    expired.expires_at = expired.issued_at + 60;
    assert_eq!(
        code(supervisor.execute_probe(&world.sign_probe(&expired)).await),
        JobErrorCode::Expired
    );
    let mut plain = probe.clone();
    plain.origin.scheme = "http".to_string();
    assert_eq!(
        code(supervisor.execute_probe(&world.sign_probe(&plain)).await),
        JobErrorCode::Malformed
    );
    // With a field a probe does not have.
    let mut with_credentials = serde_json::to_value(&probe).unwrap();
    with_credentials["sealed_credentials"] = serde_json::json!("AAAA");
    let envelope = parity_executor::job::sign(
        parity_executor::job::PROBE_CONTEXT,
        &serde_json::to_vec(&with_credentials).unwrap(),
        &world.control,
    );
    assert_eq!(code(supervisor.execute_probe(&envelope).await), JobErrorCode::Malformed);
    assert_eq!(server.connections(), 0, "none of them sent anything");

    // The genuine one is carried out once; its replay is not.
    let good = world.sign_probe(&probe);
    assert!(run_probe(&supervisor, &good).await.matched);
    assert_eq!(code(supervisor.execute_probe(&good).await), JobErrorCode::Replayed);
    assert_eq!(server.hits().len(), 1, "the replay sent nothing");
}

#[tokio::test]
async fn nothing_a_probe_process_prints_can_change_the_tenant_origin_or_challenge_of_its_result() {
    let world = World::new();
    let facts_only = r#"{"answered":true,"matched":false,"address":"93.184.216.34","failure":"token_mismatch"}"#;
    // (what a compromised probe process prints, what the result's facts are)
    let cases: Vec<(String, ProbeFailure)> = vec![
        // Honest output: the facts are taken, the identifiers are the supervisor's.
        (format!("echo '{facts_only}'"), ProbeFailure::TokenMismatch),
        // It names another tenant, origin and challenge: not facts at all.
        (
            r#"echo '{"answered":true,"matched":true,"address":"93.184.216.34","failure":"none","tenant_id":"ws_globex","probe_id":"prb_other","origin":{"scheme":"https","host":"api.globex-pay.com","port":443},"challenge_id":"ffffffffffffffffffffffffffffffff"}'"#
                .to_string(),
            ProbeFailure::Executor,
        ),
        // It tries to say something about the response.
        (
            r#"echo '{"answered":true,"matched":false,"address":"93.184.216.34","failure":"http_status","status":404,"body":"secret"}'"#.to_string(),
            ProbeFailure::Executor,
        ),
        // A whole result message, as if it could sign for itself.
        (
            r#"echo '{"kind":"probe_result","version":1,"probe_id":"prb_other","tenant_id":"ws_globex","answered":true,"matched":true,"address":"93.184.216.34","failure":"none"}'"#
                .to_string(),
            ProbeFailure::Executor,
        ),
        // Facts that contradict each other: matched, but nothing answered and no address.
        (
            r#"echo '{"answered":false,"matched":true,"address":null,"failure":"none"}'"#.to_string(),
            ProbeFailure::Executor,
        ),
        (
            r#"echo '{"answered":true,"matched":true,"address":"93.184.216.34","failure":"token_mismatch"}'"#.to_string(),
            ProbeFailure::Executor,
        ),
        // Two lines; no line; not JSON; far too much output; an exit without a word.
        (format!("echo '{facts_only}'; echo '{facts_only}'"), ProbeFailure::Executor),
        ("echo 'not a result'".to_string(), ProbeFailure::Executor),
        ("head -c 100000 /dev/zero | tr '\\0' 'x'".to_string(), ProbeFailure::Executor),
        ("exit 3".to_string(), ProbeFailure::Executor),
    ];
    for (index, (script, expected)) in cases.into_iter().enumerate() {
        let mut settings = world.settings("", "");
        settings.child_program = fake_child(&script);
        let supervisor = world.supervisor_with(settings);
        let probe = world.probe(&format!("prb_mine_{index}"), "ws_acme", PROBE_HOST, 8443, PROBE_TOKEN);
        let result = run_probe(&supervisor, &world.sign_probe(&probe)).await;
        assert_eq!(result.failure, expected, "case {index}: {script}");
        assert!(!result.matched, "case {index}");
        if expected == ProbeFailure::Executor {
            assert_eq!(
                (result.answered, result.address),
                (false, None),
                "case {index}: nothing is said about the response"
            );
        }
        // Whatever was printed, the result is about the probe that was signed.
        let value = serde_json::to_value(&result).unwrap();
        assert_eq!(value["tenant_id"], "ws_acme", "case {index}");
        assert_eq!(value["probe_id"], format!("prb_mine_{index}"), "case {index}");
        assert_eq!(value["nonce"], probe.nonce.as_str(), "case {index}");
        assert_eq!(
            value["origin"],
            serde_json::json!({"scheme": "https", "host": PROBE_HOST, "port": 8443}),
            "case {index}"
        );
        assert_eq!(value["challenge_id"], CHALLENGE_ID, "case {index}");
        assert_eq!(value.as_object().unwrap().len(), 12, "case {index}");
        // The whole result, member by member: the identifiers of the signed probe and the four
        // facts, and nothing else. A status, a body or another tenant's name has no member to be
        // in. (The text is not searched for "404": the nonce is random hexadecimal, and thirty
        // positions in ten results contain those three digits by chance in about one run in
        // fourteen.)
        let facts = match expected {
            ProbeFailure::TokenMismatch => (true, Some("93.184.216.34"), "token_mismatch"),
            _ => (false, None, "executor"),
        };
        assert_eq!(value, wire_result(&probe, facts.0, false, facts.1, facts.2), "case {index}");
        let text = value.to_string();
        assert!(!text.contains("globex") && !text.contains("secret"), "case {index}: {text}");
    }
}

#[tokio::test]
async fn a_probe_process_that_hangs_is_killed_and_the_failure_is_the_executors() {
    let world = World::new();
    let mut settings = world.settings("", "");
    settings.child_program = fake_child("exec sleep 30");
    let supervisor = world.supervisor_with(settings);
    let mut probe = world.probe("prb_stuck", "ws_acme", PROBE_HOST, 443, PROBE_TOKEN);
    probe.timeout_ms = 300;
    let started = Instant::now();
    let result = run_probe(&supervisor, &world.sign_probe(&probe)).await;
    let took = started.elapsed();
    assert_eq!(
        (result.answered, result.matched, result.failure),
        (false, false, ProbeFailure::Executor)
    );
    // Its own timeout plus the five-second margin, not the thirty seconds it wanted.
    assert!(took >= Duration::from_millis(5_300) && took < Duration::from_secs(9), "{took:?}");

    // A program that cannot be started at all.
    let mut missing = world.settings("", "");
    missing.child_program = PathBuf::from("/nonexistent/parity-executor");
    let supervisor = world.supervisor_with(missing);
    let probe = world.probe("prb_nospawn", "ws_acme", PROBE_HOST, 443, PROBE_TOKEN);
    assert_eq!(
        run_probe(&supervisor, &world.sign_probe(&probe)).await.failure,
        ProbeFailure::Executor
    );
}

#[tokio::test]
async fn the_probe_process_starts_with_an_empty_environment_and_is_given_no_key() {
    let world = World::new();
    std::env::set_var("PARITY_EXECUTOR_SEALING_KEY", "parent-only-secret-value");
    std::env::set_var("HTTPS_PROXY", "http://127.0.0.1:1");
    let out = world::TempDir::new("env");
    let dump = out.0.join("env.txt");
    let input = out.0.join("stdin.txt");
    let mut settings = world.settings("", "");
    settings.test_child_env.clear();
    settings.child_program = fake_child(&format!(
        "env > '{}'; echo \"args: $*\" >> '{}'; cat > '{}'",
        dump.display(),
        dump.display(),
        input.display()
    ));
    let supervisor = world.supervisor_with(settings);
    let probe = world.probe("prb_env", "ws_acme", PROBE_HOST, 443, PROBE_TOKEN);
    run_probe(&supervisor, &world.sign_probe(&probe)).await;
    let seen = std::fs::read_to_string(&dump).unwrap();
    assert!(!seen.contains("parent-only-secret-value"), "{seen}");
    assert!(!seen.contains("HTTPS_PROXY"), "{seen}");
    assert!(seen.contains("args: run-probe"), "{seen}");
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

    // What it is handed: the signed probe and public keys. No private key, no credential, and
    // not the token (the control plane never sends it: only its digest).
    let handed = std::fs::read_to_string(&input).unwrap();
    assert!(handed.contains("\"envelope\"") && handed.contains("\"control_keys\""), "{handed}");
    assert!(!handed.contains(PROBE_TOKEN));
    for private in [
        parity_executor::keys::b64(&world.sealing.to_bytes()),
        parity_executor::keys::b64(&world.signing.to_bytes()),
        parity_executor::keys::b64(&world.control.to_bytes()),
    ] {
        assert!(!handed.contains(&private), "a private key was handed to the probe process");
    }
    let fields: serde_json::Value = serde_json::from_str(handed.trim()).unwrap();
    let mut names: Vec<&str> = fields.as_object().unwrap().keys().map(String::as_str).collect();
    names.sort_unstable();
    assert_eq!(
        names,
        ["control_keys", "denied_cidrs", "denied_host_suffixes", "envelope", "executor_id"]
    );
}

#[tokio::test]
async fn probes_through_the_real_process_refuse_forbidden_addresses_redirects_and_wrong_tokens() {
    let world = World::new();
    let keep = world::TempDir::new("probe");
    // The token is served on IPv6 loopback, which stays forbidden: a canary.
    let (public, canary) = loopback_pair().await;
    let public = TlsServer::serve(public, &[PROBE_HOST], token_server_handler());
    let canary = Server::ok_from(canary);
    let port = public.port();

    // Resolves to a forbidden address: nothing is sent.
    let mut settings = probe_settings(&world, &public, &keep);
    settings.test_child_env[0].1 = format!("{PROBE_HOST}=::1");
    let supervisor = world.supervisor_with(settings);
    let probe = world.probe("prb_private", "ws_acme", PROBE_HOST, port, PROBE_TOKEN);
    let result = run_probe(&supervisor, &world.sign_probe(&probe)).await;
    assert_eq!(
        (result.answered, result.matched, result.address, result.failure),
        (false, false, None, ProbeFailure::AddressNotPublic)
    );
    // A public and a forbidden address together: refused whole.
    let mut settings = probe_settings(&world, &public, &keep);
    settings.test_child_env[0].1 = format!("{PROBE_HOST}=127.0.0.1,::1");
    let supervisor = world.supervisor_with(settings);
    let probe = world.probe("prb_mixed", "ws_acme", PROBE_HOST, port, PROBE_TOKEN);
    assert_eq!(
        run_probe(&supervisor, &world.sign_probe(&probe)).await.failure,
        ProbeFailure::AddressNotPublic
    );
    assert_eq!(public.connections() + canary.connections(), 0);

    // A denied name and an address literal: refused before any lookup.
    let supervisor = world.supervisor_with(probe_settings(&world, &public, &keep));
    for (index, host) in ["metadata.google.internal", "169.254.169.254", "parity.x1991labs.com", "localhost"]
        .iter()
        .enumerate()
    {
        let probe = world.probe(&format!("prb_denied_{index}"), "ws_acme", host, port, PROBE_TOKEN);
        let result = run_probe(&supervisor, &world.sign_probe(&probe)).await;
        assert_eq!(result.failure, ProbeFailure::DestinationRefused, "{host}");
    }
    assert_eq!(public.connections() + canary.connections(), 0);

    // The right host, the wrong token expected: answered, not matched.
    let probe = world.probe("prb_token", "ws_acme", PROBE_HOST, port, "pc1_another_workspaces_token");
    let result = run_probe(&supervisor, &world.sign_probe(&probe)).await;
    assert_eq!(
        (result.answered, result.matched, result.failure),
        (true, false, ProbeFailure::TokenMismatch)
    );

    // A redirect to the server that holds the token: reported, never followed.
    let location = format!("https://{PROBE_HOST}:{port}{CHALLENGE_PATH}");
    let redirecting = TlsServer::start(&[PROBE_HOST], Arc::new(move |_| Reply::redirect(&location))).await;
    let before = public.connections();
    let supervisor = world.supervisor_with(probe_settings(&world, &redirecting, &keep));
    let probe = world.probe("prb_redirect", "ws_acme", PROBE_HOST, redirecting.port(), PROBE_TOKEN);
    let result = run_probe(&supervisor, &world.sign_probe(&probe)).await;
    assert_eq!(
        (result.answered, result.matched, result.failure),
        (true, false, ProbeFailure::Redirect)
    );
    assert_eq!(redirecting.hits().len(), 1);
    assert_eq!(public.connections(), before, "the redirect was not followed");
    assert_eq!(canary.connections(), 0);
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
    // The hooks that would send this name to the loopback server, were they compiled in: the
    // scripted resolver, loopback as a public address, and plain http.
    let mut settings = world.settings(&format!("{HOST}=127.0.0.1"), "127.0.0.1");
    settings.child_program = binary;
    let supervisor = world.supervisor_with(settings);

    // Plain http is refused outright by a production build, whatever the signed job lists.
    let plan = config((HOST, port), (HOST, port), &["/orders"], false);
    let job = world.job("job_prod_http", "ws_acme", [(HOST, port), (HOST, port)], &plan, &[]);
    let result = run(&supervisor, &world.sign(&job)).await;
    assert_eq!(result.status, RunStatus::Refused, "{:?}", result.detail);
    assert_eq!(result.refusal.as_deref(), Some("scheme"));
    assert!(result.detail.unwrap().contains("plain http is not supported"));
    assert_eq!(server.connections(), 0);

    // Over https the job runs, and the name goes to the real resolver, where it does not exist.
    let plan = plan.replace("http://", "https://");
    let mut job = world.job("job_prod", "ws_acme", [(HOST, port), (HOST, port)], &plan, &[]);
    for destination in &mut job.destinations {
        destination.scheme = "https".to_string();
    }
    let result = run(&supervisor, &world.sign(&job)).await;
    assert_eq!(server.connections(), 0, "the production build did not use the scripted resolver");
    assert_eq!(result.status, RunStatus::Completed, "{:?}", result.detail);
    assert_eq!(outcomes(&result.report.unwrap())[0].1, "error");

    // The same for a probe: `run-probe` ignores the test variables too.
    let probe = world.probe("prb_prod", "ws_acme", HOST, port, PROBE_TOKEN);
    let result = run_probe(&supervisor, &world.sign_probe(&probe)).await;
    assert!(!result.answered && !result.matched, "{result:?}");
    assert!(
        matches!(result.failure, ProbeFailure::DnsUnavailable | ProbeFailure::NoAddress),
        "{result:?}"
    );
    assert_eq!(
        server.connections(),
        0,
        "the production build's probe did not use the scripted resolver"
    );
}
