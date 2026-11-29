//! How times are recognised and compared, and what a `clock` rule means.
//!
//! The adversarial review of 29 November 2026 found that a scenario's outcome depended on
//! whether two servers happened to answer within the same tick of their clocks, and that an
//! accepted `clock` rule hid more than it said. Each test names the finding it reproduces
//! (`F02`, `F03`, …). The servers here stamp their answers from a clock the test controls: the
//! two environments share one reading of the real clock per request, and the test decides
//! whether the candidate's falls in the same tick or in the next. Nothing sleeps to provoke a
//! tick and nothing is left to chance.

use parity_engine::config::Config;
use parity_engine::report::{Outcome, Report, ScenarioResult};
use parity_engine::rules::{Rule, RuleKind};
use parity_engine::runner::{run, RunOptions};
use parity_engine::scenario::{parse_workflows, Scenario};
use parity_engine::transport::{PreparedRequest, RawResponse, Side, Transport, TransportError};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use time::OffsetDateTime;
use tokio_util::sync::CancellationToken;

// ───────────────────────────── a server with a clock the test controls ─────────────────────────────

/// One request as a server sees it: which environment, the method and path, and the reading
/// of the clock that both environments share for that request.
struct Asked<'a> {
    side: Side,
    method: &'a str,
    path: &'a str,
    /// The body of the request, as text.
    sent: &'a str,
    now: OffsetDateTime,
}

type Answer = dyn Fn(&Asked) -> (u16, Value) + Send + Sync;

/// What the `Date` header of every answer says.
#[derive(Clone, Copy, PartialEq)]
enum DateHeader {
    /// None is sent.
    Absent,
    /// The server's clock, as servers send it.
    Sent,
    /// The server's clock is this many seconds from the engine's, and so is everything it stamps.
    ServerOff(i64),
    /// The header is this many seconds off; what the server stamps is not.
    HeaderOff(i64),
}

struct Api {
    answer: Box<Answer>,
    date: DateHeader,
    /// How many times each environment was asked for each request.
    asked: Mutex<HashMap<(bool, String), usize>>,
    /// The clock reading both environments share for their n-th answer to a request.
    readings: Mutex<HashMap<(String, usize), OffsetDateTime>>,
    /// A body sent as it is, in place of the answer's JSON (for numbers JSON libraries round).
    raw: Mutex<HashMap<(bool, String), String>>,
}

impl Api {
    fn new(date: DateHeader, answer: impl Fn(&Asked) -> (u16, Value) + Send + Sync + 'static) -> Arc<Api> {
        Arc::new(Api {
            answer: Box::new(answer),
            date,
            asked: Mutex::new(HashMap::new()),
            readings: Mutex::new(HashMap::new()),
            raw: Mutex::new(HashMap::new()),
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

    fn serve_raw(&self, side: Side, request: &str, body: &str) {
        self.raw
            .lock()
            .unwrap()
            .insert((side == Side::Baseline, request.to_string()), body.to_string());
    }
}

impl Transport for Api {
    async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        let path = request
            .url
            .split("://")
            .nth(1)
            .and_then(|rest| rest.find('/').map(|at| &rest[at..]))
            .unwrap_or("/")
            .to_string();
        let key = format!("{} {path}", request.method);
        let nth = {
            let mut asked = self.asked.lock().unwrap();
            let count = asked.entry((side == Side::Baseline, key.clone())).or_insert(0);
            *count += 1;
            *count - 1
        };
        let shift = match self.date {
            DateHeader::ServerOff(seconds) => time::Duration::seconds(seconds),
            _ => time::Duration::ZERO,
        };
        let now = *self
            .readings
            .lock()
            .unwrap()
            .entry((key.clone(), nth))
            .or_insert_with(|| OffsetDateTime::now_utc() + shift);
        let (status, body) = (self.answer)(&Asked {
            side,
            method: &request.method,
            path: &path,
            sent: &request.body.as_deref().map(String::from_utf8_lossy).unwrap_or_default(),
            now,
        });
        let mut headers = vec![("content-type".to_string(), "application/json".to_string())];
        let header_at = match self.date {
            DateHeader::Absent => None,
            DateHeader::Sent | DateHeader::ServerOff(_) => Some(OffsetDateTime::now_utc() + shift),
            DateHeader::HeaderOff(seconds) => Some(OffsetDateTime::now_utc() + time::Duration::seconds(seconds)),
        };
        if let Some(at) = header_at {
            headers.push(("date".to_string(), http_date(at)));
        }
        let raw = self.raw.lock().unwrap().get(&(side == Side::Baseline, key)).cloned();
        Ok(RawResponse {
            status,
            headers,
            body: raw.unwrap_or_else(|| body.to_string()).into_bytes(),
            duration: Duration::from_millis(1),
        })
    }
}

const DAYS: [&str; 7] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

fn http_date(at: OffsetDateTime) -> String {
    format!(
        "{}, {:02} {} {} {:02}:{:02}:{:02} GMT",
        DAYS[at.weekday().number_days_from_monday() as usize],
        at.day(),
        MONTHS[at.month() as usize - 1],
        at.year(),
        at.hour(),
        at.minute(),
        at.second()
    )
}

/// The ways a server writes a time.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Form {
    Rfc3339Millis,
    Rfc3339Seconds,
    DateTime,
    Rfc2822,
    EpochSeconds,
    EpochMillis,
    EpochSecondsText,
    EpochMillisText,
}

const TEXT_FORMS: [Form; 6] = [
    Form::Rfc3339Millis,
    Form::Rfc3339Seconds,
    Form::DateTime,
    Form::Rfc2822,
    Form::EpochSecondsText,
    Form::EpochMillisText,
];
const NUMBER_FORMS: [Form; 2] = [Form::EpochSeconds, Form::EpochMillis];

impl Form {
    fn tick(self) -> time::Duration {
        match self {
            Form::Rfc3339Millis | Form::EpochMillis | Form::EpochMillisText => time::Duration::MILLISECOND,
            _ => time::Duration::SECOND,
        }
    }

    fn is_number(self) -> bool {
        NUMBER_FORMS.contains(&self)
    }

    fn write(self, at: OffsetDateTime) -> Value {
        let date = format!("{:04}-{:02}-{:02}", at.year(), at.month() as u8, at.day());
        let clock = format!("{:02}:{:02}:{:02}", at.hour(), at.minute(), at.second());
        let millis = (at.unix_timestamp_nanos() / 1_000_000) as i64;
        match self {
            Form::Rfc3339Millis => json!(format!("{date}T{clock}.{:03}Z", at.millisecond())),
            Form::Rfc3339Seconds => json!(format!("{date}T{clock}Z")),
            Form::DateTime => json!(format!("{date} {clock}")),
            Form::Rfc2822 => json!(format!(
                "{}, {:02} {} {} {clock} +0000",
                DAYS[at.weekday().number_days_from_monday() as usize],
                at.day(),
                MONTHS[at.month() as usize - 1],
                at.year()
            )),
            Form::EpochSeconds => json!(at.unix_timestamp()),
            Form::EpochMillis => json!(millis),
            Form::EpochSecondsText => json!(at.unix_timestamp().to_string()),
            Form::EpochMillisText => json!(millis.to_string()),
        }
    }

    /// What each environment stamps for one shared reading of the clock: the same instant, or
    /// (`tick_apart`) the baseline one tick before the candidate.
    fn stamp(self, asked: &Asked, tick_apart: bool) -> Value {
        let behind = tick_apart && asked.side == Side::Baseline;
        self.write(if behind { asked.now - self.tick() } else { asked.now })
    }
}

fn config(extra: &str) -> Config {
    let raw = format!(
        "version: 1\nenvironments:\n  baseline: {{ url: \"http://127.0.0.1:1\" }}\n  candidate: {{ url: \"http://127.0.0.1:2\" }}\nexecution: {{ preflight: false }}\nidentity: {{ discover: 0 }}\n{extra}"
    );
    Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap()
}

/// A configuration with one setting changed.
trait Tap: Sized {
    fn tap(self, change: impl FnOnce(&mut Self)) -> Self;
}
impl Tap for Config {
    fn tap(mut self, change: impl FnOnce(&mut Self)) -> Self {
        change(&mut self);
        self
    }
}

fn workflows(raw: &str) -> Vec<Scenario> {
    parse_workflows(raw, Path::new("w.yaml"), "w.yaml").unwrap()
}

fn read(path: &str) -> Vec<Scenario> {
    workflows(&format!("name: GET {path}\nsteps:\n  - request: GET {path}\n"))
}

async fn compare(config: &Config, scenarios: &[Scenario], api: &Arc<Api>) -> Report {
    run(config, scenarios, api, &RunOptions::default(), &CancellationToken::new(), &|_| {})
        .await
        .unwrap()
}

/// `outcome:reason_code`, as the evaluation counts stability.
fn verdict(scenario: &ScenarioResult) -> String {
    let code = serde_json::to_value(scenario.reason_code).unwrap();
    match code.as_str() {
        Some(code) => format!("{}:{code}", serde_json::to_value(scenario.outcome).unwrap().as_str().unwrap()),
        None => serde_json::to_value(scenario.outcome).unwrap().as_str().unwrap().to_string(),
    }
}

fn verdicts(report: &Report) -> Vec<String> {
    report.scenarios.iter().map(verdict).collect()
}

/// The proposals of a run: kind, operation and path of each.
fn proposals(report: &Report) -> Vec<String> {
    report
        .suggestions
        .iter()
        .map(|s| format!("{} {} {}", s.rule.kind.as_str(), s.rule.operation, s.rule.path))
        .collect()
}

fn accepted(report: &Report) -> Vec<Rule> {
    report.suggestions.iter().map(|s| s.rule.clone()).collect()
}

fn unsettled(report: &Report) -> Vec<String> {
    let json = serde_json::to_value(report).unwrap();
    json["scenarios"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|s| s["steps"].as_array().unwrap().clone())
        .flat_map(|s| s["differences"].as_array().unwrap().clone())
        .map(|d| format!("{} {}", d["path"].as_str().unwrap(), d["unsettled"].as_str().unwrap_or("-")))
        .collect()
}

// ───────────────────────────── F02: the same outcome on either side of a tick ─────────────────────────────

/// The four shapes an answer carries a time in.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Shape {
    /// The answer to a write: the time of that request.
    Write,
    /// A write and a read of what it made: a time recorded once, during this run.
    ReadBack,
    /// A read that answers with the time of the request.
    Read,
    /// A write, then a list holding what it made beside a record from before the run.
    List,
}

fn scenarios_for(shape: Shape) -> Vec<Scenario> {
    match shape {
        Shape::Write => workflows("name: write\nsteps:\n  - request: { method: POST, path: /notes, body: { text: note } }\n"),
        Shape::ReadBack => workflows(
            "name: read back\nsteps:\n  - id: make\n    request: { method: POST, path: /notes, body: { text: note } }\n    extract: { note: $.id }\n  - id: again\n    request: GET /notes/{{note}}\n",
        ),
        Shape::Read => read("/status"),
        Shape::List => workflows(
            "name: list\nsteps:\n  - id: make\n    request: { method: POST, path: /notes, body: { text: note } }\n  - id: all\n    request: GET /notes\n",
        ),
    }
}

/// A notes API whose every time comes from the test's clock, written in `form` under `member`.
fn notes(form: Form, member: &'static str, tick_apart: bool, date: DateHeader) -> Arc<Api> {
    // A record from long before the run, the same on both sides.
    let old = OffsetDateTime::now_utc() - time::Duration::days(40);
    let made: Arc<Mutex<HashMap<bool, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    Api::new(date, move |asked| {
        let side = asked.side == Side::Baseline;
        match (asked.method, asked.path) {
            ("POST", "/notes") => {
                let note = json!({"id": 7, "text": "note", member: form.stamp(asked, tick_apart)});
                made.lock().unwrap().insert(side, note.clone());
                (201, note)
            }
            ("GET", "/notes/7") => (200, made.lock().unwrap().get(&side).cloned().unwrap_or(Value::Null)),
            ("GET", "/notes") => (
                200,
                json!([
                    {"id": 1, "text": "old", member: form.write(old)},
                    made.lock().unwrap().get(&side).cloned().unwrap_or(Value::Null),
                ]),
            ),
            ("GET", "/status") => (
                200,
                json!({"status": "ok", "version": "2.4.1", member: form.stamp(asked, tick_apart)}),
            ),
            _ => (404, json!({"error": "not found"})),
        }
    })
}

/// F02 — a time that each environment stamps from its own clock while answering gets the same
/// outcome, the same reason code and the same proposals whether the two readings fell in the
/// same tick or not; and with what is proposed accepted, it is settled in both cases.
async fn the_same_on_either_side_of_a_tick(shape: Shape, date: DateHeader) {
    // Side by side: each waits on its own to look a second time.
    futures::future::join_all(
        TEXT_FORMS
            .into_iter()
            .chain(NUMBER_FORMS)
            .map(|form| the_same_on_either_side_of_a_tick_in(form, shape, date)),
    )
    .await;
}

async fn the_same_on_either_side_of_a_tick_in(form: Form, shape: Shape, date: DateHeader) {
    {
        let scenarios = scenarios_for(shape);
        let mut seen: Vec<(Vec<String>, Vec<String>, Vec<Rule>)> = Vec::new();
        for tick_apart in [false, true] {
            let api = notes(form, "created_at", tick_apart, date);
            let report = compare(&config(""), &scenarios, &api).await;
            seen.push((verdicts(&report), proposals(&report), accepted(&report)));
        }
        let (same_tick, apart) = (&seen[0], &seen[1]);
        assert_eq!(same_tick.0, apart.0, "{shape:?} {form:?}: outcome and reason code");
        assert_eq!(same_tick.1, apart.1, "{shape:?} {form:?}: proposals");
        // Never a match and never a change: the location holds two clocks.
        let expected = if shape == Shape::Read {
            "inconclusive:nondeterministic"
        } else {
            "inconclusive:rule_needed"
        };
        assert_eq!(same_tick.0, [expected], "{shape:?} {form:?}");
        // A rule is proposed for a time written as text, at every step that shows it; none
        // for a number.
        let steps = match shape {
            Shape::Write | Shape::Read => 1,
            Shape::ReadBack | Shape::List => 2,
        };
        assert_eq!(
            same_tick.1.len(),
            if form.is_number() { 0 } else { steps },
            "{shape:?} {form:?}: {:?}",
            same_tick.1
        );
        assert!(same_tick.1.iter().all(|p| p.starts_with("clock ")), "{:?}", same_tick.1);
        // With the proposals accepted: settled, in both positions, and counted.
        for tick_apart in [false, true] {
            let mut cfg = config("");
            cfg.approved = same_tick.2.clone();
            let api = notes(form, "created_at", tick_apart, date);
            let report = compare(&cfg, &scenarios, &api).await;
            if form.is_number() {
                assert_eq!(verdicts(&report), [expected], "{shape:?} {form:?}: a number is settled by no rule");
            } else {
                assert_eq!(verdicts(&report), ["unchanged"], "{shape:?} {form:?} tick apart {tick_apart}");
                // Counted as decided by the rule in both positions. (Inside a list of two or
                // more, what a rule settles is not counted yet: that is another finding.)
                if shape != Shape::List {
                    assert!(
                        report.rules.iter().all(|rule| rule.applied >= 1),
                        "{shape:?} {form:?} tick apart {tick_apart}: {:?}",
                        report.rules
                    );
                    assert_eq!(
                        serde_json::to_value(&report.scenarios[0]).unwrap()["equivalence"],
                        "approved",
                        "{shape:?} {form:?} tick apart {tick_apart}"
                    );
                }
            }
        }
    }
}

