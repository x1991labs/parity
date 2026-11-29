//! The read-only probe.
//!
//! Two parts. [`Guard`] is the one place a request leaves from: it builds `GET` requests and
//! nothing else, keeps every request inside the environment's origin and base path, counts a
//! budget per environment in requests, and keeps the transcript. [`explore_reads`] walks the
//! address tree in waves by depth: the baseline's answers alone decide where each input comes
//! from, and the candidate is asked once with the recipe the baseline accepted, filled with the
//! candidate's own values.
//!
//! A probe answer is never a compared answer, and nothing here produces a verdict.

use crate::candidates::{candidates, members, Candidate, Nomination, Rungs, Tier, ENUM_TRIES, MEMBERS};
use crate::corroborate::{corroborate, Corroboration};
use crate::model::{ApiModel, Operation, Promise, Segment};
use crate::pool::{admit, admit_segment, Pool, RawItem, Val};
use crate::reach::{answered_parts, header, Reach};
use parity_engine::transport::{PreparedRequest, Side, Transport};
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::marker::PhantomData;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

const SEGMENT: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'.').remove(b'_').remove(b'~');

/// The value a control request puts where an identifier would stand.
pub const ABSENT_TEXT: &str = "parity-absent-0";
pub const ABSENT_NUMBER: &str = "2147483000";
/// At most this many requests of an operation's own are tried on the baseline.
pub const ATTEMPTS: usize = 6;
/// At most this many values of one member are tried, in stable order, for the last path
/// parameter: one item that is stale or not this caller's does not hide the operation.
pub const VALUES: usize = 3;

/// The address that should name nothing beside `sent`, an address of `operation` given as its
/// segments below the base path: the last path parameter replaced by a value no environment
/// holds or, where the address has no parameter, its last segment replaced.
pub fn absent_sibling(operation: &Operation, sent: &[String]) -> Vec<String> {
    let mut out = sent.to_vec();
    let Some(offset) = out.len().checked_sub(operation.segments.len()) else { return out };
    let last = operation.slots.len().checked_sub(1).and_then(|last| operation.slot_position(last).map(|position| (last, position)));
    match last {
        Some((last, position)) => {
            let absent = if matches!(operation.slots[last].json_type.as_str(), "integer" | "number") {
                ABSENT_NUMBER
            } else {
                ABSENT_TEXT
            };
            if let Segment::Slot { prefix, suffix, .. } = &operation.segments[position] {
                out[offset + position] = format!("{prefix}{absent}{suffix}");
            }
        }
        None => {
            out.pop();
            out.push(ABSENT_TEXT.to_string());
        }
    }
    out
}

/// One environment as the probe may address it.
#[derive(Debug, Clone)]
pub struct Env {
    /// `scheme://host[:port]`, nothing after it.
    pub origin: String,
    /// The path every request stays under. Empty, or starting with `/` and not ending in one.
    pub base: String,
    pub headers: Vec<(String, String)>,
    pub query: Vec<(String, String)>,
}

fn origin_of(url: &url::Url) -> String {
    match url.port() {
        Some(port) => format!("{}://{}:{port}", url.scheme(), url.host_str().unwrap_or_default()),
        None => format!("{}://{}", url.scheme(), url.host_str().unwrap_or_default()),
    }
}

impl Env {
    /// `address` is the environment's URL as configured; `base_path` what the description adds.
    pub fn new(address: &str, base_path: &str, headers: Vec<(String, String)>, query: Vec<(String, String)>) -> Result<Env, String> {
        let url = url::Url::parse(address).map_err(|e| format!("`{address}` is not an address: {e}"))?;
        if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
            return Err(format!("`{address}` is not an http address"));
        }
        Ok(Env {
            origin: origin_of(&url),
            base: format!("{}{}", url.path().trim_end_matches('/'), base_path.trim_end_matches('/')),
            headers,
            query,
        })
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// Requests per environment. Counted in requests, never in time.
    pub budget: usize,
    /// A larger answer is not read into a pool.
    pub max_response_bytes: usize,
    /// How many parents are tried, in stable order, for one that has children.
    pub parents: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            budget: 600,
            max_response_bytes: 4 * 1024 * 1024,
            parents: 5,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Purpose {
    /// The operation's own request.
    Operation,
    /// A read made to learn what exists.
    Producer,
    /// A request to an address that should not exist, to see how the environment answers one.
    Control,
    /// A parameterless read repeated after the read phase, to see whether reading changed it.
    Recheck,
}

/// Where the explorer says a value in a request came from. The ledger checks it against the
/// transcript and does not take it on trust.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub enum Source {
    /// The description gives it: `example`, `default`, `const` or `enum`.
    Declared,
    /// A member of an item in an earlier answer of the same environment.
    Answer { seq: usize, pointer: String, member: String },
    /// A control value that names nothing.
    Absent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct InputClaim {
    pub slot: String,
    pub value: String,
    pub source: Source,
}

#[derive(Debug, Clone)]
pub struct Exchange {
    pub seq: usize,
    pub side: Side,
    pub purpose: Purpose,
    /// The operation whose address the request instantiates.
    pub operation: String,
    /// The operation on whose behalf it was sent.
    pub on_behalf: String,
    pub method: String,
    pub url: String,
    /// The path as sent, below the origin.
    pub path: String,
    pub inputs: Vec<InputClaim>,
    pub status: Option<u16>,
    pub content_type: Option<String>,
    pub body: Vec<u8>,
    pub error: Option<String>,
}

impl Exchange {
    pub fn reach(&self, promise: &Promise) -> Reach {
        match self.status {
            Some(status) if self.error.is_none() => answered_parts(promise, status, self.content_type.as_deref(), &self.body),
            Some(status) => Reach::NotPromised(format!("status {status}: {}", self.error.clone().unwrap_or_default())),
            None => Reach::Error(0),
        }
    }

