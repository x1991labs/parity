use crate::protocol::{Location, Operation, Proposal, ProposedStep};
use parity_engine::jsonpath::JsonPath;
use parity_engine::scenario::{Body, Expectation, Extract, ExtractFrom, RequestSpec, Scenario, Source, SourceKind, Step};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};

const MAX_STEPS: usize = 6;

/// Name of an engine capture for a declared output of an earlier step.
pub fn capture_name(step: usize, output: &str) -> String {
    format!("adaptive_{step}_{output}")
}

fn capture_template(step: usize, output: &str) -> String {
    format!("{{{{{}}}}}", capture_name(step, output))
}

fn is_token(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

/// Render only catalog-defined path segments, substituting whole declared slots.
fn request_path(operation: &Operation, step: &ProposedStep) -> Result<String, String> {
    let segments = operation
        .path
        .strip_prefix('/')
        .ok_or_else(|| format!("Operation {} requires an absolute path on the fixture origin.", operation.id))?;
    let mut path = String::new();
    let mut used = BTreeSet::new();
    for segment in segments.split('/') {
        path.push('/');
        if let Some(slot) = segment.strip_prefix('{').and_then(|slot| slot.strip_suffix('}')) {
            let Some(input) = operation.inputs.get(slot) else {
                return Err(format!("Operation {} uses an undeclared path slot.", operation.id));
            };
            if input.location != Location::Path || !used.insert(slot) {
                return Err(format!("Operation {} has an invalid path slot.", operation.id));
            }
            let binding = &step.bindings[slot];
            path.push_str(&capture_template(binding.step, &binding.output));
        } else {
            let valid = segments.is_empty()
                || (!segment.is_empty()
                    && !matches!(segment, "." | "..")
                    && segment
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'.' | b'~')));
            if !valid {
                return Err(format!("Operation {} has an invalid fixture path.", operation.id));
            }
            path.push_str(segment);
        }
    }
    let declared = operation.inputs.values().filter(|input| input.location == Location::Path).count();
    if used.len() != declared {
        return Err(format!("Operation {} does not use every declared path slot.", operation.id));
    }
    Ok(path)
}

/// Validate a proposal and compile a workflow ending in a compared read.
pub fn compile(catalog: &[Operation], proposal: &Proposal, authorize_writes: bool) -> Result<Scenario, String> {
    compile_with_final_read(catalog, proposal, authorize_writes, true)
}

