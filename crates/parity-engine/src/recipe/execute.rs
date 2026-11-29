use super::{digest, Frozen, Plan, Receipt, SCOPE};
use crate::config::{Config, Environment};
use crate::report::exit;
use crate::runner::{environment_headers, set_header, split_credentials};
use crate::transport::{PreparedRequest, Side, Transport};
use serde::Serialize;
use serde_json::{json, Value};
use url::Url;

#[derive(Clone, Copy)]
enum Stage {
    Select,
    Related,
    Vacant,
    Create,
    Before,
    Update,
    After,
}
use Stage::*;
const PROGRAM: [Stage; 7] = [Select, Related, Vacant, Create, Before, Update, After];

impl Stage {
    fn name(self) -> &'static str {
        match self {
            Select => "select_related",
            Related => "read_related",
            Vacant => "require_absent",
            Create => "create",
            Before => "read_before",
            Update => "transition",
            After => "read_after",
        }
    }
    fn method(self) -> &'static str {
        match self {
            Create => "POST",
            Update => "PATCH",
            _ => "GET",
        }
    }
    fn expected(self) -> u16 {
        if matches!(self, Vacant) {
            404
        } else {
            200
        }
    }
    fn contract(self) -> &'static str {
        match self {
        Select=>"Select exactly one row in the complete visible collection by the declared business selector.",
        Related=>"Bind the selected side-local id after a separate item read corroborates the selector and collection.",
        Vacant=>"Require a PocketBase not-found response for the deterministic test record on this side.",
        Create=>"Create the test record in the initial state with the confirmed relation. Bind its acknowledged id only if it equals the requested id.",
        Before=>"Read the newly created subject and expanded relation. Require the initial state, original text and selected related record.",
        Update=>"Set the requested final state on the subject bound at creation. Check the returned subject.",
        After=>"Read the same subject and expanded relation again. Verify final state, original text and related record.",
    }
    }
    fn path(self, plan: &Plan, related_id: &str, subject_id: &str) -> String {
        let (collection, id) = match self {
            Select => (&plan.related_collection, None),
            Related => (&plan.related_collection, Some(related_id)),
            Create => (&plan.collection, None),
            _ => (&plan.collection, Some(subject_id)),
        };
        let mut p = format!("/api/collections/{collection}/records");
        if let Some(id) = id {
            p.push('/');
            p.push_str(id);
        }
        p
    }
}

pub(super) fn instructions(p: &Plan) -> Value {
    Value::Array(
        PROGRAM
            .map(|stage| {
                json!({"stage":stage.name(),"method":stage.method(),"route":stage.path(p,"{selected.id}","{subject.id}"),
        "requires_status":stage.expected(),"contract":stage.contract()})
            })
            .into(),
    )
}

