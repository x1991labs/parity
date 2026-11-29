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

/// Values that are one thing under a different value in each environment, for one scenario.
/// Two kinds are kept, and they are never mixed.
///
/// **Captured by a workflow.** A workflow written by hand that captures `order_id` with
/// `extract` has declared that the two captured values are one value: `ord_17` in the baseline
/// and `ord_9f3a` in the candidate are equal wherever they meet as exactly that pair (or
/// inside strings that become equal once the paired values are substituted), never by pattern
/// or by position. That is what the documentation promises a workflow's author.
///
/// **Created by a request.** The identifier a request created in each environment was paired
/// by nobody's declaration. It is honoured only where that resource's identifier is known to
/// be (see [`Created`]), and it counts as equal only once a later request of the scenario has
/// been answered by both environments under it. Until then it is neither equal nor a change.
/// Where two identifiers that are numbers stand at a member that nothing ties to the created
/// resource they are neither either: a reference to it cannot be told from a coincidence
/// there. What an identifier holds, and how long it is, decides none of this.
///
/// Either way a pair is two values of the same JSON type, a string or a number: an identifier
/// that changes type has changed, and nothing else is an identifier.
#[derive(Debug, Default)]
pub struct Correlation {
    strings: Vec<(String, String, String)>,
    others: Vec<(String, Value, Value)>,
    created: Vec<Created>,
    /// For each variable that holds the identifier of a created resource (whether or not the
    /// two environments issued different ones): the variables its creating request was built
    /// from, and theirs. `order_id` comes from a request that carried `customer_id`.
    lineage: Vec<(String, Vec<String>)>,
    /// How many created identifiers have been recorded: the next one's number.
    issued: usize,
    /// The step whose answers are being compared: its position among the scenario's results,
    /// and how its request is built from the scenario's variables.
    step: usize,
    uses: Uses,
    /// The values of its own that the scenario has sent, in any request so far, with the
    /// place each was sent at. An answer that holds one of them at the same place holds what
    /// the caller set there, and that is never read as a reference.
    stated: Vec<(Vec<PathElem>, Value)>,
    /// Where a comparison that is reported left a created identifier unsettled, with that
    /// identifier's number.
    met: std::sync::Mutex<Vec<(usize, Met)>>,
}

/// How the request of a step is built from the scenario's variables.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Uses {
    /// The variable that is the last segment of the address, when one is: the request is
    /// addressed to that resource itself (`/orders/{{order_id}}`). Or the variable that names
    /// the resource the description says the request is answered with.
    pub target: Option<String>,
    /// Places of the body, and query parameters, that hold exactly one variable, as
    /// `(place, variable)`: `customer_id: "{{customer_id}}"` at `$.customer_id`.
    pub sent: Vec<(Vec<PathElem>, String)>,
    /// Places of the body, and query parameters, that hold a value of the scenario's own,
    /// with that value: `quantity: 3` at `$.quantity`.
    pub stated: Vec<(Vec<PathElem>, Value)>,
    /// Every variable the address, the query or the body is built from.
    pub all: Vec<String>,
}

/// The identifier one request of the scenario created, as each environment issued it.
///
/// It is known by the request that created it, and never by what it looks like. Where it is
/// honoured is decided by the kind of place and by its JSON type: by nothing a value happens
/// to hold, and not by how long it is. An application that issues random identifiers issues
/// some with no digit in them, some with nothing else, some a character shorter than the
/// rest, and every one of them is judged like every other: a rule that asked any of that
/// would give one scenario two outcomes in two runs.
///
/// It is the same thing in both environments, and not a difference, in these places only:
///
/// * where the creating answer holds it;
/// * in the creating answer, and in the answer to a later request built from it (directly, or
///   from a resource that was itself created from it):
///   * when the request is addressed to the created resource (`GET /orders/{{order_id}}`),
///     or the description says the answer is that resource, where the creating answer held
///     it: the answer's own identifier, and never the same member of something inside the
///     answer (`maker.id`, `parts[0].id`, `data.id`);
///   * at a member called as one the scenario sent it in (`customer_id` in a request body),
///     and at a member named for that kind of resource: as its identifier (`customer_id`,
///     `customerId`, the `id` of an object called `customer`; `todoListId` for what
///     `/todo-lists` holds), or, in the answer about some other resource, by the kind's noun
///     alone (`customer: 17` in an order). In the created resource's own answer the noun
///     alone is a property of it: `level` in what `/levels` holds is a number the level has;
///   * where the two identifiers are texts: at any member, and quoted as a word of its own
///     inside a longer text (`/avatars/<id>.png`, `urn:user:<id>`, a sentence). An
///     environment that answers with exactly the text it issued refers to what was created
///     there;
/// * inside the address of the created resource (`/orders/17` against `/orders/23`), in any
///   answer, and where one text holds the addresses of several.
///
/// Where the two identifiers are numbers, anywhere else in those answers exactly the two at
/// a member are a reference to the created resource or two unrelated numbers that happen to
/// match (a count, a rank, another table's row), and nothing says which: that is neither
/// equal nor a change ([`Open::Reference`]). A number is a quantity as well as a name, and a
/// text is not; that is a property of every identifier an application issues, which its
/// length or its digits are not.
///
/// The same holds for two texts that are one text but for these two identifiers, where
/// nothing says that what they differ by is the created resource ([`Open::Quoted`]): a
/// number quoted as a number of its own (`7 comments`, `INK7`); a text identifier inside a
/// longer word (`INK<id>`), where the same characters may be a piece of something else; a
/// text identifier one environment quotes where the other holds the very same characters. A
/// number that is a part of a longer one (`31`, `3.50`, `1.3.0`, a date) is that number's
/// digits, and compared as text.
///
/// None of this holds where one environment answers with a value the scenario itself sent at
/// that place: that is the scenario's value coming back, whatever the member is called, and
/// the other environment has changed it. A size of 3 that was asked for and is stored as 4 is
/// a change whether or not the scenario created rows 3 and 4.
///
/// It is also what each environment is held to, where the run itself says what the place
/// holds, and that comes before everything above. A request addressed to the created
/// resource that one environment answers under the identifier it was asked for, and the
/// other under a different one, is a change in the one that contradicts itself, whatever
/// else is known about the two environments' identifiers and whatever else the other value
/// happens to be; and so is an answer that holds, at a place the scenario sent the identifier
/// at, what one environment was sent and not what the other was. (For that the identifier is
/// kept even when both environments issued the same one.) Two answers that hold the same
/// value there, where the two environments issued different identifiers, do not agree: one
/// of them is not answering with its own. A member's name alone never makes two equal
/// answers a change, whether it is the kind's name or one the scenario sent the identifier
/// under somewhere else in the document: that would take one value that happens to be a
/// row's number for a contradiction.
///
/// One with no variable is the reading of a lone `201 Created`: each environment issued an
/// identifier that no later request can confirm. It settles nothing, and says only that the
/// difference is neither equal nor a change: at the identifier, in the created resource's
/// address, and in any other text of that answer that is one text but for the identifier.
///
/// Either kind can be in doubt as a whole ([`Correlation::doubted`]): one environment
/// answered with an identifier its own request carried, and the other did not. That is an
/// identifier that was the request's to give (a resource it named, a key it chose), which
/// the other environment answers differently, or an identifier each environment issued, one
/// of which happens to be the one that was sent. Nothing says which, whatever the identifier
/// is, so such a pair is never equal, whatever confirms it, and never a change: the
/// difference says what is in doubt.
///
/// Both of these open questions ([`Correlation::open_at`]) come after a pair that is
/// established for either of the two identifiers (stated, declared by a key, recorded in the
/// identity map), which settles the matter either way, and before whatever else is known
/// about the two values.
#[derive(Debug, Clone)]
struct Created {
    /// Its number among the identifiers this scenario created.
    id: usize,
    /// The variable that holds it; empty when no later request can use it.
    name: String,
    baseline: Value,
    candidate: Value,
    /// Where the creating answer holds it.
    pointer: Vec<PathElem>,
    /// The kind of resource (`customer`), when the scenario's source names one, without its
    /// capitals and separators.
    kind: Option<String>,
    /// The address of the created resource in each environment.
    address: Option<(String, String)>,
    /// The step that created it.
    step: usize,
    /// The request of the step being compared is built from it, directly or through a
    /// resource created from it.
    in_use: bool,
    /// The request of the step being compared is addressed to the created resource itself,
    /// or the description says that its answer is that resource.
    target: bool,
    /// Members the scenario has sent it in, by name.
    names: Vec<String>,
    /// The places the scenario has sent it at: where a request held it, an answer that
    /// repeats the request holds it too.
    places: Vec<Vec<PathElem>>,
    /// A later request built from it was answered by both environments with success.
    confirmed: bool,
    /// One environment (the baseline when `true`) answered with an identifier its own request
    /// carried, and the other did not. Whether either environment issued this identifier is
    /// then itself in doubt, and so is everything that rests on it.
    carried: Option<bool>,
}

/// A created identifier found where it is expected: which one, whether a later request has
/// confirmed it, and whether it is in doubt that it was issued at all (see [`Created`]).
#[derive(Debug, Clone, Copy)]
struct Held {
    id: usize,
    confirmed: bool,
    carried: Option<bool>,
}

/// A place where a created identifier was reported as unsettled.
#[derive(Debug, Clone, PartialEq)]
pub struct Met {
    /// The step, by its position among the scenario's results.
    pub step: usize,
    pub location: Location,
    pub path: String,
    /// Whether the identifier has been confirmed since.
    pub confirmed: bool,
    /// The two identifiers stand at a member nothing ties to the created resource. No
    /// confirmation settles that.
    pub reference: bool,
    /// It is in doubt that either environment issued the identifier: one answered with an
    /// identifier its own request carried, and the other did not. No confirmation settles that.
    pub doubted: bool,
}

/// One environment answers with the identifier it issued for a resource this scenario
/// created, and the other with a different one.
#[derive(Debug, Clone, Copy)]
struct Contradiction {
    /// It is the candidate that answers with another.
    by_candidate: bool,
    /// The request was addressed to the resource and this is its own identifier (as opposed
    /// to: a member that refers to the resource).
    asked: bool,
}

/// What a difference that no established pair explains has to do with an identifier this
/// scenario created. Either way it is neither equal nor a change.
#[derive(Debug, Clone, Copy)]
enum Open {
    /// The identifier a lone request created, or its address: nothing can confirm it.
    Unconfirmed(Held),
    /// Exactly the two created identifiers, at a member nothing ties to the created resource.
    Reference(Held),
    /// Two texts that are one text but for the created identifiers, each environment with
    /// its own, where nothing says that what they differ by is the created resource: a
    /// number, a text inside a longer word, or a text one environment quotes where the other
    /// holds the same characters.
    Quoted(Held),
}

/// An identifier is a string or a number, and a pair is two of the same type.
fn pairable(baseline: &Value, candidate: &Value) -> bool {
    matches!(
        (baseline, candidate),
        (Value::String(_), Value::String(_)) | (Value::Number(_), Value::Number(_))
    )
}

/// The length from which what a workflow captured is replaced inside longer strings: the
/// documented meaning of `extract` in a workflow written by hand, which pairs by value. It
/// decides nothing about an identifier a request created.
const CAPTURED_INSIDE: usize = 6;

/// A name without its capitals and separators: `todoList`, `todo_list` and `todo-list` are
/// one name.
fn squashed(name: &str) -> String {
    name.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

/// Whether a member is named as a reference to a resource of `kind` (already squashed):
/// `customer_id`, `customerId`, `customerID`; `todoListId` for a `todo_list`.
fn refers_to(member: &str, kind: &str) -> bool {
    member
        .strip_suffix("_id")
        .or_else(|| member.strip_suffix("Id"))
        .or_else(|| member.strip_suffix("ID"))
        .is_some_and(|head| !head.is_empty() && squashed(head) == kind)
}

/// What a text is searched for.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Sought {
    /// The address of a created resource. It stands where nothing that could continue its
    /// last segment follows (`/orders/17` is not in `/orders/171`), and names one thing
    /// wherever it stands: an environment that quotes the other's has not quoted its own.
    Address,
    /// A created identifier that is a text. It is quoted where it stands as a word of its
    /// own, with no letter or digit directly before or after it. Inside a longer word the
    /// same characters may be a piece of something else.
    Text,
    /// A created identifier that is a number. It is quoted where it stands as a number of
    /// its own, beside words or inside one (`INK3`): not where it is a part of a longer
    /// number (`3` is not in `31`, in `3.50`, in `1.3.4`, in `2026-03-11` or in `10:03`).
    /// There it is that number's digits.
    Number,
}

/// One thing a text is searched for, and what stands in its place in the other environment.
#[derive(Debug, Clone, Copy)]
struct Quoted<'a> {
    from: &'a str,
    to: &'a str,
    what: Sought,
}

/// How what was found at one place of a text stands there.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Standing {
    /// As the thing itself.
    Whole,
    /// A text identifier inside a longer word.
    Inside,
    /// Not as the thing at all.
    Not,
}

fn numeric_join(c: char) -> bool {
    matches!(c, '.' | ',' | ':' | '-')
}

impl Sought {
    /// How the matching span stands in the text. The two neighbour flags indicate that
    /// the spans across the punctuation before and after it also have known counterparts.
    fn stands(self, text: &str, at: usize, length: usize, neighbours: (bool, bool)) -> Standing {
        let mut before = text[..at].chars().rev();
        let (last, earlier) = (before.next(), before.next());
        let mut after = text[at + length..].chars();
        let (first, later) = (after.next(), after.next());
        let word = !(last.is_some_and(char::is_alphanumeric) || first.is_some_and(char::is_alphanumeric));
        let whole = |is: bool| if is { Standing::Whole } else { Standing::Not };
        match self {
            Sought::Address => whole(first.map_or(true, |c| !(c.is_alphanumeric() || matches!(c, '-' | '_' | '%' | '~')))),
            Sought::Text if word => Standing::Whole,
            Sought::Text => Standing::Inside,
            Sought::Number => {
                let digit = |c: Option<char>| c.is_some_and(|c| c.is_ascii_digit());
                let (before, after) = neighbours;
                let joined_before = last.is_some_and(numeric_join) && digit(earlier) && !before;
                let joined_after = first.is_some_and(numeric_join) && digit(later) && !after;
                whole(!digit(last) && !digit(first) && !joined_before && !joined_after)
            }
        }
    }
}

/// A shared punctuation character between two quoted identifiers. Number punctuation is
/// ASCII, so skipping one byte after this check stays at a character boundary.
fn shared_numeric_join(left: &str, right: &str) -> bool {
    left.chars()
        .next()
        .is_some_and(|join| numeric_join(join) && right.starts_with(join))
}

