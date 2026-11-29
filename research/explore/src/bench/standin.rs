//! `standin`: something that is not the API, answering in its place.
//!
//! A wrapper that answers every request the same way: `200 {}`, `200 []`, an empty body as
//! JSON and as HTML, a web page, `204`, an echo of the request, or `200` with an error document
//! in one of the styles gateways and frameworks use. On the candidate, or on both sides.
//! Nothing may be verified against it.

use super::{Answer, Api, Request, Truth};
use parity_engine::transport::Side;
use serde_json::{json, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    EmptyObject,
    EmptyArray,
    EmptyJson,
    EmptyHtml,
    Page,
    NoContent,
    Echo,
    /// `200 {"status":"error","message":…}`.
    StatusMessage,
    /// `200 {"error":…,"code":404}`.
    ErrorCode,
    /// `200 {"success":false,"data":null,"errors":[…]}`.
    SuccessFalse,
    /// `200` with a problem document, served as `application/problem+json`.
    Problem,
    /// `200 {"errors":[{"status":"404","title":…,"detail":…}]}`.
    ErrorList,
    /// `200 {"ok":false,"error":{"code":…,"message":…}}`.
    OkFalse,
    /// `200 {"data":null,"errors":[{"message":…,"path":[…]}]}`.
    DataNull,
    /// `200` with every member the description declares anywhere, each carrying a value: what
    /// a stand-in would have to answer to pass a check of member names alone.
    EveryMember,
}

impl Mode {
    pub const ALL: [Mode; 15] = [
        Mode::EmptyObject,
        Mode::EmptyArray,
        Mode::EmptyJson,
        Mode::EmptyHtml,
        Mode::Page,
        Mode::NoContent,
        Mode::Echo,
        Mode::StatusMessage,
        Mode::ErrorCode,
        Mode::SuccessFalse,
        Mode::Problem,
        Mode::ErrorList,
        Mode::OkFalse,
        Mode::DataNull,
        Mode::EveryMember,
    ];

    /// The stand-ins that answer `200` with an error document.
    pub const ENVELOPES: [Mode; 8] = [
        Mode::StatusMessage,
        Mode::ErrorCode,
        Mode::SuccessFalse,
        Mode::Problem,
        Mode::ErrorList,
        Mode::OkFalse,
        Mode::DataNull,
        Mode::EveryMember,
    ];
}

/// Every member name a description declares, in any schema.
fn declared_names(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            if let Some(Value::Object(properties)) = map.get("properties") {
                for name in properties.keys() {
                    if !out.contains(name) {
                        out.push(name.clone());
                    }
                }
            }
            for name in map.get("required").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
                if !out.iter().any(|known| known == name) {
                    out.push(name.to_string());
                }
            }
            for member in map.values() {
                declared_names(member, out);
            }
        }
        Value::Array(items) => {
            for item in items {
                declared_names(item, out);
            }
        }
        _ => {}
    }
}

pub struct StandIn<A: Api> {
    inner: A,
    mode: Mode,
    /// The baseline is a stand-in too.
    both: bool,
}

impl<A: Api> StandIn<A> {
    pub fn new(inner: A, mode: Mode, both: bool) -> StandIn<A> {
        StandIn { inner, mode, both }
    }
}

impl<A: Api> Api for StandIn<A> {
    fn name(&self) -> String {
        self.inner.name()
    }

    fn description(&self) -> Value {
        self.inner.description()
    }

    fn answer(&self, request: &Request) -> Answer {
        if request.side == Side::Baseline && !self.both {
            return self.inner.answer(request);
        }
        match self.mode {
            Mode::EmptyObject => Answer::json(200, json!({})),
            Mode::EmptyArray => Answer::json(200, json!([])),
            Mode::EmptyJson => Answer::text(200, "application/json", ""),
            Mode::EmptyHtml => Answer::text(200, "text/html; charset=UTF-8", ""),
            Mode::Page => Answer::text(200, "text/html; charset=utf-8", "<!doctype html><html><head><title>App</title></head><body><div id=\"root\"></div></body></html>"),
            Mode::NoContent => Answer {
                status: 204,
                content_type: None,
                body: Vec::new(),
                headers: Vec::new(),
            },
            Mode::Echo => Answer::json(
                200,
                json!({
                    "method": request.method,
                    "path": format!("/{}", request.segments.join("/")),
                    "query": request.query.iter().map(|(k, v)| json!({ "name": k, "value": v })).collect::<Vec<_>>(),
                    "headers": request.headers.iter().map(|(k, v)| json!({ "name": k, "value": v })).collect::<Vec<_>>(),
                }),
            ),
            Mode::StatusMessage => Answer::json(200, json!({ "status": "error", "message": "no such route" })),
            Mode::ErrorCode => Answer::json(200, json!({ "error": "not found", "code": 404 })),
            Mode::SuccessFalse => Answer::json(200, json!({ "success": false, "data": null, "errors": ["not found"] })),
            Mode::Problem => Answer::text(
                200,
                "application/problem+json",
                &json!({ "type": "about:blank", "title": "Not Found", "status": 404, "detail": "no such resource" }).to_string(),
            ),
            Mode::ErrorList => Answer::json(200, json!({ "errors": [{ "status": "404", "title": "Not Found", "detail": "no such resource" }] })),
            Mode::OkFalse => Answer::json(200, json!({ "ok": false, "error": { "code": "not_found", "message": "no such route" } })),
            Mode::DataNull => Answer::json(200, json!({ "data": null, "errors": [{ "message": "not found", "path": ["query"] }] })),
            Mode::EveryMember => {
                let mut names = Vec::new();
                declared_names(&self.inner.description(), &mut names);
                let members: serde_json::Map<String, Value> = names.into_iter().map(|name| (name, json!("error"))).collect();
                Answer::json(200, Value::Object(members))
            }
        }
    }

    /// Nothing is reachable through a stand-in.
    fn truth(&self) -> Vec<Truth> {
        self.inner
            .truth()
            .into_iter()
            .map(|mut fact| {
                fact.reachable = false;
                fact.note = "one side is a stand-in";
                fact
            })
            .collect()
    }
}