pub(super) fn complete_trace(receipts: &[Receipt]) -> bool {
    receipts.len() == PROGRAM.len()
        && receipts
            .iter()
            .zip(PROGRAM)
            .all(|(r, s)| r.stage == s.name() && r.status == s.expected())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Equivalent,
    Changed,
    PreconditionFailed,
    Inconclusive,
    InfrastructureError,
    Unexercised,
}
impl Outcome {
    pub fn code(self) -> i32 {
        match self {
            Self::Equivalent => exit::PASS,
            Self::Changed => exit::CHANGES,
            Self::InfrastructureError => exit::ENVIRONMENT,
            _ => exit::INCONCLUSIVE,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct Difference {
    stage: &'static str,
    field: String,
    expected: String,
    observed: &'static str,
}

#[derive(Debug, Serialize)]
struct Failure {
    outcome: Outcome,
    stage: &'static str,
    reason: &'static str,
}
impl Stage {
    fn stop(self, outcome: Outcome, reason: &'static str) -> Failure {
        Failure {
            outcome,
            stage: self.name(),
            reason,
        }
    }
}

#[derive(Debug, Default, Serialize)]
pub struct SideProof {
    receipts: Vec<Receipt>,
    differences: Vec<Difference>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stopped: Option<Failure>,
    #[serde(skip)]
    related_id: String,
    #[serde(skip)]
    subject_id: String,
}

#[derive(Debug, Serialize)]
pub struct ProofReport {
    schema: &'static str,
    recipe_sha256: String,
    scope: &'static str,
    pub outcome: Outcome,
    pub baseline: SideProof,
    pub candidate: Option<SideProof>,
    differences: Vec<Difference>,
    accepted_variation: Vec<&'static str>,
}

fn record_id(v: &Value) -> Option<&str> {
    v.as_str()
        .filter(|s| s.len() == 15 && s.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()))
}

struct Run<'a, T> {
    config: &'a Config,
    env: &'a Environment,
    side: Side,
    transport: &'a T,
    plan: &'a Plan,
}

impl<T: Transport> Run<'_, T> {
    async fn request(&self, s: Stage, proof: &mut SideProof, body: Option<Value>) -> Result<Value, Failure> {
        let plan = self.plan;
        let env = self.env;
        let (base, creds) = split_credentials(&env.url);
        let path = s.path(plan, &proof.related_id, &proof.subject_id);
        let mut url = Url::parse(&format!("{}{path}", base.trim_end_matches('/')))
            .map_err(|_| s.stop(Outcome::PreconditionFailed, "Invalid environment URL."))?;
        let mut headers = environment_headers(env, &creds);
        if body.is_some() {
            set_header(&mut headers, "content-type", "application/json".into());
        }
        {
            let mut query = url.query_pairs_mut();
            query.extend_pairs(&env.query);
            match s {
                Select => {
                    query.append_pair("perPage", "100");
                }
                Before | After => {
                    query.append_pair("expand", &plan.relation);
                }
                _ => {}
            }
        }
        let request = PreparedRequest {
            method: s.method().into(),
            url: url.into(),
            headers,
            body: body.map(|v| serde_json::to_vec(&v).unwrap()),
        };
        let r = self.transport.send(self.side, &request).await.map_err(|_| {
            s.stop(
                Outcome::InfrastructureError,
                "No complete HTTP response. Restore disposable state before retrying.",
            )
        })?;
        proof.receipts.push(Receipt {
            stage: s.name().into(),
            status: r.status,
        });
        if r.status == 429 || self.config.execution.infrastructure_statuses.contains(&r.status) || r.status >= 500 {
            return Err(s.stop(Outcome::InfrastructureError, "The service could not complete this request."));
        }
        if matches!(r.status, 401 | 403) {
            return Err(s.stop(
                Outcome::PreconditionFailed,
                "The configured identity could not exercise this operation.",
            ));
        }
        if r.status != s.expected() {
            return Err(match (s, r.status) {
                (Vacant, 200) => s.stop(
                    Outcome::PreconditionFailed,
                    "The test subject already exists. Restore the disposable copy before replay.",
                ),
                _ => s.stop(
                    Outcome::Inconclusive,
                    "Unexpected HTTP status. This stage did not establish its postcondition.",
                ),
            });
        }
        let body: Value =
            serde_json::from_slice(&r.body).map_err(|_| s.stop(Outcome::Inconclusive, "The stage did not return a JSON observation."))?;
        if !body.is_object()
            || !r.headers.iter().any(|(k, v)| {
                k.eq_ignore_ascii_case("content-type")
                    && v.split(';')
                        .next()
                        .is_some_and(|s| s.trim().eq_ignore_ascii_case("application/json"))
            })
        {
            return Err(s.stop(Outcome::Inconclusive, "Expected a PocketBase JSON object."));
        }
        Ok(body)
    }

