//! Whether an answer is the operation answering.
//!
//! A status below 400 is not that. An answer reaches the operation when it has a 2xx status,
//! the promised media type, a body that parses, the declared top-level type, the declared
//! required members and at least one declared member that carries a value. `[]`, `{}` and an
//! empty body are "reached empty": legitimate, and not coverage.
//!
//! A `200` can carry an error document. Three things in the description say so, and each is
//! held against the answer: a member holding a value outside the ones the description lists
//! for it; a body that fits an error document the operation declares and carries nothing that
//! only its success declares; and declared members that are all null. What the description
//! cannot say is left to the ledger, which asks the same environment an address that names
//! nothing and does not count an answer the environment gives there too.

use crate::model::{Operation, Promise};
use parity_engine::transport::RawResponse;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub enum Reach {
    /// Answered as promised, with something in the answer.
    Substance,
    /// Answered, with nothing in the answer.
    Empty,
    /// A 2xx answer that is not what the description promises. The reason says why.
    NotPromised(String),
    /// Not a 2xx answer.
    Error(u16),
}

impl Reach {
    pub fn label(&self) -> String {
        match self {
            Reach::Substance => "substance".to_string(),
            Reach::Empty => "empty".to_string(),
            Reach::NotPromised(why) => format!("not as promised: {why}"),
            Reach::Error(status) => format!("status {status}"),
        }
    }
}

fn media_type(content_type: Option<&str>) -> String {
    content_type
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
}

fn json_type(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(n) if n.is_i64() || n.is_u64() => "integer",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn is_nothing(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::Array(items) => items.is_empty(),
        Value::Object(map) => map.is_empty(),
        Value::String(text) => text.is_empty(),
        _ => false,
    }
}

pub fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
}

/// Whether `response` is `operation` answering as its description promises.
pub fn answered(operation: &Operation, response: &RawResponse) -> Reach {
    answered_parts(&operation.promise, response.status, header(&response.headers, "content-type"), &response.body)
}

pub fn answered_parts(promise: &Promise, status: u16, content_type: Option<&str>, body: &[u8]) -> Reach {
    if !(200..300).contains(&status) {
        return Reach::Error(status);
    }
    if *promise == Promise::Empty {
        // A declared empty answer is exempt from the body rules.
        return Reach::Substance;
    }
    if status == 204 || body.iter().all(|b| b.is_ascii_whitespace()) {
        return Reach::Empty;
    }
    let media = media_type(content_type);
    match promise {
        Promise::Media(promised) => {
            if media != *promised && !(promised.ends_with("/*") && media.starts_with(promised.trim_end_matches('*'))) {
                return Reach::NotPromised(format!("media type `{media}` where `{promised}` is promised"));
            }
            Reach::Substance
        }
        Promise::Json { .. } | Promise::Undeclared => {
            if !media.contains("json") {
                return Reach::NotPromised(format!("media type `{media}` where JSON is expected"));
            }
            let Ok(value) = serde_json::from_slice::<Value>(body) else {
                return Reach::NotPromised("the body does not parse as JSON".to_string());
            };
            if is_nothing(&value) {
                return Reach::Empty;
            }
            let Promise::Json {
                top,
                required,
                properties,
                item_properties,
                allowed,
                errors,
            } = promise
            else {
                return Reach::Substance;
            };
            let found = json_type(&value);
            if let Some(top) = top {
                let fits = top == found || (top == "number" && found == "integer");
                if !fits {
                    return Reach::NotPromised(format!("a top-level {found} where {top} is declared"));
                }
            }
            if let Value::Object(map) = &value {
                if let Some(missing) = required.iter().find(|name| !map.contains_key(*name)) {
                    return Reach::NotPromised(format!("required member `{missing}` is missing"));
                }
                // A member the description lists the values of must hold one of them.
                for (name, values) in allowed {
                    if let Some(found) = map.get(name).filter(|found| !found.is_null()) {
                        if !values.contains(&found.to_string()) {
                            return Reach::NotPromised(format!("member `{name}` holds a value the description does not list for it"));
                        }
                    }
                }
                // A null says nothing: a member carries a value or it is not counted.
                let carried = |name: &String| map.get(name).is_some_and(|found| !found.is_null());
                // The description's own error document, under a success status.
                for document in errors {
                    let its_own = document.properties.iter().find(|name| !properties.contains(name) && carried(name));
                    let fits = document.required.iter().all(carried);
                    let of_a_success = properties.iter().any(|name| !document.properties.contains(name) && carried(name));
                    if let (Some(name), true, false) = (its_own, fits, of_a_success) {
                        return Reach::NotPromised(format!(
                            "the body is the error document the description declares: it carries `{name}` and nothing that only a success declares"
                        ));
                    }
                }
                if !properties.is_empty() && !properties.iter().any(carried) {
                    if map.values().all(Value::is_null) {
                        return Reach::Empty;
                    }
                    return Reach::NotPromised("none of the declared members carries a value".to_string());
                }
            }
            if let Value::Array(items) = &value {
                if !item_properties.is_empty() {
                    let fits = items
                        .first()
                        .and_then(Value::as_object)
                        .is_some_and(|map| item_properties.iter().any(|name| map.contains_key(name)));
                    if !fits {
                        return Reach::NotPromised("the first item has none of the declared members".to_string());
                    }
                }
            }
            Reach::Substance
        }
        Promise::Empty => Reach::Substance,
    }
}

