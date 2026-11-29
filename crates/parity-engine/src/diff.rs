//! Semantic comparison of two observed responses.
//!
//! Everything here is a pure function of its inputs: the same pair of
//! responses and the same rules always produce the same differences, in the
//! same order, with the same wording.

use crate::config::{ArrayMode, BodyMode, CompiledComparison, NullMode, StatusMode};
use crate::identity::Judgement;
use crate::jsonpath::{render, PathElem};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DifferenceKind {
    StatusChanged,
    HeaderChanged,
    HeaderAdded,
    HeaderRemoved,
    ValueChanged,
    TypeChanged,
    FieldAdded,
    FieldRemoved,
    NullVsMissing,
    ElementAdded,
    ElementRemoved,
    OrderChanged,
    BodyFormatChanged,
    BodyChanged,
    AssertionDiverged,
}

impl DifferenceKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            DifferenceKind::StatusChanged => "status_changed",
            DifferenceKind::HeaderChanged => "header_changed",
            DifferenceKind::HeaderAdded => "header_added",
            DifferenceKind::HeaderRemoved => "header_removed",
            DifferenceKind::ValueChanged => "value_changed",
            DifferenceKind::TypeChanged => "type_changed",
            DifferenceKind::FieldAdded => "field_added",
            DifferenceKind::FieldRemoved => "field_removed",
            DifferenceKind::NullVsMissing => "null_vs_missing",
            DifferenceKind::ElementAdded => "element_added",
            DifferenceKind::ElementRemoved => "element_removed",
            DifferenceKind::OrderChanged => "order_changed",
            DifferenceKind::BodyFormatChanged => "body_format_changed",
            DifferenceKind::BodyChanged => "body_changed",
            DifferenceKind::AssertionDiverged => "assertion_diverged",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Location {
    Status,
    Header,
    Body,
    Assertion,
}

impl Location {
    pub fn as_str(&self) -> &'static str {
        match self {
            Location::Status => "status",
            Location::Header => "header",
            Location::Body => "body",
            Location::Assertion => "assertion",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Difference {
    /// Stable fingerprint, assigned by the runner once the scenario and step are known.
    #[serde(default)]
    pub id: String,
    pub kind: DifferenceKind,
    pub location: Location,
    pub path: String,
    /// Absent when the value does not exist on that side; `null` when it exists and is null.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub baseline: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub candidate: Option<Value>,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delta: Option<f64>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub nondeterministic: bool,
    /// The candidate gave a different answer here to the same request sent twice, where the
    /// baseline did not. Still a change: the values shown are one sample of it.
    #[serde(default, skip_serializing_if = "is_false")]
    pub candidate_varies: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub redacted: bool,
    /// The two values are identifiers and nothing establishes whether they name the same
    /// resource. Not a change and not a match: the scenario is inconclusive unless something
    /// else in it changed.
    #[serde(default, skip_serializing_if = "is_false")]
    pub unresolved_identity: bool,
    /// Why this difference cannot be called a change: the kind of difference that exists
    /// between two environments without any difference in their code, with nothing on record
    /// that settles it. Not counted as a change. See [`Unsettled`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unsettled: Option<Unsettled>,
    /// The rule that would settle this difference, if a person accepted it (`parity rules`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proposal: Option<String>,
}

/// A difference that is reported and not counted as a change, because what is known about it
/// says it may well not be one, and nothing a person approved says that it is not.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Unsettled {
    /// Two identifiers, with nothing establishing whether they name the same resource.
    Identity,
    /// Two secrets of the same type under a member named as a secret.
    Secret,
    /// Two times written the same way as text: a moment apart, or each lying within this run
    /// on the clock of the environment that gave it (and not seen to be a value that
    /// environment held before the run did anything to it). A `clock` rule would settle them.
    Clock,
    /// Two times written the same way, further apart than two clocks explain, on a resource
    /// that each environment holds its own copy of.
    RecordedTime,
    /// As `Clock`, where no rule is proposed: two numbers (a rule that allowed for a number a
    /// moment apart would also hide a number that is wrong by one), digits in a string under
    /// a member that is not named as a time, or a time inside a longer text. A tolerance or
    /// an ignore rule can be written by hand.
    NumericTime,
    /// The candidate answered this request differently from one moment to the next, and at
    /// least one of its answers agreed with the baseline here. Neither a change nor a match.
    Intermittent,
}

fn is_false(b: &bool) -> bool {
    !*b
}

/// Deserialises a present JSON value — including `null` — as `Some`. Serde's
/// default would turn `null` into `None` and erase the very distinction
/// (null versus missing) this tool exists to report.
pub fn present<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(deserializer).map(Some)
}

impl Difference {
    fn new(
        kind: DifferenceKind,
        location: Location,
        path: String,
        baseline: Option<Value>,
        candidate: Option<Value>,
        message: String,
    ) -> Self {
        Difference {
            id: String::new(),
            kind,
            location,
            path,
            baseline,
            candidate,
            message,
            delta: None,
            nondeterministic: false,
            candidate_varies: false,
            redacted: false,
            unresolved_identity: false,
            unsettled: None,
            proposal: None,
        }
    }
}

/// The body of a response as the comparison sees it.
#[derive(Debug, Clone, PartialEq)]
pub enum ObservedBody {
    Empty,
    Json(Value),
    Text(String),
    /// Not valid UTF-8: length and SHA-256.
    Binary(usize, String),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Observed {
    pub status: u16,
    /// Lower-cased names; repeated headers are joined with `, `.
    pub headers: Vec<(String, String)>,
    pub body: ObservedBody,
    /// The numbers of a JSON body that are written with more digits than a 64-bit float holds,
    /// as they were written ([`ExactNumbers::of`]). Empty for any other body.
    pub exact: ExactNumbers,
}

impl Observed {
    pub fn header(&self, name: &str) -> Option<&str> {
        let name = name.to_ascii_lowercase();
        self.headers.iter().find(|(k, _)| *k == name).map(|(_, v)| v.as_str())
    }

    pub fn json(&self) -> Option<&Value> {
        match &self.body {
            ObservedBody::Json(v) => Some(v),
            _ => None,
        }
    }
}

// ───────────────────────────── correlation ─────────────────────────────

/// Pairs of values that mean "the same thing" in each environment.
///
/// When a workflow extracts `order_id` and the baseline generated `ord_17`
/// while the candidate generated `ord_9f3a`, a later response that echoes the
/// ID differs textually but not behaviourally. A difference is suppressed only
/// when the two values are exactly such a pair (or strings that become equal
/// once the paired values are substituted) — never by pattern or by position.
#[derive(Debug, Clone, Default)]
pub struct Correlation {
    strings: Vec<(String, String, String)>,
    others: Vec<(String, Value, Value)>,
}

impl Correlation {
    pub fn add(&mut self, name: &str, baseline: &Value, candidate: &Value) {
        if baseline == candidate {
            return;
        }
        match (baseline, candidate) {
            (Value::String(b), Value::String(c)) => {
                self.strings.retain(|(n, _, _)| n != name);
                self.strings.push((name.to_string(), b.clone(), c.clone()));
                // Longest first so `ord_171` is replaced before `ord_17`.
                self.strings
                    .sort_by(|a, b| b.1.len().max(b.2.len()).cmp(&a.1.len().max(a.2.len())).then(a.0.cmp(&b.0)));
            }
            (b, c) if !b.is_object() && !b.is_array() && !c.is_object() && !c.is_array() => {
                self.others.retain(|(n, _, _)| n != name);
                self.others.push((name.to_string(), b.clone(), c.clone()));
            }
            _ => {}
        }
    }

    pub fn is_empty(&self) -> bool {
        self.strings.is_empty() && self.others.is_empty()
    }

    fn canon(&self, input: &str, baseline_side: bool) -> String {
        let mut out = input.to_string();
        for (name, b, c) in &self.strings {
            let needle = if baseline_side { b } else { c };
            if needle.is_empty() {
                continue;
            }
            if out == *needle {
                return format!("\u{27E8}{name}\u{27E9}");
            }
            // Substring replacement only for values long enough to be unambiguous.
            if needle.len() >= 6 && out.contains(needle.as_str()) {
                out = out.replace(needle.as_str(), &format!("\u{27E8}{name}\u{27E9}"));
            }
        }
        out
    }

    pub fn strings_equal(&self, baseline: &str, candidate: &str) -> bool {
        if baseline == candidate {
            return true;
        }
        if self.strings.is_empty() {
            return false;
        }
        self.canon(baseline, true) == self.canon(candidate, false)
    }

    fn scalars_paired(&self, baseline: &Value, candidate: &Value) -> bool {
        self.others.iter().any(|(_, b, c)| b == baseline && c == candidate)
    }

