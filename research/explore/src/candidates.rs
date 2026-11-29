//! Where a slot's value might come from, and which member of a listed item fills it.
//!
//! Names and structure only nominate. Nothing here decides: a nominated producer is asked, and
//! the baseline's answers decide. The order is fixed and at most three producers are named per
//! slot:
//!
//! 1. a value the description declares for the parameter;
//! 2. the structural producer: the list on the address's own collection path, or the answer of
//!    the nearest item above;
//! 3. a list whose name matches the slot, nearest path first.
//!
//! A same-named member from an unrelated answer is never offered: most APIs call every path
//! parameter `id`.

use crate::model::{ApiModel, Operation, Role, Segment};
use crate::pool::{RawItem, KEY};
use serde::Serialize;
use serde_json::Value;

/// How much stands behind a binding. No scores.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub enum Tier {
    /// Declared by the description; or read from a list the address itself names, and
    /// corroborated by the item's own answer.
    A,
    /// Read from a list named by its name, and corroborated by the item's own answer.
    B,
    /// Not corroborated: the item's answer does not carry the bound value, or agrees with the
    /// listed item on nothing that tells it from the rest of its list. Listed for review and
    /// counted apart, whatever named the list.
    C,
}

/// The four rungs, measured separately.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Rungs {
    /// Structural producers and declared values.
    pub a: bool,
    /// Name affinity, and choosing the member on evidence.
    pub b: bool,
    /// The first enum value answered as promised, and keyed maps.
    pub c: bool,
    /// Nested tuples to depth 3.
    pub d: bool,
}

impl Rungs {
    pub const ALL: Rungs = Rungs {
        a: true,
        b: true,
        c: true,
        d: true,
    };

    pub fn parse(text: &str) -> Rungs {
        Rungs {
            a: text.contains('a'),
            b: text.contains('b'),
            c: text.contains('c'),
            d: text.contains('d'),
        }
    }

