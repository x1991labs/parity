//! Local nominations can add corroborated scalar observations. They contain no
//! executable operations, variable bindings, values or comparison exceptions.
use super::*;
use std::collections::BTreeSet;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    observations: Vec<Nomination>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Nomination {
    step: usize,
    fields: Vec<String>,
}

pub(super) type Pending = BTreeMap<usize, Vec<String>>;

pub(super) fn parse(input: Option<&[u8]>, redactor: &Redactor) -> Result<Pending, &'static str> {
    let mut result = Pending::new();
    let Some(bytes) = input else { return Ok(result) };
    if bytes.len() > 16384 {
        return Err("Field nominations exceed 16 KiB.");
    }
    let input: Input =
        serde_json::from_slice(bytes).map_err(|_| "Supply JSON observations with one-based recorded GET steps and field pointers.")?;
    let count: usize = input.observations.iter().map(|n| n.fields.len()).sum();
    if !(1..=32).contains(&count) {
        return Err("Supply between one and 32 additive field nominations.");
    }
    for row in input.observations {
        let fields: BTreeSet<_> = row.fields.iter().collect();
        if !(1..=MAX_STEPS).contains(&row.step)
            || fields.len() != row.fields.len()
            || fields.is_empty()
            || row.fields.iter().any(|p| !safe_pointer(p, redactor))
            || result.insert(row.step, row.fields).is_some()
        {
            return Err("A field nomination has an invalid or duplicate recorded step or JSON pointer.");
        }
    }
    Ok(result)
}

pub(super) fn safe_pointer(p: &str, redactor: &Redactor) -> bool {
    p.starts_with('/')
        && p.len() <= 256
        && redactor.text(p) == p
        && p[1..].split('/').all(|part| {
            !part.is_empty()
                && !part.chars().any(char::is_control)
                && !redactor.is_sensitive_field(&part.replace("~1", "/").replace("~0", "~"))
                && !part.as_bytes().windows(2).any(|w| w[0] == b'~' && !matches!(w[1], b'0' | b'1'))
                && !part.ends_with('~')
        })
}

pub(super) fn valid_witness(plan: &Proposal, step: usize, witness: &Witness, redactor: &Redactor) -> bool {
    if witness.nominated.is_empty() {
        return true;
    }
    let unique: BTreeSet<_> = witness.nominated.iter().collect();
    if unique.len() != witness.nominated.len()
        || unique.len() > 32
        || !plan
            .hypotheses_sha256
            .as_ref()
            .is_some_and(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
    {
        return false;
    }
    unique.into_iter().all(|p| {
        let consumes = |source: &Source| source.step == step && source.pointer == *p;
        safe_pointer(p, redactor)
            && !witness.identity.contains_key(p)
            && matches!(witness.fields.get(p), Some(Expected::Literal(_)))
            && !plan.steps.iter().any(|op| {
                op.bindings.values().chain(op.query_bindings.values()).any(consumes)
                    || op.path.iter().any(|segment| match segment {
                        Segment::From(src) | Segment::Decorated { source: src, .. } => consumes(src),
                        Segment::Text(_) => false,
                    })
            })
    })
}

fn kind(value: &Value) -> Option<&'static str> {
    match value {
        Value::Bool(_) => Some("boolean"),
        Value::String(_) => Some("string"),
        Value::Number(_) => Some("number"),
        _ => None,
    }
}

pub(super) struct Changes<'a> {
    before: &'a Value,
    after: &'a Value,
    safe_before: Value,
    safe_after: Value,
}

impl<'a> Changes<'a> {
    pub(super) fn new(before: &'a Value, after: &'a Value, redactor: &Redactor) -> Self {
        Self {
            before,
            after,
            safe_before: redactor.body(before),
            safe_after: redactor.body(after),
        }
    }

    pub(super) fn observation(&self, p: &str, redactor: &Redactor) -> Option<(&'a Value, &'a Value)> {
        let (a, b) = (self.before.pointer(p)?, self.after.pointer(p)?);
        (safe_pointer(p, redactor)
            && a != b
            && kind(a).is_some()
            && kind(a) == kind(b)
            && self.safe_before.pointer(p) == Some(a)
            && self.safe_after.pointer(p) == Some(b))
        .then_some((a, b))
    }
}

