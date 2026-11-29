//! Resource identity across independently initialised environments.
//!
//! The model is two installations of the same small application, each of which generated its
//! own identifiers at first start. Nothing in it is specific to any product.
//!
//! What these tests hold the engine to (owner, 28 November 2026):
//!
//! * Nothing is paired because it looks alike. Matching contents, a unique email, the same
//!   position in a list: none of them establishes that two resources are the same resource.
//!   They are *proposed* as keys and pair nothing until a person declares them.
//! * What a person did declare (a natural key, a stated mapping) is applied, reported with
//!   its evidence, and counted as verified correspondence.
//! * Nothing about time or order is assumed. A recorded time that differs and a list in a
//!   different order are reported, and settled only by an approved rule.
//! * Whatever cannot be established is inconclusive: never a match.
//! * No declared key and no approved rule may hide a regression. The second half injects one
//!   regression at a time into installations that are fully configured, and each must still
//!   be reported.

use parity_engine::config::Config;
use parity_engine::report::{Outcome, ReasonCode, Report};
use parity_engine::rules::{Rule, RuleKind};
use parity_engine::runner::{run, RunOptions};
use parity_engine::scenario::{parse_workflows, Scenario};
use parity_engine::transport::{PreparedRequest, RawResponse, Side, Transport, TransportError};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

/// A deliberate defect in the candidate.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Fault {
    None,
    /// Ada is an administrator in the baseline and an editor in the candidate.
    WrongRole,
    /// Cy does not exist in the candidate.
    MissingUser,
    /// The settings name a different owner.
    WrongOwner,
    /// A user refers to a role that does not exist anywhere.
    DanglingRole,
    /// The administrator role lost a policy.
    LostPolicy,
    /// `/users/me` answers with a different user.
    WrongCurrentUser,
    /// `/users/me` is forbidden.
    Forbidden,
    /// Identifiers became numbers.
    IdentifierType,
    /// The role's name changed.
    Renamed,
    /// The link to a user's avatar names another user.
    WrongLink,
    /// The user list is sorted by email, descending, instead of by identifier.
    Resorted,
}

struct Installation {
    /// Whether each side generated its own identifiers.
    independent: bool,
    fault: Fault,
    /// Two more teams that nothing but their identifier tells apart.
    twins: bool,
    /// Adds a member that is new on every request.
    request_id: bool,
    counter: std::sync::atomic::AtomicUsize,
}

impl Installation {
    fn new(independent: bool, fault: Fault) -> Arc<Self> {
        Arc::new(Installation {
            independent,
            fault,
            twins: false,
            request_id: false,
            counter: Default::default(),
        })
    }

    /// An identifier as this side generated it: a UUID whose digits depend on the side.
    fn id(&self, side: Side, kind: u8, n: u8) -> String {
        let salt: u32 = if self.independent && side == Side::Candidate {
            0x9e37_79b9
        } else {
            0x1234_5678
        };
        let mixed = salt
            .wrapping_mul(u32::from(kind) * 31 + u32::from(n) * 7 + 1)
            .rotate_left(u32::from(n) + 3);
        format!("{mixed:08x}-{kind:02x}{n:02x}-4a6b-9c1d-{:012x}", u64::from(mixed ^ salt))
    }

    fn answer(&self, side: Side, path: &str) -> (u16, Value) {
        let fault = if side == Side::Candidate { self.fault } else { Fault::None };
        let own = if side == Side::Baseline {
            "http://baseline.test"
        } else {
            "http://candidate.test"
        };
        let (user, role, policy, team) = (1u8, 2u8, 3u8, 4u8);
        let id = |kind: u8, n: u8| -> Value {
            if fault == Fault::IdentifierType {
                json!(u32::from(kind) * 100 + u32::from(n))
            } else {
                json!(self.id(side, kind, n))
            }
        };
        let text = |kind: u8, n: u8| self.id(side, kind, n);
        let role_of = |n: u8| match (n, fault) {
            (1, Fault::WrongRole) => id(role, 2),
            (2, Fault::DanglingRole) => json!("deadbeef-0000-4a6b-9c1d-00000000dead"),
            (1, _) => id(role, 1),
            _ => id(role, 2),
        };
        let users: Vec<(u8, &str)> = [
            (1, "ada@example.com"),
            (2, "bob@example.com"),
            (3, "cy@example.com"),
            (4, "di@example.com"),
        ]
        .into_iter()
        .filter(|(n, _)| !(fault == Fault::MissingUser && *n == 3))
        .collect();
        let user_doc = |n: u8, email: &str| {
            json!({
                "id": id(user, n),
                "email": email,
                "role": role_of(n),
                "avatar": format!("{own}/assets/{}", text(user, if fault == Fault::WrongLink && n == 1 { 2 } else { n })),
                "created_at": if side == Side::Baseline || !self.independent { "2026-01-01T10:00:00Z" } else { "2026-03-09T16:20:00Z" },
            })
        };
        let extra = |mut doc: Value| {
            if self.request_id {
                let n = self.counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                doc["request_id"] = json!(format!("{:08x}-0000-4a6b-9c1d-{:012x}", (n * 2654435761) & 0xffff_ffff, n));
            }
            doc
        };
        match path {
            "/users" => {
                let mut list: Vec<Value> = users.iter().map(|(n, email)| user_doc(*n, email)).collect();
                if fault == Fault::Resorted {
                    list.sort_by(|a, b| b["email"].as_str().cmp(&a["email"].as_str()));
                } else {
                    // Each installation lists by its own identifiers.
                    list.sort_by(|a, b| a["id"].to_string().cmp(&b["id"].to_string()));
                }
                (200, extra(json!({ "data": list })))
            }
            "/users/me" => match fault {
                Fault::Forbidden => (403, json!({"errors": [{"message": "forbidden"}]})),
                Fault::WrongCurrentUser => (200, json!({ "data": user_doc(2, "bob@example.com") })),
                _ => (200, extra(json!({ "data": user_doc(1, "ada@example.com") }))),
            },
            "/roles" => {
                let mut admin_policies = vec![id(policy, 1), id(policy, 2)];
                if fault == Fault::LostPolicy {
                    admin_policies.pop();
                }
                let mut list = vec![
                    json!({"id": id(role, 1), "name": if fault == Fault::Renamed { "Superuser" } else { "Administrator" }, "policies": admin_policies}),
                    json!({"id": id(role, 2), "name": "Editor", "policies": [id(policy, 3)]}),
                ];
                list.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
                (200, json!({ "data": list }))
            }
            "/policies" => (
                200,
                json!({ "data": [
                    {"id": id(policy, 1), "name": "Full access", "role": id(role, 1)},
                    // Two policies with the same name, told apart only by the role each belongs to.
                    {"id": id(policy, 2), "name": "Default", "role": id(role, 1)},
                    {"id": id(policy, 3), "name": "Default", "role": id(role, 2)},
                ]}),
            ),
            "/teams" => {
                let mut list = vec![json!({"id": id(team, 1), "name": "Platform"})];
                if self.twins {
                    list.push(json!({"id": id(team, 2), "name": "Core"}));
                    list.push(json!({"id": id(team, 3), "name": "Core"}));
                }
                (200, json!({ "data": list }))
            }
            "/settings" => (
                200,
                json!({ "data": {
                    "id": 1,
                    "project_name": "Example",
                    "owner": id(user, if fault == Fault::WrongOwner { 2 } else { 1 }),
                    "default_role": id(role, 2),
                    "default_team": id(team, 1),
                }}),
            ),
            // One user, by the identifier this side lists it under.
            other => match other
                .strip_prefix("/users/")
                .and_then(|wanted| users.iter().find(|(n, _)| self.id(side, user, *n) == wanted))
            {
                Some((n, email)) => (200, json!({ "data": user_doc(*n, email) })),
                None => (404, json!({"errors": [{"message": "not found"}]})),
            },
        }
    }
}

struct Wire(Arc<Installation>);

impl Transport for Wire {
    async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        let path = request
            .url
            .split("://")
            .nth(1)
            .and_then(|rest| rest.find('/').map(|at| &rest[at..]))
            .unwrap_or("/");
        let path = path.split('?').next().unwrap_or("/");
        let (status, body) = self.0.answer(side, path);
        Ok(RawResponse {
            status,
            headers: vec![("content-type".into(), "application/json".into())],
            body: serde_json::to_vec(&body).unwrap(),
            duration: Duration::from_millis(1),
        })
    }
}

fn config(extra: &str) -> Config {
    let raw = format!(
        "version: 1\nenvironments:\n  baseline: {{ url: \"http://baseline.test\" }}\n  candidate: {{ url: \"http://candidate.test\" }}\nexecution: {{ nondeterminism_check: off }}\n{extra}"
    );
    let mut config = Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
    // The credential check has its own tests (`tests/rules.rs`) and would add requests here.
    config.execution.preflight = false;
    config
}

