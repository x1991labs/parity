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
//! Three things keep a correspondence from saying more than it knows.
//!
//! **It has a scope.** A pair is established for one kind of resource (`users`), and `17 → 23`
//! for users says nothing about board 17, a page size of 17 or the 17 in a sentence. A pair is
//! applied only where a value is known to name a resource of its kind: the identifier member of
//! that kind's own resources, a member or parameter named for the kind (`user_id`), a member
//! declared to refer to it, the segment of an address that follows the kind's own segment
//! (`/users/17`). The one exception is a value of a form that cannot recur by accident (a UUID,
//! a long generated token): such a value names its resource wherever it stands, in an answer
//! and in a request. Everywhere else the two values are compared as written.
//!
//! **A word is a reason to look, and not evidence.** A kind a person declared is the list at
//! its address, and what is addressed under it. Another address that ends in the same word, a
//! member called `user_id`, an object under a member called `user`: there the name says which
//! pairs to look among, and nothing shows that the place holds identifiers of that kind at all.
//! In such a place a pair is *recognised*: two values that are exactly the two identifiers of
//! one pair are that resource, and that they are shows the place for what it is. A pair
//! *asserts* nothing there by itself: the same number on both sides is not called a different
//! resource on the strength of a word, and not called equal on it either. It is a change where
//! the place is known to hold that kind (the kind's own list, a member a person declared, a
//! place where some answer of the run holds the two identifiers of a pair), and unsettled
//! where only the word says so.
//!
//! **Its evidence is what a person configured.** A mapping written in the configuration, a
//! natural key declared for a resource (or accepted as a rule), a variable given a value per
//! environment. Nothing is paired because it looks alike, has the same row number, or differs
//! the same way twice.
//!
//! **A key alone certifies nothing about the identifier.** A pair made by a key takes the
//! candidate's identifier from the candidate's own list. It is equal to itself, which proves
//! nothing, so the pair is *confirmed* only by something else in the run: the item address
//! serving that identifier in each environment, or another answer that refers to the resource
//! by it, in a place the comparison reached without going through the pair. An identifier
//! nothing confirms is unsettled, and no request that changes something is sent through it; an
//! environment that lists a resource under one identifier and serves or refers to it under
//! another, where the other environment does not, has changed. That holds whether or not the
//! two identifiers differ: a resource the key finds under the same identifier in both
//! environments is checked in the same way, since an identifier altered to the other
//! environment's value is as wrong as any other. That some other place holds the same number
//! on both sides confirms nothing: every table numbered from 1 does.
//!
//! **The same value is not thereby the same resource.** Where a place holds identifiers of a
//! kind and the baseline's `1` is the resource the candidate holds as `2`, a candidate that
//! says `1` refers to another resource, or to none. Two answers that agree value for value
//! there disagree about what they refer to, and are reported so. Unless the request itself
//! carried the value, where nothing says what it names: then each environment was asked about
//! what it holds under that value, the two requests were not about the same resource, and the
//! answers are neither equal nor a change.
//!
//! A value that would have to correspond to two different values is a conflict: it is paired
//! with neither. Where the conflict is one environment listing two resources of a keyed list
//! under one identifier, and the other does not, that is a change where the list is answered.

use crate::jsonpath::PathElem;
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
    /// The kind of resource the two identifiers belong to (`users`). Needed for a number or a
    /// short word, which mean nothing without it; a UUID or a long generated token names its
    /// resource by itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource: Option<String>,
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
    /// Members of this resource that hold the identifier of another declared resource, or an
    /// object or a list of objects of it, by that resource's name:
    /// `{ role: roles, owner: users }`. A member of the key that is listed here is read through
    /// the other resource's pairs; every other member of a key is compared as it is written.
    /// A member that is not listed is taken for what its name says, as far as a name goes.
    #[serde(default, skip_serializing_if = "IndexMap::is_empty")]
    pub references: IndexMap<String, String>,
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
    /// `0` turns automatic discovery off; declared `resources` are still fetched. The same
    /// number bounds the reads of single items that confirm what a declared key paired.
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

impl Identity {
    /// What the section must satisfy before anything is sent. A stated pair of numbers or of
    /// short words belongs to no resource by itself: `17 → 23` would have to be applied to
    /// every 17, which is not what anyone means by it.
    pub fn check(&self) -> Result<(), String> {
        for (index, entry) in self.map.iter().enumerate() {
            let named = entry.resource.as_deref().is_some_and(|r| !r.trim().is_empty());
            let stands_alone = |value: &Value| value.as_str().is_some_and(collision_proof);
            if !named && !(stands_alone(&entry.baseline) && stands_alone(&entry.candidate)) {
                return Err(format!(
                    "identity.map[{index}]: a pair of numbers or short values needs `resource` (the kind of resource the two identifiers belong to, such as `users`); without it the pair would apply to every equal value in every request"
                ));
            }
        }
        for (index, rule) in self.resources.iter().enumerate() {
            for (member, target) in &rule.references {
                if !self.resources.iter().any(|r| r.name == *target) {
                    return Err(format!(
                        "identity.resources[{index}]: `references` says `{member}` refers to `{target}`, which is not the name of a declared resource"
                    ));
                }
            }
        }
        Ok(())
    }
}

// ───────────────────────────── what a value looks like ─────────────────────────────

/// The forms generated identifiers take. Used for three things only: to decide whether a
/// difference *could* be an unpaired identifier (so that it is reported as unresolved instead of
/// as a change, in environments known to be independent), to keep generated values out of
/// the content that resources are matched on, and to require that the two identifiers of a
/// pair made by a key are written the same way. It never makes two values equal.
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

/// Whether a string is of a form that does not recur by accident: one of the generated shapes,
/// or sixteen or more identifier characters with a digit among them (a snowflake number, a
/// random token). Such a value names one thing wherever it is written, so a pair of them needs
/// no kind to be applied safely. A number, a short word, a name or a slug is none of that: `17`
/// is a user, a board and a page size.
pub fn collision_proof(text: &str) -> bool {
    shape(text).is_some()
        || (text.len() >= 16
            && text.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
            && text.bytes().any(|c| c.is_ascii_digit()))
}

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

/// Whether a member name says its value is an identifier: `id`, `user_id`, `userId`, `ownerID`,
/// `role_ids`, or one of the configured identity fields.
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

/// `orders` → `order`, `companies` → `company`, `addresses` → `address`: the form in which the
/// name of a kind of resource is compared, so that `/users`, `user_id` and `users` name one kind.
pub fn noun(word: &str) -> String {
    let s = word.to_ascii_lowercase().replace('-', "_");
    if let Some(stem) = s.strip_suffix("ies").filter(|stem| !stem.is_empty()) {
        return format!("{stem}y");
    }
    if s.ends_with("sses") || s.ends_with("xes") || s.ends_with("ches") || s.ends_with("shes") {
        return s[..s.len() - 2].to_string();
    }
    match s.strip_suffix('s') {
        Some(stem) if !stem.is_empty() && !stem.ends_with('s') => stem.to_string(),
        _ => s,
    }
}

/// The words of a name: `owner_id`, `ownerID` and `Owner-Id` are all `owner`, `id`.
fn words(name: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut previous: Option<char> = None;
    for c in name.chars() {
        if !c.is_ascii_alphanumeric() {
            if !current.is_empty() {
                out.push(std::mem::take(&mut current));
            }
            previous = None;
            continue;
        }
        let boundary = c.is_ascii_uppercase() && previous.is_some_and(|p| p.is_ascii_lowercase() || p.is_ascii_digit());
        if boundary && !current.is_empty() {
            out.push(std::mem::take(&mut current));
        }
        current.push(c.to_ascii_lowercase());
        previous = Some(c);
    }
    if !current.is_empty() {
        out.push(current);
    }
    out
}

/// The kind of resource a member, a parameter or a header is named for: `owner_id` → `owner`,
/// `roleIds` → `role`, `billing_tenant` → `tenant`, `users` → `user`. `None` for a name that
/// says only "identifier" (`id`, `uuid`).
pub fn named_for(name: &str) -> Option<String> {
    let mut words = words(name);
    while matches!(words.last().map(String::as_str), Some("id" | "ids" | "uuid" | "uuids" | "guid")) {
        words.pop();
    }
    words.last().map(|word| noun(word))
}

fn scalar(value: &Value) -> bool {
    matches!(value, Value::String(_) | Value::Number(_))
}

/// A value with its JSON type: the string `"7"` and the number `7` are different identifiers.
fn typed(value: &Value) -> Option<String> {
    match value {
        Value::String(s) if !s.is_empty() => Some(format!("s:{s}")),
        Value::Number(n) => Some(format!("n:{n}")),
        _ => None,
    }
}

/// Where a value is looked up: among the pairs of one kind of resource, or, for a value that
/// cannot recur by accident, among all of them.
type Key = (usize, String);
const ANYWHERE: usize = 0;

fn scoped(kind: Option<usize>, value: &Value) -> Option<Key> {
    let text = typed(value)?;
    match value {
        Value::String(s) if collision_proof(s) => Some((ANYWHERE, text)),
        _ => kind.map(|k| (k + 1, text)),
    }
}

/// The address of a request without its query: `GET /users?page=2` → `/users`.
pub fn pathname(request: &str) -> &str {
    let path = request.split_whitespace().last().unwrap_or_default();
    path.split('?').next().unwrap_or_default()
}

fn segments(path: &str) -> Vec<&str> {
    pathname(path).split('/').filter(|s| !s.is_empty()).collect()
}

/// A segment the scenario fills in: `{{user_id}}`, or `{id}` in the name of an operation.
fn parameter(segment: &str) -> bool {
    segment.contains("{{") || (segment.starts_with('{') && segment.ends_with('}'))
}

/// A literal segment that can only be an identifier: digits, or a generated form.
fn identifier_like(segment: &str) -> bool {
    !segment.is_empty() && (segment.bytes().all(|c| c.is_ascii_digit()) || collision_proof(segment))
}

/// The one member of an answer that holds its resources, when the answer is a wrapper around
/// them (`{"data": […], "meta": {…}}`, `{"item": {…}}`): the only member that is a resource
/// or a list of resources, in an object that is not itself a resource.
pub fn envelope(doc: &Value, fields: &[String]) -> Option<String> {
    let root = doc.as_object()?;
    let identified = |object: &Map<String, Value>| !matches!(id_member(object, fields), Ok(None));
    if identified(root) {
        return None;
    }
    let holds = |value: &Value| match value {
        Value::Object(object) => identified(object),
        Value::Array(items) => items.iter().any(|item| item.as_object().is_some_and(identified)),
        _ => false,
    };
    let mut found = root.iter().filter(|(_, value)| holds(value)).map(|(key, _)| key);
    match (found.next(), found.next()) {
        (Some(only), None) => Some(only.clone()),
        _ => None,
    }
}

// ───────────────────────────── kinds of resource ─────────────────────────────

/// The kinds of resource the run knows of.
///
/// A resource a person declared (or accepted a key for) is a kind of its own: the list at its
/// address, and whatever is addressed under it. Another list whose address ends in the same
/// word is not thereby the same kind, and declaring it makes it its own.
///
/// Everything else is known by a noun: the last word of the address that lists it
/// (`/api/users` → `user`), the name a resource was declared under, the member that holds a
/// nested list of it. A noun is how a member or a parameter refers to a kind (`user_id`).
#[derive(Debug, Default, Clone)]
struct Kinds {
    labels: Vec<String>,
    by_noun: HashMap<String, usize>,
    /// The address of each declared list, and the kind declared for it.
    by_address: HashMap<String, usize>,
}

impl Kinds {
    fn get(&self, noun: &str) -> Option<usize> {
        self.by_noun.get(noun).copied()
    }

    /// The kind these nouns name: the one any of them already names, or a new one.
    fn register(&mut self, label: &str, nouns: &[String]) -> usize {
        let index = nouns.iter().find_map(|n| self.get(n)).unwrap_or_else(|| {
            self.labels.push(label.to_string());
            self.labels.len() - 1
        });
        for noun in nouns.iter().filter(|n| !n.is_empty()) {
            self.by_noun.entry(noun.clone()).or_insert(index);
        }
        index
    }
}

/// Where two compared values stand: in the answer to which request, under which members, and
/// whether as the identifier of the object that holds them.
#[derive(Debug, Clone, Copy)]
pub struct Site<'a> {
    /// The address of the request, as the scenario wrote it (`/users/17`, `/users/{{id}}`).
    pub request: Option<&'a str>,
    /// The member of the answer that wraps its resources, if it has one. See [`envelope`].
    pub envelope: Option<&'a str>,
    pub path: &'a [PathElem],
    /// The value is the identifier of the object it is a member of.
    pub own: bool,
}

impl Site<'_> {
    /// A value that stands nowhere in particular: a header, a text.
    pub fn nowhere() -> Site<'static> {
        Site {
            request: None,
            envelope: None,
            path: &[],
            own: false,
        }
    }
}

/// What a place is one of, for asking whether anything shows that it holds identifiers of the
/// kind its name says. See [`IdentityMap::class`].
pub type PlaceClass = (Option<usize>, String);

/// What ties a place to the kind of resource its values name.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum Tie {
    #[default]
    Nothing,
    /// The identifier of a resource in the answer to a request for that kind of resource: the
    /// list, or one item of it. The request itself says what the answer holds.
    Answered,
    /// A member a person declared to hold the identifier of that kind (`references`).
    Declared,
    /// A word: a member named for the kind (`user_id`), or the identifier of an object that a
    /// member named for the kind holds (`user: {id}`, `users: [{id}]`). A name is a reason to
    /// look, and not evidence of what the member holds: a pair is recognised there, where the
    /// two values are the pair, and asserts nothing there by itself.
    Named,
}

/// What the place of a value says about it.
#[derive(Debug, Clone, Copy, Default)]
struct Place<'a> {
    /// The kind of resource a value here names.
    kind: Option<usize>,
    /// A place for an identifier (the resource's own, a member named `…_id`, a declared
    /// reference), where a number is an identifier too. A member merely named for a kind
    /// (`role`, `tenant`) is a place for a string only: `page: 2` is not page 2.
    identifier: bool,
    /// The kind of the object the value is a member of, and the member.
    holder: Option<usize>,
    member: Option<&'a str>,
    tie: Tie,
}

// ───────────────────────────── the map ─────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Evidence {
    /// Written in `identity.map`.
    Explicit,
    /// An environment variable of the same name with a different value in each environment.
    Variable,
    /// The natural key declared in `identity.resources`, or accepted as a rule.
    NaturalKey,
    /// Not produced: nothing is paired on a member that identifies by meaning.
    SemanticKey,
    /// Not produced: nothing is paired on matching content.
    Content,
    /// Not produced: a further identifier of a resource is never paired from the answers
    /// alone. Kept so that reports written by earlier versions can still be read.
    Derived,
}

/// How far a pair can be relied on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Standing {
    /// Both identifiers are written in the configuration.
    Stated,
    /// Made by a key, and something else in the run agrees: the item address serves each
    /// environment's identifier, or another request refers to the resource by it.
    Confirmed,
    /// Made by a key, from the two lists alone. Applied where another request refers to the
    /// resource; in the list itself the two identifiers are unsettled, not equal.
    Unconfirmed,
    /// Made by a key, and one environment contradicts it where the other does not: it lists
    /// the resource under an identifier that it does not serve, refers to it under another,
    /// or writes it in another form. Every use of it is reported as a change.
    Contradicted,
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
    /// How far the pair can be relied on. Absent in reports written before pairs were checked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub standing: Option<Standing>,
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
    /// Where the list is in the answer, when it is not the answer's own list (`$.included.users`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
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
    /// `independent`, `shared`, or `unknown` when the reads that would say failed.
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
    kinds: Kinds,
    mappings: Vec<Mapping>,
    uses: Vec<AtomicUsize>,
    /// For a pair made by a key: the address of the list it was made from.
    origin: Vec<Option<String>>,
    /// For a pair that is unconfirmed or contradicted: what to say where it is not relied on.
    doubt: Vec<Option<String>>,
    /// Baseline value → mapping, and candidate value → mapping, each within its scope. An
    /// identifier that is the same on both sides is in both, pointing at `SHARED`.
    forward: HashMap<Key, usize>,
    backward: HashMap<Key, usize>,
    /// Values in a conflict. They correspond to nothing.
    blocked_b: HashSet<Key>,
    blocked_c: HashSet<Key>,
    /// Identifiers of resources that, by their declared key, exist in one environment only.
    only_b: HashSet<Key>,
    only_c: HashSet<Key>,
    /// Identifiers seen in a list whose two sides have no identifier in common: that list's
    /// identifiers are generated by each environment for itself, whatever other lists do.
    generated_b: HashSet<Key>,
    generated_c: HashSet<Key>,
    /// Identifiers of resources about which nothing could be established for another reason:
    /// the key is missing on one side, what the key refers to is not paired, the counterpart
    /// is in a conflict.
    open_b: HashSet<Key>,
    open_c: HashSet<Key>,
    /// Numeric identifiers that a list holds on both sides. Not a claim that they name the
    /// same resource: only that the number is in use in both environments.
    common_numbers: HashSet<Key>,
    /// A further identifier that every resource of a list has its own of in each environment,
    /// by the kind of the resource and the member (`stock`, `stock_id`).
    generated_members: HashSet<(usize, String)>,
    /// A member declared to hold the identifier of another kind: (kind of the holder, member).
    references: HashMap<(usize, String), usize>,
    /// Addresses that list resources.
    collections: HashSet<String>,
    /// Kinds whose list could not be read: the address whose read failed, and what is known
    /// to be an identifier of that kind all the same.
    unread: HashMap<usize, Unread>,
    /// Addresses whose read failed for a reason that says nothing about the application: the
    /// side that gave no usable answer, when it could not be reached at all.
    failed: HashMap<String, Option<String>>,
    /// Reads of one item, made to confirm what a key paired, that got no usable answer.
    unconfirmed_reads: Vec<String>,
    /// Identifiers under which a declared key found the same resource in both environments,
    /// and which one environment contradicts where the other does not: the resource, and how.
    refuted: HashMap<Key, (String, String)>,
    /// Identifiers under which one environment lists two different keyed resources where the
    /// other lists them under two: by side, the addresses of the lists and what to say. A
    /// change where one of those lists is answered; everywhere else the identifiers are in a
    /// conflict and correspond to nothing.
    confused_b: HashMap<Key, Vec<(String, String)>>,
    confused_c: HashMap<Key, Vec<(String, String)>>,
    /// Every value that is one side of a pair of different identifiers, or is refuted: the
    /// only values for which two environments holding the same one needs a second look.
    suspect: HashSet<String>,
    /// Pairs made by a key that are contradicted by how the candidate refers to the resource
    /// elsewhere, and by nothing that says which of the two places is wrong.
    disputed: HashSet<usize>,
    /// Places tied to a kind by a word that the run shows to hold identifiers of that kind: in
    /// some answer the two environments wrote there the two different identifiers of one
    /// stated or key-made pair. See [`IdentityMap::class`].
    corroborated: HashSet<PlaceClass>,
    /// The addresses of the lists declared for each kind of resource.
    keyed_at: HashMap<usize, HashSet<String>>,
    /// Addresses that end in the word of a kind declared for another address, whose own list
    /// was read and holds the same resources under the same identifiers in both environments,
    /// value for value.
    as_written: HashSet<String>,
    /// `identity.environments: shared` was written by a person.
    stated_shared: bool,
    /// Nothing could be read that says whether the environments share identifiers.
    unknown: bool,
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
    /// How many pairs each declared list produced, by its request and where the list is.
    keyed: Vec<(String, Option<String>, Vec<usize>)>,
}

const SHARED: usize = usize::MAX;

/// A list that could not be read while identity was being established.
#[derive(Debug, Default, Clone)]
struct Unread {
    address: String,
    /// What is known to be an identifier of one of its resources all the same, as an address
    /// writes it: what the environment that did answer lists, and what an address under the
    /// list was answered with as the identifier of the resource served there.
    identifiers: HashSet<String>,
}

/// What to send the candidate where a request names a resource by the baseline's identifier.
#[derive(Debug, Clone, PartialEq)]
pub enum Resolution {
    /// The candidate's identifier for the same resource, and the pair it comes from.
    Counterpart(Value, String),
    /// Nothing says which of the candidate's resources is meant. The text says why, as the
    /// end of a sentence that begins "names a resource by the identifier `…`,".
    Unresolved(String),
    /// The same, because the list that would say could not be read: that environment
    /// (`baseline`, `candidate`, `both`) could not be reached. An infrastructure failure.
    Unreachable(String, String),
    AsWritten,
}

