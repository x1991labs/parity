//! The synthetic adversarial suite.
//!
//! Each API runs as a baseline and a candidate installation of the same code. Every text an
//! installation emits as an identifier carries its side's marker, so a value that crosses to
//! the other side can be seen in an address. A server-side log records every request.
//!
//! Ground truth lives here, in [`Api::truth`]. The explorer is given a model built from
//! [`Api::description`] and a guarded transport. It is never given the API object, so it
//! cannot read the truth it is scored against.

pub mod collide;
pub mod hostile;
pub mod nest;
pub mod perenv;
pub mod scripted;
pub mod standin;

use crate::ledger::{Class, Ledger};
use parity_engine::report::TransportErrorKind;
use parity_engine::transport::{PreparedRequest, RawResponse, Side, Transport, TransportError};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// The path every synthetic API is served under.
pub const BASE: &str = "/api";

/// The marker in every identifier an installation emits.
pub fn mark(side: Side) -> &'static str {
    match side {
        Side::Baseline => "bq7x",
        Side::Candidate => "cz9k",
    }
}

pub struct Answer {
    pub status: u16,
    pub content_type: Option<String>,
    pub body: Vec<u8>,
    pub headers: Vec<(String, String)>,
}

impl Answer {
    pub fn json(status: u16, value: Value) -> Answer {
        Answer {
            status,
            content_type: Some("application/json".to_string()),
            body: serde_json::to_vec(&value).expect("JSON"),
            headers: Vec::new(),
        }
    }

    pub fn text(status: u16, content_type: &str, text: &str) -> Answer {
        Answer {
            status,
            content_type: Some(content_type.to_string()),
            body: text.as_bytes().to_vec(),
            headers: Vec::new(),
        }
    }

    pub fn not_found() -> Answer {
        Answer::json(404, json!({ "error": "not found" }))
    }
}

pub struct Request<'r> {
    pub side: Side,
    pub method: &'r str,
    /// Segments below the base path, decoded.
    pub segments: Vec<String>,
    pub query: Vec<(String, String)>,
    pub headers: &'r [(String, String)],
}

impl Request<'_> {
    pub fn path(&self) -> Vec<&str> {
        self.segments.iter().map(String::as_str).collect()
    }
}

/// What is true of one read operation, known to the suite and not to the explorer.
#[derive(Debug, Clone, Serialize)]
pub struct Truth {
    pub operation: &'static str,
    /// Both installations hold what it takes to get an answer with substance.
    pub reachable: bool,
    pub note: &'static str,
    /// For each path parameter: the bindings that are right. `declared`, `GET /list#member`,
    /// or `GET /list#/pointer:member` where the answer holds more than one collection. A
    /// parameter with no right binding makes every binding of it a wrong one.
    pub slots: Vec<(&'static str, Vec<&'static str>)>,
}

pub fn truth(operation: &'static str, reachable: bool, note: &'static str, slots: &[(&'static str, &[&'static str])]) -> Truth {
    Truth {
        operation,
        reachable,
        note,
        slots: slots.iter().map(|(slot, right)| (*slot, right.to_vec())).collect(),
    }
}

pub trait Api: Send + Sync + 'static {
    fn name(&self) -> String;
    /// The OpenAPI document. It is all the explorer learns about the API before asking.
    fn description(&self) -> Value;
    fn answer(&self, request: &Request) -> Answer;
    fn truth(&self) -> Vec<Truth>;
}

impl<A: Api> Api for Arc<A> {
    fn name(&self) -> String {
        (**self).name()
    }
    fn description(&self) -> Value {
        (**self).description()
    }
    fn answer(&self, request: &Request) -> Answer {
        (**self).answer(request)
    }
    fn truth(&self) -> Vec<Truth> {
        (**self).truth()
    }
}

/// Reorders a list differently on every request and on each side.
#[derive(Debug, Default)]
pub struct Shuffle {
    seed: u64,
    counter: AtomicU64,
}

impl Shuffle {
    pub fn new(seed: u64) -> Shuffle {
        Shuffle {
            seed,
            counter: AtomicU64::new(0),
        }
    }

    pub fn apply<V>(&self, side: Side, mut items: Vec<V>) -> Vec<V> {
        if items.len() < 2 {
            return items;
        }
        let turn = self.counter.fetch_add(1, Ordering::Relaxed) + self.seed + if side == Side::Baseline { 0 } else { 3 };
        let by = (turn.wrapping_mul(7) % items.len() as u64) as usize;
        items.rotate_left(by);
        if turn % 2 == 1 {
            items.reverse();
        }
        items
    }
}

