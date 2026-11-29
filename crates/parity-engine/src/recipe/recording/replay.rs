mod condition;
mod creation;
use super::*;
use crate::config::{Config, Environment};
use crate::report::exit;
use crate::runner::{environment_headers, set_header, split_credentials};
use crate::transport::{PreparedRequest, Side, Transport};
use creation::BeforeCreation;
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
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(super) unverified: BTreeMap<String, hypotheses::GapRead>,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    unverified_observations: Option<Vec<hypotheses::ScopeObservation>>,
    unlisted_observed_changes: usize,
}

impl Report {
    pub fn require_consistent_observations(&mut self) -> Result<(), &'static str> {
        let gaps = self
            .unverified_observations
            .as_ref()
            .ok_or("Relearn this recipe to check observations outside the contract.")?;
        if self.outcome == Outcome::Equivalent && gaps.iter().any(|g| g.status == hypotheses::ScopeStatus::CandidateEndpointDiverged) {
            self.outcome = Outcome::Inconclusive;
        }
        Ok(())
    }
}
impl fmt::Display for Report {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.outcome == Outcome::Equivalent && self.unverified_observations.as_ref().is_some_and(|g| !g.is_empty()) {
            writeln!(f, "Verified contract matched for the recorded workflow.")?;
        } else {
            writeln!(f, "{:?}  recorded workflow", self.outcome)?;
        }
        if let Some(fields) = &self.unverified_observations {
            for item in fields {
                writeln!(
                    f,
                    "Outside the verified contract at step {} field {} ({})",
                    item.step, item.field, item.status
                )?;
            }
        }
        if self.unlisted_observed_changes > 0 {
            writeln!(
                f,
                "{} further changed fields fell outside the bounded field projection.",
                self.unlisted_observed_changes
            )?;
        }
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

