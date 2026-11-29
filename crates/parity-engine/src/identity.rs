//! Which resource in one environment is which resource in the other.
//!
//! Two environments that were initialised independently hold the same resources under
//! different identifiers: the administrator is `7c1f…` here and `e09a…` there. Compared value
//! by value, every answer that mentions one differs, and none of those differences says
//! anything about the code.
//!
//! The answer is not to stop comparing identifiers. It is to establish, from evidence, which
//! identifier corresponds to which, and then to compare *through* that correspondence:
//!
//! * a pair that was established and is honoured is equal, and the report says so;
//! * a pair that was established and is **not** honoured (the candidate's user points at a role
//!   that is not the counterpart of the baseline's) is a difference, as it always was;
//! * identifiers for which nothing was established are not guessed at. In environments known
//!   to have independent identifiers the scenario is inconclusive; otherwise it is a
//!   difference, as it always was.
//!
//! Evidence, strongest first: a mapping written in the configuration; a natural key declared
//! for a resource; a member that identifies by meaning (`email`, `slug`, …) and is unique in
//! its collection on both sides; and the whole content of the resource, when exactly one
//! resource on each side has it. Content is compared with identifiers already paired replaced
//! by their pair, so a resource that is told apart only by what it refers to is paired once
//! what it refers to is. A value that would have to correspond to two different values is a
//! conflict: it is paired with neither.
//!
//! Nothing here is decided by position alone, by name alone when the name is not unique, or by
//! the shape of a value.

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};