/// A probe may have no final read. A prefix ending in a write has no compared
/// step and its observations must be read from the fixture trace.
pub fn compile_with_final_read(
    catalog: &[Operation],
    proposal: &Proposal,
    authorize_writes: bool,
    require_final_read: bool,
) -> Result<Scenario, String> {
    if !(1..=MAX_STEPS).contains(&proposal.steps.len()) {
        return Err(format!("A proposal must have between one and {MAX_STEPS} steps."));
    }

    let mut operations = BTreeMap::new();
    for operation in catalog {
        if operations.insert(operation.id.as_str(), operation).is_some() {
            return Err("Catalog operation IDs must be distinct.".into());
        }
    }

    let mut plan = Vec::with_capacity(proposal.steps.len());
    let mut producers: Vec<&Operation> = Vec::with_capacity(proposal.steps.len());
    for (index, proposed) in proposal.steps.iter().enumerate() {
        let number = index + 1;
        let operation = *operations
            .get(proposed.operation.as_str())
            .ok_or_else(|| format!("Step {number} does not name a catalog operation."))?;
        match operation.method.as_str() {
            "GET" => {}
            "POST" if authorize_writes => {}
            "POST" => return Err(format!("Step {number} requires permission to write to the fixture.")),
            _ => return Err(format!("Step {number} must use GET or POST.")),
        }
        if !(200..300).contains(&operation.status) {
            return Err(format!("Step {number} needs a declared successful status."));
        }
        if !proposed.bindings.keys().eq(operation.inputs.keys()) {
            return Err(format!("Step {number} needs exactly its declared input bindings."));
        }
        for (slot, binding) in &proposed.bindings {
            let Some(producer) = producers.get(binding.step) else {
                return Err(format!("Step {number} input {slot} must reference an earlier step."));
            };
            if !producer.outputs.contains_key(&binding.output) {
                return Err(format!("Step {number} input {slot} must reference a declared output."));
            }
        }

        let path = request_path(operation, proposed)?;
        let body: Map<String, Value> = operation
            .inputs
            .iter()
            .filter(|(_, input)| input.location == Location::Body)
            .map(|(slot, _)| {
                let binding = &proposed.bindings[slot];
                (slot.clone(), Value::String(capture_template(binding.step, &binding.output)))
            })
            .collect();
        let extract = operation
            .outputs
            .iter()
            .map(|(slot, output)| {
                if !is_token(slot) {
                    return Err(format!("Step {number} declares an invalid output ID."));
                }
                let path = JsonPath::parse(&output.path).map_err(|_| format!("Step {number} declares an invalid output path."))?;
                Ok((
                    capture_name(index, slot),
                    Extract {
                        from: ExtractFrom::Body(path),
                        correlate: false,
                        optional: true,
                    },
                ))
            })
            .collect::<Result<_, String>>()?;
        plan.push(Step {
            id: format!("step-{number}"),
            name: operation.id.clone(),
            request: RequestSpec {
                method: operation.method.clone(),
                path,
                query: Vec::new(),
                headers: Vec::new(),
                body: if body.is_empty() {
                    Body::None
                } else {
                    Body::Json(Value::Object(body))
                },
            },
            extract,
            compare: false,
            comparison: None,
            expect_status: Some(vec![operation.status]),
            assertions: Vec::new(),
            promises_json: true,
        });
        producers.push(operation);
    }

    let last = producers.last().expect("nonempty proposal");
    let mut steps = Vec::new();
    if last.method == "GET" {
        let mut read_back = plan.pop().expect("one plan step per operation");
        read_back.compare = true;
        steps.push(read_back);
    } else if require_final_read {
        return Err("A compared workflow must end in a GET.".into());
    }
    let names: Vec<_> = producers.iter().map(|op| op.title.as_str()).collect();
    let fingerprint = crate::hash(&(proposal, &producers))?;
    Ok(Scenario {
        id: format!("adaptive:{fingerprint}"),
        name: names.join(" / "),
        description: None,
        source: Source {
            kind: SourceKind::Workflow,
            file: None,
            operation: Some(format!("{} {}", last.method, last.path)),
            variation: None,
        },
        tags: Vec::new(),
        variables: Default::default(),
        setup: plan,
        steps,
        teardown: Vec::new(),
        comparison: None,
        serial: true,
        expects: Expectation::Success,
        bindings: Vec::new(),
        secured: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{Input, Output, Reference};

    fn example() -> (Vec<Operation>, Proposal) {
        let catalog = vec![
            Operation {
                id: "create".into(),
                title: "Create a synthetic item".into(),
                method: "POST".into(),
                path: "/items".into(),
                status: 201,
                inputs: BTreeMap::new(),
                outputs: BTreeMap::from([(
                    "id".into(),
                    Output {
                        title: "Item identifier".into(),
                        path: "$.id".into(),
                    },
                )]),
            },
            Operation {
                id: "read".into(),
                title: "Read the synthetic item".into(),
                method: "GET".into(),
                path: "/items/{id}".into(),
                status: 200,
                inputs: BTreeMap::from([(
                    "id".into(),
                    Input {
                        title: "Item identifier".into(),
                        location: Location::Path,
                    },
                )]),
                outputs: BTreeMap::new(),
            },
        ];
        let proposal = Proposal {
            steps: vec![
                ProposedStep {
                    operation: "create".into(),
                    bindings: BTreeMap::new(),
                },
                ProposedStep {
                    operation: "read".into(),
                    bindings: BTreeMap::from([(
                        "id".into(),
                        Reference {
                            step: 0,
                            output: "id".into(),
                        },
                    )]),
                },
            ],
        };
        (catalog, proposal)
    }

    #[test]
    fn compiles_an_ordered_fixture_workflow_with_an_independent_capture() {
        let (catalog, proposal) = example();
        let scenario = compile(&catalog, &proposal, true).unwrap();
        assert!(scenario.serial);
        assert_eq!(scenario.setup.len(), 1);
        let create = &scenario.setup[0];
        assert_eq!(create.expect_status, Some(vec![201]));
        assert!(!create.compare);
        let captured = &create.extract[&capture_name(0, "id")];
        assert!(!captured.correlate);
        assert!(captured.optional);
        assert_eq!(scenario.steps.len(), 1);
        assert_eq!(scenario.steps[0].request.path, "/items/{{adaptive_0_id}}");
        assert!(scenario.steps[0].compare);
        assert!(scenario.undefined_variables(&[]).is_empty());
        assert_eq!(scenario.id, compile(&catalog, &proposal, true).unwrap().id);
    }

    #[test]
    fn compiles_a_body_reference_without_interpolating_a_literal() {
        let (mut catalog, mut proposal) = example();
        catalog.push(Operation {
            id: "attach".into(),
            title: "Attach a synthetic label".into(),
            method: "POST".into(),
            path: "/labels".into(),
            status: 201,
            inputs: BTreeMap::from([(
                "item".into(),
                Input {
                    title: "Item identifier".into(),
                    location: Location::Body,
                },
            )]),
            outputs: BTreeMap::new(),
        });
        proposal.steps.insert(
            1,
            ProposedStep {
                operation: "attach".into(),
                bindings: BTreeMap::from([(
                    "item".into(),
                    Reference {
                        step: 0,
                        output: "id".into(),
                    },
                )]),
            },
        );
        let workflow = compile(&catalog, &proposal, true).unwrap();
        assert_eq!(
            workflow.setup[1].request.body,
            Body::Json(serde_json::json!({ "item": "{{adaptive_0_id}}" }))
        );
    }

    #[test]
    fn requires_write_authorization_and_a_get_for_compared_workflows() {
        let (catalog, mut proposal) = example();
        assert!(compile(&catalog, &proposal, false).unwrap_err().contains("permission"));
        proposal.steps.pop();
        assert!(compile(&catalog, &proposal, true).unwrap_err().contains("end in a GET"));
        assert!(compile_with_final_read(&catalog, &proposal, false, false).is_err());
        let prefix = compile_with_final_read(&catalog, &proposal, true, false).unwrap();
        assert_eq!(prefix.setup.len(), 1);
        assert!(prefix.steps.is_empty());
    }

    #[test]
    fn rejects_unknown_operations_and_incomplete_or_forward_bindings() {
        let (catalog, proposal) = example();
        let mut altered = proposal.clone();
        altered.steps[0].operation = "unknown".into();
        assert!(compile(&catalog, &altered, true).unwrap_err().contains("catalog operation"));

        altered = proposal.clone();
        altered.steps[1].bindings.clear();
        assert!(compile(&catalog, &altered, true).unwrap_err().contains("declared input bindings"));

        altered = proposal.clone();
        altered.steps[1].bindings.get_mut("id").unwrap().step = 1;
        assert!(compile(&catalog, &altered, true).unwrap_err().contains("earlier step"));

        altered = proposal;
        altered.steps[1].bindings.get_mut("id").unwrap().output = "missing".into();
        assert!(compile(&catalog, &altered, true).unwrap_err().contains("declared output"));
    }

    #[test]
    fn bounds_steps_and_limits_methods_to_fixture_reads_and_creates() {
        let (mut catalog, mut proposal) = example();
        catalog[0].method = "PATCH".into();
        assert!(compile(&catalog, &proposal, true).unwrap_err().contains("GET or POST"));
        proposal.steps = vec![proposal.steps[0].clone(); MAX_STEPS + 1];
        assert!(compile(&catalog, &proposal, true).unwrap_err().contains("one and 6"));
        proposal.steps.clear();
        assert!(compile(&catalog, &proposal, true).unwrap_err().contains("one and 6"));
    }
}
