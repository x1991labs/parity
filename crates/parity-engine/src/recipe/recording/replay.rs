use super::*;
use crate::config::{Config, Environment};
use crate::report::exit;
use crate::runner::{environment_headers, set_header, split_credentials};
use crate::transport::{PreparedRequest, Side, Transport};
use std::fmt;
use url::Url;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Observation {
    step: usize,
    status: u16,
    identity_verified: bool,
    checked_fields: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) repeated_fields: Vec<String>,
}

#[derive(Debug, Serialize)]
struct Difference {
    step: usize,
    field: String,
    reason: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    baseline_value: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    candidate_value: Option<Value>,
}

#[derive(Debug, Serialize)]
struct Stop {
    outcome: Outcome,
    step: usize,
    reason: &'static str,
}
fn stop(outcome: Outcome, step: usize, reason: &'static str) -> Stop {
    Stop {
        outcome,
        step: step + 1,
        reason,
    }
}

#[derive(Debug, Default, Serialize)]
struct Evidence {
    observations: Vec<Observation>,
    differences: Vec<Difference>,
    stopped: Option<Stop>,
    rejected_stale_requests: Vec<usize>,
    creation_evidence: Vec<CreationEvidence>,
    #[serde(skip)]
    displayed: BTreeMap<(usize, String), Value>,
}
#[derive(Debug, Serialize)]
struct CreationEvidence {
    step: usize,
    proof: &'static str,
    client_key_added: bool,
}

#[derive(Debug, Serialize)]
pub struct Report {
    schema: &'static str,
    recipe_sha256: String,
    pub outcome: Outcome,
    scope: &'static str,
    baseline: Evidence,
    candidate: Option<Evidence>,
    differences: Vec<Difference>,
}

impl fmt::Display for Report {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        writeln!(f, "{:?}  recorded workflow", self.outcome)?;
        for (name, side) in [("Baseline", Some(&self.baseline)), ("Candidate", self.candidate.as_ref())] {
            if let Some(e) = side {
                if let Some(s) = &e.stopped {
                    writeln!(f, "{name} stopped at step {}. {}", s.step, s.reason)?;
                }
                for d in &e.differences {
                    writeln!(f, "{name} step {} field {}. {}", d.step, d.field, d.reason)?;
                }
            } else {
                writeln!(f, "{name} unexercised.")?;
            }
        }
        for d in &self.differences {
            writeln!(f, "Candidate step {} field {}. {}", d.step, d.field, d.reason)?;
            if let (Some(a), Some(b)) = (&d.baseline_value, &d.candidate_value) {
                writeln!(f, "  Baseline {a}, candidate {b}.")?;
            }
        }
        write!(f, "{}", self.scope)
    }
}

#[derive(Default)]
struct Reply {
    body: Value,
    etag: Option<String>,
    status: u16,
}
fn get<'a>(b: &Source, history: &'a [Reply]) -> Option<&'a Value> {
    history.get(b.step)?.body.pointer(&b.pointer)
}
type Keys = std::collections::BTreeSet<String>;

enum BeforeCreation {
    Vacant(Vec<String>),
    Complete(Keys),
}

fn projected_keys(body: &Value, view: &ItemView) -> Option<Keys> {
    let rows = body.pointer(&view.items_pointer)?.as_array()?;
    if rows.len() > 10000 {
        return None;
    }
    let keys: Keys = rows
        .iter()
        .map(|r| r.pointer(&view.identity_pointer).and_then(as_segment))
        .collect::<Option<_>>()?;
    (keys.len() == rows.len()).then_some(keys)
}