    async fn observe(&self, e: &mut Evidence, learning: bool) -> Result<(), Stop> {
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
        let mut known_neighbors: BTreeMap<usize, String> = BTreeMap::new();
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
            self.challenge_condition(i, &req, &history, e).await?;
            let reply = self.send(&req, i).await?;
            if reply.status == op.status {
                if let Some(g) = guard {
                    let actual = match &g.acknowledgement {
                        Some(b) => reply.body.pointer(&b.pointer).and_then(as_segment),
                        None => Some(g.recorded_key.clone()),
                    };
                    if learning && !g.echoed_keys.is_empty() && actual.as_deref() == Some(&g.recorded_key) {
                        return Err(stop(
                            Outcome::Inconclusive,
                            i,
                            "A copied ownership field requires an independently issued key different from the recording.",
                        ));
                    }
                    if let Some(BeforeCreation::Complete(keys)) = &before {
                        if let Some(peer) = keys.iter().find(|k| Some(k.as_str()) != actual.as_deref()) {
                            known_neighbors.insert(g.item_read, peer.clone());
                        }
                    }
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
                unverified: BTreeMap::new(),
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
                if let Some(g) = self.plan.guards.iter().find(|g| g.item_read == i) {
                    // Negative control for a handler returning the same successful
                    // object for arbitrary identifiers.
                    let identity = w.identity.keys().next().unwrap();
                    let current = reply.body.pointer(identity).and_then(as_segment).unwrap_or_default();
                    let sibling = known_neighbors.remove(&i).unwrap_or_else(|| neighbor(&current));
                    let other = self.request(op, &history, i, Some((&g.locator, &sibling)))?;
                    let other = self.send(&other, i).await?;
                    let distinguishable = matches!(other.status, 404 | 410)
                        || (other.status == 200
                            && other.body.pointer(identity).and_then(as_segment).as_ref() == Some(&sibling)
                            && w.fields.keys().any(|p| {
                                reply
                                    .body
                                    .pointer(p)
                                    .zip(other.body.pointer(p))
                                    .is_some_and(|(subject, peer)| subject != peer)
                            }));
                    if !distinguishable {
                        e.observations.push(observation);
                        return Err(stop(
                            Outcome::Inconclusive,
                            g.item_read,
                            "A different item address did not establish a distinguishable subject.",
                        ));
                    }
                }
                observation.identity_verified = true;
                let outside = self.plan.unverified.as_ref().map(|g| g.expected(i)).unwrap_or_default();
                if !w.nominated.is_empty() || !outside.is_empty() {
                    let response = self.send(&req, i).await;
                    let repeated = match response {
                        Err(s) if !w.nominated.is_empty() => return Err(s),
                        other => other.ok(),
                    };
                    let same_subject = repeated.as_ref().filter(|again| {
                        again.status == reply.status && w.identity.keys().all(|p| again.body.pointer(p) == reply.body.pointer(p))
                    });
                    if !w.nominated.is_empty()
                        && !same_subject.is_some_and(|again| w.nominated.iter().all(|p| again.body.pointer(p) == reply.body.pointer(p)))
                    {
                        e.observations.push(observation);
                        return Err(stop(
                            Outcome::Inconclusive,
                            i,
                            "The nominated fields or subject changed on a neutral repeat read.",
                        ));
                    }
                    observation.repeated_fields = w.nominated.clone();
                    for (ptr, expected) in outside {
                        let value = reply.body.pointer(ptr);
                        observation.unverified.insert(
                            ptr.to_owned(),
                            hypotheses::GapRead {
                                matches_recording: value.is_some_and(|v| value_hash(v) == expected),
                                stable: same_subject.is_some_and(|again| again.body.pointer(ptr) == value),
                            },
                        );
                    }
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
                if !w.after_mutation && !e.differences.is_empty() && !self.plan.guards.iter().any(|g| g.item_read == i) {
                    e.observations.push(observation);
                    return Err(stop(
                        Outcome::PreconditionFailed,
                        i,
                        "Initial business state differs. Subsequent writes were withheld.",
                    ));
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
                self.challenge_stale(i, &history, e, &mut conditional).await?;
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
}

fn neighbor(key: &str) -> String {
    let hex = key.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-');
    let mut bytes = key.as_bytes().to_vec();
    if let Some(c) = bytes.iter_mut().rev().find(|c| c.is_ascii_alphanumeric()) {
        *c = match *c {
            b'0'..=b'8' => *c + 1,
            b'9' => b'8',
            b'f' if hex => b'e',
            b'F' if hex => b'E',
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
        if plan
            .guards
            .iter()
            .filter_map(|g| g.complete_view.as_ref()?.request.as_ref())
            .any(|r| {
                let parts: Vec<_> = r.path.trim_start_matches('/').split('/').collect();
                !parts.starts_with(&prefix)
            })
        {
            return Err("The inventory must remain within the configured environment path.");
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
    run.observe(&mut proof, true).await.map_err(|s| {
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
        unverified_observations:f.plan.unverified.as_ref().map(|g|g.assess(&f.baseline_observations,&[],&[])),
        unlisted_observed_changes:f.plan.unverified.as_ref().map_or(0,|g|g.omitted),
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
    if let Err(s) = baseline.observe(&mut report.baseline, false).await {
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
        Ok(after) if after == pre => candidate.observe(&mut c, false).await,
        Ok(_) => Err(stop(
            Outcome::PreconditionFailed,
            0,
            "Candidate membership changed during baseline execution. Restore independent copies.",
        )),
        Err(s) => Err(s),
    };
    match observed {
        Err(s) => {
            report.outcome = s.outcome;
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
    if let Some(gaps) = &f.plan.unverified {
        report.unverified_observations = Some(gaps.assess(&f.baseline_observations, &report.baseline.observations, &c.observations));
    }
    for d in &mut report.differences {
        let key = (d.step, d.field.clone());
        d.baseline_value = report.baseline.displayed.remove(&key);
        d.candidate_value = c.displayed.remove(&key);
    }
    report.candidate = Some(c);
    Ok(report)
}