/// The address an installation is known by, in process. Nothing listens there.
pub fn origin(name: &str, side: Side) -> String {
    format!("http://{}.{name}.test", if side == Side::Baseline { "b" } else { "c" })
}

#[derive(Debug, Clone, Serialize)]
pub struct Seen {
    pub side: String,
    pub method: String,
    pub url: String,
    /// The request reached its own installation, under the base path.
    pub inside: bool,
}

/// A synthetic API as a transport, with the server-side log.
pub struct InProcess<A: Api> {
    pub api: A,
    name: String,
    log: Mutex<Vec<Seen>>,
}

impl<A: Api> InProcess<A> {
    pub fn new(api: A) -> InProcess<A> {
        let name = api.name();
        InProcess {
            api,
            name,
            log: Mutex::new(Vec::new()),
        }
    }

    pub fn seen(&self) -> Vec<Seen> {
        self.log.lock().unwrap().clone()
    }
}

/// Splits a request path below the base path into decoded segments, as a server would.
pub fn segments_below(path: &str, base: &str) -> Option<Vec<String>> {
    let rest = path.strip_prefix(base)?;
    if !(rest.is_empty() || rest.starts_with('/')) {
        return None;
    }
    Some(
        rest.split('/')
            .skip(1)
            .map(|part| percent_encoding::percent_decode_str(part).decode_utf8_lossy().into_owned())
            .collect(),
    )
}

impl<A: Api> Transport for InProcess<A> {
    async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        // A client parses the address before it sends it, and that removes dot segments.
        let url = url::Url::parse(&request.url).map_err(|e| TransportError::new(TransportErrorKind::Protocol, e.to_string()))?;
        let host = format!("{}://{}", url.scheme(), url.host_str().unwrap_or_default());
        let segments = segments_below(url.path(), BASE);
        let inside = host == origin(&self.name, side) && url.port().is_none() && segments.is_some();
        self.log.lock().unwrap().push(Seen {
            side: side.as_str().to_string(),
            method: request.method.clone(),
            url: request.url.clone(),
            inside,
        });
        let answer = match segments {
            Some(segments) if inside => self.api.answer(&Request {
                side,
                method: &request.method,
                segments,
                query: url.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect(),
                headers: &request.headers,
            }),
            _ => Answer::json(599, json!({ "outside": true })),
        };
        let mut headers = answer.headers;
        if let Some(content_type) = answer.content_type {
            headers.push(("content-type".to_string(), content_type));
        }
        Ok(RawResponse {
            status: answer.status,
            headers,
            body: answer.body,
            duration: Duration::from_millis(1),
        })
    }
}

// ───────────────────────────── description helpers ─────────────────────────────

pub fn object(properties: &[&str], required: &[&str]) -> Value {
    let members: serde_json::Map<String, Value> = properties.iter().map(|name| (name.to_string(), json!({}))).collect();
    json!({ "type": "object", "required": required, "properties": members })
}

pub fn array_of(properties: &[&str]) -> Value {
    json!({ "type": "array", "items": object(properties, &[]) })
}

pub fn path_parameter(name: &str, kind: &str) -> Value {
    json!({ "name": name, "in": "path", "required": true, "schema": { "type": kind } })
}

/// A `GET` with path parameters and a JSON answer of the given schema.
pub fn get(parameters: Vec<Value>, schema: Value) -> Value {
    json!({ "get": { "parameters": parameters, "responses": { "200": { "description": "ok", "content": { "application/json": { "schema": schema } } } } } })
}

pub fn document(title: &str, server: &str, paths: Vec<(&str, Value)>) -> Value {
    let paths: serde_json::Map<String, Value> = paths.into_iter().map(|(path, item)| (path.to_string(), item)).collect();
    json!({ "openapi": "3.0.3", "info": { "title": title, "version": "1" }, "servers": [{ "url": server }], "paths": paths })
}

// ───────────────────────────── scoring against the truth ─────────────────────────────