    fn key_string(&self, value: &Value, baseline_side: bool) -> String {
        match value {
            Value::String(s) => format!("s:{}", self.canon(s, baseline_side)),
            other => {
                for (name, b, c) in &self.others {
                    if (baseline_side && b == other) || (!baseline_side && c == other) {
                        return format!("v:\u{27E8}{name}\u{27E9}");
                    }
                }
                format!("j:{other}")
            }
        }
    }
}

// ───────────────────────────── what the rules equalised ─────────────────────────────

/// Values that differed and were treated as equal because a normalisation rule says two
/// environments differ there by construction. Counted so that a report shows how much the
/// rules decided, instead of leaving it to be guessed from what is absent.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Normalized {
    /// Timestamps within the configured clock skew of each other.
    #[serde(default)]
    pub clock: usize,
    /// Values under a name that marks them as secrets.
    #[serde(default)]
    pub secrets: usize,
    /// Strings that differ only by each environment's own address.
    #[serde(default)]
    pub address: usize,
    /// Identifiers that differ and are an established pair: the same resource under each
    /// environment's own identifier. The pairs are listed under `identity` in the report.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub identity: usize,
    /// Lists holding the same resources, each in the order of its own environment's identifiers.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub identity_order: usize,
    /// Timestamps in the past inside a resource that was created separately in each environment.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub resource_times: usize,
    /// Identifiers issued by equivalent requests of the same scenario, one to each environment.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub created: usize,
    /// Values settled by a rule a person approved, by rule.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub approved: std::collections::BTreeMap<String, usize>,
    /// Places where the two answers are *identical* and contain the baseline's address: the
    /// candidate is pointing at the baseline. Equal strings are not a difference, so this is
    /// reported as a warning rather than concealed.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub points_at_baseline: Vec<String>,
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

impl Normalized {
    /// Values equated because something checkable says they denote the same thing: the
    /// environment's own address, an identifier the scenario itself created, a stated or
    /// declared identity.
    pub fn verified(&self) -> usize {
        self.address + self.identity + self.created
    }
    /// Values equated because a person approved a rule: a rule of the rules file, or a
    /// normalisation switched on in the configuration.
    pub fn by_approval(&self) -> usize {
        self.approved.values().sum::<usize>() + self.clock + self.secrets + self.resource_times + self.identity_order
    }
    pub fn is_empty(&self) -> bool {
        self.clock == 0
            && self.secrets == 0
            && self.address == 0
            && self.identity == 0
            && self.identity_order == 0
            && self.resource_times == 0
            && self.created == 0
            && self.approved.is_empty()
            && self.points_at_baseline.is_empty()
    }
    pub fn add(&mut self, other: &Normalized) {
        self.identity += other.identity;
        self.identity_order += other.identity_order;
        self.resource_times += other.resource_times;
        self.created += other.created;
        for (rule, count) in &other.approved {
            *self.approved.entry(rule.clone()).or_default() += count;
        }
        self.clock += other.clock;
        self.secrets += other.secrets;
        self.address += other.address;
        for path in &other.points_at_baseline {
            if self.points_at_baseline.len() < 20 && !self.points_at_baseline.contains(path) {
                self.points_at_baseline.push(path.clone());
            }
        }
    }
}

thread_local! {
    /// The tally of the comparison in progress on this thread. A comparison is one synchronous
    /// call, so nothing else can run on the thread while it is set.
    static TALLY: std::cell::RefCell<Option<Normalized>> = const { std::cell::RefCell::new(None) };
    /// Set while a comparison between the two environments is made that is not the one the
    /// report counts: the same answers looked at a second way, or a later answer to the same
    /// request ([`apart_from_the_report`]). See [`recording`].
    static UNRECORDED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Whether the comparison in progress is one between the two environments' answers, made as
/// the one whose result is reported is made: every judgement that one makes, this one makes.
/// Not so for a probe, nor where one environment's answers are compared with each other.
fn tallying() -> bool {
    TALLY.with(|cell| cell.borrow().is_some())
}

/// Whether what the comparison in progress settles through the identity map is counted there
/// (how often each pair was applied). Only the comparison the report counts does that: one
/// made a second time for the same request must find what the first found, and must not be
/// counted as a second use of anything.
fn recording() -> bool {
    tallying() && !UNRECORDED.with(std::cell::Cell::get)
}

fn tally(update: impl FnOnce(&mut Normalized)) {
    TALLY.with(|cell| {
        if let Some(counts) = cell.borrow_mut().as_mut() {
            update(counts);
        }
    });
}

/// [`compare`], also saying what the normalisation rules equalised.
pub fn compare_tallied(
    baseline: &Observed,
    candidate: &Observed,
    rules: &CompiledComparison,
    corr: &Correlation,
) -> (Vec<Difference>, Normalized) {
    let (differences, counts, _) = compare_in_run(baseline, candidate, rules, corr, None);
    (differences, counts)
}

/// What a run knows about two answers beyond what they hold (baseline first, then candidate).
#[derive(Debug, Clone, Copy)]
pub struct InRun<'a> {
    /// The span of the run on each environment's own clock, as its answer shows it.
    pub spans: (RunSpan, RunSpan),
    /// What each request carried: its address and its body, as text. A time the request
    /// itself carried, under the member it comes back in, is not a reading of the answering
    /// server's clock.
    pub sent: (&'a str, &'a str),
    /// The time, on each environment's own clock, of every request of this run that changed
    /// that environment's state and was answered before these answers were: what the run did
    /// to reset or seed it, whatever the method, and each request whose method is not a safe
    /// one ([`RunSpan::of_request`]). A time an environment holds that lies within one of
    /// them may have been recorded by that environment because of this run.
    pub writes: (&'a [RunSpan], &'a [RunSpan]),
}

/// A difference that was reported because both of its values lie within the run on the clock
/// of the server that gave them ([`RunSpan`]). That is what a time taken from the clock while
/// answering looks like, and it is also what a time recorded in the few seconds before the
/// run began looks like: one answer cannot tell the two apart. Asking again can. An
/// environment that gives the same value once its clock has moved on did not take it from the
/// clock while answering: it holds the value.
///
/// What two held values are then depends on whether this run can have made the environments
/// record them. Where each lies within the time of a request of this run that changed its
/// environment's state (`recorded_in_run`), each environment recorded its own during the run,
/// as far as a clock can tell: whether the two agree is a matter of a tick, so the difference
/// stays as it was reported, in every run. Otherwise both were there before the run did
/// anything, and they are compared as any two stored values are (`if_stored`).
#[derive(Debug, Clone, PartialEq)]
pub struct InRunReading {
    /// Where the difference is, as its `path` gives it.
    pub path: String,
    /// What is reported in its place when both environments are seen to repeat their value
    /// and the run did not make them record it: nothing when the two are equal.
    pub if_stored: Option<Difference>,
    /// What comparing the two as stored values settled by a rule or a correspondence (each
    /// environment's own address inside a link, say). It is counted when the reading is
    /// settled as stored, and not before: until then nothing was settled.
    pub settled: Normalized,
    /// Each value lies within the time of a request of this run that changed the state of the
    /// environment that gave it ([`InRun::writes`]).
    pub recorded_in_run: bool,
}

thread_local! {
    /// The readings noted by the comparison in progress on this thread (see [`TALLY`]).
    static IN_RUN: std::cell::RefCell<Option<Vec<InRunReading>>> = const { std::cell::RefCell::new(None) };
}

/// Runs a comparison apart from the one in progress, and returns what it settled. It is made
/// as a reported comparison is made (see [`tallying`]); what it settles is counted nowhere
/// but in the tally returned, and nothing it finds is noted.
fn apart_from_the_report<R>(compare: impl FnOnce() -> R) -> (R, Normalized) {
    let counts = TALLY.with(|cell| cell.borrow_mut().replace(Normalized::default()));
    let noted = IN_RUN.with(|cell| cell.borrow_mut().take());
    let unrecorded = UNRECORDED.with(|cell| cell.replace(true));
    let result = compare();
    let settled = TALLY.with(|cell| std::mem::replace(&mut *cell.borrow_mut(), counts));
    IN_RUN.with(|cell| *cell.borrow_mut() = noted);
    UNRECORDED.with(|cell| cell.set(unrecorded));
    (result, settled.unwrap_or_default())
}

/// [`compare_tallied`] for two answers observed in a run. With the span of the run on each
/// environment's own clock, a time that lies within it is reported in every run, whether or
/// not the two readings happen to coincide; each such difference is also returned as an
/// [`InRunReading`], for the caller to settle by asking again where it can.
pub fn compare_in_run(
    baseline: &Observed,
    candidate: &Observed,
    rules: &CompiledComparison,
    corr: &Correlation,
    run: Option<InRun<'_>>,
) -> (Vec<Difference>, Normalized, Vec<InRunReading>) {
    TALLY.with(|cell| *cell.borrow_mut() = Some(Normalized::default()));
    IN_RUN.with(|cell| *cell.borrow_mut() = Some(Vec::new()));
    let differences = compare_seen(baseline, candidate, rules, corr, run);
    let counts = TALLY.with(|cell| cell.borrow_mut().take()).unwrap_or_default();
    let readings = IN_RUN.with(|cell| cell.borrow_mut().take()).unwrap_or_default();
    (differences, counts, readings)
}

// ───────────────────────────── entry points ─────────────────────────────

/// Compares two observed responses under `rules`.
pub fn compare(baseline: &Observed, candidate: &Observed, rules: &CompiledComparison, corr: &Correlation) -> Vec<Difference> {
    compare_seen(baseline, candidate, rules, corr, None)
}

/// Compares the baseline's answer with a later answer of the candidate to the same request,
/// as the two answers that are reported were compared ([`compare_tallied`]): every judgement
/// made there is made here, so a difference found the first time is found again wherever it
/// is still there. Nothing this settles is counted, in the report or in the identity map: the
/// first comparison was counted, and this is the same request looked at again.
///
/// Times are compared by value. Where the first two answers lie on their servers' clocks was
/// asked when they were compared, and is not what a second answer is asked about.
pub fn compare_again(baseline: &Observed, candidate: &Observed, rules: &CompiledComparison, corr: &Correlation) -> Vec<Difference> {
    apart_from_the_report(|| compare_seen(baseline, candidate, rules, corr, None)).0
}

fn compare_seen(
    baseline: &Observed,
    candidate: &Observed,
    rules: &CompiledComparison,
    corr: &Correlation,
    run: Option<InRun<'_>>,
) -> Vec<Difference> {
    let seen = Seen {
        run,
        stored: false,
        exact: Some((&baseline.exact, &candidate.exact)),
    };
    let mut out = Vec::new();
    compare_status(baseline.status, candidate.status, rules.status, &mut out);
    compare_headers(baseline, candidate, rules, corr, &mut out);
    // A success compared with an error is two different documents, not one document with
    // many changed fields. Report it once instead of field by field.
    let class_changed = baseline.status / 100 != candidate.status / 100;
    match (&baseline.body, &candidate.body) {
        (ObservedBody::Json(b), ObservedBody::Json(c)) if class_changed && rules.body != BodyMode::Ignore => {
            let mut scratch = Vec::new();
            compare_bodies(&baseline.body, &candidate.body, rules, corr, seen, &mut scratch);
            if !scratch.is_empty() {
                out.push(Difference::new(
                    DifferenceKind::BodyChanged,
                    Location::Body,
                    "$".to_string(),
                    Some(b.clone()),
                    Some(c.clone()),
                    format!(
                        "The response body is a different document ({} versus {}); compared as a whole because the status class changed.",
                        status_label(baseline.status),
                        status_label(candidate.status)
                    ),
                ));
            }
        }
        _ => compare_bodies(&baseline.body, &candidate.body, rules, corr, seen, &mut out),
    }
    out
}

fn compare_status(baseline: u16, candidate: u16, mode: StatusMode, out: &mut Vec<Difference>) {
    let differs = match mode {
        StatusMode::Exact => baseline != candidate,
        StatusMode::Class => baseline / 100 != candidate / 100,
        StatusMode::Ignore => false,
    };
    if differs {
        out.push(Difference::new(
            DifferenceKind::StatusChanged,
            Location::Status,
            "status".to_string(),
            Some(Value::from(baseline)),
            Some(Value::from(candidate)),
            format!("Status changed from {} to {}.", status_label(baseline), status_label(candidate)),
        ));
    }
}

fn compare_headers(baseline: &Observed, candidate: &Observed, rules: &CompiledComparison, corr: &Correlation, out: &mut Vec<Difference>) {
    // Where a redirect leads is the behaviour of a redirect. `Location` is compared whenever
    // both sides redirect, whether or not it was asked for.
    let redirect = |status: u16| (300..400).contains(&status);
    let location = "location".to_string();
    let mut names: Vec<&String> = rules.headers.iter().collect();
    if redirect(baseline.status) && redirect(candidate.status) && !rules.headers.contains(&location) {
        names.push(&location);
    }
    for name in names {
        match (baseline.header(name), candidate.header(name)) {
            (Some(b), Some(c)) if b == c => {
                if rules.points_at_baseline(b) {
                    tally(|t| t.points_at_baseline.push(format!("header {name}")));
                }
            }
            (Some(b), Some(c)) if !corr.strings_equal(b, c) && rules.same_but_for_address(b, c) => tally(|t| t.address += 1),
            (Some(b), Some(c)) if !corr.strings_equal(b, c) && identity_judgement(rules, b, c, false, true) == Judgement::Same => {
                tally(|t| t.identity += 1)
            }
            (Some(b), Some(c)) if !corr.strings_equal(b, c) => out.push(Difference::new(
                DifferenceKind::HeaderChanged,
                Location::Header,
                name.clone(),
                Some(Value::String(b.to_string())),
                Some(Value::String(c.to_string())),
                format!("Header `{name}` changed from {} to {}.", quote(b), quote(c)),
            )),
            (Some(b), None) => out.push(Difference::new(
                DifferenceKind::HeaderRemoved,
                Location::Header,
                name.clone(),
                Some(Value::String(b.to_string())),
                None,
                format!("Header `{name}` is no longer sent (baseline sent {}).", quote(b)),
            )),
            (None, Some(c)) => out.push(Difference::new(
                DifferenceKind::HeaderAdded,
                Location::Header,
                name.clone(),
                None,
                Some(Value::String(c.to_string())),
                format!("Header `{name}` is new in the candidate ({}).", quote(c)),
            )),
            _ => {}
        }
    }
}

fn compare_bodies(
    baseline: &ObservedBody,
    candidate: &ObservedBody,
    rules: &CompiledComparison,
    corr: &Correlation,
    seen: Seen<'_>,
    out: &mut Vec<Difference>,
) {
    if rules.body == BodyMode::Ignore {
        return;
    }
    use ObservedBody::*;
    match (baseline, candidate) {
        (Empty, Empty) => {}
        (Json(b), Json(c)) if rules.body == BodyMode::Semantic => {
            let mut walker = Walker {
                rules,
                corr,
                seen,
                probe: false,
                lenient: false,
                separate: 0,
                unsettled: 0,
                out,
            };
            let mut path = Vec::new();
            walker.value(&mut path, b, c);
        }
        (Json(b), Json(c)) => {
            // Exact mode: the documents must serialise identically (member order included).
            let (bs, cs) = (b.to_string(), c.to_string());
            if !corr.strings_equal(&bs, &cs) {
                out.push(Difference::new(
                    DifferenceKind::BodyChanged,
                    Location::Body,
                    "$".to_string(),
                    Some(b.clone()),
                    Some(c.clone()),
                    "Response bodies are not byte-for-byte identical (comparison.body is `exact`).".to_string(),
                ));
            }
        }
        (Text(b), Text(c)) => {
            if !corr.strings_equal(b, c) && rules.same_but_for_address(b, c) {
                tally(|t| t.address += 1);
            } else if !corr.strings_equal(b, c) {
                let at = first_difference(b, c);
                out.push(Difference::new(
                    DifferenceKind::BodyChanged,
                    Location::Body,
                    "$".to_string(),
                    Some(Value::String(b.clone())),
                    Some(Value::String(c.clone())),
                    format!("Response text differs starting at line {}, column {}.", at.0, at.1),
                ));
            }
        }
        (Binary(bl, bh), Binary(cl, ch)) => {
            if bh != ch {
                out.push(Difference::new(
                    DifferenceKind::BodyChanged,
                    Location::Body,
                    "$".to_string(),
                    Some(Value::String(format!("<{bl} bytes, sha256:{bh}>"))),
                    Some(Value::String(format!("<{cl} bytes, sha256:{ch}>"))),
                    format!("Binary response changed ({bl} bytes in baseline, {cl} bytes in candidate)."),
                ));
            }
        }
        (b, c) => {
            let describe = |body: &ObservedBody| match body {
                Empty => "an empty body",
                Json(_) => "JSON",
                Text(_) => "non-JSON text",
                Binary(..) => "binary data",
            };
            let to_value = |body: &ObservedBody| match body {
                Empty => None,
                Json(v) => Some(v.clone()),
                Text(t) => Some(Value::String(t.clone())),
                Binary(len, hash) => Some(Value::String(format!("<{len} bytes, sha256:{hash}>"))),
            };
            let kind = if matches!(b, Empty) || matches!(c, Empty) {
                DifferenceKind::BodyChanged
            } else {
                DifferenceKind::BodyFormatChanged
            };
            out.push(Difference::new(
                kind,
                Location::Body,
                "$".to_string(),
                to_value(b),
                to_value(c),
                format!("Baseline returned {}; candidate returned {}.", describe(b), describe(c)),
            ));
        }
    }
}

/// What the identity map says about two strings that differ, with the baseline's own address
/// first rewritten as the candidate's (a link is both an address and an identifier).
fn identity_judgement(rules: &CompiledComparison, baseline: &str, candidate: &str, named: bool, count: bool) -> Judgement {
    let Some(identity) = &rules.identity else {
        return Judgement::Unknown;
    };
    let count = count && recording();
    match identity.judge_text(baseline, candidate, named, count) {
        Judgement::Unknown => match rules.in_candidate_terms(baseline) {
            Some(rewritten) if rewritten != baseline => identity.judge_text(&rewritten, candidate, named, count),
            _ => Judgement::Unknown,
        },
        other => other,
    }
}

/// Compares two JSON documents (used directly by tests and by the nondeterminism check).
pub fn compare_json(baseline: &Value, candidate: &Value, rules: &CompiledComparison, corr: &Correlation) -> Vec<Difference> {
    let mut out = Vec::new();
    let mut walker = Walker {
        rules,
        corr,
        seen: Seen {
            run: None,
            stored: false,
            exact: None,
        },
        probe: false,
        lenient: false,
        separate: 0,
        unsettled: 0,
        out: &mut out,
    };
    walker.value(&mut Vec::new(), baseline, candidate);
    out
}

// ───────────────────────────── the walker ─────────────────────────────

/// What is known about the two answers beyond their values.
#[derive(Clone, Copy)]
struct Seen<'a> {
    /// The run the two answers were observed in: its span on each clock, what was sent.
    run: Option<InRun<'a>>,
    /// The values are compared as stored ones: none is taken to be a reading of a clock made
    /// while answering. (What an [`InRunReading`] is, if asking again shows that.)
    stored: bool,
    /// The numbers each answer writes with more digits than a float holds (baseline, candidate).
    exact: Option<(&'a ExactNumbers, &'a ExactNumbers)>,
}

struct Walker<'a> {
    rules: &'a CompiledComparison,
    corr: &'a Correlation,
    seen: Seen<'a>,
    /// Probe mode stops at the first difference (used for equality tests).
    probe: bool,
    /// A probe that does not count two clocks a moment apart as a difference. Used to align
    /// the elements of two lists: the same element with each environment's own time in it is
    /// still the same element. The pair is then walked for real, and the times are reported.
    lenient: bool,
    /// How many enclosing objects are one resource under a different identifier on each side.
    separate: usize,
    /// How many enclosing objects are resources whose identifiers differ and are not paired.
    unsettled: usize,
    out: &'a mut Vec<Difference>,
}

const ALIGNMENT_BUDGET: usize = 250_000;

