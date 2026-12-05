//! `parity propose` — optional, assisted workflow proposals.
//!
//! Proposals are files for a person to review. This command never sends a request to either
//! environment, never changes the configuration, and writes only outside the scenario sources.

use crate::ui::Style;
use crate::SourceArgs;
use clap::{Args, ValueEnum};
use parity_engine::propose::{self, Anthropic, DigestOptions, Heuristic, Proposer, Recorded, Reviewed};
use parity_engine::report::{exit, Matched, Outcome, Report};
use parity_engine::sources;
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum Provider {
    /// Built-in rules. Nothing leaves this machine and no model is used
    Rules,
    /// A language model at Anthropic. Sends a digest of the API description; needs --allow-external
    Anthropic,
    /// A response saved earlier with --save-response
    Recorded,
}

#[derive(Args)]
pub struct ProposeArgs {
    #[command(flatten)]
    source: SourceArgs,

    /// Where proposals come from
    #[arg(long, value_enum, default_value = "rules")]
    provider: Provider,

    /// Give operations that this report shows were not exercised successfully priority.
    /// Only operation names are read from it; no response data
    #[arg(long, value_name = "FILE")]
    report: Option<PathBuf>,

    /// Print exactly what would be sent to the provider, and stop
    #[arg(long)]
    show_request: bool,

    /// Permit sending the digest to an external model provider
    #[arg(long)]
    allow_external: bool,

    /// Include `example` and `default` values from the API description in what is sent.
    /// Examples help a model choose valid values, and sometimes contain real data
    #[arg(long)]
    examples: bool,

    /// Include, of the requests the project already has, the path segments, header names and
    /// member names that the API description does not use, when they read as words. Without
    /// this they are sent as `{value}`, a count and `{member}`: a recorded address does not
    /// say whether `/users/berlin` names a route or a customer
    #[arg(long)]
    recorded_names: bool,

    /// Model to ask (provider `anthropic`)
    #[arg(long, value_name = "MODEL", default_value = Anthropic::DEFAULT_MODEL)]
    model: String,

    /// The saved response to replay (provider `recorded`)
    #[arg(long, value_name = "FILE")]
    from: Option<PathBuf>,

    /// Save the provider's raw answer, to review or replay it later
    #[arg(long, value_name = "FILE")]
    save_response: Option<PathBuf>,

    /// Directory for the proposed files. Must not be inside a scenario source
    #[arg(long, value_name = "DIR", default_value = ".parity/proposed")]
    dir: PathBuf,

    /// Overwrite proposals already in the directory
    #[arg(long)]
    force: bool,
}

/// Operations a report shows no scenario matched on a successful response.
fn not_reached(report: &Report) -> Vec<String> {
    let mut reached = Vec::new();
    let mut seen = Vec::new();
    for scenario in &report.scenarios {
        let Some(operation) = scenario.source.operation.clone() else {
            continue;
        };
        if scenario.outcome == Outcome::Unchanged && scenario.matched == Some(Matched::Success) {
            reached.push(operation.clone());
        }
        if !seen.contains(&operation) {
            seen.push(operation);
        }
    }
    seen.retain(|operation| !reached.contains(operation));
    seen
}

fn inside(dir: &Path, root: &Path) -> bool {
    let absolute = |p: &Path| std::env::current_dir().map(|cwd| cwd.join(p)).unwrap_or_else(|_| p.to_path_buf());
    let (dir, root) = (absolute(dir), absolute(root));
    let normal = |p: PathBuf| {
        p.components()
            .filter(|c| !matches!(c, std::path::Component::CurDir))
            .collect::<PathBuf>()
    };
    normal(dir).starts_with(normal(root))
}

