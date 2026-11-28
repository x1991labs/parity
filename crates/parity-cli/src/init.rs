//! `parity init` — writes a commented configuration and one example workflow.
//! Never prompts, so it behaves the same in a terminal and in a script.

use crate::ui::Style;
use clap::Args;
use parity_engine::report::exit;
use std::path::{Path, PathBuf};

#[derive(Args)]
pub struct InitArgs {
    /// Baseline environment URL
    #[arg(long, value_name = "URL", default_value = "http://localhost:8080")]
    baseline: String,

    /// Candidate environment URL
    #[arg(long, value_name = "URL", default_value = "http://localhost:8081")]
    candidate: String,

    /// OpenAPI document to generate scenarios from (auto-detected when omitted)
    #[arg(long, value_name = "FILE")]
    openapi: Option<String>,

    /// Directory to initialise
    #[arg(long, value_name = "DIR", default_value = ".")]
    dir: PathBuf,

    /// Overwrite existing files
    #[arg(long)]
    force: bool,

    /// Do not ask the baseline for its API description
    #[arg(long)]
    no_discover: bool,
}

const OPENAPI_CANDIDATES: [&str; 10] = [
    "openapi.yaml",
    "openapi.yml",
    "openapi.json",
    "api/openapi.yaml",
    "api/openapi.json",
    "docs/openapi.yaml",
    "docs/openapi.json",
    "spec/openapi.yaml",
    "swagger.yaml",
    "swagger.json",
];

fn detect_openapi(dir: &Path) -> Option<String> {
    OPENAPI_CANDIDATES
        .iter()
        .find(|candidate| dir.join(candidate).is_file())
        .map(|s| format!("./{s}"))
}

fn config_text(baseline: &str, candidate: &str, openapi: Option<&str>, workflows: bool) -> String {
    let openapi_source = match openapi {
        Some(path) => format!("  - openapi: {path}\n"),
        None => "  # - openapi: ./openapi.yaml                  # generate requests from an OpenAPI or Swagger document\n".to_string(),
    };
    // Only a directory that already holds workflows is a source: an example written for an
    // API that does not exist would fail on the first run and teach nothing.
    let workflow_source = if workflows {
        "  - workflows: ./tests/parity/\n"
    } else {
        "  # - workflows: ./tests/parity/                 # multi-step scenarios (see tests/parity/example.yaml.txt)\n"
    };
    format!(
        r#"# Parity — behavioural regression testing for APIs.
# Reference: https://parity.x1991labs.com/docs/configuration
version: 1

environments:
  baseline:
    url: {baseline}
  candidate:
    url: {candidate}
  # Each environment can carry its own credentials and variables. Values written
  # as ${{NAME}} are read from the process environment and never appear in reports.
  #   auth:
  #     bearer: ${{API_TOKEN}}
  #   allow_mutations: true   # required for POST/PUT/PATCH/DELETE against non-local hosts

sources:
{openapi_source}{workflow_source}  # - requests: ./tests/parity/requests.yaml   # single requests, written by hand or imported
  # - postman: ./collection.postman.json
  # - har: ./session.har                        # requests recorded by a browser or proxy
  # - curl: ./requests.sh                       # one cURL command per request

comparison:
  status: exact          # exact | class | ignore
  body: semantic         # semantic | exact | ignore
  headers: []            # response headers to compare, e.g. [content-type]
  ignore:                # JSONPaths that are allowed to differ
    - $.requestId
    - $.timestamp
  arrays: ordered        # ordered | unordered
  null_vs_missing: distinct
  numeric_tolerance: 0

generation:
  seed: 42
  max_scenarios: 500

policy:
  unexpected_changes: fail
  environment_errors: fail
  inconclusive: warn
"#
    )
}

const EXAMPLE_WORKFLOW: &str = r#"# A template, not a scenario: rename it to `.yaml`, point it at endpoints your API has,
# and enable `workflows` in parity.yaml.
#
# A stateful workflow. Each environment keeps its own variables, so the ID
# created in the baseline is never sent to the candidate (and vice versa).
# Reference: https://parity.x1991labs.com/docs/workflows
name: Example — create a resource and read it back
tags: [example]

steps:
  - id: create
    name: Create an item
    request:
      method: POST
      path: /items
      body:
        name: "Parity example {{$run}}"
    extract:
      item_id: $.id
    expect:
      status: 201

  # Matching responses do not prove matching state: always read it back.
  - id: read
    name: Read the item back
    request: GET /items/{{item_id}}

teardown:
  - request: DELETE /items/{{item_id}}
"#;