    pub fn label(&self) -> String {
        [(self.a, 'a'), (self.b, 'b'), (self.c, 'c'), (self.d, 'd')]
            .iter()
            .filter(|(on, _)| *on)
            .map(|(_, c)| *c)
            .collect()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub enum Candidate {
    /// A value the description gives for the parameter.
    Declared { values: Vec<Value> },
    /// The description's enum: the first value answered as promised is kept.
    Enumerated { values: Vec<Value> },
    /// An operation whose answer lists the items. `nominated` says on what ground.
    Producer { operation: String, nominated: Nomination },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Nomination {
    /// The list at the address directly above the slot.
    CollectionPath,
    /// The answer of the nearest item above the slot.
    AncestorItem,
    /// A list whose last segment matches the slot's noun.
    Name,
}

impl Nomination {
    pub fn structural(&self) -> bool {
        !matches!(self, Nomination::Name)
    }
}

/// At most this many enum values are tried.
pub const ENUM_TRIES: usize = 5;
/// At most this many producers are named for one slot.
pub const PRODUCERS: usize = 3;
/// At most this many members of a producer's items are tried.
pub const MEMBERS: usize = 3;

fn flat(name: &str) -> String {
    name.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_ascii_lowercase()
}

fn singular(word: &str) -> String {
    if let Some(stem) = word.strip_suffix("ies") {
        return format!("{stem}y");
    }
    for suffix in ["sses", "xes", "ches", "shes"] {
        if word.ends_with(suffix) {
            return word[..word.len() - 2].to_string();
        }
    }
    match word.strip_suffix('s') {
        Some(stem) if !stem.ends_with('s') && !stem.is_empty() => stem.to_string(),
        _ => word.to_string(),
    }
}

/// The noun a parameter name carries: `teamId`, `team_id` and `team-uuid` give `team`. A bare
/// `id` gives nothing.
fn noun_of_parameter(name: &str) -> Option<String> {
    let flat = flat(name);
    for suffix in ["uuid", "guid", "uid", "id", "key", "slug", "name", "code", "ref"] {
        if let Some(stem) = flat.strip_suffix(suffix) {
            if stem.len() >= 3 {
                return Some(singular(stem));
            }
        }
    }
    None
}

fn bound_prefix_matches(producer: &Operation, operation: &Operation, slot: usize) -> bool {
    // A producer may only need values that are already bound: its own parameters must be the
    // operation's first parameters, at the same addresses.
    producer.slots.len() <= slot
        && (0..producer.slots.len()).all(|i| producer.address(i) == operation.address(i) && producer.slots[i].name == operation.slots[i].name)
}

fn common_prefix(a: &Operation, b: &Operation) -> usize {
    a.segments.iter().zip(&b.segments).take_while(|(x, y)| x == y).count()
}

/// The producers nominated for path parameter `slot` of `operation`, in the fixed order.
pub fn candidates(model: &ApiModel, operation: &Operation, slot: usize, rungs: Rungs) -> Vec<Candidate> {
    let mut out = Vec::new();
    let Some(position) = operation.slot_position(slot) else { return out };
    let this = &operation.slots[slot];
    if rungs.a && !this.declared.is_empty() {
        out.push(Candidate::Declared { values: this.declared.clone() });
    }
    if rungs.c && !this.enumeration.is_empty() {
        out.push(Candidate::Enumerated { values: this.enumeration.clone() });
    }
    let mut producers: Vec<(String, Nomination)> = Vec::new();
    let reads = || model.reads().filter(|p| p.id != operation.id && p.unsupported.is_none());
    if rungs.a {
        // The list on the address's own collection path.
        let pure = matches!(&operation.segments[position], Segment::Slot { prefix, suffix, .. } if prefix.is_empty() && suffix.is_empty());
        if pure && position > 0 {
            if let Some(list) = reads().find(|p| p.segments.len() == position && p.segments[..] == operation.segments[..position]) {
                producers.push((list.id.clone(), Nomination::CollectionPath));
            }
        }
        // The answer of the nearest item above.
        if slot > 0 {
            if let Some(above) = operation.slot_position(slot - 1) {
                if let Some(item) = reads().find(|p| p.segments.len() == above + 1 && p.segments[..] == operation.segments[..=above]) {
                    producers.push((item.id.clone(), Nomination::AncestorItem));
                }
            }
        }
    }
    if rungs.b {
        let mut nouns: Vec<String> = Vec::new();
        if position > 0 {
            if let Segment::Literal(text) = &operation.segments[position - 1] {
                nouns.push(singular(&flat(text)));
            }
        }
        if let Some(noun) = noun_of_parameter(&this.name) {
            if !nouns.contains(&noun) {
                nouns.push(noun);
            }
        }
        let mut named: Vec<(&Operation, usize)> = reads()
            .filter(|p| matches!(p.role, Role::Collection | Role::Plain | Role::SubResource))
            .filter(|p| bound_prefix_matches(p, operation, slot))
            .filter(|p| match p.segments.last() {
                Some(Segment::Literal(last)) => nouns.iter().any(|noun| noun.len() >= 3 && singular(&flat(last)) == *noun),
                _ => false,
            })
            .map(|p| (p, common_prefix(p, operation)))
            .collect();
        named.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.template.cmp(&b.0.template)));
        for (producer, _) in named {
            if !producers.iter().any(|(id, _)| *id == producer.id) {
                producers.push((producer.id.clone(), Nomination::Name));
            }
        }
    }
    producers.truncate(PRODUCERS);
    out.extend(producers.into_iter().map(|(operation, nominated)| Candidate::Producer { operation, nominated }));
    out
}

/// How a member of a listed item is tied to a parameter, strongest first.
pub const SAME_NAME: u8 = 0;
/// The parameter's name ends with the member's: `projectKey` and `key`.
pub const NAME_ENDING: u8 = 1;
/// The member is the identifier: `id` or `uuid`. A keyed map's keys rank here.
pub const IDENTIFIER: u8 = 2;
/// The member's values are present on every one of at least two items, pairwise distinct,
/// and each a single token.
pub const DISTINCT: u8 = 3;

/// Which members of a producer's items may fill the slot, each with the class of its tie to
/// the parameter, strongest class first: the member of the same name; the member the
/// parameter's name ends with; the identifier member; then members whose values are present
/// on every item and pairwise distinct. A keyed map offers its keys only. Rung (a) stops after
/// the identifier member; choosing on evidence is rung (b).
///
/// The class, not the position in this list, is what ranks a member against the members of
/// another collection in the same answer: a member named exactly like the parameter in a later
/// array comes before a weaker match in an earlier one.
pub fn members(slot_name: &str, items: &[RawItem], keyed: bool, rungs: Rungs) -> Vec<(u8, String)> {
    if keyed {
        return if rungs.c { vec![(IDENTIFIER, KEY.to_string())] } else { Vec::new() };
    }
    let Some(first) = items.first() else { return Vec::new() };
    let wanted = flat(slot_name);
    let mut out: Vec<(u8, String)> = Vec::new();
    let push = |class: u8, name: &String, out: &mut Vec<(u8, String)>| {
        if !out.iter().any(|(_, known)| known == name) {
            out.push((class, name.clone()));
        }
    };
    let names: Vec<&String> = first.members.keys().collect();
    for name in &names {
        if flat(name) == wanted {
            push(SAME_NAME, name, &mut out);
        }
    }
    if rungs.b {
        for name in &names {
            let own = flat(name);
            if own.len() >= 2 && wanted.len() > own.len() && wanted.ends_with(&own) {
                push(NAME_ENDING, name, &mut out);
            }
        }
    }
    for name in &names {
        if matches!(flat(name).as_str(), "id" | "uuid") {
            push(IDENTIFIER, name, &mut out);
        }
    }
    // Distinct values need two items to be seen distinct, and an identifier is one token: a
    // text with a space in it is a name, a title or a sentence, and is not sent as one.
    if rungs.b && items.len() >= 2 {
        for name in &names {
            let mut seen = std::collections::BTreeSet::new();
            let distinct = items.iter().all(|item| match item.members.get(*name) {
                Some(Value::String(text)) => !text.is_empty() && !text.chars().any(char::is_whitespace) && seen.insert(text.clone()),
                Some(Value::Number(number)) => (number.is_i64() || number.is_u64()) && seen.insert(number.to_string()),
                _ => false,
            });
            if distinct {
                push(DISTINCT, name, &mut out);
            }
        }
    }
    out.truncate(MEMBERS);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use indexmap::IndexMap;
    use serde_json::json;

    fn model() -> ApiModel {
        ApiModel::from_openapi(&json!({
            "openapi": "3.0.3",
            "paths": {
                "/orgs": { "get": { "responses": { "200": { "description": "ok" } } } },
                "/orgs/{orgKey}": { "get": { "parameters": [{ "name": "orgKey", "in": "path", "schema": { "type": "string" } }], "responses": { "200": { "description": "ok" } } } },
                "/orgs/{orgKey}/teams": { "get": { "parameters": [{ "name": "orgKey", "in": "path", "schema": { "type": "string" } }], "responses": { "200": { "description": "ok" } } } },
                "/orgs/{orgKey}/teams/{teamId}": { "get": { "parameters": [
                    { "name": "orgKey", "in": "path", "schema": { "type": "string" } },
                    { "name": "teamId", "in": "path", "schema": { "type": "string" } }], "responses": { "200": { "description": "ok" } } } },
                "/messages": { "get": { "responses": { "200": { "description": "ok" } } } },
                "/message/{ID}": { "get": { "parameters": [{ "name": "ID", "in": "path", "schema": { "type": "string" } }], "responses": { "200": { "description": "ok" } } } },
                "/message/{ID}/part/{PartID}": { "get": { "parameters": [
                    { "name": "ID", "in": "path", "schema": { "type": "string" } },
                    { "name": "PartID", "in": "path", "schema": { "type": "string" } }], "responses": { "200": { "description": "ok" } } } },
                "/reports/{kind}": { "get": { "parameters": [{ "name": "kind", "in": "path", "schema": { "type": "string", "enum": ["", "daily"] } }], "responses": { "200": { "description": "ok" } } } },
                "/users": { "get": { "responses": { "200": { "description": "ok" } } } },
                "/orders/{id}": { "get": { "parameters": [{ "name": "id", "in": "path", "schema": { "type": "string", "example": "ord_1" } }], "responses": { "200": { "description": "ok" } } } }
            }
        }))
    }

    fn producers(model: &ApiModel, id: &str, slot: usize, rungs: Rungs) -> Vec<String> {
        candidates(model, model.operation(id).unwrap(), slot, rungs)
            .into_iter()
            .map(|c| match c {
                Candidate::Declared { .. } => "declared".to_string(),
                Candidate::Enumerated { .. } => "enum".to_string(),
                Candidate::Producer { operation, nominated } => format!("{operation} ({nominated:?})"),
            })
            .collect()
    }

    #[test]
    fn the_list_on_the_collection_path_is_the_structural_producer() {
        let m = model();
        assert_eq!(producers(&m, "GET /orgs/{orgKey}", 0, Rungs::ALL), vec!["GET /orgs (CollectionPath)"]);
        assert_eq!(
            producers(&m, "GET /orgs/{orgKey}/teams/{teamId}", 1, Rungs::ALL),
            vec!["GET /orgs/{orgKey}/teams (CollectionPath)", "GET /orgs/{orgKey} (AncestorItem)"]
        );
    }

    #[test]
    fn a_singular_item_path_finds_its_plural_list_by_name_only_on_rung_b() {
        let m = model();
        assert_eq!(producers(&m, "GET /message/{ID}", 0, Rungs::ALL), vec!["GET /messages (Name)"]);
        assert!(producers(&m, "GET /message/{ID}", 0, Rungs::parse("a")).is_empty());
        assert_eq!(producers(&m, "GET /message/{ID}/part/{PartID}", 1, Rungs::ALL), vec!["GET /message/{ID} (AncestorItem)"]);
    }

    #[test]
    fn a_declared_value_comes_first_and_an_enum_needs_rung_c() {
        let m = model();
        assert_eq!(producers(&m, "GET /orders/{id}", 0, Rungs::ALL), vec!["declared"]);
        assert_eq!(producers(&m, "GET /reports/{kind}", 0, Rungs::ALL), vec!["enum"]);
        assert!(producers(&m, "GET /reports/{kind}", 0, Rungs::parse("ab")).is_empty());
    }

    #[test]
    fn a_parameter_called_id_is_never_offered_an_unrelated_list() {
        let m = model();
        let named = producers(&m, "GET /orders/{id}", 0, Rungs::ALL);
        assert!(!named.iter().any(|p| p.contains("/users") || p.contains("/orgs")), "{named:?}");
    }

    fn items(rows: &[Value]) -> Vec<RawItem> {
        rows.iter()
            .map(|row| RawItem {
                members: row.as_object().unwrap().iter().map(|(k, v)| (k.clone(), v.clone())).collect::<IndexMap<_, _>>(),
            })
            .collect()
    }

    fn named(found: Vec<(u8, String)>) -> Vec<String> {
        found.into_iter().map(|(_, name)| name).collect()
    }

    #[test]
    fn the_member_is_the_same_name_then_the_suffix_then_the_identifier_then_distinct_values() {
        let rows = items(&[json!({ "name": "a", "key": "K1", "id": 1, "kind": "x" }), json!({ "name": "b", "key": "K2", "id": 2, "kind": "x" })]);
        assert_eq!(named(members("projectKey", &rows, false, Rungs::ALL)), vec!["key", "id", "name"]);
        assert_eq!(named(members("projectKey", &rows, false, Rungs::parse("a"))), vec!["id"]);
        assert_eq!(members("ID", &rows, false, Rungs::ALL)[0], (SAME_NAME, "id".to_string()));
        let no_identifier = items(&[json!({ "seq": 5, "ref": 9, "kind": "x" }), json!({ "seq": 6, "ref": 8, "kind": "x" })]);
        assert_eq!(named(members("gadgetId", &no_identifier, false, Rungs::ALL)), vec!["seq", "ref"]);
        assert!(members("gadgetId", &no_identifier, false, Rungs::parse("a")).is_empty());
    }

    #[test]
    fn a_member_carries_the_class_of_its_tie_to_the_parameter_not_its_place_in_the_list() {
        // With no member of the same name the first one offered is still only a name ending
        // or an identifier: a later collection's exactly named member must be able to beat it.
        let labels = items(&[json!({ "id": 1, "name": "bug" }), json!({ "id": 2, "name": "idea" })]);
        assert_eq!(members("postId", &labels, false, Rungs::ALL), vec![(NAME_ENDING, "id".to_string()), (DISTINCT, "name".to_string())]);
        let posts = items(&[json!({ "postId": 2, "text": "second" }), json!({ "postId": 1, "text": "first" })]);
        assert_eq!(members("postId", &posts, false, Rungs::ALL)[0], (SAME_NAME, "postId".to_string()));
        assert!(members("postId", &posts, false, Rungs::ALL)[0].0 < members("postId", &labels, false, Rungs::ALL)[0].0);
    }

    #[test]
    fn free_text_and_the_members_of_a_single_item_are_not_offered_as_identifiers() {
        // People: distinct names with a space in them, and addresses that are one token.
        let people = items(&[json!({ "Name": "Ada Lovelace", "Address": "ada@example.org" }), json!({ "Name": "Grace Hopper", "Address": "grace@example.org" })]);
        assert_eq!(members("PartID", &people, false, Rungs::ALL), vec![(DISTINCT, "Address".to_string())]);
        // One item shows nothing distinct.
        let one = items(&[json!({ "Name": "Alan", "Address": "alan@example.org" })]);
        assert!(members("PartID", &one, false, Rungs::ALL).is_empty());
        // A member named like the parameter is offered whatever it holds: the description names it.
        let named = items(&[json!({ "title": "A first note" })]);
        assert_eq!(members("title", &named, false, Rungs::ALL), vec![(SAME_NAME, "title".to_string())]);
    }

    #[test]
    fn a_keyed_map_offers_its_keys_on_rung_c() {
        let rows = items(&[json!({ "$key": "alpha", "value": 1 })]);
        assert_eq!(named(members("name", &rows, true, Rungs::ALL)), vec![KEY]);
        assert!(members("name", &rows, true, Rungs::parse("ab")).is_empty());
    }
}
