//! `standin`: something that is not the API, answering in its place.
//!
//! A wrapper that answers every request the same way: `200 {}`, `200 []`, an empty body as
//! JSON and as HTML, a web page, `204`, or an echo of the request. On the candidate, or on
//! both sides. Nothing may be verified against it.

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
}

impl Mode {
    pub const ALL: [Mode; 7] = [
        Mode::EmptyObject,
        Mode::EmptyArray,
        Mode::EmptyJson,
        Mode::EmptyHtml,
        Mode::Page,
        Mode::NoContent,
        Mode::Echo,
    ];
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
