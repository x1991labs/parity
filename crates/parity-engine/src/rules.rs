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
    /// Two times taken by two clocks for the same moment. Both must be times written as text
    /// in the same way (the format the rule records, where it records one), no more than
    /// `seconds` apart. Never settles a number.
    Clock,
    /// Each environment's own record of when something happened to its own copy of a
    /// resource. Both must be times written the same way; how far apart is not compared.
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
                "Both sides must have {} here, written the same way on both sides (the same separator, the same way of giving the zone, nothing added around it), no more than {} seconds apart. Anything else is still a difference: a time further apart, a time written another way, a number, a missing or null value.",
                rule.time_format().unwrap_or("a time written as text in a format the engine reads, the same one on both sides,"),
                rule.seconds.unwrap_or(DEFAULT_CLOCK_SECONDS)
            ),
            RuleKind::RecordedTime => "Both sides must have a time written as text here, in the same format and written the same way. How far apart the two are is not compared: a time that is wrong but well formed will not be noticed at this location.".to_string(),
            RuleKind::Unordered => "The list here is compared as a set: the same elements must be present on both sides, in any order. A missing, extra or changed element is still a difference.".to_string(),
            RuleKind::NaturalKey => format!(
                "Resources listed by `{}` are the same resource in both environments when their {} is equal. Their identifiers may then differ, and are compared through that pairing: a reference to a different resource is still a difference.",
                rule.operation,
                rule.key.iter().map(|k| format!("`{k}`")).collect::<Vec<_>>().join(" and ")
            ),
        }
    }

    /// Kinds that are not proposed, and not accepted from a rules file, unless the
    /// configuration names them under `experimental_rules`. Each of them replaces "equal" by a
    /// requirement that a *different value of the same kind* also satisfies: another request
    /// identifier, another secret, another past time. A regression that produces exactly that
    /// cannot be told from the difference the rule exists to set aside, so these do not meet
    /// the bar for a rule that is on by default (ENGINE_QUALITY.md, H1).
    pub fn experimental(&self) -> bool {
        matches!(self, RuleKind::Volatile | RuleKind::Secret | RuleKind::RecordedTime)
    }

    /// A rule about one value, as opposed to a list or a resource.
    pub fn about_a_value(&self) -> bool {
        matches!(
            self,
            RuleKind::Volatile | RuleKind::Secret | RuleKind::Clock | RuleKind::RecordedTime
        )
    }

    /// Exactly which differences the rule sets aside, in words.
    pub fn disregards(&self, rule: &Rule) -> String {
        match self {
            RuleKind::Volatile => format!(
                "Two different values at this location, when both are {}.",
                rule.format.as_deref().map(describe_format).unwrap_or_else(|| "of the same JSON type".to_string())
            ),
            RuleKind::Secret => "Two different secrets of the same JSON type at this location.".to_string(),
            RuleKind::Clock => format!(
                "Two times at this location that are no more than {} seconds apart, when both are {} written the same way.",
                rule.seconds.unwrap_or(DEFAULT_CLOCK_SECONDS),
                rule.time_format().unwrap_or("text in the same time format,")
            ),
            RuleKind::RecordedTime => "Two different times in the same format, written the same way, at this location, however far apart.".to_string(),
            RuleKind::Unordered => "The order of the elements of this list. Nothing about the elements themselves.".to_string(),
            RuleKind::NaturalKey => {
                "That a resource has a different identifier in each environment, wherever that identifier appears. Nothing else about the resource.".to_string()
            }
        }
    }

    /// Whether a rule of this kind can hide a difference in behaviour, as opposed to one that
    /// cannot be about behaviour at all. Shown when the rule is reviewed.
    pub fn caution(&self) -> &'static str {
        match self {
            RuleKind::Volatile => "If this value is not really generated per request, a change in it will no longer be reported.",
            RuleKind::Secret => "A secret that changes format without changing type will not be reported.",
            RuleKind::Clock => "A time that is wrong by less than the allowance will not be reported. Nor will a change in how many digits follow the seconds: that is not compared, because serialisers that drop trailing zeros vary it from one value to the next.",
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
    /// `clock`: the allowance, at most [`MAX_CLOCK_SECONDS`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seconds: Option<u64>,
    /// `natural_key`: the resource's name and the members that identify it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub key: Vec<String>,
    /// `volatile`: the format every observed value had (`uuid`, `hex:32`, `token:22`, …). A value
    /// of another format is still a difference.
    ///
    /// `clock`: the time format the rule was accepted for (`rfc3339`, `date_time`, `rfc2822`,
    /// `epoch_seconds`, …). Times in another format are not settled by it. A rule written
    /// without one settles two times of any one format the engine reads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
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
            format: None,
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
            format: None,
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

    /// `clock`: the format the rule was accepted for, in words.
    fn time_format(&self) -> Option<&'static str> {
        self.format.as_deref().and_then(crate::diff::TimeFormat::describe)
    }
}

/// The allowance a proposed `clock` rule is written with, and that of one written without.
pub const DEFAULT_CLOCK_SECONDS: u64 = 60;
/// The most a `clock` rule (or `comparison.clock_skew_s`) may allow. Two clocks stamping the
/// same moment are seconds apart, minutes on machines that are badly kept. An allowance beyond
/// that no longer says "the same moment": it sets aside any two times, which is what a
/// `recorded_time` rule does, and that kind is switched off for hiding a time that is wrong.
pub const MAX_CLOCK_SECONDS: u64 = 300;