struct Run<'a, T> {
    env: &'a Environment,
    config: &'a Config,
    tx: &'a T,
    side: Side,
    plan: &'a Proposal,
}
impl<T: Transport> Run<'_, T> {
    fn request(&self, op: &Operation, history: &[Reply], i: usize, override_id: Option<(&Locator, &str)>) -> Result<PreparedRequest, Stop> {
        let err = || stop(Outcome::Inconclusive, i, "A side-local input has no corroborated, usable value.");
        let (base, creds) = split_credentials(&self.env.url);
        let mut url = Url::parse(&base).map_err(|_| err())?;
        url.set_path("/");
        {
            let mut segments = url.path_segments_mut().map_err(|_| err())?;
            segments.pop_if_empty();
            for (pos, p) in op.path.iter().enumerate() {
                let value = match override_id {
                    Some((Locator::Path { index, suffix }, key)) if *index == pos => format!("{key}{suffix}"),
                    _ => match p {
                        Segment::Text(t) => t.clone(),
                        Segment::From(source) => get(source, history).and_then(as_segment).ok_or_else(err)?,
                        Segment::Decorated { source, suffix } => {
                            format!("{}{suffix}", get(source, history).and_then(as_segment).ok_or_else(err)?)
                        }
                    },
                };
                if !safe_segment(&value) {
                    return Err(err());
                }
                segments.push(&value);
            }
        }
        if !op.query.is_empty() {
            let mut pairs = url.query_pairs_mut();
            for (j, (k, v)) in op.query.iter().enumerate() {
                let value = match override_id {
                    Some((Locator::Query { index }, key)) if *index == j => key.to_owned(),
                    _ => match op.query_bindings.get(&j) {
                        Some(b) => get(b, history).and_then(as_segment).ok_or_else(err)?,
                        None => v.clone(),
                    },
                };
                pairs.append_pair(k, &value);
            }
        }
        let mut headers = environment_headers(self.env, &creds);
        if let Some(j) = op.if_match {
            let etag = history.get(j).and_then(|r| r.etag.clone()).ok_or_else(err)?;
            set_header(&mut headers, "if-match", etag);
        }
        let mut body = op.body.clone();
        for (ptr, b) in &op.bindings {
            *body.as_mut().and_then(|v| v.pointer_mut(ptr)).ok_or_else(err)? = get(b, history).ok_or_else(err)?.clone();
        }
        if body.is_some() {
            set_header(&mut headers, "content-type", "application/json".into());
        }
        Ok(PreparedRequest {
            method: op.method.clone(),
            url: url.into(),
            headers,
            body: body.map(|v| serde_json::to_vec(&v).unwrap()),
        })
    }

    async fn send(&self, req: &PreparedRequest, i: usize) -> Result<Reply, Stop> {
        let r = self.tx.send(self.side, req).await.map_err(|_| {
            stop(
                Outcome::InfrastructureError,
                i,
                "Transport failed. Restore disposable state before retrying.",
            )
        })?;
        if self.config.execution.infrastructure_statuses.contains(&r.status) {
            return Err(stop(
                Outcome::InfrastructureError,
                i,
                "The service returned a configured infrastructure status.",
            ));
        }
        let header = |key: &str| r.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)).map(|(_, v)| v.clone());
        let is_json = header("content-type").is_some_and(|v| {
            v.split(';')
                .next()
                .is_some_and(|s| s.trim().eq_ignore_ascii_case("application/json") || s.trim().ends_with("+json"))
        });
        let body = if is_json && !r.body.is_empty() {
            serde_json::from_slice(&r.body).unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        Ok(Reply {
            body,
            etag: header("etag"),
            status: r.status,
        })
    }

    async fn view_keys(&self, req: &PreparedRequest, view: &ItemView, i: usize) -> Result<Keys, Stop> {
        let mut req = req.clone();
        req.method = "GET".into();
        req.body = None;
        if let Some(inv) = &view.request {
            let mut url = Url::parse(&req.url).map_err(|_| stop(Outcome::Inconclusive, i, "Invalid inventory address."))?;
            url.set_path(&inv.path);
            url.set_query(None);
            if !inv.query.is_empty() {
                url.query_pairs_mut().extend_pairs(&inv.query);
            }
            req.url = url.into();
            req.method = inv.method.clone();
            req.body = inv.body.as_ref().map(|v| serde_json::to_vec(v).unwrap());
            if req.body.is_some() {
                set_header(&mut req.headers, "content-type", "application/json".into());
            }
        }
        let reply = self.send(&req, i).await?;
        let complete = view.completion.iter().all(|c| match &c.expect {
            CompletionValue::Equals(v) => reply.body.pointer(&c.pointer) == Some(v),
            CompletionValue::Absent(yes) => *yes && reply.body.pointer(&c.pointer).is_none(),
        });
        if !complete {
            return Err(stop(
                Outcome::Inconclusive,
                i,
                "The declared inventory did not demonstrate a complete page. No membership assertion was made.",
            ));
        }
        (reply.status == 200)
            .then(|| projected_keys(&reply.body, view))
            .flatten()
            .ok_or_else(|| {
                stop(
                    Outcome::Inconclusive,
                    i,
                    "The declared complete collection did not supply distinct, usable item identities.",
                )
            })
    }

    // Compare only the scoped projection. Per-read clocks and other business
    // values are not evidence that the environments share a store.
    async fn visible_start(&self) -> Result<Vec<Keys>, Stop> {
        let mut signals = vec![];
        for g in self
            .plan
            .guards
            .iter()
            .filter(|g| self.plan.steps[g.write].path.iter().all(|p| matches!(p, Segment::Text(_))))
        {
            let op = &self.plan.steps[g.write];
            let mut read = op.clone();
            read.method = "GET".into();
            read.body = None;
            read.bindings.clear();
            let req = self.request(&read, &[], g.write, None)?;
            if let Some(view) = &g.complete_view {
                signals.push(self.view_keys(&req, view, g.write).await?);
            } else if !g.fixed {
                let r = self.send(&req, g.write).await?;
                if let Some(rows) = r.body.as_array() {
                    signals.push(
                        rows.iter()
                            .filter_map(|row| row.pointer(&g.key_pointer).and_then(as_segment))
                            .collect(),
                    );
                }
            }
        }
        Ok(signals)
    }

    /// A collection can suggest prospective addresses. Only an item-level
    /// absence response at the address actually acknowledged can prove newness.
    async fn prepare_creation(&self, guard: &CreateGuard, history: &[Reply], req: &mut PreparedRequest) -> Result<BeforeCreation, Stop> {
        let i = guard.write;
        if let Some(view) = &guard.complete_view {
            return self.view_keys(req, view, i).await.map(BeforeCreation::Complete);
        }
        let item = &self.plan.steps[guard.item_read];
        let mut possibilities = vec![guard.recorded_key.clone()];
        if !guard.fixed {
            let mut list = req.clone();
            list.method = "GET".into();
            list.body = None;
            let inventory = self.send(&list, i).await?;
            if let Some(rows) = inventory.body.as_array() {
                let mut keys: Vec<u64> = rows
                    .iter()
                    .filter_map(|r| r.pointer(&guard.key_pointer).and_then(as_segment)?.parse().ok())
                    .collect();
                keys.sort_unstable();
                keys.dedup();
                if let Some(&max) = keys.last() {
                    for increment in [1, keys.iter().rev().nth(1).map_or(1, |n| max - n)] {
                        if let Some(next) = max.checked_add(increment) {
                            possibilities.push(next.to_string());
                        }
                    }
                }
            }
            let own = reservation(guard, self.side);
            let peer = reservation(
                guard,
                match self.side {
                    Side::Baseline => Side::Candidate,
                    Side::Candidate => Side::Baseline,
                },
            );
            let probe = self.request(item, history, i, Some((&guard.locator, &peer)))?;
            let other = self.send(&probe, i).await?;
            if !(matches!(other.status, 404 | 410) || (other.status == 200 && !self.has_fixture_values(guard, &other.body))) {
                return Err(stop(
                    Outcome::PreconditionFailed,
                    i,
                    "The peer fixture address is occupied or its state cannot be checked. Restore independent copies.",
                ));
            }
            let reserved = self.request(item, history, i, Some((&guard.locator, &own)))?;
            if !matches!(self.send(&reserved, i).await?.status, 404 | 410) {
                return Err(stop(
                    Outcome::PreconditionFailed,
                    i,
                    "The selected fixture address is occupied or unobservable.",
                ));
            }
            // Select the fixture address through the same JSON resource field.
            // Services that ignore the hint must still return a proven vacant key.
            if let Some(field) = guard.key_pointer.strip_prefix('/').filter(|p| !p.contains('/')) {
                if let Some(mut object) = req.body.as_deref().and_then(|b| serde_json::from_slice::<Value>(b).ok()) {
                    if let Some(map) = object.as_object_mut() {
                        let field = field.replace("~1", "/").replace("~0", "~");
                        if !map.contains_key(&field) {
                            let value = if guard.numeric_value {
                                serde_json::from_str(&own)
                                    .map_err(|_| stop(Outcome::Inconclusive, i, "Unsupported numeric resource key."))?
                            } else {
                                Value::String(own.clone())
                            };
                            map.insert(field, value);
                            req.body = Some(serde_json::to_vec(&object).unwrap());
                        }
                    }
                }
            }
            possibilities.push(own);
        }
        possibilities.sort();
        possibilities.dedup();
        let mut vacant = Vec::new();
        for key in possibilities {
            let probe = self.request(item, history, i, Some((&guard.locator, &key)))?;
            if matches!(self.send(&probe, i).await?.status, 404 | 410) {
                vacant.push(key);
            }
        }
        if vacant.is_empty() {
            return Err(stop(
                Outcome::PreconditionFailed,
                i,
                "No prospective item address was independently observed absent before creation.",
            ));
        }
        Ok(BeforeCreation::Vacant(vacant))
    }

    fn has_fixture_values(&self, guard: &CreateGuard, body: &Value) -> bool {
        self.plan.steps[guard.item_read].witness.as_ref().is_some_and(|w| {
            w.fields
                .iter()
                .any(|(p, v)| matches!(v,Expected::Literal(h) if body.pointer(p).is_some_and(|v| value_hash(v)==*h)))
        })
    }

    async fn observe(&self, e: &mut Evidence) -> Result<(), Stop> {
        let redact = Redactor::new(&self.config.redaction, &self.config.secrets)
            .map_err(|_| stop(Outcome::Inconclusive, 0, "Invalid redaction configuration."))?;
        let known_strings: std::collections::BTreeSet<String> = self
            .plan
            .steps
            .iter()
            .filter_map(|o| o.body.as_ref())
            .filter_map(|b| leaves(b).ok())
            .flat_map(|m| m.into_values())
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect();
        let mut history: Vec<Reply> = vec![];
        let mut conditional = vec![];
        for (i, op) in self.plan.steps.iter().enumerate() {
            let mut req = self.request(op, &history, i, None)?;
            let guard = self.plan.guards.iter().find(|g| g.write == i);
            let before = if let Some(g) = guard {
                Some(self.prepare_creation(g, &history, &mut req).await?)
            } else {
                None
            };
            if let Some(prior) = op
                .if_match
                .or_else(|| op.conditional_fields.first().and_then(|p| op.bindings.get(p)).map(|s| s.step))
            {
                // Invalidate exactly one observed condition at a time. The item
                // must retain the previously witnessed state after rejection.
                for field in op.conditional_fields.iter().map(Some).chain(op.if_match.map(|_| None)) {
                    let mut invalid = req.clone();
                    if let Some(p) = field {
                        let mut body: Value = serde_json::from_slice(invalid.body.as_deref().unwrap_or_default())
                            .map_err(|_| stop(Outcome::Inconclusive, i, "Conditional body unavailable."))?;
                        let target = body
                            .pointer_mut(p)
                            .ok_or_else(|| stop(Outcome::Inconclusive, i, "Missing conditional field."))?;
                        let token = target
                            .as_str()
                            .ok_or_else(|| stop(Outcome::Inconclusive, i, "Invalid conditional field."))?;
                        *target = Value::String(neighbor(token));
                        invalid.body = Some(serde_json::to_vec(&body).unwrap());
                    } else if let Some(v) = invalid.headers.iter_mut().find(|(k, _)| k.eq_ignore_ascii_case("if-match")) {
                        v.1 = format!("\"parity-{}\"", &digest(v.1.as_bytes())[..20]);
                    }
                    let rejection = self.send(&invalid, i).await?;
                    if !matches!(rejection.status, 409 | 412) {
                        if (200..300).contains(&rejection.status) {
                            e.differences.push(Difference {
                                baseline_value: None,
                                candidate_value: None,
                                step: i + 1,
                                field: field.cloned().unwrap_or_else(|| "If-Match".into()),
                                reason: "The service accepted a write with an invalid condition.",
                            });
                        }
                        return Err(stop(
                            Outcome::Inconclusive,
                            i,
                            "Invalid-condition challenge did not receive the required conflict response. Further writes withheld.",
                        ));
                    }
                    let read = self.request(&self.plan.steps[prior], &history, i, None)?;
                    let after = self.send(&read, i).await?;
                    if !self.retained(prior, &history, &after) {
                        return Err(stop(
                            Outcome::Inconclusive,
                            i,
                            "The rejected request did not preserve the observed subject and state.",
                        ));
                    }
                }
            }
            let reply = self.send(&req, i).await?;
            if reply.status == op.status {
                if let Some(g) = guard {
                    let actual = match &g.acknowledgement {
                        Some(b) => reply.body.pointer(&b.pointer).and_then(as_segment),
                        None => Some(g.recorded_key.clone()),
                    };
                    let fresh = match (actual, before) {
                        (Some(key), Some(BeforeCreation::Vacant(keys))) => keys.contains(&key),
                        (Some(key), Some(BeforeCreation::Complete(mut expected))) => {
                            let inserted = expected.insert(key);
                            let after = self.view_keys(&req, g.complete_view.as_ref().unwrap(), i).await?;
                            inserted && expected == after
                        }
                        _ => false,
                    };
                    if !fresh {
                        return Err(stop(Outcome::Inconclusive,i,"The creation acknowledgment did not match a proven vacant address or a single new member of the declared complete view. Further writes withheld."));
                    }
                    e.creation_evidence.push(CreationEvidence {
                        step: i + 1,
                        proof: if g.complete_view.is_some() {
                            "complete membership before and after"
                        } else {
                            "vacancy at the acknowledged address"
                        },
                        client_key_added: !g.fixed
                            && g.complete_view.is_none()
                            && req
                                .body
                                .as_deref()
                                .and_then(|b| serde_json::from_slice::<Value>(b).ok())
                                .is_some_and(|b| {
                                    b.pointer(&g.key_pointer).is_some()
                                        && op.body.as_ref().and_then(|v| v.pointer(&g.key_pointer)).is_none()
                                }),
                    });
                }
            }
            let mut observation = Observation {
                step: i + 1,
                status: reply.status,
                identity_verified: false,
                checked_fields: vec![],
                repeated_fields: vec![],
            };
            if reply.status != op.status {
                e.observations.push(observation);
                return Err(stop(
                    if matches!(reply.status, 401 | 403 | 409 | 412) {
                        Outcome::PreconditionFailed
                    } else {
                        Outcome::Inconclusive
                    },
                    i,
                    "The recorded operation did not return its proven status.",
                ));
            }
            if let Some(w) = &op.witness {
                let agrees = |ptr: &str, expected: &Expected| match expected {
                    Expected::Literal(h) => reply.body.pointer(ptr).is_some_and(|x| value_hash(x) == *h),
                    Expected::From(b) => get(b, &history).zip(reply.body.pointer(ptr)).is_some_and(|(a, b)| a == b),
                    Expected::Absent => reply.body.pointer(ptr).is_none(),
                };
                if !w.identity.iter().all(|(ptr, x)| agrees(ptr, x)) {
                    e.observations.push(observation);
                    return Err(stop(
                        Outcome::Inconclusive,
                        i,
                        "The readback did not identify the intended subject.",
                    ));
                }
                observation.identity_verified = true;
                if !w.nominated.is_empty() {
                    let repeated = self.send(&req, i).await?;
                    if repeated.status != reply.status
                        || !w
                            .identity
                            .keys()
                            .chain(&w.nominated)
                            .all(|p| repeated.body.pointer(p) == reply.body.pointer(p))
                    {
                        e.observations.push(observation);
                        return Err(stop(
                            Outcome::Inconclusive,
                            i,
                            "The nominated fields or subject changed on a neutral repeat read.",
                        ));
                    }
                    observation.repeated_fields = w.nominated.clone();
                }
                let display = redact.body(&reply.body);
                for (ptr, expected) in &w.fields {
                    if matches!(expected, Expected::Literal(_)) {
                        if let Some(value) = display.pointer(ptr) {
                            let sample = match value {
                                Value::Number(_) | Value::Bool(_) | Value::Null => Some(value.clone()),
                                Value::String(s) if s.len() <= 100 && known_strings.contains(s) => Some(value.clone()),
                                Value::String(_) => Some(Value::String("[value withheld]".into())),
                                _ => None,
                            };
                            if let Some(sample) = sample {
                                e.displayed.insert((i + 1, ptr.clone()), sample);
                            }
                        }
                    }
                    observation.checked_fields.push(ptr.clone());
                    if !agrees(ptr, expected) {
                        e.differences.push(Difference {
                            baseline_value: None,
                            candidate_value: None,
                            step: i + 1,
                            field: ptr.clone(),
                            reason: "Independent read differs from the frozen observable value.",
                        });
                    }
                }
                if !w.after_mutation && !e.differences.is_empty() {
                    e.observations.push(observation);
                    return Err(stop(
                        Outcome::PreconditionFailed,
                        i,
                        "Initial business state differs. Subsequent writes were withheld.",
                    ));
                }
                if let Some(g) = self.plan.guards.iter().find(|g| g.item_read == i) {
                    // Negative control for a handler returning the same successful
                    // object for arbitrary identifiers.
                    let identity = w.identity.keys().next().unwrap();
                    let current = reply.body.pointer(identity).and_then(as_segment).unwrap_or_default();
                    let sibling = neighbor(&current);
                    let other = self.request(op, &history, i, Some((&g.locator, &sibling)))?;
                    let other = self.send(&other, i).await?;
                    let distinguishable = matches!(other.status, 404 | 410)
                        || (other.status == 200 && other.body.pointer(identity).and_then(as_segment).as_ref() == Some(&sibling));
                    if !distinguishable {
                        e.observations.push(observation);
                        return Err(stop(
                            Outcome::Inconclusive,
                            g.item_read,
                            "A different item address did not establish a distinguishable subject.",
                        ));
                    }
                }
            }
            if !op.conditional_fields.is_empty() || op.if_match.is_some() {
                conditional.push((i, req));
            }
            e.observations.push(observation);
            history.push(reply);
            if !e.differences.is_empty() {
                return Err(stop(
                    Outcome::Changed,
                    i,
                    "The independent observation differed. Subsequent operations were withheld.",
                ));
            }
            if op.witness.as_ref().is_some_and(|w| w.after_mutation) {
                let mut pending = Vec::new();
                for (at, request) in conditional.drain(..) {
                    let protected = &self.plan.steps[at];
                    if op.path != protected.path {
                        pending.push((at, request));
                        continue;
                    }
                    let retry = self.send(&request, at).await?;
                    if !matches!(retry.status, 409 | 412) {
                        if (200..300).contains(&retry.status) {
                            e.differences.push(Difference {
                                baseline_value: None,
                                candidate_value: None,
                                step: at + 1,
                                field: protected.conditional_fields.first().cloned().unwrap_or_else(|| "If-Match".into()),
                                reason: "The service accepted a stale write that the baseline rejected.",
                            });
                        }
                        return Err(stop(
                            Outcome::Inconclusive,
                            at,
                            "The service did not reject the stale conditional request.",
                        ));
                    }
                    let checked = self.send(&self.request(op, &history, i, None)?, i).await?;
                    if !self.retained(i, &history, &checked) {
                        return Err(stop(
                            Outcome::Inconclusive,
                            i,
                            "The subject or its observed state changed after stale replay.",
                        ));
                    }
                    e.rejected_stale_requests.push(at + 1);
                }
                conditional = pending;
            }
        }
        if let Some((at, _)) = conditional.first() {
            return Err(stop(
                Outcome::Inconclusive,
                *at,
                "Conditional operation lacks a same-subject postcondition.",
            ));
        }
        Ok(())
    }

    fn retained(&self, i: usize, history: &[Reply], after: &Reply) -> bool {
        let original = &history[i];
        let op = &self.plan.steps[i];
        after.status == original.status
            && after.etag == original.etag
            && op.witness.as_ref().is_some_and(|w| {
                w.identity
                    .keys()
                    .chain(w.fields.keys())
                    .all(|p| after.body.pointer(p) == original.body.pointer(p))
            })
            && self
                .plan
                .steps
                .iter()
                .flat_map(|op| op.conditional_fields.iter().filter_map(|p| op.bindings.get(p)))
                .filter(|s| s.step == i)
                .all(|s| after.body.pointer(&s.pointer) == original.body.pointer(&s.pointer))
    }
}