#[tokio::test]
async fn f02_a_write_is_the_same_on_either_side_of_a_tick() {
    the_same_on_either_side_of_a_tick(Shape::Write, DateHeader::Sent).await;
}

#[tokio::test]
async fn f02_a_read_back_is_the_same_on_either_side_of_a_tick() {
    the_same_on_either_side_of_a_tick(Shape::ReadBack, DateHeader::Sent).await;
}

#[tokio::test]
async fn f02_a_read_of_the_time_of_the_request_is_the_same_on_either_side_of_a_tick() {
    the_same_on_either_side_of_a_tick(Shape::Read, DateHeader::Sent).await;
}

#[tokio::test]
async fn f02_a_list_of_records_made_in_this_run_and_before_it_is_the_same_on_either_side_of_a_tick() {
    the_same_on_either_side_of_a_tick(Shape::List, DateHeader::Sent).await;
}

/// F02 — the server's clock is read from its `Date` header. Without one the engine's own
/// clock stands in (the server's is taken to be within a second of it); with one that is hours
/// from the engine's clock, both clocks are tried. In each case the outcome is the same on
/// either side of a tick.
#[tokio::test]
async fn f02_without_a_date_header_or_with_one_hours_off_the_outcome_is_still_the_same() {
    for date in [
        DateHeader::Absent,
        DateHeader::ServerOff(-5 * 3600),
        DateHeader::ServerOff(7 * 3600),
        DateHeader::HeaderOff(-5 * 3600),
        DateHeader::HeaderOff(7 * 3600),
    ] {
        the_same_on_either_side_of_a_tick(Shape::Write, date).await;
    }
}

/// F02 — a number that is a reading of the answering server's clock is recognised as one by
/// what it holds, whatever its member is called (`created_on` and `iat` are not names the
/// engine reads as times): the same outcome on either side of a tick, for a write and a read.
#[tokio::test]
async fn f02_a_clock_under_a_name_that_is_not_a_time_is_the_same_on_either_side_of_a_tick() {
    for member in ["created_on", "iat"] {
        for form in NUMBER_FORMS {
            for shape in [Shape::Write, Shape::Read] {
                let mut seen = Vec::new();
                for tick_apart in [false, true] {
                    let api = notes(form, member, tick_apart, DateHeader::Sent);
                    let report = compare(&config(""), &scenarios_for(shape), &api).await;
                    assert!(report.suggestions.is_empty(), "{member} {form:?}: {:?}", proposals(&report));
                    seen.push(verdicts(&report));
                }
                assert_eq!(seen[0], seen[1], "{member} {form:?} {shape:?}");
                assert_ne!(seen[0], ["unchanged"], "{member} {form:?} {shape:?}");
                assert_ne!(seen[0], ["changed"], "{member} {form:?} {shape:?}");
            }
        }
    }
}

/// F02 — a time recorded before the run is not a clock reading of the run, however recently:
/// equal on both sides it is a match with nothing proposed, 5 seconds, 70 seconds and 10
/// minutes after it was recorded alike. (Anchoring to "so many seconds ago" would call the
/// first a clock and the last a stored value.)
#[tokio::test]
async fn f02_a_time_recorded_before_the_run_is_judged_the_same_at_any_age() {
    let mut cases = Vec::new();
    for form in TEXT_FORMS.into_iter().chain(NUMBER_FORMS) {
        for age in [5, 70, 600, 40 * 86400] {
            for apart in [false, true] {
                cases.push(recorded_before_the_run(form, age, apart));
            }
        }
    }
    futures::future::join_all(cases).await;
}

async fn recorded_before_the_run(form: Form, age: i64, apart: bool) {
    {
        {
            let recorded = OffsetDateTime::now_utc() - time::Duration::seconds(age);
            {
                let api = Api::new(DateHeader::Sent, move |asked| {
                    let behind = apart && asked.side == Side::Baseline;
                    let at = if behind { recorded - time::Duration::seconds(2) } else { recorded };
                    (200, json!({"id": 1, "updated_at": form.write(at), "name": "thing"}))
                });
                let report = compare(&config(""), &read("/thing"), &api).await;
                if apart {
                    // Two seconds apart: unsettled, as before. Never equal, never a change.
                    assert_eq!(verdicts(&report), ["inconclusive:rule_needed"], "{form:?} {age} s old");
                    assert_eq!(report.suggestions.len(), usize::from(!form.is_number()), "{form:?} {age} s old");
                } else {
                    assert_eq!(verdicts(&report), ["unchanged"], "{form:?} recorded {age} s before the run");
                    assert!(report.suggestions.is_empty(), "{form:?} {age} s old: {:?}", proposals(&report));
                }
            }
        }
    }
}

/// F02 — a time the request itself carried is not a reading of the server's clock, although
/// it lies within the run: the run's own `{{$now}}`, sent in the body or in the address and
/// repeated by both answers under the member it was sent as, is a match.
#[tokio::test]
async fn f02_a_time_the_request_carried_is_not_the_servers_clock() {
    let scenarios = workflows(
        "name: schedule\nsteps:\n  - request: { method: POST, path: /events, body: { title: launch, at: \"{{$now}}\" } }\n  - request: { path: /events, query: { at: \"{{$now}}\" } }\n",
    );
    for stamped in [false, true] {
        let api = Api::new(DateHeader::Sent, move |asked| {
            let at = match asked.method {
                "POST" => serde_json::from_str::<Value>(asked.sent).unwrap()["at"].clone(),
                _ => json!(asked.path.split("at=").nth(1).unwrap_or_default().replace("%3A", ":")),
            };
            let mut event = json!({"id": 7, "title": "launch", "at": at});
            if stamped {
                event["created_at"] = Form::Rfc3339Seconds.stamp(asked, false);
            }
            (200, event)
        });
        let report = compare(&config(""), &scenarios, &api).await;
        if stamped {
            // Beside it, the server's own clock is still recognised as one.
            assert_eq!(verdicts(&report), ["inconclusive:rule_needed"]);
            assert!(
                unsettled(&report).iter().all(|d| d == "$.created_at clock"),
                "{:?}",
                unsettled(&report)
            );
        } else {
            assert_eq!(verdicts(&report), ["unchanged"], "{:?}", unsettled(&report));
            assert!(report.suggestions.is_empty(), "{:?}", proposals(&report));
        }
    }
}

/// F02 — a difference elsewhere in the answer keeps priority: beside two clocks, in either
/// tick position, a changed member is a change.
#[tokio::test]
async fn f02_a_change_beside_two_clocks_is_still_a_change() {
    for tick_apart in [false, true] {
        let form = Form::Rfc3339Millis;
        let api = Api::new(DateHeader::Sent, move |asked| {
            let text = if asked.side == Side::Baseline { "note" } else { "nota" };
            (201, json!({"id": 7, "text": text, "created_at": form.stamp(asked, tick_apart)}))
        });
        let report = compare(&config(""), &scenarios_for(Shape::Write), &api).await;
        assert_eq!(verdicts(&report), ["changed"], "tick apart {tick_apart}");
        let reason = report.scenarios[0].reason.clone().unwrap_or_default();
        assert!(reason.contains("$.created_at"), "{reason}");
    }
}

/// F02, F03 — with the proposed rule accepted, in either tick position, a fault at the time
/// is still seen: null, another type, removed, written another way, minutes or days away.
#[tokio::test]
async fn f02_with_the_rule_accepted_a_fault_at_the_time_is_still_seen() {
    for form in TEXT_FORMS {
        let scenarios = scenarios_for(Shape::Write);
        let rules = accepted(&compare(&config(""), &scenarios, &notes(form, "created_at", true, DateHeader::Sent)).await);
        assert_eq!(rules.len(), 1, "{form:?}");
        for tick_apart in [false, true] {
            for fault in ["null", "type", "removed", "respelt", "minutes", "days"] {
                let api = Api::new(DateHeader::Sent, move |asked| {
                    let stamp = form.stamp(asked, tick_apart);
                    let mut note = json!({"id": 7, "text": "note", "created_at": stamp.clone()});
                    if asked.side == Side::Candidate {
                        match fault {
                            "null" => note["created_at"] = Value::Null,
                            "type" => note["created_at"] = json!(0),
                            "removed" => {
                                note.as_object_mut().unwrap().remove("created_at");
                            }
                            // The rig's own value fault on a string.
                            "respelt" => note["created_at"] = json!(format!("{}x", stamp.as_str().unwrap())),
                            "minutes" => note["created_at"] = form.write(asked.now - time::Duration::minutes(5)),
                            _ => note["created_at"] = form.write(asked.now - time::Duration::days(3)),
                        }
                    }
                    (201, note)
                });
                let mut cfg = config("");
                cfg.approved = rules.clone();
                let report = compare(&cfg, &scenarios, &api).await;
                assert_eq!(verdicts(&report), ["changed"], "{form:?} {fault} tick apart {tick_apart}");
            }
        }
    }
}

/// F02 — the wait for the second look is one for the run, not one for each scenario: 400
/// reads that all need it take little more than one of them does.
#[tokio::test]
async fn f02_the_second_look_costs_a_run_about_a_second_however_many_scenarios_need_it() {
    let paths: String = (0..400)
        .map(|i| format!("  - name: status {i}\n    steps:\n      - request: GET /status/{i}\n"))
        .collect();
    let scenarios = workflows(&format!("workflows:\n{paths}"));
    let api = Api::new(DateHeader::Sent, |asked| {
        (
            200,
            json!({"status": "ok", "server_time": Form::Rfc3339Seconds.stamp(asked, false)}),
        )
    });
    let started = Instant::now();
    let report = compare(&config(""), &scenarios, &api).await;
    let took = started.elapsed();
    assert_eq!(report.scenarios.len(), 400);
    assert!(
        report.scenarios.iter().all(|s| verdict(s) == "inconclusive:nondeterministic"),
        "{:?}",
        verdicts(&report)
            .iter()
            .filter(|v| *v != "inconclusive:nondeterministic")
            .collect::<Vec<_>>()
    );
    assert!(took < Duration::from_secs(6), "400 scenarios took {took:?}");
    // And the wait is not counted as time a scenario took.
    assert!(
        report.scenarios.iter().all(|s| s.duration_ms < 1000),
        "scenario durations include the wait"
    );
}

// ───────────────────────────── F03: a clock rule never settles a number ─────────────────────────────

/// Two copies of one record, installed a moment apart: every time in it is a few seconds
/// later on the candidate. `wrap` puts the record where the test wants it.
fn copies(form: Form, wrap: fn(Value) -> Value, fault: Option<(&'static str, &'static str)>) -> Arc<Api> {
    let installed = OffsetDateTime::now_utc() - time::Duration::days(2);
    Api::new(DateHeader::Sent, move |asked| {
        let later = if asked.side == Side::Baseline { 0 } else { 3 };
        let at = |seconds: i64| form.write(installed + time::Duration::seconds(seconds + later));
        let mut record = json!({"count": 3, "created_at": at(0), "flag": true, "name": "thing", "updated_at": at(40)});
        if let (Side::Candidate, Some((member, kind))) = (asked.side, fault) {
            let value = record[member].clone();
            // The faults of the evaluation rig, as `scripts/eval/harness.mjs` writes them.
            match kind {
                "value_change" => {
                    record[member] = match &value {
                        Value::Number(n) => json!(n.as_i64().unwrap() + 1),
                        Value::Bool(b) => json!(!b),
                        other => json!(format!("{}x", other.as_str().unwrap_or_default())),
                    }
                }
                "null_field" => record[member] = Value::Null,
                "type_change" => record[member] = if value.is_string() { json!(0) } else { json!(value.to_string()) },
                _ => {
                    record.as_object_mut().unwrap().remove(member);
                }
            }
        }
        (200, wrap(record))
    })
}

fn bare(record: Value) -> Value {
    record
}
fn listed(record: Value) -> Value {
    json!({"items": [record.clone(), record]})
}
fn nested(record: Value) -> Value {
    json!({"groups": [{"items": [record.clone(), record]}, {"items": []}]})
}

/// F03 — with every rule that is proposed accepted (and, for a number, a `clock` rule written
/// by hand at each time), no fault the evaluation plants is reported as unchanged: not at a
/// time, not beside one, not in an object, a list or a list inside a list. The fault that used
/// to be hidden is a number that is a time, moved by one.
///
/// F46 — that fault is not called a change either, with or without a rule: two copies that
/// each recorded the time a moment apart look exactly like it. It stays unsettled, with
/// nothing proposed and the tolerance a person can write spelled out; everything else at and
/// beside the time is a plain change.
#[tokio::test]
async fn f03_no_fault_at_or_beside_a_time_is_hidden_by_what_is_proposed() {
    let tasks = tokio::task::LocalSet::new();
    let mut cases = Vec::new();
    for form in TEXT_FORMS.into_iter().chain(NUMBER_FORMS) {
        for (container, wrap, prefix) in [
            ("object", bare as fn(Value) -> Value, "$"),
            ("list", listed, "$.items[*]"),
            ("nested list", nested, "$.groups[*].items[*]"),
        ] {
            cases.push(tasks.spawn_local(no_fault_is_hidden(form, container, wrap, prefix)));
        }
    }
    // Side by side, each as a task of its own: each waits on its own to look a second time.
    tasks
        .run_until(async {
            for case in cases {
                case.await.unwrap();
            }
        })
        .await;
}