impl Walker<'_> {
    fn done(&self) -> bool {
        self.probe && !self.out.is_empty()
    }

    fn push(&mut self, kind: DifferenceKind, path: &[PathElem], baseline: Option<&Value>, candidate: Option<&Value>, message: String) {
        let mut difference = Difference::new(kind, Location::Body, render(path), baseline.cloned(), candidate.cloned(), message);
        // Inside a resource whose identifiers differ and are not paired, nothing says the two
        // sides are the same resource. A difference between two different resources is not a
        // change, so whatever differs here is as unsettled as the resource is.
        if self.unsettled > 0 {
            difference.unsettled = Some(Unsettled::Identity);
            difference.unresolved_identity = true;
            difference.message.push_str(" This is inside a resource whose identifiers differ and could not be paired, so it may be a difference between two different resources.");
        }
        self.out.push(difference);
    }

    fn equal(&self, path: &mut Vec<PathElem>, b: &Value, c: &Value) -> bool {
        self.probes_equal(path, b, c, self.lenient)
    }

    /// [`Self::equal`], not counting two clocks a moment apart as a difference.
    fn same_but_for_clocks(&self, path: &mut Vec<PathElem>, b: &Value, c: &Value) -> bool {
        self.probes_equal(path, b, c, true)
    }

    fn probes_equal(&self, path: &mut Vec<PathElem>, b: &Value, c: &Value, lenient: bool) -> bool {
        let mut scratch = Vec::new();
        let mut probe = Walker {
            rules: self.rules,
            corr: self.corr,
            seen: self.seen,
            probe: true,
            lenient,
            separate: self.separate,
            unsettled: self.unsettled,
            out: &mut scratch,
        };
        probe.value(path, b, c);
        scratch.is_empty()
    }

    fn value(&mut self, path: &mut Vec<PathElem>, b: &Value, c: &Value) {
        if self.done() || self.rules.ignore.matches(path) {
            return;
        }
        let secret_named = matches!(path.last(), Some(PathElem::Key(key)) if crate::redact::is_default_sensitive_field(key));
        // The member this value is under (for an element of a list, the list's member).
        let key: Option<&str> = path.iter().rev().find_map(|elem| match elem {
            PathElem::Key(key) => Some(key.as_str()),
            PathElem::Index(_) => None,
        });
        let key = key.map(str::to_string);
        let key = key.as_deref();
        let comparable = !b.is_null() && !c.is_null() && type_name(b) == type_name(c);
        // A rule a person approved for this operation and this location.
        if let Some((id, kind, seconds)) = self.rules.approved_at(path) {
            use crate::rules::RuleKind;
            // A rule about a value settles two scalars. Applied to an object or a list (an
            // operation that answers differently for other input) it settles nothing.
            let scalars = !b.is_object() && !b.is_array() && !c.is_object() && !c.is_array();
            let settled = scalars
                && match kind {
                    RuleKind::Volatile => {
                        comparable
                            && self.rules.format_at(path).map_or(true, |format| {
                                crate::rules::format_of(b).as_deref() == Some(format)
                                    && crate::rules::format_of(c).as_deref() == Some(format)
                            })
                    }
                    RuleKind::Secret => comparable,
                    // Two times written the same way as text, in the format the rule was accepted
                    // for, no further apart than its allowance. A number is never settled by a
                    // clock rule: one that is wrong by one would be settled with it.
                    RuleKind::Clock => {
                        b.is_string()
                            && c.is_string()
                            && self.rules.format_at(path).map_or(true, |format| {
                                [b, c]
                                    .iter()
                                    .all(|v| read_time(v, key).is_some_and(|read| read.format.name() == format))
                            })
                            && apart(b, c, key).is_some_and(|gap| gap <= seconds as f64)
                    }
                    // Two times written the same way; how far apart is not compared.
                    RuleKind::RecordedTime => comparable && apart(b, c, key).is_some(),
                    RuleKind::Unordered | RuleKind::NaturalKey => false,
                };
            if settled {
                // Two readings of two clocks that coincide this once are settled by the rule
                // all the same: without it they would not have been called equal.
                let decided = b != c || (kind == RuleKind::Clock && self.taken_in_run(b, c, key).is_some());
                if decided && !self.probe {
                    let id = id.to_string();
                    tally(|t| *t.approved.entry(id).or_default() += 1);
                }
                return;
            }
        }
        // `normalize: [secrets]` in the configuration: compared by presence and type.
        if self.rules.secrets_by_presence && comparable && secret_named {
            if b != c && !self.probe {
                tally(|t| t.secrets += 1);
            }
            return;
        }
        // Otherwise two different secrets are two different values. Each environment issues
        // its own, so this is not called a change; and no rule says it is not one, so it is
        // not called a match. Redaction, which happens whatever is compared, has no say in it.
        if secret_named && comparable && b != c && matches!(b, Value::String(_) | Value::Number(_)) {
            let message = format!(
                "`{}` is named as a secret and has a different value in each environment. Each environment normally issues its own, which cannot be told from a change here.",
                render(path)
            );
            self.unsettle(path, b, c, Unsettled::Secret, message);
            return;
        }
        match (b, c) {
            (Value::Null, Value::Null) => {}
            (Value::Bool(x), Value::Bool(y)) => {
                if x != y {
                    let message = format!("`{}` changed from {x} to {y}.", render(path));
                    self.push(DifferenceKind::ValueChanged, path, Some(b), Some(c), message);
                }
            }
            (Value::Number(x), Value::Number(y)) => self.number(path, b, c, x, y),
            (Value::String(x), Value::String(y)) => {
                if self.corr.strings_equal(x, y) {
                    let reading = if x == y { self.taken_in_run(b, c, key) } else { None };
                    if let Some(reading) = reading {
                        // The same reading on both sides, perhaps of two clocks: a coincidence.
                        self.coincides(path, b, c, key, reading);
                    } else if x == y && !self.probe && self.rules.points_at_baseline(x) {
                        tally(|t| t.points_at_baseline.push(render(path)));
                    } else if x != y && !self.probe {
                        tally(|t| t.created += 1);
                    }
                } else if self.same_moment(x, y) {
                    // `normalize: [clock]` in the configuration.
                    if !self.probe {
                        tally(|t| t.clock += 1);
                    }
                } else if self.rules.same_but_for_address(x, y) {
                    if let Some(reading) = self.taken_in_run(b, c, key) {
                        // The same text but for each environment's own address, with a time
                        // inside it that lies within the run on both sides.
                        self.coincides(path, b, c, key, reading);
                    } else if !self.probe {
                        tally(|t| t.address += 1);
                    }
                } else if self.separate > 0 && self.rules.resource_times && self.both_past(b, c, key) {
                    // `normalize: [resource_times]` in the configuration.
                    if !self.probe {
                        tally(|t| t.resource_times += 1);
                    }
                } else if let Some(seconds) = self.a_moment_apart(b, c, key) {
                    let named = apart(b, c, key).is_some();
                    let reading = self.taken_in_run(b, c, key);
                    let message = match reading {
                        Some(reading) => format!(
                            "`{}` holds, on each side, {} {WITHIN_RUN} ({} / {}, {} apart). {IN_RUN_OR_JUST_BEFORE}{}",
                            render(path),
                            reading.what(),
                            quote(x),
                            quote(y),
                            gap_text(seconds),
                            if named { "" } else { reading.no_rule() }
                        ),
                        None => format!(
                            "`{}` holds two timestamps {} apart ({} / {}). Two environments that each recorded the same event with their own clocks look like this, and so does a timestamp that is slightly wrong.",
                            render(path),
                            gap_text(seconds),
                            quote(x),
                            quote(y)
                        ),
                    };
                    self.unsettle(path, b, c, if named { Unsettled::Clock } else { Unsettled::NumericTime }, message);
                    if reading.is_some() {
                        self.note_reading(path, b, c);
                    }
                } else if self.separate > 0 && apart(b, c, key).is_some() {
                    // Whether the two times are past or still to come is not asked: the answer
                    // to that changes with the hour the comparison is made at, and the same two
                    // answers must be given the same outcome whenever they are compared.
                    let message = format!(
                        "`{}` holds a different time in each environment ({} / {}), on a resource that each environment holds its own copy of. Each copy has its own history, which cannot be told from a wrong time here; a time the application works out (an expiry, a schedule) that differs like this would be a change, and nothing here says which of the two this is.",
                        render(path),
                        quote(x),
                        quote(y)
                    );
                    self.unsettle(path, b, c, Unsettled::RecordedTime, message);
                } else {
                    match identity_judgement(self.rules, x, y, self.identifier_named(path), !self.probe) {
                        Judgement::Same => {
                            if !self.probe {
                                tally(|t| t.identity += 1);
                            }
                        }
                        Judgement::Different(why) => {
                            let message = format!("`{}` refers to a different resource: {why}.", render(path));
                            self.push(DifferenceKind::ValueChanged, path, Some(b), Some(c), message);
                        }
                        Judgement::Unresolved => self.unresolved(path, b, c),
                        Judgement::Unknown => {
                            let mut message = format!("`{}` changed from {} to {}.", render(path), quote(x), quote(y));
                            message.push_str(&self.time_note(path, b, c, key));
                            self.push(DifferenceKind::ValueChanged, path, Some(b), Some(c), message);
                        }
                    }
                }
            }
            (Value::Array(x), Value::Array(y)) => self.array(path, x, y),
            (Value::Object(x), Value::Object(y)) => self.object(path, x, y),
            _ => {
                if self.corr.scalars_paired(b, c) {
                    return;
                }
                let (bt, ct) = (type_name(b), type_name(c));
                if b.is_null() || c.is_null() {
                    let message = format!("`{}` changed from {} to {}.", render(path), preview(b), preview(c));
                    self.push(DifferenceKind::ValueChanged, path, Some(b), Some(c), message);
                } else {
                    let message = format!(
                        "`{}` changed type from {bt} to {ct} ({} → {}).",
                        render(path),
                        preview(b),
                        preview(c)
                    );
                    self.push(DifferenceKind::TypeChanged, path, Some(b), Some(c), message);
                }
            }
        }
    }

    fn number(&mut self, path: &[PathElem], b: &Value, c: &Value, x: &serde_json::Number, y: &serde_json::Number) {
        let key = path.iter().rev().find_map(|elem| match elem {
            PathElem::Key(key) => Some(key.as_str()),
            PathElem::Index(_) => None,
        });
        // Integers are compared exactly; anything else numerically.
        let exact_equal = match (x.as_i64(), y.as_i64(), x.as_u64(), y.as_u64()) {
            (Some(a), Some(b), _, _) => Some(a == b),
            (_, _, Some(a), Some(b)) => Some(a == b),
            _ => None,
        };
        let (xf, yf) = (x.as_f64().unwrap_or(f64::NAN), y.as_f64().unwrap_or(f64::NAN));
        // Two numbers written with more digits than a float holds are the same float and may
        // still be two different numbers: those are compared as they were written.
        // Numbers that a float does not hold as they were written are compared as they were
        // written, whatever floats they were read into.
        let written = if exact_equal.is_none() {
            self.as_written(path, x, y, xf, yf)
        } else {
            AsWritten::FloatsDecide
        };
        let same = match written {
            AsWritten::Same => true,
            AsWritten::Apart(..) => false,
            AsWritten::FloatsDecide => exact_equal == Some(true) || (exact_equal.is_none() && xf == yf),
        };
        if same {
            // The same reading on both sides, perhaps of two clocks: a coincidence.
            if let Some(reading) = self.taken_in_run(b, c, key) {
                self.coincides(path, b, c, key, reading);
            }
            return;
        }
        if let AsWritten::Apart(was, now) = written {
            let message = format!(
                "`{}` changed from {was} to {now}. A 64-bit float does not hold both exactly, so they were compared digit for digit as written; the values shown beside this message are rounded.",
                render(path),
            );
            self.push(DifferenceKind::ValueChanged, path, Some(b), Some(c), message);
            return;
        }
        let delta = yf - xf;
        let (abs_tol, rel_tol) = self.rules.tolerance(path);
        let magnitude = xf.abs().max(yf.abs());
        // Two distinct integers can collapse to the same f64; that is still a difference.
        let representable = delta != 0.0;
        if representable && (delta.abs() <= abs_tol || (rel_tol > 0.0 && delta.abs() <= rel_tol * magnitude)) {
            return;
        }
        if self.corr.scalars_paired(b, c) {
            return;
        }
        // Two numbers that are times a moment apart: under a member named as a time, both
        // plausible as a count since 1970 in the same unit; or, under any name, each a reading
        // of its own environment's clock taken during this run. Two clocks, or a time that is
        // slightly wrong. An identifier is judged as one, below.
        if let Some(seconds) = self.a_moment_apart(b, c, key).filter(|_| !self.identifier_named(path)) {
            let in_run = self.taken_in_run(b, c, key).is_some();
            let message = if in_run {
                format!(
                    "`{}` holds, on each side, a time {WITHIN_RUN} ({x} / {y}, {} apart, counted since 1970). {IN_RUN_OR_JUST_BEFORE}{}",
                    render(path),
                    gap_text(seconds),
                    self.by_hand(path, b)
                )
            } else {
                format!(
                    "`{}` holds two times {} apart ({x} / {y}, counted since 1970). Two environments that each recorded the same event with their own clocks look like this, and so does a time that is slightly wrong.{}",
                    render(path),
                    gap_text(seconds),
                    self.by_hand(path, b)
                )
            };
            self.unsettle(path, b, c, Unsettled::NumericTime, message);
            if in_run {
                self.note_reading(path, b, c);
            }
            return;
        }
        if let Some(identity) = self.rules.identity.as_ref().filter(|_| self.identifier_named(path)) {
            match identity.judge(b, c, true, recording() && !self.probe) {
                Judgement::Same => {
                    if !self.probe {
                        tally(|t| t.identity += 1);
                    }
                    return;
                }
                Judgement::Different(why) => {
                    let message = format!("`{}` refers to a different resource: {why}.", render(path));
                    self.push(DifferenceKind::ValueChanged, path, Some(b), Some(c), message);
                    return;
                }
                Judgement::Unresolved => {
                    self.unresolved(path, b, c);
                    return;
                }
                Judgement::Unknown => {}
            }
        }
        let mut message = if representable {
            format!("`{}` changed from {x} to {y} (Δ {}).", render(path), format_delta(delta))
        } else {
            format!("`{}` changed from {x} to {y}.", render(path))
        };
        if !representable {
        } else if abs_tol > 0.0 || rel_tol > 0.0 {
            let mut parts = Vec::new();
            if abs_tol > 0.0 {
                parts.push(format!("±{abs_tol}"));
            }
            if rel_tol > 0.0 {
                parts.push(format!("±{}%", rel_tol * 100.0));
            }
            message.push_str(&format!(" Outside the configured tolerance of {}.", parts.join(" / ")));
        } else if exact_equal.is_none() && delta.abs() <= 1e-9 * magnitude.max(1.0) {
            // Two whole numbers that differ are two different numbers, however large.
            message.push_str(" This looks like floating-point noise; a numeric tolerance would absorb it.");
        }
        if !self.identifier_named(path) {
            message.push_str(&self.time_note(path, b, c, key));
        }
        let mut diff = Difference::new(
            DifferenceKind::ValueChanged,
            Location::Body,
            render(path),
            Some(b.clone()),
            Some(c.clone()),
            message,
        );
        if representable {
            diff.delta = Some(delta);
        }
        self.out.push(diff);
    }

    /// Two numbers that are not both whole numbers that fit in 64 bits (those are compared
    /// exactly before this), where a float does not hold at least one of them as it was
    /// written: whether the two wrote the same number. `1e22` and `10000000000000000000000`
    /// are the same number; `9007199254740993` and `9007199254740992.0` are not, whatever
    /// floats they are read into. Two that differ within a configured tolerance are the same.
    fn as_written(&self, path: &[PathElem], x: &serde_json::Number, y: &serde_json::Number, xf: f64, yf: f64) -> AsWritten {
        // Beyond this a float no longer holds every whole number.
        const EXACT: u64 = 1 << 53;
        let whole = |n: &serde_json::Number| n.is_i64() || n.is_u64();
        let beyond = |n: &serde_json::Number| n.as_i64().map(i64::unsigned_abs).or(n.as_u64()).is_some_and(|size| size > EXACT);
        let (base, cand) = match self.seen.exact {
            Some((base, cand)) => (Some(base), Some(cand)),
            None => (None, None),
        };
        let kept = |numbers: Option<&ExactNumbers>, float: f64| numbers.is_some_and(|numbers| !numbers.at(float).is_empty());
        let (kept_b, kept_c) = (kept(base, xf), kept(cand, yf));
        // Two numbers that floats hold as they were written: the floats decide. So they do
        // between a whole number and a float that are not the same float to begin with.
        if !(kept_b || kept_c || ((beyond(x) || beyond(y)) && xf == yf)) {
            return AsWritten::FloatsDecide;
        }
        let at = render(path);
        // The location is the baseline's. Through a list the candidate's element may sit at
        // another index, so there a number is only taken from its location when the answer
        // holds no other number of the same float.
        let indexed = path.iter().any(|elem| matches!(elem, PathElem::Index(_)));
        let side = |numbers: Option<&ExactNumbers>, n: &serde_json::Number, float: f64, indexed: bool| -> Option<String> {
            if whole(n) {
                return ExactNumbers::canonical(&n.to_string());
            }
            match numbers.map(|numbers| numbers.written_at(&at, float, indexed)) {
                Some(Written::Kept(exact)) => Some(exact),
                Some(Written::Unknown) => None,
                // Written within what a float holds: the float says what was written.
                Some(Written::Short) | None => ExactNumbers::canonical(&if float.fract() == 0.0 && float.abs() < 1.8e19 {
                    format!("{float:.0}")
                } else {
                    n.to_string()
                }),
            }
        };
        // Where the exact figure is not at hand: the same float, so no further apart than a
        // float can tell.
        let mut apart = xf.abs() * f64::EPSILON;
        let (was, now) = match (side(base, x, xf, false), side(cand, y, yf, indexed)) {
            (Some(was), Some(now)) if was == now => return AsWritten::Same,
            (Some(was), Some(now)) => {
                apart = ExactNumbers::apart(&was, &now).unwrap_or(if xf == yf { apart } else { (xf - yf).abs() });
                (ExactNumbers::shown(&was), ExactNumbers::shown(&now))
            }
            // Which of several numbers of this float the candidate's element holds is not
            // known: where the floats are the same, the two answers are compared by the
            // numbers they hold for it.
            _ if xf == yf => match base.zip(cand).and_then(|(base, cand)| ExactNumbers::differ(base, cand, xf)) {
                Some((was, now)) => (was.unwrap_or_else(|| x.to_string()), now.unwrap_or_else(|| y.to_string())),
                None => return AsWritten::Same,
            },
            _ => return AsWritten::FloatsDecide,
        };
        // A configured tolerance covers them as it covers any two numbers.
        let (absolute, relative) = self.rules.tolerance(path);
        if (absolute > 0.0 && apart <= absolute) || (relative > 0.0 && apart <= relative * xf.abs().max(yf.abs())) {
            return AsWritten::Same;
        }
        AsWritten::Apart(was, now)
    }

    /// Whether the member at `path` is named as holding an identifier (`id`, `owner_id`, an
    /// element of `role_ids`).
    fn identifier_named(&self, path: &[PathElem]) -> bool {
        let Some(identity) = &self.rules.identity else { return false };
        path.iter()
            .rev()
            .find_map(|elem| match elem {
                PathElem::Key(key) => Some(key),
                PathElem::Index(_) => None,
            })
            .is_some_and(|key| crate::identity::identifier_named(key, identity.fields()))
    }

    /// Two identifiers that differ, with nothing established about either.
    fn unresolved(&mut self, path: &[PathElem], b: &Value, c: &Value) {
        let message = format!(
            "`{}` holds a different identifier in each environment ({} / {}), and nothing establishes whether they name the same resource.",
            render(path),
            preview(b),
            preview(c)
        );
        self.unsettle(path, b, c, Unsettled::Identity, message);
    }

    /// Reports a difference that is neither called a change nor treated as equal.
    fn unsettle(&mut self, path: &[PathElem], b: &Value, c: &Value, why: Unsettled, message: String) {
        // Aligning the elements of two lists: two clocks a moment apart do not make two
        // elements different ones.
        if self.lenient && matches!(why, Unsettled::Clock | Unsettled::NumericTime) {
            return;
        }
        self.push(DifferenceKind::ValueChanged, path, Some(b), Some(c), message);
        if let Some(last) = self.out.last_mut() {
            last.unsettled = Some(why);
            last.unresolved_identity = why == Unsettled::Identity;
        }
    }

    /// Two servers handling the same request stamp it with their own clocks. Timestamps
    /// that are both valid, written the same way and no further apart than the configured skew
    /// are the same moment.
    fn same_moment(&self, x: &str, y: &str) -> bool {
        let Some(skew) = self.rules.clock_skew else { return false };
        apart(&Value::String(x.to_string()), &Value::String(y.to_string()), None).is_some_and(|gap| gap <= skew)
    }

    /// The two values as times that lie within this run on each environment's own clock: both
    /// are times written the same way, and each lies between the start of the run and the
    /// moment of its own answer, on the clock of the server that gave it ([`RunSpan`]). That
    /// is evidence about each value by itself. It does not depend on the other side's value,
    /// so it is the same whether or not the two happen to coincide.
    ///
    /// The member's name plays no part, except that an identifier is never read as a clock.
    /// Nor is a time that the request itself carried under that member (the run's own
    /// `{{$now}}`, a date in the body that the answer repeats): that one came from the
    /// request, not from the server. A time inside a longer text (`W/"1795951736123"`) is
    /// read where the two texts are otherwise the same.
    fn taken_in_run(&self, b: &Value, c: &Value, key: Option<&str>) -> Option<Reading> {
        let run = self.seen.run.filter(|_| !self.seen.stored)?;
        let reading = match (read_any(b), read_any(c)) {
            (Some(x), Some(y)) => (x.format == y.format && x.spelling == y.spelling && run.spans.0.holds(&x) && run.spans.1.holds(&y))
                .then(|| Reading {
                    gap: (x.at - y.at).as_seconds_f64().abs(),
                    within_text: false,
                }),
            (None, None) => match (b, c) {
                (Value::String(x), Value::String(y)) if may_hold_a_time(x) && may_hold_a_time(y) => {
                    // A text that names the baseline's own address is read as the candidate
                    // would write it.
                    let rewritten = self.rules.in_candidate_terms(x);
                    within_text(rewritten.as_deref().unwrap_or(x), y, run.spans).map(|gap| Reading { gap, within_text: true })
                }
                _ => None,
            },
            _ => None,
        }?;
        let fields = self.rules.identity.as_ref().map(|identity| identity.fields()).unwrap_or_default();
        if key.is_some_and(|key| crate::identity::identifier_named(key, fields)) {
            return None;
        }
        let carried = |value: &Value, sent: &str| {
            let named = key.is_some_and(|key| sent.contains(&format!("\"{key}\"")) || sent.contains(&format!("{key}=")));
            named
                && match value {
                    Value::String(text) => sent.contains(text.trim()),
                    other => sent.contains(&other.to_string()),
                }
        };
        if carried(b, run.sent.0) || carried(c, run.sent.1) {
            return None;
        }
        Some(reading)
    }

    /// How far apart two differing values are, in seconds, when they are two times written
    /// the same way and no more than a moment apart: two times the engine reads as such
    /// (by their format, or as a number under a member named as a time), or two times that
    /// lie within this run on each environment's clock, under any name.
    fn a_moment_apart(&self, b: &Value, c: &Value, key: Option<&str>) -> Option<f64> {
        apart(b, c, key)
            .or_else(|| self.taken_in_run(b, c, key).map(|reading| reading.gap))
            .filter(|gap| *gap <= CLOCK_ALLOWANCE)
    }

    /// Two equal values that lie within this run on each environment's clock. If each
    /// environment took its own while answering they are equal by coincidence: the next run,
    /// with a tick of a clock between the two answers, has them differ. So the location is
    /// reported in every run, neither as a change nor as a match, unless asking again shows
    /// that both environments hold the value ([`InRunReading`]).
    fn coincides(&mut self, path: &[PathElem], b: &Value, c: &Value, key: Option<&str>, reading: Reading) {
        if self.lenient {
            return;
        }
        let text = matches!(b, Value::String(_));
        // A person already said how this location is compared.
        if text && !reading.within_text && self.rules.clock_skew.is_some() {
            if !self.probe {
                tally(|t| t.clock += 1);
            }
            return;
        }
        if !text && self.tolerant(path) {
            return;
        }
        let rule = text && read_time(b, key).is_some();
        let advice = match (text, rule) {
            (true, true) => String::new(),
            (true, false) => reading.no_rule().to_string(),
            (false, _) => self.by_hand(path, b),
        };
        let message = format!(
            "`{}` holds, on each side, {} {WITHIN_RUN} ({} on both sides this time). {IN_RUN_OR_JUST_BEFORE} If each environment takes its own, the two are equal only when both do so within the same tick of their clocks, so this match is not counted as one.{advice}",
            render(path),
            reading.what(),
            preview(b),
        );
        self.unsettle(path, b, c, if rule { Unsettled::Clock } else { Unsettled::NumericTime }, message);
        self.note_reading(path, b, c);
    }

    /// Notes, for the difference just reported at `path` because both values lie within the
    /// run, what the two values are if they are stored ones, what comparing them as such
    /// settles, and whether the run can have made the environments record them
    /// ([`InRunReading`]).
    fn note_reading(&mut self, path: &[PathElem], b: &Value, c: &Value) {
        if self.probe || self.lenient || !IN_RUN.with(|cell| cell.borrow().is_some()) {
            return;
        }
        let mut otherwise = Vec::new();
        let ((), settled) = apart_from_the_report(|| {
            let mut walker = Walker {
                rules: self.rules,
                corr: self.corr,
                seen: Seen { stored: true, ..self.seen },
                probe: false,
                lenient: false,
                separate: self.separate,
                unsettled: self.unsettled,
                out: &mut otherwise,
            };
            walker.value(&mut path.to_vec(), b, c);
        });
        let recorded_in_run = self
            .seen
            .run
            .is_some_and(|run| recorded_within(b, run.writes.0) && recorded_within(c, run.writes.1));
        let reading = InRunReading {
            path: render(path),
            if_stored: otherwise.into_iter().next(),
            settled,
            recorded_in_run,
        };
        IN_RUN.with(|cell| {
            if let Some(noted) = cell.borrow_mut().as_mut() {
                noted.push(reading);
            }
        });
    }

    /// Whether a tolerance is configured for the number at `path`.
    fn tolerant(&self, path: &[PathElem]) -> bool {
        let (absolute, relative) = self.rules.tolerance(path);
        absolute > 0.0 || relative > 0.0
    }

    /// What a person can write for a number that is a time, since no rule is proposed for one.
    fn by_hand(&self, path: &[PathElem], value: &Value) -> String {
        let allowance = match read_any(value).map(|read| read.format) {
            Some(TimeFormat::EpochMillis) => "60000",
            Some(TimeFormat::EpochMicros) => "60000000",
            Some(TimeFormat::EpochNanos) => "60000000000",
            _ => "60",
        };
        let approved = self
            .rules
            .approved_at(path)
            .filter(|(_, kind, _)| *kind == crate::rules::RuleKind::Clock)
            .map(|(id, _, _)| format!(" The approved `clock` rule {id} names this location and does not apply to it: a clock rule settles times written as text."))
            .unwrap_or_default();
        format!(
            " No rule is proposed for a number: a rule that allowed for two clocks would also hide a number that is wrong by one.{approved} If this is each environment's own clock, a tolerance can be written by hand: `comparison.tolerances: [{{ path: \"{}\", absolute: {allowance} }}]`.",
            crate::runner::generalise(&render(path))
        )
    }

    /// Two times written the same way, both at or before the moment of their own answer on the
    /// clock of the server that gave it. Without the span of a run there is no clock to judge
    /// by, and nothing is called past. Asked only where a person switched on
    /// `normalize: [resource_times]`, which is defined for times in the past; nothing that is
    /// decided without that setting depends on it.
    fn both_past(&self, b: &Value, c: &Value, key: Option<&str>) -> bool {
        let Some((span_b, span_c)) = self.seen.run.map(|run| run.spans) else {
            return false;
        };
        match (read_time(b, key), read_time(c, key)) {
            (Some(x), Some(y)) => x.format == y.format && x.spelling == y.spelling && span_b.past(&x) && span_c.past(&y),
            _ => false,
        }
    }

    /// For two values reported as a plain change: what is known about them as times.
    fn time_note(&self, path: &[PathElem], b: &Value, c: &Value, key: Option<&str>) -> String {
        let (Some(x), Some(y)) = (read_time(b, key), read_time(c, key)) else {
            return String::new();
        };
        if x.format != y.format || x.spelling != y.spelling {
            return format!(
                " Both are times, written differently ({} / {}): how a time is written is part of the answer, whatever moment it names.",
                x.written(),
                y.written()
            );
        }
        let gap = (x.at - y.at).as_seconds_f64().abs();
        let allowed = self
            .rules
            .approved_at(path)
            .filter(|(_, kind, _)| *kind == crate::rules::RuleKind::Clock)
            .map(|(id, _, seconds)| format!("the {seconds} s that the approved `clock` rule {id} allows"))
            .unwrap_or_else(|| format!("the {CLOCK_ALLOWANCE:.0} s that two clocks stamping the same request can explain"));
        format!(" The two times are {} apart, more than {allowed}.", gap_text(gap))
    }

    /// What is established about two objects whose identifiers differ: the same resource, made
    /// separately by each environment (`Same`); or nothing (`Unresolved`).
    fn resource(&self, b: &serde_json::Map<String, Value>, c: &serde_json::Map<String, Value>) -> Option<Judgement> {
        let identity = self.rules.identity.as_ref()?;
        // The member that identifies it, in the baseline's spelling, on both sides.
        let field = crate::identity::id_member(b, identity.fields()).ok().flatten()?;
        match (b.get(field), c.get(field)) {
            (Some(x), Some(y)) if x != y => {
                Some(identity.judge(x, y, true, false)).filter(|j| matches!(j, Judgement::Same | Judgement::Unresolved))
            }
            _ => None,
        }
    }

    fn object(&mut self, path: &mut Vec<PathElem>, b: &serde_json::Map<String, Value>, c: &serde_json::Map<String, Value>) {
        let resource = self.resource(b, c);
        match resource {
            Some(Judgement::Same) => self.separate += 1,
            Some(_) => self.unsettled += 1,
            None => {}
        }
        self.members(path, b, c);
        match resource {
            Some(Judgement::Same) => self.separate -= 1,
            Some(_) => self.unsettled -= 1,
            None => {}
        }
    }

    fn members(&mut self, path: &mut Vec<PathElem>, b: &serde_json::Map<String, Value>, c: &serde_json::Map<String, Value>) {
        for (key, bv) in b {
            if self.done() {
                return;
            }
            path.push(PathElem::Key(key.clone()));
            match c.get(key) {
                Some(cv) => self.value(path, bv, cv),
                None => {
                    if !self.rules.ignore.matches(path) {
                        if bv.is_null() {
                            if self.rules.null_vs_missing == NullMode::Distinct {
                                let message = format!("`{}` is null in the baseline but absent from the candidate.", render(path));
                                self.push(DifferenceKind::NullVsMissing, path, Some(bv), None, message);
                            }
                        } else {
                            let message = format!("`{}` was removed (baseline had {}).", render(path), preview(bv));
                            self.push(DifferenceKind::FieldRemoved, path, Some(bv), None, message);
                        }
                    }
                }
            }
            path.pop();
        }
        for (key, cv) in c {
            if self.done() {
                return;
            }
            if b.contains_key(key) {
                continue;
            }
            path.push(PathElem::Key(key.clone()));
            if !self.rules.ignore.matches(path) {
                if cv.is_null() {
                    if self.rules.null_vs_missing == NullMode::Distinct {
                        let message = format!("`{}` is absent from the baseline but null in the candidate.", render(path));
                        self.push(DifferenceKind::NullVsMissing, path, None, Some(cv), message);
                    }
                } else {
                    let message = format!("`{}` was added ({}).", render(path), preview(cv));
                    self.push(DifferenceKind::FieldAdded, path, None, Some(cv), message);
                }
            }
            path.pop();
        }
    }

    fn array(&mut self, path: &mut Vec<PathElem>, b: &[Value], c: &[Value]) {
        let (mode, key) = self.rules.array_semantics(path);
        // A rule a person approved: this list is a set.
        if let Some((id, crate::rules::RuleKind::Unordered, _)) = self.rules.approved_at(path) {
            // The rule decided something when the two lists differ as lists and are the same
            // as sets. Times inside the elements that lie within the run, or are a moment
            // apart, are left out of both questions: they are reported by the walk below
            // whatever the order, and are not what the rule is about.
            let same = |ordered: bool| {
                let mut found = Vec::new();
                let mut probe = Walker {
                    rules: self.rules,
                    corr: self.corr,
                    seen: self.seen,
                    probe: true,
                    lenient: true,
                    separate: self.separate,
                    unsettled: self.unsettled,
                    out: &mut found,
                };
                let mut at = path.clone();
                if ordered {
                    probe.array_ordered(&mut at, b, c);
                } else {
                    probe.array_unordered(&mut at, b, c);
                }
                found.is_empty()
            };
            let decided = !self.probe && !same(true) && same(false);
            self.array_unordered(path, b, c);
            if decided {
                let id = id.to_string();
                tally(|t| *t.approved.entry(id).or_default() += 1);
            }
            return;
        }
        match (mode, key) {
            (_, Some(key)) => self.array_keyed(path, b, c, key),
            (ArrayMode::Unordered, None) => self.array_unordered(path, b, c),
            (ArrayMode::Ordered, None) => {
                if !self.array_by_identity(path, b, c) {
                    self.array_ordered(path, b, c)
                }
            }
        }
    }

    /// A list of resources of which at least one is known under a different identifier in each
    /// environment is aligned by identity, not by position: the same resource is compared with
    /// itself wherever each side happens to list it. Order is then judged on its own. Returns
    /// `false` when the list is not such a list.
    fn array_by_identity(&mut self, path: &mut Vec<PathElem>, b: &[Value], c: &[Value]) -> bool {
        let Some(identity) = self.rules.identity.clone() else {
            return false;
        };
        if b.is_empty() || c.is_empty() {
            return false;
        }
        let id_of = |item: &Value, field: &str| {
            item.as_object()
                .and_then(|o| o.get(field))
                .filter(|v| v.is_string() || v.is_number())
                .cloned()
        };
        let Some(field) = b
            .first()
            .and_then(Value::as_object)
            .and_then(|first| crate::identity::id_member(first, identity.fields()).ok().flatten())
            .filter(|field| b.iter().chain(c).all(|item| id_of(item, field).is_some()))
        else {
            return false;
        };
        let ids = |items: &[Value]| -> Vec<Value> { items.iter().filter_map(|item| id_of(item, field)).collect() };
        let (ids_b, ids_c) = (ids(b), ids(c));
        if !ids_b.iter().any(|id| identity.counterpart(id).is_some()) {
            // Resources in environments that generate their own identifiers, with nothing
            // saying which is which: there is no telling which element to compare with which.
            // Comparing them by position would report the differences between two different
            // resources as changes.
            let common = ids_b.iter().any(|id| ids_c.contains(id));
            if identity.independent && !common && b.len() == c.len() && b.len() > 1 && ids_b.iter().chain(&ids_c).all(Value::is_string) {
                let message = format!(
                    "`{}` lists {} resources under identifiers that differ between the environments, and nothing establishes which is which, so they were not compared with each other.",
                    render(path),
                    b.len()
                );
                self.unsettle(path, &Value::Array(ids_b), &Value::Array(ids_c), Unsettled::Identity, message);
                return true;
            }
            return false;
        }
        let mut at_c: HashMap<String, usize> = HashMap::new();
        for (j, id) in ids_c.iter().enumerate() {
            at_c.entry(id.to_string()).or_insert(j);
        }
        let mut taken = vec![false; c.len()];
        let mut matched: Vec<(usize, usize)> = Vec::new();
        let mut left_b: Vec<usize> = Vec::new();
        for (i, id) in ids_b.iter().enumerate() {
            let wanted = identity.counterpart(id).unwrap_or(id);
            match at_c.get(&wanted.to_string()).copied().filter(|j| !taken[*j]) {
                // An identifier that is merely equal on both sides is only the same resource
                // when it is known to be shared, or is not a bare number.
                Some(j) if identity.counterpart(id).is_some() || id.is_string() || ids_c[j] == *id => {
                    taken[j] = true;
                    matched.push((i, j));
                }
                _ => left_b.push(i),
            }
        }
        let left_c: Vec<usize> = (0..c.len()).filter(|j| !taken[*j]).collect();
        // A resource that, by its declared key, exists on one side only is missing or new.
        let (gone, left_b): (Vec<usize>, Vec<usize>) = left_b.into_iter().partition(|i| identity.only_here(&ids_b[*i], true));
        let (new, left_c): (Vec<usize>, Vec<usize>) = left_c.into_iter().partition(|j| identity.only_here(&ids_c[*j], false));
        for &i in &gone {
            self.removed(path, i, &b[i]);
        }
        for &j in &new {
            self.added(path, j, &c[j]);
        }
        if left_b.is_empty() && left_c.is_empty() && matched.windows(2).any(|w| w[0].1 > w[1].1) {
            // The same resources, in a different order. Each environment may well list them
            // in the order of identifiers it generated for itself; that is for a person to
            // say (`unordered`), not for the engine to assume.
            let message = format!(
                "`{}` lists the same {} resources in a different order. If order is not part of the contract, compare this array as unordered.",
                render(path),
                b.len()
            );
            self.push(
                DifferenceKind::OrderChanged,
                path,
                Some(&Value::Array(b.to_vec())),
                Some(&Value::Array(c.to_vec())),
                message,
            );
        }
        for (i, j) in matched {
            if self.done() {
                return true;
            }
            self.pair(path, i, &b[i], &c[j]);
        }
        // What identity did not align is compared in the order it appears, when that is
        // unambiguous. Several unpaired resources on each side are not compared with each other.
        if identity.independent && left_b.len() == left_c.len() && left_b.len() > 1 {
            let (shown_b, shown_c): (Vec<Value>, Vec<Value>) = (
                left_b.iter().map(|i| ids_b[*i].clone()).collect(),
                left_c.iter().map(|j| ids_c[*j].clone()).collect(),
            );
            let message = format!(
                "`{}` holds {} resources whose identifiers differ between the environments and could not be paired, so they were not compared with each other.",
                render(path),
                left_b.len()
            );
            self.unsettle(path, &Value::Array(shown_b), &Value::Array(shown_c), Unsettled::Identity, message);
            return true;
        }
        let common = left_b.len().min(left_c.len());
        for k in 0..common {
            self.pair(path, left_b[k], &b[left_b[k]], &c[left_c[k]]);
        }
        for &i in &left_b[common..] {
            self.removed(path, i, &b[i]);
        }
        for &j in &left_c[common..] {
            self.added(path, j, &c[j]);
        }
        true
    }

    fn removed(&mut self, path: &mut Vec<PathElem>, index: usize, value: &Value) {
        path.push(PathElem::Index(index));
        if !self.rules.ignore.matches(path) {
            let message = format!("Element `{}` was removed ({}).", render(path), preview(value));
            self.push(DifferenceKind::ElementRemoved, path, Some(value), None, message);
        }
        path.pop();
    }

    fn added(&mut self, path: &mut Vec<PathElem>, index: usize, value: &Value) {
        path.push(PathElem::Index(index));
        if !self.rules.ignore.matches(path) {
            let message = format!("Element `{}` was added ({}).", render(path), preview(value));
            self.push(DifferenceKind::ElementAdded, path, None, Some(value), message);
        }
        path.pop();
    }

    fn pair(&mut self, path: &mut Vec<PathElem>, index: usize, b: &Value, c: &Value) {
        path.push(PathElem::Index(index));
        self.value(path, b, c);
        path.pop();
    }

    fn array_ordered(&mut self, path: &mut Vec<PathElem>, b: &[Value], c: &[Value]) {
        if b.len() == c.len() {
            // Same length: detect a pure reordering first, it reads far better than N value changes.
            if b.len() > 1 && b.len() * c.len() <= ALIGNMENT_BUDGET {
                let mismatched = (0..b.len()).any(|i| {
                    path.push(PathElem::Index(i));
                    let eq = self.equal(path, &b[i], &c[i]);
                    path.pop();
                    !eq
                });
                if !mismatched {
                    return;
                }
                // Whether the elements are in another order is judged without counting two
                // clocks a moment apart: an element with each environment's own time in it is
                // the same element wherever it is listed.
                let in_place = (0..b.len()).all(|i| {
                    path.push(PathElem::Index(i));
                    let same = self.same_but_for_clocks(path, &b[i], &c[i]);
                    path.pop();
                    same
                });
                if let Some(pairs) = (!in_place).then(|| self.permutation(path, b, c)).flatten() {
                    let message = format!(
                        "`{}` contains the same {} elements in a different order. If order is not part of the contract, compare this array as unordered.",
                        render(path),
                        b.len()
                    );
                    self.push(
                        DifferenceKind::OrderChanged,
                        path,
                        Some(&Value::Array(b.to_vec())),
                        Some(&Value::Array(c.to_vec())),
                        message,
                    );
                    // The times inside them are still reported, each as what it is.
                    for (i, j) in pairs {
                        if self.done() {
                            return;
                        }
                        self.pair(path, i, &b[i], &c[j]);
                    }
                    return;
                }
            }
            for i in 0..b.len() {
                if self.done() {
                    return;
                }
                self.pair(path, i, &b[i], &c[i]);
            }
            return;
        }
        if b.len() * c.len() > ALIGNMENT_BUDGET || b.is_empty() || c.is_empty() {
            let common = b.len().min(c.len());
            for i in 0..common {
                self.pair(path, i, &b[i], &c[i]);
            }
            for (i, v) in b.iter().enumerate().skip(common) {
                self.removed(path, i, v);
            }
            for (i, v) in c.iter().enumerate().skip(common) {
                self.added(path, i, v);
            }
            return;
        }
        // Different lengths: align on the longest common subsequence so one
        // inserted element does not make every later element look changed.
        let (n, m) = (b.len(), c.len());
        let mut eq = vec![false; n * m];
        for i in 0..n {
            for j in 0..m {
                path.push(PathElem::Index(i));
                eq[i * m + j] = self.same_but_for_clocks(path, &b[i], &c[j]);
                path.pop();
            }
        }
        let mut lcs = vec![0u32; (n + 1) * (m + 1)];
        for i in (0..n).rev() {
            for j in (0..m).rev() {
                lcs[i * (m + 1) + j] = if eq[i * m + j] {
                    lcs[(i + 1) * (m + 1) + j + 1] + 1
                } else {
                    lcs[(i + 1) * (m + 1) + j].max(lcs[i * (m + 1) + j + 1])
                };
            }
        }
        let (mut i, mut j) = (0, 0);
        let (mut gap_b, mut gap_c): (Vec<usize>, Vec<usize>) = (Vec::new(), Vec::new());
        loop {
            let matched = i < n && j < m && eq[i * m + j];
            if matched || (i >= n && j >= m) {
                // Flush the gap: pair up what we can, report the rest.
                let common = gap_b.len().min(gap_c.len());
                for k in 0..common {
                    self.pair(path, gap_b[k], &b[gap_b[k]], &c[gap_c[k]]);
                }
                for &bi in &gap_b[common..] {
                    self.removed(path, bi, &b[bi]);
                }
                for &cj in &gap_c[common..] {
                    self.added(path, cj, &c[cj]);
                }
                gap_b.clear();
                gap_c.clear();
                if !matched {
                    break;
                }
                // Aligned as the same element; a time inside it that is each environment's
                // own is reported by walking the pair.
                self.pair(path, i, &b[i], &c[j]);
                i += 1;
                j += 1;
                continue;
            }
            if j >= m || (i < n && lcs[(i + 1) * (m + 1) + j] >= lcs[i * (m + 1) + j + 1]) {
                gap_b.push(i);
                i += 1;
            } else {
                gap_c.push(j);
                j += 1;
            }
        }
    }

    /// Which element of `c` each element of `b` is, when the two lists hold the same elements
    /// (not counting two clocks a moment apart inside them).
    fn permutation(&self, path: &mut Vec<PathElem>, b: &[Value], c: &[Value]) -> Option<Vec<(usize, usize)>> {
        let mut used = vec![false; c.len()];
        let mut pairs = Vec::with_capacity(b.len());
        'outer: for (i, bv) in b.iter().enumerate() {
            path.push(PathElem::Index(i));
            for (j, cv) in c.iter().enumerate() {
                if !used[j] && self.same_but_for_clocks(path, bv, cv) {
                    used[j] = true;
                    pairs.push((i, j));
                    path.pop();
                    continue 'outer;
                }
            }
            path.pop();
            return None;
        }
        Some(pairs)
    }

    fn array_unordered(&mut self, path: &mut Vec<PathElem>, b: &[Value], c: &[Value]) {
        // Fast path: exact textual matches.
        let mut by_text: HashMap<String, Vec<usize>> = HashMap::new();
        for (j, cv) in c.iter().enumerate().rev() {
            by_text.entry(cv.to_string()).or_default().push(j);
        }
        let mut c_used = vec![false; c.len()];
        let mut b_left = Vec::new();
        // Two elements with the same text are the same element. In a run they are walked all
        // the same: a time inside them that lies within the run on both sides is reported
        // whether or not the two readings coincide, here as in a list compared in order.
        let walk_equal = self.seen.run.is_some() && !self.seen.stored && !(self.probe && self.lenient);
        for (i, bv) in b.iter().enumerate() {
            match by_text.get_mut(&bv.to_string()).and_then(|v| v.pop()) {
                Some(j) => {
                    c_used[j] = true;
                    if walk_equal && !self.done() {
                        self.pair(path, i, bv, &c[j]);
                    }
                }
                None => b_left.push(i),
            }
        }
        // Slow path: semantic equality under the rules (tolerances, ignores, correlation).
        let c_left: Vec<usize> = (0..c.len()).filter(|j| !c_used[*j]).collect();
        let mut c_taken = vec![false; c_left.len()];
        let mut unmatched_b = Vec::new();
        let within_budget = b_left.len() * c_left.len() <= ALIGNMENT_BUDGET;
        for &i in &b_left {
            let mut found = None;
            if within_budget {
                path.push(PathElem::Index(i));
                for (slot, &j) in c_left.iter().enumerate() {
                    if !c_taken[slot] && self.same_but_for_clocks(path, &b[i], &c[j]) {
                        found = Some(slot);
                        break;
                    }
                }
                path.pop();
            }
            match found {
                Some(slot) => {
                    c_taken[slot] = true;
                    // Equal under the rules, not value for value: walk the pair once more so
                    // that whatever made them equal is counted, and a time inside it that is
                    // each environment's own is reported.
                    if !(self.probe && self.lenient) {
                        self.pair(path, i, &b[i], &c[c_left[slot]]);
                    }
                }
                None => unmatched_b.push(i),
            }
        }
        let unmatched_c: Vec<usize> = c_left
            .iter()
            .enumerate()
            .filter(|(slot, _)| !c_taken[*slot])
            .map(|(_, j)| *j)
            .collect();
        let common = unmatched_b.len().min(unmatched_c.len());
        for k in 0..common {
            if self.done() {
                return;
            }
            self.pair(path, unmatched_b[k], &b[unmatched_b[k]], &c[unmatched_c[k]]);
        }
        for &i in &unmatched_b[common..] {
            self.removed(path, i, &b[i]);
        }
        for &j in &unmatched_c[common..] {
            self.added(path, j, &c[j]);
        }
    }

    fn array_keyed(&mut self, path: &mut Vec<PathElem>, b: &[Value], c: &[Value], key: &str) {
        let key_of = |v: &Value, baseline_side: bool| -> Option<String> {
            v.as_object().and_then(|o| o.get(key)).map(|k| {
                // A baseline element is looked up under its candidate identifier.
                let paired = baseline_side
                    .then(|| self.rules.identity.as_ref().and_then(|identity| identity.counterpart(k)))
                    .flatten();
                match paired {
                    Some(counterpart) => self.corr.key_string(counterpart, false),
                    None => self.corr.key_string(k, baseline_side),
                }
            })
        };
        let mut c_by_key: HashMap<String, Vec<usize>> = HashMap::new();
        let mut c_unkeyed = Vec::new();
        for (j, cv) in c.iter().enumerate().rev() {
            match key_of(cv, false) {
                Some(k) => c_by_key.entry(k).or_default().push(j),
                None => c_unkeyed.push(j),
            }
        }
        c_unkeyed.reverse();
        let mut c_used = vec![false; c.len()];
        let mut b_unkeyed = Vec::new();
        for (i, bv) in b.iter().enumerate() {
            if self.done() {
                return;
            }
            match key_of(bv, true) {
                Some(k) => match c_by_key.get_mut(&k).and_then(|v| v.pop()) {
                    Some(j) => {
                        c_used[j] = true;
                        self.pair(path, i, bv, &c[j]);
                    }
                    None => self.removed(path, i, bv),
                },
                None => b_unkeyed.push(i),
            }
        }
        for (j, cv) in c.iter().enumerate() {
            if !c_used[j] && key_of(cv, false).is_some() {
                self.added(path, j, cv);
            }
        }
        // Elements without the key fall back to positional comparison among themselves.
        let common = b_unkeyed.len().min(c_unkeyed.len());
        for k in 0..common {
            self.pair(path, b_unkeyed[k], &b[b_unkeyed[k]], &c[c_unkeyed[k]]);
        }
        for &i in &b_unkeyed[common..] {
            self.removed(path, i, &b[i]);
        }
        for &j in &c_unkeyed[common..] {
            self.added(path, j, &c[j]);
        }
    }
}