fn neighbor(key: &str) -> String {
    let mut bytes = key.as_bytes().to_vec();
    if let Some(c) = bytes.iter_mut().rev().find(|c| c.is_ascii_alphanumeric()) {
        *c = match *c {
            b'0'..=b'8' => *c + 1,
            b'9' => b'8',
            b'a'..=b'y' => *c + 1,
            b'z' => b'y',
            b'A'..=b'Y' => *c + 1,
            _ => b'Y',
        };
    } else {
        bytes.push(b'x');
    }
    String::from_utf8(bytes).unwrap_or_default()
}

fn reservation(g: &CreateGuard, side: Side) -> String {
    let seed = digest(format!("{}:{}:{}", side.as_str(), g.write, g.recorded_key).as_bytes());
    let n = u32::from_str_radix(&seed[..8], 16).unwrap();
    if g.recorded_key.bytes().all(|c| c.is_ascii_digit()) {
        return (20000 + n % 24000).to_string();
    }
    let mut idx = 0;
    g.recorded_key
        .bytes()
        .map(|c| {
            let v = seed.as_bytes()[idx % 64];
            idx += 1;
            match c {
                b'0'..=b'9' | b'a'..=b'f' => v as char,
                b'A'..=b'F' => (v as char).to_ascii_uppercase(),
                b'g'..=b'z' => (b'a' + v % 26) as char,
                b'G'..=b'Z' => (b'A' + v % 26) as char,
                _ => c as char,
            }
        })
        .collect()
}

