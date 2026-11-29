//! One recorded journey provides both an operation vocabulary and examples of
//! observational goals. Only baseline replay can promote them to a recipe.
mod learn;
mod replay;

use super::{digest, Outcome};
use crate::redact::Redactor;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub use learn::propose;
pub use replay::{compare, learn, Report};

pub const VERSION: &str = "parity.recorded-transition/v1";
const MAX_STEPS: usize = 48;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Source {
    step: usize,
    pointer: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Segment {
    Text(String),
    From(Source),
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Operation {
    method: String,
    path: Vec<Segment>,
    query: Vec<(String, String)>,
    body: Option<Value>,
    bindings: BTreeMap<String, Source>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    if_match: Option<usize>,
    status: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    witness: Option<Witness>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Expected {
    Literal(String),
    From(Source),
    Absent,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Witness {
    /// A repeated item read is checked against a verified source for its identity.
    identity: BTreeMap<String, Expected>,
    /// Portable business values, each tied to the recording and a separate read.
    fields: BTreeMap<String, Expected>,
    after_mutation: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateGuard {
    write: usize,
    item_read: usize,
    /// True when the recorded write specifies its own address or primary key.
    fixed: bool,
    recorded_key: String,
    /// Related-row presence can also be seen through the collection read.
    marker: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Proposal {
    steps: Vec<Operation>,
    guards: Vec<CreateGuard>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Frozen {
    version: String,
    plan: Proposal,
    recording_sha256: String,
    baseline_observations: Vec<replay::Observation>,
    sha256: String,
}

fn value_hash(v: &Value) -> String {
    digest(&serde_json::to_vec(v).expect("JSON is serializable"))
}

fn safe_segment(s: &str) -> bool {
    !s.is_empty() && s.len() <= 256 && s != "." && s != ".." && s.bytes().all(|c| c.is_ascii_alphanumeric() || b"-._~:@+".contains(&c))
}

fn as_segment(v: &Value) -> Option<String> {
    let s = if let Some(s) = v.as_str() {
        s.to_owned()
    } else if v.is_i64() || v.is_u64() {
        v.to_string()
    } else {
        return None;
    };
    safe_segment(&s).then_some(s)
}

fn pointer_key(k: &str) -> String {
    k.replace('~', "~0").replace('/', "~1")
}

fn leaves(v: &Value) -> Result<BTreeMap<String, Value>, &'static str> {
    fn visit(v: &Value, path: &str, depth: usize, out: &mut BTreeMap<String, Value>) -> Result<(), &'static str> {
        if depth > 20 || out.len() >= 1024 {
            return Err("An observation exceeds the supported depth or field count.");
        }
        match v {
            Value::Object(obj) if !obj.is_empty() => {
                for (k, child) in obj {
                    if k.is_empty() || k.len() > 128 || k.chars().any(char::is_control) {
                        return Err("Unsupported JSON field name.");
                    }
                    visit(child, &format!("{path}/{}", pointer_key(k)), depth + 1, out)?;
                }
            }
            Value::Array(arr) if !arr.is_empty() => {
                for (i, child) in arr.iter().enumerate() {
                    visit(child, &format!("{path}/{i}"), depth + 1, out)?;
                }
            }
            _ => {
                out.insert(path.to_owned(), v.clone());
            }
        }
        Ok(())
    }
    let mut out = BTreeMap::new();
    visit(v, "", 0, &mut out)?;
    Ok(out)
}

impl Frozen {
    fn checksum(&self) -> String {
        digest(&serde_json::to_vec(&(&self.version, &self.plan, &self.recording_sha256, &self.baseline_observations)).unwrap())
    }
    pub fn open(bytes: &[u8], redactor: &Redactor) -> Result<Self, &'static str> {
        let f: Self = serde_json::from_slice(bytes).map_err(|_| "Invalid recorded recipe.")?;
        if f.version != VERSION || f.checksum() != f.sha256 || f.baseline_observations.len() != f.plan.steps.len() {
            return Err("Recipe version, digest or proof is invalid. Learn it again on a disposable baseline.");
        }
        f.plan.validate(redactor)?;
        Ok(f)
    }
}

impl Proposal {
    fn validate(&self, redactor: &Redactor) -> Result<(), &'static str> {
        if self.steps.is_empty()
            || self.steps.len() > MAX_STEPS
            || !self
                .steps
                .iter()
                .any(|s| s.witness.as_ref().is_some_and(|w| w.after_mutation && !w.fields.is_empty()))
        {
            return Err("A recipe requires a bounded journey with an independently observable transition.");
        }
        for (i, s) in self.steps.iter().enumerate() {
            if !matches!(s.method.as_str(), "POST" | "PUT" | "PATCH" | "GET")
                || !(200..300).contains(&s.status)
                || s.path.is_empty()
                || s.path.iter().any(|p| match p {
                    Segment::Text(t) => !safe_segment(t) || redactor.text(t) != *t,
                    Segment::From(b) => b.step >= i,
                })
                || s.bindings.values().any(|b| b.step >= i)
                || s.if_match.is_some_and(|step| step >= i)
                || s.query.iter().any(|(k, v)| {
                    !safe_segment(k) || redactor.text(v) != *v || redactor.is_sensitive_field(k) || {
                        let mut u = url::Url::parse("https://example.invalid/").unwrap();
                        u.query_pairs_mut().append_pair(k, v);
                        redactor.url(u.as_str()).contains("REDACTED")
                    }
                })
                || s.body.as_ref().is_some_and(|v| redactor.body(v) != *v)
            {
                return Err("Recipe contains an unsupported operation, unresolved source or sensitive request value.");
            }
            if let Some(w) = &s.witness {
                if s.method != "GET"
                    || w.identity.is_empty()
                    || w.identity
                        .values()
                        .chain(w.fields.values())
                        .any(|v| matches!(v,Expected::From(b) if b.step>=i))
                {
                    return Err("Invalid independent witness.");
                }
            }
        }
        if self
            .guards
            .iter()
            .any(|g| g.write >= g.item_read || g.item_read >= self.steps.len() || !safe_segment(&g.recorded_key))
        {
            return Err("Invalid creation precondition.");
        }
        Ok(())
    }
    pub fn description(&self) -> String {
        let mut lines = Vec::new();
        for (i, op) in self.steps.iter().enumerate() {
            if let Some(w) = &op.witness {
                if w.after_mutation {
                    lines.push(format!(
                        "Read {} verifies {}",
                        i + 1,
                        w.fields.keys().cloned().collect::<Vec<_>>().join(", ")
                    ));
                }
            }
        }
        lines.join("\n")
    }
}
