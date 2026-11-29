use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Operation {
    pub id: String,
    pub title: String,
    pub method: String,
    pub path: String,
    pub status: u16,
    pub inputs: BTreeMap<String, Input>,
    pub outputs: BTreeMap<String, Output>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Location {
    Path,
    Body,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Input {
    pub location: Location,
    pub title: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Output {
    pub path: String,
    pub title: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Proposal {
    pub steps: Vec<ProposedStep>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProposedStep {
    pub operation: String,
    pub bindings: BTreeMap<String, Reference>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Reference {
    pub step: usize,
    pub output: String,
}
