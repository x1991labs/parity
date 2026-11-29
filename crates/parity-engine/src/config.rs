//! `parity.yaml` — parsing, validation, environment interpolation.

use crate::jsonpath::{JsonPath, PathElem, PathSet};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

pub const CONFIG_VERSION: u32 = 1;
pub const DEFAULT_CONFIG_FILE: &str = "parity.yaml";

#[derive(Debug, Clone, thiserror::Error)]
pub struct ConfigError {
    pub file: Option<PathBuf>,
    pub line: Option<usize>,
    pub column: Option<usize>,
    pub message: String,
    pub hint: Option<String>,
}

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if let Some(file) = &self.file {
            write!(f, "{}", file.display())?;
            if let Some(line) = self.line {
                write!(f, ":{line}")?;
                if let Some(col) = self.column {
                    write!(f, ":{col}")?;
                }
            }
            write!(f, ": ")?;
        }
        write!(f, "{}", self.message)
    }
}

impl ConfigError {
    pub fn new(message: impl Into<String>) -> Self {
        ConfigError {
            file: None,
            line: None,
            column: None,
            message: message.into(),
            hint: None,
        }
    }
    pub fn in_file(mut self, file: impl Into<PathBuf>) -> Self {
        self.file = Some(file.into());
        self
    }
    pub fn hint(mut self, hint: impl Into<String>) -> Self {
        self.hint = Some(hint.into());
        self
    }
    pub fn from_yaml(err: serde_yaml_ng::Error, file: &Path) -> Self {
        let location = err.location();
        let mut message = err.to_string();
        // serde_yaml appends " at line X column Y"; we print the location as a prefix instead.
        if let Some(idx) = message.rfind(" at line ") {
            message.truncate(idx);
        }
        ConfigError {
            file: Some(file.to_path_buf()),
            line: location.as_ref().map(|l| l.line()),
            column: location.as_ref().map(|l| l.column()),
            message,
            hint: None,
        }
    }
}

