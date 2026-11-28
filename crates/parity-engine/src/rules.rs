//! Rules a person approved, and rules the engine proposes.
//!
//! Some differences between two environments say nothing about the code: a value that is new on
//! every request, a secret each environment issued for itself, a clock a second apart. The
//! engine does not decide that on anyone's behalf. A difference of that kind is reported,
//! with what the evidence is, and with a **proposed rule**: one operation, one location, one
//! stated way of comparing. Nothing changes until a person accepts the rule. An accepted rule
//! lives in a file in the project, is applied on later runs, and is counted every time it
//! decides something.
//!
//! A rule never widens: it names the operation and the path it applies to, and at that place
//! it replaces "the two values must be equal" by one weaker requirement that is still checked.

use crate::jsonpath::JsonPath;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

pub const RULES_FILE: &str = "parity.rules.yaml";
pub const RULES_VERSION: u32 = 1;

/// What an approved rule requires at its location, in place of equality.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleKind {
    /// The value is generated afresh by every request. Both sides must have a value of the
    /// same JSON type; a missing, null or differently typed value is still a difference.
    Volatile,
    /// Each environment issues its own secret. As `volatile`: present on both sides, same type.
    Secret,
    /// Two timestamps taken by two clocks for the same request. Both must be valid RFC 3339
    /// timestamps no more than `seconds` apart.
    Clock,
    /// Each environment's own record of when something happened to its own copy of a
    /// resource. Both must be valid RFC 3339 timestamps; how far apart is not compared.
    RecordedTime,
    /// The order of the list is not part of the contract. Its elements are still compared.
    Unordered,
    /// What identifies a resource in every environment: a declared natural key.
    NaturalKey,
}

