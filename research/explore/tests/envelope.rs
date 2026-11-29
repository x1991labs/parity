//! An answer is the operation's only when something in the run says so.
//!
//! A `200` that carries an error document is not the operation answering, whatever members it
//! happens to share with the promise. What tells them apart: the answer the same environment
//! gives at an address that names nothing, and what the description says about errors and
//! about the values a member may take.

use parity_engine::transport::Side;
use parity_explore::bench::{document, get, nest::Nest, object, perenv::PerEnv, scripted::Scripted, standin, Answer, BASE};
use parity_explore::candidates::Rungs;
use parity_explore::harness::{run_in_process, Run};
use parity_explore::probe::Limits;
use serde_json::{json, Value};

fn class(run: &Run, operation: &str) -> String {
    format!("{:?}", run.ledger.row(operation).unwrap_or_else(|| panic!("no row for {operation}")).class)
}

fn verified_on(run: &Run, both: bool) -> Vec<String> {
    run.ledger
        .rows
        .iter()
        .filter(|row| row.candidate.verified || (both && row.baseline.verified))
        .map(|row| format!("{} ({:?})", row.operation, row.class))
        .collect()
}

#[test]
fn nothing_is_verified_against_a_200_that_carries_an_error_document() {
    let mut found = Vec::new();
    for mode in standin::Mode::ENVELOPES {
        for both in [false, true] {
            let runs = [
                run_in_process(standin::StandIn::new(Nest::new(0), mode, both), Rungs::ALL, Limits::default()),
                run_in_process(standin::StandIn::new(PerEnv::new(0), mode, both), Rungs::ALL, Limits::default()),
            ];
            for run in runs {
                for operation in verified_on(&run, both) {
                    found.push(format!("{} with {mode:?} on {}: {operation}", run.ledger.target, if both { "both" } else { "the candidate" }));
                }
                assert!(
                    run.ledger.rows.iter().all(|row| !matches!(format!("{:?}", row.class).as_str(), "Verified" | "CandidateOnly")),
                    "{mode:?}: a row is verified in both or in the candidate only"
                );
            }
        }
    }
    assert!(found.is_empty(), "{} operations verified on a stand-in: {found:#?}", found.len());
}

#[test]
fn an_answer_that_an_absent_address_gets_too_is_not_the_operations() {
    // `perenv` has one operation that answers any identifier alike. It is reported apart and
    // is in no numerator, on either side.
    let run = run_in_process(PerEnv::new(0), Rungs::ALL, Limits::default());
    let lifecycle = run.ledger.row("GET /lifecycle/{deviceUid}").unwrap();
    assert!(lifecycle.baseline.absent_like_real && lifecycle.candidate.absent_like_real);
    assert!(!lifecycle.baseline.verified && !lifecycle.candidate.verified, "{lifecycle:?}");
    assert_eq!(class(&run, "GET /lifecycle/{deviceUid}"), "Undistinguished");
    // An operation whose absent sibling is answered differently is still verified.
    assert_eq!(class(&run, "GET /devices/{uid}"), "Verified");
    assert_eq!(class(&run, "GET /devices"), "Verified");
}

#[test]
fn every_read_that_answered_has_its_absent_sibling_asked_once_per_address() {
    // Every top-level read of `perenv` declares its members. They share one absent sibling.
    let run = run_in_process(PerEnv::new(0), Rungs::ALL, Limits::default());
    for side in ["baseline", "candidate"] {
        let asked = |address: &str| run.seen.iter().filter(|seen| seen.side == side && seen.url.ends_with(&format!("{BASE}{address}"))).count();
        assert_eq!(asked("/parity-absent-0"), 1, "{side}: the absent sibling of the top-level reads");
        assert_eq!(asked("/archive/parity-absent-0"), 1, "{side}: the absent sibling of `/archive/crates`");
        assert_eq!(asked("/depot/parity-absent-0"), 1, "{side}: the absent sibling of `/depot/crates`");
    }
    for operation in ["GET /devices", "GET /invoices", "GET /tickets", "GET /users", "GET /archive/crates", "GET /gadgets"] {
        assert_eq!(class(&run, operation), "Verified", "{operation}");
    }
}