    pub fn json(&self) -> Option<Value> {
        if !self.content_type.as_deref().unwrap_or_default().to_ascii_lowercase().contains("json") {
            return None;
        }
        serde_json::from_slice(&self.body).ok()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub enum Refused {
    /// Not a `GET`.
    Method(String),
    /// Another scheme, host or port, or credentials in the address.
    Origin(String),
    /// Outside the base path, or not the address that was built.
    BasePath(String),
    /// A path segment that would change the address.
    Segment(String),
    /// The environment's request budget is spent.
    Budget,
    /// The exploration was stopped (a rate limit).
    Stopped(String),
}

#[derive(Debug, Clone)]
pub struct Meta {
    pub purpose: Purpose,
    pub operation: String,
    pub on_behalf: String,
    pub inputs: Vec<InputClaim>,
}

#[derive(Default)]
struct GuardState {
    transcript: Vec<Arc<Exchange>>,
    sent: [usize; 2],
    refused: Vec<(Side, Refused)>,
    partial: Option<String>,
}

fn index(side: Side) -> usize {
    match side {
        Side::Baseline => 0,
        Side::Candidate => 1,
    }
}

/// The one guarded transport. Everything the probe sends goes through [`Guard::dispatch`].
pub struct Guard<T: Transport> {
    transport: T,
    envs: [Env; 2],
    limits: Limits,
    state: Mutex<GuardState>,
}

impl<T: Transport> Guard<T> {
    pub fn new(transport: T, baseline: Env, candidate: Env, limits: Limits) -> Guard<T> {
        Guard {
            transport,
            envs: [baseline, candidate],
            limits,
            state: Mutex::new(GuardState::default()),
        }
    }

    pub fn limits(&self) -> Limits {
        self.limits
    }

    pub fn env(&self, side: Side) -> &Env {
        &self.envs[index(side)]
    }

    pub fn inner(&self) -> &T {
        &self.transport
    }

    pub fn transcript(&self) -> Vec<Arc<Exchange>> {
        self.state.lock().unwrap().transcript.clone()
    }

    pub fn exchange(&self, seq: usize) -> Arc<Exchange> {
        self.state.lock().unwrap().transcript[seq].clone()
    }

    pub fn sent(&self, side: Side) -> usize {
        self.state.lock().unwrap().sent[index(side)]
    }

    pub fn refused(&self) -> Vec<(Side, Refused)> {
        self.state.lock().unwrap().refused.clone()
    }

    /// Why the exploration is partial, if it is: a spent budget or a rate limit.
    pub fn partial(&self) -> Option<String> {
        self.state.lock().unwrap().partial.clone()
    }

    fn refuse<V>(&self, side: Side, why: Refused) -> Result<V, Refused> {
        self.state.lock().unwrap().refused.push((side, why.clone()));
        Err(why)
    }

    /// Builds and sends a read. There is no method parameter: the request is a `GET`. Each
    /// segment is one piece of the path between two slashes, as plain text; it is checked and
    /// percent-encoded here, so no caller can write a separator into an address.
    pub async fn get(&self, side: Side, segments: &[String], query: &[(String, String)], meta: Meta) -> Result<usize, Refused> {
        let env = self.env(side);
        let none = BTreeSet::new();
        let mut path = env.base.clone();
        for segment in segments {
            if let Err(why) = admit_segment(segment, &none) {
                return self.refuse(side, Refused::Segment(format!("{why:?}")));
            }
            path.push('/');
            path.push_str(&utf8_percent_encode(segment, SEGMENT).to_string());
        }
        if path.is_empty() {
            path.push('/');
        }
        let mut url = format!("{}{path}", env.origin);
        let pairs: Vec<&(String, String)> = env.query.iter().chain(query.iter()).collect();
        if !pairs.is_empty() {
            let encoded: String = url::form_urlencoded::Serializer::new(String::new())
                .extend_pairs(pairs.iter().map(|(k, v)| (k.as_str(), v.as_str())))
                .finish();
            url.push('?');
            url.push_str(&encoded);
        }
        self.dispatch(side, "GET", &url, Some(&path), meta).await
    }

    /// The choke point. Refuses anything that is not a `GET` to the environment's own origin,
    /// under its base path, at exactly the address that was built, within the budget.
    pub async fn dispatch(&self, side: Side, method: &str, url: &str, built_path: Option<&str>, meta: Meta) -> Result<usize, Refused> {
        if method != "GET" {
            return self.refuse(side, Refused::Method(method.to_string()));
        }
        let env = self.env(side);
        let Ok(parsed) = url::Url::parse(url) else {
            return self.refuse(side, Refused::Origin("the address does not parse".to_string()));
        };
        if origin_of(&parsed) != env.origin || !parsed.username().is_empty() || parsed.password().is_some() {
            return self.refuse(side, Refused::Origin(origin_of(&parsed)));
        }
        // The parser has already removed dot segments, as the HTTP client will. What it holds
        // is where the request would really go.
        let path = parsed.path();
        if !(path == env.base || path.starts_with(&format!("{}/", env.base))) {
            return self.refuse(side, Refused::BasePath(path.to_string()));
        }
        if built_path.is_some_and(|built| built != path) {
            return self.refuse(side, Refused::BasePath(path.to_string()));
        }
        let seq = {
            let mut state = self.state.lock().unwrap();
            if let Some(why) = &state.partial {
                let why = Refused::Stopped(why.clone());
                state.refused.push((side, why.clone()));
                return Err(why);
            }
            if state.sent[index(side)] >= self.limits.budget {
                state.partial = Some("budget".to_string());
                state.refused.push((side, Refused::Budget));
                return Err(Refused::Budget);
            }
            state.sent[index(side)] += 1;
            state.transcript.len()
        };
        let mut headers = vec![("accept".to_string(), "application/json".to_string())];
        for (name, value) in &env.headers {
            let lower = name.to_ascii_lowercase();
            headers.retain(|(k, _)| *k != lower);
            headers.push((lower, value.clone()));
        }
        let request = PreparedRequest {
            method: "GET".to_string(),
            url: parsed.to_string(),
            headers,
            body: None,
        };
        let mut exchange = Exchange {
            seq,
            side,
            purpose: meta.purpose,
            operation: meta.operation,
            on_behalf: meta.on_behalf,
            method: request.method.clone(),
            url: request.url.clone(),
            path: path.to_string(),
            inputs: meta.inputs,
            status: None,
            content_type: None,
            body: Vec::new(),
            error: None,
        };
        match self.transport.send(side, &request).await {
            Ok(response) => {
                exchange.status = Some(response.status);
                exchange.content_type = header(&response.headers, "content-type").map(str::to_string);
                if response.body.len() > self.limits.max_response_bytes {
                    exchange.error = Some(format!("the answer is larger than {} bytes and was not read", self.limits.max_response_bytes));
                } else {
                    exchange.body = response.body;
                }
            }
            Err(error) => exchange.error = Some(format!("{:?}: {}", error.kind, error.message)),
        }
        let mut state = self.state.lock().unwrap();
        if exchange.status == Some(429) {
            state.partial = Some("rate limited".to_string());
        }
        debug_assert_eq!(state.transcript.len(), seq, "the probe sends one request at a time");
        state.transcript.push(Arc::new(exchange));
        Ok(seq)
    }
}

// ───────────────────────────── exploration ─────────────────────────────

/// Marker for values and pools of the baseline.
#[derive(Debug, Clone, Copy)]
pub struct OfBaseline;
/// Marker for values and pools of the candidate.
#[derive(Debug, Clone, Copy)]
pub struct OfCandidate;

pub trait SideTag: Sized + 'static {
    const SIDE: Side;
    fn pool<'p>(pools: &'p mut Pools) -> &'p mut Pool<Self>;
}

#[derive(Default)]
pub struct Pools {
    baseline: Pool<OfBaseline>,
    candidate: Pool<OfCandidate>,
}

impl SideTag for OfBaseline {
    const SIDE: Side = Side::Baseline;
    fn pool<'p>(pools: &'p mut Pools) -> &'p mut Pool<Self> {
        &mut pools.baseline
    }
}

