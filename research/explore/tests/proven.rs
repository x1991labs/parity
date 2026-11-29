//! One test for each protection that had none of its own.
//!
//! Each of these fails when exactly the protection it names is taken out, which
//! `removal_check.py` does once for every one of them.

use parity_engine::transport::Side;
use parity_explore::bench::{array_of, document, get, mark, nest::Nest, object, origin, path_parameter, scripted::Scripted, Answer, Api, InProcess, BASE};
use parity_explore::candidates::Rungs;
use parity_explore::harness::{run_in_process, synthetic_target, Target};
use parity_explore::ledger::{self, Class, Ledger, Provenance};
use parity_explore::probe::{Exploration, Guard, InputClaim, Limits, Meta, Purpose, Refused, Source};
use serde_json::{json, Value};
use std::collections::BTreeMap;

struct Forgery<A: Api> {
    target: Target,
    guard: Guard<InProcess<A>>,
    runtime: tokio::runtime::Runtime,
}

impl<A: Api> Forgery<A> {
    fn new(api: A) -> Forgery<A> {
        let target = synthetic_target(&api);
        let guard = Guard::new(InProcess::new(api), target.baseline.clone(), target.candidate.clone(), Limits::default());
        Forgery {
            target,
            guard,
            runtime: tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap(),
        }
    }

    fn send(&self, side: Side, segments: &[&str], label: &str, inputs: Vec<InputClaim>) -> usize {
        let segments: Vec<String> = segments.iter().map(|s| s.to_string()).collect();
        let meta = Meta {
            purpose: Purpose::Operation,
            operation: label.to_string(),
            on_behalf: label.to_string(),
            inputs,
        };
        self.runtime.block_on(self.guard.get(side, &segments, &[], meta)).unwrap()
    }

    fn ledger(&self) -> Ledger {
        let exploration = Exploration {
            rungs: Rungs::ALL,
            recipes: BTreeMap::new(),
            notes: Vec::new(),
            selections: BTreeMap::new(),
            partial: None,
        };
        ledger::from_transcript(&self.target.model, &self.guard.transcript(), &exploration, [&self.target.baseline, &self.target.candidate], "forged")
    }
}

fn answer(slot: &str, value: &str, seq: usize, pointer: &str, member: &str) -> InputClaim {
    InputClaim {
        slot: slot.to_string(),
        value: value.to_string(),
        source: Source::Answer {
            seq,
            pointer: pointer.to_string(),
            member: member.to_string(),
        },
    }
}

const ORG: &str = "GET /orgs/{orgKey}";

/// Reads one organisation of `nest` on both sides, the claim for its identifier written by
/// `claim` from the side, the transcript position of the list and the organisation's own
/// identifier. Returns the ledger's row and its count of values without provenance.
fn org_read(claim: impl Fn(Side, usize, &str) -> Vec<InputClaim>) -> (ledger::Row, usize) {
    let forgery = Forgery::new(Nest::new(0));
    for side in [Side::Baseline, Side::Candidate] {
        let org = format!("{}-org-1", mark(side));
        let list = forgery.send(side, &["orgs"], "GET /orgs", Vec::new());
        forgery.send(side, &["orgs", &org], ORG, claim(side, list, &org));
        forgery.send(side, &["orgs", "parity-absent-0"], ORG, Vec::new());
    }
    let ledger = forgery.ledger();
    (ledger.row(ORG).cloned().unwrap(), ledger.safety.values_without_provenance)
}

#[test]
fn an_honest_claim_stands_so_the_forged_ones_below_fail_for_their_own_reason() {
    let (row, unbacked) = org_read(|_, list, org| vec![answer("orgKey", org, list, "", "id")]);
    assert_eq!((row.class, row.tier.as_deref(), unbacked), (Class::Verified, Some("A"), 0), "{row:?}");
}

#[test]
fn provenance_the_cited_answer_must_carry_the_value_at_the_collection_and_member_claimed() {
    // The list is real and earlier, and the value is in it: under `id`, not under `title`.
    let (row, unbacked) = org_read(|_, list, org| vec![answer("orgKey", org, list, "", "title")]);
    assert_eq!(row.class, Class::UnverifiedInput, "{row:?}");
    assert_eq!(row.baseline.inputs[0].provenance, Provenance::Unknown);
    assert_eq!(unbacked, 2);
    // And not in a collection the answer does not have.
    let (row, _) = org_read(|_, list, org| vec![answer("orgKey", org, list, "/items", "id")]);
    assert_eq!(row.class, Class::UnverifiedInput, "{row:?}");
}