async fn no_fault_is_hidden(form: Form, container: &'static str, wrap: fn(Value) -> Value, prefix: &'static str) {
    {
        {
            let first = compare(&config(""), &read("/thing"), &copies(form, wrap, None)).await;
            // Identical copies a moment apart: never a change, and never equal by default.
            assert_eq!(verdicts(&first), ["inconclusive:rule_needed"], "{form:?} {container}");
            let mut rules = accepted(&first);
            if form.is_number() {
                // Nothing is proposed for a number that is a time…
                assert!(rules.is_empty(), "{form:?} {container}: {:?}", proposals(&first));
                assert!(
                    unsettled(&first).iter().all(|d| d.ends_with("numeric_time")),
                    "{form:?} {container}: {:?}",
                    unsettled(&first)
                );
                let reason = first.scenarios[0].reason.clone().unwrap();
                assert!(
                    reason.contains("No rule is proposed for a number") && !reason.contains("A rule is proposed for each"),
                    "{reason}"
                );
                // …and a clock rule written by hand settles nothing there.
                for member in ["created_at", "updated_at"] {
                    let mut rule = Rule::new(RuleKind::Clock, "GET /thing", &format!("{prefix}.{member}"));
                    rule.seconds = Some(60);
                    rules.push(rule);
                }
            } else {
                assert_eq!(rules.len(), 2, "{form:?} {container}: {:?}", proposals(&first));
            }
            let mut cfg = config("");
            cfg.approved = rules;
            let settled = compare(&cfg, &read("/thing"), &copies(form, wrap, None)).await;
            if form.is_number() {
                assert_eq!(verdicts(&settled), ["inconclusive:rule_needed"], "{form:?} {container}");
                let json = serde_json::to_value(&settled).unwrap();
                for rule in json["rules"].as_array().unwrap() {
                    assert_eq!(rule["applied"], 0, "{form:?} {container}");
                    assert!(
                        rule["unused_because"].as_str().unwrap_or_default().contains("holds a number"),
                        "{form:?} {container}: {rule}"
                    );
                }
                assert!(
                    settled.policy.warnings.iter().any(|w| w.contains("holds a number")),
                    "{:?}",
                    settled.policy.warnings
                );
            } else {
                assert_eq!(verdicts(&settled), ["unchanged"], "{form:?} {container}");
            }
            let cfg = &cfg;
            let faults = ["count", "created_at", "flag", "name", "updated_at"]
                .into_iter()
                .flat_map(|member| ["value_change", "null_field", "type_change", "drop_field"].map(|kind| (member, kind)));
            futures::future::join_all(faults.map(|(member, kind)| async move {
                let api = copies(form, wrap, Some((member, kind)));
                let report = compare(cfg, &read("/thing"), &api).await;
                let outcome = report.scenarios[0].outcome;
                assert_ne!(outcome, Outcome::Unchanged, "{form:?} {container}: {kind} at {member} is hidden");
                // Everything but a number that is a time moved by one is a plain change.
                let moved_time = form.is_number() && kind == "value_change" && member.ends_with("_at");
                if !moved_time {
                    assert_eq!(outcome, Outcome::Changed, "{form:?} {container}: {kind} at {member}");
                }
            }))
            .await;
        }
    }
}

/// F03 — a `clock` rule written by hand on a location that holds a number is told why it
/// decided nothing, whatever identifier it was given. With an identifier other than the one
/// the engine computes it used to get "the operation or the location it names may no longer
/// exist", which is not so.
#[tokio::test]
async fn f03_a_clock_rule_written_by_hand_under_any_identifier_is_told_why_it_settles_no_number() {
    let mut cfg = config("");
    for member in ["created_at", "updated_at"] {
        let mut rule = Rule::new(RuleKind::Clock, "GET /thing", &format!("$.items[*].{member}"));
        rule.id = format!("mine-{member}");
        rule.seconds = Some(60);
        cfg.approved.push(rule);
    }
    let report = compare(&cfg, &read("/thing"), &copies(Form::EpochSeconds, listed, None)).await;
    assert_eq!(verdicts(&report), ["inconclusive:rule_needed"]);
    assert!(report.suggestions.is_empty(), "{:?}", proposals(&report));
    let json = serde_json::to_value(&report).unwrap();
    for rule in json["rules"].as_array().unwrap() {
        assert_eq!(rule["applied"], 0);
        assert!(
            rule["unused_because"].as_str().unwrap_or_default().contains("holds a number"),
            "{rule}"
        );
    }
    let warnings = report.policy.warnings.join(" | ");
    assert!(
        warnings.contains("mine-created_at") && warnings.contains("holds a number"),
        "{warnings}"
    );
    assert!(!warnings.contains("may no longer exist"), "{warnings}");
    // And the difference names the rule a person wrote.
    let message = &report.scenarios[0].steps[0].differences[0].message;
    assert!(message.contains("mine-created_at"), "{message}");
}

/// F03, F24 — a `clock` rule at a location that holds a change is not said to name a location
/// that "may no longer exist": the report says the rule settled nothing because what is there
/// is not two times it settles, and the difference is the change it is.
#[tokio::test]
async fn f24_a_clock_rule_that_meets_a_change_is_told_so_and_not_that_its_location_is_gone() {
    let recorded = OffsetDateTime::now_utc() - time::Duration::days(2);
    for (candidate, said) in [
        (
            Form::Rfc3339Seconds.write(recorded + time::Duration::minutes(5)),
            "no further apart than the rule allows",
        ),
        (Form::DateTime.write(recorded), "no further apart than the rule allows"),
        (json!(recorded.unix_timestamp()), "no further apart than the rule allows"),
    ] {
        let mut rule = Rule::new(RuleKind::Clock, "GET /thing", "$.updated_at");
        rule.id = "by-hand".to_string();
        rule.seconds = Some(60);
        let mut cfg = config("");
        cfg.approved = vec![rule];
        let api = Api::new(DateHeader::Sent, move |asked| {
            let at = if asked.side == Side::Baseline {
                Form::Rfc3339Seconds.write(recorded)
            } else {
                candidate.clone()
            };
            (200, json!({"updated_at": at}))
        });
        let report = compare(&cfg, &read("/thing"), &api).await;
        assert_eq!(verdicts(&report), ["changed"]);
        let warnings = report.policy.warnings.join(" | ");
        assert!(warnings.contains("by-hand") && warnings.contains(said), "{warnings}");
        assert!(!warnings.contains("may no longer exist"), "{warnings}");
    }
}

/// F03 — what an accepted `clock` rule still cannot see, stated and pinned: a time written as
/// text that is wrong by less than the allowance. The evaluation cannot plant it (its value
/// fault appends a character, which is seen); a person accepting the rule is told so.
#[tokio::test]
async fn f03_a_text_time_wrong_by_a_second_is_within_the_allowance_of_an_accepted_rule() {
    for form in [Form::Rfc3339Seconds, Form::EpochSecondsText] {
        let recorded = OffsetDateTime::now_utc() - time::Duration::days(2);
        let serve = move |later: i64| {
            Api::new(DateHeader::Sent, move |asked| {
                let at = if asked.side == Side::Baseline {
                    recorded
                } else {
                    recorded + time::Duration::seconds(later)
                };
                (200, json!({"name": "thing", "expires": form.write(at)}))
            })
        };
        let first = compare(&config(""), &read("/thing"), &serve(1)).await;
        let mut cfg = config("");
        cfg.approved = accepted(&first);
        assert_eq!(cfg.approved.len(), 1, "{form:?}");
        assert!(
            first.suggestions[0].caution.contains("less than the allowance"),
            "{}",
            first.suggestions[0].caution
        );
        assert_eq!(
            verdicts(&compare(&cfg, &read("/thing"), &serve(1)).await),
            ["unchanged"],
            "{form:?}"
        );
        assert_eq!(
            verdicts(&compare(&cfg, &read("/thing"), &serve(60)).await),
            ["unchanged"],
            "{form:?}"
        );
        assert_eq!(verdicts(&compare(&cfg, &read("/thing"), &serve(61)).await), ["changed"], "{form:?}");
    }
}

/// F03, F46 — a number that is a time is settled only by what a person writes: a tolerance
/// at its path, which the difference itself spells out.
#[tokio::test]
async fn f03_a_tolerance_written_by_hand_settles_a_number_that_is_a_time() {
    let first = compare(&config(""), &read("/thing"), &copies(Form::EpochSeconds, listed, None)).await;
    let message = &first.scenarios[0].steps[0].differences[0].message;
    assert!(
        message.contains("comparison.tolerances: [{ path: \"$.items[*].created_at\", absolute: 60 }]"),
        "{message}"
    );
    let cfg = config(
        "comparison:\n  tolerances:\n    - { path: \"$.items[*].created_at\", absolute: 60 }\n    - { path: \"$.items[*].updated_at\", absolute: 60 }\n",
    );
    let report = compare(&cfg, &read("/thing"), &copies(Form::EpochSeconds, listed, None)).await;
    assert_eq!(verdicts(&report), ["unchanged"]);
}

// ───────────────────────────── F20: a time written another way is a change ─────────────────────────────

/// F20 — the same moment (or one a moment later) written another way is a change, by
/// default and under an accepted `clock` rule; nothing is proposed for it.
#[tokio::test]
async fn f20_a_time_written_another_way_is_a_change_by_default_and_under_a_rule() {
    // (baseline, the same spelling a moment later, the same moment spelled differently)
    let cases: Vec<(&str, &str, Vec<&str>)> = vec![
        (
            "2024-03-01T10:00:00.000Z",
            "2024-03-01T10:00:02.000Z",
            vec![
                "2024-03-01T10:00:00.000+00:00",
                "2024-03-01T10:00:00.000-00:00",
                "2024-03-01 10:00:00.000Z",
                "2024-03-01t10:00:00.000z",
                "2024-03-01T12:00:00.000+02:00",
                " 2024-03-01T10:00:00.000Z",
                "2024-03-01T10:00:00.000Z ",
                // Another format altogether.
                "2024-03-01 10:00:00.000",
                "2024-03-01 10:00:00 UTC",
                "20240301T100000Z",
                "Fri, 01 Mar 2024 10:00:00 +0000",
                "1709287200",
            ],
        ),
        (
            "2024-03-01 10:00:00",
            "2024-03-01 10:00:02",
            vec!["2024-03-01T10:00:00", " 2024-03-01 10:00:00", "2024-03-01 10:00:00 +0000"],
        ),
        (
            "2024-03-01 10:00:00 UTC",
            "2024-03-01 10:00:02 UTC",
            vec!["2024-03-01 10:00:00 GMT", "2024-03-01 10:00:00 +0000", "2024-03-01T10:00:00 UTC"],
        ),
        (
            "Fri, 01 Mar 2024 10:00:00 +0000",
            "Fri, 01 Mar 2024 10:00:02 +0000",
            vec![
                "01 Mar 2024 10:00:00 +0000",
                "Fri, 01 Mar 2024 10:00:00 GMT",
                "Fri, 01 Mar 2024 12:00:00 +0200",
            ],
        ),
        ("1709287200", "1709287202", vec!["01709287200", " 1709287200", "1709287200 "]),
    ];
    futures::future::join_all(
        cases
            .into_iter()
            .map(|(baseline, later, respelt)| written_another_way(baseline, later, respelt)),
    )
    .await;
}

async fn written_another_way(baseline: &'static str, later: &'static str, respelt: Vec<&'static str>) {
    {
        let serve = move |candidate: &str| {
            let candidate = candidate.to_string();
            Api::new(DateHeader::Sent, move |asked| {
                let value = if asked.side == Side::Baseline {
                    baseline.to_string()
                } else {
                    candidate.clone()
                };
                (200, json!({"name": "thing", "updated_at": value}))
            })
        };
        // The same spelling a moment apart still proposes a rule, which then settles it.
        let first = compare(&config(""), &read("/thing"), &serve(later)).await;
        assert_eq!(verdicts(&first), ["inconclusive:rule_needed"], "{baseline}");
        assert_eq!(proposals(&first), ["clock GET /thing $.updated_at"], "{baseline}");
        let mut cfg = config("");
        cfg.approved = accepted(&first);
        assert_eq!(
            verdicts(&compare(&cfg, &read("/thing"), &serve(later)).await),
            ["unchanged"],
            "{baseline}"
        );
        let (cfg, serve) = (&cfg, &serve);
        futures::future::join_all(respelt.into_iter().map(|other| async move {
            let default = compare(&config(""), &read("/thing"), &serve(other)).await;
            assert_eq!(verdicts(&default), ["changed"], "{baseline:?} → {other:?} by default");
            assert!(
                default.suggestions.is_empty(),
                "{baseline:?} → {other:?}: {:?}",
                proposals(&default)
            );
            let ruled = compare(cfg, &read("/thing"), &serve(other)).await;
            assert_eq!(verdicts(&ruled), ["changed"], "{baseline:?} → {other:?} under the rule");
            // `normalize: [clock]` is held to the same.
            let normalised = compare(
                &config("comparison: { normalize: [address, clock] }\n"),
                &read("/thing"),
                &serve(other),
            )
            .await;
            assert_eq!(
                verdicts(&normalised),
                ["changed"],
                "{baseline:?} → {other:?} under normalize: [clock]"
            );
        }))
        .await;
    }
}

/// F20 — for a clock that is read on every request, written one way by the baseline and
/// another by the candidate: never unchanged and never a clock proposal by default (the
/// baseline is seen to vary, so it is not called a change either), and a change under a rule.
#[tokio::test]
async fn f20_a_live_clock_written_another_way_is_never_settled() {
    let serve = || {
        Api::new(DateHeader::Sent, |asked| {
            let stamp = Form::Rfc3339Millis.stamp(asked, false);
            let text = stamp.as_str().unwrap();
            let written = if asked.side == Side::Baseline {
                text.to_string()
            } else {
                text.replace('Z', "+00:00")
            };
            (200, json!({"status": "ok", "server_time": written}))
        })
    };
    let default = compare(&config(""), &read("/status"), &serve()).await;
    assert_eq!(verdicts(&default), ["inconclusive:nondeterministic"]);
    assert!(default.suggestions.is_empty(), "{:?}", proposals(&default));
    let mut rule = Rule::new(RuleKind::Clock, "GET /status", "$.server_time");
    rule.seconds = Some(60);
    let mut cfg = config("");
    cfg.approved = vec![rule];
    assert_eq!(verdicts(&compare(&cfg, &read("/status"), &serve()).await), ["changed"]);
}

/// F20 — what must not become a change: two identical builds whose serialiser drops trailing
/// zeros write fractions of different lengths from one answer to the next. Twenty runs, by
/// default and with the rule: one outcome each, never a change.
#[tokio::test]
async fn f20_a_serialiser_that_drops_trailing_zeros_is_not_a_change() {
    // Milliseconds each side happens to stamp, run by run: every pairing of fraction lengths.
    let stamps = [
        (120, 123),
        (0, 5),
        (500, 500),
        (100, 0),
        (7, 70),
        (999, 990),
        (10, 100),
        (1, 0),
        (0, 0),
        (250, 251),
    ];
    let trimmed = |at: OffsetDateTime, millis: u16| {
        let whole = Form::Rfc3339Seconds.write(at);
        let fraction = format!("{millis:03}").trim_end_matches('0').to_string();
        match fraction.as_str() {
            "" => whole,
            digits => json!(whole.as_str().unwrap().replace('Z', &format!(".{digits}Z"))),
        }
    };
    let mut rules: Vec<Rule> = Vec::new();
    for with_rule in [false, true] {
        let mut seen = std::collections::BTreeSet::new();
        for run in 0..20 {
            let (b, c) = stamps[run % stamps.len()];
            let api = Api::new(DateHeader::Sent, move |asked| {
                let millis = if asked.side == Side::Baseline { b } else { c };
                (201, json!({"id": 7, "created_at": trimmed(asked.now, millis)}))
            });
            let mut cfg = config("");
            if with_rule {
                cfg.approved = rules.clone();
            }
            let report = compare(&cfg, &scenarios_for(Shape::Write), &api).await;
            if !with_rule && rules.is_empty() {
                rules = accepted(&report);
            }
            seen.insert(verdicts(&report).join(","));
        }
        let expected = if with_rule { "unchanged" } else { "inconclusive:rule_needed" };
        assert_eq!(seen.into_iter().collect::<Vec<_>>(), [expected], "with the rule: {with_rule}");
    }
    assert_eq!(rules.len(), 1);
}

