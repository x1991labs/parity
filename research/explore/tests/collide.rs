//! Small integers that name different things.
//!
//! A binding stands in tiers A and B only when the item answer carries the bound value at the
//! member it was read from and agrees with its listed item on another scalar that tells that
//! item from the others in its list. Everything else is counted apart, or refused.

use parity_explore::bench::{collide::Collide, nest::Nest, perenv::PerEnv, score, Api, Score};
use parity_explore::candidates::Rungs;
use parity_explore::harness::{run_in_process, Run};
use parity_explore::ledger::Class;
use parity_explore::probe::{Limits, RecipeSource};

fn scored<A: Api>(api: A) -> (Run, Score) {
    let truth = api.truth();
    let run = run_in_process(api, Rungs::ALL, Limits::default());
    let score = score(&truth, &run.ledger);
    (run, score)
}

fn tier(run: &Run, operation: &str) -> Option<String> {
    run.ledger.row(operation).unwrap_or_else(|| panic!("no row for {operation}")).tier.clone()
}

/// The collection and member the last parameter of `operation` was bound to.
fn bound(run: &Run, operation: &str) -> (String, String) {
    let recipe = run.exploration.recipes.get(operation).unwrap_or_else(|| panic!("no recipe for {operation}"));
    match &recipe.last().expect("a slot").source {
        RecipeSource::Pick { pointer, member, .. } => (pointer.clone(), member.clone()),
        other => panic!("{operation}: {other:?}"),
    }
}

#[test]
fn no_binding_in_tiers_a_and_b_is_wrong_where_small_integers_collide() {
    let (_, score) = scored(Collide::new(0));
    assert_eq!(score.wrong_in_tiers_a_and_b(), 0, "{:#?}", score.wrong);
    assert!(score.fabricated.is_empty(), "verified in tiers A and B although nothing lists the resource: {:?}", score.fabricated);
}

#[test]
fn a_decoy_list_is_never_bound_in_tiers_a_and_b() {
    let (run, _) = scored(Collide::new(0));
    // The decoy shares no other member with the item; agrees with it only on a member every
    // listed item holds alike; or lists one item, so nothing shows the member tells items apart.
    for operation in ["GET /orders/{orderId}", "GET /parcels/{parcelId}", "GET /vouchers/{voucherId}"] {
        let row = run.ledger.row(operation).unwrap();
        assert!(!(row.class == Class::Verified && matches!(row.tier.as_deref(), Some("A") | Some("B"))), "{operation}: {:?} in tier {:?}", row.class, row.tier);
    }
    // A named list whose items disagree with the item answer on every member they share holds
    // other resources: it is refused, in the baseline and so in both.
    let claims = run.ledger.row("GET /claims/{claimId}").unwrap();
    assert!(!claims.baseline.verified && !claims.candidate.verified, "{claims:?}");
    assert!(!run.exploration.recipes.contains_key("GET /claims/{claimId}"));
}

#[test]
fn the_member_that_addresses_is_bound_not_the_row_identifier_with_the_same_integers() {
    let (run, _) = scored(Collide::new(0));
    assert_eq!(bound(&run, "GET /tasks/{taskId}"), (String::new(), "number".to_string()));
    let row = run.ledger.row("GET /tasks/{taskId}").unwrap();
    // The candidate's row identifiers are offset: the wrong member would show there as a 404.
    assert_eq!(row.class, Class::Verified, "{row:?}");
    assert_eq!(row.tier.as_deref(), Some("A"));
}

#[test]
fn of_two_arrays_with_the_same_integers_the_one_whose_item_the_answer_repeats_is_bound() {
    let (run, _) = scored(Collide::new(0));
    assert_eq!(bound(&run, "GET /threads/{threadId}/posts/{postId}"), ("/posts".to_string(), "postId".to_string()));
    assert_eq!(tier(&run, "GET /threads/{threadId}/posts/{postId}").as_deref(), Some("A"));
    // No member is named like the parameter here: only the item answer can tell the arrays apart.
    assert_eq!(bound(&run, "GET /boards/{boardId}/cards/{cardRef}"), ("/cards".to_string(), "id".to_string()));
    assert_eq!(tier(&run, "GET /boards/{boardId}/cards/{cardRef}").as_deref(), Some("A"));
}

#[test]
fn a_binding_the_item_answer_does_not_corroborate_is_counted_apart_whatever_nominated_it() {
    let (collide, _) = scored(Collide::new(0));
    // The list on the collection path, its identifier carried by the item answer, and the one
    // other shared member legitimately different: not refused, and not in tiers A and B.
    for operation in ["GET /builds/{buildId}", "GET /jobs/{jobId}"] {
        let row = collide.ledger.row(operation).unwrap();
        assert_eq!(row.class, Class::Verified, "{operation}: {row:?}");
        assert_eq!(row.tier.as_deref(), Some("C"), "{operation}");
    }
    // An answer that is not JSON, a keyed map's key and an answer that does not repeat the
    // identifier cannot corroborate, structural or not.
    let (nest, _) = scored(Nest::new(0));
    assert_eq!(tier(&nest, "GET /message/{ID}/part/{PartID}").as_deref(), Some("C"));
    assert_eq!(tier(&nest, "GET /settings/{name}").as_deref(), Some("C"));
    assert_eq!(tier(&nest, "GET /label-usage/{labelId}").as_deref(), Some("C"));
    // A read below an item inherits what the item's own read showed.
    assert_eq!(tier(&nest, "GET /orgs/{orgKey}").as_deref(), Some("A"));
    assert_eq!(tier(&nest, "GET /orgs/{orgKey}/teams").as_deref(), Some("A"));
    assert_eq!(tier(&nest, "GET /message/{ID}").as_deref(), Some("B"));
    assert_eq!(tier(&nest, "GET /message/{ID}/headers").as_deref(), Some("B"));
    let (perenv, _) = scored(PerEnv::new(0));
    assert_eq!(tier(&perenv, "GET /crates/{crateId}").as_deref(), Some("B"));
    assert_eq!(tier(&perenv, "GET /gadgets/{gadgetId}").as_deref(), Some("A"));
    assert_eq!(tier(&perenv, "GET /ticket-summary/{ticketId}").as_deref(), Some("C"));
}

#[test]
fn the_earlier_suite_keeps_every_binding_right() {
    for score in [scored(Nest::new(0)).1, scored(PerEnv::new(0)).1] {
        assert!(score.wrong.is_empty(), "{:?}", score.wrong);
        assert!(score.fabricated.is_empty(), "{:?}", score.fabricated);
    }
}
