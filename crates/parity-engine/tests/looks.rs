//! Asking again: when a difference is a change, when it is noise, and what is compared with
//! what when one environment is asked twice.
//!
//! The adversarial review of 29 November 2026 found that a member which both environments fill
//! at random was unchanged, changed or varying depending on the sample (F39), and that with an
//! identity pairing in force a list of paired resources was always reported as varying,
//! because the baseline was compared with itself through the pairing of its identifiers with
//! the candidate's (F17). The servers here answer from scripts: nothing is random.

use parity_engine::config::Config;
use parity_engine::report::{Outcome, Report, ScenarioResult};
use parity_engine::rules::{Rule, RuleKind};
use parity_engine::runner::{run, RunOptions};
use parity_engine::scenario::{parse_workflows, Scenario};
use parity_engine::transport::{PreparedRequest, RawResponse, Side, Transport, TransportError};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

type Answer = dyn Fn(Side, &str, usize) -> (u16, Value) + Send + Sync;

/// Answers `(status, body)` for an environment, a request (`GET /path`) and the number of
/// times that environment has been asked for it before. Keeps every body it served.
struct Script {
    answer: Box<Answer>,
    asked: Mutex<HashMap<(bool, String), usize>>,
    served: Mutex<HashMap<(bool, String), BTreeSet<String>>>,
}

impl Script {
    fn new(answer: impl Fn(Side, &str, usize) -> (u16, Value) + Send + Sync + 'static) -> Arc<Script> {
        Arc::new(Script {
            answer: Box::new(answer),
            asked: Mutex::new(HashMap::new()),
            served: Mutex::new(HashMap::new()),
        })
    }

    fn times_asked(&self, side: Side, request: &str) -> usize {
        self.asked
            .lock()
            .unwrap()
            .get(&(side == Side::Baseline, request.to_string()))
            .copied()
            .unwrap_or(0)
    }

    /// How many different bodies an environment served for a request.
    fn distinct(&self, side: Side, request: &str) -> usize {
        self.served
            .lock()
            .unwrap()
            .get(&(side == Side::Baseline, request.to_string()))
            .map_or(0, BTreeSet::len)
    }
}

impl Transport for Script {
    async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        let path = request
            .url
            .split("://")
            .nth(1)
            .and_then(|rest| rest.find('/').map(|at| &rest[at..]))
            .unwrap_or("/");
        let key = format!("{} {path}", request.method);
        let nth = {
            let mut asked = self.asked.lock().unwrap();
            let count = asked.entry((side == Side::Baseline, key.clone())).or_insert(0);
            *count += 1;
            *count - 1
        };
        let (status, body) = (self.answer)(side, &key, nth);
        self.served
            .lock()
            .unwrap()
            .entry((side == Side::Baseline, key))
            .or_default()
            .insert(body.to_string());
        Ok(RawResponse {
            status,
            headers: vec![("content-type".into(), "application/json".into())],
            body: body.to_string().into_bytes(),
            duration: Duration::from_millis(1),
        })
    }
}

fn config(extra: &str) -> Config {
    let raw = format!(
        "version: 1\nenvironments:\n  baseline: {{ url: \"http://127.0.0.1:1\" }}\n  candidate: {{ url: \"http://127.0.0.1:2\" }}\nexecution: {{ preflight: false }}\n{extra}"
    );
    Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap()
}

/// No reads before the scenarios: every count is what the test says it is.
const QUIET: &str = "identity: { discover: 0 }\n";

fn read(path: &str) -> Vec<Scenario> {
    parse_workflows(
        &format!("name: GET {path}\nsteps:\n  - request: GET {path}\n"),
        Path::new("w.yaml"),
        "w.yaml",
    )
    .unwrap()
}

async fn compare(config: &Config, scenarios: &[Scenario], api: &Arc<Script>) -> Report {
    run(config, scenarios, api, &RunOptions::default(), &CancellationToken::new(), &|_| {})
        .await
        .unwrap()
}

fn verdict(scenario: &ScenarioResult) -> String {
    let outcome = serde_json::to_value(scenario.outcome).unwrap();
    match serde_json::to_value(scenario.reason_code).unwrap().as_str() {
        Some(code) => format!("{}:{code}", outcome.as_str().unwrap()),
        None => outcome.as_str().unwrap().to_string(),
    }
}

/// Each difference of the first scenario: path, and the marks asking again left on it.
fn marks(report: &Report) -> Vec<String> {
    let json = serde_json::to_value(report).unwrap();
    json["scenarios"][0]["steps"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|s| s["differences"].as_array().unwrap().clone())
        .map(|d| {
            let mut text = d["path"].as_str().unwrap().to_string();
            for flag in ["nondeterministic", "candidate_varies", "unresolved_identity"] {
                if d[flag] == true {
                    text.push_str(&format!(" {flag}"));
                }
            }
            if let Some(why) = d["unsettled"].as_str() {
                text.push_str(&format!(" {why}"));
            }
            text
        })
        .collect()
}

