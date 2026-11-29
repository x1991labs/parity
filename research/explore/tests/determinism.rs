//! The ledger and the recipes do not depend on the order an environment lists things in.

use parity_explore::bench::{array_of, collide::Collide, document, get, nest::Nest, object, perenv::PerEnv, scripted::Scripted, Answer, BASE};
use parity_explore::candidates::Rungs;
use parity_explore::harness::run_in_process;
use parity_explore::probe::Limits;

fn fingerprint(run: &parity_explore::harness::Run) -> String {
    // The ledger without its side-effect lines, the recipes, and every request in the order it
    // was sent. The side-effect lines name what a target changed between two reads; on these
    // APIs they do not move either, and are compared beside it.
    let requests: Vec<String> = run.transcript.iter().map(|e| format!("{} {} {:?}", e.side.as_str(), e.url, e.status)).collect();
    format!(
        "{}\n{}\n{}\n{}",
        run.ledger.identity(),
        serde_json::to_string(&run.ledger.side_effects).unwrap(),
        serde_json::to_string(&run.exploration.recipes).unwrap(),
        requests.join("\n")
    )
}

#[test]
fn twenty_runs_with_lists_reordered_per_request_give_an_identical_ledger() {
    let nest = fingerprint(&run_in_process(Nest::new(0), Rungs::ALL, Limits::default()));
    let perenv = fingerprint(&run_in_process(PerEnv::new(0), Rungs::ALL, Limits::default()));
    let collide = fingerprint(&run_in_process(Collide::new(0), Rungs::ALL, Limits::default()));
    for seed in 1..20 {
        assert_eq!(fingerprint(&run_in_process(Nest::new(seed), Rungs::ALL, Limits::default())), nest, "nest, seed {seed}");
        assert_eq!(fingerprint(&run_in_process(PerEnv::new(seed), Rungs::ALL, Limits::default())), perenv, "perenv, seed {seed}");
        assert_eq!(fingerprint(&run_in_process(Collide::new(seed), Rungs::ALL, Limits::default())), collide, "collide, seed {seed}");
    }
}

#[test]
fn the_identity_of_a_ledger_leaves_out_what_the_target_changed_between_two_reads() {
    let run = run_in_process(parity_explore::bench::hostile::Hostile::new(), Rungs::ALL, Limits::default());
    assert!(!run.ledger.side_effects.is_empty(), "`hostile` has a read with an effect");
    let mut other = run.ledger.clone();
    other.side_effects = vec!["GET /health (baseline): the answer changed during the read phase [uptime_ms]".to_string()];
    assert_eq!(other.identity(), run.ledger.identity(), "a side-effect line is not part of the identity");
    assert_ne!(serde_json::to_string(&other).unwrap(), serde_json::to_string(&run.ledger).unwrap());
    // Anything else is.
    other.rows[0].detail.push('x');
    assert_ne!(other.identity(), run.ledger.identity());
}

/// A target whose answers change from one request to the next for reasons of its own: an
/// uptime that grows by a digit, a request identifier, a list of random length.
fn restless() -> Scripted {
    use std::sync::atomic::{AtomicU64, Ordering};
    // Shared by every installation this process starts, so that two runs never see the same.
    static CLOCK: AtomicU64 = AtomicU64::new(7);
    let description = document(
        "restless",
        BASE,
        vec![
            ("/health", get(vec![], object(&["status", "uptime_ms"], &["status"]))),
            ("/picks", get(vec![], object(&["requestId", "items"], &["items"]))),
            ("/things", get(vec![], array_of(&["id", "name"]))),
        ],
    );
    Scripted::new("restless", description, |request, _| {
        let tick = CLOCK.fetch_add(1, Ordering::Relaxed);
        match request.path()[..] {
            ["health"] => Answer::json(200, serde_json::json!({ "status": "ok", "uptime_ms": 10u64.pow((tick % 9) as u32) })),
            ["picks"] => Answer::json(200, serde_json::json!({ "requestId": format!("r{tick}"), "items": (0..=(tick % 4)).map(|k| serde_json::json!({ "sku": format!("S{k}") })).collect::<Vec<_>>() })),
            ["things"] => Answer::json(200, serde_json::json!([{ "id": 1, "name": "one" }, { "id": 2, "name": "two" }])),
            _ => Answer::not_found(),
        }
    })
}

#[test]
fn the_identity_of_a_ledger_does_not_move_with_what_a_target_varies_on_its_own() {
    let runs: Vec<_> = (0..6).map(|_| run_in_process(restless(), Rungs::ALL, Limits::default())).collect();
    // The answers really did differ from run to run, in content and in size.
    let health = |run: &parity_explore::harness::Run| run.transcript.iter().find(|e| e.operation == "GET /health").unwrap().body.clone();
    let sizes: std::collections::BTreeSet<usize> = runs.iter().map(|run| health(run).len()).collect();
    assert!(sizes.len() > 1, "every run saw an answer of the same size: {sizes:?}");
    for run in &runs[1..] {
        assert_eq!(run.ledger.identity(), runs[0].ledger.identity());
    }
    assert!(runs.iter().all(|run| run.ledger.row("GET /health").unwrap().class == parity_explore::ledger::Class::Verified));
}

#[test]
fn the_lists_really_are_ordered_differently_from_one_run_to_the_next() {
    // Otherwise the test above proves nothing.
    let first = |seed: u64| {
        let run = run_in_process(PerEnv::new(seed), Rungs::ALL, Limits::default());
        let list = run.transcript.iter().find(|e| e.operation == "GET /invoices").unwrap().clone();
        String::from_utf8(list.body.clone()).unwrap()
    };
    let bodies: std::collections::BTreeSet<String> = (0..6).map(first).collect();
    assert!(bodies.len() > 1, "every seed listed the invoices in the same order");
}