const PATHS: [&str; 6] = ["/users", "/users/me", "/roles", "/policies", "/teams", "/settings"];

fn scenarios() -> Vec<Scenario> {
    PATHS
        .iter()
        .flat_map(|path| {
            parse_workflows(
                &format!("name: GET {path}\nsteps:\n  - request: GET {path}\n"),
                Path::new("w.yaml"),
                "w.yaml",
            )
            .unwrap()
        })
        .collect()
}

async fn compare(installation: &Arc<Installation>, extra: &str) -> Report {
    compare_with(installation, extra, Vec::new()).await
}

async fn compare_with(installation: &Arc<Installation>, extra: &str, rules: Vec<Rule>) -> Report {
    let mut config = config(extra);
    // `recorded_time` and `volatile` are off by default (a different value of the same kind
    // satisfies them). These tests are about what such rules do where a project switches
    // them on; `tests/rules.rs` is about why they are off.
    for rule in &rules {
        if rule.kind.experimental() && !config.experimental_rules.contains(&rule.kind) {
            config.experimental_rules.push(rule.kind);
        }
    }
    config.approved = rules;
    run(
        &config,
        &scenarios(),
        &Wire(installation.clone()),
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap()
}

/// What a person who knows this application would declare: what identifies each resource.
/// A policy is told apart by its name and the role it belongs to; that `role` holds the
/// identifier of a role is said, not guessed.
const KEYS: &str = "identity:\n  resources:\n    - { name: users, request: GET /users, key: [email] }\n    - { name: roles, request: GET /roles, key: [name] }\n    - { name: policies, request: GET /policies, key: [name, role], references: { role: roles } }\n    - { name: teams, request: GET /teams, key: [name] }\n";

/// And the rules they would approve after looking at the first run: each user's creation time
/// is that installation's own record, and the user list comes in the order of identifiers.
fn approved() -> Vec<Rule> {
    vec![
        Rule::new(RuleKind::RecordedTime, "GET /users", "$.data[*].created_at"),
        Rule::new(RuleKind::RecordedTime, "GET /users/me", "$.data.created_at"),
        Rule::new(RuleKind::Unordered, "GET /users", "$.data"),
    ]
}

fn outcome<'a>(report: &'a Report, path: &str) -> &'a parity_engine::report::ScenarioResult {
    report.scenarios.iter().find(|s| s.name == format!("GET {path}")).unwrap()
}

fn differences(report: &Report, path: &str) -> Vec<String> {
    outcome(report, path)
        .steps
        .iter()
        .flat_map(|s| &s.differences)
        .filter(|d| d.unsettled.is_none())
        .map(|d| d.path.clone())
        .collect()
}

fn summary(report: &Report) -> String {
    report
        .scenarios
        .iter()
        .map(|s| {
            format!(
                "{}: {:?} {:?}\n{}",
                s.name,
                s.outcome,
                s.reason_code,
                s.steps
                    .iter()
                    .flat_map(|x| &x.differences)
                    .map(|d| format!("    {}\n", d.message))
                    .collect::<String>()
            )
        })
        .collect()
}

// ───────────────────────────── nothing is assumed ─────────────────────────────

/// Two identical installations, every identifier different, nothing declared. The engine does
/// not know which resource is which and does not pretend to: every scenario is inconclusive,
/// none is a match, none is a change, and nothing was paired.
#[tokio::test]
async fn with_nothing_declared_nothing_is_paired_and_nothing_is_called_equal() {
    let report = compare(&Installation::new(true, Fault::None), "").await;
    assert_eq!(report.summary.unchanged, 0, "{}", summary(&report));
    assert_eq!(report.summary.changed, 0, "{}", summary(&report));
    for path in PATHS {
        assert_eq!(
            outcome(&report, path).outcome,
            Outcome::Inconclusive,
            "{path}\n{}",
            summary(&report)
        );
        assert_eq!(outcome(&report, path).reason_code, Some(ReasonCode::IdentityUnresolved), "{path}");
    }
    let identity = report.identity.as_ref().unwrap();
    assert_eq!(identity.environments, "independent");
    assert!(
        identity.mappings.is_empty(),
        "nothing is paired on resemblance: {:#?}",
        identity.mappings
    );
    assert_eq!(report.summary.normalized.identity, 0);
    assert_eq!(report.summary.normalized.by_approval(), 0);

    // What would pair them is proposed, with the evidence, and applied to nothing.
    let users = report
        .suggestions
        .iter()
        .find(|s| s.rule.kind == RuleKind::NaturalKey && s.rule.operation == "GET /users")
        .unwrap_or_else(|| panic!("no key proposed for users: {:#?}", report.suggestions));
    assert_eq!(users.rule.key, ["email"]);
    assert!(users.rule.evidence.contains("unique in both"), "{}", users.rule.evidence);
    assert!(
        users
            .semantics
            .contains("a reference to a different resource is still a difference"),
        "{}",
        users.semantics
    );
    assert!(report
        .suggestions
        .iter()
        .any(|s| s.rule.operation == "GET /roles" && s.rule.key == ["name"]));
    // The two policies called `Default` have no member that is unique: nothing is proposed for
    // them, and the report says they could not be told apart.
    assert!(!report.suggestions.iter().any(|s| s.rule.operation == "GET /policies"));
    assert!(
        identity.ambiguous.iter().any(|a| a.source == "GET /policies"),
        "{:#?}",
        identity.ambiguous
    );
}

/// The same installations, with what identifies each resource declared. Identifiers and
/// references are now compared through the declared correspondence. What remains is exactly
/// what was not declared: each installation's own creation times, and a list in the order of
/// identifiers. Neither is assumed away.
#[tokio::test]
async fn declared_keys_pair_resources_and_assume_nothing_else() {
    let report = compare(&Installation::new(true, Fault::None), KEYS).await;
    for path in ["/roles", "/policies", "/teams", "/settings"] {
        assert_eq!(outcome(&report, path).outcome, Outcome::Unchanged, "{path}\n{}", summary(&report));
        assert_eq!(
            serde_json::to_value(outcome(&report, path).equivalence).unwrap(),
            "verified",
            "{path}: equal through a declared correspondence, and the report says so"
        );
    }
    // A creation time recorded separately by each installation: not a change, not a match.
    let me = outcome(&report, "/users/me");
    assert_eq!(me.outcome, Outcome::Inconclusive, "{}", summary(&report));
    assert_eq!(me.reason_code, Some(ReasonCode::RuleNeeded));
    // The same users in a different order is reported as a change of order. Whether order
    // matters is not the engine's to decide.
    let users = outcome(&report, "/users");
    assert_eq!(users.outcome, Outcome::Changed, "{}", summary(&report));
    assert_eq!(users.steps[0].differences[0].kind.as_str(), "order_changed");

    // Every pair is in the report with what it rests on.
    let identity = report.identity.as_ref().unwrap();
    let ada = identity
        .mappings
        .iter()
        .find(|m| m.label == "users[email=ada@example.com]")
        .unwrap();
    assert_eq!(serde_json::to_value(ada.evidence).unwrap(), "natural_key");
    assert!(ada.applied > 0 && ada.baseline != ada.candidate);
    // Two policies share a name; the declared key includes the role, which tells them apart.
    assert_eq!(
        identity.mappings.iter().filter(|m| m.label.starts_with("policies[")).count(),
        3,
        "{:#?}",
        identity.mappings
    );
    assert!(identity.conflicts.is_empty());

    // A rule is proposed for the order of the list, scoped to one operation and one location.
    // None is proposed for the creation times: a rule that accepts any two past times would
    // not notice a wrong one, so that kind is proposed only where a project asks for it.
    let kinds = |report: &Report| -> Vec<(String, String, String)> {
        report
            .suggestions
            .iter()
            .map(|s| (s.rule.kind.as_str().to_string(), s.rule.operation.clone(), s.rule.path.clone()))
            .collect()
    };
    assert_eq!(
        kinds(&report),
        [("unordered".to_string(), "GET /users".to_string(), "$.data".to_string())]
    );

    let asked = compare(
        &Installation::new(true, Fault::None),
        &format!("experimental_rules: [recorded_time]\n{KEYS}"),
    )
    .await;
    let proposed = kinds(&asked);
    for wanted in [
        ("recorded_time", "GET /users/me", "$.data.created_at"),
        ("unordered", "GET /users", "$.data"),
    ] {
        assert!(
            proposed.contains(&(wanted.0.to_string(), wanted.1.to_string(), wanted.2.to_string())),
            "{wanted:?} not proposed: {proposed:#?}"
        );
    }
    let time = asked.suggestions.iter().find(|s| s.rule.operation == "GET /users/me").unwrap();
    assert_eq!(
        (time.differences, time.scenarios.len(), time.would_settle),
        (1, 1, 1),
        "what it would change is stated"
    );
    assert!(
        time.disregards.contains("however far apart"),
        "and exactly what it would set aside: {}",
        time.disregards
    );
}

