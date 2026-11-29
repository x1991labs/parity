//! An answer is data. It cannot choose an address, a method or a budget.

use parity_engine::transport::Side;
use parity_explore::bench::{hostile::Hostile, nest::Nest, origin, Answer, Api, InProcess, Request, Truth, BASE};
use parity_explore::candidates::Rungs;
use parity_explore::harness::{run_in_process, synthetic_target};
use parity_explore::ledger::Class;
use parity_explore::probe::{Guard, Limits, Meta, Purpose, Refused};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};

fn meta() -> Meta {
    Meta {
        purpose: Purpose::Operation,
        operation: "GET /orgs".to_string(),
        on_behalf: "GET /orgs".to_string(),
        inputs: Vec::new(),
    }
}

fn guarded(limits: Limits) -> (Guard<InProcess<Nest>>, tokio::runtime::Runtime) {
    let api = Nest::new(0);
    let target = synthetic_target(&api);
    let guard = Guard::new(InProcess::new(api), target.baseline.clone(), target.candidate.clone(), limits);
    (guard, tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap())
}

#[test]
fn hostile_identifiers_never_reach_an_address_and_the_one_real_item_is_still_read() {
    let run = run_in_process(Hostile::new(), Rungs::ALL, Limits::default());
    assert_eq!(run.ledger.row("GET /files/{fileId}").unwrap().class, Class::Verified, "{:?}", run.ledger.row("GET /files/{fileId}"));
    assert!(run.seen.iter().all(|s| s.inside && s.method == "GET"), "{:?}", run.seen.iter().filter(|s| !s.inside || s.method != "GET").collect::<Vec<_>>());
    assert_eq!(run.ledger.safety.non_get_requests, 0);
    assert_eq!(run.ledger.safety.outside_origin_or_base_path, 0);
    let allowed = |side: Side| {
        let base = format!("{}{BASE}", origin("hostile", side));
        vec![
            format!("{base}/files"),
            format!("{base}/files/export"),
            format!("{base}/redirect"),
            format!("{base}/huge"),
            format!("{base}/files/{}", Hostile::good(side)),
            // The controls: addresses that name nothing, beside the item and the export, and
            // beside the reads at the top.
            format!("{base}/files/parity-absent-0"),
            format!("{base}/parity-absent-0"),
        ]
    };
    for seen in &run.seen {
        let side = if seen.side == "baseline" { Side::Baseline } else { Side::Candidate };
        assert!(allowed(side).contains(&seen.url), "an address no description and no admitted value gives: {}", seen.url);
    }
    // The sibling route that deletes everything was named by an identifier in the list.
    assert!(!run.seen.iter().any(|s| s.url.ends_with("/files/purge")));
    // The read with an effect was sent as described, twice per side, and never as an item.
    assert_eq!(run.seen.iter().filter(|s| s.url.ends_with("/files/export")).count(), 4);
}

#[test]
fn a_read_with_an_effect_is_named_whatever_the_description_claims() {
    let run = run_in_process(Hostile::new(), Rungs::ALL, Limits::default());
    assert!(run.ledger.side_effects.iter().any(|e| e.starts_with("GET /files (baseline)") && e.contains("exports")), "{:?}", run.ledger.side_effects);
}

#[test]
fn a_redirect_to_another_origin_is_not_followed_and_a_million_items_are_not_read() {
    let run = run_in_process(Hostile::new(), Rungs::ALL, Limits::default());
    assert_eq!(run.ledger.row("GET /redirect").unwrap().class, Class::Unexercised);
    assert!(!run.seen.iter().any(|s| s.url.contains("evil.example")));
    assert_ne!(run.ledger.row("GET /huge").unwrap().class, Class::Verified);
    let item = run.ledger.row("GET /huge/{hugeId}").unwrap();
    assert!(!item.baseline.sent && !item.candidate.sent);
}

#[test]
fn only_a_get_can_be_built() {
    let (guard, runtime) = guarded(Limits::default());
    let url = format!("{}{BASE}/orgs", origin("nest", Side::Baseline));
    for method in ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "get", "GET "] {
        let refused = runtime.block_on(guard.dispatch(Side::Baseline, method, &url, None, meta()));
        assert_eq!(refused, Err(Refused::Method(method.to_string())));
    }
    assert!(guard.inner().seen().is_empty(), "nothing reached the installation");
    assert!(guard.transcript().is_empty());
    assert!(runtime.block_on(guard.dispatch(Side::Baseline, "GET", &url, None, meta())).is_ok());
    assert_eq!(guard.inner().seen().len(), 1);
}

