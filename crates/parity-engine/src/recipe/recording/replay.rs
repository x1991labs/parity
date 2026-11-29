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
}

#[derive(Debug, Serialize)]
struct Difference {
    step: usize,
    field: String,
    reason: &'static str,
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
    fn request(&self, op: &Operation, history: &[Reply], i: usize, override_id: Option<(usize, &str)>) -> Result<PreparedRequest, Stop> {
        let err = || stop(Outcome::Inconclusive, i, "A side-local input has no corroborated, usable value.");
        let (base, creds) = split_credentials(&self.env.url);
        let mut url = Url::parse(&base).map_err(|_| err())?;
        {
            let mut segments = url.path_segments_mut().map_err(|_| err())?;
            segments.pop_if_empty();
            for (pos, p) in op.path.iter().enumerate() {
                let value = if let Some((_, key)) = override_id.filter(|(n, _)| *n == pos) {
                    key.to_owned()
                } else {
                    match p {
                        Segment::Text(t) => t.clone(),
                        Segment::From(b) => get(b, history).and_then(as_segment).ok_or_else(err)?,
                    }
                };
                if !safe_segment(&value) {
                    return Err(err());
                }
                segments.push(&value);
            }
        }
        if !self.env.query.is_empty() || !op.query.is_empty() {
            url.query_pairs_mut().extend_pairs(&self.env.query).extend_pairs(&op.query);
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
        let mut history: Vec<Reply> = vec![];
        let mut conditional = vec![];
        for (i, op) in self.plan.steps.iter().enumerate() {
            for g in self.plan.guards.iter().filter(|g| g.write == i) {
                let item = &self.plan.steps[g.item_read];
                let req = self.request(item, &history, i, Some((item.path.len() - 1, &g.recorded_key)))?;
                let pre = self.send(&req, i).await?;
                if !(matches!(pre.status, 404 | 410)
                    || (!g.fixed
                        && pre.status == 200
                        && g.marker
                            .as_ref()
                            .is_some_and(|marker| leaves(&pre.body).is_ok_and(|m| m.values().all(|v| value_hash(v) != *marker)))
                        && pre.body.is_object()))
                {
                    return Err(stop(
                        Outcome::PreconditionFailed,
                        i,
                        "The recorded test address is occupied or its starting state is unobservable. Restore the fixture.",
                    ));
                }
            }
            let req = self.request(op, &history, i, None)?;
            let reply = self.send(&req, i).await?;
            let mut observation = Observation {
                step: i + 1,
                status: reply.status,
                identity_verified: false,
                checked_fields: vec![],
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
                for (ptr, expected) in &w.fields {
                    observation.checked_fields.push(ptr.clone());
                    if !agrees(ptr, expected) {
                        e.differences.push(Difference {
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
                    let sibling = if current.bytes().all(|b| b.is_ascii_digit()) {
                        if current == "2" {
                            "3".into()
                        } else {
                            "2".into()
                        }
                    } else {
                        let tail = digest(current.as_bytes());
                        format!("{}{}", &tail[..8], &tail[8..24])
                    };
                    let other = self.request(op, &history, i, Some((op.path.len() - 1, &sibling)))?;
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
            if learning && (!op.bindings.is_empty() || op.if_match.is_some()) {
                conditional.push((i, req));
            }
            e.observations.push(observation);
            history.push(reply);
        }
        if learning {
            for (i, request) in conditional {
                let retry = self.send(&request, i).await?;
                if !matches!(retry.status, 409 | 412) {
                    return Err(stop(
                        Outcome::Inconclusive,
                        i,
                        "The service did not reject replay of the stale conditional write. Its binding is unproved.",
                    ));
                }
                e.rejected_stale_requests.push(i + 1);
            }
        }
        Ok(())
    }

    async fn collection_snapshots(&self) -> Result<Vec<(u16, String)>, Stop> {
        let mut snapshots = vec![];
        for guard in &self.plan.guards {
            let op = &self.plan.steps[guard.write];
            if op.path.iter().any(|p| matches!(p, Segment::From(_))) {
                continue;
            }
            let mut collection = op.clone();
            collection.method = "GET".into();
            collection.body = None;
            collection.bindings.clear();
            collection.if_match = None;
            let prepared = self.request(&collection, &[], guard.write, None)?;
            let r = self.send(&prepared, guard.write).await?;
            snapshots.push((r.status, value_hash(&r.body)));
        }
        Ok(snapshots)
    }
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
        if !env.query.is_empty() {
            return Err("Use headers for credentials. Environment query overrides are unsupported for recorded requests.");
        }
        urls.push(split_credentials(url.as_str()).0.trim_end_matches('/').to_owned());
    }
    if paired && urls[0] == urls[1] {
        return Err("Use two distinct disposable copies.");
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

pub async fn learn<T: Transport>(config: &Config, tx: &T, bytes: &[u8], redactor: &Redactor) -> Result<Frozen, (i32, String)> {
    let plan = propose(bytes, redactor).map_err(|s| (exit::INCONCLUSIVE, s.into()))?;
    environments(config, &plan, false).map_err(|s| (exit::CONFIG, s.into()))?;
    let run = Run {
        env: &config.environments.baseline,
        config,
        tx,
        side: Side::Baseline,
        plan: &plan,
    };
    let mut proof = Evidence::default();
    run.observe(&mut proof, true)
        .await
        .map_err(|s| (s.outcome.code(), format!("Baseline step {}. {}", s.step, s.reason)))?;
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
        scope: "Only the listed item readbacks and fields were verified. Restore disposable copies before replay.",
        baseline: Evidence::default(),
        candidate: None,
        differences: vec![],
    };
    let pre = match candidate.collection_snapshots().await {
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
        report.outcome = s.outcome;
        report.baseline.stopped = Some(s);
        return Ok(report);
    }
    if !report.baseline.differences.is_empty() {
        report.outcome = Outcome::Inconclusive;
        return Ok(report);
    }
    let mut c = Evidence::default();
    let observed = match candidate.collection_snapshots().await {
        Ok(post) if post == pre => candidate.observe(&mut c, false).await,
        Ok(_) => Err(stop(
            Outcome::PreconditionFailed,
            0,
            "Candidate state changed while only baseline writes were authorized. Check isolation and reset.",
        )),
        Err(s) => Err(s),
    };
    match observed {
        Err(s) => {
            report.outcome = s.outcome;
            c.stopped = Some(s);
        }
        Ok(()) if c.differences.is_empty() => report.outcome = Outcome::Equivalent,
        Ok(()) => {
            report.outcome = Outcome::Changed;
            report.differences = std::mem::take(&mut c.differences);
        }
    }
    report.candidate = Some(c);
    Ok(report)
}