pub async fn run(args: ProposeArgs, style: &Style) -> i32 {
    // What the command line leaves out is said before anything is read.
    if args.provider == Provider::Recorded && args.from.is_none() {
        style.error(
            "--provider recorded needs --from FILE",
            Some("FILE is an answer saved earlier with --save-response"),
        );
        return exit::CONFIG;
    }
    let config = match crate::load_config(&args.source, "propose").map(|project| project.config) {
        Ok(config) => config,
        Err(error) => {
            style.config_error(&error);
            return exit::CONFIG;
        }
    };
    let documents = match sources::openapi_documents(&config) {
        Ok(documents) => documents,
        Err(error) => {
            style.config_error(&error);
            return exit::CONFIG;
        }
    };
    let loaded = match sources::load(&config) {
        Ok(loaded) => loaded,
        Err(error) => {
            style.config_error(&error);
            return exit::CONFIG;
        }
    };
    let dir = config.resolve_path(&args.dir.to_string_lossy());
    if let Some(root) = sources::workflow_roots(&config).iter().find(|root| inside(&dir, root)) {
        style.error(
            &format!("{} is inside the workflow source {}", dir.display(), root.display()),
            Some("proposals must stay out of the sources until someone has reviewed them; choose another --dir"),
        );
        return exit::CONFIG;
    }

    let missing = match &args.report {
        None => Vec::new(),
        Some(path) => match std::fs::read_to_string(path)
            .map_err(|e| e.to_string())
            .and_then(|text| Report::from_json(&text))
        {
            Ok(report) => not_reached(&report),
            Err(problem) => {
                style.error(&format!("cannot read the report {}: {problem}", path.display()), None);
                return exit::CONFIG;
            }
        },
    };
    let roots: Vec<_> = documents.iter().map(|(_, document)| document.clone()).collect();
    let mut digest = propose::digest(
        &roots,
        &loaded.scenarios,
        &missing,
        &DigestOptions {
            examples: args.examples,
            recorded_names: args.recorded_names,
        },
    );
    // The digest is what may leave the machine. No secret the configuration names is in it,
    // and nothing that is a credential by its shape; if that cannot be checked it is not made.
    match parity_engine::redact::Redactor::for_config(&config) {
        Ok(redactor) => {
            redactor.scrub(&mut digest);
            crate::ui::guard(redactor);
        }
        Err(error) => {
            style.config_error(&error);
            return exit::CONFIG;
        }
    }
    let operations = digest["operations"].as_array().map_or(0, Vec::len);
    let observed = digest["observed_requests"].as_array().map_or(0, Vec::len);
    if operations + observed == 0 {
        style.error(
            "there is nothing to propose from: no API description and no requests in the configured sources",
            Some("add an OpenAPI document, or import requests with `parity import`"),
        );
        return exit::CONFIG;
    }
    if args.show_request {
        return match crate::ui::data(&serde_json::to_string_pretty(&digest).unwrap_or_default(), true) {
            Ok(()) => exit::PASS,
            Err(problem) => {
                style.error(&problem, None);
                exit::CONFIG
            }
        };
    }

    let size = serde_json::to_string(&digest).map_or(0, |text| text.len());
    // A provider that fails is an environment that could not be reached (exit 2). What is
    // wrong with the command line or with a file it names is not: that is exit 3.
    let unreached = |problem: String| (exit::ENVIRONMENT, problem);
    let usage = |problem: String| (exit::CONFIG, problem);
    let answer = match args.provider {
        Provider::Rules => Heuristic
            .propose(&digest)
            .await
            .map(|answer| (Heuristic.label(), answer))
            .map_err(unreached),
        Provider::Recorded => match &args.from {
            None => Err(usage("--provider recorded needs --from FILE".to_string())),
            Some(file) => {
                let provider = Recorded { file: file.clone() };
                // A file that cannot be read, or that holds no proposal, is a file named wrongly.
                provider
                    .propose(&digest)
                    .await
                    .map(|answer| (provider.label(), answer))
                    .map_err(usage)
            }
        },
        Provider::Anthropic => {
            if !args.allow_external {
                style.error(
                    "this would send a digest of your API description to an external model provider",
                    Some(&format!(
                        "see exactly what would be sent with --show-request ({operations} operations, {observed} request shapes, {size} bytes; no credentials, header values or response data). Add --allow-external to send it"
                    )),
                );
                return exit::CONFIG;
            }
            match std::env::var("ANTHROPIC_API_KEY").ok().filter(|key| !key.is_empty()) {
                None => Err(usage("ANTHROPIC_API_KEY is not set".to_string())),
                Some(api_key) => {
                    let provider = Anthropic {
                        api_key,
                        model: args.model.clone(),
                        base_url: std::env::var("ANTHROPIC_BASE_URL")
                            .ok()
                            .filter(|url| !url.is_empty())
                            .unwrap_or_else(|| Anthropic::DEFAULT_BASE_URL.to_string()),
                    };
                    style.say(&format!(
                        "  {}",
                        style.dim(&format!(
                            "sending {operations} operations and {observed} request shapes ({size} bytes) to {}",
                            provider.model
                        ))
                    ));
                    provider
                        .propose(&digest)
                        .await
                        .map(|answer| (provider.label(), answer))
                        .map_err(unreached)
                }
            }
        }
    };
    let (label, answer) = match answer {
        Ok(found) => found,
        Err((code, problem)) => {
            style.error(&problem, None);
            return code;
        }
    };
    if let Some(path) = &args.save_response {
        let text = serde_json::to_string_pretty(&answer.proposal).unwrap_or_default();
        if let Err(problem) = std::fs::write(path, text) {
            style.warn(&format!("could not save the response to {}: {problem}", path.display()));
        }
    }

    let reviewed: Vec<Reviewed> = answer
        .proposal
        .workflows
        .iter()
        .map(|workflow| propose::review(workflow, &digest, &label))
        .collect();
    let (usable, rejected): (Vec<&Reviewed>, Vec<&Reviewed>) = reviewed.iter().partition(|r| r.problems.is_empty());
    if !usable.is_empty() {
        if let Err(problem) = std::fs::create_dir_all(&dir) {
            style.error(&format!("cannot create {}: {problem}", dir.display()), None);
            return exit::CONFIG;
        }
    }
    style.line("");
    let mut written = 0;
    for proposal in &usable {
        let mut file = dir.join(format!("{}.yaml", propose::file_stem(&proposal.name)));
        let mut n = 2;
        while file.exists() && !args.force {
            if std::fs::read_to_string(&file).is_ok_and(|existing| existing == proposal.yaml) {
                break;
            }
            file = dir.join(format!("{}-{n}.yaml", propose::file_stem(&proposal.name)));
            n += 1;
        }
        if let Err(problem) = std::fs::write(&file, &proposal.yaml) {
            style.error(&format!("cannot write {}: {problem}", file.display()), None);
            return exit::CONFIG;
        }
        written += 1;
        let shown = file.strip_prefix(&config.base_dir).unwrap_or(&file).display().to_string();
        style.say(&format!("  {} {}", style.green("+"), shown));
        style.say(&format!(
            "      {}",
            style.dim(&format!(
                "{} · {} writing request{} · {} assumption{} to check",
                proposal.name,
                proposal.writes,
                if proposal.writes == 1 { "" } else { "s" },
                proposal.assumptions,
                if proposal.assumptions == 1 { "" } else { "s" }
            ))
        ));
    }
    for proposal in &rejected {
        style.say(&format!("  {} {} — not written", style.red("✗"), proposal.name));
        for problem in &proposal.problems {
            style.say(&format!("      {}", style.dim(problem)));
        }
    }
    style.line("");
    style.say(&format!(
        "  {written} proposed by {label}{}",
        if rejected.is_empty() {
            String::new()
        } else {
            format!(", {} rejected", rejected.len())
        }
    ));
    if let Some(usage) = &answer.usage {
        style.say(&format!(
            "  {}",
            style.dim(&format!(
                "{} · {} tokens in, {} out{}",
                usage.model,
                usage.input_tokens,
                usage.output_tokens,
                usage.cost_usd.map_or(String::new(), |cost| format!(" · ${cost:.4} at list price"))
            ))
        ));
    }
    if written > 0 {
        style.line("");
        style.say("  These files are proposals. Nothing has been run and no source includes them.");
        style.say("  Read each one, check its assumptions, and move the ones you want into your workflows.");
    }
    exit::PASS
}
