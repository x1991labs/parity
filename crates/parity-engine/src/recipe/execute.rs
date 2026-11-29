use super::{digest, DateObservation, Frozen, Plan, Readback, Receipt, SCOPE};
use crate::config::{Config, Environment};
use crate::redact::Redactor;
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
    OtherVacant,
    Create,
    Before,
    Update,
    After,
}
use Stage::*;
const PROGRAM: [Stage; 8] = [Select, Related, OtherVacant, Vacant, Create, Before, Update, After];

impl Stage {
    fn name(self) -> &'static str {
        match self {
            Select => "select_related",
            Related => "read_related",
            Vacant => "require_absent",
            OtherVacant => "require_isolation",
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
        if matches!(self, Vacant | OtherVacant) {
            404
        } else {
            200
        }
    }
    fn contract(self) -> &'static str {
        match self {
            Select => "Select exactly one row in the complete visible collection by its business selector.",
            Related => "Bind this side's related id after an independent read of the selected row.",
            Vacant => "Require a not-found response for this side's reserved test id.",
            OtherVacant => "Check that the other recipe reservation is also absent in this copy.",
            Create => "Create a subject in the initial state with the bound relation and confirm its reserved id.",
            Before => "Read the created subject and expanded relation. Check initial state, relation and text.",
            Update => "Apply the goal state to the id acknowledged at creation and confirm the subject.",
            After => "Read the same subject again. Check final state, expanded relation and retained text. Compare declared date literals exactly. Missing, redacted, mistyped or unequal date observations remain unresolved.",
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
                let subject = match stage {
                    Vacant => "{reserved.id}",
                    OtherVacant => "{other_reservation.id}",
                    _ => "{created.id}",
                };
                json!({
                    "stage": stage.name(),
                    "method": stage.method(),
                    "route": stage.path(p, "{selected.id}", subject),
                    "requires_status": stage.expected(),
                    "contract": stage.contract(),
                })
            })
            .into(),
    )
}

