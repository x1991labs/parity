//! The ledger and the recipes do not depend on the order an environment lists things in.

use parity_explore::bench::{nest::Nest, perenv::PerEnv};
use parity_explore::candidates::Rungs;
use parity_explore::harness::run_in_process;
use parity_explore::probe::Limits;

fn fingerprint(run: &parity_explore::harness::Run) -> String {
    // The ledger, the recipes, and every request in the order it was sent.
    let requests: Vec<String> = run.transcript.iter().map(|e| format!("{} {} {:?}", e.side.as_str(), e.url, e.status)).collect();
    format!(
        "{}\n{}\n{}",
        serde_json::to_string(&run.ledger).unwrap(),
        serde_json::to_string(&run.exploration.recipes).unwrap(),
        requests.join("\n")
    )
}

#[test]
fn twenty_runs_with_lists_reordered_per_request_give_a_byte_identical_ledger() {
    let nest = fingerprint(&run_in_process(Nest::new(0), Rungs::ALL, Limits::default()));
    let perenv = fingerprint(&run_in_process(PerEnv::new(0), Rungs::ALL, Limits::default()));
    for seed in 1..20 {
        assert_eq!(fingerprint(&run_in_process(Nest::new(seed), Rungs::ALL, Limits::default())), nest, "nest, seed {seed}");
        assert_eq!(fingerprint(&run_in_process(PerEnv::new(seed), Rungs::ALL, Limits::default())), perenv, "perenv, seed {seed}");
    }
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