/// With the keys declared and the three rules approved, the two installations compare as
/// equal, and the report says for each scenario on what: observed, verified, or approved.
#[tokio::test]
async fn approved_rules_settle_what_was_left_open_and_are_counted() {
    let rules = approved();
    let report = compare_with(&Installation::new(true, Fault::None), KEYS, rules.clone()).await;
    for path in PATHS {
        assert_eq!(outcome(&report, path).outcome, Outcome::Unchanged, "{path}\n{}", summary(&report));
    }
    assert_eq!(serde_json::to_value(outcome(&report, "/users").equivalence).unwrap(), "approved");
    assert_eq!(serde_json::to_value(outcome(&report, "/users/me").equivalence).unwrap(), "approved");
    assert_eq!(serde_json::to_value(outcome(&report, "/roles").equivalence).unwrap(), "verified");
    assert_eq!((report.summary.equivalence.approved, report.summary.equivalence.verified), (2, 4));
    assert!(report.suggestions.is_empty(), "{:#?}", report.suggestions);
    // Each rule reports how many values it decided.
    for rule in &rules {
        let applied = report.rules.iter().find(|r| r.id == rule.id).unwrap();
        assert!(applied.applied > 0, "{applied:?}");
    }
    let line = parity_engine::render::approved_line(&report).unwrap();
    assert!(line.contains("3 rules of the rules file"), "{line}");

    // A rule for an operation that does not occur decides nothing, and the run says so.
    let mut stale = rules;
    stale.push(Rule::new(RuleKind::Volatile, "GET /gone", "$.x"));
    let report = compare_with(&Installation::new(true, Fault::None), KEYS, stale).await;
    assert!(
        report.policy.warnings.iter().any(|w| w.contains("decided nothing in this run")),
        "{:?}",
        report.policy.warnings
    );
}

/// A key that two resources share identifies neither. The scenario is inconclusive, and the
/// report says what could not be told apart. Stating the pairs outright resolves it.
#[tokio::test]
async fn a_key_that_is_not_unique_pairs_nothing() {
    let mut installation = Installation::new(true, Fault::None);
    Arc::get_mut(&mut installation).unwrap().twins = true;
    let report = compare_with(&installation, KEYS, approved()).await;
    let teams = outcome(&report, "/teams");
    assert_eq!(teams.outcome, Outcome::Inconclusive, "{}", summary(&report));
    assert_eq!(teams.reason_code, Some(ReasonCode::IdentityUnresolved));
    let identity = report.identity.as_ref().unwrap();
    let twins = identity.ambiguous.iter().find(|a| a.source == "GET /teams").unwrap();
    assert_eq!((twins.baseline, twins.candidate), (2, 2));
    assert_eq!(identity.unresolved_scenarios, 1);
    assert!(
        identity.mappings.iter().any(|m| m.label == "teams[name=Platform]"),
        "the unique one is still paired"
    );
    assert!(
        report.policy.warnings.iter().any(|w| w.contains("inconclusive")),
        "{:?}",
        report.policy
    );

    let (b2, c2) = (installation.id(Side::Baseline, 4, 2), installation.id(Side::Candidate, 4, 2));
    let (b3, c3) = (installation.id(Side::Baseline, 4, 3), installation.id(Side::Candidate, 4, 3));
    let stated = compare_with(
        &installation,
        &KEYS.replace(
            "identity:\n",
            &format!("identity:\n  map:\n    - {{ name: core team, baseline: \"{b2}\", candidate: \"{c2}\" }}\n    - {{ name: other core team, baseline: \"{b3}\", candidate: \"{c3}\" }}\n"),
        ),
        approved(),
    )
    .await;
    assert_eq!(outcome(&stated, "/teams").outcome, Outcome::Unchanged, "{}", summary(&stated));
    let explicit = stated
        .identity
        .as_ref()
        .unwrap()
        .mappings
        .iter()
        .find(|m| m.label == "core team")
        .unwrap();
    assert_eq!(serde_json::to_value(explicit.evidence).unwrap(), "explicit");
}

/// A stated mapping that a declared key contradicts is not quietly preferred and not quietly
/// overridden: the identifier is paired with nothing and the report says why.
#[tokio::test]
async fn a_mapping_that_contradicts_a_declared_key_is_a_conflict() {
    let installation = Installation::new(true, Fault::None);
    let (ada, bob) = (installation.id(Side::Baseline, 1, 1), installation.id(Side::Candidate, 1, 2));
    let report = compare_with(
        &installation,
        &KEYS.replace(
            "identity:\n",
            &format!("identity:\n  map:\n    - {{ baseline: \"{ada}\", candidate: \"{bob}\" }}\n"),
        ),
        approved(),
    )
    .await;
    let identity = report.identity.as_ref().unwrap();
    assert!(!identity.conflicts.is_empty(), "{identity:#?}");
    assert!(identity.conflicts[0].explanation.contains("paired with neither"));
    let me = outcome(&report, "/users/me");
    assert_eq!(me.outcome, Outcome::Inconclusive, "{}", summary(&report));
    assert_eq!(me.reason_code, Some(ReasonCode::IdentityUnresolved));
}

/// A member that is new on every request is noise that replaying the baseline identifies. It
/// is inconclusive, a `volatile` rule is proposed with that evidence, and nothing is settled
/// until it is approved.
#[tokio::test]
async fn a_value_generated_per_request_gets_a_proposal_not_a_pass() {
    let mut installation = Installation::new(true, Fault::None);
    Arc::get_mut(&mut installation).unwrap().request_id = true;
    let run_with = |rules: Vec<Rule>| {
        let installation = installation.clone();
        async move {
            let raw = format!("version: 1\nenvironments:\n  baseline: {{ url: \"http://baseline.test\" }}\n  candidate: {{ url: \"http://candidate.test\" }}\nexecution: {{ preflight: false }}\nexperimental_rules: [volatile, recorded_time]\n{KEYS}");
            let mut config = Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
            config.approved = rules;
            run(
                &config,
                &scenarios(),
                &Wire(installation),
                &RunOptions::default(),
                &CancellationToken::new(),
                &|_| {},
            )
            .await
            .unwrap()
        }
    };
    let mut rules = approved();
    let report = run_with(rules.clone()).await;
    let me = outcome(&report, "/users/me");
    assert_eq!(me.outcome, Outcome::Inconclusive, "{}", summary(&report));
    assert_eq!(me.reason_code, Some(ReasonCode::Nondeterministic));
    let proposal = report
        .suggestions
        .iter()
        .find(|s| s.rule.kind == RuleKind::Volatile && s.rule.operation == "GET /users/me")
        .unwrap();
    assert_eq!(proposal.rule.path, "$.request_id");
    assert!(proposal.rule.evidence.contains("two requests to the baseline"));

    rules.push(proposal.rule.clone());
    let settled = run_with(rules).await;
    assert_eq!(outcome(&settled, "/users/me").outcome, Outcome::Unchanged, "{}", summary(&settled));
}

// ───────────────────────────── regressions must still be seen ─────────────────────────────

/// Installations with every key declared and every proposed rule approved: the configuration
/// in which the most is being set aside. Each deliberate defect is still reported as a change
/// at the place it was made.
#[tokio::test]
async fn declared_keys_and_approved_rules_do_not_conceal_regressions() {
    let cases: Vec<(Fault, &str, &str)> = vec![
        (Fault::WrongRole, "/users/me", "$.data.role"),
        (Fault::WrongOwner, "/settings", "$.data.owner"),
        (Fault::DanglingRole, "/users", "role"),
        (Fault::LostPolicy, "/roles", "policies"),
        (Fault::WrongCurrentUser, "/users/me", "$.data"),
        (Fault::Renamed, "/roles", "$.data"),
        (Fault::WrongLink, "/users/me", "$.data.avatar"),
        (Fault::IdentifierType, "/users/me", "$.data.id"),
        (Fault::MissingUser, "/users", "$.data"),
    ];
    for (fault, path, at) in cases {
        let report = compare_with(&Installation::new(true, fault), KEYS, approved()).await;
        let scenario = outcome(&report, path);
        assert_eq!(
            scenario.outcome,
            Outcome::Changed,
            "{fault:?} at {path} was not reported\n{}",
            summary(&report)
        );
        let found = differences(&report, path);
        assert!(
            found.iter().any(|p| p.contains(at)),
            "{fault:?}: expected a difference at {at}, got {found:?}"
        );
        assert_ne!(report.policy.exit_code, 0, "{fault:?}");
    }
}

