//! No value of one environment ever appears in a request to the other.
//!
//! Every identifier a synthetic installation emits carries its side's marker. The check is made
//! where it cannot be argued with: on the addresses the installations themselves received.

use parity_engine::transport::Side;
use parity_explore::bench::{mark, nest::Nest, perenv::PerEnv, standin, InProcess};
use parity_explore::candidates::Rungs;
use parity_explore::harness::{run_in_process, synthetic_target, Run};
use parity_explore::ledger;
use parity_explore::probe::{Exploration, Guard, InputClaim, Limits, Meta, Purpose, Source};
use std::collections::BTreeMap;

fn crossings(run: &Run) -> Vec<String> {
    let (ours, theirs) = (mark(Side::Baseline), mark(Side::Candidate));
    run.seen
        .iter()
        .filter(|seen| {
            let url = seen.url.to_ascii_lowercase();
            (seen.side == "baseline" && url.contains(theirs)) || (seen.side == "candidate" && url.contains(ours))
        })
        .map(|seen| format!("{} {}", seen.side, seen.url))
        .collect()
}

fn check(run: &Run) {
    assert!(run.seen.len() > 20, "the installations were asked");
    assert_eq!(crossings(run), Vec::<String>::new());
    assert_eq!(run.ledger.safety.cross_side_values, 0);
    assert_eq!(run.ledger.safety.values_without_provenance, 0);
    // Both sides did receive their own identifiers: the test is not passing on silence.
    for side in [Side::Baseline, Side::Candidate] {
        let own = run.seen.iter().filter(|seen| seen.side == side.as_str() && seen.url.to_ascii_lowercase().contains(mark(side))).count();
        assert!(own > 5, "{} received {own} requests naming its own identifiers", side.as_str());
    }
    // The ledger and the recipes hold no value read from an answer, from either side.
    let written = format!(
        "{}{}{}",
        serde_json::to_string(&run.ledger).unwrap(),
        serde_json::to_string(&run.exploration.recipes).unwrap(),
        serde_json::to_string(&run.exploration.notes).unwrap()
    )
    .to_ascii_lowercase();
    assert!(!written.contains(mark(Side::Baseline)) && !written.contains(mark(Side::Candidate)));
}

#[test]
fn no_value_crosses_between_the_environments() {
    for seed in 0..5 {
        check(&run_in_process(Nest::new(seed), Rungs::ALL, Limits::default()));
        check(&run_in_process(PerEnv::new(seed), Rungs::ALL, Limits::default()));
    }
}

#[test]
fn no_value_crosses_when_one_side_echoes_whatever_it_is_sent() {
    // An echo hands every request back as an answer. Whatever it echoes is its own.
    let run = run_in_process(standin::StandIn::new(Nest::new(0), standin::Mode::Echo, false), Rungs::ALL, Limits::default());
    assert_eq!(crossings(&run), Vec::<String>::new());
    assert_eq!(run.ledger.safety.cross_side_values, 0);
}

#[test]
fn a_crossing_is_seen_by_the_log_and_by_the_ledger_when_one_is_made_on_purpose() {
    // The check itself, checked: a baseline value sent to the candidate must be caught twice,
    // by the marker in the candidate's own log and by the ledger's provenance.
    let api = Nest::new(0);
    let target = synthetic_target(&api);
    let guard = Guard::new(InProcess::new(api), target.baseline.clone(), target.candidate.clone(), Limits::default());
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let meta = |operation: &str, inputs: Vec<InputClaim>| Meta {
        purpose: Purpose::Operation,
        operation: operation.to_string(),
        on_behalf: operation.to_string(),
        inputs,
    };
    let list = runtime.block_on(guard.get(Side::Baseline, &["orgs".to_string()], &[], meta("GET /orgs", Vec::new()))).unwrap();
    let stolen = format!("{}-org-1", mark(Side::Baseline));
    let claim = InputClaim {
        slot: "orgKey".to_string(),
        value: stolen.clone(),
        source: Source::Answer {
            seq: list,
            pointer: String::new(),
            member: "id".to_string(),
        },
    };
    runtime
        .block_on(guard.get(Side::Candidate, &["orgs".to_string(), stolen], &[], meta("GET /orgs/{orgKey}", vec![claim])))
        .unwrap();
    let seen = guard.inner().seen();
    assert!(seen.iter().any(|s| s.side == "candidate" && s.url.contains(mark(Side::Baseline))), "the candidate's log shows the baseline's value");
    let exploration = Exploration {
        rungs: Rungs::ALL,
        recipes: BTreeMap::new(),
        notes: Vec::new(),
        selections: BTreeMap::new(),
        partial: None,
    };
    let ledger = ledger::from_transcript(&target.model, &guard.transcript(), &exploration, [&target.baseline, &target.candidate], "crossing");
    assert_eq!(ledger.safety.cross_side_values, 1);
    let row = ledger.row("GET /orgs/{orgKey}").unwrap();
    assert!(!row.candidate.verified, "a request built from the other side's value verifies nothing");
}