// ───────────────────────────── times ─────────────────────────────

/// How far apart two times may be and still be two clocks stamping the same moment, where no
/// rule says otherwise. Also the allowance a proposed `clock` rule is written with.
pub const CLOCK_ALLOWANCE: f64 = 60.0;

/// The words by which a message says that a time lies within the run on the clock of the
/// server that gave it. The evidence of a proposal is written from them. They state what was
/// observed of the value; whether it was taken from that clock while answering is not
/// observed from one answer, and is not said.
pub const WITHIN_RUN: &str = "that lies within this run on the clock of the server that gave it";

/// What one answer cannot tell apart about such a time.
const IN_RUN_OR_JUST_BEFORE: &str =
    "A time taken from that clock while answering looks like this, and so does one recorded in the few seconds before the run began.";

/// What is said of an [`InRunReading`] whose values are withheld from the report. Whether the
/// two are equal is not said either.
pub fn withheld_reading(path: &str) -> String {
    format!("`{path}` holds, on each side, a time {WITHIN_RUN} (values withheld). {IN_RUN_OR_JUST_BEFORE}")
}

/// What an [`InRunReading`] is said to be once both environments were seen to repeat it.
pub const SEEN_STORED: &str = " Asked again more than a second later, each environment gave the same value again: it is a value they hold, not the time of the request.";