/// A wrong relationship says which resource was expected and which was found.
#[tokio::test]
async fn a_wrong_relationship_is_explained_in_terms_of_resources() {
    let report = compare_with(&Installation::new(true, Fault::WrongRole), KEYS, approved()).await;
    let message = outcome(&report, "/users/me")
        .steps
        .iter()
        .flat_map(|s| &s.differences)
        .find(|d| d.path == "$.data.role")
        .map(|d| d.message.clone())
        .unwrap();
    assert!(message.contains("refers to a different resource"), "{message}");
    assert!(
        message.contains("roles[name=Administrator]") && message.contains("roles[name=Editor]"),
        "{message}"
    );
}

/// A resource that is missing from the candidate is a removed element, and is counted.
#[tokio::test]
async fn a_missing_resource_is_reported() {
    let report = compare_with(&Installation::new(true, Fault::MissingUser), KEYS, approved()).await;
    let users = outcome(&report, "/users");
    assert_eq!(users.outcome, Outcome::Changed, "{}", summary(&report));
    let kinds: Vec<String> = users.steps[0].differences.iter().map(|d| d.kind.as_str().to_string()).collect();
    assert!(kinds.contains(&"element_removed".to_string()), "{kinds:?}");
    assert_eq!(report.identity.as_ref().unwrap().only_in_baseline, 1);
}

/// A permission that changed is never a match, whatever the identifiers are.
#[tokio::test]
async fn an_authorisation_change_is_not_absorbed() {
    let report = compare_with(&Installation::new(true, Fault::Forbidden), KEYS, approved()).await;
    assert_ne!(outcome(&report, "/users/me").outcome, Outcome::Unchanged, "{}", summary(&report));
}

/// With `unordered` approved for the user list, its order is no longer compared, and the
/// rule is counted. Without it, a list sorted by something else is a change of order.
#[tokio::test]
async fn order_is_compared_until_a_person_says_it_does_not_matter() {
    let without: Vec<Rule> = approved().into_iter().filter(|r| r.kind != RuleKind::Unordered).collect();
    let report = compare_with(&Installation::new(true, Fault::Resorted), KEYS, without).await;
    let users = outcome(&report, "/users");
    assert_eq!(users.outcome, Outcome::Changed, "{}", summary(&report));
    assert_eq!(users.steps[0].differences[0].kind.as_str(), "order_changed");
    // The rule covers the order, and only the order: a user who disappears is still reported.
    let with = compare_with(&Installation::new(true, Fault::Resorted), KEYS, approved()).await;
    assert_eq!(outcome(&with, "/users").outcome, Outcome::Unchanged, "{}", summary(&with));
    let missing = compare_with(&Installation::new(true, Fault::MissingUser), KEYS, approved()).await;
    assert_eq!(outcome(&missing, "/users").outcome, Outcome::Changed);
}

/// Where both environments hold the same data under the same identifiers, an identifier that
/// differs is a change: nothing is downgraded to inconclusive, and nothing needs declaring.
#[tokio::test]
async fn in_shared_environments_a_different_identifier_is_a_change() {
    for fault in [Fault::WrongRole, Fault::WrongOwner, Fault::DanglingRole, Fault::WrongCurrentUser] {
        let report = compare(&Installation::new(false, fault), "").await;
        assert_eq!(report.identity.as_ref().unwrap().environments, "shared", "{fault:?}");
        assert!(report.summary.changed >= 1, "{fault:?}\n{}", summary(&report));
        assert_eq!(report.summary.inconclusive, 0, "{fault:?}\n{}", summary(&report));
    }
    let clean = compare(&Installation::new(false, Fault::None), "").await;
    assert_eq!(clean.summary.unchanged, 6, "{}", summary(&clean));
    // Equal value for value, or by each environment's own address in a link: nothing was approved.
    assert_eq!(clean.summary.equivalence.observed + clean.summary.equivalence.verified, 6);
    assert_eq!(clean.summary.equivalence.approved, 0);
    assert!(clean.suggestions.is_empty());
}

// ───────────────────────────── declared keys and variables ─────────────────────────────