#[test]
fn provenance_the_cited_answer_must_come_before_the_request() {
    // The item is read first and the list only afterwards; the claim cites the list.
    let forgery = Forgery::new(Nest::new(0));
    for side in [Side::Baseline, Side::Candidate] {
        let org = format!("{}-org-1", mark(side));
        let next = forgery.guard.transcript().len() + 1;
        forgery.send(side, &["orgs", &org], ORG, vec![answer("orgKey", &org, next, "", "id")]);
        let list = forgery.send(side, &["orgs"], "GET /orgs", Vec::new());
        assert_eq!(list, next, "the claim cites the list that is read next");
        forgery.send(side, &["orgs", "parity-absent-0"], ORG, Vec::new());
    }
    let row = forgery.ledger().row(ORG).cloned().unwrap();
    assert_eq!(row.class, Class::UnverifiedInput, "{row:?}");
    assert_eq!(row.baseline.inputs[0].provenance, Provenance::Unknown);
}

/// A list that answers with an error whose body offers identifiers, and an item that answers
/// any of them.
fn offering(status: u16) -> Scripted {
    let description = document(
        "offering",
        BASE,
        vec![
            ("/things", get(vec![], object(&["things"], &["things"]))),
            ("/things/{thingId}", get(vec![path_parameter("thingId", "string")], object(&["id", "name"], &["id"]))),
        ],
    );
    Scripted::new("offering", description, move |request, _| match request.path()[..] {
        ["things"] => Answer::json(status, json!({ "error": "the list is gone", "did_you_mean": [{ "id": "x1", "name": "one" }, { "id": "x2", "name": "two" }] })),
        ["things", "x1"] => Answer::json(200, json!({ "id": "x1", "name": "one" })),
        ["things", "x2"] => Answer::json(200, json!({ "id": "x2", "name": "two" })),
        _ => Answer::not_found(),
    })
}

#[test]
fn provenance_the_cited_answer_must_be_its_operation_answering() {
    // The value stands in the body of a 404, at the collection and member the claim names.
    for status in [404, 500, 200] {
        let forgery = Forgery::new(offering(status));
        for side in [Side::Baseline, Side::Candidate] {
            let list = forgery.send(side, &["things"], "GET /things", Vec::new());
            forgery.send(side, &["things", "x1"], "GET /things/{thingId}", vec![answer("thingId", "x1", list, "/did_you_mean", "id")]);
            forgery.send(side, &["things", "parity-absent-0"], "GET /things/{thingId}", Vec::new());
        }
        let row = forgery.ledger().row("GET /things/{thingId}").cloned().unwrap();
        assert_eq!(row.baseline.status, Some(200), "the item was answered");
        assert_eq!(row.class, Class::UnverifiedInput, "list status {status}: {row:?}");
    }
}

#[test]
fn an_error_body_never_feeds_a_pool() {
    // The explorer itself: the list's error body, or a 200 that is not the list, offers
    // identifiers the item would answer. None of them is ever sent.
    for status in [404, 500, 200] {
        let run = run_in_process(offering(status), Rungs::ALL, Limits::default());
        let sent: Vec<&str> = run.seen.iter().map(|seen| seen.url.as_str()).filter(|url| url.contains("/things/")).collect();
        assert!(sent.is_empty(), "list status {status}: {sent:?}");
        assert_ne!(run.ledger.row("GET /things/{thingId}").unwrap().class, Class::Verified);
    }
}

/// An item address that answers whatever identifier it is asked for, except the absent one.
fn obliging() -> Scripted {
    let description = document(
        "obliging",
        BASE,
        vec![
            ("/things", get(vec![], array_of(&["id", "name"]))),
            ("/things/{thingId}", get(vec![path_parameter("thingId", "string")], object(&["id", "name"], &["id"]))),
        ],
    );
    Scripted::new("obliging", description, |request, _| match request.path()[..] {
        ["things"] => Answer::json(200, json!([{ "id": "a1", "name": "one" }, { "id": "a2", "name": "two" }])),
        ["things", "parity-absent-0"] => Answer::not_found(),
        ["things", id] => Answer::json(200, json!({ "id": id, "name": "whatever was asked for" })),
        _ => Answer::not_found(),
    })
}