impl SideTag for OfCandidate {
    const SIDE: Side = Side::Candidate;
    fn pool<'p>(pools: &'p mut Pools) -> &'p mut Pool<Self> {
        &mut pools.candidate
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub enum RecipeSource {
    /// A value of the description. The same text goes to both environments.
    Declared { value: String },
    /// Each environment's own value: member `member` of an item in the collection at `pointer`
    /// of what `producer` answers.
    Pick {
        producer: String,
        nominated: Nomination,
        pointer: String,
        member: String,
    },
}

/// Where one slot's value comes from. It never holds a value read from an answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SlotRecipe {
    pub slot: String,
    pub source: RecipeSource,
    pub tier: Tier,
    /// The answer of the item at this slot's own address carried the bound value at the
    /// member it was read from and agreed with its listed item on a member that singles the
    /// item out. A slot inherited from a shorter address keeps what that address showed.
    pub corroborated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Note {
    pub operation: String,
    pub side: String,
    /// One of the closed list of reasons, as the ledger spells them.
    pub reason: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Exploration {
    pub rungs: Rungs,
    /// The recipe the baseline accepted, by operation.
    pub recipes: BTreeMap<String, Vec<SlotRecipe>>,
    /// Why an operation was not sent, where it was not.
    pub notes: Vec<Note>,
    /// Which item, by position in the stable order, each side used for each slot.
    pub selections: BTreeMap<String, [Vec<usize>; 2]>,
    pub partial: Option<String>,
}

struct Bound<S> {
    text: String,
    claim: Source,
    recipe: SlotRecipe,
    /// The listed item the value was read from, and the collection it stands in, for
    /// corroboration.
    item: Option<RawItem>,
    listed: Arc<Vec<RawItem>>,
    ordinal: usize,
    side: PhantomData<S>,
}

impl<S> Clone for Bound<S> {
    fn clone(&self) -> Self {
        Bound {
            text: self.text.clone(),
            claim: self.claim.clone(),
            recipe: self.recipe.clone(),
            item: self.item.clone(),
            listed: self.listed.clone(),
            ordinal: self.ordinal,
            side: PhantomData,
        }
    }
}

enum Found<S> {
    /// The operation answered, and its last binding is corroborated, needs no corroboration,
    /// or was answered by something no binding could be corroborated against.
    Accepted(Vec<Bound<S>>),
    /// The operation answered and the item's answer does not speak for its last binding. Kept
    /// only if nothing else is corroborated.
    Uncorroborated(Vec<Bound<S>>),
    /// The operation answered and the answer says it is another item: the binding is refused.
    Contradicted,
    /// Values existed and the operation did not answer as promised with them.
    Rejected,
    /// A producer was asked and holds nothing now: an empty list.
    NoValue,
    /// Nothing that was asked could ever give a value for some slot.
    NoSource,
}

enum Plan {
    /// Look for a recipe. Only ever run against the baseline.
    Search,
    /// Apply the recipe the baseline accepted.
    Replay(Vec<SlotRecipe>),
}

enum Choice {
    Values { values: Vec<Value>, limit: usize },
    Pick {
        producer: String,
        nominated: Nomination,
        fixed: Option<(String, String)>,
        /// The tier and the corroboration a shorter address already established for this slot.
        inherited: Option<(Tier, bool)>,
    },
}

fn query_of(operation: &Operation) -> Vec<(String, String)> {
    let Some(described) = &operation.described else { return Vec::new() };
    described
        .query
        .iter()
        .filter_map(|(name, value)| {
            let text = match value {
                Value::String(text) => text.clone(),
                Value::Number(number) => number.to_string(),
                Value::Bool(flag) => flag.to_string(),
                _ => return None,
            };
            // Nothing is rendered here: a described value written as a template is left out.
            (!text.contains("{{") && !text.contains("${")).then(|| (name.clone(), text))
        })
        .collect()
}

struct Explorer<'a, T: Transport> {
    model: &'a ApiModel,
    guard: &'a Guard<T>,
    rungs: Rungs,
    pools: Pools,
    accepted: BTreeMap<(String, String), SlotRecipe>,
    recipes: BTreeMap<String, Vec<SlotRecipe>>,
    notes: Vec<Note>,
    selections: BTreeMap<String, [Vec<usize>; 2]>,
    /// What each side sent for an operation that answered with substance: the claims, for the
    /// control request.
    answered: BTreeMap<(String, usize), Vec<InputClaim>>,
    attempts: usize,
    /// The first slot no producer was named for, while searching the current operation.
    unsourced: Option<String>,
    /// A producer that was asked and held nothing usable.
    starved: Option<String>,
}

