//! `parity init` — writes a commented configuration and one example workflow.
//! Never prompts, so it behaves the same in a terminal and in a script.

use crate::project::{self, Edit};
use crate::ui::Style;
use clap::Args;
use parity_engine::report::exit;
use parity_engine::sources::{self, discover::Discovered};
use std::path::{Path, PathBuf};

/// The addresses a new configuration is given when none is named.
const USUAL_BASELINE: &str = "http://localhost:8080";
const USUAL_CANDIDATE: &str = "http://localhost:8081";

#[derive(Args)]
pub struct InitArgs {
    /// Baseline environment URL [default: the one in parity.yaml when there is one already,
    /// otherwise http://localhost:8080]
    #[arg(long, value_name = "URL")]
    baseline: Option<String>,

    /// Candidate environment URL [default: the one in parity.yaml when there is one already,
    /// otherwise http://localhost:8081]
    #[arg(long, value_name = "URL")]
    candidate: Option<String>,

    /// OpenAPI document to generate scenarios from: a file, or an http(s) address to download
    /// it from (auto-detected when omitted)
    #[arg(long, value_name = "FILE|URL")]
    openapi: Option<String>,

    /// Directory to initialise
    #[arg(long, value_name = "DIR", default_value = ".")]
    dir: PathBuf,

    /// Write the configuration again from the template when there is one already, with the
    /// addresses it has. The file it replaces is kept beside it (parity.yaml.bak)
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
    let (baseline, candidate) = (project::scalar(baseline), project::scalar(candidate));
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
  ignore: []             # JSONPaths that are not compared: none. To name some, put a list like the one below in place of this line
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
        project::shown_address(baseline).trim_end_matches('/'),
        found.location,
        operations(found.operations)
    )
}

/// An environment's address, as `init` uses it.
struct Target {
    /// What the configuration says: an address, or the variable it is taken from.
    written: String,
    /// Where a request can be sent now. `None` when the address is taken from a variable
    /// that is not set.
    reached: Option<String>,
}

impl Target {
    /// The address that was given; failing that the one the present configuration has;
    /// failing that the usual local one.
    fn of(given: &Option<String>, present: Option<&project::Address>, usual: &str) -> Target {
        match (given, present) {
            (Some(url), _) => Target {
                written: url.trim().to_string(),
                reached: Some(url.trim().to_string()),
            },
            (None, Some(address)) if !address.written.is_empty() => Target {
                written: address.written.clone(),
                reached: address.resolved.clone(),
            },
            _ => Target {
                written: usual.to_string(),
                reached: Some(usual.to_string()),
            },
        }
    }

    /// The address as it may be printed: never with the credentials it carries.
    fn shown(&self) -> String {
        project::shown_address(self.reached.as_deref().unwrap_or(&self.written))
    }
}

/// `parity init`, with the directory when it is not this one: the start of every command
/// `init` names for running it again.
fn again(args: &InitArgs) -> String {
    format!("parity init{}", project::dir_flag(&args.dir))
}

/// The same, with the credential that was named this time. Only the name of the variable is
/// in it, as it was typed.
fn again_with_credential(args: &InitArgs) -> String {
    let mut command = again(args);
    if let Some(name) = &args.bearer_env {
        command.push_str(&format!(" --bearer-env {name}"));
    }
    if let Some(pair) = &args.header_env {
        command.push_str(&format!(" --header-env {pair}"));
    }
    command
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
    /// The description that was read without credentials says the API uses authentication.
    uses_authentication: bool,
}