/// F20 — what still settles: both sides in a zone that is not UTC, and RFC 2822 dates either
/// side of midnight and of the end of a month (the day and the names differ; the spelling
/// does not).
#[tokio::test]
async fn f20_the_same_spelling_still_settles_across_a_zone_a_midnight_and_a_month_end() {
    for (baseline, candidate) in [
        ("2024-03-01T12:00:00+02:00", "2024-03-01T12:00:03+02:00"),
        ("Sat, 30 Nov 2024 23:59:59 +0000", "Sun, 01 Dec 2024 00:00:01 +0000"),
        ("Mon, 09 Sep 2024 23:59:58 +0000", "Tue, 10 Sep 2024 00:00:01 +0000"),
        ("2024-12-31 23:59:59", "2025-01-01 00:00:01"),
    ] {
        let serve = || {
            Api::new(DateHeader::Sent, move |asked| {
                (
                    200,
                    json!({"updated_at": if asked.side == Side::Baseline { baseline } else { candidate }}),
                )
            })
        };
        let first = compare(&config(""), &read("/thing"), &serve()).await;
        assert_eq!(verdicts(&first), ["inconclusive:rule_needed"], "{baseline}");
        let mut cfg = config("");
        cfg.approved = accepted(&first);
        assert_eq!(cfg.approved.len(), 1, "{baseline}");
        assert_eq!(
            verdicts(&compare(&cfg, &read("/thing"), &serve()).await),
            ["unchanged"],
            "{baseline}"
        );
    }
}

// ───────────────────────────── F23: evidence states what was observed ─────────────────────────────

fn evidence(report: &Report) -> String {
    assert_eq!(report.suggestions.len(), 1, "{:?}", proposals(report));
    report.suggestions[0].rule.evidence.clone()
}

/// F23 — a scenario that writes is not asked twice, and the evidence says so. It used to say
/// "the baseline gives the same value every time it is asked".
#[tokio::test]
async fn f23_a_write_that_was_sent_once_is_not_said_to_have_been_asked_again() {
    let api = notes(Form::Rfc3339Millis, "created_at", true, DateHeader::Sent);
    let report = compare(&config(""), &scenarios_for(Shape::Write), &api).await;
    assert_eq!(api.times_asked(Side::Baseline, "POST /notes"), 1);
    let text = evidence(&report);
    assert!(
        text.contains("was not asked again") && text.contains("the scenario writes"),
        "{text}"
    );
    assert!(!text.contains("gave the same value") && !text.contains("every time"), "{text}");
    // What was observed: where each value lies on the clock of the server that gave it. (The
    // first version of this fix went on to say "it was taken from a clock during the run",
    // which one answer does not show: see `f23_a_time_within_the_run_is_not_said_to_have_been_taken_from_a_clock`.)
    assert!(
        text.contains("each value lies between the start of this run and its own answer"),
        "{text}"
    );
}

/// F23 — the same write with `execution.replay_mutating`: it was sent again, and the value
/// was another one.
#[tokio::test]
async fn f23_a_write_that_was_replayed_says_what_the_replay_showed() {
    let api = notes(Form::Rfc3339Millis, "created_at", true, DateHeader::Sent);
    let report = compare(
        &config("").tap(|c| c.execution.replay_mutating = true),
        &scenarios_for(Shape::Write),
        &api,
    )
    .await;
    assert!(api.times_asked(Side::Baseline, "POST /notes") >= 2);
    let text = evidence(&report);
    assert!(text.contains("the baseline gave another value"), "{text}");
    assert!(!text.contains("was not asked again"), "{text}");
}

/// F23 — with the check switched off, or when the second request could not be made, the
/// baseline was asked once, and the evidence says that and why.
#[tokio::test]
async fn f23_a_read_that_was_not_asked_again_says_why() {
    let stored = || {
        let recorded = OffsetDateTime::now_utc() - time::Duration::days(2);
        Api::new(DateHeader::Sent, move |asked| {
            let at = if asked.side == Side::Baseline {
                recorded
            } else {
                recorded + time::Duration::seconds(3)
            };
            (200, json!({"updated_at": Form::Rfc3339Seconds.write(at)}))
        })
    };
    let api = stored();
    let off = compare(
        &config("").tap(|c| c.execution.nondeterminism_check = parity_engine::config::NondeterminismCheck::Off),
        &read("/thing"),
        &api,
    )
    .await;
    assert_eq!(api.times_asked(Side::Baseline, "GET /thing"), 1);
    let text = evidence(&off);
    assert!(
        text.contains("was not asked again") && text.contains("`execution.nondeterminism_check` is off"),
        "{text}"
    );
    assert!(!text.contains("gave the same value"), "{text}");
    assert!(
        text.contains("at least one value lies outside this run on the clock of the server that gave it"),
        "{text}"
    );

    // The baseline answers once and then refuses.
    let failing = Arc::new(Failing { inner: stored() });
    let failed = run(
        &config(""),
        &read("/thing"),
        &failing,
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap();
    let text = evidence(&failed);
    assert!(
        text.contains("was not asked again") && text.contains("could not be made again"),
        "{text}"
    );
    assert!(!text.contains("gave the same value"), "{text}");
}

/// Lets each environment's first answer to a request through, and fails the baseline's later ones.
struct Failing {
    inner: Arc<Api>,
}

impl Transport for Failing {
    async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        let key = format!("{} /{}", request.method, request.url.rsplit('/').next().unwrap_or_default());
        if side == Side::Baseline && self.inner.times_asked(side, &key) >= 1 {
            return Err(TransportError::new(
                parity_engine::report::TransportErrorKind::Connect,
                "connection refused",
            ));
        }
        self.inner.send(side, request).await
    }
}

/// F23 — a read of the time of the request, to the millisecond and to the second with the
/// candidate's clock ahead: asked again, the baseline gave another value, and that is what the
/// evidence says. To the second it used to say "not the time of the request", because the
/// second request came three milliseconds after the first.
#[tokio::test]
async fn f23_a_clock_that_counts_in_seconds_is_not_called_a_stored_time() {
    for form in [Form::Rfc3339Millis, Form::Rfc3339Seconds, Form::DateTime] {
        let api = notes(form, "server_time", true, DateHeader::Sent);
        let report = compare(&config(""), &read("/status"), &api).await;
        let text = evidence(&report);
        assert!(text.contains("the baseline gave another value"), "{form:?}: {text}");
        assert!(
            !text.contains("gave the same value") && !text.contains("not the time of the request"),
            "{form:?}: {text}"
        );
        assert!(api.times_asked(Side::Baseline, "GET /status") >= 2, "{form:?}");
    }
}

/// F23 — a stored time, asked for again: the same value, at once and more than a second
/// later, and no more is concluded than that.
#[tokio::test]
async fn f23_a_stored_time_that_was_asked_again_says_it_stayed_the_same() {
    let recorded = OffsetDateTime::now_utc() - time::Duration::days(2);
    let api = Api::new(DateHeader::Sent, move |asked| {
        let at = if asked.side == Side::Baseline {
            recorded
        } else {
            recorded + time::Duration::seconds(20)
        };
        (200, json!({"updated_at": Form::Rfc3339Seconds.write(at)}))
    });
    let started = Instant::now();
    let report = compare(&config(""), &read("/thing"), &api).await;
    let text = evidence(&report);
    assert!(
        text.contains("at once and more than a second later, the baseline gave the same value"),
        "{text}"
    );
    assert!(text.contains("unless it changes less often than that"), "{text}");
    assert!(
        api.times_asked(Side::Baseline, "GET /thing") >= 3,
        "asked {} times",
        api.times_asked(Side::Baseline, "GET /thing")
    );
    assert!(
        started.elapsed() >= Duration::from_millis(1100),
        "the second look was not a second later"
    );
}

/// F23 — one rule covers two scenarios, one whose value varies and one whose value is stored.
/// The evidence is written from both, so it is the same whichever comes first and contradicts
/// neither.
#[tokio::test]
async fn f23_evidence_covers_every_difference_under_the_rule_in_any_order() {
    let serve = || {
        let recorded = OffsetDateTime::now_utc() - time::Duration::days(2);
        Api::new(DateHeader::Sent, move |asked| {
            let later = if asked.side == Side::Baseline { 0 } else { 2 };
            let stamp = if asked.path.contains("fresh") {
                Form::Rfc3339Millis.stamp(asked, true)
            } else {
                Form::Rfc3339Millis.write(recorded + time::Duration::seconds(later))
            };
            (200, json!({"updated_at": stamp}))
        })
    };
    let two = |first: &str, second: &str| {
        workflows(&format!(
            "workflows:\n  - name: {first}\n    steps:\n      - name: GET /thing\n        request: {{ path: /thing, query: {{ {first}: 1 }} }}\n  - name: {second}\n    steps:\n      - name: GET /thing\n        request: {{ path: /thing, query: {{ {second}: 1 }} }}\n"
        ))
    };
    let one_way = compare(&config(""), &two("fresh", "stored"), &serve()).await;
    let other_way = compare(&config(""), &two("stored", "fresh"), &serve()).await;
    let text = evidence(&one_way);
    assert_eq!(text, evidence(&other_way));
    assert!(text.starts_with("2 pairs of times written the same way"), "{text}");
    assert!(
        text.contains("For 1 of 2 pairs, each value lies between the start of this run and its own answer"),
        "{text}"
    );
    assert!(
        text.contains("For 1 of 2 pairs, at least one value lies outside this run"),
        "{text}"
    );
    assert!(text.contains("the baseline gave another value for 1 of 2 pairs"), "{text}");
    assert!(text.contains("the baseline gave the same value for 1 of 2 pairs"), "{text}");
}

// ───────────────────────────── F24: the rule says what it requires ─────────────────────────────

/// F24 — a proposed `clock` rule names the format its two values are written in, requires
/// that format, and says so in the same words wherever it is shown. It used to say "a valid
/// RFC 3339 timestamp" for every format.
#[tokio::test]
async fn f24_a_clock_rule_names_and_requires_the_format_it_was_proposed_for() {
    let named = [
        (Form::Rfc3339Millis, "rfc3339", "an RFC 3339 timestamp"),
        (Form::Rfc3339Seconds, "rfc3339", "an RFC 3339 timestamp"),
        (Form::DateTime, "date_time", "a date and time without a zone"),
        (Form::Rfc2822, "rfc2822", "an RFC 2822 date"),
        (
            Form::EpochSecondsText,
            "epoch_seconds",
            "seconds since 1970 written as digits in a string",
        ),
        (
            Form::EpochMillisText,
            "epoch_millis",
            "milliseconds since 1970 written as digits in a string",
        ),
    ];
    // Side by side: each waits on its own to look a second time.
    futures::future::join_all(named.into_iter().map(|(form, name, words)| async move {
        let first = compare(&config(""), &read("/thing"), &copies(form, bare, None)).await;
        let proposal = &first.suggestions[0];
        assert_eq!(proposal.rule.format.as_deref(), Some(name), "{form:?}");
        assert_eq!(proposal.rule.seconds, Some(60), "{form:?}");
        assert!(proposal.semantics.contains(words), "{form:?}: {}", proposal.semantics);
        assert!(
            proposal.semantics.contains("no more than 60 seconds apart"),
            "{}",
            proposal.semantics
        );
        assert!(
            proposal.semantics.contains("Anything else is still a difference"),
            "{}",
            proposal.semantics
        );
        assert!(proposal.disregards.contains(words), "{form:?}: {}", proposal.disregards);
        if name != "rfc3339" {
            assert!(!proposal.semantics.contains("RFC 3339"), "{form:?}: {}", proposal.semantics);
        }
        // The sentence is the rule's own: the same from the rule as stored.
        assert_eq!(proposal.semantics, RuleKind::Clock.semantics(&proposal.rule), "{form:?}");
        // The rule requires that format: two times in another one, a moment apart, are not
        // settled by it.
        let mut cfg = config("");
        cfg.approved = accepted(&first);
        for other in TEXT_FORMS
            .into_iter()
            .filter(|other| named.iter().find(|n| n.0 == *other).unwrap().1 != name)
        {
            let report = compare(&cfg, &read("/thing"), &copies(other, bare, None)).await;
            assert_ne!(
                report.scenarios[0].outcome,
                Outcome::Unchanged,
                "a rule for {form:?} settled {other:?}"
            );
            assert!(
                report
                    .policy
                    .warnings
                    .iter()
                    .any(|w| w.contains("decided nothing") && w.contains(words)),
                "{form:?} against {other:?}: {:?}",
                report.policy.warnings
            );
        }
    }))
    .await;
}

/// F24 — a rule written by hand without a format settles two times of any one format, and
/// says exactly that; a format the engine does not know is refused.
#[test]
fn f24_a_rule_without_a_format_says_what_it_requires_and_an_unknown_format_is_refused() {
    let mut rule = Rule::new(RuleKind::Clock, "GET /thing", "$.updated_at");
    rule.seconds = Some(30);
    let sentence = RuleKind::Clock.semantics(&rule);
    assert!(
        sentence.contains("in a format the engine reads, the same one on both sides"),
        "{sentence}"
    );
    assert!(
        sentence.contains("no more than 30 seconds apart") && !sentence.contains("RFC 3339"),
        "{sentence}"
    );
    assert!(rule.check().is_ok());
    rule.format = Some("rfc3339".into());
    assert!(rule.check().is_ok());
    rule.format = Some("sundial".into());
    assert!(rule.check().unwrap_err().contains("not a time format"));
}

// ───────────────────────────── F45, F82: what is read as a time ─────────────────────────────

/// F45 — a member is named as a time by its last word, not by how its name ends. `candidate`,
/// `update`, `validate`, `mandate`, `uptime` and `lifetime` used to be read as clocks.
#[test]
fn f45_a_name_that_only_ends_like_a_time_is_not_one() {
    use parity_engine::diff::moment;
    let number = json!(1795951736);
    for name in [
        "candidate",
        "update",
        "validate",
        "mandate",
        "uptime",
        "lifetime",
        "last_update",
        "format",
        "flat",
        "total",
        "id",
        "retries",
    ] {
        assert!(moment(&number, Some(name)).is_none(), "`{name}` was read as a time");
    }
    for name in [
        "created_at",
        "createdAt",
        "lastSeenAt",
        "expires",
        "expiry",
        "updated",
        "modified",
        "date",
        "due_date",
        "dueDate",
        "timestamp",
        "row_created_timestamp",
        "ts",
        "time",
        "server_time",
        "updateTime",
        "since",
        "valid-until",
        "datetime",
    ] {
        assert!(moment(&number, Some(name)).is_some(), "`{name}` was not read as a time");
    }
    // A number under no name, or out of the range of dates, is a number.
    assert!(moment(&number, None).is_none());
    assert!(moment(&json!(17), Some("created_at")).is_none());
}

