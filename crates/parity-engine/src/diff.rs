//! Semantic comparison of two observed responses.
//!
//! Everything here is a pure function of its inputs: the same pair of
//! responses and the same rules always produce the same differences, in the
//! same order, with the same wording.

use crate::config::{ArrayMode, BodyMode, CompiledComparison, NullMode, StatusMode};
use crate::identity::{Judgement, Site};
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
    /// Two valid timestamps no more than a minute apart.
    Clock,
    /// Two valid past timestamps on a resource that each environment holds its own copy of.
    RecordedTime,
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
}

/// Whether the comparison in progress is one whose result is reported (as opposed to a probe,
/// or a replay made to check for nondeterminism).
fn tallying() -> bool {
    TALLY.with(|cell| cell.borrow().is_some())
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
    TALLY.with(|cell| *cell.borrow_mut() = Some(Normalized::default()));
    let differences = compare(baseline, candidate, rules, corr);
    let counts = TALLY.with(|cell| cell.borrow_mut().take()).unwrap_or_default();
    (differences, counts)
}

// ───────────────────────────── entry points ─────────────────────────────

/// Compares two observed responses under `rules`.
pub fn compare(baseline: &Observed, candidate: &Observed, rules: &CompiledComparison, corr: &Correlation) -> Vec<Difference> {
    let mut out = Vec::new();
    compare_status(baseline.status, candidate.status, rules.status, &mut out);
    compare_headers(baseline, candidate, rules, corr, &mut out);
    // A success compared with an error is two different documents, not one document with
    // many changed fields. Report it once instead of field by field.
    let class_changed = baseline.status / 100 != candidate.status / 100;
    match (&baseline.body, &candidate.body) {
        (ObservedBody::Json(b), ObservedBody::Json(c)) if class_changed && rules.body != BodyMode::Ignore => {
            let mut scratch = Vec::new();
            compare_bodies(&baseline.body, &candidate.body, rules, corr, &mut scratch);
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
        _ => compare_bodies(&baseline.body, &candidate.body, rules, corr, &mut out),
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
            (Some(b), Some(c)) if !corr.strings_equal(b, c) && identity_judgement(rules, &[], b, c, true) == Judgement::Same => {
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
    out: &mut Vec<Difference>,
) {
    if rules.body == BodyMode::Ignore {
        return;
    }
    use ObservedBody::*;
    match (baseline, candidate) {
        (Empty, Empty) => {}
        (Json(b), Json(c)) if rules.body == BodyMode::Semantic => {
            let _standing = Standing::enter(rules, b, c);
            let mut walker = Walker {
                rules,
                corr,
                probe: false,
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

/// See [`STANDING`]: the wrapper, the identifier member of each object being walked, the
/// lists being walked whose elements have the same identifiers in both answers whichever way
/// they are read (how deep the list is, and the member that identifies its elements), and the
/// places where the two answers hold the two identifiers of a pair.
type Position = (
    Option<String>,
    Vec<Option<String>>,
    Vec<(usize, String)>,
    std::collections::HashSet<crate::identity::PlaceClass>,
);

thread_local! {
    /// Where the comparison in progress on this thread stands, as far as identity needs to
    /// know: the member that wraps the answer's resources, and, for each object being walked,
    /// the member that holds its own identifier. Kept here like [`TALLY`]: a comparison is one
    /// synchronous call.
    static STANDING: std::cell::RefCell<Position> = std::cell::RefCell::new((None, Vec::new(), Vec::new(), std::collections::HashSet::new()));
}

/// Sets [`STANDING`] for one answer, and puts back what was there when the comparison ends.
struct Standing(Option<Position>);

impl Standing {
    fn enter(rules: &CompiledComparison, baseline: &Value, candidate: &Value) -> Standing {
        let Some(identity) = &rules.identity else { return Standing(None) };
        let wrapper = crate::identity::envelope(baseline, identity.fields());
        // Asked only where it can matter: the request carried something an answer might
        // repeat, and the comparison is the one between the two environments.
        let shown = match rules.request.as_deref() {
            Some(request) if tallying() && !rules.carried.is_empty() => identity.shown_in(request, baseline, candidate),
            _ => std::collections::HashSet::new(),
        };
        Standing(Some(STANDING.with(|cell| cell.replace((wrapper, Vec::new(), Vec::new(), shown)))))
    }
}

impl Drop for Standing {
    fn drop(&mut self) {
        if let Some(before) = self.0.take() {
            STANDING.with(|cell| *cell.borrow_mut() = before);
        }
    }
}

/// Whether `path` is the identifier of an element of a list whose two sides hold the same
/// resources whichever way its identifiers are read. See [`Walker::array_by_identity`].
fn same_either_way(path: &[PathElem]) -> bool {
    STANDING.with(|cell| {
        cell.borrow()
            .2
            .iter()
            .any(|(depth, field)| path.len() == depth + 2 && matches!(path.last(), Some(PathElem::Key(key)) if key == field))
    })
}

/// Where the value at `path` stands in the answer being compared: for the request the rules
/// were compiled for, and whether as the identifier of the object that holds it.
fn at_site<R>(rules: &CompiledComparison, path: &[PathElem], f: impl FnOnce(&Site) -> R) -> R {
    STANDING.with(|cell| {
        let standing = cell.borrow();
        let own = match (path.last(), standing.1.last()) {
            (Some(PathElem::Key(key)), Some(Some(member))) => key == member,
            _ => false,
        };
        f(&Site {
            request: rules.request.as_deref(),
            envelope: standing.0.as_deref(),
            path,
            own,
        })
    })
}

/// What the identity map says about two strings that differ, where they stand, with the
/// baseline's own address first rewritten as the candidate's (a link is both an address and an
/// identifier).
fn identity_judgement(rules: &CompiledComparison, path: &[PathElem], baseline: &str, candidate: &str, count: bool) -> Judgement {
    let Some(identity) = &rules.identity else {
        return Judgement::Unknown;
    };
    let count = count && tallying();
    let theirs = Value::String(candidate.to_string());
    let judge = |text: &str| {
        at_site(rules, path, |site| {
            identity.judge_at(site, &Value::String(text.to_string()), &theirs, count)
        })
    };
    match judge(baseline) {
        Judgement::Unknown => match rules.in_candidate_terms(baseline) {
            Some(rewritten) if rewritten != baseline => judge(&rewritten),
            _ => Judgement::Unknown,
        },
        other => other,
    }
}

/// Compares two JSON documents (used directly by tests and by the nondeterminism check).
pub fn compare_json(baseline: &Value, candidate: &Value, rules: &CompiledComparison, corr: &Correlation) -> Vec<Difference> {
    let mut out = Vec::new();
    let _standing = Standing::enter(rules, baseline, candidate);
    let mut walker = Walker {
        rules,
        corr,
        probe: false,
        separate: 0,
        unsettled: 0,
        out: &mut out,
    };
    walker.value(&mut Vec::new(), baseline, candidate);
    out
}

// ───────────────────────────── the walker ─────────────────────────────

struct Walker<'a> {
    rules: &'a CompiledComparison,
    corr: &'a Correlation,
    /// Probe mode stops at the first difference (used for equality tests).
    probe: bool,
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
            difference.message.push_str(" This is inside a resource whose identifier could not be settled between the two environments, so it may be a difference between two different resources.");
        }
        self.out.push(difference);
    }

    fn equal(&self, path: &mut Vec<PathElem>, b: &Value, c: &Value) -> bool {
        let mut scratch = Vec::new();
        let mut probe = Walker {
            rules: self.rules,
            corr: self.corr,
            probe: true,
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
                    // The same JSON type as well as the same format: digits in a string are not a number.
                    RuleKind::Clock => comparable && apart(b, c, key).is_some_and(|gap| gap <= seconds as f64),
                    // Two times written the same way; how far apart is not compared.
                    RuleKind::RecordedTime => comparable && apart(b, c, key).is_some(),
                    RuleKind::Unordered | RuleKind::NaturalKey => false,
                };
            if settled {
                if b != c && !self.probe {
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
                if x == y && self.same_identifier(path, b) {
                    // Reported: the same identifier, naming a different resource in each.
                } else if self.corr.strings_equal(x, y) {
                    if x == y && !self.probe && self.rules.points_at_baseline(x) {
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
                    if !self.probe {
                        tally(|t| t.address += 1);
                    }
                } else if self.separate > 0 && self.rules.resource_times && both_past(b, c, key) {
                    // `normalize: [resource_times]` in the configuration.
                    if !self.probe {
                        tally(|t| t.resource_times += 1);
                    }
                } else if let Some(seconds) = apart(b, c, key).filter(|s| *s <= 60.0) {
                    let message = format!(
                        "`{}` holds two timestamps {seconds:.0} s apart ({} / {}). Two servers stamping the same request with their own clocks look like this, and so does a timestamp that is slightly wrong.",
                        render(path),
                        quote(x),
                        quote(y)
                    );
                    self.unsettle(path, b, c, Unsettled::Clock, message);
                } else if self.separate > 0 && both_past(b, c, key) {
                    let message = format!(
                        "`{}` holds a different past time in each environment ({} / {}), on a resource that each environment holds its own copy of. Each copy has its own history, which cannot be told from a wrong time here.",
                        render(path),
                        quote(x),
                        quote(y)
                    );
                    self.unsettle(path, b, c, Unsettled::RecordedTime, message);
                } else {
                    match identity_judgement(self.rules, path, x, y, !self.probe) {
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
                        Judgement::Unsettled(why) => self.unsettled_identifier(path, b, c, &why),
                        Judgement::Unknown => {
                            let message = format!("`{}` changed from {} to {}.", render(path), quote(x), quote(y));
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
        // Integers are compared exactly; anything else numerically.
        let exact_equal = match (x.as_i64(), y.as_i64(), x.as_u64(), y.as_u64()) {
            (Some(a), Some(b), _, _) => Some(a == b),
            (_, _, Some(a), Some(b)) => Some(a == b),
            _ => None,
        };
        if exact_equal == Some(true) {
            self.same_identifier(path, b);
            return;
        }
        let (xf, yf) = (x.as_f64().unwrap_or(f64::NAN), y.as_f64().unwrap_or(f64::NAN));
        if exact_equal.is_none() && xf == yf {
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
        // Two numbers under a member named as a time, both plausible as seconds (or both as
        // milliseconds) since 1970, a moment apart: two clocks, or a time that is slightly wrong.
        let key = path.iter().rev().find_map(|elem| match elem {
            PathElem::Key(key) => Some(key.as_str()),
            PathElem::Index(_) => None,
        });
        if let Some(seconds) = apart(b, c, key).filter(|s| *s <= 60.0) {
            let message = format!(
                "`{}` holds two times {seconds:.0} s apart ({x} / {y}, since 1970). Two servers stamping the same request with their own clocks look like this, and so does a time that is slightly wrong.",
                render(path)
            );
            self.unsettle(path, b, c, Unsettled::Clock, message);
            return;
        }
        if let Some(identity) = self.rules.identity.as_ref() {
            // A number is an identifier only where its place says so; the map decides.
            match at_site(self.rules, path, |site| identity.judge_at(site, b, c, tallying() && !self.probe)) {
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
                Judgement::Unsettled(why) => {
                    self.unsettled_identifier(path, b, c, &why);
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
        } else if delta.abs() <= 1e-9 * magnitude.max(1.0) {
            message.push_str(" This looks like floating-point noise; a numeric tolerance would absorb it.");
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

    /// Where both environments write the same identifier: whether, by what is established
    /// about identifiers, it names the same resource in both. Reports it and returns `true`
    /// when it does not, or when that cannot be told.
    ///
    /// Only in the comparison between the two environments. When the engine compares one
    /// environment with itself (a replay), every value is in that environment's own terms,
    /// and a correspondence between the two environments has nothing to say.
    fn same_identifier(&mut self, path: &[PathElem], value: &Value) -> bool {
        if !tallying() {
            return false;
        }
        // A member named as a secret is never looked up as an identifier, and never quoted.
        if matches!(path.last(), Some(PathElem::Key(key)) if crate::redact::is_default_sensitive_field(key)) {
            return false;
        }
        if same_either_way(path) {
            return false;
        }
        let Some(identity) = self.rules.identity.as_ref() else {
            return false;
        };
        match self.held_alike(identity, path, value, None) {
            Judgement::Different(why) => {
                let message = format!("`{}` refers to a different resource: {why}.", render(path));
                self.push(DifferenceKind::ValueChanged, path, Some(value), Some(value), message);
                true
            }
            Judgement::Unsettled(why) => {
                let message = format!(
                    "`{}` holds the same identifier in both environments ({}): {why}.",
                    render(path),
                    preview(value)
                );
                // (Said of the identifier itself, not of something inside its resource.)
                let inside = std::mem::take(&mut self.unsettled);
                self.unsettle(path, value, value, Unsettled::Identity, message);
                self.unsettled = inside;
                true
            }
            _ => false,
        }
    }

    /// What the map says of one value both answers hold at `path`. `own` says whether it is
    /// the identifier of the object that holds it, where the walk has not said so yet.
    fn held_alike(&self, identity: &crate::identity::IdentityMap, path: &[PathElem], value: &Value, own: Option<bool>) -> Judgement {
        STANDING.with(|cell| {
            let standing = cell.borrow();
            let own = own.unwrap_or(match (path.last(), standing.1.last()) {
                (Some(PathElem::Key(key)), Some(Some(member))) => key == member,
                _ => false,
            });
            identity.same_value_at(
                &Site {
                    request: self.rules.request.as_deref(),
                    envelope: standing.0.as_deref(),
                    path,
                    own,
                },
                value,
                &self.rules.carried,
                &standing.3,
            )
        })
    }

    /// Why the identifier of the element at `index` of the list at `path` is a change by
    /// itself. See [`crate::identity::IdentityMap::listed_twice`].
    fn listed_twice(&self, path: &mut Vec<PathElem>, index: usize, field: &str, value: &Value, baseline_side: bool) -> Option<String> {
        let identity = self.rules.identity.as_ref()?;
        path.push(PathElem::Index(index));
        path.push(PathElem::Key(field.to_string()));
        let why = STANDING.with(|cell| {
            identity.listed_twice(
                &Site {
                    request: self.rules.request.as_deref(),
                    envelope: cell.borrow().0.as_deref(),
                    path,
                    own: true,
                },
                value,
                baseline_side,
            )
        });
        path.pop();
        path.pop();
        why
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

    /// Two identifiers that differ and are neither equal nor a change, for a reason the
    /// identity map states.
    fn unsettled_identifier(&mut self, path: &[PathElem], b: &Value, c: &Value, why: &str) {
        let message = format!(
            "`{}` holds a different identifier in each environment ({} / {}): {why}.",
            render(path),
            preview(b),
            preview(c)
        );
        self.unsettle(path, b, c, Unsettled::Identity, message);
    }

    /// Reports a difference that is neither called a change nor treated as equal.
    fn unsettle(&mut self, path: &[PathElem], b: &Value, c: &Value, why: Unsettled, message: String) {
        self.push(DifferenceKind::ValueChanged, path, Some(b), Some(c), message);
        if let Some(last) = self.out.last_mut() {
            last.unsettled = Some(why);
            last.unresolved_identity = why == Unsettled::Identity;
        }
    }

    /// Two servers handling the same request stamp it with their own clocks. Timestamps
    /// that are both valid and no further apart than the configured skew are the same moment.
    fn same_moment(&self, x: &str, y: &str) -> bool {
        let Some(skew) = self.rules.clock_skew else { return false };
        apart(&Value::String(x.to_string()), &Value::String(y.to_string()), None).is_some_and(|gap| gap <= skew)
    }

    /// What is established about two objects whose identifiers differ: the same resource, made
    /// separately by each environment (`Same`); or nothing (`Unresolved`). Judged where the
    /// object stands: the identifier of a board says nothing about a user.
    fn resource(
        &self,
        path: &mut Vec<PathElem>,
        b: &serde_json::Map<String, Value>,
        c: &serde_json::Map<String, Value>,
    ) -> Option<Judgement> {
        let identity = self.rules.identity.as_ref()?;
        // The member that identifies it, in the baseline's spelling, on both sides.
        let field = crate::identity::id_member(b, identity.fields()).ok().flatten()?;
        match (b.get(field), c.get(field)) {
            (Some(x), Some(y)) if x != y => {
                path.push(PathElem::Key(field.to_string()));
                let judged = STANDING.with(|cell| {
                    identity.resource_at(
                        &Site {
                            request: self.rules.request.as_deref(),
                            envelope: cell.borrow().0.as_deref(),
                            path,
                            own: true,
                        },
                        x,
                        y,
                    )
                });
                path.pop();
                judged
            }
            // The same identifier in both, where it cannot be told whether it names the same
            // resource in each: what else differs inside is a difference between what may be
            // two different resources. Only between the two environments; an environment
            // compared with itself has one set of identifiers.
            (Some(x), Some(_)) if tallying() => {
                path.push(PathElem::Key(field.to_string()));
                if same_either_way(path) {
                    path.pop();
                    return None;
                }
                let judged = self.held_alike(identity, path, x, Some(true));
                path.pop();
                matches!(judged, Judgement::Unsettled(_)).then_some(Judgement::Unresolved)
            }
            _ => None,
        }
    }

    fn object(&mut self, path: &mut Vec<PathElem>, b: &serde_json::Map<String, Value>, c: &serde_json::Map<String, Value>) {
        let resource = self.resource(path, b, c);
        match resource {
            Some(Judgement::Same) => self.separate += 1,
            Some(_) => self.unsettled += 1,
            None => {}
        }
        // Which member is this object's own identifier, for the values under it.
        let own = self
            .rules
            .identity
            .as_ref()
            .map(|identity| crate::identity::id_member(b, identity.fields()).ok().flatten().map(str::to_string));
        if let Some(member) = own.clone() {
            STANDING.with(|cell| cell.borrow_mut().1.push(member));
        }
        self.members(path, b, c);
        if own.is_some() {
            STANDING.with(|cell| cell.borrow_mut().1.pop());
        }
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
            let before = self.out.len();
            let mut ordered = Vec::new();
            {
                let mut probe = Walker {
                    rules: self.rules,
                    corr: self.corr,
                    probe: true,
                    separate: self.separate,
                    unsettled: self.unsettled,
                    out: &mut ordered,
                };
                probe.array_ordered(path, b, c);
            }
            // Resources known under each environment's own identifier are compared each with
            // itself; only their order is set aside.
            if !self.array_by_identity(path, b, c, false) {
                self.array_unordered(path, b, c);
            }
            if !ordered.is_empty() && self.out.len() == before && !self.probe {
                let id = id.to_string();
                tally(|t| *t.approved.entry(id).or_default() += 1);
            }
            return;
        }
        match (mode, key) {
            (_, Some(key)) => self.array_keyed(path, b, c, key),
            (ArrayMode::Unordered, None) => {
                if !self.array_by_identity(path, b, c, false) {
                    self.array_unordered(path, b, c)
                }
            }
            (ArrayMode::Ordered, None) => {
                if !self.array_by_identity(path, b, c, true) {
                    self.array_ordered(path, b, c)
                }
            }
        }
    }

    /// A list of resources of which at least one is known under a different identifier in each
    /// environment is aligned by identity, not by position: the same resource is compared with
    /// itself wherever each side happens to list it. Order is then judged on its own, where
    /// `ordered` says it is compared at all. Returns `false` when the list is not such a list.
    fn array_by_identity(&mut self, path: &mut Vec<PathElem>, b: &[Value], c: &[Value], ordered: bool) -> bool {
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
        // The kind of resource this list holds, where it stands: only pairs of that kind align it.
        let kind = at_site(self.rules, path, |site| identity.items_kind(site));
        // Where only a word says what the list holds (a member named for the kind, an address
        // that ends in the same word as the list the kind was declared for), the two lists
        // hold the same identifiers as written, and a pair says that one of them is a
        // different resource in each environment, the list can be read in two ways: as
        // written, each element with the one that has its identifier, or through the pairs.
        //
        // * Only the pairs make the two lists agree: the list holds that kind of resource,
        //   and is compared through the pairs like the kind's own list.
        // * Only reading as written does: it is compared as written, and whether an
        //   identifier names the same resource in both is asked of each, where it stands.
        // * Both do (the elements say nothing but their identifiers, and the pairs only
        //   reorder them): the two lists hold the same resources either way.
        // * Neither does: something differs whichever way it is read. It is reported as
        //   read through the pairs.
        let by_name = STANDING.with(|cell| {
            path.push(PathElem::Index(0));
            path.push(PathElem::Key(field.to_string()));
            let by_name = identity.by_name_alone(&Site {
                request: self.rules.request.as_deref(),
                envelope: cell.borrow().0.as_deref(),
                path,
                own: true,
            });
            path.pop();
            path.pop();
            by_name
        });
        let sorted = |ids: &[Value]| {
            let mut texts: Vec<String> = ids.iter().map(Value::to_string).collect();
            texts.sort();
            texts
        };
        let distinct = |ids: &[Value]| {
            let mut texts = sorted(ids);
            texts.dedup();
            texts.len() == ids.len()
        };
        let two_readings = by_name
            && sorted(&ids_b) == sorted(&ids_c)
            && distinct(&ids_b)
            && ids_b
                .iter()
                .any(|id| identity.counterpart_in(kind, id).is_some_and(|theirs| theirs != id));
        let (mut as_written, mut either_way) = (false, false);
        if two_readings {
            let row = |id: &Value| ids_c.iter().position(|other| other == id);
            let without_identifier = |item: &Value| {
                let mut item = item.clone();
                if let Some(object) = item.as_object_mut() {
                    object.remove(field);
                }
                item
            };
            let (mut written, mut paired) = (true, true);
            for (i, id) in ids_b.iter().enumerate() {
                path.push(PathElem::Index(i));
                written = written && row(id).is_some_and(|j| self.equal(path, &without_identifier(&b[i]), &without_identifier(&c[j])));
                let theirs = identity.counterpart_in(kind, id).unwrap_or(id);
                paired = paired && row(theirs).is_some_and(|j| self.equal(path, &b[i], &c[j]));
                path.pop();
            }
            as_written = written;
            either_way = written && paired;
        }
        if either_way {
            STANDING.with(|cell| cell.borrow_mut().2.push((path.len(), field.to_string())));
        }
        let compared = self.array_aligned(path, b, c, ordered, field, kind, as_written);
        if either_way {
            STANDING.with(|cell| cell.borrow_mut().2.pop());
        }
        compared
    }

    /// The elements of two lists of resources, each with the one it is, by the pairs of
    /// `kind`, or, where `as_written` says so, by the identifiers as they are written.
    #[allow(clippy::too_many_arguments)]
    fn array_aligned(
        &mut self,
        path: &mut Vec<PathElem>,
        b: &[Value],
        c: &[Value],
        ordered: bool,
        field: &str,
        kind: Option<usize>,
        as_written: bool,
    ) -> bool {
        let Some(identity) = self.rules.identity.clone() else {
            return false;
        };
        let ids = |items: &[Value]| -> Vec<Value> {
            items
                .iter()
                .filter_map(|item| item.as_object().and_then(|o| o.get(field)).cloned())
                .collect()
        };
        let (ids_b, ids_c) = (ids(b), ids(c));
        let counterpart = |id: &Value| identity.counterpart_in(kind, id).filter(|_| !as_written);
        // An identifier under which one environment lists two resources of this keyed list is
        // reported where it stands, below, whatever else is or is not paired.
        let twice = (0..ids_b.len()).any(|i| self.listed_twice(path, i, field, &ids_b[i], true).is_some())
            || (0..ids_c.len()).any(|j| self.listed_twice(path, j, field, &ids_c[j], false).is_some());
        if !as_written && !twice && !ids_b.iter().any(|id| identity.counterpart_in(kind, id).is_some()) {
            // Resources in environments that generate their own identifiers, with nothing
            // saying which is which: there is no telling which element to compare with which.
            // Comparing them by position would report the differences between two different
            // resources as changes.
            let common = ids_b.iter().any(|id| ids_c.contains(id));
            if ordered
                && identity.independent
                && !common
                && b.len() == c.len()
                && b.len() > 1
                && ids_b.iter().chain(&ids_c).all(Value::is_string)
            {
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
            let wanted = counterpart(id).unwrap_or(id);
            match at_c.get(&wanted.to_string()).copied().filter(|j| !taken[*j]) {
                // An identifier that is merely equal on both sides is only the same resource
                // when it is known to be shared, or is not a bare number.
                Some(j) if counterpart(id).is_some() || id.is_string() || ids_c[j] == *id => {
                    taken[j] = true;
                    matched.push((i, j));
                }
                _ => left_b.push(i),
            }
        }
        let left_c: Vec<usize> = (0..c.len()).filter(|j| !taken[*j]).collect();
        // A resource that, by its declared key, exists on one side only is missing or new.
        let (gone, left_b): (Vec<usize>, Vec<usize>) = left_b.into_iter().partition(|i| identity.only_in(kind, &ids_b[*i], true));
        let (new, left_c): (Vec<usize>, Vec<usize>) = left_c.into_iter().partition(|j| identity.only_in(kind, &ids_c[*j], false));
        for &i in &gone {
            self.removed(path, i, &b[i]);
        }
        for &j in &new {
            self.added(path, j, &c[j]);
        }
        // Elements left over because one environment lists two resources of this keyed list
        // under one identifier, where the other lists them under two. Nothing says which
        // element is which, so they are not compared with each other; the identifier is the
        // change, and is reported where it stands.
        let (twice_b, left_b): (Vec<usize>, Vec<usize>) = left_b
            .into_iter()
            .partition(|i| self.listed_twice(path, *i, field, &ids_b[*i], true).is_some());
        let (twice_c, left_c): (Vec<usize>, Vec<usize>) = left_c
            .into_iter()
            .partition(|j| self.listed_twice(path, *j, field, &ids_c[*j], false).is_some());
        for k in 0..twice_b.len().max(twice_c.len()) {
            let (i, j) = (twice_b.get(k).copied(), twice_c.get(k).copied());
            let why = i
                .and_then(|i| self.listed_twice(path, i, field, &ids_b[i], true))
                .or_else(|| j.and_then(|j| self.listed_twice(path, j, field, &ids_c[j], false)))
                .unwrap_or_default();
            path.push(PathElem::Index(i.or(j).unwrap_or_default()));
            path.push(PathElem::Key(field.to_string()));
            let message = format!("`{}` refers to a different resource: {why}.", render(path));
            self.push(
                DifferenceKind::ValueChanged,
                path,
                i.map(|i| &ids_b[i]),
                j.map(|j| &ids_c[j]),
                message,
            );
            path.pop();
            path.pop();
        }
        if ordered && left_b.is_empty() && left_c.is_empty() && matched.windows(2).any(|w| w[0].1 > w[1].1) {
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
                if self.is_permutation(path, b, c) {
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
                eq[i * m + j] = self.equal(path, &b[i], &c[j]);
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

    fn is_permutation(&self, path: &mut Vec<PathElem>, b: &[Value], c: &[Value]) -> bool {
        let mut used = vec![false; c.len()];
        'outer: for (i, bv) in b.iter().enumerate() {
            path.push(PathElem::Index(i));
            for (j, cv) in c.iter().enumerate() {
                if !used[j] && self.equal(path, bv, cv) {
                    used[j] = true;
                    path.pop();
                    continue 'outer;
                }
            }
            path.pop();
            return false;
        }
        true
    }

    fn array_unordered(&mut self, path: &mut Vec<PathElem>, b: &[Value], c: &[Value]) {
        // Fast path: exact textual matches.
        let mut by_text: HashMap<String, Vec<usize>> = HashMap::new();
        for (j, cv) in c.iter().enumerate().rev() {
            by_text.entry(cv.to_string()).or_default().push(j);
        }
        let mut c_used = vec![false; c.len()];
        let mut b_left = Vec::new();
        for (i, bv) in b.iter().enumerate() {
            match by_text.get_mut(&bv.to_string()).and_then(|v| v.pop()) {
                Some(j) => c_used[j] = true,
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
                    if !c_taken[slot] && self.equal(path, &b[i], &c[j]) {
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
                    // that whatever made them equal is counted.
                    if !self.probe {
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
        // The kind of resource the key member names in this list, where the list stands.
        let kind = self
            .rules
            .identity
            .as_ref()
            .and_then(|identity| at_site(self.rules, path, |site| identity.member_kind(site, key)));
        let key_of = |v: &Value, baseline_side: bool| -> Option<String> {
            v.as_object().and_then(|o| o.get(key)).map(|k| {
                // A baseline element is looked up under its candidate identifier.
                let paired = baseline_side
                    .then(|| self.rules.identity.as_ref().and_then(|identity| identity.counterpart_in(kind, k)))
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

/// The formats a point in time is written in. Two values are compared as times only when
/// both are written the same way.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimeFormat {
    /// `2026-11-28T23:22:26Z`, `2026-11-28T23:22:26.123+02:00`
    Rfc3339,
    /// `2026-11-28 23:22:26` or `2026-11-28T23:22:26`: a date and a time with no zone.
    DateTime,
    /// `Sat, 28 Nov 2026 23:22:26 +0000`
    Rfc2822,
    /// Whole seconds since 1970, as a number or as digits in a string.
    EpochSeconds,
    /// Milliseconds since 1970.
    EpochMillis,
}

/// Whether a member's name says its value is a time. Needed only for bare numbers: `1795951736`
/// under `created` is a time, under `total` it is a number.
fn named_as_a_time(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    let words: Vec<&str> = lower.split(['_', '-', '.']).filter(|w| !w.is_empty()).collect();
    let last = words.last().copied().unwrap_or_default();
    matches!(last, "at" | "time" | "timestamp" | "ts" | "date" | "created" | "updated" | "modified" | "expires" | "expiry" | "since" | "until")
        || ["time", "timestamp", "date"].iter().any(|w| last.ends_with(w))
        // createdAt, expiresAt, lastSeenAt
        || (key.ends_with("At") && key.len() > 2 && key.as_bytes()[key.len() - 3].is_ascii_lowercase())
}

/// Reads a value as a point in time. Recognition is for saying what a difference is and for
/// proposing a rule; nothing is ever made equal by it. A bare number is read as a time only
/// under a member named as one (`key`), and only in the range of plausible dates, where
/// seconds and milliseconds cannot be confused.
pub fn moment(value: &Value, key: Option<&str>) -> Option<(time::OffsetDateTime, TimeFormat)> {
    use time::format_description::well_known::{Rfc2822, Rfc3339};
    let epoch = |n: i128| -> Option<(time::OffsetDateTime, TimeFormat)> {
        // 2000-01-01 to 2100-01-01.
        const SECONDS: std::ops::RangeInclusive<i128> = 946_684_800..=4_102_444_800;
        if !key.is_some_and(named_as_a_time) {
            return None;
        }
        if SECONDS.contains(&n) {
            return time::OffsetDateTime::from_unix_timestamp(n as i64)
                .ok()
                .map(|t| (t, TimeFormat::EpochSeconds));
        }
        if SECONDS.contains(&(n / 1000)) {
            return time::OffsetDateTime::from_unix_timestamp_nanos(n * 1_000_000)
                .ok()
                .map(|t| (t, TimeFormat::EpochMillis));
        }
        None
    };
    match value {
        Value::Number(n) => epoch(n.as_i64()? as i128),
        Value::String(text) => {
            let text = text.trim();
            if text.len() < 10 {
                return None;
            }
            if let Ok(t) = time::OffsetDateTime::parse(text, &Rfc3339) {
                return Some((t, TimeFormat::Rfc3339));
            }
            if text.bytes().all(|c| c.is_ascii_digit()) {
                return epoch(text.parse::<i128>().ok()?);
            }
            // `2026-11-28 23:22:26` and `2026-11-28T23:22:26`, with or without a fraction.
            let bytes = text.as_bytes();
            if bytes.len() >= 19 && bytes[4] == b'-' && bytes[7] == b'-' && (bytes[10] == b' ' || bytes[10] == b'T') && bytes[13] == b':' {
                let number = |range: std::ops::Range<usize>| text.get(range)?.parse::<u32>().ok();
                let fraction_ok = text[19..].is_empty()
                    || (text[19..].starts_with('.') && text[20..].bytes().all(|c| c.is_ascii_digit()) && text.len() > 20);
                if fraction_ok {
                    let date = time::Date::from_calendar_date(
                        number(0..4)? as i32,
                        time::Month::try_from(number(5..7)? as u8).ok()?,
                        number(8..10)? as u8,
                    )
                    .ok()?;
                    let clock = time::Time::from_hms(number(11..13)? as u8, number(14..16)? as u8, number(17..19)? as u8).ok()?;
                    return Some((time::PrimitiveDateTime::new(date, clock).assume_utc(), TimeFormat::DateTime));
                }
            }
            time::OffsetDateTime::parse(text, &Rfc2822).ok().map(|t| (t, TimeFormat::Rfc2822))
        }
        _ => None,
    }
}

/// How many seconds apart two values are, when both are times written the same way.
fn apart(x: &Value, y: &Value, key: Option<&str>) -> Option<f64> {
    let ((a, fa), (b, fb)) = (moment(x, key)?, moment(y, key)?);
    (fa == fb).then(|| (a - b).as_seconds_f64().abs())
}

/// Two times written the same way, both before now.
fn both_past(x: &Value, y: &Value, key: Option<&str>) -> bool {
    let now = time::OffsetDateTime::now_utc();
    matches!((moment(x, key), moment(y, key)), (Some((a, fa)), Some((b, fb))) if fa == fb && a <= now && b <= now)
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
}