/// Numbers are identifiers only where a natural key says which is which, and only in members
/// named as identifiers.
#[tokio::test]
async fn a_declared_natural_key_pairs_numeric_identifiers() {
    struct Shop;
    impl Transport for Shop {
        async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
            let baseline = side == Side::Baseline;
            let (tea, mug) = if baseline { (1, 2) } else { (12, 11) };
            let products = [
                json!({"id": tea, "sku": "TEA-1", "stock": 12}),
                json!({"id": mug, "sku": "MUG-7", "stock": 11}),
            ];
            let body = if request.url.ends_with("/products") {
                json!(products)
            } else if let Some(wanted) = request.url.split("/products/").nth(1) {
                // One product, by the identifier this side lists it under.
                let wanted = wanted.parse::<i64>().ok();
                match products.iter().find(|product| product["id"].as_i64() == wanted && wanted.is_some()) {
                    Some(product) => product.clone(),
                    None => {
                        return Ok(RawResponse {
                            status: 404,
                            headers: vec![("content-type".into(), "application/json".into())],
                            body: b"{\"error\":\"no such product\"}".to_vec(),
                            duration: Duration::from_millis(1),
                        })
                    }
                }
            } else {
                // The candidate's order line points at the mug where the baseline's points at the tea.
                let wrong = request.url.ends_with("/orders/wrong");
                json!({"lines": [{"product_id": if !baseline && wrong { mug } else { tea }, "quantity": if baseline { 1 } else { 12 }}]})
            };
            Ok(RawResponse {
                status: 200,
                headers: vec![("content-type".into(), "application/json".into())],
                body: serde_json::to_vec(&body).unwrap(),
                duration: Duration::from_millis(1),
            })
        }
    }
    let keyed = |discover: &str| {
        config(&format!(
            "identity:\n{discover}  resources:\n    - {{ name: products, request: GET /products, key: [sku] }}\ncomparison:\n  array_rules:\n    - {{ path: \"$\", order: unordered, key: id }}\n"
        ))
    };
    let config = keyed("");
    // The read of one product shows that products have an address of their own: each
    // environment is asked for every product it lists, which confirms what the key paired.
    let scenarios: Vec<Scenario> = ["/products", "/products/1", "/orders/right", "/orders/wrong"]
        .iter()
        .flat_map(|path| {
            parse_workflows(
                &format!("name: GET {path}\nsteps:\n  - request: GET {path}\n"),
                Path::new("w.yaml"),
                "w.yaml",
            )
            .unwrap()
        })
        .collect();
    let report = run(
        &config,
        &scenarios,
        &Shop,
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap();
    assert_eq!(outcome(&report, "/products").outcome, Outcome::Unchanged, "{}", summary(&report));
    assert_eq!(outcome(&report, "/products/1").outcome, Outcome::Unchanged, "{}", summary(&report));
    // `quantity` is 1 against 12, the very pair that `product_id` is allowed: it is not an identifier.
    assert_eq!(
        differences(&report, "/orders/right"),
        ["$.lines[0].quantity"],
        "{}",
        summary(&report)
    );
    let wrong = differences(&report, "/orders/wrong");
    assert!(wrong.contains(&"$.lines[0].product_id".to_string()), "{wrong:?}");
    let mapping = &report.identity.as_ref().unwrap().mappings;
    assert!(
        mapping
            .iter()
            .any(|m| m.label == "products[sku=TEA-1]" && m.baseline == json!(1) && m.candidate == json!(12)),
        "{mapping:#?}"
    );
    assert!(
        mapping.iter().all(|m| serde_json::to_value(m.standing).unwrap() == "confirmed"),
        "{mapping:#?}"
    );

    // F08: with nothing in the run to confirm them (no read beyond the declared list), the
    // two lists alone do not establish that the candidate's identifiers are right. The list
    // is then neither a match nor a change. A reference that agrees with the pair is still
    // equal, and one that does not is still a different resource.
    let report = run(
        &keyed("  discover: 0\n"),
        &scenarios,
        &Shop,
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap();
    let products = outcome(&report, "/products");
    assert_eq!(products.outcome, Outcome::Inconclusive, "{}", summary(&report));
    assert_eq!(products.reason_code, Some(ReasonCode::IdentityUnresolved));
    assert_eq!(
        differences(&report, "/orders/right"),
        ["$.lines[0].quantity"],
        "{}",
        summary(&report)
    );
    assert!(differences(&report, "/orders/wrong").contains(&"$.lines[0].product_id".to_string()));
}

/// A variable given a different value for each environment is each environment's name for
/// the same thing.
#[tokio::test]
async fn environment_variables_are_each_environments_own_value() {
    struct Tenants;
    impl Transport for Tenants {
        async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
            let tenant = request.url.rsplit('/').next().unwrap_or_default().to_string();
            let other = if side == Side::Baseline { "tenant-acme-1" } else { "tenant-zeta-9" };
            let body = json!({"tenant": tenant, "billing_tenant": if request.url.contains("wrong") { other.to_string() } else { tenant.clone() }, "self": format!("/tenants/{tenant}")});
            Ok(RawResponse {
                status: 200,
                headers: vec![("content-type".into(), "application/json".into())],
                body: serde_json::to_vec(&body).unwrap(),
                duration: Duration::from_millis(1),
            })
        }
    }
    let raw = "version: 1\nenvironments:\n  baseline: { url: \"http://baseline.test\", variables: { tenant: tenant-acme-1 } }\n  candidate: { url: \"http://candidate.test\", variables: { tenant: tenant-beta-2 } }\nexecution: { nondeterminism_check: off }\n";
    let config = Config::parse(raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
    let scenarios = parse_workflows(
        "name: tenant\nsteps:\n  - request: GET /tenants/{{tenant}}\n",
        Path::new("w.yaml"),
        "w.yaml",
    )
    .unwrap();
    let report = run(
        &config,
        &scenarios,
        &Tenants,
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap();
    assert_eq!(report.scenarios[0].outcome, Outcome::Unchanged, "{}", summary(&report));
    let mapping = &report.identity.as_ref().unwrap().mappings[0];
    assert_eq!(mapping.label, "variable tenant");
    assert!(mapping.applied >= 2);
}

/// Nothing is sent to find out what exists except reads, and a declared resource must be one.
#[tokio::test]
async fn identity_is_established_with_reads_only() {
    let config = config("identity:\n  resources:\n    - { name: users, request: POST /users, key: [email] }\n");
    let error = run(
        &config,
        &scenarios(),
        &Wire(Installation::new(true, Fault::None)),
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("not a read-only request"), "{}", error.message);
}

// ───────────────────────────── the edges of the two rules that follow from identity ─────────────────────────────

struct Fixed(fn(Side, &str) -> Value);

impl Transport for Fixed {
    async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        let path = request
            .url
            .split("://")
            .nth(1)
            .and_then(|rest| rest.find('/').map(|at| &rest[at..]))
            .unwrap_or("/");
        Ok(RawResponse {
            status: 200,
            headers: vec![("content-type".into(), "application/json".into())],
            body: serde_json::to_vec(&(self.0)(side, path)).unwrap(),
            duration: Duration::from_millis(1),
        })
    }
}

async fn fixed(answer: fn(Side, &str) -> Value, paths: &[&str], extra: &str) -> Report {
    let scenarios: Vec<Scenario> = paths
        .iter()
        .flat_map(|path| {
            parse_workflows(
                &format!("name: GET {path}\nsteps:\n  - request: GET {path}\n"),
                Path::new("w.yaml"),
                "w.yaml",
            )
            .unwrap()
        })
        .collect();
    run(
        &config(extra),
        &scenarios,
        &Fixed(answer),
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap()
}

/// What each kind of approved rule still checks. A rule replaces equality by something weaker
/// at one location; these are the things that weaker requirement must go on catching.
#[tokio::test]
async fn every_kind_of_rule_still_reports_what_it_does_not_cover() {
    // (rule kind, baseline value, candidate value that the rule settles, candidate values it must not settle)
    let cases: Vec<(RuleKind, Value, Value, Vec<Value>)> = vec![
        (
            RuleKind::Volatile,
            json!("0b0e7c1f-1111-4a6b-9c1d-000000000001"),
            json!("9f8e7d6c-2222-4a6b-9c1d-00000000000a"),
            // Missing, another type, an object, and values that are no longer UUIDs.
            vec![
                json!(null),
                json!(7),
                json!({"id": "x"}),
                json!("0b0e7c1f-1111-4a6b-9c1d-000000000001x"),
                json!("req-2"),
            ],
        ),
        (
            RuleKind::Secret,
            json!("sk_aaaaaaaaaaaa"),
            json!("sk_bbbbbbbbbbbb"),
            vec![json!(null), json!(12), json!(["sk"])],
        ),
        (
            RuleKind::Clock,
            json!("2026-11-28T10:00:00Z"),
            json!("2026-11-28T10:00:20Z"),
            vec![json!("2026-11-28T10:05:00Z"), json!("28 Nov 2026"), json!(null), json!(1795860000)],
        ),
        (
            RuleKind::RecordedTime,
            json!("2026-01-01T10:00:00Z"),
            json!("2026-03-09T16:20:00Z"),
            vec![json!("1 Feb 2026"), json!(null), json!(""), json!(20260309)],
        ),
    ];
    for (kind, baseline, settled, uncovered) in cases {
        let member = if kind == RuleKind::Secret { "api_key" } else { "value" };
        let answer = |candidate: Value| {
            let baseline = baseline.clone();
            move |side: Side| json!({"name": "thing", "nested": {member: if side == Side::Baseline { baseline.clone() } else { candidate.clone() }}, "count": 3})
        };
        let compare = |candidate: Value, rules: Vec<Rule>| {
            let answer = answer(candidate);
            async move {
                struct Once<F>(F);
                impl<F: Fn(Side) -> Value + Send + Sync + 'static> Transport for Once<F> {
                    async fn send(&self, side: Side, _: &PreparedRequest) -> Result<RawResponse, TransportError> {
                        Ok(RawResponse {
                            status: 200,
                            headers: vec![("content-type".into(), "application/json".into())],
                            body: serde_json::to_vec(&(self.0)(side)).unwrap(),
                            duration: Duration::from_millis(1),
                        })
                    }
                }
                let mut config = config("");
                config.experimental_rules = vec![RuleKind::Volatile, RuleKind::Secret, RuleKind::RecordedTime];
                config.approved = rules;
                let scenarios = parse_workflows("name: thing\nsteps:\n  - request: GET /thing\n", Path::new("w.yaml"), "w.yaml").unwrap();
                run(
                    &config,
                    &scenarios,
                    &Once(answer),
                    &RunOptions::default(),
                    &CancellationToken::new(),
                    &|_| {},
                )
                .await
                .unwrap()
            }
        };
        let mut rule = Rule::new(kind, "GET /thing", &format!("$.nested.{member}"));
        if kind == RuleKind::Volatile {
            rule.format = Some("uuid".to_string());
        }
        // Without the rule: not a match.
        let before = compare(settled.clone(), Vec::new()).await;
        assert_ne!(before.scenarios[0].outcome, Outcome::Unchanged, "{kind:?} without a rule");
        // With it: settled, and counted.
        let after = compare(settled.clone(), vec![rule.clone()]).await;
        assert_eq!(
            after.scenarios[0].outcome,
            Outcome::Unchanged,
            "{kind:?}: {:?}",
            after.scenarios[0].steps[0].differences
        );
        assert_eq!(after.rules[0].applied, 1, "{kind:?}");
        // What it does not cover is still a change.
        for candidate in uncovered {
            let report = compare(candidate.clone(), vec![rule.clone()]).await;
            assert_eq!(
                report.scenarios[0].outcome,
                Outcome::Changed,
                "{kind:?} must not settle {candidate}"
            );
        }
        // And it covers one location: the same difference elsewhere is untouched by it.
        // Nor does it reach above its value: applied to the object that holds the value, or to
        // the whole answer, it settles nothing.
        for broad in ["$.nested", "$"] {
            let above = Rule::new(kind, "GET /thing", broad);
            assert_ne!(
                compare(settled.clone(), vec![above]).await.scenarios[0].outcome,
                Outcome::Unchanged,
                "{kind:?} at {broad}"
            );
        }
        let elsewhere = Rule::new(kind, "GET /thing", "$.other");
        assert_ne!(
            compare(settled.clone(), vec![elsewhere]).await.scenarios[0].outcome,
            Outcome::Unchanged,
            "{kind:?} elsewhere"
        );
        let other_operation = Rule::new(kind, "GET /other", &format!("$.nested.{member}"));
        assert_ne!(
            compare(settled, vec![other_operation]).await.scenarios[0].outcome,
            Outcome::Unchanged,
            "{kind:?} for another operation"
        );
    }
}

/// Found by the second held-out set (Meilisearch): where the environments share identifiers,
/// one object whose identifier changed in the candidate was taken for "the same resource under
/// another identifier" because its other members matched, and reported as unchanged. Matching
/// contents establish nothing now, in any number.
#[tokio::test]
async fn a_changed_identifier_is_not_explained_away_by_matching_contents() {
    fn answer(side: Side, path: &str) -> Value {
        let b = side == Side::Baseline;
        match path {
            "/documents" => json!({"results": [{"id": 1, "title": "Solaris"}, {"id": 2, "title": "Stalker"}, {"id": 3, "title": "Ikiru"}]}),
            "/documents/2" => json!({"id": if b { 2 } else { 1000005 }, "title": "Stalker", "year": 1979}),
            "/stats" => json!({"indexes": {"movies": {"fieldDistribution": {"id": if b { 3 } else { 1000006 }, "title": 3}}}}),
            // A whole list whose identifiers all changed and whose contents all match.
            "/keys" => json!([
                {"id": if b { "0b0e7c1f-1111-4a6b-9c1d-000000000001" } else { "9f8e7d6c-2222-4a6b-9c1d-00000000000a" }, "name": "Search key"},
                {"id": if b { "0b0e7c1f-1111-4a6b-9c1d-000000000002" } else { "9f8e7d6c-2222-4a6b-9c1d-00000000000b" }, "name": "Admin key"},
            ]),
            _ => json!({}),
        }
    }
    let report = fixed(answer, &["/documents", "/documents/2", "/stats"], "").await;
    assert_eq!(report.identity.as_ref().unwrap().environments, "shared", "{:?}", report.identity);
    assert_eq!(outcome(&report, "/documents/2").outcome, Outcome::Changed, "{}", summary(&report));
    assert_eq!(differences(&report, "/documents/2"), ["$.id"]);
    assert_eq!(outcome(&report, "/stats").outcome, Outcome::Changed, "{}", summary(&report));

    let keys = fixed(answer, &["/documents", "/keys"], "").await;
    assert_ne!(outcome(&keys, "/keys").outcome, Outcome::Unchanged, "{}", summary(&keys));
    assert!(keys.identity.as_ref().unwrap().mappings.is_empty());
    assert_eq!(keys.summary.normalized.identity, 0);
}

// ───────────────────────────── reading an item that exists ─────────────────────────────

/// A read of one item needs the identifier of an item. With the key of the list declared and nothing to create one, the
/// request is made for a resource found in both environments, each under its own identifier,
/// instead of for a made-up identifier that every version answers with 404.
#[tokio::test]
async fn an_item_read_asks_for_a_resource_that_exists_in_both_environments() {
    struct Api(std::sync::Mutex<Vec<(Side, String)>>);
    impl Transport for Api {
        async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
            let path = request
                .url
                .split("://")
                .nth(1)
                .and_then(|rest| rest.find('/').map(|at| &rest[at..]))
                .unwrap_or("/")
                .to_string();
            self.0.lock().unwrap().push((side, path.clone()));
            let ids = if side == Side::Baseline {
                ["0b0e7c1f-1111-4a6b-9c1d-000000000001", "0b0e7c1f-1111-4a6b-9c1d-000000000002"]
            } else {
                ["9f8e7d6c-2222-4a6b-9c1d-00000000000b", "9f8e7d6c-2222-4a6b-9c1d-00000000000a"]
            };
            // The candidate lists them the other way round.
            let emails = if side == Side::Baseline {
                ["ada@example.com", "bob@example.com"]
            } else {
                ["bob@example.com", "ada@example.com"]
            };
            let user = |i: usize| json!({"id": ids[i], "email": emails[i]});
            let (status, body) = match path.as_str() {
                "/users" => (200, json!([user(0), user(1)])),
                p => match (0..2).find(|i| p == format!("/users/{}", ids[*i])) {
                    Some(i) => (200, user(i)),
                    None => (404, json!({"error": "no such user"})),
                },
            };
            Ok(RawResponse {
                status,
                headers: vec![("content-type".into(), "application/json".into())],
                body: serde_json::to_vec(&body).unwrap(),
                duration: Duration::from_millis(1),
            })
        }
    }
    let document = "openapi: 3.0.3\ninfo: { title: t, version: '1' }\npaths:\n  /users:\n    get: { responses: { '200': { description: ok } } }\n  /users/{id}:\n    get:\n      parameters: [{ name: id, in: path, required: true, schema: { type: string, format: uuid } }]\n      responses: { '200': { description: ok } }\n";
    let config = config("generation: { variations: [valid], random_valid: 0 }\nidentity:\n  resources:\n    - { name: users, request: GET /users, key: [email] }\n");
    let root: Value = serde_yaml_ng::from_str(document).unwrap();
    let scenarios = parity_engine::sources::openapi::generate(
        &root,
        "openapi.yaml",
        &config.generation,
        &parity_engine::sources::openapi::Filter::default(),
        &[],
    )
    .unwrap();
    let api = Api(Default::default());
    let report = run(
        &config,
        &scenarios,
        &api,
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap();
    let item = report.scenarios.iter().find(|s| s.name.starts_with("GET /users/{id}")).unwrap();
    assert_eq!(item.outcome, Outcome::Unchanged, "{}", summary(&report));
    assert_eq!(
        serde_json::to_value(item.matched).unwrap(),
        "success",
        "it reached the success path"
    );
    let sent = api.0.lock().unwrap().clone();
    // Ada, in each environment: the first resource in the baseline's list, and her counterpart.
    assert!(
        sent.contains(&(Side::Baseline, "/users/0b0e7c1f-1111-4a6b-9c1d-000000000001".to_string())),
        "{sent:?}"
    );
    assert!(
        sent.contains(&(Side::Candidate, "/users/9f8e7d6c-2222-4a6b-9c1d-00000000000a".to_string())),
        "{sent:?}"
    );
    // Nothing but reads was sent to find her.
    assert!(report.identity.as_ref().unwrap().requests >= 1);
}

// ───────────────────────────── what identity says must not leak ─────────────────────────────

/// A member the configuration redacts is not shown in a mapping's label or reason either,
/// and still identifies the resource.
#[tokio::test]
async fn a_redacted_member_is_not_shown_as_the_reason_for_a_pair() {
    let report = compare_with(
        &Installation::new(true, Fault::None),
        &format!("redaction: {{ fields: [email] }}\n{KEYS}"),
        approved(),
    )
    .await;
    assert_eq!(outcome(&report, "/users").outcome, Outcome::Unchanged, "{}", summary(&report));
    let text = serde_json::to_string(&report).unwrap();
    assert!(!text.contains("ada@example.com"), "the email reached the report");
    assert!(report
        .identity
        .as_ref()
        .unwrap()
        .mappings
        .iter()
        .any(|m| m.label.starts_with("users[email=[REDACTED]")));
}

/// The copy of a report that is uploaded says how many resources were paired and on what kind
/// of evidence. The identifiers, and the emails and names they were paired on, came from
/// bodies that are not uploaded, and are not uploaded this way either.
#[tokio::test]
async fn an_uploaded_report_does_not_carry_what_resources_were_paired_on() {
    let installation = Installation::new(true, Fault::WrongRole);
    let report = compare_with(&installation, KEYS, approved()).await;
    let local = serde_json::to_string(&report).unwrap();
    assert!(local.contains("ada@example.com") && local.contains("roles[name=Administrator]"));
    for level in [
        parity_engine::report::Disclosure::Differences,
        parity_engine::report::Disclosure::Outline,
    ] {
        let shared = parity_engine::upload::disclose(&report, level);
        let text = serde_json::to_string(&shared).unwrap();
        assert!(!text.contains("ada@example.com"), "{level:?}: an email used as a key was uploaded");
        assert!(
            !text.contains("name=Administrator"),
            "{level:?}: a name used as evidence was uploaded"
        );
        let identity = shared.identity.as_ref().unwrap();
        assert_eq!(identity.mappings_total, 10, "{:#?}", identity.mappings);
        assert!(
            identity
                .mappings
                .iter()
                .all(|m| m.baseline == json!("[REDACTED]") && m.label.ends_with("[…]")),
            "{:#?}",
            identity.mappings[0]
        );
        // The finding itself is still there, naming the kind of resource.
        let role = shared
            .scenarios
            .iter()
            .flat_map(|s| &s.steps)
            .flat_map(|s| &s.differences)
            .find(|d| d.path == "$.data.role")
            .unwrap();
        if level == parity_engine::report::Disclosure::Differences {
            assert!(
                role.message.contains("refers to a different resource") && role.message.contains("roles[…]"),
                "{}",
                role.message
            );
        }
    }
}

// ───────────────────────────── a request written with one environment's identifier ─────────────────────────────

/// Acceptance round 1 (6 of 66 false changes): requests written by hand name a resource by the
/// identifier it has where they were written. The candidate generated its own, answered "not
/// found", and that was reported as a change. Now: nothing is sent while nothing establishes
/// which resource is meant; with a declared key each environment is asked for its own; and
/// only the identifier itself is touched.
/// One request as an environment received it: the side, the address and the headers.
type Sent = (Side, String, Vec<(String, String)>);

struct Boards {
    log: std::sync::Mutex<Vec<Sent>>,
    /// The candidate has no board called "Launch".
    missing: bool,
    /// The candidate's "Launch" board answers with the other board's list.
    wrong_list: bool,
}

const BOARD_B: [&str; 2] = ["1918620227105457158", "1918620227382281224"];
const BOARD_C: [&str; 2] = ["2044731338216568269", "2044731338493392335"];

impl Transport for Boards {
    async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        let rest = request
            .url
            .split("://")
            .nth(1)
            .and_then(|rest| rest.find('/').map(|at| rest[at..].to_string()))
            .unwrap_or_default();
        self.log.lock().unwrap().push((side, rest.clone(), request.headers.clone()));
        let ids = if side == Side::Baseline { BOARD_B } else { BOARD_C };
        let names = ["Launch", "Backlog"];
        let present = |i: usize| !(self.missing && side == Side::Candidate && i == 0);
        let board = |i: usize| {
            let list = if self.wrong_list && side == Side::Candidate {
                names[1 - i]
            } else {
                names[i]
            };
            json!({"id": ids[i], "name": names[i], "lists": [format!("{list} / todo"), format!("{list} / done")]})
        };
        let path = rest.split('?').next().unwrap_or_default();
        let (status, body) = if path == "/api/boards" {
            (200, json!({"items": (0..2).filter(|i| present(*i)).map(board).collect::<Vec<_>>()}))
        } else {
            match (0..2).find(|i| path == format!("/api/boards/{}", ids[*i]) && present(*i)) {
                Some(i) => (200, json!({"item": board(i), "asked": rest})),
                None => (404, json!({"code": "E_NOT_FOUND"})),
            }
        };
        Ok(RawResponse {
            status,
            headers: vec![("content-type".into(), "application/json".into())],
            body: serde_json::to_vec(&body).unwrap(),
            duration: Duration::from_millis(1),
        })
    }
}

