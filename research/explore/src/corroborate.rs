//! Whether an item answer speaks for the binding that reached it.
//!
//! A value read from a list and answered with a 200 is not yet a binding: small integers name
//! other things in other collections, and a list can carry two numberings of the same items.
//! The one check that needs no further request is read-back. The item answer must carry the
//! bound value at the member it was read from, and must agree with the listed item on another
//! scalar that tells that item from the others in its list.
//!
//! The explorer uses this to choose a binding and the ledger uses it again, on the transcript,
//! to decide what stands. Neither takes the other's word.

use crate::pool::{admit, RawItem, KEY};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Corroboration {
    /// The answer carries the bound value at the member it was read from, and agrees with the
    /// listed item on another scalar that singles the item out in its list.
    Carried,
    /// The answer says it is another item. The text says how.
    Contradicted(String),
    /// The answer does not say. The text says what is missing.
    Uncorroborated(String),
}

/// Whether agreement on `value` is evidence: a text or a number, not a flag and not an empty
/// text, held by exactly one of at least two listed items. A member every listed item holds
/// alike says nothing about which item was read, and one item alone shows no difference.
fn singles_out(name: &str, value: &Value, listed: &[RawItem]) -> bool {
    let weighty = match value {
        Value::String(text) => !text.is_empty(),
        Value::Number(_) => true,
        _ => false,
    };
    weighty && listed.len() >= 2 && listed.iter().filter(|other| other.members.get(name) == Some(value)).count() == 1
}