// ───────────────────────────── F39: a change is one only if it is there every time ─────────────────────────────

/// F39 — the dominant wrong "changed": the first two answers differ, the baseline repeats its
/// first answer a few times by luck, and the candidate repeats its own. The baseline is asked
/// until it shows that it varies too.
#[tokio::test]
async fn f39_a_baseline_that_agrees_with_itself_three_times_and_then_varies_is_not_a_change() {
    let api = Script::new(|side, _, nth| {
        let coin = if side == Side::Baseline && nth < 3 { "heads" } else { "tails" };
        (200, json!({"served_by": coin, "status": "ok"}))
    });
    let report = compare(&config(QUIET), &read("/coin"), &api).await;
    assert_eq!(verdict(&report.scenarios[0]), "inconclusive:nondeterministic");
    assert_eq!(marks(&report), ["$.served_by nondeterministic"]);
    let reason = report.scenarios[0].reason.clone().unwrap();
    assert!(reason.contains("$.served_by"), "{reason}");
}

/// F39 — the baseline is steady and the candidate gives the baseline's answer some of the
/// time: that is not a change (asked again, the candidate agreed), and it is not a match. The
/// location is named, and it is the candidate that is said to vary.
#[tokio::test]
async fn f39_a_candidate_that_sometimes_agrees_is_inconclusive_and_named() {
    for agrees_at in [1, 2, 4] {
        let api = Script::new(move |side, _, nth| {
            let right = side == Side::Baseline || nth == agrees_at;
            (200, json!({"total": if right { "ten" } else { "eleven" }, "currency": "EUR"}))
        });
        let report = compare(&config(QUIET), &read("/quote"), &api).await;
        assert_eq!(
            verdict(&report.scenarios[0]),
            "inconclusive:nondeterministic",
            "agrees at {agrees_at}"
        );
        assert_eq!(marks(&report), ["$.total candidate_varies intermittent"], "agrees at {agrees_at}");
        let reason = report.scenarios[0].reason.clone().unwrap();
        assert!(
            reason.contains("The candidate answers this request differently from one moment to the next at $.total"),
            "{reason}"
        );
        assert!(reason.contains("the baseline's own, which did not vary"), "{reason}");
        assert!(report.suggestions.is_empty());
        // The baseline was asked every time, to be sure it is the steady one.
        assert_eq!(api.times_asked(Side::Baseline, "GET /quote"), 6, "agrees at {agrees_at}");
    }
}

/// F39 — a value that is wrong every time is a change, and the budget is what it says: each
/// environment is asked five more times, and no more.
#[tokio::test]
async fn f39_a_fixed_wrong_value_is_a_change_within_the_budget() {
    let api = Script::new(|side, _, _| (200, json!({"currency": if side == Side::Baseline { "EUR" } else { "USD" }})));
    let report = compare(&config(QUIET), &read("/quote"), &api).await;
    assert_eq!(verdict(&report.scenarios[0]), "changed");
    assert_eq!(marks(&report), ["$.currency"]);
    assert_eq!(api.times_asked(Side::Baseline, "GET /quote"), 6);
    assert_eq!(api.times_asked(Side::Candidate, "GET /quote"), 6);
    assert_eq!(serde_json::to_value(&report).unwrap()["scenarios"][0]["noise_check"], "checked");
}

/// F39 — a value that is new on every request on both sides is never a change, and a fixed
/// wrong value beside it still is: only the varying member is marked.
#[tokio::test]
async fn f39_a_value_that_is_new_every_time_is_noise_and_a_change_beside_it_is_a_change() {
    let unique = |wrong: bool| {
        Script::new(move |side, _, nth| {
            let nonce = format!("{}-{nth}", if side == Side::Baseline { "b" } else { "c" });
            let plan = if wrong && side == Side::Candidate { "free" } else { "pro" };
            (200, json!({"nonce": nonce, "plan": plan}))
        })
    };
    let noise = compare(&config(QUIET), &read("/session"), &unique(false)).await;
    assert_eq!(verdict(&noise.scenarios[0]), "inconclusive:nondeterministic");
    assert_eq!(marks(&noise), ["$.nonce nondeterministic"]);
    let beside = compare(&config(QUIET), &read("/session"), &unique(true)).await;
    assert_eq!(verdict(&beside.scenarios[0]), "changed");
    assert_eq!(marks(&beside), ["$.nonce nondeterministic", "$.plan"]);
}