/// A local, value-free projection. The caller chooses whether to share it and
/// may supply domain wording independently. Omit arbitrary dynamic key names.
pub fn candidates(bytes: &[u8], redactor: &Redactor) -> Result<Value, &'static str> {
    let rows = super::learn::parse(bytes, redactor)?;
    let entities = super::learn::entities(&rows)?;
    let mut observations = vec![];
    for (i, current) in rows.iter().enumerate().filter(|(_, r)| r.method == "GET") {
        let Some(entity) = entities.iter().find(|e| e.birth < i && e.item(current)) else {
            continue;
        };
        let Some(prior) = (entity.birth + 1..i)
            .rev()
            .find(|n| rows[*n].method == "GET" && super::learn::same_target(&rows[*n], current))
        else {
            continue;
        };
        if (prior + 1..i)
            .filter(|n| super::learn::owns_write(*n, &rows, entity, &entities))
            .count()
            != 1
        {
            continue;
        }
        let changes = Changes::new(&rows[prior].output, &current.output, redactor);
        let mut fields = vec![];
        for p in leaves(&current.output)?.keys() {
            if *p == entity.identity_pointer
                || !p
                    .split('/')
                    .skip(1)
                    .all(|part| part.len() <= 64 && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))
            {
                continue;
            }
            if let Some((_, v)) = changes.observation(p, redactor) {
                fields.push(serde_json::json!({"field":p,"type":kind(v)}));
            }
        }
        if !fields.is_empty() {
            observations.push(serde_json::json!({"step":i+1,"changed_fields":fields}));
        }
    }
    Ok(serde_json::json!({"observations":observations}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn input_can_name_fields_only_once_and_never_an_operation_or_sensitive_path() {
        let r = Redactor::new(&Default::default(), &[]).unwrap();
        for row in [
            json!({"step":0,"fields":["/amount"]}),
            json!({"step":1,"fields":["/amount","/amount"]}),
            json!({"step":2,"fields":["/profile/password"]}),
            json!({"step":1,"fields":["/amount~2"]}),
            json!({"step":3,"fields":["/amount"],"method":"PATCH"}),
        ] {
            let input = serde_json::to_vec(&json!({"observations":[row]})).unwrap();
            assert!(parse(Some(&input), &r).is_err());
        }
        assert!(safe_pointer("/a~1b/~0c", &r));
    }

    #[test]
    fn pre_and_post_values_must_both_survive_redaction() {
        let r = Redactor::new(&Default::default(), &["private-known-literal".to_string()]).unwrap();
        let before = json!({"a":"private-known-literal","b":3,"c":1,"d":"old"});
        let after = json!({"a":"public","b":4,"c":1,"d":"private-known-literal"});
        let change = Changes::new(&before, &after, &r);
        assert!(change.observation("/a", &r).is_none());
        assert!(change.observation("/c", &r).is_none());
        assert!(change.observation("/d", &r).is_none());
        assert!(change.observation("/b", &r).is_some());
    }
}

/// Recorded scalar changes outside the verified contract. Their hashes document
/// endpoints, without promoting a field to a business assertion or printing data.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Unverified {
    transitions: Vec<Transition>,
    pub(super) omitted: usize,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Transition {
    before: usize,
    after: usize,
    field: String,
    start_hash: String,
    end_hash: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct GapRead {
    pub(super) stable: bool,
    pub(super) matches_recording: bool,
}
#[derive(Debug, Serialize)]
pub(super) struct ScopeObservation {
    pub(super) step: usize,
    pub(super) field: String,
    pub(super) status: ScopeStatus,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub(super) enum ScopeStatus {
    ObservedEndpointsMatched,
    CandidateEndpointDiverged,
    DifferentCandidateStart,
    BaselineDidNotReproduceRecording,
    RepeatUnstableOrUnavailable,
    Unexercised,
}
impl std::fmt::Display for ScopeStatus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let text = match self {
            Self::ObservedEndpointsMatched => "the observed starting and ending values matched",
            Self::CandidateEndpointDiverged => "the candidate started at the same value and ended at a different stable value",
            Self::DifferentCandidateStart => "the candidate started at a different value",
            Self::BaselineDidNotReproduceRecording => "the baseline did not reproduce the recorded values",
            Self::RepeatUnstableOrUnavailable => "a repeat read was unstable or unavailable",
            Self::Unexercised => "the observation was not exercised",
        };
        f.write_str(text)
    }
}

fn projectable_field(p: &str) -> bool {
    p.split('/')
        .skip(1)
        .all(|part| part.len() <= 64 && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
}

impl Unverified {
    pub(super) fn discover(plan: &Proposal, rows: &[learn::Exchange], redactor: &Redactor) -> Result<Self, &'static str> {
        let mut result = Self::default();
        for (after, op) in plan.steps.iter().enumerate() {
            let Some(w) = op
                .witness
                .as_ref()
                .filter(|w| w.after_mutation && rows[after].recorded_step.is_some())
            else {
                continue;
            };
            let Some(before) = (0..after)
                .rev()
                .find(|i| rows[*i].recorded_step.is_some() && rows[*i].method == "GET" && learn::same_target(&rows[*i], &rows[after]))
            else {
                continue;
            };
            let changes = Changes::new(&rows[before].output, &rows[after].output, redactor);
            for p in leaves(&rows[after].output)?.keys() {
                if w.identity.contains_key(p)
                    || w.fields.contains_key(p)
                    || plan.steps.iter().any(|step| {
                        step.bindings
                            .values()
                            .any(|s| (s.step == before || s.step == after) && s.pointer == *p)
                    })
                {
                    continue;
                }
                let Some((a, b)) = changes.observation(p, redactor) else { continue };
                if result.transitions.len() >= 64 || !projectable_field(p) {
                    result.omitted += 1;
                    continue;
                }
                result.transitions.push(Transition {
                    before,
                    after,
                    field: p.clone(),
                    start_hash: value_hash(a),
                    end_hash: value_hash(b),
                });
            }
        }
        Ok(result)
    }
    pub(super) fn descriptions(&self) -> impl Iterator<Item = String> + '_ {
        self.transitions.iter().map(|g| {
            format!(
                "   Observe {} outside the contract on neutral reads at steps {} and {}.",
                g.field,
                g.before + 1,
                g.after + 1
            )
        })
    }
    pub(super) fn validate(&self, plan: &Proposal, redactor: &Redactor) -> bool {
        self.transitions.len() <= 64
            && self.omitted <= MAX_STEPS * 1024
            && self.transitions.iter().all(|g| {
                g.before < g.after
                    && g.after < plan.steps.len()
                    && g.start_hash != g.end_hash
                    && plan.steps[g.before].subject == plan.steps[g.after].subject
                    && projectable_field(&g.field)
                    && plan.steps[g.before].witness.is_some()
                    && plan.steps[g.after]
                        .witness
                        .as_ref()
                        .is_some_and(|w| w.after_mutation && !w.fields.contains_key(&g.field) && !w.identity.contains_key(&g.field))
                    && safe_pointer(&g.field, redactor)
                    && [&g.start_hash, &g.end_hash]
                        .iter()
                        .all(|v| v.len() == 64 && v.bytes().all(|c| c.is_ascii_hexdigit()))
            })
    }
    pub(super) fn expected(&self, step: usize) -> BTreeMap<&str, &str> {
        self.transitions
            .iter()
            .filter_map(|g| {
                if g.before == step {
                    Some((g.field.as_str(), g.start_hash.as_str()))
                } else if g.after == step {
                    Some((g.field.as_str(), g.end_hash.as_str()))
                } else {
                    None
                }
            })
            .collect()
    }
    pub(super) fn assess(
        &self,
        learning: &[replay::Observation],
        base: &[replay::Observation],
        candidate: &[replay::Observation],
    ) -> Vec<ScopeObservation> {
        fn point<'a>(reads: &'a [replay::Observation], i: usize, p: &str) -> Option<&'a GapRead> {
            reads.get(i)?.unverified.get(p)
        }
        self.transitions
            .iter()
            .map(|g| {
                let endpoints = [
                    point(learning, g.before, &g.field),
                    point(learning, g.after, &g.field),
                    point(base, g.before, &g.field),
                    point(base, g.after, &g.field),
                    point(candidate, g.before, &g.field),
                    point(candidate, g.after, &g.field),
                ];
                let status = match endpoints {
                    [Some(l0), Some(l1), Some(b0), Some(b1), Some(c0), Some(c1)] => {
                        if ![l0, l1, b0, b1, c0, c1].iter().all(|p| p.stable) {
                            ScopeStatus::RepeatUnstableOrUnavailable
                        } else if ![l0, l1, b0, b1].iter().all(|p| p.matches_recording) {
                            ScopeStatus::BaselineDidNotReproduceRecording
                        } else if !c0.matches_recording {
                            ScopeStatus::DifferentCandidateStart
                        } else if !c1.matches_recording {
                            ScopeStatus::CandidateEndpointDiverged
                        } else {
                            ScopeStatus::ObservedEndpointsMatched
                        }
                    }
                    _ => ScopeStatus::Unexercised,
                };
                ScopeObservation {
                    step: g.after + 1,
                    field: g.field.clone(),
                    status,
                }
            })
            .collect()
    }
}
