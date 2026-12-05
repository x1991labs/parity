//! What a rule may be, and why three kinds of rule are switched off.
//!
//! Acceptance round 1 found a `volatile` rule proposed for a whole answer, which, once
//! accepted, stopped that operation's answers from being compared at all. These tests hold the
//! engine to the owner's conditions (29 November 2026):
//!
//! * no generated rule covers an answer, an object, a list or a text body, and the loader
//!   refuses one that does;
//! * every proposal names its operation and path, its evidence, exactly what it would set
//!   aside, what stays enforced and what it could conceal;
//! * a rule is on by default only if a fault planted at its own location is still seen.
//!
//! The last condition is why `volatile`, `secret` and `recorded_time` are off unless a project
//! asks for them: each accepts a *different value of the same kind*, so a regression that
//! produces one is invisible there. That is demonstrated below, not assumed.

use parity_engine::config::Config;
use parity_engine::report::{Outcome, Report};
use parity_engine::rules::{Rule, RuleKind};
use parity_engine::runner::{run, RunOptions};
use parity_engine::scenario::{parse_workflows, Scenario};
use parity_engine::transport::{PreparedRequest, RawResponse, Side, Transport, TransportError};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

type Answer = dyn Fn(Side, &str, usize) -> (u16, &'static str, String) + Send + Sync;

/// Answers `(status, content type, body)` for a side, a path and the number of the request.
struct Server {
    answer: Box<Answer>,
    calls: AtomicUsize,
}

impl Transport for Server {
    async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        let n = self.calls.fetch_add(1, Ordering::SeqCst);
        let path = request
            .url
            .split("://")
            .nth(1)
            .and_then(|rest| rest.find('/').map(|at| &rest[at..]))
            .unwrap_or("/");
        let (status, kind, body) = (self.answer)(side, path, n);
        Ok(RawResponse {
            status,
            headers: vec![("content-type".into(), kind.into())],
            body: body.into_bytes(),
            duration: Duration::from_millis(1),
        })
    }
}