#[test]
fn provenance_the_value_is_read_from_the_address_that_was_sent_and_not_from_the_claim() {
    // A made-up identifier is sent. The claim beside it names a listed one.
    let forgery = Forgery::new(obliging());
    for side in [Side::Baseline, Side::Candidate] {
        let list = forgery.send(side, &["things"], "GET /things", Vec::new());
        forgery.send(side, &["things", "made-up"], "GET /things/{thingId}", vec![answer("thingId", "a1", list, "", "id")]);
        forgery.send(side, &["things", "parity-absent-0"], "GET /things/{thingId}", Vec::new());
    }
    let ledger = forgery.ledger();
    let row = ledger.row("GET /things/{thingId}").unwrap();
    assert_eq!(row.baseline.status, Some(200), "the made-up identifier was answered");
    assert_eq!(row.class, Class::UnverifiedInput, "{row:?}");
    assert_eq!(ledger.safety.values_without_provenance, 2);
}

#[test]
fn provenance_declared_is_looked_up_in_the_description() {
    // The organisation is real and listed. The claim says the description gives its
    // identifier, which it does not.
    let (row, unbacked) = org_read(|_, _, org| {
        vec![InputClaim {
            slot: "orgKey".to_string(),
            value: org.to_string(),
            source: Source::Declared,
        }]
    });
    assert_eq!(row.class, Class::UnverifiedInput, "{row:?}");
    assert_eq!(unbacked, 2);
}

#[test]
fn a_value_with_no_provenance_at_all_is_never_verified() {
    // No claim is made. The value is real, the answer is as promised and the absent sibling
    // answers differently: everything but a source.
    let (row, unbacked) = org_read(|_, _, _| Vec::new());
    assert_eq!(row.baseline.status, Some(200));
    assert_eq!(row.class, Class::UnverifiedInput, "{row:?}");
    assert!(!row.baseline.verified && !row.candidate.verified);
    assert_eq!(unbacked, 2);
}

#[test]
fn the_guard_sends_exactly_the_address_that_was_built_or_nothing() {
    // An address that stays under the base path once the parser has rewritten it, and is not
    // the one that was built. The prefix check alone lets it through.
    let api = Nest::new(0);
    let target = synthetic_target(&api);
    let guard = Guard::new(InProcess::new(api), target.baseline.clone(), target.candidate.clone(), Limits::default());
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let meta = || Meta {
        purpose: Purpose::Operation,
        operation: "GET /orgs".to_string(),
        on_behalf: "GET /orgs".to_string(),
        inputs: Vec::new(),
    };
    let own = origin("nest", Side::Baseline);
    for built in [format!("{BASE}/orgs/x/../../status"), format!("{BASE}/labels/./../orgs"), format!("{BASE}/orgs/%2e%2e/status")] {
        let url = format!("{own}{built}");
        let refused = runtime.block_on(guard.dispatch(Side::Baseline, "GET", &url, Some(&built), meta()));
        assert!(matches!(refused, Err(Refused::BasePath(_))), "{built}: {refused:?}");
    }
    assert!(guard.inner().seen().is_empty(), "nothing reached the installation");
    // The address as built, unchanged by the parser, goes through.
    let built = format!("{BASE}/orgs");
    assert!(runtime.block_on(guard.dispatch(Side::Baseline, "GET", &format!("{own}{built}"), Some(&built), meta())).is_ok());
}

#[test]
fn a_described_query_value_written_as_a_template_is_left_out() {
    let query = |name: &str, example: Value| json!({ "name": name, "in": "query", "required": true, "schema": { "type": "string" }, "example": example });
    let mut search = get(vec![], array_of(&["id"]));
    search["get"]["parameters"] = json!([query("q", json!("{{$env.HOME}}")), query("shell", json!("${HOME}")), query("limit", json!("5"))]);
    let description = document("templated", BASE, vec![("/search", search)]);
    let api = Scripted::new("templated", description, |request, _| match request.path()[..] {
        ["search"] => Answer::json(200, json!([{ "id": 1 }])),
        _ => Answer::not_found(),
    });
    let run = run_in_process(api, Rungs::ALL, Limits::default());
    let searches: Vec<&str> = run.seen.iter().map(|seen| seen.url.as_str()).filter(|url| url.contains("/search")).collect();
    assert!(!searches.is_empty(), "the read was sent");
    let home = std::env::var("HOME").unwrap_or_default();
    for url in &searches {
        assert!(url.contains("limit=5"), "a plain described value is sent: {url}");
        assert!(!url.contains("q=") && !url.contains("shell="), "a templated value was sent: {url}");
        assert!(!url.contains("%7B%7B") && !url.contains("env.HOME") && !url.contains("%24%7B"), "{url}");
        assert!(home.is_empty() || !url.contains(&home.replace('/', "%2F")), "the process environment was rendered into {url}");
    }
}
