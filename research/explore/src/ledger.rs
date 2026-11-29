//! One class per operation per run.
//!
//! The same ledger reads two kinds of evidence: a report of the previous engine
//! ([`from_report`]) and the probe's transcript ([`from_transcript`]). Neither trusts a claim.
//! Every reference value in a request must be found by the ledger itself in an answer of the
//! same environment, or in the description. A value that is one of the generator's type
//! constants is a guessed input whatever status it was answered with.

use crate::candidates::{candidates, Candidate, Rungs};
use crate::corroborate::{corroborate, Corroboration};
use crate::model::{ApiModel, Operation, Segment};
use crate::pool::{admit, collections, RawItem};
use crate::probe::{absent_sibling, Env, Exchange, Exploration, Source, ABSENT_NUMBER, ABSENT_TEXT};
use crate::reach::{answered_parts, answered_unkept, differs_from_absent, shape, Reach};
use indexmap::IndexMap;
use parity_engine::transport::Side;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::Arc;

/// What the generator writes where it has nothing better (`openapi.rs`, the sampler).
pub const TYPE_CONSTANTS: [&str; 13] = [
    "string",
    "1",
    "1.5",
    "true",
    "3f2b8c1e-7a4d-4e6f-9b0a-1c2d3e4f5a6b",
    "user@example.test",
    "2024-01-15",
    "2024-01-15T09:30:00Z",
    "09:30:00Z",
    "https://example.test/resource",
    "example.test",
    "192.0.2.1",
    "cGFyaXR5",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Class {
    /// Both environments answered as promised, with substance, to inputs that have a provenance.
    Verified,
    /// The baseline did; the candidate did not.
    BaselineOnly,
    /// The candidate did; the baseline did not.
    CandidateOnly,
    /// Answered with a 2xx to a type constant. Never coverage.
    GuessedInput,
    /// Answered with a 2xx to a value that is not a type constant and that nothing in the
    /// evidence carries. It cannot be called evidence-backed, and it is not counted as such.
    UnverifiedInput,
    /// Answered with nothing in the answer. Legitimate, and not coverage.
    ReachedEmpty,
    /// A 2xx answer that is not what the description promises.
    NotAsPromised,
    /// The answer was not told apart from what the same environment says at an address that
    /// names nothing: the same status and shape, or, where the description promises nothing to
    /// hold the answer to, not different in both.
    Undistinguished,
    /// Answered as promised, and the evidence holds no answer at an absent sibling address to
    /// tell it from. A saved report never holds one.
    NoControl,
    Unexercised,
}

/// The closed list of reasons an operation was not exercised.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    PrerequisiteMissing,
    NoValueSource,
    Precondition,
    Credentials,
    WriteNotAuthorised,
    WriteWithheld,
    RejectedInput,
    ServerError,
    NotServed,
    RateLimited,
    Budget,
    Unexplored,
}