const WRITTEN: &str = "requests:\n  - { name: boards, path: /api/boards }\n  - { name: launch, path: /api/boards/1918620227105457158, query: { expand: lists, like: \"1918620227105457158\" }, headers: { X-Trace: \"1918620227105457158\" } }\n";
const BOARD_KEY: &str =
    "identity:\n  resources:\n    - { name: boards, request: GET /api/boards, key: [name] }\ncomparison:\n  ignore: [$.asked]\n";

async fn boards(api: &Boards, extra: &str) -> Report {
    let scenarios = parity_engine::scenario::parse_requests(WRITTEN, Path::new("calls.yaml"), "calls.yaml").unwrap();
    run(
        &config(extra),
        &scenarios,
        api,
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap()
}

fn fresh(missing: bool, wrong_list: bool) -> Boards {
    Boards {
        log: Default::default(),
        missing,
        wrong_list,
    }
}

#[tokio::test]
async fn a_request_naming_the_baselines_identifier_is_not_blamed_on_the_candidate() {
    // Nothing declared: not sent, not a change, and a key is proposed.
    let api = fresh(false, false);
    let report = boards(&api, "comparison:\n  ignore: [$.asked]\n").await;
    let launch = report.scenarios.iter().find(|s| s.name == "launch").unwrap();
    assert_eq!(launch.outcome, Outcome::Inconclusive, "{}", summary(&report));
    assert_eq!(launch.reason_code, Some(ReasonCode::IdentityUnresolved));
    assert!(
        launch.reason.as_deref().unwrap().contains("1918620227105457158"),
        "the identifier is named"
    );
    // The scenario's own request went to neither environment. (The one read made beforehand
    // to see what exists is all either of them received for that address.)
    let item_requests = api
        .log
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, path, _)| path.starts_with("/api/boards/"))
        .count();
    assert!(item_requests <= 2, "{item_requests} requests");
    assert!(report
        .suggestions
        .iter()
        .any(|s| s.rule.kind == RuleKind::NaturalKey && s.rule.operation == "GET /api/boards" && s.rule.key == ["name"]));

    // With the key declared, each environment is asked for its own board.
    let api = fresh(false, false);
    let report = boards(&api, BOARD_KEY).await;
    let launch = report.scenarios.iter().find(|s| s.name == "launch").unwrap();
    assert_eq!(launch.outcome, Outcome::Unchanged, "{}", summary(&report));
    let sent = api.log.lock().unwrap().clone();
    // The scenario's own request: the last one for that address (an earlier read, made to see
    // what exists before anything is paired, goes out as written).
    let item = |side: Side| {
        sent.iter()
            .rev()
            .find(|(s, path, _)| *s == side && path.starts_with("/api/boards/"))
            .unwrap()
            .clone()
    };
    assert!(item(Side::Baseline).1.starts_with(&format!("/api/boards/{}?", BOARD_B[0])));
    let (_, candidate, headers) = item(Side::Candidate);
    // The address and the query value that are exactly the identifier; nothing else. The
    // identifier is of a form that cannot recur by accident, so it is that board wherever a
    // request writes it as a whole segment or a whole parameter, whatever the parameter is
    // called. A header that holds the same characters is not looked at: its name says nothing.
    assert_eq!(candidate, format!("/api/boards/{0}?expand=lists&like={0}", BOARD_C[0]));
    assert!(
        headers.iter().any(|(k, v)| k == "x-trace" && v == BOARD_B[0]),
        "a header is not an address: {headers:?}"
    );
    // The report shows what was written and what was sent.
    let request = launch.steps[0].candidate.as_ref().unwrap().request.as_ref().unwrap();
    assert!(request.url.contains(BOARD_C[0]));
    assert!(request.written.as_deref().unwrap().contains(BOARD_B[0]), "{:?}", request.written);
    assert!(
        request.written.as_deref().unwrap().contains("expand=lists"),
        "with its query: {:?}",
        request.written
    );
    assert_eq!(request.resolved.len(), 2, "{:?}", request.resolved);
    assert!(request.resolved[0].contains("boards[name=Launch]"), "{:?}", request.resolved);
    assert!(launch.steps[0]
        .baseline
        .as_ref()
        .unwrap()
        .request
        .as_ref()
        .unwrap()
        .written
        .is_none());
}

