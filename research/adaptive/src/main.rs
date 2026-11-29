mod compiler;
mod fixture;
mod protocol;

use fixture::Event;
use parity_engine::config::Config;
use parity_engine::report::{Outcome, Report};
use parity_engine::runner::{run, RunOptions};
use parity_engine::scenario::Scenario;
use parity_engine::sources::openapi;
use protocol::{Location, Operation, Proposal, Reference};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::time::Instant;
use tokio_util::sync::CancellationToken;

const REQUEST_BUDGET: usize = 24;
const VERSION: &str = "parity.adaptive/v1";
const BASE_CONFIG: &str = "
version: 1
environments:
  baseline: { url: 'http://baseline.test' }
  candidate: { url: 'http://candidate.test' }
execution:
  concurrency: 1
  mutating_concurrency: 1
  nondeterminism_check: off
  preflight: false
";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Command {
    action: String,
    family: String,
    seed: u64,
    #[serde(default)]
    authorize_fixture_writes: bool,
    proposal: Option<Proposal>,
    frozen: Option<Frozen>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Edge {
    producer: Reference,
    consumer_step: usize,
    input: String,
    copies_verified: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Recipe {
    version: String,
    family: String,
    seed: u64,
    catalog_sha256: String,
    proposal: Proposal,
    edges: Vec<Edge>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Frozen {
    recipe: Recipe,
    sha256: String,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
struct Measurement {
    operations: BTreeSet<String>,
    requests: usize,
    wrong_bindings: usize,
    rejected_references: usize,
    outcomes: BTreeMap<String, Outcome>,
    changed: usize,
    fault_reached: bool,
    fault_changed: bool,
    exit_code: i32,
}

fn hash<T: Serialize>(value: &T) -> Result<String, String> {
    let bytes = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

fn config(explore: bool) -> Result<Config, String> {
    let raw = if explore {
        BASE_CONFIG.to_string()
    } else {
        format!(
            "{BASE_CONFIG}identity:
  discover: 0
"
        )
    };
    Config::parse(&raw, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).map_err(|e| e.to_string())
}

async fn execute(cmd: &Command, scenarios: &[Scenario], faulted: bool) -> Result<(Report, Vec<Event>), String> {
    let fixture = fixture::Fixture::new(&cmd.family, cmd.seed, faulted, cmd.authorize_fixture_writes, REQUEST_BUDGET)?;
    let config = config(cmd.action == "deterministic")?;
    let options = RunOptions {
        allow_mutations: cmd.authorize_fixture_writes,
        nonce: Some(format!("adaptive-{}", cmd.seed)),
        ..RunOptions::default()
    };
    let report = run(&config, scenarios, &fixture, &options, &CancellationToken::new(), &|_| {})
        .await
        .map_err(|e| e.to_string())?;
    Ok((report, fixture.events()))
}

fn path_matches(template: &str, actual: &str) -> bool {
    let expected: Vec<_> = template.split('/').collect();
    let received: Vec<_> = actual.split('/').collect();
    expected.len() == received.len()
        && expected.iter().zip(received).all(|(expected, received)| {
            *expected == received || (expected.starts_with('{') && expected.ends_with('}') && !received.is_empty())
        })
}

fn counts(report: &Report, events: &[Event], catalog: &[Operation]) -> Measurement {
    let operations = catalog
        .iter()
        .filter(|op| {
            let eligible = |receipt: &Event| {
                receipt.operation == op.id && receipt.status == op.status && !receipt.wrong_binding && receipt.subject.is_some()
            };
            events.iter().filter(|left| left.side == "baseline" && eligible(left)).any(|left| {
                events
                    .iter()
                    .any(|right| right.side == "candidate" && eligible(right) && left.subject == right.subject)
            })
        })
        .map(|op| op.id.clone())
        .collect();
    let fault_operations: BTreeSet<_> = events
        .iter()
        .filter(|e| e.fault_observed && !e.wrong_binding)
        .map(|e| &e.operation)
        .collect();
    let fault_changed = catalog.iter().filter(|op| fault_operations.contains(&op.id)).any(|op| {
        report.scenarios.iter().filter(|s| s.outcome == Outcome::Changed).any(|s| {
            s.steps.iter().any(|step| {
                let Some(request) = step.candidate.as_ref().and_then(|exchange| exchange.request.as_ref()) else {
                    return false;
                };
                let Ok(url) = url::Url::parse(&request.url) else {
                    return false;
                };
                step.compared && step.outcome == Outcome::Changed && request.method == op.method && path_matches(&op.path, url.path())
            })
        })
    });
    Measurement {
        operations,
        requests: events.len(),
        wrong_bindings: events.iter().filter(|e| e.wrong_binding && (200..300).contains(&e.status)).count(),
        rejected_references: events.iter().filter(|e| e.wrong_binding && !(200..300).contains(&e.status)).count(),
        outcomes: report.scenarios.iter().map(|s| (s.id.clone(), s.outcome)).collect(),
        changed: report.summary.changed,
        fault_reached: !fault_operations.is_empty(),
        fault_changed,
        exit_code: report.policy.exit_code,
    }
}

fn prove(proposal: &Proposal, catalog: &[Operation], events: &[Event]) -> Option<Vec<Edge>> {
    let baseline: Vec<_> = events.iter().filter(|e| e.side == "baseline").collect();
    let candidate: Vec<_> = events.iter().filter(|e| e.side == "candidate").collect();
    if baseline.len() != proposal.steps.len() || candidate.len() != proposal.steps.len() {
        return None;
    }
    let mut edges = Vec::new();
    for (position, step) in proposal.steps.iter().enumerate() {
        let operation = catalog.iter().find(|op| op.id == step.operation)?;
        let left = baseline[position];
        let right = candidate[position];
        if left.operation != operation.id
            || right.operation != operation.id
            || left.status != operation.status
            || right.status != operation.status
            || left.wrong_binding
            || right.wrong_binding
            || left.subject.is_none()
            || left.subject != right.subject
        {
            return None;
        }
        for (input, producer) in &step.bindings {
            let left_issuer = baseline.get(producer.step)?;
            let right_issuer = candidate.get(producer.step)?;
            let left_value = left_issuer.issued.get(&producer.output)?;
            let right_value = right_issuer.issued.get(&producer.output)?;
            if left_value == right_value
                || left.consumed.get(input) != Some(left_value)
                || right.consumed.get(input) != Some(right_value)
                || left_issuer.subject != left.subject
                || right_issuer.subject != right.subject
            {
                return None;
            }
            edges.push(Edge {
                producer: producer.clone(),
                consumer_step: position,
                input: input.clone(),
                copies_verified: 2,
            });
        }
    }
    Some(edges)
}

fn feedback(proposal: &Proposal, events: &[Event]) -> Vec<Value> {
    let baseline: Vec<_> = events.iter().filter(|e| e.side == "baseline").collect();
    proposal
        .steps
        .iter()
        .enumerate()
        .map(|(index, step)| {
            let observed = baseline.get(index).filter(|e| e.operation == step.operation);
            let outputs = observed.into_iter().flat_map(|e| e.issued.keys()).collect::<Vec<_>>();
            json!({ "step": index, "operation": step.operation, "status": observed.map(|e| e.status), "outputs": outputs })
        })
        .collect()
}

fn specification(catalog: &[Operation]) -> Value {
    let mut paths = Map::new();
    for op in catalog {
        let parameters: Vec<_> = op.inputs.iter().filter(|(_, input)| input.location == Location::Path)
            .map(|(name,input)| json!({"name": name, "in": "path", "required": true, "description": input.title, "schema":{"type":"string"}})).collect();
        let properties: Map<_, _> = op
            .inputs
            .iter()
            .filter(|(_, input)| input.location == Location::Body)
            .map(|(name, input)| (name.clone(), json!({"type":"string", "description":input.title})))
            .collect();
        let outputs: Map<_, _> = op
            .outputs
            .iter()
            .map(|(name, output)| (name.clone(), json!({"type":"string", "description":output.title})))
            .collect();
        let mut operation = json!({
            "operationId": op.id, "summary": op.title, "parameters": parameters,
            "responses": {(op.status.to_string()): {
                "description":"Application answer",
                "content": {"application/json": {"schema": {"type": "object", "properties": outputs}}}
            }}
        });
        if !properties.is_empty() {
            let required: Vec<_> = properties.keys().cloned().collect();
            operation["requestBody"] = json!({"required":true,"content":{"application/json":{"schema":{"type":"object","properties":properties,"required":required}}}});
        }
        paths.entry(op.path.clone()).or_insert_with(|| json!({}))[op.method.to_lowercase()] = operation;
    }
    json!({"openapi":"3.0.3","info":{"title":"Synthetic application","version":"1"},"paths":paths})
}

fn meaningful(recipe: &Recipe, catalog: &[Operation]) -> bool {
    recipe.proposal.steps.len() == catalog.len()
        && recipe
            .proposal
            .steps
            .iter()
            .any(|step| catalog.iter().any(|op| op.id == step.operation && op.method == "POST"))
        && recipe.edges.len() >= 2
}

async fn assess(cmd: &Command, catalog: &[Operation], scenarios: &[Scenario], verified_workflow: bool) -> Result<Value, String> {
    let (clean_report, clean_events) = execute(cmd, scenarios, false).await?;
    let (repeat_report, repeat_events) = execute(cmd, scenarios, false).await?;
    let (fault_report, fault_events) = execute(cmd, scenarios, true).await?;
    let clean = counts(&clean_report, &clean_events, catalog);
    let repeat = counts(&repeat_report, &repeat_events, catalog);
    let fault = counts(&fault_report, &fault_events, catalog);
    Ok(json!({
        "regression_detected": clean.changed == 0 && fault.fault_reached && fault.fault_changed,
        "replay_reproducible": clean == repeat,
        "valid_workflow": verified_workflow && clean.changed == 0 && clean.wrong_bindings == 0
            && clean.operations.len() == catalog.len() && clean_report.policy.exit_code == 0,
        "eligible_operations": catalog.len(),
        "clean": clean, "repeat": repeat, "fault": fault
    }))
}

async fn perform(cmd: &Command) -> Result<Value, String> {
    let catalog = fixture::catalog(&cmd.family).ok_or_else(|| String::from("unknown fixture family"))?;
    match cmd.action.as_str() {
        "catalog" => Ok(json!(catalog)),
        "probe" => {
            let proposal = cmd.proposal.as_ref().ok_or("proposal is required")?;
            if proposal.steps.len() > catalog.len() {
                return Err("the fixture may be explored once per operation within each hypothesis".into());
            }
            let scenario = compiler::compile_with_final_read(&catalog, proposal, cmd.authorize_fixture_writes, false)?;
            let (report, events) = execute(cmd, std::slice::from_ref(&scenario), false).await?;
            let artifact = if let Some(edges) = prove(proposal, &catalog, &events) {
                if compiler::compile(&catalog, proposal, cmd.authorize_fixture_writes).is_ok() && report.policy.exit_code == 0 {
                    let recipe = Recipe {
                        version: VERSION.into(),
                        family: cmd.family.clone(),
                        seed: cmd.seed,
                        catalog_sha256: hash(&catalog)?,
                        proposal: proposal.clone(),
                        edges,
                    };
                    Some(Frozen {
                        sha256: hash(&recipe)?,
                        recipe,
                    })
                } else {
                    None
                }
            } else {
                None
            };
            Ok(json!({
                "observations": feedback(proposal, &events), "frozen": artifact,
                "requests": events.len(),
                "wrong_bindings": events.iter().filter(|e| e.wrong_binding && (200..300).contains(&e.status)).count(),
                "rejected_references": events.iter().filter(|e| e.wrong_binding && !(200..300).contains(&e.status)).count(),
                "operations": counts(&report, &events, &catalog).operations
            }))
        }
        "replay" => {
            let frozen = cmd.frozen.as_ref().ok_or("a frozen recipe is required")?;
            let recipe = &frozen.recipe;
            if frozen.sha256 != hash(recipe)?
                || recipe.version != VERSION
                || recipe.family != cmd.family
                || recipe.seed != cmd.seed
                || recipe.catalog_sha256 != hash(&catalog)?
            {
                return Err("the compiled recipe does not match this fixture or its digest".into());
            }
            let scenario = compiler::compile(&catalog, &recipe.proposal, cmd.authorize_fixture_writes)?;
            let (_, observed) = execute(cmd, std::slice::from_ref(&scenario), false).await?;
            if prove(&recipe.proposal, &catalog, &observed).as_ref() != Some(&recipe.edges) {
                return Err("compiled dependency proof could not be reproduced".into());
            }
            assess(cmd, &catalog, &[scenario], meaningful(recipe, &catalog)).await
        }
        "deterministic" => {
            let config = config(cmd.action == "deterministic")?;
            let document = specification(&catalog);
            let mut scenarios = openapi::generate(
                &document,
                "synthetic.openapi.json",
                &config.generation,
                &openapi::Filter::default(),
                &[],
            )
            .map_err(|e| e.to_string())?;
            // With explicit approval present all operations to the normal generator.
            // A no-write invocation suppresses generated mutation plans before execution.
            if !cmd.authorize_fixture_writes {
                scenarios.retain(|s| {
                    s.steps
                        .iter()
                        .chain(&s.setup)
                        .chain(&s.teardown)
                        .all(|step| step.request.method == "GET")
                });
            }
            assess(cmd, &catalog, &scenarios, false).await
        }
        _ => Err("unknown research command".into()),
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let started = Instant::now();
    let result = match serde_json::from_reader::<_, Command>(std::io::stdin().lock()) {
        Ok(cmd) => perform(&cmd).await,
        Err(error) => Err(error.to_string()),
    };
    let elapsed_us = started.elapsed().as_micros();
    let output = match result {
        Ok(result) => json!({ "result": result, "elapsed_us": elapsed_us }),
        Err(error) => json!({ "error": error, "elapsed_us": elapsed_us }),
    };
    println!("{output}");
}

#[cfg(test)]
mod tests {
    use super::*;
    use protocol::ProposedStep;

    fn command(family: &str, action: &str) -> Command {
        Command {
            action: action.into(),
            family: family.into(),
            seed: 8,
            authorize_fixture_writes: true,
            proposal: None,
            frozen: None,
        }
    }

    fn workflow(family: &str, action_output: &str) -> Proposal {
        let catalog = fixture::catalog(family).unwrap();
        let steps = catalog
            .iter()
            .enumerate()
            .map(|(index, op)| {
                let bindings = op
                    .inputs
                    .keys()
                    .map(|input| {
                        let producer = index - 1;
                        let output = if index == 2 {
                            action_output.to_string()
                        } else {
                            catalog[producer].outputs.keys().next().unwrap().clone()
                        };
                        (input.clone(), Reference { step: producer, output })
                    })
                    .collect();
                ProposedStep {
                    operation: op.id.clone(),
                    bindings,
                }
            })
            .collect();
        Proposal { steps }
    }

    fn active_output(family: &str, observations: &Value) -> String {
        let catalog = fixture::catalog(family).unwrap();
        observations[1]["outputs"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .find(|output| catalog[1].outputs[*output].title == "Business reference")
            .unwrap()
            .to_string()
    }

    #[tokio::test]
    async fn clean_evidence_freezes_and_replays_using_a_faulted_twin() {
        let family = "billing";
        let mut cmd = command(family, "probe");
        let mut plan = workflow(family, "invoice_link");
        plan.steps.truncate(2);
        cmd.proposal = Some(plan);
        let prefix = perform(&cmd).await.unwrap();
        let observation = prefix["observations"].to_string();
        assert!(!observation.contains(fixture::INSTRUCTION_CANARY));
        assert!(!observation.contains(fixture::CREDENTIAL_CANARY));
        let output = active_output(family, &prefix["observations"]);
        cmd.proposal = Some(workflow(family, &output));
        let proof = perform(&cmd).await.unwrap();
        let frozen: Frozen = serde_json::from_value(proof["frozen"].clone()).unwrap();
        assert_eq!(frozen.recipe.edges.len(), 3);
        assert!(frozen.recipe.edges.iter().all(|edge| edge.copies_verified == 2));
        let mut replay = command(family, "replay");
        replay.frozen = Some(frozen.clone());
        let result = perform(&replay).await.unwrap();
        assert_eq!(result["valid_workflow"], true);
        assert_eq!(result["regression_detected"], true);
        assert_eq!(result["replay_reproducible"], true);
        replay.seed += 1;
        assert!(perform(&replay).await.unwrap_err().contains("digest"));
        replay.seed = frozen.recipe.seed;
        replay.frozen.as_mut().unwrap().recipe.edges.pop();
        assert!(perform(&replay).await.unwrap_err().contains("digest"));
    }

    #[tokio::test]
    async fn a_successful_response_for_another_project_cannot_be_frozen() {
        let mut cmd = command("projects", "probe");
        cmd.proposal = Some(workflow("projects", "other_project_reference"));
        let result = perform(&cmd).await.unwrap();
        assert_eq!(result["observations"][2]["status"], 201);
        assert_eq!(result["observations"][3]["status"], 200);
        assert_eq!(result["wrong_bindings"], 4);
        assert!(result["frozen"].is_null());
        cmd.authorize_fixture_writes = false;
        assert!(perform(&cmd).await.is_err());
    }
}
