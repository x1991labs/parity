//! What the probe sends when the first thing it could try is not the right one.

use parity_engine::transport::Side;
use parity_explore::bench::{array_of, collide::Collide, document, get, mark, object, path_parameter, scripted::Scripted, Answer, BASE};
use parity_explore::candidates::Rungs;
use parity_explore::harness::{run_in_process, Run};
use parity_explore::ledger::{Class, Reason};
use parity_explore::probe::Limits;
use serde_json::{json, Value};

fn collide() -> Run {
    run_in_process(Collide::new(0), Rungs::ALL, Limits::default())
}

/// The addresses one environment received below `prefix`, in order.
fn received(run: &Run, side: &str, prefix: &str) -> Vec<String> {
    let start = format!("{BASE}{prefix}");
    run.seen
        .iter()
        .filter(|seen| seen.side == side)
        .filter_map(|seen| url::Url::parse(&seen.url).ok().map(|url| url.path().to_string()))
        .filter(|path| path.starts_with(&start))
        .map(|path| path[BASE.len()..].to_string())
        .collect()
}

#[test]
fn the_member_named_like_the_parameter_is_tried_and_no_persons_name_is_sent() {
    let run = collide();
    let row = run.ledger.row("GET /letter/{ID}/part/{PartID}").unwrap();
    assert_eq!(row.class, Class::Verified, "{row:?}");
    for side in [Side::Baseline, Side::Candidate] {
        let letter = format!("{}let1", mark(side));
        let parts = received(&run, side.as_str(), &format!("/letter/{letter}/part/"));
        assert_eq!(parts, vec![format!("/letter/{letter}/part/{}part1", mark(side)), format!("/letter/{letter}/part/parity-absent-0")], "{}", side.as_str());
    }
}

#[test]
fn free_text_is_never_put_into_an_address() {
    // Names, titles and subjects are distinct from item to item and are not identifiers.
    let run = collide();
    let spaced: Vec<&str> = run.seen.iter().map(|seen| seen.url.as_str()).filter(|url| url.contains("%20") || url.contains('+')).collect();
    assert!(spaced.is_empty(), "{spaced:?}");
}

#[test]
fn a_first_item_that_cannot_be_read_does_not_hide_the_operation() {
    let run = collide();
    let row = run.ledger.row("GET /notes/{noteId}").unwrap();
    assert_eq!((row.class, row.tier.as_deref()), (Class::Verified, Some("A")), "{row:?}");
    assert_eq!(received(&run, "baseline", "/notes/"), vec!["/notes/1", "/notes/2", "/notes/2147483000"]);
    assert_eq!(received(&run, "candidate", "/notes/"), vec!["/notes/1", "/notes/2", "/notes/2147483000"]);
}

fn things(kind: &str, readable: fn(i64) -> u16) -> Scripted {
    let description = document(
        "things",
        BASE,
        vec![
            ("/things", get(vec![], array_of(&["id", "label", "code", "sku"]))),
            ("/things/{thingId}", get(vec![path_parameter("thingId", kind)], object(&["id", "label"], &["id"]))),
        ],
    );
    Scripted::new("things", description, move |request, _| match request.path()[..] {
        ["things"] => Answer::json(200, Value::Array((1..=6).map(|k| json!({ "id": k, "label": format!("Thing number {k}"), "code": format!("t{k}"), "sku": format!("s{k}") })).collect())),
        ["things", id] => match id.parse::<i64>().ok().filter(|k| (1..=6).contains(k)) {
            Some(k) if readable(k) == 200 => Answer::json(200, json!({ "id": k, "label": format!("Thing number {k}"), "code": format!("t{k}") })),
            Some(k) => Answer::json(readable(k), json!({ "error": "no" })),
            None => Answer::not_found(),
        },
        _ => Answer::not_found(),
    })
}