/// The substitution is of one resource for its counterpart. It does not hide what the
/// candidate then answers, and a resource the candidate does not have is still not found.
#[tokio::test]
async fn resolving_an_identifier_does_not_hide_what_the_candidate_answers() {
    // The candidate's board holds the wrong lists.
    let report = boards(&fresh(false, true), BOARD_KEY).await;
    let launch = report.scenarios.iter().find(|s| s.name == "launch").unwrap();
    assert_eq!(launch.outcome, Outcome::Changed, "{}", summary(&report));
    assert!(launch.steps[0].differences.iter().any(|d| d.path.starts_with("$.item.lists")));

    // The candidate has no such board at all: by the declared key it is missing, the request
    // is sent as written, and "not found" is the finding.
    let api = fresh(true, false);
    let report = boards(&api, BOARD_KEY).await;
    let launch = report.scenarios.iter().find(|s| s.name == "launch").unwrap();
    assert_eq!(launch.outcome, Outcome::Changed, "{}", summary(&report));
    assert!(launch.steps[0].differences.iter().any(|d| d.kind.as_str() == "status_changed"));
    assert!(api
        .log
        .lock()
        .unwrap()
        .iter()
        .any(|(side, path, _)| *side == Side::Candidate && path.starts_with(&format!("/api/boards/{}", BOARD_B[0]))));
}

// ───────────────────────────── from a list to one of its items ─────────────────────────────

type Answer = fn(Side, &str) -> (u16, Value);

struct Listed(Answer, std::sync::Mutex<Vec<(Side, String)>>);

impl Transport for Listed {
    async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        let path = request
            .url
            .split("://")
            .nth(1)
            .and_then(|rest| rest.find('/').map(|at| &rest[at..]))
            .unwrap_or("/")
            .to_string();
        self.1.lock().unwrap().push((side, path.clone()));
        let (status, body) = (self.0)(side, &path);
        Ok(RawResponse {
            status,
            headers: vec![("content-type".into(), "application/json".into())],
            body: serde_json::to_vec(&body).unwrap(),
            duration: Duration::from_millis(1),
        })
    }
}

