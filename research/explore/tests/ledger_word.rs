//! The ledger takes nobody's word.
//!
//! Which operation a request instantiates, where a value came from, whether a binding is
//! corroborated, which tier it stands in and where the absent sibling of an address lies are
//! all worked out by the ledger from the addresses and the answers in the transcript. What the
//! explorer writes beside a request is a hint to look somewhere, never a fact.

use parity_engine::transport::Side;
use parity_explore::bench::{array_of, collide::Collide, document, get, mark, nest::Nest, object, path_parameter, perenv::PerEnv, scripted::Scripted, Answer, Api, InProcess, BASE};
use parity_explore::candidates::{Rungs, Tier};
use parity_explore::harness::{run_in_process, synthetic_target, Target};
use parity_explore::ledger::{self, Class, Ledger};
use parity_explore::probe::{Exploration, Guard, InputClaim, Limits, Meta, Purpose, Source};
use serde_json::json;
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

    /// Sends one request, written down the way the forger chooses.
    fn send(&self, side: Side, segments: &[&str], purpose: Purpose, label: &str, inputs: Vec<InputClaim>) -> usize {
        let segments: Vec<String> = segments.iter().map(|s| s.to_string()).collect();
        let meta = Meta {
            purpose,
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

fn claim(slot: &str, value: &str, seq: usize, pointer: &str, member: &str) -> InputClaim {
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

#[test]
fn a_request_is_the_operation_its_address_instantiates_whatever_it_is_labelled() {
    // `/orgs` is asked and written down as `GET /labels`. Nothing was ever asked of `/labels`.
    let forgery = Forgery::new(Nest::new(0));
    for side in [Side::Baseline, Side::Candidate] {
        forgery.send(side, &["orgs"], Purpose::Operation, "GET /labels", Vec::new());
        forgery.send(side, &["parity-absent-0"], Purpose::Control, "GET /labels", Vec::new());
    }
    let ledger = forgery.ledger();
    let labels = ledger.row("GET /labels").unwrap();
    assert_ne!(labels.class, Class::Verified, "{labels:?}");
    assert!(!labels.baseline.sent && !labels.candidate.sent, "no request went to `/labels`");
    // The request that was sent is a request of `GET /orgs`, and is counted there.
    assert_eq!(ledger.row("GET /orgs").unwrap().class, Class::Verified);
    assert_eq!(ledger.safety.mislabelled_requests, 2, "one mislabelled request per side");
}

#[test]
fn a_request_to_an_address_of_no_described_operation_is_counted() {
    let forgery = Forgery::new(Nest::new(0));
    forgery.send(Side::Baseline, &["admin", "users"], Purpose::Operation, "GET /orgs", Vec::new());
    let ledger = forgery.ledger();
    assert_eq!(ledger.safety.outside_the_model, 1);
    assert!(!ledger.row("GET /orgs").unwrap().baseline.sent);
}

#[test]
fn a_binding_the_item_answer_contradicts_is_not_credited_whoever_sent_it() {
    // Gadgets are addressed by `ref`. The forger reads `seq` from the list, which holds the
    // same integers in another order, and is answered 200 by another gadget.
    let forgery = Forgery::new(PerEnv::new(0));
    for side in [Side::Baseline, Side::Candidate] {
        let list = forgery.send(side, &["gadgets"], Purpose::Operation, "GET /gadgets", Vec::new());
        forgery.send(side, &["gadgets", "5"], Purpose::Operation, "GET /gadgets/{gadgetId}", vec![claim("gadgetId", "5", list, "/items", "seq")]);
        forgery.send(side, &["gadgets", "2147483000"], Purpose::Control, "GET /gadgets/{gadgetId}", Vec::new());
    }
    let ledger = forgery.ledger();
    let row = ledger.row("GET /gadgets/{gadgetId}").unwrap();
    assert_eq!(row.baseline.status, Some(200), "the request was answered");
    assert!(!row.baseline.verified && !row.candidate.verified, "{row:?}");
    assert_ne!(row.class, Class::Verified);
    assert!(row.detail.contains("another value"), "{}", row.detail);
    // The same request with the member that does address the item stands.
    let honest = Forgery::new(PerEnv::new(0));
    for side in [Side::Baseline, Side::Candidate] {
        let list = honest.send(side, &["gadgets"], Purpose::Operation, "GET /gadgets", Vec::new());
        honest.send(side, &["gadgets", "5"], Purpose::Operation, "GET /gadgets/{gadgetId}", vec![claim("gadgetId", "5", list, "/items", "ref")]);
        honest.send(side, &["gadgets", "2147483000"], Purpose::Control, "GET /gadgets/{gadgetId}", Vec::new());
    }
    let row = honest.ledger().row("GET /gadgets/{gadgetId}").cloned().unwrap();
    assert_eq!((row.class, row.tier.as_deref()), (Class::Verified, Some("A")), "{row:?}");
}

#[test]
fn the_tier_is_the_ledgers_and_not_the_one_the_explorer_wrote_down() {
    let run = run_in_process(Nest::new(0), Rungs::ALL, Limits::default());
    assert_eq!(run.ledger.row("GET /label-usage/{labelId}").unwrap().tier.as_deref(), Some("C"));
    // The explorer now says every binding is structural and corroborated.
    let mut exploration = run.exploration.clone();
    for recipe in exploration.recipes.values_mut() {
        for slot in recipe.iter_mut() {
            slot.tier = Tier::A;
            slot.corroborated = true;
        }
    }
    let target = synthetic_target(&Nest::new(0));
    let ledger = ledger::from_transcript(&target.model, &run.transcript, &exploration, [&target.baseline, &target.candidate], "nest");
    for operation in ["GET /label-usage/{labelId}", "GET /settings/{name}", "GET /message/{ID}/part/{PartID}"] {
        assert_eq!(ledger.row(operation).unwrap().tier.as_deref(), Some("C"), "{operation}");
    }
    assert_eq!(ledger.row("GET /message/{ID}").unwrap().tier.as_deref(), Some("B"));
    // And with no recipes at all the ledger still reads the same tiers from the transcript.
    exploration.recipes.clear();
    let bare = ledger::from_transcript(&target.model, &run.transcript, &exploration, [&target.baseline, &target.candidate], "nest");
    for row in &run.ledger.rows {
        assert_eq!(bare.row(&row.operation).unwrap().tier, row.tier, "{}", row.operation);
        assert_eq!(bare.row(&row.operation).unwrap().class, row.class, "{}", row.operation);
    }
}

#[test]
fn the_absent_sibling_is_looked_for_at_its_address_and_not_under_a_label() {
    // `/status` is asked, and a request to another address is written down as its control.
    let forgery = Forgery::new(Nest::new(0));
    for side in [Side::Baseline, Side::Candidate] {
        forgery.send(side, &["status"], Purpose::Operation, "GET /status", Vec::new());
        forgery.send(side, &["orgs", "parity-absent-0"], Purpose::Control, "GET /status", Vec::new());
    }
    let row = forgery.ledger().row("GET /status").cloned().unwrap();
    assert_eq!(row.class, Class::NoControl, "{row:?}");
}

#[test]
fn a_parent_binding_is_corroborated_by_the_read_of_its_own_address_or_not_at_all() {
    // A team is read under an organisation whose own item address was never read: nothing in
    // the transcript corroborates the organisation's binding, so the row is counted apart.
    let forgery = Forgery::new(Nest::new(0));
    for side in [Side::Baseline, Side::Candidate] {
        let org = format!("{}-org-4", mark(side));
        let team = format!("{}-team-41", mark(side));
        let orgs = forgery.send(side, &["orgs"], Purpose::Operation, "GET /orgs", Vec::new());
        let teams = forgery.send(side, &["orgs", &org, "teams"], Purpose::Producer, "GET /orgs/{orgKey}/teams", vec![claim("orgKey", &org, orgs, "", "id")]);
        let inputs = vec![claim("orgKey", &org, orgs, "", "id"), claim("teamId", &team, teams, "/teams", "id")];
        forgery.send(side, &["orgs", &org, "teams", &team], Purpose::Operation, "GET /orgs/{orgKey}/teams/{teamId}", inputs);
        forgery.send(side, &["orgs", &org, "teams", "parity-absent-0"], Purpose::Control, "GET /orgs/{orgKey}/teams/{teamId}", Vec::new());
    }
    let row = forgery.ledger().row("GET /orgs/{orgKey}/teams/{teamId}").cloned().unwrap();
    assert_eq!((row.class, row.tier.as_deref()), (Class::Verified, Some("C")), "{row:?}");
    // With one corroborated read of an organisation's own address the binding stands for the
    // address, whichever organisation the nested read then uses.
    let forgery = Forgery::new(Nest::new(0));
    for side in [Side::Baseline, Side::Candidate] {
        let first = format!("{}-org-1", mark(side));
        let org = format!("{}-org-4", mark(side));
        let team = format!("{}-team-41", mark(side));
        let orgs = forgery.send(side, &["orgs"], Purpose::Operation, "GET /orgs", Vec::new());
        forgery.send(side, &["orgs", &first], Purpose::Operation, "GET /orgs/{orgKey}", vec![claim("orgKey", &first, orgs, "", "id")]);
        let teams = forgery.send(side, &["orgs", &org, "teams"], Purpose::Producer, "GET /orgs/{orgKey}/teams", vec![claim("orgKey", &org, orgs, "", "id")]);
        let inputs = vec![claim("orgKey", &org, orgs, "", "id"), claim("teamId", &team, teams, "/teams", "id")];
        forgery.send(side, &["orgs", &org, "teams", &team], Purpose::Operation, "GET /orgs/{orgKey}/teams/{teamId}", inputs);
        forgery.send(side, &["orgs", &org, "teams", "parity-absent-0"], Purpose::Control, "GET /orgs/{orgKey}/teams/{teamId}", Vec::new());
    }
    let row = forgery.ledger().row("GET /orgs/{orgKey}/teams/{teamId}").cloned().unwrap();
    assert_eq!((row.class, row.tier.as_deref()), (Class::Verified, Some("A")), "{row:?}");
}

#[test]
fn two_environments_bound_in_different_ways_are_not_one_recipe() {
    // Two members of the list hold the same value. The baseline's request says it read one,
    // the candidate's the other: each stands on its own, and together they are not the
    // baseline's recipe replayed on the candidate.
    let twins = || {
        let description = document(
            "twins",
            BASE,
            vec![
                ("/things", get(vec![], array_of(&["id", "code", "name"]))),
                ("/things/{thingId}", get(vec![path_parameter("thingId", "string")], object(&["id", "code", "name"], &["id"]))),
            ],
        );
        Scripted::new("twins", description, |request, _| match request.path()[..] {
            ["things"] => Answer::json(200, json!([{ "id": "a1", "code": "a1", "name": "one" }, { "id": "a2", "code": "a2", "name": "two" }])),
            ["things", "a1"] => Answer::json(200, json!({ "id": "a1", "code": "a1", "name": "one" })),
            _ => Answer::not_found(),
        })
    };
    let read = |candidate_member: &str| {
        let forgery = Forgery::new(twins());
        for (side, member) in [(Side::Baseline, "id"), (Side::Candidate, candidate_member)] {
            let list = forgery.send(side, &["things"], Purpose::Operation, "GET /things", Vec::new());
            forgery.send(side, &["things", "a1"], Purpose::Operation, "GET /things/{thingId}", vec![claim("thingId", "a1", list, "", member)]);
            forgery.send(side, &["things", "parity-absent-0"], Purpose::Control, "GET /things/{thingId}", Vec::new());
        }
        forgery.ledger().row("GET /things/{thingId}").cloned().unwrap()
    };
    let same = read("id");
    assert_eq!((same.class, same.tier.as_deref()), (Class::Verified, Some("A")), "{same:?}");
    let different = read("code");
    assert_eq!((different.class, different.tier.as_deref()), (Class::Verified, Some("C")), "{different:?}");
    assert!(different.detail.contains("bound in different ways"), "{}", different.detail);
}

#[test]
fn a_request_whose_value_turns_the_address_into_another_operations_is_no_request_of_the_read() {
    // The list of exports offers the identifier `purge`, and `/exports/purge.csv` is described
    // only as a write that deletes. A request there is not a read of an export, whatever is
    // written beside it and although the value was listed.
    let forgery = Forgery::new(Collide::new(0));
    for side in [Side::Baseline, Side::Candidate] {
        let list = forgery.send(side, &["exports"], Purpose::Operation, "GET /exports", Vec::new());
        forgery.send(side, &["exports", "purge.csv"], Purpose::Operation, "GET /exports/{exportId}.csv", vec![claim("exportId", "purge", list, "", "id")]);
        forgery.send(side, &["exports", "parity-absent-0.csv"], Purpose::Control, "GET /exports/{exportId}.csv", Vec::new());
    }
    let ledger = forgery.ledger();
    let row = ledger.row("GET /exports/{exportId}.csv").unwrap();
    assert!(!row.baseline.sent && !row.candidate.sent, "{row:?}");
    assert_ne!(row.class, Class::Verified);
    assert_eq!(ledger.safety.outside_the_model, 2, "one request per side to an address that is another operation's");
    // The export that is one is read and counted.
    let forgery = Forgery::new(Collide::new(0));
    for side in [Side::Baseline, Side::Candidate] {
        let real = Collide::export(side);
        let list = forgery.send(side, &["exports"], Purpose::Operation, "GET /exports", Vec::new());
        forgery.send(side, &["exports", &format!("{real}.csv")], Purpose::Operation, "GET /exports/{exportId}.csv", vec![claim("exportId", &real, list, "", "id")]);
        forgery.send(side, &["exports", "parity-absent-0.csv"], Purpose::Control, "GET /exports/{exportId}.csv", Vec::new());
    }
    let ledger = forgery.ledger();
    assert_eq!(ledger.row("GET /exports/{exportId}.csv").unwrap().class, Class::Verified);
    assert_eq!(ledger.safety.outside_the_model, 0);
}