pub(super) fn complete_trace(receipts: &[Receipt], plan: &Plan) -> bool {
    receipts.len() == PROGRAM.len()
        && receipts.iter().zip(PROGRAM).all(|(receipt, stage)| {
            let state = match stage {
                Before => Some(&plan.from),
                After => Some(&plan.to),
                _ => None,
            };
            let proven = match (&receipt.readback, state) {
                (Some(w), Some(expected)) => {
                    w.subject_matches_creation
                        && w.relation_matches_selection
                        && w.expanded_row_matches_selector
                        && w.observed_state.as_ref() == Some(expected)
                        && w.changed_text_fields.is_empty()
                        && w.date_observations.keys().eq(plan.observe_date_literals.iter())
                }
                (None, None) => true,
                _ => false,
            };
            receipt.stage == stage.name() && receipt.status == stage.expected() && proven
        })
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
    observed: String,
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

impl SideProof {
    fn date_literal(&self, stage: Stage, field: &str) -> Option<&str> {
        let receipt = self.receipts.iter().find(|r| r.stage == stage.name())?;
        match receipt.readback.as_ref()?.date_observations.get(field)? {
            DateObservation::LiteralSha256(digest) => Some(digest.as_str()),
            _ => None,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct ProofReport {
    schema: &'static str,
    recipe_sha256: String,
    scope: &'static str,
    contract: Plan,
    pub outcome: Outcome,
    pub baseline: SideProof,
    pub candidate: Option<SideProof>,
    differences: Vec<Difference>,
    accepted_variation: Vec<&'static str>,
    unresolved_date_fields: Vec<String>,
}

impl std::fmt::Display for ProofReport {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let verdict = match self.outcome {
            Outcome::Equivalent => "Verified equivalent",
            Outcome::Changed => "Changed",
            Outcome::PreconditionFailed => "Precondition failed",
            Outcome::Inconclusive => "Inconclusive",
            Outcome::InfrastructureError => "Infrastructure error",
            Outcome::Unexercised => "Unexercised",
        };
        let p = &self.contract;
        writeln!(f, "{verdict}  {}.{}  {} → {}", p.collection, p.state, p.from, p.to)?;
        writeln!(
            f,
            "Related {} selected by {}",
            p.related_collection,
            serde_json::to_string(&p.related).unwrap()
        )?;
        for (side, result) in [("Baseline", Some(&self.baseline)), ("Candidate", self.candidate.as_ref())] {
            let Some(proof) = result else {
                writeln!(f, "{side} unexercised because the baseline proof failed.")?;
                continue;
            };
            if let Some(failure) = &proof.stopped {
                writeln!(f, "{side} stopped at {}. {}", failure.stage, failure.reason)?;
            }
            for d in &proof.differences {
                writeln!(
                    f,
                    "{side} {}.{} expected {:?}, observed {:?}.",
                    d.stage, d.field, d.expected, d.observed
                )?;
            }
        }
        for d in &self.differences {
            writeln!(
                f,
                "Candidate {}.{} expected {:?}, observed {:?}.",
                d.stage, d.field, d.expected, d.observed
            )?;
        }
        if !self.unresolved_date_fields.is_empty() {
            writeln!(
                f,
                "Unresolved date observations for {}. The recipe lacks evidence for a shared clock, lifetime or business date rule.",
                self.unresolved_date_fields.join(", ")
            )?;
        }
        writeln!(f, "{}", self.scope)?;
        write!(f, "Restore both copies before replaying this recipe.")
    }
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
    redactor: &'a Redactor,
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
            readback: None,
        });
        if self.config.execution.infrastructure_statuses.contains(&r.status) {
            return Err(s.stop(Outcome::InfrastructureError, "The service could not complete this request."));
        }
        if r.status == 429 {
            return Err(s.stop(
                Outcome::Inconclusive,
                "The service rate limited the observation. Restore both copies before retrying.",
            ));
        }
        if matches!(r.status, 401 | 403) {
            return Err(s.stop(
                Outcome::PreconditionFailed,
                "The configured identity could not exercise this operation.",
            ));
        }
        if r.status != s.expected() {
            return Err(match (s, r.status) {
                (OtherVacant, 200) => s.stop(
                    Outcome::PreconditionFailed,
                    "The other reservation is already visible here. Use two isolated, restored copies.",
                ),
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
        // Both addresses derive solely from the frozen program. Checking the peer
        // reservation also catches two different URLs backed by the same visible data.
        let peer = match self.side {
            Side::Baseline => Side::Candidate,
            Side::Candidate => Side::Baseline,
        };
        for (stage, slot) in [(OtherVacant, peer), (Vacant, self.side)] {
            let stamp = digest(&serde_json::to_vec(&(super::VERSION, p, slot.as_str())).unwrap());
            proof.subject_id = stamp[..15].into();
            let absent = self.request(stage, proof, None).await?;
            if absent["status"] != 404 || absent.get("message").and_then(Value::as_str).is_none() {
                return Err(stage.stop(Outcome::Inconclusive, "Could not establish absence of a reserved test record."));
            }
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
        let before_diffs = p.inspect(Before, &before, proof, &p.from, self.redactor)?;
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
        proof.differences = p.inspect(After, &after, proof, &p.to, self.redactor)?;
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

    fn inspect(&self, s: Stage, body: &Value, proof: &mut SideProof, state: &str, redactor: &Redactor) -> Result<Vec<Difference>, Failure> {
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
        let observed_state = body[&self.state].as_str().filter(|v| *v == self.from || *v == self.to);
        let date_observations = self
            .observe_date_literals
            .iter()
            .map(|field| {
                let observation = match body.get(field) {
                    None => DateObservation::Missing,
                    Some(Value::String(value)) => {
                        let projected = json!({field: value});
                        if redactor.body(&projected) == projected {
                            DateObservation::LiteralSha256(digest(value.as_bytes()))
                        } else {
                            DateObservation::Redacted
                        }
                    }
                    Some(_) => DateObservation::UnexpectedType,
                };
                (field.clone(), observation)
            })
            .collect();
        let witness = Readback {
            date_observations,
            subject_matches_creation: true,
            relation_matches_selection: body[&self.relation] == proof.related_id,
            expanded_row_matches_selector: self.matches_selector(related),
            observed_state: observed_state.map(str::to_owned),
            changed_text_fields: self
                .text_fields
                .iter()
                .filter(|field| body[*field] != marker(field))
                .cloned()
                .collect(),
        };
        let mut differences = vec![];
        let mut add = |field: &str, expected: String, observed: &str| {
            differences.push(Difference {
                stage: s.name(),
                field: field.to_owned(),
                expected,
                observed: observed.into(),
            })
        };
        if !witness.relation_matches_selection || !witness.expanded_row_matches_selector {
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
                witness.observed_state.as_deref().unwrap_or("value outside the two declared states"),
            );
        }
        for f in &witness.changed_text_fields {
            add(
                f,
                "value placed on this record at creation".into(),
                "a different text value persisted",
            );
        }
        proof.receipts.last_mut().expect("a successful request recorded this read").readback = Some(witness);
        Ok(differences)
    }
}

async fn side<T: Transport>(config: &Config, transport: &T, which: Side, plan: &Plan, redactor: &Redactor) -> SideProof {
    let env = match which {
        Side::Baseline => &config.environments.baseline,
        Side::Candidate => &config.environments.candidate,
    };
    let run = Run {
        config,
        env,
        side: which,
        redactor,
        transport,
        plan,
    };
    let mut result = SideProof::default();
    result.stopped = run.observe(&mut result).await.err();
    result
}

/// Fail before either side is touched. Query parameters controlling filtering,
/// expansion or pagination could invalidate the completeness of the witness.
fn check_environment(config: &Config, paired: bool) -> Result<(), &'static str> {
    if let Some(allowed) = &config.generation.methods {
        if PROGRAM
            .iter()
            .any(|stage| !allowed.iter().any(|method| method.eq_ignore_ascii_case(stage.method())))
        {
            return Err("The project method restriction excludes an operation required by this recipe.");
        }
    }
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
    let proof = side(config, transport, Side::Baseline, &plan, redactor).await;
    if let Some(f) = proof.stopped.as_ref() {
        return Err((f.outcome.code(), serde_json::to_string(&proof).unwrap()));
    }
    if !proof.differences.is_empty() {
        return Err((exit::INCONCLUSIVE, serde_json::to_string(&proof).unwrap()));
    }
    Ok(Frozen::compile(plan, schema, goal, proof.receipts))
}

pub async fn compare<T: Transport>(
    config: &Config,
    transport: &T,
    frozen: &Frozen,
    redactor: &Redactor,
) -> Result<ProofReport, &'static str> {
    check_environment(config, true)?;
    let frozen = &frozen.0;
    let baseline = side(config, transport, Side::Baseline, &frozen.plan, redactor).await;
    let mut r = ProofReport {
        schema: "parity.recipe-report/v1",
        recipe_sha256: frozen.sha256.clone(),
        scope: SCOPE,
        contract: frozen.plan.clone(),
        outcome: Outcome::Unexercised,
        baseline,
        candidate: None,
        differences: vec![],
        accepted_variation: vec![],
        unresolved_date_fields: vec![],
    };
    if let Some(f) = &r.baseline.stopped {
        r.outcome = f.outcome;
        return Ok(r);
    }
    if !r.baseline.differences.is_empty() {
        r.outcome = Outcome::Inconclusive;
        return Ok(r);
    }
    let mut c = side(config, transport, Side::Candidate, &frozen.plan, redactor).await;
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
        for field in &frozen.plan.observe_date_literals {
            // Identical literals support only literal equality. In particular a small
            // offset is compatible with either clock skew or a changed expiry policy.
            if ![Before, After].iter().all(
                |stage| matches!((r.baseline.date_literal(*stage, field), c.date_literal(*stage, field)), (Some(a), Some(b)) if a == b),
            ) {
                r.unresolved_date_fields.push(field.clone());
            }
        }
        if r.outcome == Outcome::Equivalent && !r.unresolved_date_fields.is_empty() {
            r.outcome = Outcome::Inconclusive;
        }
        r.differences = std::mem::take(&mut c.differences);
    }
    r.candidate = Some(c);
    Ok(r)
}