/// Runs the scenarios an OpenAPI description with these paths generates. Each entry is an
/// address and the name of its path parameters, in order.
async fn described(paths: &[&str], answer: Answer, extra: &str) -> (Report, Vec<(Side, String)>) {
    let mut document = String::from("openapi: 3.0.3\ninfo: { title: t, version: '1' }\npaths:\n");
    for path in paths {
        document.push_str(&format!("  {path}:\n    get:\n"));
        let params: Vec<&str> = path.split('{').skip(1).filter_map(|rest| rest.split('}').next()).collect();
        if !params.is_empty() {
            document.push_str("      parameters:\n");
            for name in params {
                document.push_str(&format!(
                    "        - {{ name: {name}, in: path, required: true, schema: {{ type: string }}, example: made-up }}\n"
                ));
            }
        }
        document.push_str("      responses: { '200': { description: ok } }\n");
    }
    let config = config(&format!("generation: {{ variations: [valid], random_valid: 0 }}\n{extra}"));
    let root: Value = serde_yaml_ng::from_str(&document).unwrap();
    let scenarios = parity_engine::sources::openapi::generate(
        &root,
        "openapi.yaml",
        &config.generation,
        &parity_engine::sources::openapi::Filter::default(),
        &[],
    )
    .unwrap();
    let api = Listed(answer, Default::default());
    let report = run(
        &config,
        &scenarios,
        &api,
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap();
    let sent = api.1.lock().unwrap().clone();
    (report, sent)
}

fn named<'a>(report: &'a Report, start: &str) -> &'a parity_engine::report::ScenarioResult {
    report
        .scenarios
        .iter()
        .find(|s| s.name.starts_with(start))
        .unwrap_or_else(|| panic!("no scenario {start}: {}", summary(report)))
}

/// `/message/{ID}` is an item of `/messages`: the same noun, one in the plural, and a
/// parameter named as an identifier whatever its capitals.
#[tokio::test]
async fn an_item_is_found_in_the_list_of_the_same_noun() {
    fn answer(_: Side, path: &str) -> (u16, Value) {
        match path {
            "/messages" => (200, json!({"messages": [{"id": 41, "text": "one"}, {"id": 42, "text": "two"}]})),
            "/message/41" => (200, json!({"id": 41, "text": "one"})),
            _ => (404, json!({"error": "no such message"})),
        }
    }
    let (report, sent) = described(&["/messages", "/message/{ID}"], answer, "").await;
    let item = named(&report, "GET /message/{ID}");
    assert_eq!(item.outcome, Outcome::Unchanged, "{}", summary(&report));
    assert_eq!(serde_json::to_value(item.matched).unwrap(), "success");
    assert!(sent.contains(&(Side::Baseline, "/message/41".to_string())), "{sent:?}");
    assert!(sent.contains(&(Side::Candidate, "/message/41".to_string())), "{sent:?}");
    assert!(!sent.iter().any(|(_, path)| path.contains("made-up")), "{sent:?}");
}

/// A list with nothing in it is a missing prerequisite. The item read is not sent, is not a
/// success, and says what is missing.
#[tokio::test]
async fn an_empty_list_is_a_missing_prerequisite_not_coverage() {
    fn answer(_: Side, path: &str) -> (u16, Value) {
        match path {
            "/things" => (200, json!({"items": [], "total": 0})),
            _ => (404, json!({"error": "no such thing"})),
        }
    }
    let (report, sent) = described(&["/things", "/things/{id}"], answer, "").await;
    let item = named(&report, "GET /things/{id}");
    assert_eq!(item.outcome, Outcome::Inconclusive, "{}", summary(&report));
    assert_eq!(serde_json::to_value(item.reason_code).unwrap(), "prerequisite_missing");
    assert!(item.reason.as_deref().unwrap().contains("lists nothing"), "{:?}", item.reason);
    assert_ne!(serde_json::to_value(item.matched).unwrap(), "success");
    assert!(!sent.iter().any(|(_, path)| path.starts_with("/things/")), "{sent:?}");
    assert_eq!(report.summary.unchanged, 1, "only the list itself: {}", summary(&report));
}

/// A list whose resources have a different identifier in each environment, with nothing that
/// says which is which: no identifier is made up and none is borrowed from the other side.
#[tokio::test]
async fn an_item_nobody_can_name_in_both_environments_is_not_asked_for() {
    fn answer(side: Side, path: &str) -> (u16, Value) {
        let ids = if side == Side::Baseline { ["b-1", "b-2"] } else { ["c-9", "c-8"] };
        match path {
            "/things" => (200, json!([{"id": ids[0], "label": "x"}, {"id": ids[1], "label": "x"}])),
            _ => (200, json!({"id": "whatever", "label": "x"})),
        }
    }
    let (report, sent) = described(&["/things", "/things/{thing_id}"], answer, "").await;
    let item = named(&report, "GET /things/{thing_id}");
    assert_eq!(item.outcome, Outcome::Inconclusive, "{}", summary(&report));
    assert_eq!(serde_json::to_value(item.reason_code).unwrap(), "identity_unresolved");
    assert!(!sent.iter().any(|(_, path)| path.starts_with("/things/")), "{sent:?}");
}

/// A parameter takes the member of its own name, not the identifier. A parameter the items
/// say nothing about is left as the description wrote it.
#[tokio::test]
async fn a_parameter_is_filled_only_from_the_member_it_names() {
    fn answer(_: Side, path: &str) -> (u16, Value) {
        match path {
            "/users" => (200, json!([{"id": 7, "username": "ada"}])),
            "/users/ada" => (200, json!({"id": 7, "username": "ada"})),
            "/reports" => (200, json!([{"id": 3, "title": "q1"}])),
            _ => (404, json!({"error": "not found"})),
        }
    }
    let (report, sent) = described(&["/users", "/users/{username}", "/reports", "/reports/{period}"], answer, "").await;
    let user = named(&report, "GET /users/{username}");
    assert_eq!(user.outcome, Outcome::Unchanged, "{}", summary(&report));
    assert_eq!(serde_json::to_value(user.matched).unwrap(), "success");
    assert!(sent.contains(&(Side::Baseline, "/users/ada".to_string())), "{sent:?}");
    assert!(!sent.iter().any(|(_, path)| path == "/users/7"), "{sent:?}");
    // `period` is neither a member of a report nor an identifier's name.
    assert!(!sent.iter().any(|(_, path)| path == "/reports/3"), "{sent:?}");
    assert!(sent.contains(&(Side::Baseline, "/reports/made-up".to_string())), "{sent:?}");
    assert_ne!(
        serde_json::to_value(named(&report, "GET /reports/{period}").matched).unwrap(),
        "success"
    );
}

/// Structure that does not support the relationship: another noun, or two parameters.
#[tokio::test]
async fn an_unrelated_list_or_a_second_parameter_establishes_nothing() {
    fn answer(_: Side, path: &str) -> (u16, Value) {
        match path {
            "/gadgets" | "/orgs" => (200, json!([{"id": 5}])),
            _ => (404, json!({"error": "not found"})),
        }
    }
    let (_, sent) = described(&["/gadgets", "/widget/{id}", "/orgs", "/orgs/{org}/users/{id}"], answer, "").await;
    assert!(sent.contains(&(Side::Baseline, "/widget/made-up".to_string())), "{sent:?}");
    assert!(
        sent.contains(&(Side::Baseline, "/orgs/made-up/users/made-up".to_string())),
        "{sent:?}"
    );
    assert!(!sent.iter().any(|(_, path)| path.contains("/5")), "{sent:?}");
}

/// Reaching the item is not agreeing about it: a candidate that answers something else for
/// the item is reported, also when the item was found through the list.
#[tokio::test]
async fn an_item_found_through_its_list_is_still_compared() {
    fn answer(side: Side, path: &str) -> (u16, Value) {
        match path {
            "/messages" => (200, json!([{"id": 41, "text": "one"}])),
            "/message/41" if side == Side::Baseline => (200, json!({"id": 41, "text": "one", "read": false})),
            "/message/41" => (200, json!({"id": 41, "text": "one", "read": true})),
            _ => (404, json!({"error": "no such message"})),
        }
    }
    let (report, _) = described(&["/messages", "/message/{id}"], answer, "").await;
    let item = named(&report, "GET /message/{id}");
    assert_eq!(item.outcome, Outcome::Changed, "{}", summary(&report));
}

/// A list whose items carry no identifier establishes nothing either way: the item read
/// goes out with the value the description's author wrote, and is compared. (The Shop
/// example's products, known by `sku`: withholding the request hid a seeded regression.)
#[tokio::test]
async fn a_list_without_identifiers_does_not_withhold_the_item_read() {
    fn answer(side: Side, path: &str) -> (u16, Value) {
        match path {
            "/products" => (200, json!([{"sku": "made-up", "price": 5}])),
            "/products/made-up" if side == Side::Baseline => (200, json!({"sku": "made-up", "price": 5})),
            "/products/made-up" => (200, json!({"sku": "made-up", "price": "5"})),
            _ => (404, json!({"error": "not found"})),
        }
    }
    let (report, sent) = described(&["/products", "/products/{sku}"], answer, "").await;
    assert!(sent.contains(&(Side::Candidate, "/products/made-up".to_string())), "{sent:?}");
    assert_eq!(
        named(&report, "GET /products/{sku}").outcome,
        Outcome::Changed,
        "{}",
        summary(&report)
    );
}
