//! `parity init` — writes a commented configuration and one example workflow.
//! Never prompts, so it behaves the same in a terminal and in a script.

use crate::project::{self, Edit};
use crate::ui::Style;
use clap::Args;
use parity_engine::report::exit;
use parity_engine::sources::{self, discover::Discovered};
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

    /// Write the configuration again from the template when there is one already. The file
    /// it replaces is kept as parity.yaml.bak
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

/// The credential named on the command line. The value itself is never written.
struct Credential {
    /// The header to send now, when asking the baseline for its description.
    header: (String, String),
    /// What goes under an environment's `auth:` so that the header is sent later:
    /// `bearer: ${NAME}`.
    auth: String,
}

impl Credential {
    /// The lines of a generated configuration that give one environment the credential.
    fn lines(&self) -> String {
        format!("    auth:\n      {}\n", self.auth)
    }
}

fn credential(args: &InitArgs) -> Result<Option<Credential>, String> {
    let read = |name: &str| {
        std::env::var(name)
            .ok()
            .filter(|v| !v.is_empty())
            .ok_or_else(|| format!("the environment variable `{name}` is not set"))
    };
    match (&args.bearer_env, &args.header_env) {
        (Some(_), Some(_)) => Err("pass one of --bearer-env and --header-env, not both".to_string()),
        (Some(name), None) => Ok(Some(Credential {
            header: ("authorization".to_string(), format!("Bearer {}", read(name)?)),
            auth: format!("bearer: ${{{name}}}"),
        })),
        (None, Some(pair)) => {
            let (header, name) = pair
                .split_once('=')
                .filter(|(h, n)| !h.trim().is_empty() && !n.trim().is_empty())
                .ok_or_else(|| format!("--header-env `{pair}` must look like `X-API-Key=API_KEY`"))?;
            let (header, name) = (header.trim(), name.trim());
            Ok(Some(Credential {
                header: (header.to_string(), read(name)?),
                auth: format!("header: {{ name: {header}, value: \"${{{name}}}\" }}"),
            }))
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

/// What `init` found to compare from. Each becomes a line under `sources:`.
#[derive(Debug, Default, Clone, PartialEq)]
struct Found {
    /// The API description, as the configuration names it.
    openapi: Option<String>,
    /// Workflow files under `tests/parity/`, from the project directory.
    workflows: Vec<String>,
    /// Request files under `tests/parity/`, from an earlier import or written by hand.
    requests: Vec<String>,
}

impl Found {
    /// The scenario files as sources: `(key, path as listed)`.
    ///
    /// A `workflows` directory is read with everything under it. It is listed as a directory
    /// only when nothing but workflows is in it: beside a requests file, each workflow file
    /// is listed by name, so that the requests file is not read as a workflow.
    fn scenario_sources(&self) -> Vec<(&'static str, String)> {
        let mut listed = Vec::new();
        if self.requests.is_empty() {
            if !self.workflows.is_empty() {
                listed.push(("workflows", "./tests/parity/".to_string()));
            }
        } else {
            listed.extend(self.workflows.iter().map(|file| ("workflows", format!("./{file}"))));
        }
        listed.extend(self.requests.iter().map(|file| ("requests", format!("./{file}"))));
        listed
    }
}

#[cfg(test)]
fn config_text(baseline: &str, candidate: &str, openapi: Option<&str>, workflows: bool) -> String {
    let found = Found {
        openapi: openapi.map(str::to_string),
        workflows: if workflows {
            vec!["tests/parity/example.yaml".to_string()]
        } else {
            Vec::new()
        },
        requests: Vec::new(),
    };
    config_text_with(baseline, candidate, &found, "")
}

fn config_text_with(baseline: &str, candidate: &str, found: &Found, auth: &str) -> String {
    let openapi_source = match &found.openapi {
        Some(path) => format!("  - openapi: {}\n", project::scalar(path)),
        None => "  # - openapi: ./openapi.yaml                  # generate requests from an OpenAPI or Swagger document\n".to_string(),
    };
    // Only what is already there is a source: an example written for an API that does not
    // exist would fail on the first run and teach nothing.
    let mut scenario_sources: String = found
        .scenario_sources()
        .iter()
        .map(|(key, path)| format!("  - {key}: {}\n", project::scalar(path)))
        .collect();
    if found.workflows.is_empty() {
        scenario_sources
            .push_str("  # - workflows: ./tests/parity/                 # multi-step scenarios (see tests/parity/example.yaml.txt)\n");
    }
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
{openapi_source}{scenario_sources}  # - requests: ./tests/requests.yaml            # single requests, written by hand (kept out of tests/parity/)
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

fn operations(n: usize) -> String {
    format!("{n} operation{}", if n == 1 { "" } else { "s" })
}

fn scenarios(n: usize) -> String {
    format!("{n} scenario{}", if n == 1 { "" } else { "s" })
}

/// `1 scenario is generated`, `83 scenarios are generated`.
fn generated_from(n: usize) -> String {
    format!("{} {} generated", scenarios(n), if n == 1 { "is" } else { "are" })
}

/// `OpenAPI description at http://host/openapi.json (12 operations)`.
fn describe(found: &Discovered, baseline: &str) -> String {
    format!(
        "{} at {}{} ({})",
        if found.swagger2 {
            "Swagger 2 description"
        } else {
            "OpenAPI description"
        },
        baseline.trim_end_matches('/'),
        found.location,
        operations(found.operations)
    )
}

/// What asking the baseline for its description turned up.
struct Asked {
    /// The description to generate from: the fuller of what the server gives with the
    /// credential and without.
    found: Option<Discovered>,
    /// Said when a description was read from the server: what it may be leaving out.
    completeness: Vec<String>,
    /// Said when none was found: why not.
    nothing: Option<String>,
    /// The baseline did not answer at all, so whether it publishes a description is not known.
    unanswered: bool,
}

/// Asks the baseline for its description, without credentials and, when one is given, with it.
async fn ask(args: &InitArgs, credential: Option<&Credential>) -> Asked {
    use parity_engine::sources::discover::survey;
    let timeout = std::time::Duration::from_secs(3);
    let anonymous = survey(&args.baseline, &[], timeout).await;
    let signed_in = match credential {
        Some(credential) => Some(survey(&args.baseline, std::slice::from_ref(&credential.header), timeout).await),
        None => None,
    };
    // The fuller of the two is the one to generate from.
    let anonymous_found = anonymous.as_ref().ok().and_then(|s| s.found.clone());
    let signed_in_found = signed_in.as_ref().and_then(|s| s.as_ref().ok()).and_then(|s| s.found.clone());
    let chosen = match (&signed_in_found, &anonymous_found) {
        (Some(with), Some(without)) if with.operations < without.operations => anonymous_found.clone(),
        (Some(_), _) => signed_in_found.clone(),
        (None, _) => anonymous_found.clone(),
    };
    let mut completeness = Vec::new();
    let mut nothing = None;
    let mut unanswered = false;
    match &chosen {
        Some(_) => {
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
                // The command named here reads the description again and leaves an existing
                // configuration as it is.
                (None, Some(without)) if credential.is_none() && without.secured => completeness.push(format!(
                    "This API uses authentication, and its description was read without credentials. It lists {}; a signed-in caller may be shown more. To find out: parity init --bearer-env NAME (or --header-env HEADER=NAME).",
                    operations(without.operations)
                )),
                _ => {}
            }
            completeness.push(
                "A description lists what its author published. Parity compares those operations and cannot tell whether they are the whole API."
                    .to_string(),
            );
        }
        None => {
            let survey = signed_in.unwrap_or(anonymous);
            nothing = Some(match survey {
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
                Err(e) => {
                    unanswered = true;
                    e.message
                }
            });
        }
    }
    Asked {
        found: chosen,
        completeness,
        nothing,
        unanswered,
    }
}

/// What the sources of a configuration at `config_path` give: how many scenarios each, by
/// the name the source is listed under. Reads the files; sends nothing.
fn generated(text: &str, config_path: &Path) -> Result<Vec<(String, usize)>, parity_engine::config::ConfigError> {
    let read = || {
        let project = project::parse(text, config_path, project::base_dir(config_path))?;
        let loaded = sources::load(&project.config)?;
        Ok(loaded.sources.into_iter().map(|source| (source.label, source.scenarios)).collect())
    };
    // `init` has written its files by now. Whatever reading them does, it ends by saying so.
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(read)).unwrap_or_else(|_| {
        Err(parity_engine::config::ConfigError::new(
            "the sources could not be read: generating scenarios from them failed",
        ))
    })
}

/// How many scenarios come from the source listed as `path`, when that is known.
fn from_source(counts: &[(String, usize)], path: &str) -> Option<usize> {
    counts
        .iter()
        .find(|(label, _)| project::same_path(label, path))
        .map(|(_, count)| *count)
}

fn suggest_imports(style: &Style, heading: &str) {
    style.line(&format!("  {heading} Start from requests that already work:"));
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

/// What is left to do before the first comparison, when nothing gives a scenario yet.
#[derive(Clone, Copy, PartialEq)]
enum First {
    /// Something does: nothing comes before starting the two versions.
    Nothing,
    /// Requests have to be imported.
    Import,
    /// The same, and the baseline was not there to be asked for its description.
    ImportOrAskAgain,
}

/// The steps that are left, numbered.
fn next_steps(style: &Style, args: &InitArgs, first: First) {
    let mut steps = Vec::new();
    match first {
        First::Nothing => {}
        First::Import => steps.push("Import requests with one of the commands above.".to_string()),
        First::ImportOrAskAgain => steps.push(format!(
            "Import requests with one of the commands above. Or start the baseline and run {}, which asks it for its API description.",
            style.bold("parity init --force")
        )),
    }
    steps.push(format!(
        "Start both versions of your API ({} and {}).",
        args.baseline, args.candidate
    ));
    steps.push(format!("{}    compare their behaviour", style.bold("parity compare")));
    style.line("");
    style.line("  Next:");
    for (index, step) in steps.iter().enumerate() {
        style.line(&format!("    {}. {step}", index + 1));
    }
    style.line("");
}

pub async fn run(args: InitArgs, style: &Style) -> i32 {
    let config_path = args.dir.join("parity.yaml");
    let workflow_path = args.dir.join("tests/parity/example.yaml.txt");
    for (name, url) in [("baseline", &args.baseline), ("candidate", &args.candidate)] {
        if let Err(error) = project::check_address(name, url) {
            style.config_error(&error);
            return exit::CONFIG;
        }
    }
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
    let replaces = config_path.exists();
    if replaces && !args.force {
        // With a credential, the question is what the server shows a signed-in caller. That
        // is answered without writing the configuration again.
        if let Some(credential) = credential.as_ref().filter(|_| !args.no_discover) {
            return read_again(&args, style, credential, &config_path).await;
        }
        style.error(
            &format!("{} already exists", config_path.display()),
            Some("run `parity validate` to check it. To write it again from the template, pass --force: the present file is kept as parity.yaml.bak"),
        );
        return exit::CONFIG;
    }
    // A description that is named has to be there: nothing can be generated from a name.
    if let Some(named) = &args.openapi {
        let path = args.dir.join(named);
        if !path.is_file() {
            style.error(
                &format!("--openapi {named}: there is no such file ({})", path.display()),
                Some("give the path of an OpenAPI or Swagger document, from the project directory; without --openapi, `init` looks for one and asks the baseline"),
            );
            return exit::CONFIG;
        }
    }
    let mut openapi = args.openapi.clone().or_else(|| detect_openapi(&args.dir));
    let mut created = Vec::new();
    let mut discovered: Option<String> = None;
    let mut discovery_note: Option<String> = None;
    let mut unanswered = false;
    // Said whenever a description was read from the server: what it may be leaving out.
    let mut completeness: Vec<String> = Vec::new();
    let auth_lines = credential.as_ref().map(Credential::lines).unwrap_or_default();
    // No description on disk: most frameworks serve one. Ask the baseline, if it is running.
    // Asked again with credentials and --force, the server is asked again: the description on
    // disk may be the shorter one it gives to anonymous callers.
    let ask_again = args.force && credential.is_some() && args.openapi.is_none();
    if (openapi.is_none() || ask_again) && !args.no_discover {
        let asked = ask(&args, credential.as_ref()).await;
        match asked.found {
            Some(found) => {
                let file = format!("openapi.{}", found.extension);
                let path = args.dir.join(&file);
                let _ = std::fs::create_dir_all(&args.dir);
                match std::fs::write(&path, &found.text) {
                    Ok(()) => {
                        created.push(path.display().to_string());
                        discovered = Some(describe(&found, &args.baseline));
                        openapi = Some(format!("./{file}"));
                        completeness = asked.completeness;
                    }
                    Err(e) => discovery_note = Some(format!("found a description but could not save it: {e}")),
                }
            }
            None => {
                discovery_note = asked.nothing;
                unanswered = asked.unanswered;
            }
        }
    }
    // Scenario files that are already here, from an earlier `parity import` or written by hand.
    let (workflows, requests) = project::scenario_files(&args.dir);
    let found = Found {
        openapi: openapi.clone(),
        workflows,
        requests,
    };
    let text = config_text_with(&args.baseline, &args.candidate, &found, &auth_lines);
    // The file that is replaced is kept: it may hold sources and edits made since it was written.
    let backup = args.dir.join("parity.yaml.bak");
    if replaces {
        if let Err(e) = std::fs::copy(&config_path, &backup) {
            style.error(
                &format!("cannot keep the present {} as {}: {e}", config_path.display(), backup.display()),
                Some("nothing was changed"),
            );
            return exit::CONFIG;
        }
    }
    let mut write = |path: &Path, contents: &str| -> Result<(), String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
        }
        std::fs::write(path, contents).map_err(|e| format!("cannot write {}: {e}", path.display()))?;
        if path != config_path || !replaces {
            created.push(path.display().to_string());
        }
        Ok(())
    };
    if let Err(e) = write(&config_path, &text) {
        style.error(&e, None);
        return exit::CONFIG;
    }
    if !workflow_path.exists() || args.force {
        if let Err(e) = write(&workflow_path, EXAMPLE_WORKFLOW) {
            style.error(&e, None);
            return exit::CONFIG;
        }
    }
    // What the configuration gives is known by reading its sources, not by having listed them.
    let counts = generated(&text, &config_path);

    style.line("");
    for path in &created {
        style.line(&format!("  {} {}", style.green("+"), path));
    }
    if replaces {
        style.line(&format!(
            "  {} {}  {}",
            style.green("~"),
            config_path.display(),
            style.dim(&format!(
                "written again from the template; the file it replaces is kept as {}",
                backup.display()
            ))
        ));
    }
    style.line("");
    let known = counts.as_deref().unwrap_or(&[]);
    match (&discovered, &openapi) {
        (Some(what), _) => {
            style.line(&format!("  Found the {what}."));
            for note in &completeness {
                style.line(&format!("  {}", style.dim(note)));
            }
        }
        (None, Some(path)) => match from_source(known, path) {
            Some(0) => style.line(&format!("  Found {}, but no scenarios are generated from it.", style.bold(path))),
            Some(n) => style.line(&format!("  Found {} — {} from it.", style.bold(path), generated_from(n))),
            None => style.line(&format!("  Found {}.", style.bold(path))),
        },
        (None, None) => {
            if let Some(note) = &discovery_note {
                style.line(&format!("  {}", style.dim(note)));
            }
        }
    }
    for (_, path) in found.scenario_sources() {
        match from_source(known, &path) {
            Some(n) => style.line(&format!("  Found {} — {}.", style.bold(&path), scenarios(n))),
            None => style.line(&format!("  Found {}.", style.bold(&path))),
        }
    }
    match &counts {
        Err(error) => {
            // The configuration is written and lists what was found; it cannot be used yet.
            style.config_error(error);
            style.line("");
            style.line(&format!(
                "  The configuration was written, and its sources do not load yet. Fix the error, then run {}.",
                style.bold("parity validate")
            ));
            style.line("");
            exit::CONFIG
        }
        Ok(counts) => {
            let nothing_yet = counts.iter().all(|(_, count)| *count == 0);
            if nothing_yet {
                suggest_imports(
                    style,
                    if openapi.is_none() && counts.is_empty() {
                        "No API description."
                    } else {
                        "Nothing gives a scenario yet."
                    },
                );
            }
            next_steps(
                style,
                &args,
                match (nothing_yet, unanswered) {
                    (false, _) => First::Nothing,
                    (true, false) => First::Import,
                    (true, true) => First::ImportOrAskAgain,
                },
            );
            exit::PASS
        }
    }
}

/// `parity init` with a credential, where a configuration already exists: finds out what the
/// baseline describes to a signed-in caller and saves the description when it is fuller than
/// the one on disk. The configuration is not written again: the description is listed if no
/// description is, and each environment that has no `auth` is given the credential.
async fn read_again(args: &InitArgs, style: &Style, credential: &Credential, config_path: &Path) -> i32 {
    let asked = ask(args, Some(credential)).await;
    let shown = config_path.display();
    style.line("");
    let Some(found) = asked.found else {
        if let Some(note) = &asked.nothing {
            style.line(&format!("  {}", style.dim(note)));
        }
        style.line(&format!("  {shown} is as it was."));
        style.line("");
        return exit::PASS;
    };
    let file = format!("openapi.{}", found.extension);
    let path = args.dir.join(&file);
    let on_disk = std::fs::read_to_string(&path).ok();
    let had = on_disk
        .as_deref()
        .and_then(parity_engine::sources::discover::recognise)
        .map(|(_, operations)| operations);
    let same = on_disk.as_deref() == Some(found.text.as_str());
    // A description on disk that lists as much or more is not replaced by a shorter answer.
    let kept = !same && had.is_some_and(|had| had >= found.operations);
    // Whether the configuration file itself was touched.
    let mut edited = false;
    if !same && !kept {
        if let Err(e) = std::fs::write(&path, &found.text) {
            style.error(&format!("cannot write {}: {e}", path.display()), None);
            return exit::CONFIG;
        }
        style.line(&format!(
            "  {} {}{}",
            style.green(if on_disk.is_some() { "~" } else { "+" }),
            path.display(),
            match had {
                Some(had) => format!("  {}", style.dim(&format!("{}; it listed {had}", operations(found.operations)))),
                None => String::new(),
            }
        ));
    }
    style.line(&format!("  Found the {}.", describe(&found, &args.baseline)));
    for note in &asked.completeness {
        style.line(&format!("  {}", style.dim(note)));
    }
    if same {
        style.line(&format!("  {}", style.dim(&format!("{file} already holds this description."))));
    } else if kept {
        style.line(&format!(
            "  {}",
            style.dim(&format!(
                "{file} lists {} and was kept: the server's answer is not fuller.",
                operations(had.unwrap_or(0))
            ))
        ));
    }

    // The configuration: the description listed if none is, the credential where there is none.
    let listed = format!("./{file}");
    let other = project::load(config_path).ok().and_then(|project| {
        project
            .config
            .sources
            .iter()
            .filter_map(|source| source.openapi.clone())
            .find(|named| !project::same_path(named, &listed))
    });
    let mut complete = true;
    match &other {
        Some(other) => {
            complete = false;
            style.line(&format!(
                "  {shown} reads another description ({other}) and was not given this one. To use it, list `openapi: {listed}` in its place."
            ));
        }
        None => match project::add_source(config_path, "openapi", &listed, "parity init") {
            Edit::Added | Edit::Appended => {
                edited = true;
                style.line(&format!(
                    "  {} {shown}  {}",
                    style.green("~"),
                    style.dim(&format!("- openapi: {listed}"))
                ));
            }
            Edit::Present => {}
            Edit::NoConfig => complete = false,
            Edit::Unchanged(reason) => {
                complete = false;
                style.line(&format!("  {shown} was not changed: {reason}. Add under `sources:`"));
                style.line(&format!("  - openapi: {listed}"));
            }
        },
    }
    let mut by_hand = Vec::new();
    for environment in ["baseline", "candidate"] {
        match project::add_auth(config_path, environment, &credential.auth) {
            Edit::Added | Edit::Appended => {
                edited = true;
                style.line(&format!(
                    "  {} {shown}  {}",
                    style.green("~"),
                    style.dim(&format!("{environment}: auth: {}", credential.auth))
                ));
            }
            Edit::Present | Edit::NoConfig => {}
            Edit::Unchanged(reason) => by_hand.push((environment, reason)),
        }
    }
    if let Some((_, reason)) = by_hand.first() {
        complete = false;
        style.line(&format!(
            "  {shown} was not given the credential for the {} environment{}: {reason}. Add under {}:",
            by_hand.iter().map(|(name, _)| *name).collect::<Vec<_>>().join(" and "),
            if by_hand.len() == 1 { "" } else { "s" },
            if by_hand.len() == 1 { "it" } else { "each" }
        ));
        style.line(&format!("      auth:\n        {}", credential.auth));
    }
    style.line(&format!(
        "  {}",
        style.dim(&if edited {
            format!("Nothing else in {shown} was changed.")
        } else {
            format!("{shown} is as it was.")
        })
    ));
    if !complete {
        style.line("");
        return exit::PASS;
    }
    match std::fs::read_to_string(config_path)
        .map_err(|e| parity_engine::config::ConfigError::new(format!("cannot read {shown}: {e}")))
        .and_then(|text| generated(&text, config_path))
    {
        Ok(counts) => {
            if let Some(n) = from_source(&counts, &listed) {
                style.line(&format!("  {}", style.dim(&format!("{} from {file}.", generated_from(n)))));
            }
            let nothing_yet = counts.iter().all(|(_, count)| *count == 0);
            if nothing_yet {
                suggest_imports(style, "Nothing gives a scenario yet.");
            }
            next_steps(style, args, if nothing_yet { First::Import } else { First::Nothing });
            exit::PASS
        }
        Err(error) => {
            style.config_error(&error);
            style.line("");
            exit::CONFIG
        }
    }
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

    /// Every configuration `init` can write: with and without a description, with scenario
    /// files of each kind, with and without credentials.
    fn every_template() -> Vec<String> {
        let mut texts = Vec::new();
        for openapi in [
            None,
            Some("./openapi.yaml".to_string()),
            Some("./api docs/open api.json".to_string()),
        ] {
            for (workflows, requests) in [
                (vec![], vec![]),
                (vec!["tests/parity/checkout.yaml".to_string()], vec![]),
                (vec![], vec!["tests/parity/requests/calls.yaml".to_string()]),
                (
                    vec!["tests/parity/session.workflows.yaml".to_string()],
                    vec!["tests/parity/requests/session.yaml".to_string()],
                ),
            ] {
                for auth in [
                    "",
                    "    auth:\n      bearer: ${API_TOKEN:-x}\n",
                    "    auth:\n      header: { name: X-API-Key, value: \"${API_KEY:-x}\" }\n",
                ] {
                    let found = Found {
                        openapi: openapi.clone(),
                        workflows: workflows.clone(),
                        requests: requests.clone(),
                    };
                    texts.push(config_text_with("http://localhost:8080", "http://localhost:8081", &found, auth));
                }
            }
        }
        texts
    }

    // F04: whatever `init` writes, it ignores nothing. An ignore hides every difference at its
    // path, so only a person who has looked at that path may write one.
    #[test]
    fn no_generated_configuration_ignores_anything() {
        let texts = every_template();
        assert_eq!(texts.len(), 36);
        for text in &texts {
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
        }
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

    // F79: scenario files that are already there are sources, each read as what it is.
    #[test]
    fn scenario_files_already_there_are_listed_as_what_they_are() {
        let listed = |workflows: &[&str], requests: &[&str]| {
            let found = Found {
                openapi: None,
                workflows: workflows.iter().map(|w| w.to_string()).collect(),
                requests: requests.iter().map(|r| r.to_string()).collect(),
            };
            let config = parsed(&config_text_with("http://a.test", "http://b.test", &found, ""));
            config
                .sources
                .iter()
                .map(|source| match (&source.workflows, &source.requests) {
                    (Some(path), _) => format!("workflows {path}"),
                    (_, Some(parity_engine::config::RequestsSource::File(path))) => format!("requests {path}"),
                    _ => "other".to_string(),
                })
                .collect::<Vec<_>>()
        };
        assert!(listed(&[], &[]).is_empty());
        // Workflows alone: the directory, as before.
        assert_eq!(
            listed(&["tests/parity/a.yaml", "tests/parity/b.yaml"], &[]),
            ["workflows ./tests/parity/"]
        );
        // An import made before `init`.
        assert_eq!(
            listed(&[], &["tests/parity/requests/calls.yaml"]),
            ["requests ./tests/parity/requests/calls.yaml"]
        );
        // Both: a workflows directory would read the requests file as a workflow, so each
        // workflow file is named.
        assert_eq!(
            listed(&["tests/parity/session.workflows.yaml"], &["tests/parity/requests/session.yaml"]),
            [
                "workflows ./tests/parity/session.workflows.yaml",
                "requests ./tests/parity/requests/session.yaml"
            ]
        );
    }
}