fn environments(config: &Config, plan: &Proposal, paired: bool) -> Result<(), &'static str> {
    if !config.state.is_empty() {
        return Err("Use externally restored copies for this recipe.");
    }
    let mut urls = vec![];
    for env in [&config.environments.baseline, &config.environments.candidate]
        .into_iter()
        .take(if paired { 2 } else { 1 })
    {
        let url = Url::parse(&env.url).map_err(|_| "Configure a valid HTTP environment.")?;
        if !matches!(url.scheme(), "http" | "https") || url.query().is_some() || url.fragment().is_some() || !env.mutations_allowed() {
            return Err("Use disposable HTTP environments with mutation permission and a base URL without query or fragment.");
        }
        let prefix: Vec<_> = url.path_segments().into_iter().flatten().filter(|p| !p.is_empty()).collect();
        if plan.steps.iter().any(|op| {
            op.path.len() < prefix.len()
                || !op
                    .path
                    .iter()
                    .zip(&prefix)
                    .all(|(p, expected)| matches!(p,Segment::Text(t) if t==expected))
        }) {
            return Err(
                "The configured base path must be a common prefix of the recorded routes. Supply the API origin for an unmapped recording.",
            );
        }
        if !env.query.is_empty() {
            return Err("Use headers for credentials. Environment query overrides are unsupported for recorded requests.");
        }
        urls.push(split_credentials(url.as_str()).0.trim_end_matches('/').to_owned());
    }
    if paired && urls[0] == urls[1] {
        return Err("Use two distinct disposable copies.");
    }
    if let Some(methods) = &config.generation.methods {
        if plan
            .guards
            .iter()
            .filter_map(|g| g.complete_view.as_ref()?.request.as_ref())
            .any(|r| !methods.iter().any(|m| m.eq_ignore_ascii_case(&r.method)))
        {
            return Err("The project method allowlist excludes an authorized inventory request.");
        }
    }
    if config
        .generation
        .methods
        .as_ref()
        .is_some_and(|m| plan.steps.iter().any(|op| !m.iter().any(|s| s.eq_ignore_ascii_case(&op.method))))
    {
        return Err("The project method allowlist excludes a required operation.");
    }
    Ok(())
}

