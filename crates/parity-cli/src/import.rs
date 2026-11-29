//! `parity import` — turns requests that already work into scenario files.

use crate::ui::Style;
use clap::{Args, ValueEnum};
use parity_engine::config::ConfigError;
use parity_engine::report::exit;
use parity_engine::sources::import::{self, Kind};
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
    /// OpenAPI / Swagger document. `-` reads standard input.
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

fn stem(file: &str) -> String {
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

/// Adds a source to parity.yaml when that can be done without touching anything else:
/// the line goes directly under the top-level `sources:` key. Returns whether it did.
pub fn add_source(config_path: &Path, line: &str) -> bool {
    let Ok(text) = std::fs::read_to_string(config_path) else {
        return false;
    };
    if text.contains(line.trim()) {
        return true;
    }
    let mut out = String::with_capacity(text.len() + line.len() + 1);
    let mut added = false;
    for row in text.split_inclusive('\n') {
        out.push_str(row);
        if !added && row.trim_end() == "sources:" {
            out.push_str(line);
            out.push('\n');
            added = true;
        }
    }
    added && std::fs::write(config_path, out).is_ok()
}

fn fail(style: &Style, error: ConfigError) -> i32 {
    style.config_error(&error);
    exit::CONFIG
}

pub fn run(args: ImportArgs, style: &Style) -> i32 {
    let text = if args.file == "-" {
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
    let config_path = args.dir.join("parity.yaml");

    // A description or a collection is a source as it is: copy it beside the configuration.
    if matches!(
        kind,
        Kind::OpenApi3 | Kind::Swagger2 | Kind::Postman | Kind::Requests | Kind::Workflows
    ) {
        let (key, target) = match kind {
            Kind::Postman => ("postman", format!("{name}.postman.json")),
            Kind::Requests => ("requests", format!("tests/parity/{name}.yaml")),
            Kind::Workflows => ("workflows", "tests/parity/".to_string()),
            _ => (
                "openapi",
                if text.trim_start().starts_with('{') {
                    format!("{name}.json")
                } else {
                    format!("{name}.yaml")
                },
            ),
        };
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
            print!("{}", crate::ui::guarded(&text));
            return exit::PASS;
        }
        let in_place = args.file != "-"
            && Path::new(&args.file)
                .parent()
                .is_some_and(|p| p == args.dir || (p.as_os_str().is_empty() && args.dir == Path::new(".")));
        let written = if args.file != "-"
            && Path::new(&args.file)
                .parent()
                .is_some_and(|p| p == args.dir || (p.as_os_str().is_empty() && args.dir == Path::new(".")))
        {
            // Already in the project: refer to it where it is.
            Path::new(&args.file)
                .file_name()
                .and_then(|f| f.to_str())
                .unwrap_or(&target)
                .to_string()
        } else {
            let file = if kind == Kind::Workflows {
                format!("tests/parity/{name}.yaml")
            } else {
                target.clone()
            };
            let path = args.dir.join(&file);
            if path.exists() && !args.force {
                return fail(
                    style,
                    ConfigError::new(format!("{} already exists", path.display())).hint("pass --force to overwrite it"),
                );
            }
            if let Some(parent) = path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if let Err(e) = std::fs::write(&path, &text) {
                return fail(style, ConfigError::new(format!("cannot write {}: {e}", path.display())));
            }
            if kind == Kind::Workflows {
                target
            } else {
                file
            }
        };
        let line = format!("  - {key}: ./{written}");
        style.line("");
        style.line(&format!("  {} {}", style.green("+"), kind.label()));
        if !left_out.is_empty() {
            style.line(&format!(
                "  {}",
                style.dim(&if in_place {
                    format!(
                        "note: the collection stores credentials ({}). Parity does not send them, and they are still in {}: it is your file, in your project",
                        left_out.join(", "),
                        args.file
                    )
                } else {
                    format!(
                        "note: credentials stored in the collection were left out of the copy ({}); set `auth` for each environment instead",
                        left_out.join(", ")
                    )
                })
            ));
        }
        report_source(style, &config_path, &line);
        return exit::PASS;
    }

    let (requests, notes) = match kind {
        Kind::Har => import::from_har(&text, args.host.as_deref()),
        _ => import::from_curl(&text),
    }
    .unwrap_or_else(|e| {
        style.config_error(&e);
        std::process::exit(exit::CONFIG)
    });
    let outcome = import::write(requests, &args.file, notes);
    if args.stdout {
        for yaml in [&outcome.workflows_yaml, &outcome.requests_yaml].into_iter().flatten() {
            println!("{}", crate::ui::guarded(yaml));
        }
        return exit::PASS;
    }
    let directory = args.dir.join("tests/parity");
    let mut lines = Vec::new();
    let mut created = Vec::new();
    for (yaml, suffix, key) in [
        (&outcome.workflows_yaml, "workflows", "workflows"),
        (&outcome.requests_yaml, "requests", "requests"),
    ] {
        let Some(yaml) = yaml else { continue };
        // Workflows and requests are different kinds of file; keep them in different directories
        // so a `workflows:` source never tries to read a requests file.
        let relative = if key == "workflows" {
            format!("tests/parity/{name}.{suffix}.yaml")
        } else {
            format!("tests/parity/requests/{name}.yaml")
        };
        let path = args.dir.join(&relative);
        if path.exists() && !args.force {
            return fail(
                style,
                ConfigError::new(format!("{} already exists", path.display())).hint("pass --force to overwrite it"),
            );
        }
        if let Some(parent) = path.parent() {
            if let Err(e) = std::fs::create_dir_all(parent) {
                return fail(style, ConfigError::new(format!("cannot create {}: {e}", parent.display())));
            }
        }
        if let Err(e) = std::fs::write(&path, yaml) {
            return fail(style, ConfigError::new(format!("cannot write {}: {e}", path.display())));
        }
        created.push(relative.clone());
        lines.push(format!("  - {key}: ./{relative}"));
    }
    let _ = directory;
    style.line("");
    for path in &created {
        style.line(&format!("  {} {}", style.green("+"), path));
    }
    style.line(&format!(
        "  {}",
        style.dim(&format!(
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
        ))
    ));
    for note in &outcome.notes {
        style.line(&format!("  {}", style.dim(&format!("note: {note}"))));
    }
    for line in &lines {
        report_source(style, &config_path, line);
    }
    exit::PASS
}

fn report_source(style: &Style, config_path: &Path, line: &str) {
    if add_source(config_path, line) {
        style.line(&format!("  {} parity.yaml  {}", style.green("~"), style.dim(line.trim())));
    } else if config_path.exists() {
        style.line(&format!("  Add this under `sources:` in parity.yaml:\n{line}"));
    } else {
        style.line(&format!(
            "  {}",
            style.dim("No parity.yaml here yet: run `parity init`, then add under `sources:`")
        ));
        style.line(line);
    }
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
        assert!(add_source(&path, "  - requests: ./tests/parity/requests/session.yaml"));
        assert!(add_source(&path, "  - requests: ./tests/parity/requests/session.yaml"));
        let text = std::fs::read_to_string(&path).unwrap();
        assert_eq!(text.matches("session.yaml").count(), 1);
        parity_engine::config::Config::parse(&text, &path, dir.clone(), &|_| None).unwrap();
        // Without a top-level `sources:` nothing is rewritten.
        std::fs::write(&path, "version: 1\n").unwrap();
        assert!(!add_source(&path, "  - har: ./x.har"));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "version: 1\n");
    }
}
