//! What each environment was seen to hold.
//!
//! One pool per environment, in memory only. A value in a pool is data read from an answer of
//! that environment: a scalar, short, with no control characters, and it remembers the answer
//! it came from. The side is part of the type so that the explorer's own code cannot hand a
//! baseline value to the candidate by accident. That is hygiene. The guarantee is the tracer
//! test at the transport.

use indexmap::IndexMap;
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::marker::PhantomData;

/// The longest value taken from an answer.
pub const MAX_VALUE_BYTES: usize = 256;
/// Collections are looked for this many members down from the top of an answer.
pub const MAX_DEPTH: usize = 3;
/// The member name a keyed map's own keys are known by.
pub const KEY: &str = "$key";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub enum Refused {
    NotScalar,
    Empty,
    TooLong,
    ControlCharacter,
    DotSegment,
    Separator,
    TemplateSyntax,
    SiblingRoute,
    SensitiveName,
}

/// Admits a value from an answer as data: a string or a whole number, at most 256 bytes, no
/// control characters. Returns the text that would stand in a request.
pub fn admit(value: &Value) -> Result<String, Refused> {
    let text = match value {
        Value::String(text) => text.clone(),
        Value::Number(number) if number.is_i64() || number.is_u64() => number.to_string(),
        _ => return Err(Refused::NotScalar),
    };
    if text.is_empty() {
        return Err(Refused::Empty);
    }
    if text.len() > MAX_VALUE_BYTES {
        return Err(Refused::TooLong);
    }
    if text.chars().any(char::is_control) {
        return Err(Refused::ControlCharacter);
    }
    Ok(text)
}

fn percent_decoded(text: &str) -> String {
    percent_encoding::percent_decode_str(text).decode_utf8_lossy().into_owned()
}

/// Whether a text may stand as one path segment. Refused: an empty text, `.` and `..` however
/// they are encoded, anything holding `/ \ ? #`, template syntax, and a text equal to a
/// literal segment another operation has at the same place. Encoding dot segments is not a
/// fix: the URL parser removes `%2e%2e` as well, so such values are refused.
pub fn admit_segment(text: &str, sibling_literals: &BTreeSet<String>) -> Result<(), Refused> {
    if text.is_empty() {
        return Err(Refused::Empty);
    }
    if text.len() > MAX_VALUE_BYTES {
        return Err(Refused::TooLong);
    }
    if text.chars().any(char::is_control) {
        return Err(Refused::ControlCharacter);
    }
    // Decoded up to three times, so a value cannot hide a dot segment or a separator behind
    // one or two layers of percent-encoding.
    let mut form = text.to_string();
    for _ in 0..4 {
        if form == "." || form == ".." {
            return Err(Refused::DotSegment);
        }
        if form.contains(['/', '\\', '?', '#']) {
            return Err(Refused::Separator);
        }
        if form.contains("{{") || form.contains("}}") || form.contains("${") {
            return Err(Refused::TemplateSyntax);
        }
        let next = percent_decoded(&form);
        if next == form {
            break;
        }
        form = next;
    }
    if sibling_literals.iter().any(|literal| literal.eq_ignore_ascii_case(text)) {
        return Err(Refused::SiblingRoute);
    }
    Ok(())
}

/// Member names whose values are never pooled: they hold credentials, and a pooled value ends
/// up in an address.
pub fn sensitive(name: &str) -> bool {
    if parity_engine::redact::is_default_sensitive_field(name) {
        return true;
    }
    let flat: String = name.chars().filter(|c| *c != '-' && *c != '_').collect::<String>().to_ascii_lowercase();
    ["credential", "cookie", "session", "signature"].iter().any(|word| flat.ends_with(word))
}

/// One item of a collection: its scalar members, in the answer's order.
#[derive(Debug, Clone, PartialEq)]
pub struct RawItem {
    pub members: IndexMap<String, Value>,
}

/// A collection found in an answer.
#[derive(Debug, Clone, PartialEq)]
pub struct RawCollection {
    /// JSON pointer to the array or the map inside the answer. Empty for the answer itself.
    pub pointer: String,
    /// The collection is an object whose keys name its items.
    pub keyed: bool,
    pub items: Vec<RawItem>,
}

