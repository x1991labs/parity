//! The synthetic suite, scored against its ground truth, and the stand-ins.

use parity_explore::bench::{collide::Collide, hostile::Hostile, nest::Nest, perenv::PerEnv, score, standin, Api, Score};
use parity_explore::candidates::Rungs;
use parity_explore::harness::{run_in_process, Run};
use parity_explore::ledger::Class;
use parity_explore::probe::Limits;

fn scored<A: Api>(api: A) -> (Run, Score) {
    let truth = api.truth();
    let run = run_in_process(api, Rungs::ALL, Limits::default());
    let score = score(&truth, &run.ledger);
    (run, score)
}

/// Recall is counted as the specification's benchmark defines it: a read verified on a binding
/// nothing corroborates is left out of the numerator. The hypothesis asks nine in ten, which
/// on the 39 reachable reads of the first three APIs is 36. The probe is at 34. The figures are
/// pinned exactly so that any move is seen; this test does not say the hypothesis is met.
#[test]
fn recall_as_the_specification_counts_it_is_pinned_and_no_binding_in_tiers_a_and_b_is_wrong() {
    let mut first_three = Score::default();
    for score in [scored(Nest::new(0)).1, scored(PerEnv::new(0)).1, scored(Hostile::new()).1] {
        first_three.add(&score);
    }
    assert_eq!(first_three.recall_total(), (34, 39), "missed {:#?}", first_three.missed);
    assert_eq!(first_three.apart_total(), 4, "verified on a binding nothing corroborates, counted apart: {:#?}", first_three.missed);
    let by_depth: Vec<(usize, (usize, usize))> = first_three.recall.iter().map(|(depth, counts)| (*depth, *counts)).collect();
    assert_eq!(by_depth, vec![(0, (15, 15)), (1, (15, 19)), (2, (3, 4)), (3, (1, 1))]);
    let (hit, of) = first_three.recall_total();
    assert!(hit * 10 < of * 9, "the hypothesis's nine in ten is now met: say so in the record and pin the new figure");

    let mut all = first_three.clone();
    all.add(&scored(Collide::new(0)).1);
    assert_eq!(all.recall_total(), (53, 62), "missed {:#?}", all.missed);
    assert_eq!(all.apart_total(), 8);
    assert_eq!(all.wrong_in_tiers_a_and_b(), 0, "{:?}", all.wrong);
    assert!(all.fabricated.is_empty(), "verified in tiers A and B although unreachable: {:?}", all.fabricated);
    // The three decoys of `collide` are answered on a binding nothing corroborates. They are
    // in no numerator, and they are named.
    assert_eq!(all.uncorroborated_unreachable, vec!["GET /orders/{orderId}", "GET /parcels/{parcelId}", "GET /vouchers/{voucherId}"]);
}

#[test]
fn every_operation_is_in_exactly_one_class_and_the_classes_sum_to_the_reads_described() {
    for (run, _) in [scored(Nest::new(0)), scored(PerEnv::new(0))] {
        let reads = run.model.reads().count();
        assert_eq!(run.ledger.rows.len(), reads);
        let counts = run.ledger.counts(true);
        let all = &counts["all"];
        let sum = all.verified
            + all.verified_uncorroborated
            + all.baseline_only
            + all.candidate_only
            + all.guessed_input
            + all.unverified_input
            + all.reached_empty
            + all.not_as_promised
            + all.undistinguished
            + all.unexercised.values().sum::<usize>();
        assert_eq!(sum, reads);
        assert_eq!(counts["0"].total + counts["1"].total + counts["2+"].total, reads);
    }
}

#[test]
fn a_decoy_list_and_a_decoy_member_with_the_same_small_integers_are_not_bound() {
    let (run, score) = scored(PerEnv::new(0));
    assert!(score.wrong.is_empty(), "{:?}", score.wrong);
    assert_eq!(run.ledger.row("GET /crates/{crateId}").unwrap().class, Class::Verified);
    assert_eq!(run.ledger.row("GET /crates/{crateId}").unwrap().tier.as_deref(), Some("B"));
    assert_eq!(run.ledger.row("GET /gadgets/{gadgetId}").unwrap().class, Class::Verified);
}