// ───────────────────────────── configuration ─────────────────────────────

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum IdentityMode {
    /// Look for resources that exist in both environments before comparing.
    #[default]
    Auto,
    /// Compare identifiers as plain values.
    Off,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum IdentitySpaces {
    /// Decide from what discovery finds.
    #[default]
    Auto,
    /// Both environments hold the same data under the same identifiers (a restored copy, a
    /// shared fixture). An identifier that differs is a difference.
    Shared,
    /// Each environment generated its own identifiers. An identifier that differs and cannot
    /// be paired makes the scenario inconclusive.
    Independent,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ExplicitMapping {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub baseline: Value,
    pub candidate: Value,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ResourceRule {
    /// What the resource is called in the report (`users`).
    pub name: String,
    /// The read-only request that lists it: `GET /users` or `/users`.
    pub request: String,
    /// Where the list is in the answer (`$.data`). Found automatically when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub items: Option<String>,
    /// The member holding the identifier. Defaults to the first of `identity.fields` present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// The natural key: members that together identify the resource in every environment
    /// (`[email]`, `[tenant, slug]`). Dots reach into nested objects.
    pub key: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Identity {
    #[serde(default)]
    pub mode: IdentityMode,
    #[serde(default)]
    pub environments: IdentitySpaces,
    /// Member names that hold a resource's own identifier.
    #[serde(default = "default_fields")]
    pub fields: Vec<String>,
    /// Correspondences stated outright.
    #[serde(default)]
    pub map: Vec<ExplicitMapping>,
    /// Resources with a declared natural key.
    #[serde(default)]
    pub resources: Vec<ResourceRule>,
    /// Pair environment variables of the same name whose values differ.
    #[serde(default = "yes")]
    pub variables: bool,
    /// The most read-only requests taken from the scenarios to look for existing resources.
    /// `0` turns automatic discovery off; declared `resources` are still fetched.
    #[serde(default = "default_discover")]
    pub discover: usize,
}

fn default_fields() -> Vec<String> {
    ["id", "_id", "uuid"].iter().map(|s| s.to_string()).collect()
}
fn yes() -> bool {
    true
}
fn default_discover() -> usize {
    60
}

impl Default for Identity {
    fn default() -> Self {
        Identity {
            mode: IdentityMode::Auto,
            environments: IdentitySpaces::Auto,
            fields: default_fields(),
            map: Vec::new(),
            resources: Vec::new(),
            variables: true,
            discover: default_discover(),
        }
    }
}

// ───────────────────────────── what a value looks like ─────────────────────────────

/// The forms generated identifiers take. Used for two things only: to decide whether a
/// difference *could* be an unpaired identifier (so that it is reported as unresolved instead of
/// as a change, in environments known to be independent), and to keep generated values out of
/// the content that resources are matched on. It never makes two values equal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shape {
    Uuid,
    Ulid,
    ObjectId,
    Prefixed,
}

pub fn shape(text: &str) -> Option<Shape> {
    let bytes = text.as_bytes();
    let hex = |b: &[u8]| !b.is_empty() && b.iter().all(|c| c.is_ascii_hexdigit());
    if bytes.len() == 36 && [8, 13, 18, 23].iter().all(|&i| bytes[i] == b'-') {
        let groups: Vec<&[u8]> = bytes.split(|c| *c == b'-').collect();
        if groups.len() == 5 && groups.iter().all(|g| hex(g)) {
            return Some(Shape::Uuid);
        }
    }
    if bytes.len() == 26
        && bytes
            .iter()
            .all(|c| c.is_ascii_digit() || (c.is_ascii_uppercase() && !b"ILOU".contains(c)))
        && bytes[0] <= b'7'
    {
        return Some(Shape::Ulid);
    }
    if bytes.len() == 24 && hex(bytes) && bytes.iter().any(|c| c.is_ascii_digit()) && bytes.iter().any(|c| c.is_ascii_alphabetic()) {
        return Some(Shape::ObjectId);
    }
    // `usr_2bX9…`: a short lower-case prefix, an underscore, then at least twelve characters
    // that mix letters and digits.
    if let Some((prefix, rest)) = text.split_once('_') {
        let rest_bytes = rest.as_bytes();
        if (2..=10).contains(&prefix.len())
            && prefix.bytes().all(|c| c.is_ascii_lowercase())
            && rest_bytes.len() >= 12
            && rest_bytes.iter().all(|c| c.is_ascii_alphanumeric())
            && rest_bytes.iter().any(|c| c.is_ascii_digit())
            && rest_bytes.iter().any(|c| c.is_ascii_alphabetic())
        {
            return Some(Shape::Prefixed);
        }
    }
    None
}

/// Whether a member name says its value is an identifier: `id`, `user_id`, `userId`, `ownerID`,
/// `role_ids`, or one of the configured identity fields.
/// The member of an object that holds its own identifier: the first of `fields` it has, in
/// whatever capitals the API writes it (`id`, `ID`, `Id`). JSON member names are
/// case-sensitive, so the member is always used under its own spelling afterwards. An object
/// with two members that differ only in capitals (`id` and `ID`) has no one identifier:
/// `Err` names the two.
pub fn id_member<'a>(object: &'a Map<String, Value>, fields: &[String]) -> Result<Option<&'a str>, (String, String)> {
    for field in fields {
        let mut found = object
            .iter()
            .filter(|(key, value)| key.eq_ignore_ascii_case(field) && scalar(value))
            .map(|(key, _)| key.as_str());
        match (found.next(), found.next()) {
            (Some(first), Some(second)) => return Err((first.to_string(), second.to_string())),
            (Some(only), None) => return Ok(Some(only)),
            _ => {}
        }
    }
    Ok(None)
}

/// The identifier member of a list's items, from the first item that has one.
fn id_member_of(items: &[Map<String, Value>], fields: &[String]) -> Result<Option<String>, (String, String)> {
    for item in items {
        if let Some(member) = id_member(item, fields)? {
            return Ok(Some(member.to_string()));
        }
    }
    Ok(None)
}

pub fn identifier_named(name: &str, fields: &[String]) -> bool {
    if fields.iter().any(|f| f.eq_ignore_ascii_case(name)) || name.eq_ignore_ascii_case("id") {
        return true;
    }
    let camel = |suffix: &str| {
        name.strip_suffix(suffix)
            .and_then(|head| head.chars().last())
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
    };
    name.ends_with("_id") || name.ends_with("_ids") || camel("Id") || camel("ID") || camel("Ids") || camel("IDs")
}

fn scalar(value: &Value) -> bool {
    matches!(value, Value::String(_) | Value::Number(_))
}

fn key_of(value: &Value) -> Option<String> {
    match value {
        Value::String(s) if !s.is_empty() => Some(format!("s:{s}")),
        Value::Number(n) => Some(format!("n:{n}")),
        _ => None,
    }
}

// ───────────────────────────── the map ─────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Evidence {
    /// Written in `identity.map`.
    Explicit,
    /// An environment variable of the same name with a different value in each environment.
    Variable,
    /// The natural key declared in `identity.resources`.
    NaturalKey,
    /// A member that identifies by meaning, unique in its collection on both sides.
    SemanticKey,
    /// The whole content of the resource, which exactly one resource on each side has.
    Content,
    /// A further identifier of a resource already established to be the same one (by a
    /// declared key, a stated mapping, or the same primary identifier on both sides), seen
    /// with the same counterpart in at least two different requests.
    Derived,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Mapping {
    /// What the pair is called wherever it is applied (`users[email=ada@example.com]`).
    pub label: String,
    pub baseline: Value,
    pub candidate: Value,
    pub evidence: Evidence,
    /// What exactly matched, in words.
    pub basis: String,
    /// The request the two resources were seen in, when there was one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// How many compared values this pair made equal in this run.
    #[serde(default)]
    pub applied: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Ambiguity {
    pub source: String,
    pub path: String,
    /// What the resources that could not be told apart have in common.
    pub shared: String,
    pub baseline: usize,
    pub candidate: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Conflict {
    pub value: Value,
    /// `baseline` or `candidate`: the side `value` belongs to.
    pub side: String,
    /// The two values it would have had to correspond to.
    pub claims: Vec<Value>,
    pub explanation: String,
}

/// A natural key that would pair resources whose identifiers differ, for a person to declare.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KeyProposal {
    pub resource: String,
    /// The request that lists the resources.
    pub request: String,
    /// The member holding their identifier.
    pub id: String,
    /// The member that identifies them.
    pub key: String,
    /// How many resources it would pair, of how many in each environment.
    pub pairs: usize,
    pub baseline: usize,
    pub candidate: usize,
}

/// What the report says about identity. Every mapping that was established is listed, with
/// the evidence for it and how often it was applied.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct IdentityReport {
    /// `independent` or `shared`.
    pub environments: String,
    /// Why.
    pub basis: String,
    /// Pairs of requests sent to look for existing resources.
    #[serde(default)]
    pub requests: usize,
    /// Identifiers that are the same in both environments.
    #[serde(default)]
    pub shared: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mappings: Vec<Mapping>,
    /// `mappings` is cut off at a few hundred; this is how many there are.
    #[serde(default)]
    pub mappings_total: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ambiguous: Vec<Ambiguity>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conflicts: Vec<Conflict>,
    /// Keys that would pair resources, if declared. Nothing is paired on them until then.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub proposals: Vec<KeyProposal>,
    /// Lookups that could not be made or used.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub problems: Vec<String>,
    /// Resources seen during discovery in one environment with no counterpart in the other.
    #[serde(default)]
    pub only_in_baseline: usize,
    #[serde(default)]
    pub only_in_candidate: usize,
    /// Scenarios left inconclusive because an identifier could not be paired.
    #[serde(default)]
    pub unresolved_scenarios: usize,
}

const REPORTED_MAPPINGS: usize = 400;
const MAX_MAPPINGS: usize = 20_000;

#[derive(Debug, Default)]
pub struct IdentityMap {
    mappings: Vec<Mapping>,
    uses: Vec<AtomicUsize>,
    /// Baseline value → mapping, and candidate value → mapping. An identifier that is the same
    /// on both sides is in both, pointing at `SHARED`.
    forward: HashMap<String, usize>,
    backward: HashMap<String, usize>,
    /// Values in a conflict. They correspond to nothing.
    blocked_b: HashSet<String>,
    blocked_c: HashSet<String>,
    /// Identifiers of resources that, by their declared key, exist in one environment only.
    only_b: HashSet<String>,
    only_c: HashSet<String>,
    /// Identifiers seen in a list whose two sides have no identifier in common: that list's
    /// identifiers are generated by each environment for itself, whatever other lists do.
    generated_b: HashSet<String>,
    generated_c: HashSet<String>,
    /// Numeric identifiers that a list holds on both sides. Not a claim that they name the
    /// same resource: only that the number is in use in both environments.
    common_numbers: HashSet<String>,
    shared: usize,
    pub independent: bool,
    pub basis: String,
    pub requests: usize,
    pub ambiguous: Vec<Ambiguity>,
    pub conflicts: Vec<Conflict>,
    pub proposals: Vec<KeyProposal>,
    pub problems: Vec<String>,
    pub only_in_baseline: usize,
    pub only_in_candidate: usize,
    fields: Vec<String>,
    /// For each request that listed resources: the resources found in both environments, as
    /// (baseline identifier, candidate identifier), in the baseline's order.
    existing: HashMap<String, Vec<(Value, Value)>>,
    /// The same resources as whole items (baseline's, candidate's), and the member that
    /// identifies them, for filling a parameter that is not the identifier.
    #[allow(clippy::type_complexity)]
    existing_items: HashMap<String, (String, Vec<(Map<String, Value>, Map<String, Value>)>)>,
    /// How many resources each request listed in the baseline and in the candidate.
    listed: HashMap<String, (usize, usize)>,
    /// Requests that list identified resources in both environments, none of which is
    /// established as the same resource in both.
    unpaired: HashSet<String>,
}

const SHARED: usize = usize::MAX;

/// What to send the candidate where a request names a resource by the baseline's identifier.
#[derive(Debug, Clone, PartialEq)]
pub enum Resolution {
    /// The candidate's identifier for the same resource, and the pair it comes from.
    Counterpart(String, String),
    /// The identifier is one the baseline generated for itself, and nothing says which of the
    /// candidate's resources corresponds to it.
    Unresolved,
    AsWritten,
}

/// What the map says about two values that differ.
#[derive(Debug, Clone, PartialEq)]
pub enum Judgement {
    /// They are an established pair (or become equal once established pairs are substituted).
    Same,
    /// At least one of them is established as corresponding to something else.
    Different(String),
    /// Both look like identifiers, nothing is established about either, and the environments
    /// are independent.
    Unresolved,
    /// The map has nothing to say.
    Unknown,
}

impl IdentityMap {
    pub fn fields(&self) -> &[String] {
        &self.fields
    }

    /// One resource that the request `source` (`GET /users`) listed in both environments:
    /// its identifier in the baseline and in the candidate.
    pub fn existing(&self, source: &str) -> Option<&(Value, Value)> {
        self.existing.get(source).and_then(|found| found.first())
    }

    /// The value to give a path parameter so that it names a resource `source` lists in both
    /// environments: each environment's own. Only on evidence: the item's member of the same
    /// name as the parameter, or the item's identifier when the parameter is named as an
    /// identifier (`id`, `messageId`, `user_id`). A parameter that is neither is not filled.
    pub fn existing_for(&self, source: &str, param: &str) -> Option<(Value, Value)> {
        let member = self.existing_member_for(source, param)?;
        let (b, c) = self.existing_items.get(source)?.1.first()?;
        let (b, c) = (b.get(member)?, c.get(member)?);
        (scalar(b) && scalar(c)).then(|| (b.clone(), c.clone()))
    }

    /// The member of a listed item that [`IdentityMap::existing_for`] takes the value from.
    /// The runner asks, before it uses the value, whether that member sits at a redacted
    /// place of the list's answer.
    pub fn existing_member_for(&self, source: &str, param: &str) -> Option<&str> {
        let (id_field, items) = self.existing_items.get(source)?;
        let (b, _) = items.first()?;
        let same_name: Vec<&String> = b.keys().filter(|key| key.eq_ignore_ascii_case(param)).collect();
        match same_name.as_slice() {
            [one] => Some(one.as_str()),
            [] if identifier_named(param, &self.fields) => Some(id_field.as_str()),
            // No such member and not an identifier's name, or two members that differ only
            // in their capitals: nothing says which value the parameter takes.
            _ => None,
        }
    }

    /// What every established pair is called, wherever it is quoted: all of them, not only
    /// the ones a report lists. The pass every report goes through needs them, to write a
    /// label that quotes a redacted value without it wherever the label was quoted.
    pub fn labels(&self) -> impl Iterator<Item = &str> {
        self.mappings.iter().map(|mapping| mapping.label.as_str())
    }

    /// Whether `source` lists identified resources in both environments and none of them is
    /// established as present in both. A list whose items carry no identifier is not this.
    pub fn none_in_common(&self, source: &str) -> bool {
        self.unpaired.contains(source)
    }

    /// How many resources `source` listed in each environment, when it was read.
    pub fn listed(&self, source: &str) -> Option<(usize, usize)> {
        self.listed.get(source).copied()
    }

    pub fn is_empty(&self) -> bool {
        self.mappings.is_empty() && self.shared == 0 && !self.independent
    }

    fn label(&self, index: usize) -> &str {
        if index == SHARED {
            "the same in both environments"
        } else {
            &self.mappings[index].label
        }
    }

    fn whole(&self, baseline: &Value, candidate: &Value) -> (Judgement, Option<usize>) {
        let (Some(kb), Some(kc)) = (key_of(baseline), key_of(candidate)) else {
            return (Judgement::Unknown, None);
        };
        let show = |v: &Value| match v {
            Value::String(s) => format!("`{s}`"),
            other => other.to_string(),
        };
        if self.only_b.contains(&kb) || self.only_c.contains(&kc) {
            let (which, value, other) = if self.only_b.contains(&kb) {
                ("baseline", baseline, "candidate")
            } else {
                ("candidate", candidate, "baseline")
            };
            return (
                Judgement::Different(format!(
                    "the {which}'s {} is a resource that, by its declared key, has no counterpart in the {other}",
                    show(value)
                )),
                None,
            );
        }
        if let Some(&index) = self.forward.get(&kb) {
            let expected = if index == SHARED {
                baseline
            } else {
                &self.mappings[index].candidate
            };
            if expected == candidate {
                return (Judgement::Same, (index != SHARED).then_some(index));
            }
            let other = match self.backward.get(&kc) {
                Some(&j) if j != SHARED => format!(", which is {}", self.mappings[j].label),
                Some(_) => ", which is a different resource present in both environments".to_string(),
                None => String::new(),
            };
            return (
                Judgement::Different(format!(
                    "the baseline's {} is {} ({} in the candidate), but the candidate has {}{other}",
                    show(baseline),
                    self.label(index),
                    show(expected),
                    show(candidate)
                )),
                None,
            );
        }
        if let Some(&index) = self.backward.get(&kc) {
            let expected = if index == SHARED {
                candidate
            } else {
                &self.mappings[index].baseline
            };
            return (
                Judgement::Different(format!(
                    "the candidate's {} is {} ({} in the baseline), but the baseline has {}",
                    show(candidate),
                    self.label(index),
                    show(expected),
                    show(baseline)
                )),
                None,
            );
        }
        (Judgement::Unknown, None)
    }

    fn count(&self, used: &[usize]) {
        for &index in used {
            if let Some(counter) = self.uses.get(index) {
                counter.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    /// Judges two scalars that differ. `named` says the member holding them is named as an
    /// identifier, which is what lets a number be treated as one. `count` records the use.
    pub fn judge(&self, baseline: &Value, candidate: &Value, named: bool, count: bool) -> Judgement {
        match (baseline, candidate) {
            (Value::String(b), Value::String(c)) => self.judge_text(b, c, named, count),
            (Value::Number(_), Value::Number(_)) if named => {
                let (judgement, used) = self.whole(baseline, candidate);
                // An identifier in use in both environments, replaced by another number.
                let in_use = |v: &Value| key_of(v).is_some_and(|k| self.common_numbers.contains(&k));
                if judgement == Judgement::Unknown && (in_use(baseline) || in_use(candidate)) {
                    return Judgement::Different(format!(
                        "{} is an identifier that lists in both environments hold, and the other side has {}",
                        if in_use(baseline) { baseline } else { candidate },
                        if in_use(baseline) { candidate } else { baseline }
                    ));
                }
                match judgement {
                    Judgement::Same => {
                        if count {
                            self.count(&used.into_iter().collect::<Vec<_>>());
                        }
                        Judgement::Same
                    }
                    Judgement::Unknown if self.independent => Judgement::Unresolved,
                    other => other,
                }
            }
            _ => Judgement::Unknown,
        }
    }

    /// Two strings: as whole values first, then piece by piece, so that `/users/7c1f…/avatar`
    /// and `/users/e09a…/avatar` are the same address when `7c1f…` and `e09a…` are a pair.
    pub fn judge_text(&self, baseline: &str, candidate: &str, named: bool, count: bool) -> Judgement {
        let (b, c) = (Value::String(baseline.to_string()), Value::String(candidate.to_string()));
        let blocked = self.blocked_b.contains(&format!("s:{baseline}"))
            || self.blocked_c.contains(&format!("s:{candidate}"))
            || self.generated_b.contains(&format!("s:{baseline}"))
            || self.generated_c.contains(&format!("s:{candidate}"));
        let unresolved = |x: &str, y: &str, named: bool| {
            self.independent
                && match (shape(x), shape(y)) {
                    (Some(a), Some(b)) => a == b,
                    _ => named && !x.is_empty() && !y.is_empty() && !x.contains(char::is_whitespace) && !y.contains(char::is_whitespace),
                }
        };
        if !blocked {
            match self.whole(&b, &c) {
                (Judgement::Same, used) => {
                    if count {
                        self.count(&used.into_iter().collect::<Vec<_>>());
                    }
                    return Judgement::Same;
                }
                (Judgement::Different(why), _) => return Judgement::Different(why),
                _ => {}
            }
        }
        if blocked || unresolved(baseline, candidate, named) {
            return if self.independent || blocked {
                Judgement::Unresolved
            } else {
                Judgement::Unknown
            };
        }
        // Piece by piece.
        let (pieces_b, pieces_c) = (pieces(baseline), pieces(candidate));
        if pieces_b.len() != pieces_c.len() || pieces_b.len() < 2 {
            return Judgement::Unknown;
        }
        let mut used = Vec::new();
        let (mut same, mut open) = (0usize, 0usize);
        for (x, y) in pieces_b.iter().zip(&pieces_c) {
            if x == y {
                continue;
            }
            if !word(x) || !word(y) {
                return Judgement::Unknown;
            }
            let (xv, yv) = (Value::String(x.to_string()), Value::String(y.to_string()));
            if self.blocked_b.contains(&format!("s:{x}")) || self.blocked_c.contains(&format!("s:{y}")) {
                open += 1;
                continue;
            }
            match self.whole(&xv, &yv) {
                (Judgement::Same, index) => {
                    same += 1;
                    used.extend(index);
                }
                (Judgement::Different(why), _) => return Judgement::Different(why),
                _ if unresolved(x, y, false) => open += 1,
                _ => return Judgement::Unknown,
            }
        }
        if open > 0 {
            Judgement::Unresolved
        } else if same > 0 {
            if count {
                self.count(&used);
            }
            Judgement::Same
        } else {
            Judgement::Unknown
        }
    }

    /// What to do with an identifier that a request, written with the baseline's identifiers,
    /// names: send the candidate its own (`Counterpart`, with the pair's label), say that it
    /// cannot be known which resource is meant there (`Unresolved`), or send it as written.
    pub fn resolve(&self, written: &str) -> Resolution {
        for key in [format!("s:{written}"), format!("n:{written}")] {
            // A resource that, by its declared key, the candidate does not have: the request
            // is sent as written, and the candidate's "not found" is a finding.
            if self.only_b.contains(&key) {
                return Resolution::AsWritten;
            }
            if self.blocked_b.contains(&key) || self.generated_b.contains(&key) {
                return Resolution::Unresolved;
            }
            if let Some(&index) = self.forward.get(&key) {
                if index == SHARED {
                    return Resolution::AsWritten;
                }
                let mapping = &self.mappings[index];
                let counterpart = match &mapping.candidate {
                    Value::String(text) => text.clone(),
                    other => other.to_string(),
                };
                if let Some(counter) = self.uses.get(index) {
                    counter.fetch_add(1, Ordering::Relaxed);
                }
                return Resolution::Counterpart(counterpart, mapping.label.clone());
            }
        }
        Resolution::AsWritten
    }

    /// Whether an identifier is known, by a declared key, to exist on its side only.
    pub fn only_here(&self, value: &Value, baseline_side: bool) -> bool {
        key_of(value).is_some_and(|k| {
            if baseline_side {
                self.only_b.contains(&k)
            } else {
                self.only_c.contains(&k)
            }
        })
    }

    /// The candidate's form of a baseline identifier, for matching list elements by key.
    pub fn counterpart(&self, baseline: &Value) -> Option<&Value> {
        let index = *self.forward.get(&key_of(baseline)?)?;
        (index != SHARED).then(|| &self.mappings[index].candidate)
    }

    /// The baseline's form of a candidate identifier, where a pair is established for it.
    pub fn counterpart_of(&self, candidate: &Value) -> Option<&Value> {
        let index = *self.backward.get(&key_of(candidate)?)?;
        (index != SHARED).then(|| &self.mappings[index].baseline)
    }

    pub fn report(&self) -> IdentityReport {
        let mut mappings: Vec<Mapping> = self
            .mappings
            .iter()
            .zip(&self.uses)
            .map(|(m, uses)| Mapping {
                applied: uses.load(Ordering::Relaxed),
                ..m.clone()
            })
            .collect();
        let total = mappings.len();
        // The ones that decided something first.
        mappings.sort_by_key(|m| std::cmp::Reverse(m.applied > 0));
        mappings.truncate(REPORTED_MAPPINGS);
        IdentityReport {
            environments: if self.independent { "independent" } else { "shared" }.to_string(),
            basis: self.basis.clone(),
            requests: self.requests,
            shared: self.shared,
            mappings,
            mappings_total: total,
            ambiguous: self.ambiguous.clone(),
            conflicts: self.conflicts.clone(),
            proposals: self.proposals.clone(),
            problems: self.problems.clone(),
            only_in_baseline: self.only_in_baseline,
            only_in_candidate: self.only_in_candidate,
            unresolved_scenarios: 0,
        }
    }
}

fn word(piece: &str) -> bool {
    piece.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Splits a string into runs of identifier characters and runs of everything else.
fn pieces(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut previous: Option<bool> = None;
    for (at, c) in text.char_indices() {
        let kind = c.is_ascii_alphanumeric() || c == '-' || c == '_';
        if previous.is_some_and(|p| p != kind) {
            out.push(&text[start..at]);
            start = at;
        }
        previous = Some(kind);
    }
    if start < text.len() {
        out.push(&text[start..]);
    }
    out
}

// ───────────────────────────── building it ─────────────────────────────

/// One place where the same kind of resource was seen in both environments: a list, or a
/// single object, at the same location in the answers to the same request.
#[derive(Debug, Clone)]
struct Collection {
    source: String,
    path: String,
    id_field: String,
    baseline: Vec<Map<String, Value>>,
    candidate: Vec<Map<String, Value>>,
    /// A list of resources, as opposed to one object.
    list: bool,
    /// The declared natural key, when this came from `identity.resources`.
    key: Option<Vec<String>>,
    name: Option<String>,
}

/// Members that identify a resource by meaning. `name` and `title` are deliberately absent:
/// a name is content, and identifies only when the whole content is unique.
const SEMANTIC_KEYS: [&str; 8] = ["email", "username", "login", "slug", "handle", "code", "sku", "key"];

pub struct Builder<'a> {
    /// Member names whose values are redacted from reports. They are not shown in a label
    /// or used as the visible reason for a pair either.
    sensitive: &'a (dyn Fn(&str) -> bool + Sync),
    config: Identity,
    map: IdentityMap,
    collections: Vec<Collection>,
    labels: HashSet<String>,
}

impl<'a> Builder<'a> {
    pub fn new(config: &Identity, sensitive: &'a (dyn Fn(&str) -> bool + Sync)) -> Self {
        let mut builder = Builder {
            sensitive,
            config: config.clone(),
            map: IdentityMap {
                fields: config.fields.clone(),
                ..IdentityMap::default()
            },
            collections: Vec::new(),
            labels: HashSet::new(),
        };
        for (index, entry) in config.map.iter().enumerate() {
            let label = entry.name.clone().unwrap_or_else(|| format!("mapping {}", index + 1));
            builder.pair(
                &entry.baseline,
                &entry.candidate,
                label,
                Evidence::Explicit,
                "stated in `identity.map`".to_string(),
                None,
            );
        }
        builder
    }

    /// Environment variables of the same name: each environment's own value for the same thing.
    pub fn variables(&mut self, baseline: &IndexMap<String, Value>, candidate: &IndexMap<String, Value>) {
        if !self.config.variables {
            return;
        }
        for (name, b) in baseline {
            let Some(c) = candidate.get(name) else { continue };
            if b == c || !scalar(b) || !scalar(c) || (self.sensitive)(name) {
                continue;
            }
            self.pair(
                b,
                c,
                format!("variable {name}"),
                Evidence::Variable,
                format!("each environment's value of the variable `{name}`"),
                None,
            );
        }
    }

    pub fn note_request(&mut self) {
        self.map.requests += 1;
    }

    pub fn problem(&mut self, text: String) {
        if self.map.problems.len() < 20 {
            self.map.problems.push(text);
        }
    }

    fn unique_label(&mut self, wanted: String) -> String {
        let mut label = wanted.clone();
        let mut n = 2;
        while !self.labels.insert(label.clone()) {
            label = format!("{wanted} ({n})");
            n += 1;
        }
        label
    }

    /// Records a pair, unless it contradicts one already recorded: then neither stands.
    fn pair(
        &mut self,
        baseline: &Value,
        candidate: &Value,
        label: String,
        evidence: Evidence,
        basis: String,
        source: Option<String>,
    ) -> bool {
        let (Some(kb), Some(kc)) = (key_of(baseline), key_of(candidate)) else {
            return false;
        };
        if self.map.blocked_b.contains(&kb) || self.map.blocked_c.contains(&kc) {
            return false;
        }
        let existing_b = self.map.forward.get(&kb).copied();
        let existing_c = self.map.backward.get(&kc).copied();
        let agrees = |index: Option<usize>| match index {
            None => true,
            Some(SHARED) => baseline == candidate,
            Some(i) => self.map.mappings[i].baseline == *baseline && self.map.mappings[i].candidate == *candidate,
        };
        if !agrees(existing_b) || !agrees(existing_c) {
            self.conflict(baseline, candidate, existing_b, existing_c, &label);
            return false;
        }
        if existing_b.is_some() || existing_c.is_some() {
            return false; // already known, by the same pairing
        }
        if baseline == candidate {
            self.map.forward.insert(kb, SHARED);
            self.map.backward.insert(kc, SHARED);
            self.map.shared += 1;
            return true;
        }
        if self.map.mappings.len() >= MAX_MAPPINGS {
            return false;
        }
        let label = self.unique_label(label);
        let index = self.map.mappings.len();
        self.map.mappings.push(Mapping {
            label,
            baseline: baseline.clone(),
            candidate: candidate.clone(),
            evidence,
            basis,
            source,
            applied: 0,
        });
        self.map.uses.push(AtomicUsize::new(0));
        self.map.forward.insert(kb, index);
        self.map.backward.insert(kc, index);
        true
    }

    fn conflict(&mut self, baseline: &Value, candidate: &Value, existing_b: Option<usize>, existing_c: Option<usize>, label: &str) {
        let mut retire = Vec::new();
        if let Some(index) = existing_b {
            let claimed = if index == SHARED {
                baseline.clone()
            } else {
                self.map.mappings[index].candidate.clone()
            };
            if claimed != *candidate {
                self.map.conflicts.push(Conflict {
                    value: baseline.clone(),
                    side: "baseline".to_string(),
                    claims: vec![claimed, candidate.clone()],
                    explanation: format!(
                        "{} and {label} both claim this baseline identifier; it is paired with neither",
                        self.map.label(index)
                    ),
                });
                retire.push(index);
            }
        }
        if let Some(index) = existing_c {
            let claimed = if index == SHARED {
                candidate.clone()
            } else {
                self.map.mappings[index].baseline.clone()
            };
            if claimed != *baseline {
                self.map.conflicts.push(Conflict {
                    value: candidate.clone(),
                    side: "candidate".to_string(),
                    claims: vec![claimed, baseline.clone()],
                    explanation: format!(
                        "{} and {label} both claim this candidate identifier; it is paired with neither",
                        self.map.label(index)
                    ),
                });
                retire.push(index);
            }
        }
        for value in [key_of(baseline)].into_iter().flatten() {
            self.map.blocked_b.insert(value);
        }
        for value in [key_of(candidate)].into_iter().flatten() {
            self.map.blocked_c.insert(value);
        }
        for index in retire {
            // The earlier pairing no longer stands either.
            let gone: Vec<String> = self
                .map
                .forward
                .iter()
                .filter(|(_, i)| **i == index)
                .map(|(k, _)| k.clone())
                .collect();
            for key in gone {
                if index != SHARED || key_of(baseline).as_deref() == Some(&key) || key_of(candidate).as_deref() == Some(&key) {
                    self.map.forward.remove(&key);
                    self.map.blocked_b.insert(key);
                }
            }
            let gone: Vec<String> = self
                .map
                .backward
                .iter()
                .filter(|(_, i)| **i == index)
                .map(|(k, _)| k.clone())
                .collect();
            for key in gone {
                if index != SHARED || key_of(baseline).as_deref() == Some(&key) || key_of(candidate).as_deref() == Some(&key) {
                    self.map.backward.remove(&key);
                    self.map.blocked_c.insert(key);
                }
            }
            if index != SHARED {
                self.map.mappings[index].basis = format!("withdrawn: {}", self.map.mappings[index].basis);
            }
        }
    }

    /// Takes the two answers to one read-only request and remembers every place in them where
    /// resources with identifiers appear on both sides.
    pub fn observe(&mut self, source: &str, baseline: &Value, candidate: &Value) {
        let fields = self.config.fields.clone();
        let mut found = Vec::new();
        let mut problems = Vec::new();
        // How many resources the request lists: the answer itself, or its one list member.
        let length = |doc: &Value| match doc {
            Value::Array(items) => Some(items.len()),
            Value::Object(members) => {
                let mut lists = members.values().filter_map(Value::as_array);
                match (lists.next(), lists.next()) {
                    (Some(only), None) => Some(only.len()),
                    _ => None,
                }
            }
            _ => None,
        };
        if let (Some(b), Some(c)) = (length(baseline), length(candidate)) {
            self.map.listed.insert(source.to_string(), (b, c));
        }
        collect(
            source,
            &mut String::from("$"),
            baseline,
            candidate,
            &fields,
            0,
            &mut found,
            &mut problems,
        );
        self.collections.extend(found);
        for problem in problems {
            self.problem(problem);
        }
    }

    /// The same, for a resource with a declared natural key.
    pub fn observe_rule(&mut self, rule: &ResourceRule, baseline: &Value, candidate: &Value) -> Result<(), String> {
        let source = rule.request.clone();
        let locate = |doc: &Value| -> Option<Vec<Map<String, Value>>> {
            let at = match &rule.items {
                Some(path) => lookup(doc, path.trim_start_matches('$').trim_start_matches('.'))?,
                None => first_list(doc)?,
            };
            match at {
                Value::Array(items) => Some(items.iter().filter_map(|v| v.as_object().cloned()).collect()),
                Value::Object(one) => Some(vec![one.clone()]),
                _ => None,
            }
        };
        let (Some(b), Some(c)) = (locate(baseline), locate(candidate)) else {
            return Err(format!(
                "`identity.resources` entry `{}`: no list of resources was found in the answer to `{}`{}",
                rule.name,
                rule.request,
                rule.items.as_ref().map(|p| format!(" at `{p}`")).unwrap_or_default()
            ));
        };
        let id_field = match &rule.id {
            Some(field) => field.clone(),
            None => match id_member_of(&b.iter().chain(&c).cloned().collect::<Vec<_>>(), &self.config.fields) {
                Ok(Some(field)) => field,
                Err((first, second)) => {
                    return Err(format!(
                        "`identity.resources` entry `{}`: the resources have both `{first}` and `{second}`, which differ only in capitals; say which identifies them with `id`",
                        rule.name
                    ))
                }
                Ok(None) => {
                    return Err(format!(
                        "`identity.resources` entry `{}`: the resources have none of the identifier members {:?}; name it with `id`",
                        rule.name, self.config.fields
                    ))
                }
            },
        };
        self.collections.push(Collection {
            source,
            path: rule.items.clone().unwrap_or_else(|| "$".to_string()),
            id_field,
            baseline: b,
            candidate: c,
            list: true,
            key: Some(rule.key.clone()),
            name: Some(rule.name.clone()),
        });
        Ok(())
    }

    pub fn finish(mut self) -> IdentityMap {
        let collections = std::mem::take(&mut self.collections);
        let id = |item: &Map<String, Value>, field: &str| item.get(field).filter(|v| scalar(v)).cloned();

        // Identifiers that are literally the same string on both sides are the same resource.
        // Numbers are not assumed to be: `1` is the first row of anything.
        for collection in &collections {
            let theirs: HashSet<String> = collection
                .candidate
                .iter()
                .filter_map(|item| id(item, &collection.id_field))
                .filter(Value::is_string)
                .filter_map(|v| key_of(&v))
                .collect();
            for item in &collection.baseline {
                if let Some(value) = id(item, &collection.id_field).filter(Value::is_string) {
                    if key_of(&value).is_some_and(|k| theirs.contains(&k)) {
                        self.pair(&value, &value, String::new(), Evidence::Content, String::new(), None);
                    }
                }
            }
        }

        // Declared natural keys. More than once, because a key may include a reference to
        // another resource (`[name, role]`), which is the same on both sides only once that
        // resource has been paired.
        for _round in 0..4 {
            let before = self.map.mappings.len() + self.map.shared;
            for collection in collections.iter().filter(|c| c.key.is_some()) {
                let key = collection.key.clone().unwrap_or_default();
                let name = collection.name.clone().unwrap_or_default();
                let forward = self.map.forward.clone();
                let mappings: Vec<Value> = self.map.mappings.iter().map(|m| m.candidate.clone()).collect();
                let tuple = |item: &Map<String, Value>, baseline_side: bool| -> Option<String> {
                    let parts: Option<Vec<String>> = key
                        .iter()
                        .map(|member| {
                            lookup(&Value::Object(item.clone()), member).filter(|v| !v.is_null()).map(|v| {
                                // A baseline reference is read as its candidate counterpart.
                                let v = baseline_side
                                    .then(|| {
                                        key_of(v)
                                            .and_then(|k| forward.get(&k).copied())
                                            .filter(|i| *i != SHARED)
                                            .map(|i| &mappings[i])
                                    })
                                    .flatten()
                                    .unwrap_or(v);
                                match v {
                                    Value::String(text) => text.clone(),
                                    other => other.to_string(),
                                }
                            })
                        })
                        .collect();
                    parts.map(|p| p.join("\u{1f}"))
                };
                let index = |items: &[Map<String, Value>], baseline_side: bool| {
                    let mut by_key: BTreeMap<String, Vec<usize>> = BTreeMap::new();
                    for (i, item) in items.iter().enumerate() {
                        if let Some(k) = tuple(item, baseline_side) {
                            by_key.entry(k).or_default().push(i);
                        }
                    }
                    by_key
                };
                let (by_b, by_c) = (index(&collection.baseline, true), index(&collection.candidate, false));
                for (k, at_b) in &by_b {
                    let Some(at_c) = by_c.get(k) else { continue };
                    // A key made of members that are redacted identifies the resource without being shown.
                    let shown = if key
                        .iter()
                        .any(|member| (self.sensitive)(member.rsplit('.').next().unwrap_or(member)))
                    {
                        crate::redact::REDACTED.to_string()
                    } else {
                        k.replace('\u{1f}', ", ")
                    };
                    if at_b.len() > 1 || at_c.len() > 1 {
                        let already = self
                            .map
                            .ambiguous
                            .iter()
                            .any(|a| a.source == collection.source && a.shared.ends_with(&format!("= {shown}")));
                        if already {
                            continue;
                        }
                        self.map.ambiguous.push(Ambiguity {
                            source: collection.source.clone(),
                            path: collection.path.clone(),
                            shared: format!("the natural key {} = {shown}", key.join(", ")),
                            baseline: at_b.len(),
                            candidate: at_c.len(),
                        });
                        continue;
                    }
                    let (Some(b), Some(c)) = (
                        id(&collection.baseline[at_b[0]], &collection.id_field),
                        id(&collection.candidate[at_c[0]], &collection.id_field),
                    ) else {
                        continue;
                    };
                    self.pair(
                        &b,
                        &c,
                        format!("{name}[{}={shown}]", key.join(",")),
                        Evidence::NaturalKey,
                        format!("natural key {} = {shown}", key.join(", ")),
                        Some(collection.source.clone()),
                    );
                }
            }
            if self.map.mappings.len() + self.map.shared == before {
                break;
            }
        }

        // A resource whose declared key has no partner on the other side exists on one side only.
        for collection in collections.iter().filter(|c| c.key.is_some()) {
            let key = collection.key.clone().unwrap_or_default();
            let complete = |item: &Map<String, Value>| {
                key.iter()
                    .all(|member| lookup(&Value::Object(item.clone()), member).is_some_and(|v| !v.is_null()))
            };
            for (items, known, blocked, baseline_side) in [
                (&collection.baseline, &self.map.forward, &self.map.blocked_b, true),
                (&collection.candidate, &self.map.backward, &self.map.blocked_c, false),
            ] {
                let alone: Vec<String> = items
                    .iter()
                    .filter(|item| complete(item))
                    .filter_map(|item| id(item, &collection.id_field).and_then(|v| key_of(&v)))
                    .filter(|k| !known.contains_key(k) && !blocked.contains(k))
                    .collect();
                // Not when the key was ambiguous on this side: then nothing is known.
                let ambiguous = self.map.ambiguous.iter().any(|a| a.source == collection.source);
                if !ambiguous {
                    if baseline_side {
                        self.map.only_in_baseline += alone.len();
                        self.map.only_b.extend(alone);
                    } else {
                        self.map.only_in_candidate += alone.len();
                        self.map.only_c.extend(alone);
                    }
                }
            }
        }

        // Everything else is not paired. Resources that look alike are not thereby the same
        // resource. What would pair them, if a person declared it, is proposed.
        // A list whose two sides have no identifier in common holds identifiers each environment
        // generated for itself. What is unpaired among them is unknown, not changed.
        for collection in collections.iter().filter(|c| c.list) {
            let ids = |items: &[Map<String, Value>]| -> Vec<String> {
                items
                    .iter()
                    .filter_map(|item| id(item, &collection.id_field))
                    .filter(Value::is_string)
                    .filter_map(|v| key_of(&v))
                    .collect()
            };
            let (b, c) = (ids(&collection.baseline), ids(&collection.candidate));
            if b.is_empty() || c.is_empty() || b.len() != collection.baseline.len() || b.iter().any(|x| c.contains(x)) {
                continue;
            }
            self.map.generated_b.extend(
                b.into_iter()
                    .filter(|k| !self.map.forward.contains_key(k) && !self.map.only_b.contains(k)),
            );
            self.map.generated_c.extend(
                c.into_iter()
                    .filter(|k| !self.map.backward.contains_key(k) && !self.map.only_c.contains(k)),
            );
        }
        for collection in collections.iter().filter(|c| c.list) {
            let numbers = |items: &[Map<String, Value>]| -> HashSet<String> {
                items
                    .iter()
                    .filter_map(|item| id(item, &collection.id_field))
                    .filter(Value::is_number)
                    .filter_map(|v| key_of(&v))
                    .collect()
            };
            let (b, c) = (numbers(&collection.baseline), numbers(&collection.candidate));
            self.map.common_numbers.extend(b.intersection(&c).cloned());
        }
        // A further identifier on a resource that is already established to be the same one:
        // `stock_id` on stock entry 4, a different value in each environment. It is paired
        // with its counterpart only on corroborated, consistent evidence: the same pair in at
        // least two different requests, and never two counterparts for one value. Anything
        // less is left unknown, not guessed and not called a change.
        {
            struct Seen {
                baseline: Value,
                candidate: Value,
                member: String,
                resource: String,
                sources: HashSet<String>,
            }
            let mut seen: IndexMap<(String, String), Seen> = IndexMap::new();
            for collection in &collections {
                for b in &collection.baseline {
                    let Some(own) = id(b, &collection.id_field) else { continue };
                    let Some(own_key) = key_of(&own) else { continue };
                    if self.map.only_b.contains(&own_key)
                        || self.map.blocked_b.contains(&own_key)
                        || self.map.generated_b.contains(&own_key)
                    {
                        continue;
                    }
                    let wanted = match self.map.forward.get(&own_key) {
                        Some(&index) if index != SHARED => self.map.mappings[index].candidate.clone(),
                        _ => own.clone(),
                    };
                    let Some(c) = collection
                        .candidate
                        .iter()
                        .find(|c| id(c, &collection.id_field).as_ref() == Some(&wanted))
                    else {
                        continue;
                    };
                    for (member, x) in b {
                        if *member == collection.id_field || !identifier_named(member, &self.config.fields) || (self.sensitive)(member) {
                            continue;
                        }
                        let (Some(xs), Some(ys)) = (x.as_str(), c.get(member).and_then(Value::as_str)) else {
                            continue;
                        };
                        if xs == ys || xs.is_empty() || ys.is_empty() {
                            continue;
                        }
                        seen.entry((format!("s:{xs}"), format!("s:{ys}")))
                            .or_insert_with(|| Seen {
                                baseline: x.clone(),
                                candidate: Value::String(ys.to_string()),
                                member: member.clone(),
                                resource: Self::resource_name(collection),
                                sources: HashSet::new(),
                            })
                            .sources
                            .insert(collection.source.clone());
                    }
                }
            }
            let mut counterparts_b: HashMap<&str, HashSet<&str>> = HashMap::new();
            let mut counterparts_c: HashMap<&str, HashSet<&str>> = HashMap::new();
            for (b, c) in seen.keys() {
                counterparts_b.entry(b).or_default().insert(c);
                counterparts_c.entry(c).or_default().insert(b);
            }
            let mut establish = Vec::new();
            for ((b, c), found) in &seen {
                let consistent = counterparts_b[b.as_str()].len() == 1 && counterparts_c[c.as_str()].len() == 1;
                let known = self.map.forward.contains_key(b) || self.map.backward.contains_key(c);
                if consistent && found.sources.len() >= 2 && !known {
                    establish.push((
                        found.baseline.clone(),
                        found.candidate.clone(),
                        found.member.clone(),
                        found.resource.clone(),
                        found.sources.len(),
                    ));
                } else if !known {
                    // Seen once, or with two counterparts: nothing is established about it.
                    self.map.generated_b.insert(b.clone());
                    self.map.generated_c.insert(c.clone());
                }
            }
            for (baseline, candidate, member, resource, sources) in establish {
                let shown = baseline.as_str().unwrap_or_default().chars().take(24).collect::<String>();
                self.pair(
                    &baseline,
                    &candidate,
                    format!("{resource}.{member}[{shown}]"),
                    Evidence::Derived,
                    format!("`{member}` of a resource that is the same one in both environments, with this counterpart in {sources} different requests and no other"),
                    None,
                );
            }
        }
        let declared: HashSet<&str> = collections.iter().filter(|c| c.key.is_some()).map(|c| c.source.as_str()).collect();
        for collection in collections
            .iter()
            .filter(|c| c.key.is_none() && !declared.contains(c.source.as_str()))
        {
            self.propose(collection);
        }

        // Independent or shared?
        let established = self
            .map
            .mappings
            .iter()
            .filter(|m| m.evidence != Evidence::Variable && m.evidence != Evidence::Derived && !m.basis.starts_with("withdrawn"))
            .count();
        let differing = collections.iter().any(|collection| {
            let unpaired = |items: &[Map<String, Value>], known: &HashMap<String, usize>| {
                items
                    .iter()
                    .filter_map(|item| id(item, &collection.id_field))
                    .filter(|v| v.as_str().is_some_and(|s| shape(s).is_some()))
                    .any(|v| key_of(&v).is_some_and(|k| !known.contains_key(&k)))
            };
            unpaired(&collection.baseline, &self.map.forward) && unpaired(&collection.candidate, &self.map.backward)
        });
        let (independent, basis) = match self.config.environments {
            IdentitySpaces::Independent => (true, "set by `identity.environments: independent`".to_string()),
            IdentitySpaces::Shared => (false, "set by `identity.environments: shared`".to_string()),
            IdentitySpaces::Auto if established > 0 => (
                true,
                format!(
                    "{established} {} found under a different identifier in each environment",
                    if established == 1 { "resource was" } else { "resources were" }
                ),
            ),
            IdentitySpaces::Auto if differing && self.map.shared == 0 => (
                true,
                "the resources found in the two environments have no identifier in common".to_string(),
            ),
            IdentitySpaces::Auto if self.map.requests == 0 => (
                false,
                "nothing was looked up, so identifiers are compared as plain values".to_string(),
            ),
            IdentitySpaces::Auto => (
                false,
                format!(
                    "no resource was found under a different identifier in each environment ({} identical in both)",
                    self.map.shared
                ),
            ),
        };
        self.map.independent = independent;
        self.map.basis = basis;
        // What each list holds in both environments, for requests that need an item that exists.
        for collection in &collections {
            // The list itself, not something nested in one of its members.
            if collection.path.matches('.').count() > 1 || self.map.existing.contains_key(&collection.source) {
                continue;
            }
            let items: Vec<(Map<String, Value>, Map<String, Value>)> = collection
                .baseline
                .iter()
                .filter_map(|item| {
                    let own = id(item, &collection.id_field)?;
                    let wanted = match self.map.forward.get(&key_of(&own)?) {
                        Some(&index) if index != SHARED => self.map.mappings[index].candidate.clone(),
                        _ => own,
                    };
                    let other = collection
                        .candidate
                        .iter()
                        .find(|c| id(c, &collection.id_field).is_some_and(|theirs| key_of(&theirs) == key_of(&wanted)))?;
                    Some((item.clone(), other.clone()))
                })
                .take(3)
                .collect();
            if !items.is_empty() {
                self.map
                    .existing_items
                    .insert(collection.source.clone(), (collection.id_field.clone(), items));
                self.map.unpaired.remove(&collection.source);
            } else if collection.list && !collection.baseline.is_empty() && !collection.candidate.is_empty() {
                self.map.unpaired.insert(collection.source.clone());
            }
            let theirs: HashSet<String> = collection
                .candidate
                .iter()
                .filter_map(|item| id(item, &collection.id_field))
                .filter_map(|v| key_of(&v))
                .collect();
            let found: Vec<(Value, Value)> = collection
                .baseline
                .iter()
                .filter_map(|item| id(item, &collection.id_field))
                .filter_map(|b| {
                    // A declared or stated pair; failing that, an identifier present on both
                    // sides. The second says nothing about being the same resource: it is
                    // only an item that exists in both, which is all a read of one item needs.
                    let c = match self.map.forward.get(&key_of(&b)?) {
                        Some(&index) if index != SHARED => self.map.mappings[index].candidate.clone(),
                        _ => b.clone(),
                    };
                    key_of(&c).is_some_and(|k| theirs.contains(&k)).then_some((b, c))
                })
                .take(3)
                .collect();
            if !found.is_empty() {
                self.map.existing.insert(collection.source.clone(), found);
            }
        }
        self.map
    }

    #[allow(clippy::type_complexity)]
    fn unpaired<'c>(&self, collection: &'c Collection) -> (Vec<&'c Map<String, Value>>, Vec<&'c Map<String, Value>>) {
        let open = |items: &'c [Map<String, Value>], known: &HashMap<String, usize>, blocked: &HashSet<String>| {
            items
                .iter()
                .filter(|item| {
                    item.get(&collection.id_field)
                        .and_then(key_of)
                        .is_some_and(|k| !known.contains_key(&k) && !blocked.contains(&k))
                })
                .collect::<Vec<_>>()
        };
        (
            open(&collection.baseline, &self.map.forward, &self.map.blocked_b),
            open(&collection.candidate, &self.map.backward, &self.map.blocked_c),
        )
    }

    fn resource_name(collection: &Collection) -> String {
        if let Some(name) = &collection.name {
            return name.clone();
        }
        let path = collection.source.split_whitespace().last().unwrap_or_default();
        let path = path.split('?').next().unwrap_or_default();
        let segment = path
            .split('/')
            .rfind(|s| !s.is_empty() && shape(s).is_none() && !s.chars().all(|c| c.is_ascii_digit()))
            .unwrap_or("resource");
        let inner = collection
            .path
            .rsplit('.')
            .next()
            .filter(|p| *p != "$" && *p != "data" && *p != "items" && *p != "results");
        match inner {
            Some(member) if collection.path.matches('.').count() > 1 || !collection.path.ends_with("data") => {
                format!("{segment}.{}", member.trim_end_matches("[*]"))
            }
            _ => segment.to_string(),
        }
    }

    /// A member that would pair the unpaired resources of a list if a person declared it as
    /// their natural key: present on every resource, unique in the list on both sides, and
    /// equal for at least one resource on each side whose identifiers differ.
    fn propose(&mut self, collection: &Collection) {
        let (open_b, open_c) = self.unpaired(collection);
        let common = open_b.len().min(open_c.len());
        self.map.only_in_baseline += open_b.len() - common;
        self.map.only_in_candidate += open_c.len() - common;
        // One object is no basis for a key: anything is unique in a list of one.
        if open_b.is_empty() || open_c.is_empty() || collection.baseline.len() < 2 || collection.candidate.len() < 2 {
            return;
        }
        let text = |item: &Map<String, Value>, field: &str| {
            item.get(field)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && shape(s).is_none())
                .map(str::to_string)
        };
        let unique = |items: &[Map<String, Value>], field: &str| {
            let mut seen = HashSet::new();
            items.iter().all(|item| text(item, field).is_some_and(|v| seen.insert(v)))
        };
        let name = Self::resource_name(collection);
        let found = SEMANTIC_KEYS.iter().chain(&["name", "title"]).copied().find_map(|field| {
            if (self.sensitive)(field) || !unique(&collection.baseline, field) || !unique(&collection.candidate, field) {
                return None;
            }
            // Only resources whose identifiers actually differ need a key to be paired.
            let pairs = open_b
                .iter()
                .filter(|b| {
                    open_c
                        .iter()
                        .any(|c| text(c, field) == text(b, field) && c.get(&collection.id_field) != b.get(&collection.id_field))
                })
                .count();
            (pairs > 0).then(|| KeyProposal {
                resource: name.clone(),
                request: collection.source.clone(),
                id: collection.id_field.clone(),
                key: field.to_string(),
                pairs,
                baseline: collection.baseline.len(),
                candidate: collection.candidate.len(),
            })
        });
        match found {
            Some(proposal) => {
                if !self.map.proposals.iter().any(|p| p.request == proposal.request && p.key == proposal.key) {
                    self.map.proposals.push(proposal);
                }
            }
            None => self.map.ambiguous.push(Ambiguity {
                source: collection.source.clone(),
                path: collection.path.clone(),
                shared: "no member that is present on every resource and unique in the list on both sides; state the pairs under `identity.map`, or declare a key of several members".to_string(),
                baseline: open_b.len(),
                candidate: open_c.len(),
            }),
        }
    }
}

fn lookup<'a>(doc: &'a Value, dotted: &str) -> Option<&'a Value> {
    if dotted.is_empty() {
        return Some(doc);
    }
    dotted.split('.').try_fold(doc, |at, member| at.get(member.trim_end_matches("[*]")))
}