// ───────────────────────────── top level ─────────────────────────────

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub version: u32,
    #[serde(default)]
    pub environments: Environments,
    #[serde(default)]
    pub sources: Vec<SourceSpec>,
    #[serde(default)]
    pub comparison: Comparison,
    /// Which resource in one environment is which in the other.
    #[serde(default)]
    pub identity: crate::identity::Identity,
    #[serde(default)]
    pub generation: Generation,
    #[serde(default)]
    pub execution: Execution,
    #[serde(default)]
    pub policy: Policy,
    #[serde(default)]
    pub redaction: Redaction,
    #[serde(default)]
    pub report: ReportConfig,
    /// How both environments are put into, and shown to be in, the same starting state.
    #[serde(default)]
    pub state: StateConfig,
    /// Rule kinds that are off unless named here: `volatile`, `secret`, `recorded_time`. Each
    /// accepts a different value of the same kind in place of the one it sets aside, so a
    /// regression that produces one cannot be seen. Naming a kind here lets it be proposed and
    /// lets a rule of that kind in the rules file take effect.
    #[serde(default)]
    pub experimental_rules: Vec<crate::rules::RuleKind>,
    /// Where the approved comparison rules are kept (default `parity.rules.yaml`, beside this file).
    #[serde(default)]
    pub rules: Option<String>,
    /// The approved rules, and the identifiers of proposals that were refused. Read from the
    /// rules file by whoever loads the configuration.
    #[serde(skip)]
    pub approved: Vec<crate::rules::Rule>,
    #[serde(skip)]
    pub refused: Vec<String>,

    /// Directory that relative paths resolve against (the config file's directory).
    #[serde(skip)]
    pub base_dir: PathBuf,
    /// Literal secret values that must never appear in output.
    #[serde(skip)]
    pub secrets: Vec<String>,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            version: CONFIG_VERSION,
            environments: Environments::default(),
            sources: Vec::new(),
            comparison: Comparison::default(),
            identity: crate::identity::Identity::default(),
            generation: Generation::default(),
            execution: Execution::default(),
            policy: Policy::default(),
            redaction: Redaction::default(),
            report: ReportConfig::default(),
            state: StateConfig::default(),
            experimental_rules: Vec::new(),
            rules: None,
            approved: Vec::new(),
            refused: Vec::new(),
            base_dir: PathBuf::from("."),
            secrets: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Environments {
    #[serde(default)]
    pub baseline: Environment,
    #[serde(default)]
    pub candidate: Environment,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Environment {
    #[serde(default)]
    pub url: String,
    /// Headers sent with every request to this environment.
    #[serde(default)]
    pub headers: IndexMap<String, String>,
    /// Query parameters appended to every request to this environment.
    #[serde(default)]
    pub query: IndexMap<String, String>,
    #[serde(default)]
    pub auth: Option<Auth>,
    /// Initial variables for this environment's context only.
    #[serde(default)]
    pub variables: IndexMap<String, Value>,
    /// Explicit authorisation to send mutating requests here. Defaults to
    /// `true` for loopback/private hosts and `false` for everything else.
    #[serde(default)]
    pub allow_mutations: Option<bool>,
    /// Source revision deployed in this environment (commit SHA, tag, …).
    #[serde(default)]
    pub revision: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(try_from = "AuthRaw")]
pub enum Auth {
    Bearer(String),
    Basic { username: String, password: String },
    Header { name: String, value: String },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct BasicRaw {
    username: String,
    password: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct HeaderRaw {
    name: String,
    value: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct AuthRaw {
    #[serde(default)]
    bearer: Option<String>,
    #[serde(default)]
    basic: Option<BasicRaw>,
    #[serde(default)]
    header: Option<HeaderRaw>,
}

impl TryFrom<AuthRaw> for Auth {
    type Error = String;
    fn try_from(raw: AuthRaw) -> Result<Self, Self::Error> {
        match (raw.bearer, raw.basic, raw.header) {
            (Some(token), None, None) => Ok(Auth::Bearer(token)),
            (None, Some(b), None) => Ok(Auth::Basic {
                username: b.username,
                password: b.password,
            }),
            (None, None, Some(h)) => Ok(Auth::Header {
                name: h.name,
                value: h.value,
            }),
            _ => Err("auth needs exactly one of `bearer`, `basic` or `header`".to_string()),
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SourceSpec {
    #[serde(default)]
    pub openapi: Option<String>,
    #[serde(default)]
    pub workflows: Option<String>,
    #[serde(default)]
    pub requests: Option<RequestsSource>,
    #[serde(default)]
    pub postman: Option<String>,
    /// Requests recorded by a browser or a proxy (HTTP Archive).
    #[serde(default)]
    pub har: Option<String>,
    /// A file of `curl` commands, one request each.
    #[serde(default)]
    pub curl: Option<String>,
    /// Only operations/scenarios matching one of these globs (`GET /orders*`, `name*`).
    #[serde(default)]
    pub include: Vec<String>,
    #[serde(default)]
    pub exclude: Vec<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    /// Comparison rules for every scenario from this source (scenario rules still apply on top).
    #[serde(default)]
    pub compare: Option<ComparisonOverride>,
    /// For an OpenAPI or Swagger description: the path every operation is served under
    /// (`/api/v2`). Taken from the description's `servers` or `basePath` when absent; set it
    /// to `""` to send the paths exactly as the description writes them.
    #[serde(default)]
    pub base_path: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum RequestsSource {
    File(String),
    Inline(Vec<serde_json::Value>),
}

// ───────────────────────────── comparison ─────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum StatusMode {
    #[default]
    Exact,
    /// 2xx equals 2xx, 4xx equals 4xx, …
    Class,
    Ignore,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum BodyMode {
    #[default]
    Semantic,
    Exact,
    Ignore,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ArrayMode {
    #[default]
    Ordered,
    Unordered,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum NullMode {
    /// `{"a": null}` and `{}` are different (default).
    #[default]
    Distinct,
    Equivalent,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ArrayRule {
    pub path: String,
    #[serde(default)]
    pub order: ArrayMode,
    /// Match elements by this member instead of by position or whole-value equality.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ToleranceRule {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub absolute: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relative: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Comparison {
    #[serde(default)]
    pub status: StatusMode,
    #[serde(default)]
    pub body: BodyMode,
    /// Response headers to compare (case-insensitive). Nothing is compared by default.
    #[serde(default)]
    pub headers: Vec<String>,
    /// JSONPaths excluded from comparison (the whole subtree is skipped).
    #[serde(default)]
    pub ignore: Vec<String>,
    #[serde(default)]
    pub arrays: ArrayMode,
    #[serde(default)]
    pub array_rules: Vec<ArrayRule>,
    #[serde(default)]
    pub null_vs_missing: NullMode,
    /// Absolute tolerance applied to every number unless a rule in `tolerances` matches.
    #[serde(default)]
    pub numeric_tolerance: f64,
    #[serde(default)]
    pub tolerances: Vec<ToleranceRule>,
    /// Differences that exist between any two environments by construction and are therefore
    /// not reported. On by default; `normalize: []` reports everything.
    #[serde(default = "default_normalize")]
    pub normalize: Vec<Normalize>,
    /// The two environments' own addresses, for `normalize: address`. Filled in by the runner
    /// from `environments`; not something a configuration file sets.
    #[serde(skip)]
    pub addresses: Option<(String, String)>,
    /// The correspondence between the two environments' identifiers, established by the runner
    /// before anything is compared. Not something a configuration file sets; see `identity`.
    #[serde(skip)]
    pub identity: Option<SharedIdentity>,
    /// The approved rules that apply to the step being compared. Filled in by the runner from
    /// the project's rules file; not something a configuration file sets.
    #[serde(skip)]
    pub approved: Vec<crate::rules::Rule>,
    /// How far apart two timestamps may be and still count as "the moment the request was handled".
    #[serde(default = "default_clock_skew_s")]
    pub clock_skew_s: u64,
}

/// A default normalisation. Each one removes a class of difference that says nothing about the
/// code: two servers never share a clock, and never issue the same secret.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Normalize {
    /// Two RFC 3339 timestamps no further apart than `clock_skew_s` are equal.
    Clock,
    /// A member whose name marks it as a secret (`api_key`, `token`, `password`, …) is compared
    /// by presence and type only. Its value is redacted from reports in any case.
    Secrets,
    /// Each environment's own address is the same thing. An API that returns links to itself
    /// (`"url": "https://staging.example/orders/1"`) answers differently from every host it
    /// runs on; two strings that differ only by the baseline's address against the
    /// candidate's are equal.
    Address,
    /// A resource that was created separately in each environment (the same resource under a
    /// different identifier in each, as established under `identity`) carries each
    /// environment's own record of when: `created_at`, `last_login`. Two valid timestamps in
    /// the past, inside such a resource, are equal. Timestamps anywhere else, timestamps in the
    /// future, and anything that is not a timestamp on both sides are compared as usual.
    ResourceTimes,
}

/// Only what can be verified: the two environments' own configured addresses. Everything else
/// that used to be assumed (clocks, secrets, creation times) is reported, proposed as a rule
/// scoped to one operation and one location, and decided by a person. Listing one of them here
/// switches it on everywhere, which is a decision too, and is counted as one.
fn default_normalize() -> Vec<Normalize> {
    vec![Normalize::Address]
}
fn default_clock_skew_s() -> u64 {
    60
}

impl Default for Comparison {
    fn default() -> Self {
        Comparison {
            status: StatusMode::Exact,
            body: BodyMode::Semantic,
            headers: Vec::new(),
            ignore: Vec::new(),
            arrays: ArrayMode::Ordered,
            array_rules: Vec::new(),
            null_vs_missing: NullMode::Distinct,
            numeric_tolerance: 0.0,
            tolerances: Vec::new(),
            normalize: default_normalize(),
            addresses: None,
            identity: None,
            approved: Vec::new(),
            clock_skew_s: default_clock_skew_s(),
        }
    }
}

/// The identity map, shared by every comparison of a run. Two rule sets are equal whatever
/// map they carry: the map is an input of the run, not part of the rules.
#[derive(Debug, Clone)]
pub struct SharedIdentity(pub std::sync::Arc<crate::identity::IdentityMap>);

impl PartialEq for SharedIdentity {
    fn eq(&self, _: &Self) -> bool {
        true
    }
}

/// Per-scenario / per-step adjustments. Scalars replace, lists append.
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ComparisonOverride {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<StatusMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<BodyMode>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub headers: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ignore: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arrays: Option<ArrayMode>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub array_rules: Vec<ArrayRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub null_vs_missing: Option<NullMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub numeric_tolerance: Option<f64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tolerances: Vec<ToleranceRule>,
}

impl ComparisonOverride {
    /// `self` first, then `more` on top (scalars from `more` win, lists append).
    pub fn merged(&self, more: &ComparisonOverride) -> ComparisonOverride {
        let mut out = self.clone();
        out.status = more.status.or(out.status);
        out.body = more.body.or(out.body);
        out.arrays = more.arrays.or(out.arrays);
        out.null_vs_missing = more.null_vs_missing.or(out.null_vs_missing);
        out.numeric_tolerance = more.numeric_tolerance.or(out.numeric_tolerance);
        out.headers.extend(more.headers.iter().cloned());
        out.ignore.extend(more.ignore.iter().cloned());
        let mut rules = more.array_rules.clone();
        rules.extend(out.array_rules);
        out.array_rules = rules;
        let mut tolerances = more.tolerances.clone();
        tolerances.extend(out.tolerances);
        out.tolerances = tolerances;
        out
    }
}

impl Comparison {
    pub fn with(&self, over: &ComparisonOverride) -> Comparison {
        let mut out = self.clone();
        if let Some(v) = over.status {
            out.status = v;
        }
        if let Some(v) = over.body {
            out.body = v;
        }
        if let Some(v) = over.arrays {
            out.arrays = v;
        }
        if let Some(v) = over.null_vs_missing {
            out.null_vs_missing = v;
        }
        if let Some(v) = over.numeric_tolerance {
            out.numeric_tolerance = v;
        }
        out.headers.extend(over.headers.iter().cloned());
        out.ignore.extend(over.ignore.iter().cloned());
        // More specific rules first so they win.
        let mut rules = over.array_rules.clone();
        rules.extend(out.array_rules);
        out.array_rules = rules;
        let mut tolerances = over.tolerances.clone();
        tolerances.extend(out.tolerances);
        out.tolerances = tolerances;
        out
    }

    pub fn compile(&self) -> Result<CompiledComparison, ConfigError> {
        let bad = |e: crate::jsonpath::JsonPathError| ConfigError::new(e.to_string());
        if !(self.numeric_tolerance.is_finite() && self.numeric_tolerance >= 0.0) {
            return Err(ConfigError::new("comparison.numeric_tolerance must be a non-negative number"));
        }
        let mut array_rules = Vec::new();
        for rule in &self.array_rules {
            array_rules.push((JsonPath::parse(&rule.path).map_err(bad)?, rule.order, rule.key.clone()));
        }
        let mut tolerances = Vec::new();
        for rule in &self.tolerances {
            let abs = rule.absolute.unwrap_or(0.0);
            let rel = rule.relative.unwrap_or(0.0);
            if !(abs.is_finite() && abs >= 0.0 && rel.is_finite() && rel >= 0.0) {
                return Err(ConfigError::new(format!(
                    "tolerance for `{}` must use non-negative numbers",
                    rule.path
                )));
            }
            if rule.absolute.is_none() && rule.relative.is_none() {
                return Err(ConfigError::new(format!(
                    "tolerance for `{}` needs `absolute` and/or `relative`",
                    rule.path
                )));
            }
            tolerances.push((JsonPath::parse(&rule.path).map_err(bad)?, abs, rel));
        }
        Ok(CompiledComparison {
            status: self.status,
            body: self.body,
            headers: self.headers.iter().map(|h| h.to_ascii_lowercase()).collect(),
            ignore: PathSet::parse(&self.ignore).map_err(bad)?,
            arrays: self.arrays,
            array_rules,
            null_vs_missing: self.null_vs_missing,
            numeric_tolerance: self.numeric_tolerance,
            tolerances,
            clock_skew: self.normalize.contains(&Normalize::Clock).then_some(self.clock_skew_s as f64),
            secrets_by_presence: self.normalize.contains(&Normalize::Secrets),
            resource_times: self.normalize.contains(&Normalize::ResourceTimes),
            addresses: self
                .normalize
                .contains(&Normalize::Address)
                .then(|| self.addresses.as_ref().and_then(|(b, c)| address_forms(b, c)))
                .flatten(),
            identity: self.identity.as_ref().map(|shared| shared.0.clone()),
            request: None,
            carried: Vec::new(),
            approved: self
                .approved
                .iter()
                .filter(|rule| rule.kind != crate::rules::RuleKind::NaturalKey)
                .filter_map(|rule| {
                    JsonPath::parse(&rule.path)
                        .ok()
                        .map(|path| (rule.id.clone(), rule.kind, path, rule.seconds.unwrap_or(60)))
                })
                .collect(),
            formats: self
                .approved
                .iter()
                .filter_map(|rule| rule.format.clone().map(|format| (rule.id.clone(), format)))
                .collect(),
        })
    }
}

#[derive(Debug, Clone)]
pub struct CompiledComparison {
    pub status: StatusMode,
    pub body: BodyMode,
    pub headers: Vec<String>,
    pub ignore: PathSet,
    pub arrays: ArrayMode,
    pub array_rules: Vec<(JsonPath, ArrayMode, Option<String>)>,
    pub null_vs_missing: NullMode,
    pub numeric_tolerance: f64,
    pub tolerances: Vec<(JsonPath, f64, f64)>,
    /// Seconds two timestamps may differ by and still be equal; `None` when clock normalisation is off.
    pub clock_skew: Option<f64>,
    /// Compare members named like secrets by presence and type only.
    pub secrets_by_presence: bool,
    /// Treat past timestamps inside a separately created resource as equal.
    pub resource_times: bool,
    /// Pairs of (baseline form, candidate form) of the environments' own addresses, longest
    /// first: the full base URL, the origin, and the host with its port.
    pub addresses: Option<Vec<(String, String)>>,
    /// Which identifier in the baseline is which in the candidate.
    pub identity: Option<std::sync::Arc<crate::identity::IdentityMap>>,
    /// The address of the request whose answers these rules compare, as the scenario wrote it.
    /// It says which kind of resource the answer holds, and so where a pair of identifiers
    /// applies. Set by the runner for the rules of one step.
    pub request: Option<String>,
    /// The literals that request carries to both environments as the scenario wrote them, in
    /// places where nothing says which kind of resource they name. An answer that holds one
    /// of them may hold it because it was asked with it. Set by the runner with `request`.
    pub carried: Vec<String>,
    /// Approved rules for this step: identifier, kind, location, allowance in seconds.
    pub approved: Vec<(String, crate::rules::RuleKind, JsonPath, u64)>,
    /// For `volatile` rules: the format the values must keep, by rule identifier.
    pub formats: Vec<(String, String)>,
}

/// The ways an environment's own address appears in what it returns. `None` when the two
/// environments have the same address or either is not a URL.
fn address_forms(baseline: &str, candidate: &str) -> Option<Vec<(String, String)>> {
    let (b, c) = (url::Url::parse(baseline).ok()?, url::Url::parse(candidate).ok()?);
    let origin = |u: &url::Url| u.origin().ascii_serialization();
    let authority = |u: &url::Url| match u.port() {
        Some(port) => format!("{}:{port}", u.host_str().unwrap_or_default()),
        None => u.host_str().unwrap_or_default().to_string(),
    };
    let mut forms = vec![
        (
            baseline.trim_end_matches('/').to_string(),
            candidate.trim_end_matches('/').to_string(),
        ),
        (origin(&b), origin(&c)),
        (authority(&b), authority(&c)),
    ];
    forms.retain(|(x, y)| x != y && !x.is_empty() && !y.is_empty());
    forms.dedup();
    (!forms.is_empty()).then_some(forms)
}

impl CompiledComparison {
    /// Whether a string names the baseline's address and not the candidate's. Only whole
    /// addresses count (the base URL or the origin, followed by the end of the string or a
    /// delimiter), so a host name that merely appears inside another word does not.
    pub fn points_at_baseline(&self, text: &str) -> bool {
        let Some(forms) = &self.addresses else { return false };
        forms.iter().filter(|(b, _)| b.contains("://")).any(|(b, c)| {
            !text.contains(c.as_str())
                && text.match_indices(b.as_str()).any(|(at, _)| {
                    text[at + b.len()..]
                        .chars()
                        .next()
                        .map_or(true, |next| matches!(next, '/' | '?' | '#' | '"' | '\'' | ' ' | '>' | ')' | ','))
                })
        })
    }

    /// A baseline string with the baseline's own address replaced by the candidate's.
    pub fn in_candidate_terms(&self, baseline: &str) -> Option<String> {
        let forms = self.addresses.as_ref()?;
        forms.iter().find_map(|(b, c)| replace_address(baseline, b, c))
    }

    /// Whether two strings differ only by each environment's own address.
    pub fn same_but_for_address(&self, baseline: &str, candidate: &str) -> bool {
        let Some(forms) = &self.addresses else { return false };
        forms
            .iter()
            .any(|(b, c)| replace_address(baseline, b, c).as_deref() == Some(candidate))
    }
}

/// `text` with every occurrence of the address `from` replaced by `to`, where it stands as an
/// address. The same characters inside a longer host name, a longer number or a longer path
/// are another address (`db-127.0.0.1:8080`, `127.0.0.1:80801`, `http://host/api2`), and a
/// host of one word (`api`) is an address only as a whole value or in a URL. `None` when the
/// address does not occur.
fn replace_address(text: &str, from: &str, to: &str) -> Option<String> {
    let bare = !from.contains("://");
    let authority = from.split("://").last().unwrap_or(from).split('/').next().unwrap_or_default();
    let has_port = authority
        .rsplit_once(':')
        .is_some_and(|(_, port)| !port.is_empty() && port.bytes().all(|c| c.is_ascii_digit()));
    let has_path = from.split("://").last().unwrap_or(from).contains('/');
    let one_word = bare && !from.contains('.') && !from.contains(':');
    let mut out = String::with_capacity(text.len());
    let (mut copied, mut found) = (0usize, false);
    for (at, _) in text.match_indices(from) {
        if at < copied {
            continue;
        }
        let before = &text[..at];
        let mut after = text[at + from.len()..].chars();
        let (next, then) = (after.next(), after.next());
        let continues = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric());
        let left = match before.chars().next_back() {
            None => true,
            Some(c) => !(c.is_ascii_alphanumeric() || (bare && matches!(c, '.' | '-' | '_'))),
        };
        let right = !continues(next)
            // `host.example` goes on as a host name, `/api-v2` as a path.
            && !(matches!(next, Some('.' | '-' | '_')) && continues(then))
            // A port after an address that has none is another address.
            && !(!has_port && !has_path && next == Some(':') && then.is_some_and(|c| c.is_ascii_digit()));
        let in_a_url = before.ends_with("//") || before.ends_with('@');
        let whole = before.is_empty() && next.is_none();
        if !left || !right || (one_word && !in_a_url && !whole) {
            continue;
        }
        out.push_str(&text[copied..at]);
        out.push_str(to);
        copied = at + from.len();
        found = true;
    }
    out.push_str(&text[copied..]);
    found.then_some(out)
}

impl CompiledComparison {
    /// The approved rule that applies at `path`, if any.
    pub fn approved_at(&self, path: &[PathElem]) -> Option<(&str, crate::rules::RuleKind, u64)> {
        self.approved
            .iter()
            .find(|(_, _, pattern, _)| pattern.matches(path))
            .map(|(id, kind, _, seconds)| (id.as_str(), *kind, *seconds))
    }

    /// The format a `volatile` rule at `path` requires of both values.
    pub fn format_at(&self, path: &[PathElem]) -> Option<&str> {
        let (id, _, _) = self.approved_at(path)?;
        self.formats.iter().find(|(rule, _)| rule == id).map(|(_, format)| format.as_str())
    }

    pub fn array_semantics(&self, path: &[PathElem]) -> (ArrayMode, Option<&str>) {
        for (pattern, mode, key) in &self.array_rules {
            if pattern.matches(path) {
                return (*mode, key.as_deref());
            }
        }
        (self.arrays, None)
    }

    /// (absolute, relative) tolerance in effect at `path`.
    pub fn tolerance(&self, path: &[PathElem]) -> (f64, f64) {
        for (pattern, abs, rel) in &self.tolerances {
            if pattern.matches(path) {
                return (*abs, *rel);
            }
        }
        (self.numeric_tolerance, 0.0)
    }
}

// ───────────────────────────── generation ─────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum Variation {
    Valid,
    MissingRequired,
    Null,
    NumericBoundary,
    InvalidEnum,
    Empty,
    StringLength,
    InvalidType,
}

impl Variation {
    pub const ALL: [Variation; 8] = [
        Variation::Valid,
        Variation::MissingRequired,
        Variation::Null,
        Variation::NumericBoundary,
        Variation::InvalidEnum,
        Variation::Empty,
        Variation::StringLength,
        Variation::InvalidType,
    ];

    pub fn as_str(&self) -> &'static str {
        match self {
            Variation::Valid => "valid",
            Variation::MissingRequired => "missing_required",
            Variation::Null => "null",
            Variation::NumericBoundary => "numeric_boundary",
            Variation::InvalidEnum => "invalid_enum",
            Variation::Empty => "empty",
            Variation::StringLength => "string_length",
            Variation::InvalidType => "invalid_type",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Generation {
    #[serde(default = "default_seed")]
    pub seed: u64,
    /// Upper bound on generated scenarios across all OpenAPI sources.
    #[serde(default = "default_max_scenarios")]
    pub max_scenarios: usize,
    #[serde(default = "default_max_per_operation")]
    pub max_per_operation: usize,
    /// How deep into nested objects/arrays variations are applied.
    #[serde(default = "default_max_depth")]
    pub max_depth: usize,
    #[serde(default = "default_variations")]
    pub variations: Vec<Variation>,
    /// Additional valid requests per operation built from seeded random choices.
    #[serde(default = "default_random_valid")]
    pub random_valid: usize,
    /// Restrict generation to these HTTP methods (default: all).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub methods: Option<Vec<String>>,
    /// Create the resources a request refers to before sending it (see `docs/openapi.md`).
    #[serde(default = "default_true")]
    pub chain: bool,
}

fn default_true() -> bool {
    true
}

fn default_seed() -> u64 {
    1
}
fn default_max_scenarios() -> usize {
    500
}
fn default_max_per_operation() -> usize {
    40
}
fn default_max_depth() -> usize {
    4
}
fn default_variations() -> Vec<Variation> {
    Variation::ALL.to_vec()
}
fn default_random_valid() -> usize {
    1
}

impl Default for Generation {
    fn default() -> Self {
        Generation {
            seed: default_seed(),
            max_scenarios: default_max_scenarios(),
            max_per_operation: default_max_per_operation(),
            max_depth: default_max_depth(),
            variations: default_variations(),
            random_valid: default_random_valid(),
            methods: None,
            chain: true,
        }
    }
}

// ───────────────────────────── execution ─────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum NondeterminismCheck {
    /// Ask the baseline again for every read-only scenario: where the two environments differed,
    /// to find differences that are the baseline's own variation; and where they matched, to
    /// find matches that were luck. A response that varies from one moment to the next is not
    /// evidence either way.
    #[default]
    Auto,
    /// Ask again only where the two environments differed. A response that varies and happened
    /// to match is then reported as unchanged.
    Differences,
    Off,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Execution {
    #[serde(default = "default_concurrency")]
    pub concurrency: usize,
    /// How many scenarios that make mutating requests run at once. One by default: two
    /// scenarios that write at the same time can see each other's data, and the two
    /// environments need not interleave them the same way.
    #[serde(default = "default_mutating_concurrency")]
    pub mutating_concurrency: usize,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
    /// Retries for requests that never reached the server (connection failures only).
    #[serde(default)]
    pub retries: u32,
    #[serde(default = "default_max_response_bytes")]
    pub max_response_bytes: usize,
    #[serde(default)]
    pub nondeterminism_check: NondeterminismCheck,
    /// Statuses treated as infrastructure failures rather than behaviour.
    #[serde(default = "default_infra_statuses")]
    pub infrastructure_statuses: Vec<u16>,
    /// Abort the run after this many seconds.
    #[serde(default)]
    pub max_duration_s: Option<u64>,
    /// Also check scenarios that make mutating requests for nondeterminism, by running them a
    /// second time against both environments (both, so their state stays in step). Off by default:
    /// it doubles the writes those scenarios make.
    #[serde(default)]
    pub replay_mutating: bool,
    /// Before any scenario runs, send up to three reads to both environments and stop if one
    /// of them rejects the credentials. `false` skips the check.
    #[serde(default = "yes")]
    pub preflight: bool,
}

fn default_concurrency() -> usize {
    8
}
fn default_mutating_concurrency() -> usize {
    1
}
fn default_timeout_ms() -> u64 {
    10_000
}
fn default_max_response_bytes() -> usize {
    10 * 1024 * 1024
}
fn default_infra_statuses() -> Vec<u16> {
    vec![502, 503, 504]
}

impl Default for Execution {
    fn default() -> Self {
        Execution {
            concurrency: default_concurrency(),
            mutating_concurrency: default_mutating_concurrency(),
            timeout_ms: default_timeout_ms(),
            retries: 0,
            max_response_bytes: default_max_response_bytes(),
            nondeterminism_check: NondeterminismCheck::Auto,
            infrastructure_statuses: default_infra_statuses(),
            max_duration_s: None,
            replay_mutating: false,
            preflight: true,
        }
    }
}

fn yes() -> bool {
    true
}

// ───────────────────────────── policy / redaction / report ─────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PolicyAction {
    Fail,
    Warn,
    Ignore,
}

/// Steps that put both environments into the same starting state, and probes that show they are.
///
/// ```yaml
/// state:
///   reset:                       # first, on each environment
///     - request: POST /__test/reset
///     - command: ./scripts/restore-db.sh    # PARITY_ENVIRONMENT and PARITY_URL are exported
///   seed:                        # then
///     - request: { method: POST, path: /customers, body: { name: Ada } }
///   verify:                      # read-only; the answers must be the same on both sides
///     - request: GET /admin/stats
/// ```
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct StateConfig {
    #[serde(default)]
    pub reset: Vec<StateAction>,
    #[serde(default)]
    pub seed: Vec<StateAction>,
    #[serde(default)]
    pub verify: Vec<StateAction>,
}

impl StateConfig {
    pub fn is_empty(&self) -> bool {
        self.reset.is_empty() && self.seed.is_empty() && self.verify.is_empty()
    }

    /// Checks the section without sending anything (used by `parity validate`).
    pub fn check(&self) -> Result<(), ConfigError> {
        for (phase, actions) in [("reset", &self.reset), ("seed", &self.seed), ("verify", &self.verify)] {
            for (index, action) in actions.iter().enumerate() {
                let context = format!("state.{phase}[{index}]");
                let request = match (&action.request, &action.command) {
                    (Some(value), None) => Some(crate::scenario::parse_request(value, &context)?),
                    (None, Some(_)) => None,
                    _ => return Err(ConfigError::new(format!("{context} needs exactly one of `request` or `command`"))),
                };
                let read_only = request.as_ref().is_some_and(|r| crate::scenario::is_safe_method(&r.method));
                if phase == "verify" && !read_only {
                    return Err(
                        ConfigError::new(format!("{context}: a verify step must be a read-only request (GET or HEAD)"))
                            .hint("verify steps are compared between the environments; put writes under `reset` or `seed`"),
                    );
                }
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct StateAction {
    #[serde(default)]
    pub name: Option<String>,
    /// `METHOD /path`, or `{ method, path, query, headers, body }`, sent to each environment with its own credentials.
    #[serde(default)]
    pub request: Option<serde_json::Value>,
    /// A command run on this machine, once per environment, from the configuration's directory.
    #[serde(default)]
    pub command: Option<String>,
    /// Restrict the step to one environment.
    #[serde(default)]
    pub only: Option<EnvironmentName>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EnvironmentName {
    Baseline,
    Candidate,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    #[serde(default = "policy_fail")]
    pub unexpected_changes: PolicyAction,
    #[serde(default = "policy_fail")]
    pub environment_errors: PolicyAction,
    #[serde(default = "policy_warn")]
    pub inconclusive: PolicyAction,
    /// Scenarios in which both environments returned the same error that nothing declared as
    /// expected. They are equal, and they say nothing about the behaviour behind the error.
    #[serde(default = "policy_warn")]
    pub unexpected_errors: PolicyAction,
}

fn policy_fail() -> PolicyAction {
    PolicyAction::Fail
}
fn policy_warn() -> PolicyAction {
    PolicyAction::Warn
}

impl Default for Policy {
    fn default() -> Self {
        Policy {
            unexpected_changes: PolicyAction::Fail,
            environment_errors: PolicyAction::Fail,
            inconclusive: PolicyAction::Warn,
            unexpected_errors: PolicyAction::Warn,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Redaction {
    /// Additional header names to redact (the built-in list always applies).
    #[serde(default)]
    pub headers: Vec<String>,
    /// Additional JSON member names to redact wherever they appear.
    #[serde(default)]
    pub fields: Vec<String>,
    /// JSONPaths to redact in request and response bodies.
    #[serde(default)]
    pub paths: Vec<String>,
    /// Also redact values that are credentials by their shape (JSON Web Tokens, `Bearer`
    /// tokens, private keys, well-known provider key formats) wherever they appear.
    #[serde(default = "default_true")]
    pub recognise_secrets: bool,
}

impl Default for Redaction {
    fn default() -> Self {
        Redaction {
            headers: Vec::new(),
            fields: Vec::new(),
            paths: Vec::new(),
            recognise_secrets: true,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReportConfig {
    #[serde(default = "default_report_output")]
    pub output: String,
    /// Bodies larger than this are compared in full but omitted from the report.
    #[serde(default = "default_max_body_bytes")]
    pub max_body_bytes: usize,
    /// Keep request/response bodies for unchanged scenarios too.
    #[serde(default)]
    pub include_unchanged_bodies: bool,
    /// What `--upload` sends to a hosted workspace: `differences` (the default), `full` or
    /// `outline`. The report on disk is not affected.
    #[serde(default)]
    pub upload: crate::report::Disclosure,
}

fn default_report_output() -> String {
    ".parity/report.json".to_string()
}
fn default_max_body_bytes() -> usize {
    256 * 1024
}

impl Default for ReportConfig {
    fn default() -> Self {
        ReportConfig {
            output: default_report_output(),
            max_body_bytes: default_max_body_bytes(),
            include_unchanged_bodies: false,
            upload: crate::report::Disclosure::default(),
        }
    }
}

// ───────────────────────────── loading ─────────────────────────────

impl Config {
    pub fn load(path: &Path) -> Result<Config, ConfigError> {
        let raw = std::fs::read_to_string(path).map_err(|e| {
            let mut err = ConfigError::new(format!("cannot read configuration: {e}")).in_file(path);
            if e.kind() == std::io::ErrorKind::NotFound {
                err = err.hint("run `parity init` to create one, or pass --config <file>");
            }
            err
        })?;
        let base_dir = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."))
            .to_path_buf();
        let mut config = Self::parse(&raw, path, base_dir, &|name| std::env::var(name).ok())?;
        config.load_rules()?;
        Ok(config)
    }

    /// Where this project keeps its approved rules.
    pub fn rules_path(&self) -> PathBuf {
        crate::rules::rules_path(&self.base_dir, self.rules.as_deref())
    }

    /// Reads the approved rules (and the refused proposals) from the rules file. A project
    /// without the file has none.
    pub fn load_rules(&mut self) -> Result<(), ConfigError> {
        let path = self.rules_path();
        let file = crate::rules::RuleFile::load(&path).map_err(ConfigError::new)?;
        if let Some(rule) = file
            .rules
            .iter()
            .find(|r| r.kind.experimental() && !self.experimental_rules.contains(&r.kind))
        {
            return Err(ConfigError::new(format!(
                "{}: rule {} is a `{}` rule, which is switched off",
                path.display(),
                rule.id,
                rule.kind.as_str()
            ))
            .hint(format!(
                "a `{0}` rule accepts any other value of the same kind, so a regression at that location cannot be seen. Remove the rule (`parity rules remove {1}`), or accept that and add `experimental_rules: [{0}]` to the configuration",
                rule.kind.as_str(),
                rule.id
            )));
        }
        self.approved = file.rules;
        self.refused = file.rejected.into_iter().map(|rule| rule.id).collect();
        Ok(())
    }

    /// Parses configuration text. `env` resolves `${NAME}` references.
    pub fn parse(raw: &str, file: &Path, base_dir: PathBuf, env: &dyn Fn(&str) -> Option<String>) -> Result<Config, ConfigError> {
        if raw.trim().is_empty() {
            return Err(ConfigError::new("configuration file is empty")
                .in_file(file)
                .hint("run `parity init --force` to regenerate it"));
        }
        // Pass 1: typed parse of the raw text, purely for precise error locations.
        if let Err(e) = serde_yaml_ng::from_str::<Config>(raw) {
            let mut err = ConfigError::from_yaml(e, file);
            if err.message.contains("missing field `version`") {
                err = err.hint("add `version: 1` at the top of the file");
            }
            return Err(err);
        }
        // Pass 2: interpolate ${ENV} references on the value tree, then build the final config.
        let mut tree: serde_yaml_ng::Value = serde_yaml_ng::from_str(raw).map_err(|e| ConfigError::from_yaml(e, file))?;
        let mut secrets = Vec::new();
        let mut missing = Vec::new();
        interpolate_yaml(&mut tree, env, &mut secrets, &mut missing);
        if !missing.is_empty() {
            missing.sort();
            missing.dedup();
            return Err(ConfigError::new(format!(
                "environment variable{} not set: {}",
                if missing.len() == 1 { "" } else { "s" },
                missing.join(", ")
            ))
            .in_file(file)
            .hint("export the variable, or give it a default with ${NAME:-default}"));
        }
        let mut config: Config = serde_yaml_ng::from_value(tree).map_err(|e| ConfigError::from_yaml(e, file))?;
        config.base_dir = base_dir;
        config.secrets = secrets;
        config.collect_auth_secrets();
        config.validate().map_err(|e| if e.file.is_none() { e.in_file(file) } else { e })?;
        Ok(config)
    }

    /// Registers credentials found in `auth` blocks and environment URLs as secrets.
    /// Call again after changing environment URLs.
    pub fn collect_auth_secrets(&mut self) {
        let mut found = Vec::new();
        for env in [&self.environments.baseline, &self.environments.candidate] {
            match &env.auth {
                Some(Auth::Bearer(token)) => found.push(token.clone()),
                Some(Auth::Basic { password, .. }) => found.push(password.clone()),
                Some(Auth::Header { value, .. }) => found.push(value.clone()),
                None => {}
            }
        }
        for env in [&self.environments.baseline, &self.environments.candidate] {
            if let Some(password) = url::Url::parse(&env.url).ok().and_then(|u| u.password().map(|p| p.to_string())) {
                found.push(password);
            }
        }
        for s in found {
            if !s.is_empty() && !self.secrets.contains(&s) {
                self.secrets.push(s);
            }
        }
    }

    /// Register a literal that must be scrubbed from all output.
    pub fn add_secret(&mut self, secret: impl Into<String>) {
        let s = secret.into();
        if !s.is_empty() && !self.secrets.contains(&s) {
            self.secrets.push(s);
        }
    }

    pub fn validate(&self) -> Result<(), ConfigError> {
        if self.version != CONFIG_VERSION {
            return Err(ConfigError::new(format!(
                "unsupported configuration version {} (this build understands version {CONFIG_VERSION})",
                self.version
            )));
        }
        self.identity.check().map_err(ConfigError::new)?;
        for (name, env) in [
            ("baseline", &self.environments.baseline),
            ("candidate", &self.environments.candidate),
        ] {
            if env.url.trim().is_empty() {
                continue; // may be supplied on the command line; checked by `require_urls`.
            }
            validate_url(name, &env.url)?;
        }
        for (i, source) in self.sources.iter().enumerate() {
            let set = [
                source.openapi.is_some(),
                source.workflows.is_some(),
                source.requests.is_some(),
                source.postman.is_some(),
                source.har.is_some(),
                source.curl.is_some(),
            ]
            .iter()
            .filter(|b| **b)
            .count();
            if set != 1 {
                return Err(ConfigError::new(format!(
                    "sources[{i}] must define exactly one of `openapi`, `workflows`, `requests`, `postman`, `har` or `curl`"
                )));
            }
        }
        self.comparison.compile()?;
        for (i, source) in self.sources.iter().enumerate() {
            if let Some(over) = &source.compare {
                self.comparison
                    .with(over)
                    .compile()
                    .map_err(|e| ConfigError::new(format!("sources[{i}].compare: {}", e.message)))?;
            }
        }
        PathSet::parse(&self.redaction.paths).map_err(|e| ConfigError::new(e.to_string()))?;
        if self.execution.concurrency == 0 || self.execution.concurrency > 256 {
            return Err(ConfigError::new("execution.concurrency must be between 1 and 256"));
        }
        if self.execution.mutating_concurrency == 0 || self.execution.mutating_concurrency > 256 {
            return Err(ConfigError::new("execution.mutating_concurrency must be between 1 and 256"));
        }
        if self.execution.timeout_ms == 0 {
            return Err(ConfigError::new("execution.timeout_ms must be greater than 0"));
        }
        if self.generation.max_scenarios == 0 {
            return Err(ConfigError::new("generation.max_scenarios must be at least 1"));
        }
        Ok(())
    }

    pub fn require_urls(&self) -> Result<(), ConfigError> {
        for (name, env) in [
            ("baseline", &self.environments.baseline),
            ("candidate", &self.environments.candidate),
        ] {
            if env.url.trim().is_empty() {
                return Err(ConfigError::new(format!("no URL configured for the {name} environment"))
                    .hint(format!("set environments.{name}.url in parity.yaml or pass --{name} <url>")));
            }
            validate_url(name, &env.url)?;
        }
        Ok(())
    }

    pub fn resolve_path(&self, relative: &str) -> PathBuf {
        let p = Path::new(relative);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            self.base_dir.join(p)
        }
    }
}

fn validate_url(name: &str, raw: &str) -> Result<(), ConfigError> {
    let parsed = url::Url::parse(raw).map_err(|e| ConfigError::new(format!("environments.{name}.url `{raw}` is not a valid URL: {e}")))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(ConfigError::new(format!(
            "environments.{name}.url must use http or https (got `{}`)",
            parsed.scheme()
        )));
    }
    if parsed.host_str().is_none() {
        return Err(ConfigError::new(format!("environments.{name}.url `{raw}` has no host")));
    }
    Ok(())
}

impl Environment {
    /// Whether mutating requests may be sent here.
    pub fn mutations_allowed(&self) -> bool {
        self.allow_mutations.unwrap_or_else(|| is_local_url(&self.url))
    }
}

/// Addresses that can only be a disposable environment on this machine or in this job:
/// loopback, the reserved `.localhost` and `.test` names, and single-label names (docker-compose
/// services, CI service containers).
///
/// Private address ranges and `.internal` / `.local` names are deliberately **not** local: a
/// company's real services live there too, and writing to them must be authorised explicitly
/// with `allow_mutations`.
pub fn is_local_url(raw: &str) -> bool {
    let Ok(parsed) = url::Url::parse(raw) else { return false };
    match parsed.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback() || ip.is_unspecified(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback() || ip.is_unspecified(),
        Some(url::Host::Domain(host)) => {
            let host = host.trim_end_matches('.').to_ascii_lowercase();
            host == "localhost"
                || host == "host.docker.internal"
                || [".localhost", ".test"].iter().any(|s| host.ends_with(s))
                || !host.contains('.')
        }
        None => false,
    }
}

fn interpolate_yaml(
    value: &mut serde_yaml_ng::Value,
    env: &dyn Fn(&str) -> Option<String>,
    secrets: &mut Vec<String>,
    missing: &mut Vec<String>,
) {
    match value {
        serde_yaml_ng::Value::String(s) => {
            if s.contains("${") {
                *s = interpolate_str(s, env, secrets, missing);
            }
        }
        serde_yaml_ng::Value::Sequence(items) => {
            for item in items {
                interpolate_yaml(item, env, secrets, missing);
            }
        }
        serde_yaml_ng::Value::Mapping(map) => {
            for (_, v) in map.iter_mut() {
                interpolate_yaml(v, env, secrets, missing);
            }
        }
        serde_yaml_ng::Value::Tagged(tagged) => interpolate_yaml(&mut tagged.value, env, secrets, missing),
        _ => {}
    }
}

/// Replaces `${NAME}` and `${NAME:-default}`. `$${` escapes a literal `${`.
pub fn interpolate_str(input: &str, env: &dyn Fn(&str) -> Option<String>, secrets: &mut Vec<String>, missing: &mut Vec<String>) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("${") {
        if start > 0 && rest.as_bytes()[start - 1] == b'$' {
            out.push_str(&rest[..start - 1]);
            out.push_str("${");
            rest = &rest[start + 2..];
            continue;
        }
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find('}') else {
            out.push_str(&rest[start..]);
            return out;
        };
        let expr = &after[..end];
        let (name, default) = match expr.split_once(":-") {
            Some((n, d)) => (n.trim(), Some(d)),
            None => (expr.trim(), None),
        };
        match env(name) {
            Some(v) if !v.is_empty() => {
                if !secrets.contains(&v) {
                    secrets.push(v.clone());
                }
                out.push_str(&v);
            }
            _ => match default {
                Some(d) => out.push_str(d),
                None => missing.push(name.to_string()),
            },
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(raw: &str) -> Result<Config, ConfigError> {
        Config::parse(raw, Path::new("parity.yaml"), PathBuf::from("."), &|name| match name {
            "API_TOKEN" => Some("s3cr3t-token-value".into()),
            _ => None,
        })
    }

    #[test]
    fn parses_the_documented_example() {
        let cfg = parse(
            r#"
version: 1
environments:
  baseline:
    url: http://localhost:8080
  candidate:
    url: http://localhost:8081
sources:
  - openapi: ./openapi.yaml
  - workflows: ./tests/parity/
comparison:
  status: exact
  body: semantic
  ignore:
    - $.requestId
    - $.timestamp
generation:
  seed: 42
  max_scenarios: 500
policy:
  unexpected_changes: fail
  environment_errors: fail
"#,
        )
        .unwrap();
        assert_eq!(cfg.generation.seed, 42);
        assert_eq!(cfg.sources.len(), 2);
        assert_eq!(cfg.comparison.ignore.len(), 2);
        assert_eq!(cfg.policy.inconclusive, PolicyAction::Warn);
    }

    #[test]
    fn reports_unknown_fields_with_a_location() {
        let err = parse("version: 1\ncomparison:\n  ignor:\n    - $.a\n").unwrap_err();
        assert!(err.message.contains("unknown field `ignor`"), "{}", err.message);
        assert_eq!(err.line, Some(3));
    }

    #[test]
    fn rejects_missing_version_empty_file_and_bad_yaml() {
        assert!(parse("environments: {}\n").unwrap_err().hint.unwrap().contains("version: 1"));
        assert!(parse("   \n").unwrap_err().message.contains("empty"));
        assert!(parse("version: 1\nsources: [\n").is_err());
        assert!(parse("version: 2\n")
            .unwrap_err()
            .message
            .contains("unsupported configuration version"));
    }

    #[test]
    fn rejects_bad_values() {
        assert!(parse("version: 1\nenvironments:\n  baseline:\n    url: ftp://x\n").is_err());
        assert!(parse("version: 1\ncomparison:\n  ignore: ['$[']\n").is_err());
        assert!(parse("version: 1\nsources:\n  - openapi: a\n    workflows: b\n").is_err());
        assert!(parse("version: 1\nexecution:\n  concurrency: 0\n").is_err());
        assert!(parse("version: 1\npolicy:\n  unexpected_changes: explode\n").is_err());
    }

    #[test]
    fn interpolates_environment_and_tracks_secrets() {
        let cfg = parse(
            "version: 1\nenvironments:\n  baseline:\n    url: http://localhost:1\n    auth:\n      bearer: ${API_TOKEN}\n  candidate:\n    url: ${CANDIDATE_URL:-http://localhost:2}\n",
        )
        .unwrap();
        assert!(matches!(&cfg.environments.baseline.auth, Some(Auth::Bearer(t)) if t == "s3cr3t-token-value"));
        assert_eq!(cfg.environments.candidate.url, "http://localhost:2");
        assert!(cfg.secrets.contains(&"s3cr3t-token-value".to_string()));

        let err = parse("version: 1\nenvironments:\n  baseline:\n    url: ${NOPE}\n").unwrap_err();
        assert!(err.message.contains("NOPE"));
    }

    #[test]
    fn mutation_guard_defaults_follow_locality() {
        assert!(is_local_url("http://localhost:8080"));
        assert!(is_local_url("http://127.0.0.1:1"));
        // Private ranges and internal names are where real services live: not local by default.
        assert!(!is_local_url("http://10.2.3.4"));
        assert!(!is_local_url("http://192.168.1.20"));
        assert!(!is_local_url("http://billing.internal"));
        assert!(!is_local_url("http://printer.local"));
        assert!(is_local_url("http://[::1]:9"));
        assert!(is_local_url("http://api:8080"));
        assert!(is_local_url("http://shop.test"));
        assert!(!is_local_url("https://api.example.com"));
        assert!(!is_local_url("https://8.8.8.8"));
        let env = Environment {
            url: "https://api.example.com".into(),
            ..Default::default()
        };
        assert!(!env.mutations_allowed());
        let env = Environment {
            url: "https://api.example.com".into(),
            allow_mutations: Some(true),
            ..Default::default()
        };
        assert!(env.mutations_allowed());
    }

    #[test]
    fn overrides_merge_onto_base_rules() {
        let base = Comparison {
            ignore: vec!["$.a".into()],
            ..Default::default()
        };
        let merged = base.with(&ComparisonOverride {
            ignore: vec!["$.b".into()],
            arrays: Some(ArrayMode::Unordered),
            ..Default::default()
        });
        assert_eq!(merged.ignore, vec!["$.a".to_string(), "$.b".to_string()]);
        assert_eq!(merged.arrays, ArrayMode::Unordered);
    }
}