impl RuleKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            RuleKind::Volatile => "volatile",
            RuleKind::Secret => "secret",
            RuleKind::Clock => "clock",
            RuleKind::RecordedTime => "recorded_time",
            RuleKind::Unordered => "unordered",
            RuleKind::NaturalKey => "natural_key",
        }
    }

    /// What is still checked where the rule applies, in words.
    pub fn semantics(&self, rule: &Rule) -> String {
        match self {
            RuleKind::Volatile => "Both sides must have a value of the same JSON type here. The values themselves are not compared. A value that is missing, null or of another type on one side is still a difference.".to_string(),
            RuleKind::Secret => "Both sides must have a secret of the same JSON type here. The secrets themselves are not compared, and are redacted from every report whether or not this rule exists. A secret that is missing, null or of another type on one side is still a difference.".to_string(),
            RuleKind::Clock => format!(
                "Both sides must have a valid RFC 3339 timestamp here, no more than {} seconds apart. Anything else is still a difference.",
                rule.seconds.unwrap_or(60)
            ),
            RuleKind::RecordedTime => "Both sides must have a valid RFC 3339 timestamp here. How far apart the two are is not compared: a time that is wrong but well formed will not be noticed at this location.".to_string(),
            RuleKind::Unordered => "The list here is compared as a set: the same elements must be present on both sides, in any order. A missing, extra or changed element is still a difference.".to_string(),
            RuleKind::NaturalKey => format!(
                "Resources listed by `{}` are the same resource in both environments when their {} is equal. Their identifiers may then differ, and are compared through that pairing: a reference to a different resource is still a difference.",
                rule.operation,
                rule.key.iter().map(|k| format!("`{k}`")).collect::<Vec<_>>().join(" and ")
            ),
        }
    }

    /// Whether a rule of this kind can hide a difference in behaviour, as opposed to one that
    /// cannot be about behaviour at all. Shown when the rule is reviewed.
    pub fn caution(&self) -> &'static str {
        match self {
            RuleKind::Volatile => "If this value is not really generated per request, a change in it will no longer be reported.",
            RuleKind::Secret => "A secret that changes format without changing type will not be reported.",
            RuleKind::Clock => "A timestamp that is wrong by less than the allowance will not be reported.",
            RuleKind::RecordedTime => "A timestamp the application computes (an expiry, a schedule) must not be given this rule: a wrong value would not be reported.",
            RuleKind::Unordered => "If clients rely on the order, a change of order will no longer be reported.",
            RuleKind::NaturalKey => "If the key is not unique, or not stable, different resources will be compared with each other.",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rule {
    /// Derived from the kind, the operation and the path. The same proposal has the same
    /// identifier on every run and on every machine.
    pub id: String,
    pub kind: RuleKind,
    /// The operation it applies to, as the report names it: `GET /users/{id}`, or the name
    /// of a step. For `natural_key`, the request that lists the resource.
    pub operation: String,
    /// Where in the response body, as a JSONPath. Array positions are written `[*]`.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub path: String,
    /// `clock`: the allowance.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seconds: Option<u64>,
    /// `natural_key`: the resource's name and the members that identify it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub key: Vec<String>,
    /// Why it was proposed: the evidence at the time.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub evidence: String,
    /// When it was accepted or rejected (a date).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decided: Option<String>,
}

impl Rule {
    pub fn new(kind: RuleKind, operation: &str, path: &str) -> Rule {
        Rule {
            id: rule_id(kind, operation, path, &[]),
            kind,
            operation: operation.to_string(),
            path: path.to_string(),
            seconds: None,
            resource: None,
            key: Vec::new(),
            evidence: String::new(),
            decided: None,
        }
    }

    pub fn natural_key(resource: &str, request: &str, key: &[String]) -> Rule {
        Rule {
            id: rule_id(RuleKind::NaturalKey, request, "", key),
            kind: RuleKind::NaturalKey,
            operation: request.to_string(),
            path: String::new(),
            seconds: None,
            resource: Some(resource.to_string()),
            key: key.to_vec(),
            evidence: String::new(),
            decided: None,
        }
    }

    pub fn scope(&self) -> String {
        match self.kind {
            RuleKind::NaturalKey => format!("resources listed by `{}`", self.operation),
            _ => format!("`{}` in the answer to `{}`", self.path, self.operation),
        }
    }
}

pub fn rule_id(kind: RuleKind, operation: &str, path: &str, key: &[String]) -> String {
    let digest = Sha256::digest(format!("{}\u{1f}{operation}\u{1f}{path}\u{1f}{}", kind.as_str(), key.join(",")).as_bytes());
    format!("r-{}", hex::encode(&digest[..4]))
}

/// The rules file: what was accepted, and what was looked at and refused (so that it is not
/// proposed again on every run).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuleFile {
    #[serde(default = "version")]
    pub version: u32,
    #[serde(default)]
    pub rules: Vec<Rule>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub rejected: Vec<Rule>,
}

fn version() -> u32 {
    RULES_VERSION
}

const HEADER: &str = "# Comparison rules approved for this project. Each one replaces \"the two values must be\n# equal\" at one location of one operation by a weaker requirement that is still checked.\n# Written by `parity rules accept`; review with `parity rules`, remove with `parity rules remove`.\n# Reference: https://parity.x1991labs.com/docs/rules\n";

impl RuleFile {
    pub fn load(path: &Path) -> Result<RuleFile, String> {
        match std::fs::read_to_string(path) {
            Ok(text) => {
                let file: RuleFile = serde_yaml_ng::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))?;
                if file.version != RULES_VERSION {
                    return Err(format!(
                        "{}: unsupported rules version {} (expected {RULES_VERSION})",
                        path.display(),
                        file.version
                    ));
                }
                for rule in file.rules.iter().chain(&file.rejected) {
                    if rule.kind != RuleKind::NaturalKey {
                        JsonPath::parse(&rule.path).map_err(|e| format!("{}: rule {}: {e}", path.display(), rule.id))?;
                    } else if rule.key.is_empty() {
                        return Err(format!(
                            "{}: rule {}: a natural key needs at least one member",
                            path.display(),
                            rule.id
                        ));
                    }
                    if rule.operation.trim().is_empty() || rule.operation.contains('*') {
                        return Err(format!(
                            "{}: rule {}: `operation` must name one operation; a rule does not apply to several",
                            path.display(),
                            rule.id
                        ));
                    }
                }
                Ok(file)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(RuleFile {
                version: RULES_VERSION,
                ..RuleFile::default()
            }),
            Err(e) => Err(format!("cannot read {}: {e}", path.display())),
        }
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        let mut sorted = self.clone();
        sorted.version = RULES_VERSION;
        // A stable order, so that a change to the file is a change to a rule.
        sorted
            .rules
            .sort_by(|a, b| (&a.operation, &a.path, a.kind.as_str()).cmp(&(&b.operation, &b.path, b.kind.as_str())));
        sorted
            .rejected
            .sort_by(|a, b| (&a.operation, &a.path, a.kind.as_str()).cmp(&(&b.operation, &b.path, b.kind.as_str())));
        let body = serde_yaml_ng::to_string(&sorted).map_err(|e| e.to_string())?;
        std::fs::write(path, format!("{HEADER}{body}")).map_err(|e| format!("cannot write {}: {e}", path.display()))
    }

    pub fn accepted(&self, id: &str) -> bool {
        self.rules.iter().any(|r| r.id == id)
    }
    pub fn was_rejected(&self, id: &str) -> bool {
        self.rejected.iter().any(|r| r.id == id)
    }
}