/// Asks the baseline for its description, without credentials and, when one is given, with it.
/// `again` is the command that asks once more: it reads the address from the configuration,
/// so what is said here names no address to pass.
async fn ask(baseline: &str, credential: Option<&Credential>, again: &str) -> Asked {
    use parity_engine::sources::discover::survey;
    let timeout = std::time::Duration::from_secs(3);
    // Whatever is said names the address without the credentials it may carry.
    let shown = project::shown_address(baseline);
    let anonymous = survey(baseline, &[], timeout).await;
    let signed_in = match credential {
        Some(credential) => Some(survey(baseline, std::slice::from_ref(&credential.header), timeout).await),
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
    let uses_authentication = credential.is_none() && chosen.as_ref().is_some_and(|found| found.secured);
    match &chosen {
        Some(_) => {
            match (&signed_in_found, &anonymous_found) {
                (Some(with), Some(without)) if with.operations != without.operations => completeness.push(format!(
                    "Without credentials the server lists {}; with them, {}.",
                    operations(without.operations),
                    operations(with.operations)
                )),
                (Some(with), None) => completeness.push(format!(
                    "The server gives its description only to a caller with credentials ({}).",
                    operations(with.operations)
                )),
                // The command named here reads the description again, from the baseline the
                // configuration names, and leaves the configuration as it is.
                (None, Some(without)) if credential.is_none() && without.secured => completeness.push(format!(
                    "This API uses authentication, and its description was read without credentials. It lists {}; a signed-in caller may be shown more. To find out: {again} --bearer-env NAME (or --header-env HEADER=NAME).",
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
                    "{shown} asked for credentials at {}{}. If it describes itself to signed-in callers: {again} --bearer-env NAME (or --header-env HEADER=NAME)",
                    survey.gated[0],
                    if survey.gated.len() > 1 {
                        format!(" and {} other addresses", survey.gated.len() - 1)
                    } else {
                        String::new()
                    }
                ),
                Ok(survey) if !survey.gated.is_empty() => format!(
                    "{shown} rejected the credentials at {} and publishes no API description at the usual addresses",
                    survey.gated[0]
                ),
                Ok(_) => format!("{shown} publishes no API description at the usual addresses"),
                Err(e) => {
                    unanswered = true;
                    // The engine names the address as given, or as it shows one; here it is
                    // named as everywhere else in what `init` says.
                    e.message
                        .replace(baseline, &shown)
                        .replace(&parity_engine::redact::display_address(baseline), &shown)
                }
            });
        }
    }
    Asked {
        found: chosen,
        completeness,
        nothing,
        unanswered,
        uses_authentication,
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
    style.say(&format!("  {heading} Start from requests that already work:"));
    style.say(&format!(
        "    {}   a recording from the browser's network panel",
        style.bold("parity import session.har")
    ));
    style.say(&format!(
        "    {}    one curl command per request",
        style.bold("parity import calls.sh")
    ));
    style.say(&format!("    {}", style.bold("parity import collection.postman.json")));
}

/// What is left to do before the first comparison, when nothing gives a scenario yet.
#[derive(Clone, PartialEq)]
enum First {
    /// Something does: nothing comes before starting the two versions.
    Nothing,
    /// Requests have to be imported.
    Import,
    /// The same, and the baseline was not there to be asked for its description. The command
    /// that asks it again adds to the configuration and rewrites nothing in it.
    ImportOrAskAgain(String),
}

/// What the steps that are left depend on.
struct Next<'a> {
    /// The addresses, as they may be printed.
    baseline: &'a str,
    candidate: &'a str,
    first: First,
    /// The baseline answered while this command ran: it is not to be started.
    answered: bool,
    /// The API says it uses authentication and the configuration names no credential: the
    /// command that names one, and the file it is written to.
    credential: Option<(String, String)>,
}

/// Whether a configuration names a credential for either environment. One that cannot be
/// read is not said to lack one.
fn names_a_credential(config_path: &Path) -> bool {
    let Some(tree) = std::fs::read_to_string(config_path)
        .ok()
        .and_then(|text| serde_yaml_ng::from_str::<serde_yaml_ng::Value>(&text).ok())
    else {
        return true;
    };
    ["baseline", "candidate"].iter().any(|name| {
        tree.get("environments")
            .and_then(|all| all.get(name))
            .and_then(|environment| environment.get("auth"))
            .is_some_and(|auth| !auth.is_null())
    })
}

/// The steps that are left, numbered. The addresses are named as they may be printed, and
/// the comparison as it has to be typed for this project.
fn next_steps(style: &Style, dir: &Path, next: Next<'_>) {
    let Next {
        baseline,
        candidate,
        first,
        answered,
        credential,
    } = next;
    let mut steps = Vec::new();
    match first {
        First::Nothing => {}
        First::Import => steps.push("Import requests with one of the commands above.".to_string()),
        First::ImportOrAskAgain(command) => steps.push(format!(
            "Import requests with one of the commands above. Or start the baseline and run {} again: it asks the baseline for its API description and lists it in parity.yaml.",
            style.bold(&command)
        )),
    }
    // Without a credential the comparison ends on the first request the API refuses.
    if let Some((command, file)) = credential {
        steps.push(format!(
            "{}    name the variable that holds a credential (or --header-env HEADER=NAME): this API uses authentication, and {file} names none",
            style.bold(&format!("{command} --bearer-env NAME"))
        ));
    }
    // A baseline that has just answered is running. So is a candidate at the same address.
    match (answered, baseline.is_empty() || candidate.is_empty()) {
        (true, false) if baseline == candidate => {}
        (true, true) => steps.push("Start the candidate too, if it is not running.".to_string()),
        (true, false) => steps.push(format!("Start the candidate too, if it is not running ({candidate}).")),
        (false, true) => steps.push("Start both versions of your API.".to_string()),
        (false, false) => steps.push(format!("Start both versions of your API ({baseline} and {candidate}).")),
    }
    steps.push(format!(
        "{}    compare their behaviour",
        style.bold(&project::command(dir, "compare"))
    ));
    style.say("");
    style.say("  Next:");
    for (index, step) in steps.iter().enumerate() {
        style.say(&format!("    {}. {step}", index + 1));
    }
    style.say("");
}

/// Keeps a copy of a file that is about to be replaced, beside it, under a name no other copy
/// has: `parity.yaml.bak`, then `parity.yaml.bak.1`, `parity.yaml.bak.2`. No copy is ever
/// written over; a copy that already holds exactly this content is the copy.
fn keep(path: &Path) -> std::io::Result<PathBuf> {
    use std::io::Write;
    let contents = std::fs::read(path)?;
    let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let mut last = None;
    for number in 0..10_000 {
        let copy = path.with_file_name(if number == 0 {
            format!("{name}.bak")
        } else {
            format!("{name}.bak.{number}")
        });
        match std::fs::read(&copy) {
            Ok(kept) if kept == contents => return Ok(copy),
            // Taken by another copy, or by something that cannot be read: not touched.
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                // Created only if the name is still free.
                match std::fs::OpenOptions::new().write(true).create_new(true).open(&copy) {
                    Ok(mut file) => {
                        file.write_all(&contents)?;
                        return Ok(copy);
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                    Err(e) => return Err(e),
                }
            }
            Err(e) => last = Some(e),
        }
    }
    Err(last.unwrap_or_else(|| std::io::Error::other("every name for a copy is taken")))
}

/// From here on, nothing this command prints holds a credential of these addresses, however
/// an address is malformed and whatever writes the message. This command only has to say
/// which address it means, so it prints no value an address carries after its path either:
/// a key travels in a query under any name (`?code=…`).
///
/// What `init` itself says about an address it says through [`project::shown_address`], which
/// leaves the credentials out. This is for every other line: a message the engine wrote, an
/// error from the system.
fn guard_addresses<'a>(addresses: impl IntoIterator<Item = &'a str>) {
    let carried: Vec<String> = addresses
        .into_iter()
        .flat_map(|address| {
            let mut carried = parity_engine::redact::address_secrets(address);
            carried.extend(parity_engine::redact::address_values(address));
            carried
        })
        .collect();
    if let Ok(redactor) = parity_engine::redact::Redactor::new(&Default::default(), &carried) {
        crate::ui::guard(redactor);
    }
}