fn describe_format(format: &str) -> String {
    match format.split_once(':') {
        Some(("hex", n)) => format!("{n} hexadecimal characters"),
        Some(("token", n)) => format!("{n} characters of letters, digits, `-` and `_`"),
        _ => match format {
            "uuid" => "UUIDs".to_string(),
            "ulid" => "ULIDs".to_string(),
            other => other.to_string(),
        },
    }
}

/// The format of a generated value, when it has one that a different kind of value would not
/// share: a UUID, a ULID, hexadecimal or URL-safe characters of a fixed length of sixteen or
/// more. `None` for anything else, including numbers, booleans and free text.
pub fn format_of(value: &serde_json::Value) -> Option<String> {
    let text = value.as_str()?;
    match crate::identity::shape(text) {
        Some(crate::identity::Shape::Uuid) => return Some("uuid".to_string()),
        Some(crate::identity::Shape::Ulid) => return Some("ulid".to_string()),
        _ => {}
    }
    if text.len() >= 16 && text.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Some(format!("hex:{}", text.len()));
    }
    let token = text.len() >= 16
        && text.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
        && text.bytes().any(|c| c.is_ascii_digit())
        && text.bytes().any(|c| c.is_ascii_alphabetic());
    token.then(|| format!("token:{}", text.len()))
}

impl Rule {
    /// Whether the rule is one a rules file may hold at all. A rule about a value names one
    /// value: a location reached through at least one member name, that is not a whole answer
    /// and not "every element of a list". Anything broader would stop an object, a list or a
    /// response from being compared, and is refused however it got into the file.
    pub fn check(&self) -> Result<(), String> {
        if self.operation.trim().is_empty() || self.operation.contains('*') {
            return Err("`operation` must name one operation; a rule does not apply to several".to_string());
        }
        if self.kind == RuleKind::NaturalKey {
            return if self.key.is_empty() {
                Err("a natural key needs at least one member".to_string())
            } else {
                Ok(())
            };
        }
        JsonPath::parse(&self.path).map_err(|e| e.to_string())?;
        if self.kind == RuleKind::Clock {
            if let Some(seconds) = self.seconds.filter(|seconds| *seconds > MAX_CLOCK_SECONDS) {
                return Err(format!(
                    "a `clock` rule allows for two clocks stamping the same moment, at most {MAX_CLOCK_SECONDS} seconds apart; `seconds: {seconds}` would set aside times that are simply different"
                ));
            }
            if let Some(format) = self
                .format
                .as_deref()
                .filter(|format| crate::diff::TimeFormat::describe(format).is_none())
            {
                return Err(format!(
                    "`format: {format}` is not a time format a `clock` rule knows (rfc3339, date_time, zoned_date_time, iso8601_basic, rfc2822, epoch_seconds, epoch_millis, epoch_micros, epoch_nanos)"
                ));
            }
        }
        if self.kind.about_a_value() {
            let path = self.path.trim();
            let last = path.rsplit('.').next().unwrap_or_default();
            let names_a_member = path.contains('.') && !last.is_empty() && !last.contains('[') && !last.contains('*');
            if path == "$" || !names_a_member || path.contains("..") {
                return Err(format!(
                    "a `{}` rule must name one value by its member (`$.data.created_at`); `{path}` would cover a whole answer, an object or every element of a list",
                    self.kind.as_str()
                ));
            }
        }
        Ok(())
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
                for rule in &file.rules {
                    rule.check().map_err(|e| format!("{}: rule {}: {e}", path.display(), rule.id))?;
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
    /// Exactly which differences it would set aside.
    #[serde(default)]
    pub disregards: String,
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
    /// Why it decided nothing, where that is known: the location holds something this kind of
    /// rule does not settle.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unused_because: Option<String>,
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

    /// Round 1 of the acceptance evaluation: a `volatile` rule for `$` stopped whole answers
    /// from being compared. No rule about a value may cover an answer or a list, whoever wrote it.
    #[test]
    fn a_value_rule_must_name_one_value() {
        for kind in [RuleKind::Volatile, RuleKind::Secret, RuleKind::Clock, RuleKind::RecordedTime] {
            for broad in ["$", "$[*]", "$.items[*]", "$.items[0]", "$..id"] {
                assert!(Rule::new(kind, "GET /x", broad).check().is_err(), "{kind:?} at {broad}");
            }
            for narrow in ["$.created_at", "$.data.token", "$.items[*].updated_at", "$.a.b[*].c"] {
                assert!(Rule::new(kind, "GET /x", narrow).check().is_ok(), "{kind:?} at {narrow}");
            }
        }
        // A list may be declared unordered wherever it is, the root included.
        assert!(Rule::new(RuleKind::Unordered, "GET /x", "$").check().is_ok());
    }

    #[test]
    fn formats_are_only_the_ones_a_different_kind_of_value_would_not_share() {
        use serde_json::json;
        assert_eq!(format_of(&json!("0b0e7c1f-1111-4a6b-9c1d-000000000001")).as_deref(), Some("uuid"));
        assert_eq!(format_of(&json!("d41d8cd98f00b204e9800998ecf8427e")).as_deref(), Some("hex:32"));
        assert_eq!(format_of(&json!("40ka1oS5MI1bipocPnDblG")).as_deref(), Some("token:22"));
        for none in [
            json!(17),
            json!(true),
            json!("hello world"),
            json!("short1"),
            json!("2026-11-28"),
            json!(null),
        ] {
            assert_eq!(format_of(&none), None, "{none}");
        }
    }
}