fn scalar_members(map: &serde_json::Map<String, Value>) -> IndexMap<String, Value> {
    map.iter()
        .filter(|(name, value)| !sensitive(name) && matches!(value, Value::String(_) | Value::Number(_) | Value::Bool(_)))
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect()
}

fn escape(token: &str) -> String {
    token.replace('~', "~0").replace('/', "~1")
}

/// A keyed map: at least two members, every one an object, all with the same member names.
fn keyed_map(map: &serde_json::Map<String, Value>) -> bool {
    if map.len() < 2 {
        return false;
    }
    let mut names: Option<Vec<&String>> = None;
    for value in map.values() {
        let Value::Object(inner) = value else { return false };
        if inner.is_empty() {
            return false;
        }
        let mut own: Vec<&String> = inner.keys().collect();
        own.sort();
        match &names {
            None => names = Some(own),
            Some(first) if *first != own => return false,
            _ => {}
        }
    }
    true
}

fn walk(value: &Value, pointer: &str, depth: usize, out: &mut Vec<RawCollection>) {
    match value {
        Value::Array(items) => {
            let objects: Vec<RawItem> = items
                .iter()
                .filter_map(Value::as_object)
                .map(|map| RawItem { members: scalar_members(map) })
                .collect();
            // An empty array is kept, with no items: it says a list exists and holds nothing.
            if objects.len() == items.len() {
                out.push(RawCollection {
                    pointer: pointer.to_string(),
                    keyed: false,
                    items: objects,
                });
            }
        }
        Value::Object(map) => {
            if keyed_map(map) {
                let items = map
                    .iter()
                    .filter(|(key, _)| !sensitive(key))
                    .map(|(key, inner)| {
                        let mut members = IndexMap::new();
                        members.insert(KEY.to_string(), Value::String(key.clone()));
                        if let Value::Object(inner) = inner {
                            members.extend(scalar_members(inner));
                        }
                        RawItem { members }
                    })
                    .collect();
                out.push(RawCollection {
                    pointer: pointer.to_string(),
                    keyed: true,
                    items,
                });
                return;
            }
            if depth < MAX_DEPTH {
                for (name, member) in map {
                    if sensitive(name) {
                        continue;
                    }
                    walk(member, &format!("{pointer}/{}", escape(name)), depth + 1, out);
                }
            }
        }
        _ => {}
    }
}

/// Every collection in an answer: arrays of objects up to three members down, and keyed maps.
pub fn collections(answer: &Value) -> Vec<RawCollection> {
    let mut out = Vec::new();
    walk(answer, "", 0, &mut out);
    out
}

/// A value read from an answer of side `S`, with where it was read.
#[derive(Debug, Clone)]
pub struct Val<S> {
    pub text: String,
    /// Position of the answer in the transcript.
    pub seq: usize,
    pub pointer: String,
    pub member: String,
    /// Position of its item in the collection, as answered.
    pub index: usize,
    side: PhantomData<S>,
}

impl<S> Val<S> {
    pub fn new(text: String, seq: usize, pointer: &str, member: &str, index: usize) -> Val<S> {
        Val {
            text,
            seq,
            pointer: pointer.to_string(),
            member: member.to_string(),
            index,
            side: PhantomData,
        }
    }
}

/// The collections one environment has answered with, by position in the transcript.
#[derive(Debug)]
pub struct Pool<S> {
    answers: BTreeMap<usize, Vec<RawCollection>>,
    /// The transcript position of the answer to each address already asked.
    asked: BTreeMap<String, usize>,
    side: PhantomData<S>,
}

impl<S> Default for Pool<S> {
    fn default() -> Self {
        Pool {
            answers: BTreeMap::new(),
            asked: BTreeMap::new(),
            side: PhantomData,
        }
    }
}