/// The file was written with the addresses as they were given. What is printed never shows
/// a password in one; the file does hold it, and the person should know before committing it.
/// Said of an address given to this command: one the present configuration already had is
/// written as that file wrote it, with whatever variable it takes a password from.
///
/// An address carries one when it is shown without something it holds: by the engine, which
/// reads it as a URL, or by this command, which takes whatever stands before an `@` for
/// credentials whether or not a URL parser would (`http://user:8080/pass@host`).
///
/// `written` is each address this command put into the file. A key in the query is one the
/// engine withholds by the name of its parameter (`?api_key=…`).
fn warn_of_a_written_password<'a>(style: &Style, written: impl IntoIterator<Item = &'a str>) {
    let (mut password, mut key) = (false, false);
    for raw in written.into_iter().map(str::trim) {
        let before_the_query = raw.split(['?', '#']).next().unwrap_or(raw);
        let in_front = before_the_query.contains('@');
        password |= in_front;
        // Shown otherwise than written, and not for what stands before its host.
        let without = match before_the_query.rsplit_once('@') {
            Some((front, host)) => {
                let scheme = front.split_once("://").map_or("", |(scheme, _)| scheme);
                format!("{scheme}://{host}{}", &raw[before_the_query.len()..])
            }
            None => raw.to_string(),
        };
        key |= parity_engine::redact::display_address(&without) != without;
    }
    let said = match (password, key) {
        (true, true) => "password and the key in its query included. Before committing the file, put `${NAME}` in the place of each and export NAME where Parity runs",
        (true, false) => "password included. Before committing the file, put `${NAME}` in the password's place and export NAME where Parity runs",
        (false, true) => "with the key in its query. Before committing the file, put `${NAME}` in the key's place and export NAME where Parity runs",
        (false, false) => return,
    };
    style.warn(&format!("parity.yaml holds the environment URL as you gave it, {said}"));
}

/// The addresses that were given to this command.
fn given_addresses(args: &InitArgs) -> impl Iterator<Item = &str> {
    [&args.baseline, &args.candidate].into_iter().flatten().map(String::as_str)
}