/// A literal a request carries, as the scenario wrote it, and where.
#[derive(Debug, Clone, PartialEq)]
pub struct Asked {
    pub at: AskedAt,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum AskedAt {
    /// A segment of the address: the address before it, and the segment before it.
    Segment { under: String, previous: String },
    /// A parameter of the query: its name.
    Parameter { name: String },
    /// A scalar in a JSON body: where, and whether as the identifier of the object holding it.
    Body { path: Vec<PathElem>, own: bool },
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
    /// Neither a match nor a change, for a reason the map can state: a pair that nothing
    /// confirms, an identifier each environment generates for itself, a list that could not
    /// be read.
    Unsettled(String),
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
        let (id_field, items) = self.existing_items.get(source)?;
        let (b, c) = items.first()?;
        let same_name: Vec<&String> = b.keys().filter(|key| key.eq_ignore_ascii_case(param)).collect();
        let member = match same_name.as_slice() {
            [one] => one.as_str(),
            [] if identifier_named(param, &self.fields) => id_field.as_str(),
            // No such member and not an identifier's name, or two members that differ only
            // in their capitals: nothing says which value the parameter takes.
            _ => return None,
        };
        let (b, c) = (b.get(member)?, c.get(member)?);
        (scalar(b) && scalar(c)).then(|| (b.clone(), c.clone()))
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

    /// Whether the read of the list at `source`, made to establish identity, failed for a
    /// reason that says nothing about the application (and was not answered at a second try).
    /// The inner value names the environment (`baseline`, `candidate`, `both`) when it could
    /// not be reached at all, as opposed to answering with an error.
    pub fn unread(&self, source: &str) -> Option<Option<&str>> {
        self.failed.get(pathname(source)).map(|side| side.as_deref())
    }

    /// The addresses whose identity read failed that way, in order.
    pub fn failed_reads(&self) -> Vec<String> {
        let mut addresses: Vec<String> = self.failed.keys().cloned().collect();
        addresses.sort();
        addresses
    }

    /// The addresses of single items whose read, made to confirm what a declared key paired,
    /// got no usable answer (and none at a second try), in order.
    pub fn failed_confirmations(&self) -> Vec<String> {
        let mut addresses = self.unconfirmed_reads.clone();
        addresses.sort();
        addresses.dedup();
        addresses
    }

    pub fn is_empty(&self) -> bool {
        self.mappings.is_empty() && self.shared == 0 && !self.independent
    }

    /// How many values the pairs made by the key declared for `request` (at `items`) decided,
    /// counting a pair that was made and never met as one: it is in force.
    pub fn applied_by(&self, request: &str, items: Option<&str>) -> usize {
        self.keyed
            .iter()
            .filter(|(source, at, _)| source == request && at.as_deref() == items)
            .flat_map(|(_, _, pairs)| pairs)
            .map(|index| self.uses[*index].load(Ordering::Relaxed).max(1))
            .sum()
    }

    fn label(&self, index: usize) -> &str {
        if index == SHARED {
            "the same in both environments"
        } else {
            &self.mappings[index].label
        }
    }

    // ── where a value stands ──

    /// The noun of the kind of resource a request's answer is about: the last word of the
    /// address of a list (`/api/users` → `user`), the word before the identifier in the
    /// address of one item (`/users/17`, `/users/{{id}}`, and `/users/me` when `/users` is
    /// known to list resources).
    fn route_noun(&self, request: &str) -> Option<String> {
        let segments = segments(request);
        let last = *segments.last()?;
        let literal = |segment: &str| !parameter(segment) && !identifier_like(segment);
        let item = segments.len() >= 2 && {
            let path = pathname(request).trim_end_matches('/');
            let list = path.rsplit_once('/').map(|(list, _)| list).unwrap_or_default();
            !literal(last) || self.collections.contains(list)
        };
        if item {
            let holder = segments[segments.len() - 2];
            return literal(holder).then(|| noun(holder));
        }
        literal(last).then(|| noun(last))
    }

    fn route_kind(&self, request: &str) -> Option<usize> {
        self.declared_at(pathname(request))
            .or_else(|| self.kinds.get(&self.route_noun(request)?))
    }

    /// The kind declared for the list at this address, or for the list that what is at this
    /// address is one item of (`/users`, `/users/17`, `/users/me`).
    fn declared_at(&self, address: &str) -> Option<usize> {
        let address = address.trim_end_matches('/');
        self.kinds.by_address.get(address).copied().or_else(|| {
            let (list, last) = address.rsplit_once('/')?;
            self.kinds.by_address.get(list).copied().filter(|_| !last.is_empty())
        })
    }

    /// Whether `request` answers with resources of `kind` only as far as a word goes: the
    /// kind was declared for the list at another address, and this address merely ends in the
    /// same word (`/admin/users` beside a declared `/users`). Whether it holds the same
    /// resources is not known.
    fn elsewhere(&self, kind: usize, request: &str) -> bool {
        self.kinds.by_address.values().any(|declared| *declared == kind) && self.declared_at(pathname(request)) != Some(kind)
    }

    /// The kind of the resources that sit under these members of an answer: the request's own
    /// kind at the top of the answer or in its wrapper; otherwise what a person declared the
    /// last member to hold (`references`), or, failing that, the kind it is named for.
    fn container_kind(&self, site: &Site, keys: &[&str]) -> Option<usize> {
        self.container(site, keys).0
    }

    /// The same, and whether a person declared it.
    fn container(&self, site: &Site, keys: &[&str]) -> (Option<usize>, bool) {
        match keys {
            [] => (site.request.and_then(|request| self.route_kind(request)), false),
            [only] if site.envelope == Some(*only) => (site.request.and_then(|request| self.route_kind(request)), false),
            [rest @ .., last] => {
                let declared = self
                    .container(site, rest)
                    .0
                    .and_then(|holder| self.references.get(&(holder, last.to_string())).copied());
                match declared {
                    Some(kind) => (Some(kind), true),
                    None => (self.kinds.get(&noun(last)), false),
                }
            }
        }
    }

    fn place<'a>(&self, site: &Site<'a>) -> Place<'a> {
        let mut keys: Vec<&'a str> = site
            .path
            .iter()
            .filter_map(|elem| match elem {
                PathElem::Key(key) => Some(key.as_str()),
                PathElem::Index(_) => None,
            })
            .collect();
        let Some(member) = keys.pop() else {
            return Place::default();
        };
        let (holder, declared) = self.container(site, &keys);
        if site.own {
            // The answer's own resources, as opposed to an object a member holds.
            let answered = match keys.as_slice() {
                [] => true,
                [only] => site.envelope == Some(*only),
                _ => false,
            };
            return Place {
                kind: holder,
                identifier: true,
                holder,
                member: Some(member),
                tie: match holder {
                    None => Tie::Nothing,
                    // What a person declared the member to hold.
                    Some(_) if declared => Tie::Declared,
                    // The list the kind was declared for, or one of its items. An address
                    // that only ends in the same word is a word.
                    Some(kind) if answered && !site.request.is_some_and(|request| self.elsewhere(kind, request)) => Tie::Answered,
                    Some(_) => Tie::Named,
                },
            };
        }
        if let Some(target) = holder.and_then(|owner| self.references.get(&(owner, member.to_string()))) {
            return Place {
                kind: Some(*target),
                identifier: true,
                holder,
                member: Some(member),
                tie: Tie::Declared,
            };
        }
        let kind = named_for(member).and_then(|noun| self.kinds.get(&noun));
        Place {
            kind,
            identifier: identifier_named(member, &self.fields),
            holder,
            member: Some(member),
            tie: if kind.is_some() { Tie::Named } else { Tie::Nothing },
        }
    }

    /// What a place is one of, for asking whether anything else in the run shows that the
    /// place holds identifiers of the kind its name says: the same member of the same kind of
    /// resource wherever that kind is answered (`user_id` of a board, in the list of boards
    /// and in one board), or, where the holder is of no known kind, the same place in the
    /// answers to requests for the same thing.
    fn class(&self, site: &Site, place: &Place) -> PlaceClass {
        if !site.own {
            if let (Some(holder), Some(member)) = (place.holder, place.member) {
                return (Some(holder), member.to_string());
            }
        }
        let route = site
            .request
            .map(|request| self.route_noun(request).unwrap_or_else(|| pathname(request).to_string()))
            .unwrap_or_default();
        let at: String = site
            .path
            .iter()
            .map(|elem| match elem {
                PathElem::Key(key) => format!(".{key}"),
                PathElem::Index(_) => "[*]".to_string(),
            })
            .collect();
        (None, format!("{route}\u{1f}{at}"))
    }

    /// Whether the place is tied to its kind by a word alone: a member named for it, the
    /// identifier of an object such a member holds, or the answer to an address that ends in
    /// the same word as the list the kind was declared for.
    pub fn by_name_alone(&self, site: &Site) -> bool {
        self.place(site).tie == Tie::Named
    }

    /// The kind of the resources a list at `site.path` holds.
    pub fn items_kind(&self, site: &Site) -> Option<usize> {
        let keys: Vec<&str> = site
            .path
            .iter()
            .filter_map(|elem| match elem {
                PathElem::Key(key) => Some(key.as_str()),
                PathElem::Index(_) => None,
            })
            .collect();
        self.container_kind(site, &keys)
    }

    /// The kind a value under the member `member` of one of that list's resources names: the
    /// resources' own kind for their identifier, otherwise what the member's place says.
    pub fn member_kind(&self, site: &Site, member: &str) -> Option<usize> {
        let mut path = site.path.to_vec();
        path.push(PathElem::Index(0));
        path.push(PathElem::Key(member.to_string()));
        let own = identifier_named(member, &self.fields) && named_for(member).is_none();
        self.place(&Site { path: &path, own, ..*site }).kind
    }

    // ── judging two values ──

    fn whole(&self, kind: Option<usize>, site: Option<&Site>, baseline: &Value, candidate: &Value) -> (Judgement, Option<usize>) {
        let (kb, kc) = (scoped(kind, baseline), scoped(kind, candidate));
        if kb.is_none() && kc.is_none() {
            return (Judgement::Unknown, None);
        }
        let show = |v: &Value| match v {
            Value::String(s) => format!("`{s}`"),
            other => other.to_string(),
        };
        let has = |set: &HashSet<Key>, key: &Option<Key>| key.as_ref().is_some_and(|k| set.contains(k));
        // An identifier one environment lists a resource under and does not itself keep to.
        let refuted = |key: &Option<Key>| key.as_ref().and_then(|k| self.refuted.get(k));
        if let Some((label, why)) = refuted(&kb).or_else(|| refuted(&kc)) {
            return (Judgement::Different(format!("{label} {why}")), None);
        }
        if let Some(why) = site.and_then(|site| self.confused_at(site, &kb, &kc)) {
            return (Judgement::Different(why), None);
        }
        if has(&self.only_b, &kb) || has(&self.only_c, &kc) {
            let (which, value, other) = if has(&self.only_b, &kb) {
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
        if has(&self.blocked_b, &kb)
            || has(&self.blocked_c, &kc)
            || has(&self.generated_b, &kb)
            || has(&self.generated_c, &kc)
            || has(&self.open_b, &kb)
            || has(&self.open_c, &kc)
        {
            return (Judgement::Unresolved, None);
        }
        if let Some(&index) = kb.as_ref().and_then(|k| self.forward.get(k)) {
            let expected = if index == SHARED {
                baseline
            } else {
                &self.mappings[index].candidate
            };
            if index != SHARED && self.mappings[index].standing == Some(Standing::Contradicted) {
                let why = self.doubt[index].clone().unwrap_or_default();
                return (Judgement::Different(format!("{} {why}", self.label(index))), None);
            }
            if expected == candidate {
                // A pair made from the two lists alone is equal to itself in those lists,
                // which proves nothing about the identifier.
                let defining = index != SHARED
                    && self.mappings[index].standing == Some(Standing::Unconfirmed)
                    && site.is_some_and(|s| s.own && s.request.is_some_and(|r| self.origin[index].as_deref() == Some(pathname(r))));
                if defining {
                    return (Judgement::Unsettled(self.doubt[index].clone().unwrap_or_default()), None);
                }
                return (Judgement::Same, (index != SHARED).then_some(index));
            }
            let other = match kc.as_ref().and_then(|k| self.backward.get(k)) {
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
        if let Some(&index) = kc.as_ref().and_then(|k| self.backward.get(k)) {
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

    /// Why an identifier of the answer's own resources is a change in itself: the answer is
    /// a keyed list in which one environment has, under that identifier, a resource it lists
    /// another one under as well.
    fn confused_at(&self, site: &Site, kb: &Option<Key>, kc: &Option<Key>) -> Option<String> {
        if !site.own {
            return None;
        }
        let address = pathname(site.request?);
        kb.as_ref()
            .and_then(|key| self.confused_b.get(key))
            .into_iter()
            .chain(kc.as_ref().and_then(|key| self.confused_c.get(key)))
            .flatten()
            .find(|(origin, _)| origin == address)
            .map(|(_, why)| why.clone())
    }

    /// Why the identifier of one element of a list is a change by itself, `site` being where
    /// it stands: the list is the keyed list in which one environment has two resources under
    /// one identifier, and this is that identifier, or the other environment's for one of them.
    pub fn listed_twice(&self, site: &Site, value: &Value, baseline_side: bool) -> Option<String> {
        let key = scoped(self.place(site).kind, value);
        if baseline_side {
            self.confused_at(site, &key, &None)
        } else {
            self.confused_at(site, &None, &key)
        }
    }

    fn count(&self, used: &[usize]) {
        for &index in used {
            if let Some(counter) = self.uses.get(index) {
                counter.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    /// Two identifiers of a form that each environment generates, or under a member named as
    /// one, with nothing established about either, in environments known to be independent.
    fn open(&self, x: &str, y: &str, named: bool) -> bool {
        self.independent
            && match (shape(x), shape(y)) {
                (Some(a), Some(b)) => a == b,
                _ => named && !x.is_empty() && !y.is_empty() && !x.contains(char::is_whitespace) && !y.contains(char::is_whitespace),
            }
    }

    /// Judges two scalars that differ, where they stand. `count` records the use of a pair.
    pub fn judge_at(&self, site: &Site, baseline: &Value, candidate: &Value, count: bool) -> Judgement {
        let place = self.place(site);
        self.judge_in(site, &place, baseline, candidate, count)
    }

    fn judge_in(&self, site: &Site, place: &Place, baseline: &Value, candidate: &Value, count: bool) -> Judgement {
        match (baseline, candidate) {
            (Value::String(b), Value::String(c)) => self.text(site, place, b, c, count),
            // A number is an identifier only where its place says so.
            (Value::Number(_), Value::Number(_)) if place.identifier => {
                let (judgement, used) = self.whole(place.kind, Some(site), baseline, candidate);
                match judgement {
                    Judgement::Same => {
                        if count {
                            self.count(&used.into_iter().collect::<Vec<_>>());
                        }
                        Judgement::Same
                    }
                    Judgement::Unknown => {
                        if let Some(why) = self.unread_reason(place) {
                            return Judgement::Unsettled(why);
                        }
                        // An identifier in use in both environments, replaced by another number.
                        let in_use = |v: &Value| {
                            place
                                .kind
                                .zip(typed(v))
                                .is_some_and(|(kind, text)| self.common_numbers.contains(&(kind + 1, text)))
                        };
                        if in_use(baseline) || in_use(candidate) {
                            return Judgement::Different(format!(
                                "{} is an identifier that lists in both environments hold, and the other side has {}",
                                if in_use(baseline) { baseline } else { candidate },
                                if in_use(baseline) { candidate } else { baseline }
                            ));
                        }
                        if self.independent {
                            Judgement::Unresolved
                        } else {
                            Judgement::Unknown
                        }
                    }
                    other => other,
                }
            }
            _ => Judgement::Unknown,
        }
    }

    /// Judges two scalars that stand nowhere in particular. `named` says the value is held as
    /// an identifier. Only a value that names its resource by itself can be a pair here.
    pub fn judge(&self, baseline: &Value, candidate: &Value, named: bool, count: bool) -> Judgement {
        let place = Place {
            identifier: named,
            ..Place::default()
        };
        self.judge_in(&Site::nowhere(), &place, baseline, candidate, count)
    }

    /// Two strings that stand nowhere in particular (a header, a text): as whole values first,
    /// then piece by piece, so that `/users/7c1f…/avatar` and `/users/e09a…/avatar` are the
    /// same address when `7c1f…` and `e09a…` are a pair.
    pub fn judge_text(&self, baseline: &str, candidate: &str, named: bool, count: bool) -> Judgement {
        let place = Place {
            identifier: named,
            ..Place::default()
        };
        self.text(&Site::nowhere(), &place, baseline, candidate, count)
    }

    /// Why two different identifiers of a kind whose list could not be read are unsettled.
    /// Not where a person said the environments share their identifiers: there an identifier
    /// that differs is a difference, read or not.
    fn unread_reason(&self, place: &Place) -> Option<String> {
        if self.stated_shared {
            return None;
        }
        let address = &self.unread.get(&place.kind?)?.address;
        Some(format!(
            "the list at `{address}` could not be read while establishing which resource is which (see `identity.problems`), so nothing is known about its identifiers in this run"
        ))
    }

    fn text(&self, site: &Site, place: &Place, baseline: &str, candidate: &str, count: bool) -> Judgement {
        let (b, c) = (Value::String(baseline.to_string()), Value::String(candidate.to_string()));
        // A further identifier that every resource of a list has its own of in each
        // environment. Where a person said the environments share their identifiers, that is
        // not an explanation.
        let issued = match (place.holder, place.member) {
            (Some(holder), Some(member)) if !self.stated_shared && self.generated_members.contains(&(holder, member.to_string())) => Some(format!(
                "`{member}` is different on every one of these resources between the two environments, with no value in common: each environment appears to issue its own. Nothing establishes which corresponds to which"
            )),
            _ => None,
        };
        match self.whole(place.kind, Some(site), &b, &c) {
            (Judgement::Same, used) => {
                if count {
                    self.count(&used.into_iter().collect::<Vec<_>>());
                }
                return Judgement::Same;
            }
            (Judgement::Unknown, _) => {}
            // Unsettled for that reason: say the reason.
            (Judgement::Unresolved, _) if issued.is_some() => return Judgement::Unsettled(issued.unwrap_or_default()),
            (other, _) => return other,
        }
        // Only what is held as an identifier depends on a list that could not be read: a name
        // or a status under a member that merely shares the kind's noun is compared as written.
        let held_as_identifier = place.identifier || (collision_proof(baseline) && collision_proof(candidate));
        if let Some(why) = self.unread_reason(place).filter(|_| held_as_identifier) {
            return Judgement::Unsettled(why);
        }
        if let Some(why) = issued {
            return Judgement::Unsettled(why);
        }
        if self.open(baseline, candidate, place.identifier) {
            return Judgement::Unresolved;
        }
        // Piece by piece.
        let (pieces_b, pieces_c) = (pieces(baseline), pieces(candidate));
        if pieces_b.len() != pieces_c.len() || pieces_b.len() < 2 {
            return Judgement::Unknown;
        }
        let mut used = Vec::new();
        let (mut same, mut open) = (0usize, 0usize);
        for (at, (x, y)) in pieces_b.iter().zip(&pieces_c).enumerate() {
            if x == y {
                continue;
            }
            if !word(x) || !word(y) {
                return Judgement::Unknown;
            }
            // In an address, the piece after the segment of a kind names a resource of it.
            let kind = (at >= 2
                && pieces_b[at - 1] == "/"
                && pieces_c[at - 1] == "/"
                && pieces_b[at - 2] == pieces_c[at - 2]
                && word(pieces_b[at - 2]))
            .then(|| self.kinds.get(&noun(pieces_b[at - 2])))
            .flatten();
            // A piece of text has no JSON type: where a kind is named, the piece is that
            // kind's identifier as a string or, failing that, as a number.
            let (xv, yv) = (Value::String(x.to_string()), Value::String(y.to_string()));
            let as_written = self.whole(kind, None, &xv, &yv);
            let judged = match (&as_written.0, serde_json::from_str::<Value>(x), serde_json::from_str::<Value>(y)) {
                (Judgement::Unknown, Ok(xn @ Value::Number(_)), Ok(yn @ Value::Number(_))) if kind.is_some() => {
                    self.whole(kind, None, &xn, &yn)
                }
                _ => as_written,
            };
            match judged {
                (Judgement::Same, index) => {
                    same += 1;
                    used.extend(index);
                }
                (Judgement::Different(why), _) => return Judgement::Different(why),
                (Judgement::Unresolved | Judgement::Unsettled(_), _) => open += 1,
                _ if self.open(x, y, false) => open += 1,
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

    /// What the map says about one value that both environments write in the same place.
    ///
    /// Two answers that write the same identifier agree only if it names the same resource in
    /// both. Where the baseline's `1` is a resource the candidate holds as `2`, a candidate
    /// that says `1` names another resource, or none. Whether that is a change depends on what
    /// is known about the place and about the request:
    ///
    /// * The place is known to hold identifiers of that kind (the answer's own resources, a
    ///   declared reference, or a named member that elsewhere in the run holds the two
    ///   identifiers of a pair), and the request did not itself carry the value: `Different`.
    /// * The request carried the value as written, where nothing says what it names (`carried`):
    ///   the candidate was asked about what *it* holds under that identifier, and answered.
    ///   The two requests were not equivalent, which is not a change: `Unsettled`. Unless the
    ///   answer itself shows the two identifiers of a pair in the same place (`shown_here`):
    ///   an answer in each environment's own identifiers is not repeating the request.
    /// * The place is tied to the kind by its name alone: nothing shows that the value is an
    ///   identifier of that kind at all. Neither equal nor a change: `Unsettled`.
    /// * The pair rests on a key alone: the same value on both sides contradicts it and
    ///   nothing says which of the two is wrong: `Unsettled`.
    ///
    /// `Unknown` everywhere else: outside a place for an identifier or one named for a kind of
    /// resource, and wherever nothing is established about the value.
    pub fn same_value_at(&self, site: &Site, value: &Value, carried: &[String], shown_here: &HashSet<PlaceClass>) -> Judgement {
        if self.suspect.is_empty() {
            return Judgement::Unknown;
        }
        let Some(text) = typed(value) else { return Judgement::Unknown };
        if !self.suspect.contains(&text) {
            return Judgement::Unknown;
        }
        let place = self.place(site);
        if !place.identifier && (place.kind.is_none() || value.is_number()) {
            return Judgement::Unknown;
        }
        let Some(key) = scoped(place.kind, value) else {
            return Judgement::Unknown;
        };
        // A value of a form that cannot recur by accident is its resource wherever it stands.
        let known = matches!(place.tie, Tie::Answered | Tie::Declared)
            || key.0 == ANYWHERE
            || self.corroborated.contains(&self.class(site, &place));
        let show = |v: &Value| match v {
            Value::String(s) => format!("`{s}`"),
            other => other.to_string(),
        };
        if let Some(why) = self.confused_at(site, &Some(key.clone()), &Some(key.clone())) {
            return Judgement::Different(why);
        }
        if let Some((label, why)) = self.refuted.get(&key) {
            // Reported where the answer's own resources are, and where a person said the
            // member refers to them. A member that merely shares the word says nothing more.
            return match place.tie {
                Tie::Answered | Tie::Declared => Judgement::Different(format!("{label} {why}")),
                _ => Judgement::Unknown,
            };
        }
        // (the pair, the side whose identifier this value is, the other side's for the same resource)
        let paired = |known: &HashMap<Key, usize>, baseline_side: bool| {
            let index = *known.get(&key).filter(|index| **index != SHARED)?;
            let mapping = &self.mappings[index];
            let other = if baseline_side { &mapping.candidate } else { &mapping.baseline };
            (matches!(mapping.evidence, Evidence::Explicit | Evidence::NaturalKey) && other != value).then_some((
                index,
                baseline_side,
                other,
            ))
        };
        let Some((index, baseline_side, other)) = paired(&self.forward, true).or_else(|| paired(&self.backward, false)) else {
            return Judgement::Unknown;
        };
        let (mine, theirs) = if baseline_side {
            ("baseline", "candidate")
        } else {
            ("candidate", "baseline")
        };
        let mapping = &self.mappings[index];
        let said = format!(
            "both environments have {}, which in the {mine} is {} and in the {theirs} is not: the {theirs} holds that resource as {}",
            show(value),
            mapping.label,
            show(other)
        );
        // The request itself carried the value, as the scenario wrote it. Not where this very
        // answer shows the two identifiers of a pair in the same place: there each
        // environment answered in its own identifiers, and did not repeat the request.
        let echoed = written(value).is_some_and(|text| carried.contains(&text)) && !shown_here.contains(&self.class(site, &place));
        let not_equivalent = || {
            Judgement::Unsettled(format!(
                "{said}. The request itself carries {} as it was written, in a place where nothing says which kind of resource it names, so each environment was asked about what it holds under that identifier and the two requests were not about the same resource. That is neither a match nor a change. Name the resource where it can be told (the address of its own list, or a parameter named for it), or give each environment its own value in a variable",
                show(value)
            ))
        };
        let keys: Vec<&str> = site
            .path
            .iter()
            .filter_map(|elem| match elem {
                PathElem::Key(key) => Some(key.as_str()),
                PathElem::Index(_) => None,
            })
            .collect();
        // The member that holds the object, where the value is the identifier of an object
        // some member holds; none for one of the answer's own resources.
        let holding = match keys.as_slice() {
            [.., holding, _] if site.own && !(keys.len() == 2 && site.envelope == Some(*holding)) => Some(*holding),
            _ => None,
        };
        // One of the answer's own resources, at an address that only ends in the kind's word.
        let another_address = site.own && holding.is_none() && place.tie == Tie::Named;
        let by_name_alone = || {
            let member = place.member.unwrap_or_default();
            let kind = place.kind.and_then(|kind| self.kinds.labels.get(kind)).cloned().unwrap_or_default();
            let what = match (site.own, holding) {
                (true, Some(holding)) => format!(
                    "if what `{holding}` holds here are `{kind}`. Its name says so and nothing else in this run does. If they are, the two environments hold different resources there; if they are something else that is numbered alike, they agree. To say what the member holds, list it under `references` on the `identity.resources` entry of the resource that holds it"
                ),
                (true, None) => {
                    let address = site.request.map(pathname).unwrap_or_default();
                    format!(
                        "if `{address}` answers with the same resources as the list `{kind}` was declared for. That the two addresses end in the same word does not say so, and nothing else in this run does. If it does, the two environments hold different resources there; if it holds something else that is numbered alike, they agree. Declare the list at that address under `identity.resources` to say what it holds"
                    )
                }
                (false, _) => format!(
                    "if `{member}` holds an identifier of `{kind}` here. Its name says so and nothing else in this run does: no answer shows the two identifiers of a pair in this place. If it does, the two environments refer to different resources; if it holds something else, they agree. To say that it does, list the member under `references` on the `identity.resources` entry of the resource that holds it"
                ),
            };
            Judgement::Unsettled(format!("{said}, {what}"))
        };
        match mapping.standing {
            // (What an address that shares the word holds is the first thing to settle there,
            // whatever the request carried.)
            Some(Standing::Stated | Standing::Confirmed) if another_address => by_name_alone(),
            Some(Standing::Stated | Standing::Confirmed) if echoed => not_equivalent(),
            Some(Standing::Stated | Standing::Confirmed) if known => Judgement::Different(said),
            Some(Standing::Stated | Standing::Confirmed) => by_name_alone(),
            Some(Standing::Unconfirmed) => Judgement::Unsettled(format!(
                "{said}, by a pair made from the two lists alone that nothing else in this run confirms. Either the list or this value is wrong, and nothing here says which"
            )),
            // The candidate lists the resource under one identifier and refers to it under
            // another: this is the other place, and nothing says which of the two is wrong.
            Some(Standing::Contradicted) if self.disputed.contains(&index) && known && !echoed => Judgement::Different(format!(
                "{} {}",
                mapping.label,
                self.doubt[index].clone().unwrap_or_default()
            )),
            // A pair contradicted where it was made (the environment does not serve the
            // identifier it lists) says nothing about a value both environments agree on.
            Some(Standing::Contradicted) | None => Judgement::Unknown,
        }
    }

    /// What is established about two objects whose identifiers `x` and `y` differ, `site`
    /// being where the identifier stands: the same resource under each environment's own
    /// identifier (`Same`), or nothing (`Unresolved`). `None` when they are different
    /// resources, or the map has nothing to say.
    pub fn resource_at(&self, site: &Site, x: &Value, y: &Value) -> Option<Judgement> {
        let place = self.place(site);
        if let Some(&index) = scoped(place.kind, x).as_ref().and_then(|k| self.forward.get(k)) {
            // Paired by its key: the same resource, whatever is known about the identifier.
            return (index != SHARED && self.mappings[index].candidate == *y).then_some(Judgement::Same);
        }
        match self.judge_in(site, &place, x, y, false) {
            Judgement::Unresolved | Judgement::Unsettled(_) => Some(Judgement::Unresolved),
            _ => None,
        }
    }

    /// Whether an identifier of `kind` is known, by a declared key, to exist on its side only.
    pub fn only_in(&self, kind: Option<usize>, value: &Value, baseline_side: bool) -> bool {
        scoped(kind, value).is_some_and(|k| {
            if baseline_side {
                self.only_b.contains(&k)
            } else {
                self.only_c.contains(&k)
            }
        })
    }

    /// The candidate's form of a baseline identifier of `kind`, for matching list elements.
    pub fn counterpart_in(&self, kind: Option<usize>, baseline: &Value) -> Option<&Value> {
        let index = *self.forward.get(&scoped(kind, baseline)?)?;
        (index != SHARED).then(|| &self.mappings[index].candidate)
    }

    // ── requests ──

    /// What the segment of an address is, given the segment before it: a place for an
    /// identifier of the kind that segment names (`/boards/17`: a board). The inner `None` is
    /// a kind nothing is known about: only a value that names its resource by itself can be
    /// resolved there. The outer `None` is no such place: the first segment, or one after a
    /// parameter or an identifier.
    pub fn segment_place(&self, previous: &str) -> Option<Option<usize>> {
        (!previous.is_empty() && !parameter(previous) && !identifier_like(previous)).then(|| self.kinds.get(&noun(previous)))
    }

    /// The same, `under` being the whole address before the segment (`/admin/users` for
    /// `/admin/users/17`). The list declared at that address says what the segment names. An
    /// address that only ends in the word of a kind declared elsewhere is that kind as far as
    /// the word goes; where its own list was read and is the same in both environments,
    /// value for value, its items are asked for as they are written.
    pub fn segment_place_under(&self, under: &str, previous: &str) -> Option<Option<usize>> {
        let by_word = self.segment_place(previous)?;
        let under = under.trim_end_matches('/');
        if let Some(kind) = self.kinds.by_address.get(under) {
            return Some(Some(*kind));
        }
        match by_word {
            Some(kind) if self.as_written.contains(under) && self.elsewhere(kind, under) => None,
            other => Some(other),
        }
    }

    /// The kind a request parameter (in the query or the body) holds an identifier of, when
    /// its name says so: `board_id`, `boardId`. A name that is only the noun (`board`, `page`)
    /// says nothing about a number or a word: `page=2` is not page 2. A value of a form that
    /// cannot recur by accident (a UUID, a long generated token) is that identifier under any
    /// name, as it is wherever it stands in an answer: `owner=7c1f…`, `id=7c1f…`.
    pub fn parameter_place(&self, name: &str, value: &str) -> Option<Option<usize>> {
        let kind = named_for(name).and_then(|noun| self.kinds.get(&noun));
        if collision_proof(value) {
            return Some(kind);
        }
        (identifier_named(name, &self.fields) && named_for(name).is_some()).then_some(kind)
    }

    /// The same for a header, which is looked at only where its own name says what it holds:
    /// a header carries tokens, traces and keys of every sort, and one that happens to hold
    /// the characters of an identifier is not thereby the name of a resource.
    pub fn header_place(&self, name: &str, value: &str) -> Option<Option<usize>> {
        let kind = self.kinds.get(&named_for(name)?);
        if identifier_named(name, &self.fields) {
            return Some(kind);
        }
        (kind.is_some() && collision_proof(value)).then_some(kind)
    }

    /// The kind a scalar in the JSON body of a request names, where the body itself says so
    /// in one of the ways an answer does: a member declared to refer to a resource, the
    /// identifier of an object held under a member named for a kind (`user: {id}`,
    /// `users: [{id}]`), or a member named as a parameter is (`user_id`). `request` is the
    /// address the body is sent to, `path` where the scalar is in it, and `own` whether it is
    /// the identifier of the object that holds it.
    pub fn body_place(&self, request: &str, path: &[PathElem], own: bool, value: &str) -> Option<Option<usize>> {
        // What is sent to the address of a list, or of one item of it, is a resource of that
        // kind. What is sent to a word under it (`/cards/search`) is a question about them,
        // or an instruction, and its members are not thereby members of one.
        let address = pathname(request).trim_end_matches('/');
        let one_item = segments(address)
            .last()
            .is_some_and(|last| parameter(last) || identifier_like(last));
        let place = self.place(&Site {
            request: (one_item || self.collections.contains(address)).then_some(address),
            envelope: None,
            path,
            own,
        });
        let member = place.member?;
        match place.tie {
            Tie::Declared => Some(place.kind),
            Tie::Named if own => Some(place.kind),
            // The identifier of the item the address names, repeated in what is sent to it:
            // the same resource as the address, and resolved with it. (What is sent to the
            // list itself is a resource that does not exist yet.)
            Tie::Answered if own && one_item => Some(place.kind),
            _ => self.parameter_place(member, value),
        }
    }

    /// The literals of a request that reach both environments as they are written, in a place
    /// where nothing says which kind of resource they name: a segment after a word that is no
    /// kind of resource the run knows (`/reports/by-user/1`), a parameter or a member of the
    /// body whose name says nothing (`author=1`). Where an answer holds such a value under a
    /// member that does name a kind, the request may be the reason, and not the application.
    pub fn carried(&self, request: &str, asked: &[Asked]) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for literal in asked {
            let known = match &literal.at {
                AskedAt::Segment { under, previous } => self.segment_place_under(under, previous),
                AskedAt::Parameter { name } => self.parameter_place(name, &literal.text),
                AskedAt::Body { path, own } => self.body_place(request, path, *own, &literal.text),
            }
            .flatten()
            .is_some();
            if !known && !literal.text.is_empty() && !out.contains(&literal.text) {
                out.push(literal.text.clone());
            }
        }
        out
    }

    /// Whether anything here could make two equal values a question at all.
    pub fn questions_equal_values(&self) -> bool {
        !self.suspect.is_empty()
    }

    /// `named` says the place itself calls the value an identifier (a parameter named
    /// `board_id`), as opposed to a segment of an address, which may be a word of the route.
    fn lookup(&self, kind: Option<usize>, written: &str, named: bool) -> (Resolution, Option<usize>) {
        let mut forms = vec![Value::String(written.to_string())];
        if let Ok(number @ Value::Number(_)) = serde_json::from_str::<Value>(written) {
            forms.push(number);
        }
        for value in &forms {
            let Some(key) = scoped(kind, value) else { continue };
            // A resource that, by its declared key, the candidate does not have: the request
            // is sent as written, and the candidate's "not found" is a finding.
            if self.only_b.contains(&key) {
                return (Resolution::AsWritten, None);
            }
            if self.blocked_b.contains(&key) {
                return (
                    Resolution::Unresolved(
                        "about which two pieces of evidence disagree (`identity.conflicts` in the report), so it is paired with nothing."
                            .to_string(),
                    ),
                    None,
                );
            }
            if self.generated_b.contains(&key) {
                return (
                    Resolution::Unresolved(
                        "which the baseline generated for itself. Nothing establishes which of the candidate's resources is the same one,"
                            .to_string(),
                    ),
                    None,
                );
            }
            if self.open_b.contains(&key) {
                return (
                    Resolution::Unresolved("and nothing establishes which of the candidate's resources is the same one (`identity.problems` in the report says what is missing),".to_string()),
                    None,
                );
            }
            if let Some(&index) = self.forward.get(&key) {
                if index == SHARED {
                    return (Resolution::AsWritten, None);
                }
                let mapping = &self.mappings[index];
                // A variable is each environment's value where the scenario writes the
                // variable. It says nothing about a literal that happens to be equal.
                if !matches!(mapping.evidence, Evidence::Explicit | Evidence::NaturalKey) {
                    continue;
                }
                return (
                    Resolution::Counterpart(mapping.candidate.clone(), mapping.label.clone()),
                    Some(index),
                );
            }
        }
        // A list that could not be read: what depends on it is a request that names one of its
        // resources by an identifier, and nothing else. `/users/me`, `/users/search` and
        // `/users/count` name no resource that way, and are sent as they are written. Where a
        // person said the environments share their identifiers, so is everything.
        if let Some(unread) = kind.and_then(|k| self.unread.get(&k)).filter(|_| !self.stated_shared) {
            if named || identifier_like(written) || unread.identifiers.contains(written) {
                let address = &unread.address;
                let why = format!(
                    "and the list at `{address}` could not be read while establishing which resource is which (see `identity.problems`), so it is not known which of the candidate's resources is meant,"
                );
                return match self.failed.get(address).cloned().flatten() {
                    Some(side) => (Resolution::Unreachable(side, why), None),
                    None => (Resolution::Unresolved(why), None),
                };
            }
        }
        (Resolution::AsWritten, None)
    }

    /// What to do with an identifier that a request, written with the baseline's identifiers,
    /// names in a place for an identifier of `kind`: send the candidate its own
    /// (`Counterpart`), say that it cannot be known which resource is meant there
    /// (`Unresolved`), or send it as written. Only a pair that was stated, declared or
    /// accepted is used. `named` says the place itself calls the value an identifier (a
    /// parameter named `board_id`); a segment of an address may also be a word of the route,
    /// which matters where the list of the kind could not be read. `writing` says the request
    /// changes something: see [`IdentityMap::stands_for_writing`].
    pub fn resolve_in(&self, kind: Option<usize>, written: &str, named: bool, writing: bool) -> Resolution {
        let (resolution, index) = self.lookup(kind, written, named);
        if let Some(refused) = index.filter(|_| writing).and_then(|index| self.stands_for_writing(index)) {
            return refused;
        }
        if let Some(counter) = index.and_then(|i| self.uses.get(i)) {
            counter.fetch_add(1, Ordering::Relaxed);
        }
        resolution
    }

    /// Why a request that changes something is not sent to the candidate's resource of this
    /// pair, when the pair is one the run does not rely on: made by a key from the two lists
    /// and confirmed by nothing, or contradicted by the candidate itself. A read sent through
    /// such a pair shows what the candidate answers, and that is reported. A write sent
    /// through it changes a resource that nothing establishes to be the one the scenario
    /// means.
    fn stands_for_writing(&self, index: usize) -> Option<Resolution> {
        let mapping = self.mappings.get(index)?;
        let theirs = match &mapping.candidate {
            Value::String(text) => format!("`{text}`"),
            other => other.to_string(),
        };
        match mapping.standing {
            Some(Standing::Unconfirmed) => Some(Resolution::Unresolved(format!(
                "which the candidate lists as {theirs} ({}), by a pair made from the two lists alone that nothing else in this run confirms. A request that changes something is not sent to a resource chosen through a pair nothing confirms (a read of the resource by its own identifier, or another answer that refers to it, confirms one),",
                mapping.label
            ))),
            Some(Standing::Contradicted) => Some(Resolution::Unresolved(format!(
                "which the candidate lists as {theirs} ({}), by a pair the candidate itself contradicts (`identity.conflicts` in the report). A request that changes something is not sent to a resource chosen through a pair that is not relied on,",
                mapping.label
            ))),
            _ => None,
        }
    }

    /// The same, for a segment of the address of a request that writes, `under` being the
    /// address before the segment (`/admin/users` for `DELETE /admin/users/17`).
    ///
    /// A pair made by a key belongs to the list it was made from. That another address ends in
    /// the same word does not establish that it holds the same resources, and a request that
    /// changes something is not sent to a resource chosen on a word: there, a number or a short
    /// value that would be replaced is not resolved, and the request is not sent. A value that
    /// names its resource by itself (a UUID) is the same resource at any address, and a pair
    /// stated outright belongs to the resource it was stated for, wherever that is addressed.
    pub fn resolve_for_writing(&self, kind: Option<usize>, under: &str, written: &str) -> Resolution {
        let (resolution, index) = self.lookup(kind, written, false);
        if let (Resolution::Counterpart(..), Some(index)) = (&resolution, index) {
            if let Some(refused) = self.stands_for_writing(index) {
                return refused;
            }
            let under = under.trim_end_matches('/');
            let here = |address: &str| address.trim_end_matches('/') == under;
            if let Some(origin) = self.origin[index].as_deref().filter(|_| !collision_proof(written)) {
                let declared_here = kind
                    .and_then(|kind| self.keyed_at.get(&kind))
                    .is_some_and(|addresses| addresses.iter().any(|address| here(address)));
                if !here(origin) && !declared_here {
                    return Resolution::Unresolved(format!(
                        "which is paired for the list at `{origin}`, in a request that writes under `{under}`. Nothing establishes that `{under}` holds the same resources, and a request that changes something is not sent to a resource chosen because two addresses end in the same word (declare the list at `{under}` under `identity.resources` to say what it holds),"
                    ));
                }
            }
        }
        if let Some(counter) = index.and_then(|i| self.uses.get(i)) {
            counter.fetch_add(1, Ordering::Relaxed);
        }
        resolution
    }

    /// Whether a value in such a place *contains* an identifier that would have to be resolved
    /// (`/boards/7c1f….json`). Nothing is replaced inside a longer value, so the request
    /// cannot be sent to the candidate as its equivalent.
    pub fn names_within(&self, kind: Option<usize>, written: &str) -> Option<String> {
        let parts = pieces(written);
        if parts.len() < 2 {
            return None;
        }
        parts
            .into_iter()
            .filter(|part| word(part))
            .find(|part| {
                matches!(
                    self.lookup(kind, part, false).0,
                    Resolution::Counterpart(..) | Resolution::Unresolved(_)
                )
            })
            .map(str::to_string)
    }

    /// Whether two different values are the two identifiers of one stated or key-made pair,
    /// `key` being where the baseline's is looked up.
    fn is_a_pair(&self, key: &Key, baseline: &Value, candidate: &Value) -> bool {
        baseline != candidate
            && self
                .forward
                .get(key)
                .filter(|index| **index != SHARED)
                .map(|index| &self.mappings[*index])
                .is_some_and(|mapping| {
                    matches!(mapping.evidence, Evidence::Explicit | Evidence::NaturalKey) && mapping.candidate == *candidate
                })
    }

    /// The places of the two answers to `request` where the environments hold the two
    /// different identifiers of one pair. An answer that shows a pair in a place uses each
    /// environment's own identifiers there, whatever the request carried.
    pub fn shown_in(&self, request: &str, baseline: &Value, candidate: &Value) -> HashSet<PlaceClass> {
        let mut shown = HashSet::new();
        let wrapper = envelope(baseline, &self.fields);
        let mut visit = |site: &Site, place: &Place, key: &Key, b: &Value, c: &Value| {
            if self.is_a_pair(key, b, c) {
                shown.insert(self.class(site, place));
            }
        };
        self.walk_together(
            pathname(request),
            wrapper.as_deref(),
            &mut Vec::new(),
            false,
            false,
            baseline,
            candidate,
            0,
            &mut visit,
        );
        shown
    }

    /// Walks the two answers to the request at `address` together, the same resource against
    /// itself, and calls `visit` for every pair of scalars in a place for an identifier, with
    /// where the baseline's is looked up. Not for the identifier of a row that was found by
    /// that identifier: a row found by a number or a short value shows nothing about it (in a
    /// table numbered from 1 there is a row for every such number); a value of a form that
    /// cannot recur by accident is not found by accident either, and is visited.
    #[allow(clippy::too_many_arguments)]
    fn walk_together(
        &self,
        address: &str,
        wrapper: Option<&str>,
        path: &mut Vec<PathElem>,
        own: bool,
        through_pair: bool,
        baseline: &Value,
        candidate: &Value,
        depth: usize,
        visit: &mut dyn FnMut(&Site, &Place, &Key, &Value, &Value),
    ) {
        if depth > 12 {
            return;
        }
        match (baseline, candidate) {
            (Value::Object(b), Value::Object(c)) => {
                let own_member = id_member(b, &self.fields).ok().flatten().map(str::to_string);
                for (key, bv) in b {
                    let Some(cv) = c.get(key) else { continue };
                    let own = own_member.as_deref() == Some(key);
                    path.push(PathElem::Key(key.clone()));
                    self.walk_together(address, wrapper, path, own, own && through_pair, bv, cv, depth + 1, visit);
                    path.pop();
                }
            }
            (Value::Array(b), Value::Array(c)) => {
                let field = b
                    .iter()
                    .chain(c)
                    .find_map(Value::as_object)
                    .and_then(|first| id_member(first, &self.fields).ok().flatten())
                    .map(str::to_string);
                match field {
                    // Resources: each with the one it is established to be, or that has its identifier.
                    Some(field) => {
                        let kind = self.items_kind(&Site {
                            request: Some(address),
                            envelope: wrapper,
                            path,
                            own: false,
                        });
                        // Where only a word says what the list holds, and the two lists hold
                        // the same identifiers as written.
                        path.push(PathElem::Index(0));
                        path.push(PathElem::Key(field.clone()));
                        let by_name = self.by_name_alone(&Site {
                            request: Some(address),
                            envelope: wrapper,
                            path,
                            own: true,
                        });
                        path.pop();
                        path.pop();
                        let listed = |items: &[Value]| {
                            let mut ids: Vec<Option<String>> = items.iter().map(|item| item.get(&field).and_then(typed)).collect();
                            ids.sort();
                            ids
                        };
                        // (Such a list can be read as written or through the pairs, and
                        // nothing is learned from elements whose partners are not known.)
                        let two_readings = by_name
                            && listed(b) == listed(c)
                            && b.iter().any(|item| {
                                item.get(&field)
                                    .is_some_and(|own| self.counterpart_in(kind, own).is_some_and(|theirs| theirs != own))
                            });
                        if two_readings {
                            return;
                        }
                        for (at, item) in b.iter().enumerate() {
                            let Some(own_id) = item.get(&field).filter(|v| scalar(v)) else {
                                continue;
                            };
                            let wanted = self.counterpart_in(kind, own_id).unwrap_or(own_id);
                            if let Some(other) = c.iter().find(|other| other.get(&field) == Some(wanted)) {
                                path.push(PathElem::Index(at));
                                self.walk_together(address, wrapper, path, false, true, item, other, depth + 1, visit);
                                path.pop();
                            }
                        }
                    }
                    // Anything else by position, when the two lists are as long as each other.
                    None if b.len() == c.len() => {
                        for (at, (bv, cv)) in b.iter().zip(c).enumerate() {
                            path.push(PathElem::Index(at));
                            self.walk_together(address, wrapper, path, false, false, bv, cv, depth + 1, visit);
                            path.pop();
                        }
                    }
                    None => {}
                }
            }
            (b, c) if scalar(b) && scalar(c) => {
                let site = Site {
                    request: Some(address),
                    envelope: wrapper,
                    path,
                    own,
                };
                let place = self.place(&site);
                if b.is_number() && !place.identifier {
                    return;
                }
                let Some(key) = scoped(place.kind, b) else { return };
                if own && through_pair && key.0 != ANYWHERE {
                    return;
                }
                visit(&site, &place, &key, b, c);
            }
            _ => {}
        }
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
            environments: if self.unknown {
                "unknown"
            } else if self.independent {
                "independent"
            } else {
                "shared"
            }
            .to_string(),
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
    /// Members of the key declared to hold another resource's identifier, by its kind.
    references: HashMap<String, usize>,
    /// The kind of resource it holds. Settled once every answer has been seen, unless declared.
    kind: usize,
    /// The member that wraps the answer's resources, when the answer is a wrapper.
    envelope: Option<String>,
}

impl Collection {
    /// The answer's own resources, as opposed to something nested in it.
    fn top(&self) -> bool {
        let keys = keys_of(&self.path);
        keys.is_empty() || (keys.len() == 1 && self.envelope.as_deref() == Some(keys[0]))
    }
}

fn keys_of(path: &str) -> Vec<&str> {
    path.trim_start_matches('$')
        .split('.')
        .map(|key| key.trim_end_matches("[*]"))
        .filter(|key| !key.is_empty())
        .collect()
}

/// One side's answer to a read made to establish identity.
#[derive(Debug, Clone, PartialEq)]
pub enum Read {
    Json(Value),
    /// Answered, but not with JSON and a 2xx status: the status.
    Refused(u16),
    /// No usable answer, for a reason that says nothing about the application: a failed
    /// connection, a timeout, a gateway error, a rate limit. Evidence of nothing. The flag
    /// says the environment could not be reached at all, as opposed to answering so.
    Failed(String, bool),
}

/// A read of one item that the scenarios make: the list it is bound to, when the source says
/// (`GET /users` for `/users/{id}`), and its address as written.
#[derive(Debug, Clone)]
pub struct ItemRead {
    pub collection: Option<String>,
    pub path: String,
}

/// A read of one item, to be sent to each environment under its own identifier, that confirms
/// what a declared key paired. `template` is the address with `\u{0}` where the identifier goes.
#[derive(Debug, Clone, PartialEq)]
pub struct Probe {
    pub read: usize,
    pub template: String,
    pub baseline: String,
    pub candidate: String,
}

/// What a declared key found to be one resource in both environments: the two items it joined.
#[derive(Debug, Clone)]
struct Joined {
    /// The pair, where the two identifiers differ. Where the key joined two items that have
    /// the same identifier there is no pair to make, and there is as much to check: that each
    /// environment keeps to the identifier it lists.
    mapping: Option<usize>,
    /// What the resource is called (`users[email=ada@example.com]`).
    label: String,
    /// The address of the list the two items were found in.
    origin: String,
    collection: usize,
    baseline: usize,
    candidate: usize,
}

/// A value seen somewhere that names the baseline resource of something a key joined, in a
/// place that the comparison of the two answers reached without going through the pair itself.
#[derive(Debug)]
struct Seen {
    /// Which, in [`Builder::joined`].
    joined: usize,
    /// What the candidate holds there.
    said: Said,
    address: String,
    source: String,
    /// The candidate's value is itself the identifier of a resource: a different resource is
    /// referred to, which says nothing against the pair.
    another: bool,
    /// What the place is one of. See [`IdentityMap::class`].
    class: PlaceClass,
    /// A person declared that the member refers to the kind.
    declared: bool,
    /// The request carried the baseline's value as it was written, where nothing says what it
    /// names: the candidate may hold it because it was asked with it.
    carried: bool,
}

/// What the candidate holds where the baseline holds its identifier of a joined resource.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Said {
    /// The identifier the candidate lists that resource under, which is another than the
    /// baseline's: the two environments agree on the pair, in a second place.
    Theirs,
    /// The very value the baseline holds, where the candidate lists the resource under
    /// another. Agreement as written, and disagreement about the resource, if the place holds
    /// identifiers of that kind at all.
    AsWritten,
    /// Something else.
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Served {
    Both,
    /// One environment serves the identifier it lists and the other does not: which does not.
    Not(&'static str),
    Neither,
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
    /// Every pair of answers read, to look for what else refers to a paired resource.
    answers: Vec<(String, Value, Value)>,
    labels: HashSet<String>,
    joined: Vec<Joined>,
    /// The baseline's identifier of each joined resource, where it is looked up → `joined`.
    claims: HashMap<Key, usize>,
    seen: Vec<Seen>,
    probing: Vec<usize>,
    /// What the read of one item said about a joined resource, by its place in `joined`.
    served: HashMap<usize, Served>,
    /// Why such a read said nothing, where it was made and did not.
    unanswered: HashMap<usize, String>,
    /// The addresses the reads asked for were sent to, by their place in `probing`.
    probed: Vec<(String, String)>,
    /// Answers that only one environment gave as JSON: the request, the answer, and the
    /// declared resource it was read for.
    partial: Vec<(String, Value, Option<ResourceRule>)>,
    /// Addresses an environment answered with one resource identified by the last segment
    /// of the address: the address before that segment, and the segment.
    self_named: HashSet<(String, String)>,
    /// Identifiers found on both sides that say the environments share identifiers.
    shared_in_lists: usize,
    /// What each request read while establishing identity carried as literals, by the request.
    asked: HashMap<String, Vec<Asked>>,
    /// The lists declared as kinds of their own: the name, the address, the kind.
    declared: Vec<(String, String, usize)>,
    established: bool,
}

impl<'a> Builder<'a> {
    pub fn new(config: &Identity, sensitive: &'a (dyn Fn(&str) -> bool + Sync)) -> Self {
        let mut builder = Builder {
            sensitive,
            config: config.clone(),
            map: IdentityMap {
                fields: config.fields.clone(),
                stated_shared: config.environments == IdentitySpaces::Shared,
                ..IdentityMap::default()
            },
            collections: Vec::new(),
            answers: Vec::new(),
            labels: HashSet::new(),
            joined: Vec::new(),
            claims: HashMap::new(),
            seen: Vec::new(),
            probing: Vec::new(),
            served: HashMap::new(),
            unanswered: HashMap::new(),
            probed: Vec::new(),
            partial: Vec::new(),
            self_named: HashSet::new(),
            shared_in_lists: 0,
            asked: HashMap::new(),
            declared: Vec::new(),
            established: false,
        };
        // What was declared is a kind of resource before anything is read: first the lists
        // that are kinds of their own, then their nouns, then what is known by a noun alone.
        for rule in config
            .resources
            .iter()
            .filter(|rule| rule.items.as_deref().map(keys_of).unwrap_or_default().len() <= 1)
        {
            builder.declared_kind(rule);
        }
        builder.name_declared();
        for rule in &config.resources {
            builder.declared_kind(rule);
        }
        for rule in &config.resources {
            let owner = builder.declared_kind(rule);
            for (member, target) in &rule.references {
                if let Some(target) = config.resources.iter().find(|r| r.name == *target) {
                    let kind = builder.declared_kind(target);
                    builder.map.references.insert((owner, member.clone()), kind);
                }
            }
        }
        for (index, entry) in config.map.iter().enumerate() {
            let label = entry.name.clone().unwrap_or_else(|| format!("mapping {}", index + 1));
            let kinds: Vec<usize> = entry
                .resource
                .iter()
                .map(|resource| builder.map.kinds.register(resource, &[noun(resource)]))
                .collect();
            builder.pair(
                &kinds,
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

    /// The kind a declared resource is. The list at its address is a kind of its own, whatever
    /// other addresses end in the same word. A list nested in an answer, and a second list
    /// declared for an address that already has one, is known by its name and by the member
    /// that holds it.
    fn declared_kind(&mut self, rule: &ResourceRule) -> usize {
        let address = pathname(&rule.request).trim_end_matches('/').to_string();
        let keys = rule.items.as_deref().map(keys_of).unwrap_or_default();
        if keys.len() <= 1 {
            if let Some(kind) = self
                .declared
                .iter()
                .find(|(name, at, _)| *name == rule.name && *at == address)
                .map(|(_, _, kind)| *kind)
            {
                return kind;
            }
            if !self.map.kinds.by_address.contains_key(&address) {
                let kind = self.map.kinds.labels.len();
                self.map.kinds.labels.push(rule.name.clone());
                self.map.kinds.by_address.insert(address.clone(), kind);
                self.declared.push((rule.name.clone(), address, kind));
                return kind;
            }
        }
        let mut nouns = vec![noun(&rule.name)];
        nouns.extend(keys.last().map(|key| noun(key)));
        self.map.kinds.register(&rule.name, &nouns)
    }

    /// Gives every declared list the nouns that refer to it from elsewhere (`user_id`): the
    /// name it was declared under, and then, where no declared resource has that name, the
    /// last word of its address. In the order of the addresses, so that the order of the
    /// declarations has no say.
    fn name_declared(&mut self) {
        let mut declared = self.declared.clone();
        declared.sort_by(|a, b| (a.1.len(), &a.1, &a.0).cmp(&(b.1.len(), &b.1, &b.0)));
        for (name, _, kind) in &declared {
            self.map.kinds.by_noun.entry(noun(name)).or_insert(*kind);
        }
        for (_, address, kind) in &declared {
            if let Some(last) = segments(address)
                .last()
                .filter(|segment| !parameter(segment) && !identifier_like(segment))
            {
                self.map.kinds.by_noun.entry(noun(last)).or_insert(*kind);
            }
        }
    }

    /// Environment variables of the same name: each environment's own value for the same
    /// thing. `uses` says what each variable is written as an identifier of, from where the
    /// scenarios write it: `/orgs/{{org}}` makes `org` the identifier of an `org`.
    pub fn variables(&mut self, baseline: &IndexMap<String, Value>, candidate: &IndexMap<String, Value>, uses: &[(String, String)]) {
        if !self.config.variables {
            return;
        }
        for (name, b) in baseline {
            let Some(c) = candidate.get(name) else { continue };
            if b == c || !scalar(b) || !scalar(c) || (self.sensitive)(name) {
                continue;
            }
            let mut kinds = vec![self.map.kinds.register(name, &[named_for(name).unwrap_or_else(|| noun(name))])];
            for (_, used_as) in uses.iter().filter(|(variable, _)| variable == name) {
                let kind = self.map.kinds.register(used_as, std::slice::from_ref(used_as));
                if !kinds.contains(&kind) {
                    kinds.push(kind);
                }
            }
            self.pair(
                &kinds,
                b,
                c,
                format!("variable {name}"),
                Evidence::Variable,
                format!("each environment's value of the variable `{name}`"),
                None,
            );
            // A variable is text put into a request: whether the configuration wrote `7` or
            // `"7"` says nothing about how an answer writes the same identifier.
            let other = |value: &Value| match value {
                Value::String(text) => serde_json::from_str::<Value>(text).ok().filter(Value::is_number),
                Value::Number(number) => Some(Value::String(number.to_string())),
                _ => None,
            };
            if let (Some(b), Some(c)) = (other(b), other(c)) {
                self.pair(
                    &kinds,
                    &b,
                    &c,
                    format!("variable {name} (as {})", if b.is_number() { "a number" } else { "text" }),
                    Evidence::Variable,
                    format!("each environment's value of the variable `{name}`"),
                    None,
                );
            }
        }
    }

    pub fn note_request(&mut self) {
        self.map.requests += 1;
    }

    /// The literals the request `source` carries as the scenario wrote them. An answer that
    /// holds one of them may hold it because it was asked with it.
    pub fn asked(&mut self, source: &str, literals: Vec<Asked>) {
        self.asked.insert(source.to_string(), literals);
    }

    pub fn problem(&mut self, text: String) {
        if self.map.problems.len() < 20 && !self.map.problems.contains(&text) {
            self.map.problems.push(text);
        }
    }

    /// The read of `source`, made to establish identity, got no usable answer from `side` for
    /// a reason that says nothing about the application, twice. Nothing is concluded from it.
    ///
    /// `unreachable` says the environment could not be reached at all, as opposed to answering
    /// with an error: what depends on the read is then an environment error like any other.
    pub fn failed(&mut self, source: &str, side: &str, why: &str, unreachable: bool) {
        self.problem(format!(
            "`{source}` could not be read while establishing which resource is which: {} ({why}). Nothing is concluded from that read, and a request that names one of its resources by an identifier is not sent in this run",
            if side == "both" {
                "neither environment gave a usable answer".to_string()
            } else {
                format!("the {side} did not give a usable answer")
            }
        ));
        self.map
            .failed
            .insert(pathname(source).to_string(), unreachable.then(|| side.to_string()));
    }

    /// One environment's answer to a read whose other answer was not usable JSON: it failed,
    /// or the application refused it. Nothing is paired from one side. The answer is kept for
    /// what it shows about the request alone: which values are identifiers of the resources
    /// it lists, and whether it is the address of one resource named by its identifier.
    pub fn answered(&mut self, source: &str, answer: &Value, rule: Option<&ResourceRule>) {
        self.note_self_named(source, answer);
        if self.partial.len() < 200 {
            self.partial.push((source.to_string(), answer.clone(), rule.cloned()));
        }
    }

    fn note_self_named(&mut self, source: &str, answer: &Value) {
        if let Some(named) = named_by_address(source, answer, &self.config.fields) {
            self.self_named.insert(named);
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

    /// Where a value is kept: among every kind when it names its resource by itself,
    /// otherwise under each of the kinds it was established for.
    fn keys(kinds: &[usize], value: &Value) -> Vec<Key> {
        let Some(text) = typed(value) else { return Vec::new() };
        if value.as_str().is_some_and(collision_proof) {
            return vec![(ANYWHERE, text)];
        }
        kinds.iter().map(|kind| (kind + 1, text.clone())).collect()
    }

    /// Records a pair for these kinds of resource, unless it contradicts one already
    /// recorded: then neither stands. Returns the mapping the two values now are.
    #[allow(clippy::too_many_arguments)]
    fn pair(
        &mut self,
        kinds: &[usize],
        baseline: &Value,
        candidate: &Value,
        label: String,
        evidence: Evidence,
        basis: String,
        source: Option<String>,
    ) -> Option<usize> {
        let (kb, kc) = (Self::keys(kinds, baseline), Self::keys(kinds, candidate));
        if kb.is_empty() || kc.is_empty() {
            return None;
        }
        if kb.iter().any(|k| self.map.blocked_b.contains(k)) || kc.iter().any(|k| self.map.blocked_c.contains(k)) {
            return None;
        }
        let existing_b: Option<usize> = kb.iter().find_map(|k| self.map.forward.get(k).copied());
        let existing_c: Option<usize> = kc.iter().find_map(|k| self.map.backward.get(k).copied());
        let agrees = |index: Option<usize>| match index {
            None => true,
            Some(SHARED) => baseline == candidate,
            Some(i) => self.map.mappings[i].baseline == *baseline && self.map.mappings[i].candidate == *candidate,
        };
        if !agrees(existing_b) || !agrees(existing_c) {
            self.conflict(&kb, &kc, baseline, candidate, existing_b, existing_c, &label);
            return None;
        }
        if let Some(index) = existing_b.or(existing_c) {
            // Already known, by the same pairing; now also for these kinds.
            for key in kb {
                self.map.forward.entry(key).or_insert(index);
            }
            for key in kc {
                self.map.backward.entry(key).or_insert(index);
            }
            return (index != SHARED).then_some(index);
        }
        if baseline == candidate {
            for key in kb {
                self.map.forward.insert(key, SHARED);
            }
            for key in kc {
                self.map.backward.insert(key, SHARED);
            }
            self.map.shared += 1;
            return None;
        }
        if self.map.mappings.len() >= MAX_MAPPINGS {
            return None;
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
            standing: Some(if evidence == Evidence::NaturalKey {
                Standing::Unconfirmed
            } else {
                Standing::Stated
            }),
        });
        self.map.uses.push(AtomicUsize::new(0));
        self.map.origin.push(None);
        self.map.doubt.push(None);
        for key in kb {
            self.map.forward.insert(key, index);
        }
        for key in kc {
            self.map.backward.insert(key, index);
        }
        Some(index)
    }

    #[allow(clippy::too_many_arguments)]
    fn conflict(
        &mut self,
        kb: &[Key],
        kc: &[Key],
        baseline: &Value,
        candidate: &Value,
        existing_b: Option<usize>,
        existing_c: Option<usize>,
        label: &str,
    ) {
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
        self.map.blocked_b.extend(kb.iter().cloned());
        self.map.blocked_c.extend(kc.iter().cloned());
        for index in retire {
            // The earlier pairing no longer stands either.
            let gone: Vec<Key> = self
                .map
                .forward
                .iter()
                .filter(|(_, i)| **i == index)
                .map(|(k, _)| k.clone())
                .collect();
            for key in gone {
                if index != SHARED || kb.contains(&key) {
                    self.map.forward.remove(&key);
                    self.map.blocked_b.insert(key);
                }
            }
            let gone: Vec<Key> = self
                .map
                .backward
                .iter()
                .filter(|(_, i)| **i == index)
                .map(|(k, _)| k.clone())
                .collect();
            for key in gone {
                if index != SHARED || kc.contains(&key) {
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
        let wrapper = envelope(baseline, &fields);
        for collection in &mut found {
            collection.envelope = wrapper.clone();
        }
        self.collections.extend(found);
        self.note_self_named(source, baseline);
        self.note_self_named(source, candidate);
        self.answers.push((source.to_string(), baseline.clone(), candidate.clone()));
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
        let kind = self.declared_kind(rule);
        // A list that is one of several in the answer is named by the member that holds it.
        let wrapper = envelope(baseline, &self.config.fields);
        if let Some([member]) = rule.items.as_deref().map(keys_of).as_deref() {
            if wrapper.as_deref() != Some(*member) {
                self.map.kinds.by_noun.entry(noun(member)).or_insert(kind);
            }
        }
        let references = rule
            .references
            .keys()
            .filter_map(|member| {
                self.map
                    .references
                    .get(&(kind, member.clone()))
                    .map(|target| (member.clone(), *target))
            })
            .collect();
        // Where the list is nested in the answer, the request is not thereby one that lists it.
        if rule.items.as_deref().map(keys_of).map_or(true, |keys| keys.len() <= 1) {
            self.map.collections.insert(pathname(&source).to_string());
            self.map
                .keyed_at
                .entry(kind)
                .or_default()
                .insert(pathname(&source).trim_end_matches('/').to_string());
        }
        self.collections.push(Collection {
            source: source.clone(),
            path: rule.items.clone().unwrap_or_else(|| "$".to_string()),
            id_field,
            baseline: b,
            candidate: c,
            list: true,
            key: Some(rule.key.clone()),
            name: Some(rule.name.clone()),
            references,
            kind,
            envelope: wrapper,
        });
        self.answers.push((source, baseline.clone(), candidate.clone()));
        Ok(())
    }

    /// The kind of the resources a place in an answer holds: the request's own kind for the
    /// answer's own resources, the kind the holding member is named for otherwise.
    fn kind_of(&mut self, collection: &Collection) -> usize {
        let name = if collection.top() {
            // The list a person declared at this address, read again by a scenario.
            if let Some(kind) = self.map.declared_at(pathname(&collection.source)) {
                return kind;
            }
            self.map.route_noun(&collection.source)
        } else {
            keys_of(&collection.path).last().map(|key| noun(key))
        };
        // A place nothing names is a kind of its own, which nothing else can refer to.
        let name = name.unwrap_or_else(|| format!("\u{1f}{}{}", pathname(&collection.source), collection.path));
        self.map.kinds.register(&name, std::slice::from_ref(&name))
    }

    /// Each resource of one side of a keyed list, by the value of its key, and the resources
    /// whose key cannot be read yet. Every member of the key is taken as it is written, with
    /// its JSON type. The one exception is a member declared to hold the identifier of another
    /// resource: on the baseline's side it is read as the candidate's identifier of that
    /// resource, through that resource's own pairs and no others, and is undefined while that
    /// resource is not paired.
    fn by_key(&self, collection: &Collection, baseline_side: bool) -> (BTreeMap<String, Vec<usize>>, Vec<usize>) {
        let key = collection.key.clone().unwrap_or_default();
        let items = if baseline_side {
            &collection.baseline
        } else {
            &collection.candidate
        };
        let mut by_key: BTreeMap<String, Vec<usize>> = BTreeMap::new();
        let mut pending = Vec::new();
        'items: for (at, item) in items.iter().enumerate() {
            let mut parts = Vec::with_capacity(key.len());
            let whole = Value::Object(item.clone());
            for member in &key {
                let Some(value) = lookup(&whole, member).filter(|v| !v.is_null()) else {
                    continue 'items;
                };
                let value = match collection.references.get(member).filter(|_| baseline_side) {
                    Some(target) => match scoped(Some(*target), value).and_then(|k| self.map.forward.get(&k).copied()) {
                        Some(SHARED) => value.clone(),
                        Some(index) => self.map.mappings[index].candidate.clone(),
                        None => {
                            pending.push(at);
                            continue 'items;
                        }
                    },
                    None => value.clone(),
                };
                parts.push(match &value {
                    Value::String(text) => format!("s:{text}"),
                    other => format!("j:{other}"),
                });
            }
            by_key.entry(parts.join("\u{1f}")).or_default().push(at);
        }
        (by_key, pending)
    }

    /// The key of a resource as a person reads it, or a mark where its members are redacted.
    fn shown(&self, collection: &Collection, item: &Map<String, Value>) -> String {
        let key = collection.key.clone().unwrap_or_default();
        if key
            .iter()
            .any(|member| (self.sensitive)(member.rsplit('.').next().unwrap_or(member)))
        {
            return crate::redact::REDACTED.to_string();
        }
        key.iter()
            .map(|member| match lookup(&Value::Object(item.clone()), member) {
                Some(Value::String(text)) => text.clone(),
                Some(other) => other.to_string(),
                None => String::new(),
            })
            .collect::<Vec<_>>()
            .join(", ")
    }

    /// Establishes every pair from what was read, and says which reads of single items would
    /// confirm the pairs a key made: at most `budget` of them, for the pairs nothing read so
    /// far already confirms. Their answers are given to [`Builder::confirm`].
    pub fn establish(&mut self, reads: &[ItemRead], budget: usize) -> Vec<Probe> {
        if self.established {
            return Vec::new();
        }
        self.established = true;
        let mut collections = std::mem::take(&mut self.collections);
        let id = |item: &Map<String, Value>, field: &str| item.get(field).filter(|v| scalar(v)).cloned();

        // Which addresses list resources, and then which kind of resource each place holds.
        for collection in collections.iter().filter(|c| c.list && c.key.is_none() && c.top()) {
            self.map.collections.insert(pathname(&collection.source).to_string());
        }
        // An address whose read failed is still one that lists resources, as far as an answer
        // under it goes: `/users/me` and `/users/usr_1` are users, whatever `/users` said.
        let mut failed: Vec<String> = self.map.failed.keys().cloned().collect();
        failed.sort();
        for address in &failed {
            self.map.collections.insert(address.trim_end_matches('/').to_string());
        }
        for collection in collections.iter_mut().filter(|c| c.key.is_none()) {
            collection.kind = self.kind_of(collection);
        }
        // A list at an address that only ends in the word of a kind declared elsewhere, holding
        // the same resources in both environments, value for value, under the same
        // identifiers: its items are asked for as they are written.
        for collection in collections.iter().filter(|c| c.list && c.key.is_none() && c.top()) {
            let address = pathname(&collection.source).trim_end_matches('/');
            if !self.map.elsewhere(collection.kind, address) {
                continue;
            }
            let listed = |items: &[Map<String, Value>]| -> Option<BTreeMap<String, Map<String, Value>>> {
                let by_id: BTreeMap<String, Map<String, Value>> = items
                    .iter()
                    .map(|item| Some((item.get(&collection.id_field).and_then(typed)?, item.clone())))
                    .collect::<Option<_>>()?;
                (by_id.len() == items.len()).then_some(by_id)
            };
            if let (Some(b), Some(c)) = (listed(&collection.baseline), listed(&collection.candidate)) {
                if !b.is_empty() && b == c {
                    self.map.as_written.insert(address.to_string());
                }
            }
        }
        // A list that could not be read: nothing is known about the identifiers of its kind,
        // unless another read showed the same list.
        for address in failed {
            let Some(last) = segments(&address)
                .last()
                .copied()
                .filter(|segment| !parameter(segment) && !identifier_like(segment))
            else {
                continue;
            };
            let name = noun(last);
            let kind = match self.map.kinds.by_address.get(address.trim_end_matches('/')) {
                Some(declared) => *declared,
                None => self.map.kinds.register(&name, std::slice::from_ref(&name)),
            };
            let list = address.trim_end_matches('/');
            // (Another read of that address, not another address that answers with resources
            // of the same kind: a search that found two users is not the list of users.)
            let read_otherwise = collections
                .iter()
                .any(|c| c.kind == kind && c.list && c.top() && pathname(&c.source).trim_end_matches('/') == list);
            if read_otherwise {
                continue;
            }
            // What is known to be an identifier of one of its resources all the same: what
            // the environment that did answer lists, and what an address under the list was
            // answered with as the identifier of the resource served there.
            let mut identifiers: HashSet<String> = HashSet::new();
            for (source, answer, rule) in &self.partial {
                if pathname(source).trim_end_matches('/') == list {
                    identifiers.extend(listed_identifiers(answer, rule.as_ref(), &self.config.fields));
                }
            }
            identifiers.extend(
                self.self_named
                    .iter()
                    .filter(|(under, _)| under == list)
                    .map(|(_, segment)| segment.clone()),
            );
            self.map.unread.insert(kind, Unread { address, identifiers });
        }

        // Identifiers that are literally the same string on both sides are the same resource.
        // Numbers are not assumed to be: `1` is the first row of anything.
        for collection in &collections {
            let theirs: HashSet<String> = collection
                .candidate
                .iter()
                .filter_map(|item| id(item, &collection.id_field))
                .filter(Value::is_string)
                .filter_map(|v| typed(&v))
                .collect();
            for item in &collection.baseline {
                if let Some(value) = id(item, &collection.id_field).filter(Value::is_string) {
                    if typed(&value).is_some_and(|k| theirs.contains(&k)) {
                        let before = self.map.shared;
                        self.pair(
                            &[collection.kind],
                            &value,
                            &value,
                            String::new(),
                            Evidence::Content,
                            String::new(),
                            None,
                        );
                        // An identifier a list holds on both sides, or one of a generated
                        // form, says the environments share identifiers. The fixed name of
                        // the one object at a fixed address (`/settings`: `default`) does not.
                        if self.map.shared > before && (collection.list || value.as_str().is_some_and(|text| shape(text).is_some())) {
                            self.shared_in_lists += 1;
                        }
                    }
                }
            }
        }

        // Declared natural keys. More than once, because a key may include a member declared
        // to refer to another resource, which is the same on both sides only once that
        // resource has been paired. The order of the declarations does not matter.
        let mut confused: HashSet<(usize, String)> = HashSet::new();
        for _round in 0..collections.len() + 2 {
            let before = self.map.mappings.len() + self.map.shared + self.map.ambiguous.len() + confused.len();
            // One environment lists two keyed resources under one identifier, where the other
            // lists the same two under two: in one list, or, for an identifier that names its
            // resource wherever it stands, in two. That environment contradicts itself and the
            // other does not: a change where those lists are answered. Which resource the
            // identifier names there is anybody's guess, so neither is paired.
            for baseline_side in [true, false] {
                let (side, other_side) = if baseline_side {
                    ("baseline", "candidate")
                } else {
                    ("candidate", "baseline")
                };
                // Where each identifier of this side is looked up → the resources listed
                // under it: the list, the key, the label, the other side's identifier.
                let mut under: BTreeMap<Key, Vec<(usize, String, String, Value)>> = BTreeMap::new();
                let mut written: HashMap<Key, Value> = HashMap::new();
                for (at, collection) in collections.iter().enumerate().filter(|(_, c)| c.key.is_some()) {
                    let key = collection.key.clone().unwrap_or_default();
                    let name = collection.name.clone().unwrap_or_default();
                    let (mine, theirs) = (self.by_key(collection, baseline_side).0, self.by_key(collection, !baseline_side).0);
                    let (items, others) = if baseline_side {
                        (&collection.baseline, &collection.candidate)
                    } else {
                        (&collection.candidate, &collection.baseline)
                    };
                    for (k, rows) in &mine {
                        let (&[row], Some(&[other])) = (rows.as_slice(), theirs.get(k).map(Vec::as_slice)) else {
                            continue;
                        };
                        let (Some(listed), Some(theirs_id)) =
                            (id(&items[row], &collection.id_field), id(&others[other], &collection.id_field))
                        else {
                            continue;
                        };
                        let label = format!("{name}[{}={}]", key.join(","), self.shown(collection, &items[row]));
                        for scope in Self::keys(&[collection.kind], &listed) {
                            written.entry(scope.clone()).or_insert_with(|| listed.clone());
                            under
                                .entry(scope)
                                .or_default()
                                .push((at, k.clone(), label.clone(), theirs_id.clone()));
                        }
                    }
                }
                for (scope, rows) in under {
                    let theirs: HashSet<Key> = rows
                        .iter()
                        .flat_map(|(at, _, _, theirs_id)| Self::keys(&[collections[*at].kind], theirs_id))
                        .collect();
                    if rows.len() < 2 || theirs.len() != rows.len() || rows.iter().any(|(at, k, _, _)| confused.contains(&(*at, k.clone())))
                    {
                        continue;
                    }
                    let Some(value) = written.get(&scope).cloned() else { continue };
                    let show = |v: &Value| match v {
                        Value::String(text) => format!("`{text}`"),
                        other => other.to_string(),
                    };
                    let why = format!(
                        "the {side} lists {} resources under the identifier {} ({}), where the {other_side} lists them under {}",
                        rows.len(),
                        show(&value),
                        rows.iter().map(|(_, _, label, _)| label.as_str()).collect::<Vec<_>>().join(" and "),
                        rows.iter()
                            .map(|(_, _, _, theirs_id)| show(theirs_id))
                            .collect::<Vec<_>>()
                            .join(" and ")
                    );
                    for (at, k, _, theirs_id) in &rows {
                        let origin = pathname(&collections[*at].source).to_string();
                        let entries = [
                            (vec![scope.clone()], baseline_side),
                            (Self::keys(&[collections[*at].kind], theirs_id), !baseline_side),
                        ];
                        for (keys, on_baseline) in entries {
                            for key in keys {
                                let (blocked, confused_at) = if on_baseline {
                                    (&mut self.map.blocked_b, &mut self.map.confused_b)
                                } else {
                                    (&mut self.map.blocked_c, &mut self.map.confused_c)
                                };
                                blocked.insert(key.clone());
                                let known = confused_at.entry(key).or_default();
                                if !known.iter().any(|(at, _)| *at == origin) {
                                    known.push((origin.clone(), why.clone()));
                                }
                            }
                        }
                        confused.insert((*at, k.clone()));
                    }
                    self.map.conflicts.push(Conflict {
                        value,
                        side: side.to_string(),
                        claims: rows.iter().map(|(_, _, _, theirs_id)| theirs_id.clone()).collect(),
                        explanation: format!("{why}; neither resource is paired, and the identifier is a change where it is listed"),
                    });
                }
            }
            for (at, collection) in collections.iter().enumerate().filter(|(_, c)| c.key.is_some()) {
                let key = collection.key.clone().unwrap_or_default();
                let name = collection.name.clone().unwrap_or_default();
                let ((by_b, _), (by_c, _)) = (self.by_key(collection, true), self.by_key(collection, false));
                for (k, at_b) in &by_b {
                    let Some(at_c) = by_c.get(k) else { continue };
                    if confused.contains(&(at, k.clone())) {
                        continue;
                    }
                    let shown = self.shown(collection, &collection.baseline[at_b[0]]);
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
                    let label = format!("{name}[{}={shown}]", key.join(","));
                    let made = self.pair(
                        &[collection.kind],
                        &b,
                        &c,
                        label.clone(),
                        Evidence::NaturalKey,
                        format!("natural key {} = {shown}", key.join(", ")),
                        Some(collection.source.clone()),
                    );
                    let origin = pathname(&collection.source).to_string();
                    let Some(index) = made
                        .filter(|index| self.map.origin[*index].is_none() && self.map.mappings[*index].evidence == Evidence::NaturalKey)
                    else {
                        // The key joined two items that have the same identifier. There is no
                        // pair to make of that, and as much to check: an environment that
                        // lists the resource under an identifier it does not itself keep to
                        // has the same value here for another reason than being the same.
                        // (A pair another declaration already made is the same claim, here
                        // for this kind of resource as well.)
                        if let Some(known) = made.and_then(|index| self.joined.iter().position(|joined| joined.mapping == Some(index))) {
                            for claim in Self::keys(&[collection.kind], &b) {
                                self.claims.entry(claim).or_insert(known);
                            }
                        }
                        let claim = scoped(Some(collection.kind), &b)
                            .filter(|claim| b == c && self.map.forward.get(claim) == Some(&SHARED) && !self.claims.contains_key(claim));
                        if let Some(claim) = claim {
                            self.claims.insert(claim, self.joined.len());
                            self.joined.push(Joined {
                                mapping: None,
                                label,
                                origin,
                                collection: at,
                                baseline: at_b[0],
                                candidate: at_c[0],
                            });
                        }
                        continue;
                    };
                    self.map.origin[index] = Some(origin.clone());
                    for claim in Self::keys(&[collection.kind], &b) {
                        self.claims.entry(claim).or_insert(self.joined.len());
                    }
                    self.joined.push(Joined {
                        mapping: Some(index),
                        label: self.map.mappings[index].label.clone(),
                        origin,
                        collection: at,
                        baseline: at_b[0],
                        candidate: at_c[0],
                    });
                    let items = (collection.path != "$").then(|| collection.path.clone());
                    match self
                        .map
                        .keyed
                        .iter_mut()
                        .find(|(source, path, _)| *source == collection.source && *path == items)
                    {
                        Some((_, _, pairs)) => pairs.push(index),
                        None => self.map.keyed.push((collection.source.clone(), items, vec![index])),
                    }
                    // The same resource has one way of writing its identifier.
                    let form = |value: &Value| match value {
                        Value::String(text) => match shape(text) {
                            Some(Shape::Uuid) => "a UUID",
                            Some(Shape::Ulid) => "a ULID",
                            Some(Shape::ObjectId) => "an object identifier of 24 hexadecimal characters",
                            Some(Shape::Prefixed) => "a prefixed token",
                            None => "text of no particular form",
                        },
                        _ => "a number",
                    };
                    if form(&b) != form(&c) {
                        self.contradict(
                            index,
                            format!(
                                "is not written the same way in the two lists: its identifier is {} in the baseline and {} in the candidate",
                                form(&b),
                                form(&c)
                            ),
                            Vec::new(),
                        );
                    } else if self.map.stated_shared {
                        // A person said the two environments hold the same data under the
                        // same identifiers. The key finds the resource; that its identifier
                        // differs is then the difference, and no pair to be confirmed.
                        self.contradict(
                            index,
                            "has a different identifier in each environment, where `identity.environments: shared` says the two hold the same data under the same identifiers".to_string(),
                            Vec::new(),
                        );
                    }
                }
            }
            if self.map.mappings.len() + self.map.shared + self.map.ambiguous.len() + confused.len() == before {
                break;
            }
        }

        // A key that no resource of one side has says nothing about either side.
        let mut keyless: HashSet<usize> = HashSet::new();
        for (at, collection) in collections.iter().enumerate().filter(|(_, c)| c.key.is_some()) {
            let key = collection.key.clone().unwrap_or_default();
            let complete = |item: &Map<String, Value>| {
                key.iter()
                    .all(|member| lookup(&Value::Object(item.clone()), member).is_some_and(|v| !v.is_null()))
            };
            let (has_b, has_c) = (collection.baseline.iter().any(complete), collection.candidate.iter().any(complete));
            if collection.baseline.is_empty() || collection.candidate.is_empty() || has_b == has_c {
                continue;
            }
            keyless.insert(at);
            self.problem(format!(
                "`identity.resources` entry `{}`: no resource listed by the {} has the key ({}), so nothing in this list could be paired and nothing is known to be missing. Requests and values that name these resources are inconclusive",
                collection.name.clone().unwrap_or_default(),
                if has_b { "candidate" } else { "baseline" },
                key.iter().map(|member| format!("`{member}`")).collect::<Vec<_>>().join(", ")
            ));
            for item in &collection.baseline {
                if let Some(k) = id(item, &collection.id_field).and_then(|v| scoped(Some(collection.kind), &v)) {
                    if !self.map.forward.contains_key(&k) {
                        self.map.open_b.insert(k);
                    }
                }
            }
            for item in &collection.candidate {
                if let Some(k) = id(item, &collection.id_field).and_then(|v| scoped(Some(collection.kind), &v)) {
                    if !self.map.backward.contains_key(&k) {
                        self.map.open_c.insert(k);
                    }
                }
            }
        }

        // A key that paired nothing, one of whose members holds exactly the identifiers that
        // another declared resource lists. Such a member is compared as it is written, which
        // differs wherever the identifiers do. That it refers to the other resource is for
        // the configuration to say; what the run can do is say that it looks that way.
        for (at, collection) in collections.iter().enumerate().filter(|(_, c)| c.key.is_some()) {
            let paired = |items: &[Map<String, Value>], known: &HashMap<Key, usize>| {
                items
                    .iter()
                    .filter_map(|item| id(item, &collection.id_field).and_then(|v| scoped(Some(collection.kind), &v)))
                    .any(|k| known.contains_key(&k))
            };
            if keyless.contains(&at)
                || collection.baseline.is_empty()
                || collection.candidate.is_empty()
                || paired(&collection.baseline, &self.map.forward)
                || paired(&collection.candidate, &self.map.backward)
            {
                continue;
            }
            let key = collection.key.clone().unwrap_or_default();
            for member in key.iter().filter(|member| !collection.references.contains_key(*member)) {
                let held = |items: &[Map<String, Value>]| -> Vec<String> {
                    items
                        .iter()
                        .filter_map(|item| lookup(&Value::Object(item.clone()), member).and_then(typed))
                        .collect()
                };
                let (held_b, held_c) = (held(&collection.baseline), held(&collection.candidate));
                let lists = |other: &Collection, items: &[Map<String, Value>], held: &[String]| {
                    let ids: HashSet<String> = items
                        .iter()
                        .filter_map(|item| id(item, &other.id_field))
                        .filter_map(|v| typed(&v))
                        .collect();
                    !held.is_empty() && held.iter().all(|value| ids.contains(value))
                };
                let target = collections
                    .iter()
                    .filter(|other| other.key.is_some() && other.name != collection.name)
                    .find(|other| lists(other, &other.baseline, &held_b) && lists(other, &other.candidate, &held_c));
                if let Some(target) = target {
                    let (own, theirs) = (collection.name.clone().unwrap_or_default(), target.name.clone().unwrap_or_default());
                    self.problem(format!(
                        "`identity.resources` entry `{own}`: no resource was paired by its key, and every `{member}` is an identifier that `{theirs}` lists. A member of a key is compared as it is written; if `{member}` holds the identifier of one of `{theirs}`, say so on the entry with `references: {{ {member}: {theirs} }}`. Until then nothing is known about which of these resources is which, or whether any is missing"
                    ));
                    // Not "missing on one side": the key as written could not have matched.
                    keyless.insert(at);
                    for item in &collection.baseline {
                        if let Some(k) = id(item, &collection.id_field).and_then(|v| scoped(Some(collection.kind), &v)) {
                            self.map.open_b.insert(k);
                        }
                    }
                    for item in &collection.candidate {
                        if let Some(k) = id(item, &collection.id_field).and_then(|v| scoped(Some(collection.kind), &v)) {
                            self.map.open_c.insert(k);
                        }
                    }
                }
            }
        }

        // A resource whose declared key has no partner on the other side exists on one side
        // only. One whose key has a partner that could not be paired with it (a conflict, a
        // key two resources share), or whose key cannot be read, is not thereby missing:
        // nothing is established about it.
        for (at, collection) in collections.iter().enumerate().filter(|(_, c)| c.key.is_some()) {
            if keyless.contains(&at) {
                continue;
            }
            let ((by_b, pending_b), (by_c, pending_c)) = (self.by_key(collection, true), self.by_key(collection, false));
            for baseline_side in [true, false] {
                let (items, mine, theirs, pending) = if baseline_side {
                    (&collection.baseline, &by_b, &by_c, &pending_b)
                } else {
                    (&collection.candidate, &by_c, &by_b, &pending_c)
                };
                let key_of = |at: usize| id(&items[at], &collection.id_field).and_then(|v| scoped(Some(collection.kind), &v));
                let (mut alone, mut open) = (Vec::new(), Vec::new());
                for (k, places) in mine {
                    for k_id in places.iter().filter_map(|at| key_of(*at)) {
                        let (known, blocked) = if baseline_side {
                            (self.map.forward.contains_key(&k_id), self.map.blocked_b.contains(&k_id))
                        } else {
                            (self.map.backward.contains_key(&k_id), self.map.blocked_c.contains(&k_id))
                        };
                        if known || blocked {
                            continue;
                        }
                        if theirs.contains_key(k) {
                            open.push(k_id);
                        } else {
                            alone.push(k_id);
                        }
                    }
                }
                open.extend(pending.iter().filter_map(|at| key_of(*at)));
                if baseline_side {
                    self.map.only_in_baseline += alone.len();
                    self.map.only_b.extend(alone);
                    self.map.open_b.extend(open);
                } else {
                    self.map.only_in_candidate += alone.len();
                    self.map.only_c.extend(alone);
                    self.map.open_c.extend(open);
                }
            }
        }

        // Everything else is not paired. Resources that look alike are not thereby the same
        // resource. What would pair them, if a person declared it, is proposed.
        // A list whose two sides have no identifier in common holds identifiers each environment
        // generated for itself. What is unpaired among them is unknown, not changed.
        for collection in collections.iter().filter(|c| c.list) {
            let ids = |items: &[Map<String, Value>]| -> Vec<Value> {
                items
                    .iter()
                    .filter_map(|item| id(item, &collection.id_field))
                    .filter(Value::is_string)
                    .collect()
            };
            let (b, c) = (ids(&collection.baseline), ids(&collection.candidate));
            if b.is_empty() || c.is_empty() || b.len() != collection.baseline.len() || b.iter().any(|x| c.contains(x)) {
                continue;
            }
            for key in b.iter().filter_map(|v| scoped(Some(collection.kind), v)) {
                if !self.map.forward.contains_key(&key) && !self.map.only_b.contains(&key) && !self.map.open_b.contains(&key) {
                    self.map.generated_b.insert(key);
                }
            }
            for key in c.iter().filter_map(|v| scoped(Some(collection.kind), v)) {
                if !self.map.backward.contains_key(&key) && !self.map.only_c.contains(&key) && !self.map.open_c.contains(&key) {
                    self.map.generated_c.insert(key);
                }
            }
        }
        for collection in collections.iter().filter(|c| c.list) {
            let numbers = |items: &[Map<String, Value>]| -> HashSet<String> {
                items
                    .iter()
                    .filter_map(|item| id(item, &collection.id_field))
                    .filter(Value::is_number)
                    .filter_map(|v| typed(&v))
                    .collect()
            };
            let (b, c) = (numbers(&collection.baseline), numbers(&collection.candidate));
            self.map
                .common_numbers
                .extend(b.intersection(&c).map(|text| (collection.kind + 1, text.clone())));
        }

        // A further identifier on a resource: `stock_id` on stock entry 4, a different value in
        // each environment. It is never paired from the answers: a value the candidate gets
        // consistently wrong looks exactly like one it generated for itself. What can be told
        // from one list is narrower. Where every resource of the list that has a value for it
        // (two or more, each the same resource on both sides by its own identifier) has a
        // different value in each environment, no value occurs on both sides, and none is the
        // identifier of anything that was listed, each environment evidently issues its own:
        // the difference is unsettled, for that member of that kind of resource. A resource
        // that has no value for it on either side (null, empty, absent) is evidence of
        // neither; one that has the same value on both sides is evidence that values are
        // shared. One resource that differs among others that do not is a difference like any
        // other.
        let listed: HashSet<String> = collections
            .iter()
            .flat_map(|c| c.baseline.iter().chain(&c.candidate).filter_map(|item| id(item, &c.id_field)))
            .filter_map(|v| typed(&v))
            .collect();
        // Every value each side shows under each identifier-named member of each kind of
        // resource, wherever a resource of that kind was seen: a value that one environment
        // generated for itself is not found in the other, in any answer.
        type Sides<'v> = (HashSet<&'v str>, HashSet<&'v str>);
        let mut shown: HashMap<(usize, &str), Sides> = HashMap::new();
        for collection in &collections {
            for (items, baseline_side) in [(&collection.baseline, true), (&collection.candidate, false)] {
                for (member, value) in items.iter().flatten() {
                    if let Some(text) = value.as_str().filter(|text| !text.is_empty()) {
                        let entry = shown.entry((collection.kind, member.as_str())).or_default();
                        if baseline_side {
                            entry.0.insert(text);
                        } else {
                            entry.1.insert(text);
                        }
                    }
                }
            }
        }
        // (Not where a person said the environments share their identifiers: there a second
        // identifier that differs is a difference.)
        for collection in collections.iter().filter(|c| c.list && !self.map.stated_shared) {
            // For each such member: whether every resource of the list that has a value for it
            // differs in it, and how many do.
            let mut members: IndexMap<&str, (bool, usize)> = IndexMap::new();
            for b in &collection.baseline {
                let Some(own) = id(b, &collection.id_field) else { continue };
                let wanted = self.map.counterpart_in(Some(collection.kind), &own).cloned().unwrap_or(own);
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
                    let entry = members.entry(member.as_str()).or_insert((true, 0));
                    // No value at all: null, an empty string, or nothing.
                    let none = |value: Option<&Value>| value.map_or(true, |v| v.is_null() || v.as_str().is_some_and(str::is_empty));
                    match (x.as_str(), c.get(member).and_then(Value::as_str)) {
                        (Some(xs), Some(ys)) if xs != ys && !xs.is_empty() && !ys.is_empty() => entry.1 += 1,
                        // A resource that has no value for it on either side says nothing
                        // about where the values of the others come from.
                        _ if none(Some(x)) && none(c.get(member)) => {}
                        // The same value on both sides, a value on one side only, or not two
                        // strings, for one resource: not this.
                        _ => entry.0 = false,
                    }
                }
            }
            for (member, (every, differing)) in members {
                let Some((theirs_b, theirs_c)) = shown.get(&(collection.kind, member)) else {
                    continue;
                };
                let apart = theirs_b.is_disjoint(theirs_c);
                let unlisted = theirs_b.iter().chain(theirs_c).all(|value| !listed.contains(&format!("s:{value}")));
                if every && differing >= 2 && apart && unlisted {
                    self.map.generated_members.insert((collection.kind, member.to_string()));
                    // Such a value of a form that cannot recur by accident is that identifier
                    // wherever it is written: in another answer it is unsettled too, and a
                    // request that names a resource by it cannot be sent to the candidate as
                    // the name of anything. A short value is not marked: it may be anything.
                    for (values, baseline_side) in [(theirs_b, true), (theirs_c, false)] {
                        for value in values.iter().filter(|value| collision_proof(value)) {
                            let key = (ANYWHERE, format!("s:{value}"));
                            if baseline_side && !self.map.forward.contains_key(&key) {
                                self.map.generated_b.insert(key);
                            } else if !baseline_side && !self.map.backward.contains_key(&key) {
                                self.map.generated_c.insert(key);
                            }
                        }
                    }
                }
            }
        }

        let declared: HashSet<(&str, &str)> = collections
            .iter()
            .filter(|c| c.key.is_some())
            .map(|c| (pathname(&c.source), c.path.as_str()))
            .collect();
        let keyed_lists: HashSet<&str> = collections
            .iter()
            .filter(|c| c.key.is_some() && c.path == "$")
            .map(|c| pathname(&c.source))
            .collect();
        let mut proposals = Vec::new();
        for collection in collections.iter().filter(|c| c.key.is_none()) {
            // Not for a list that already has a declared key: the list itself, wherever the
            // declaration left its place to be found.
            let first = self
                .answers
                .iter()
                .find(|(source, _, _)| *source == collection.source)
                .and_then(|(_, baseline, _)| first_list_path(baseline));
            let is_first = first.as_deref() == Some(collection.path.as_str());
            if declared.contains(&(pathname(&collection.source), collection.path.as_str()))
                || (is_first && keyed_lists.contains(pathname(&collection.source)))
            {
                continue;
            }
            proposals.push((collection.clone(), (!is_first).then(|| collection.path.clone())));
        }
        for (collection, path) in proposals {
            self.propose(&collection, path);
        }

        // What else in the answers names a resource that a key paired.
        let answers = std::mem::take(&mut self.answers);
        let mut seen = Vec::new();
        let mut shown = HashSet::new();
        for (source, baseline, candidate) in &answers {
            let carried = self
                .asked
                .get(source)
                .map(|asked| self.map.carried(pathname(source), asked))
                .unwrap_or_default();
            self.scan(source, baseline, candidate, &carried, &mut seen, &mut shown);
        }
        self.seen = seen;
        self.answers = answers;
        self.map.corroborated = shown;

        // The reads of single items that would confirm what a key joined and nothing else
        // has confirmed. Pairs of different identifiers first: unconfirmed, they are unsettled
        // where they are listed. Then the resources a key found under the same identifier in
        // both environments. Nothing but the read confirms those: that some other place holds
        // the same number on both sides is true of every table that is numbered from 1.
        let confirmed: HashSet<usize> = self.seen.iter().filter(|s| self.agrees(s)).map(|s| s.joined).collect();
        let mut probes = Vec::new();
        let mut beyond = 0usize;
        let joined = self.joined.clone();
        // The keyed lists in which the key paired resources under different identifiers.
        let own_identifiers: HashSet<usize> = joined
            .iter()
            .filter(|joined| joined.mapping.is_some())
            .map(|joined| joined.collection)
            .collect();
        let paired_first = joined
            .iter()
            .enumerate()
            .filter(|(_, joined)| joined.mapping.is_some())
            .chain(joined.iter().enumerate().filter(|(_, joined)| joined.mapping.is_none()));
        for (at, joined) in paired_first {
            let contradicted = joined
                .mapping
                .is_some_and(|index| self.map.mappings[index].standing == Some(Standing::Contradicted));
            if contradicted || confirmed.contains(&at) {
                continue;
            }
            // Where a person said the two environments hold the same data under the same
            // identifiers, a resource both list under one identifier is as they said.
            if joined.mapping.is_none() && self.map.stated_shared {
                continue;
            }
            // A list that holds the same identifiers in both environments, value for value, is
            // equal as it is observed, with a key or without one: the key pairs nothing there
            // and certifies nothing. Where the key did pair resources of the list under
            // different identifiers, each environment evidently has its own, and one that is
            // the same in both is the one to check.
            if joined.mapping.is_none() && !own_identifiers.contains(&joined.collection) {
                continue;
            }
            let collection = &collections[joined.collection];
            let Some((read, template)) = item_address(collection, reads, &collections) else {
                continue;
            };
            let (Some(baseline), Some(candidate)) = (
                collection.baseline[joined.baseline].get(&collection.id_field).and_then(written),
                collection.candidate[joined.candidate].get(&collection.id_field).and_then(written),
            ) else {
                continue;
            };
            if probes.len() >= budget {
                beyond += usize::from(joined.mapping.is_some());
                continue;
            }
            self.probed
                .push((template.replace('\u{0}', &baseline), template.replace('\u{0}', &candidate)));
            probes.push(Probe {
                read,
                template,
                baseline,
                candidate,
            });
            self.probing.push(at);
        }
        if beyond > 0 {
            self.problem(format!(
                "{beyond} resources paired by a declared key were not confirmed by reading them one by one: that would take more reads than `identity.discover` allows ({budget}). Their identifiers are unsettled where they are listed"
            ));
        }
        self.collections = collections;
        probes
    }

    /// Takes the two answers to one of the reads [`Builder::establish`] asked for.
    pub fn confirm(&mut self, probe: usize, baseline: &Read, candidate: &Read) {
        let Some((at, joined)) = self
            .probing
            .get(probe)
            .and_then(|at| self.joined.get(*at).cloned().map(|joined| (*at, joined)))
        else {
            return;
        };
        self.map.requests += 1;
        let collection = &self.collections[joined.collection];
        let key = collection.key.clone().unwrap_or_default();
        let fields = &self.config.fields;
        // Whether a side serves, at the address of one item, the resource it lists there.
        let serves = |read: &Read, listed: &Map<String, Value>| -> Option<bool> {
            let doc = match read {
                Read::Json(doc) => doc,
                // "No such thing". Any other refusal (not signed in, not allowed, a bad
                // request) says nothing about whether the identifier is one it serves.
                Read::Refused(404 | 410) => return Some(false),
                Read::Refused(_) | Read::Failed(..) => return None,
            };
            let object = doc
                .as_object()
                .filter(|object| object.contains_key(&collection.id_field))
                .or_else(|| envelope(doc, fields).and_then(|member| doc.get(&member)).and_then(Value::as_object));
            let Some(object) = object else { return Some(false) };
            let same_id = object.get(&collection.id_field) == listed.get(&collection.id_field);
            // And, where the item shows its key, under the same key as in the list.
            let same_key = key.iter().all(|member| {
                match (
                    lookup(&Value::Object(object.clone()), member),
                    lookup(&Value::Object(listed.clone()), member),
                ) {
                    (Some(shown), Some(wanted)) => shown == wanted,
                    _ => true,
                }
            });
            Some(same_id && same_key)
        };
        let outcome = match (
            serves(baseline, &collection.baseline[joined.baseline]),
            serves(candidate, &collection.candidate[joined.candidate]),
        ) {
            (Some(true), Some(true)) => Some(Served::Both),
            (Some(true), Some(false)) => Some(Served::Not("candidate")),
            (Some(false), Some(true)) => Some(Served::Not("baseline")),
            (Some(false), Some(false)) => Some(Served::Neither),
            _ => None,
        };
        if let Some(outcome) = outcome {
            self.served.insert(at, outcome);
            return;
        }
        // A read that said nothing either way is not a read that was not made: what was asked,
        // of which environment, and what came back is said wherever the pair is doubted. One
        // that failed for a reason that says nothing about the application is a problem of
        // the run, like any other read that failed while identity was being established.
        let (asked_b, asked_c) = self.probed.get(probe).cloned().unwrap_or_default();
        let mut said = Vec::new();
        let mut failures = Vec::new();
        for (side, read, asked) in [("baseline", baseline, &asked_b), ("candidate", candidate, &asked_c)] {
            match read {
                Read::Failed(why, _) => {
                    said.push(format!("the {side} did not give a usable answer for `{asked}` ({why})"));
                    failures.push((side, asked.clone(), why.clone()));
                }
                Read::Refused(status) if !matches!(status, 404 | 410) => said.push(if *status == 0 {
                    format!("the request for `{asked}` could not be sent to the {side}")
                } else {
                    format!("the {side} answered `{asked}` with status {status} and no resource")
                }),
                _ => {}
            }
        }
        for (side, asked, why) in failures {
            self.problem(format!(
                "`{asked}` could not be read to confirm {}: the {side} did not give a usable answer ({why}). Nothing is concluded from that read; the resource stays unconfirmed in this run",
                joined.label
            ));
            if !self.map.unconfirmed_reads.contains(&asked) {
                self.map.unconfirmed_reads.push(asked);
            }
        }
        self.unanswered.insert(at, said.join("; "));
    }

    /// Whether a sighting is in a place known to hold identifiers of the resource's kind, with
    /// a value the request did not put there: a member a person declared, a value that is its
    /// resource wherever it stands, or a place where some answer holds the two identifiers of
    /// a pair.
    fn known(&self, seen: &Seen) -> bool {
        !seen.carried && (seen.declared || self.map.corroborated.contains(&seen.class))
    }

    /// Whether a sighting, in an answer to another address than the resource's own list,
    /// confirms what the key joined. For a pair of different identifiers: the candidate holds
    /// there the identifier it lists the resource under. For a resource both environments list
    /// under one identifier: both hold that identifier there, in a place known to hold
    /// identifiers of the kind. That some member holds the same number on both sides is true of
    /// every table numbered from 1, and confirms nothing.
    fn agrees(&self, seen: &Seen) -> bool {
        let joined = &self.joined[seen.joined];
        if joined.origin == seen.address {
            return false;
        }
        match (joined.mapping.is_some(), seen.said) {
            (true, Said::Theirs) => true,
            (false, Said::AsWritten) => self.known(seen),
            _ => false,
        }
    }

    /// Marks a pair made by a key as one that an environment contradicts.
    fn contradict(&mut self, index: usize, why: String, claims: Vec<Value>) {
        if self.map.mappings[index].standing == Some(Standing::Contradicted) {
            return;
        }
        self.map.mappings[index].standing = Some(Standing::Contradicted);
        self.map.conflicts.push(Conflict {
            value: self.map.mappings[index].candidate.clone(),
            side: "candidate".to_string(),
            claims,
            explanation: format!("{} {why}; the pair is not relied on", self.map.mappings[index].label),
        });
        self.map.doubt[index] = Some(why);
    }

    /// Records that one environment does not itself keep to the identifier under which both
    /// list a resource the key joined, where the other does.
    fn refute(&mut self, joined: &Joined, side: &str, why: String) {
        let collection = &self.collections[joined.collection];
        let Some(value) = collection.baseline[joined.baseline].get(&collection.id_field).cloned() else {
            return;
        };
        let keys = Self::keys(&[collection.kind], &value);
        if keys.is_empty() || keys.iter().any(|key| self.map.refuted.contains_key(key)) {
            return;
        }
        for key in keys {
            self.map.refuted.insert(key, (joined.label.clone(), why.clone()));
        }
        self.map.conflicts.push(Conflict {
            value,
            side: side.to_string(),
            claims: Vec::new(),
            explanation: format!(
                "{} {why}; the identifier is not taken to name the same resource in both environments",
                joined.label
            ),
        });
    }

    pub fn finish(mut self) -> IdentityMap {
        self.establish(&[], 0);
        let id = |item: &Map<String, Value>, field: &str| item.get(field).filter(|v| scalar(v)).cloned();

        // How far each resource a key joined can be relied on.
        let seen = std::mem::take(&mut self.seen);
        for (at, joined) in self.joined.clone().into_iter().enumerate() {
            if joined
                .mapping
                .is_some_and(|index| self.map.mappings[index].standing == Some(Standing::Contradicted))
            {
                continue;
            }
            let about: Vec<&Seen> = seen.iter().filter(|s| s.joined == at).collect();
            let agreed = about.iter().any(|s| self.agrees(s));
            // What the candidate holds elsewhere for the same resource and is neither the
            // identifier it lists nor another resource's. A value that is the baseline's own,
            // as written, disputes the pair only where the place is known to hold identifiers
            // of this kind and the request did not put the value there: two tables numbered
            // from 1 agree on every number, and an answer repeats what it was asked with.
            let disputed = about.iter().find(|s| {
                !s.another
                    && match s.said {
                        Said::Other => true,
                        Said::AsWritten => joined.mapping.is_some() && self.known(s),
                        Said::Theirs => false,
                    }
            });
            // (which environment contradicts itself, and how), or whether it is confirmed.
            let contradiction = match (self.served.get(&at).copied(), agreed, disputed) {
                (Some(Served::Not(side)), _, _) => {
                    let other = if side == "candidate" { "baseline" } else { "candidate" };
                    Some((
                        side,
                        format!("is listed by the {side} under an identifier that the {side} does not serve at the address of one item, where the {other} serves the one it lists"),
                    ))
                }
                (Some(Served::Both), _, _) | (_, true, _) => {
                    if let Some(index) = joined.mapping {
                        self.map.mappings[index].standing = Some(Standing::Confirmed);
                    }
                    continue;
                }
                (_, false, Some(dispute)) => Some((
                    "candidate",
                    format!(
                        "is listed by the candidate under one identifier and referred to under another in `{}`, where the baseline uses one identifier for it",
                        dispute.source
                    ),
                )),
                _ => None,
            };
            let by_reference = !matches!(self.served.get(&at), Some(Served::Not(_)));
            match (joined.mapping, contradiction) {
                (Some(index), Some((_, why))) => {
                    self.contradict(index, why, Vec::new());
                    if by_reference {
                        self.map.disputed.insert(index);
                    }
                }
                (None, Some((side, why))) => self.refute(&joined, side, why),
                (Some(index), None) => {
                    // What would have confirmed it, and why it did not.
                    let read = match (self.unanswered.get(&at), self.served.get(&at)) {
                        (Some(said), _) => format!("the read of the item by that identifier said nothing ({said})"),
                        (None, Some(Served::Neither)) => {
                            "the read of the item found it in neither environment under the identifier that environment lists".to_string()
                        }
                        (None, _) => "no read of the item by that identifier".to_string(),
                    };
                    self.map.doubt[index] = Some(format!(
                        "the two resources were paired by their declared key from the two lists alone, and nothing else in this run confirms the candidate's identifier for it: {read}, and no other request that refers to it. Until something does, the two identifiers are neither equal nor a change"
                    ));
                }
                // The same identifier in both lists, and nothing against it: it is what it
                // is observed to be.
                (None, None) => {}
            }
        }
        let collections = std::mem::take(&mut self.collections);

        // The values for which two environments writing the same one needs a second look.
        for mapping in &self.map.mappings {
            if matches!(mapping.evidence, Evidence::Explicit | Evidence::NaturalKey) && mapping.baseline != mapping.candidate {
                self.map.suspect.extend(typed(&mapping.baseline));
                self.map.suspect.extend(typed(&mapping.candidate));
            }
        }
        let refuted: Vec<String> = self.map.refuted.keys().map(|(_, text)| text.clone()).collect();
        self.map.suspect.extend(refuted);
        let confused: Vec<String> = self
            .map
            .confused_b
            .keys()
            .chain(self.map.confused_c.keys())
            .map(|(_, text)| text.clone())
            .collect();
        self.map.suspect.extend(confused);

        // Independent or shared?
        let established = self
            .map
            .mappings
            .iter()
            .filter(|m| {
                matches!(m.evidence, Evidence::Explicit | Evidence::NaturalKey)
                    && m.standing != Some(Standing::Contradicted)
                    && !m.basis.starts_with("withdrawn")
            })
            .count();
        let differing = collections.iter().any(|collection| {
            let unpaired = |items: &[Map<String, Value>], known: &HashMap<Key, usize>| {
                items
                    .iter()
                    .filter_map(|item| id(item, &collection.id_field))
                    .filter(|v| v.as_str().is_some_and(|s| shape(s).is_some()))
                    .any(|v| scoped(Some(collection.kind), &v).is_some_and(|k| !known.contains_key(&k)))
            };
            unpaired(&collection.baseline, &self.map.forward) && unpaired(&collection.candidate, &self.map.backward)
        });
        let failed = self.map.failed.len();
        let unread = if failed == 0 {
            String::new()
        } else {
            format!(
                "; {failed} {} could not be read and {} nothing",
                if failed == 1 { "list" } else { "lists" },
                if failed == 1 { "says" } else { "say" }
            )
        };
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
            IdentitySpaces::Auto if differing && self.shared_in_lists == 0 => (
                true,
                "the resources found in the two environments have no identifier in common".to_string(),
            ),
            // Reads that failed are evidence for neither. With nothing else to go on, an
            // identifier that differs is not called a change.
            IdentitySpaces::Auto if failed > 0 && collections.is_empty() && self.map.shared == 0 => {
                self.map.unknown = true;
                (
                    true,
                    format!(
                        "not known: {failed} of the {} made to find out could not be answered, and nothing else was observed",
                        if self.map.requests == 1 {
                            "1 read".to_string()
                        } else {
                            format!("{} reads", self.map.requests)
                        }
                    ),
                )
            }
            IdentitySpaces::Auto if self.map.requests == 0 => (
                false,
                "nothing was looked up, so identifiers are compared as plain values".to_string(),
            ),
            IdentitySpaces::Auto => (
                false,
                format!(
                    "no resource was found under a different identifier in each environment ({} identical in both{unread})",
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
            // The candidate's identifier of a baseline resource of this list: its counterpart
            // by a pair that stands; failing that, the same identifier.
            let (items, found) = {
                let wanted = |own: &Value| -> Option<Value> {
                    match scoped(Some(collection.kind), own).and_then(|k| self.map.forward.get(&k).copied()) {
                        Some(index) if index != SHARED => (self.map.mappings[index].standing != Some(Standing::Contradicted))
                            .then(|| self.map.mappings[index].candidate.clone()),
                        _ => Some(own.clone()),
                    }
                };
                let items: Vec<(Map<String, Value>, Map<String, Value>)> = collection
                    .baseline
                    .iter()
                    .filter_map(|item| {
                        let wanted = wanted(&id(item, &collection.id_field)?)?;
                        let other = collection
                            .candidate
                            .iter()
                            .find(|c| id(c, &collection.id_field).is_some_and(|theirs| typed(&theirs) == typed(&wanted)))?;
                        Some((item.clone(), other.clone()))
                    })
                    .take(3)
                    .collect();
                let theirs: HashSet<String> = collection
                    .candidate
                    .iter()
                    .filter_map(|item| id(item, &collection.id_field))
                    .filter_map(|v| typed(&v))
                    .collect();
                let found: Vec<(Value, Value)> = collection
                    .baseline
                    .iter()
                    .filter_map(|item| id(item, &collection.id_field))
                    .filter_map(|b| {
                        // A declared or stated pair; failing that, an identifier present on both
                        // sides. The second says nothing about being the same resource: it is
                        // only an item that exists in both, which is all a read of one item needs.
                        let c = wanted(&b)?;
                        typed(&c).is_some_and(|k| theirs.contains(&k)).then_some((b, c))
                    })
                    .take(3)
                    .collect();
                (items, found)
            };
            if !items.is_empty() {
                self.map
                    .existing_items
                    .insert(collection.source.clone(), (collection.id_field.clone(), items));
                self.map.unpaired.remove(&collection.source);
            } else if collection.list && !collection.baseline.is_empty() && !collection.candidate.is_empty() {
                self.map.unpaired.insert(collection.source.clone());
            }
            if !found.is_empty() {
                self.map.existing.insert(collection.source.clone(), found);
            }
        }
        self.map
    }

    /// Walks the two answers to one request together, the same resource against itself, and
    /// records every value that names the baseline resource of something a key joined: what
    /// the candidate holds there, and where. Only in places that the walk reached without
    /// going through the pair itself: the identifier of the resource in the very list it was
    /// joined in is the pair, a row of another list found by looking for the candidate's
    /// identifier agrees by construction, and an item asked for under the baseline's
    /// identifier is whatever the candidate holds under that identifier.
    ///
    /// `shown` collects the places where the two environments hold the two different
    /// identifiers of one stated or key-made pair: such a place holds identifiers of that
    /// kind, whatever else is found there.
    fn scan(
        &self,
        source: &str,
        baseline: &Value,
        candidate: &Value,
        carried: &[String],
        out: &mut Vec<Seen>,
        shown: &mut HashSet<PlaceClass>,
    ) {
        let address = pathname(source);
        let wrapper = envelope(baseline, &self.config.fields);
        let mut visit = |site: &Site, place: &Place, key: &Key, b: &Value, c: &Value| {
            let class = self.map.class(site, place);
            // The two different identifiers of one pair, here as well.
            if self.map.is_a_pair(key, b, c) {
                shown.insert(class.clone());
            }
            let Some(&at) = self.claims.get(key) else { return };
            let joined = &self.joined[at];
            // The resource's own identifier in the answer to its own list, or to an
            // address under it: the pair itself, or what the reads of single items are for.
            let under_origin = address == joined.origin
                || address
                    .strip_prefix(joined.origin.trim_end_matches('/'))
                    .is_some_and(|rest| rest.starts_with('/'));
            if site.own && under_origin {
                return;
            }
            let theirs = match joined.mapping {
                Some(index) => &self.map.mappings[index].candidate,
                None => b,
            };
            // (For a resource both list under one identifier, that identifier here as well
            // is `AsWritten`: it says something only where the place is known to hold
            // identifiers of this kind.)
            let said = match (joined.mapping.is_some(), c == theirs, c == b) {
                (true, true, _) => Said::Theirs,
                (_, _, true) => Said::AsWritten,
                _ => Said::Other,
            };
            out.push(Seen {
                joined: at,
                said,
                address: address.to_string(),
                source: source.to_string(),
                another: scoped(place.kind, c).is_some_and(|k| self.map.backward.contains_key(&k)),
                declared: place.tie == Tie::Declared || key.0 == ANYWHERE,
                class,
                carried: written(b).is_some_and(|text| carried.contains(&text)),
            });
        };
        self.map.walk_together(
            address,
            wrapper.as_deref(),
            &mut Vec::new(),
            false,
            false,
            baseline,
            candidate,
            0,
            &mut visit,
        );
    }

    #[allow(clippy::type_complexity)]
    fn unpaired<'c>(&self, collection: &'c Collection) -> (Vec<&'c Map<String, Value>>, Vec<&'c Map<String, Value>>) {
        let open = |items: &'c [Map<String, Value>], known: &HashMap<Key, usize>, blocked: &HashSet<Key>| {
            items
                .iter()
                .filter(|item| {
                    item.get(&collection.id_field)
                        .and_then(|v| scoped(Some(collection.kind), v))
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
    /// equal for at least one resource on each side whose identifiers differ. `path` is where
    /// the list is, when it is not the first list of the answer.
    fn propose(&mut self, collection: &Collection, path: Option<String>) {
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
                path: path.clone(),
                id: collection.id_field.clone(),
                key: field.to_string(),
                pairs,
                baseline: collection.baseline.len(),
                candidate: collection.candidate.len(),
            })
        });
        match found {
            Some(proposal) => {
                if !self
                    .map
                    .proposals
                    .iter()
                    .any(|p| p.request == proposal.request && p.key == proposal.key && p.path == proposal.path)
                {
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

/// The address at which one item of a keyed list is read, with `\u{0}` where its identifier
/// goes, and the read of the scenarios it is taken from. Only on evidence that such an address
/// exists: a read bound to the list by the source that described it, whose one parameter is
/// the last segment of its address (`/users/{id}`, not `/users/{id}/tasks`, which is bound to
/// the same list and is the address of something else); a read the scenarios make of
/// `<list>/<identifier the list holds>`; or a read of `<list>/<something>` that was answered
/// with one of the resources the list holds, in each environment. Where several reads offer
/// one, the first by its address: the order of the scenarios has no say.
fn item_address(collection: &Collection, reads: &[ItemRead], collections: &[Collection]) -> Option<(usize, String)> {
    if !collection.top() {
        return None;
    }
    let list = pathname(&collection.source).trim_end_matches('/');
    let ids = |items: &[Map<String, Value>]| -> HashSet<String> {
        items
            .iter()
            .filter_map(|item| item.get(&collection.id_field))
            .filter_map(typed)
            .collect()
    };
    let (ids_b, ids_c) = (ids(&collection.baseline), ids(&collection.candidate));
    let mut found: Option<(String, &str, usize)> = None;
    for (at, read) in reads.iter().enumerate() {
        if read.path.contains('?') {
            continue;
        }
        let parts: Vec<&str> = read.path.split('/').collect();
        let Some(last_part) = parts.iter().rposition(|part| !part.is_empty()) else {
            continue;
        };
        let filled: Vec<usize> = parts
            .iter()
            .enumerate()
            .filter(|(_, part)| parameter(part))
            .map(|(i, _)| i)
            .collect();
        let template = |hole: usize| {
            parts
                .iter()
                .enumerate()
                .map(|(i, part)| if i == hole { "\u{0}" } else { part })
                .collect::<Vec<_>>()
                .join("/")
        };
        let offered = match &read.collection {
            Some(bound) => (pathname(bound).trim_end_matches('/') == list && filled == [last_part]).then(|| template(last_part)),
            None => read
                .path
                .trim_end_matches('/')
                .rsplit_once('/')
                .filter(|(prefix, last)| *prefix == list && filled.is_empty() && !last.is_empty())
                .filter(|(_, last)| {
                    let names_an_item = ids_b.contains(&format!("s:{last}")) || ids_b.contains(&format!("n:{last}"));
                    let answered_with_one = collections.iter().any(|other| {
                        !other.list
                            && other.top()
                            && pathname(&other.source) == read.path
                            && other.id_field == collection.id_field
                            && other
                                .baseline
                                .iter()
                                .filter_map(|item| item.get(&other.id_field))
                                .filter_map(typed)
                                .all(|k| ids_b.contains(&k))
                            && other
                                .candidate
                                .iter()
                                .filter_map(|item| item.get(&other.id_field))
                                .filter_map(typed)
                                .all(|k| ids_c.contains(&k))
                    });
                    names_an_item || answered_with_one
                })
                .map(|_| template(last_part)),
        };
        if let Some(template) = offered {
            let earlier = found.as_ref().map_or(true, |(known, path, _)| {
                (template.as_str(), read.path.as_str()) < (known.as_str(), *path)
            });
            if earlier {
                found = Some((template, read.path.as_str(), at));
            }
        }
    }
    found.map(|(template, _, at)| (at, template))
}

/// An identifier as an address writes it.
fn written(value: &Value) -> Option<String> {
    match value {
        Value::String(text) if !text.is_empty() => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

/// When the answer to a request is one resource whose identifier is the last segment of the
/// request's address (`/users/usr_1` answered with `{"id": "usr_1", …}`): the address before
/// that segment, and the segment. That segment is then an identifier, whatever it looks like;
/// `/users/me` answered with user `usr_1` is not such an address.
fn named_by_address(source: &str, answer: &Value, fields: &[String]) -> Option<(String, String)> {
    let path = pathname(source).trim_end_matches('/');
    let (list, last) = path.rsplit_once('/')?;
    if list.is_empty() || last.is_empty() || parameter(last) {
        return None;
    }
    let object = answer.as_object()?;
    let object = match id_member(object, fields) {
        Ok(Some(_)) => object,
        _ => answer.get(envelope(answer, fields)?)?.as_object()?,
    };
    let member = id_member(object, fields).ok().flatten()?;
    (written(object.get(member)?)? == last).then(|| (list.to_string(), last.to_string()))
}

/// The identifiers of the resources one environment's answer lists, as an address writes them.
fn listed_identifiers(answer: &Value, rule: Option<&ResourceRule>, fields: &[String]) -> Vec<String> {
    let at = match rule.and_then(|rule| rule.items.as_deref()) {
        Some(path) => lookup(answer, path.trim_start_matches('$').trim_start_matches('.')),
        None => first_list(answer),
    };
    let Some(Value::Array(items)) = at else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(Value::as_object)
        .filter_map(|item| {
            let member = match rule.and_then(|rule| rule.id.as_deref()) {
                Some(member) => member,
                None => id_member(item, fields).ok().flatten()?,
            };
            written(item.get(member)?)
        })
        .collect()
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

/// Where [`first_list`] finds its list, as a path.
fn first_list_path(doc: &Value) -> Option<String> {
    match doc {
        Value::Array(items) if items.iter().any(Value::is_object) => Some("$".to_string()),
        Value::Object(members) => members
            .iter()
            .find(|(_, v)| matches!(v, Value::Array(items) if items.iter().any(Value::is_object)))
            .map(|(key, _)| format!("$.{key}")),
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
    let ambiguous = |path: &str, first: &str, second: &str| {
        format!(
            "`{source}` at `{path}`: resources have both `{first}` and `{second}`, which differ only in capitals, so it is not known which identifies them; name it under `identity.resources`"
        )
    };
    let found =
        |path: &str, id_field: String, baseline: Vec<Map<String, Value>>, candidate: Vec<Map<String, Value>>, list: bool| Collection {
            source: source.to_string(),
            path: path.to_string(),
            id_field,
            baseline,
            candidate,
            list,
            key: None,
            name: None,
            references: HashMap::new(),
            kind: usize::MAX,
            envelope: None,
        };
    match (baseline, candidate) {
        (Value::Array(b), Value::Array(c)) => {
            let objects = |items: &[Value]| -> Vec<Map<String, Value>> { items.iter().filter_map(|v| v.as_object().cloned()).collect() };
            let (b, c) = (objects(b), objects(c));
            let all: Vec<Map<String, Value>> = b.iter().chain(&c).cloned().collect();
            match id_member_of(&all, fields) {
                Err((first, second)) => problems.push(ambiguous(path, &first, &second)),
                Ok(Some(field)) => out.push(found(path, field, b, c, true)),
                Ok(None) => {}
            }
        }
        (Value::Object(b), Value::Object(c)) => {
            // The same member, in the same spelling, on both sides.
            match id_member(b, fields) {
                // One object with `id` and `ID` has no one identifier either, and the report
                // says so wherever it is met, not only in a list.
                Err((first, second)) => problems.push(ambiguous(path, &first, &second)),
                Ok(Some(field)) if c.get(field).is_some_and(scalar) => {
                    out.push(found(path, field.to_string(), vec![b.clone()], vec![c.clone()], false));
                }
                Ok(_) => {}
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
                references: IndexMap::new(),
            });
        }
        config
    }

    /// A place in an answer: `at("/tasks", "$[0].owner_id")`.
    fn at(path: &str) -> Vec<PathElem> {
        path.trim_start_matches('$')
            .split(['.', '['])
            .filter(|part| !part.is_empty())
            .map(|part| match part.strip_suffix(']') {
                Some(index) => PathElem::Index(index.parse().unwrap()),
                None => PathElem::Key(part.to_string()),
            })
            .collect()
    }

    /// The judgement of two values where they stand in the answer to `request`.
    fn judged(map: &IdentityMap, request: &str, path: &str, own: bool, b: Value, c: Value) -> Judgement {
        let path = at(path);
        map.judge_at(
            &Site {
                request: Some(request),
                envelope: None,
                path: &path,
                own,
            },
            &b,
            &c,
            false,
        )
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

    /// What a name says its value is an identifier of, and which values need no such name.
    #[test]
    fn a_name_says_which_kind_of_resource_and_only_a_generated_form_needs_none() {
        for (name, kind) in [
            ("owner_id", Some("owner")),
            ("ownerID", Some("owner")),
            ("roleIds", Some("role")),
            ("role_ids", Some("role")),
            ("users", Some("user")),
            ("billing_tenant", Some("tenant")),
            ("X-Board", Some("board")),
            ("companies", Some("company")),
            ("id", None),
            ("_id", None),
            ("uuid", None),
        ] {
            assert_eq!(named_for(name).as_deref(), kind, "{name}");
        }
        for generated in [A1, "1918620227105457158", "40ka1oS5MI1bipocPnDblG", "usr_2bX9kQ7LmN4p"] {
            assert!(collision_proof(generated), "{generated}");
        }
        for plain in [
            "17",
            "admin",
            "usr_ada_0001",
            "tenant-acme-1",
            "getting-started-guide",
            "ada@example.com",
        ] {
            assert!(!collision_proof(plain), "{plain}");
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

    // F36
    /// Two policies with the same name, told apart only by the role each belongs to. The role
    /// is read through the pairs of roles because the configuration says `role` refers to
    /// `roles`, and for no other reason.
    #[test]
    fn a_key_may_include_what_a_resource_is_declared_to_refer_to() {
        let (p1, p2, q1, q2) = (
            "0b0e7c1f-1111-4a6b-9c1d-0000000000f1",
            "0b0e7c1f-1111-4a6b-9c1d-0000000000f2",
            "9f8e7d6c-2222-4a6b-9c1d-0000000000e1",
            "9f8e7d6c-2222-4a6b-9c1d-0000000000e2",
        );
        let answers = [
            (
                "GET /policies",
                json!([{"id": p1, "name": "Default", "role": A1}, {"id": p2, "name": "Default", "role": A2}]),
                json!([{"id": q2, "name": "Default", "role": B2}, {"id": q1, "name": "Default", "role": B1}]),
            ),
            (
                "GET /roles",
                json!([{"id": A1, "name": "Admin"}, {"id": A2, "name": "Guest"}]),
                json!([{"id": B1, "name": "Admin"}, {"id": B2, "name": "Guest"}]),
            ),
        ];
        // Declared in either order, the result is the same.
        for order in [[0, 1], [1, 0]] {
            let mut config = keyed(&[("policies", "GET /policies", &["name", "role"]), ("roles", "GET /roles", &["name"])]);
            config.resources[0].references.insert("role".to_string(), "roles".to_string());
            config.resources = order.iter().map(|at| config.resources[*at].clone()).collect();
            let map = built(&config, &answers);
            assert_eq!(map.judge(&json!(p1), &json!(q1), false, false), Judgement::Same, "{order:?}");
            assert!(map.ambiguous.is_empty(), "{:?}", map.ambiguous);
            assert!(map.conflicts.is_empty(), "{:?}", map.conflicts);
        }
        // Without the declaration the role is compared as written: the two keys are not equal,
        // and nothing is paired on them.
        let undeclared = keyed(&[("policies", "GET /policies", &["name", "role"]), ("roles", "GET /roles", &["name"])]);
        let map = built(&undeclared, &answers);
        assert_ne!(map.judge(&json!(p1), &json!(q1), false, false), Judgement::Same);
        assert_eq!(map.report().mappings.iter().filter(|m| m.label.starts_with("policies[")).count(), 0);
        // And the report says what the configuration would have to say.
        assert!(
            map.report().problems.iter().any(|p| p.contains("references: { role: roles }")),
            "{:?}",
            map.report().problems
        );
    }

    // F36
    /// A member of a key is a value, compared as it is written. The number of an issue is not
    /// the identifier of anything, whatever else in the run happens to be paired under the
    /// same number.
    #[test]
    fn a_key_member_is_never_read_through_a_pair() {
        // Issue number 1 exists only in the baseline, number 7 only in the candidate. Issue
        // number 2 is in both, as 1 and 7: a pair whose values are the two numbers.
        let issues = (
            "GET /issues",
            json!([{"id": 2, "number": 1, "title": "Crash"}, {"id": 1, "number": 2, "title": "Typo"}]),
            json!([{"id": 9, "number": 7, "title": "Other"}, {"id": 7, "number": 2, "title": "Typo"}]),
        );
        let map = built(&keyed(&[("issues", "GET /issues", &["number"])]), std::slice::from_ref(&issues));
        let report = map.report();
        assert_eq!(report.mappings.len(), 1, "{:#?}", report.mappings);
        assert_eq!(
            (&report.mappings[0].baseline, &report.mappings[0].candidate),
            (&json!(1), &json!(7))
        );
        assert_eq!((report.only_in_baseline, report.only_in_candidate), (1, 1));
        assert!(report.conflicts.is_empty() && report.ambiguous.is_empty());
        assert_eq!(
            map.resolve_in(map.segment_place("issues").unwrap(), "2", false, false),
            Resolution::AsWritten,
            "missing there: sent as written"
        );

        // The same with a variable and a stated pair whose baseline value is a key's value.
        let mut config = keyed(&[("issues", "GET /issues", &["number"])]);
        config.map.push(ExplicitMapping {
            name: None,
            resource: Some("milestones".into()),
            baseline: json!(1),
            candidate: json!(7),
        });
        let mut builder = Builder::new(&config, &|_| false);
        let variables = |n: i64| IndexMap::from([("user_id".to_string(), json!(n))]);
        builder.variables(&variables(1), &variables(7), &[]);
        builder.observe_rule(&config.resources[0], &issues.1, &issues.2).unwrap();
        let map = builder.finish();
        assert!(
            map.ambiguous.is_empty() && map.conflicts.is_empty(),
            "{:?} {:?}",
            map.ambiguous,
            map.conflicts
        );
        assert_eq!(
            map.report().mappings.iter().filter(|m| m.evidence == Evidence::NaturalKey).count(),
            1
        );

        // A key written as the string "7" is not the number 7.
        let typed = built(
            &keyed(&[("things", "GET /things", &["code"])]),
            &[(
                "GET /things",
                json!([{"id": "a", "code": 7}, {"id": "b", "code": "x"}]),
                json!([{"id": "c", "code": "7"}, {"id": "d", "code": "x"}]),
            )],
        );
        assert_eq!(typed.report().mappings.len(), 1, "{:#?}", typed.report().mappings);
    }

    #[test]
    fn two_claims_on_one_identifier_leave_it_unpaired() {
        let mut config = keyed(&[("users", "GET /users", &["email"])]);
        config.map.push(ExplicitMapping {
            name: Some("stated".into()),
            resource: None,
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
        // A project replaced by another is still a different resource, where a project is named.
        for (request, path, own) in [
            ("/projects", "$[0].id", true),
            ("/tasks", "$[0].project_id", false),
            ("/tasks/4", "$.project", false),
        ] {
            assert!(
                matches!(
                    judged(&map, request, path, own, json!("p-inbox"), json!("p-launch")),
                    Judgement::Different(_)
                ),
                "{request} {path}"
            );
        }
        // Where nothing says a project is meant, the two words are two words.
        assert_eq!(
            judged(&map, "/tasks", "$[0].label", false, json!("p-inbox"), json!("p-launch")),
            Judgement::Unknown
        );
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
        // by another number, where a label's identifier stands, is a change and not an unknown.
        assert!(matches!(
            judged(&map, "/labels", "$[0].id", true, json!(1), json!(2)),
            Judgement::Different(_)
        ));
        assert!(matches!(
            judged(&map, "/tasks", "$[0].label_id", false, json!(1), json!(77)),
            Judgement::Different(_)
        ));
        // The same two numbers as the identifier of something else say nothing about labels.
        assert_eq!(
            judged(&map, "/tasks", "$[0].board_id", false, json!(1), json!(2)),
            Judgement::Unknown
        );
        assert_eq!(
            judged(&map, "/tasks", "$[0].count", false, json!(1), json!(2)),
            Judgement::Unknown,
            "a count is not an identifier"
        );
    }

    /// Lists whose identifiers each environment generated, beside one object whose identifier
    /// is its fixed name. The name is the same in both and says nothing about how identifiers
    /// are issued: an identifier of a generated form that differs elsewhere is unknown here,
    /// not a change.
    #[test]
    fn the_fixed_name_of_one_object_does_not_make_the_environments_shared() {
        let token = ("0b0e7c1f-3333-4a6b-9c1d-0000000000b1", "9f8e7d6c-3333-4a6b-9c1d-0000000000b1");
        let map = built(
            &Identity::default(),
            &[
                (
                    "GET /users",
                    json!([{"id": A1, "email": "ada@example.com"}, {"id": A2, "email": "bob@example.com"}]),
                    json!([{"id": B1, "email": "ada@example.com"}, {"id": B2, "email": "bob@example.com"}]),
                ),
                (
                    "GET /settings",
                    json!({"id": "default", "token_id": token.0}),
                    json!({"id": "default", "token_id": token.1}),
                ),
            ],
        );
        assert!(map.independent, "{}", map.basis);
        assert_eq!(
            judged(&map, "/settings", "$.token_id", false, json!(token.0), json!(token.1)),
            Judgement::Unresolved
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

    // F05
    /// A pair of numbers belongs to the kind of resource it was made for. In an address, the
    /// number after `users` is a user; the same number after `boards`, or as a page size, or
    /// in a sentence, is not.
    #[test]
    fn a_number_is_paired_only_where_its_own_kind_is_named() {
        let mut config = Identity::default();
        config.resources.push(ResourceRule {
            name: "users".into(),
            request: "GET /users".into(),
            items: None,
            id: None,
            key: vec!["email".into()],
            references: IndexMap::new(),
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
        // Where a user is named: the member of an answer, and a link.
        for (request, path) in [
            ("/orders/5", "$.user_id"),
            ("/orders", "$.items[3].userId"),
            ("/teams/3", "$.user_ids[0]"),
        ] {
            assert_eq!(judged(&map, request, path, false, json!(1), json!(9)), Judgement::Same, "{path}");
            assert!(
                matches!(judged(&map, request, path, false, json!(1), json!(7)), Judgement::Different(_)),
                "{path}"
            );
        }
        assert_eq!(map.judge_text("/users/1/avatar", "/users/9/avatar", false, false), Judgement::Same);
        // Anywhere else the same two numbers are two numbers.
        for (request, path) in [
            ("/orders/5", "$.board_id"),
            ("/orders/5", "$.count"),
            ("/orders/5", "$.owner_id"),
            ("/boards/1", "$.id"),
        ] {
            assert_ne!(
                judged(&map, request, path, path == "$.id", json!(1), json!(9)),
                Judgement::Same,
                "{request} {path}"
            );
        }
        assert_ne!(map.judge_text("/boards/1/cover", "/boards/9/cover", false, false), Judgement::Same);
        assert_ne!(map.judge_text("1 of 9 tasks", "9 of 9 tasks", false, false), Judgement::Same);
        assert_eq!(
            map.judge(&json!(1), &json!(9), true, false),
            Judgement::Unresolved,
            "nowhere in particular"
        );
        // And in a request: the segment after `users`, a parameter named for a user.
        let after = |segment: &str| map.segment_place(segment).unwrap();
        assert_eq!(
            map.resolve_in(after("users"), "1", false, false),
            Resolution::Counterpart(json!(9), "users[email=ada@example.com]".to_string())
        );
        assert_eq!(map.resolve_in(after("boards"), "1", false, false), Resolution::AsWritten);
        assert_eq!(map.parameter_place("user_id", "1"), Some(map.segment_place("users").unwrap()));
        assert_eq!(map.parameter_place("limit", "1"), None);
        assert_eq!(
            map.parameter_place("user", "1"),
            None,
            "a bare noun with a number is not an identifier"
        );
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
        // F86: one object says the same, at the top of an answer and nested in one.
        for (b, c) in [
            (json!({"id": 1, "ID": "a-1"}), json!({"id": 1, "ID": "b-1"})),
            (json!({"thing": {"id": 1, "ID": "a-1"}}), json!({"thing": {"id": 1, "ID": "b-1"}})),
        ] {
            let map = built(&Identity::default(), &[("GET /things/1", b, c)]);
            assert!(
                map.report().problems.iter().any(|p| p.contains("differ only in capitals")),
                "{:?}",
                map.report().problems
            );
        }
    }

    // F09, F10, F18
    /// A second identifier on a resource is never paired from the answers, however often the
    /// same two values are seen together: a value the candidate gets consistently wrong looks
    /// exactly like one it generated for itself.
    #[test]
    fn a_further_identifier_is_never_paired_from_the_answers() {
        let entries = |ids: [&str; 2]| json!([{"id": 1, "stock_id": ids[0], "amount": 3}, {"id": 2, "stock_id": ids[1], "amount": 5}]);
        let (b, c) = (["6b0b623b77adf", "6b0b623b77ae0"], ["6b0b623c64d41", "6b0b623c64d42"]);
        let judge = |map: &IdentityMap, request: &str, path: &str, x: &str, y: &str| judged(map, request, path, false, json!(x), json!(y));
        // Two requests agree: still no pair. Every entry has its own in each environment and
        // no value is common, so each environment evidently issues its own: unsettled, with
        // the reason, at that member of that kind of resource.
        let map = built(
            &Identity::default(),
            &[
                ("GET /stock", entries(b), entries(c)),
                ("GET /stock/entries", entries(b), entries(c)),
            ],
        );
        assert!(map.report().mappings.is_empty(), "{:#?}", map.report().mappings);
        assert!(!map.independent);
        for (x, y) in [(b[0], c[0]), (b[0], c[1])] {
            assert!(
                matches!(judge(&map, "/stock", "$[0].stock_id", x, y), Judgement::Unsettled(why) if why.contains("each environment appears to issue its own")),
                "{x} {y}"
            );
        }
        assert!(matches!(judge(&map, "/stock/1", "$.stock_id", b[0], c[0]), Judgement::Unsettled(_)));
        // Not for another member, not for another kind of resource, and not in a request.
        assert_eq!(judge(&map, "/stock", "$[0].batch_id", b[0], c[0]), Judgement::Unknown);
        assert_eq!(judge(&map, "/orders", "$[0].stock_id", b[0], c[0]), Judgement::Unknown);
        assert_eq!(
            map.resolve_in(map.segment_place("stock").unwrap(), b[0], false, false),
            Resolution::AsWritten
        );
        // Seen once: the same.
        let once = built(&Identity::default(), &[("GET /stock", entries(b), entries(c))]);
        assert!(once.report().mappings.is_empty());
        assert!(matches!(
            judge(&once, "/stock", "$[1].stock_id", b[1], c[1]),
            Judgement::Unsettled(_)
        ));
        // One entry that differs among others that do not is a difference like any other.
        let one = built(&Identity::default(), &[("GET /stock", entries(b), entries([c[0], b[1]]))]);
        assert_eq!(judge(&one, "/stock", "$[0].stock_id", b[0], c[0]), Judgement::Unknown);
        // So are two values that changed places: both environments hold both.
        let swapped = built(&Identity::default(), &[("GET /stock", entries(b), entries([b[1], b[0]]))]);
        assert_eq!(judge(&swapped, "/stock", "$[0].stock_id", b[0], b[1]), Judgement::Unknown);
        // And a value that is the identifier of something that was listed: a reference.
        let users = |ids: [&str; 2]| json!([{"id": ids[0], "name": "Ada"}, {"id": ids[1], "name": "Bob"}]);
        let tasks = |owners: [&str; 2]| json!([{"id": 1, "owner_id": owners[0]}, {"id": 2, "owner_id": owners[1]}]);
        let referring = built(
            &Identity::default(),
            &[
                ("GET /users", users(["usr_ada", "usr_bob"]), users(["usr_ada", "usr_bob"])),
                ("GET /tasks", tasks(["usr_ada", "usr_bob"]), tasks(["usr_eve", "usr_mal"])),
            ],
        );
        assert_eq!(
            judge(&referring, "/tasks", "$[0].owner_id", "usr_ada", "usr_eve"),
            Judgement::Unknown
        );
        // One object alone establishes nothing.
        let single = built(
            &Identity::default(),
            &[(
                "GET /stock/1",
                json!({"id": 1, "stock_id": b[0]}),
                json!({"id": 1, "stock_id": c[0]}),
            )],
        );
        assert_eq!(judge(&single, "/stock/1", "$.stock_id", b[0], c[0]), Judgement::Unknown);
        // Where a person said the environments share their identifiers, it is a difference.
        let shared = Identity {
            environments: IdentitySpaces::Shared,
            ..Identity::default()
        };
        let stated = built(&shared, &[("GET /stock", entries(b), entries(c))]);
        assert_eq!(judge(&stated, "/stock", "$[0].stock_id", b[0], c[0]), Judgement::Unknown);
        // Rows that merely have the same number are not thereby the same resource with a
        // second identifier to pair: nothing is paired on it either.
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

    // F05
    /// A stated pair of numbers says which kind of resource it is about, or is refused.
    #[test]
    fn a_stated_pair_of_numbers_names_its_resource() {
        let mut config = Identity::default();
        config.map.push(ExplicitMapping {
            name: None,
            resource: None,
            baseline: json!(17),
            candidate: json!(23),
        });
        assert!(config.check().unwrap_err().contains("needs `resource`"));
        config.map[0].resource = Some("users".into());
        config.check().unwrap();
        let map = built(&config, &[]);
        assert_eq!(judged(&map, "/users/17", "$.id", true, json!(17), json!(23)), Judgement::Same);
        assert_ne!(judged(&map, "/boards/17", "$.id", true, json!(17), json!(23)), Judgement::Same);
        assert_eq!(
            map.resolve_in(map.segment_place("users").unwrap(), "17", false, false),
            Resolution::Counterpart(json!(23), "mapping 1".to_string())
        );
        assert_eq!(
            map.resolve_in(map.segment_place("boards").unwrap(), "17", false, false),
            Resolution::AsWritten
        );
        // A pair of generated identifiers needs no resource: each names one thing.
        let mut generated = Identity::default();
        generated.map.push(ExplicitMapping {
            name: None,
            resource: None,
            baseline: json!(A1),
            candidate: json!(B1),
        });
        generated.check().unwrap();
        // And a reference names a declared resource.
        let mut dangling = keyed(&[("policies", "GET /policies", &["name", "role"])]);
        dangling.resources[0].references.insert("role".into(), "roles".into());
        assert!(dangling.check().unwrap_err().contains("not the name of a declared resource"));
    }

    // F08
    /// One value that both answers write, where the place names a paired kind of resource:
    /// the same number is the same resource only if no pair says it is not. Whether it is then
    /// a change depends on what is known about the place, and on what the request carried.
    #[test]
    fn the_same_value_on_both_sides_is_judged_by_what_it_names() {
        let users = |ids: [u64; 2]| json!([{"id": ids[0], "email": "ada@example.test"}, {"id": ids[1], "email": "bob@example.test"}]);
        let boards = |owners: [u64; 2]| json!([{"id": 7, "user_id": owners[0], "size": 1}, {"id": 8, "user_id": owners[1], "size": 1}]);
        let held_with = |map: &IdentityMap, path: &str, own: bool, value: Value, carried: &[String]| {
            let path = at(path);
            map.same_value_at(
                &Site {
                    request: Some("/boards"),
                    envelope: None,
                    path: &path,
                    own,
                },
                &value,
                carried,
                &HashSet::new(),
            )
        };
        let held = |map: &IdentityMap, path: &str, own: bool, value: Value| held_with(map, path, own, value, &[]);
        // Stated outright: the baseline's 1 is the candidate's 2, so 1 in both is two users.
        let mut stated = Identity::default();
        for (b, c) in [(1, 2), (2, 3)] {
            stated.map.push(ExplicitMapping {
                name: None,
                resource: Some("users".into()),
                baseline: json!(b),
                candidate: json!(c),
            });
        }
        // A member named `user_id`, and nothing else in the run that says it holds a user's
        // identifier: a board's `user_id` may be anything numbered from 1. Not equal, and
        // not a change.
        let map = built(&stated, &[]);
        let Judgement::Unsettled(why) = held(&map, "$[0].user_id", false, json!(1)) else {
            panic!("{:?}", held(&map, "$[0].user_id", false, json!(1)));
        };
        assert!(why.contains("`references`") && why.contains("`user_id`"), "{why}");
        // Where another board shows the two identifiers of a pair in that member, the member
        // holds users' identifiers, and 1 in both is two users: a change.
        let map = built(&stated, &[("GET /boards", boards([2, 2]), boards([3, 3]))]);
        assert!(matches!(held(&map, "$[0].user_id", false, json!(1)), Judgement::Different(_)));
        // The candidate's 3 is the baseline's 2: 3 in both is two users as well.
        assert!(matches!(held(&map, "$[0].user_id", false, json!(3)), Judgement::Different(_)));
        // Unless the request itself carried the number, where nothing says what it names
        // (`/search?author=1`): then the candidate was asked about its own 1, and answered.
        let Judgement::Unsettled(why) = held_with(&map, "$[0].user_id", false, json!(1), &["1".to_string()]) else {
            panic!("the request asked for it");
        };
        assert!(why.contains("were not about the same resource"), "{why}");
        // Not where the answer itself shows the two identifiers of a pair in that member: an
        // answer in each environment's own identifiers is not repeating the request.
        let shown = map.shown_in("/boards", &boards([1, 2]), &boards([1, 3]));
        let path = at("$[0].user_id");
        let site = Site {
            request: Some("/boards"),
            envelope: None,
            path: &path,
            own: false,
        };
        assert!(matches!(
            map.same_value_at(&site, &json!(1), &["1".to_string()], &shown),
            Judgement::Different(_)
        ));
        assert!(map.shown_in("/boards", &boards([1, 1]), &boards([1, 1])).is_empty());
        // Not where the place names no user: a size, the board's own number, a count of users.
        assert_eq!(held(&map, "$[0].size", false, json!(1)), Judgement::Unknown);
        assert_eq!(held(&map, "$[0].id", true, json!(1)), Judgement::Unknown);
        assert_eq!(held(&map, "$.users", false, json!(1)), Judgement::Unknown);
        // Not a number that is no one's identifier, and not the same number as a string.
        assert_eq!(held(&map, "$[0].user_id", false, json!(7)), Judgement::Unknown);
        assert_eq!(held(&map, "$[0].user_id", false, json!("1")), Judgement::Unknown);

        // A member a person declared to refer to users needs nothing else to show it.
        let mut declared = keyed(&[("users", "GET /users", &["email"]), ("boards", "GET /boards", &["id"])]);
        declared.resources[1].references.insert("owner".into(), "users".into());
        declared.map = stated.map.clone();
        let map = built(&declared, &[]);
        assert!(matches!(held(&map, "$[0].owner", false, json!(1)), Judgement::Different(_)));
        assert!(matches!(
            held_with(&map, "$[0].owner", false, json!(1), &["1".to_string()]),
            Judgement::Unsettled(_)
        ));

        // Paired by a key from the two lists alone: the same value on both sides contradicts
        // the pair, and nothing says which of the two is wrong. Neither equal nor a change.
        let config = keyed(&[("users", "GET /users", &["email"])]);
        let map = built(&config, &[("GET /users", users([1, 2]), users([2, 3]))]);
        assert!(matches!(held(&map, "$[0].user_id", false, json!(1)), Judgement::Unsettled(_)));
        assert_eq!(held(&map, "$[0].size", false, json!(1)), Judgement::Unknown);

        // Identifiers that are the same in both environments, by the key as well: nothing to say.
        let map = built(&config, &[("GET /users", users([1, 2]), users([1, 2]))]);
        assert_eq!(held(&map, "$[0].user_id", false, json!(1)), Judgement::Unknown);

        // An environment compared with nothing established says nothing either.
        let map = built(&Identity::default(), &[("GET /users", users([1, 2]), users([2, 3]))]);
        assert_eq!(held(&map, "$[0].user_id", false, json!(1)), Judgement::Unknown);
    }

    // F08
    /// A resource the key finds under the same identifier in both environments is checked
    /// like a pair: where the candidate refers to it under another identifier that is no
    /// one else's, and the baseline does not, the identifier is not taken to be shared.
    #[test]
    fn the_same_identifier_in_both_lists_is_not_shared_when_one_environment_does_not_keep_to_it() {
        let config = keyed(&[("users", "GET /users", &["email"])]);
        let users = |ids: [u64; 2]| json!([{"id": ids[0], "email": "ada@example.test"}, {"id": ids[1], "email": "bob@example.test"}]);
        let boards = |owners: [u64; 2]| json!([{"id": 7, "user_id": owners[0]}, {"id": 8, "user_id": owners[1]}]);
        // The candidate lists ada as 1, like the baseline, and refers to her as 2.
        let map = built(
            &config,
            &[
                ("GET /users", users([1, 2]), users([1, 3])),
                ("GET /boards", boards([1, 2]), boards([2, 3])),
            ],
        );
        assert_eq!(map.conflicts.len(), 1, "{:?}", map.conflicts);
        let listed = at("$[0].id");
        let site = Site {
            request: Some("/users"),
            envelope: None,
            path: &listed,
            own: true,
        };
        assert!(matches!(
            map.same_value_at(&site, &json!(1), &[], &HashSet::new()),
            Judgement::Different(_)
        ));
        assert!(matches!(
            judged(&map, "/boards", "$[0].user_id", false, json!(1), json!(2)),
            Judgement::Different(_)
        ));
        // Bob, whose pair the boards confirm, is untouched.
        assert_eq!(judged(&map, "/boards", "$[1].user_id", false, json!(2), json!(3)), Judgement::Same);

        // Where the candidate refers to another user it lists, that is a wrong reference and
        // says nothing against the identifier both list.
        let map = built(
            &config,
            &[
                ("GET /users", users([1, 2]), users([1, 3])),
                ("GET /boards", boards([1, 2]), boards([3, 3])),
            ],
        );
        assert!(map.conflicts.is_empty(), "{:?}", map.conflicts);
        assert_eq!(map.same_value_at(&site, &json!(1), &[], &HashSet::new()), Judgement::Unknown);
        assert!(matches!(
            judged(&map, "/boards", "$[0].user_id", false, json!(1), json!(3)),
            Judgement::Different(_)
        ));
    }

    // F38
    /// What depends on a list that could not be read: a segment that can only be an
    /// identifier, one the environment that did answer lists, or one that an address under the
    /// list was answered with as the identifier of the resource served there. Not a word.
    #[test]
    fn a_list_that_could_not_be_read_makes_only_identifiers_unresolvable() {
        let listed = json!([{"id": "usr_1", "name": "Ada"}, {"id": "usr_2", "name": "Bob"}]);
        let unread = |answered: Option<&Value>, shared: bool| {
            let mut config = Identity::default();
            if shared {
                config.environments = IdentitySpaces::Shared;
            }
            let mut builder = Builder::new(&config, &|_| false);
            builder.note_request();
            if let Some(answer) = answered {
                builder.answered("GET /users", answer, None);
            }
            builder.failed("GET /users", "candidate", "status 503", false);
            // What each environment answered at two addresses under the list.
            builder.answered("GET /users/usr_7", &json!({"id": "usr_7", "name": "Eve"}), None);
            builder.answered("GET /users/me", &json!({"id": "usr_1", "name": "Ada"}), None);
            builder.finish()
        };
        let resolved = |map: &IdentityMap, written: &str| map.resolve_in(map.segment_place("users").unwrap(), written, false, false);
        let map = unread(Some(&listed), false);
        for identifier in ["usr_1", "usr_2", "usr_7", "17", A1] {
            assert!(
                matches!(resolved(&map, identifier), Resolution::Unresolved(_)),
                "{identifier}: {:?}",
                resolved(&map, identifier)
            );
        }
        for word in ["me", "search", "count", "login", "usr_3"] {
            assert_eq!(resolved(&map, word), Resolution::AsWritten, "{word}");
        }
        // A parameter named as an identifier says what its value is.
        assert!(matches!(
            map.resolve_in(map.parameter_place("user_id", "ada").unwrap(), "ada", true, false),
            Resolution::Unresolved(_)
        ));
        // Another kind of resource has nothing to do with it.
        assert_eq!(
            map.resolve_in(map.segment_place("boards").unwrap(), "17", false, false),
            Resolution::AsWritten
        );
        // With no answer from either side, only the form of a segment says anything.
        let map = unread(None, false);
        assert!(matches!(resolved(&map, "17"), Resolution::Unresolved(_)));
        assert_eq!(resolved(&map, "usr_1"), Resolution::AsWritten);
        // Where a person said the environments share their identifiers, nothing depends on it.
        let map = unread(Some(&listed), true);
        assert_eq!(resolved(&map, "usr_1"), Resolution::AsWritten);
        assert_eq!(resolved(&map, "17"), Resolution::AsWritten);
    }

    // F05
    /// In the address of a request that writes, a pair made by a key holds at the address of
    /// its own list. A UUID is its resource at any address; so is a pair stated outright.
    #[test]
    fn a_pair_made_by_a_key_is_resolved_for_writing_at_its_own_list_only() {
        let config = keyed(&[("users", "GET /api/users", &["email"])]);
        let users = |ids: [Value; 2]| json!([{"id": ids[0], "email": "ada@example.test"}, {"id": ids[1], "email": "bob@example.test"}]);
        // Another request refers to each user by the identifier its environment lists.
        let tasks = |ids: [Value; 2]| json!([{"id": 1, "user_id": ids[0]}, {"id": 2, "user_id": ids[1]}]);
        // From the two lists alone the pairs are confirmed by nothing, and a request that
        // changes something is not sent through one: not even at the list's own address.
        let alone = built(
            &config,
            &[("GET /api/users", users([json!(17), json!(18)]), users([json!(23), json!(24)]))],
        );
        let user = alone.segment_place("users").unwrap();
        let Resolution::Unresolved(why) = alone.resolve_for_writing(user, "/api/users", "17") else {
            panic!("a write through a pair nothing confirms");
        };
        assert!(why.contains("nothing else in this run confirms"), "{why}");
        assert!(matches!(alone.resolve_in(user, "17", true, true), Resolution::Unresolved(_)));
        // A read through it shows what the candidate answers, and is sent.
        assert!(matches!(alone.resolve_in(user, "17", false, false), Resolution::Counterpart(..)));

        let map = built(
            &config,
            &[
                ("GET /api/users", users([json!(17), json!(18)]), users([json!(23), json!(24)])),
                ("GET /api/tasks", tasks([json!(17), json!(18)]), tasks([json!(23), json!(24)])),
            ],
        );
        let user = map.segment_place("users").unwrap();
        assert!(matches!(
            map.resolve_for_writing(user, "/api/users", "17"),
            Resolution::Counterpart(..)
        ));
        assert!(matches!(
            map.resolve_for_writing(user, "/api/users/", "17"),
            Resolution::Counterpart(..)
        ));
        for elsewhere in ["/admin/users", "/users", "/api/v2/users", "/api/orgs/3/users"] {
            assert!(
                matches!(map.resolve_for_writing(user, elsewhere, "17"), Resolution::Unresolved(_)),
                "{elsewhere}"
            );
        }
        // A number that is no user's is written as it is, wherever.
        assert_eq!(map.resolve_for_writing(user, "/admin/users", "99"), Resolution::AsWritten);
        // Reads are not held to this: they change nothing.
        assert!(matches!(map.resolve_in(user, "17", false, false), Resolution::Counterpart(..)));

        let map = built(
            &config,
            &[
                ("GET /api/users", users([json!(A1), json!(A2)]), users([json!(B1), json!(B2)])),
                ("GET /api/tasks", tasks([json!(A1), json!(A2)]), tasks([json!(B1), json!(B2)])),
            ],
        );
        assert!(matches!(
            map.resolve_for_writing(map.segment_place("users").unwrap(), "/admin/users", A1),
            Resolution::Counterpart(..)
        ));

        let mut stated = Identity::default();
        stated.map.push(ExplicitMapping {
            name: None,
            resource: Some("users".into()),
            baseline: json!(17),
            candidate: json!(23),
        });
        let map = built(&stated, &[]);
        assert!(matches!(
            map.resolve_for_writing(map.segment_place("users").unwrap(), "/admin/users", "17"),
            Resolution::Counterpart(..)
        ));
    }

    // F08
    /// What confirms a resource the key finds under the same identifier in both lists, so that
    /// no read of it is asked for: that identifier in a place a person declared to refer to
    /// the kind. Not the same number under a member that only shares the word, not a row of
    /// another list found by that number, and not the answer to the baseline's identifier.
    #[test]
    fn the_same_number_elsewhere_confirms_a_listed_identifier_only_where_the_place_is_known() {
        // Two users under the same number in both environments, and one under its own in each.
        let users = |cy: u64| {
            json!([
                {"id": 1, "email": "ada@example.test"},
                {"id": 2, "email": "bob@example.test"},
                {"id": cy, "email": "cy@example.test"},
            ])
        };
        let item = ItemRead {
            collection: None,
            path: "/users/1".to_string(),
        };
        let asked_for = |config: &Identity, answers: &[(&str, Value, Value)]| -> Vec<String> {
            let mut builder = Builder::new(config, &|_| false);
            for (source, b, c) in answers {
                match config.resources.iter().find(|r| r.request == *source) {
                    Some(rule) => builder.observe_rule(rule, b, c).unwrap(),
                    None => builder.observe(source, b, c),
                }
            }
            let mut probes: Vec<String> = builder
                .establish(std::slice::from_ref(&item), 10)
                .into_iter()
                .map(|probe| probe.baseline)
                .collect();
            probes.sort();
            probes
        };
        let config = keyed(&[("users", "GET /users", &["email"])]);
        // Nothing else: all three are read.
        assert_eq!(asked_for(&config, &[("GET /users", users(3), users(9))]), ["1", "2", "3"]);
        // The same numbers under `user_id` of something, on rows of another table at an
        // address that ends in the same word, and under a member called `users`: still all.
        let same = |rows: Value| (rows.clone(), rows);
        let (notes, admins, teams) = (
            same(json!([{"id": 7, "user_id": 1}, {"id": 8, "user_id": 2}])),
            same(json!([{"id": 1, "login": "root"}, {"id": 2, "login": "ops"}])),
            same(json!([{"id": 9, "users": [{"id": 1}, {"id": 2}]}])),
        );
        let elsewhere = [
            ("GET /users", users(3), users(9)),
            ("GET /notes", notes.0, notes.1),
            ("GET /admin/users", admins.0, admins.1),
            ("GET /teams", teams.0, teams.1),
        ];
        assert_eq!(asked_for(&config, &elsewhere), ["1", "2", "3"]);
        // A member a person declared to refer to users, holding the same identifier in both:
        // a second place that says so. The users nothing refers to are still read.
        let mut declared = keyed(&[("users", "GET /users", &["email"]), ("notes", "GET /notes", &["text"])]);
        declared.resources[1].references.insert("author".into(), "users".into());
        let notes = || json!([{"id": 7, "text": "hello", "author": 1}]);
        assert_eq!(
            asked_for(&declared, &[("GET /users", users(3), users(9)), ("GET /notes", notes(), notes())]),
            ["2", "3"]
        );
        // Unless the request itself carried the number.
        let mut builder = Builder::new(&declared, &|_| false);
        builder.asked(
            "GET /notes",
            vec![Asked {
                at: AskedAt::Parameter { name: "by".to_string() },
                text: "1".to_string(),
            }],
        );
        builder.observe_rule(&declared.resources[0], &users(3), &users(9)).unwrap();
        builder.observe_rule(&declared.resources[1], &notes(), &notes()).unwrap();
        assert_eq!(builder.establish(std::slice::from_ref(&item), 10).len(), 3);

        // A list that holds the same identifiers in both environments, value for value, is
        // equal as it is observed: the key pairs nothing there, and nothing is read for it.
        assert!(asked_for(&config, &[("GET /users", users(3), users(3))]).is_empty());
    }

    // F05
    /// A declared list is a kind of its own. Another list whose address ends in the same word,
    /// declared as well, does not contest its pairs, whatever the order of the declarations;
    /// a member named for the word refers to the one that is called so.
    #[test]
    fn a_list_declared_at_its_own_address_is_a_kind_of_its_own() {
        let users = |ids: [u64; 2]| json!([{"id": ids[0], "email": "ada@example.test"}, {"id": ids[1], "email": "bob@example.test"}]);
        let admins = || json!([{"id": 1, "login": "root"}, {"id": 2, "login": "ops"}]);
        for reversed in [false, true] {
            let mut declarations: Vec<(&str, &str, &[&str])> =
                vec![("users", "GET /users", &["email"]), ("admins", "GET /admin/users", &["login"])];
            if reversed {
                declarations.reverse();
            }
            let config = keyed(&declarations);
            let map = built(
                &config,
                &[
                    ("GET /users", users([1, 2]), users([2, 3])),
                    ("GET /admin/users", admins(), admins()),
                ],
            );
            assert!(map.conflicts.is_empty(), "{reversed}: {:?}", map.conflicts);
            assert_eq!(map.mappings.len(), 2, "{reversed}: {:?}", map.mappings);
            // An item of each list is asked for by what its own list says.
            let user = map.segment_place_under("/users", "users").unwrap();
            let admin = map.segment_place_under("/admin/users", "users").unwrap();
            assert_ne!(user, admin, "{reversed}");
            assert!(
                matches!(map.resolve_in(user, "1", false, false), Resolution::Counterpart(..)),
                "{reversed}"
            );
            assert_eq!(map.resolve_in(admin, "1", false, false), Resolution::AsWritten, "{reversed}");
            // In the answers likewise: an administrator 1 is 1 in both, a user 1 is 2.
            assert_eq!(
                judged(&map, "/users/1", "$.id", true, json!(1), json!(2)),
                Judgement::Same,
                "{reversed}"
            );
            assert_ne!(
                judged(&map, "/admin/users/1", "$.id", true, json!(1), json!(2)),
                Judgement::Same,
                "{reversed}"
            );
            // `user_id` is a user's, by the name the resource was declared under.
            assert_eq!(
                judged(&map, "/notes", "$[0].user_id", false, json!(1), json!(2)),
                Judgement::Same,
                "{reversed}"
            );
        }

        // Not declared, the other list is `users` as far as the word goes: a pair is recognised
        // there, and the same number in both is neither equal nor a change, with what to declare.
        let config = keyed(&[("users", "GET /users", &["email"])]);
        let map = built(
            &config,
            &[
                ("GET /users", users([1, 2]), users([2, 3])),
                // (Another answer refers to each user by its own identifier: the pairs stand.)
                (
                    "GET /notes",
                    json!([{"id": 7, "user_id": 1}, {"id": 8, "user_id": 2}]),
                    json!([{"id": 7, "user_id": 2}, {"id": 8, "user_id": 3}]),
                ),
                ("GET /admin/users", admins(), admins()),
            ],
        );
        let listed = at("$[0].id");
        let site = |request: &'static str| Site {
            request: Some(request),
            envelope: None,
            path: &listed,
            own: true,
        };
        assert!(map.by_name_alone(&site("/admin/users")));
        assert!(!map.by_name_alone(&site("/users")));
        let Judgement::Unsettled(why) = map.same_value_at(&site("/admin/users"), &json!(1), &[], &HashSet::new()) else {
            panic!("{:?}", map.same_value_at(&site("/admin/users"), &json!(1), &[], &HashSet::new()));
        };
        assert!(why.contains("Declare the list at that address"), "{why}");
        // Its own list holds the same identifiers in both, so its items are asked for as written.
        assert_eq!(map.segment_place_under("/admin/users", "users"), None);
        assert!(map.segment_place_under("/users", "users").is_some());
        // An address of the same word whose list was not read is still that word.
        assert!(map.segment_place_under("/orgs/7/users", "users").is_some());
    }

    // F05, F66
    /// Where a request says which kind of resource a literal names, and where it does not.
    #[test]
    fn a_request_names_a_resource_where_an_answer_would() {
        let mut config = keyed(&[("users", "GET /users", &["email"]), ("cards", "GET /cards", &["title"])]);
        config.resources[1].references.insert("assignee_id".into(), "users".into());
        config.resources[1].references.insert("watchers".into(), "users".into());
        let users = |ids: [u64; 2]| json!([{"id": ids[0], "email": "ada@example.test"}, {"id": ids[1], "email": "bob@example.test"}]);
        let cards = |owner: u64| json!([{"id": 10, "title": "Write", "assignee_id": owner}]);
        let map = built(
            &config,
            &[("GET /users", users([1, 2]), users([2, 3])), ("GET /cards", cards(1), cards(2))],
        );
        let user = map.segment_place_under("/users", "users").unwrap();
        assert!(user.is_some());
        let body = |request: &str, path: &str, own: bool, value: &str| map.body_place(request, &at(path), own, value);
        // A member declared to refer to users, in what is sent to the list of cards or to one card.
        assert_eq!(body("/cards", "$.assignee_id", false, "1"), Some(user));
        assert_eq!(body("/cards/10", "$.assignee_id", false, "1"), Some(user));
        // Not in what is sent to a word under the list: that is not a card, and `assignee`
        // is no kind of resource the run knows.
        assert_eq!(body("/cards/search", "$.assignee_id", false, "1"), Some(None));
        // The identifier of an object under a member named for the kind, or declared to hold it.
        assert_eq!(body("/shares", "$.user.id", true, "1"), Some(user));
        assert_eq!(body("/shares", "$.users[0].id", true, "1"), Some(user));
        assert_eq!(body("/cards", "$.watchers[0].id", true, "1"), Some(user));
        // A member named as a parameter is; a number under a name that says nothing is nothing.
        assert_eq!(body("/shares", "$.user_id", false, "1"), Some(user));
        assert_eq!(body("/shares", "$.position", false, "1"), None);
        assert_eq!(body("/shares", "$.id", true, "1"), None);
        // The identifier of the item an address names, repeated in what is sent to it, is that
        // item's; in what is sent to the list it is a resource that does not exist yet.
        assert_eq!(body("/users/1", "$.id", true, "1"), Some(user));
        assert_eq!(body("/users", "$.id", true, "1"), None);
        // A value that cannot recur by accident is looked up under any name; in a header only
        // where the name says what it holds.
        assert_eq!(map.parameter_place("like", A1), Some(None));
        assert_eq!(map.parameter_place("id", A1), Some(None));
        assert_eq!(map.parameter_place("like", "17"), None);
        assert_eq!(map.parameter_place("id", "17"), None);
        assert_eq!(map.header_place("x-trace", A1), None);
        assert_eq!(map.header_place("x-user-id", A1), Some(user));

        // What a request carries as written where nothing says what it names.
        let asked = [
            Asked {
                at: AskedAt::Segment {
                    under: "/users".into(),
                    previous: "users".into(),
                },
                text: "1".into(),
            },
            Asked {
                at: AskedAt::Segment {
                    under: "/reports/by-user".into(),
                    previous: "by-user".into(),
                },
                text: "2".into(),
            },
            Asked {
                at: AskedAt::Parameter { name: "author".into() },
                text: "3".into(),
            },
            Asked {
                at: AskedAt::Parameter { name: "user_id".into() },
                text: "4".into(),
            },
            Asked {
                at: AskedAt::Body {
                    path: at("$.note"),
                    own: false,
                },
                text: "5".into(),
            },
        ];
        assert_eq!(map.carried("/reports/by-user/2", &asked), ["2", "3", "5"]);
    }

    // F08
    /// One environment lists two keyed resources under one identifier where the other lists
    /// them under two: that identifier, and the other environment's two, are a change where
    /// the list is answered and correspond to nothing anywhere else.
    #[test]
    fn two_resources_under_one_identifier_are_a_change_at_their_list_and_paired_with_nothing() {
        let config = keyed(&[("users", "GET /users", &["email"])]);
        let users = |ids: [u64; 3]| {
            json!([
                {"id": ids[0], "email": "ada@example.test"},
                {"id": ids[1], "email": "bob@example.test"},
                {"id": ids[2], "email": "cy@example.test"},
            ])
        };
        for candidate in [[1, 1, 3], [11, 11, 13]] {
            let map = built(&config, &[("GET /users", users([1, 2, 3]), users(candidate))]);
            assert_eq!(map.conflicts.len(), 1, "{candidate:?}: {:?}", map.conflicts);
            assert_eq!(map.conflicts[0].side, "candidate");
            assert_eq!(map.conflicts[0].claims.len(), 2);
            let twice = json!(candidate[0]);
            // At the list: a change, whichever of the two rows it is read on.
            for (path, b) in [("$[0].id", 1), ("$[1].id", 2)] {
                if json!(b) == twice {
                    assert!(
                        matches!(
                            map.same_value_at(
                                &Site {
                                    request: Some("/users"),
                                    envelope: None,
                                    path: &at(path),
                                    own: true
                                },
                                &twice,
                                &[],
                                &HashSet::new()
                            ),
                            Judgement::Different(_)
                        ),
                        "{candidate:?} {path}"
                    );
                } else {
                    assert!(
                        matches!(judged(&map, "/users", path, true, json!(b), twice.clone()), Judgement::Different(_)),
                        "{candidate:?} {path}"
                    );
                }
            }
            // Elsewhere: paired with nothing, and no request is sent for either.
            let user = map.segment_place_under("/users", "users").unwrap();
            for written in ["1", "2"] {
                assert!(
                    matches!(map.resolve_in(user, written, false, false), Resolution::Unresolved(_)),
                    "{candidate:?} {written}"
                );
            }
            assert!(!matches!(
                judged(&map, "/tasks", "$[0].user_id", false, json!(2), json!(candidate[0])),
                Judgement::Same | Judgement::Different(_)
            ));
            // The third user is paired, or shared, as it would be without the other two.
            if candidate[2] == 3 {
                assert!(map.mappings.is_empty(), "{candidate:?}: {:?}", map.mappings);
            } else {
                assert_eq!(map.mappings.len(), 1, "{candidate:?}: {:?}", map.mappings);
                assert!(matches!(
                    judged(&map, "/tasks", "$[0].user_id", false, json!(3), json!(candidate[2])),
                    Judgement::Same
                ));
            }
        }
    }
}