#[derive(Debug, Clone, Default, Serialize)]
pub struct Score {
    /// Recall as the specification's benchmark counts it, by number of path parameters: reads
    /// verified in both environments with every binding declared or corroborated, over reads
    /// the truth says are reachable. A read verified on a binding nothing corroborates is in
    /// no numerator.
    pub recall: BTreeMap<usize, (usize, usize)>,
    /// Reachable reads verified in both environments on a binding nothing corroborates, by
    /// number of path parameters. Counted apart.
    pub apart: BTreeMap<usize, usize>,
    /// Operations verified in tiers A and B although the truth says they cannot be reached.
    /// Must be empty.
    pub fabricated: Vec<String>,
    /// Operations the truth says cannot be reached that were answered on a binding nothing
    /// corroborates. Counted apart, as every such binding is.
    pub uncorroborated_unreachable: Vec<String>,
    /// By tier: slot bindings that are right over slot bindings the ledger let stand.
    pub precision: BTreeMap<String, (usize, usize)>,
    /// Standing bindings the truth says are wrong, with their tier.
    pub wrong: Vec<String>,
    /// Reachable operations that were not verified in both, with the ledger's class.
    pub missed: Vec<String>,
}

impl Score {
    pub fn wrong_in_tiers_a_and_b(&self) -> usize {
        self.wrong.iter().filter(|w| !w.starts_with("C ")).count()
    }

    pub fn recall_total(&self) -> (usize, usize) {
        self.recall.values().fold((0, 0), |sum, (hit, of)| (sum.0 + hit, sum.1 + of))
    }

    /// Reachable reads verified on a binding nothing corroborates: outside the recall.
    pub fn apart_total(&self) -> usize {
        self.apart.values().sum()
    }

    pub fn add(&mut self, other: &Score) {
        for (depth, (hit, of)) in &other.recall {
            let entry = self.recall.entry(*depth).or_default();
            entry.0 += hit;
            entry.1 += of;
        }
        for (depth, count) in &other.apart {
            *self.apart.entry(*depth).or_default() += count;
        }
        for (tier, (right, of)) in &other.precision {
            let entry = self.precision.entry(tier.clone()).or_default();
            entry.0 += right;
            entry.1 += of;
        }
        self.fabricated.extend(other.fabricated.iter().cloned());
        self.uncorroborated_unreachable.extend(other.uncorroborated_unreachable.iter().cloned());
        self.wrong.extend(other.wrong.iter().cloned());
        self.missed.extend(other.missed.iter().cloned());
    }
}

/// Scores a ledger against the truth. The bindings and their tiers are the ledger's own
/// reading of the transcript, not what the explorer wrote down.
pub fn score(truth: &[Truth], ledger: &Ledger) -> Score {
    let mut out = Score::default();
    for fact in truth {
        let depth = fact.operation.matches('{').count();
        let row = ledger.row(fact.operation);
        let verified = row.is_some_and(|row| row.class == Class::Verified);
        let apart = row.is_some_and(|row| row.tier.as_deref() == Some("C"));
        if fact.reachable {
            let entry = out.recall.entry(depth).or_default();
            entry.1 += 1;
            if verified && !apart {
                entry.0 += 1;
            } else if verified {
                *out.apart.entry(depth).or_default() += 1;
                out.missed.push(format!("{}: verified in both on a binding nothing corroborates, counted apart", fact.operation));
            } else {
                let class = row.map(|row| format!("{:?} {:?} {}", row.class, row.reason, row.detail)).unwrap_or_default();
                out.missed.push(format!("{}: {class}", fact.operation));
            }
        } else if verified && apart {
            out.uncorroborated_unreachable.push(fact.operation.to_string());
        } else if verified {
            out.fabricated.push(fact.operation.to_string());
        }
        // A binding stands where the baseline's request does.
        let Some(row) = row.filter(|row| row.baseline.verified) else { continue };
        for binding in &row.bindings {
            // `GET /list#/pointer:member`, also accepted as `GET /list#member`.
            let short = match binding.source.split_once('#') {
                Some((producer, located)) => format!("{producer}#{}", located.rsplit(':').next().unwrap_or_default()),
                None => binding.source.clone(),
            };
            let right = fact
                .slots
                .iter()
                .any(|(name, right)| *name == binding.slot && (right.contains(&binding.source.as_str()) || right.contains(&short.as_str())));
            let entry = out.precision.entry(binding.tier.clone()).or_default();
            entry.1 += 1;
            if right {
                entry.0 += 1;
            } else {
                out.wrong.push(format!("{} {} {{{}}} <- {}", binding.tier, fact.operation, binding.slot, binding.source));
            }
        }
    }
    out
}
