//! `parity import` — turns requests that already work into scenario files.

use crate::project::{self, Edit};
use crate::ui::Style;
use clap::{Args, ValueEnum};
use parity_engine::config::ConfigError;
use parity_engine::report::exit;
use parity_engine::sources::{
    self,
    import::{self, Kind},
};
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, ValueEnum)]
pub enum Format {
    Har,
    Curl,
    Postman,
    Openapi,
}

#[derive(Args)]
pub struct ImportArgs {
    /// The file to import: a HAR recording, a file of curl commands, a Postman collection, or an
    /// OpenAPI / Swagger document. `-` reads standard input. An http(s) address of an OpenAPI or
    /// Swagger document is downloaded, with the baseline's credentials when it is at the
    /// baseline's address
    file: String,

    /// What the file is (recognised from its content when omitted)
    #[arg(long = "as", value_enum, value_name = "FORMAT")]
    format: Option<Format>,

    /// For a HAR recording: import only requests to this host (default: the host called most)
    #[arg(long, value_name = "HOST")]
    host: Option<String>,

    /// Project directory (where parity.yaml is)
    #[arg(long, value_name = "DIR", default_value = ".")]
    dir: PathBuf,

    /// Print the scenario files instead of writing them
    #[arg(long)]
    stdout: bool,

    /// Overwrite files written by an earlier import of the same name
    #[arg(long)]
    force: bool,
}

