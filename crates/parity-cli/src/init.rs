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

    /// Name of the environment variable holding a bearer token. Used to ask for the
    /// description, and written to the configuration as `${NAME}` (never the value)
    #[arg(long, value_name = "NAME")]
    bearer_env: Option<String>,

    /// A header carrying a credential, as HEADER=NAME: the header is sent with the value of
    /// the environment variable NAME
    #[arg(long, value_name = "HEADER=NAME")]
    header_env: Option<String>,
}

/// The credential named on the command line: the header to send now, and the lines that make
/// each environment in the configuration send it later. The value itself is never written.
/// The header to send, and the configuration lines that send it later.
type Credential = ((String, String), String);

fn credential(args: &InitArgs) -> Result<Option<Credential>, String> {
    let read = |name: &str| {
        std::env::var(name)
            .ok()
            .filter(|v| !v.is_empty())
            .ok_or_else(|| format!("the environment variable `{name}` is not set"))
    };
    match (&args.bearer_env, &args.header_env) {
        (Some(_), Some(_)) => Err("pass one of --bearer-env and --header-env, not both".to_string()),
        (Some(name), None) => Ok(Some((
            ("authorization".to_string(), format!("Bearer {}", read(name)?)),
            format!("    auth:\n      bearer: ${{{name}}}\n"),
        ))),
        (None, Some(pair)) => {
            let (header, name) = pair
                .split_once('=')
                .filter(|(h, n)| !h.trim().is_empty() && !n.trim().is_empty())
                .ok_or_else(|| format!("--header-env `{pair}` must look like `X-API-Key=API_KEY`"))?;
            let (header, name) = (header.trim(), name.trim());
            Ok(Some((
                (header.to_string(), read(name)?),
                format!("    auth:\n      header: {{ name: {header}, value: \"${{{name}}}\" }}\n"),
            )))
        }
        (None, None) => Ok(None),
    }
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

#[cfg(test)]
fn config_text(baseline: &str, candidate: &str, openapi: Option<&str>, workflows: bool) -> String {
    config_text_with(baseline, candidate, openapi, workflows, "")
}

fn config_text_with(baseline: &str, candidate: &str, openapi: Option<&str>, workflows: bool, auth: &str) -> String {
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
{auth}  candidate:
    url: {candidate}
{auth}  # Each environment can carry its own credentials and variables. Values written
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
  ignore: []             # JSONPaths that are not compared: none, unless you list them as in the example below
  # An ignored path hides every difference at it and below it: a value changed, added or removed there is never reported.
  # ignore:
  #   - $.requestId
  #   - $.timestamp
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
    // Said whenever a description was read from the server: what it may be leaving out.
    let mut completeness: Vec<String> = Vec::new();
    let credential = match credential(&args) {
        Ok(credential) => credential,
        Err(message) => {
            style.error(
                &message,
                Some("credentials are read from the environment so that they are never written to a file"),
            );
            return exit::CONFIG;
        }
    };
    let auth_lines = credential.as_ref().map(|(_, lines)| lines.clone()).unwrap_or_default();
    // No description on disk: most frameworks serve one. Ask the baseline, if it is running.
    // Asked again with credentials and --force, the server is asked again: the description on
    // disk may be the shorter one it gives to anonymous callers.
    let ask_again = args.force && credential.is_some() && args.openapi.is_none();
    if (openapi.is_none() || ask_again) && !args.no_discover {
        use parity_engine::sources::discover::survey;
        let timeout = std::time::Duration::from_secs(3);
        let anonymous = survey(&args.baseline, &[], timeout).await;
        let signed_in = match &credential {
            Some((header, _)) => Some(survey(&args.baseline, std::slice::from_ref(header), timeout).await),
            None => None,
        };
        let operations = |n: usize| format!("{n} operation{}", if n == 1 { "" } else { "s" });
        // The fuller of the two is the one to generate from.
        let anonymous_found = anonymous.as_ref().ok().and_then(|s| s.found.clone());
        let signed_in_found = signed_in.as_ref().and_then(|s| s.as_ref().ok()).and_then(|s| s.found.clone());
        let chosen = match (&signed_in_found, &anonymous_found) {
            (Some(with), Some(without)) if with.operations < without.operations => anonymous_found.clone(),
            (Some(_), _) => signed_in_found.clone(),
            (None, _) => anonymous_found.clone(),
        };
        match chosen {
            Some(found) => {
                let file = format!("openapi.{}", found.extension);
                let path = args.dir.join(&file);
                let _ = std::fs::create_dir_all(&args.dir);
                match std::fs::write(&path, &found.text) {
                    Ok(()) => {
                        created.push(path.display().to_string());
                        discovered = Some(format!(
                            "{} at {}{} ({})",
                            if found.swagger2 {
                                "Swagger 2 description"
                            } else {
                                "OpenAPI description"
                            },
                            args.baseline.trim_end_matches('/'),
                            found.location,
                            operations(found.operations)
                        ));
                        openapi = Some(format!("./{file}"));
                        match (&signed_in_found, &anonymous_found) {
                            (Some(with), Some(without)) if with.operations != without.operations => completeness.push(format!(
                                "Without credentials the server lists {}; with them, {}. The fuller description was saved.",
                                operations(without.operations),
                                operations(with.operations)
                            )),
                            (Some(with), None) => completeness.push(format!(
                                "The server gives its description only to a caller with credentials ({}).",
                                operations(with.operations)
                            )),
                            (None, Some(without)) if credential.is_none() && without.secured => completeness.push(format!(
                                "This API uses authentication, and its description was read without credentials. It lists {}; a signed-in caller may be shown more. To find out: parity init --bearer-env NAME --force (or --header-env HEADER=NAME).",
                                operations(without.operations)
                            )),
                            _ => {}
                        }
                        completeness.push(
                            "A description lists what its author published. Parity compares those operations and cannot tell whether they are the whole API."
                                .to_string(),
                        );
                    }
                    Err(e) => discovery_note = Some(format!("found a description but could not save it: {e}")),
                }
            }
            None => {
                let survey = signed_in.unwrap_or(anonymous);
                discovery_note = Some(match survey {
                    Ok(survey) if !survey.gated.is_empty() && credential.is_none() => format!(
                        "{} asked for credentials at {}{}. If it describes itself to signed-in callers: parity init --bearer-env NAME (or --header-env HEADER=NAME)",
                        args.baseline,
                        survey.gated[0],
                        if survey.gated.len() > 1 {
                            format!(" and {} other addresses", survey.gated.len() - 1)
                        } else {
                            String::new()
                        }
                    ),
                    Ok(survey) if !survey.gated.is_empty() => format!(
                        "{} rejected the credentials at {} and publishes no API description at the usual addresses",
                        args.baseline, survey.gated[0]
                    ),
                    Ok(_) => format!("{} publishes no API description at the usual addresses", args.baseline),
                    Err(e) => e.message,
                });
            }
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
        &config_text_with(&args.baseline, &args.candidate, openapi.as_deref(), has_workflows, &auth_lines),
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
        (Some(what), _) => {
            style.line(&format!("  Found the {what}."));
            for note in &completeness {
                style.line(&format!("  {}", style.dim(note)));
            }
        }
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

    fn parsed(text: &str) -> Config {
        Config::parse(text, Path::new("parity.yaml"), PathBuf::from("."), &|_| None).unwrap()
    }

    // F04: whatever `init` writes, it ignores nothing. An ignore hides every difference at its
    // path, so only a person who has looked at that path may write one.
    #[test]
    fn no_generated_configuration_ignores_anything() {
        let mut written = 0;
        for openapi in [None, Some("./openapi.yaml")] {
            for workflows in [false, true] {
                for auth in [
                    "",
                    "    auth:\n      bearer: ${API_TOKEN:-x}\n",
                    "    auth:\n      header: { name: X-API-Key, value: \"${API_KEY:-x}\" }\n",
                ] {
                    let text = config_text_with("http://localhost:8080", "http://localhost:8081", openapi, workflows, auth);
                    let text = text.as_str();
                    let config = parsed(text);
                    assert!(config.comparison.ignore.is_empty(), "an active ignore in:\n{text}");
                    assert!(
                        config.sources.iter().all(|source| source.compare.is_none()),
                        "a source with its own rules in:\n{text}"
                    );
                    // No line that is not a comment names a path to ignore.
                    for line in text.lines().filter(|line| !line.trim_start().starts_with('#')) {
                        let code = line.split(" #").next().unwrap_or(line);
                        assert!(!code.contains("$."), "`{line}` is active in:\n{text}");
                    }
                    // One line says what an ignore hides.
                    assert_eq!(text.matches("An ignored path hides every difference at it and below it").count(), 1);
                    written += 1;
                }
            }
        }
        assert_eq!(written, 12);
    }

    // F04: the example that is left in the file is one a person can switch on as it stands.
    #[test]
    fn the_commented_ignore_example_is_valid_when_uncommented() {
        let text = config_text("http://localhost:8080", "http://localhost:8081", None, false);
        let example = "  # ignore:\n  #   - $.requestId\n  #   - $.timestamp\n";
        assert!(text.contains(example), "{text}");
        let active =
            text.replace(example, "  ignore:\n    - $.requestId\n    - $.timestamp\n")
                .replacen("  ignore: []", "  # ignore: []", 1);
        assert_eq!(parsed(&active).comparison.ignore, ["$.requestId", "$.timestamp"]);
    }
}