impl<S> Pool<S> {
    /// Records the answer at transcript position `seq` to the request at `address`.
    pub fn observe(&mut self, seq: usize, address: &str, answer: &Value) {
        self.answers.insert(seq, collections(answer));
        self.asked.insert(address.to_string(), seq);
    }

    pub fn asked(&self, address: &str) -> Option<usize> {
        self.asked.get(address).copied()
    }

    pub fn collections(&self, seq: usize) -> &[RawCollection] {
        self.answers.get(&seq).map(Vec::as_slice).unwrap_or(&[])
    }

    /// The admissible values of `member` in the collection at `pointer` of answer `seq`, in a
    /// run-stable order that does not depend on how the answer was ordered: whole numbers by
    /// size, then texts by their bytes.
    pub fn values(&self, seq: usize, pointer: &str, member: &str, sibling_literals: &BTreeSet<String>) -> Vec<Val<S>> {
        let Some(collection) = self.collections(seq).iter().find(|c| c.pointer == pointer) else {
            return Vec::new();
        };
        let mut out: Vec<Val<S>> = collection
            .items
            .iter()
            .enumerate()
            .filter_map(|(index, item)| {
                let text = admit(item.members.get(member)?).ok()?;
                admit_segment(&text, sibling_literals).ok()?;
                Some(Val::new(text, seq, pointer, member, index))
            })
            .collect();
        out.sort_by(|a, b| stable_order(&a.text, &b.text));
        out.dedup_by(|a, b| a.text == b.text);
        out
    }
}