/// What is added of an [`InRunReading`] that both environments were seen to repeat and that
/// the run can have made them record ([`InRunReading::recorded_in_run`]).
pub const SEEN_RECORDED: &str = " Asked again more than a second later, each environment gave its value again, so it is not the time of the request: each environment holds it. Each value lies within the time of a request of this run that changes state (what the run did to reset the environment, or a write) on the clock of the environment that gave it: as far as a clock can tell, each environment recorded its own during this run. Two that do so agree only when both do so within the same tick, so the location is reported in every run, whether the two agree this time or not.";

const DIGITS_UNNAMED: &str = " It is written as digits in a string under a member that is not named as a time, so no rule is proposed for it; exclude the location with an ignore rule if it is not part of the contract.";
const WITHIN_TEXT: &str = " It is part of a longer text, so no rule is proposed for it; exclude the location with an ignore rule if it is not part of the contract.";

/// Two values that lie within the run on each environment's clock ([`Walker::taken_in_run`]).
#[derive(Debug, Clone, Copy)]
struct Reading {
    /// How far apart the two are, in seconds.
    gap: f64,
    /// The time is part of a longer text, not the whole value.
    within_text: bool,
}

impl Reading {
    /// What the value is, in the words a message begins with.
    fn what(&self) -> &'static str {
        if self.within_text {
            "a text with a time in it"
        } else {
            "a time"
        }
    }

    /// Why no rule is proposed for it, where it is text that is not a time by itself.
    fn no_rule(&self) -> &'static str {
        if self.within_text {
            WITHIN_TEXT
        } else {
            DIGITS_UNNAMED
        }
    }
}

/// The formats a point in time is written in. Two values are compared as times only when
/// both are written the same way.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimeFormat {
    /// `2026-11-28T23:22:26Z`, `2026-11-28T23:22:26.123+02:00`
    Rfc3339,
    /// `2026-11-28 23:22:26` or `2026-11-28T23:22:26`: a date and a time with no zone.
    DateTime,
    /// `2026-11-28 23:22:26 UTC`, `2026-11-28 23:22:26 +0000`: a date, a time, a space and a zone.
    ZonedDateTime,
    /// `20261128T232226Z`: ISO 8601 without separators.
    Basic,
    /// `Sat, 28 Nov 2026 23:22:26 +0000`
    Rfc2822,
    /// Seconds since 1970, as a number (whole or with a fraction) or as digits in a string.
    EpochSeconds,
    /// Milliseconds since 1970.
    EpochMillis,
    /// Microseconds since 1970.
    EpochMicros,
    /// Nanoseconds since 1970.
    EpochNanos,
}

impl TimeFormat {
    /// The name a `clock` rule records for the format it was accepted for.
    pub fn name(&self) -> &'static str {
        match self {
            TimeFormat::Rfc3339 => "rfc3339",
            TimeFormat::DateTime => "date_time",
            TimeFormat::ZonedDateTime => "zoned_date_time",
            TimeFormat::Basic => "iso8601_basic",
            TimeFormat::Rfc2822 => "rfc2822",
            TimeFormat::EpochSeconds => "epoch_seconds",
            TimeFormat::EpochMillis => "epoch_millis",
            TimeFormat::EpochMicros => "epoch_micros",
            TimeFormat::EpochNanos => "epoch_nanos",
        }
    }

    /// The format in words, for a format name a rule records. `None` for a name that is not one.
    pub fn describe(name: &str) -> Option<&'static str> {
        Some(match name {
            "rfc3339" => "an RFC 3339 timestamp (`2026-11-28T23:22:26Z`)",
            "date_time" => "a date and time without a zone (`2026-11-28 23:22:26`)",
            "zoned_date_time" => "a date and time followed by a zone (`2026-11-28 23:22:26 UTC`)",
            "iso8601_basic" => "an ISO 8601 basic timestamp (`20261128T232226Z`)",
            "rfc2822" => "an RFC 2822 date (`Sat, 28 Nov 2026 23:22:26 +0000`)",
            "epoch_seconds" => "seconds since 1970 written as digits in a string (`\"1795951736\"`)",
            "epoch_millis" => "milliseconds since 1970 written as digits in a string (`\"1795951736000\"`)",
            "epoch_micros" => "microseconds since 1970 written as digits in a string",
            "epoch_nanos" => "nanoseconds since 1970 written as digits in a string",
            _ => return None,
        })
    }
}

/// The format a `clock` rule should record for a value, when the value is a time written as
/// text that the engine reads under the member `key`.
pub fn text_time_format(value: &Value, key: Option<&str>) -> Option<&'static str> {
    value.as_str()?;
    read_time(value, key).map(|read| read.format.name())
}

/// A value read as a point in time.
#[derive(Debug, Clone, PartialEq)]
struct TimeRead {
    at: time::OffsetDateTime,
    format: TimeFormat,
    /// How the time is written, apart from the moment it names: the characters around it, what
    /// separates the date from the time, how the zone is given, whether a weekday is there.
    /// No serialiser varies these from one answer to the next, so two times of one format
    /// spelled differently are not two readings of a clock: something changed how it writes.
    /// The number of digits of a fraction is deliberately not part of it: serialisers that
    /// drop trailing zeros vary it from one value to the next.
    spelling: String,
    /// The finest unit the value shows. A time written to the second may have been taken
    /// up to a second after the moment it names.
    grain: time::Duration,
}

impl TimeRead {
    /// The format and spelling in a few words, for a message.
    fn written(&self) -> String {
        match self.spelling.as_str() {
            "" => self.format.name().to_string(),
            spelling => format!("{} `{}`", self.format.name(), spelling),
        }
    }
}

/// Whether a member's name says its value is a time. Needed only for bare numbers and digits:
/// `1795951736` under `created` is a time, under `total` it is a number. The name is taken as
/// words (`expires_at`, `lastSeenAt`, `update-time`), and it is the last word that decides: a
/// word that merely ends like one (`candidate`, `update`, `uptime`) does not.
fn named_as_a_time(key: &str) -> bool {
    let mut words: Vec<String> = Vec::new();
    let mut word = String::new();
    let mut previous_lower = false;
    for c in key.chars() {
        let boundary = matches!(c, '_' | '-' | '.' | ' ') || (c.is_ascii_uppercase() && previous_lower);
        if boundary && !word.is_empty() {
            words.push(std::mem::take(&mut word));
        }
        if !matches!(c, '_' | '-' | '.' | ' ') {
            word.push(c.to_ascii_lowercase());
        }
        previous_lower = c.is_ascii_lowercase() || c.is_ascii_digit();
    }
    if !word.is_empty() {
        words.push(word);
    }
    matches!(
        words.last().map(String::as_str),
        Some(
            "at" | "time"
                | "timestamp"
                | "datetime"
                | "ts"
                | "date"
                | "created"
                | "updated"
                | "modified"
                | "expires"
                | "expiry"
                | "since"
                | "until"
        )
    )
}

/// 2000-01-01 to 2100-01-01, in seconds since 1970.
const PLAUSIBLE: std::ops::RangeInclusive<i128> = 946_684_800..=4_102_444_800;

/// A whole number as a count since 1970, in the one unit that puts it in the range of
/// plausible dates. The ranges of the four units do not overlap, so the unit is not a guess.
fn epoch(n: i128) -> Option<(time::OffsetDateTime, TimeFormat, time::Duration)> {
    for (per_second, format) in [
        (1_i128, TimeFormat::EpochSeconds),
        (1_000, TimeFormat::EpochMillis),
        (1_000_000, TimeFormat::EpochMicros),
        (1_000_000_000, TimeFormat::EpochNanos),
    ] {
        if !PLAUSIBLE.contains(&n.div_euclid(per_second)) {
            continue;
        }
        let at = time::OffsetDateTime::from_unix_timestamp_nanos(n * (1_000_000_000 / per_second)).ok()?;
        // The finest decimal place of a second that is not zero.
        let mut step = per_second;
        while step > 1 && n % step != 0 {
            step /= 10;
        }
        let grain = time::Duration::nanoseconds((1_000_000_000 / per_second * step) as i64);
        return Some((at, format, grain));
    }
    None
}

/// The grain of a time written with `fraction` after its seconds (digits only).
fn fraction_grain(fraction: &str) -> time::Duration {
    match fraction.trim_end_matches('0').len() {
        0 => time::Duration::SECOND,
        digits => time::Duration::nanoseconds(10_i64.pow(9_u32.saturating_sub(digits.min(9) as u32))),
    }
}

/// `2026-11-28 23:22:26`, with `T` or a space between date and time: the moment (as if UTC),
/// the separator, and whatever follows the seconds.
fn date_and_time(text: &str) -> Option<(time::PrimitiveDateTime, char, &str)> {
    let bytes = text.as_bytes();
    if !(bytes.len() >= 19
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && matches!(bytes[10], b' ' | b'T')
        && bytes[13] == b':'
        && bytes[16] == b':')
        || !text.is_char_boundary(19)
    {
        return None;
    }
    let number = |range: std::ops::Range<usize>| -> Option<u32> {
        let part = text.get(range)?;
        part.bytes().all(|c| c.is_ascii_digit()).then(|| part.parse().ok()).flatten()
    };
    let date = time::Date::from_calendar_date(
        number(0..4)? as i32,
        time::Month::try_from(number(5..7)? as u8).ok()?,
        number(8..10)? as u8,
    )
    .ok()?;
    let clock = time::Time::from_hms(number(11..13)? as u8, number(14..16)? as u8, number(17..19)? as u8).ok()?;
    Some((time::PrimitiveDateTime::new(date, clock), bytes[10] as char, &text[19..]))
}

/// Splits what follows the seconds into the digits of a fraction and the rest.
fn fraction_and_rest(after: &str) -> Option<(&str, &str)> {
    match after.strip_prefix('.') {
        Some(tail) => {
            let digits = tail.bytes().take_while(u8::is_ascii_digit).count();
            (digits > 0).then(|| (&tail[..digits], &tail[digits..]))
        }
        None => Some(("", after)),
    }
}

/// A zone written as `Z`, `UTC`, `GMT`, `+0000`, `+00:00` or `+00`: its offset.
fn zone_offset(zone: &str) -> Option<time::UtcOffset> {
    if matches!(zone, "Z" | "UTC" | "GMT") {
        return Some(time::UtcOffset::UTC);
    }
    let sign: i8 = match zone.as_bytes().first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let digits: String = zone[1..].chars().filter(|c| *c != ':').collect();
    if !matches!(digits.len(), 2 | 4) || !digits.bytes().all(|c| c.is_ascii_digit()) || zone[1..].matches(':').count() > 1 {
        return None;
    }
    let hours: i8 = digits[..2].parse().ok()?;
    let minutes: i8 = if digits.len() == 4 { digits[2..].parse().ok()? } else { 0 };
    time::UtcOffset::from_hms(sign * hours, sign * minutes, 0).ok()
}