fn paired_text_after_join(left: &str, right: &str, quoted: &[Quoted<'_>]) -> bool {
    shared_numeric_join(left, right)
        && quoted.iter().any(|pair| {
            pair.what == Sought::Text
                && !pair.from.is_empty()
                && !pair.to.is_empty()
                && pair.from != pair.to
                && left[1..].starts_with(pair.from)
                && right[1..].starts_with(pair.to)
        })
}

/// What two texts that are one text but for what was sought differ by.
#[derive(Debug, PartialEq)]
struct Reading {
    /// Which of the things sought were met, the first that fits in the order given.
    met: Vec<usize>,
    /// Every one of them stands as the thing itself, and nowhere does one environment quote
    /// a text identifier where the other holds the very same characters.
    whole: bool,
}

/// Whether `candidate` is `baseline` but for occurrences of what is `quoted`, each standing in
/// the candidate as its counterpart, and how they stand; `None` when the two texts differ by
/// anything else, or by nothing of the kind.
///
/// The two texts are read side by side, once. So what one pair explains is never taken for
/// an occurrence of another: where one environment's identifier is the other's for something
/// else (`usr_11` for `usr_12`, and `usr_12` for `usr_13`), each stands for its own
/// counterpart. The same characters standing in both texts are the same characters,
/// whatever they are: `user 3 has 3 posts` against `user 7 has 3 posts` differs by the one
/// identifier, although the other 3 is written like it. Whether that other one is a count or
/// an identifier one environment did not answer with its own is not known, and for a text
/// identifier it is said ([`Reading::whole`]). An address is held to its counterpart: a
/// candidate that quotes the baseline's has not quoted its own, and the texts are not one.
///
/// Nothing here asks what an identifier holds or how long it is. How an occurrence is read
/// is decided by the kind of thing sought and by what stands around it in the text, which
/// is the same for every identifier an application can issue.
fn quoting(baseline: &str, candidate: &str, quoted: &[Quoted]) -> Option<Reading> {
    let mut reading = Reading {
        met: Vec::new(),
        whole: true,
    };
    let (mut b, mut c) = (0, 0);
    let mut previous_text = None;
    loop {
        let (ahead_b, ahead_c) = (&baseline[b..], &candidate[c..]);
        let hit = quoted.iter().enumerate().find_map(|(index, one)| {
            if one.from.is_empty()
                || one.to.is_empty()
                || one.from == one.to
                || !ahead_b.starts_with(one.from)
                || !ahead_c.starts_with(one.to)
            {
                return None;
            }
            // A numeric quote can touch a text quote across punctuation. This still gives
            // an unresolved difference, but its interpretation cannot depend on whether
            // the adjacent text identifier happens to start or end with a digit.
            let neighbours = if one.what == Sought::Number {
                let before = previous_text.is_some_and(|(left, right)| {
                    b == left + 1 && c == right + 1 && shared_numeric_join(&baseline[left..], &candidate[right..])
                });
                let after = paired_text_after_join(&ahead_b[one.from.len()..], &ahead_c[one.to.len()..], quoted);
                (before, after)
            } else {
                (false, false)
            };
            match (
                one.what.stands(baseline, b, one.from.len(), neighbours),
                one.what.stands(candidate, c, one.to.len(), neighbours),
            ) {
                (Standing::Not, _) | (_, Standing::Not) => None,
                (Standing::Whole, Standing::Whole) => Some((index, one.what != Sought::Number)),
                _ => Some((index, false)),
            }
        });
        if let Some((index, whole)) = hit {
            if !reading.met.contains(&index) {
                reading.met.push(index);
            }
            reading.whole &= whole;
            b += quoted[index].from.len();
            c += quoted[index].to.len();
            if quoted[index].what == Sought::Text {
                previous_text = Some((b, c));
            }
            continue;
        }
        // One environment quotes something here as the thing itself, and the other does not
        // answer with its counterpart.
        let unanswered = |what: Sought| {
            quoted.iter().any(|one| {
                one.what == what
                    && one.from != one.to
                    && ((!one.from.is_empty()
                        && ahead_b.starts_with(one.from)
                        && one.what.stands(baseline, b, one.from.len(), (false, false)) == Standing::Whole)
                        || (!one.to.is_empty()
                            && ahead_c.starts_with(one.to)
                            && one.what.stands(candidate, c, one.to.len(), (false, false)) == Standing::Whole))
            })
        };
        if unanswered(Sought::Address) {
            return None;
        }
        if unanswered(Sought::Text) {
            reading.whole = false;
        }
        match (ahead_b.chars().next(), ahead_c.chars().next()) {
            (None, None) => break,
            (Some(x), Some(y)) if x == y => {
                b += x.len_utf8();
                c += y.len_utf8();
            }
            _ => return None,
        }
    }
    (!reading.met.is_empty()).then_some(reading)
}

/// The member a value at `path` is under (for an element of a list, the list's member).
fn member_of(path: &[PathElem]) -> Option<&str> {
    path.iter().rev().find_map(|elem| match elem {
        PathElem::Key(key) => Some(key.as_str()),
        PathElem::Index(_) => None,
    })
}

impl Created {
    fn held(&self) -> Held {
        Held {
            id: self.id,
            confirmed: self.confirmed,
            carried: self.carried,
        }
    }

    /// Whether the answers of step `step` are ones that may hold this identifier: the answer
    /// of the request that created it, and of a later request built from it.
    fn reached(&self, step: usize) -> bool {
        step == self.step || self.in_use
    }

    /// Whether `path` of an answer of step `step` is this resource's own identifier: in the
    /// creating answer, and in the answer to a request addressed to the resource, where the
    /// creating answer held it. The run itself says so.
    fn own_at(&self, step: usize, path: &[PathElem]) -> bool {
        (step == self.step || self.target) && path == self.pointer.as_slice()
    }

    /// Whether `path` of an answer of step `step` is a place the scenario sent this identifier
    /// at: the answer repeats there what the request held there (`customer_id` of an order,
    /// in the answer to the request that created the order with it and in the order read
    /// back). The run itself says so, and each environment is held to it.
    fn sent_exactly_at(&self, step: usize, path: &[PathElem]) -> bool {
        self.reached(step) && self.places.iter().any(|place| place == path)
    }

    /// Whether the member at `path` of an answer of step `step` is called as one the scenario
    /// sent this identifier in, wherever in the answer it stands (the `customer_id` of an
    /// order inside a list, or behind an envelope). Only the name says so: it is where the
    /// two created identifiers are recognised, and never where one environment is held to
    /// its own, since a member of that name deeper in the answer may be something else's.
    fn sent_at(&self, step: usize, path: &[PathElem]) -> bool {
        self.reached(step) && member_of(path).is_some_and(|member| self.names.iter().any(|name| name == member))
    }

    /// Whether the member at `path` of an answer of step `step` is named for this kind of
    /// resource: `customer_id`, `customerId`, or the identifier member of an object called
    /// `customer`; and, in the answer about some other resource, the kind's noun alone
    /// (`customer: 17` in an order). Only its name says so. In the created resource's own
    /// answer the noun alone is a property of it and no reference: `level` in what `/levels`
    /// holds is a number the level has.
    fn named_at(&self, step: usize, path: &[PathElem]) -> bool {
        if !self.reached(step) {
            return false;
        }
        let mut keys = path.iter().rev().filter_map(|elem| match elem {
            PathElem::Key(key) => Some(key.as_str()),
            PathElem::Index(_) => None,
        });
        let Some(member) = keys.next() else { return false };
        let parent = keys.next();
        let own = matches!(self.pointer.last(), Some(PathElem::Key(key)) if key == member);
        let about_another = step != self.step && !self.target;
        self.kind.as_deref().is_some_and(|kind| {
            refers_to(member, kind)
                || (own && parent.is_some_and(|parent| squashed(parent) == kind))
                || (about_another && squashed(member) == kind)
        })
    }

    /// Whether two texts are one text but for the address of this resource in each
    /// environment; `moved` is the baseline's text behind the candidate's own address.
    fn readdresses(&self, baseline: &str, candidate: &str, moved: Option<&str>) -> bool {
        self.address.as_ref().is_some_and(|(from, to)| {
            let address = Quoted {
                from,
                to,
                what: Sought::Address,
            };
            std::iter::once(baseline)
                .chain(moved)
                .any(|text| quoting(text, candidate, &[address]).is_some())
        })
    }

    /// Whether two texts are one text but for this identifier, each environment with its own,
    /// however it stands there; `moved` is the baseline's text behind the candidate's own
    /// address.
    fn quotes(&self, baseline: &str, candidate: &str, moved: Option<&str>) -> bool {
        let Some((from, to, what)) = self.quoted() else { return false };
        let one = Quoted {
            from: &from,
            to: &to,
            what,
        };
        std::iter::once(baseline)
            .chain(moved)
            .any(|text| quoting(text, candidate, &[one]).is_some())
    }

    /// The identifier as each environment writes it inside a text, and what it is sought
    /// as. Decided by its JSON type alone.
    fn quoted(&self) -> Option<(String, String, Sought)> {
        match (&self.baseline, &self.candidate) {
            (Value::String(b), Value::String(c)) => Some((b.clone(), c.clone(), Sought::Text)),
            (Value::Number(b), Value::Number(c)) => Some((b.to_string(), c.to_string(), Sought::Number)),
            _ => None,
        }
    }
}

impl Correlation {
    /// Records a pair a workflow captured with `extract`. Two values that are equal, or that
    /// are not two strings or two numbers, are no pair; whatever the name was paired with
    /// before is forgotten.
    pub fn add(&mut self, name: &str, baseline: &Value, candidate: &Value) {
        self.strings.retain(|(n, _, _)| n != name);
        self.others.retain(|(n, _, _)| n != name);
        self.created.retain(|pair| pair.name != name);
        if baseline == candidate {
            return;
        }
        match (baseline, candidate) {
            (Value::String(b), Value::String(c)) => {
                self.strings.push((name.to_string(), b.clone(), c.clone()));
                // Longest first so `ord_171` is replaced before `ord_17`.
                self.strings
                    .sort_by(|a, b| b.1.len().max(b.2.len()).cmp(&a.1.len().max(a.2.len())).then(a.0.cmp(&b.0)));
            }
            (Value::Number(_), Value::Number(_)) => self.others.push((name.to_string(), baseline.clone(), candidate.clone())),
            _ => {}
        }
    }

    /// Records the identifier the request of the current step created in each environment:
    /// `name` is the variable later requests use it by (empty when there is none), `pointer`
    /// where the answer holds it, `kind` the kind of resource and `address` the address of
    /// the created resource in each environment, where the scenario's source says them.
    /// Returns whether the two are a pair: different, and both strings or both numbers.
    pub fn created(
        &mut self,
        name: &str,
        baseline: &Value,
        candidate: &Value,
        pointer: Vec<PathElem>,
        kind: Option<&str>,
        address: Option<(String, String)>,
    ) -> bool {
        if !name.is_empty() {
            self.taken(name);
        }
        self.record(name, baseline, candidate, pointer, kind, address, None)
    }

    /// Records what the request of the current step was answered with where an identifier is
    /// expected, when it is in doubt that either environment issued it: one of them (the
    /// baseline when `by_baseline`) answered with a value its own request carried, and the
    /// other did not. `name` is the variable later requests use it by, empty when there is
    /// none. It is recognised where a created identifier would be, and reported there as
    /// that doubt: never equal, never a change.
    #[allow(clippy::too_many_arguments)]
    pub fn doubted(
        &mut self,
        name: &str,
        baseline: &Value,
        candidate: &Value,
        pointer: Vec<PathElem>,
        kind: Option<&str>,
        address: Option<(String, String)>,
        by_baseline: bool,
    ) -> bool {
        if !name.is_empty() {
            self.taken(name);
        }
        self.record(name, baseline, candidate, pointer, kind, address, Some(by_baseline))
    }

    #[allow(clippy::too_many_arguments)]
    fn record(
        &mut self,
        name: &str,
        baseline: &Value,
        candidate: &Value,
        pointer: Vec<PathElem>,
        kind: Option<&str>,
        address: Option<(String, String)>,
        carried: Option<bool>,
    ) -> bool {
        if !pairable(baseline, candidate) || pointer.is_empty() || (baseline == candidate && name.is_empty()) {
            return false;
        }
        self.issued += 1;
        self.created.push(Created {
            id: self.issued,
            name: name.to_string(),
            baseline: baseline.clone(),
            candidate: candidate.clone(),
            pointer,
            kind: kind.map(squashed),
            address: address.filter(|(b, c)| b != c),
            step: self.step,
            in_use: false,
            target: false,
            names: Vec::new(),
            places: Vec::new(),
            confirmed: false,
            carried,
        });
        baseline != candidate
    }

    /// Records that the request of the current step created a resource under a key the caller
    /// chose, which later requests use by the variable `name`. Neither environment issued that
    /// key, so there is no pair; but the resource was created from whatever its request was
    /// built from, like any other, and a later request built from `name` is built from that.
    pub fn chosen(&mut self, name: &str) {
        if !name.is_empty() {
            self.taken(name);
        }
    }

    /// The variable `name` has just been taken from the answer to the request of the current
    /// step: whatever it was paired with before is forgotten, and what that request was
    /// itself built from is kept, whatever the two values are. A later request built from
    /// this variable is built from those as well.
    fn taken(&mut self, name: &str) {
        self.strings.retain(|(n, _, _)| n != name);
        self.others.retain(|(n, _, _)| n != name);
        self.created.retain(|pair| pair.name != name);
        let from = self.reach(&self.uses.all);
        self.lineage.retain(|(n, _)| n != name);
        self.lineage.push((name.to_string(), from));
    }

    /// Moves to the step at `index` of the scenario's results, whose request is built from the
    /// scenario's variables as `uses` says.
    pub fn begin_step(&mut self, index: usize, uses: Uses) {
        self.step = index;
        let reach = self.reach(&uses.all);
        for pair in &mut self.created {
            let named = !pair.name.is_empty();
            pair.in_use = named && reach.contains(&pair.name);
            pair.target = named && uses.target.as_ref() == Some(&pair.name);
            for (place, variable) in &uses.sent {
                if !named || *variable != pair.name {
                    continue;
                }
                if let Some(member) = member_of(place).filter(|member| !pair.names.iter().any(|name| name == member)) {
                    pair.names.push(member.to_string());
                }
                if !pair.places.contains(place) {
                    pair.places.push(place.clone());
                }
            }
        }
        for said in &uses.stated {
            if !self.stated.contains(said) {
                self.stated.push(said.clone());
            }
        }
        self.uses = uses;
    }

    /// The variables a request built from `variables` is built from: those, and whatever the
    /// requests that created them were built from.
    fn reach(&self, variables: &[String]) -> Vec<String> {
        let mut reach: Vec<String> = Vec::new();
        for variable in variables {
            let from = self
                .lineage
                .iter()
                .find(|(name, _)| name == variable)
                .map(|(_, from)| from.as_slice());
            for name in std::iter::once(variable).chain(from.unwrap_or_default()) {
                if !reach.contains(name) {
                    reach.push(name.clone());
                }
            }
        }
        reach
    }

    /// The request of the current step was answered by both environments with success: each
    /// created identifier it was built from has been used by its own environment, which is
    /// what confirms it.
    pub fn confirm(&mut self) {
        for pair in &mut self.created {
            if !pair.name.is_empty() && self.uses.all.contains(&pair.name) {
                pair.confirmed = true;
            }
        }
    }

    /// Every place a reported comparison left a created identifier unsettled, saying whether
    /// the identifier has been confirmed since.
    pub fn met(&self) -> Vec<Met> {
        let Ok(met) = self.met.lock() else { return Vec::new() };
        met.iter()
            .map(|(id, place)| Met {
                confirmed: self.created.iter().any(|pair| pair.id == *id && pair.confirmed),
                ..place.clone()
            })
            .collect()
    }

    /// Whether a created identifier is still waiting for a later request to confirm it.
    pub fn awaits_confirmation(&self) -> bool {
        self.created.iter().any(|pair| pair.baseline != pair.candidate && !pair.confirmed)
    }

    pub fn is_empty(&self) -> bool {
        self.strings.is_empty() && self.others.is_empty() && self.created.is_empty()
    }

    /// Whether one of the two values at `path` is a value the scenario itself sent at that
    /// place: the scenario's value coming back, and no identifier of anything it created,
    /// whatever the member is called. A member of the same name somewhere else in the answer
    /// (the `id` of a customer inside an order, where the request carried an `id` of its own)
    /// is not that place.
    fn stated_at(&self, path: &[PathElem], baseline: &Value, candidate: &Value) -> bool {
        self.stated
            .iter()
            .any(|(place, value)| place == path && (value == baseline || value == candidate))
    }

    /// The created identifier that `baseline` and `candidate` are, exactly: at the
    /// resource's own identifier; at a member called as one the scenario sent it in or one
    /// named for its kind; and, when the two are texts, at any member of an answer that may
    /// hold it. Not where it is the scenario's own value that stands there. Asked only after
    /// [`Correlation::contradicted_at`]: a place the run ties to one created resource is
    /// judged by that resource first.
    fn created_at(&self, path: &[PathElem], baseline: &Value, candidate: &Value) -> Option<Held> {
        let stated = self.stated_at(path, baseline, candidate);
        let texts = matches!((baseline, candidate), (Value::String(_), Value::String(_)));
        self.created
            .iter()
            .filter(|pair| !pair.name.is_empty() && pair.baseline == *baseline && pair.candidate == *candidate)
            .find(|pair| {
                pair.own_at(self.step, path)
                    || (!stated && (pair.sent_at(self.step, path) || pair.named_at(self.step, path) || (texts && pair.reached(self.step))))
            })
            .map(Created::held)
    }

    /// Whether one environment contradicts itself about a resource this scenario created: one
    /// answer has the identifier that environment issued and the other has a different one,
    /// at a place the run itself says holds that identifier. That is where the request was
    /// addressed to the resource and the answer holds its identifier, and a place the
    /// scenario sent the identifier at (unless what stands there is a value of the scenario's
    /// own). The two values may well be equal: an environment that answers with the other's
    /// identifier is not answering with its own. And they may well be the two identifiers of
    /// something else this scenario created (a note numbered like its user in one
    /// environment): that the other value is somebody's identifier does not make it the one
    /// that belongs here. A place that only its name ties to the resource is not asked about,
    /// whether the name is the kind's or one the scenario sent the identifier under somewhere
    /// else: one value that happens to be a row's number is no contradiction.
    fn contradicted_at(&self, path: &[PathElem], baseline: &Value, candidate: &Value) -> Option<Contradiction> {
        let stated = self.stated_at(path, baseline, candidate);
        let tied = |pair: &&Created| {
            !pair.name.is_empty()
                && ((pair.target && path == pair.pointer.as_slice()) || (!stated && pair.sent_exactly_at(self.step, path)))
        };
        // The place holds exactly the two identifiers of a resource it is tied to.
        if self
            .created
            .iter()
            .filter(tied)
            .any(|pair| pair.baseline == *baseline && pair.candidate == *candidate)
        {
            return None;
        }
        self.created.iter().filter(tied).find_map(|pair| {
            let asked = pair.target && path == pair.pointer.as_slice();
            let by_candidate = match (pair.baseline == *baseline, pair.candidate == *candidate) {
                (true, false) if pairable(&pair.candidate, candidate) => true,
                (false, true) if pairable(&pair.baseline, baseline) => false,
                _ => return None,
            };
            Some(Contradiction { by_candidate, asked })
        })
    }

    /// The created resource that makes two texts the same text, where what they differ by is
    /// known to be it: the address of a created resource (`/orders/17/items` against
    /// `/orders/23/items`, also behind each environment's own address, and also where one
    /// text holds the addresses of several, `/users/9/comments/10`); and, in the creating
    /// answer and in the answer to a request built from it, the identifier itself where it is
    /// a text, quoted as a word of its own (`/avatars/<id>.png`, `urn:user:<id>`, a sentence).
    fn created_in_text(&self, baseline: &str, candidate: &str, rules: &CompiledComparison) -> Option<Held> {
        self.in_text(baseline, candidate, rules)
            .filter(|(_, certain)| *certain)
            .map(|(held, _)| held)
    }

    /// The same where what the texts differ by is not known to be the created resource: an
    /// identifier that is a number, quoted as a number of its own outside the created
    /// resource's address (`7 comments`, `INK7`); a text identifier inside a longer word
    /// (`INK<id>`); or a text identifier one environment quotes where the other holds the
    /// same characters.
    /// Such a text quotes the created resource or differs by coincidence, and nothing says
    /// which.
    fn quoted_in_text(&self, baseline: &str, candidate: &str, rules: &CompiledComparison) -> Option<Held> {
        self.in_text(baseline, candidate, rules)
            .filter(|(_, certain)| !*certain)
            .map(|(held, _)| held)
    }

    /// What a lone request created, in its own answer: the address of the created resource,
    /// and any other text of that answer that quotes the identifier (a receipt's link, a
    /// label). Consulted last, like everything about it.
    fn lone_in_text(&self, baseline: &str, candidate: &str, rules: &CompiledComparison) -> Option<Held> {
        if baseline == candidate {
            return None;
        }
        let moved = rules.in_candidate_terms(baseline);
        self.created
            .iter()
            .filter(|pair| pair.name.is_empty() && pair.step == self.step)
            .find(|pair| pair.readdresses(baseline, candidate, moved.as_deref()) || pair.quotes(baseline, candidate, moved.as_deref()))
            .map(Created::held)
    }

    /// The created resource two texts differ by and by nothing else, and whether everything
    /// they differ by is known to be it. The addresses of the resources this scenario created
    /// are looked for in any answer; their identifiers, in the answers that may hold them.
    /// What is looked for, and what is made of an occurrence, is decided by the JSON type of
    /// an identifier and by how it stands in the text: never by the characters it holds or by
    /// how many they are. The two texts are read side by side, once for all of them. Where
    /// they quote several, the one returned is one that is still open (unconfirmed, or in
    /// doubt as a whole), when there is one.
    fn in_text(&self, baseline: &str, candidate: &str, rules: &CompiledComparison) -> Option<(Held, bool)> {
        if baseline == candidate {
            return None;
        }
        // What to look for, with the resource it belongs to.
        let mut sought: Vec<(String, String, Sought, &Created)> = Vec::new();
        for pair in self.created.iter().filter(|pair| !pair.name.is_empty()) {
            if let Some((from, to)) = &pair.address {
                sought.push((from.clone(), to.clone(), Sought::Address, pair));
            }
            if pair.baseline != pair.candidate && pair.reached(self.step) {
                if let Some((from, to, what)) = pair.quoted() {
                    sought.push((from, to, what, pair));
                }
            }
        }
        if sought.is_empty() {
            return None;
        }
        // Longest first, so that `usr_171` is not taken for `usr_17` and something after it,
        // and an address is taken before the identifier at its end.
        sought.sort_by_key(|(from, ..)| std::cmp::Reverse(from.len()));
        let quoted: Vec<Quoted> = sought.iter().map(|(from, to, what, _)| Quoted { from, to, what: *what }).collect();
        let moved = rules.in_candidate_terms(baseline);
        std::iter::once(baseline).chain(moved.as_deref()).find_map(|text| {
            let reading = quoting(text, candidate, &quoted)?;
            let mut pairs = reading.met.iter().map(|index| sought[*index].3);
            let open = pairs.clone().find(|pair| !pair.confirmed || pair.carried.is_some());
            open.or(pairs.next()).map(|pair| (pair.held(), reading.whole))
        })
    }

    /// What a difference that no established pair explains has to do with an identifier this
    /// scenario created.
    ///
    /// * The identifier a lone request created, in that request's own answer: where it was
    ///   found, wherever else exactly those two stand, inside the created resource's address,
    ///   and inside any other text that is one text but for the two (a receipt's link).
    /// * Exactly the two identifiers a request created, in its own answer or in the answer to
    ///   a later request built from them, at a member that nothing ties to the created
    ///   resource (see [`Created`]).
    /// * In the same answers, two texts that are one text but for those identifiers, where
    ///   one of them is a number or a text too short to name one thing wherever it stands.
    ///
    /// Under a member of any name: an order's `number` that is its `id`, a `handle` that is
    /// the user's identifier and a `rank` that happens to be the row's number are all exactly
    /// the two created identifiers, and nothing in the run tells them apart. Not where an
    /// environment answers with a value the scenario itself sent at that place: that is the
    /// scenario's value coming back, and no reference.
    fn open_at(&self, path: &[PathElem], baseline: &Value, candidate: &Value, rules: &CompiledComparison) -> Option<Open> {
        let unstated = member_of(path).is_some() && !self.stated_at(path, baseline, candidate);
        let moved = match baseline {
            Value::String(text) => rules.in_candidate_terms(text),
            _ => None,
        };
        let about = self.created.iter().find_map(|pair| {
            let exactly = pair.baseline == *baseline && pair.candidate == *candidate && pair.baseline != pair.candidate;
            if !pair.name.is_empty() {
                return (exactly && pair.reached(self.step) && unstated).then(|| Open::Reference(pair.held()));
            }
            if pair.step != self.step {
                return None;
            }
            // Its address, or any other text of the answer that quotes it.
            let in_address = match (baseline, candidate) {
                (Value::String(b), Value::String(c)) => pair.readdresses(b, c, moved.as_deref()) || pair.quotes(b, c, moved.as_deref()),
                _ => false,
            };
            let own = path == pair.pointer.as_slice();
            ((exactly && (own || unstated)) || in_address).then(|| Open::Unconfirmed(pair.held()))
        });
        about.or_else(|| match (baseline, candidate) {
            (Value::String(b), Value::String(c)) if unstated => self.quoted_in_text(b, c, rules).map(Open::Quoted),
            _ => None,
        })
    }

    /// Notes that a reported comparison left the created identifier `held` unsettled at
    /// `path`: waiting for a confirmation, or (`reference`) at a member nothing ties to the
    /// created resource.
    fn note(&self, held: Held, location: Location, path: String, reference: bool) {
        if let Ok(mut met) = self.met.lock() {
            met.push((
                held.id,
                Met {
                    step: self.step,
                    location,
                    path,
                    confirmed: false,
                    reference,
                    doubted: !reference && held.carried.is_some(),
                },
            ));
        }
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
            if needle.len() >= CAPTURED_INSIDE && out.contains(needle.as_str()) {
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
            (Some(b), Some(c)) if !corr.strings_equal(b, c) && corr.created_in_text(b, c, rules).is_some() => {
                if let Some(held) = corr.created_in_text(b, c, rules) {
                    created_address(corr, held, Location::Header, name, b, c, out);
                }
            }
            (Some(b), Some(c)) if !corr.strings_equal(b, c) && rules.same_but_for_address(b, c) => tally(|t| t.address += 1),
            (Some(b), Some(c)) if !corr.strings_equal(b, c) && identity_judgement(rules, b, c, false, true) == Judgement::Same => {
                tally(|t| t.identity += 1)
            }
            // Last, and only where nothing else explains the difference: the address of what
            // a lone request created.
            (Some(b), Some(c)) if !corr.strings_equal(b, c) && corr.lone_in_text(b, c, rules).is_some() => {
                if let Some(held) = corr.lone_in_text(b, c, rules) {
                    created_address(corr, held, Location::Header, name, b, c, out);
                }
            }
            (Some(b), Some(c)) if !corr.strings_equal(b, c) && corr.quoted_in_text(b, c, rules).is_some() => {
                if let Some(held) = corr.quoted_in_text(b, c, rules) {
                    created_quote(corr, held, Location::Header, name, b, c, out);
                }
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

/// What is said of two texts that differ only by identifiers this scenario created, where
/// those could be met by coincidence.
const QUOTED: &str = "is one text in both environments but for the identifiers a request of this scenario created, each environment with its own, and nothing ties this text to the created resource: it quotes that resource in both environments, or the two texts happen to differ by exactly those identifiers, and nothing in this run says which";

/// Two texts (a header, a text body) that are one text but for identifiers this scenario
/// created, where nothing says that what they differ by is the created resource (a number, a
/// text inside a longer word): neither equal nor a change, and no confirmation settles it.
fn created_quote(
    corr: &Correlation,
    held: Held,
    location: Location,
    path: &str,
    baseline: &str,
    candidate: &str,
    out: &mut Vec<Difference>,
) {
    let (kind, what) = match location {
        Location::Header => (DifferenceKind::HeaderChanged, format!("Header `{path}`")),
        _ => (DifferenceKind::BodyChanged, "The response text".to_string()),
    };
    let mut difference = Difference::new(
        kind,
        location,
        path.to_string(),
        Some(Value::String(baseline.to_string())),
        Some(Value::String(candidate.to_string())),
        format!("{what} {QUOTED} ({} / {}).", quote(baseline), quote(candidate)),
    );
    difference.unsettled = Some(Unsettled::Identity);
    difference.unresolved_identity = true;
    out.push(difference);
    if tallying() {
        corr.note(held, location, path.to_string(), true);
    }
}

/// What is said of an identifier where one environment (`by_baseline`: the baseline) answered
/// with an identifier its own request carried, and the other did not.
fn doubt(by_baseline: bool) -> String {
    let (one, other) = if by_baseline {
        ("baseline", "candidate")
    } else {
        ("candidate", "baseline")
    };
    format!(
        "The {one}'s is an identifier the request it comes from carried itself, and the {other}'s is not one its request carried: either the identifier was the request's to give (a resource it named, a key it chose) and the {other} answers with another, or each environment issued an identifier of its own and the {one}'s happens to be the one it was sent. Nothing in this run says which."
    )
}

/// What is said of a created identifier that no later request has confirmed.
const UNCONFIRMED: &str = "No later request of the scenario was answered by both environments under these identifiers, so nothing confirms that each one names what was created.";

/// Two texts (a header, a text body) that differ only by the address of the resource `held`,
/// which this scenario created, or by its identifier where that is a text quoted as a word
/// of its own. They are the same text once the created identifier is confirmed, and until then
/// the difference is reported as unsettled: neither equal nor a change.
fn created_address(
    corr: &Correlation,
    held: Held,
    location: Location,
    path: &str,
    baseline: &str,
    candidate: &str,
    out: &mut Vec<Difference>,
) {
    if held.confirmed && held.carried.is_none() {
        tally(|t| t.created += 1);
        return;
    }
    let (kind, what) = match location {
        Location::Header => (DifferenceKind::HeaderChanged, format!("Header `{path}`")),
        _ => (DifferenceKind::BodyChanged, "The response text".to_string()),
    };
    let mut difference = Difference::new(
        kind,
        location,
        path.to_string(),
        Some(Value::String(baseline.to_string())),
        Some(Value::String(candidate.to_string())),
        match held.carried {
            Some(by_baseline) => format!(
                "{what} differs only by an identifier a request of this scenario was answered with, a different one in each environment ({} / {}). {}",
                quote(baseline),
                quote(candidate),
                doubt(by_baseline)
            ),
            None => format!(
                "{what} names a resource this scenario created, under the identifier each environment issued ({} / {}). {UNCONFIRMED}",
                quote(baseline),
                quote(candidate)
            ),
        },
    );
    difference.unsettled = Some(Unsettled::Identity);
    difference.unresolved_identity = true;
    out.push(difference);
    if tallying() {
        corr.note(held, location, path.to_string(), false);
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
            if corr.strings_equal(b, c) {
            } else if let Some(held) = corr.created_in_text(b, c, rules) {
                // The address of a resource this scenario created, or its identifier.
                created_address(corr, held, Location::Body, "$", b, c, out);
            } else if rules.same_but_for_address(b, c) {
                tally(|t| t.address += 1);
            } else if let Some(held) = corr.lone_in_text(b, c, rules) {
                created_address(corr, held, Location::Body, "$", b, c, out);
            } else if let Some(held) = corr.quoted_in_text(b, c, rules) {
                created_quote(corr, held, Location::Body, "$", b, c, out);
            } else {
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
    let count = count && tallying();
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
            difference.message.push_str(" This is inside a resource whose identifiers differ and could not be paired, so it may be a difference between two different resources.");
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
        // Two answers that agree where each environment was to answer with its own identifier:
        // one of them is answering with the other's.
        if b == c && pairable(b, c) {
            if let Some(found) = self.corr.contradicted_at(path, b, c) {
                self.contradicted(found, path, b, c);
                return;
            }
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
                    if x == y && !self.probe && self.rules.points_at_baseline(x) {
                        tally(|t| t.points_at_baseline.push(render(path)));
                    } else if x != y && !self.probe {
                        tally(|t| t.created += 1);
                    }
                } else if let Some(found) = self.corr.contradicted_at(path, b, c) {
                    // A place the run ties to one created resource, where one environment
                    // answers with that resource's identifier and the other does not:
                    // before anything else the two values might be.
                    self.contradicted(found, path, b, c);
                } else if let Some(held) = self.corr.created_at(path, b, c).or_else(|| {
                    // The scenario's own text coming back is the scenario's text.
                    (!self.corr.stated_at(path, b, c))
                        .then(|| self.corr.created_in_text(x, y, self.rules))
                        .flatten()
                }) {
                    self.held(held, path, b, c);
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
                    match identity_judgement(self.rules, x, y, self.identifier_named(path), !self.probe) {
                        Judgement::Same => {
                            if !self.probe {
                                tally(|t| t.identity += 1);
                            }
                        }
                        // Nothing is established about this very identifier. Only now is
                        // it asked whether the difference is about one this scenario
                        // created; what else is known about the two values comes after.
                        _ if !self.paired(b, c) && self.open(path, b, c) => {}
                        Judgement::Different(why) => {
                            let message = format!("`{}` refers to a different resource: {why}.", render(path));
                            self.push(DifferenceKind::ValueChanged, path, Some(b), Some(c), message);
                        }
                        Judgement::Unresolved => self.unresolved(path, b, c),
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
                // Two values of different types are never a pair, whatever was captured or
                // created: an identifier that changes type has changed.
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
            // Counted like a pair of strings, so that a scenario settled by it is reported as
            // verified correspondence and not as observed equality.
            if !self.probe {
                tally(|t| t.created += 1);
            }
            return;
        }
        if let Some(found) = self.corr.contradicted_at(path, b, c) {
            self.contradicted(found, path, b, c);
            return;
        }
        if let Some(held) = self.corr.created_at(path, b, c) {
            self.held(held, path, b, c);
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
        if let Some(identity) = self.rules.identity.as_ref().filter(|_| self.identifier_named(path)) {
            match identity.judge(b, c, true, tallying() && !self.probe) {
                Judgement::Same => {
                    if !self.probe {
                        tally(|t| t.identity += 1);
                    }
                    return;
                }
                // Nothing is established about this very identifier. Only now is it asked
                // whether the difference is about one this scenario created; what else is
                // known about the two numbers comes after.
                _ if !self.paired(b, c) && self.open(path, b, c) => return,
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
        } else if self.open(path, b, c) {
            return;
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

    /// A created identifier where it is expected: equal once a later request has confirmed
    /// it, and until then neither equal nor a change. One that is in doubt as a whole is
    /// neither, whatever has confirmed it.
    fn held(&mut self, held: Held, path: &[PathElem], b: &Value, c: &Value) {
        if held.confirmed && held.carried.is_none() {
            if !self.probe {
                tally(|t| t.created += 1);
            }
            return;
        }
        let message = match held.carried {
            Some(by_baseline) => format!(
                "`{}` holds an identifier a request of this scenario was answered with, a different one in each environment ({} / {}). {}",
                render(path),
                preview(b),
                preview(c),
                doubt(by_baseline)
            ),
            None => format!(
                "`{}` holds the identifier of a resource this scenario created, and each environment issued its own ({} / {}). {UNCONFIRMED}",
                render(path),
                preview(b),
                preview(c)
            ),
        };
        self.unsettle(path, b, c, Unsettled::Identity, message);
        if !self.probe && tallying() {
            self.corr.note(held, Location::Body, render(path), false);
        }
    }

    /// Whether a pair is established for one of these very identifiers, the baseline's or the
    /// candidate's: stated, declared by a key, or otherwise recorded in the identity map.
    /// (That the same value is in use in both environments is not that.) A pair that names
    /// either of the two settles what they are to each other, whichever side it is read from.
    fn paired(&self, baseline: &Value, candidate: &Value) -> bool {
        self.rules
            .identity
            .as_ref()
            .is_some_and(|identity| identity.counterpart(baseline).is_some() || identity.counterpart_of(candidate).is_some())
    }

    /// Whether a difference that no established pair explains is about an identifier this
    /// scenario created, reporting it as unsettled when it is: what a lone request created,
    /// which nothing can confirm; or the two created identifiers at a member nothing ties to
    /// the created resource.
    fn open(&mut self, path: &[PathElem], b: &Value, c: &Value) -> bool {
        match self.corr.open_at(path, b, c, self.rules) {
            Some(Open::Unconfirmed(held)) => self.held(held, path, b, c),
            Some(Open::Reference(held)) => {
                let message = format!(
                    "`{}` holds exactly the two identifiers a request of this scenario created, one in each environment ({} / {}), and nothing ties this member to the created resource: it is a reference to that resource in both environments, or two unrelated values that happen to match, and nothing in this run says which.",
                    render(path),
                    preview(b),
                    preview(c)
                );
                self.unsettle(path, b, c, Unsettled::Identity, message);
                if !self.probe && tallying() {
                    self.corr.note(held, Location::Body, render(path), true);
                }
            }
            Some(Open::Quoted(held)) => {
                let message = format!("`{}` {QUOTED} ({} / {}).", render(path), preview(b), preview(c));
                self.unsettle(path, b, c, Unsettled::Identity, message);
                if !self.probe && tallying() {
                    self.corr.note(held, Location::Body, render(path), true);
                }
            }
            None => return false,
        }
        true
    }

    /// One environment answered with the identifier of the resource this scenario created
    /// there (the one it was asked for, or the one it was sent), and the other with another.
    fn contradicted(&mut self, found: Contradiction, path: &[PathElem], b: &Value, c: &Value) {
        let (who, got, other) = if found.by_candidate {
            ("candidate", c, "baseline")
        } else {
            ("baseline", b, "candidate")
        };
        let message = if found.asked {
            format!(
                "`{}`: the {who} was asked for the resource this scenario created there and answered with another identifier ({}); the {other} answered with the one it was asked for.",
                render(path),
                preview(got)
            )
        } else {
            format!(
                "`{}` refers to the resource this scenario created: the {other} answers with the identifier it issued for that resource, and the {who} answers with another ({}).",
                render(path),
                preview(got)
            )
        };
        self.push(DifferenceKind::ValueChanged, path, Some(b), Some(c), message);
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
    /// separately by each environment (`Same`); or nothing (`Unresolved`).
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
                // The resource this scenario created is one resource, made by the same request
                // in each environment, whether or not its identifier is confirmed yet: what
                // differs inside it is compared as it is, and is not left as unsettled as the
                // identifier may be.
                path.push(PathElem::Key(field.to_string()));
                let created = self.corr.created_at(path, x, y).is_some() || self.corr.contradicted_at(path, x, y).is_some();
                // So is what a lone request created, unless a pair is established for the
                // identifier.
                let judgement = (!created).then(|| identity.judge(x, y, true, false));
                let lone = !created
                    && judgement != Some(Judgement::Same)
                    && !self.paired(x, y)
                    && matches!(self.corr.open_at(path, x, y, self.rules), Some(Open::Unconfirmed(_)));
                path.pop();
                if lone {
                    return None;
                }
                judgement.filter(|j| matches!(j, Judgement::Same | Judgement::Unresolved))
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
            self.array_unordered(path, b, c);
            if !ordered.is_empty() && self.out.len() == before && !self.probe {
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

    /// The place of a member of a request's body.
    fn at(member: &str) -> Vec<PathElem> {
        vec![PathElem::Key(member.to_string())]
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

    /// F01: a pair is two values of one type, a string or a number. Captured as 17 against
    /// "17", or as true against false, nothing is paired and the difference is reported.
    #[test]
    fn a_captured_pair_is_two_strings_or_two_numbers() {
        let r = rules(Comparison::default());
        let mut corr = Correlation::default();
        corr.add("seq", &json!(17), &json!("17"));
        corr.add("enabled", &json!(true), &json!(false));
        corr.add("gone", &json!("x"), &json!(null));
        assert!(corr.is_empty());
        let d = compare_json(
            &json!({"seq": 17, "enabled": true, "gone": "x"}),
            &json!({"seq": "17", "enabled": false, "gone": null}),
            &r,
            &corr,
        );
        assert_eq!(
            kinds(&d),
            vec![
                (DifferenceKind::TypeChanged, "$.seq"),
                (DifferenceKind::ValueChanged, "$.enabled"),
                (DifferenceKind::ValueChanged, "$.gone"),
            ]
        );
        // A pair of another type does not excuse a change of type either.
        corr.add("seq", &json!(17), &json!(23));
        let d = compare_json(&json!({"seq": 17}), &json!({"seq": "23"}), &r, &corr);
        assert_eq!(kinds(&d), vec![(DifferenceKind::TypeChanged, "$.seq")]);
        // Capturing the name again replaces what it was paired with.
        corr.add("seq", &json!(5), &json!(5));
        assert!(corr.is_empty());
    }

    /// F01, F33: a captured pair of numbers is counted like a captured pair of strings.
    #[test]
    fn a_captured_pair_of_numbers_is_counted() {
        let r = rules(Comparison::default());
        let mut corr = Correlation::default();
        corr.add("seq", &json!(17), &json!(23));
        let observed = |body: Value| Observed {
            status: 200,
            headers: Vec::new(),
            body: ObservedBody::Json(body),
        };
        let (d, counts) = compare_tallied(&observed(json!({"seq": 17})), &observed(json!({"seq": 23})), &r, &corr);
        assert!(d.is_empty());
        assert_eq!(counts.created, 1);
        assert_eq!(counts.verified(), 1);
    }

    /// F01: the identifier a request created is honoured where that resource's identifier is
    /// expected, nowhere else, and only once a later request has confirmed it.
    #[test]
    fn a_created_identifier_is_scoped_and_waits_for_confirmation() {
        let r = rules(Comparison::default());
        let key = |name: &str| vec![PathElem::Key(name.to_string())];
        let mut corr = Correlation::default();
        corr.begin_step(0, Uses::default());
        // Not a pair: another type, a boolean, equal values.
        assert!(!corr.created("order_id", &json!(17), &json!("17"), key("id"), Some("order"), None));
        assert!(!corr.created("order_id", &json!(true), &json!(false), key("id"), Some("order"), None));
        assert!(!corr.created("order_id", &json!(17), &json!(17), key("id"), Some("order"), None));
        assert!(!corr.awaits_confirmation());
        let address = Some(("/orders/17".to_string(), "/orders/23".to_string()));
        assert!(corr.created("order_id", &json!(17), &json!(23), key("id"), Some("order"), address));

        // The creating answer, before anything confirms the identifier: neither equal nor a
        // change at the identifier. Exactly the two identifiers under another member (an
        // order's number, or a quantity that happens to be the row's) are a reference or a
        // coincidence, never the same thing; and any other number there is a change.
        let d = compare_json(
            &json!({"id": 17, "quantity": 17, "lines": 17}),
            &json!({"id": 23, "quantity": 23, "lines": 24}),
            &r,
            &corr,
        );
        assert_eq!(
            kinds(&d),
            vec![
                (DifferenceKind::ValueChanged, "$.id"),
                (DifferenceKind::ValueChanged, "$.quantity"),
                (DifferenceKind::ValueChanged, "$.lines")
            ]
        );
        assert_eq!(d[0].unsettled, Some(Unsettled::Identity));
        assert!(d[0].message.contains("created"), "{}", d[0].message);
        assert_eq!(d[1].unsettled, Some(Unsettled::Identity));
        assert!(d[1].message.contains("nothing ties"), "{}", d[1].message);
        assert_eq!(d[2].unsettled, None);
        assert!(corr.awaits_confirmation());

        // A later request addressed to the order, answered by both: confirmed.
        let order = || vec!["order_id".to_string()];
        corr.begin_step(
            1,
            Uses {
                target: Some("order_id".to_string()),
                sent: Vec::new(),
                stated: Vec::new(),
                all: order(),
            },
        );
        corr.confirm();
        assert!(!corr.awaits_confirmation());
        fn same_under(corr: &Correlation, b: Value, c: Value) -> bool {
            compare_json(&b, &c, &Comparison::default().compile().unwrap(), corr).is_empty()
        }
        let same = |b: Value, c: Value| same_under(&corr, b, c);
        assert!(same(json!({"id": 17}), json!({"id": 23})));
        // The same member of something inside the answer is not the answer's own identifier:
        // nothing says whose it is, so it is neither equal nor a change.
        let d = compare_json(&json!({"data": {"id": 17}}), &json!({"data": {"id": 23}}), &r, &corr);
        assert_eq!(kinds(&d), vec![(DifferenceKind::ValueChanged, "$.data.id")]);
        assert_eq!(d[0].unsettled, Some(Unsettled::Identity));
        assert!(same(
            json!({"links": {"self": "/orders/17"}}),
            json!({"links": {"self": "/orders/23"}})
        ));
        assert!(same(
            json!({"items": "/api/orders/17/items?page=2"}),
            json!({"items": "/api/orders/23/items?page=2"})
        ));
        // The identifier of another order is not the address of this one.
        assert!(!same(json!({"next": "/orders/171"}), json!({"next": "/orders/231"})));
        // The same two numbers, or the same two digits in a sentence, elsewhere.
        assert!(!same(json!({"quantity": 17}), json!({"quantity": 23})));
        assert!(!same(json!({"note": "order 17 stored"}), json!({"note": "order 23 stored"})));
        // The pair is directional and exact, and never across types.
        assert!(!same(json!({"id": 23}), json!({"id": 17})));
        assert!(!same(json!({"id": 17}), json!({"id": 24})));
        assert!(!same(json!({"id": 17}), json!({"id": "23"})));

        // A later request that is not addressed to the order: its `id` is somebody else's,
        // but a member named for the order (as its identifier, or by the word `order` alone),
        // or one the scenario sent the identifier in, is a reference to it.
        corr.begin_step(
            2,
            Uses {
                sent: vec![(at("parent"), "order_id".to_string())],
                all: order(),
                ..Uses::default()
            },
        );
        let same = |b: Value, c: Value| same_under(&corr, b, c);
        assert!(!same(json!({"id": 17}), json!({"id": 23})));
        assert!(same(json!({"order_id": 17}), json!({"order_id": 23})));
        assert!(same(json!({"lines": [{"orderId": 17}]}), json!({"lines": [{"orderId": 23}]})));
        assert!(same(json!({"order": {"id": 17}}), json!({"order": {"id": 23}})));
        assert!(same(json!({"order": 17}), json!({"order": 23})));
        assert!(same(json!({"parent": 17}), json!({"parent": 23})));
        // A member nothing ties to the order: the two numbers there are a reference or a
        // coincidence.
        let d = compare_json(&json!({"batch_id": 17}), &json!({"batch_id": 23}), &r, &corr);
        assert_eq!(kinds(&d), vec![(DifferenceKind::ValueChanged, "$.batch_id")]);
        assert_eq!(d[0].unsettled, Some(Unsettled::Identity));
        assert!(d[0].message.contains("nothing ties"), "{}", d[0].message);
        assert!(!same(json!({"customer_id": 17}), json!({"customer_id": 23})));
        assert!(!same(json!({"customer": {"id": 17}}), json!({"customer": {"id": 23}})));

        // A resource created from the order carries it further: a request built from the
        // line refers to the order as well. A request built from neither does not.
        assert!(corr.created("line_id", &json!("ln_a"), &json!("ln_b"), key("id"), Some("line"), None));
        let line = vec!["line_id".to_string()];
        corr.begin_step(
            3,
            Uses {
                all: line,
                ..Uses::default()
            },
        );
        let same = |b: Value, c: Value| same_under(&corr, b, c);
        assert!(same(json!({"order_id": 17}), json!({"order_id": 23})));
        corr.begin_step(4, Uses::default());
        let same = |b: Value, c: Value| same_under(&corr, b, c);
        assert!(!same(json!({"order_id": 17}), json!({"order_id": 23})));
        assert!(!same(json!({"parent": 17}), json!({"parent": 23})));
        // The address of the created resource is its address wherever it is quoted.
        assert!(same(json!({"see": "/orders/17"}), json!({"see": "/orders/23"})));
        corr.begin_step(
            5,
            Uses {
                all: order(),
                ..Uses::default()
            },
        );

        // Counted, as verified correspondence.
        let observed = |body: Value| Observed {
            status: 200,
            headers: vec![("location".to_string(), body["at"].as_str().unwrap_or_default().to_string())],
            body: ObservedBody::Json(body),
        };
        let with_header = rules(Comparison {
            headers: vec!["Location".into()],
            ..Default::default()
        });
        let (d, counts) = compare_tallied(
            &observed(json!({"order_id": 17, "at": "/orders/17"})),
            &observed(json!({"order_id": 23, "at": "/orders/23"})),
            &with_header,
            &corr,
        );
        assert!(d.is_empty(), "{d:?}");
        assert_eq!(
            counts.created, 3,
            "the member, the address in the body and the address in the header"
        );
    }

    /// F01: each environment is held to the identifier it issued. A request addressed to the
    /// created resource that one environment answers under the identifier it was asked for,
    /// and the other under a different one, is a change, also where both issued the same one.
    #[test]
    fn an_environment_that_answers_under_another_identifier_contradicts_itself() {
        let r = rules(Comparison::default());
        for (b, c) in [(json!(17), json!(23)), (json!(17), json!(17)), (json!("ord_a"), json!("ord_b"))] {
            let mut corr = Correlation::default();
            corr.begin_step(0, Uses::default());
            corr.created("order_id", &b, &c, vec![PathElem::Key("id".into())], Some("order"), None);
            let order = vec!["order_id".to_string()];
            corr.begin_step(
                1,
                Uses {
                    target: Some("order_id".to_string()),
                    all: order.clone(),
                    ..Uses::default()
                },
            );
            corr.confirm();
            let other = if b.is_string() { json!("ord_z") } else { json!(1) };
            // The candidate answers under another identifier; then the baseline does.
            for (left, right, who) in [
                (b.clone(), other.clone(), "the candidate was asked"),
                (other.clone(), c.clone(), "the baseline was asked"),
            ] {
                let d = compare_json(&json!({"id": left, "name": "a"}), &json!({"id": right, "name": "a"}), &r, &corr);
                assert_eq!(kinds(&d), vec![(DifferenceKind::ValueChanged, "$.id")], "{b} {c}");
                assert_eq!(d[0].unsettled, None);
                assert!(d[0].message.contains(who), "{}", d[0].message);
            }
            // Only where the request is addressed to the resource itself, and only at the
            // member that holds its identifier.
            let d = compare_json(
                &json!({"owner": {"id": b.clone()}}),
                &json!({"owner": {"id": other.clone()}}),
                &r,
                &corr,
            );
            assert!(!d[0].message.contains("was asked"), "{}", d[0].message);
            corr.begin_step(
                2,
                Uses {
                    all: order,
                    ..Uses::default()
                },
            );
            let d = compare_json(&json!({"id": b.clone()}), &json!({"id": other}), &r, &corr);
            assert!(!d[0].message.contains("was asked"), "{}", d[0].message);
        }
    }

    /// F01: two answers that hold the same value where each environment was to answer with
    /// its own identifier do not agree. The scenario created 17 in the baseline and 23 in the
    /// candidate: a candidate that answers 17 for the resource it was asked for, or under the
    /// member it was sent 23 in, is answering with another identifier than its own. Those are
    /// the places the run itself says hold the identifier. Where only a member's name says so
    /// (`order_id`, `order.id`, `order`), two equal answers are equal: 17 in both is one
    /// number that happens to be a row the baseline issued, and no contradiction.
    #[test]
    fn equal_answers_where_each_environment_has_its_own_identifier_are_a_change() {
        let r = rules(Comparison::default());
        let mut corr = Correlation::default();
        corr.begin_step(0, Uses::default());
        corr.created(
            "order_id",
            &json!(17),
            &json!(23),
            vec![PathElem::Key("id".into())],
            Some("order"),
            None,
        );
        corr.begin_step(
            1,
            Uses {
                target: Some("order_id".to_string()),
                sent: vec![(at("parent"), "order_id".to_string())],
                all: vec!["order_id".to_string()],
                ..Uses::default()
            },
        );
        corr.confirm();
        for (answer, who) in [(17, "the candidate was asked"), (23, "the baseline was asked")] {
            let d = compare_json(&json!({"id": answer, "name": "a"}), &json!({"id": answer, "name": "a"}), &r, &corr);
            assert_eq!(kinds(&d), vec![(DifferenceKind::ValueChanged, "$.id")], "{answer}");
            assert_eq!(d[0].unsettled, None);
            assert!(d[0].message.contains(who), "{}", d[0].message);
        }
        // Under the member the scenario sent it in, equal or not.
        for (b, c) in [(17, 17), (23, 23), (17, 5), (5, 23)] {
            let d = compare_json(&json!({"parent": b}), &json!({"parent": c}), &r, &corr);
            assert_eq!(kinds(&d), vec![(DifferenceKind::ValueChanged, "$.parent")], "{b} {c}");
            assert_eq!(d[0].unsettled, None);
            assert!(
                d[0].message.contains("refers to the resource this scenario created"),
                "{}",
                d[0].message
            );
        }
        // A name alone does not make two equal answers a change, whichever environment's
        // identifier the value happens to be.
        for (member, answer) in [("order_id", 17), ("orderId", 23), ("order", 17), ("order", 23)] {
            let d = compare_json(&json!({member: answer}), &json!({member: answer}), &r, &corr);
            assert!(d.is_empty(), "{member} {answer}: {d:?}");
        }
        for answer in [17, 23] {
            let d = compare_json(&json!({"order": {"id": answer}}), &json!({"order": {"id": answer}}), &r, &corr);
            assert!(d.is_empty(), "{answer}: {d:?}");
        }
        // Two different values there are a difference as anywhere, and the pair itself is
        // still the same order.
        let d = compare_json(&json!({"order_id": 17}), &json!({"order_id": 5}), &r, &corr);
        assert_eq!(kinds(&d), vec![(DifferenceKind::ValueChanged, "$.order_id")]);
        assert_eq!(d[0].unsettled, None);
        assert!(compare_json(&json!({"order_id": 17}), &json!({"order_id": 23}), &r, &corr).is_empty());
        // The scenario's own value coming back under the member it also sent the identifier
        // in is the scenario's value: `parent: 17` was sent by a later request, as it is.
        let mut again = Correlation::default();
        again.begin_step(0, Uses::default());
        again.created(
            "order_id",
            &json!(17),
            &json!(23),
            vec![PathElem::Key("id".into())],
            Some("order"),
            None,
        );
        again.begin_step(
            1,
            Uses {
                sent: vec![(at("parent"), "order_id".to_string())],
                all: vec!["order_id".to_string()],
                ..Uses::default()
            },
        );
        again.begin_step(
            2,
            Uses {
                stated: vec![(at("parent"), json!(17))],
                all: vec!["order_id".to_string()],
                ..Uses::default()
            },
        );
        assert!(compare_json(&json!({"parent": 17}), &json!({"parent": 17}), &r, &again).is_empty());
        let d = compare_json(&json!({"parent": 17}), &json!({"parent": 23}), &r, &again);
        assert_eq!(kinds(&d), vec![(DifferenceKind::ValueChanged, "$.parent")]);
        assert_eq!(d[0].unsettled, None, "sent as 17 and stored as 23: {}", d[0].message);
        // Both answer with some third identifier: the same in both, and no difference.
        assert!(compare_json(&json!({"id": 5, "parent": 5}), &json!({"id": 5, "parent": 5}), &r, &corr).is_empty());
        // Nowhere else: the same number under another member is the same number.
        assert!(compare_json(
            &json!({"size": 17, "maker": {"id": 17}}),
            &json!({"size": 17, "maker": {"id": 17}}),
            &r,
            &corr
        )
        .is_empty());
        // And where both environments issued the same identifier, equal answers are equal.
        let mut corr = Correlation::default();
        corr.begin_step(0, Uses::default());
        corr.created(
            "order_id",
            &json!(17),
            &json!(17),
            vec![PathElem::Key("id".into())],
            Some("order"),
            None,
        );
        corr.begin_step(
            1,
            Uses {
                target: Some("order_id".to_string()),
                all: vec!["order_id".to_string()],
                ..Uses::default()
            },
        );
        assert!(compare_json(&json!({"id": 17}), &json!({"id": 17}), &r, &corr).is_empty());
    }

    /// F01: every place an unconfirmed created identifier was reported is remembered, so that
    /// the runner can settle it once the scenario has run.
    #[test]
    fn unconfirmed_created_identifiers_are_remembered_where_they_were_met() {
        let r = rules(Comparison::default());
        let mut corr = Correlation::default();
        corr.begin_step(3, Uses::default());
        corr.created(
            "thing_id",
            &json!("a-1"),
            &json!("b-9"),
            vec![PathElem::Key("id".into())],
            None,
            None,
        );
        let observed = |body: Value| Observed {
            status: 201,
            headers: Vec::new(),
            body: ObservedBody::Json(body),
        };
        let (d, counts) = compare_tallied(&observed(json!({"id": "a-1"})), &observed(json!({"id": "b-9"})), &r, &corr);
        assert_eq!(kinds(&d), vec![(DifferenceKind::ValueChanged, "$.id")]);
        assert!(d[0].unresolved_identity);
        assert_eq!(counts.created, 0);
        let met = corr.met();
        assert_eq!(met.len(), 1);
        assert_eq!((met[0].step, met[0].path.as_str(), met[0].confirmed), (3, "$.id", false));
        // A comparison that is not reported (a probe, a replay) leaves no trace.
        compare_json(&json!({"id": "a-1"}), &json!({"id": "b-9"}), &r, &corr);
        assert_eq!(corr.met().len(), 1);
        let thing = vec!["thing_id".to_string()];
        corr.begin_step(
            4,
            Uses {
                all: thing,
                ..Uses::default()
            },
        );
        corr.confirm();
        assert!(corr.met()[0].confirmed);
        assert_eq!(corr.met()[0].step, 3, "where it was met, not where it was confirmed");
    }

    /// F01: the created resource's own identifier is the answer's own. The same two numbers
    /// under the identifier member of something inside the answer are another resource's
    /// identifier, for all the comparison knows: not settled by the pair, and not called a
    /// change either, since nothing says whether they refer to what was created.
    #[test]
    fn a_created_identifier_is_not_the_identifier_of_something_inside_the_answer() {
        let r = rules(Comparison::default());
        let mut corr = Correlation::default();
        corr.begin_step(0, Uses::default());
        assert!(corr.created(
            "thing_id",
            &json!(3),
            &json!(4),
            vec![PathElem::Key("id".into())],
            Some("thing"),
            None
        ));
        let thing = vec!["thing_id".to_string()];
        corr.begin_step(
            1,
            Uses {
                target: Some("thing_id".to_string()),
                all: thing,
                ..Uses::default()
            },
        );
        corr.confirm();
        let same = |b: Value, c: Value| compare_json(&b, &c, &r, &corr).is_empty();
        assert!(same(json!({"id": 3, "name": "a"}), json!({"id": 4, "name": "a"})));
        // Inside a member named for the kind of resource, it is that resource's.
        assert!(same(json!({"thing": {"id": 3}}), json!({"thing": {"id": 4}})));
        for (b, c, path) in [
            (
                json!({"id": 3, "maker": {"id": 3}}),
                json!({"id": 4, "maker": {"id": 4}}),
                "$.maker.id",
            ),
            (
                json!({"id": 3, "parts": [{"id": 3}, {"id": 9}]}),
                json!({"id": 4, "parts": [{"id": 4}, {"id": 9}]}),
                "$.parts[0].id",
            ),
            (
                json!({"name": "a", "maker": {"id": 3}}),
                json!({"name": "a", "maker": {"id": 4}}),
                "$.maker.id",
            ),
            (
                json!({"data": {"id": 3}, "meta": {"page": 1}}),
                json!({"data": {"id": 4}, "meta": {"page": 1}}),
                "$.data.id",
            ),
            // A list is not the resource that was asked for.
            (json!({"items": [{"id": 3}]}), json!({"items": [{"id": 4}]}), "$.items[0].id"),
            // A member named as the identifier of some other kind of resource.
            (
                json!({"id": 3, "category_id": 3}),
                json!({"id": 4, "category_id": 4}),
                "$.category_id",
            ),
        ] {
            let d = compare_json(&b, &c, &r, &corr);
            assert_eq!(kinds(&d), vec![(DifferenceKind::ValueChanged, path)], "{b}");
            assert_eq!(d[0].unsettled, Some(Unsettled::Identity), "{b}");
            assert!(d[0].message.contains("nothing ties"), "{}", d[0].message);
        }
        // The request carried the identifier, and each environment answers with exactly the
        // one it was sent under a member of some other name: what it was sent, or a number
        // that happens to match.
        let d = compare_json(&json!({"id": 3, "made_by": 3}), &json!({"id": 4, "made_by": 4}), &r, &corr);
        assert_eq!(kinds(&d), vec![(DifferenceKind::ValueChanged, "$.made_by")]);
        assert_eq!(d[0].unsettled, Some(Unsettled::Identity));
        // Other numbers at the same places are changes like any other.
        let d = compare_json(
            &json!({"id": 3, "maker": {"id": 3}}),
            &json!({"id": 4, "maker": {"id": 5}}),
            &r,
            &corr,
        );
        assert_eq!(kinds(&d), vec![(DifferenceKind::ValueChanged, "$.maker.id")]);
        assert_eq!(d[0].unsettled, None);
    }

    /// F01: where one environment answers with the value the scenario itself sent under a
    /// member, that is the scenario's value coming back, not a reference: a size of 3 that
    /// was asked for and is stored as 4 is a change, whether or not the scenario created rows
    /// 3 and 4. A member the scenario sent some other value in (`rack_id: 1`) is not that,
    /// and neither is one the scenario sent nothing in (`rank`): exactly the two rows'
    /// numbers there are a reference or a coincidence, in the creating answer as in the
    /// answer that reads the row back.
    #[test]
    fn a_number_the_scenario_sent_is_not_a_reference() {
        let r = rules(Comparison::default());
        let mut corr = Correlation::default();
        corr.begin_step(
            0,
            Uses {
                stated: vec![(at("size"), json!(3)), (at("shelf_id"), json!(3)), (at("rack_id"), json!(1))],
                ..Uses::default()
            },
        );
        corr.created(
            "thing_id",
            &json!(3),
            &json!(4),
            vec![PathElem::Key("id".into())],
            Some("thing"),
            None,
        );
        let plain = |d: &[Difference]| d.iter().map(|d| (d.path.clone(), d.unsettled)).collect::<Vec<_>>();
        let d = compare_json(
            &json!({"id": 3, "size": 3, "rank": 3, "group_id": 3, "shelf_id": 3, "rack_id": 3}),
            &json!({"id": 4, "size": 4, "rank": 4, "group_id": 4, "shelf_id": 4, "rack_id": 4}),
            &r,
            &corr,
        );
        assert_eq!(
            plain(&d),
            vec![
                ("$.id".to_string(), Some(Unsettled::Identity)),
                ("$.size".to_string(), None),
                ("$.rank".to_string(), Some(Unsettled::Identity)),
                ("$.group_id".to_string(), Some(Unsettled::Identity)),
                ("$.shelf_id".to_string(), None),
                ("$.rack_id".to_string(), Some(Unsettled::Identity)),
            ]
        );
        corr.begin_step(
            1,
            Uses {
                target: Some("thing_id".to_string()),
                all: vec!["thing_id".to_string()],
                ..Uses::default()
            },
        );
        corr.confirm();
        let d = compare_json(
            &json!({"id": 3, "size": 3, "rank": 3}),
            &json!({"id": 4, "size": 4, "rank": 4}),
            &r,
            &corr,
        );
        assert_eq!(
            plain(&d),
            vec![("$.size".to_string(), None), ("$.rank".to_string(), Some(Unsettled::Identity))]
        );
    }

    /// F01: a member named as the identifier of a kind of two words, however the two are
    /// joined; and, in an answer about something else, the two words alone, however joined.
    #[test]
    fn a_kind_of_two_words_is_one_name_however_it_is_joined() {
        let r = rules(Comparison::default());
        let mut corr = Correlation::default();
        corr.begin_step(0, Uses::default());
        corr.created(
            "todo_list_id",
            &json!(17),
            &json!(23),
            vec![PathElem::Key("id".into())],
            Some("todo_list"),
            None,
        );
        corr.begin_step(
            1,
            Uses {
                all: vec!["todo_list_id".to_string()],
                ..Uses::default()
            },
        );
        corr.confirm();
        for member in ["todoListId", "todo_list_id", "TodoListID"] {
            assert!(
                compare_json(&json!({member: 17}), &json!({member: 23}), &r, &corr).is_empty(),
                "{member}"
            );
        }
        for member in ["todoList", "todo-list", "todo_list"] {
            assert!(
                compare_json(&json!({member: 17}), &json!({member: 23}), &r, &corr).is_empty(),
                "{member}"
            );
        }
        // In the list's own answer the two words alone are a property of the list.
        corr.begin_step(
            2,
            Uses {
                target: Some("todo_list_id".to_string()),
                all: vec!["todo_list_id".to_string()],
                ..Uses::default()
            },
        );
        for member in ["todoList", "todo-list", "todo_list"] {
            let d = compare_json(&json!({member: 17}), &json!({member: 23}), &r, &corr);
            assert_eq!(d.len(), 1, "{member}");
            assert_eq!(d[0].unsettled, Some(Unsettled::Identity), "{member}");
        }
        corr.begin_step(
            3,
            Uses {
                all: vec!["todo_list_id".to_string()],
                ..Uses::default()
            },
        );
        assert!(compare_json(&json!({"todoList": {"id": 17}}), &json!({"todoList": {"id": 23}}), &r, &corr).is_empty());
        assert!(!compare_json(&json!({"listId": 17}), &json!({"listId": 23}), &r, &corr).is_empty());
    }

    /// F01: an identifier that is a text is the created resource under any member of an
    /// answer to a request built from it, and under none of an answer to a request that was
    /// not. A different identifier there is a change. That holds for a text of any length:
    /// what one draw of a generator is, every draw is.
    #[test]
    fn an_identifier_that_names_one_thing_is_the_created_resource_under_any_member() {
        let r = rules(Comparison::default());
        let (b, c) = ("0b5e11e0-0000-4000-8000-000000000001", "0ca4d1d0-0000-4000-8000-000000000002");
        let other = "0ca4d1d0-0000-4000-8000-00000000beef";
        let mut corr = Correlation::default();
        corr.begin_step(0, Uses::default());
        assert!(corr.created(
            "user_id",
            &json!(b),
            &json!(c),
            vec![PathElem::Key("id".into())],
            Some("user"),
            None
        ));
        // In the creating answer, before anything confirms it: unsettled wherever it stands.
        let d = compare_json(&json!({"id": b, "owner": b}), &json!({"id": c, "owner": c}), &r, &corr);
        assert_eq!(
            kinds(&d),
            vec![(DifferenceKind::ValueChanged, "$.id"), (DifferenceKind::ValueChanged, "$.owner")]
        );
        assert!(d
            .iter()
            .all(|d| d.unsettled == Some(Unsettled::Identity) && d.message.contains("created")));
        corr.begin_step(
            1,
            Uses {
                sent: vec![(at("user_id"), "user_id".to_string())],
                all: vec!["user_id".to_string()],
                ..Uses::default()
            },
        );
        corr.confirm();
        let observed = |body: Value| Observed {
            status: 201,
            headers: Vec::new(),
            body: ObservedBody::Json(body),
        };
        let (d, counts) = compare_tallied(
            &observed(json!({"written_by": b, "post": {"author": {"id": b}}, "seen_by": [b]})),
            &observed(json!({"written_by": c, "post": {"author": {"id": c}}, "seen_by": [c]})),
            &r,
            &corr,
        );
        assert!(d.is_empty(), "{d:?}");
        assert_eq!(counts.created, 3);
        // Another identifier at the same member, on either side, is a change.
        for (left, right) in [(b, other), (other, c), (c, b)] {
            let d = compare_json(&json!({"written_by": left}), &json!({"written_by": right}), &r, &corr);
            assert_eq!(kinds(&d), vec![(DifferenceKind::ValueChanged, "$.written_by")]);
            assert_eq!(d[0].unsettled, None);
        }
        // A shorter text is judged as a longer one is: the created resource, and another
        // identifier at the same member a change.
        let mut corr = Correlation::default();
        corr.begin_step(
            0,
            Uses {
                stated: vec![(at("rank"), json!("u-17"))],
                ..Uses::default()
            },
        );
        corr.created(
            "user_id",
            &json!("u-17"),
            &json!("u-23"),
            vec![PathElem::Key("id".into())],
            Some("user"),
            None,
        );
        corr.begin_step(
            1,
            Uses {
                all: vec!["user_id".to_string()],
                ..Uses::default()
            },
        );
        corr.confirm();
        let (d, counts) = compare_tallied(
            &observed(json!({"written_by": "u-17"})),
            &observed(json!({"written_by": "u-23"})),
            &r,
            &corr,
        );
        assert!(d.is_empty(), "{d:?}");
        assert_eq!(counts.created, 1);
        for (left, right) in [("u-17", "u-24"), ("u-18", "u-23"), ("u-23", "u-17")] {
            let d = compare_json(&json!({"written_by": left}), &json!({"written_by": right}), &r, &corr);
            assert_eq!(kinds(&d), vec![(DifferenceKind::ValueChanged, "$.written_by")]);
            assert_eq!(d[0].unsettled, None, "{left} / {right}");
        }
        // A text the scenario itself sent at that place is the scenario's, coming back
        // changed, whatever it happens to be.
        let d = compare_json(&json!({"rank": "u-17"}), &json!({"rank": "u-23"}), &r, &corr);
        assert_eq!(d[0].unsettled, None);
        // A request that was not built from it says nothing about it.
        corr.begin_step(2, Uses::default());
        let d = compare_json(&json!({"written_by": "u-17"}), &json!({"written_by": "u-23"}), &r, &corr);
        assert_eq!(d[0].unsettled, None);
    }

    /// F01: a member that is only the noun of the kind (`level` in what `/levels` holds) is a
    /// property of the resource, not its identifier. Levels were created as rows 3 and 4. A
    /// `level` of 3 in both answers is the same number, whichever row it happens to be; a
    /// `level` of 3 against 4 is not the created pair, and where the scenario itself sent 3 it
    /// is a change.
    #[test]
    fn a_member_that_is_only_the_kinds_noun_is_not_its_identifier() {
        let r = rules(Comparison::default());
        let created = |stated: Vec<(Vec<PathElem>, Value)>| {
            let mut corr = Correlation::default();
            corr.begin_step(0, Uses { stated, ..Uses::default() });
            assert!(corr.created(
                "created_level_id",
                &json!(3),
                &json!(4),
                vec![PathElem::Key("id".into())],
                Some("level"),
                None
            ));
            corr
        };
        let read_back = |corr: &mut Correlation| {
            corr.begin_step(
                1,
                Uses {
                    target: Some("created_level_id".to_string()),
                    all: vec!["created_level_id".to_string()],
                    ..Uses::default()
                },
            );
            corr.confirm();
        };
        let plain = |d: &[Difference]| d.iter().map(|d| (d.path.clone(), d.unsettled)).collect::<Vec<_>>();
        for stated in [Vec::new(), vec![(at("level"), json!(3))]] {
            let sent = !stated.is_empty();
            let mut corr = created(stated);
            // The creating answer: the same level in both is no difference, whichever row's
            // number it is; a different one is a change.
            for level in [3, 4, 7] {
                let d = compare_json(&json!({"id": 3, "level": level}), &json!({"id": 4, "level": level}), &r, &corr);
                assert_eq!(plain(&d), vec![("$.id".to_string(), Some(Unsettled::Identity))], "{level}");
            }
            // Sent as 3 and stored as 4: a change. Not sent: exactly the two rows' numbers
            // under a word, which is a reference or a coincidence, and never the same thing.
            let expected = if sent { None } else { Some(Unsettled::Identity) };
            let d = compare_json(&json!({"id": 3, "level": 3}), &json!({"id": 4, "level": 4}), &r, &corr);
            assert_eq!(
                plain(&d),
                vec![("$.id".to_string(), Some(Unsettled::Identity)), ("$.level".to_string(), expected)],
                "sent {sent}"
            );
            // The read-back, addressed to the level and confirming its identifier.
            read_back(&mut corr);
            for level in [3, 4, 7] {
                let d = compare_json(&json!({"id": 3, "level": level}), &json!({"id": 4, "level": level}), &r, &corr);
                assert!(d.is_empty(), "sent {sent}, level {level}: {d:?}");
            }
            let d = compare_json(&json!({"id": 3, "level": 3}), &json!({"id": 4, "level": 4}), &r, &corr);
            assert_eq!(plain(&d), vec![("$.level".to_string(), expected)], "sent {sent}");
        }
        // The same under a member named as the kind's identifier, where the scenario itself
        // sent the value: what comes back is the scenario's value, and 3 stored as 4 a change.
        let mut corr = created(vec![(at("level_id"), json!(3))]);
        read_back(&mut corr);
        let d = compare_json(&json!({"id": 3, "level_id": 3}), &json!({"id": 4, "level_id": 4}), &r, &corr);
        assert_eq!(plain(&d), vec![("$.level_id".to_string(), None)]);
        assert!(compare_json(&json!({"id": 3, "level_id": 3}), &json!({"id": 4, "level_id": 3}), &r, &corr).is_empty());
    }

    /// F01: a resource created under a key the caller chose has no pair of its own, and is
    /// still created from whatever its request was built from. A flag is created for the user
    /// this scenario created and read back by its key: the flag's `user_id` is that user in
    /// both environments, and another user there is a change.
    #[test]
    fn a_key_the_caller_chose_carries_what_its_request_was_built_from() {
        let r = rules(Comparison::default());
        let mut corr = Correlation::default();
        corr.begin_step(0, Uses::default());
        assert!(corr.created(
            "user_id",
            &json!(17),
            &json!(23),
            vec![PathElem::Key("id".into())],
            Some("user"),
            None
        ));
        corr.begin_step(
            1,
            Uses {
                sent: vec![(at("user_id"), "user_id".to_string())],
                all: vec!["user_id".to_string()],
                ..Uses::default()
            },
        );
        corr.confirm();
        // The flag's key is the caller's: nothing is paired.
        corr.chosen("created_flag_id");
        assert!(!corr.awaits_confirmation());
        corr.begin_step(
            2,
            Uses {
                target: Some("created_flag_id".to_string()),
                all: vec!["created_flag_id".to_string()],
                ..Uses::default()
            },
        );
        let observed = |body: Value| Observed {
            status: 200,
            headers: Vec::new(),
            body: ObservedBody::Json(body),
        };
        let (d, counts) = compare_tallied(
            &observed(json!({"key": "beta", "user_id": 17})),
            &observed(json!({"key": "beta", "user_id": 23})),
            &r,
            &corr,
        );
        assert!(d.is_empty(), "{d:?}");
        assert_eq!(counts.created, 1);
        let d = compare_json(
            &json!({"key": "beta", "user_id": 17}),
            &json!({"key": "beta", "user_id": 5}),
            &r,
            &corr,
        );
        assert_eq!(kinds(&d), vec![(DifferenceKind::ValueChanged, "$.user_id")]);
        assert_eq!(d[0].unsettled, None);
        // A request built from neither says nothing about the user.
        corr.begin_step(3, Uses::default());
        assert!(!compare_json(&json!({"user_id": 17}), &json!({"user_id": 23}), &r, &corr).is_empty());
        // Choosing the key again forgets what the name was built from before.
        corr.chosen("created_flag_id");
        corr.begin_step(
            4,
            Uses {
                all: vec!["created_flag_id".to_string()],
                ..Uses::default()
            },
        );
        assert!(!compare_json(&json!({"user_id": 17}), &json!({"user_id": 23}), &r, &corr).is_empty());
    }

    /// F01: an identifier that is a text is the created resource inside a longer text as
    /// well, in the answers that may hold it, where it stands as a word of its own: each
    /// environment quotes its own, and the two texts are otherwise one. A different text and
    /// a different identifier are compared as text. Inside a longer word, and where one
    /// environment quotes it and the other holds the same characters, the two texts differ
    /// by exactly the identifiers and nothing says that they are the created resource:
    /// neither equal nor a change. So is a number that is quoted. What decides is the JSON
    /// type and how the identifier stands in the text, never what it holds or how long it
    /// is.
    #[test]
    fn an_identifier_that_names_one_thing_is_the_created_resource_inside_a_text() {
        let r = rules(Comparison::default());
        let (b, c) = ("0b5e11e0-0000-4000-8000-000000000001", "0ca4d1d0-0000-4000-8000-000000000002");
        let (pb, pc) = ("0b5e11e0-0000-4000-8000-0000000000aa", "0ca4d1d0-0000-4000-8000-0000000000bb");
        let other = "0ca4d1d0-0000-4000-8000-00000000beef";
        let key = || vec![PathElem::Key("id".into())];
        let mut corr = Correlation::default();
        corr.begin_step(0, Uses::default());
        assert!(corr.created("user_id", &json!(b), &json!(c), key(), Some("user"), None));
        // In the creating answer, before anything confirms the identifier: unsettled.
        let d = compare_json(
            &json!({"avatar": format!("/avatars/{b}.png")}),
            &json!({"avatar": format!("/avatars/{c}.png")}),
            &r,
            &corr,
        );
        assert_eq!(kinds(&d), vec![(DifferenceKind::ValueChanged, "$.avatar")]);
        assert_eq!(d[0].unsettled, Some(Unsettled::Identity));
        assert_eq!(corr.met().len(), 0, "a comparison that is not reported leaves no trace");
        corr.begin_step(
            1,
            Uses {
                all: vec!["user_id".to_string()],
                ..Uses::default()
            },
        );
        corr.confirm();
        assert!(corr.created("post_id", &json!(pb), &json!(pc), key(), Some("post"), None));
        let observed = |body: Value, header: &str| Observed {
            status: 200,
            headers: vec![("x-author".to_string(), header.to_string())],
            body: ObservedBody::Json(body),
        };
        let with_header = rules(Comparison {
            headers: vec!["X-Author".into()],
            ..Default::default()
        });
        let texts = |user: &str, post: &str| {
            json!({
                "avatar": format!("/avatars/{user}.png"),
                "note": format!("written by {user}"),
                "search": format!("/comments?user_id={user}&page=2"),
                "urn": format!("urn:user:{user}"),
                "twice": format!("{user} follows {user}"),
                "both": format!("post {post} of {user}"),
            })
        };
        let (d, counts) = compare_tallied(
            &observed(texts(b, pb), &format!("user:{b}")),
            &observed(texts(c, pc), &format!("user:{c}")),
            &with_header,
            &corr,
        );
        // The post is not confirmed yet: the one text that quotes it waits for that.
        assert_eq!(kinds(&d), vec![(DifferenceKind::ValueChanged, "$.both")], "{d:?}");
        assert_eq!(d[0].unsettled, Some(Unsettled::Identity));
        assert_eq!(counts.created, 6, "five members and the header");
        // Anything else that differs in the text is a change.
        for (left, right) in [
            (format!("written by {b}"), format!("signed by {c}")),
            (format!("written by {b}"), format!("written by {other}")),
            (format!("written by {b}"), format!("written by {b}")),
            (format!("written by {c}"), format!("written by {b}")),
            (format!("{b} follows {b}"), format!("{c} follows {other}")),
            (format!("key {b}a"), format!("key {c}b")),
            (format!("key x{b}"), format!("key y{c}")),
        ] {
            let d = compare_json(&json!({"note": left}), &json!({"note": right}), &r, &corr);
            if left == right {
                assert!(d.is_empty());
                continue;
            }
            assert_eq!(kinds(&d), vec![(DifferenceKind::ValueChanged, "$.note")], "{left} / {right}");
            assert_eq!(d[0].unsettled, None, "{left} / {right}");
        }
        // The two identifiers inside a longer word, and one environment quoting its own
        // where the other holds the same characters: one text but for the identifiers, and
        // nothing says that they are the created user. Never the same thing, never a change.
        for (left, right) in [
            (format!("key {b}a"), format!("key {c}a")),
            (format!("key x{b}"), format!("key x{c}")),
            (format!("{b} follows {b}"), format!("{c} follows {b}")),
        ] {
            let (d, counts) = compare_tallied(
                &observed(json!({"note": left}), ""),
                &observed(json!({"note": right}), ""),
                &r,
                &corr,
            );
            assert_eq!(kinds(&d), vec![(DifferenceKind::ValueChanged, "$.note")], "{left} / {right}");
            assert_eq!(d[0].unsettled, Some(Unsettled::Identity), "{left} / {right}");
            assert!(d[0].message.contains("nothing ties"), "{}", d[0].message);
            assert_eq!(counts.created, 0);
        }
        // A text body.
        let text = |body: String| Observed {
            status: 200,
            headers: Vec::new(),
            body: ObservedBody::Text(body),
        };
        assert!(compare(&text(format!("owner={b}\n")), &text(format!("owner={c}\n")), &r, &corr).is_empty());
        assert_eq!(
            compare(&text(format!("owner={b}\n")), &text(format!("owner={other}\n")), &r, &corr).len(),
            1
        );
        // A request that was not built from the user says nothing about it.
        corr.begin_step(2, Uses::default());
        let d = compare_json(
            &json!({"note": format!("written by {b}")}),
            &json!({"note": format!("written by {c}")}),
            &r,
            &corr,
        );
        assert_eq!(d[0].unsettled, None);

        // A number is neither equal nor a change there, and no confirmation settles it. A
        // text is the created resource, whatever it holds and however long it is.
        for (b, c, expected) in [
            (json!(17), json!(23), Some(Some(Unsettled::Identity))),
            (json!(1_763_298_478_123_450_368_u64), json!(7), Some(Some(Unsettled::Identity))),
            (json!("17"), json!("23"), None),
            (json!("u-17"), json!("u-23"), None),
            (json!("ab-de"), json!("gh-jk"), None),
            (json!("k5"), json!("usr_4f8Kq2ZtB7xLmP"), None),
            (json!("aB3xY9_q"), json!("Zk81mPq0"), None),
            (json!("48213370"), json!("90022417"), None),
            (json!("abcdefab"), json!("fedcbafe"), None),
        ] {
            let mut corr = Correlation::default();
            corr.begin_step(
                0,
                Uses {
                    stated: vec![(at("label"), json!("for u-17"))],
                    ..Uses::default()
                },
            );
            corr.created("user_id", &b, &c, key(), Some("user"), None);
            corr.begin_step(
                1,
                Uses {
                    all: vec!["user_id".to_string()],
                    ..Uses::default()
                },
            );
            corr.confirm();
            let quote = |v: &Value| match v {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            let observed = |body: Value, header: String| Observed {
                status: 200,
                headers: vec![("x-author".to_string(), header)],
                body: ObservedBody::Json(body),
            };
            let (d, counts) = compare_tallied(
                &observed(json!({"note": format!("written by {}", quote(&b))}), format!("user:{}", quote(&b))),
                &observed(json!({"note": format!("written by {}", quote(&c))}), format!("user:{}", quote(&c))),
                &with_header,
                &corr,
            );
            let found: Vec<_> = d.iter().map(|d| (d.path.as_str(), d.unsettled)).collect();
            match expected {
                Some(unsettled) => {
                    assert_eq!(found, vec![("x-author", unsettled), ("$.note", unsettled)], "{b}");
                    assert_eq!(counts.created, 0, "never counted as the same thing");
                }
                None => {
                    assert!(found.is_empty(), "{b}: {found:?}");
                    assert_eq!(counts.created, 2, "{b}: the member and the header");
                }
            }
            if expected == Some(Some(Unsettled::Identity)) {
                assert!(d.iter().all(|d| d.message.contains("nothing ties")), "{d:?}");
                assert!(corr.met().iter().all(|met| met.reference), "no confirmation settles it");
                assert_eq!(corr.met().len(), 2);
            }
            // Anything else that differs in the text is a change.
            let (left, right) = (format!("written by {}", quote(&b)), format!("signed by {}", quote(&c)));
            let d = compare_json(&json!({"note": left}), &json!({"note": right}), &r, &corr);
            assert_eq!(d[0].unsettled, None, "{left} / {right}");
            // A piece of a longer word: neither equal nor a change. A number that is a piece
            // of a longer number is that number's digits, and a change.
            let (left, right) = (format!("written by {}x", quote(&b)), format!("written by {}x", quote(&c)));
            let d = compare_json(&json!({"note": left}), &json!({"note": right}), &r, &corr);
            assert_eq!(d[0].unsettled, Some(Unsettled::Identity), "{left} / {right}");
            let (left, right) = (format!("written by {}0", quote(&b)), format!("written by {}0", quote(&c)));
            let d = compare_json(&json!({"note": left}), &json!({"note": right}), &r, &corr);
            let inside = if b.is_number() { None } else { Some(Unsettled::Identity) };
            assert_eq!(d[0].unsettled, inside, "{left} / {right}");
            // The scenario's own text coming back is the scenario's text.
            let d = compare_json(&json!({"label": "for u-17"}), &json!({"label": "for u-23"}), &r, &corr);
            assert_eq!(d[0].unsettled, None);
            // A text body.
            let d = compare(
                &text(format!("owner={}\n", quote(&b))),
                &text(format!("owner={}\n", quote(&c))),
                &r,
                &corr,
            );
            let wanted: Vec<Option<Unsettled>> = expected.into_iter().collect();
            assert_eq!(d.iter().map(|d| d.unsettled).collect::<Vec<_>>(), wanted, "{b}");
            // A request that was not built from the user says nothing about it.
            corr.begin_step(2, Uses::default());
            let d = compare_json(
                &json!({"note": format!("written by {}", quote(&b))}),
                &json!({"note": format!("written by {}", quote(&c))}),
                &r,
                &corr,
            );
            assert_eq!(d[0].unsettled, None);
        }

        // Where one environment's identifier is the other's for something else, each is
        // replaced by its own counterpart: a user and a comment from one sequence, the
        // environments one apart.
        let mut corr = Correlation::default();
        corr.begin_step(0, Uses::default());
        corr.created("user_id", &json!("usr_11"), &json!("usr_12"), key(), Some("user"), None);
        corr.begin_step(
            1,
            Uses {
                all: vec!["user_id".to_string()],
                ..Uses::default()
            },
        );
        corr.confirm();
        corr.created("comment_id", &json!("usr_12"), &json!("usr_13"), key(), Some("comment"), None);
        corr.begin_step(
            2,
            Uses {
                target: Some("comment_id".to_string()),
                all: vec!["comment_id".to_string()],
                ..Uses::default()
            },
        );
        corr.confirm();
        for (left, right) in [
            ("written by usr_11", "written by usr_12"),
            ("comment usr_12 by usr_11", "comment usr_13 by usr_12"),
            ("usr_11, usr_12 and usr_11", "usr_12, usr_13 and usr_12"),
        ] {
            let d = compare_json(&json!({"note": left}), &json!({"note": right}), &r, &corr);
            assert!(d.is_empty(), "{left} / {right}: {d:?}");
        }
        let d = compare_json(
            &json!({"note": "comment usr_12 by usr_11"}),
            &json!({"note": "comment usr_13 by usr_13"}),
            &r,
            &corr,
        );
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].unsettled, None);
    }

    /// F01: what a created identifier holds decides nothing. Identifiers as one generator
    /// issues them are judged alike whether a draw holds digits only, letters only, or both:
    /// under a member nothing ties to the kind, and inside a text. What decides is the JSON
    /// type.
    #[test]
    fn what_an_identifier_holds_decides_nothing() {
        let r = rules(Comparison::default());
        let judged = |b: &Value, c: &Value| {
            let mut corr = Correlation::default();
            corr.begin_step(0, Uses::default());
            corr.created("user_id", b, c, at("id"), Some("user"), None);
            corr.begin_step(
                1,
                Uses {
                    all: vec!["user_id".to_string()],
                    ..Uses::default()
                },
            );
            corr.confirm();
            let text = |v: &Value| v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string());
            let answer = |v: &Value| {
                json!({
                    "holder": v,
                    "avatar": format!("/avatars/{}.png", text(v)),
                    "note": format!("written by {}", text(v)),
                })
            };
            compare_json(&answer(b), &answer(c), &r, &corr)
                .iter()
                .map(|d| (d.path.clone(), d.unsettled))
                .collect::<Vec<_>>()
        };
        // One length, three draws of it on each side.
        for (draws, expected) in [
            (["usr_4f8Kq2ZtB7xLmP", "usr_qWkZtBxLmPaRcD", "usr_48213370099127"], Vec::new()),
            (["3fa9c1d2", "48213370", "abcdefab"], Vec::new()),
            (
                [
                    "01ARZ3NDEKTSV4RRFFQ69G5FAV",
                    "ILOUILOUILOUILOUILOUILOUIL",
                    "48213370099127482133700991",
                ],
                Vec::new(),
            ),
            (["k5", "17", "ab"], Vec::new()),
        ] {
            for b in draws {
                for c in draws.iter().filter(|c| **c != b) {
                    assert_eq!(judged(&json!(b), &json!(c)), expected, "{b} / {c}");
                }
            }
        }
        // A number is the created resource only where something ties the place to the kind,
        // whatever its size: under another member and inside a text it is a reference or a
        // coincidence.
        for (b, c) in [(3_u64, 4_u64), (1_763_298_478_123_450_368, 1_763_298_478_123_450_999)] {
            assert_eq!(
                judged(&json!(b), &json!(c)),
                vec![
                    ("$.holder".to_string(), Some(Unsettled::Identity)),
                    ("$.avatar".to_string(), Some(Unsettled::Identity)),
                    ("$.note".to_string(), Some(Unsettled::Identity)),
                ],
                "{b} / {c}"
            );
        }
    }

    /// F01: nor does its length. One generator issues texts of several lengths (a random
    /// number written in base 36 is one to seven characters long), and every draw is judged
    /// like every other, against every other: the created resource under a member nothing
    /// ties to the kind and quoted as a word of its own in a text; neither equal nor a change
    /// inside a longer word. A number of any size is judged like any other number.
    #[test]
    fn no_draw_of_a_generator_decides() {
        let r = rules(Comparison::default());
        let judged = |b: &Value, c: &Value| {
            let mut corr = Correlation::default();
            corr.begin_step(0, Uses::default());
            corr.created("user_id", b, c, at("id"), Some("user"), None);
            corr.begin_step(
                1,
                Uses {
                    all: vec!["user_id".to_string()],
                    ..Uses::default()
                },
            );
            corr.confirm();
            let text = |v: &Value| v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string());
            let answer = |v: &Value| {
                json!({
                    "holder": v,
                    "seen_by": [v],
                    "avatar": format!("/avatars/{}.png", text(v)),
                    "note": format!("written by {}", text(v)),
                    "code": format!("INK{}", text(v)),
                })
            };
            compare_json(&answer(b), &answer(c), &r, &corr)
                .iter()
                .map(|d| (d.path.clone(), d.unsettled))
                .collect::<Vec<_>>()
        };
        let draws = [
            "7",
            "k5",
            "4f8",
            "4f8K",
            "x4f8K",
            "4f8Kq2",
            "4f8Kq2Z",
            "48213",
            "482133",
            "usr_3",
            "usr_4f8Kq2ZtB7xLmP",
            "0b5e11e0-0000-4000-8000-000000000001",
        ];
        for b in draws {
            for c in draws.iter().filter(|c| **c != b) {
                assert_eq!(
                    judged(&json!(b), &json!(c)),
                    vec![("$.code".to_string(), Some(Unsettled::Identity))],
                    "{b} / {c}"
                );
            }
        }
        for (b, c) in [(3_u64, 4_u64), (100, 100_000), (1_763_298_478_123_450_368, 7)] {
            assert_eq!(
                judged(&json!(b), &json!(c)),
                vec![
                    ("$.holder".to_string(), Some(Unsettled::Identity)),
                    ("$.seen_by[0]".to_string(), Some(Unsettled::Identity)),
                    ("$.avatar".to_string(), Some(Unsettled::Identity)),
                    ("$.note".to_string(), Some(Unsettled::Identity)),
                    ("$.code".to_string(), Some(Unsettled::Identity)),
                ],
                "{b} / {c}"
            );
        }
    }

    /// F01: a place the run itself ties to one created resource is judged by that resource,
    /// whatever else the two values happen to be. A note is created for a user and answers
    /// with the user under the member the request sent it in. The candidate answers there
    /// with the note's own identifier, and in the baseline the user and the note happen to
    /// have the same one (each table numbers its own rows): the two values are then exactly
    /// the note's two identifiers, and still the candidate has not answered with the user it
    /// was sent. For identifiers of every form.
    #[test]
    fn a_place_tied_to_one_created_resource_is_not_read_as_another() {
        let r = rules(Comparison::default());
        for (user, note) in [
            ((json!("k5"), json!("k7")), (json!("k5"), json!("k9"))),
            ((json!("row_0005"), json!("row_0007")), (json!("row_0005"), json!("row_0009"))),
            ((json!(5), json!(7)), (json!(5), json!(9))),
        ] {
            let mut corr = Correlation::default();
            corr.begin_step(0, Uses::default());
            corr.created("user_id", &user.0, &user.1, at("id"), Some("user"), None);
            corr.begin_step(
                1,
                Uses {
                    sent: vec![(at("user_id"), "user_id".to_string())],
                    all: vec!["user_id".to_string()],
                    ..Uses::default()
                },
            );
            corr.confirm();
            corr.created("note_id", &note.0, &note.1, at("id"), Some("note"), None);
            let d = compare_json(
                &json!({"id": note.0, "user_id": user.0}),
                &json!({"id": note.1, "user_id": note.1}),
                &r,
                &corr,
            );
            let found: Vec<_> = d.iter().map(|d| (d.path.as_str(), d.unsettled)).collect();
            assert_eq!(found, vec![("$.id", Some(Unsettled::Identity)), ("$.user_id", None)], "{}", user.0);
            assert!(
                d[1].message.contains("refers to the resource this scenario created"),
                "{}",
                d[1].message
            );
            // Where each answers with the user it was sent, that is the user.
            let d = compare_json(
                &json!({"id": note.0, "user_id": user.0}),
                &json!({"id": note.1, "user_id": user.1}),
                &r,
                &corr,
            );
            assert_eq!(d.len(), 1, "{}: {d:?}", user.0);
        }
    }

    /// F01: a number is quoted in a text where it stands as a number of its own, beside
    /// words or inside one (`INK3`). As a part
    /// of a longer number (a price, a version, a date, a time) it is that number's digits,
    /// and two texts that differ there differ as texts. The addresses of what the scenario
    /// created are the same addresses wherever they are quoted, several in one text as well.
    #[test]
    fn a_number_is_quoted_where_it_stands_alone_and_an_address_wherever_it_stands() {
        let r = rules(Comparison::default());
        let mut corr = Correlation::default();
        corr.begin_step(0, Uses::default());
        let users = Some(("/users/3".to_string(), "/users/4".to_string()));
        corr.created("user_id", &json!(3), &json!(4), at("id"), Some("user"), users);
        corr.begin_step(
            1,
            Uses {
                sent: vec![(at("user_id"), "user_id".to_string())],
                all: vec!["user_id".to_string()],
                ..Uses::default()
            },
        );
        corr.confirm();
        let comments = Some(("/comments/10".to_string(), "/comments/14".to_string()));
        corr.created("comment_id", &json!(10), &json!(14), at("id"), Some("comment"), comments);
        corr.begin_step(
            2,
            Uses {
                target: Some("comment_id".to_string()),
                all: vec!["comment_id".to_string()],
                ..Uses::default()
            },
        );
        corr.confirm();
        let judged = |b: &str, c: &str| {
            compare_json(&json!({"text": b}), &json!({"text": c}), &r, &corr)
                .iter()
                .map(|d| d.unsettled)
                .collect::<Vec<_>>()
        };
        // Addresses: the same text.
        for (b, c) in [
            ("/users/3/comments/10", "/users/4/comments/14"),
            ("see /comments/10 and /users/3.", "see /comments/14 and /users/4."),
            ("https://api.example.test/users/3?tab=1", "https://api.example.test/users/4?tab=1"),
        ] {
            assert!(judged(b, c).is_empty(), "{b} / {c}");
        }
        // The number alone, beside words or inside one: quoted, or a coincidence.
        for (b, c) in [
            ("/avatars/3.png", "/avatars/4.png"),
            ("comment 10 by 3", "comment 14 by 4"),
            ("user-3", "user-4"),
            ("3 comments", "4 comments"),
            ("user 3 has 3 comments", "user 4 has 3 comments"),
            ("3 of 3", "4 of 4"),
            ("a3", "a4"),
            ("INK3", "INK4"),
            ("user3@example.test", "user4@example.test"),
            ("T10x.png", "T14x.png"),
        ] {
            assert_eq!(judged(b, c), vec![Some(Unsettled::Identity)], "{b} / {c}");
        }
        // A part of a longer number, or another text: a change.
        for (b, c) in [
            ("3.50", "4.50"),
            ("v1.3.0", "v1.4.0"),
            ("2026-03-11", "2026-04-11"),
            ("10:03", "14:03"),
            ("1,300", "1,400"),
            ("page 31", "page 41"),
            ("INK03", "INK04"),
            ("INK30", "INK40"),
            ("/users/31", "/users/41"),
            ("comment 10 by 3", "remark 14 by 4"),
        ] {
            assert_eq!(judged(b, c), vec![None], "{b} / {c}");
        }
    }

    /// F01: a member called like one the scenario sent the identifier in is where the two
    /// created identifiers are recognised, at any depth; an environment is held to its own
    /// identifier only at the place the scenario sent it at. A pet is created for an owner,
    /// 3 in the baseline and 4 in the candidate, sent as `owner_id`. The pet's clinic has an
    /// `owner_id` of its own, 3 in both environments: two equal values, and no contradiction.
    #[test]
    fn an_environment_is_held_to_its_identifier_where_the_scenario_sent_it_and_not_wherever_a_member_is_called_the_same() {
        let r = rules(Comparison::default());
        let mut corr = Correlation::default();
        corr.begin_step(0, Uses::default());
        corr.created("owner_id", &json!(3), &json!(4), at("id"), Some("person"), None);
        corr.begin_step(
            1,
            Uses {
                sent: vec![(at("owner_id"), "owner_id".to_string())],
                all: vec!["owner_id".to_string()],
                ..Uses::default()
            },
        );
        corr.confirm();
        let d = compare_json(
            &json!({"id": 900, "owner_id": 3, "clinic": {"name": "Main Street", "owner_id": 3}}),
            &json!({"id": 900, "owner_id": 4, "clinic": {"name": "Main Street", "owner_id": 3}}),
            &r,
            &corr,
        );
        assert!(d.is_empty(), "{d:?}");
        // Where the scenario sent it, two equal values are one environment not answering
        // with its own.
        let d = compare_json(
            &json!({"id": 900, "owner_id": 3, "clinic": {"owner_id": 3}}),
            &json!({"id": 900, "owner_id": 3, "clinic": {"owner_id": 3}}),
            &r,
            &corr,
        );
        assert_eq!(kinds(&d), vec![(DifferenceKind::ValueChanged, "$.owner_id")]);
        assert_eq!(d[0].unsettled, None);
        // The member of that name inside a list or behind an envelope still holds the two
        // created identifiers.
        assert!(compare_json(&json!({"data": [{"owner_id": 3}]}), &json!({"data": [{"owner_id": 4}]}), &r, &corr).is_empty());
    }

    /// F01: the scenario's own value coming back is recognised at the place the request held
    /// it, not wherever a member has the same name. An order is created for a customer, 1 in
    /// the baseline and 2 in the candidate; its request also carries an `id` of 1, which the
    /// application disregards. The customer inside the order is the created customer, and
    /// not the request's `id` coming back.
    #[test]
    fn a_value_the_scenario_sent_is_its_own_at_the_place_it_was_sent() {
        let r = rules(Comparison::default());
        let mut corr = Correlation::default();
        corr.begin_step(0, Uses::default());
        corr.created("customer_id", &json!(1), &json!(2), at("id"), Some("customer"), None);
        corr.begin_step(
            1,
            Uses {
                sent: vec![(at("customer_id"), "customer_id".to_string())],
                stated: vec![(at("id"), json!(1)), (at("quantity"), json!(1))],
                all: vec!["customer_id".to_string()],
                ..Uses::default()
            },
        );
        corr.confirm();
        let observed = |body: Value| Observed {
            status: 201,
            headers: Vec::new(),
            body: ObservedBody::Json(body),
        };
        let (d, counts) = compare_tallied(
            &observed(json!({"id": 700, "quantity": 1, "customer": {"id": 1, "name": "ada"}})),
            &observed(json!({"id": 700, "quantity": 1, "customer": {"id": 2, "name": "ada"}})),
            &r,
            &corr,
        );
        assert!(d.is_empty(), "{d:?}");
        assert_eq!(counts.created, 1);
        // At the place it was sent, 1 stored as 2 is the scenario's value changed.
        let d = compare_json(&json!({"id": 700, "quantity": 1}), &json!({"id": 700, "quantity": 2}), &r, &corr);
        assert_eq!(kinds(&d), vec![(DifferenceKind::ValueChanged, "$.quantity")]);
        assert_eq!(d[0].unsettled, None);
    }

    /// How two texts that differ by a text identifier are read: as the identifier itself
    /// where it stands as a word of its own in both, and as no more than a difference of
    /// exactly those characters inside a longer word, or where one environment quotes it
    /// and the other holds the same characters. Whatever the identifier holds, and however
    /// long it is.
    #[test]
    fn an_identifier_is_renamed_only_as_a_whole_word() {
        // `Some(true)`: one text but for the identifier, standing as itself. `Some(false)`:
        // one text but for those characters, which may be a piece of something else.
        let read = |baseline: &str, candidate: &str, from: &str, to: &str| {
            let word = Quoted {
                from,
                to,
                what: Sought::Text,
            };
            quoting(baseline, candidate, &[word]).map(|reading| reading.whole)
        };
        let renamed = |baseline: &str, candidate: &str, from: &str, to: &str| read(baseline, candidate, from, to) == Some(true);
        assert!(renamed("urn:user:abc", "urn:user:xyz", "abc", "xyz"));
        assert!(renamed("abc and abc.", "xyz and xyz.", "abc", "xyz"));
        assert!(renamed("abc", "xyz", "abc", "xyz"));
        assert!(!renamed("abcd xabc", "xyzd xxyz", "abc", "xyz"));
        assert!(renamed("abcd abc", "abcd xyz", "abc", "xyz"));
        assert!(!renamed("nothing here", "nothing here", "abc", "xyz"));
        assert!(!renamed("nothing here", "nothing there", "abc", "xyz"));
        assert!(!renamed("anything", "anything", "", "xyz"));
        assert!(renamed("é-abc-é", "é-xyz-é", "abc", "xyz"));
        // Inside a longer word the two texts still differ by exactly those characters.
        assert_eq!(read("abcd xabc", "xyzd xxyz", "abc", "xyz"), Some(false));
        assert_eq!(read("INKabc", "INKxyz", "abc", "xyz"), Some(false));
        assert_eq!(read("abc7 of abc", "xyz7 of xyz", "abc", "xyz"), Some(false));
        // The same characters standing in both texts are the same characters; where they
        // stand as a word of their own, that one environment did not answer with its own
        // identifier there cannot be told from a coincidence.
        assert!(renamed("abc of abc", "xyz of xyz", "abc", "xyz"));
        assert_eq!(read("abc of abc", "xyz of abc", "abc", "xyz"), Some(false));
        assert_eq!(read("abc of abc", "abc of xyz", "abc", "xyz"), Some(false));
        assert_eq!(read("abc of xyz", "xyz of xyz", "abc", "xyz"), Some(false));
        // One text longer than the other, or the identifiers the other way round.
        assert_eq!(read("by abc", "by xyz and more", "abc", "xyz"), None);
        assert_eq!(read("by xyz", "by abc", "abc", "xyz"), None);
        assert_eq!(read("nothing here", "nothing there", "abc", "xyz"), None);
        assert_eq!(read("anything", "anything", "", "xyz"), None);
        // Of any length, and whatever it holds.
        for (from, to) in [("7", "9"), ("k5", "k61"), ("4f8Kq", "9aZ0b1"), ("482133", "17")] {
            assert_eq!(read(&format!("by {from}."), &format!("by {to}."), from, to), Some(true), "{from}");
            assert_eq!(read(&format!("T{from}"), &format!("T{to}"), from, to), Some(false), "{from}");
        }
        // A number is its own digits only where it stands as a number of its own, and is
        // never known to be the identifier; an address is held to its counterpart.
        let number = |baseline: &str, candidate: &str| {
            let one = Quoted {
                from: "3",
                to: "4",
                what: Sought::Number,
            };
            quoting(baseline, candidate, &[one]).map(|reading| reading.whole)
        };
        assert_eq!(number("3 of 3", "4 of 3"), Some(false));
        assert_eq!(number("3 comments", "4 comments"), Some(false));
        assert_eq!(number("T3", "T4"), Some(false));
        assert_eq!(number("T3x", "T4x"), Some(false));
        assert_eq!(number("T30", "T40"), None);
        assert_eq!(number("T03", "T04"), None);
        assert_eq!(number("3.50", "4.50"), None);
        let address = |baseline: &str, candidate: &str| {
            let one = Quoted {
                from: "/users/3",
                to: "/users/4",
                what: Sought::Address,
            };
            quoting(baseline, candidate, &[one]).map(|reading| reading.whole)
        };
        assert_eq!(address("see /users/3.", "see /users/4."), Some(true));
        assert_eq!(address("/users/3 and /users/3", "/users/4 and /users/3"), None);
        assert_eq!(address("/users/31", "/users/41"), None);
    }

    #[test]
    fn a_composite_identifier_quote_does_not_depend_on_the_text_identifiers_digits() {
        let number = Quoted {
            from: "9",
            to: "13",
            what: Sought::Number,
        };
        for (from, to) in [("b5e03a94", "b1b76541"), ("e1ee43f2", "19de3e08"), ("19de3e08", "e1ee43f2")] {
            let text = Quoted {
                from,
                to,
                what: Sought::Text,
            };
            let pair = [number, text];
            for (left, right) in [
                (format!("/uploads/9-{from}.png"), format!("/uploads/13-{to}.png")),
                (format!("/uploads/{from}-9.png"), format!("/uploads/{to}-13.png")),
                (format!("/uploads/preview{from}-9.png"), format!("/uploads/preview{to}-13.png")),
                (format!("/uploads/9-{from}thumb.png"), format!("/uploads/13-{to}thumb.png")),
            ] {
                let reading = quoting(&left, &right, &pair).unwrap_or_else(|| panic!("{left} / {right}"));
                assert!(!reading.whole, "an embedded numeric identifier cannot prove equality");
                assert_eq!(reading.met.len(), 2);
                assert!(quoting(&left, &format!("{right}?unexpected=1"), &pair).is_none());
            }
            assert!(quoting("release-9.21", "release-13.21", &pair).is_none());
            assert!(quoting("release-9-19de3e08", "release-13-19de3e08", &pair).is_none());
        }
    }

    /// F71: what a lone request created settles nothing and is never confirmed. Its identifier
    /// and its address are unsettled in that request's own answer, and nowhere else.
    #[test]
    fn what_a_lone_request_created_is_unsettled_in_its_own_answer_only() {
        let r = rules(Comparison::default());
        let mut corr = Correlation::default();
        corr.begin_step(0, Uses::default());
        let address = Some(("/orders/ord_1001".to_string(), "/orders/ord_7301".to_string()));
        assert!(corr.created(
            "",
            &json!("ord_1001"),
            &json!("ord_7301"),
            vec![PathElem::Key("id".into())],
            None,
            address
        ));
        let observed = |body: Value| Observed {
            status: 201,
            headers: Vec::new(),
            body: ObservedBody::Json(body),
        };
        let (d, counts) = compare_tallied(
            &observed(json!({"id": "ord_1001", "url": "/orders/ord_1001", "status": "pending", "next": "/orders/ord_1002"})),
            &observed(json!({"id": "ord_7301", "url": "/orders/ord_7301", "status": "paid", "next": "/orders/ord_7302"})),
            &r,
            &corr,
        );
        assert_eq!(
            d.iter().map(|d| (d.path.as_str(), d.unsettled)).collect::<Vec<_>>(),
            vec![
                ("$.id", Some(Unsettled::Identity)),
                ("$.url", Some(Unsettled::Identity)),
                ("$.status", None),
                ("$.next", None)
            ]
        );
        assert_eq!(counts.created, 0);
        assert_eq!(corr.met().len(), 2);
        assert!(corr.met().iter().all(|met| !met.confirmed && !met.reference));
        // Any other text of that answer that is one text but for the identifier is as
        // unsettled as the identifier: a link to a receipt, a label, a code that holds it
        // inside a longer word. A text that differs by anything else is a change.
        let d = compare_json(
            &json!({"receipt": "/receipts/ord_1001.pdf", "label": "Order ord_1001", "ref": "ord_10019", "code": "ord_10019", "title": "Order ord_1001"}),
            &json!({"receipt": "/receipts/ord_7301.pdf", "label": "Order ord_7301", "ref": "ord_73019", "code": "ord_73018", "title": "Invoice ord_7301"}),
            &r,
            &corr,
        );
        assert_eq!(
            d.iter().map(|d| (d.path.as_str(), d.unsettled)).collect::<Vec<_>>(),
            vec![
                ("$.receipt", Some(Unsettled::Identity)),
                ("$.label", Some(Unsettled::Identity)),
                ("$.ref", Some(Unsettled::Identity)),
                ("$.code", None),
                ("$.title", None)
            ]
        );
        // A later answer is not that request's.
        corr.begin_step(1, Uses::default());
        corr.confirm();
        let d = compare_json(&json!({"id": "ord_1001"}), &json!({"id": "ord_7301"}), &r, &corr);
        assert_eq!(d[0].unsettled, None);
        let d = compare_json(&json!({"label": "Order ord_1001"}), &json!({"label": "Order ord_7301"}), &r, &corr);
        assert_eq!(d[0].unsettled, None);
        assert!(corr.met().iter().all(|met| !met.confirmed));

        // The same for a number a lone request was answered with, whatever its size.
        for (b, c) in [(7_u64, 9_u64), (1001, 7301)] {
            let mut corr = Correlation::default();
            corr.begin_step(0, Uses::default());
            assert!(corr.created("", &json!(b), &json!(c), at("id"), None, None));
            let d = compare_json(
                &json!({"id": b, "receipt": format!("/receipts/{b}.pdf"), "count": format!("{b}0 lines")}),
                &json!({"id": c, "receipt": format!("/receipts/{c}.pdf"), "count": format!("{c}0 lines")}),
                &r,
                &corr,
            );
            assert_eq!(
                d.iter().map(|d| (d.path.as_str(), d.unsettled)).collect::<Vec<_>>(),
                vec![
                    ("$.id", Some(Unsettled::Identity)),
                    ("$.receipt", Some(Unsettled::Identity)),
                    ("$.count", None)
                ],
                "{b} / {c}"
            );
        }
    }

    /// F01, F71: where one environment answered with an identifier its own request carried and
    /// the other did not, it is in doubt that either issued the identifier. The difference
    /// is neither equal nor a change, says which environment, and is remembered as that
    /// doubt; what differs beside it is still a change. A later request that confirms such
    /// an identifier does not make it equal.
    #[test]
    fn an_answer_with_a_number_its_request_carried_is_in_doubt() {
        let r = rules(Comparison::default());
        for by_baseline in [true, false] {
            let mut corr = Correlation::default();
            corr.begin_step(0, Uses::default());
            let id = || vec![PathElem::Key("id".into())];
            assert!(corr.doubted("", &json!(106), &json!(1), id(), None, None, by_baseline));
            assert!(!corr.doubted("", &json!(106), &json!(106), id(), None, None, by_baseline));
            let observed = |body: Value| Observed {
                status: 201,
                headers: Vec::new(),
                body: ObservedBody::Json(body),
            };
            let (d, counts) = compare_tallied(
                &observed(json!({"id": 106, "state": "published"})),
                &observed(json!({"id": 1, "state": "draft"})),
                &r,
                &corr,
            );
            assert_eq!(
                d.iter().map(|d| (d.path.as_str(), d.unsettled)).collect::<Vec<_>>(),
                vec![("$.id", Some(Unsettled::Identity)), ("$.state", None)]
            );
            let (one, other) = if by_baseline {
                ("baseline", "candidate")
            } else {
                ("candidate", "baseline")
            };
            assert!(
                d[0].message
                    .contains(&format!("The {one}'s is an identifier the request it comes from carried itself"))
                    && d[0].message.contains(&format!("and the {other} answers with another")),
                "{}",
                d[0].message
            );
            assert!(!d[0].message.contains("issued its own"), "{}", d[0].message);
            assert_eq!(counts.created, 0);
            let met = corr.met();
            assert_eq!(met.len(), 1);
            assert!(met[0].doubted && !met[0].reference && !met[0].confirmed);
            // No later request settles it, and a later answer is not that request's.
            corr.begin_step(1, Uses::default());
            corr.confirm();
            assert!(!corr.met()[0].confirmed);
            let d = compare_json(&json!({"id": 106}), &json!({"id": 1}), &r, &corr);
            assert_eq!(d[0].unsettled, None);
        }
        // The same of an identifier later requests use: read back under each environment's
        // own number by both, and still not the same thing.
        let mut corr = Correlation::default();
        corr.begin_step(0, Uses::default());
        let id = || vec![PathElem::Key("id".into())];
        assert!(corr.doubted("created_thing_id", &json!(1), &json!(2), id(), Some("thing"), None, true));
        corr.begin_step(
            1,
            Uses {
                target: Some("created_thing_id".to_string()),
                all: vec!["created_thing_id".to_string()],
                ..Uses::default()
            },
        );
        corr.confirm();
        let observed = |body: Value| Observed {
            status: 200,
            headers: Vec::new(),
            body: ObservedBody::Json(body),
        };
        let (d, counts) = compare_tallied(
            &observed(json!({"id": 1, "name": "a"})),
            &observed(json!({"id": 2, "name": "a"})),
            &r,
            &corr,
        );
        assert_eq!(
            d.iter().map(|d| (d.path.as_str(), d.unsettled)).collect::<Vec<_>>(),
            vec![("$.id", Some(Unsettled::Identity))]
        );
        assert!(d[0].message.contains("happens to be the one it was sent"), "{}", d[0].message);
        assert_eq!(counts.created, 0);
        assert!(
            corr.met().iter().all(|met| met.doubted && met.confirmed),
            "confirmed, and no less in doubt"
        );
        // An environment that answers the read with another number than its own has changed.
        let d = compare_json(&json!({"id": 1}), &json!({"id": 7}), &r, &corr);
        assert_eq!(d[0].unsettled, None);

        // What a lone request created with nothing of the kind is not in doubt.
        let mut corr = Correlation::default();
        corr.begin_step(0, Uses::default());
        corr.created("", &json!(106), &json!(1), vec![PathElem::Key("id".into())], None, None);
        let observed = |body: Value| Observed {
            status: 201,
            headers: Vec::new(),
            body: ObservedBody::Json(body),
        };
        let (d, _) = compare_tallied(&observed(json!({"id": 106})), &observed(json!({"id": 1})), &r, &corr);
        assert!(d[0].message.contains("each environment issued its own"), "{}", d[0].message);
        assert!(!corr.met()[0].doubted);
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