type Step<'s, V> = Pin<Box<dyn Future<Output = V> + 's>>;

impl<'a, T: Transport> Explorer<'a, T> {
    fn segments<S>(&self, operation: &Operation, bound: &[Bound<S>]) -> Option<Vec<String>> {
        let mut out = Vec::new();
        for segment in &operation.segments {
            match segment {
                Segment::Literal(text) => out.push(text.clone()),
                Segment::Slot { index, prefix, suffix } => out.push(format!("{prefix}{}{suffix}", bound.get(*index)?.text)),
            }
        }
        Some(out)
    }

    /// Sends `operation` to side `S` with `bound` in its slots. A read made only to learn what
    /// exists is not repeated: each distinct address is asked once per environment.
    async fn fetch<S: SideTag>(&mut self, operation: &Operation, bound: &[Bound<S>], purpose: Purpose, on_behalf: &str) -> Result<usize, Refused> {
        let Some(segments) = self.segments(operation, bound) else {
            return Err(Refused::Segment("a slot has no value".to_string()));
        };
        let query = query_of(operation);
        let address = format!("{}?{:?}", segments.join("/"), query);
        if purpose == Purpose::Producer {
            if let Some(seq) = S::pool(&mut self.pools).asked(&address) {
                return Ok(seq);
            }
        }
        let inputs = bound
            .iter()
            .zip(&operation.slots)
            .map(|(value, slot)| InputClaim {
                slot: slot.name.clone(),
                value: value.text.clone(),
                source: value.claim.clone(),
            })
            .collect();
        let meta = Meta {
            purpose,
            operation: operation.id.clone(),
            on_behalf: on_behalf.to_string(),
            inputs,
        };
        let seq = self.guard.get(S::SIDE, &segments, &query, meta).await?;
        let exchange = self.guard.exchange(seq);
        // Only an answer that is the operation answering feeds a pool. An error body never does.
        let answer = match exchange.reach(&operation.promise) {
            Reach::Substance => exchange.json().unwrap_or(Value::Null),
            _ => Value::Null,
        };
        S::pool(&mut self.pools).observe(seq, &address, &answer);
        Ok(seq)
    }

