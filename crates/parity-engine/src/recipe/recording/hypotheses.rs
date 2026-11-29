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