/// F39 — every way a member with two values can answer, over everything the engine asks: one
/// first answer and five more from each environment, 4096 sequences. A change is reported for
/// exactly two of them (the baseline one value every time and the candidate the other), which
/// is the 1 in 2048 the sampling policy states; a match for the quarter in which the first
/// answers agree and the baseline repeats itself once; and everything else is inconclusive
/// for varying.
#[tokio::test]
async fn f39_of_all_two_valued_answer_sequences_two_in_4096_are_called_a_change() {
    let mut outcomes: BTreeMap<String, usize> = BTreeMap::new();
    let mut changed = Vec::new();
    for sequence in 0..4096_u32 {
        let api = Script::new(move |side, _, nth| {
            let bit = if side == Side::Baseline { nth } else { nth + 6 };
            (
                200,
                json!({"pick": if sequence >> bit & 1 == 0 { "left" } else { "right" }, "fixed": true}),
            )
        });
        let report = compare(&config(QUIET), &read("/pick"), &api).await;
        let outcome = verdict(&report.scenarios[0]);
        if outcome == "changed" {
            changed.push(sequence);
        }
        *outcomes.entry(outcome).or_default() += 1;
        assert!(api.times_asked(Side::Baseline, "GET /pick") <= 6 && api.times_asked(Side::Candidate, "GET /pick") <= 6);
    }
    // Baseline all left (bits 0-5 clear) and candidate all right (bits 6-11 set), and the reverse.
    assert_eq!(changed, [0b000000_111111, 0b111111_000000], "{outcomes:?}");
    assert_eq!(outcomes["unchanged"], 1024, "{outcomes:?}");
    assert_eq!(outcomes["inconclusive:nondeterministic"], 4096 - 1024 - 2, "{outcomes:?}");
}

/// F39 — a member that both environments fill at random from more than two values. The
/// candidate is seen to answer differently from one request to the next, and never as the
/// baseline first did; the baseline repeats its first answer six times by luck. That used to
/// be called a change ("the candidate gave different answers to the same request; the
/// baseline did not"): one scenario in 600 in the review's own script with four values.
/// Where the candidate is seen to vary, the baseline alone is asked up to twelve times more
/// before it is said not to, and here its ninth answer shows that it varies too.
#[tokio::test]
async fn f39_where_the_candidate_is_seen_to_vary_the_baseline_is_asked_longer_before_it_is_called_steady() {
    let api = Script::new(|side, _, nth| {
        let node = if side == Side::Baseline {
            if nth == 8 {
                "node-c"
            } else {
                "node-a"
            }
        } else if nth % 2 == 0 {
            "node-b"
        } else {
            "node-d"
        };
        (200, json!({"served_by": node, "status": "ok"}))
    });
    let report = compare(&config(QUIET), &read("/health"), &api).await;
    assert_eq!(verdict(&report.scenarios[0]), "inconclusive:nondeterministic");
    assert_eq!(marks(&report), ["$.served_by nondeterministic"]);
    // The candidate is asked no more than before; the baseline until it showed that it varies.
    assert_eq!(api.times_asked(Side::Candidate, "GET /health"), 6);
    assert_eq!(api.times_asked(Side::Baseline, "GET /health"), 9);

    // A candidate that varies where the baseline never does is still the change it is, and
    // the budget is what it says: eighteen answers of the baseline, six of the candidate.
    let api = Script::new(|side, _, nth| {
        let rank = if side == Side::Baseline { 1 } else { 100 + nth };
        (200, json!({"rank": format!("r{rank}"), "status": "ok"}))
    });
    let report = compare(&config(QUIET), &read("/quote"), &api).await;
    assert_eq!(verdict(&report.scenarios[0]), "changed");
    assert_eq!(marks(&report), ["$.rank candidate_varies"]);
    assert_eq!(api.times_asked(Side::Candidate, "GET /quote"), 6);
    assert_eq!(api.times_asked(Side::Baseline, "GET /quote"), 18);
}

/// F39 — an environment that limits the rate of a replay, or is unavailable for it, has not
/// shown that its answer varies. Where it goes on refusing, the look could not be made, and
/// the report says so; the difference is left as it was found.
#[tokio::test]
async fn f39_a_replay_that_is_rate_limited_is_not_variation() {
    for refusal in [429, 503] {
        let api = Script::new(move |side, _, nth| match (side, nth) {
            (Side::Baseline, 0) => (200, json!({"v": "one"})),
            (Side::Baseline, _) => (refusal, json!({"error": "slow down"})),
            _ => (200, json!({"v": "two"})),
        });
        let report = compare(&config(QUIET), &read("/v"), &api).await;
        assert_eq!(verdict(&report.scenarios[0]), "changed", "{refusal}");
        assert_eq!(marks(&report), ["$.v"], "{refusal}");
        assert_eq!(
            serde_json::to_value(&report).unwrap()["scenarios"][0]["noise_check"],
            "failed",
            "{refusal}"
        );
        // It was asked once more after the refusal, and no more than that.
        assert_eq!(api.times_asked(Side::Baseline, "GET /v"), 3, "{refusal}");
        // And a match is not called unstable for it either.
        let matching = Script::new(move |side, _, nth| match (side, nth) {
            (Side::Baseline, 0) => (200, json!({"v": "one"})),
            (Side::Baseline, _) => (refusal, json!({"error": "slow down"})),
            _ => (200, json!({"v": "one"})),
        });
        let report = compare(&config(QUIET), &read("/v"), &matching).await;
        assert_eq!(verdict(&report.scenarios[0]), "unchanged", "{refusal}");
        assert_eq!(
            serde_json::to_value(&report).unwrap()["scenarios"][0]["noise_check"],
            "failed",
            "{refusal}"
        );
    }
}