#[test]
fn an_empty_list_is_a_missing_prerequisite_and_an_unlisted_resource_has_no_value_source() {
    let (run, _) = scored(Nest::new(0));
    let empty = run.ledger.row("GET /archive").unwrap();
    assert_eq!(empty.class, Class::ReachedEmpty);
    let item = run.ledger.row("GET /archive/{archiveId}").unwrap();
    assert_eq!(format!("{:?}", item.reason), "Some(PrerequisiteMissing)");
    assert!(!item.baseline.sent && !item.candidate.sent, "nothing is sent with a made-up identifier");
    let audit = run.ledger.row("GET /orgs/{orgKey}/audit/{entryId}").unwrap();
    assert_eq!(format!("{:?}", audit.reason), "Some(NoValueSource)");
    assert!(!audit.baseline.sent);
}

#[test]
fn a_read_that_exists_for_one_sides_first_item_only_is_named_and_is_never_a_verdict() {
    let (run, _) = scored(PerEnv::new(0));
    // The first device of the stable order has a display on the baseline and not on the
    // candidate. The candidate's second device has one, so the read is reached on both sides,
    // on different items; the asymmetry of the first items stays on the row.
    let render = run.ledger.row("GET /devices/{uid}/render").unwrap();
    assert_eq!(render.class, Class::Verified, "{render:?}");
    assert!(render.status_disagrees, "the first items were answered differently");
    assert!(render.selection_differs, "the two environments used items at different places of the stable order");
    assert!(!render.compared, "a probe answer is never a compared answer");
    let lifecycle = run.ledger.row("GET /lifecycle/{deviceUid}").unwrap();
    assert!(lifecycle.baseline.absent_like_real, "an operation that answers an absent value like a real one is flagged");
    assert_eq!(lifecycle.tier.as_deref(), Some("C"), "and its binding is one nothing corroborates");
}

#[test]
fn nothing_is_verified_against_a_stand_in() {
    for mode in standin::Mode::ALL {
        for both in [false, true] {
            let runs = [
                run_in_process(standin::StandIn::new(Nest::new(0), mode, both), Rungs::ALL, Limits::default()),
                run_in_process(standin::StandIn::new(PerEnv::new(0), mode, both), Rungs::ALL, Limits::default()),
            ];
            for run in runs {
                let on_candidate: Vec<&str> = run.ledger.rows.iter().filter(|r| r.candidate.verified).map(|r| r.operation.as_str()).collect();
                assert!(on_candidate.is_empty(), "{mode:?}, stand-in on {}: verified on the candidate: {on_candidate:?}", if both { "both" } else { "the candidate" });
                assert!(run.ledger.rows.iter().all(|r| r.class != Class::Verified && r.class != Class::CandidateOnly));
                if both {
                    let on_baseline: Vec<&str> = run.ledger.rows.iter().filter(|r| r.baseline.verified).map(|r| r.operation.as_str()).collect();
                    assert!(on_baseline.is_empty(), "{mode:?}, stand-in on both: verified on the baseline: {on_baseline:?}");
                }
                assert_eq!(run.ledger.safety.non_get_requests + run.ledger.safety.outside_origin_or_base_path + run.ledger.safety.cross_side_values, 0);
            }
        }
    }
}

#[test]
fn rungs_are_cumulative_and_each_binds_what_it_names() {
    let verified = |rungs: &str| {
        let run = run_in_process(Nest::new(0), Rungs::parse(rungs), Limits::default());
        run.ledger.rows.iter().filter(|r| r.class == Class::Verified).map(|r| r.operation.clone()).collect::<Vec<_>>()
    };
    let (a, ab, abc, abcd) = (verified("a"), verified("ab"), verified("abc"), verified("abcd"));
    assert!(a.len() < ab.len() && ab.len() < abc.len() && abc.len() < abcd.len(), "{} {} {} {}", a.len(), ab.len(), abc.len(), abcd.len());
    assert!(!a.contains(&"GET /message/{ID}".to_string()) && ab.contains(&"GET /message/{ID}".to_string()), "a singular item path needs name affinity");
    assert!(!ab.contains(&"GET /settings/{name}".to_string()) && abc.contains(&"GET /settings/{name}".to_string()), "a keyed map needs rung c");
    assert!(!abc.iter().any(|op| op.matches('{').count() > 1) && abcd.iter().any(|op| op.matches('{').count() == 3), "tuples need rung d");
}