    async fn observe(&self, proof: &mut SideProof) -> Result<(), Failure> {
        let p = self.plan;
        let list = self.request(Select, proof, None).await?;
        let unproved = Select.stop(
            Outcome::Inconclusive,
            "The related collection must be one complete page of typed, identifiable records.",
        );
        let rows = list["items"].as_array().ok_or(unproved)?;
        if list["page"] != 1
            || list["totalItems"].as_u64() != Some(rows.len() as u64)
            || !matches!(list["totalPages"].as_u64(), Some(0 | 1))
            || rows.len() > 100
        {
            return Err(Select.stop(
                Outcome::Inconclusive,
                "Selection is incomplete. Supply an eligible disposable fixture that fits one page.",
            ));
        }
        let mut ids = std::collections::BTreeSet::new();
        let mut matches = Vec::new();
        for row in rows {
            let id =
                record_id(&row["id"]).ok_or_else(|| Select.stop(Outcome::Inconclusive, "Related row has no supported primary key."))?;
            if !ids.insert(id) || row["collectionName"] != p.related_collection || !p.selector_observable(row) {
                return Err(Select.stop(
                    Outcome::Inconclusive,
                    "Cannot identify every visible record or evaluate its selector.",
                ));
            }
            if p.matches_selector(row) {
                matches.push(id);
            }
        }
        if matches.len() != 1 {
            return Err(Select.stop(
                Outcome::PreconditionFailed,
                "Expected exactly one visible related record matching the business selector.",
            ));
        }
        proof.related_id = matches[0].into();
        let related = self.request(Related, proof, None).await?;
        if related["collectionName"] != p.related_collection || related["id"] != proof.related_id || !p.matches_selector(&related) {
            return Err(Related.stop(
                Outcome::PreconditionFailed,
                "Independent item read did not corroborate the selected record.",
            ));
        }
        let stamp = digest(&serde_json::to_vec(&(super::VERSION, p, self.side.as_str())).unwrap());
        proof.subject_id = stamp[..15].into();
        let absent = self.request(Vacant, proof, None).await?;
        if absent["status"] != 404 || absent.get("message").and_then(Value::as_str).is_none() {
            return Err(Vacant.stop(Outcome::Inconclusive, "Could not establish absence of the test subject."));
        }
        let mut data = json!({"id":proof.subject_id,&p.state:p.from,&p.relation:proof.related_id});
        for f in &p.text_fields {
            data[f] = json!(marker(f));
        }
        let created = self.request(Create, proof, Some(data)).await?;
        if created["collectionName"] != p.collection || record_id(&created["id"]) != Some(&proof.subject_id) {
            return Err(Create.stop(
                Outcome::Inconclusive,
                "Creation did not acknowledge the reserved id in the intended collection.",
            ));
        }
        proof.subject_id = created["id"].as_str().unwrap().to_owned();
        let before = self.request(Before, proof, None).await?;
        let before_diffs = p.inspect(Before, &before, proof, &p.from)?;
        if !before_diffs.is_empty() {
            proof.differences = before_diffs;
            return Err(Before.stop(
                Outcome::PreconditionFailed,
                "The required initial state or relationship was not observed. The update was withheld.",
            ));
        }
        let updated = self.request(Update, proof, Some(json!({&p.state:p.to}))).await?;
        if updated["id"] != proof.subject_id || updated["collectionName"] != p.collection {
            return Err(Update.stop(
                Outcome::Inconclusive,
                "The update acknowledged a different or unidentified subject.",
            ));
        }
        let after = self.request(After, proof, None).await?;
        proof.differences = p.inspect(After, &after, proof, &p.to)?;
        Ok(())
    }
}

fn marker(field: &str) -> String {
    format!("Parity test {field}")
}

impl Plan {
    fn selector_observable(&self, row: &Value) -> bool {
        self.related
            .iter()
            .all(|(k, v)| if v.is_boolean() { row[k].is_boolean() } else { row[k].is_string() })
    }
    fn matches_selector(&self, row: &Value) -> bool {
        self.related.iter().all(|(k, v)| row.get(k) == Some(v))
    }

    fn inspect(&self, s: Stage, body: &Value, proof: &SideProof, state: &str) -> Result<Vec<Difference>, Failure> {
        let related = &body["expand"][&self.relation];
        if body["collectionName"] != self.collection || body["id"] != proof.subject_id {
            return Err(s.stop(
                Outcome::Inconclusive,
                "Independent read did not identify the subject acknowledged at creation.",
            ));
        }
        if record_id(&body[&self.relation]).is_none()
            || related["id"] != body[&self.relation]
            || related["collectionName"] != self.related_collection
            || !self.selector_observable(related)
            || !body[&self.state].is_string()
            || !self.text_fields.iter().all(|f| body[f].is_string())
        {
            return Err(s.stop(
                Outcome::Inconclusive,
                "Independent evidence of the state, expanded relation or declared text is incomplete.",
            ));
        }
        let mut differences = vec![];
        let mut add = |field: &str, expected: String, observed| {
            differences.push(Difference {
                stage: s.name(),
                field: field.to_owned(),
                expected,
                observed,
            })
        };
        if body[&self.relation] != proof.related_id || !self.matches_selector(related) {
            add(
                &self.relation,
                "same record selected before creation, corroborated by expansion".into(),
                "persisted relation fails the selected identity or business selector",
            );
        }
        if body[&self.state] != state {
            add(
                &self.state,
                state.into(),
                if body[&self.state] == self.from {
                    "initial state persisted"
                } else {
                    "different state persisted"
                },
            );
        }
        for f in &self.text_fields {
            if body[f] != marker(f) {
                add(
                    f,
                    "value placed on this record at creation".into(),
                    "a different text value persisted",
                );
            }
        }
        Ok(differences)
    }
}