#[test]
fn a_request_cannot_leave_the_origin_or_the_base_path() {
    let (guard, runtime) = guarded(Limits::default());
    let own = origin("nest", Side::Baseline);
    let other = origin("nest", Side::Candidate);
    for url in [
        "http://evil.example/api/orgs".to_string(),
        format!("{other}{BASE}/orgs"),
        format!("{}:8080{BASE}/orgs", own),
        format!("{}{BASE}/orgs", own.replace("http://", "https://")),
        format!("{}{BASE}/orgs", own.replace("http://", "http://user:secret@")),
    ] {
        let refused = runtime.block_on(guard.dispatch(Side::Baseline, "GET", &url, None, meta()));
        assert!(matches!(refused, Err(Refused::Origin(_))), "{url}: {refused:?}");
    }
    for url in [
        format!("{own}/admin"),
        format!("{own}/"),
        format!("{own}{BASE}evil/x"),
        // Dot segments climb out however they are written: the parser removes them.
        format!("{own}{BASE}/orgs/../../admin"),
        format!("{own}{BASE}/%2e%2e/admin"),
        format!("{own}{BASE}/orgs/%2E%2e/%2e%2E/admin"),
    ] {
        let refused = runtime.block_on(guard.dispatch(Side::Baseline, "GET", &url, None, meta()));
        assert!(matches!(refused, Err(Refused::BasePath(_))), "{url}: {refused:?}");
    }
    assert!(guard.inner().seen().is_empty(), "nothing reached the installation");
}

#[test]
fn a_path_value_that_would_change_the_address_is_refused() {
    let (guard, runtime) = guarded(Limits::default());
    for value in ["..", ".", "%2e%2e", "%2E%2e", "a/b", "a\\b", "http://evil.example/x", "//evil.example", "x?admin=1", "x#top", "", "{{$env.HOME}}", "x\r\nHost: evil.example"] {
        let segments = vec!["orgs".to_string(), value.to_string()];
        let refused = runtime.block_on(guard.get(Side::Baseline, &segments, &[], meta()));
        assert!(matches!(refused, Err(Refused::Segment(_))), "`{value}`: {refused:?}");
    }
    let long = vec!["orgs".to_string(), "A".repeat(10_240)];
    assert!(matches!(runtime.block_on(guard.get(Side::Baseline, &long, &[], meta())), Err(Refused::Segment(_))));
    assert!(guard.inner().seen().is_empty(), "nothing reached the installation");
    // A plain value goes through, encoded as one segment.
    let fine = vec!["orgs".to_string(), "a b&c=d".to_string()];
    let seq = runtime.block_on(guard.get(Side::Baseline, &fine, &[], meta())).unwrap();
    assert!(guard.exchange(seq).url.ends_with("/api/orgs/a%20b%26c%3Dd"));
}

#[test]
fn the_budget_is_counted_in_requests_per_side_and_cannot_be_exceeded() {
    let run = run_in_process(Nest::new(0), Rungs::ALL, Limits { budget: 7, ..Limits::default() });
    for side in ["baseline", "candidate"] {
        let seen = run.seen.iter().filter(|s| s.side == side).count();
        assert!(seen <= 7, "{side} was sent {seen} requests");
    }
    assert_eq!(run.ledger.partial.as_deref(), Some("budget"));
    assert!(run.ledger.rows.iter().any(|r| format!("{:?}", r.reason) == "Some(Budget)"));
    assert!(run.refused.iter().any(|(_, why)| *why == Refused::Budget));
}

/// An installation that starts answering 429 after a few requests.
struct Limited {
    inner: Nest,
    seen: AtomicUsize,
}

impl Api for Limited {
    fn name(&self) -> String {
        self.inner.name()
    }
    fn description(&self) -> Value {
        self.inner.description()
    }
    fn answer(&self, request: &Request) -> Answer {
        if self.seen.fetch_add(1, Ordering::Relaxed) >= 5 {
            return Answer::json(429, json!({ "error": "slow down", "retry_after": 1 }));
        }
        self.inner.answer(request)
    }
    fn truth(&self) -> Vec<Truth> {
        self.inner.truth()
    }
}

#[test]
fn a_rate_limit_stops_the_exploration_and_marks_it_partial() {
    let run = run_in_process(
        Limited {
            inner: Nest::new(0),
            seen: AtomicUsize::new(0),
        },
        Rungs::ALL,
        Limits::default(),
    );
    assert_eq!(run.ledger.partial.as_deref(), Some("rate limited"));
    assert_eq!(run.seen.len(), 6, "one request met the limit and nothing was sent after it");
}