pub async fn run(args: InitArgs, style: &Style) -> i32 {
    let config_path = args.dir.join("parity.yaml");
    let workflow_path = args.dir.join("tests/parity/example.yaml.txt");
    let has_workflows = std::fs::read_dir(args.dir.join("tests/parity"))
        .map(|entries| {
            entries
                .flatten()
                .any(|e| matches!(e.path().extension().and_then(|x| x.to_str()), Some("yaml") | Some("yml")))
        })
        .unwrap_or(false);
    if config_path.exists() && !args.force {
        style.error(
            &format!("{} already exists", config_path.display()),
            Some("pass --force to overwrite it, or run `parity validate` to check the existing one"),
        );
        return exit::CONFIG;
    }
    let mut openapi = args.openapi.clone().or_else(|| detect_openapi(&args.dir));
    let mut created = Vec::new();
    let mut discovered: Option<String> = None;
    let mut discovery_note: Option<String> = None;
    // No description on disk: most frameworks serve one. Ask the baseline, if it is running.
    if openapi.is_none() && !args.no_discover {
        match parity_engine::sources::discover::discover(&args.baseline, &[], std::time::Duration::from_secs(3)).await {
            Ok(Some(found)) => {
                let file = format!("openapi.{}", found.extension);
                let path = args.dir.join(&file);
                let _ = std::fs::create_dir_all(&args.dir);
                match std::fs::write(&path, &found.text) {
                    Ok(()) => {
                        created.push(path.display().to_string());
                        discovered = Some(format!(
                            "{} at {}{} ({} operation{})",
                            if found.swagger2 {
                                "Swagger 2 description"
                            } else {
                                "OpenAPI description"
                            },
                            args.baseline.trim_end_matches('/'),
                            found.location,
                            found.operations,
                            if found.operations == 1 { "" } else { "s" }
                        ));
                        openapi = Some(format!("./{file}"));
                    }
                    Err(e) => discovery_note = Some(format!("found a description but could not save it: {e}")),
                }
            }
            Ok(None) => discovery_note = Some(format!("{} publishes no API description at the usual addresses", args.baseline)),
            Err(e) => discovery_note = Some(e.message),
        }
    }
    let mut write = |path: &Path, contents: &str| -> Result<(), String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
        }
        std::fs::write(path, contents).map_err(|e| format!("cannot write {}: {e}", path.display()))?;
        created.push(path.display().to_string());
        Ok(())
    };
    if let Err(e) = write(
        &config_path,
        &config_text(&args.baseline, &args.candidate, openapi.as_deref(), has_workflows),
    ) {
        style.error(&e, None);
        return exit::CONFIG;
    }
    if !workflow_path.exists() || args.force {
        if let Err(e) = write(&workflow_path, EXAMPLE_WORKFLOW) {
            style.error(&e, None);
            return exit::CONFIG;
        }
    }

    style.line("");
    for path in &created {
        style.line(&format!("  {} {}", style.green("+"), path));
    }
    style.line("");
    match (&discovered, &openapi) {
        (Some(what), _) => style.line(&format!("  Found the {what}.")),
        (None, Some(path)) => style.line(&format!("  Found {} — scenarios will be generated from it.", style.bold(path))),
        (None, None) => {
            if let Some(note) = &discovery_note {
                style.line(&format!("  {}", style.dim(note)));
            }
            style.line("  No API description. Start from requests that already work:");
            style.line(&format!(
                "    {}   a recording from the browser's network panel",
                style.bold("parity import session.har")
            ));
            style.line(&format!(
                "    {}    one curl command per request",
                style.bold("parity import calls.sh")
            ));
            style.line(&format!("    {}", style.bold("parity import collection.postman.json")));
        }
    }
    style.line("");
    style.line("  Next:");
    style.line(&format!(
        "    1. Start both versions of your API ({} and {}).",
        args.baseline, args.candidate
    ));
    style.line(&format!("    2. {}    compare their behaviour", style.bold("parity compare")));
    style.line("");
    exit::PASS
}

#[cfg(test)]
mod tests {
    use super::*;
    use parity_engine::config::Config;

    #[test]
    fn generated_files_are_valid() {
        let text = config_text("http://localhost:8080", "http://localhost:8081", Some("./openapi.yaml"), true);
        let config = Config::parse(&text, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap();
        assert_eq!(config.sources.len(), 2);
        assert_eq!(config.generation.seed, 42);
        // Without workflows on disk the template is not a source: nothing fails on the first run.
        let fresh = config_text("http://localhost:8080", "http://localhost:8081", Some("./openapi.yaml"), false);
        assert_eq!(
            Config::parse(&fresh, Path::new("parity.yaml"), PathBuf::from("."), &|_| None)
                .unwrap()
                .sources
                .len(),
            1
        );
        let without = config_text("http://a.test", "http://b.test", None, true);
        assert_eq!(
            Config::parse(&without, Path::new("parity.yaml"), PathBuf::from("."), &|_| None)
                .unwrap()
                .sources
                .len(),
            1
        );
        let scenarios = parity_engine::scenario::parse_workflows(EXAMPLE_WORKFLOW, Path::new("example.yaml"), "example.yaml").unwrap();
        assert_eq!(scenarios[0].state_verified(), Some(true));
        assert!(scenarios[0].undefined_variables(&[]).is_empty());
    }
}