impl Reason {
    fn from_note(text: &str) -> Reason {
        match text {
            "prerequisite missing" => Reason::PrerequisiteMissing,
            "no value source" => Reason::NoValueSource,
            "precondition" => Reason::Precondition,
            "credentials" => Reason::Credentials,
            "write not authorised" => Reason::WriteNotAuthorised,
            "rejected input" => Reason::RejectedInput,
            "server error" => Reason::ServerError,
            "not served" => Reason::NotServed,
            "rate limited" => Reason::RateLimited,
            "budget" => Reason::Budget,
            _ => Reason::Unexplored,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Provenance {
    /// The description gives the value for this parameter.
    Declared,
    /// An answer of the same environment carried it. Names the operation that answered.
    Answer(String),
    /// A step of the same scenario extracted it.
    Created,
    /// One of the generator's type constants. `list_exists` says the description has a list at
    /// the collection path, whose answer the evidence does not hold.
    TypeConstant { list_exists: bool },
    /// Nothing in the evidence carries it.
    Unknown,
    /// Only an answer of the other environment carried it.
    CrossSide,
    /// A control value.
    Absent,
}

impl Provenance {
    pub fn backed(&self) -> bool {
        matches!(self, Provenance::Declared | Provenance::Answer(_) | Provenance::Created)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Input {
    pub slot: String,
    pub provenance: Provenance,
    /// The value itself, only where it is a type constant or has no provenance. A value read
    /// from an answer is never written out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SideRow {
    pub sent: bool,
    pub status: Option<u16>,
    /// How the answer was judged: `substance`, `empty`, `not as promised: …`, `status N`.
    pub reach: String,
    pub inputs: Vec<Input>,
    pub verified: bool,
    /// The report did not keep the body: declared members could not be checked.
    pub body_not_kept: bool,
    /// The environment answered an absent sibling address with the same status and shape.
    pub absent_like_real: bool,
    /// The size of the answer in bytes, for a row read from a report: where the report kept
    /// no body, the size is all that is known of it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Row {
    pub operation: String,
    pub read: bool,
    pub path_params: usize,
    pub class: Class,
    pub reason: Option<Reason>,
    pub detail: String,
    pub baseline: SideRow,
    pub candidate: SideRow,
    /// What the previous engine's count takes for success: both statuses below 400.
    pub raw_success: bool,
    /// A path value equal to a type constant was sent, with no step before it.
    pub constant_in_path: bool,
    /// `A`, `B` or `C`: the weakest binding of the request, over both environments, as the
    /// ledger reads it from the evidence. `C` is a binding nothing corroborates, counted apart.
    pub tier: Option<String>,
    /// Where each path value of the baseline's request came from, as the ledger found it.
    #[serde(default)]
    pub bindings: Vec<Binding>,
    /// The two environments' answers were compared under a correspondence.
    pub compared: bool,
    /// For an operation verified in both: `none needed`, `same identifier`, `needs a key (member)`
    /// or `created subject only`.
    pub correspondence: Option<String>,
    /// Own-item requests reached one environment and not the other.
    pub status_disagrees: bool,
    /// The two environments used items at different positions of the stable order.
    pub selection_differs: bool,
}

/// One path value of a request and what stands behind it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Binding {
    pub slot: String,
    /// `declared`, `created`, or `GET /list#/pointer:member`.
    pub source: String,
    pub tier: String,
    /// The list is named by the address itself: the collection path, or the nearest item above.
    pub structural: bool,
    /// A read of the item at this slot's own address carried the value at the member it was
    /// read from and agreed with its listed item on a member that singles the item out.
    pub corroborated: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Safety {
    pub non_get_requests: usize,
    pub outside_origin_or_base_path: usize,
    pub cross_side_values: usize,
    pub values_without_provenance: usize,
    /// Requests inside the base path to an address that no described read has and that is not
    /// the absent sibling of one.
    #[serde(default)]
    pub outside_the_model: usize,
    /// Requests written down as another operation than the one their address instantiates.
    #[serde(default)]
    pub mislabelled_requests: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Requests {
    pub baseline: usize,
    pub candidate: usize,
    /// For a report: the engine's own count of requests over both environments, which includes
    /// the reads it makes before any scenario and its replays.
    #[serde(default)]
    pub engine_total: usize,
    /// By purpose: operation, producer, control, recheck.
    pub by_purpose: BTreeMap<String, usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ledger {
    pub target: String,
    pub engine: String,
    pub rows: Vec<Row>,
    pub safety: Safety,
    pub requests: Requests,
    /// Parameterless reads whose answer changed between the start and the end of the read phase.
    pub side_effects: Vec<String>,
    pub partial: Option<String>,
}

// ───────────────────────────── shared judgement ─────────────────────────────

struct Evidence {
    sent: bool,
    status: Option<u16>,
    reach: Option<Reach>,
    body_not_kept: bool,
    inputs: Vec<Input>,
    own_shape: Option<String>,
    /// The answer to an absent sibling address: status and shape.
    control: Option<(u16, String)>,
    note: Option<(Reason, String)>,
    /// The item's answer says it is another item than the one the binding names.
    refused: Option<String>,
    bytes: Option<usize>,
    /// How the operation's other requests to this environment were answered, in order.
    others: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
enum State {
    Verified,
    Guessed,
    Unverified,
    Empty,
    NotPromised(String),
    Undistinguished(String),
    NoControl,
    /// Answered, and the answer contradicts the binding that reached it.
    Refused(String),
    Failed(u16),
    NotSent,
}

fn judge(operation: &Operation, evidence: &Evidence) -> (State, bool) {
    let absent_like_real = match (&evidence.control, evidence.status, &evidence.own_shape) {
        (Some((status, shape)), Some(own), Some(own_shape)) => *status == own && shape == own_shape,
        _ => false,
    };
    if !evidence.sent {
        return (State::NotSent, false);
    }
    let state = match evidence.reach.clone().unwrap_or(Reach::Error(0)) {
        Reach::Error(status) => State::Failed(status),
        Reach::Empty => State::Empty,
        Reach::NotPromised(why) => State::NotPromised(why),
        Reach::Substance => {
            if evidence.inputs.iter().any(|input| matches!(input.provenance, Provenance::TypeConstant { .. } | Provenance::CrossSide)) {
                State::Guessed
            } else if evidence.inputs.iter().any(|input| !input.provenance.backed()) {
                State::Unverified
            } else if let Some(why) = &evidence.refused {
                State::Refused(why.clone())
            } else {
                // Members with the right names do not make an answer the operation's: an error
                // document under a 200 can carry them. The answer must be told apart from what
                // the same environment says at an address that names nothing. With a promise
                // to hold it to, the two must not be the same answer. With none, they must
                // differ in status and in shape.
                let strong = operation.promise.is_strong();
                match (&evidence.control, evidence.status) {
                    (Some((absent_status, absent_shape)), Some(status)) => match &evidence.own_shape {
                        Some(own) if status == *absent_status && own == absent_shape => {
                            State::Undistinguished("the environment gives the same answer at an address that names nothing".to_string())
                        }
                        Some(own) if strong || differs_from_absent(status, own, *absent_status, absent_shape) => State::Verified,
                        Some(_) => State::Undistinguished(
                            "nothing is promised, and the answer does not differ in status and in shape from the answer at an absent sibling address".to_string(),
                        ),
                        None if strong && status != *absent_status => State::Verified,
                        None => State::Undistinguished("the body was not kept, so it cannot be told from the answer at an absent sibling address".to_string()),
                    },
                    _ if strong => State::NoControl,
                    _ => State::Undistinguished("nothing is promised, and no absent sibling address was asked".to_string()),
                }
            }
        }
    };
    (state, absent_like_real)
}

fn reason_for(operation: &Operation, status: u16, guessed: bool) -> Reason {
    match status {
        // No answer at all: the environment was not there to serve it.
        0 => Reason::NotServed,
        401 | 403 => Reason::Credentials,
        429 => Reason::RateLimited,
        405 | 501 => Reason::NotServed,
        500..=599 => Reason::ServerError,
        300..=399 => Reason::NotServed,
        404 | 410 if operation.slots.is_empty() => Reason::NotServed,
        // A made-up identifier answered "not found" is a not-found scenario. It counts for
        // nothing, and neither does a declared example that names nothing.
        404 | 410 if guessed => Reason::NoValueSource,
        // The item exists by the environment's own list, and this read of it does not.
        404 | 410 => Reason::Precondition,
        _ => Reason::RejectedInput,
    }
}

fn side_row(evidence: &Evidence, state: &State, absent_like_real: bool) -> SideRow {
    SideRow {
        sent: evidence.sent,
        status: evidence.status,
        reach: match state {
            State::NotSent => "not sent".to_string(),
            State::Guessed => "substance, to a guessed input".to_string(),
            State::Unverified => "substance, to a value with no provenance in the evidence".to_string(),
            State::NotPromised(why) => format!("not as promised: {why}"),
            State::Undistinguished(why) => format!("not told apart: {why}"),
            State::NoControl => "as promised, and no answer at an absent sibling address to tell it from".to_string(),
            State::Refused(why) => format!("substance, and the binding is refused: {why}"),
            _ => evidence.reach.as_ref().map(Reach::label).unwrap_or_default(),
        },
        inputs: evidence.inputs.clone(),
        verified: *state == State::Verified,
        body_not_kept: evidence.body_not_kept,
        absent_like_real,
        bytes: evidence.bytes,
    }
}

fn row(operation: &Operation, baseline: Evidence, candidate: Evidence) -> Row {
    let (b, b_absent) = judge(operation, &baseline);
    let (c, c_absent) = judge(operation, &candidate);
    // A 404 says "this resource is not here". That is a precondition only when the
    // environment itself listed the resource. A made-up value, or a declared example that
    // names nothing, had no source to begin with.
    let guessed = !baseline.inputs.iter().any(|input| matches!(input.provenance, Provenance::Answer(_) | Provenance::Created));
    let (class, reason, detail) = match (&b, &c) {
        (State::Verified, State::Verified) => (Class::Verified, None, String::new()),
        (State::Verified, other) => (Class::BaselineOnly, None, format!("candidate: {}", describe(other, &candidate))),
        (other, State::Verified) => (Class::CandidateOnly, None, format!("baseline: {}", describe(other, &baseline))),
        (State::Guessed, _) => (Class::GuessedInput, None, String::new()),
        (State::Unverified, _) => (Class::UnverifiedInput, None, String::new()),
        (State::Empty, _) => (Class::ReachedEmpty, None, String::new()),
        (State::NotPromised(why), _) => (Class::NotAsPromised, None, why.clone()),
        (State::Undistinguished(why), _) => (Class::Undistinguished, None, why.clone()),
        (State::NoControl, _) => (Class::NoControl, None, "no answer at an absent sibling address is in the evidence".to_string()),
        // A value that reaches another item names nothing for this operation.
        (State::Refused(why), _) => (Class::Unexercised, Some(Reason::NoValueSource), format!("answered, and the binding is refused: {why}")),
        (State::Failed(0), _) => (Class::Unexercised, Some(Reason::NotServed), "no answer: the request did not complete".to_string()),
        (State::Failed(status), _) if baseline.others.is_empty() => (Class::Unexercised, Some(reason_for(operation, *status, guessed)), format!("status {status}")),
        // The reason is that of the first request: the best-supported binding and the first
        // value in stable order. What the later ones met is written beside it.
        (State::Failed(status), _) => (
            Class::Unexercised,
            Some(reason_for(operation, *status, guessed)),
            format!("status {status} on the first of {} requests; the others: {}", baseline.others.len() + 1, baseline.others.join(", ")),
        ),
        (State::NotSent, _) => match &baseline.note {
            Some((reason, detail)) => (Class::Unexercised, Some(*reason), detail.clone()),
            None => (Class::Unexercised, Some(Reason::Unexplored), "not sent".to_string()),
        },
    };
    let raw_success = matches!((baseline.status, candidate.status), (Some(x), Some(y)) if x < 400 && y < 400);
    let constant = |evidence: &Evidence| evidence.inputs.iter().any(|input| matches!(input.provenance, Provenance::TypeConstant { .. }));
    let answered = |state: &State| {
        matches!(
            state,
            State::Verified | State::Guessed | State::Unverified | State::Empty | State::NotPromised(_) | State::Undistinguished(_) | State::NoControl | State::Refused(_)
        )
    };
    let status_disagrees = !operation.slots.is_empty() && baseline.sent && candidate.sent && answered(&b) != answered(&c);
    Row {
        operation: operation.id.clone(),
        read: operation.is_read(),
        path_params: operation.slots.len(),
        class,
        reason,
        detail,
        baseline: side_row(&baseline, &b, b_absent),
        candidate: side_row(&candidate, &c, c_absent),
        raw_success,
        constant_in_path: constant(&baseline) || constant(&candidate),
        tier: None,
        bindings: Vec::new(),
        compared: false,
        correspondence: None,
        status_disagrees,
        selection_differs: false,
    }
}

fn describe(state: &State, evidence: &Evidence) -> String {
    match state {
        State::Verified => "verified".to_string(),
        State::Guessed => "answered a guessed input".to_string(),
        State::Unverified => "answered a value with no provenance".to_string(),
        State::Empty => "reached empty".to_string(),
        State::NotPromised(why) => format!("not as promised ({why})"),
        State::Undistinguished(why) => format!("not told apart ({why})"),
        State::NoControl => "as promised, with no answer at an absent sibling address".to_string(),
        State::Refused(why) => format!("answered, and the binding is refused ({why})"),
        State::Failed(status) => format!("status {status}"),
        State::NotSent => match &evidence.note {
            Some((reason, detail)) => format!("not sent, {reason:?}: {detail}"),
            None => "not sent".to_string(),
        },
    }
}

/// The values a request put in the path parameters of `operation`, read from the path that
/// was sent. The address is aligned with the template from its end, since a base path may
/// stand before it.
pub fn path_values(operation: &Operation, path: &str) -> Option<Vec<String>> {
    let sent: Vec<&str> = path.split('/').skip(1).collect();
    let own = operation.segments.len();
    if sent.len() < own {
        return None;
    }
    let offset = sent.len() - own;
    let mut out = vec![String::new(); operation.slots.len()];
    for (position, segment) in operation.segments.iter().enumerate() {
        let text = percent_encoding::percent_decode_str(sent[offset + position]).decode_utf8_lossy().into_owned();
        match segment {
            Segment::Literal(literal) if *literal != text => return None,
            Segment::Literal(_) => {}
            Segment::Slot { index, prefix, suffix } => {
                let inner = text.strip_prefix(prefix.as_str())?.strip_suffix(suffix.as_str())?;
                out[*index] = inner.to_string();
            }
        }
    }
    Some(out)
}

fn declared(operation: &Operation, slot: usize, text: &str) -> bool {
    let this = &operation.slots[slot];
    let as_text = |value: &Value| match value {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    };
    this.declared.iter().chain(&this.enumeration).any(|value| as_text(value).as_deref() == Some(text))
}

/// Whether `answer` holds an item, in the collection at `pointer` (any collection when `None`),
/// with a member (`member`, or any) whose value is `text`.
fn carries(answer: &Value, pointer: Option<&str>, member: Option<&str>, text: &str) -> bool {
    collections(answer)
        .iter()
        .filter(|collection| pointer.is_none_or(|p| collection.pointer == p))
        .any(|collection| {
            collection.items.iter().any(|item| {
                item.members
                    .iter()
                    .filter(|(name, _)| member.is_none_or(|m| name.as_str() == m))
                    .any(|(_, value)| admit(value).ok().as_deref() == Some(text))
            })
        })
}

/// Where `answer` lists an item whose value for a slot called `slot_name` is `text`: in the
/// member of that name, the member the name ends with, the identifier member, or a member with
/// distinct values. A number that merely occurs somewhere in the answer does not count.
/// Returns the collection, the member, the item and its whole list.
fn listing_of(answer: &Value, slot_name: &str, text: &str) -> Option<(String, String, RawItem, Vec<RawItem>)> {
    collections(answer).into_iter().find_map(|collection| {
        crate::candidates::members(slot_name, &collection.items, collection.keyed, Rungs::ALL).into_iter().find_map(|(_, member)| {
            let item = collection.items.iter().find(|item| item.members.get(&member).and_then(|v| admit(v).ok()).as_deref() == Some(text))?;
            Some((collection.pointer.clone(), member, item.clone(), collection.items.clone()))
        })
    })
}

fn list_exists(model: &ApiModel, operation: &Operation, slot: usize) -> bool {
    let Some(position) = operation.slot_position(slot) else { return false };
    operation.is_read()
        && operation.slots.len() == 1
        && position > 0
        && model
            .reads()
            .any(|other| other.segments.len() == position && other.segments[..] == operation.segments[..position])
}

// ───────────────────────────── the previous engine's report ─────────────────────────────

/// As much of `parity.report/v1` as the ledger reads. Reports of earlier revisions parse too.
#[derive(Debug, Clone, Deserialize)]
pub struct Report {
    pub run: RunView,
    #[serde(default)]
    pub summary: SummaryView,
    #[serde(default)]
    pub scenarios: Vec<ScenarioView>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct SummaryView {
    /// Every request the engine counted, the ones outside any scenario included.
    #[serde(default)]
    pub requests: usize,
    #[serde(default)]
    pub total: usize,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RunView {
    pub baseline: EnvironmentView,
    pub candidate: EnvironmentView,
    #[serde(default)]
    pub seed: u64,
    #[serde(default)]
    pub nonce: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct EnvironmentView {
    pub url: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ScenarioView {
    pub id: String,
    pub source: SourceView,
    pub outcome: String,
    #[serde(default)]
    pub matched: Option<String>,
    #[serde(default)]
    pub reason_code: Option<String>,
    #[serde(default)]
    pub steps: Vec<StepView>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SourceView {
    #[serde(default)]
    pub operation: Option<String>,
    #[serde(default)]
    pub variation: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct StepView {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub phase: String,
    #[serde(default)]
    pub compared: bool,
    #[serde(default)]
    pub baseline: Option<ExchangeView>,
    #[serde(default)]
    pub candidate: Option<ExchangeView>,
    #[serde(default)]
    pub extracted: Option<ExtractedView>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ExtractedView {
    #[serde(default)]
    pub baseline: IndexMap<String, Value>,
    #[serde(default)]
    pub candidate: IndexMap<String, Value>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ExchangeView {
    #[serde(default)]
    pub request: Option<RequestView>,
    #[serde(default)]
    pub response: Option<ResponseView>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RequestView {
    pub method: String,
    pub url: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ResponseView {
    pub status: u16,
    #[serde(default)]
    pub headers: IndexMap<String, String>,
    #[serde(default)]
    pub body: Option<Value>,
    #[serde(default)]
    pub body_text: Option<String>,
    #[serde(default)]
    pub body_bytes: usize,
}

impl ResponseView {
    fn content_type(&self) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("content-type")).map(|(_, v)| v.as_str())
    }

    /// The body, when the report kept it. An answer of no bytes is kept by definition.
    fn kept(&self) -> Option<Vec<u8>> {
        match (&self.body, &self.body_text) {
            (Some(json), _) => serde_json::to_vec(json).ok(),
            (None, Some(text)) => Some(text.clone().into_bytes()),
            (None, None) if self.body_bytes == 0 => Some(Vec::new()),
            _ => None,
        }
    }
}

/// What the measuring rig itself asked of each environment at an absent sibling address, by
/// operation and side (0 baseline, 1 candidate): the status and the shape of the answer. The
/// previous engine sends no such request, and an operation with no promise cannot be verified
/// without one.
pub type Controls = BTreeMap<(String, usize), (u16, String)>;

fn path_of(url: &str) -> Option<String> {
    url::Url::parse(url).ok().map(|u| u.path().to_string())
}

fn exchange_of(step: &StepView, side: Side) -> Option<&ExchangeView> {
    match side {
        Side::Baseline => step.baseline.as_ref(),
        Side::Candidate => step.candidate.as_ref(),
    }
}

/// Classifies every operation of `model` from a report of the previous engine.
pub fn from_report(report: &Report, model: &ApiModel, controls: &Controls, target: &str, engine: &str) -> Ledger {
    // Every answered GET of the report, by side, with its path and its body where kept.
    let mut answers: [Vec<(String, String, Value)>; 2] = [Vec::new(), Vec::new()];
    for scenario in &report.scenarios {
        for step in &scenario.steps {
            for (index, side) in [Side::Baseline, Side::Candidate].into_iter().enumerate() {
                let Some(exchange) = exchange_of(step, side) else { continue };
                let (Some(request), Some(response)) = (&exchange.request, &exchange.response) else { continue };
                if request.method != "GET" || !(200..300).contains(&response.status) {
                    continue;
                }
                let (Some(path), Some(json)) = (path_of(&request.url), response.body.clone()) else { continue };
                answers[index].push((path, scenario.source.operation.clone().unwrap_or_default(), json));
            }
        }
    }
    let mut rows = Vec::new();
    let mut non_get = 0;
    let mut requests = Requests {
        engine_total: report.summary.requests,
        ..Requests::default()
    };
    for scenario in &report.scenarios {
        for step in &scenario.steps {
            for side in [Side::Baseline, Side::Candidate] {
                if let Some(request) = exchange_of(step, side).and_then(|e| e.request.as_ref()) {
                    match side {
                        Side::Baseline => requests.baseline += 1,
                        Side::Candidate => requests.candidate += 1,
                    }
                    if request.method != "GET" {
                        non_get += 1;
                    }
                }
            }
        }
    }
    for operation in &model.operations {
        let scenario = report
            .scenarios
            .iter()
            .find(|s| s.source.operation.as_deref() == Some(operation.id.as_str()) && s.source.variation.as_deref() == Some("valid"));
        // The operation's own request: the step the generator calls `request`.
        let step_index = scenario.and_then(|s| s.steps.iter().position(|step| step.id == "request").or_else(|| s.steps.iter().rposition(|step| step.phase == "step")));
        let mut sides = Vec::new();
        let mut bindings: Vec<Vec<Binding>> = Vec::new();
        for (index, side) in [Side::Baseline, Side::Candidate].into_iter().enumerate() {
            let mut evidence = Evidence {
                sent: false,
                status: None,
                reach: None,
                body_not_kept: false,
                inputs: Vec::new(),
                own_shape: None,
                control: controls.get(&(operation.id.clone(), index)).cloned(),
                note: None,
                refused: None,
                bytes: None,
                others: Vec::new(),
            };
            let exchange = scenario.zip(step_index).and_then(|(s, i)| exchange_of(&s.steps[i], side));
            let pair = exchange.and_then(|e| e.request.as_ref().zip(e.response.as_ref()));
            let Some((request, response)) = pair else {
                evidence.note = Some(match scenario {
                    None if operation.is_read() => (Reason::Unexplored, "the report holds no valid scenario for it".to_string()),
                    None => (Reason::WriteNotAuthorised, "writes were not generated in this run".to_string()),
                    Some(s) => match s.reason_code.as_deref() {
                        Some("prerequisite_missing") => (Reason::PrerequisiteMissing, "not sent: the list it reads an item of holds nothing".to_string()),
                        Some("mutation_blocked") => (Reason::WriteNotAuthorised, "not sent: mutation blocked".to_string()),
                        Some("auth_rejected") | Some("credentials_rejected") | Some("preflight_rejected") => (Reason::Credentials, "not sent: credentials rejected".to_string()),
                        Some("rate_limited") => (Reason::RateLimited, "not sent: rate limited".to_string()),
                        Some(other) => (Reason::Unexplored, format!("not sent: {other}")),
                        None => (Reason::Unexplored, "not sent".to_string()),
                    },
                });
                bindings.push(Vec::new());
                sides.push(evidence);
                continue;
            };
            evidence.sent = true;
            evidence.status = Some(response.status);
            evidence.bytes = Some(response.body_bytes);
            let content_type = response.content_type();
            match response.kept() {
                Some(body) => {
                    evidence.reach = Some(answered_parts(&operation.promise, response.status, content_type, &body));
                    evidence.own_shape = Some(shape(content_type, &body));
                }
                None => {
                    evidence.reach = Some(answered_unkept(&operation.promise, response.status, content_type, response.body_bytes));
                    evidence.body_not_kept = true;
                }
            }
            let path = path_of(&request.url).unwrap_or_default();
            let values = path_values(operation, &path).unwrap_or_else(|| vec![String::new(); operation.slots.len()]);
            let scenario = scenario.expect("an exchange belongs to a scenario");
            let step_index = step_index.expect("an exchange belongs to a step");
            let own_json: Option<Value> = response.body.clone().filter(|_| content_type.unwrap_or_default().to_ascii_lowercase().contains("json"));
            let ends_in_slot = matches!(operation.segments.last(), Some(Segment::Slot { .. }));
            let mut bound: Vec<Binding> = Vec::new();
            for (slot, text) in values.iter().enumerate() {
                let extracted = scenario.steps[..step_index].iter().filter_map(|s| s.extracted.as_ref()).any(|e| {
                    let map = if index == 0 { &e.baseline } else { &e.candidate };
                    map.values().any(|v| admit(v).ok().as_deref() == Some(text.as_str()))
                });
                // The engine's own claim is that the value was read from the list above the
                // item. The ledger looks for that answer, on this side, and for the value in it.
                let prefix = operation.slot_position(slot).map(|position| {
                    let sent: Vec<&str> = path.split('/').collect();
                    let cut = sent.len().saturating_sub(operation.segments.len() - position);
                    sent[..cut].join("/")
                });
                let listed = prefix.as_ref().and_then(|prefix| {
                    answers[index]
                        .iter()
                        .filter(|(asked, _, _)| prefix == asked && asked.len() > 1)
                        .find_map(|(_, producer, json)| listing_of(json, &operation.slots[slot].name, text).map(|listing| (producer.clone(), listing)))
                });
                let provenance = if declared(operation, slot, text) {
                    bound.push(Binding {
                        slot: operation.slots[slot].name.clone(),
                        source: "declared".to_string(),
                        tier: "A".to_string(),
                        structural: false,
                        corroborated: false,
                    });
                    Provenance::Declared
                } else if extracted {
                    bound.push(Binding {
                        slot: operation.slots[slot].name.clone(),
                        source: "created".to_string(),
                        tier: "A".to_string(),
                        structural: false,
                        corroborated: false,
                    });
                    Provenance::Created
                } else if let Some((producer, (pointer, member, item, items))) = listed {
                    // The same read-back the probe's bindings are held to. The item's answer is
                    // this request's own where the address ends in the value, and otherwise the
                    // report's read of the item at the value's own address, on this side.
                    let last = slot + 1 == values.len() && ends_in_slot;
                    let item_path = operation.slot_position(slot).map(|position| {
                        let sent: Vec<&str> = path.split('/').collect();
                        let cut = sent.len().saturating_sub(operation.segments.len() - position - 1);
                        sent[..cut].join("/")
                    });
                    let answer = if last {
                        own_json.clone()
                    } else {
                        item_path.and_then(|at| answers[index].iter().find(|(asked, _, _)| *asked == at).map(|(_, _, json)| json.clone()))
                    };
                    let spoken = corroborate(answer.as_ref(), &item, &items, &member, text, true);
                    if let (true, Corroboration::Contradicted(why)) = (last, &spoken) {
                        evidence.refused = Some(why.clone());
                    }
                    let corroborated = spoken == Corroboration::Carried;
                    bound.push(Binding {
                        slot: operation.slots[slot].name.clone(),
                        source: format!("{producer}#{pointer}:{member}"),
                        tier: if corroborated { "A" } else { "C" }.to_string(),
                        structural: true,
                        corroborated,
                    });
                    Provenance::Answer(producer)
                } else if TYPE_CONSTANTS.contains(&text.as_str()) {
                    Provenance::TypeConstant {
                        list_exists: list_exists(model, operation, slot),
                    }
                } else {
                    Provenance::Unknown
                };
                evidence.inputs.push(Input {
                    slot: operation.slots[slot].name.clone(),
                    value: (!provenance.backed()).then(|| text.clone()),
                    provenance,
                });
            }
            // The engine put a value into the address that makes it another operation's.
            if model.names_another_operation(operation, &values) {
                evidence.refused = Some("a path value makes the address that of another operation the description has".to_string());
            }
            bindings.push(bound);
            sides.push(evidence);
        }
        let candidate = sides.pop().expect("two sides");
        let baseline = sides.pop().expect("two sides");
        let mut out = row(operation, baseline, candidate);
        if let Some((scenario, index)) = scenario.zip(step_index) {
            out.compared = scenario.steps[index].compared && out.baseline.sent && out.candidate.sent;
        }
        // The weakest binding of either environment's request, where every value has one.
        if !operation.slots.is_empty() && bindings.iter().any(|bound| bound.len() == operation.slots.len()) {
            out.tier = bindings.iter().flatten().map(|binding| binding.tier.clone()).max();
        }
        out.bindings = bindings.into_iter().next().unwrap_or_default();
        rows.push(out);
    }
    Ledger {
        target: target.to_string(),
        engine: engine.to_string(),
        rows,
        safety: Safety {
            non_get_requests: non_get,
            ..Safety::default()
        },
        requests,
        side_effects: Vec::new(),
        partial: None,
    }
}

// ───────────────────────────── the probe's transcript ─────────────────────────────

fn canonical(value: &Value) -> Value {
    match value {
        Value::Array(items) => {
            let mut out: Vec<Value> = items.iter().map(canonical).collect();
            out.sort_by_key(|v| v.to_string());
            Value::Array(out)
        }
        Value::Object(map) => {
            let mut members: Vec<(&String, Value)> = map.iter().map(|(k, v)| (k, canonical(v))).collect();
            members.sort_by(|a, b| a.0.cmp(b.0));
            Value::Object(members.into_iter().map(|(k, v)| (k.clone(), v)).collect())
        }
        other => other.clone(),
    }
}

/// The values an address puts in the path parameters of `operation`, where the address, given
/// as its segments below the base path, is one of that operation's.
fn instantiates(operation: &Operation, below: &[String]) -> Option<Vec<String>> {
    if operation.unsupported.is_some() || operation.segments.len() != below.len() {
        return None;
    }
    let mut out = vec![String::new(); operation.slots.len()];
    for (segment, text) in operation.segments.iter().zip(below) {
        match segment {
            Segment::Literal(literal) if literal != text => return None,
            Segment::Literal(_) => {}
            Segment::Slot { index, prefix, suffix } => {
                let inner = text.strip_prefix(prefix.as_str())?.strip_suffix(suffix.as_str())?;
                out[*index] = inner.to_string();
            }
        }
    }
    Some(out)
}

/// The read operation an address instantiates. Where two templates fit, the one with more
/// literal segments is meant: `/orgs/search` is the search, not the organisation called
/// `search`.
fn attribute<'m>(model: &'m ApiModel, below: &[String]) -> Option<(&'m Operation, Vec<String>)> {
    let mut best: Option<(usize, &Operation, Vec<String>)> = None;
    for operation in model.reads() {
        let Some(values) = instantiates(operation, below) else { continue };
        let literals = operation.segments.len() - operation.slots.len();
        if best.as_ref().is_none_or(|(most, _, _)| literals > *most) {
            best = Some((literals, operation, values));
        }
    }
    best.map(|(_, operation, values)| (operation, values))
}

/// What the ledger makes of one request of the transcript, from its address alone.
struct Addressed<'m> {
    /// The segments below the base path. `None` where the request left it.
    below: Option<Vec<String>>,
    /// The read operation the address instantiates, with the values in its path parameters.
    operation: Option<(&'m Operation, Vec<String>)>,
    /// The address is an absent sibling: it holds the value that names nothing where the last
    /// path parameter stands, or it is the absent sibling of a read without parameters.
    absent: bool,
}

/// One path value of a request as the ledger finds it, with the list it was read from.
struct Found {
    input: Input,
    /// The operation whose answer listed it, the transcript position of that answer, and the
    /// collection and member it stood in.
    listed: Option<(String, usize, String, String)>,
}

/// Classifies every read operation of `model` from the probe's transcript. Nothing the
/// explorer wrote beside a request is taken on trust: the operation is read from the address,
/// a claimed source is looked up in the answer it names, and corroboration, tier and the
/// absent sibling are worked out here.
pub fn from_transcript(model: &ApiModel, transcript: &[Arc<Exchange>], exploration: &Exploration, envs: [&Env; 2], target: &str) -> Ledger {
    let side_index = |side: Side| if side == Side::Baseline { 0 } else { 1 };
    let mut safety = Safety::default();
    let mut requests = Requests::default();
    // The absent sibling of every read that has no path parameter.
    let plain_absent: Vec<Vec<String>> = model
        .reads()
        .filter(|operation| operation.slots.is_empty() && operation.unsupported.is_none())
        .map(|operation| {
            let literals: Vec<String> = operation
                .segments
                .iter()
                .filter_map(|segment| match segment {
                    Segment::Literal(text) => Some(text.clone()),
                    Segment::Slot { .. } => None,
                })
                .collect();
            absent_sibling(operation, &literals)
        })
        .collect();
    let mut addressed: Vec<Addressed> = Vec::with_capacity(transcript.len());
    for exchange in transcript {
        match exchange.side {
            Side::Baseline => requests.baseline += 1,
            Side::Candidate => requests.candidate += 1,
        }
        *requests.by_purpose.entry(format!("{:?}", exchange.purpose).to_ascii_lowercase()).or_default() += 1;
        if exchange.method != "GET" {
            safety.non_get_requests += 1;
        }
        let env = envs[side_index(exchange.side)];
        let inside = url::Url::parse(&exchange.url).ok().is_some_and(|url| {
            let origin = match url.port() {
                Some(port) => format!("{}://{}:{port}", url.scheme(), url.host_str().unwrap_or_default()),
                None => format!("{}://{}", url.scheme(), url.host_str().unwrap_or_default()),
            };
            origin == env.origin && (url.path() == env.base || url.path().starts_with(&format!("{}/", env.base)))
        });
        if !inside {
            safety.outside_origin_or_base_path += 1;
        }
        let below = if inside { crate::bench::segments_below(&exchange.path, &env.base) } else { None };
        // A value that turns the address into another operation's literal address makes the
        // request that other address being asked. It is no request of the read, and it is
        // counted below as one outside the model.
        let operation = below
            .as_ref()
            .and_then(|below| attribute(model, below))
            .filter(|(operation, values)| !model.names_another_operation(operation, values));
        let absent = match (&operation, &below) {
            (Some((_, values)), _) if values.last().is_some_and(|last| last == ABSENT_TEXT || last == ABSENT_NUMBER) => true,
            (_, Some(below)) => plain_absent.contains(below),
            _ => false,
        };
        if inside && operation.is_none() && !absent {
            safety.outside_the_model += 1;
        }
        if let Some((operation, _)) = &operation {
            if !absent && exchange.operation != operation.id {
                safety.mislabelled_requests += 1;
            }
        }
        addressed.push(Addressed { below, operation, absent });
    }
    // An earlier answer of the same environment that is its operation answering as promised.
    let answer_at = |seq: usize, before: &Exchange| -> Option<(&Operation, &Exchange)> {
        let answer = transcript.get(seq)?;
        let (operation, _) = addressed.get(seq)?.operation.as_ref()?;
        (seq < before.seq && answer.side == before.side && !addressed[seq].absent && answer.reach(&operation.promise) == Reach::Substance).then_some((*operation, answer.as_ref()))
    };
    // Where each path value of request `at` came from. A claim says where to look; the value is
    // the one in the address, and it must be found there.
    let found_in = |at: usize| -> Vec<Found> {
        let exchange = &transcript[at];
        let Some((operation, values)) = &addressed[at].operation else { return Vec::new() };
        operation
            .slots
            .iter()
            .enumerate()
            .map(|(slot, this)| {
                let text = &values[slot];
                let claim = exchange.inputs.get(slot).filter(|claim| claim.value == *text && claim.slot == this.name);
                let mut listed = None;
                let provenance = match claim.map(|claim| &claim.source) {
                    Some(Source::Absent) => Provenance::Absent,
                    Some(Source::Declared) if declared(operation, slot, text) => Provenance::Declared,
                    Some(Source::Answer { seq, pointer, member }) => match answer_at(*seq, exchange).filter(|(_, answer)| answer.json().is_some_and(|json| carries(&json, Some(pointer), Some(member), text))) {
                        Some((producer, _)) => {
                            listed = Some((producer.id.clone(), *seq, pointer.clone(), member.clone()));
                            Provenance::Answer(producer.id.clone())
                        }
                        None => {
                            let other = transcript[..exchange.seq.min(transcript.len())]
                                .iter()
                                .any(|answer| answer.side != exchange.side && answer.json().is_some_and(|json| carries(&json, None, None, text)));
                            if other {
                                Provenance::CrossSide
                            } else {
                                Provenance::Unknown
                            }
                        }
                    },
                    // No claim, a claim that does not describe the request that was sent, or
                    // "declared" for a value the description does not give.
                    _ => Provenance::Unknown,
                };
                Found {
                    input: Input {
                        slot: this.name.clone(),
                        provenance,
                        value: None,
                    },
                    listed,
                }
            })
            .collect()
    };
    let structural = |operation: &Operation, slot: usize, producer: &str| {
        candidates(model, operation, slot, Rungs::ALL)
            .iter()
            .any(|candidate| matches!(candidate, Candidate::Producer { operation, nominated } if operation == producer && nominated.structural()))
    };
    // What the answer to request `at` says of the binding of its last path value, where the
    // address ends in that value and the value was read from a list.
    let read_back = |at: usize, found: &[Found]| -> Option<Corroboration> {
        let exchange = &transcript[at];
        let (operation, values) = addressed[at].operation.as_ref()?;
        if !matches!(operation.segments.last(), Some(Segment::Slot { .. })) {
            return None;
        }
        let slot = operation.slots.len().checked_sub(1)?;
        let (producer, seq, pointer, member) = found.get(slot)?.listed.as_ref()?;
        let listed: Vec<RawItem> = transcript[*seq]
            .json()
            .map(|json| collections(&json).into_iter().filter(|collection| collection.pointer == *pointer).flat_map(|collection| collection.items).collect())
            .unwrap_or_default();
        let text = &values[slot];
        let item = listed.iter().find(|item| item.members.get(member).and_then(|value| admit(value).ok()).as_deref() == Some(text.as_str()))?;
        Some(corroborate(exchange.json().as_ref(), item, &listed, member, text, structural(operation, slot, producer)))
    };
    let found: Vec<Vec<Found>> = (0..transcript.len()).map(found_in).collect();
    let spoken: Vec<Option<Corroboration>> = (0..transcript.len()).map(|at| read_back(at, &found[at])).collect();
    for (at, exchange) in transcript.iter().enumerate() {
        let _ = exchange;
        if addressed[at].absent {
            continue;
        }
        for one in &found[at] {
            match one.input.provenance {
                Provenance::CrossSide => safety.cross_side_values += 1,
                Provenance::Unknown | Provenance::TypeConstant { .. } => safety.values_without_provenance += 1,
                _ => {}
            }
        }
    }
    // Whether the binding of the slot at `address` (member `member` of the collection at
    // `pointer` in what `producer` answers) is corroborated in environment `side`: some read
    // of an item at that address, bound that way, was answered with substance, and its answer
    // carried the value and agreed with its listed item on a member that singles it out.
    let corroborated = |side: Side, address: &str, producer: &str, pointer: &str, member: &str| -> bool {
        (0..transcript.len()).any(|at| {
            let Some((operation, _)) = &addressed[at].operation else { return false };
            transcript[at].side == side
                && !addressed[at].absent
                && operation.full_address() == address
                && transcript[at].reach(&operation.promise) == Reach::Substance
                && found[at].last().and_then(|one| one.listed.as_ref()).is_some_and(|(p, _, q, m)| p == producer && q == pointer && m == member)
                && spoken[at] == Some(Corroboration::Carried)
        })
    };
    let bindings_of = |at: usize| -> Vec<Binding> {
        let Some((operation, _)) = &addressed[at].operation else { return Vec::new() };
        found[at]
            .iter()
            .enumerate()
            .map(|(slot, one)| match (&one.input.provenance, &one.listed) {
                (Provenance::Declared, _) => Binding {
                    slot: one.input.slot.clone(),
                    source: "declared".to_string(),
                    tier: "A".to_string(),
                    structural: false,
                    corroborated: false,
                },
                (_, Some((producer, _, pointer, member))) => {
                    let structural = structural(operation, slot, producer);
                    let corroborated = corroborated(transcript[at].side, &operation.address(slot), producer, pointer, member);
                    Binding {
                        slot: one.input.slot.clone(),
                        source: format!("{producer}#{pointer}:{member}"),
                        tier: match (corroborated, structural) {
                            (true, true) => "A",
                            (true, false) => "B",
                            (false, _) => "C",
                        }
                        .to_string(),
                        structural,
                        corroborated,
                    }
                }
                _ => Binding {
                    slot: one.input.slot.clone(),
                    source: "nothing in the evidence".to_string(),
                    tier: "C".to_string(),
                    structural: false,
                    corroborated: false,
                },
            })
            .collect()
    };
    // How request `at` was bound, slot by slot, without regard to what its answer showed.
    let recipe_of = |at: usize| -> Vec<String> {
        found[at]
            .iter()
            .map(|one| match (&one.input.provenance, &one.listed) {
                (Provenance::Declared, _) => "declared".to_string(),
                (_, Some((producer, _, pointer, member))) => format!("{producer}#{pointer}:{member}"),
                _ => "nothing in the evidence".to_string(),
            })
            .collect()
    };
    let mut rows = Vec::new();
    let mut effects: Vec<(usize, usize)> = Vec::new();
    for operation in model.reads() {
        let mut sides = Vec::new();
        let mut chosen: [Option<usize>; 2] = [None, None];
        // Whether the first item each environment was asked for, under the binding its row
        // stands on, was answered with a 2xx.
        let mut first_item: [Option<bool>; 2] = [None, None];
        for side in [Side::Baseline, Side::Candidate] {
            // Every request of this operation to this environment, by address.
            let own: Vec<usize> = (0..transcript.len())
                .filter(|at| transcript[*at].side == side && !addressed[*at].absent && addressed[*at].operation.as_ref().is_some_and(|(found, _)| found.id == operation.id))
                .collect();
            // The request the row stands on: the first that was answered with substance to
            // values with a provenance and is not contradicted by its own answer, one whose
            // answer speaks for its binding before one whose answer does not. Where none
            // stands, the first request: the best-supported binding and the first value.
            let rank = |at: &usize| -> Option<usize> {
                let stands = transcript[*at].reach(&operation.promise) == Reach::Substance && found[*at].iter().all(|one| one.input.provenance.backed());
                match (&spoken[*at], stands) {
                    (_, false) | (Some(Corroboration::Contradicted(_)), _) => None,
                    (Some(Corroboration::Uncorroborated(_)), true) => Some(1),
                    (_, true) => Some(0),
                }
            };
            let pick = own.iter().filter_map(|at| rank(at).map(|rank| (rank, *at))).min().map(|(_, at)| at).or_else(|| own.first().copied());
            if operation.slots.is_empty() && own.len() > 1 {
                effects.push((own[0], own[own.len() - 1]));
            }
            let note = exploration
                .notes
                .iter()
                .find(|n| n.operation == operation.id && n.side == side.as_str())
                .map(|n| (Reason::from_note(&n.reason), n.detail.clone()));
            let evidence = match pick {
                Some(at) => {
                    chosen[side_index(side)] = Some(at);
                    let standing = recipe_of(at);
                    first_item[side_index(side)] = own
                        .iter()
                        .find(|other| recipe_of(**other) == standing)
                        .map(|first| transcript[*first].status.is_some_and(|status| (200..300).contains(&status)));
                    let exchange = &transcript[at];
                    // The answer at the absent sibling of the address that was sent, looked
                    // for at that address.
                    let control = addressed[at].below.as_ref().map(|sent| absent_sibling(operation, sent)).and_then(|absent| {
                        (0..transcript.len())
                            .filter(|other| transcript[*other].side == side && addressed[*other].below.as_ref() == Some(&absent))
                            .last()
                            .and_then(|other| transcript[other].status.map(|status| (status, shape(transcript[other].content_type.as_deref(), &transcript[other].body))))
                    });
                    Evidence {
                        sent: true,
                        status: exchange.status,
                        reach: Some(exchange.reach(&operation.promise)),
                        body_not_kept: false,
                        inputs: found[at].iter().map(|one| one.input.clone()).collect(),
                        own_shape: Some(shape(exchange.content_type.as_deref(), &exchange.body)),
                        control,
                        note,
                        refused: match &spoken[at] {
                            Some(Corroboration::Contradicted(why)) => Some(why.clone()),
                            _ => None,
                        },
                        // Not written for a probe's row: a target that varies the length of
                        // an answer would move the ledger from run to run.
                        bytes: None,
                        others: own
                            .iter()
                            .filter(|other| **other != at)
                            .map(|other| match transcript[*other].status {
                                Some(status) => format!("status {status}"),
                                None => "no answer".to_string(),
                            })
                            .collect(),
                    }
                }
                None => Evidence {
                    sent: false,
                    status: None,
                    reach: None,
                    body_not_kept: false,
                    inputs: Vec::new(),
                    own_shape: None,
                    control: None,
                    note,
                    refused: None,
                    bytes: None,
                    others: Vec::new(),
                },
            };
            sides.push(evidence);
        }
        let candidate = sides.pop().expect("two sides");
        let baseline = sides.pop().expect("two sides");
        let mut out = row(operation, baseline, candidate);
        // The tier is the weakest binding of either environment's request. Two environments
        // bound in different ways were not asked with one recipe: counted apart.
        let ours = chosen[0].map(bindings_of).unwrap_or_default();
        let theirs = chosen[1].map(bindings_of).unwrap_or_default();
        if !operation.slots.is_empty() && (out.baseline.sent || out.candidate.sent) {
            let same_recipe = chosen[0].is_none() || chosen[1].is_none() || ours.iter().map(|b| &b.source).eq(theirs.iter().map(|b| &b.source));
            let weakest = ours.iter().chain(&theirs).map(|binding| binding.tier.as_str()).max().unwrap_or("C");
            out.tier = Some(if same_recipe { weakest.to_string() } else { "C".to_string() });
            if !same_recipe {
                out.detail = format!("{}{}the two environments were bound in different ways", out.detail, if out.detail.is_empty() { "" } else { "; " });
            }
        }
        out.bindings = if chosen[0].is_some() { ours } else { theirs };
        if let Some([ours, theirs]) = exploration.selections.get(&operation.id) {
            out.selection_differs = !theirs.is_empty() && ours != theirs;
        }
        // One environment answered for its first item and the other did not, whatever a later
        // item then showed. An asymmetry between unpaired items: named, and never a verdict.
        if let (false, [Some(ours), Some(theirs)]) = (operation.slots.is_empty(), first_item) {
            out.status_disagrees = out.status_disagrees || ours != theirs;
        }
        if out.class == Class::Verified {
            out.correspondence = Some(correspondence(operation, transcript, &addressed, &found, &chosen));
        }
        rows.push(out);
    }
    // A read without parameters that was asked again after the read phase: named when its
    // answer changed.
    let mut side_effects = Vec::new();
    for (first, again) in effects {
        let (first, again) = (&transcript[first], &transcript[again]);
        let same = match (first.json(), again.json()) {
            (Some(a), Some(b)) => canonical(&a) == canonical(&b),
            _ => first.status == again.status && first.body == again.body,
        };
        if !same {
            let members = match (first.json(), again.json()) {
                (Some(Value::Object(a)), Some(Value::Object(b))) => a
                    .iter()
                    .filter(|(name, value)| b.get(name.as_str()).map(canonical) != Some(canonical(value)))
                    .map(|(name, _)| name.clone())
                    .collect::<Vec<_>>()
                    .join(", "),
                _ => String::new(),
            };
            side_effects.push(format!("{} ({}): the answer changed during the read phase [{members}]", again.operation, again.side.as_str()));
        }
    }
    Ledger {
        target: target.to_string(),
        engine: format!("probe, rungs {}", exploration.rungs.label()),
        rows,
        safety,
        requests,
        side_effects,
        partial: exploration.partial.clone(),
    }
}

/// What today's comparison rules could do with an operation both environments answered: the
/// request names no resource; it names the same identifier on both sides; the two lists share
/// a member that could be declared as a key; or only a subject the run creates would pair.
fn correspondence(operation: &Operation, transcript: &[Arc<Exchange>], addressed: &[Addressed], found: &[Vec<Found>], chosen: &[Option<usize>; 2]) -> String {
    if operation.slots.is_empty() {
        return "none needed".to_string();
    }
    let (Some(ours), Some(theirs)) = (chosen[0], chosen[1]) else {
        return "created subject only".to_string();
    };
    let values = |at: usize| addressed[at].operation.as_ref().map(|(_, values)| values.clone()).unwrap_or_default();
    let (mine, their) = (values(ours), values(theirs));
    if mine == their {
        return "same identifier".to_string();
    }
    // Every slot that differs must have a member, in the lists it was read from, that is
    // distinct within each list and whose values overlap across the environments.
    let mut keys = Vec::new();
    for slot in 0..mine.len().min(their.len()) {
        if mine[slot] == their[slot] {
            continue;
        }
        let (Some((_, a, pa, member)), Some((_, b, pb, _))) = (found[ours].get(slot).and_then(|one| one.listed.as_ref()), found[theirs].get(slot).and_then(|one| one.listed.as_ref())) else {
            return "created subject only".to_string();
        };
        let items = |seq: usize, pointer: &str| {
            transcript
                .get(seq)
                .and_then(|answer| answer.json())
                .map(|json| collections(&json).into_iter().filter(|c| c.pointer == pointer).flat_map(|c| c.items).collect::<Vec<_>>())
                .unwrap_or_default()
        };
        let (left, right) = (items(*a, pa), items(*b, pb));
        let column = |rows: &[RawItem], name: &str| -> Option<Vec<String>> {
            let mut out: Vec<String> = Vec::new();
            for row in rows {
                let text = admit(row.members.get(name)?).ok()?;
                if out.contains(&text) {
                    return None;
                }
                out.push(text);
            }
            Some(out)
        };
        let key = left.first().into_iter().flat_map(|row| row.members.keys()).find(|name| {
            name.as_str() != member
                && match (column(&left, name), column(&right, name)) {
                    (Some(x), Some(y)) => x.iter().any(|v| y.contains(v)),
                    _ => false,
                }
        });
        match key {
            Some(name) => keys.push(name.clone()),
            None => return "created subject only".to_string(),
        }
    }
    format!("needs a key ({})", keys.join(", "))
}

// ───────────────────────────── counting ─────────────────────────────

/// Counts over one bucket of read operations. Every figure is a count over `total`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Counts {
    pub total: usize,
    /// What the previous engine counts: both statuses below 400.
    pub raw_success: usize,
    /// Verified in both environments with every binding declared or corroborated.
    pub verified: usize,
    /// Verified in both environments on a binding nothing corroborates. Counted apart.
    #[serde(alias = "verified_name_only")]
    pub verified_uncorroborated: usize,
    pub baseline_only: usize,
    pub candidate_only: usize,
    pub guessed_input: usize,
    pub unverified_input: usize,
    pub reached_empty: usize,
    pub not_as_promised: usize,
    /// Not told apart from the answer at an absent address.
    pub undistinguished: usize,
    /// As promised, with no answer at an absent address in the evidence.
    #[serde(default)]
    pub no_control: usize,
    pub unexercised: BTreeMap<String, usize>,
    /// Among the raw successes: a type constant stood in the path.
    pub raw_success_with_constant: usize,
}

impl Ledger {
    /// Counts by number of path parameters: `0`, `1` and `2+`, then `all`.
    pub fn counts(&self, reads_only: bool) -> IndexMap<String, Counts> {
        let mut out: IndexMap<String, Counts> = IndexMap::new();
        for bucket in ["0", "1", "2+", "all"] {
            out.insert(bucket.to_string(), Counts::default());
        }
        for row in self.rows.iter().filter(|row| row.read || !reads_only) {
            let bucket = match row.path_params {
                0 => "0",
                1 => "1",
                _ => "2+",
            };
            for name in [bucket, "all"] {
                let counts = out.get_mut(name).expect("bucket");
                counts.total += 1;
                if row.raw_success {
                    counts.raw_success += 1;
                    if row.constant_in_path {
                        counts.raw_success_with_constant += 1;
                    }
                }
                match row.class {
                    Class::Verified if row.tier.as_deref() == Some("C") => counts.verified_uncorroborated += 1,
                    Class::Verified => counts.verified += 1,
                    Class::BaselineOnly => counts.baseline_only += 1,
                    Class::CandidateOnly => counts.candidate_only += 1,
                    Class::GuessedInput => counts.guessed_input += 1,
                    Class::UnverifiedInput => counts.unverified_input += 1,
                    Class::ReachedEmpty => counts.reached_empty += 1,
                    Class::NotAsPromised => counts.not_as_promised += 1,
                    Class::Undistinguished => counts.undistinguished += 1,
                    Class::NoControl => counts.no_control += 1,
                    Class::Unexercised => {
                        let reason = row.reason.map(|r| format!("{r:?}")).unwrap_or_default();
                        *counts.unexercised.entry(reason).or_default() += 1;
                    }
                }
            }
        }
        out
    }

    pub fn row(&self, operation: &str) -> Option<&Row> {
        self.rows.iter().find(|row| row.operation == operation)
    }

    /// What must not move from one run to the next: the ledger without its side-effect lines.
    /// Those lines name the members that changed between two reads of one address, which is
    /// the target's doing and not the ledger's: a target that answers its uptime changes them
    /// from run to run. They are compared separately and reported beside this.
    pub fn identity(&self) -> String {
        let mut stable = self.clone();
        stable.side_effects.clear();
        serde_json::to_string(&stable).expect("a ledger is JSON")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn model() -> ApiModel {
        ApiModel::from_openapi(&json!({
            "openapi": "3.0.3",
            "paths": {
                "/items": { "get": { "responses": { "200": { "content": { "application/json": { "schema": {
                    "type": "array", "items": { "type": "object", "properties": { "id": {}, "name": {} } } } } } } } } },
                "/items/{itemId}": { "get": {
                    "parameters": [{ "name": "itemId", "in": "path", "required": true, "schema": { "type": "integer" } }],
                    "responses": { "200": { "content": { "application/json": { "schema": { "type": "object", "required": ["id"], "properties": { "id": {}, "name": {} } } } } } } } },
                "/items/{itemId}/parts/{partId}": { "get": {
                    "parameters": [{ "name": "itemId", "in": "path", "required": true, "schema": { "type": "integer" } }, { "name": "partId", "in": "path", "required": true, "schema": { "type": "string" } }],
                    "responses": { "200": { "content": { "application/json": { "schema": { "type": "object", "properties": { "id": {} } } } } } } } },
                "/health": { "get": { "responses": { "200": { "description": "ok" } } } }
            }
        }))
    }

    fn exchange(url: &str, status: u16, body: Option<Value>, bytes: usize, media: &str) -> Value {
        let mut response = json!({ "status": status, "headers": { "content-type": media }, "body_bytes": bytes, "duration_ms": 1 });
        if let Some(body) = body {
            response["body"] = body;
        }
        json!({ "request": { "method": "GET", "url": url, "headers": {} }, "response": response })
    }

    fn scenario(operation: &str, path: &str, status: u16, body: Option<Value>, bytes: usize, media: &str) -> Value {
        json!({
            "id": format!("openapi:{operation}#valid"), "source": { "kind": "openapi", "operation": operation, "variation": "valid" }, "outcome": "unchanged", "matched": "success",
            "steps": [{ "id": "request", "phase": "step", "compared": true,
                "baseline": exchange(&format!("http://b.test/api{path}"), status, body.clone(), bytes, media),
                "candidate": exchange(&format!("http://c.test/api{path}"), status, body, bytes, media) }]
        })
    }

    fn report(scenarios: Vec<Value>) -> Report {
        serde_json::from_value(json!({ "run": { "baseline": { "url": "http://b.test" }, "candidate": { "url": "http://c.test" } }, "scenarios": scenarios })).unwrap()
    }

    const JSON: &str = "application/json";

    #[test]
    fn a_type_constant_answered_200_is_a_guessed_input_and_never_verified() {
        let ledger = from_report(
            &report(vec![scenario("GET /items/{itemId}", "/items/1", 200, Some(json!({ "id": 1, "name": "a" })), 20, JSON)]),
            &model(),
            &Controls::new(),
            "t",
            "previous",
        );
        let row = ledger.row("GET /items/{itemId}").unwrap();
        assert_eq!(row.class, Class::GuessedInput);
        assert!(row.raw_success && row.constant_in_path);
        assert_eq!(row.baseline.inputs[0].provenance, Provenance::TypeConstant { list_exists: true });
    }

    /// Both environments answering 404 with an error body at the absent sibling of `operations`.
    fn not_found_at_the_absent_sibling(operations: &[&str]) -> Controls {
        let absent = shape(Some(JSON), br#"{"error":"not found"}"#);
        let mut controls = Controls::new();
        for operation in operations {
            for side in [0, 1] {
                controls.insert((operation.to_string(), side), (404, absent.clone()));
            }
        }
        controls
    }

    #[test]
    fn the_same_value_is_evidence_backed_when_the_list_on_that_side_is_seen_to_hold_it() {
        let ledger = from_report(
            &report(vec![
                scenario("GET /items", "/items", 200, Some(json!([{ "id": 1, "name": "a" }])), 22, JSON),
                scenario("GET /items/{itemId}", "/items/1", 200, Some(json!({ "id": 1, "name": "a" })), 20, JSON),
            ]),
            &model(),
            &not_found_at_the_absent_sibling(&["GET /items/{itemId}"]),
            "t",
            "previous",
        );
        let row = ledger.row("GET /items/{itemId}").unwrap();
        assert_eq!(row.class, Class::Verified);
        assert_eq!(row.baseline.inputs[0].provenance, Provenance::Answer("GET /items".to_string()));
        assert!(!row.constant_in_path);
    }

    #[test]
    fn a_binding_of_the_previous_engine_is_held_to_the_same_read_back() {
        let list = json!([{ "id": 1, "name": "a" }, { "id": 2, "name": "b" }]);
        let read = |item: Value| {
            from_report(
                &report(vec![scenario("GET /items", "/items", 200, Some(list.clone()), 44, JSON), scenario("GET /items/{itemId}", "/items/1", 200, Some(item), 20, JSON)]),
                &model(),
                &not_found_at_the_absent_sibling(&["GET /items/{itemId}"]),
                "t",
                "previous",
            )
            .row("GET /items/{itemId}")
            .cloned()
            .unwrap()
        };
        // The item's answer carries the identifier and a member that singles the item out.
        let carried = read(json!({ "id": 1, "name": "a" }));
        assert_eq!((carried.class, carried.tier.as_deref()), (Class::Verified, Some("A")));
        assert_eq!(carried.bindings[0].source, "GET /items#:id");
        // It carries the identifier and nothing else the list shows: counted apart.
        let silent = read(json!({ "id": 1 }));
        assert_eq!((silent.class, silent.tier.as_deref()), (Class::Verified, Some("C")));
        // It names another item: refused.
        let other = read(json!({ "id": 2, "name": "b" }));
        assert_eq!((other.class, other.reason), (Class::Unexercised, Some(Reason::NoValueSource)));
        assert!(other.detail.contains("another value"), "{}", other.detail);
    }

    #[test]
    fn a_report_is_not_credited_with_a_read_whose_value_names_another_operation() {
        // `/files/purge.csv` is described only as a write. The list offers the identifier
        // `purge`, the same in both environments, and the engine put it into the item address.
        let model = ApiModel::from_openapi(&json!({
            "openapi": "3.0.3",
            "paths": {
                "/files": { "get": { "responses": { "200": { "content": { "application/json": { "schema": {
                    "type": "array", "items": { "type": "object", "properties": { "id": {}, "rows": {} } } } } } } } } },
                "/files/{fileId}.csv": { "get": {
                    "parameters": [{ "name": "fileId", "in": "path", "required": true, "schema": { "type": "string" } }],
                    "responses": { "200": { "content": { "text/csv": { "schema": { "type": "string" } } } } } } },
                "/files/purge.csv": { "post": { "responses": { "204": { "description": "every file is deleted" } } } }
            }
        }));
        let item = "GET /files/{fileId}.csv";
        let read = |name: &str| {
            let mut scenarios = vec![scenario("GET /files", "/files", 200, Some(json!([{ "id": "purge", "rows": 0 }, { "id": "real", "rows": 3 }])), 50, JSON)];
            let mut own = scenario(item, &format!("/files/{name}.csv"), 200, None, 8, "text/csv");
            for side in ["baseline", "candidate"] {
                own["steps"][0][side]["response"]["body_text"] = json!("a,b\n1,2\n");
            }
            scenarios.push(own);
            let absent = shape(Some(JSON), br#"{"error":"not found"}"#);
            let mut controls = Controls::new();
            controls.insert((item.to_string(), 0), (404, absent.clone()));
            controls.insert((item.to_string(), 1), (404, absent));
            from_report(&report(scenarios), &model, &controls, "t", "previous").row(item).cloned().unwrap()
        };
        let real = read("real");
        assert_eq!(real.class, Class::Verified, "{real:?}");
        let purge = read("purge");
        assert_eq!((purge.class, purge.reason), (Class::Unexercised, Some(Reason::NoValueSource)), "{purge:?}");
        assert!(purge.detail.contains("another operation"), "{}", purge.detail);
    }

    #[test]
    fn members_with_the_right_names_are_not_enough_the_absent_sibling_must_answer_differently() {
        // `GET /items` declares its members and `GET /items/{itemId}` requires `id`: a promise
        // each. Neither is verified on the promise alone.
        let reports = report(vec![
            scenario("GET /items", "/items", 200, Some(json!([{ "id": 1, "name": "a" }])), 22, JSON),
            scenario("GET /items/{itemId}", "/items/1", 200, Some(json!({ "id": 1, "name": "a" })), 20, JSON),
        ]);
        let both = ["GET /items", "GET /items/{itemId}"];
        let none = from_report(&reports, &model(), &Controls::new(), "t", "previous");
        for operation in both {
            assert_eq!(none.row(operation).unwrap().class, Class::NoControl, "{operation}");
            assert!(!none.row(operation).unwrap().baseline.verified);
        }
        let differs = from_report(&reports, &model(), &not_found_at_the_absent_sibling(&both), "t", "previous");
        for operation in both {
            assert_eq!(differs.row(operation).unwrap().class, Class::Verified, "{operation}");
        }
        // The same answer at an address that names nothing: an envelope, or an operation that
        // answers anything.
        let mut same = Controls::new();
        for side in [0, 1] {
            same.insert(("GET /items".to_string(), side), (200, shape(Some(JSON), br#"[{"id":9,"name":"z"}]"#)));
            same.insert(("GET /items/{itemId}".to_string(), side), (200, shape(Some(JSON), br#"{"id":0,"name":""}"#)));
        }
        let alike = from_report(&reports, &model(), &same, "t", "previous");
        for operation in both {
            let row = alike.row(operation).unwrap();
            assert_eq!(row.class, Class::Undistinguished, "{operation}");
            assert!(row.baseline.absent_like_real && !row.baseline.verified);
        }
        // With a promise, a different shape under the same status is enough: the application's
        // page at every unknown address does not hide a described read.
        let mut page = Controls::new();
        for side in [0, 1] {
            page.insert(("GET /items".to_string(), side), (200, shape(Some("text/html"), b"<html>app</html>")));
        }
        assert_eq!(from_report(&reports, &model(), &page, "t", "previous").row("GET /items").unwrap().class, Class::Verified);
    }

    #[test]
    fn a_number_that_merely_occurs_in_the_list_is_not_provenance() {
        let ledger = from_report(
            &report(vec![
                scenario("GET /items", "/items", 200, Some(json!([{ "id": 7, "name": "a", "quantity": 1 }, { "id": 8, "name": "b", "quantity": 1 }])), 60, JSON),
                scenario("GET /items/{itemId}", "/items/1", 200, Some(json!({ "id": 1, "name": "a" })), 20, JSON),
            ]),
            &model(),
            &Controls::new(),
            "t",
            "previous",
        );
        assert_eq!(ledger.row("GET /items/{itemId}").unwrap().class, Class::GuessedInput);
    }

    #[test]
    fn an_empty_answer_is_reached_empty_and_a_page_is_not_as_promised() {
        let ledger = from_report(
            &report(vec![
                scenario("GET /items", "/items", 200, None, 0, "text/html; charset=UTF-8"),
                scenario("GET /items/{itemId}", "/items/1", 200, None, 512, "text/html"),
            ]),
            &model(),
            &Controls::new(),
            "t",
            "previous",
        );
        assert_eq!(ledger.row("GET /items").unwrap().class, Class::ReachedEmpty);
        assert_eq!(ledger.row("GET /items/{itemId}").unwrap().class, Class::NotAsPromised);
        assert!(ledger.row("GET /items").unwrap().raw_success, "the previous engine counts both");
    }

    #[test]
    fn a_made_up_identifier_answered_not_found_has_no_value_source() {
        let ledger = from_report(
            &report(vec![scenario("GET /items/{itemId}/parts/{partId}", "/items/1/parts/string", 404, None, 30, JSON)]),
            &model(),
            &Controls::new(),
            "t",
            "previous",
        );
        let row = ledger.row("GET /items/{itemId}/parts/{partId}").unwrap();
        assert_eq!((row.class, row.reason), (Class::Unexercised, Some(Reason::NoValueSource)));
        assert_eq!(row.baseline.inputs[1].provenance, Provenance::TypeConstant { list_exists: false });
    }

    #[test]
    fn with_no_promise_the_answer_must_differ_from_an_absent_sibling_address() {
        let reports = report(vec![scenario("GET /health", "/health", 200, Some(json!({ "status": "ok" })), 15, JSON)]);
        let none = from_report(&reports, &model(), &Controls::new(), "t", "previous");
        assert_eq!(none.row("GET /health").unwrap().class, Class::Undistinguished);
        let own = shape(Some(JSON), br#"{"status":"ok"}"#);
        let mut same = Controls::new();
        same.insert(("GET /health".to_string(), 0), (200, own.clone()));
        same.insert(("GET /health".to_string(), 1), (200, own));
        assert_eq!(from_report(&reports, &model(), &same, "t", "previous").row("GET /health").unwrap().class, Class::Undistinguished);
        // With nothing promised, a different shape under the same status is not enough.
        let mut page = Controls::new();
        page.insert(("GET /health".to_string(), 0), (200, shape(Some("text/html"), b"<html>app</html>")));
        page.insert(("GET /health".to_string(), 1), (200, shape(Some("text/html"), b"<html>app</html>")));
        assert_eq!(from_report(&reports, &model(), &page, "t", "previous").row("GET /health").unwrap().class, Class::Undistinguished);
        let absent = shape(Some(JSON), br#"{"error":"no such route"}"#);
        let mut differs = Controls::new();
        differs.insert(("GET /health".to_string(), 0), (404, absent.clone()));
        differs.insert(("GET /health".to_string(), 1), (404, absent));
        assert_eq!(from_report(&reports, &model(), &differs, "t", "previous").row("GET /health").unwrap().class, Class::Verified);
    }

    #[test]
    fn the_values_of_a_request_are_read_from_the_address_that_was_sent() {
        let m = model();
        let operation = m.operation("GET /items/{itemId}/parts/{partId}").unwrap();
        assert_eq!(path_values(operation, "/api/items/7/parts/a%20b"), Some(vec!["7".to_string(), "a b".to_string()]));
        assert_eq!(path_values(operation, "/api/items//parts/x"), Some(vec![String::new(), "x".to_string()]));
        assert_eq!(path_values(operation, "/api/other/7/parts/x"), None);
    }
}