async fn side<T: Transport>(config: &Config, transport: &T, which: Side, plan: &Plan) -> SideProof {
    let env = match which {
        Side::Baseline => &config.environments.baseline,
        Side::Candidate => &config.environments.candidate,
    };
    let run = Run {
        config,
        env,
        side: which,
        transport,
        plan,
    };
    let mut result = SideProof::default();
    result.stopped = run.observe(&mut result).await.err();
    result
}

/// Fail before either side is touched. Query parameters controlling filtering,
/// expansion or pagination could invalidate the completeness of the witness.
pub fn check_environment(config: &Config, paired: bool) -> Result<(), &'static str> {
    if !config.state.is_empty() {
        return Err("This recipe requires externally restored copies. Configured state actions are unsupported.");
    }
    let mut urls = vec![];
    for env in [&config.environments.baseline, &config.environments.candidate]
        .iter()
        .take(if paired { 2 } else { 1 })
    {
        let url = Url::parse(&env.url).map_err(|_| "Configure a valid environment URL.")?;
        if !env.mutations_allowed() || url.query().is_some() || url.fragment().is_some() || !matches!(url.scheme(), "http" | "https") {
            return Err("Use a disposable environment URL with mutation permission and no embedded query or fragment.");
        }
        if env.query.keys().any(|k| {
            matches!(
                k.to_ascii_lowercase().as_str(),
                "filter" | "sort" | "page" | "perpage" | "fields" | "expand" | "skiptotal"
            )
        }) {
            return Err("An environment query would override the recipe's observation contract.");
        }
        urls.push(split_credentials(url.as_str()).0.trim_end_matches('/').to_owned());
    }
    if paired && urls[0] == urls[1] {
        return Err("Configure two distinct disposable copies.");
    }
    Ok(())
}

pub async fn prove<T: Transport>(
    config: &Config,
    transport: &T,
    schema: &[u8],
    goal: &[u8],
    redactor: &crate::redact::Redactor,
) -> Result<Frozen, (i32, String)> {
    check_environment(config, false).map_err(|e| (exit::CONFIG, e.to_owned()))?;
    let plan = Plan::infer(schema, goal, redactor).map_err(|e| (exit::INCONCLUSIVE, e.to_owned()))?;
    let proof = side(config, transport, Side::Baseline, &plan).await;
    if let Some(f) = proof.stopped.as_ref() {
        return Err((f.outcome.code(), serde_json::to_string(&proof).unwrap()));
    }
    if !proof.differences.is_empty() {
        return Err((exit::INCONCLUSIVE, serde_json::to_string(&proof).unwrap()));
    }
    Ok(Frozen::compile(plan, schema, goal, proof.receipts))
}

pub async fn compare<T: Transport>(config: &Config, transport: &T, frozen: &Frozen) -> Result<ProofReport, &'static str> {
    check_environment(config, true)?;
    let baseline = side(config, transport, Side::Baseline, &frozen.plan).await;
    let mut r = ProofReport {
        schema: "parity.recipe-report/v1",
        recipe_sha256: frozen.sha256.clone(),
        scope: SCOPE,
        outcome: Outcome::Unexercised,
        baseline,
        candidate: None,
        differences: vec![],
        accepted_variation: vec![],
    };
    if let Some(f) = &r.baseline.stopped {
        r.outcome = f.outcome;
        return Ok(r);
    }
    if !r.baseline.differences.is_empty() {
        r.outcome = Outcome::Inconclusive;
        return Ok(r);
    }
    let mut c = side(config, transport, Side::Candidate, &frozen.plan).await;
    r.outcome = if let Some(f) = &c.stopped {
        f.outcome
    } else if c.differences.is_empty() {
        Outcome::Equivalent
    } else {
        Outcome::Changed
    };
    if c.stopped.is_none() {
        if r.baseline.subject_id != c.subject_id {
            r.accepted_variation
                .push("Side-local subject ids confirmed by creation and both item reads.");
        }
        if r.baseline.related_id != c.related_id {
            r.accepted_variation
                .push("Side-local ids of the independently selected prerequisite.");
        }
        r.differences = std::mem::take(&mut c.differences);
    }
    r.candidate = Some(c);
    Ok(r)
}
