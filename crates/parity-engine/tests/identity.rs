//! Resource identity across independently initialised environments.
//!
//! The model is two installations of the same small application, each of which generated its
//! own identifiers at first start. Nothing in it is specific to any product.
//!
//! The first half shows that two identical installations compare as equal, and on what stated
//! evidence. The second half is adversarial: every regression that touches an identifier, a
//! relationship, a permission or the existence of a resource is introduced into the candidate
//! on purpose, and must still be reported. A normalisation that made the first half pass by
//! hiding the second would be worse than none.

use parity_engine::config::Config;
use parity_engine::report::{Outcome, ReasonCode, Report};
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
                doc["request_id"] = json!(format!("{:08x}-0000-4a6b-9c1d-{:012x}", n * 2654435761, n));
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
                }}),
            ),
            _ => (404, json!({"errors": [{"message": "not found"}]})),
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
    Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap()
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
    run(
        &config(extra),
        &scenarios(),
        &Wire(installation.clone()),
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap()
}

fn outcome<'a>(report: &'a Report, path: &str) -> &'a parity_engine::report::ScenarioResult {
    report.scenarios.iter().find(|s| s.name == format!("GET {path}")).unwrap()
}

fn differences(report: &Report, path: &str) -> Vec<String> {
    outcome(report, path)
        .steps
        .iter()
        .flat_map(|s| &s.differences)
        .filter(|d| !d.unresolved_identity)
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

// ───────────────────────────── identical installations ─────────────────────────────

/// The defect the held-out evaluation found: two identical installations, every identifier
/// different, reported as changed on every run.
#[tokio::test]
async fn two_identical_installations_with_their_own_identifiers_are_equal() {
    let installation = Installation::new(true, Fault::None);
    let report = compare(&installation, "").await;
    for path in PATHS {
        assert_eq!(outcome(&report, path).outcome, Outcome::Unchanged, "{path}\n{}", summary(&report));
    }
    // Without the mechanism, this is what was reported.
    let plain = compare(&installation, "identity: { mode: \"off\" }\n").await;
    assert_eq!(plain.summary.changed, 6, "{}", summary(&plain));
}

/// Every pair that was applied is in the report, with what it rests on.
#[tokio::test]
async fn every_mapping_is_reported_with_its_evidence() {
    let report = compare(&Installation::new(true, Fault::None), "").await;
    let identity = report.identity.as_ref().expect("the report has an identity section");
    assert_eq!(identity.environments, "independent");
    assert!(identity.basis.contains("different identifier"), "{}", identity.basis);
    let find = |label: &str| {
        identity
            .mappings
            .iter()
            .find(|m| m.label == label)
            .unwrap_or_else(|| panic!("no mapping `{label}` in {:#?}", identity.mappings))
    };
    let ada = find("users[email=ada@example.com]");
    assert_eq!(serde_json::to_value(ada.evidence).unwrap(), "semantic_key");
    assert!(ada.basis.contains("`email` = ada@example.com"));
    assert_eq!(ada.source.as_deref(), Some("GET /users"));
    assert!(ada.applied > 0, "it was used, and the report says how often");
    assert_ne!(ada.baseline, ada.candidate);
    let admin = find("roles[name=Administrator]");
    assert_eq!(serde_json::to_value(admin.evidence).unwrap(), "content");
    // Four users, two roles, three policies, one team.
    assert_eq!(identity.mappings_total, 10, "{:#?}", identity.mappings);
    assert!(identity.ambiguous.is_empty() && identity.conflicts.is_empty());
    let normalized = &report.summary.normalized;
    assert!(normalized.identity >= 20, "{normalized:?}");
    assert_eq!(normalized.identity_order, 1, "the user list, in each side's own identifier order");
    let line = parity_engine::render::normalized_line(&report).unwrap();
    assert!(
        line.contains("naming the same resource under each environment's own identifier"),
        "{line}"
    );
}

/// Two policies share a name. Each is told apart by the role it belongs to, once the roles
/// are paired.
#[tokio::test]
async fn resources_are_told_apart_by_what_they_refer_to() {
    let report = compare(&Installation::new(true, Fault::None), "").await;
    let identity = report.identity.as_ref().unwrap();
    let defaults: Vec<_> = identity
        .mappings
        .iter()
        .filter(|m| m.label.starts_with("policies[name=Default]"))
        .collect();
    assert_eq!(defaults.len(), 2, "{:#?}", identity.mappings);
    assert_eq!(outcome(&report, "/policies").outcome, Outcome::Unchanged);
}

/// A name that two resources share identifies neither. The scenario is inconclusive, and the
/// report says what could not be told apart.
#[tokio::test]
async fn a_name_alone_does_not_establish_identity_when_it_is_ambiguous() {
    let mut installation = Installation::new(true, Fault::None);
    Arc::get_mut(&mut installation).unwrap().twins = true;
    let report = compare(&installation, "").await;
    let teams = outcome(&report, "/teams");
    assert_eq!(teams.outcome, Outcome::Inconclusive, "{}", summary(&report));
    assert_eq!(teams.reason_code, Some(ReasonCode::IdentityUnresolved));
    assert!(
        teams.reason.as_deref().unwrap().contains("identity.resources"),
        "the reason says what to do"
    );
    let identity = report.identity.as_ref().unwrap();
    assert_eq!(identity.ambiguous.len(), 1, "{:#?}", identity.ambiguous);
    assert_eq!((identity.ambiguous[0].baseline, identity.ambiguous[0].candidate), (2, 2));
    assert_eq!(identity.unresolved_scenarios, 1);
    // The team that is unique was still paired, and everything else still compares.
    assert!(identity.mappings.iter().any(|m| m.label == "teams[name=Platform]"));
    assert_eq!(outcome(&report, "/users").outcome, Outcome::Unchanged);
    // It is counted and warned about; whether it fails the run is `policy.inconclusive`.
    assert_eq!(report.summary.inconclusive, 1);
    assert!(
        report.policy.warnings.iter().any(|w| w.contains("inconclusive")),
        "{:?}",
        report.policy
    );

    // Stated outright, the two pairs resolve it.
    let (b2, c2) = (installation.id(Side::Baseline, 4, 2), installation.id(Side::Candidate, 4, 2));
    let (b3, c3) = (installation.id(Side::Baseline, 4, 3), installation.id(Side::Candidate, 4, 3));
    let stated = compare(
        &installation,
        &format!(
            "identity:\n  map:\n    - {{ name: core team, baseline: \"{b2}\", candidate: \"{c2}\" }}\n    - {{ name: other core team, baseline: \"{b3}\", candidate: \"{c3}\" }}\n"
        ),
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

/// A stated mapping that the data contradicts is not quietly preferred, and not quietly
/// overridden: the identifier is paired with nothing and the report says why.
#[tokio::test]
async fn a_mapping_that_contradicts_the_evidence_is_a_conflict() {
    let installation = Installation::new(true, Fault::None);
    // Ada in the baseline, stated to be Bob in the candidate.
    let (ada, bob) = (installation.id(Side::Baseline, 1, 1), installation.id(Side::Candidate, 1, 2));
    let report = compare(
        &installation,
        &format!("identity:\n  map:\n    - {{ baseline: \"{ada}\", candidate: \"{bob}\" }}\n"),
    )
    .await;
    let identity = report.identity.as_ref().unwrap();
    assert!(!identity.conflicts.is_empty(), "{identity:#?}");
    assert!(identity.conflicts[0].explanation.contains("paired with neither"));
    let me = outcome(&report, "/users/me");
    assert_eq!(me.outcome, Outcome::Inconclusive, "{}", summary(&report));
    assert_eq!(me.reason_code, Some(ReasonCode::IdentityUnresolved));
}

/// A member that is generated afresh on every request is still what it was: noise that the
/// replay of the baseline identifies. Identity does not turn it into a match.
#[tokio::test]
async fn a_value_generated_per_request_is_not_mistaken_for_an_identity() {
    let mut installation = Installation::new(true, Fault::None);
    Arc::get_mut(&mut installation).unwrap().request_id = true;
    let report = run(
        &{
            let raw = "version: 1\nenvironments:\n  baseline: { url: \"http://baseline.test\" }\n  candidate: { url: \"http://candidate.test\" }\n";
            Config::parse(raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap()
        },
        &scenarios(),
        &Wire(installation.clone()),
        &RunOptions::default(),
        &CancellationToken::new(),
        &|_| {},
    )
    .await
    .unwrap();
    let users = outcome(&report, "/users");
    assert_eq!(users.outcome, Outcome::Inconclusive, "{}", summary(&report));
    assert_eq!(users.reason_code, Some(ReasonCode::Nondeterministic));
}

// ───────────────────────────── regressions must still be seen ─────────────────────────────

async fn faulty(fault: Fault) -> Report {
    compare(&Installation::new(true, fault), "").await
}

/// Each deliberate defect, in installations whose identifiers all differ, is reported as a
/// change at the place it was made.
#[tokio::test]
async fn identity_does_not_conceal_regressions() {
    let cases: Vec<(Fault, &str, &str)> = vec![
        (Fault::WrongRole, "/users/me", "$.data.role"),
        (Fault::WrongOwner, "/settings", "$.data.owner"),
        (Fault::DanglingRole, "/users", "role"),
        (Fault::LostPolicy, "/roles", "policies"),
        (Fault::WrongCurrentUser, "/users/me", "$.data.id"),
        (Fault::Renamed, "/roles", "name"),
        (Fault::WrongLink, "/users/me", "$.data.avatar"),
        (Fault::IdentifierType, "/users/me", "$.data.id"),
    ];
    for (fault, path, at) in cases {
        let report = faulty(fault).await;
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
    let report = faulty(Fault::WrongRole).await;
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
    let report = faulty(Fault::MissingUser).await;
    let users = outcome(&report, "/users");
    assert_eq!(users.outcome, Outcome::Changed, "{}", summary(&report));
    let kinds: Vec<String> = users.steps[0].differences.iter().map(|d| d.kind.as_str().to_string()).collect();
    assert!(kinds.contains(&"element_removed".to_string()), "{kinds:?}");
    assert_eq!(report.identity.as_ref().unwrap().only_in_baseline, 1);
}

/// A permission that changed is a status change, whatever the identifiers are.
#[tokio::test]
async fn an_authorisation_change_is_not_absorbed() {
    let report = compare(
        &Installation::new(true, Fault::Forbidden),
        "sources:\n  - requests:\n      - { name: me, request: GET /users/me, expect: { status: 200 } }\n",
    )
    .await;
    // Undeclared, a one-sided 403 is inconclusive by an older rule (a credential may differ);
    // it is never a match.
    let me = outcome(&report, "/users/me");
    assert_ne!(me.outcome, Outcome::Unchanged, "{}", summary(&report));
}

/// A list sorted by something else is a change of order, not an artefact of identifiers.
#[tokio::test]
async fn a_real_change_of_order_is_still_a_change_of_order() {
    let report = faulty(Fault::Resorted).await;
    let users = outcome(&report, "/users");
    assert_eq!(users.outcome, Outcome::Changed, "{}", summary(&report));
    assert_eq!(users.steps[0].differences[0].kind.as_str(), "order_changed");
}

/// Where both environments hold the same data under the same identifiers, an identifier that
/// differs is a change, exactly as before: nothing is downgraded to inconclusive.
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
    assert_eq!(clean.summary.normalized.identity, 0);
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
            let body = if request.url.ends_with("/products") {
                json!([{"id": tea, "sku": "TEA-1", "stock": 12}, {"id": mug, "sku": "MUG-7", "stock": 11}])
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
    let config = config(
        "identity:\n  discover: 0\n  resources:\n    - { name: products, request: GET /products, key: [sku] }\ncomparison:\n  array_rules:\n    - { path: \"$\", order: unordered, key: id }\n",
    );
    let scenarios: Vec<Scenario> = ["/products", "/orders/right", "/orders/wrong"]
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

/// Only each environment's own record of the past is set aside. A time in the future, a time
/// that stopped being a time, and a time on a resource that is the same in both environments
/// are all still compared.
#[tokio::test]
async fn times_are_set_aside_only_where_each_environment_recorded_its_own() {
    fn answer(side: Side, path: &str) -> Value {
        let b = side == Side::Baseline;
        let id = if b {
            "0b0e7c1f-1111-4a6b-9c1d-000000000001"
        } else {
            "9f8e7d6c-2222-4a6b-9c1d-00000000000a"
        };
        match path {
            "/keys" => json!([{
                "id": id,
                "slug": "deploy",
                "created_at": if b { "2026-01-01T10:00:00Z" } else { "2026-03-09T16:20:00Z" },
                "expires_at": if b { "2999-01-01T00:00:00Z" } else { "2999-06-01T00:00:00Z" },
                "rotated_at": if b { "2026-02-01T10:00:00Z" } else { "1 Feb 2026" },
            }, {"id": if b { "0b0e7c1f-1111-4a6b-9c1d-000000000002" } else { "9f8e7d6c-2222-4a6b-9c1d-00000000000b" }, "slug": "backup"}]),
            // The same resource under the same identifier: nothing was created separately.
            _ => json!({"id": "shared-settings", "updated_at": if b { "2026-01-01T10:00:00Z" } else { "2026-03-09T16:20:00Z" }}),
        }
    }
    let report = fixed(answer, &["/keys", "/settings"], "").await;
    assert_eq!(
        differences(&report, "/keys"),
        ["$[0].expires_at", "$[0].rotated_at"],
        "{}",
        summary(&report)
    );
    assert_eq!(differences(&report, "/settings"), ["$.updated_at"], "{}", summary(&report));
    assert_eq!(report.summary.normalized.resource_times, 1);
    let line = parity_engine::render::normalized_line(&report).unwrap();
    assert!(
        line.contains("1 timestamp recorded when each environment created its own copy"),
        "{line}"
    );

    // Switched off, it is reported like any other value.
    let strict = fixed(answer, &["/keys"], "comparison: { normalize: [clock, secrets, address] }\n").await;
    assert!(
        differences(&strict, "/keys").contains(&"$[0].created_at".to_string()),
        "{}",
        summary(&strict)
    );
}

/// Lists in the order of generated values differ in order by construction. With four or more
/// resources that explanation is accepted and counted; with fewer, the same order arises by
/// chance too often, so the scenario is inconclusive instead of matched.
#[tokio::test]
async fn a_short_list_in_generated_order_is_inconclusive_not_matched() {
    fn answer(side: Side, path: &str) -> Value {
        let b = side == Side::Baseline;
        let count = if path == "/short" { 2 } else { 5 };
        let mut list: Vec<Value> = (0..count)
            .map(|n: u32| {
                // The candidate generated its identifiers in the opposite order.
                let digit = if b { n } else { 9 - n };
                json!({"id": format!("{digit:08x}-0000-4a6b-9c1d-{:012x}", if b { 1 } else { 2 }), "slug": format!("item-{n}")})
            })
            .collect();
        list.sort_by(|x, y| x["id"].as_str().cmp(&y["id"].as_str()));
        json!(list)
    }
    let report = fixed(answer, &["/long", "/short"], "").await;
    assert_eq!(outcome(&report, "/long").outcome, Outcome::Unchanged, "{}", summary(&report));
    assert_eq!(report.summary.normalized.identity_order, 1);
    let short = outcome(&report, "/short");
    assert_eq!(short.outcome, Outcome::Inconclusive, "{}", summary(&report));
    assert_eq!(short.reason_code, Some(ReasonCode::IdentityUnresolved));
    assert!(short.steps[0].differences[0].message.contains("too few"));
}

// ───────────────────────────── reading an item that exists ─────────────────────────────

/// A read of one item needs the identifier of an item. With nothing to create one, the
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
    let config = config("generation: { variations: [valid], random_valid: 0 }\n");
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
    let report = compare(&Installation::new(true, Fault::None), "redaction: { fields: [email] }\n").await;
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
    let report = compare(&installation, "").await;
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
        assert_eq!(identity.mappings_total, 10);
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

/// Found by the second held-out set (Meilisearch): where the environments share identifiers,
/// one object whose identifier changed in the candidate was taken for "the same resource under
/// another identifier", because its other members matched, and the change was reported as
/// unchanged. One object answering one request does not establish that; lists, declared keys
/// and stated mappings do.
#[tokio::test]
async fn a_changed_identifier_on_a_single_object_is_not_explained_away() {
    fn answer(side: Side, path: &str) -> Value {
        let b = side == Side::Baseline;
        match path {
            // The same four documents under the same identifiers on both sides.
            "/documents" => json!({"results": [{"id": 1, "title": "Solaris"}, {"id": 2, "title": "Stalker"}, {"id": 3, "title": "Ikiru"}]}),
            "/documents/2" => json!({"id": if b { 2 } else { 1000005 }, "title": "Stalker", "year": 1979}),
            "/stats" => json!({"indexes": {"movies": {"fieldDistribution": {"id": if b { 3 } else { 1000006 }, "title": 3}}}}),
            _ => {
                json!({"id": if b { "0b0e7c1f-1111-4a6b-9c1d-000000000001" } else { "9f8e7d6c-2222-4a6b-9c1d-00000000000a" }, "name": "Default key"})
            }
        }
    }
    let report = fixed(answer, &["/documents", "/documents/2", "/stats"], "").await;
    assert_eq!(report.identity.as_ref().unwrap().environments, "shared", "{:?}", report.identity);
    assert_eq!(outcome(&report, "/documents/2").outcome, Outcome::Changed, "{}", summary(&report));
    assert_eq!(differences(&report, "/documents/2"), ["$.id"]);
    assert_eq!(outcome(&report, "/stats").outcome, Outcome::Changed, "{}", summary(&report));
    assert_eq!(report.summary.normalized.identity, 0);

    // With nothing in common at all, the same single object is unresolved, not matched.
    let alone = fixed(answer, &["/key"], "").await;
    assert_eq!(outcome(&alone, "/key").outcome, Outcome::Inconclusive, "{}", summary(&alone));
    assert_eq!(outcome(&alone, "/key").reason_code, Some(ReasonCode::IdentityUnresolved));
    // Said to be independent, it is the same key under each environment's identifier.
    let declared = fixed(answer, &["/key"], "identity: { environments: independent }\n").await;
    assert_eq!(outcome(&declared, "/key").outcome, Outcome::Unchanged, "{}", summary(&declared));
}