/// F82 — the forms a time is read in. Fractions of a second, microseconds and nanoseconds
/// since 1970, a date and time followed by a zone, and ISO 8601 without separators used to be
/// compared as plain values, so two copies a moment apart were a change with nothing proposed.
#[tokio::test]
async fn f82_more_forms_of_a_time_are_read_and_what_is_not_read_is_compared_as_written() {
    use parity_engine::diff::{moment, TimeFormat};
    let reads = [
        (json!(1795951736.123), TimeFormat::EpochSeconds),
        (json!(1795951736123456_i64), TimeFormat::EpochMicros),
        (json!(1795951736123456789_i64), TimeFormat::EpochNanos),
        (json!("2026-01-28 23:22:26 UTC"), TimeFormat::ZonedDateTime),
        (json!("2026-01-28 23:22:26 +0000"), TimeFormat::ZonedDateTime),
        (json!("20260128T232226Z"), TimeFormat::Basic),
        (json!("2026-01-28T23:22:26.5+01:00"), TimeFormat::Rfc3339),
    ];
    for (value, format) in &reads {
        assert_eq!(moment(value, Some("updated_at")).map(|m| m.1), Some(*format), "{value}");
    }
    // The same moment, however it is written.
    let instants: Vec<i64> = [
        json!("2026-01-28 23:22:26 UTC"),
        json!("2026-01-28 23:22:26 +0000"),
        json!("20260128T232226Z"),
        json!("2026-01-29 00:22:26 +0100"),
        json!("2026-01-28T23:22:26Z"),
    ]
    .iter()
    .map(|value| moment(value, None).unwrap().0.unix_timestamp())
    .collect();
    assert!(instants.windows(2).all(|pair| pair[0] == pair[1]), "{instants:?}");
    // A moment apart between two copies: unsettled, not a change; a number gets no proposal.
    for (b, c, proposed) in [
        (json!(1795951736.123), json!(1795951739.456), 0),
        (json!(1795951736123456_i64), json!(1795951739123456_i64), 0),
        (json!("2026-01-28 23:22:26 UTC"), json!("2026-01-28 23:22:29 UTC"), 1),
        (json!("20260128T232226Z"), json!("20260128T232229Z"), 1),
    ] {
        let (b2, c2) = (b.clone(), c.clone());
        let api = Api::new(DateHeader::Sent, move |asked| {
            (
                200,
                json!({"updated_at": if asked.side == Side::Baseline { b2.clone() } else { c2.clone() }}),
            )
        });
        let report = compare(&config(""), &read("/thing"), &api).await;
        assert_eq!(verdicts(&report), ["inconclusive:rule_needed"], "{b} / {c}");
        assert_eq!(report.suggestions.len(), proposed, "{b} / {c}");
    }
    // What is still not read is compared as it is written: a difference is a change.
    for not_read in ["28/01/2026 23:22:26", "Jan 28, 2026 11:22 PM", "2026-01-28 23:22", "2026-W05-3"] {
        assert!(moment(&json!(not_read), Some("updated_at")).is_none(), "{not_read}");
    }
}

// ───────────────────────────── F48: the allowance is bounded ─────────────────────────────