/// Reads text as a point in time. `named` says whether the member it is under is named as a
/// time, which digits alone need.
fn read_text(raw: &str, named: bool) -> Option<TimeRead> {
    use time::format_description::well_known::{Rfc2822, Rfc3339};
    let text = raw.trim();
    if text.len() < 10 {
        return None;
    }
    // The characters around the value are part of how it is written.
    let padding = match raw.len() - text.len() {
        0 => String::new(),
        _ => format!("padded {:?} ", raw.replace(text, "…")),
    };
    let read = |at: time::OffsetDateTime, format: TimeFormat, spelling: String, grain: time::Duration| {
        Some(TimeRead {
            at,
            format,
            spelling: format!("{padding}{spelling}"),
            grain,
        })
    };
    if text.bytes().all(|c| c.is_ascii_digit()) {
        if !named {
            return None;
        }
        let (at, format, grain) = epoch(text.parse::<i128>().ok()?)?;
        let zeros = text.len() - text.trim_start_matches('0').len();
        let spelling = if zeros > 0 {
            format!("{zeros} leading zeros")
        } else {
            String::new()
        };
        return read(at, format, spelling, grain);
    }
    if let Some((moment, separator, after)) = date_and_time(text) {
        let (fraction, rest) = fraction_and_rest(after)?;
        let nanos: i64 = format!("{fraction:0<9}")[..9].parse().ok()?;
        let moment = moment + time::Duration::nanoseconds(nanos);
        let grain = fraction_grain(fraction);
        if rest.is_empty() {
            return read(moment.assume_utc(), TimeFormat::DateTime, format!("{separator:?}"), grain);
        }
        if let Some(zone) = rest.strip_prefix(' ') {
            let offset = zone_offset(zone)?;
            return read(
                moment.assume_offset(offset),
                TimeFormat::ZonedDateTime,
                format!("{separator:?} then {zone}"),
                grain,
            );
        }
    }
    if let Ok(at) = time::OffsetDateTime::parse(text, &Rfc3339) {
        // `YYYY-MM-DD?HH:MM:SS`, an optional fraction, then the zone as it is written.
        let separator = text[10..].chars().next().unwrap_or('T');
        let after = text.get(19..).unwrap_or_default();
        let (fraction, zone) = fraction_and_rest(after).unwrap_or(("", after));
        return read(
            at,
            TimeFormat::Rfc3339,
            format!("{separator:?} then {zone}"),
            fraction_grain(fraction),
        );
    }
    // `20261128T232226Z`
    let bytes = text.as_bytes();
    if bytes.len() >= 15 && bytes[8] == b'T' && bytes[..8].iter().chain(&bytes[9..15]).all(u8::is_ascii_digit) {
        let spaced = format!(
            "{}-{}-{} {}:{}:{}",
            &text[..4],
            &text[4..6],
            &text[6..8],
            &text[9..11],
            &text[11..13],
            &text[13..15]
        );
        let (moment, _, _) = date_and_time(&spaced)?;
        let zone = &text[15..];
        let offset = if zone.is_empty() {
            time::UtcOffset::UTC
        } else {
            zone_offset(zone)?
        };
        return read(
            moment.assume_offset(offset),
            TimeFormat::Basic,
            if zone.is_empty() { "no zone".to_string() } else { zone.to_string() },
            time::Duration::SECOND,
        );
    }
    let at = time::OffsetDateTime::parse(text, &Rfc2822).ok()?;
    let weekday = text.split(',').next().is_some_and(|day| day.len() == 3 && text.contains(','));
    let zone = text.rsplit(' ').next().unwrap_or_default();
    read(
        at,
        TimeFormat::Rfc2822,
        format!("{}zone {zone}", if weekday { "weekday, " } else { "" }),
        time::Duration::SECOND,
    )
}

fn read_value(value: &Value, named: bool) -> Option<TimeRead> {
    match value {
        Value::Number(n) => {
            let (at, format, grain) = match n.as_i64() {
                Some(whole) => epoch(whole as i128)?,
                // Seconds with a fraction, as `time.time()` gives them.
                None => {
                    let seconds = n.as_f64().filter(|f| f.is_finite())?;
                    if !PLAUSIBLE.contains(&(seconds.floor() as i128)) {
                        return None;
                    }
                    let at = time::OffsetDateTime::from_unix_timestamp_nanos((seconds * 1e9) as i128).ok()?;
                    let grain = if seconds.fract() == 0.0 {
                        time::Duration::SECOND
                    } else {
                        time::Duration::MILLISECOND
                    };
                    (at, TimeFormat::EpochSeconds, grain)
                }
            };
            named.then(|| TimeRead {
                at,
                format,
                spelling: "a number".to_string(),
                grain,
            })
        }
        Value::String(text) => read_text(text, named),
        _ => None,
    }
}

/// Reads a value as a point in time, as the engine recognises one: text in a format that only
/// a time has, or a number (or digits) in the range of plausible dates under a member named
/// as a time (`key`).
fn read_time(value: &Value, key: Option<&str>) -> Option<TimeRead> {
    read_value(value, key.is_some_and(named_as_a_time))
}

/// Reads a value as a point in time whatever its member is called. Only for asking whether
/// the value is a reading of the answering server's clock taken during the run ([`RunSpan`]):
/// a number that equals that clock to within the run is one, under any name.
fn read_any(value: &Value) -> Option<TimeRead> {
    read_value(value, true)
}

/// Splits a text into what in it could be a time (a run of ten or more digits; a date and a
/// time written with dashes and colons, with its fraction and zone) and what lies between.
/// Each piece says whether it is such a token.
fn pieces(text: &str) -> Vec<(bool, &str)> {
    let bytes = text.as_bytes();
    let token_end = |at: usize| -> Option<usize> {
        if let Some((_, _, rest)) = date_and_time(&text[at..]) {
            let (fraction, rest) = fraction_and_rest(rest).unwrap_or(("", rest));
            let zone = [1, 6, 5]
                .into_iter()
                .find(|len| rest.get(..*len).is_some_and(|zone| zone_offset(zone).is_some()))
                .unwrap_or(0);
            let fraction = if fraction.is_empty() { 0 } else { fraction.len() + 1 };
            return Some(at + 19 + fraction + zone);
        }
        let digits = bytes[at..].iter().take_while(|c| c.is_ascii_digit()).count();
        (digits >= 10).then_some(at + digits)
    };
    let mut out = Vec::new();
    let (mut at, mut from) = (0, 0);
    while at < bytes.len() {
        let starts = bytes[at].is_ascii_digit() && (at == 0 || !bytes[at - 1].is_ascii_digit());
        match starts.then(|| token_end(at)).flatten() {
            Some(end) => {
                if from < at {
                    out.push((false, &text[from..at]));
                }
                out.push((true, &text[at..end]));
                (at, from) = (end, end);
            }
            None => at += 1,
        }
    }
    if from < text.len() {
        out.push((false, &text[from..]));
    }
    out
}

/// Whether a text is long enough in digits to hold a time ([`pieces`]): ten of them.
fn may_hold_a_time(text: &str) -> bool {
    text.bytes().filter(u8::is_ascii_digit).take(10).count() == 10
}

/// Two texts that are the same but for times inside them, each of which lies within the run
/// on the clock of the server that gave it (`W/"1795951736123"`, `req-1795951736`,
/// `generated 2026-11-28T23:22:26Z`): how far apart those times are at most, in seconds.
/// `None` when the texts differ in anything else, or hold no such time.
fn within_text(x: &str, y: &str, spans: (RunSpan, RunSpan)) -> Option<f64> {
    let (xs, ys) = (pieces(x), pieces(y));
    if xs.len() != ys.len() {
        return None;
    }
    let read = |token: &str, span: &RunSpan| read_text(token, true).filter(|read| span.holds(read));
    // The digits of a fraction that follow a count of seconds belong to the reading.
    let fraction = |text: &str| match text.strip_prefix('.') {
        Some(rest) => rest.bytes().take_while(u8::is_ascii_digit).count() + 1,
        None => 0,
    };
    let (mut gap, mut after_reading): (Option<f64>, bool) = (None, false);
    for ((time, p), (other, q)) in xs.into_iter().zip(ys) {
        if time != other {
            return None;
        }
        if !time {
            let (p, q) = if after_reading {
                (&p[fraction(p).min(p.len())..], &q[fraction(q).min(q.len())..])
            } else {
                (p, q)
            };
            if p != q {
                return None;
            }
            after_reading = false;
            continue;
        }
        match (read(p, &spans.0), read(q, &spans.1)) {
            (Some(a), Some(b)) if a.format == b.format && a.spelling == b.spelling => {
                gap = Some(gap.unwrap_or(0.0).max((a.at - b.at).as_seconds_f64().abs()));
                after_reading = a.format == TimeFormat::EpochSeconds;
            }
            _ if p == q => after_reading = false,
            _ => return None,
        }
    }
    gap
}

/// Whether a value lies within the time of one of `writes`: read as a time under any name,
/// or, where it is a longer text, any time inside it ([`pieces`]).
fn recorded_within(value: &Value, writes: &[RunSpan]) -> bool {
    if writes.is_empty() {
        return false;
    }
    let within = |read: &TimeRead| writes.iter().any(|span| span.holds(read));
    match read_any(value) {
        Some(read) => within(&read),
        None => value.as_str().is_some_and(|text| {
            pieces(text)
                .into_iter()
                .filter(|(time, _)| *time)
                .filter_map(|(_, token)| read_text(token, true))
                .any(|read| within(&read))
        }),
    }
}

/// Reads a value as a point in time. Recognition is for saying what a difference is and for
/// proposing a rule; nothing is ever made equal by it. A bare number is read as a time only
/// under a member named as one (`key`), and only in the range of plausible dates, where
/// seconds, milliseconds, microseconds and nanoseconds cannot be confused.
pub fn moment(value: &Value, key: Option<&str>) -> Option<(time::OffsetDateTime, TimeFormat)> {
    read_time(value, key).map(|read| (read.at, read.format))
}

/// How many seconds apart two values are, when both are times written the same way: the same
/// format, the same JSON type and the same spelling.
fn apart(x: &Value, y: &Value, key: Option<&str>) -> Option<f64> {
    let (a, b) = (read_time(x, key)?, read_time(y, key)?);
    (a.format == b.format && a.spelling == b.spelling).then(|| (a.at - b.at).as_seconds_f64().abs())
}

/// Whether two values at `path` are two times written the same way and further apart than
/// two clocks stamping the same moment explain.
pub fn far_apart(baseline: &Value, candidate: &Value, path: &str) -> bool {
    let member = path.rsplit('.').next().map(|last| last.split('[').next().unwrap_or(last));
    apart(baseline, candidate, member).is_some_and(|gap| gap > CLOCK_ALLOWANCE)
}

/// A gap in words: `3 s`, `0.004 s`.
fn gap_text(seconds: f64) -> String {
    if seconds >= 1.0 || seconds == 0.0 {
        format!("{seconds:.0} s")
    } else {
        format!("{} s", format!("{seconds:.6}").trim_end_matches('0').trim_end_matches('.'))
    }
}

/// The span of a run on one environment's own clock, as one of its answers shows it. A time
/// inside the span was taken from that clock while the run was in progress.
///
/// The server's clock is read from the `Date` header of the answer, which says what that clock
/// showed, to the second, at some moment between the request leaving and the answer arriving.
/// The start of the run is then that reading less the time the run had been going when the
/// answer arrived. Both ends are anchored to instants fixed by the run and the answer: nothing
/// here is "so many seconds ago", so a time recorded before the run is before it in every run.
///
/// What the header cannot say is a fraction of a second, so a time recorded up to about one
/// second (and the grain of the time itself) before the run began cannot be told from one
/// taken just after, and counts as inside. So does a time up to two seconds after the header's.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RunSpan {
    /// The earliest the run can have begun, on this server's clock.
    from: time::OffsetDateTime,
    /// The latest this answer can have been produced, on this server's clock.
    until: time::OffsetDateTime,
    /// The same span on the engine's own clock: beside the first when the server's `Date` is
    /// too far from the engine's clock to say which clock the body follows, and alone when
    /// the answer carries no usable `Date`.
    engine: Option<(time::OffsetDateTime, time::OffsetDateTime)>,
    /// Whether `from` and `until` were read from a `Date` header (the server's clock) and not
    /// from the engine's own clock.
    dated: bool,
}

impl RunSpan {
    /// How far the answering server's clock is assumed to be from the engine's, at most, when
    /// its answer carries no `Date` header to read it from.
    pub const WITHOUT_DATE: time::Duration = time::Duration::SECOND;
    /// A `Date` header further than this from the engine's clock is not trusted alone.
    pub const IMPLAUSIBLE: time::Duration = time::Duration::minutes(5);

    /// The span as one answer shows it. `began` is the engine's clock at the start of the
    /// run; `sent` and `received` are how long the run had been going when the request left
    /// and when its answer had arrived; `date` is the answer's `Date` header.
    pub fn of(date: Option<&str>, began: time::OffsetDateTime, sent: std::time::Duration, received: std::time::Duration) -> RunSpan {
        let received = received.max(sent);
        let engine = (began - Self::WITHOUT_DATE, began + received + Self::WITHOUT_DATE);
        let Some(date) = date.and_then(http_date) else {
            return RunSpan {
                from: engine.0,
                until: engine.1,
                engine: None,
                dated: false,
            };
        };
        // The header was written while the request was out, and says what the server's clock
        // showed then, to the second. Servers commonly keep the text of the header and renew
        // it once a second, so it can also be up to a second old. The clock then showed
        // `date` to `date + 2 s`: at the start of the run no less than `date - received`, and
        // when the answer arrived no more than `date + 2 s + (received - sent)`.
        let from = date - received;
        let until = date + 2 * time::Duration::SECOND + (received - sent);
        let astray = (date - (began + received)).abs() > Self::IMPLAUSIBLE;
        RunSpan {
            from,
            until,
            engine: astray.then_some(engine),
            dated: true,
        }
    }

    /// The time of one request on the answering server's clock, as its answer shows it: from
    /// the request leaving to the answer arriving. Read as [`RunSpan::of`] reads the span of
    /// a run, with the same allowances; what differs is where it begins. `date` is `None`
    /// for something done to an environment that gives no answer to read a clock from (a
    /// command), and the engine's own clock then stands in.
    pub fn of_request(
        date: Option<&str>,
        began: time::OffsetDateTime,
        sent: std::time::Duration,
        received: std::time::Duration,
    ) -> RunSpan {
        let received = received.max(sent);
        let took = received - sent;
        let engine = (began + sent - Self::WITHOUT_DATE, began + received + Self::WITHOUT_DATE);
        let Some(date) = date.and_then(http_date) else {
            return RunSpan {
                from: engine.0,
                until: engine.1,
                engine: None,
                dated: false,
            };
        };
        // The clock showed `date` to `date + 2 s` at some moment while the request was out:
        // no less than `date - took` when it left, no more than `date + 2 s + took` when its
        // answer arrived.
        let astray = (date - (began + received)).abs() > Self::IMPLAUSIBLE;
        RunSpan {
            from: date - took,
            until: date + 2 * time::Duration::SECOND + took,
            engine: astray.then_some(engine),
            dated: true,
        }
    }

    /// Widens this span to cover `other` as well, where the two overlap on one clock, and
    /// says whether it did. Requests that follow each other closely are then one stretch of
    /// time and not a list that grows with the run.
    pub fn absorb(&mut self, other: &RunSpan) -> bool {
        let one_clock = self.dated == other.dated && self.engine.is_none() && other.engine.is_none();
        if !one_clock || other.from > self.until || self.from > other.until {
            return false;
        }
        self.from = self.from.min(other.from);
        self.until = self.until.max(other.until);
        true
    }

    fn within(read: &TimeRead, from: time::OffsetDateTime, until: time::OffsetDateTime) -> bool {
        read.at + read.grain > from && read.at <= until
    }

    /// Whether a time was taken from this clock while the run was in progress.
    fn holds(&self, read: &TimeRead) -> bool {
        Self::within(read, self.from, self.until) || self.engine.is_some_and(|(from, until)| Self::within(read, from, until))
    }

    /// Whether a time is at or before the moment of the answer.
    fn past(&self, read: &TimeRead) -> bool {
        read.at <= self.until || self.engine.is_some_and(|(_, until)| read.at <= until)
    }
}

/// An HTTP `Date` header: `Sun, 29 Nov 2026 02:34:38 GMT`.
fn http_date(text: &str) -> Option<time::OffsetDateTime> {
    use time::format_description::well_known::Rfc2822;
    let text = text.trim();
    time::OffsetDateTime::parse(text, &Rfc2822)
        .ok()
        .or_else(|| time::OffsetDateTime::parse(&text.replace(" GMT", " +0000").replace(" UTC", " +0000"), &Rfc2822).ok())
}

// ───────────────────────────── numbers written beyond a float ─────────────────────────────

/// The numbers of a JSON document that a 64-bit float does not hold as they are written: more
/// than 17 significant digits, or a whole number of more than 15 digits written with a
/// fraction or an exponent (`9007199254740993.0`). A whole number that fits in 64 bits and is
/// written as one is kept exactly anyway. Reading such a number as a float rounds it, and two
/// different numbers can round to the same float; these are kept as they were written so that
/// they can be compared digit for digit.
///
/// They are kept by the float they round to, and by where they are in the document: two
/// numbers are only ever compared this way when they have already been found to be the same
/// float.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ExactNumbers(Vec<(u64, String)>, Vec<(String, u64, String)>);

/// What two numbers are when compared as they were written ([`Walker::as_written`]).
enum AsWritten {
    /// The same number, or two within the configured tolerance.
    Same,
    /// Two different numbers: what each side wrote.
    Apart(String, String),
    /// Floats hold both as they were written, and decide.
    FloatsDecide,
}

/// What a document wrote for a float at a location ([`ExactNumbers::written_at`]).
enum Written {
    /// The number, as it was written.
    Kept(String),
    /// Nothing is kept for it: it was written within what a float holds.
    Short,
    /// The document holds several numbers of this float, and which of them is at this
    /// location cannot be said.
    Unknown,
}