/// F39 — a replay that is refused once is asked once more after a pause, and what the second
/// answer shows is what the look showed. A member that both environments fill from two values
/// used to be reported as changed whenever the first look at the baseline was answered with
/// 429 or 503: the check stopped there, and the difference was left as found on one sample.
/// The pause is the one the refusal asks for (`Retry-After`), and an environment that asks for
/// more than two seconds is not waited for.
#[tokio::test]
async fn f39_a_replay_that_is_refused_once_is_asked_again() {
    use parity_engine::transport::RawResponse;
    for refusal in [429, 503] {
        // The baseline varies: its answers after the first are the candidate's value.
        let api = Script::new(move |side, _, nth| match (side, nth) {
            (Side::Baseline, 0) => (200, json!({"v": "one"})),
            (Side::Baseline, 1) => (refusal, json!({"error": "slow down"})),
            _ => (200, json!({"v": "two"})),
        });
        let began = std::time::Instant::now();
        let report = compare(&config(QUIET), &read("/v"), &api).await;
        assert_eq!(verdict(&report.scenarios[0]), "inconclusive:nondeterministic", "{refusal}");
        assert_eq!(marks(&report), ["$.v nondeterministic"], "{refusal}");
        assert_eq!(
            serde_json::to_value(&report).unwrap()["scenarios"][0]["noise_check"],
            "checked",
            "{refusal}"
        );
        assert!(
            began.elapsed() >= Duration::from_millis(900),
            "{refusal}: it waited before asking again"
        );
        // A match whose one replay was refused once is checked all the same.
        let matching = Script::new(move |side, _, nth| match (side, nth) {
            (Side::Baseline, 1) => (refusal, json!({"error": "slow down"})),
            _ => (200, json!({"v": "one"})),
        });
        let report = compare(&config(QUIET), &read("/v"), &matching).await;
        assert_eq!(verdict(&report.scenarios[0]), "unchanged", "{refusal}");
        assert_eq!(
            serde_json::to_value(&report).unwrap()["scenarios"][0]["noise_check"],
            "checked",
            "{refusal}"
        );
    }

    /// A baseline that refuses its first replay and says when to come back.
    struct Limited(&'static str, Mutex<usize>);
    impl Transport for Limited {
        async fn send(&self, side: Side, _: &PreparedRequest) -> Result<RawResponse, TransportError> {
            let nth = if side == Side::Baseline {
                let mut asked = self.1.lock().unwrap();
                *asked += 1;
                *asked - 1
            } else {
                0
            };
            let (status, body, mut headers) = match (side, nth) {
                (Side::Baseline, 1) => (
                    429,
                    json!({"error": "slow down"}),
                    vec![("retry-after".to_string(), self.0.to_string())],
                ),
                (Side::Baseline, _) => (200, json!({"v": "one"}), Vec::new()),
                _ => (200, json!({"v": "two"}), Vec::new()),
            };
            headers.push(("content-type".to_string(), "application/json".to_string()));
            Ok(RawResponse {
                status,
                headers,
                body: body.to_string().into_bytes(),
                duration: Duration::from_millis(1),
            })
        }
    }
    // Asked to come back at once: it is, and the look is made.
    let soon = Limited("0", Mutex::new(0));
    let began = std::time::Instant::now();
    let report = run(
        &config(QUIET),
        &read("/v"),
        &soon,
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap();
    assert_eq!(verdict(&report.scenarios[0]), "changed");
    assert_eq!(serde_json::to_value(&report).unwrap()["scenarios"][0]["noise_check"], "checked");
    assert!(began.elapsed() < Duration::from_millis(2500), "{:?}", began.elapsed());
    // Asked to come back in a minute: a run does not wait that long, and the look was not made.
    let later = Limited("60", Mutex::new(0));
    let began = std::time::Instant::now();
    let report = run(
        &config(QUIET),
        &read("/v"),
        &later,
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap();
    assert_eq!(verdict(&report.scenarios[0]), "changed");
    assert_eq!(serde_json::to_value(&report).unwrap()["scenarios"][0]["noise_check"], "failed");
    assert_eq!(*later.1.lock().unwrap(), 2, "asked once, refused once, and not again");
    assert!(began.elapsed() < Duration::from_secs(5), "{:?}", began.elapsed());
}

/// A time that both environments work out from their clocks at a coarser grain than a second
/// (the start of a period) moves for both when the period ends. Asked again after the wait,
/// the baseline is asked first and the candidate a moment later, so the end of a period can
/// fall between the two: the candidate has then given another time where the baseline has
/// not yet. That is not a candidate answering with the time of the request where the baseline
/// holds a value. The baseline is asked once more, after the candidate, before anything is
/// called a change, and here it shows that it moves too.
#[tokio::test]
async fn a_time_that_moves_for_both_just_as_they_are_asked_again_is_not_pinned_on_the_candidate() {
    let written = |at: time::OffsetDateTime| {
        format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
            at.year(),
            at.month() as u8,
            at.day(),
            at.hour(),
            at.minute(),
            at.second()
        )
    };
    let period = time::OffsetDateTime::now_utc();
    let next = period + time::Duration::seconds(10);
    // The baseline's first three answers fall in one period and its fourth in the next; the
    // candidate's second answer, which is asked for just after the baseline's third, already
    // falls in the next.
    let api = Script::new(move |side, _, nth| {
        let moved = if side == Side::Baseline { nth >= 3 } else { nth >= 1 };
        (
            200,
            json!({"limit": 100, "window_start": written(if moved { next } else { period })}),
        )
    });
    let report = compare(&config(QUIET), &read("/limits"), &api).await;
    assert_eq!(verdict(&report.scenarios[0]), "inconclusive:nondeterministic");
    assert_eq!(marks(&report), ["$.window_start nondeterministic clock"]);
    assert_eq!(api.times_asked(Side::Baseline, "GET /limits"), 4);
    assert_eq!(api.times_asked(Side::Candidate, "GET /limits"), 2);
}

/// F39 — what did not change: with the check off nothing is asked again; with it on only for
/// differences a match is not asked again; and a scenario that writes is never sent twice.
#[tokio::test]
async fn f39_the_other_settings_ask_as_before_and_a_write_is_never_sent_twice() {
    let differing = || Script::new(|side, _, _| (200, json!({"v": if side == Side::Baseline { "one" } else { "two" }})));
    let api = differing();
    let mut switched_off = config(QUIET);
    switched_off.execution.nondeterminism_check = parity_engine::config::NondeterminismCheck::Off;
    let off = compare(&switched_off, &read("/v"), &api).await;
    assert_eq!(verdict(&off.scenarios[0]), "changed");
    assert_eq!(
        (
            api.times_asked(Side::Baseline, "GET /v"),
            api.times_asked(Side::Candidate, "GET /v")
        ),
        (1, 1)
    );

    let same = Script::new(|_, _, _| (200, json!({"v": "one"})));
    let mut only_differences = config(QUIET);
    only_differences.execution.nondeterminism_check = parity_engine::config::NondeterminismCheck::Differences;
    let report = compare(&only_differences, &read("/v"), &same).await;
    assert_eq!(verdict(&report.scenarios[0]), "unchanged");
    assert_eq!(same.times_asked(Side::Baseline, "GET /v"), 1);
    let auto = Script::new(|_, _, _| (200, json!({"v": "one"})));
    compare(&config(QUIET), &read("/v"), &auto).await;
    assert_eq!(
        (
            auto.times_asked(Side::Baseline, "GET /v"),
            auto.times_asked(Side::Candidate, "GET /v")
        ),
        (2, 1)
    );

    let api = differing();
    let write = parse_workflows(
        "name: write\nsteps:\n  - request: { method: POST, path: /v, body: { a: 1 } }\n",
        Path::new("w.yaml"),
        "w.yaml",
    )
    .unwrap();
    let report = compare(&config(QUIET), &write, &api).await;
    assert_eq!(verdict(&report.scenarios[0]), "changed");
    assert_eq!(
        (
            api.times_asked(Side::Baseline, "POST /v"),
            api.times_asked(Side::Candidate, "POST /v")
        ),
        (1, 1)
    );
}

// ───────────────────────────── F17: one environment is compared with itself as itself ─────────────────────────────

/// Three users whose identifiers each environment generated for itself, found by email.
fn users(side: Side) -> Vec<Value> {
    let id = |n: u32| {
        if side == Side::Baseline {
            format!("0b0e7c1f-1111-4a6b-9c1d-00000000000{n}")
        } else {
            format!("9f8e7d6c-2222-4a6b-9c1d-0000000000a{n}")
        }
    };
    vec![
        json!({"id": id(1), "email": "ada@example.test", "role": "admin", "age": 36}),
        json!({"id": id(2), "email": "bob@example.test", "role": "editor", "age": 41}),
        json!({"id": id(3), "email": "cy@example.test", "role": "viewer", "age": 29}),
    ]
}

const KEYED: &str = "identity:\n  resources:\n    - { name: users, request: GET /users, key: [email] }\n";

/// The identifier the baseline has for the first of [`users`].
const FIRST: &str = "0b0e7c1f-1111-4a6b-9c1d-000000000001";

/// The read of the list of users, and a read of one user under the identifier the baseline
/// has for it. The second is how a run comes to know the address a single user is served at,
/// which is what a pair made by a key is checked against; every test looks at the first.
fn list_and_item(first: &str) -> Vec<Scenario> {
    let mut scenarios = read("/users");
    scenarios.extend(read(&format!("/users/{first}")));
    scenarios
}

/// A server that lists users at `GET /users` (`list` says what, for an environment and the
/// number of times it has been asked before) and serves each user of `people` under its own
/// address, `GET /users/<id>`, in the environment that has it under that identifier; anything
/// else is not found. An application that lists resources serves them one by one as well, and
/// a pair that a key makes can then be checked against what each environment serves.
fn listing(
    people: impl Fn(Side) -> Vec<Value> + Send + Sync + 'static,
    list: impl Fn(Side, usize) -> Value + Send + Sync + 'static,
) -> Arc<Script> {
    Script::new(move |side, request, nth| {
        let path = request.strip_prefix("GET ").unwrap_or(request);
        if path == "/users" {
            return (200, list(side, nth));
        }
        let wanted = path.strip_prefix("/users/").unwrap_or_default();
        let found = people(side).into_iter().find(|user| match &user["id"] {
            Value::String(id) => id == wanted,
            number => wanted.parse::<i64>().is_ok_and(|n| *number == json!(n)),
        });
        match found {
            Some(user) => (200, user),
            None => (404, json!({"error": "not found"})),
        }
    })
}

/// The ways a pairing of identifiers comes to be in force.
fn pairings() -> Vec<(&'static str, Config)> {
    let stated = format!(
        "identity:\n  discover: 0\n  map:\n{}",
        (1..=3)
            .map(|n| format!(
                "    - {{ baseline: \"0b0e7c1f-1111-4a6b-9c1d-00000000000{n}\", candidate: \"9f8e7d6c-2222-4a6b-9c1d-0000000000a{n}\" }}\n"
            ))
            .collect::<String>()
    );
    let mut accepted = config("");
    accepted.approved = vec![Rule::natural_key("users", "GET /users", &["email".to_string()])];
    vec![
        ("a declared key", config(KEYED)),
        ("a stated mapping", config(&stated)),
        ("an accepted key", accepted),
    ]
}

/// F17 — with a pairing of identifiers in force, a list of paired resources that is the same
/// on both sides is a match on verified correspondence, at the default settings. It was
/// "inconclusive: the baseline answers this request differently from one moment to the next",
/// about a baseline that served one body.
#[tokio::test]
async fn f17_identical_lists_of_paired_resources_are_a_match_and_the_baseline_is_not_said_to_vary() {
    for (how, cfg) in pairings() {
        for count in [2, 3] {
            let api = listing(
                move |side| users(side)[..count].to_vec(),
                move |side, _| json!(users(side)[..count]),
            );
            let report = compare(&cfg, &list_and_item(FIRST), &api).await;
            assert_eq!(
                verdict(&report.scenarios[0]),
                "unchanged",
                "{how}, {count} users: {:?}",
                report.scenarios[0].reason
            );
            let json = serde_json::to_value(&report).unwrap();
            assert_eq!(json["scenarios"][0]["equivalence"], "verified", "{how}, {count} users");
            assert_eq!(json["scenarios"][0]["noise_check"], "checked", "{how}, {count} users");
            assert_eq!(api.distinct(Side::Baseline, "GET /users"), 1);
            assert!(
                api.times_asked(Side::Baseline, "GET /users") >= 2,
                "{how}: the baseline was asked again"
            );
        }
    }
}

/// F17 — a fault inside such a list is a change at its own location, not noise: every kind
/// the evaluation plants, for every way a pairing comes to be in force. Each was
/// "inconclusive", marked as varying between two baseline runs, with advice to ignore the
/// member that regressed.
#[tokio::test]
async fn f17_a_fault_in_a_list_of_paired_resources_is_a_change_and_is_not_blamed_on_the_baseline() {
    let faults: [(&str, &str); 7] = [
        ("value_change", "$[1].role"),
        ("number_plus_one", "$[1].age"),
        ("null_field", "$[1].role"),
        ("drop_field", "$[1].role"),
        ("type_change", "$[1].age"),
        ("array_truncate", "$[2]"),
        ("reorder", "$"),
    ];
    for (how, cfg) in pairings() {
        for (fault, at) in faults {
            let api = listing(users, move |side, _| {
                let mut list = users(side);
                if side == Side::Candidate {
                    match fault {
                        "value_change" => list[1]["role"] = json!("editorx"),
                        "number_plus_one" => list[1]["age"] = json!(42),
                        "null_field" => list[1]["role"] = Value::Null,
                        "drop_field" => {
                            list[1].as_object_mut().unwrap().remove("role");
                        }
                        "type_change" => list[1]["age"] = json!("41"),
                        "array_truncate" => {
                            list.pop();
                        }
                        _ => list.swap(0, 2),
                    }
                }
                json!(list)
            });
            let report = compare(&cfg, &list_and_item(FIRST), &api).await;
            assert_eq!(
                verdict(&report.scenarios[0]),
                "changed",
                "{how}, {fault}: {:?}",
                report.scenarios[0].reason
            );
            assert_eq!(marks(&report), [at], "{how}, {fault}");
            let difference = &report.scenarios[0].steps[0].differences[0];
            assert!(
                !difference.message.contains("baseline runs"),
                "{how}, {fault}: {}",
                difference.message
            );
            assert_eq!(api.distinct(Side::Baseline, "GET /users"), 1);
        }
    }
}

/// F17 — a list inside an object, with one fault beside it and one inside it: both are
/// changes, neither is marked as varying.
#[tokio::test]
async fn f17_a_fault_beside_the_list_and_one_inside_it_are_both_changes() {
    let wrapped = "identity:\n  resources:\n    - { name: users, request: GET /users, items: $.items, key: [email] }\n";
    let api = listing(users, |side, _| {
        let mut list = users(side);
        let mut total = 3;
        if side == Side::Candidate {
            list[0]["role"] = json!("owner");
            total = 4;
        }
        json!({"items": list, "total": total})
    });
    let report = compare(&config(wrapped), &list_and_item(FIRST), &api).await;
    assert_eq!(verdict(&report.scenarios[0]), "changed", "{:?}", report.scenarios[0].reason);
    assert_eq!(marks(&report), ["$.items[0].role", "$.total"]);
}

/// F17 — identifiers that overlap between the environments (the baseline's 1, 2, 3 are the
/// candidate's 2, 3, 4). Compared with itself through that pairing, the baseline's user 1 was
/// compared with its own user 2.
#[tokio::test]
async fn f17_overlapping_numeric_identifiers_do_not_pair_a_baseline_resource_with_another_of_its_own() {
    let people = |side: Side, wrong: bool| -> Vec<Value> {
        let shift = if side == Side::Baseline { 0 } else { 1 };
        let mut list: Vec<Value> = ["ada", "bob", "cy"]
            .iter()
            .enumerate()
            .map(|(i, name)| json!({"id": i + 1 + shift, "email": format!("{name}@example.test"), "name": name, "role": "member"}))
            .collect();
        if wrong && side == Side::Candidate {
            list[2]["role"] = json!("admin");
        }
        list
    };
    let same = listing(move |side| people(side, false), move |side, _| json!(people(side, false)));
    let report = compare(&config(KEYED), &list_and_item("1"), &same).await;
    assert_eq!(verdict(&report.scenarios[0]), "unchanged", "{:?}", report.scenarios[0].reason);
    let wrong = listing(move |side| people(side, true), move |side, _| json!(people(side, true)));
    let report = compare(&config(KEYED), &list_and_item("1"), &wrong).await;
    assert_eq!(verdict(&report.scenarios[0]), "changed", "{:?}", report.scenarios[0].reason);
    assert_eq!(marks(&report), ["$[2].role"]);
}

/// F17 — a list compared by a key member (`array_rules`), with a pairing in force: the same
/// lists are a match, and a list that lost an element is a change.
#[tokio::test]
async fn f17_a_list_compared_by_key_is_compared_with_itself_by_its_own_keys() {
    let by_key = format!("{KEYED}comparison:\n  array_rules:\n    - {{ path: \"$\", order: unordered, key: id }}\n");
    let same = listing(users, |side, _| json!(users(side)));
    let report = compare(&config(&by_key), &list_and_item(FIRST), &same).await;
    assert_eq!(verdict(&report.scenarios[0]), "unchanged", "{:?}", report.scenarios[0].reason);
    let shorter = listing(users, |side, _| {
        let mut list = users(side);
        if side == Side::Candidate {
            list.pop();
        }
        json!(list)
    });
    let report = compare(&config(&by_key), &list_and_item(FIRST), &shorter).await;
    assert_eq!(verdict(&report.scenarios[0]), "changed", "{:?}", report.scenarios[0].reason);
    assert!(
        marks(&report).iter().all(|mark| !mark.contains("nondeterministic")),
        "{:?}",
        marks(&report)
    );
}

/// F17 — the check is not blinded by this: a member that really is new on every request,
/// inside a paired list, is named as what varies (the member, not the whole list); a change
/// beside it is still a change; and a candidate that varies where the baseline does not is
/// said to.
#[tokio::test]
async fn f17_real_variation_inside_a_paired_list_is_still_found_where_it_is() {
    let counted = |wrong: bool, candidate_only: bool| {
        listing(users, move |side, nth| {
            let mut list = users(side);
            for user in &mut list {
                // Both count their requests; or the baseline stands still and the candidate
                // counts, one ahead from the start.
                let seq = match (candidate_only, side) {
                    (false, _) => nth,
                    (true, Side::Baseline) => 0,
                    (true, Side::Candidate) => nth + 1,
                };
                user["seq"] = json!(format!("s{seq}"));
            }
            if wrong && side == Side::Candidate {
                list[1]["role"] = json!("owner");
            }
            json!(list)
        })
    };
    let noise = compare(&config(KEYED), &list_and_item(FIRST), &counted(false, false)).await;
    assert_eq!(verdict(&noise.scenarios[0]), "inconclusive:nondeterministic");
    let reason = noise.scenarios[0].reason.clone().unwrap();
    assert!(reason.contains("$[*].seq") && !reason.contains("(at $)"), "{reason}");

    let beside = compare(&config(KEYED), &list_and_item(FIRST), &counted(true, false)).await;
    assert_eq!(verdict(&beside.scenarios[0]), "changed");
    let all = marks(&beside);
    assert!(all.contains(&"$[1].role".to_string()), "{all:?}");
    assert!(
        all.iter().filter(|m| m.contains(".seq")).all(|m| m.ends_with("nondeterministic")),
        "{all:?}"
    );

    let candidate = compare(&config(KEYED), &list_and_item(FIRST), &counted(false, true)).await;
    assert_eq!(verdict(&candidate.scenarios[0]), "changed");
    assert!(
        marks(&candidate).iter().all(|m| m.ends_with(".seq candidate_varies")),
        "{:?}",
        marks(&candidate)
    );
}

/// F17 — resources paired through each environment's own variables, with one resource that
/// nothing pairs: the unpaired one is unresolved for identity, which is the true reason. It
/// was reported as the baseline varying.
#[tokio::test]
async fn f17_an_unpaired_resource_is_unresolved_for_identity_not_varying() {
    let raw = "version: 1\nenvironments:\n  baseline: { url: \"http://127.0.0.1:1\", variables: { first: 0b0e7c1f-1111-4a6b-9c1d-000000000001, second: 0b0e7c1f-1111-4a6b-9c1d-000000000002 } }\n  candidate: { url: \"http://127.0.0.1:2\", variables: { first: 9f8e7d6c-2222-4a6b-9c1d-0000000000a1, second: 9f8e7d6c-2222-4a6b-9c1d-0000000000a2 } }\nexecution: { preflight: false }\n";
    let cfg = Config::parse(raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
    let api = Script::new(|side, _, _| (200, json!(users(side))));
    let report = compare(&cfg, &read("/users"), &api).await;
    assert_eq!(report.scenarios[0].outcome, Outcome::Inconclusive, "{:?}", marks(&report));
    assert_eq!(
        verdict(&report.scenarios[0]),
        "inconclusive:identity_unresolved",
        "{:?}",
        report.scenarios[0].reason
    );
    assert_eq!(marks(&report), ["$[2].id unresolved_identity identity"]);
    assert_eq!(api.distinct(Side::Baseline, "GET /users"), 1);
}

/// F17 — an accepted rule about a value still applies when one environment is compared with
/// itself: a clock under an accepted `clock` rule, inside a paired list, does not make the
/// list vary.
#[tokio::test]
async fn f17_approved_value_rules_still_apply_when_an_environment_is_compared_with_itself() {
    let api = listing(users, |side, nth| {
        let mut list = users(side);
        for user in &mut list {
            user["seen_at"] = json!(format!("2024-03-01T10:00:0{}Z", nth.min(9)));
        }
        json!(list)
    });
    let mut cfg = config(KEYED);
    let mut rule = Rule::new(RuleKind::Clock, "GET /users", "$[*].seen_at");
    rule.seconds = Some(60);
    cfg.approved = vec![rule];
    let report = compare(&cfg, &list_and_item(FIRST), &api).await;
    assert_eq!(verdict(&report.scenarios[0]), "unchanged", "{:?}", report.scenarios[0].reason);
}

/// F17 — when the candidate is asked again, its new answer is compared with the baseline's
/// first as the two first answers were: with the pairing of identifiers, and every judgement
/// that comparison makes. It is the same request looked at again, so a pair it applies is not
/// counted as used once more: however often the candidate is asked, the report says each pair
/// was applied as often as it says with the check switched off.
#[tokio::test]
async fn f17_asking_the_candidate_again_counts_no_pair_as_used_again() {
    let (how, cfg) = pairings().remove(1);
    // A candidate that counts its requests where the baseline does not, so that it is asked
    // again every time and never gives one answer twice.
    let api = || {
        Script::new(|side, _, nth| {
            let mut list = users(side);
            for user in &mut list {
                user["seq"] = json!(format!("s{}", if side == Side::Baseline { 0 } else { nth + 1 }));
            }
            (200, json!(list))
        })
    };
    let applied = |report: &Report| -> Vec<usize> {
        let identity = report.identity.as_ref().expect("an identity section");
        identity.mappings.iter().map(|mapping| mapping.applied).collect()
    };
    let mut once = cfg.clone();
    once.execution.nondeterminism_check = parity_engine::config::NondeterminismCheck::Off;
    let script = api();
    let single = compare(&once, &read("/users"), &script).await;
    assert_eq!(script.times_asked(Side::Candidate, "GET /users"), 1, "{how}");
    let script = api();
    let asked_again = compare(&cfg, &read("/users"), &script).await;
    assert_eq!(script.times_asked(Side::Candidate, "GET /users"), 6, "{how}");
    assert_eq!(verdict(&asked_again.scenarios[0]), "changed", "{how}");
    assert_eq!(applied(&single), [1, 1, 1], "{how}");
    assert_eq!(applied(&asked_again), applied(&single), "{how}");
}