fn status_api(candidate: impl Fn(&[&str]) -> Answer + Send + Sync + 'static, status_schema: Value) -> Scripted {
    let description = document("status", BASE, vec![("/status", get(vec![], status_schema))]);
    Scripted::new("status", description, move |request, _| {
        if request.side == Side::Candidate {
            return candidate(&request.path());
        }
        match request.path()[..] {
            ["status"] => Answer::json(200, json!({ "status": "ok", "version": "1.0" })),
            _ => Answer::not_found(),
        }
    })
}

#[test]
fn an_error_envelope_at_every_address_is_told_apart_by_the_absent_sibling() {
    let run = run_in_process(
        status_api(|_| Answer::json(200, json!({ "status": "error", "message": "no such route" })), object(&["status", "version"], &["status"])),
        Rungs::ALL,
        Limits::default(),
    );
    let row = run.ledger.row("GET /status").unwrap();
    assert!(row.baseline.verified, "the real installation is still verified: {row:?}");
    assert!(!row.candidate.verified, "{row:?}");
    assert_eq!(class(&run, "GET /status"), "BaselineOnly");
    assert!(row.candidate.absent_like_real);
}

#[test]
fn an_error_envelope_served_only_at_the_operations_address_is_told_apart_when_the_description_constrains_the_member() {
    // The stand-in knows the route table: the envelope at the described address, 404 elsewhere.
    // The description says which values `status` takes.
    let routed = |path: &[&str]| match path {
        ["status"] => Answer::json(200, json!({ "status": "error", "message": "upstream unavailable" })),
        _ => Answer::not_found(),
    };
    let mut schema = object(&["status", "version"], &["status"]);
    schema["properties"]["status"] = json!({ "type": "string", "enum": ["ok", "degraded"] });
    let run = run_in_process(status_api(routed, schema), Rungs::ALL, Limits::default());
    let row = run.ledger.row("GET /status").unwrap();
    assert!(row.baseline.verified && !row.candidate.verified, "{row:?}");
    assert!(row.candidate.reach.contains("not as promised"), "{}", row.candidate.reach);
}

#[test]
fn an_error_envelope_served_only_at_the_operations_address_is_told_apart_when_the_description_declares_the_error_document() {
    let routed = |path: &[&str]| match path {
        ["status"] => Answer::json(200, json!({ "status": "error", "message": "upstream unavailable" })),
        _ => Answer::not_found(),
    };
    let mut description = document("status", BASE, vec![("/status", get(vec![], object(&["status", "version"], &["status"])))]);
    description["paths"]["/status"]["get"]["responses"]["default"] =
        json!({ "description": "an error", "content": { "application/json": { "schema": object(&["status", "message"], &["status", "message"]) } } });
    let api = Scripted::new("status", description, move |request, _| {
        if request.side == Side::Candidate {
            return routed(&request.path());
        }
        match request.path()[..] {
            ["status"] => Answer::json(200, json!({ "status": "ok", "version": "1.0" })),
            _ => Answer::not_found(),
        }
    });
    let run = run_in_process(api, Rungs::ALL, Limits::default());
    let row = run.ledger.row("GET /status").unwrap();
    assert!(row.baseline.verified && !row.candidate.verified, "{row:?}");
    assert!(row.candidate.reach.contains("error document"), "{}", row.candidate.reach);
}

#[test]
fn what_stays_undecidable_an_envelope_with_the_promised_members_at_the_operations_address_only() {
    // The limit, pinned so that nobody takes it for closed. The stand-in answers the described
    // address with an error document that carries the required member, answers every other
    // address 404, and the description says nothing about errors or about the member's
    // values. Nothing checkable in the run tells this from the operation answering.
    let routed = |path: &[&str]| match path {
        ["status"] => Answer::json(200, json!({ "status": "error", "message": "upstream unavailable" })),
        _ => Answer::not_found(),
    };
    let run = run_in_process(status_api(routed, object(&["status", "version"], &["status"])), Rungs::ALL, Limits::default());
    assert_eq!(class(&run, "GET /status"), "Verified", "if this fails the limit has moved: update the record of what is undecidable");
}