    /// Which collection and member of answer `seq` may fill a slot called `slot_name`, at most
    /// three in all. Members are ranked across the whole answer by how they are tied to the
    /// parameter: a member named exactly like it in a later collection comes before a weaker
    /// match in an earlier one.
    fn member_choices<S: SideTag>(&mut self, seq: usize, slot_name: &str) -> Vec<(String, String)> {
        let rungs = self.rungs;
        let pool = S::pool(&mut self.pools);
        let mut ranked: Vec<(u8, usize, usize, String, String)> = Vec::new();
        for (order, collection) in pool.collections(seq).iter().enumerate() {
            for (place, (class, member)) in members(slot_name, &collection.items, collection.keyed, rungs).into_iter().enumerate() {
                ranked.push((class, order, place, collection.pointer.clone(), member));
            }
        }
        ranked.sort();
        ranked.into_iter().take(MEMBERS).map(|(_, _, _, pointer, member)| (pointer, member)).collect()
    }

    fn choices(&self, operation: &Operation, slot: usize, plan: &Plan) -> Vec<Choice> {
        let from_recipe = |recipe: &SlotRecipe| match &recipe.source {
            RecipeSource::Declared { value } => Choice::Values {
                values: vec![Value::String(value.clone())],
                limit: 1,
            },
            RecipeSource::Pick {
                producer,
                nominated,
                pointer,
                member,
            } => Choice::Pick {
                producer: producer.clone(),
                nominated: *nominated,
                fixed: Some((pointer.clone(), member.clone())),
                inherited: Some((recipe.tier, recipe.corroborated)),
            },
        };
        match plan {
            Plan::Replay(recipes) => recipes.get(slot).map(from_recipe).into_iter().collect(),
            Plan::Search => match self.accepted.get(&(operation.address(slot), operation.slots[slot].name.clone())) {
                Some(recipe) => vec![from_recipe(recipe)],
                None => candidates(self.model, operation, slot, self.rungs)
                    .into_iter()
                    .map(|candidate| match candidate {
                        Candidate::Declared { values } => Choice::Values { values, limit: 1 },
                        Candidate::Enumerated { values } => Choice::Values { values, limit: ENUM_TRIES },
                        Candidate::Producer { operation, nominated } => Choice::Pick {
                            producer: operation,
                            nominated,
                            fixed: None,
                            inherited: None,
                        },
                    })
                    .collect(),
            },
        }
    }