/// Where the rules file of a project is.
pub fn rules_path(base_dir: &Path, configured: Option<&str>) -> PathBuf {
    match configured {
        Some(path) if Path::new(path).is_absolute() => PathBuf::from(path),
        Some(path) => base_dir.join(path),
        None => base_dir.join(RULES_FILE),
    }
}

/// A rule the engine proposes, with what it would change.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Suggestion {
    pub rule: Rule,
    /// What would still be checked.
    pub semantics: String,
    /// What the rule could hide.
    pub caution: String,
    /// Differences in this run that the rule would settle.
    pub differences: usize,
    /// Scenarios those differences are in.
    pub scenarios: Vec<String>,
    /// Of those, the scenarios that would have nothing left to report.
    pub would_settle: usize,
    /// One pair of values the rule would treat as equivalent (redacted where the report is).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub example: Option<(serde_json::Value, serde_json::Value)>,
}

/// An approved rule, as applied in one run.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppliedRule {
    pub id: String,
    pub kind: RuleKind,
    pub operation: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub path: String,
    /// Compared values this rule decided in this run. Zero means it matched nothing: the
    /// operation or the location it names may no longer exist.
    pub applied: usize,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifiers_are_stable_and_scoped() {
        let a = Rule::new(RuleKind::Volatile, "GET /health", "$.uptime_ms");
        assert_eq!(a.id, Rule::new(RuleKind::Volatile, "GET /health", "$.uptime_ms").id);
        assert_ne!(a.id, Rule::new(RuleKind::Volatile, "GET /status", "$.uptime_ms").id);
        assert_ne!(a.id, Rule::new(RuleKind::Clock, "GET /health", "$.uptime_ms").id);
        assert!(a.id.starts_with("r-") && a.id.len() == 10);
    }

    #[test]
    fn a_rule_file_round_trips_and_refuses_a_rule_for_several_operations() {
        let dir = std::env::temp_dir().join(format!("parity-rules-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(RULES_FILE);
        let mut file = RuleFile::load(&path).unwrap();
        assert!(file.rules.is_empty());
        let mut rule = Rule::new(RuleKind::Clock, "GET /orders/{id}", "$.updated_at");
        rule.seconds = Some(60);
        rule.decided = Some("2026-11-28".into());
        file.rules.push(rule.clone());
        file.save(&path).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.starts_with("# Comparison rules approved"));
        assert_eq!(RuleFile::load(&path).unwrap().rules, vec![rule]);

        std::fs::write(
            &path,
            "version: 1\nrules:\n  - { id: r-1, kind: volatile, operation: \"GET *\", path: \"$.x\" }\n",
        )
        .unwrap();
        assert!(RuleFile::load(&path).unwrap_err().contains("must name one operation"));
        std::fs::write(
            &path,
            "version: 1\nrules:\n  - { id: r-1, kind: volatile, operation: \"GET /x\", path: \"$..[\" }\n",
        )
        .unwrap();
        assert!(RuleFile::load(&path).is_err());
    }
}