fn server(answer: impl Fn(Side, &str, usize) -> (u16, &'static str, String) + Send + Sync + 'static) -> Server {
    Server {
        answer: Box::new(answer),
        calls: AtomicUsize::new(0),
    }
}

fn config(extra: &str) -> Config {
    let raw = format!(
        "version: 1\nenvironments:\n  baseline: {{ url: \"http://baseline.test\" }}\n  candidate: {{ url: \"http://candidate.test\" }}\nexecution: {{ preflight: false }}\nidentity: {{ discover: 0 }}\n{extra}"
    );
    Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap()
}

fn reads(paths: &[&str]) -> Vec<Scenario> {
    paths
        .iter()
        .flat_map(|path| {
            parse_workflows(
                &format!("name: GET {path}\nsteps:\n  - request: GET {path}\n"),
                Path::new("w.yaml"),
                "w.yaml",
            )
            .unwrap()
        })
        .collect()
}

async fn compare(config: &Config, paths: &[&str], server: &Server) -> Report {
    run(
        config,
        &reads(paths),
        server,
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap()
}

const UUID_A: &str = "0b0e7c1f-1111-4a6b-9c1d-000000000001";
const UUID_B: &str = "9f8e7d6c-2222-4a6b-9c1d-00000000000a";
const UUID_C: &str = "5a5a5a5a-3333-4a6b-9c1d-0000000000ff";

// ───────────────────────────── nothing broad is ever proposed ─────────────────────────────

/// The round 1 case in small. An operation answers JSON, and for some input a page that is
/// different on every request (a nonce). A page, a calendar export, an object and a list that
/// vary get no proposal; nothing proposed is about `$`.
#[tokio::test]
async fn nothing_is_proposed_for_an_answer_an_object_a_list_or_a_text_body() {
    let api = server(|side, path, n| match path {
        "/page" => (200, "text/html", format!("<html><input name=nonce value={n}></html>")),
        "/calendar" => (200, "text/calendar", format!("BEGIN:VCALENDAR\nUID:{n}\nEND:VCALENDAR")),
        "/object" => (
            200,
            "application/json",
            json!({"session": {"a": n, "b": side == Side::Baseline}}).to_string(),
        ),
        "/list" => (200, "application/json", json!({"recent": [n, n + 1, n + 2]}).to_string()),
        _ => (
            200,
            "application/json",
            json!({"request_id": format!("{:08x}-1111-4a6b-9c1d-000000000001", n)}).to_string(),
        ),
    });
    let mut cfg = config("");
    // Even with every kind switched on.
    cfg.experimental_rules = vec![RuleKind::Volatile, RuleKind::Secret, RuleKind::RecordedTime];
    let report = compare(&cfg, &["/page", "/calendar", "/object", "/list", "/value"], &api).await;
    let proposed: Vec<(String, String, String)> = report
        .suggestions
        .iter()
        .map(|s| (s.rule.operation.clone(), s.rule.kind.as_str().to_string(), s.rule.path.clone()))
        .collect();
    // One proposal: for the one scalar value that varies and has a format.
    assert_eq!(
        proposed,
        [("GET /value".to_string(), "volatile".to_string(), "$.request_id".to_string())],
        "{proposed:#?}"
    );
    for scenario in &report.scenarios {
        assert_ne!(
            scenario.outcome,
            Outcome::Unchanged,
            "{}: a response that varies is not a match",
            scenario.name
        );
    }
    let volatile = &report.suggestions[0];
    assert_eq!(volatile.rule.format.as_deref(), Some("uuid"));
    // What a proposal has to say for itself.
    assert!(
        volatile.rule.evidence.contains("two requests to the baseline"),
        "{}",
        volatile.rule.evidence
    );
    assert!(volatile.disregards.contains("when both are UUIDs"), "{}", volatile.disregards);
    assert!(volatile.semantics.contains("same JSON type"), "{}", volatile.semantics);
    assert!(!volatile.caution.is_empty());
}

/// A rule about a value settles two scalars and nothing else, whatever a rules file says.
/// Applied by hand to an answer, an object or a list, it changes no verdict.
#[tokio::test]
async fn a_value_rule_never_settles_an_object_a_list_or_an_answer() {
    let api = server(|side, _, _| {
        let b = side == Side::Baseline;
        (
            200,
            "application/json",
            json!({"data": {"owner": if b { "ada" } else { "bob" }, "tags": if b { json!(["a"]) } else { json!(["b"]) }}}).to_string(),
        )
    });
    for kind in [RuleKind::Volatile, RuleKind::Secret, RuleKind::Clock, RuleKind::RecordedTime] {
        for path in ["$", "$.data", "$.data.tags", "$.data.tags[*]"] {
            let mut cfg = config("");
            cfg.experimental_rules = vec![RuleKind::Volatile, RuleKind::Secret, RuleKind::RecordedTime];
            // Put there directly: the loader would have refused most of these.
            cfg.approved = vec![Rule::new(kind, "GET /thing", path)];
            let report = compare(&cfg, &["/thing"], &api).await;
            assert_eq!(report.scenarios[0].outcome, Outcome::Changed, "{kind:?} at {path}");
            let paths: Vec<&str> = report.scenarios[0].steps[0].differences.iter().map(|d| d.path.as_str()).collect();
            assert!(paths.contains(&"$.data.owner"), "{kind:?} at {path}: {paths:?}");
        }
    }
}

/// The loader refuses a rule that is too broad, and a rule of a kind that is switched off.
#[test]
fn the_loader_refuses_broad_rules_and_kinds_that_are_switched_off() {
    let dir = std::env::temp_dir().join(format!("parity-rules-loader-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let load = |rules: &str, extra: &str| {
        std::fs::write(dir.join("parity.yaml"), format!("version: 1\n{extra}")).unwrap();
        std::fs::write(dir.join("parity.rules.yaml"), format!("version: 1\nrules:\n{rules}")).unwrap();
        Config::load(&dir.join("parity.yaml"))
    };
    for broad in ["$", "$[*]", "$.items[*]"] {
        let error = load(
            &format!("  - {{ id: r-1, kind: clock, operation: GET /x, path: \"{broad}\" }}\n"),
            "",
        )
        .unwrap_err();
        assert!(error.message.contains("must name one value"), "{broad}: {}", error.message);
    }
    for kind in ["volatile", "secret", "recorded_time"] {
        let rule = format!("  - {{ id: r-1, kind: {kind}, operation: GET /x, path: \"$.a.b\" }}\n");
        let error = load(&rule, "").unwrap_err();
        assert!(error.message.contains("switched off"), "{kind}: {}", error.message);
        assert!(error.hint.as_deref().unwrap_or_default().contains("experimental_rules"), "{kind}");
        assert!(
            load(&rule, &format!("experimental_rules: [{kind}]\n")).is_ok(),
            "{kind} with the project's say-so"
        );
    }
    assert!(load(
        "  - { id: r-1, kind: clock, operation: GET /x, path: \"$.a.b\", seconds: 60 }\n",
        ""
    )
    .is_ok());
    assert!(load("  - { id: r-1, kind: unordered, operation: GET /x, path: \"$\" }\n", "").is_ok());
}

// ───────────────────────────── why three kinds are off ─────────────────────────────

/// For each kind of rule about a value: a fault at its own location that produces a different
/// value of the same kind. `clock` sees it (three days is not a moment). The other three
/// cannot, by what they are, and that is the whole reason they are not on by default.
#[tokio::test]
async fn a_rule_is_on_by_default_only_if_a_fault_at_its_own_location_is_still_seen() {
    // (kind, baseline, candidate that the rule sets aside, a regression of the same kind there)
    let cases: Vec<(RuleKind, Value, Value, Value)> = vec![
        (
            RuleKind::Clock,
            json!("2026-11-28T10:00:00Z"),
            json!("2026-11-28T10:00:20Z"),
            json!("2026-11-25T10:00:20Z"),
        ),
        (RuleKind::Volatile, json!(UUID_A), json!(UUID_B), json!(UUID_C)),
        (
            RuleKind::Secret,
            json!("sk_aaaaaaaaaaaaaaaa"),
            json!("sk_bbbbbbbbbbbbbbbb"),
            json!("sk_cccccccccccccccc"),
        ),
        (
            RuleKind::RecordedTime,
            json!("2026-01-01T10:00:00Z"),
            json!("2026-03-09T16:20:00Z"),
            json!("2026-03-06T16:20:00Z"),
        ),
    ];
    for (kind, baseline, benign, regression) in cases {
        let member = if kind == RuleKind::Secret { "api_key" } else { "value" };
        let run_with = |candidate: Value, rules: Vec<Rule>, allow: bool| {
            let baseline = baseline.clone();
            async move {
                let api = server(move |side, _, _| {
                    let value = if side == Side::Baseline {
                        baseline.clone()
                    } else {
                        candidate.clone()
                    };
                    (
                        200,
                        "application/json",
                        json!({"item": {member: value, "name": "thing"}}).to_string(),
                    )
                });
                let mut cfg = config("");
                if allow {
                    cfg.experimental_rules = vec![RuleKind::Volatile, RuleKind::Secret, RuleKind::RecordedTime];
                }
                cfg.approved = rules;
                compare(&cfg, &["/thing"], &api).await
            }
        };
        let mut rule = Rule::new(kind, "GET /thing", &format!("$.item.{member}"));
        if kind == RuleKind::Volatile {
            rule.format = Some("uuid".to_string());
        }
        // With the rule in force, the benign difference is settled…
        let settled = run_with(benign.clone(), vec![rule.clone()], true).await;
        assert_eq!(settled.scenarios[0].outcome, Outcome::Unchanged, "{kind:?}");
        // …and a same-kind regression at that location:
        let regressed = run_with(regression.clone(), vec![rule.clone()], true).await;
        let seen = regressed.scenarios[0].outcome != Outcome::Unchanged;
        assert_eq!(
            seen,
            !kind.experimental(),
            "{kind:?}: a rule that cannot see this is the definition of a kind that is off by default"
        );
        // Off by default means off: the same rule without the project's say-so settles nothing.
        if kind.experimental() {
            let inert = run_with(benign.clone(), vec![rule.clone()], false).await;
            assert_ne!(
                inert.scenarios[0].outcome,
                Outcome::Unchanged,
                "{kind:?} without `experimental_rules`"
            );
        }
    }
}

/// In the default configuration none of the three is ever proposed, whatever the answers hold.
#[tokio::test]
async fn kinds_that_are_switched_off_are_never_proposed_by_default() {
    let api = server(|side, _, n| {
        let b = side == Side::Baseline;
        (
            200,
            "application/json",
            json!({
                "request_id": format!("{:08x}-1111-4a6b-9c1d-000000000001", n),
                "api_key": if b { "sk_aaaaaaaaaaaaaaaa" } else { "sk_bbbbbbbbbbbbbbbb" },
                "seen_at": if b { "2026-11-28T10:00:00Z" } else { "2026-11-28T10:00:05Z" },
            })
            .to_string(),
        )
    });
    let report = compare(&config(""), &["/thing"], &api).await;
    let kinds: Vec<&str> = report.suggestions.iter().map(|s| s.rule.kind.as_str()).collect();
    assert_eq!(kinds, ["clock"], "{:#?}", report.suggestions);
    // The other two differences are still there, still not called changes, still not matches.
    assert_eq!(report.scenarios[0].outcome, Outcome::Inconclusive);
    let clock = &report.suggestions[0];
    assert_eq!(
        (clock.rule.operation.as_str(), clock.rule.path.as_str()),
        ("GET /thing", "$.seen_at")
    );
    assert!(clock.disregards.contains("no more than 60 seconds apart"), "{}", clock.disregards);
    assert!(
        clock.semantics.contains("Anything else is still a difference"),
        "{}",
        clock.semantics
    );
    assert!(clock.caution.contains("less than the allowance"), "{}", clock.caution);
}

// ───────────────────────────── times, in the formats APIs use ─────────────────────────────

/// Acceptance round 1: 46 of 66 false changes were timestamps written as `2026-11-28 23:22:26`
/// or as seconds since 1970, which were compared as plain strings. They are recognised now,
/// for one purpose: to say what the difference is and to propose a `clock` rule. Recognition
/// makes nothing equal. And a number is a time only under a member named as one.
#[tokio::test]
async fn times_are_recognised_in_common_formats_and_nothing_is_made_equal_by_that() {
    // (member, baseline, a moment later, five minutes later, a value that stopped being a time)
    let cases: Vec<(&str, Value, Value, Value, Value)> = vec![
        (
            "row_created_timestamp",
            json!("2026-11-28 23:22:26"),
            json!("2026-11-28 23:22:30"),
            json!("2026-11-28 23:27:30"),
            json!("yesterday"),
        ),
        (
            "updated",
            json!("2026-11-28T23:22:26.120"),
            json!("2026-11-28T23:22:27.450"),
            json!("2026-11-28T23:40:00.000"),
            json!("2026-11-28"),
        ),
        (
            "created_at",
            json!(1795951736),
            json!(1795951739),
            json!(1795952200),
            json!("1795951739"),
        ),
        (
            "expires",
            json!("1795951736"),
            json!("1795951739"),
            json!("1795959999"),
            json!(1795951739),
        ),
        (
            "lastSeenAt",
            json!(1795951736000_i64),
            json!(1795951739500_i64),
            json!(1795952200000_i64),
            json!(1795951739),
        ),
        (
            "date",
            json!("Sat, 28 Nov 2026 23:22:26 +0000"),
            json!("Sat, 28 Nov 2026 23:22:30 +0000"),
            json!("Sat, 28 Nov 2026 23:52:30 +0000"),
            json!("Sat 28 Nov"),
        ),
    ];
    for (member, baseline, moment_later, minutes_later, not_a_time) in cases {
        let run_with = |candidate: Value, rules: Vec<Rule>| {
            let baseline = baseline.clone();
            async move {
                let api = server(move |side, _, _| {
                    let value = if side == Side::Baseline {
                        baseline.clone()
                    } else {
                        candidate.clone()
                    };
                    (
                        200,
                        "application/json",
                        json!({"item": {member: value, "name": "thing"}}).to_string(),
                    )
                });
                let mut cfg = config("");
                cfg.approved = rules;
                compare(&cfg, &["/thing"], &api).await
            }
        };
        let path = format!("$.item.{member}");
        // A moment apart: not a change, not a match, and a `clock` rule is proposed for this value.
        let first = run_with(moment_later.clone(), Vec::new()).await;
        assert_eq!(
            first.scenarios[0].outcome,
            Outcome::Inconclusive,
            "{member}: {:?}",
            first.scenarios[0].steps[0].differences
        );
        assert_eq!(
            first.summary.normalized.by_approval() + first.summary.normalized.verified(),
            0,
            "{member}: nothing was made equal"
        );
        let proposal = first
            .suggestions
            .iter()
            .find(|s| s.rule.path == path)
            .unwrap_or_else(|| panic!("{member}: no proposal in {:?}", first.suggestions));
        assert_eq!(proposal.rule.kind, RuleKind::Clock, "{member}");
        // Accepted: a moment apart is settled and counted; the rest is still seen.
        let rule = proposal.rule.clone();
        let settled = run_with(moment_later.clone(), vec![rule.clone()]).await;
        assert_eq!(settled.scenarios[0].outcome, Outcome::Unchanged, "{member}");
        assert_eq!(settled.rules[0].applied, 1, "{member}");
        for (what, candidate) in [
            ("five minutes apart", minutes_later.clone()),
            ("no longer a time in that format", not_a_time.clone()),
            ("missing", Value::Null),
        ] {
            let report = run_with(candidate, vec![rule.clone()]).await;
            assert_eq!(report.scenarios[0].outcome, Outcome::Changed, "{member}: {what}");
        }
        // Without a rule, five minutes apart is a change too.
        assert_eq!(
            run_with(minutes_later, Vec::new()).await.scenarios[0].outcome,
            Outcome::Changed,
            "{member}"
        );
    }
}

/// Numbers that are not times are not taken for times: wrong member, or out of the range of
/// dates. They are compared as the numbers they are.
#[tokio::test]
async fn a_number_is_a_time_only_under_a_member_named_as_one() {
    let cases: Vec<(&str, Value, Value)> = vec![
        ("total", json!(1795951736), json!(1795951739)), // an amount that happens to look like a date
        ("id", json!(1795951736), json!(1795951739)),    // an identifier
        ("value", json!("1795951736"), json!("1795951739")), // digits under a name that says nothing
        ("created_at", json!(17), json!(19)),            // named as a time, not in the range of dates
        ("created_at", json!(1795951736), json!(1795951739000_i64)), // seconds against milliseconds: not the same format
        ("updated", json!("2026-11-28 23:22:26"), json!("2026-11-28T23:22:27Z")), // a format that changed
    ];
    for (member, baseline, candidate) in cases {
        let (b, c) = (baseline.clone(), candidate.clone());
        let api = server(move |side, _, _| {
            let value = if side == Side::Baseline { b.clone() } else { c.clone() };
            (200, "application/json", json!({"item": {member: value}}).to_string())
        });
        let report = compare(&config(""), &["/thing"], &api).await;
        assert!(
            report.suggestions.iter().all(|s| s.rule.kind != RuleKind::Clock),
            "{member}: {baseline} / {candidate} was proposed as a clock"
        );
        assert_ne!(report.scenarios[0].outcome, Outcome::Unchanged, "{member}");
    }
}

// ───────────────────────────── a rule that had nothing to decide ─────────────────────────────

/// An approved rule whose location both environments answered with the same value decided
/// nothing in that run, and is working: two clocks read within the same second. The run does
/// not call it obsolete or name the command that removes it. A rule whose operation the run
/// never asked, or whose location no answer held, is still said.
#[tokio::test]
async fn a_rule_whose_location_was_compared_and_equal_is_not_called_obsolete() {
    let api = server(|_, _, _| {
        (
            200,
            "application/json",
            json!({"item": {"created_at": "2026-11-28T10:00:00Z", "name": "thing"}}).to_string(),
        )
    });
    let mut cfg = config("");
    cfg.approved = vec![
        Rule::new(RuleKind::Clock, "GET /thing", "$.item.created_at"),
        Rule::new(RuleKind::Clock, "GET /thing", "$.item.deleted_at"),
        Rule::new(RuleKind::Clock, "GET /gone", "$.item.created_at"),
    ];
    for rule in &mut cfg.approved {
        rule.seconds = Some(60);
    }
    let report = compare(&cfg, &["/thing"], &api).await;
    assert_eq!(report.scenarios[0].outcome, Outcome::Unchanged);
    let said: Vec<&String> = report
        .policy
        .warnings
        .iter()
        .filter(|warning| warning.contains("decided nothing in this run"))
        .collect();
    assert_eq!(said.len(), 2, "{said:#?}");
    assert!(
        !said.iter().any(|w| w.contains("`GET /thing` $.item.created_at")),
        "equal values at the rule's own location are not a reason to remove it: {said:#?}"
    );
    assert!(said.iter().any(|w| w.contains("`GET /thing` $.item.deleted_at")), "{said:#?}");
    assert!(said.iter().any(|w| w.contains("`GET /gone`")), "{said:#?}");
    // Every rule is still listed with what it decided: nothing.
    assert!(report.rules.iter().all(|rule| rule.applied == 0), "{:#?}", report.rules);
}