impl ExactNumbers {
    /// Collects them from the text of a JSON document.
    pub fn of(json: &str) -> ExactNumbers {
        let bytes = json.as_bytes();
        let mut found: Vec<(u64, String)> = Vec::new();
        let mut placed: Vec<(String, u64, String)> = Vec::new();
        // Where the scanner is: the key or index of the value being read in each open object
        // or list, and whether the next string of an object is a key.
        let mut path: Vec<PathElem> = Vec::new();
        let mut key_next: Vec<bool> = Vec::new();
        let mut at = 0;
        while at < bytes.len() {
            match bytes[at] {
                b'{' | b'[' => {
                    let object = bytes[at] == b'{';
                    path.push(if object { PathElem::Key(String::new()) } else { PathElem::Index(0) });
                    key_next.push(object);
                    at += 1;
                }
                b'}' | b']' => {
                    path.pop();
                    key_next.pop();
                    at += 1;
                }
                b',' => {
                    match path.last_mut() {
                        Some(PathElem::Index(index)) => *index += 1,
                        _ => {
                            if let Some(key) = key_next.last_mut() {
                                *key = true;
                            }
                        }
                    }
                    at += 1;
                }
                b'"' => {
                    let start = at;
                    at += 1;
                    while at < bytes.len() && bytes[at] != b'"' {
                        at += if bytes[at] == b'\\' { 2 } else { 1 };
                    }
                    at = (at + 1).min(bytes.len());
                    if let (Some(key @ true), Some(PathElem::Key(name))) = (key_next.last_mut(), path.last_mut()) {
                        *key = false;
                        *name = json
                            .get(start..at)
                            .and_then(|text| serde_json::from_str::<String>(text).ok())
                            .unwrap_or_default();
                    }
                }
                b'-' | b'0'..=b'9' => {
                    let start = at;
                    while at < bytes.len() && matches!(bytes[at], b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9') {
                        at += 1;
                    }
                    let token = &json[start..at];
                    let whole = token.parse::<i64>().is_ok() || token.parse::<u64>().is_ok();
                    // The float the document's own parser reads it into, which for a number
                    // of this many digits is not always the nearest one.
                    let read = serde_json::from_str::<f64>(token);
                    if let (false, Some(written), Ok(float)) = (whole, Self::written(token), read) {
                        let beyond = written.1.len() > 17 || (written.2 >= 0 && written.1.len() as i64 + written.2 > 15);
                        if beyond && float.is_finite() {
                            let exact = format!("{}{}e{}", if written.0 { "-" } else { "" }, written.1, written.2);
                            if !found.iter().any(|(bits, known)| *bits == float.to_bits() && *known == exact) {
                                found.push((float.to_bits(), exact.clone()));
                            }
                            placed.push((render(&path), float.to_bits(), exact));
                        }
                    }
                }
                _ => at += 1,
            }
        }
        found.sort();
        ExactNumbers(found, placed)
    }

    /// A number as written, in the form numbers are kept in: `-123e-2`.
    fn canonical(token: &str) -> Option<String> {
        let (negative, digits, power) = Self::written(token)?;
        Some(format!("{}{digits}e{power}", if negative { "-" } else { "" }))
    }

    /// How far apart two numbers are, both in the form numbers are kept in. `None` when that
    /// takes more digits than are worked with here.
    fn apart(a: &str, b: &str) -> Option<f64> {
        let parts = |number: &str| -> Option<(i128, i64)> {
            let (digits, power) = number.split_once('e')?;
            Some((digits.parse().ok()?, power.parse().ok()?))
        };
        let ((a, power_a), (b, power_b)) = (parts(a)?, parts(b)?);
        let power = power_a.min(power_b);
        let scaled = |digits: i128, own: i64| 10_i128.checked_pow(u32::try_from(own - power).ok()?)?.checked_mul(digits);
        let apart = scaled(a, power_a)?.checked_sub(scaled(b, power_b)?)?.unsigned_abs();
        Some(apart as f64 * 10_f64.powi(i32::try_from(power).ok()?))
    }

    /// What the document wrote for `float` at `path`. `indexed` says that the path runs
    /// through a list, where the element looked at may sit at another index in this document.
    fn written_at(&self, path: &str, float: f64, indexed: bool) -> Written {
        let all = self.at(float);
        if all.is_empty() {
            return Written::Short;
        }
        // A member written twice keeps its last value.
        let here = self
            .1
            .iter()
            .rev()
            .find(|(at, _, _)| at == path)
            .filter(|(_, bits, _)| *bits == float.to_bits());
        match here {
            Some((_, _, exact)) if !indexed || all.len() == 1 => Written::Kept(exact.clone()),
            None if !indexed => Written::Short,
            _ => Written::Unknown,
        }
    }

    /// A number as written, reduced to what it means: its sign, its significant digits and the
    /// power of ten of the last of them. `1200`, `1.2e3` and `12E2` are the same number.
    fn written(token: &str) -> Option<(bool, String, i64)> {
        let (negative, rest) = match token.strip_prefix('-') {
            Some(rest) => (true, rest),
            None => (false, token),
        };
        let (mantissa, exponent) = match rest.split_once(['e', 'E']) {
            Some((mantissa, exponent)) => (mantissa, exponent.parse::<i64>().ok()?),
            None => (rest, 0),
        };
        let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
        if whole.is_empty() || !whole.bytes().chain(fraction.bytes()).all(|c| c.is_ascii_digit()) {
            return None;
        }
        let digits = format!("{whole}{fraction}");
        let trimmed = digits.trim_end_matches('0');
        let power = exponent - fraction.len() as i64 + (digits.len() - trimmed.len()) as i64;
        let significant = trimmed.trim_start_matches('0');
        Some(match significant {
            "" => (false, String::new(), 0),
            _ => (negative, significant.to_string(), power),
        })
    }

    fn at(&self, float: f64) -> Vec<&str> {
        self.0
            .iter()
            .filter(|(bits, _)| *bits == float.to_bits())
            .map(|(_, exact)| exact.as_str())
            .collect()
    }

    /// For two answers that both hold the float `float`: the numbers each of them wrote for
    /// it, when those are not the same numbers. `None` when they are, or when neither wrote
    /// it with more digits than the float holds.
    fn differ(baseline: &ExactNumbers, candidate: &ExactNumbers, float: f64) -> Option<(Option<String>, Option<String>)> {
        let (was, now) = (baseline.at(float), candidate.at(float));
        if was == now {
            return None;
        }
        let show =
            |exact: &[&str]| (!exact.is_empty()).then(|| exact.iter().map(|number| Self::shown(number)).collect::<Vec<_>>().join(" or "));
        Some((show(&was), show(&now)))
    }

    /// `-123e-2` as `-1.23`: plain digits where that is short enough to read.
    fn shown(exact: &str) -> String {
        let (negative, rest) = match exact.strip_prefix('-') {
            Some(rest) => ("-", rest),
            None => ("", exact),
        };
        let Some((digits, power)) = rest.split_once('e').and_then(|(d, p)| Some((d, p.parse::<i64>().ok()?))) else {
            return exact.to_string();
        };
        let length = digits.len() as i64;
        if (0..=24).contains(&power) {
            format!("{negative}{digits}{}", "0".repeat(power as usize))
        } else if power < 0 && -power < length {
            let split = (length + power) as usize;
            format!("{negative}{}.{}", &digits[..split], &digits[split..])
        } else if power < 0 && -power - length <= 24 {
            format!("{negative}0.{}{digits}", "0".repeat((-power - length) as usize))
        } else {
            format!("{negative}{digits}e{power}")
        }
    }
}

// ───────────────────────────── wording helpers ─────────────────────────────

pub fn type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn quote(s: &str) -> String {
    truncate(&Value::String(s.to_string()).to_string(), 80)
}

/// The message of a body difference, rebuilt from the values it carries.
///
/// Messages quote values. When redaction replaces a value (or a member inside
/// it), the message written during comparison still quotes the original, so the
/// redactor calls this to write it again from what is actually being reported.
/// Returns `None` for kinds whose message quotes no value.
pub fn message_from_values(kind: DifferenceKind, path: &str, baseline: Option<&Value>, candidate: Option<&Value>) -> Option<String> {
    let show = |v: &Value| match v {
        Value::String(s) => quote(s),
        other => preview(other),
    };
    Some(match (kind, baseline, candidate) {
        (DifferenceKind::FieldRemoved, Some(b), _) => format!("`{path}` was removed (baseline had {}).", preview(b)),
        (DifferenceKind::FieldAdded, _, Some(c)) => format!("`{path}` was added ({}).", preview(c)),
        (DifferenceKind::ElementRemoved, Some(b), _) => format!("Element `{path}` was removed ({}).", preview(b)),
        (DifferenceKind::ElementAdded, _, Some(c)) => format!("Element `{path}` was added ({}).", preview(c)),
        (DifferenceKind::ValueChanged, Some(b), Some(c)) => format!("`{path}` changed from {} to {}.", show(b), show(c)),
        (DifferenceKind::TypeChanged, Some(b), Some(c)) => {
            format!(
                "`{path}` changed type from {} to {} ({} → {}).",
                type_name(b),
                type_name(c),
                preview(b),
                preview(c)
            )
        }
        _ => return None,
    })
}

/// Compact, length-bounded rendering of a value for messages.
pub fn preview(v: &Value) -> String {
    truncate(&v.to_string(), 80)
}

fn truncate(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        let head: String = s.chars().take(max - 1).collect();
        format!("{head}…")
    }
}

fn format_delta(delta: f64) -> String {
    let sign = if delta > 0.0 { "+" } else { "" };
    // Round to 12 significant digits so 0.1 + 0.2 style noise does not leak into the wording.
    let rounded = format!("{:.12e}", delta).parse::<f64>().unwrap_or(delta);
    format!("{sign}{rounded}")
}

fn first_difference(a: &str, b: &str) -> (usize, usize) {
    let (mut line, mut col) = (1, 1);
    for (x, y) in a.chars().zip(b.chars()) {
        if x != y {
            return (line, col);
        }
        if x == '\n' {
            line += 1;
            col = 1;
        } else {
            col += 1;
        }
    }
    (line, col)
}