fn first_list(doc: &Value) -> Option<&Value> {
    match doc {
        Value::Array(items) if items.iter().any(Value::is_object) => Some(doc),
        Value::Object(members) => members
            .values()
            .find(|v| matches!(v, Value::Array(items) if items.iter().any(Value::is_object))),
        _ => None,
    }
}

#[allow(clippy::too_many_arguments)]
fn collect(
    source: &str,
    path: &mut String,
    baseline: &Value,
    candidate: &Value,
    fields: &[String],
    depth: usize,
    out: &mut Vec<Collection>,
    problems: &mut Vec<String>,
) {
    if depth > 6 {
        return;
    }
    match (baseline, candidate) {
        (Value::Array(b), Value::Array(c)) => {
            let objects = |items: &[Value]| -> Vec<Map<String, Value>> { items.iter().filter_map(|v| v.as_object().cloned()).collect() };
            let (b, c) = (objects(b), objects(c));
            let all: Vec<Map<String, Value>> = b.iter().chain(&c).cloned().collect();
            let member = id_member_of(&all, fields);
            if let Err((first, second)) = &member {
                problems.push(format!(
                    "`{source}` at `{path}`: resources have both `{first}` and `{second}`, which differ only in capitals, so it is not known which identifies them; name it under `identity.resources`"
                ));
            }
            if let Ok(Some(field)) = member {
                out.push(Collection {
                    source: source.to_string(),
                    path: path.clone(),
                    id_field: field,
                    baseline: b,
                    candidate: c,
                    list: true,
                    key: None,
                    name: None,
                });
            }
        }
        (Value::Object(b), Value::Object(c)) => {
            // The same member, in the same spelling, on both sides.
            let member = id_member(b, fields)
                .ok()
                .flatten()
                .filter(|field| c.get(*field).is_some_and(scalar));
            if let Some(field) = member {
                out.push(Collection {
                    source: source.to_string(),
                    path: path.clone(),
                    id_field: field.to_string(),
                    baseline: vec![b.clone()],
                    candidate: vec![c.clone()],
                    list: false,
                    key: None,
                    name: None,
                });
            }
            for (key, bv) in b {
                if let Some(cv) = c.get(key) {
                    let length = path.len();
                    path.push('.');
                    path.push_str(key);
                    collect(source, path, bv, cv, fields, depth + 1, out, problems);
                    path.truncate(length);
                }
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn built(config: &Identity, answers: &[(&str, Value, Value)]) -> IdentityMap {
        let mut builder = Builder::new(config, &|_| false);
        for (source, b, c) in answers {
            builder.note_request();
            // A request named by a declared resource is read as that resource.
            match config.resources.iter().find(|r| r.request == *source) {
                Some(rule) => builder.observe_rule(rule, b, c).unwrap(),
                None => builder.observe(source, b, c),
            }
        }
        builder.finish()
    }

    fn keyed(resources: &[(&str, &str, &[&str])]) -> Identity {
        let mut config = Identity::default();
        for (name, request, key) in resources {
            config.resources.push(ResourceRule {
                name: name.to_string(),
                request: request.to_string(),
                items: None,
                id: None,
                key: key.iter().map(|k| k.to_string()).collect(),
            });
        }
        config
    }

    const A1: &str = "0b0e7c1f-1111-4a6b-9c1d-000000000001";
    const A2: &str = "0b0e7c1f-1111-4a6b-9c1d-000000000002";
    const B1: &str = "9f8e7d6c-2222-4a6b-9c1d-00000000000a";
    const B2: &str = "9f8e7d6c-2222-4a6b-9c1d-00000000000b";

    #[test]
    fn shapes_are_narrow() {
        assert_eq!(shape(A1), Some(Shape::Uuid));
        assert_eq!(shape("01ARZ3NDEKTSV4RRFFQ69G5FAV"), Some(Shape::Ulid));
        assert_eq!(shape("507f1f77bcf86cd799439011"), Some(Shape::ObjectId));
        assert_eq!(shape("usr_2bX9kQ7LmN4p"), Some(Shape::Prefixed));
        for plain in [
            "",
            "admin",
            "2024-01-01",
            "d41d8cd98f00b204e9800998ecf8427e",
            "hello_world",
            "1234567890",
        ] {
            assert_eq!(shape(plain), None, "{plain}");
        }
    }

    #[test]
    fn identifier_names() {
        let fields = default_fields();
        for name in ["id", "ID", "_id", "uuid", "user_id", "userId", "ownerID", "role_ids", "roleIds"] {
            assert!(identifier_named(name, &fields), "{name}");
        }
        for name in ["paid", "valid", "width", "Id3", "grid", "android"] {
            assert!(!identifier_named(name, &fields), "{name}");
        }
    }

    #[test]
    fn a_unique_email_is_proposed_as_a_key_and_pairs_nothing_until_declared() {
        let answers = [(
            "GET /users",
            json!({"data": [{"id": A1, "email": "ada@example.com"}, {"id": A2, "email": "bob@example.com"}]}),
            json!({"data": [{"id": B2, "email": "bob@example.com"}, {"id": B1, "email": "ada@example.com"}]}),
        )];
        let map = built(&Identity::default(), &answers);
        assert!(map.report().mappings.is_empty(), "resemblance pairs nothing");
        assert_eq!(map.judge(&json!(A1), &json!(B1), false, false), Judgement::Unresolved);
        let proposals = map.report().proposals;
        assert_eq!(proposals.len(), 1);
        assert_eq!(
            (proposals[0].key.as_str(), proposals[0].request.as_str(), proposals[0].pairs),
            ("email", "GET /users", 2)
        );

        // Declared, it pairs them, and a reference to the other user is a different resource.
        let map = built(&keyed(&[("users", "GET /users", &["email"])]), &answers);
        assert!(map.independent);
        assert_eq!(map.judge(&json!(A1), &json!(B1), false, false), Judgement::Same);
        assert!(matches!(map.judge(&json!(A1), &json!(B2), false, false), Judgement::Different(_)));
    }

    #[test]
    fn a_name_shared_by_two_resources_pairs_neither() {
        let map = built(
            &Identity::default(),
            &[(
                "GET /roles",
                json!([{"id": A1, "name": "Editor"}, {"id": A2, "name": "Editor"}]),
                json!([{"id": B1, "name": "Editor"}, {"id": B2, "name": "Editor"}]),
            )],
        );
        assert!(map.report().mappings.is_empty());
        assert_eq!(map.ambiguous.len(), 1);
        assert_eq!(map.judge(&json!(A1), &json!(B1), false, false), Judgement::Unresolved);
    }

    #[test]
    fn a_key_may_include_what_a_resource_refers_to() {
        // Two policies with the same name, told apart only by the role each belongs to.
        let map = built(
            &keyed(&[("policies", "GET /policies", &["name", "role"]), ("roles", "GET /roles", &["name"])]),
            &[
                (
                    "GET /policies",
                    json!([{"id": "0b0e7c1f-1111-4a6b-9c1d-0000000000f1", "name": "Default", "role": A1},
                           {"id": "0b0e7c1f-1111-4a6b-9c1d-0000000000f2", "name": "Default", "role": A2}]),
                    json!([{"id": "9f8e7d6c-2222-4a6b-9c1d-0000000000e2", "name": "Default", "role": B2},
                           {"id": "9f8e7d6c-2222-4a6b-9c1d-0000000000e1", "name": "Default", "role": B1}]),
                ),
                (
                    "GET /roles",
                    json!([{"id": A1, "name": "Admin"}, {"id": A2, "name": "Guest"}]),
                    json!([{"id": B1, "name": "Admin"}, {"id": B2, "name": "Guest"}]),
                ),
            ],
        );
        assert_eq!(
            map.judge(
                &json!("0b0e7c1f-1111-4a6b-9c1d-0000000000f1"),
                &json!("9f8e7d6c-2222-4a6b-9c1d-0000000000e1"),
                false,
                false
            ),
            Judgement::Same
        );
        assert!(map.ambiguous.is_empty(), "{:?}", map.ambiguous);
    }

    #[test]
    fn two_claims_on_one_identifier_leave_it_unpaired() {
        let mut config = keyed(&[("users", "GET /users", &["email"])]);
        config.map.push(ExplicitMapping {
            name: Some("stated".into()),
            baseline: json!(A1),
            candidate: json!(B2),
        });
        let map = built(
            &config,
            &[(
                "GET /users",
                json!([{"id": A1, "email": "ada@example.com"}]),
                json!([{"id": B1, "email": "ada@example.com"}]),
            )],
        );
        assert_eq!(map.conflicts.len(), 1, "{:?}", map.conflicts);
        assert_eq!(map.judge(&json!(A1), &json!(B2), false, false), Judgement::Unresolved);
        assert_eq!(map.judge(&json!(A1), &json!(B1), false, false), Judgement::Unresolved);
    }

    /// Found rehearsing the acceptance protocol on Vikunja: its projects have the same numbers
    /// in both installations, and its sessions have identifiers generated at each sign-in.
    /// Whether identifiers are generated per environment is a property of a list, not of the
    /// whole API.
    #[test]
    fn a_list_with_no_identifier_in_common_is_generated_per_environment_whatever_other_lists_share() {
        let map = built(
            &Identity::default(),
            &[
                (
                    "GET /projects",
                    json!([{"id": "p-inbox", "title": "Inbox"}, {"id": "p-launch", "title": "Launch"}]),
                    json!([{"id": "p-inbox", "title": "Inbox"}, {"id": "p-launch", "title": "Launch"}]),
                ),
                (
                    "GET /sessions",
                    json!({"items": [{"id": A1, "device": "cli"}]}),
                    json!({"items": [{"id": B1, "device": "cli"}]}),
                ),
            ],
        );
        assert!(!map.independent, "{}", map.basis);
        // A session identifier against another: nothing is known, and it is not called a change.
        assert_eq!(map.judge(&json!(A1), &json!(B1), false, false), Judgement::Unresolved);
        // A project replaced by another is still a different resource.
        assert!(matches!(
            map.judge(&json!("p-inbox"), &json!("p-launch"), false, false),
            Judgement::Different(_)
        ));
        // Nothing is proposed where nothing differs.
        assert!(
            map.report().proposals.iter().all(|p| p.request != "GET /projects"),
            "{:?}",
            map.report().proposals
        );
    }

    #[test]
    fn a_key_is_proposed_only_for_resources_whose_identifiers_differ() {
        let map = built(
            &Identity::default(),
            &[(
                "GET /labels",
                json!([{"id": 1, "title": "urgent"}, {"id": 2, "title": "blocked"}]),
                json!([{"id": 1, "title": "urgent"}, {"id": 2, "title": "blocked"}]),
            )],
        );
        assert!(map.report().proposals.is_empty(), "{:?}", map.report().proposals);
        // And an item that exists in both, for a request that needs one, is found without any pairing.
        assert_eq!(map.existing("GET /labels"), Some(&(json!(1), json!(1))));
        // Numbers that both lists hold are in use in both environments. One of them replaced
        // by another number, in a member named as an identifier, is a change and not an unknown.
        assert!(matches!(map.judge(&json!(1), &json!(2), true, false), Judgement::Different(_)));
        assert!(matches!(map.judge(&json!(1), &json!(77), true, false), Judgement::Different(_)));
        assert_eq!(
            map.judge(&json!(1), &json!(2), false, false),
            Judgement::Unknown,
            "a count is not an identifier"
        );
    }

    #[test]
    fn identical_identifiers_mean_shared_environments() {
        let map = built(
            &Identity::default(),
            &[(
                "GET /users",
                json!([{"id": A1, "email": "ada@example.com"}]),
                json!([{"id": A1, "email": "ada@example.com"}]),
            )],
        );
        assert!(!map.independent);
        // A different identifier where a known one is expected is a different resource.
        assert!(matches!(map.judge(&json!(A1), &json!(A2), false, false), Judgement::Different(_)));
        assert_eq!(map.judge(&json!(B1), &json!(B2), false, false), Judgement::Unknown);
    }

    #[test]
    fn identifiers_inside_longer_strings() {
        let map = built(
            &keyed(&[("users", "GET /users", &["email"])]),
            &[(
                "GET /users",
                json!([{"id": A1, "email": "ada@example.com"}, {"id": A2, "email": "bob@example.com"}]),
                json!([{"id": B1, "email": "ada@example.com"}, {"id": B2, "email": "bob@example.com"}]),
            )],
        );
        let path = |id: &str| format!("/users/{id}/avatar?size=2");
        assert_eq!(map.judge_text(&path(A1), &path(B1), false, false), Judgement::Same);
        assert!(matches!(
            map.judge_text(&path(A1), &path(B2), false, false),
            Judgement::Different(_)
        ));
        assert_eq!(
            map.judge_text("/users/x/avatar", "/users/y/avatar", false, false),
            Judgement::Unknown
        );
    }

    #[test]
    fn numbers_are_identifiers_only_where_named_as_such() {
        let mut config = Identity::default();
        config.resources.push(ResourceRule {
            name: "users".into(),
            request: "GET /users".into(),
            items: None,
            id: None,
            key: vec!["email".into()],
        });
        let mut builder = Builder::new(&config, &|_| false);
        builder
            .observe_rule(
                &config.resources[0],
                &json!([{"id": 1, "email": "ada@example.com"}, {"id": 2, "email": "bob@example.com"}]),
                &json!([{"id": 7, "email": "bob@example.com"}, {"id": 9, "email": "ada@example.com"}]),
            )
            .unwrap();
        let map = builder.finish();
        assert_eq!(map.judge(&json!(1), &json!(9), true, false), Judgement::Same);
        assert!(matches!(map.judge(&json!(1), &json!(7), true, false), Judgement::Different(_)));
        // A count that happens to be 1 against 9 is not an identifier.
        assert_eq!(map.judge(&json!(1), &json!(9), false, false), Judgement::Unknown);
    }

    /// Acceptance round 1: lists keyed by `ID` were not seen as lists of resources at all.
    #[test]
    fn the_identifier_member_is_found_whatever_its_capitals_and_used_as_written() {
        let answers = [(
            "GET /messages",
            json!({"messages": [{"ID": "40ka1oS5MI1bipocPnDblG", "Subject": "Welcome"}, {"ID": "7Qw2bN8xLm3pRt6yUv9zAc", "Subject": "Invoice"}]}),
            json!({"messages": [{"ID": "6cg8dF3rIL1Yo8CBAa2qkf", "Subject": "Welcome"}, {"ID": "2E6EukALiB51hRxcl4FOWj", "Subject": "Invoice"}]}),
        )];
        let map = built(&Identity::default(), &answers);
        // A list with no identifier in common: generated per environment, so unknown, not changed.
        assert_eq!(
            map.judge(&json!("40ka1oS5MI1bipocPnDblG"), &json!("6cg8dF3rIL1Yo8CBAa2qkf"), false, false),
            Judgement::Unresolved
        );
        assert!(map.report().mappings.is_empty());
        assert_eq!(
            id_member(answers[0].1["messages"][0].as_object().unwrap(), &default_fields()),
            Ok(Some("ID"))
        );
        // Declared, the key pairs them under the member's own spelling.
        let map = built(&keyed(&[("messages", "GET /messages", &["Subject"])]), &answers);
        assert_eq!(
            map.judge(&json!("40ka1oS5MI1bipocPnDblG"), &json!("6cg8dF3rIL1Yo8CBAa2qkf"), false, false),
            Judgement::Same
        );
    }

    /// `id` and `ID` on the same object are two members. Which identifies the resource is not
    /// guessed: the list is not treated as a list of resources, and the report says why.
    #[test]
    fn two_members_that_differ_only_in_capitals_are_an_ambiguity() {
        let object = json!({"id": 1, "ID": "a-1", "name": "x"});
        assert_eq!(
            id_member(object.as_object().unwrap(), &default_fields()),
            Err(("id".to_string(), "ID".to_string()))
        );
        let map = built(
            &Identity::default(),
            &[(
                "GET /things",
                json!([{"id": 1, "ID": "a-1"}, {"id": 2, "ID": "a-2"}]),
                json!([{"id": 1, "ID": "b-1"}, {"id": 2, "ID": "b-2"}]),
            )],
        );
        assert!(
            map.report().problems.iter().any(|p| p.contains("differ only in capitals")),
            "{:?}",
            map.report().problems
        );
        assert!(map.existing("GET /things").is_none());
    }

    /// A second identifier on a resource that is already the same one in both environments is
    /// paired only when two different requests agree on its counterpart, and never when one
    /// value would have two.
    #[test]
    fn a_further_identifier_is_paired_only_on_corroborated_consistent_evidence() {
        let entries = |ids: [&str; 2]| json!([{"id": 1, "stock_id": ids[0], "amount": 3}, {"id": 2, "stock_id": ids[1], "amount": 5}]);
        let (b, c) = (["6b0b623b77adf", "6b0b623b77ae0"], ["6b0b623c64d41", "6b0b623c64d42"]);
        // Two requests agree.
        let map = built(
            &Identity::default(),
            &[
                ("GET /stock", entries(b), entries(c)),
                ("GET /stock/entries", entries(b), entries(c)),
            ],
        );
        assert_eq!(map.judge(&json!(b[0]), &json!(c[0]), true, false), Judgement::Same);
        assert!(
            matches!(map.judge(&json!(b[0]), &json!(c[1]), true, false), Judgement::Different(_)),
            "a swapped one is a different resource"
        );
        assert!(!map.independent, "a derived pair says nothing about the environments as a whole");
        let derived = &map.report().mappings[0];
        assert_eq!(serde_json::to_value(derived.evidence).unwrap(), "derived");
        assert!(derived.basis.contains("2 different requests"), "{}", derived.basis);
        // One request alone establishes nothing: unknown, not equal and not changed.
        let once = built(&Identity::default(), &[("GET /stock", entries(b), entries(c))]);
        assert_eq!(once.judge(&json!(b[0]), &json!(c[0]), true, false), Judgement::Unresolved);
        assert!(once.report().mappings.is_empty());
        // Two requests that disagree: one value with two counterparts pairs with neither.
        let swapped = [c[1], c[0]];
        let conflict = built(
            &Identity::default(),
            &[
                ("GET /stock", entries(b), entries(c)),
                ("GET /stock/entries", entries(b), entries(swapped)),
            ],
        );
        assert_eq!(conflict.judge(&json!(b[0]), &json!(c[0]), true, false), Judgement::Unresolved);
        assert!(conflict.report().mappings.is_empty());
        // And nothing is derived for a resource that is not itself established: these two
        // lists have different primary identifiers and no declared key.
        let strangers = built(
            &Identity::default(),
            &[
                (
                    "GET /a",
                    json!([{"id": "p-1", "stock_id": b[0]}, {"id": "p-2", "stock_id": b[1]}]),
                    json!([{"id": "q-1", "stock_id": c[0]}, {"id": "q-2", "stock_id": c[1]}]),
                ),
                (
                    "GET /b",
                    json!([{"id": "p-1", "stock_id": b[0]}, {"id": "p-2", "stock_id": b[1]}]),
                    json!([{"id": "q-1", "stock_id": c[0]}, {"id": "q-2", "stock_id": c[1]}]),
                ),
            ],
        );
        assert!(strangers.report().mappings.is_empty());
    }
}
