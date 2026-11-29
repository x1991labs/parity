//! Baseline-proven, versioned PocketBase record transitions. The executor has a
//! fixed instruction set. Schema and application data never supply HTTP actions.
mod execute;
pub use execute::{compare, prove, Outcome, ProofReport};

use crate::redact::Redactor;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

const VERSION: &str = "parity.pocketbase-transition/v1";
const RESET: &str = "Restore disposable copies before replay. The side-local test record must be absent and exactly one related row must match the selector.";
const SCOPE: &str = "One created record, its selected relation, initial and final state and retained test text. Other records, fields, headers and timestamps are unexercised.";

fn digest(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

fn identifier(s: &str) -> bool {
    s.len() <= 64 && s.starts_with(|c: char| c.is_ascii_alphabetic()) && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Goal {
    collection: String,
    to: String,
    related: BTreeMap<String, Value>,
}

#[derive(Deserialize)]
struct Collection {
    id: String,
    name: String,
    #[serde(rename = "type")]
    kind: String,
    fields: Vec<Field>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Field {
    name: String,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    primary_key: bool,
    #[serde(default)]
    required: bool,
    #[serde(default)]
    hidden: bool,
    #[serde(default)]
    max_select: usize,
    #[serde(default)]
    values: Vec<String>,
    #[serde(default)]
    collection_id: String,
}

fn only<T>(mut matches: impl Iterator<Item = T>, reason: &'static str) -> Result<T, &'static str> {
    let item = matches.next().ok_or(reason)?;
    matches.next().is_none().then_some(item).ok_or(reason)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Plan {
    collection: String,
    related_collection: String,
    relation: String,
    state: String,
    from: String,
    to: String,
    related: BTreeMap<String, Value>,
    text_fields: Vec<String>,
}

impl Plan {
    fn validate(&self, redactor: &Redactor) -> Result<(), &'static str> {
        let names = [&self.collection, &self.related_collection, &self.relation, &self.state];
        if names
            .into_iter()
            .chain(&self.text_fields)
            .chain(self.related.keys())
            .any(|s| !identifier(s) || redactor.is_sensitive_field(s) || redactor.text(s) != *s)
        {
            return Err("Use non-sensitive collection and field names supported by the schema adapter.");
        }
        let field_names: BTreeSet<_> = self
            .text_fields
            .iter()
            .chain([&self.relation, &self.state])
            .map(String::as_str)
            .collect();
        if field_names.len() != self.text_fields.len() + 2
            || field_names
                .iter()
                .any(|k| matches!(*k, "id" | "expand" | "collectionId" | "collectionName"))
            || self.collection == self.related_collection
            || self.related.is_empty()
            || self
                .related
                .keys()
                .any(|k| matches!(k.as_str(), "id" | "expand" | "collectionId" | "collectionName"))
            || !self.related.values().any(Value::is_string)
            || self.related.values().any(|v| {
                !v.is_boolean()
                    && !v
                        .as_str()
                        .is_some_and(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control))
            })
            || self.from == self.to
            || [&self.from, &self.to]
                .iter()
                .any(|s| s.is_empty() || s.len() > 128 || s.chars().any(char::is_control))
        {
            return Err("The contract requires distinct roles, two distinct states and a business selector containing a text key.");
        }
        let mut values = serde_json::to_value(&self.related).unwrap();
        for state in [&self.from, &self.to] {
            values[&self.state] = json!(state);
            if redactor.body(&values) != values
                || redactor.body(&json!({"expand": {&self.relation: &self.related}})) != json!({"expand": {&self.relation: &self.related}})
            {
                return Err("The contract contains values covered by project redaction. Use synthetic test data.");
            }
        }
        Ok(())
    }

    pub fn infer(schema: &[u8], intent: &[u8], redactor: &Redactor) -> Result<Self, &'static str> {
        let collections: Vec<Collection> =
            serde_json::from_slice(schema).map_err(|_| "Expected a PocketBase collection export (JSON array).")?;
        let goal: Goal = serde_json::from_slice(intent).map_err(|_| "Expected a JSON goal with collection, to and related.")?;
        let subject = only(
            collections.iter().filter(|c| c.name == goal.collection),
            "The goal must name one exported collection.",
        )?;
        let relation = only(
            subject
                .fields
                .iter()
                .filter(|f| f.kind == "relation" && f.required && f.max_select == 1),
            "Expected one required single relation.",
        )?;
        let target = only(
            collections.iter().filter(|c| c.id == relation.collection_id),
            "The related collection must be present and unique.",
        )?;
        for c in [subject, target] {
            let fields: BTreeSet<_> = c.fields.iter().map(|f| &f.name).collect();
            if c.kind != "base"
                || fields.len() != c.fields.len()
                || only(c.fields.iter().filter(|f| f.primary_key), "Missing unique primary key.")?.name != "id"
            {
                return Err("Expected a base collection with a declared id primary key and unique field names.");
            }
        }
        for (name, value) in &goal.related {
            if !target.fields.iter().any(|f| {
                f.name == *name && !f.hidden && matches!((f.kind.as_str(), value), ("bool", Value::Bool(_)) | ("text", Value::String(_)))
            }) {
                return Err("A business selector must name a visible text or boolean field on the declared relation.");
            }
        }
        let state = only(
            subject
                .fields
                .iter()
                .filter(|f| f.kind == "select" && f.required && f.max_select == 1 && f.values.iter().any(|v| v == &goal.to)),
            "The destination must select one required state field.",
        )?;
        if state.values.len() != 2 || state.hidden || relation.hidden {
            return Err("Expected two declared states and an observable relation.");
        }
        let from = only(
            state.values.iter().filter(|v| *v != &goal.to),
            "Cannot infer a single initial state.",
        )?;
        let mut text_fields = vec![];
        for f in subject
            .fields
            .iter()
            .filter(|f| f.required && !f.primary_key && f.name != relation.name && f.name != state.name)
        {
            if f.kind != "text" || f.hidden {
                return Err("A required creation field needs additional context.");
            }
            text_fields.push(f.name.clone());
        }
        text_fields.sort();
        let p = Self {
            collection: subject.name.clone(),
            related_collection: target.name.clone(),
            relation: relation.name.clone(),
            state: state.name.clone(),
            from: from.clone(),
            to: goal.to,
            related: goal.related,
            text_fields,
        };
        p.validate(redactor)?;
        Ok(p)
    }
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Receipt {
    stage: String,
    status: u16,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Frozen {
    version: String,
    reset: String,
    scope: String,
    plan: Plan,
    instructions: Value,
    schema_sha256: String,
    goal_sha256: String,
    baseline_receipts: Vec<Receipt>,
    sha256: String,
}

impl Frozen {
    fn compile(plan: Plan, schema: &[u8], goal: &[u8], receipts: Vec<Receipt>) -> Self {
        let mut recipe = Self {
            version: VERSION.into(),
            reset: RESET.into(),
            scope: SCOPE.into(),
            instructions: execute::instructions(&plan),
            plan,
            schema_sha256: digest(schema),
            goal_sha256: digest(goal),
            baseline_receipts: receipts,
            sha256: String::new(),
        };
        recipe.sha256 = recipe.checksum();
        recipe
    }

    fn checksum(&self) -> String {
        digest(
            &serde_json::to_vec(&(
                &self.version,
                &self.reset,
                &self.scope,
                &self.plan,
                &self.instructions,
                &self.schema_sha256,
                &self.goal_sha256,
                &self.baseline_receipts,
            ))
            .unwrap(),
        )
    }

    pub fn open(bytes: &[u8], redactor: &Redactor) -> Result<Self, &'static str> {
        let recipe: Self = serde_json::from_slice(bytes).map_err(|_| "Invalid frozen recipe.")?;
        recipe.plan.validate(redactor)?;
        if recipe.version != VERSION
            || recipe.reset != RESET
            || recipe.scope != SCOPE
            || recipe.sha256 != recipe.checksum()
            || recipe.instructions != execute::instructions(&recipe.plan)
            || !execute::complete_trace(&recipe.baseline_receipts)
        {
            return Err("Recipe version, digest, instructions or baseline proof are invalid. Learn it again on a fresh baseline.");
        }
        Ok(recipe)
    }
}