/// Reads `answer`, the answer to an item address, against `item`, the listed item whose
/// `member` gave the value `text` that stands in the address. `listed` is the whole collection
/// `item` was read from. `structural` says the list was named by the address itself (the
/// collection path, or the nearest item above) and not by its name.
pub fn corroborate(answer: Option<&Value>, item: &RawItem, listed: &[RawItem], member: &str, text: &str, structural: bool) -> Corroboration {
    if member == KEY {
        return Corroboration::Uncorroborated("the key of a keyed map is not repeated by the item's answer".to_string());
    }
    if listed.iter().filter(|other| other.members.get(member).and_then(|value| admit(value).ok()).as_deref() == Some(text)).count() != 1 {
        return Corroboration::Uncorroborated(format!("`{member}` does not single out one item of its list"));
    }
    let Some(answer) = answer else {
        return Corroboration::Uncorroborated("the answer is not JSON and cannot repeat the identifier".to_string());
    };
    // The item itself, or the item one member down, as in `{"data": {…}}`.
    let mut objects: Vec<&serde_json::Map<String, Value>> = Vec::new();
    if let Value::Object(top) = answer {
        objects.push(top);
        objects.extend(top.values().filter_map(Value::as_object));
    }
    for object in objects {
        let Some(found) = object.get(member) else { continue };
        if admit(found).ok().as_deref() != Some(text) {
            return Corroboration::Contradicted(format!("the answer carries `{member}` with another value"));
        }
        let shared: Vec<(&String, &Value)> = item
            .members
            .iter()
            .filter(|(name, _)| name.as_str() != member && object.get(name.as_str()).is_some_and(|value| !value.is_object() && !value.is_array()))
            .collect();
        let agreeing: Vec<&(&String, &Value)> = shared.iter().filter(|(name, value)| object.get(name.as_str()) == Some(*value)).collect();
        if agreeing.iter().any(|(name, value)| singles_out(name, value, listed)) {
            return Corroboration::Carried;
        }
        if shared.is_empty() {
            return Corroboration::Uncorroborated(format!("the answer carries `{member}` and shares no other member with the listed item"));
        }
        // A list named by the address is the item's own list: a member that differs has
        // changed, or changes with every answer. A list named only by its name, whose item
        // differs from the answer in everything they share, holds other resources.
        if !structural && agreeing.is_empty() {
            return Corroboration::Contradicted(format!("the answer carries `{member}` and differs from the listed item in every other member they share"));
        }
        return Corroboration::Uncorroborated(format!(
            "the answer carries `{member}` and agrees with the listed item on no other member that tells the item from the rest of its list"
        ));
    }
    Corroboration::Uncorroborated(format!("the answer does not carry `{member}`"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn items(rows: &[Value]) -> Vec<RawItem> {
        rows.iter()
            .map(|row| RawItem {
                members: row.as_object().unwrap().iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
            })
            .collect()
    }

    fn read(list: &[Value], index: usize, member: &str, answer: Value, structural: bool) -> Corroboration {
        let listed = items(list);
        let text = admit(&listed[index].members[member]).unwrap();
        corroborate(Some(&answer), &listed[index], &listed, member, &text, structural)
    }

    #[test]
    fn carried_needs_the_value_at_the_member_and_agreement_on_a_member_that_singles_the_item_out() {
        let list = [json!({ "id": 1, "title": "one", "state": "open" }), json!({ "id": 2, "title": "two", "state": "open" })];
        assert_eq!(read(&list, 0, "id", json!({ "id": 1, "title": "one", "state": "open", "body": "x" }), false), Corroboration::Carried);
        // One member down, as in an envelope around the item.
        assert_eq!(read(&list, 0, "id", json!({ "ok": true, "data": { "id": 1, "title": "one" } }), false), Corroboration::Carried);
        // Agreement only on a member every listed item holds alike is not evidence.
        assert!(matches!(read(&list, 0, "id", json!({ "id": 1, "state": "open", "total": 10 }), false), Corroboration::Uncorroborated(_)));
        assert!(matches!(read(&list, 0, "id", json!({ "id": 1, "state": "open", "total": 10 }), true), Corroboration::Uncorroborated(_)));
    }

    #[test]
    fn nothing_else_shared_is_not_corroboration() {
        let list = [json!({ "id": 1, "archivedAt": "2020-01-01" }), json!({ "id": 2, "archivedAt": "2020-01-02" })];
        for structural in [false, true] {
            assert!(matches!(read(&list, 0, "id", json!({ "id": 1, "total": 10 }), structural), Corroboration::Uncorroborated(why) if why.contains("shares no other member")));
        }
    }

    #[test]
    fn one_listed_item_shows_no_member_that_tells_items_apart() {
        let list = [json!({ "id": 1, "state": "open" })];
        assert!(matches!(read(&list, 0, "id", json!({ "id": 1, "state": "open" }), false), Corroboration::Uncorroborated(_)));
    }

    #[test]
    fn a_flag_and_an_empty_text_are_not_evidence() {
        let list = [json!({ "id": 1, "done": true, "note": "" }), json!({ "id": 2, "done": false, "note": "later" })];
        assert!(matches!(read(&list, 0, "id", json!({ "id": 1, "done": true, "note": "" }), true), Corroboration::Uncorroborated(_)));
        assert_eq!(read(&list, 1, "id", json!({ "id": 2, "done": false, "note": "later" }), true), Corroboration::Carried);
    }

    #[test]
    fn the_member_with_another_value_contradicts_whatever_named_the_list() {
        let list = [json!({ "seq": 5, "ref": 9 }), json!({ "seq": 6, "ref": 8 })];
        for structural in [false, true] {
            assert!(matches!(read(&list, 0, "seq", json!({ "seq": 9, "ref": 5 }), structural), Corroboration::Contradicted(why) if why.contains("another value")));
        }
    }

    #[test]
    fn a_named_list_that_differs_in_everything_shared_is_refused_and_a_structural_one_is_not() {
        let list = [json!({ "id": 1, "state": "archived", "total": 999 }), json!({ "id": 2, "state": "archived", "total": 999 })];
        let answer = json!({ "id": 1, "state": "open", "total": 10 });
        assert!(matches!(read(&list, 0, "id", answer.clone(), false), Corroboration::Contradicted(why) if why.contains("every other member")));
        assert!(matches!(read(&list, 0, "id", answer, true), Corroboration::Uncorroborated(_)));
    }

    #[test]
    fn an_answer_that_cannot_speak_is_uncorroborated() {
        let listed = items(&[json!({ "id": 1, "name": "a" }), json!({ "id": 2, "name": "b" })]);
        assert!(matches!(corroborate(None, &listed[0], &listed, "id", "1", true), Corroboration::Uncorroborated(why) if why.contains("not JSON")));
        assert!(matches!(corroborate(Some(&json!({ "count": 2 })), &listed[0], &listed, "id", "1", true), Corroboration::Uncorroborated(why) if why.contains("does not carry")));
        let keyed = items(&[json!({ "$key": "alpha", "value": 1 }), json!({ "$key": "beta", "value": 2 })]);
        assert!(matches!(corroborate(Some(&json!({ "value": 1 })), &keyed[0], &keyed, KEY, "alpha", true), Corroboration::Uncorroborated(why) if why.contains("keyed map")));
        // A member that two listed items hold with the same value identifies neither.
        let twice = items(&[json!({ "id": 1, "name": "a" }), json!({ "id": 1, "name": "b" })]);
        assert!(matches!(corroborate(Some(&json!({ "id": 1, "name": "a" })), &twice[0], &twice, "id", "1", true), Corroboration::Uncorroborated(why) if why.contains("single out")));
    }
}