    /// Binds slot `slot` and everything after it, parent first, and sends the operation once
    /// every slot has a value. A nested address is one tuple: the child list is asked with the
    /// parent already chosen.
    ///
    /// A binding the item's answer corroborates is taken at once. One the answer does not
    /// speak for is kept aside while the remaining members and producers are tried, and is
    /// used only if none of them is corroborated. One the answer contradicts is refused.
    fn bind<'s, S: SideTag>(&'s mut self, operation: &'a Operation, slot: usize, bound: Vec<Bound<S>>, plan: &'s Plan) -> Step<'s, Found<S>>
    where
        'a: 's,
    {
        Box::pin(async move {
            if slot == operation.slots.len() {
                return self.attempt(operation, bound).await;
            }
            let choices = self.choices(operation, slot, plan);
            let model = self.model;
            let mut starving = false;
            let siblings = model.sibling_literals(operation, slot);
            let name = operation.slots[slot].name.clone();
            let last = slot + 1 == operation.slots.len();
            let mut any = false;
            let mut aside: Option<Vec<Bound<S>>> = None;
            for choice in choices {
                match choice {
                    Choice::Values { values, limit } => {
                        let mut tried = 0;
                        for value in values {
                            let Ok(text) = admit(&value) else { continue };
                            if admit_segment(&text, &siblings).is_err() {
                                continue;
                            }
                            if tried == limit {
                                break;
                            }
                            tried += 1;
                            any = true;
                            let mut next = bound.clone();
                            next.push(Bound {
                                text: text.clone(),
                                claim: Source::Declared,
                                recipe: SlotRecipe {
                                    slot: name.clone(),
                                    source: RecipeSource::Declared { value: text },
                                    tier: Tier::A,
                                    corroborated: false,
                                },
                                item: None,
                                listed: Arc::new(Vec::new()),
                                ordinal: 0,
                                side: PhantomData,
                            });
                            match self.bind(operation, slot + 1, next, plan).await {
                                Found::Accepted(done) => return Found::Accepted(done),
                                Found::Uncorroborated(done) => {
                                    aside.get_or_insert(done);
                                    break;
                                }
                                _ => {}
                            }
                        }
                    }
                    Choice::Pick {
                        producer,
                        nominated,
                        fixed,
                        inherited,
                    } => {
                        let Some(producer_operation) = model.operation(&producer) else { continue };
                        if producer_operation.slots.len() > bound.len() {
                            continue;
                        }
                        let Ok(seq) = self
                            .fetch::<S>(producer_operation, &bound[..producer_operation.slots.len()], Purpose::Producer, &operation.id)
                            .await
                        else {
                            continue;
                        };
                        let picks = match fixed {
                            Some(pick) => vec![pick],
                            None => self.member_choices::<S>(seq, &name),
                        };
                        let mut held = false;
                        // A parameter declared a number takes whole numbers only: a text that
                        // happens to be distinct from item to item is not offered for it.
                        let numeric = matches!(operation.slots[slot].json_type.as_str(), "integer" | "number");
                        for (pointer, member) in picks {
                            let mut values: Vec<Val<S>> = S::pool(&mut self.pools).values(seq, &pointer, &member, &siblings);
                            values.retain(|value| !numeric || value.text.parse::<i128>().is_ok());
                            if values.is_empty() {
                                continue;
                            }
                            held = true;
                            any = true;
                            let items: Arc<Vec<RawItem>> = Arc::new(
                                S::pool(&mut self.pools)
                                    .collections(seq)
                                    .iter()
                                    .find(|c| c.pointer == pointer)
                                    .map(|c| c.items.clone())
                                    .unwrap_or_default(),
                            );
                            let limit = if last { VALUES } else { self.guard.limits().parents };
                            for (ordinal, value) in values.into_iter().take(limit).enumerate() {
                                let mut next = bound.clone();
                                // A binding is uncorroborated until the answer of the item at
                                // its own address says otherwise: see `attempt`.
                                let (tier, corroborated) = inherited.unwrap_or((Tier::C, false));
                                next.push(Bound {
                                    text: value.text.clone(),
                                    claim: Source::Answer {
                                        seq: value.seq,
                                        pointer: value.pointer.clone(),
                                        member: value.member.clone(),
                                    },
                                    recipe: SlotRecipe {
                                        slot: name.clone(),
                                        source: RecipeSource::Pick {
                                            producer: producer.clone(),
                                            nominated,
                                            pointer: pointer.clone(),
                                            member: member.clone(),
                                        },
                                        tier,
                                        corroborated,
                                    },
                                    item: items.get(value.index).cloned(),
                                    listed: items.clone(),
                                    ordinal,
                                    side: PhantomData,
                                });
                                match self.bind(operation, slot + 1, next, plan).await {
                                    Found::Accepted(done) => return Found::Accepted(done),
                                    // The answer does not speak for the binding. Another value
                                    // of the same member would be answered the same way.
                                    Found::Uncorroborated(done) => {
                                        aside.get_or_insert(done);
                                        break;
                                    }
                                    // The answer names another item: this member is not what
                                    // addresses the item, or this list holds other resources.
                                    Found::Contradicted => break,
                                    // Nothing exists under this parent now: the next parent.
                                    Found::NoValue => continue,
                                    // The operation did not answer with this item: the next
                                    // item of the list, up to the limit.
                                    Found::Rejected if last => continue,
                                    // Something existed below and the operation did not answer
                                    // with it, or nothing below can ever be named. Another
                                    // parent is not tried.
                                    Found::Rejected | Found::NoSource => break,
                                }
                            }
                        }
                        if !held {
                            // An empty list is a missing prerequisite. An answer with no list
                            // in it is not a source at all.
                            let empty_now = self.guard.exchange(seq).reach(&producer_operation.promise) == Reach::Empty
                                || S::pool(&mut self.pools).collections(seq).iter().any(|c| c.items.is_empty());
                            if empty_now {
                                starving = true;
                                if self.starved.is_none() {
                                    self.starved = Some(producer.clone());
                                }
                            }
                        }
                    }
                }
            }
            if let Some(done) = aside {
                Found::Uncorroborated(done)
            } else if any {
                Found::Rejected
            } else if starving {
                Found::NoValue
            } else {
                if self.unsourced.is_none() {
                    self.unsourced = Some(name);
                }
                Found::NoSource
            }
        })
    }

    /// Sends the operation's own request and decides whether the answer stands, and what it
    /// says of the binding that reached it.
    async fn attempt<S: SideTag>(&mut self, operation: &'a Operation, mut bound: Vec<Bound<S>>) -> Found<S> {
        if self.attempts >= ATTEMPTS {
            return Found::Rejected;
        }
        self.attempts += 1;
        let Ok(seq) = self.fetch::<S>(operation, &bound, Purpose::Operation, &operation.id).await else {
            return Found::Rejected;
        };
        let exchange = self.guard.exchange(seq);
        if exchange.reach(&operation.promise) != Reach::Substance {
            return Found::Rejected;
        }
        let answer = exchange.json();
        // Only the item the address ends in is described by the answer. A parent's identifier,
        // or the item of a sub-resource read, is not something the answer can speak for: such
        // a slot keeps what the read of its own address showed.
        let ends_in_slot = matches!(operation.segments.last(), Some(Segment::Slot { .. }));
        let mut spoken_for = true;
        if let Some(value) = bound.last_mut().filter(|_| ends_in_slot) {
            if let (RecipeSource::Pick { member, nominated, .. }, Some(item)) = (&value.recipe.source, &value.item) {
                match corroborate(answer.as_ref(), item, &value.listed, member, &value.text, nominated.structural()) {
                    Corroboration::Contradicted(_) => return Found::Contradicted,
                    Corroboration::Carried => {
                        value.recipe.corroborated = true;
                        value.recipe.tier = if nominated.structural() { Tier::A } else { Tier::B };
                    }
                    Corroboration::Uncorroborated(_) => {
                        value.recipe.corroborated = false;
                        value.recipe.tier = Tier::C;
                        // An answer that is not JSON can speak for no binding at all: looking
                        // further would only send more values. The binding is kept as it is.
                        spoken_for = answer.is_none();
                    }
                }
            }
        }
        if spoken_for {
            Found::Accepted(bound)
        } else {
            Found::Uncorroborated(bound)
        }
    }

    fn note(&mut self, operation: &Operation, side: Side, reason: &str, detail: String) {
        self.notes.push(Note {
            operation: operation.id.clone(),
            side: side.as_str().to_string(),
            reason: reason.to_string(),
            detail,
        });
    }

    /// Says why nothing was sent for `operation` on `side`.
    fn note_unbound(&mut self, operation: &Operation, side: Side) {
        if let Some(why) = self.guard.partial() {
            let reason = if why == "budget" { "budget" } else { "rate limited" };
            self.note(operation, side, reason, format!("the exploration stopped: {why}"));
        } else if let Some(slot) = self.unsourced.clone() {
            self.note(operation, side, "no value source", format!("nothing that was asked can name a value for `{slot}`"));
        } else if let Some(producer) = self.starved.clone() {
            self.note(operation, side, "prerequisite missing", format!("`{producer}` holds nothing in the {}", side.as_str()));
        } else {
            self.note(operation, side, "unexplored", "the request could not be built".to_string());
        }
    }

    async fn plain(&mut self, operation: &'a Operation) {
        for side in [Side::Baseline, Side::Candidate] {
            let sent = match side {
                Side::Baseline => self.fetch::<OfBaseline>(operation, &[], Purpose::Operation, &operation.id).await,
                Side::Candidate => self.fetch::<OfCandidate>(operation, &[], Purpose::Operation, &operation.id).await,
            };
            match sent {
                Ok(seq) => {
                    if self.guard.exchange(seq).reach(&operation.promise) == Reach::Substance {
                        self.answered.insert((operation.id.clone(), index(side)), Vec::new());
                    }
                }
                Err(_) => self.note_unbound(operation, side),
            }
        }
    }

    fn claims<S>(operation: &Operation, bound: &[Bound<S>]) -> Vec<InputClaim> {
        bound
            .iter()
            .zip(&operation.slots)
            .map(|(value, slot)| InputClaim {
                slot: slot.name.clone(),
                value: value.text.clone(),
                source: value.claim.clone(),
            })
            .collect()
    }

    async fn parameterised(&mut self, operation: &'a Operation) {
        self.attempts = 0;
        self.unsourced = None;
        self.starved = None;
        let found = self.bind::<OfBaseline>(operation, 0, Vec::new(), &Plan::Search).await;
        let bound = match found {
            Found::Accepted(bound) | Found::Uncorroborated(bound) => bound,
            Found::Contradicted | Found::Rejected | Found::NoValue | Found::NoSource => {
                // With an attempt made, the ledger reads the reason from the answer.
                if self.attempts == 0 || self.guard.partial().is_some() {
                    self.note_unbound(operation, Side::Baseline);
                }
                return;
            }
        };
        let recipes: Vec<SlotRecipe> = bound.iter().map(|value| value.recipe.clone()).collect();
        for (slot, recipe) in recipes.iter().enumerate() {
            self.accepted
                .entry((operation.address(slot), operation.slots[slot].name.clone()))
                .or_insert_with(|| recipe.clone());
        }
        self.recipes.insert(operation.id.clone(), recipes.clone());
        self.answered.insert((operation.id.clone(), 0), Self::claims(operation, &bound));
        let mut selections = [bound.iter().map(|value| value.ordinal).collect::<Vec<_>>(), Vec::new()];

        // The candidate is asked once, with the recipe the baseline accepted and its own values.
        self.attempts = 0;
        self.unsourced = None;
        self.starved = None;
        match self.bind::<OfCandidate>(operation, 0, Vec::new(), &Plan::Replay(recipes)).await {
            Found::Accepted(theirs) | Found::Uncorroborated(theirs) => {
                selections[1] = theirs.iter().map(|value| value.ordinal).collect();
                self.answered.insert((operation.id.clone(), 1), Self::claims(operation, &theirs));
            }
            Found::Contradicted | Found::Rejected | Found::NoValue | Found::NoSource => {
                if self.attempts == 0 || self.guard.partial().is_some() {
                    self.note_unbound(operation, Side::Candidate);
                }
            }
        }
        self.selections.insert(operation.id.clone(), selections);
    }

    /// One request per side to an address that should name nothing, beside every address that
    /// answered with substance. Each distinct address is asked once per side: the reads at one
    /// level share their absent sibling. The ledger uses the answers; the explorer does not.
    async fn controls(&mut self) {
        let wanted: Vec<(String, usize, Vec<InputClaim>)> = self.answered.iter().map(|((id, side), claims)| (id.clone(), *side, claims.clone())).collect();
        let mut asked: BTreeSet<(usize, Vec<String>)> = BTreeSet::new();
        for (id, side, mut claims) in wanted {
            let Some(operation) = self.model.operation(&id) else { continue };
            let mut sent: Vec<String> = Vec::new();
            for segment in &operation.segments {
                match segment {
                    Segment::Literal(text) => sent.push(text.clone()),
                    Segment::Slot { index, prefix, suffix } => sent.push(format!("{prefix}{}{suffix}", claims[*index].value)),
                }
            }
            let segments = absent_sibling(operation, &sent);
            if !asked.insert((side, segments.clone())) {
                continue;
            }
            if let Some(last) = claims.last_mut() {
                last.value = if matches!(operation.slots[operation.slots.len() - 1].json_type.as_str(), "integer" | "number") {
                    ABSENT_NUMBER.to_string()
                } else {
                    ABSENT_TEXT.to_string()
                };
                last.source = Source::Absent;
            }
            let meta = Meta {
                purpose: Purpose::Control,
                operation: operation.id.clone(),
                on_behalf: operation.id.clone(),
                inputs: claims,
            };
            let side = if side == 0 { Side::Baseline } else { Side::Candidate };
            if self.guard.get(side, &segments, &query_of(operation), meta).await.is_err() && self.guard.partial().is_some() {
                return;
            }
        }
    }

    /// Every parameterless read again, after the read phase. Reading is not harmless once
    /// identifiers are real; a list that changed is named by the ledger.
    async fn recheck(&mut self) {
        let again: Vec<(String, Side)> = self
            .guard
            .transcript()
            .iter()
            .filter(|e| e.purpose == Purpose::Operation && e.inputs.is_empty() && e.status.is_some_and(|s| (200..300).contains(&s)))
            .map(|e| (e.operation.clone(), e.side))
            .collect();
        for (id, side) in again {
            let Some(operation) = self.model.operation(&id) else { continue };
            let segments: Vec<String> = operation
                .segments
                .iter()
                .filter_map(|s| match s {
                    Segment::Literal(text) => Some(text.clone()),
                    _ => None,
                })
                .collect();
            let meta = Meta {
                purpose: Purpose::Recheck,
                operation: operation.id.clone(),
                on_behalf: operation.id.clone(),
                inputs: Vec::new(),
            };
            if self.guard.get(side, &segments, &query_of(operation), meta).await.is_err() && self.guard.partial().is_some() {
                return;
            }
        }
    }
}