pub async fn run(args: InitArgs, style: &Style) -> i32 {
    // Before anything is printed: the addresses that were given.
    guard_addresses([&args.baseline, &args.candidate].into_iter().flatten().map(String::as_str));
    let config_path = args.dir.join("parity.yaml");
    let workflow_path = args.dir.join("tests/parity/example.yaml.txt");
    for (name, url) in [("baseline", &args.baseline), ("candidate", &args.candidate)] {
        if let Err(error) = url.as_deref().map_or(Ok(()), |url| project::check_address(name, url)) {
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
    // A configuration that exists is added to, not written again, unless that is asked for.
    if replaces && !args.force {
        return add_to(&args, style, credential.as_ref(), &config_path).await;
    }
    // A description that is named has to be there: nothing can be generated from a name.
    // (One that is named by its address is downloaded further down, before anything is written.)
    if let Some(named) = args.openapi.as_ref().filter(|named| !project::is_address(named)) {
        let path = args.dir.join(named);
        if !path.is_file() {
            style.error(
                &format!("--openapi {named}: there is no such file ({})", path.display()),
                Some("give the path of an OpenAPI or Swagger document, from the project directory; without --openapi, `init` looks for one and asks the baseline"),
            );
            return exit::CONFIG;
        }
    }
    // The addresses of the project are the ones its configuration has, unless others are
    // given: writing the file again does not move the project to the usual local addresses.
    let present = if replaces { project::addresses(&config_path) } else { None };
    // A file that cannot be read tells nothing about where the project is. The usual local
    // addresses are not assumed for it: they may be somebody else's.
    if replaces && present.is_none() && (args.baseline.is_none() || args.candidate.is_none()) {
        style.error(
            &format!(
                "{} cannot be read, so the addresses of the project are not known",
                config_path.display()
            ),
            Some("pass --baseline URL and --candidate URL to write it again with those; the present file is kept beside it"),
        );
        return exit::CONFIG;
    }
    let baseline = Target::of(&args.baseline, present.as_ref().map(|(baseline, _)| baseline), USUAL_BASELINE);
    let candidate = Target::of(&args.candidate, present.as_ref().map(|(_, candidate)| candidate), USUAL_CANDIDATE);
    // And the addresses the present configuration has, which are the ones used when none is given.
    guard_addresses(
        [&baseline, &candidate]
            .into_iter()
            .flat_map(|target| [Some(target.written.as_str()), target.reached.as_deref()])
            .flatten(),
    );
    for (name, target) in [("baseline", &baseline), ("candidate", &candidate)] {
        if let Err(error) = target.reached.as_deref().map_or(Ok(()), |url| project::check_address(name, url)) {
            style.config_error(&error.in_file(&config_path));
            style.line(&format!(
                "  {} is as it was. Pass --{name} URL to give it another address.",
                config_path.display()
            ));
            return exit::CONFIG;
        }
    }
    // A description named by its address is downloaded now: if it cannot be, nothing is
    // written. The credential that was named goes with the request when the address is at
    // the baseline's own, as it does when the baseline is asked where its description is.
    let mut downloaded: Option<(Discovered, String)> = None;
    if let Some(address) = args.openapi.as_deref().map(str::trim).filter(|named| project::is_address(named)) {
        guard_addresses([address]);
        let at_baseline = baseline.reached.as_deref().is_some_and(|base| project::same_origin(base, address));
        let headers: Vec<(String, String)> = credential
            .iter()
            .filter(|_| at_baseline)
            .map(|credential| credential.header.clone())
            .collect();
        match sources::discover::fetch(address, &headers, std::time::Duration::from_secs(15)).await {
            Ok(found) => downloaded = Some((found, address.to_string())),
            Err(error) => {
                let refused = error.message.contains("asked for credentials");
                style.error(
                    &format!("--openapi {}: {error}", project::shown_address(address)),
                    Some(match (refused, credential.is_some(), at_baseline) {
                        (true, false, _) => "name the variable that holds a credential for it: --bearer-env NAME (or --header-env HEADER=NAME); it is sent when the address is at the baseline's",
                        (true, true, false) => "the credential was not sent: the address is not at the baseline's (--baseline). Download the document yourself and pass the file",
                        (true, true, true) => "the credential was sent, and the server refused it",
                        _ => "give the address of an OpenAPI 3 or Swagger 2 document, or the path of a file; nothing was written",
                    }),
                );
                return exit::CONFIG;
            }
        }
    }
    let was_listed = if replaces {
        project::listed_sources(&config_path).unwrap_or_default()
    } else {
        Vec::new()
    };
    // The file that is replaced is kept, before anything is written: it may hold sources and
    // edits made since it was written.
    let mut backup = None;
    if replaces {
        match keep(&config_path) {
            Ok(copy) => backup = Some(copy),
            Err(e) => {
                style.error(
                    &format!("cannot keep a copy of the present {}: {e}", config_path.display()),
                    Some("nothing was changed"),
                );
                return exit::CONFIG;
            }
        }
    }

    let mut openapi = match &downloaded {
        Some(_) => None,
        None => args.openapi.clone().or_else(|| detect_openapi(&args.dir)),
    };
    let mut created = Vec::new();
    let mut replaced = Vec::new();
    let mut discovered: Option<String> = None;
    let mut discovery_note: Option<String> = None;
    let mut unanswered = false;
    // The baseline gave its description while this command ran, and what that says of credentials.
    let (mut answered, mut uses_authentication) = (false, false);
    // Said whenever a description was read from the server: what it may be leaving out.
    let mut completeness: Vec<String> = Vec::new();
    let auth_lines = credential.as_ref().map(Credential::lines).unwrap_or_default();
    // What was downloaded from the address that was named is saved as the baseline's own
    // answer would be: beside the configuration, keeping a file it replaces.
    if let Some((found, address)) = &downloaded {
        let file = format!("openapi.{}", found.extension);
        let path = args.dir.join(&file);
        let _ = std::fs::create_dir_all(&args.dir);
        let on_disk = std::fs::read_to_string(&path).ok();
        let kept = match on_disk.as_deref() {
            Some(text) if text != found.text => keep(&path).map(Some),
            _ => Ok(None),
        };
        match kept.and_then(|kept| std::fs::write(&path, &found.text).map(|()| kept)) {
            Ok(kept) => {
                match kept {
                    Some(copy) => replaced.push((path.display().to_string(), copy.display().to_string())),
                    None if on_disk.is_none() => created.push(path.display().to_string()),
                    None => {}
                }
                // Named as it was given, without what it may carry: the server, then the place on it.
                let server = url::Url::parse(address)
                    .map(|parsed| parsed[..url::Position::BeforePath].to_string())
                    .unwrap_or_else(|_| address.clone());
                discovered = Some(describe(found, &server));
                openapi = Some(format!("./{file}"));
                completeness.push(
                    "A description lists what its author published. Parity compares those operations and cannot tell whether they are the whole API."
                        .to_string(),
                );
            }
            Err(e) => {
                style.error(&format!("cannot save the description to {}: {e}", path.display()), None);
                return exit::CONFIG;
            }
        }
    }
    // No description on disk: most frameworks serve one. Ask the baseline, if it is running.
    // Asked again with credentials and --force, the server is asked again: the description on
    // disk may be the shorter one it gives to anonymous callers.
    let ask_again = args.force && credential.is_some() && args.openapi.is_none();
    if (openapi.is_none() || ask_again) && !args.no_discover && downloaded.is_none() {
        match &baseline.reached {
            None => {
                discovery_note = Some(format!(
                    "The baseline address is {}, which is not set: the baseline was not asked for its API description.",
                    baseline.shown()
                ))
            }
            Some(address) => {
                let asked = ask(address, credential.as_ref(), &again(&args)).await;
                match asked.found {
                    Some(found) => {
                        let file = format!("openapi.{}", found.extension);
                        let path = args.dir.join(&file);
                        let _ = std::fs::create_dir_all(&args.dir);
                        // A description that is there and says something else is kept beside the new one.
                        let on_disk = std::fs::read_to_string(&path).ok();
                        let kept = match on_disk.as_deref() {
                            Some(text) if text != found.text => keep(&path).map(Some),
                            _ => Ok(None),
                        };
                        match kept.and_then(|kept| std::fs::write(&path, &found.text).map(|()| kept)) {
                            Ok(kept) => {
                                match kept {
                                    Some(copy) => replaced.push((path.display().to_string(), copy.display().to_string())),
                                    None if on_disk.is_none() => created.push(path.display().to_string()),
                                    None => {}
                                }
                                discovered = Some(describe(&found, address));
                                openapi = Some(format!("./{file}"));
                                completeness = asked.completeness;
                                answered = true;
                                uses_authentication = asked.uses_authentication;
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
        }
    }
    // Scenario files that are already here, from an earlier `parity import` or written by hand.
    let (workflows, requests) = project::scenario_files(&args.dir);
    let found = Found {
        openapi: openapi.clone(),
        workflows,
        requests,
    };
    let text = config_text_with(&baseline.written, &candidate.written, &found, &auth_lines);
    // Whatever is written over, other than the configuration whose copy was just made, is
    // kept beside the new file when it said something else.
    let mut write = |path: &Path, contents: &str, copied: bool| -> Result<(), String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
        }
        let on_disk = std::fs::read_to_string(path).ok();
        if on_disk.as_deref() == Some(contents) {
            return Ok(());
        }
        if path.exists() && !copied {
            let copy = keep(path).map_err(|e| format!("cannot keep a copy of the present {}: {e}", path.display()))?;
            replaced.push((path.display().to_string(), copy.display().to_string()));
        }
        let there = path.exists();
        std::fs::write(path, contents).map_err(|e| format!("cannot write {}: {e}", path.display()))?;
        if !there {
            created.push(path.display().to_string());
        }
        Ok(())
    };
    if let Err(e) = write(&config_path, &text, backup.is_some()) {
        style.error(&e, None);
        return exit::CONFIG;
    }
    if !workflow_path.exists() || args.force {
        if let Err(e) = write(&workflow_path, EXAMPLE_WORKFLOW, false) {
            style.error(&e, None);
            return exit::CONFIG;
        }
    }
    // What the configuration gives is known by reading its sources, not by having listed them.
    let counts = generated(&text, &config_path);

    style.say("");
    for path in &created {
        style.say(&format!("  {} {}", style.green("+"), path));
    }
    for (path, copy) in &replaced {
        style.say(&format!(
            "  {} {}  {}",
            style.green("~"),
            path,
            style.dim(&format!("the file it replaces is kept as {copy}"))
        ));
    }
    if let Some(backup) = &backup {
        style.say(&format!(
            "  {} {}  {}",
            style.green("~"),
            config_path.display(),
            style.dim(&format!(
                "written again from the template; the file it replaces is kept as {}",
                backup.display()
            ))
        ));
        // What the new file leaves out is said: a source that was listed and is not any more.
        let now_listed = project::listed_sources(&config_path).unwrap_or_default();
        let left_out: Vec<&(String, String)> = was_listed
            .iter()
            .filter(|(key, path)| {
                // Requests written out in the file itself are never in the template.
                path.is_empty()
                    || !now_listed
                        .iter()
                        .any(|(now_key, now)| project::reads_source(now_key, now, key, path))
            })
            .collect();
        if !left_out.is_empty() {
            style.say(&format!(
                "  The file it replaces listed sources this one does not. {} lists one again:",
                style.bold("`parity import FILE`")
            ));
            for (key, path) in left_out {
                style.say(&if path.is_empty() {
                    format!("    - {key}: written out in the file itself")
                } else {
                    format!("    - {key}: {path}")
                });
            }
        }
    }
    style.say("");
    let known = counts.as_deref().unwrap_or(&[]);
    match (&discovered, &openapi) {
        (Some(what), _) => {
            style.say(&format!("  Found the {what}."));
            for note in &completeness {
                style.say(&format!("  {}", style.dim(note)));
            }
        }
        (None, Some(path)) => match from_source(known, path) {
            Some(0) => style.say(&format!("  Found {}, but no scenarios are generated from it.", style.bold(path))),
            Some(n) => style.say(&format!("  Found {} — {} from it.", style.bold(path), generated_from(n))),
            None => style.say(&format!("  Found {}.", style.bold(path))),
        },
        (None, None) => {
            if let Some(note) = &discovery_note {
                style.say(&format!("  {}", style.dim(note)));
            }
        }
    }
    for (_, path) in found.scenario_sources() {
        match from_source(known, &path) {
            Some(n) => style.say(&format!("  Found {} — {}.", style.bold(&path), scenarios(n))),
            None => style.say(&format!("  Found {}.", style.bold(&path))),
        }
    }
    match &counts {
        Err(error) => {
            // The configuration is written and lists what was found; it cannot be used yet.
            style.config_error(error);
            style.say("");
            style.line(&format!(
                "  The configuration was written, and its sources do not load yet. Fix the error, then run {}.",
                style.bold(&project::command(&args.dir, "validate"))
            ));
            style.say("");
            warn_of_a_written_password(style, given_addresses(&args));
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
                &args.dir,
                Next {
                    baseline: &baseline.shown(),
                    candidate: &candidate.shown(),
                    first: match (nothing_yet, unanswered) {
                        (false, _) => First::Nothing,
                        (true, false) => First::Import,
                        (true, true) => First::ImportOrAskAgain(again_with_credential(&args)),
                    },
                    answered,
                    credential: (uses_authentication && credential.is_none()).then(|| (again(&args), config_path.display().to_string())),
                },
            );
            warn_of_a_written_password(style, given_addresses(&args));
            exit::PASS
        }
    }
}

/// The addresses given to `init` over a configuration that exists, where they are not the
/// ones it has already.
#[derive(Default)]
struct Given {
    /// To write: the environment, the address given, and the address the file started with.
    write: Vec<(&'static str, String, &'static str)>,
    /// Not to write: the flag, the environment, and the address somebody put there.
    keep: Vec<(&'static str, &'static str, project::Address)>,
}

impl Given {
    fn is_empty(&self) -> bool {
        self.write.is_empty() && self.keep.is_empty()
    }

    /// Writes what is to be written and says what became of each address. Returns whether
    /// the configuration file was changed. What was asked for and not done is said also when
    /// only errors were asked for: the next comparison would run against the address the
    /// file still has. Each address that was written is added to `written`.
    fn settle(&self, style: &Style, args: &InitArgs, config_path: &Path, written: &mut Vec<String>) -> bool {
        let shown = config_path.display();
        let mut edited = false;
        for (name, given, usual) in &self.write {
            let address = project::shown_address(given);
            match project::set_address(config_path, name, given) {
                Edit::Added => {
                    edited = true;
                    written.push(given.clone());
                    style.say(&format!(
                        "  {} {shown}  {}",
                        style.green("~"),
                        style.dim(&format!(
                            "{name}: url: {address}  (was {usual}, the address a new configuration starts with)"
                        ))
                    ));
                }
                Edit::Present | Edit::Appended => {}
                Edit::NoConfig => style.line(&format!("  {shown} is not there any more: the {name} address was not written.")),
                Edit::Unchanged(reason) => style.line(&format!(
                    "  {shown} was not given the {name} address: {reason}. Set `environments.{name}.url` to {address} by hand."
                )),
            }
        }
        if !self.keep.is_empty() {
            for (flag, name, present) in &self.keep {
                style.line(&format!(
                    "  {shown} keeps its {name} address ({}): it is not the address a new configuration starts with, so {flag} was not written over it.",
                    project::shown_address(present.resolved.as_deref().unwrap_or(&present.written))
                ));
            }
            // The two ways to change an address that was kept. The second is this command
            // again with --force; the addresses in it are named without what they may carry.
            let mut force = format!("{} --force", again_with_credential(args));
            for (flag, given) in [("--baseline", &args.baseline), ("--candidate", &args.candidate)] {
                if let Some(given) = given {
                    force.push_str(&format!(" {flag} {}", project::shown_address(given.trim())));
                }
            }
            let (it, keys) = match self.keep.as_slice() {
                [(_, name, _)] => ("it", format!("`environments.{name}.url`")),
                _ => ("them", "`environments.baseline.url` and `environments.candidate.url`".to_string()),
            };
            style.line(&format!(
                "  To change {it}: edit {keys} in {shown}, or run `{force}`, which writes {shown} again from the template with the addresses given and keeps the present file beside it."
            ));
        }
        edited
    }
}

/// `parity init` where a configuration already exists, without `--force`. The configuration
/// is not written again. The baseline it names is asked for its API description: without a
/// credential when the configuration lists no description yet, and with one whenever one is
/// named, to find out what a signed-in caller is shown. A description that is fuller than the
/// one on disk is saved, and listed if the configuration lists none; each environment that
/// has no `auth` is given the credential. An address that is given is written where the file
/// still has the address it was started with, and kept out of it where somebody set another.
async fn add_to(args: &InitArgs, style: &Style, credential: Option<&Credential>, config_path: &Path) -> i32 {
    let mut written = Vec::new();
    let code = add(args, style, credential, config_path, &mut written).await;
    // The file holds each address as it was given, and the line that said so showed it
    // without what it carries.
    warn_of_a_written_password(style, written.iter().map(String::as_str));
    code
}

async fn add(args: &InitArgs, style: &Style, credential: Option<&Credential>, config_path: &Path, written: &mut Vec<String>) -> i32 {
    let shown = config_path.display();
    let dir = project::dir_flag(&args.dir);
    let already = |hint: &str| {
        style.error(&format!("{shown} already exists"), Some(hint));
        exit::CONFIG
    };
    let rest = format!(
        "`{}` checks it; --force writes it again from the template and keeps the present file beside it",
        project::command(&args.dir, "validate")
    );
    // What only a new configuration takes is not passed over in silence.
    if let Some(named) = &args.openapi {
        // An address is named without what it may carry.
        let named = if project::is_address(named) {
            project::shown_address(named)
        } else {
            named.clone()
        };
        return already(&format!(
            "`init` leaves a configuration that exists as it is. To list a description in it: parity import {named}{dir}"
        ));
    }
    let (Some((baseline, candidate)), Some(listed)) = (project::addresses(config_path), project::listed_sources(config_path)) else {
        // It cannot be read: say what is wrong with it, in the words every command uses.
        match project::load(config_path) {
            Err(error) => style.config_error(&error),
            Ok(_) => style.error(&format!("{shown} cannot be read"), None),
        }
        style.line(&format!("  {shown} is as it was."));
        return exit::CONFIG;
    };
    // The addresses the configuration has are asked and named from here on, beside the ones given.
    guard_addresses(
        [&args.baseline, &args.candidate].into_iter().flatten().map(String::as_str).chain(
            [&baseline, &candidate]
                .into_iter()
                .flat_map(|address| [Some(address.written.as_str()), address.resolved.as_deref()])
                .flatten(),
        ),
    );
    // What becomes of the addresses that were given. A configuration that still has the
    // address it was started with is given the one named now: nobody chose `localhost:8080`.
    // An address somebody put there is theirs, and stays.
    let mut addresses = Given::default();
    for (flag, name, given, present, usual) in [
        ("--baseline", "baseline", &args.baseline, &baseline, USUAL_BASELINE),
        ("--candidate", "candidate", &args.candidate, &candidate, USUAL_CANDIDATE),
    ] {
        let Some(given) = given.as_deref().map(str::trim) else { continue };
        if given == present.written || Some(given) == present.resolved.as_deref() {
            continue;
        }
        if present.written == usual {
            addresses.write.push((name, given.to_string(), usual));
        } else {
            addresses.keep.push((flag, name, present.clone()));
        }
    }
    let of = |address: &project::Address| project::shown_address(address.resolved.as_deref().unwrap_or(&address.written));
    // The addresses as the steps that follow name them: the ones the file has when this is done.
    let after = |name: &str, present: &project::Address| match addresses.write.iter().find(|(written, _, _)| *written == name) {
        Some((_, given, _)) => project::shown_address(given),
        None => of(present),
    };
    let (baseline_shown, candidate_shown) = (after("baseline", &baseline), after("candidate", &candidate));
    // With nothing to ask the baseline for, the addresses are all there is to do.
    let nothing_to_ask = if args.no_discover {
        Some(format!("with --no-discover there is nothing for `init` to add to it. {rest}"))
    } else if credential.is_none() && listed.iter().any(|(key, _)| key == "openapi") {
        Some(format!(
            "it lists an API description, so there is nothing to ask the baseline for. {rest}"
        ))
    } else {
        None
    };
    if let Some(nothing) = nothing_to_ask {
        if addresses.is_empty() {
            return already(&nothing);
        }
        // Nothing can be written either: the command did nothing it was asked to, and says
        // so the way it does when there is nothing to do at all.
        if addresses.write.is_empty() {
            let code = already(&nothing);
            addresses.settle(style, args, config_path, written);
            return code;
        }
        style.say("");
        let edited = addresses.settle(style, args, config_path, written);
        if !edited {
            style.line(&format!("  {shown} is as it was."));
            return exit::CONFIG;
        }
        style.say(&format!("  {}", style.dim(&format!("Nothing else in {shown} was changed."))));
        next_steps(
            style,
            &args.dir,
            Next {
                baseline: &baseline_shown,
                candidate: &candidate_shown,
                first: First::Nothing,
                answered: false,
                credential: None,
            },
        );
        return exit::PASS;
    }
    // The baseline that is asked is the project's own: the one its configuration names.
    let asked_address = match (&args.baseline, &baseline.resolved) {
        (Some(given), _) => given.trim().to_string(),
        (None, Some(resolved)) => resolved.clone(),
        (None, None) => {
            style.error(
                &if baseline.written.is_empty() {
                    format!("{shown} names no baseline address to ask for an API description")
                } else {
                    format!(
                        "{shown} takes its baseline address from a variable that is not set ({})",
                        project::shown_address(&baseline.written)
                    )
                },
                Some("pass the address with --baseline URL, or set the variable"),
            );
            return exit::CONFIG;
        }
    };
    if let Err(error) = project::check_address("baseline", &asked_address) {
        style.config_error(&error.in_file(config_path));
        return exit::CONFIG;
    }

    let asked = ask(&asked_address, credential, &again(args)).await;
    style.say("");
    let Some(found) = asked.found else {
        // Asked for a description, and there is none to add: said in every mode.
        if let Some(note) = &asked.nothing {
            style.line(&format!("  {}", style.dim(note)));
        }
        if addresses.settle(style, args, config_path, written) {
            style.say(&format!("  {}", style.dim(&format!("Nothing else in {shown} was changed."))));
        } else {
            style.say(&format!("  {shown} is as it was."));
        }
        style.say("");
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
        // What is replaced is kept beside it.
        let copy = match on_disk {
            Some(_) => match keep(&path) {
                Ok(copy) => Some(copy),
                Err(e) => {
                    style.error(
                        &format!("cannot keep a copy of the present {}: {e}", path.display()),
                        Some("nothing was changed"),
                    );
                    return exit::CONFIG;
                }
            },
            None => None,
        };
        if let Err(e) = std::fs::write(&path, &found.text) {
            style.error(&format!("cannot write {}: {e}", path.display()), None);
            return exit::CONFIG;
        }
        let mut said = Vec::new();
        if let Some(had) = had {
            said.push(format!("{}; it listed {had}", operations(found.operations)));
        }
        if let Some(copy) = &copy {
            said.push(format!("the file it replaces is kept as {}", copy.display()));
        }
        style.say(&format!(
            "  {} {}{}",
            style.green(if copy.is_some() { "~" } else { "+" }),
            path.display(),
            if said.is_empty() {
                String::new()
            } else {
                format!("  {}", style.dim(&said.join("; ")))
            }
        ));
    }
    style.say(&format!("  Found the {}.", describe(&found, &asked_address)));
    for note in &asked.completeness {
        style.say(&format!("  {}", style.dim(note)));
    }
    if same {
        style.say(&format!("  {}", style.dim(&format!("{file} already holds this description."))));
    } else if kept {
        style.say(&format!(
            "  {}",
            style.dim(&format!(
                "{file} lists {} and was kept: the server's answer is not fuller.",
                operations(had.unwrap_or(0))
            ))
        ));
    }

    // The configuration: the description listed if none is, the credential where there is none.
    let named = format!("./{file}");
    let other = listed
        .iter()
        .find(|(key, listed)| key == "openapi" && !project::same_path(listed, &named))
        .map(|(_, listed)| listed.clone());
    let mut complete = true;
    match &other {
        Some(other) => {
            complete = false;
            style.line(&format!(
                "  {shown} reads another description ({other}) and was not given this one. To use it, list `openapi: {named}` in its place."
            ));
        }
        None => match project::add_source(config_path, "openapi", &named, "parity init") {
            Edit::Added | Edit::Appended => {
                edited = true;
                style.say(&format!(
                    "  {} {shown}  {}",
                    style.green("~"),
                    style.dim(&format!("- openapi: {named}"))
                ));
            }
            Edit::Present => {}
            Edit::NoConfig => complete = false,
            Edit::Unchanged(reason) => {
                complete = false;
                style.line(&format!("  {shown} was not changed: {reason}. Add under `sources:`"));
                style.line(&format!("  - openapi: {named}"));
            }
        },
    }
    if let Some(credential) = credential {
        let mut by_hand = Vec::new();
        for environment in ["baseline", "candidate"] {
            match project::add_auth(config_path, environment, &credential.auth) {
                Edit::Added | Edit::Appended => {
                    edited = true;
                    style.say(&format!(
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
    }
    edited |= addresses.settle(style, args, config_path, written);
    style.say(&format!(
        "  {}",
        style.dim(&if edited {
            format!("Nothing else in {shown} was changed.")
        } else {
            format!("{shown} is as it was.")
        })
    ));
    if !complete {
        style.say("");
        return exit::PASS;
    }
    match std::fs::read_to_string(config_path)
        .map_err(|e| parity_engine::config::ConfigError::new(format!("cannot read {shown}: {e}")))
        .and_then(|text| generated(&text, config_path))
    {
        Ok(counts) => {
            if let Some(n) = from_source(&counts, &named) {
                style.say(&format!("  {}", style.dim(&format!("{} from {file}.", generated_from(n)))));
            }
            let nothing_yet = counts.iter().all(|(_, count)| *count == 0);
            if nothing_yet {
                suggest_imports(style, "Nothing gives a scenario yet.");
            }
            next_steps(
                style,
                &args.dir,
                Next {
                    baseline: &baseline_shown,
                    candidate: &candidate_shown,
                    first: if nothing_yet { First::Import } else { First::Nothing },
                    // The baseline gave its description a moment ago.
                    answered: true,
                    credential: (asked.uses_authentication && credential.is_none() && !names_a_credential(config_path))
                        .then(|| (again(args), shown.to_string())),
                },
            );
            exit::PASS
        }
        Err(error) => {
            style.config_error(&error);
            style.say("");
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

    // F79 (d): a file that is replaced is kept under a name of its own. No copy is written
    // over, and a file that is already kept is not kept twice.
    #[test]
    fn a_replaced_file_is_kept_and_no_copy_is_ever_written_over() {
        let dir = std::env::temp_dir().join(format!("parity-init-keep-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("parity.yaml");
        let copies = || {
            let mut names: Vec<String> = std::fs::read_dir(&dir)
                .unwrap()
                .flatten()
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .filter(|name| name != "parity.yaml")
                .collect();
            names.sort();
            names
        };
        assert!(keep(&path).is_err(), "there is nothing to keep");
        std::fs::write(&path, "first").unwrap();
        assert_eq!(keep(&path).unwrap(), dir.join("parity.yaml.bak"));
        // The same content again: the copy that is there is the copy.
        assert_eq!(keep(&path).unwrap(), dir.join("parity.yaml.bak"));
        assert_eq!(copies(), ["parity.yaml.bak"]);
        std::fs::write(&path, "second").unwrap();
        assert_eq!(keep(&path).unwrap(), dir.join("parity.yaml.bak.1"));
        std::fs::write(&path, "third").unwrap();
        assert_eq!(keep(&path).unwrap(), dir.join("parity.yaml.bak.2"));
        // Content that was kept before is found again, whichever copy holds it.
        std::fs::write(&path, "second").unwrap();
        assert_eq!(keep(&path).unwrap(), dir.join("parity.yaml.bak.1"));
        assert_eq!(copies(), ["parity.yaml.bak", "parity.yaml.bak.1", "parity.yaml.bak.2"]);
        for (copy, held) in [
            ("parity.yaml.bak", "first"),
            ("parity.yaml.bak.1", "second"),
            ("parity.yaml.bak.2", "third"),
        ] {
            assert_eq!(std::fs::read_to_string(dir.join(copy)).unwrap(), held);
        }
        // A name that is taken by something else is passed over, not written to.
        std::fs::create_dir(dir.join("parity.yaml.bak.3")).unwrap();
        std::fs::write(&path, "fourth").unwrap();
        assert_eq!(keep(&path).unwrap(), dir.join("parity.yaml.bak.4"));
        assert!(dir.join("parity.yaml.bak.3").is_dir());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "fourth", "the file itself is not touched");
    }

    // F79 (d): the addresses of a project are the ones its configuration has. The usual local
    // ones are for a project that has none.
    #[test]
    fn the_addresses_given_come_first_then_those_of_the_configuration_then_the_usual_ones() {
        let present = project::Address {
            written: "${BASELINE_URL}".to_string(),
            resolved: Some("http://deploy:hunter2hunter2@127.0.0.1:3001".to_string()),
        };
        let given = Target::of(&Some(" http://127.0.0.1:9 ".to_string()), Some(&present), USUAL_BASELINE);
        assert_eq!(
            (given.written.as_str(), given.reached.as_deref()),
            ("http://127.0.0.1:9", Some("http://127.0.0.1:9"))
        );
        // What is written again is what was written, not what it resolves to: a variable stays a variable.
        let kept = Target::of(&None, Some(&present), USUAL_BASELINE);
        assert_eq!(kept.written, "${BASELINE_URL}");
        assert_eq!(kept.reached.as_deref(), Some("http://deploy:hunter2hunter2@127.0.0.1:3001"));
        assert_eq!(kept.shown(), "http://127.0.0.1:3001", "and it is named without its credentials");
        let unset = project::Address {
            written: "${BASELINE_URL}".to_string(),
            resolved: None,
        };
        let unreached = Target::of(&None, Some(&unset), USUAL_BASELINE);
        assert_eq!(
            (unreached.reached.as_deref(), unreached.shown().as_str()),
            (None, "${BASELINE_URL}")
        );
        for none in [None, Some(&project::Address::default())] {
            let usual = Target::of(&None, none, USUAL_BASELINE);
            assert_eq!(
                (usual.written.as_str(), usual.reached.as_deref()),
                (USUAL_BASELINE, Some(USUAL_BASELINE))
            );
        }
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