pub async fn learn<T: Transport>(
    config: &Config,
    tx: &T,
    bytes: &[u8],
    context: Option<&[u8]>,
    redactor: &Redactor,
) -> Result<Frozen, (i32, String)> {
    learn_with_hypotheses(config, tx, bytes, context, None, redactor).await
}

pub async fn learn_with_hypotheses<T: Transport>(
    config: &Config,
    tx: &T,
    bytes: &[u8],
    context: Option<&[u8]>,
    hypotheses: Option<&[u8]>,
    redactor: &Redactor,
) -> Result<Frozen, (i32, String)> {
    let plan = propose_with_hypotheses(bytes, context, hypotheses, redactor).map_err(|s| (exit::INCONCLUSIVE, s.into()))?;
    environments(config, &plan, false).map_err(|s| (exit::CONFIG, s.into()))?;
    let run = Run {
        env: &config.environments.baseline,
        config,
        tx,
        side: Side::Baseline,
        plan: &plan,
    };
    let mut proof = Evidence::default();
    run.observe(&mut proof).await.map_err(|s| {
        (
            if s.outcome == Outcome::Changed {
                exit::INCONCLUSIVE
            } else {
                s.outcome.code()
            },
            format!("Baseline step {}. {}", s.step, s.reason),
        )
    })?;
    if !proof.differences.is_empty() {
        return Err((
            exit::INCONCLUSIVE,
            format!(
                "Baseline failed the proposed readback at step {}, field {}.",
                proof.differences[0].step, proof.differences[0].field
            ),
        ));
    }
    let mut frozen = Frozen {
        version: VERSION.into(),
        plan,
        recording_sha256: digest(bytes),
        context_sha256: context.map(digest),
        conditional_probes: proof.rejected_stale_requests,
        baseline_observations: proof.observations,
        sha256: String::new(),
    };
    frozen.sha256 = frozen.checksum();
    Ok(frozen)
}