/// Explores every read operation of `model` through `guard`. Waves go by the number of path
/// parameters, shorter addresses first, so a list is read before the items it holds.
pub async fn explore_reads<T: Transport>(model: &ApiModel, guard: &Guard<T>, rungs: Rungs) -> Exploration {
    let mut explorer = Explorer {
        model,
        guard,
        rungs,
        pools: Pools::default(),
        accepted: BTreeMap::new(),
        recipes: BTreeMap::new(),
        notes: Vec::new(),
        selections: BTreeMap::new(),
        answered: BTreeMap::new(),
        attempts: 0,
        unsourced: None,
        starved: None,
    };
    let mut reads: Vec<&Operation> = model.reads().collect();
    reads.sort_by(|a, b| (a.slots.len(), a.segments.len(), &a.template).cmp(&(b.slots.len(), b.segments.len(), &b.template)));
    for operation in reads {
        if let Some(why) = &operation.unsupported {
            explorer.note(operation, Side::Baseline, "unexplored", why.clone());
            continue;
        }
        if operation.described.is_none() {
            explorer.note(operation, Side::Baseline, "unexplored", "the generator writes no valid request for it".to_string());
            continue;
        }
        if let Some(why) = guard.partial() {
            let reason = if why == "budget" { "budget" } else { "rate limited" };
            explorer.note(operation, Side::Baseline, reason, format!("the exploration stopped: {why}"));
            continue;
        }
        match operation.slots.len() {
            0 => explorer.plain(operation).await,
            1 => explorer.parameterised(operation).await,
            2 | 3 if rungs.d => explorer.parameterised(operation).await,
            2 | 3 => explorer.note(operation, Side::Baseline, "unexplored", "nested tuples are switched off (rung d)".to_string()),
            _ => explorer.note(operation, Side::Baseline, "unexplored", "more than three path parameters".to_string()),
        }
    }
    explorer.controls().await;
    explorer.recheck().await;
    Exploration {
        rungs,
        recipes: explorer.recipes,
        notes: explorer.notes,
        selections: explorer.selections,
        partial: guard.partial(),
    }
}