/// F48 — a `clock` rule whose allowance is beyond what two clocks explain is refused by the
/// loader. With `seconds: 18446744073709551615` it used to load and hide a time moved by days,
/// which is what the switched-off `recorded_time` kind does.
#[test]
fn f48_the_loader_refuses_a_clock_rule_that_allows_for_more_than_two_clocks() {
    let dir = std::env::temp_dir().join(format!("parity-time-loader-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let load = |seconds: &str, extra: &str| {
        std::fs::write(dir.join("parity.yaml"), format!("version: 1\n{extra}")).unwrap();
        std::fs::write(
            dir.join("parity.rules.yaml"),
            format!("version: 1\nrules:\n  - {{ id: r-1, kind: clock, operation: GET /x, path: \"$.paid_at\"{seconds} }}\n"),
        )
        .unwrap();
        Config::load(&dir.join("parity.yaml"))
    };
    for refused in ["301", "3600", "259200", "18446744073709551615"] {
        let error = load(&format!(", seconds: {refused}"), "").unwrap_err();
        assert!(error.message.contains("at most 300 seconds"), "{refused}: {}", error.message);
    }
    for allowed in ["", ", seconds: 0", ", seconds: 60", ", seconds: 300"] {
        assert!(load(allowed, "").is_ok(), "{allowed}");
    }
    // The same bound holds for `normalize: [clock]`.
    let error = load("", "comparison: { normalize: [clock], clock_skew_s: 259200 }\n").unwrap_err();
    assert!(error.message.contains("clock_skew_s must be at most 300"), "{}", error.message);
    assert!(load("", "comparison: { normalize: [clock], clock_skew_s: 300 }\n").is_ok());
}

// ───────────────────────────── F52: a reordered list with times in it ─────────────────────────────

/// F52 — the same elements in another order, each with its environment's own time a moment
/// apart: the order and the times are each reported as what they are, and a rule is proposed
/// for each. It used to be six plain changes with nothing proposed, because each rule was
/// recognised only once the other was in force.
#[tokio::test]
async fn f52_a_reordered_list_with_times_a_moment_apart_proposes_both_rules() {
    let serve = || {
        Api::new(DateHeader::Sent, |asked| {
            let at = |seconds: i64| {
                let later = if asked.side == Side::Baseline { 0 } else { 3 };
                Form::Rfc3339Seconds.write(OffsetDateTime::UNIX_EPOCH + time::Duration::seconds(1_769_641_200 + seconds + later))
            };
            let (a, b, c) = (
                json!({"n": "a", "at": at(0)}),
                json!({"n": "b", "at": at(600)}),
                json!({"n": "c", "at": at(1200)}),
            );
            (
                200,
                if asked.side == Side::Baseline {
                    json!({"items": [a, b, c]})
                } else {
                    json!({"items": [c, a, b]})
                },
            )
        })
    };
    let first = compare(&config(""), &read("/thing"), &serve()).await;
    assert_eq!(verdicts(&first), ["changed"]);
    assert_eq!(
        proposals(&first),
        ["unordered GET /thing $.items", "clock GET /thing $.items[*].at"]
    );
    let kinds: Vec<String> = unsettled(&first);
    assert_eq!(
        kinds,
        ["$.items -", "$.items[0].at clock", "$.items[1].at clock", "$.items[2].at clock"]
    );
    let rule = |kind: &str| {
        first
            .suggestions
            .iter()
            .find(|s| s.rule.kind.as_str() == kind)
            .unwrap()
            .rule
            .clone()
    };
    // Either rule alone leaves the other thing, with its proposal.
    let mut cfg = config("");
    cfg.approved = vec![rule("unordered")];
    let unordered = compare(&cfg, &read("/thing"), &serve()).await;
    assert_eq!(verdicts(&unordered), ["inconclusive:rule_needed"]);
    assert_eq!(proposals(&unordered), ["clock GET /thing $.items[*].at"]);
    cfg.approved = vec![rule("clock")];
    let clock = compare(&cfg, &read("/thing"), &serve()).await;
    assert_eq!(verdicts(&clock), ["changed"]);
    assert_eq!(proposals(&clock), ["unordered GET /thing $.items"]);
    cfg.approved = vec![rule("unordered"), rule("clock")];
    assert_eq!(verdicts(&compare(&cfg, &read("/thing"), &serve()).await), ["unchanged"]);
    // And a changed element is still a change, with both rules in force.
    let api = Api::new(DateHeader::Sent, |asked| {
        let item = |n: &str, name: &str| json!({"n": n, "name": name, "at": "2026-01-28T23:00:00Z"});
        (
            200,
            if asked.side == Side::Baseline {
                json!({"items": [item("a", "x"), item("b", "y")]})
            } else {
                json!({"items": [item("b", "y"), item("a", "z")]})
            },
        )
    });
    assert_eq!(verdicts(&compare(&cfg, &read("/thing"), &api).await), ["changed"]);
}

// ───────────────────────────── F69, F70: no clock but the answer's own ─────────────────────────────

/// F69 — two times further apart than two clocks explain are a change, and the difference
/// says how far apart they are and which allowance that exceeds.
#[tokio::test]
async fn f69_a_gap_beyond_the_allowance_is_named_with_the_allowance_it_exceeds() {
    let recorded = OffsetDateTime::now_utc() - time::Duration::days(2);
    let serve = || {
        Api::new(DateHeader::Sent, move |asked| {
            let at = if asked.side == Side::Baseline {
                recorded
            } else {
                recorded + time::Duration::seconds(65)
            };
            (200, json!({"refreshed_at": Form::Rfc3339Seconds.write(at)}))
        })
    };
    let default = compare(&config(""), &read("/thing"), &serve()).await;
    assert_eq!(verdicts(&default), ["changed"]);
    let message = &default.scenarios[0].steps[0].differences[0].message;
    assert!(message.contains("65 s apart, more than the 60 s that two clocks"), "{message}");
    let mut rule = Rule::new(RuleKind::Clock, "GET /thing", "$.refreshed_at");
    rule.seconds = Some(60);
    let mut cfg = config("");
    cfg.approved = vec![rule.clone()];
    let ruled = compare(&cfg, &read("/thing"), &serve()).await;
    assert_eq!(verdicts(&ruled), ["changed"]);
    let message = &ruled.scenarios[0].steps[0].differences[0].message;
    assert!(
        message.contains(&format!(
            "65 s apart, more than the 60 s that the approved `clock` rule {} allows",
            rule.id
        )),
        "{message}"
    );
}

/// F70 — the same two answers are given the same outcome whenever they are compared. Two
/// times further apart than two clocks explain, on a resource each environment holds its own
/// copy of, used to be a change while one of them was still to come and unsettled once both
/// were past: the comparison asked what time it was. (The first version of this fix asked the
/// answer's `Date` header instead of the engine's clock, which still made the outcome depend
/// on the hour.) Now it does not ask: with the servers' clocks before and after the
/// candidate's time the outcome is the same, unsettled, and says it cannot tell a record of
/// each copy's history from a time the application works out.
#[tokio::test]
async fn f70_the_outcome_does_not_depend_on_whether_a_time_has_passed() {
    let base = OffsetDateTime::now_utc();
    let job = move |side: Side| {
        let (id, next) = if side == Side::Baseline {
            ("job_b7f3a91c20de44", base - time::Duration::minutes(10))
        } else {
            ("job_c05d7712ab9e01", base + time::Duration::minutes(30))
        };
        json!({"id": id, "name": "nightly-export", "next_run_at": Form::Rfc3339Seconds.write(next)})
    };
    // The list, and the job under its own address in the environment that has it under that
    // identifier: what a pair made by the key can be checked against.
    let served = move |asked: &Asked, job: Value| -> (u16, Value) {
        if asked.path == "/jobs" {
            (200, json!([job]))
        } else if asked.path.strip_prefix("/jobs/") == job["id"].as_str() {
            (200, job)
        } else {
            (404, json!({"error": "not found"}))
        }
    };
    let keyed = "identity:\n  resources:\n    - { name: jobs, request: GET /jobs, key: [name] }\n";
    // The list, and one job under the identifier the baseline has for it: how the run comes
    // to know the address a single job is served at. What is asserted is about the list.
    let mut scenarios = read("/jobs");
    scenarios.extend(read("/jobs/job_b7f3a91c20de44"));
    let of_the_list = |report: &Report| {
        let mut list = report.clone();
        list.scenarios.truncate(1);
        list
    };
    let cfg = Config::parse(
        &format!("version: 1\nenvironments:\n  baseline: {{ url: \"http://127.0.0.1:1\" }}\n  candidate: {{ url: \"http://127.0.0.1:2\" }}\nexecution: {{ preflight: false }}\n{keyed}"),
        Path::new("parity.yaml"),
        PathBuf::from("."),
        &|_| None,
    )
    .unwrap();
    let mut seen = Vec::new();
    // The servers' clocks: now (the candidate's time is half an hour ahead), and an hour on.
    for clock in [DateHeader::Sent, DateHeader::ServerOff(3600)] {
        let api = Api::new(clock, move |asked| served(asked, job(asked.side)));
        let report = of_the_list(&compare(&cfg, &scenarios, &api).await);
        let message = report.scenarios[0].steps[0].differences[0].message.clone();
        seen.push((verdicts(&report), unsettled(&report), proposals(&report), message));
    }
    assert_eq!(seen[0], seen[1]);
    assert_eq!(seen[0].0, ["inconclusive:rule_needed"]);
    assert_eq!(seen[0].1, ["$[0].next_run_at recorded_time"]);
    assert!(seen[0].3.contains("an expiry, a schedule"), "{}", seen[0].3);
    // Nothing is made equal by it, and a fault at the time is still seen as one.
    for fault in [json!(null), json!(17), json!("2026-11-28T23:22:26Zx")] {
        let api = Api::new(DateHeader::Sent, move |asked| {
            let mut answer = job(asked.side);
            if asked.side == Side::Candidate {
                answer["next_run_at"] = fault.clone();
            }
            served(asked, answer)
        });
        assert_eq!(verdicts(&of_the_list(&compare(&cfg, &scenarios, &api).await)), ["changed"]);
    }
}

// ───────────────────────────── F83: numbers a float does not hold ─────────────────────────────

/// F83 — two numbers written with more digits than a 64-bit float holds are compared as they
/// are written. They used to be read into the same float and found equal.
#[tokio::test]
async fn f83_numbers_beyond_a_float_are_compared_as_written() {
    // (baseline, candidate, equal)
    let cases = [
        ("12345678901234567890123", "12345678901234567890124", false),
        ("1000000000000000.12", "1000000000000000.13", false),
        ("-98765432109876543210.5", "-98765432109876543210.6", false),
        ("1.2345678901234567890123e22", "12345678901234567890124", false),
        // The same number, written another way.
        ("12345678901234567890123", "12345678901234567890123", true),
        ("1.2345678901234567890123e22", "12345678901234567890123", true),
        ("1000000000000000.120", "1000000000000000.12", true),
        ("123456789012345678901230E-1", "12345678901234567890123", true),
        // Within what a float holds, the float decides, as before.
        ("0.1", "0.10000000000000001", true),
        ("1.0", "1", true),
        ("1e2", "100", true),
        ("18446744073709551615", "18446744073709551614", false),
        ("9007199254740993", "9007199254740992", false),
    ];
    for (baseline, candidate, equal) in cases {
        let api = Api::new(DateHeader::Sent, |_| (200, json!({})));
        api.serve_raw(
            Side::Baseline,
            "GET /ledger",
            &format!("{{\"name\": \"x\", \"amounts\": [{baseline}, 2], \"sequence\": {baseline}}}"),
        );
        api.serve_raw(
            Side::Candidate,
            "GET /ledger",
            &format!("{{\"name\": \"x\", \"amounts\": [{candidate}, 2], \"sequence\": {candidate}}}"),
        );
        let report = compare(&config(""), &read("/ledger"), &api).await;
        assert_eq!(
            verdicts(&report),
            [if equal { "unchanged" } else { "changed" }],
            "{baseline} / {candidate}"
        );
        if !equal && baseline.len() > 20 {
            let differences = &report.scenarios[0].steps[0].differences;
            assert_eq!(differences.len(), 2, "{baseline} / {candidate}: {differences:?}");
            assert!(differences[0].message.contains("digit for digit"), "{}", differences[0].message);
        }
    }
}

// ───────────────────────────── what the check of this fix found ─────────────────────────────
//
// The first version of the F02 fix called every time that lies within the run on its server's
// clock a reading of that clock, and the span of a run reaches a few seconds before the run
// began (a `Date` header says no more than the second). So a value recorded just before the
// run, by the run that came before it for instance, was unsettled where the same value a few
// seconds older was a match. The tests below pin what replaced it: where the request can be
// asked again, asking again decides.

/// F02 — a time recorded in the seconds before the run began, the same on both sides, is a
/// match with nothing proposed, however shortly before: asked again once the clocks have
/// moved on, both environments give it again, so it is a value they hold and not the time of
/// the request. It used to be `inconclusive:rule_needed` when recorded up to two or three
/// seconds before the run and a match from then on.
#[tokio::test]
async fn f02_a_time_recorded_just_before_the_run_is_a_stored_value_however_shortly_before() {
    let mut cases = Vec::new();
    for form in TEXT_FORMS.into_iter().chain(NUMBER_FORMS) {
        for before in [0, 300, 700, 1200, 1800, 2500, 3500, 6000] {
            for apart in [false, true] {
                cases.push(recorded_shortly_before(form, "updated_at", before, apart));
            }
        }
    }
    futures::future::join_all(cases).await;
}

/// What a read of a record made `before` milliseconds before the run reports.
async fn recorded_shortly_before(form: Form, member: &'static str, before: i64, apart: bool) {
    let recorded = OffsetDateTime::now_utc() - time::Duration::milliseconds(before);
    let api = Api::new(DateHeader::Sent, move |asked| {
        let behind = apart && asked.side == Side::Baseline;
        let at = if behind { recorded - time::Duration::seconds(2) } else { recorded };
        (200, json!({"id": 1, member: form.write(at), "name": "thing"}))
    });
    let report = compare(&config(""), &read("/thing"), &api).await;
    let shown = serde_json::to_string(&report.scenarios[0].steps[0].differences).unwrap();
    if apart {
        // Two seconds apart: two recorded times a moment apart, as at any other age.
        assert_eq!(
            verdicts(&report),
            ["inconclusive:rule_needed"],
            "{form:?} {before} ms before: {shown}"
        );
        assert_eq!(
            report.suggestions.len(),
            usize::from(!form.is_number()),
            "{form:?} {before} ms before"
        );
        // And nothing says it was taken from a clock during the run.
        assert!(!shown.contains("lies within this run"), "{form:?} {before} ms before: {shown}");
        for suggestion in &report.suggestions {
            let text = &suggestion.rule.evidence;
            assert!(!text.contains("taken from a clock during the run"), "{text}");
            assert!(!text.contains("A time taken from that clock while answering"), "{text}");
        }
    } else {
        assert_eq!(
            verdicts(&report),
            ["unchanged"],
            "{form:?} recorded {before} ms before the run: {shown}"
        );
        assert!(
            report.suggestions.is_empty(),
            "{form:?} {before} ms before: {:?}",
            proposals(&report)
        );
    }
}

/// F02 — the same for a number under a name the engine does not read as a time: recorded
/// just before the run and the same on both sides it is a match, and one apart it is the
/// change it is at any other age. Only a value that moves when asked again is a clock.
///
/// The two cases here are two different states of the environments, given by the test, in a
/// run that changes nothing: what each environment holds was there before the run. Where the
/// run itself makes the environments record the value (a reset that stamps, a write), whether
/// the two agree is a matter of a tick and the outcome does not follow it:
/// `f02_a_time_each_environment_recorded_during_this_run_is_the_same_on_either_side_of_a_tick`.
#[tokio::test]
async fn f02_a_number_recorded_just_before_the_run_is_compared_as_the_number_it_is() {
    let mut cases = Vec::new();
    for member in ["issued", "iat", "window"] {
        for before in [0, 700, 1800, 6000, 600_000] {
            cases.push(async move {
                let recorded = OffsetDateTime::now_utc() - time::Duration::milliseconds(before);
                for apart in [false, true] {
                    let api = Api::new(DateHeader::Sent, move |asked| {
                        let later = i64::from(apart && asked.side == Side::Candidate);
                        (200, json!({"name": "thing", member: recorded.unix_timestamp() + later}))
                    });
                    let report = compare(&config(""), &read("/thing"), &api).await;
                    assert_eq!(
                        verdicts(&report),
                        [if apart { "changed" } else { "unchanged" }],
                        "{member} recorded {before} ms before the run, apart {apart}"
                    );
                    assert!(report.suggestions.is_empty());
                }
            });
        }
    }
    futures::future::join_all(cases).await;
}

/// A small application that keeps its state from one run to the next: settings with the time
/// of their last update, and notes with the time each was made. Both environments stamp the
/// same reading of the clock for the same request.
fn kept_state(form: Form) -> Arc<Api> {
    kept_state_stamped(form, false)
}

/// [`kept_state`], where `tick_apart` has the baseline stamp one tick before the candidate.
fn kept_state_stamped(form: Form, tick_apart: bool) -> Arc<Api> {
    let old = OffsetDateTime::now_utc() - time::Duration::days(1);
    // Per environment: when the settings were last updated, and when each note was made.
    #[derive(Clone)]
    struct Kept {
        updated: OffsetDateTime,
        notes: Vec<OffsetDateTime>,
    }
    let fresh = Kept {
        updated: old,
        notes: vec![old],
    };
    let state: Arc<Mutex<HashMap<bool, Kept>>> = Arc::new(Mutex::new(HashMap::new()));
    Api::new(DateHeader::Sent, move |asked| {
        let mut state = state.lock().unwrap();
        let Kept { updated, notes } = state.entry(asked.side == Side::Baseline).or_insert_with(|| fresh.clone());
        let note = |id: usize, at: OffsetDateTime| json!({"id": id, "text": "note", "created_at": form.write(at)});
        let stamped = |asked: &Asked| {
            if tick_apart && asked.side == Side::Baseline {
                asked.now - form.tick()
            } else {
                asked.now
            }
        };
        match (asked.method, asked.path) {
            ("GET", "/settings") => (200, json!({"theme": "light", "updated_at": form.write(*updated)})),
            ("PUT", "/settings") => {
                *updated = stamped(asked);
                (200, json!({"theme": "dark", "updated_at": form.write(*updated)}))
            }
            ("GET", "/notes") => {
                let from = notes.len().saturating_sub(5);
                let items: Vec<Value> = notes.iter().enumerate().skip(from).map(|(i, at)| note(i + 1, *at)).collect();
                (200, json!({"items": items, "total": notes.len()}))
            }
            ("GET", "/notes/latest") => (200, note(notes.len(), *notes.last().unwrap())),
            ("POST", "/notes") => {
                let at = stamped(asked);
                notes.push(at);
                (201, note(notes.len(), at))
            }
            _ => (404, json!({"error": "not found"})),
        }
    })
}

/// F02, H4 — the evaluation runs its twenty identical comparisons one after the other against
/// environments it does not reset. What one run writes, the next one reads a moment later:
/// times recorded a fraction of a second before that run began. Every run must give every
/// scenario the same outcome and reason code. The first version of the fix gave the reads
/// `unchanged` in the first run and `inconclusive:rule_needed` in every later one.
#[tokio::test]
async fn f02_runs_one_after_the_other_against_kept_state_give_the_same_outcomes() {
    let scenarios = workflows(
        "workflows:\n  - name: read settings\n    steps:\n      - request: GET /settings\n  - name: list notes\n    steps:\n      - request: GET /notes\n  - name: latest note\n    steps:\n      - request: GET /notes/latest\n  - name: update settings\n    steps:\n      - request: { method: PUT, path: /settings, body: { theme: dark } }\n  - name: add note\n    steps:\n      - request: { method: POST, path: /notes, body: { text: note } }\n",
    );
    futures::future::join_all(
        [
            Form::DateTime,
            Form::Rfc3339Seconds,
            Form::Rfc3339Millis,
            Form::EpochSeconds,
            Form::EpochMillisText,
        ]
        .into_iter()
        .map(|form| {
            let scenarios = scenarios.clone();
            async move {
                let api = kept_state(form);
                let mut runs = Vec::new();
                for _ in 0..4 {
                    runs.push(verdicts(&compare(&config(""), &scenarios, &api).await));
                }
                for (n, run) in runs.iter().enumerate() {
                    assert_eq!(
                        run,
                        &[
                            "unchanged",
                            "unchanged",
                            "unchanged",
                            "inconclusive:rule_needed",
                            "inconclusive:rule_needed"
                        ],
                        "{form:?}, run {}: {runs:?}",
                        n + 1
                    );
                }
            }
        }),
    )
    .await;
}

/// F02 — the other half of the same experiment, stated so that it is not mistaken for the
/// first: the copies keep their state and stamp a tick apart. Nothing is restored between the
/// runs, so the second run does not start from the state the first started from. The first
/// reads what was there before any run, the same in both copies: a match. Every later run
/// reads what the run before it wrote, a tick apart: two recorded times a moment apart, which
/// is what the two copies then hold, and is reported as that (with a rule proposed where the
/// time is text), in every later run alike. The run did not make the environments record those
/// times, so they are compared by value. That the outcome of a read moves between the first
/// run and the second is the state having moved; restoring it before each run
/// (`state.reset`) is what keeps identical runs identical.
#[tokio::test]
async fn f02_kept_state_stamped_a_tick_apart_is_what_the_copies_then_hold() {
    let scenarios = workflows(
        "workflows:\n  - name: read settings\n    steps:\n      - request: GET /settings\n  - name: latest note\n    steps:\n      - request: GET /notes/latest\n  - name: update settings\n    steps:\n      - request: { method: PUT, path: /settings, body: { theme: dark } }\n  - name: add note\n    steps:\n      - request: { method: POST, path: /notes, body: { text: note } }\n",
    );
    futures::future::join_all([Form::DateTime, Form::Rfc3339Millis, Form::EpochSeconds].into_iter().map(|form| {
        let scenarios = scenarios.clone();
        async move {
            let api = kept_state_stamped(form, true);
            let mut runs = Vec::new();
            for _ in 0..4 {
                runs.push(compare(&config(""), &scenarios, &api).await);
            }
            let writes = ["inconclusive:rule_needed", "inconclusive:rule_needed"];
            assert_eq!(verdicts(&runs[0])[..2], ["unchanged", "unchanged"], "{form:?}, the first run");
            assert_eq!(verdicts(&runs[0])[2..], writes, "{form:?}, the first run");
            for (n, run) in runs.iter().enumerate().skip(1) {
                assert_eq!(
                    verdicts(run)[..2],
                    ["inconclusive:rule_needed", "inconclusive:rule_needed"],
                    "{form:?}, run {}",
                    n + 1
                );
                assert_eq!(verdicts(run)[2..], writes, "{form:?}, run {}", n + 1);
                assert_eq!(proposals(run), proposals(&runs[1]), "{form:?}, run {}", n + 1);
                // What the read shows is called what it is: two times a tick apart that the
                // copies hold, not a time taken or recorded during this run. (Whether it
                // was first taken for a time within the run, and asked for again, depends
                // on how long before this run the last one wrote it; what it ends as does
                // not.)
                let read = &run.scenarios[0].steps[0].differences[0];
                assert!(read.message.contains(" apart"), "{form:?}: {}", read.message);
                assert!(!read.message.contains("during this run"), "{form:?}: {}", read.message);
                assert!(!read.message.contains("lies within this run"), "{form:?}: {}", read.message);
            }
        }
    }))
    .await;
}

/// F02 — a document served from a cache carries the `Date` of when it was made, and the time
/// in its body is that moment: within the run as that header places it, and no reading of a
/// clock. The same document on both sides is a match.
#[tokio::test]
async fn f02_a_cached_document_with_the_date_of_when_it_was_made_is_a_match() {
    for age in [20, 120, 280] {
        let made = OffsetDateTime::now_utc() - time::Duration::seconds(age);
        let api = Api::new(DateHeader::HeaderOff(-age), move |_| {
            (
                200,
                json!({"report": "weekly", "total": 12, "generated_at": Form::Rfc3339Seconds.write(made)}),
            )
        });
        let report = compare(&config(""), &read("/report"), &api).await;
        assert_eq!(verdicts(&report), ["unchanged"], "made {age} s before the run");
        assert!(report.suggestions.is_empty());
    }
}

/// F02 — where only the candidate takes the time of the request and the baseline holds a
/// value, the two agreeing once is not a match: asked again, the candidate gives another
/// value and the baseline the same one. An environment that answers differently from one
/// request to the next where the other does not has changed, and a time is no exception: it
/// is the change it is, it says what was seen, and no `clock` rule is proposed that would hide
/// it. It used to stay unsettled with that rule proposed, on the evidence that "the candidate
/// gave another value where the baseline gave the same one"; accepted, the rule reported the
/// scenario unchanged.
#[tokio::test]
async fn f02_a_candidate_that_stamps_where_the_baseline_holds_a_value_is_not_a_match() {
    // What the baseline holds is the reading both environments share for the first request;
    // the candidate answers every later request with the clock as it then stands.
    let first: Arc<Mutex<(Option<OffsetDateTime>, usize)>> = Arc::new(Mutex::new((None, 0)));
    let api = Api::new(DateHeader::Sent, move |asked| {
        let mut first = first.lock().unwrap();
        let held = *first.0.get_or_insert(asked.now);
        let at = if asked.side == Side::Baseline {
            held
        } else {
            first.1 += 1;
            if first.1 == 1 {
                held
            } else {
                OffsetDateTime::now_utc()
            }
        };
        (200, json!({"name": "thing", "updated_at": Form::Rfc3339Seconds.write(at)}))
    });
    let report = compare(&config(""), &read("/thing"), &api).await;
    assert_eq!(verdicts(&report), ["changed"]);
    let difference = &report.scenarios[0].steps[0].differences[0];
    assert!(difference.candidate_varies, "{difference:?}");
    assert!(
        difference
            .message
            .contains("the baseline gave the same value again and the candidate gave another"),
        "{}",
        difference.message
    );
    assert!(report.suggestions.is_empty(), "{:?}", proposals(&report));
    assert!(difference.proposal.is_none(), "{difference:?}");
    let reason = report.scenarios[0].reason.clone().unwrap();
    assert!(reason.contains("the baseline did not. That is a change in itself"), "{reason}");
}

/// F02 — the same where the two never agree: the baseline holds a time recorded before the
/// run (a fraction of a second, half a minute) and the candidate answers with the time of the
/// request, in every form, as text and as a number, under a name that is a time's. The
/// candidate is asked again whether or not the baseline's value lies within the run (it used
/// not to be when the baseline's was older than the run), and what it then shows is a change.
/// Nothing is proposed. Where both hold a value, or both answer with the time of the request,
/// nothing is a change: two held times a moment apart need a rule, and two clocks vary.
#[tokio::test]
async fn f02_a_candidate_that_answers_with_the_time_of_the_request_is_a_change_at_any_age_of_the_baselines_value() {
    #[derive(Clone, Copy, Debug, PartialEq)]
    enum Who {
        Candidate,
        Neither,
        Both,
    }
    let mut cases = Vec::new();
    for form in TEXT_FORMS.into_iter().chain(NUMBER_FORMS) {
        for age_ms in [200, 30_000] {
            for stamps in [Who::Candidate, Who::Neither, Who::Both] {
                cases.push(async move {
                    let held = OffsetDateTime::now_utc() - time::Duration::milliseconds(age_ms);
                    let api = Api::new(DateHeader::Sent, move |asked| {
                        let now = match (stamps, asked.side) {
                            (Who::Both, _) | (Who::Candidate, Side::Candidate) => OffsetDateTime::now_utc(),
                            // Two held values, two seconds apart.
                            (Who::Neither, Side::Candidate) => held + time::Duration::seconds(2),
                            _ => held,
                        };
                        (200, json!({"name": "thing", "updated_at": form.write(now)}))
                    });
                    let report = compare(&config(""), &read("/thing"), &api).await;
                    let what = format!("{form:?}, baseline's value {age_ms} ms old, {stamps:?} stamps");
                    match stamps {
                        Who::Candidate => {
                            assert_eq!(verdicts(&report), ["changed"], "{what}");
                            assert!(report.suggestions.is_empty(), "{what}: {:?}", proposals(&report));
                            assert!(api.times_asked(Side::Candidate, "GET /thing") >= 2, "{what}");
                            let difference = &report.scenarios[0].steps[0].differences[0];
                            assert!(
                                difference.candidate_varies && difference.unsettled.is_none(),
                                "{what}: {difference:?}"
                            );
                        }
                        Who::Neither => {
                            assert_eq!(verdicts(&report), ["inconclusive:rule_needed"], "{what}");
                            assert_eq!(report.suggestions.len(), usize::from(!form.is_number()), "{what}");
                        }
                        Who::Both => assert_eq!(verdicts(&report), ["inconclusive:nondeterministic"], "{what}"),
                    }
                });
            }
        }
    }
    futures::future::join_all(cases).await;
}

/// F02, F23 — what is said of a time that lies within the run is what was observed of it.
/// For a write, which is sent once: where the value lies on its server's clock, and that one
/// answer cannot tell a reading of that clock from a time recorded just before the run. It
/// used to say "it was taken from a clock during the run", also of a value recorded before it.
#[tokio::test]
async fn f23_a_time_within_the_run_is_not_said_to_have_been_taken_from_a_clock() {
    for tick_apart in [false, true] {
        let api = notes(Form::Rfc3339Seconds, "created_at", tick_apart, DateHeader::Sent);
        let report = compare(&config(""), &scenarios_for(Shape::Write), &api).await;
        let message = &report.scenarios[0].steps[0].differences[0].message;
        let text = evidence(&report);
        for said in [message, &text] {
            assert!(!said.contains("it was taken from a clock"), "{said}");
            assert!(!said.contains("while this run was in progress"), "{said}");
            assert!(said.contains("looks like this"), "{said}");
            assert!(said.contains("recorded in the few seconds before the run began"), "{said}");
        }
        assert!(
            text.contains("each value lies between the start of this run and its own answer"),
            "{text}"
        );
        assert!(text.contains("read from the `Date` header of its answer"), "{text}");
    }
}

// ───────────────────────────── F02: lists compared as sets, and times inside a text ─────────────────────────────

/// F02 — a list compared as a set (an approved `unordered` rule, or `array_rules`) whose
/// elements hold the time of the request: the same outcome and the same proposals on either
/// side of a tick. Elements that were equal as text used to be paired without being looked
/// at, so readings that coincided were a match and readings a tick apart were unsettled.
#[tokio::test]
async fn f02_a_list_compared_as_a_set_is_the_same_on_either_side_of_a_tick() {
    let scenarios =
        workflows("name: POST /things\nsteps:\n  - name: POST /things\n    request: { method: POST, path: /things, body: { a: 1 } }\n");
    let unordered = Rule::new(RuleKind::Unordered, "POST /things", "$.items");
    let by_rule = config("").tap(|c| c.approved = vec![unordered.clone()]);
    let by_configuration = config("comparison:\n  array_rules:\n    - { path: \"$.items\", order: unordered }\n");
    for (name, cfg) in [("approved rule", &by_rule), ("array_rules", &by_configuration)] {
        for form in [Form::Rfc3339Millis, Form::Rfc3339Seconds] {
            for reordered in [false, true] {
                let mut seen = Vec::new();
                for tick_apart in [false, true] {
                    let api = Api::new(DateHeader::Sent, move |asked| {
                        let item = |sku: &str| json!({"sku": sku, "at": form.stamp(asked, tick_apart)});
                        let items = if reordered && asked.side == Side::Candidate {
                            json!([item("b"), item("a")])
                        } else {
                            json!([item("a"), item("b")])
                        };
                        (201, json!({"items": items}))
                    });
                    let report = compare(cfg, &scenarios, &api).await;
                    let applied: Vec<usize> = report.rules.iter().map(|rule| rule.applied).collect();
                    seen.push((verdicts(&report), proposals(&report), applied));
                }
                assert_eq!(seen[0], seen[1], "{name} {form:?} reordered {reordered}");
                assert_eq!(seen[0].0, ["inconclusive:rule_needed"], "{name} {form:?} reordered {reordered}");
                assert_eq!(
                    seen[0].1,
                    ["clock POST /things $.items[*].at"],
                    "{name} {form:?} reordered {reordered}"
                );
                // The rule about order is counted where the order differs, and only there.
                if name == "approved rule" {
                    assert_eq!(seen[0].2, [usize::from(reordered)], "{form:?} reordered {reordered}");
                }
            }
        }
    }
}

/// F02 — a clock inside a longer text in the answer to a write (an entity tag made from the
/// time, a trace identifier, a sentence): the same outcome on either side of a tick. It used
/// to be a match when the readings coincided and a plain change, with nothing proposed, when
/// a tick fell between them.
#[tokio::test]
async fn f02_a_clock_inside_a_longer_text_is_the_same_on_either_side_of_a_tick() {
    let scenarios = scenarios_for(Shape::Write);
    type Write = fn(OffsetDateTime) -> Value;
    let texts: [(&str, Write, time::Duration); 5] = [
        (
            "etag",
            |at| json!(format!("W/\"{}\"", at.unix_timestamp_nanos() / 1_000_000)),
            time::Duration::MILLISECOND,
        ),
        (
            "trace",
            |at| json!(format!("req-{}", at.unix_timestamp_nanos() / 1_000_000)),
            time::Duration::MILLISECOND,
        ),
        (
            "version",
            |at| json!(format!("v{}.{:03}", at.unix_timestamp(), at.millisecond())),
            time::Duration::MILLISECOND,
        ),
        (
            "note",
            |at| json!(format!("generated {} by sync", Form::Rfc3339Seconds.write(at).as_str().unwrap())),
            time::Duration::SECOND,
        ),
        (
            "link",
            |at| json!(format!("http://127.0.0.1:1/export?t={}", at.unix_timestamp())),
            time::Duration::SECOND,
        ),
    ];
    for (member, write, tick) in texts {
        let mut seen = Vec::new();
        for tick_apart in [false, true] {
            let api = Api::new(DateHeader::Sent, move |asked| {
                let behind = tick_apart && asked.side == Side::Baseline;
                let at = if behind { asked.now - tick } else { asked.now };
                let mut value = write(at);
                if member == "link" && asked.side == Side::Candidate {
                    value = json!(value.as_str().unwrap().replace("127.0.0.1:1", "127.0.0.1:2"));
                }
                (201, json!({"id": 7, "name": "x", member: value}))
            });
            let report = compare(&config(""), &scenarios, &api).await;
            seen.push((verdicts(&report), proposals(&report), unsettled(&report)));
        }
        assert_eq!(seen[0], seen[1], "{member}");
        assert_eq!(seen[0].0, ["inconclusive:rule_needed"], "{member}");
        // Nothing is proposed for it: no rule the engine has would settle a time inside a text.
        assert!(seen[0].1.is_empty(), "{member}: {:?}", seen[0].1);
        assert_eq!(seen[0].2, [format!("$.{member} numeric_time")], "{member}");
    }
    // Anything else that differs in such a text is a change, in either tick position.
    for tick_apart in [false, true] {
        let api = Api::new(DateHeader::Sent, move |asked| {
            let behind = tick_apart && asked.side == Side::Baseline;
            let at = if behind {
                asked.now - time::Duration::MILLISECOND
            } else {
                asked.now
            };
            let millis = at.unix_timestamp_nanos() / 1_000_000;
            let tag = if asked.side == Side::Baseline {
                format!("W/\"{millis}\"")
            } else {
                format!("W/\"{millis}x\"")
            };
            (201, json!({"id": 7, "etag": tag}))
        });
        assert_eq!(
            verdicts(&compare(&config(""), &scenarios, &api).await),
            ["changed"],
            "tick apart {tick_apart}"
        );
    }
    // Digits in a text that are not this run's clock are text: equal is a match, another is a change.
    for (candidate, expected) in [("order-1234567890123", "unchanged"), ("order-1234567890124", "changed")] {
        let api = Api::new(DateHeader::Sent, move |asked| {
            let reference = if asked.side == Side::Baseline {
                "order-1234567890123"
            } else {
                candidate
            };
            (201, json!({"id": 7, "reference": reference}))
        });
        assert_eq!(verdicts(&compare(&config(""), &scenarios, &api).await), [expected], "{candidate}");
    }
}

// ───────────────────────────── F83: where a number is, and what a tolerance covers ─────────────────────────────

/// F83 — numbers a float does not hold are compared where they are, not only by which
/// numbers an answer holds: two of them swapped between two members used to be a match. A
/// whole number written as one and the same number written with a fraction or an exponent are
/// the same number, and are told from its neighbour. A configured tolerance covers such
/// numbers as it covers any others; the first version of this fix reported them whatever the
/// tolerance.
#[tokio::test]
async fn f83_numbers_beyond_a_float_are_compared_where_they_are_and_within_a_tolerance() {
    const BIG: &str = "12345678901234567890123";
    const NEXT: &str = "12345678901234567890124";
    let keyed = "comparison:\n  array_rules:\n    - { path: \"$.rows\", key: k }\n";
    let unordered = "comparison:\n  array_rules:\n    - { path: \"$.rows\", order: unordered }\n";
    // (baseline, candidate, configuration, outcome)
    let cases: Vec<(String, String, &str, &str)> = vec![
        // Swapped between two members, and one of two that were the same.
        (
            format!("{{\"a\": {BIG}, \"b\": {NEXT}}}"),
            format!("{{\"a\": {NEXT}, \"b\": {BIG}}}"),
            "",
            "changed",
        ),
        (
            format!("{{\"a\": {BIG}, \"b\": {BIG}}}"),
            format!("{{\"a\": {BIG}, \"b\": {NEXT}}}"),
            "",
            "changed",
        ),
        (
            format!("{{\"a\": {BIG}, \"b\": {NEXT}}}"),
            format!("{{\"b\": {NEXT}, \"a\": {BIG}}}"),
            "",
            "unchanged",
        ),
        // A whole number beyond 2^53, written as a whole number, with a fraction, with an exponent.
        (
            "{\"n\": 9007199254740993}".into(),
            "{\"n\": 9007199254740993.0}".into(),
            "",
            "unchanged",
        ),
        (
            "{\"n\": 9007199254740993}".into(),
            "{\"n\": 9.007199254740993e15}".into(),
            "",
            "unchanged",
        ),
        (
            "{\"n\": 9007199254740993}".into(),
            "{\"n\": 9007199254740992.0}".into(),
            "",
            "changed",
        ),
        (
            "{\"n\": 9007199254740993.0}".into(),
            "{\"n\": 9007199254740992.0}".into(),
            "",
            "changed",
        ),
        (
            "{\"n\": 9007199254740992.0}".into(),
            "{\"n\": 9007199254740992}".into(),
            "",
            "unchanged",
        ),
        ("{\"n\": 1e22}".into(), "{\"n\": 10000000000000000000000}".into(), "", "unchanged"),
        ("{\"n\": 1e22}".into(), "{\"n\": 10000000000000000000001}".into(), "", "changed"),
        // A tolerance covers what lies within it, and nothing beyond.
        (
            format!("{{\"total\": {BIG}}}"),
            format!("{{\"total\": {NEXT}}}"),
            "comparison:\n  tolerances:\n    - { path: \"$.total\", absolute: 10 }\n",
            "unchanged",
        ),
        (
            format!("{{\"total\": {BIG}}}"),
            format!("{{\"total\": {NEXT}}}"),
            "comparison:\n  tolerances:\n    - { path: \"$.total\", absolute: 0.5 }\n",
            "changed",
        ),
        (
            "{\"total\": 1000000000000000.12}".into(),
            "{\"total\": 1000000000000000.13}".into(),
            "comparison:\n  numeric_tolerance: 0.05\n",
            "unchanged",
        ),
        (
            "{\"total\": 1000000000000000.12}".into(),
            "{\"total\": 1000000000000000.13}".into(),
            "comparison:\n  numeric_tolerance: 0.001\n",
            "changed",
        ),
        // The same elements at other positions, in a list compared by key or as a set: a match.
        (
            format!("{{\"rows\": [{{\"k\": \"a\", \"n\": {BIG}}}, {{\"k\": \"b\", \"n\": {NEXT}}}]}}"),
            format!("{{\"rows\": [{{\"k\": \"b\", \"n\": {NEXT}}}, {{\"k\": \"a\", \"n\": {BIG}}}]}}"),
            keyed,
            "unchanged",
        ),
        (
            format!("{{\"rows\": [{BIG}, {NEXT}]}}"),
            format!("{{\"rows\": [{NEXT}, {BIG}]}}"),
            unordered,
            "unchanged",
        ),
        // In a list compared by key, a number changed in the one element that holds it is seen.
        (
            format!("{{\"rows\": [{{\"k\": \"a\", \"n\": {BIG}}}, {{\"k\": \"b\", \"n\": 5}}]}}"),
            format!("{{\"rows\": [{{\"k\": \"b\", \"n\": 5}}, {{\"k\": \"a\", \"n\": {NEXT}}}]}}"),
            keyed,
            "changed",
        ),
    ];
    for (baseline, candidate, extra, expected) in cases {
        let api = Api::new(DateHeader::Sent, |_| (200, json!({})));
        api.serve_raw(Side::Baseline, "GET /ledger", &baseline);
        api.serve_raw(Side::Candidate, "GET /ledger", &candidate);
        let report = compare(&config(extra), &read("/ledger"), &api).await;
        assert_eq!(verdicts(&report), [expected], "{baseline} / {candidate} with {extra:?}");
    }
}

// ───────────────────────────── F02: what one answer cannot tell ─────────────────────────────

/// F02 — the limit of this fix, stated and pinned. A scenario that writes is sent once (unless
/// `execution.replay_mutating` says otherwise), so there is no second answer to tell these
/// apart, and each is judged on the one pair of answers:
///
/// 1. A time recorded in the few seconds before the run began lies within the run as a `Date`
///    header places it, and is reported as a time taken during the run would be: unsettled.
///    The same value a few seconds older is a match. (A read is asked again, which settles it:
///    `f02_a_time_recorded_just_before_the_run_is_a_stored_value_however_shortly_before`.)
/// 2. A time worked out from the clock that is not the time of the request (an expiry an hour
///    ahead) lies outside the run: equal readings are a match, readings a tick apart are
///    unsettled with a rule proposed.
///
/// Whoever closes one of these changes this test.
#[tokio::test]
async fn f02_what_the_one_answer_to_a_write_cannot_tell() {
    let write = scenarios_for(Shape::Write);
    // 1. The answer to a write repeats a time recorded before the run, the same on both sides:
    //    at the start of the second the request is answered in (so within the second before
    //    the run began, and within the run as the `Date` header places it), and six seconds
    //    earlier.
    for (before, expected) in [(0, "inconclusive:rule_needed"), (6, "unchanged")] {
        let api = Api::new(DateHeader::Sent, move |asked| {
            let recorded = asked.now.replace_nanosecond(0).unwrap() - time::Duration::seconds(before);
            (
                201,
                json!({"id": 7, "text": "note", "archived_at": Form::Rfc3339Millis.write(recorded)}),
            )
        });
        let report = compare(&config(""), &write, &api).await;
        assert_eq!(verdicts(&report), [expected], "recorded {before} s before the second of the answer");
        if before == 0 {
            // What is said of it is what was observed, and that it was not asked again.
            let text = evidence(&report);
            assert!(
                text.contains("a time recorded in the few seconds before the run began looks like this too"),
                "{text}"
            );
            assert!(text.contains("was not asked again"), "{text}");
        }
    }
    // 2. An expiry an hour after the request.
    for (tick_apart, expected, proposed) in [(false, "unchanged", 0), (true, "inconclusive:rule_needed", 1)] {
        let api = Api::new(DateHeader::Sent, move |asked| {
            let behind = tick_apart && asked.side == Side::Baseline;
            let now = if behind {
                asked.now - time::Duration::MILLISECOND
            } else {
                asked.now
            };
            (
                201,
                json!({"id": 7, "token": "abc", "expires_at": Form::Rfc3339Millis.write(now + time::Duration::hours(1))}),
            )
        });
        let report = compare(&config(""), &write, &api).await;
        assert_eq!(verdicts(&report), [expected], "tick apart {tick_apart}");
        assert_eq!(report.suggestions.len(), proposed, "tick apart {tick_apart}");
    }
    // The same expiry in the answer to a read is asked for again. A tick apart, it is seen to
    // move and is called varying; equal, it is called varying too unless the second answer
    // fell in the same millisecond as the first, and then it is a match: the one alternation
    // the evaluation allows (varying against one other outcome).
    for tick_apart in [false, true] {
        let api = Api::new(DateHeader::Sent, move |asked| {
            let behind = tick_apart && asked.side == Side::Baseline;
            let now = if behind {
                asked.now - time::Duration::MILLISECOND
            } else {
                asked.now
            };
            (
                200,
                json!({"token": "abc", "expires_at": Form::Rfc3339Millis.write(now + time::Duration::hours(1))}),
            )
        });
        let seen = verdicts(&compare(&config(""), &read("/token"), &api).await);
        let allowed: &[&str] = if tick_apart {
            &["inconclusive:nondeterministic"]
        } else {
            &["inconclusive:nondeterministic", "unchanged"]
        };
        assert!(allowed.contains(&seen[0].as_str()), "tick apart {tick_apart}: {seen:?}");
    }
}

// ───────────────────────────── F02: a time whose values are withheld ─────────────────────────────

/// F02 — a time under a member whose values are withheld from the report (a secret by its
/// name, or a path the configuration says to redact) is judged as any other: recorded just
/// before the run and the same on both sides, asked again and found held, it is a match; the
/// time of the request in the answer to a write is unsettled on either side of a tick. What is
/// said of it holds no value, and does not say that two equal values differ. The values were
/// withheld already; what failed was the asking again, which looked for the difference by the
/// words of a message that withholding had replaced.
#[tokio::test]
async fn f02_a_time_whose_values_are_withheld_is_settled_like_any_other() {
    let withheld = "redaction:\n  fields: [updated_at]\n";
    // A read: recorded within the second before the run, the same on both sides.
    let recorded = OffsetDateTime::now_utc();
    let api = Api::new(DateHeader::Sent, move |_| {
        (
            200,
            json!({"id": 1, "updated_at": Form::Rfc3339Seconds.write(recorded), "name": "thing"}),
        )
    });
    let report = compare(&config(withheld), &read("/thing"), &api).await;
    assert_eq!(verdicts(&report), ["unchanged"]);
    assert!(report.suggestions.is_empty(), "{:?}", proposals(&report));
    // A write: the time of the request.
    let mut seen = Vec::new();
    for tick_apart in [false, true] {
        let api = Api::new(DateHeader::Sent, move |asked| {
            (201, json!({"id": 7, "updated_at": Form::Rfc3339Seconds.stamp(asked, tick_apart)}))
        });
        let report = compare(&config(withheld), &scenarios_for(Shape::Write), &api).await;
        let difference = &report.scenarios[0].steps[0].differences[0];
        assert!(difference.redacted, "{difference:?}");
        assert!(!difference.message.contains("differs"), "{}", difference.message);
        assert!(difference.message.contains("values withheld"), "{}", difference.message);
        let shown = serde_json::to_string(&report).unwrap();
        let year = OffsetDateTime::now_utc().year().to_string();
        assert!(
            !shown.contains(&format!("\"updated_at\":\"{year}")) && !difference.message.contains(&year),
            "{}",
            difference.message
        );
        seen.push((verdicts(&report), proposals(&report), difference.message.clone()));
    }
    assert_eq!(seen[0], seen[1]);
    assert_eq!(seen[0].0, ["inconclusive:rule_needed"]);
}

// ───────────────────────────── F02: a time each environment recorded during this run ─────────────────────────────

/// An application whose reset stamps its records: `POST /reset` writes each record's time
/// from the clock (`fixed` restores one time from long ago instead), and reads give back what
/// is held. Both environments share one reading of the clock for the reset; `tick_apart` puts
/// the candidate's one tick after the baseline's, as it is when the candidate is reset a
/// moment after the baseline. (Not the baseline's one tick before: a whole second before the
/// reset can be a time from before the run began, which is another case.)
fn reset_that_stamps(form: Form, tick_apart: bool, fixed: bool) -> Arc<Api> {
    let long_ago = OffsetDateTime::now_utc() - time::Duration::days(30);
    let held: Arc<Mutex<HashMap<bool, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    Api::new(DateHeader::Sent, move |asked| {
        let side = asked.side == Side::Baseline;
        match (asked.method, asked.path) {
            ("POST" | "GET", "/reset") => {
                let at = if fixed {
                    form.write(long_ago)
                } else if tick_apart && asked.side == Side::Candidate {
                    form.write(asked.now + form.tick())
                } else {
                    form.write(asked.now)
                };
                held.lock().unwrap().insert(side, at);
                (200, json!({"ok": true}))
            }
            ("GET", "/notes/1") => {
                let at = held.lock().unwrap().get(&side).cloned().unwrap_or(Value::Null);
                (200, json!({"id": 1, "text": "seed", "created_at": at, "mark": at}))
            }
            _ => (404, json!({"error": "not found"})),
        }
    })
}

const RESET: &str = "state:\n  reset:\n    - request: POST /reset\n";

/// F02, H4 — the evaluation restores state before each of its identical runs through
/// `state.reset`, and a reset that makes records stamps them from each environment's own
/// clock, inside the run. A read of such a record holds a time each environment recorded for
/// itself during this run: equal when both stamped within the same tick, a tick apart
/// otherwise. Both environments give it again when asked again, so it is not the time of the
/// request; and it lies within the time of the reset on each environment's clock, so the run
/// made them record it. It is unsettled in every run, with the same proposals, whether the two
/// agree or not; a `clock` rule settles it where it is text under either outcome.
///
/// It used to be compared by value once both environments had repeated it: a match when the
/// two stamps coincided and `inconclusive:rule_needed` a tick apart, and under a name that is
/// not a time's a number was `changed` a tick apart.
#[tokio::test]
async fn f02_a_time_each_environment_recorded_during_this_run_is_the_same_on_either_side_of_a_tick() {
    futures::future::join_all(TEXT_FORMS.into_iter().chain(NUMBER_FORMS).map(|form| async move {
        let scenarios = read("/notes/1");
        let mut seen = Vec::new();
        for tick_apart in [false, true] {
            let api = reset_that_stamps(form, tick_apart, false);
            let report = compare(&config(RESET), &scenarios, &api).await;
            // Asked again, and never reset twice.
            assert!(api.times_asked(Side::Candidate, "GET /notes/1") >= 2, "{form:?}");
            assert_eq!(api.times_asked(Side::Baseline, "POST /reset"), 1, "{form:?}");
            for difference in &report.scenarios[0].steps[0].differences {
                assert!(
                    difference.message.contains("each environment recorded its own during this run"),
                    "{form:?} tick apart {tick_apart}: {}",
                    difference.message
                );
            }
            seen.push((verdicts(&report), proposals(&report), unsettled(&report), accepted(&report)));
        }
        let (same_tick, apart) = (&seen[0], &seen[1]);
        assert_eq!(same_tick.0, ["inconclusive:rule_needed"], "{form:?}");
        assert_eq!(same_tick.0, apart.0, "{form:?}: outcome and reason code");
        assert_eq!(same_tick.1, apart.1, "{form:?}: proposals");
        assert_eq!(same_tick.2, apart.2, "{form:?}: what each difference is");
        // Both members are reported, the one named as a time and the one that is not.
        assert_eq!(same_tick.2.len(), 2, "{form:?}: {:?}", same_tick.2);
        // A rule is proposed where the value is a time written as text that the engine reads
        // under that member; never for a number.
        let proposed = match form {
            Form::EpochSeconds | Form::EpochMillis => 0,
            // Digits in a string are read as a time only under a member named as one.
            Form::EpochSecondsText | Form::EpochMillisText => 1,
            _ => 2,
        };
        assert_eq!(same_tick.1.len(), proposed, "{form:?}: {:?}", same_tick.1);
        if proposed > 0 {
            let text = &same_tick.3[0].evidence;
            assert!(
                text.contains("a time each environment recorded for itself during this run"),
                "{text}"
            );
        }
        // With what is proposed accepted: the same outcome in both positions.
        let mut after = Vec::new();
        for tick_apart in [false, true] {
            let mut cfg = config(RESET);
            cfg.approved = same_tick.3.clone();
            let api = reset_that_stamps(form, tick_apart, false);
            after.push(verdicts(&compare(&cfg, &scenarios, &api).await));
        }
        assert_eq!(after[0], after[1], "{form:?}: with the proposals accepted");
        assert_eq!(
            after[0],
            [if proposed == 2 { "unchanged" } else { "inconclusive:rule_needed" }],
            "{form:?}"
        );
    }))
    .await;
}

/// F02 — the control. A reset that restores a time from long ago leaves nothing the run made
/// the environments record: the same read is a match. And without any reset, a time recorded
/// just before the run is still compared by value, as before
/// (`f02_a_time_recorded_just_before_the_run_is_a_stored_value_however_shortly_before`): the
/// run changed nothing, so it recorded nothing.
#[tokio::test]
async fn f02_a_reset_that_restores_recorded_times_leaves_a_read_a_match() {
    for form in [Form::Rfc3339Seconds, Form::Rfc3339Millis, Form::EpochSeconds, Form::EpochMillis] {
        let api = reset_that_stamps(form, false, true);
        let report = compare(&config(RESET), &read("/notes/1"), &api).await;
        assert_eq!(verdicts(&report), ["unchanged"], "{form:?}");
        assert!(report.suggestions.is_empty(), "{form:?}");
    }
}

/// F02 — what a person lists under `state.reset` changes the environment's state whatever its
/// method says: an application whose reset is behind a `GET` stamps its records all the same,
/// and a read of them has the one outcome on either side of a tick.
#[tokio::test]
async fn f02_a_reset_behind_a_safe_method_is_a_reset_all_the_same() {
    let behind_get = "state:\n  reset:\n    - request: GET /reset\n";
    let mut seen = Vec::new();
    for tick_apart in [false, true] {
        let api = reset_that_stamps(Form::Rfc3339Seconds, tick_apart, false);
        let report = compare(&config(behind_get), &read("/notes/1"), &api).await;
        assert_eq!(api.times_asked(Side::Baseline, "GET /reset"), 1);
        seen.push((verdicts(&report), proposals(&report), unsettled(&report)));
    }
    assert_eq!(seen[0], seen[1]);
    assert_eq!(seen[0].0, ["inconclusive:rule_needed"]);
}

// ───────────────────────────── F02: what a settled time is counted as ─────────────────────────────

/// F02 — a link that names each environment's own address and holds a time recorded just
/// before the run. Its two values differ only by the address, and the time in it lies within
/// the run, so it is first reported as a time within the run; asked again, both environments
/// give it again and it is settled as the stored value it is. What made the two values equal
/// is the address rule, and it is counted as that: the match is one on verified
/// correspondence, as it is when the same link holds an older time. It used to be reported as
/// "observed" (the same, value for value), with nothing counted, when the time was recent.
#[tokio::test]
async fn f02_a_match_made_by_the_address_rule_is_counted_as_one_whenever_the_time_in_it_was_recorded() {
    for before in [0, 60] {
        let held: Arc<Mutex<Option<OffsetDateTime>>> = Arc::new(Mutex::new(None));
        let api = Api::new(DateHeader::Sent, move |asked| {
            // Recorded at the start of the second the first request is answered in (within
            // the run, as the `Date` header places it), or a minute before that.
            let at = *held
                .lock()
                .unwrap()
                .get_or_insert(asked.now.replace_nanosecond(0).unwrap() - time::Duration::seconds(before));
            let own = if asked.side == Side::Baseline {
                "http://127.0.0.1:1"
            } else {
                "http://127.0.0.1:2"
            };
            (
                200,
                json!({"name": "export", "link": format!("{own}/files/export-{}.csv", at.unix_timestamp() * 1000)}),
            )
        });
        let report = compare(&config(""), &read("/exports/7"), &api).await;
        assert_eq!(verdicts(&report), ["unchanged"], "recorded {before} s before");
        let json = serde_json::to_value(&report).unwrap();
        assert_eq!(json["scenarios"][0]["equivalence"], "verified", "recorded {before} s before");
        assert_eq!(
            json["scenarios"][0]["steps"][0]["normalized"]["address"], 1,
            "recorded {before} s before: {}",
            json["scenarios"][0]["steps"][0]
        );
    }
}