/// How long a server is given to send its description.
const DOWNLOAD_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// The description at `address`, downloaded for the project in `config_path`. The request
/// carries the baseline's credentials when the address is at the baseline's own, and none
/// otherwise; whatever is printed afterwards holds no secret the configuration names.
fn download(address: &str, config_path: &Path) -> Result<(String, project::Credentials), ConfigError> {
    let project = project::load(config_path).ok();
    // Nothing printed from here on holds a secret the configuration names, or one the
    // address carries (a password before the host, a key in the query).
    let mut carried = parity_engine::redact::address_secrets(address);
    carried.extend(parity_engine::redact::address_values(address));
    let redactor = match &project {
        Some(project) => {
            let mut config = project.config.clone();
            for secret in &carried {
                config.add_secret(secret.clone());
            }
            parity_engine::redact::Redactor::for_config(&config)
        }
        None => parity_engine::redact::Redactor::new(&Default::default(), &carried),
    };
    crate::ui::guard(redactor?);
    let asking = project::asking(address, project.as_ref().map(|project| &project.config.environments.baseline));
    let fetched = crate::runtime().block_on(sources::discover::fetch(&asking.address, &asking.headers, DOWNLOAD_TIMEOUT));
    fetched.map(|found| (found.text, asking.credentials)).map_err(|error| {
        if !error.message.contains("asked for credentials") {
            return error.hint("give the address of an OpenAPI 3 or Swagger 2 document, or download it yourself and import the file");
        }
        // Why the server was not given what it asked for, as far as the configuration says.
        let unset: Vec<project::Unset> = project
            .as_ref()
            .map(|project| {
                project
                    .unset
                    .iter()
                    .filter(|variable| variable.used_by.iter().any(|place| place.starts_with("environments.baseline.")))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        let hint = match asking.credentials {
            project::Credentials::Sent => "the credentials of the baseline environment were sent, and the server refused them".to_string(),
            project::Credentials::Elsewhere => {
                "the address is not the baseline's, so the baseline's credentials were not sent to it; download the document yourself and import the file".to_string()
            }
            project::Credentials::None if !unset.is_empty() => {
                format!("{}; export it and import again", project::unset_message(&unset))
            }
            project::Credentials::None => format!(
                "no credentials are configured for the baseline environment: set `auth` under `environments.baseline` in {}, or download the document yourself and import the file",
                config_path.display()
            ),
        };
        error.hint(hint)
    })
}

/// The name an import is kept under: of a file, its name without the extension; of an
/// address, the same of the last part of its path.
fn stem(file: &str) -> String {
    let from_address = project::is_address(file)
        .then(|| url::Url::parse(file.trim()).ok())
        .flatten()
        .map(|parsed| {
            parsed
                .path()
                .trim_end_matches('/')
                .rsplit('/')
                .next()
                .unwrap_or_default()
                .to_string()
        });
    let file = match &from_address {
        Some(last) if last.is_empty() => "openapi",
        Some(last) => last.as_str(),
        None => file,
    };
    let name = Path::new(file).file_stem().and_then(|s| s.to_str()).unwrap_or("import");
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    let cleaned = cleaned.trim_matches('-').to_string();
    if cleaned.is_empty() || file == "-" {
        "import".to_string()
    } else {
        cleaned
    }
}

fn fail(style: &Style, error: ConfigError) -> i32 {
    style.config_error(&error);
    exit::CONFIG
}

/// How `--stdout` ended: the scenario files were what was asked for.
fn printed(style: &Style, written: Result<(), String>) -> i32 {
    match written {
        Ok(()) => exit::PASS,
        Err(problem) => {
            style.error(&problem, None);
            exit::CONFIG
        }
    }
}

/// A file the import puts in the project, and the source that reads it.
struct Planned {
    /// Where it goes, from the project directory. `None`: the file is already in the project
    /// and is read where it is.
    write: Option<String>,
    contents: String,
    key: &'static str,
    /// The path as `sources` lists it.
    listed: String,
}

/// Where an imported requests file goes. A directory the configuration reads as workflows is
/// read with everything under it, so a requests file put there would be read as a workflow
/// and stop the configuration from loading: it goes beside `tests/parity/` instead.
fn requests_home(dir: &Path, roots: &[PathBuf], preferred: String, name: &str) -> Result<String, ConfigError> {
    let free = |relative: &String| !roots.iter().any(|root| project::within(&dir.join(relative), root));
    [preferred, format!("tests/requests/{name}.yaml")]
        .into_iter()
        .find(free)
        .ok_or_else(|| {
            ConfigError::new(
                "there is nowhere to put the imported requests: parity.yaml reads both `tests/parity/` and `tests/requests/` as workflows",
            )
            .hint(
                "a `workflows` source that names a directory reads every YAML file under it; name a narrower directory, then import again",
            )
        })
}

pub fn run(args: ImportArgs, style: &Style) -> i32 {
    let config_path = args.dir.join("parity.yaml");
    // An address is downloaded; how its credentials were handled is said with the result.
    let mut downloaded: Option<project::Credentials> = None;
    let text = if project::is_address(&args.file) {
        match download(&args.file, &config_path) {
            Ok((text, credentials)) => {
                downloaded = Some(credentials);
                text
            }
            Err(error) => return fail(style, error),
        }
    } else if args.file == "-" {
        let mut buffer = String::new();
        match std::io::Read::read_to_string(&mut std::io::stdin(), &mut buffer) {
            Ok(_) => buffer,
            Err(e) => return fail(style, ConfigError::new(format!("cannot read standard input: {e}"))),
        }
    } else {
        match std::fs::read_to_string(&args.file) {
            Ok(text) => text,
            Err(e) => return fail(style, ConfigError::new(format!("cannot read {}: {e}", args.file))),
        }
    };
    let kind = match args.format {
        Some(Format::Har) => Kind::Har,
        Some(Format::Curl) => Kind::Curl,
        Some(Format::Postman) => Kind::Postman,
        Some(Format::Openapi) => Kind::OpenApi3,
        None => match import::detect(&text) {
            Some(kind) => kind,
            None => {
                return fail(
                    style,
                    ConfigError::new(format!("{} is not a format Parity imports", args.file))
                        .hint("supported: HAR, curl commands, Postman collections, OpenAPI 3 and Swagger 2 documents; say which with --as"),
                )
            }
        },
    };
    let name = stem(&args.file);
    // What the configuration already reads as workflows decides where a requests file may go.
    // A configuration that does not load yet still says what it lists.
    let roots = project::load(&config_path)
        .map(|project| sources::workflow_roots(&project.config))
        .unwrap_or_else(|_| {
            project::listed_sources(&config_path)
                .unwrap_or_default()
                .into_iter()
                .filter(|(key, _)| key == "workflows")
                .map(|(_, listed)| args.dir.join(listed))
                .collect()
        });
    let in_project = args.file != "-"
        && downloaded.is_none()
        && Path::new(&args.file)
            .parent()
            .is_some_and(|p| p == args.dir || (p.as_os_str().is_empty() && args.dir == Path::new(".")));

    let mut planned: Vec<Planned> = Vec::new();
    let mut summary: Vec<String> = Vec::new();
    let mut notes: Vec<String> = Vec::new();
    if matches!(
        kind,
        Kind::OpenApi3 | Kind::Swagger2 | Kind::Postman | Kind::Requests | Kind::Workflows
    ) {
        // A description or a collection is a source as it is: copy it beside the configuration.
        // A collection stores credentials (auth helpers, keys in headers and addresses, saved
        // responses). The copy that goes into the project, or to standard output, has none.
        let (text, left_out) = match (kind, serde_json::from_str::<serde_json::Value>(&text)) {
            (Kind::Postman, Ok(collection)) => {
                let (copy, left_out) = parity_engine::sources::postman::without_credentials(&collection);
                (serde_json::to_string_pretty(&copy).unwrap_or(text), left_out)
            }
            _ => (text, Vec::new()),
        };
        if args.stdout {
            return printed(style, crate::ui::data(&crate::ui::guarded(&text), false));
        }
        let (key, target) = match kind {
            Kind::Postman => ("postman", format!("{name}.postman.json")),
            Kind::Requests => (
                "requests",
                match requests_home(&args.dir, &roots, format!("tests/parity/{name}.yaml"), &name) {
                    Ok(place) => place,
                    Err(error) => return fail(style, error),
                },
            ),
            Kind::Workflows => ("workflows", format!("tests/parity/{name}.yaml")),
            _ => (
                "openapi",
                if text.trim_start().starts_with('{') {
                    format!("{name}.json")
                } else {
                    format!("{name}.yaml")
                },
            ),
        };
        // Already in the project: refer to it where it is.
        let place = in_project
            .then(|| Path::new(&args.file).file_name().and_then(|f| f.to_str()).map(str::to_string))
            .flatten();
        summary.push(match (&place, downloaded) {
            (Some(place), _) => format!("{}: {place}, read where it is", kind.label()),
            (None, Some(credentials)) => format!(
                "{}, downloaded from {} {}",
                kind.label(),
                project::shown_address(&args.file),
                match credentials {
                    project::Credentials::Sent => "with the credentials of the baseline environment",
                    project::Credentials::Elsewhere => "without credentials (it is not at the baseline's address)",
                    project::Credentials::None => "without credentials (none are configured for the baseline environment)",
                }
            ),
            (None, None) => format!(
                "{}, copied from {}",
                kind.label(),
                if args.file == "-" { "standard input" } else { args.file.as_str() }
            ),
        });
        if !left_out.is_empty() {
            // A file that is read where it is is not written again: it still holds them.
            notes.push(if place.is_some() {
                format!(
                    "the collection stores credentials ({}). Parity does not send them, and they are still in {}: it is your file, in your project",
                    left_out.join(", "),
                    args.file
                )
            } else {
                format!(
                    "credentials stored in the collection were left out of the copy ({}); set `auth` for each environment instead",
                    left_out.join(", ")
                )
            });
        }
        planned.push(Planned {
            listed: format!("./{}", place.as_deref().unwrap_or(&target)),
            write: place.is_none().then_some(target),
            contents: text,
            key,
        });
    } else {
        let (requests, found) = match kind {
            Kind::Har => import::from_har(&text, args.host.as_deref()),
            _ => import::from_curl(&text),
        }
        .unwrap_or_else(|e| {
            style.config_error(&e);
            std::process::exit(exit::CONFIG)
        });
        let outcome = import::write(requests, &args.file, found);
        if args.stdout {
            let mut files = [&outcome.workflows_yaml, &outcome.requests_yaml].into_iter().flatten();
            return printed(style, files.try_for_each(|yaml| crate::ui::data(&crate::ui::guarded(yaml), true)));
        }
        summary.push(format!(
            "{} from {}: {} stand-alone, {} chained into {}",
            if outcome.requests + outcome.workflows == 1 {
                "1 scenario".to_string()
            } else {
                format!("{} scenarios", outcome.requests + outcome.workflows)
            },
            kind.label(),
            outcome.requests,
            outcome.workflows,
            if outcome.workflows == 1 { "a workflow" } else { "workflows" }
        ));
        notes = outcome.notes;
        if let Some(yaml) = outcome.workflows_yaml {
            let relative = format!("tests/parity/{name}.workflows.yaml");
            planned.push(Planned {
                listed: format!("./{relative}"),
                write: Some(relative),
                contents: yaml,
                key: "workflows",
            });
        }
        if let Some(yaml) = outcome.requests_yaml {
            // Workflows and requests are different kinds of file: a requests file is kept
            // where no `workflows` source reads it.
            let preferred = format!("tests/parity/requests/{name}.yaml");
            let relative = match requests_home(&args.dir, &roots, preferred.clone(), &name) {
                Ok(place) => place,
                Err(error) => return fail(style, error),
            };
            if relative != preferred {
                notes.push("the requests are kept out of tests/parity/, which parity.yaml reads as workflows".to_string());
            }
            planned.push(Planned {
                listed: format!("./{relative}"),
                write: Some(relative),
                contents: yaml,
                key: "requests",
            });
        }
    }

    // Nothing is written until everything can be: a file with other content is in the way,
    // one with the same content is this import, made before.
    let mut there: Vec<&str> = Vec::new();
    for file in &planned {
        let Some(relative) = file.write.as_deref() else { continue };
        let path = args.dir.join(relative);
        if !path.exists() {
            continue;
        }
        if std::fs::read_to_string(&path).is_ok_and(|existing| existing == file.contents) {
            there.push(relative);
        } else if !args.force {
            return fail(
                style,
                ConfigError::new(format!("{} already exists", path.display())).hint("pass --force to overwrite it"),
            );
        }
    }
    let mut created: Vec<&str> = Vec::new();
    for file in &planned {
        let Some(relative) = file.write.as_deref().filter(|relative| !there.contains(relative)) else {
            continue;
        };
        let path = args.dir.join(relative);
        if let Some(parent) = path.parent() {
            if let Err(e) = std::fs::create_dir_all(parent) {
                return fail(style, ConfigError::new(format!("cannot create {}: {e}", parent.display())));
            }
        }
        if let Err(e) = std::fs::write(&path, &file.contents) {
            return fail(style, ConfigError::new(format!("cannot write {}: {e}", path.display())));
        }
        created.push(relative);
    }

    style.say("");
    for path in &created {
        style.say(&format!("  {} {}", style.green("+"), path));
    }
    for path in &there {
        style.say(&format!("    {path}  {}", style.dim("already there, with the same content")));
    }
    for line in &summary {
        style.say(&format!("  {}", style.dim(line)));
    }
    for note in &notes {
        style.say(&format!("  {}", style.dim(&format!("note: {note}"))));
    }
    let mut listed = true;
    for file in &planned {
        listed &= report_source(style, &config_path, file, &args);
    }
    if !listed || !config_path.exists() {
        return exit::PASS;
    }
    // The sources are listed. Whether they can be read is known only by reading them.
    match project::load(&config_path).and_then(|project| sources::load(&project.config)) {
        Ok(loaded) => {
            let as_is = !matches!(kind, Kind::Har | Kind::Curl);
            for file in &planned {
                let Some(source) = loaded.sources.iter().find(|source| project::same_path(&source.label, &file.listed)) else {
                    continue;
                };
                if source.scenarios == 0 {
                    style.warn(&format!("no scenarios come from {}: it holds nothing Parity can send", file.listed));
                } else if as_is {
                    style.say(&format!(
                        "  {}",
                        style.dim(&format!(
                            "{} from it",
                            if source.scenarios == 1 {
                                "1 scenario".to_string()
                            } else {
                                format!("{} scenarios", source.scenarios)
                            }
                        ))
                    ));
                }
            }
            exit::PASS
        }
        Err(error) => {
            let check = format!(
                "`{}` checks the configuration and its sources",
                project::command(&args.dir, "validate")
            );
            style.error(
                &format!("the import is in place, but the configuration does not load: {error}"),
                Some(error.hint.as_deref().unwrap_or(&check)),
            );
            exit::CONFIG
        }
    }
}

/// Lists a source in parity.yaml and says what happened to the file, after it happened.
/// Returns whether the configuration reads the source now. That it does not is said also when
/// only errors were asked for: the next comparison would run without what was imported.
fn report_source(style: &Style, config_path: &Path, file: &Planned, args: &ImportArgs) -> bool {
    let line = format!("- {}: {}", file.key, project::scalar(&file.listed));
    let outcome = project::add_source(config_path, file.key, &file.listed, "parity import");
    match &outcome {
        Edit::Added | Edit::Appended => {
            style.say(&format!("  {} parity.yaml  {}", style.green("~"), style.dim(&line)));
            if outcome == Edit::Appended {
                style.say(&format!(
                    "  {}",
                    style.dim("in a new `sources:` block at the end of the file, which had none")
                ));
            }
        }
        Edit::Present => style.say(&format!(
            "    parity.yaml  {}",
            style.dim(&format!("already reads {}", file.listed))
        )),
        Edit::NoConfig => {
            // The commands named are for this project directory.
            let dir = project::dir_flag(&args.dir);
            let under_tests = project::within(Path::new(&file.listed), Path::new("tests/parity"));
            if under_tests {
                // `init` lists the scenario files it finds under tests/parity/.
                style.line(&format!(
                    "  {}",
                    style.dim(&format!("No parity.yaml here yet: run `parity init{dir}`, which lists this file"))
                ));
            } else if file.key == "openapi" {
                style.line(&format!(
                    "  {}",
                    style.dim(&format!(
                        "No parity.yaml here yet: run `parity init{dir} --openapi {}`",
                        file.listed
                    ))
                ));
            } else if args.file != "-" {
                style.line(&format!(
                    "  {}",
                    style.dim(&format!(
                        "No parity.yaml here yet: run `parity init{dir}`, then `parity import {}{dir}` again to list it",
                        args.file
                    ))
                ));
            } else {
                style.line(&format!(
                    "  {}",
                    style.dim(&format!(
                        "No parity.yaml here yet: run `parity init{dir}`, then add under `sources:`"
                    ))
                ));
                style.line(&format!("  {line}"));
            }
        }
        Edit::Unchanged(reason) => {
            style.line(&format!("  parity.yaml was not changed: {reason}. Add under `sources:`"));
            style.line(&format!("  {line}"));
        }
    }
    outcome.holds()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_source_is_added_under_the_sources_key_and_only_once() {
        let dir = std::env::temp_dir().join(format!("parity-import-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("parity.yaml");
        std::fs::write(
            &path,
            "version: 1\nsources:\n  - openapi: ./openapi.yaml\npolicy:\n  inconclusive: warn\n",
        )
        .unwrap();
        let add = |path: &Path, key: &str, listed: &str| project::add_source(path, key, listed, "parity import").holds();
        assert!(add(&path, "requests", "./tests/parity/requests/session.yaml"));
        assert!(add(&path, "requests", "./tests/parity/requests/session.yaml"));
        let text = std::fs::read_to_string(&path).unwrap();
        assert_eq!(text.matches("session.yaml").count(), 1);
        parity_engine::config::Config::parse(&text, &path, dir.clone(), &|_| None).unwrap();
        // Without a top-level `sources:` the source goes into a marked block of its own at
        // the end, and what was in the file stays as it was.
        std::fs::write(&path, "version: 1\n").unwrap();
        assert!(add(&path, "har", "./x.har"));
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(
            text.starts_with("version: 1\n") && text.ends_with("sources:\n  - har: ./x.har\n"),
            "{text}"
        );
        assert_eq!(
            parity_engine::config::Config::parse(&text, &path, dir.clone(), &|_| None)
                .unwrap()
                .sources
                .len(),
            1
        );
    }

    // A requests file is never put where a `workflows` source would read it as a workflow.
    #[test]
    fn imported_requests_stay_out_of_a_workflows_directory() {
        let dir = Path::new(".");
        let place = |roots: &[&str]| {
            let roots: Vec<PathBuf> = roots.iter().map(|root| dir.join(root)).collect();
            requests_home(dir, &roots, "tests/parity/requests/calls.yaml".to_string(), "calls")
        };
        assert_eq!(place(&[]).unwrap(), "tests/parity/requests/calls.yaml");
        // A single workflow file is not a directory that reads other files.
        assert_eq!(
            place(&["./tests/parity/checkout.yaml"]).unwrap(),
            "tests/parity/requests/calls.yaml"
        );
        assert_eq!(place(&["./tests/parity/"]).unwrap(), "tests/requests/calls.yaml");
        assert_eq!(place(&["tests/parity/requests"]).unwrap(), "tests/requests/calls.yaml");
        assert!(place(&["./tests"]).is_err());
    }
}