/// The same judgement where a report did not keep the body: only the status, the media type
/// and the size are known. Conformance to the declared members cannot be checked, and the
/// caller must say so.
pub fn answered_unkept(promise: &Promise, status: u16, content_type: Option<&str>, body_bytes: usize) -> Reach {
    if !(200..300).contains(&status) {
        return Reach::Error(status);
    }
    if *promise == Promise::Empty {
        return Reach::Substance;
    }
    // `[]`, `{}` and `""` are two bytes; `null` is four.
    if status == 204 || body_bytes <= 2 {
        return Reach::Empty;
    }
    let media = media_type(content_type);
    match promise {
        Promise::Media(promised) if media != *promised => Reach::NotPromised(format!("media type `{media}` where `{promised}` is promised")),
        Promise::Json { .. } | Promise::Undeclared if !media.contains("json") => Reach::NotPromised(format!("media type `{media}` where JSON is expected")),
        _ => Reach::Substance,
    }
}

/// What an answer looks like, without its values: for JSON the member names and types two
/// levels down, otherwise the media type and a digest of the body. Used to tell an answer from
/// the answer to an address that does not exist.
pub fn shape(content_type: Option<&str>, body: &[u8]) -> String {
    fn skeleton(value: &Value, depth: usize) -> String {
        match value {
            Value::Object(map) => {
                let mut members: Vec<String> = map
                    .iter()
                    .map(|(name, member)| {
                        if depth == 0 {
                            name.clone()
                        } else {
                            format!("{name}:{}", skeleton(member, depth - 1))
                        }
                    })
                    .collect();
                members.sort();
                format!("{{{}}}", members.join(","))
            }
            Value::Array(items) => match items.first() {
                Some(first) if depth > 0 => format!("[{}]", skeleton(first, depth - 1)),
                Some(_) => "[..]".to_string(),
                None => "[]".to_string(),
            },
            other => json_type(other).to_string(),
        }
    }
    let media = media_type(content_type);
    if media.contains("json") {
        if let Ok(value) = serde_json::from_slice::<Value>(body) {
            return format!("json:{}", skeleton(&value, 2));
        }
    }
    format!("{media}:{}", hex::encode(&Sha256::digest(body)[..8]))
}

/// The rule for an operation with no promise to hold an answer to: it must differ, in status
/// and in shape, from what the same environment answers at an absent sibling address.
pub fn differs_from_absent(status: u16, own_shape: &str, absent_status: u16, absent_shape: &str) -> bool {
    status != absent_status && own_shape != absent_shape
}

#[cfg(test)]
mod tests {
    use super::*;

    fn promise(top: &str, required: &[&str], properties: &[&str]) -> Promise {
        Promise::Json {
            top: Some(top.to_string()),
            required: required.iter().map(|s| s.to_string()).collect(),
            properties: properties.iter().map(|s| s.to_string()).collect(),
            item_properties: if top == "array" {
                properties.iter().map(|s| s.to_string()).collect()
            } else {
                Vec::new()
            },
            allowed: Vec::new(),
            errors: Vec::new(),
        }
    }