pub async fn compare<T: Transport>(config: &Config, tx: &T, f: &Frozen) -> Result<Report, &'static str> {
    environments(config, &f.plan, true)?;
    let baseline = Run {
        env: &config.environments.baseline,
        config,
        tx,
        side: Side::Baseline,
        plan: &f.plan,
    };
    let candidate = Run {
        env: &config.environments.candidate,
        config,
        tx,
        side: Side::Candidate,
        plan: &f.plan,
    };
    let mut report = Report {
        schema: "parity.recipe-report/v1",
        recipe_sha256: f.sha256.clone(),
        outcome: Outcome::Unexercised,
        scope: "Each creation receipt records its absence proof and whether a client key was added. Only the listed transitions and observations were checked. Restore disposable copies before replay.",
        baseline: Evidence::default(),
        candidate: None,
        differences: vec![],
    };
    let pre = match candidate.visible_start().await {
        Ok(v) => v,
        Err(s) => {
            report.outcome = s.outcome;
            report.candidate = Some(Evidence {
                stopped: Some(s),
                ..Default::default()
            });
            return Ok(report);
        }
    };
    if let Err(s) = baseline.observe(&mut report.baseline).await {
        report.outcome = if s.outcome == Outcome::Changed {
            Outcome::Inconclusive
        } else {
            s.outcome
        };
        report.baseline.stopped = Some(s);
        return Ok(report);
    }
    if !report.baseline.differences.is_empty() {
        report.outcome = Outcome::Inconclusive;
        return Ok(report);
    }
    let mut c = Evidence::default();
    let observed = match candidate.visible_start().await {
        Ok(after) if after == pre => candidate.observe(&mut c).await,
        Ok(_) => Err(stop(
            Outcome::PreconditionFailed,
            0,
            "Candidate membership changed during baseline execution. Restore independent copies.",
        )),
        Err(s) => Err(s),
    };
    match observed {
        Err(s) => {
            report.outcome = if !c.differences.is_empty() && s.outcome != Outcome::PreconditionFailed {
                Outcome::Changed
            } else {
                s.outcome
            };
            if report.outcome == Outcome::Changed {
                report.differences = std::mem::take(&mut c.differences);
            }
            c.stopped = Some(s);
        }
        Ok(()) if c.differences.is_empty() => report.outcome = Outcome::Equivalent,
        Ok(()) => {
            report.outcome = Outcome::Changed;
            report.differences = std::mem::take(&mut c.differences);
        }
    }
    for d in &mut report.differences {
        let key = (d.step, d.field.clone());
        d.baseline_value = report.baseline.displayed.remove(&key);
        d.candidate_value = c.displayed.remove(&key);
    }
    report.candidate = Some(c);
    Ok(report)
}