/// Whole numbers by size, then everything else by its bytes.
pub fn stable_order(a: &str, b: &str) -> std::cmp::Ordering {
    match (a.parse::<i128>(), b.parse::<i128>()) {
        (Ok(x), Ok(y)) => x.cmp(&y).then_with(|| a.cmp(b)),
        (Ok(_), Err(_)) => std::cmp::Ordering::Less,
        (Err(_), Ok(_)) => std::cmp::Ordering::Greater,
        (Err(_), Err(_)) => a.cmp(b),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn collections_are_found_at_the_top_wrapped_beside_another_array_and_three_members_down() {
        let top = collections(&json!([{ "id": 1 }, { "id": 2 }]));
        assert_eq!(top.len(), 1);
        assert_eq!(top[0].pointer, "");
        let wrapped = collections(&json!({ "total": 2, "tags": ["a", "b"], "messages": [{ "ID": "x" }, { "ID": "y" }] }));
        assert_eq!(wrapped.len(), 1, "an array of texts is not a collection");
        assert_eq!(wrapped[0].pointer, "/messages");
        let deep = collections(&json!({ "a": { "b": { "c": [{ "id": 1 }] } } }));
        assert_eq!(deep[0].pointer, "/a/b/c");
        assert!(collections(&json!({ "a": { "b": { "c": { "d": [{ "id": 1 }] } } } })).is_empty());
        let empty = collections(&json!({ "teams": [], "archived": [] }));
        assert_eq!(empty.len(), 2, "an empty list is known to exist");
        assert!(empty.iter().all(|c| c.items.is_empty()));
    }

    #[test]
    fn a_keyed_map_is_a_collection_of_its_keys() {
        let found = collections(&json!({ "alpha": { "value": 1 }, "beta": { "value": 2 } }));
        assert_eq!(found.len(), 1);
        assert!(found[0].keyed);
        assert_eq!(found[0].items[1].members[KEY], json!("beta"));
        assert!(collections(&json!({ "user": { "name": "a" }, "settings": { "theme": "dark" } })).is_empty());
    }

    #[test]
    fn values_are_scalar_short_and_free_of_control_characters() {
        assert_eq!(admit(&json!("abc")), Ok("abc".to_string()));
        assert_eq!(admit(&json!(42)), Ok("42".to_string()));
        assert_eq!(admit(&json!(1.5)), Err(Refused::NotScalar));
        assert_eq!(admit(&json!(true)), Err(Refused::NotScalar));
        assert_eq!(admit(&json!({ "a": 1 })), Err(Refused::NotScalar));
        assert_eq!(admit(&json!("")), Err(Refused::Empty));
        assert_eq!(admit(&json!("x\r\nHost: evil")), Err(Refused::ControlCharacter));
        assert_eq!(admit(&json!("a".repeat(10_000))), Err(Refused::TooLong));
    }

    #[test]
    fn a_value_that_would_change_the_address_is_refused_for_a_path() {
        let none = BTreeSet::new();
        for (text, why) in [
            ("..", Refused::DotSegment),
            (".", Refused::DotSegment),
            ("%2e%2e", Refused::DotSegment),
            ("%2E.", Refused::DotSegment),
            ("%252e%252e", Refused::DotSegment),
            ("a/b", Refused::Separator),
            ("a%2Fb", Refused::Separator),
            ("a\\b", Refused::Separator),
            ("x?admin=1", Refused::Separator),
            ("x#frag", Refused::Separator),
            ("http://evil.example/x", Refused::Separator),
            ("{{$env.HOME}}", Refused::TemplateSyntax),
            ("${HOME}", Refused::TemplateSyntax),
        ] {
            assert_eq!(admit_segment(text, &none), Err(why), "{text}");
        }
        assert_eq!(admit_segment("ok-1.2_3~x", &none), Ok(()));
        let siblings: BTreeSet<String> = ["export".to_string()].into();
        assert_eq!(admit_segment("Export", &siblings), Err(Refused::SiblingRoute));
    }

    #[test]
    fn members_with_sensitive_names_are_not_pooled() {
        let found = collections(&json!([{ "name": "ci", "secret": "s3", "api_key": "k", "token": "t" }]));
        let names: Vec<&String> = found[0].items[0].members.keys().collect();
        assert_eq!(names, vec!["name"]);
    }

    #[test]
    fn the_words_this_package_adds_to_the_sensitive_names_are_not_pooled() {
        let found = collections(&json!([{ "name": "ci", "session": "s1", "client_credential": "c1", "csrf-cookie": "k1", "requestSignature": "g1" }]));
        let names: Vec<&String> = found[0].items[0].members.keys().collect();
        assert_eq!(names, vec!["name"]);
        for name in ["session", "Session", "client_credential", "csrf-cookie", "requestSignature", "X-Signature"] {
            assert!(sensitive(name), "{name}");
        }
        assert!(!sensitive("name") && !sensitive("sessions_count"));
    }

    #[test]
    fn a_collection_under_a_member_with_a_sensitive_name_is_not_walked_into() {
        let found = collections(&json!({ "refresh_token": [{ "id": "t1" }, { "id": "t2" }], "session": { "devices": [{ "id": "d1" }] }, "items": [{ "id": 1 }] }));
        let pointers: Vec<&str> = found.iter().map(|c| c.pointer.as_str()).collect();
        assert_eq!(pointers, vec!["/items"]);
    }

    #[test]
    fn the_sensitive_keys_of_a_keyed_map_are_not_offered() {
        let found = collections(&json!({ "alpha": { "value": 1 }, "api_key": { "value": 2 }, "session": { "value": 3 }, "beta": { "value": 4 } }));
        assert_eq!(found.len(), 1);
        assert!(found[0].keyed);
        let keys: Vec<&Value> = found[0].items.iter().map(|item| &item.members[KEY]).collect();
        assert_eq!(keys, vec![&json!("alpha"), &json!("beta")]);
    }

    #[test]
    fn the_order_of_values_does_not_depend_on_the_order_of_the_answer() {
        struct B;
        let mut a: Pool<B> = Pool::default();
        a.observe(0, "/x", &json!([{ "id": 10 }, { "id": 9 }, { "id": "b" }, { "id": "a" }]));
        let mut b: Pool<B> = Pool::default();
        b.observe(0, "/x", &json!([{ "id": "a" }, { "id": 9 }, { "id": "b" }, { "id": 10 }]));
        let order = |pool: &Pool<B>| pool.values(0, "", "id", &BTreeSet::new()).into_iter().map(|v| v.text).collect::<Vec<_>>();
        assert_eq!(order(&a), vec!["9", "10", "a", "b"]);
        assert_eq!(order(&a), order(&b));
    }
}