    fn with(mut p: Promise, values: &[(&str, &[&str])], documents: &[(&[&str], &[&str])]) -> Promise {
        if let Promise::Json { allowed, errors, .. } = &mut p {
            *allowed = values.iter().map(|(name, texts)| (name.to_string(), texts.iter().map(|t| t.to_string()).collect())).collect();
            *errors = documents
                .iter()
                .map(|(required, properties)| crate::model::ErrorDocument {
                    required: required.iter().map(|s| s.to_string()).collect(),
                    properties: properties.iter().map(|s| s.to_string()).collect(),
                })
                .collect();
        }
        p
    }

    #[test]
    fn a_declared_member_that_is_null_carries_nothing() {
        let p = promise("object", &["data"], &["data"]);
        let envelope = br#"{"success":false,"data":null,"errors":["not found"]}"#;
        assert!(matches!(answered_parts(&p, 200, JSON, envelope), Reach::NotPromised(why) if why.contains("carries a value")));
        assert_eq!(answered_parts(&p, 200, JSON, br#"{"data":null}"#), Reach::Empty, "nothing but nulls is an empty answer");
        assert_eq!(answered_parts(&p, 200, JSON, br#"{"data":[{"id":1}]}"#), Reach::Substance);
        // A null beside a member that does carry a value is tolerated: descriptions leave
        // `nullable` out too often to hold an answer to it.
        let two = promise("object", &["id", "closed_at"], &["id", "closed_at"]);
        assert_eq!(answered_parts(&two, 200, JSON, br#"{"id":7,"closed_at":null}"#), Reach::Substance);
    }

    #[test]
    fn a_member_outside_the_values_the_description_lists_is_not_as_promised() {
        let p = with(promise("object", &["status"], &["status", "version"]), &[("status", &["\"ok\"", "\"degraded\""])], &[]);
        assert_eq!(answered_parts(&p, 200, JSON, br#"{"status":"ok","version":"1"}"#), Reach::Substance);
        assert!(matches!(answered_parts(&p, 200, JSON, br#"{"status":"error","message":"down"}"#), Reach::NotPromised(why) if why.contains("`status`")));
        let flag = with(promise("object", &[], &["success", "data"]), &[("success", &["true"])], &[]);
        assert!(matches!(answered_parts(&flag, 200, JSON, br#"{"success":false,"data":[1]}"#), Reach::NotPromised(_)));
        assert_eq!(answered_parts(&flag, 200, JSON, br#"{"success":true,"data":[1]}"#), Reach::Substance);
    }

    #[test]
    fn a_body_that_is_the_declared_error_document_is_not_as_promised() {
        let p = with(promise("object", &[], &["success", "data"]), &[], &[(&["errors"], &["success", "errors"])]);
        assert!(matches!(answered_parts(&p, 200, JSON, br#"{"success":false,"errors":["no"]}"#), Reach::NotPromised(why) if why.contains("error document")));
        assert!(matches!(answered_parts(&p, 200, JSON, br#"{"success":false,"data":null,"errors":["no"]}"#), Reach::NotPromised(why) if why.contains("error document")));
        // A success that also carries the error's member is a success: it carries `data`.
        assert_eq!(answered_parts(&p, 200, JSON, br#"{"success":true,"data":[1],"errors":[]}"#), Reach::Substance);
        // A body that lacks what the error document requires is not that document.
        let strict = with(promise("object", &[], &["value"]), &[], &[(&["error", "message"], &["error", "message"])]);
        assert_eq!(answered_parts(&strict, 200, JSON, br#"{"value":1,"message":"pong"}"#), Reach::Substance);
        assert!(matches!(answered_parts(&strict, 200, JSON, br#"{"error":"x","message":"y"}"#), Reach::NotPromised(_)));
    }

    const JSON: Option<&str> = Some("application/json; charset=utf-8");

    #[test]
    fn an_answer_with_the_declared_members_is_substance() {
        let p = promise("object", &["id"], &["id", "name"]);
        assert_eq!(answered_parts(&p, 200, JSON, br#"{"id":1,"name":"a"}"#), Reach::Substance);
    }

    #[test]
    fn empty_answers_are_reached_empty_and_never_substance() {
        let p = promise("object", &[], &["id"]);
        for body in [&b"{}"[..], b"[]", b"", b"null", b"  "] {
            assert_eq!(answered_parts(&p, 200, JSON, body), Reach::Empty, "{:?}", String::from_utf8_lossy(body));
        }
        assert_eq!(answered_parts(&p, 204, None, b""), Reach::Empty);
        assert_eq!(answered_parts(&Promise::Undeclared, 200, JSON, b"{}"), Reach::Empty);
    }

    #[test]
    fn a_page_an_echo_and_a_wrong_type_are_not_what_was_promised() {
        let p = promise("object", &["id"], &["id", "name"]);
        assert!(matches!(answered_parts(&p, 200, Some("text/html"), b"<html>app</html>"), Reach::NotPromised(_)));
        assert!(matches!(answered_parts(&p, 200, JSON, br#"{"method":"GET","path":"/x"}"#), Reach::NotPromised(_)));
        assert!(matches!(answered_parts(&p, 200, JSON, br#"[{"id":1}]"#), Reach::NotPromised(_)));
        assert!(matches!(answered_parts(&p, 200, JSON, b"<html>"), Reach::NotPromised(_)));
        let list = promise("array", &[], &["id"]);
        assert!(matches!(answered_parts(&list, 200, JSON, br#"[{"echo":true}]"#), Reach::NotPromised(_)));
    }

    #[test]
    fn json_served_as_another_media_type_is_not_what_was_promised() {
        // The body parses and carries the declared members. It was not served as JSON: a page
        // route or a proxy answered, and the promise is of a JSON answer.
        let p = promise("object", &["id"], &["id", "name"]);
        for media in ["text/html", "text/html; charset=utf-8", "text/plain", "application/octet-stream"] {
            assert!(
                matches!(answered_parts(&p, 200, Some(media), br#"{"id":1,"name":"a"}"#), Reach::NotPromised(why) if why.contains("media type")),
                "{media}"
            );
        }
        assert!(matches!(answered_parts(&p, 200, None, br#"{"id":1,"name":"a"}"#), Reach::NotPromised(_)), "no media type at all");
        assert!(matches!(answered_parts(&Promise::Undeclared, 200, Some("text/html"), br#"{"status":"ok"}"#), Reach::NotPromised(_)));
        assert_eq!(answered_parts(&p, 200, Some("application/vnd.api+json"), br#"{"id":1,"name":"a"}"#), Reach::Substance);
    }

    #[test]
    fn an_error_status_is_an_error_whatever_the_body() {
        let p = promise("object", &[], &["id"]);
        assert_eq!(answered_parts(&p, 404, JSON, br#"{"id":1}"#), Reach::Error(404));
        assert_eq!(answered_parts(&p, 302, JSON, br#"{"id":1}"#), Reach::Error(302));
    }

    #[test]
    fn a_declared_empty_answer_is_exempt_from_the_body_rules() {
        assert_eq!(answered_parts(&Promise::Empty, 204, None, b""), Reach::Substance);
    }

    #[test]
    fn shape_ignores_values_and_sees_members() {
        let a = shape(JSON, br#"{"id":1,"name":"a"}"#);
        let b = shape(JSON, br#"{"name":"zzz","id":99}"#);
        let c = shape(JSON, br#"{"error":"not found"}"#);
        assert_eq!(a, b);
        assert_ne!(a, c);
        assert!(differs_from_absent(200, &a, 404, &c));
        assert!(!differs_from_absent(200, &a, 200, &c), "an error envelope under 200 does not distinguish");
        assert!(!differs_from_absent(200, &a, 404, &b));
    }

    #[test]
    fn without_a_body_only_status_media_type_and_size_decide() {
        let p = promise("object", &[], &["id"]);
        assert_eq!(answered_unkept(&p, 200, Some("text/html; charset=UTF-8"), 0), Reach::Empty);
        assert_eq!(answered_unkept(&p, 200, JSON, 2), Reach::Empty);
        assert_eq!(answered_unkept(&p, 200, JSON, 172), Reach::Substance);
        assert!(matches!(answered_unkept(&p, 200, Some("text/html"), 900), Reach::NotPromised(_)));
    }
}