pub fn status_label(code: u16) -> String {
    let text = match code {
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        204 => "No Content",
        301 => "Moved Permanently",
        302 => "Found",
        304 => "Not Modified",
        307 => "Temporary Redirect",
        308 => "Permanent Redirect",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        410 => "Gone",
        412 => "Precondition Failed",
        413 => "Content Too Large",
        415 => "Unsupported Media Type",
        422 => "Unprocessable Content",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => return code.to_string(),
    };
    format!("{code} {text}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{ArrayRule, Comparison, ToleranceRule};
    use serde_json::json;

    fn rules(c: Comparison) -> CompiledComparison {
        c.compile().unwrap()
    }

    fn diff(b: Value, c: Value) -> Vec<Difference> {
        compare_json(&b, &c, &rules(Comparison::default()), &Correlation::default())
    }

    fn kinds(diffs: &[Difference]) -> Vec<(DifferenceKind, &str)> {
        diffs.iter().map(|d| (d.kind, d.path.as_str())).collect()
    }

    #[test]
    fn member_order_and_number_representation_do_not_matter() {
        assert!(diff(json!({"a": 1, "b": [1.0, 2]}), json!({"b": [1, 2.0], "a": 1.0})).is_empty());
    }

    #[test]
    fn reports_changed_added_and_removed_fields() {
        let d = diff(
            json!({"id": 1, "status": "pending", "legacy": true, "nested": {"x": 1}}),
            json!({"id": 1, "status": "PENDING", "nested": {"x": 2}, "currency": "EUR"}),
        );
        assert_eq!(
            kinds(&d),
            vec![
                (DifferenceKind::ValueChanged, "$.status"),
                (DifferenceKind::FieldRemoved, "$.legacy"),
                (DifferenceKind::ValueChanged, "$.nested.x"),
                (DifferenceKind::FieldAdded, "$.currency"),
            ]
        );
        assert_eq!(d[0].message, "`$.status` changed from \"pending\" to \"PENDING\".");
        assert_eq!(d[2].delta, Some(1.0));
    }

    #[test]
    fn distinguishes_null_from_missing_unless_told_otherwise() {
        let d = diff(json!({"phone": null}), json!({}));
        assert_eq!(kinds(&d), vec![(DifferenceKind::NullVsMissing, "$.phone")]);
        assert_eq!(d[0].baseline, Some(Value::Null));
        assert_eq!(d[0].candidate, None);
        let d = diff(json!({}), json!({"phone": null}));
        assert_eq!(kinds(&d), vec![(DifferenceKind::NullVsMissing, "$.phone")]);

        let lenient = rules(Comparison {
            null_vs_missing: NullMode::Equivalent,
            ..Default::default()
        });
        assert!(compare_json(&json!({"phone": null}), &json!({}), &lenient, &Correlation::default()).is_empty());
        // A null that becomes a value is always a change.
        assert_eq!(diff(json!({"a": null}), json!({"a": 1}))[0].kind, DifferenceKind::ValueChanged);
    }

    #[test]
    fn type_changes_are_called_out() {
        let d = diff(json!({"total": 10}), json!({"total": "10"}));
        assert_eq!(kinds(&d), vec![(DifferenceKind::TypeChanged, "$.total")]);
        assert!(d[0].message.contains("from number to string"));
    }

    #[test]
    fn ignore_rules_skip_whole_subtrees() {
        let r = rules(Comparison {
            ignore: vec!["$.requestId".into(), "$..updatedAt".into(), "$.meta".into()],
            ..Default::default()
        });
        let d = compare_json(
            &json!({"requestId": "a", "meta": {"x": 1}, "items": [{"updatedAt": 1, "v": 1}], "gone": 1}),
            &json!({"requestId": "b", "meta": {"y": [2]}, "items": [{"updatedAt": 2, "v": 1}], "new": 1}),
            &r,
            &Correlation::default(),
        );
        assert_eq!(
            kinds(&d),
            vec![(DifferenceKind::FieldRemoved, "$.gone"), (DifferenceKind::FieldAdded, "$.new")]
        );
        // Ignored fields that appear or disappear are ignored too.
        let d = compare_json(&json!({"requestId": "a"}), &json!({}), &r, &Correlation::default());
        assert!(d.is_empty());
    }

    #[test]
    fn numeric_tolerances_absolute_relative_and_per_path() {
        assert_eq!(diff(json!({"t": 59.97}), json!({"t": 59.96})).len(), 1);
        let r = rules(Comparison {
            numeric_tolerance: 0.01,
            ..Default::default()
        });
        assert!(compare_json(&json!({"t": 59.97}), &json!({"t": 59.965}), &r, &Correlation::default()).is_empty());
        assert_eq!(
            compare_json(&json!({"t": 59.97}), &json!({"t": 59.9}), &r, &Correlation::default()).len(),
            1
        );

        let r = rules(Comparison {
            tolerances: vec![ToleranceRule {
                path: "$.items[*].weight".into(),
                absolute: None,
                relative: Some(0.01),
            }],
            ..Default::default()
        });
        let d = compare_json(
            &json!({"items": [{"weight": 1000.0, "price": 1.0}]}),
            &json!({"items": [{"weight": 1005.0, "price": 1.001}]}),
            &r,
            &Correlation::default(),
        );
        assert_eq!(kinds(&d), vec![(DifferenceKind::ValueChanged, "$.items[0].price")]);
    }

    #[test]
    fn floating_point_noise_is_explained() {
        let d = diff(json!({"t": 0.3}), json!({"t": 0.30000000000000004}));
        assert_eq!(d.len(), 1);
        assert!(d[0].message.contains("floating-point noise"), "{}", d[0].message);
        // Large integers are compared exactly, not through f64.
        assert_eq!(diff(json!(9007199254740993u64), json!(9007199254740992u64)).len(), 1);
    }

    #[test]
    fn ordered_arrays_align_insertions() {
        let d = diff(json!([1, 2, 3, 4]), json!([1, 2, 99, 3, 4]));
        assert_eq!(kinds(&d), vec![(DifferenceKind::ElementAdded, "$[2]")]);
        let d = diff(json!([{"id": 1}, {"id": 2}, {"id": 3}]), json!([{"id": 1}, {"id": 3}]));
        assert_eq!(kinds(&d), vec![(DifferenceKind::ElementRemoved, "$[1]")]);
        // A changed element next to an insertion is diffed in place, not reported as remove + add.
        let d = diff(
            json!([{"id": 1, "v": 1}, {"id": 2, "v": 1}]),
            json!([{"id": 1, "v": 2}, {"id": 2, "v": 1}, {"id": 3, "v": 1}]),
        );
        assert_eq!(
            kinds(&d),
            vec![(DifferenceKind::ValueChanged, "$[0].v"), (DifferenceKind::ElementAdded, "$[2]")]
        );
    }

    #[test]
    fn reordering_is_one_difference_when_ordered_and_none_when_unordered() {
        let (b, c) = (json!({"tags": ["a", "b", "c"]}), json!({"tags": ["c", "a", "b"]}));
        let d = diff(b.clone(), c.clone());
        assert_eq!(kinds(&d), vec![(DifferenceKind::OrderChanged, "$.tags")]);

        let r = rules(Comparison {
            arrays: ArrayMode::Unordered,
            ..Default::default()
        });
        assert!(compare_json(&b, &c, &r, &Correlation::default()).is_empty());

        let r = rules(Comparison {
            array_rules: vec![ArrayRule {
                path: "$.tags".into(),
                order: ArrayMode::Unordered,
                key: None,
            }],
            ..Default::default()
        });
        assert!(compare_json(&b, &c, &r, &Correlation::default()).is_empty());
    }

    #[test]
    fn unordered_arrays_report_real_changes() {
        let r = rules(Comparison {
            arrays: ArrayMode::Unordered,
            ..Default::default()
        });
        let d = compare_json(&json!([1, 2, 2, 3]), &json!([3, 2, 1]), &r, &Correlation::default());
        assert_eq!(kinds(&d), vec![(DifferenceKind::ElementRemoved, "$[2]")]);
        let d = compare_json(
            &json!([{"a": 1}, {"a": 2}]),
            &json!([{"a": 2}, {"a": 5}]),
            &r,
            &Correlation::default(),
        );
        assert_eq!(kinds(&d), vec![(DifferenceKind::ValueChanged, "$[0].a")]);
    }

    #[test]
    fn keyed_arrays_match_by_member() {
        let r = rules(Comparison {
            array_rules: vec![ArrayRule {
                path: "$.items".into(),
                order: ArrayMode::Unordered,
                key: Some("sku".into()),
            }],
            ..Default::default()
        });
        let d = compare_json(
            &json!({"items": [{"sku": "A", "qty": 1}, {"sku": "B", "qty": 2}, {"sku": "C", "qty": 1}]}),
            &json!({"items": [{"sku": "B", "qty": 3}, {"sku": "A", "qty": 1}, {"sku": "D", "qty": 1}]}),
            &r,
            &Correlation::default(),
        );
        assert_eq!(
            kinds(&d),
            vec![
                (DifferenceKind::ValueChanged, "$.items[1].qty"),
                (DifferenceKind::ElementRemoved, "$.items[2]"),
                (DifferenceKind::ElementAdded, "$.items[2]"),
            ]
        );
    }

    #[test]
    fn correlated_values_are_equal_only_as_exact_pairs() {
        let mut corr = Correlation::default();
        corr.add("order_id", &json!("ord_1001"), &json!("ord_9f3a2c"));
        corr.add("seq", &json!(17), &json!(23));
        let r = rules(Comparison::default());
        // Paired values, and strings that embed them, are the same thing.
        assert!(compare_json(
            &json!({"id": "ord_1001", "self": "/orders/ord_1001/items", "seq": 17}),
            &json!({"id": "ord_9f3a2c", "self": "/orders/ord_9f3a2c/items", "seq": 23}),
            &r,
            &corr
        )
        .is_empty());
        // A coincidental 17 elsewhere is still compared honestly.
        let d = compare_json(&json!({"qty": 17}), &json!({"qty": 18}), &r, &corr);
        assert_eq!(d.len(), 1);
        // The pairing is directional and exact.
        assert_eq!(
            compare_json(&json!({"id": "ord_9f3a2c"}), &json!({"id": "ord_1001"}), &r, &corr).len(),
            1
        );
        assert_eq!(
            compare_json(&json!({"id": "ord_1001"}), &json!({"id": "ord_other"}), &r, &corr).len(),
            1
        );
    }

    #[test]
    fn compares_status_headers_and_body_kinds() {
        let observed = |status, ct: &str, body| Observed {
            status,
            headers: vec![("content-type".into(), ct.into())],
            body,
            exact: ExactNumbers::default(),
        };
        let r = rules(Comparison {
            headers: vec!["Content-Type".into(), "ETag".into()],
            ..Default::default()
        });
        let d = compare(
            &observed(201, "application/json", ObservedBody::Json(json!({"a": 1}))),
            &observed(200, "text/plain", ObservedBody::Text("ok".into())),
            &r,
            &Correlation::default(),
        );
        assert_eq!(
            d.iter().map(|d| d.kind).collect::<Vec<_>>(),
            vec![
                DifferenceKind::StatusChanged,
                DifferenceKind::HeaderChanged,
                DifferenceKind::BodyFormatChanged
            ]
        );
        assert_eq!(d[0].message, "Status changed from 201 Created to 200 OK.");

        let class = rules(Comparison {
            status: StatusMode::Class,
            ..Default::default()
        });
        let same = |s| observed(s, "x", ObservedBody::Empty);
        assert!(compare(&same(200), &same(204), &class, &Correlation::default()).is_empty());
        assert_eq!(compare(&same(200), &same(404), &class, &Correlation::default()).len(), 1);

        let d = compare(
            &observed(200, "x", ObservedBody::Text("a\nbc".into())),
            &observed(200, "x", ObservedBody::Text("a\nbd".into())),
            &rules(Comparison::default()),
            &Correlation::default(),
        );
        assert!(d[0].message.contains("line 2, column 2"));
    }

    #[test]
    fn output_is_deterministic() {
        let b = json!({"z": [3, 1, 2], "a": {"k": [1, {"x": null}]}, "m": 1.5});
        let c = json!({"a": {"k": [1, {}]}, "z": [1, 2, 3, 4], "m": 1.25, "n": true});
        let first = diff(b.clone(), c.clone());
        for _ in 0..20 {
            assert_eq!(diff(b.clone(), c.clone()), first);
        }
    }

    fn at(text: &str) -> time::OffsetDateTime {
        time::OffsetDateTime::parse(text, &time::format_description::well_known::Rfc3339).unwrap()
    }

    /// F02 — the span of a run on a server's clock, from one answer. The run began at
    /// 10:00:00.700 on the engine's clock; the request left 0.2 s later and its answer had
    /// arrived 0.3 s after the run began.
    #[test]
    fn the_span_of_a_run_is_anchored_to_the_run_and_the_answer() {
        use std::time::Duration;
        let began = at("2026-11-29T10:00:00.700Z");
        let (sent, received) = (Duration::from_millis(200), Duration::from_millis(300));
        let read = |text: &str| read_text(text, true).unwrap();
        let inside = |span: &RunSpan, text: &str| span.holds(&read(text));

        // The server's clock is the engine's: its header says 10:00:00 (or :01, a moment later).
        for header in ["Sun, 29 Nov 2026 10:00:00 GMT", "Sun, 29 Nov 2026 10:00:01 GMT"] {
            let span = RunSpan::of(Some(header), began, sent, received);
            // Stamped while answering, to the millisecond and to the second.
            for stamp in [
                "2026-11-29T10:00:00.950Z",
                "2026-11-29T10:00:01.000Z",
                "2026-11-29T10:00:00Z",
                "2026-11-29T10:00:01Z",
            ] {
                assert!(inside(&span, stamp), "{header}: {stamp}");
            }
            // Recorded before the run, however recently in terms of "seconds ago".
            for stamp in ["2026-11-29T09:59:57.000Z", "2026-11-29T09:59:57Z", "2026-11-28T10:00:00Z"] {
                assert!(!inside(&span, stamp), "{header}: {stamp}");
            }
            // Still to come.
            for stamp in ["2026-11-29T10:00:05Z", "2026-11-29T11:00:00Z"] {
                assert!(!inside(&span, stamp), "{header}: {stamp}");
            }
        }
        // A server whose clock is five hours behind: the span is on its clock.
        let behind = RunSpan::of(Some("Sun, 29 Nov 2026 05:00:01 GMT"), began, sent, received);
        assert!(inside(&behind, "2026-11-29T05:00:01.020Z"));
        // Its header is implausible for the engine, so a body that follows the engine's clock
        // is taken as a reading too. A header close to the engine's clock is trusted alone.
        assert!(inside(&behind, "2026-11-29T10:00:00.950Z"));
        assert!(!inside(&behind, "2026-11-29T07:30:00Z"));
        let near = RunSpan::of(Some("Sun, 29 Nov 2026 10:00:31 GMT"), began, sent, received);
        assert!(inside(&near, "2026-11-29T10:00:31.100Z") && !inside(&near, "2026-11-29T10:00:00.950Z"));
        // No header, or one that is not a date: the engine's clock, a second either way.
        for header in [None, Some("yesterday")] {
            let span = RunSpan::of(header, began, sent, received);
            assert!(inside(&span, "2026-11-29T10:00:00.950Z") && inside(&span, "2026-11-29T10:00:00Z"));
            assert!(!inside(&span, "2026-11-29T09:59:58Z") && !inside(&span, "2026-11-29T10:00:03Z"));
        }
        // The same answers give the same span: nothing here reads a clock.
        assert_eq!(
            RunSpan::of(Some("Sun, 29 Nov 2026 10:00:00 GMT"), began, sent, received),
            RunSpan::of(Some("Sun, 29 Nov 2026 10:00:00 GMT"), began, sent, received)
        );
    }

    /// F02 — the time of one request that changes state, on the answering server's clock. The
    /// run began at 10:00:00.700 on the engine's clock; the request left 5.2 s later and its
    /// answer had arrived 0.1 s after that. What a server records while carrying it out lies
    /// within it; what was there before the request does not, however long the run has been
    /// going; and two requests that follow each other closely are one stretch of time.
    #[test]
    fn the_time_of_a_request_is_anchored_to_that_request() {
        use std::time::Duration;
        let began = at("2026-11-29T10:00:00.700Z");
        let (sent, received) = (Duration::from_millis(5200), Duration::from_millis(5300));
        let header = Some("Sun, 29 Nov 2026 10:00:05 GMT");
        let request = RunSpan::of_request(header, began, sent, received);
        let run = RunSpan::of(header, began, sent, received);
        let recorded_within = |spans: &[RunSpan], value: Value| recorded_within(&value, spans);
        // Recorded while the request was carried out: to the millisecond, to the second, as a
        // number under any name, and inside a longer text.
        for value in [
            json!("2026-11-29T10:00:05.950Z"),
            json!("2026-11-29T10:00:05Z"),
            json!("2026-11-29T10:00:06Z"),
            json!(1795946405),
            json!("W/\"1795946405950\""),
        ] {
            assert!(recorded_within(&[request], value.clone()), "{value}");
        }
        // There before the request was sent, though within the run; and still to come.
        for value in [
            json!("2026-11-29T10:00:01.500Z"),
            json!("2026-11-29T10:00:03Z"),
            json!(1795946402),
            json!("2026-11-29T10:00:09Z"),
            json!("W/\"1795946401950\""),
            json!("no time in this text"),
        ] {
            assert!(!recorded_within(&[request], value.clone()), "{value}");
        }
        assert!(run.holds(&read_text("2026-11-29T10:00:01.500Z", true).unwrap()));
        // Nothing the run changed: nothing was recorded by it.
        assert!(!recorded_within(&[], json!("2026-11-29T10:00:05Z")));
        // Without a header the engine's clock stands in, a second either way.
        let undated = RunSpan::of_request(None, began, sent, received);
        assert!(recorded_within(&[undated], json!("2026-11-29T10:00:05.950Z")));
        assert!(!recorded_within(&[undated], json!("2026-11-29T10:00:03.000Z")));
        // A request that follows closely is the same stretch of time; one a minute later is
        // another, and so is one whose time was read from another clock.
        let mut stretch = request;
        let next = RunSpan::of_request(
            Some("Sun, 29 Nov 2026 10:00:07 GMT"),
            began,
            Duration::from_millis(6400),
            Duration::from_millis(6500),
        );
        assert!(stretch.absorb(&next));
        assert!(recorded_within(&[stretch], json!("2026-11-29T10:00:08Z")));
        assert!(recorded_within(&[stretch], json!("2026-11-29T10:00:05Z")));
        let later = RunSpan::of_request(
            Some("Sun, 29 Nov 2026 10:01:07 GMT"),
            began,
            Duration::from_millis(66_400),
            Duration::from_millis(66_500),
        );
        assert!(!stretch.absorb(&later) && !stretch.absorb(&undated));
        assert!(!recorded_within(&[stretch], json!("2026-11-29T10:00:40Z")));
        assert!(recorded_within(&[stretch, later], json!("2026-11-29T10:01:07Z")));
    }

    /// F20 — what is part of how a time is written, and what is not.
    #[test]
    fn two_times_are_written_the_same_way_only_when_their_spelling_is_the_same() {
        let gap = |x: &str, y: &str| apart(&json!(x), &json!(y), Some("updated_at"));
        // The same spelling: how far apart.
        assert_eq!(gap("2026-01-28T23:22:26Z", "2026-01-28T23:22:29Z"), Some(3.0));
        assert_eq!(gap("2026-01-28T23:22:26+02:00", "2026-01-28T23:22:29+02:00"), Some(3.0));
        assert_eq!(gap("2026-01-28 23:22:26", "2026-01-28 23:22:29"), Some(3.0));
        assert_eq!(gap("1795951736", "1795951739"), Some(3.0));
        // The number of fraction digits is not part of the spelling.
        assert_eq!(gap("2026-01-28T23:22:26.120Z", "2026-01-28T23:22:26.12Z"), Some(0.0));
        assert_eq!(gap("2026-01-28T23:22:26.5Z", "2026-01-28T23:22:26Z"), Some(0.5));
        // Another separator, zone designator, padding, format or JSON type: not a pair.
        for (x, y) in [
            ("2026-01-28T23:22:26Z", "2026-01-28T23:22:26+00:00"),
            ("2026-01-28T23:22:26Z", "2026-01-28T23:22:26-00:00"),
            ("2026-01-28T23:22:26Z", "2026-01-28 23:22:26Z"),
            ("2026-01-28T23:22:26Z", "2026-01-28t23:22:26z"),
            ("2026-01-28T23:22:26Z", "2026-01-29T01:22:26+02:00"),
            ("2026-01-28T23:22:26Z", " 2026-01-28T23:22:26Z"),
            ("2026-01-28 23:22:26", "2026-01-28T23:22:26"),
            ("2026-01-28 23:22:26", "2026-01-28 23:22:26 UTC"),
            ("2026-01-28 23:22:26 UTC", "2026-01-28 23:22:26 GMT"),
            ("Wed, 28 Jan 2026 23:22:26 +0000", "28 Jan 2026 23:22:26 +0000"),
            ("Wed, 28 Jan 2026 23:22:26 +0000", "Wed, 28 Jan 2026 23:22:26 GMT"),
            ("1795951736", "01795951736"),
            ("1795951736", "1795951736 "),
            ("1795951736", "1795951736000"),
        ] {
            assert_eq!(gap(x, y), None, "{x:?} / {y:?}");
        }
        assert_eq!(apart(&json!(1795951736), &json!("1795951736"), Some("updated_at")), None);
    }

    /// F02 — a text is split into the times in it and the rest, whatever else it holds.
    #[test]
    fn a_text_is_split_into_the_times_in_it_and_the_rest() {
        let split = |text: &str| -> Vec<String> {
            pieces(text)
                .into_iter()
                .map(|(time, piece)| format!("{}{piece}", if time { "T:" } else { "" }))
                .collect()
        };
        assert_eq!(split("W/\"1795951736123\""), ["W/\"", "T:1795951736123", "\""]);
        assert_eq!(split("req-1795951736"), ["req-", "T:1795951736"]);
        assert_eq!(
            split("généré 2026-11-28T23:22:26.120Z à Paris"),
            ["généré ", "T:2026-11-28T23:22:26.120Z", " à Paris"]
        );
        assert_eq!(split("2026-11-28 23:22:26+02:00;x"), ["T:2026-11-28 23:22:26+02:00", ";x"]);
        assert_eq!(
            split("2026-11-28 23:22:26 and 2026-11-28T23:22:27-0500"),
            ["T:2026-11-28 23:22:26", " and ", "T:2026-11-28T23:22:27-0500"]
        );
        assert_eq!(split("日本1795951736語"), ["日本", "T:1795951736", "語"]);
        // Fewer than ten digits, or a date and time cut short, are text.
        assert_eq!(split("v12 build 345"), ["v12 build 345"]);
        assert_eq!(split("2026-11-28T23:22:2"), ["2026-11-28T23:22:2"]);
        assert_eq!(split("2026-11-28T23:22:26."), ["T:2026-11-28T23:22:26", "."]);
        assert!(split("").is_empty());
        assert_eq!(split("é"), ["é"]);
    }

    /// F02 — two texts that are the same but for times in them that lie within the run.
    #[test]
    fn times_inside_two_texts_are_read_only_where_the_rest_is_the_same() {
        let began = time::OffsetDateTime::now_utc();
        // The answer arrived five seconds into the run.
        let span = RunSpan::of(None, began, std::time::Duration::from_secs(1), std::time::Duration::from_secs(5));
        let now = (began + time::Duration::milliseconds(500)).unix_timestamp();
        let gap = |x: &str, y: &str| within_text(x, y, (span, span));
        assert_eq!(gap(&format!("W/\"{now}\""), &format!("W/\"{now}\"")), Some(0.0));
        assert_eq!(gap(&format!("req-{now}"), &format!("req-{}", now + 1)), Some(1.0));
        // Seconds with a fraction: the fraction belongs to the reading.
        assert_eq!(gap(&format!("t={now}.250;a"), &format!("t={now}.750;a")), Some(0.0));
        // Anything else that differs, and there is no reading to speak of.
        assert_eq!(gap(&format!("req-{now}"), &format!("job-{now}")), None);
        assert_eq!(gap(&format!("req-{now}-7"), &format!("req-{now}-8")), None);
        assert_eq!(gap(&format!("req-{now}"), &format!("req-{now}x")), None);
        assert_eq!(gap(&format!("t={now}.250;a"), &format!("t={now}.750;b")), None);
        // Digits that are not a time of this run are text: equal, they are no reading.
        assert_eq!(gap("order-1234567890123", "order-1234567890123"), None);
        assert_eq!(gap("order-1234567890123", "order-1234567890124"), None);
        assert_eq!(gap(&format!("req-{}", now - 86_400), &format!("req-{}", now - 86_400)), None);
        // A time of this run beside digits that are equal on both sides.
        assert_eq!(
            gap(&format!("1234567890123/{now}"), &format!("1234567890123/{}", now + 2)),
            Some(2.0)
        );
        assert_eq!(gap("", ""), None);
    }

    /// F83 — which numbers are kept as written, and when two of them are the same number.
    #[test]
    fn numbers_beyond_a_float_are_kept_as_written() {
        let kept = |json: &str| ExactNumbers::of(json).0.into_iter().map(|(_, exact)| exact).collect::<Vec<_>>();
        assert_eq!(
            kept(r#"{"a": 12345678901234567890123, "b": "x", "c": [1000000000000000.12, -0.5, 17]}"#),
            ["100000000000000012e-2", "12345678901234567890123e0"]
        );
        // Digits inside a string are text; a whole number that fits in 64 bits is exact already.
        assert!(kept(r#"{"a": "12345678901234567890123", "b": 18446744073709551615, "c": "\"1234567890123456789012"}"#).is_empty());
        // The same number however it is written.
        assert_eq!(kept("[1.2345678901234567890123e22]"), kept("[12345678901234567890123]"));
        assert_eq!(kept("[123456789012345678901230E-1]"), kept("[12345678901234567890123.000]"));
        let (b, c) = (
            ExactNumbers::of("[12345678901234567890123]"),
            ExactNumbers::of("[12345678901234567890124]"),
        );
        let float: f64 = "12345678901234567890123".parse().unwrap();
        assert_eq!(
            ExactNumbers::differ(&b, &c, float),
            Some((
                Some("12345678901234567890123".to_string()),
                Some("12345678901234567890124".to_string())
            ))
        );
        assert_eq!(ExactNumbers::differ(&b, &b, float), None);
    }
}