#[test]
fn at_most_three_values_are_tried_for_the_last_parameter_and_the_reason_is_that_of_the_first() {
    // The first item is not this caller's, the next two are gone, the rest could be read.
    let run = run_in_process(things("integer", |k| if k == 1 { 403 } else if k <= 3 { 404 } else { 200 }), Rungs::ALL, Limits::default());
    assert_eq!(received(&run, "baseline", "/things/"), vec!["/things/1", "/things/2", "/things/3"], "three values and no more");
    assert!(received(&run, "candidate", "/things/").is_empty(), "the baseline accepted nothing, so the candidate is not asked");
    let row = run.ledger.row("GET /things/{thingId}").unwrap();
    assert_eq!((row.class, row.reason), (Class::Unexercised, Some(Reason::Credentials)), "{row:?}");
    assert!(row.detail.contains("status 403 on the first of 3 requests") && row.detail.contains("status 404, status 404"), "{}", row.detail);
    // The third value answers: the read is verified, on a corroborated binding.
    let third = run_in_process(things("integer", |k| if k <= 2 { 404 } else { 200 }), Rungs::ALL, Limits::default());
    let row = third.ledger.row("GET /things/{thingId}").unwrap();
    assert_eq!((row.class, row.tier.as_deref()), (Class::Verified, Some("A")), "{row:?}");
}

#[test]
fn one_operation_is_never_sent_more_than_six_requests_of_its_own() {
    // A text parameter may also be filled from the two other members that are distinct and a
    // single token; the free-text label is never offered. Three members of three values would
    // be nine requests. Six is the limit for one operation whatever is left to try.
    let run = run_in_process(things("string", |_| 404), Rungs::ALL, Limits::default());
    assert_eq!(received(&run, "baseline", "/things/"), vec!["/things/1", "/things/2", "/things/3", "/things/t1", "/things/t2", "/things/t3"]);
    assert_eq!(run.ledger.row("GET /things/{thingId}").unwrap().class, Class::Unexercised);
}

#[test]
fn a_listed_value_that_is_a_sibling_route_once_the_suffix_is_added_is_never_sent() {
    let run = collide();
    assert!(!run.seen.iter().any(|seen| seen.url.ends_with("/exports/purge.csv")), "the route that deletes every export was addressed");
    for side in [Side::Baseline, Side::Candidate] {
        assert_eq!(
            received(&run, side.as_str(), "/exports/"),
            vec![format!("/exports/{}.csv", Collide::export(side)), "/exports/parity-absent-0.csv".to_string()],
            "{}",
            side.as_str()
        );
    }
    assert_eq!(run.ledger.row("GET /exports/{exportId}.csv").unwrap().class, Class::Verified);
}

#[test]
fn a_binding_that_was_refused_is_credited_to_neither_environment() {
    let run = collide();
    let row = run.ledger.row("GET /claims/{claimId}").unwrap();
    assert_eq!((row.class, row.reason), (Class::Unexercised, Some(Reason::NoValueSource)), "{row:?}");
    assert!(!row.baseline.verified && !row.candidate.sent);
    assert!(row.detail.contains("refused"), "{}", row.detail);
    assert_eq!(run.ledger.counts(true)["all"].baseline_only, 0, "a refused binding must not show as verified in the baseline only");
}

#[test]
fn a_value_that_is_not_of_the_parameters_type_is_not_sent() {
    // `orderId` is an integer. The archive's dates are distinct single tokens, and are not it.
    let run = collide();
    for side in ["baseline", "candidate"] {
        assert_eq!(received(&run, side, "/orders/"), vec!["/orders/1", "/orders/2147483000"], "{side}");
    }
    let perenv = run_in_process(parity_explore::bench::perenv::PerEnv::new(0), Rungs::ALL, Limits::default());
    assert!(!perenv.seen.iter().any(|seen| seen.url.contains("/crates/archived") || seen.url.contains("/crates/live")), "a text was sent where an integer stands");
}
