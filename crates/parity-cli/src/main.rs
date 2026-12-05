//! `parity` — behavioural regression testing for APIs.

// Nothing is printed with `println!` or `eprintln!`: they panic when the reader has left
// (`parity compare | head`). `ui::out`, `ui::err` and `ui::data` are what prints.
#![deny(clippy::print_stdout, clippy::print_stderr)]

mod import;
mod init;
mod outputs;
mod project;
mod propose;
mod rules;
mod ui;

use clap::{Args, Parser, Subcommand, ValueEnum};
use parity_engine::config::{Config, ConfigError, PolicyAction, SourceSpec, DEFAULT_CONFIG_FILE};
use parity_engine::report::{exit, Disclosure, GitInfo, Outcome, Report};
use parity_engine::runner::{self, Event, RunOptions};
use parity_engine::scenario::Scenario;
use parity_engine::sources::{self, openapi::glob_match, Loaded};
use parity_engine::transport::{HttpOptions, HttpTransport};
use parity_engine::{render, upload};
use project::Project;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use ui::{ColorChoice, Style};

const DEFAULT_API_URL: &str = "https://parity.x1991labs.com";

/// The source tree this binary was built from: a commit, `-modified` after it when what is
/// compiled differed from that commit, or `unknown` (see `build.rs`).
const REVISION: &str = env!("PARITY_BUILD_REVISION");

/// What `parity --version` prints after the name: the version and, in brackets, the revision.
const VERSION: &str = concat!(env!("CARGO_PKG_VERSION"), " (", env!("PARITY_BUILD_REVISION"), ")");

#[derive(Parser)]
#[command(
    name = "parity",
    version = VERSION,
    about = "Your code changed. Did its behaviour?",
    long_about = "Parity compares how two versions of an API actually behave and reports the differences.\n\nIt runs entirely on your machine or CI runner. No account is required.",
    after_help = "Exit codes:\n  0  no policy violation\n  1  behavioural changes\n  2  environment errors (nothing can be concluded about behaviour)\n  3  invalid configuration or usage\n  4  inconclusive, or nothing was compared\n  130  cancelled\n\nDocs: https://parity.x1991labs.com/docs"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,

    /// Colour output: auto, always or never (NO_COLOR is honoured)
    #[arg(long, global = true, value_enum, default_value = "auto", help_heading = GLOBAL, display_order = 1000)]
    color: ColorChoice,

    /// Shorthand for --color never
    #[arg(long, global = true, help_heading = GLOBAL, display_order = 1001)]
    no_color: bool,

    /// Print only the outcome: one line from `compare`, `report` and `validate`, each decision
    /// from `rules`, nothing from a command that only writes files. Errors are still printed,
    /// and so is what a command was asked for and did not do
    #[arg(short, long, global = true, help_heading = GLOBAL, display_order = 1002)]
    quiet: bool,
}

/// The heading, in every `--help`, of the options that every command takes.
const GLOBAL: &str = "Global options";

#[derive(Subcommand)]
#[allow(clippy::large_enum_variant)]
enum Command {
    /// Create parity.yaml, finding the API description if the baseline publishes one
    Init(init::InitArgs),
    /// Turn requests that already work (HAR, cURL, Postman, OpenAPI, Swagger) into scenario files
    Import(import::ImportArgs),
    /// Compare the behaviour of the baseline and candidate environments
    Compare(CompareArgs),
    /// Check the configuration and scenario sources without sending requests
    Validate(ValidateArgs),
    /// Render an existing report (terminal, Markdown, JUnit, HTML or JSON)
    Report(ReportArgs),
    /// Send a report to a hosted Parity workspace (optional)
    Upload(UploadArgs),
    /// Propose additional workflows for review (optional; nothing is run or enabled)
    Propose(propose::ProposeArgs),
    /// Review the comparison rules a run proposed; accept, refuse or remove them by name
    Rules(rules::RulesArgs),
}

#[derive(Args, Clone, Default)]
struct SourceArgs {
    /// Configuration file
    #[arg(short, long, env = "PARITY_CONFIG", value_name = "FILE")]
    config: Option<PathBuf>,

    /// Baseline environment URL (overrides the configuration)
    #[arg(long, env = "PARITY_BASELINE_URL", value_name = "URL")]
    baseline: Option<String>,

    /// Candidate environment URL (overrides the configuration)
    #[arg(long, env = "PARITY_CANDIDATE_URL", value_name = "URL")]
    candidate: Option<String>,

    /// Add an OpenAPI 3.x or Swagger 2 document as a scenario source
    #[arg(long, value_name = "FILE")]
    openapi: Vec<String>,

    /// Add a workflow file or directory as a scenario source
    #[arg(long, value_name = "PATH")]
    workflows: Vec<String>,

    /// Add a requests file as a scenario source
    #[arg(long, value_name = "FILE")]
    requests: Vec<String>,

    /// Add a Postman collection (v2.1) as a scenario source
    #[arg(long, value_name = "FILE")]
    postman: Vec<String>,

    /// Add a HAR recording (from a browser's network panel or a proxy) as a scenario source
    #[arg(long, value_name = "FILE")]
    har: Vec<String>,

    /// Add a file of `curl` commands as a scenario source
    #[arg(long, value_name = "FILE")]
    curl: Vec<String>,

    /// Seed for scenario generation
    #[arg(long, value_name = "N")]
    seed: Option<u64>,

    /// Upper bound on generated scenarios
    #[arg(long, value_name = "N")]
    max_scenarios: Option<usize>,

    /// Only scenarios whose name or id matches (glob with *, repeatable)
    #[arg(short, long, value_name = "PATTERN")]
    filter: Vec<String>,

    /// Only scenarios with this tag (repeatable)
    #[arg(long, value_name = "TAG")]
    tag: Vec<String>,
}

#[derive(Args)]
struct CompareArgs {
    #[command(flatten)]
    source: SourceArgs,

    /// Revision (commit SHA, tag) deployed as the baseline
    #[arg(long, env = "PARITY_BASELINE_REVISION", value_name = "REV")]
    baseline_revision: Option<String>,

    /// Revision (commit SHA, tag) deployed as the candidate
    #[arg(long, env = "PARITY_CANDIDATE_REVISION", value_name = "REV")]
    candidate_revision: Option<String>,

    /// Number of scenarios executed at once
    #[arg(long, value_name = "N")]
    concurrency: Option<usize>,

    /// Per-request timeout in milliseconds
    #[arg(long, value_name = "MS")]
    timeout_ms: Option<u64>,

    /// Show what would run without sending any request
    #[arg(long)]
    dry_run: bool,

    /// Authorise mutating requests (POST, PUT, PATCH, DELETE) against non-local environments.
    /// Only use this with disposable test environments.
    #[arg(long)]
    allow_mutations: bool,

    /// Where to write the JSON report
    #[arg(short, long, value_name = "FILE")]
    output: Option<PathBuf>,

    /// Print the JSON report to stdout (human output moves to stderr)
    #[arg(long)]
    json: bool,

    /// Also write a self-contained HTML report
    #[arg(long, value_name = "FILE")]
    html: Option<PathBuf>,

    /// Also write a JUnit XML report
    #[arg(long, value_name = "FILE")]
    junit: Option<PathBuf>,

    /// Also write a Markdown summary (appends when the file is $GITHUB_STEP_SUMMARY)
    #[arg(long, value_name = "FILE")]
    summary: Option<PathBuf>,

    /// Write `key=value` results (verdict, exit_code, counts) to a file, e.g. $GITHUB_OUTPUT
    #[arg(long, value_name = "FILE")]
    outputs: Option<PathBuf>,

    /// Non-interactive output for automation: no progress line, GitHub annotations when available
    #[arg(long, env = "CI", value_parser = clap::builder::FalseyValueParser::new())]
    ci: bool,

    /// Override a policy, e.g. --policy unexpected_changes=warn (repeatable)
    #[arg(long, value_name = "NAME=ACTION")]
    policy: Vec<String>,

    /// Reuse a previous run's nonce to reproduce it exactly (`run.nonce` in its report)
    #[arg(long, value_name = "NONCE", value_parser = parse_nonce)]
    nonce: Option<String>,

    /// Pull request number to record in the report
    #[arg(long, env = "PARITY_PULL_REQUEST", value_name = "N")]
    pull_request: Option<u64>,

    /// Print every difference and every scenario
    #[arg(short, long)]
    verbose: bool,

    /// Upload the report to a hosted workspace afterwards (needs PARITY_TOKEN)
    #[arg(long)]
    upload: bool,

    /// Hosted workspace URL for --upload
    #[arg(long, env = "PARITY_API_URL", value_name = "URL", default_value = DEFAULT_API_URL)]
    api_url: String,

    /// What --upload sends: differences (default), full (bodies and headers too) or outline
    /// (no returned values at all). Overrides `report.upload`
    #[arg(long, value_name = "LEVEL", value_parser = parse_disclosure)]
    upload_data: Option<Disclosure>,
}

#[derive(Args)]
struct ValidateArgs {
    #[command(flatten)]
    source: SourceArgs,

    /// List every scenario
    #[arg(long)]
    list: bool,

    /// Print the result as JSON
    #[arg(long)]
    json: bool,
}

#[derive(Clone, Copy, ValueEnum, PartialEq, Eq)]
enum ReportFormat {
    Pretty,
    Markdown,
    Junit,
    Html,
    Json,
}

#[derive(Args)]
struct ReportArgs {
    /// Report file
    #[arg(value_name = "FILE", default_value = DEFAULT_REPORT)]
    file: PathBuf,

    #[arg(short, long, value_enum, default_value = "pretty")]
    format: ReportFormat,

    /// Write to a file instead of stdout
    #[arg(short, long, value_name = "FILE")]
    output: Option<PathBuf>,

    /// Write an HTML report next to the JSON one and open it in a browser
    #[arg(long)]
    open: bool,

    /// Exit with the report's policy exit code instead of 0
    #[arg(long)]
    exit_code: bool,

    /// Print every difference and every scenario
    #[arg(short, long)]
    verbose: bool,
}

#[derive(Args)]
struct UploadArgs {
    /// Report file
    #[arg(value_name = "FILE", default_value = ".parity/report.json")]
    file: PathBuf,

    /// Hosted workspace URL
    #[arg(long, env = "PARITY_API_URL", value_name = "URL", default_value = DEFAULT_API_URL)]
    api_url: String,

    /// What is sent: differences (default), full (bodies and headers too) or outline
    /// (no returned values at all)
    #[arg(long, value_name = "LEVEL", value_parser = parse_disclosure, default_value = "differences")]
    upload_data: Disclosure,
}

fn parse_disclosure(text: &str) -> Result<Disclosure, String> {
    match text {
        "full" => Ok(Disclosure::Full),
        "differences" => Ok(Disclosure::Differences),
        "outline" => Ok(Disclosure::Outline),
        other => Err(format!("`{other}` is not one of: differences, full, outline")),
    }
}

/// A nonce is what the engine generates for a run and records in its report: eight lower-case
/// hexadecimal characters. It is put into the values a run makes up, so anything else would
/// change what is sent, and with it what the run finds, without saying so.
fn parse_nonce(text: &str) -> Result<String, String> {
    if text.len() == 8 && text.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')) {
        Ok(text.to_string())
    } else {
        Err("a nonce is the 8 characters, 0-9 and a-f, that a report records as `run.nonce` (for example c3565316)".to_string())
    }
}

/// One line saying what left the machine, so that nobody has to guess.
fn sent(level: Disclosure) -> &'static str {
    match level {
        Disclosure::Full => "sent: the full report, request and response bodies included",
        Disclosure::Differences => "sent: differences only; bodies and headers stayed here (--upload-data full to include them)",
        Disclosure::Outline => "sent: where behaviour differed, without any returned value",
    }
}

fn main() -> ExitCode {
    // Usage errors exit 3 (clap's default of 2 would read as "environment error" to CI).
    let cli = match Cli::try_parse() {
        Ok(cli) => cli,
        Err(error) => {
            let informational = matches!(
                error.kind(),
                clap::error::ErrorKind::DisplayHelp | clap::error::ErrorKind::DisplayVersion
            );
            let _ = error.print();
            // The commands that decide rules live under `parity rules`.
            if error.kind() == clap::error::ErrorKind::InvalidSubcommand {
                let word = std::env::args().skip(1).find(|word| !word.starts_with('-')).unwrap_or_default();
                if ["accept", "reject", "remove"].contains(&word.as_str()) {
                    ui::err(&format!(
                        "\n  tip: rules are decided under `parity rules`: parity rules {word} <ID>"
                    ));
                } else if ["review", "show"].contains(&word.as_str()) {
                    ui::err(&format!("\n  tip: rules are reviewed under `parity rules`: parity rules {word}"));
                }
            }
            return ExitCode::from(if informational { 0 } else { exit::CONFIG as u8 });
        }
    };
    let color = if cli.no_color { ColorChoice::Never } else { cli.color };
    let code = match cli.command {
        Command::Init(args) => runtime().block_on(init::run(args, &Style::detect(color, false, cli.quiet, false))),
        Command::Import(args) => import::run(args, &Style::detect(color, false, cli.quiet, false)),
        Command::Propose(args) => runtime().block_on(propose::run(args, &Style::detect(color, false, cli.quiet, false))),
        Command::Rules(args) => rules::run(args, &Style::detect(color, false, cli.quiet, false)),
        Command::Validate(args) => validate(args, color, cli.quiet),
        Command::Report(args) => report(args, color, cli.quiet),
        Command::Compare(args) => runtime().block_on(compare(args, color, cli.quiet)),
        Command::Upload(args) => runtime().block_on(upload_command(args, color, cli.quiet)),
    };
    ExitCode::from(code.clamp(0, 255) as u8)
}

pub(crate) fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to start the async runtime")
}

// ───────────────────────────── configuration ─────────────────────────────

/// The configuration file a command reads.
fn config_file(args: &SourceArgs) -> PathBuf {
    args.config.clone().unwrap_or_else(|| PathBuf::from(DEFAULT_CONFIG_FILE))
}

/// Loads the configuration for `command`, with what the command line adds to it.
///
/// Variables the configuration refers to do not have to be set: what is not set comes back
/// in `unset`. A command that sends nothing goes on without them; `compare` stops before its
/// first request.
fn load_config(args: &SourceArgs, command: &str) -> Result<Project, ConfigError> {
    let explicit = args.config.clone();
    let path = config_file(args);
    // A description at an address is downloaded once, into the project, by the two commands
    // that write files. A command that only reads names the one that does, as it is typed here.
    if let Some(address) = args.openapi.iter().find(|file| project::is_address(file)) {
        // Named without what it may carry: a password before the host, a key in the query.
        let address = project::shown_address(address);
        return Err(
            ConfigError::new(format!("--openapi takes a file, and {address} is an address")).hint(if path.exists() {
                format!(
                    "`parity import {address}{}` downloads the description and lists it in {}; then `parity {command}{}` reads it",
                    project::dir_flag(&project::base_dir(&path)),
                    plain(&path),
                    config_flag(args.config.as_deref())
                )
            } else {
                let given = |flag: &str, value: &Option<String>| {
                    value
                        .as_deref()
                        .map(|url| format!(" {flag} {}", project::shown_address(url)))
                        .unwrap_or_default()
                };
                format!(
                    "`parity init{}{} --openapi {address}` downloads the description and writes a parity.yaml that lists it; then `parity {command}`",
                    given("--baseline", &args.baseline),
                    given("--candidate", &args.candidate)
                )
            }),
        );
    }
    let has_inline_sources = !(args.openapi.is_empty()
        && args.workflows.is_empty()
        && args.requests.is_empty()
        && args.postman.is_empty()
        && args.har.is_empty()
        && args.curl.is_empty());
    let Project { mut config, mut unset } = if path.exists() || explicit.is_some() {
        project::load(&path)?
    } else if has_inline_sources {
        // Config-less use: everything comes from flags. Rules approved in this directory apply.
        let mut config = Config::default();
        config.load_rules()?;
        Project { config, unset: Vec::new() }
    } else {
        // The way out that is named is one this command takes.
        return Err(
            ConfigError::new(format!("no `{DEFAULT_CONFIG_FILE}` in this directory")).hint(match command {
                "compare" => {
                    "run `parity init`, or pass sources directly: parity compare --baseline <url> --candidate <url> --openapi openapi.yaml"
                        .to_string()
                }
                other => format!("run `parity init`, or pass sources directly: parity {other} --openapi openapi.yaml"),
            }),
        );
    };
    if let Some(address) = config
        .sources
        .iter()
        .filter_map(|source| source.openapi.as_deref())
        .find(|file| project::is_address(file))
    {
        let address = project::shown_address(address);
        return Err(
            ConfigError::new(format!("`openapi: {address}` names an address, and a source is a file"))
                .in_file(plain(&path))
                .hint(format!(
                    "`parity import {address}{}` downloads the description and lists the file it wrote; then take the line with the address out of `sources`",
                    project::dir_flag(&project::base_dir(&path))
                )),
        );
    }
    // An address given on the command line takes the place of the one in the file, and of
    // the variable the file takes it from.
    for (name, given, environment) in [
        ("baseline", &args.baseline, &mut config.environments.baseline),
        ("candidate", &args.candidate, &mut config.environments.candidate),
    ] {
        if let Some(url) = given {
            environment.url = url.clone();
            project::address_given(&mut unset, name);
        }
    }
    // Paths given on the command line are relative to the working directory, not the config file.
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let absolute = |p: &String| cwd.join(p).to_string_lossy().into_owned();
    for file in &args.openapi {
        config.sources.push(SourceSpec {
            openapi: Some(absolute(file)),
            ..Default::default()
        });
    }
    for path in &args.workflows {
        config.sources.push(SourceSpec {
            workflows: Some(absolute(path)),
            ..Default::default()
        });
    }
    for file in &args.requests {
        config.sources.push(SourceSpec {
            requests: Some(parity_engine::config::RequestsSource::File(absolute(file))),
            ..Default::default()
        });
    }
    for file in &args.postman {
        config.sources.push(SourceSpec {
            postman: Some(absolute(file)),
            ..Default::default()
        });
    }
    for file in &args.har {
        config.sources.push(SourceSpec {
            har: Some(absolute(file)),
            ..Default::default()
        });
    }
    for file in &args.curl {
        config.sources.push(SourceSpec {
            curl: Some(absolute(file)),
            ..Default::default()
        });
    }
    config.collect_auth_secrets();
    if let Some(seed) = args.seed {
        config.generation.seed = seed;
    }
    if let Some(max) = args.max_scenarios {
        config.generation.max_scenarios = max;
    }
    for (name, environment) in [
        ("baseline", &config.environments.baseline),
        ("candidate", &config.environments.candidate),
    ] {
        project::check_address(name, &environment.url)?;
    }
    config.validate()?;
    // Whatever command loaded this configuration: from here on, nothing it prints holds a
    // secret the configuration names.
    ui::guard(parity_engine::redact::Redactor::for_config(&config)?);
    Ok(Project { config, unset })
}

fn count(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// A path as it can be typed after a command.
pub(crate) fn typed(path: &Path) -> String {
    let text = path.display().to_string();
    let plain = !text.is_empty() && text.chars().all(|c| c.is_ascii_alphanumeric() || "._-/+:@%,=".contains(c));
    if plain {
        text
    } else {
        format!("'{}'", text.replace('\'', "'\\''"))
    }
}

/// Whether the file holds the report of a run that compared something: what a plan of what
/// would be sent, or a run that selected nothing, must not take the place of.
fn holds_a_run(path: &Path) -> bool {
    match std::fs::read_to_string(path) {
        Ok(text) => Report::from_json(&text).is_ok_and(|earlier| !earlier.run.dry_run && !earlier.scenarios.is_empty()),
        Err(_) => false,
    }
}

/// A path as it is said: without the `./` a path taken from the configuration starts with.
pub(crate) fn plain(path: &Path) -> String {
    let text = path.display().to_string();
    text.strip_prefix("./").map(str::to_string).unwrap_or(text)
}

/// ` --config api/parity.yaml`, when the configuration a command was given is not the
/// `parity.yaml` of the working directory: what a command named as a next step needs after
/// it to reach the same project from here.
pub(crate) fn config_flag(config: Option<&Path>) -> String {
    match config {
        Some(config) if plain(config) != DEFAULT_CONFIG_FILE => format!(" --config {}", typed(Path::new(&plain(config)))),
        _ => String::new(),
    }
}

/// How often a comparison that cannot draw its progress line says how far it is.
const STILL_RUNNING: Duration = Duration::from_secs(10);

/// Where `parity report` looks when no file is named.
const DEFAULT_REPORT: &str = ".parity/report.json";

/// What `parity rules` needs after it to decide on the proposals of the report in `file`,
/// when the file is all that is known: the configuration whose report it is, when one of the
/// directories above the file holds it, and otherwise the file.
fn rules_flags_for(file: &Path) -> String {
    if plain(file) == DEFAULT_REPORT {
        return String::new();
    }
    let same = |one: &Path, other: &Path| matches!((one.canonicalize(), other.canonicalize()), (Ok(a), Ok(b)) if a == b);
    for directory in file.ancestors().skip(1).take(4) {
        let config_path = directory.join(DEFAULT_CONFIG_FILE);
        if !config_path.is_file() {
            continue;
        }
        if let Ok(project) = project::load(&config_path) {
            if same(&project.config.resolve_path(&project.config.report.output), file) {
                return config_flag(Some(&config_path));
            }
        }
    }
    format!(" --report {}", typed(Path::new(&plain(file))))
}

/// The flags that say where a command's scenarios come from, as they were given: what a
/// command that is named as a next step needs after it to read the same project.
fn source_flags(args: &SourceArgs) -> String {
    let mut flags = config_flag(args.config.as_deref());
    for (flag, values) in [
        ("--openapi", &args.openapi),
        ("--workflows", &args.workflows),
        ("--requests", &args.requests),
        ("--postman", &args.postman),
        ("--har", &args.har),
        ("--curl", &args.curl),
    ] {
        for value in values {
            flags.push_str(&format!(" {flag} {}", typed(Path::new(value))));
        }
    }
    flags
}

/// `--filter 'a' and --filter 'b'`.
fn named_flags(flag: &str, values: &[String]) -> String {
    values
        .iter()
        .map(|value| format!("{flag} '{value}'"))
        .collect::<Vec<_>>()
        .join(" and ")
}

/// The scenarios `--filter` and `--tag` select. A selection that leaves none of a set that
/// had some is a mistake on the command line, and is said as one: which flag selected
/// nothing, out of how many, and how to see the names. Nothing has been sent by then.
fn select(mut loaded: Loaded, args: &SourceArgs) -> Result<Loaded, ConfigError> {
    let total = loaded.scenarios.len();
    let listing = format!(
        "`parity validate --list{}` shows the names, ids and tags of {}; nothing was sent",
        source_flags(args),
        if total == 1 {
            "that one".to_string()
        } else {
            format!("all {total}")
        }
    );
    if !args.filter.is_empty() {
        let patterns: Vec<String> = args
            .filter
            .iter()
            .map(|f| if f.contains('*') { f.clone() } else { format!("*{f}*") })
            .collect();
        loaded
            .scenarios
            .retain(|s| patterns.iter().any(|p| glob_match(p, &s.name) || glob_match(p, &s.id)));
        if total > 0 && loaded.scenarios.is_empty() {
            let filters = named_flags("--filter", &args.filter);
            return Err(ConfigError::new(if total == 1 {
                format!(
                    "{filters} {} not match the only scenario",
                    if args.filter.len() == 1 { "does" } else { "do" }
                )
            } else {
                format!("{filters} matched none of the {total} scenarios")
            })
            .hint(format!(
                "a filter is looked for in each scenario's name and id (`*` stands for any text); {listing}"
            )));
        }
    }
    if !args.tag.is_empty() {
        let filtered = loaded.scenarios.len();
        // The tags there are to choose from, among what the filter left.
        let mut in_use: Vec<String> = loaded.scenarios.iter().flat_map(|s| s.tags.iter().cloned()).collect();
        in_use.sort();
        in_use.dedup();
        loaded
            .scenarios
            .retain(|s| args.tag.iter().any(|t| s.tags.iter().any(|st| st.eq_ignore_ascii_case(t))));
        if filtered > 0 && loaded.scenarios.is_empty() {
            let tags = named_flags("--tag", &args.tag);
            let is = if args.tag.len() == 1 { "is" } else { "are" };
            let message = if filtered < total {
                format!(
                    "{tags} {is} on none of the scenarios that {} {} ({filtered} of {total})",
                    named_flags("--filter", &args.filter),
                    if args.filter.len() == 1 { "selects" } else { "select" }
                )
            } else if total == 1 {
                format!("{tags} {is} not on the only scenario")
            } else {
                format!("{tags} {is} on none of the {total} scenarios")
            };
            let shown: Vec<&str> = in_use.iter().take(12).map(String::as_str).collect();
            let tags_in_use = match (in_use.len(), filtered < total) {
                (0, false) => "no scenario has a tag".to_string(),
                (0, true) => "none of them has a tag".to_string(),
                (n, narrowed) => format!(
                    "the tags in use {}are: {}{}",
                    if narrowed { "among them " } else { "" },
                    shown.join(", "),
                    if n > shown.len() {
                        format!(" and {} more", n - shown.len())
                    } else {
                        String::new()
                    }
                ),
            };
            return Err(ConfigError::new(message).hint(format!("{tags_in_use}; {listing}")));
        }
    }
    Ok(loaded)
}

fn apply_policy_overrides(config: &mut Config, overrides: &[String]) -> Result<(), ConfigError> {
    for item in overrides {
        let (name, action) = item
            .split_once('=')
            .ok_or_else(|| ConfigError::new(format!("--policy `{item}` must look like name=action")))?;
        let action = match action.trim() {
            "fail" => PolicyAction::Fail,
            "warn" => PolicyAction::Warn,
            "ignore" => PolicyAction::Ignore,
            other => {
                return Err(ConfigError::new(format!(
                    "unknown policy action `{other}` (use fail, warn or ignore)"
                )))
            }
        };
        match name.trim() {
            "unexpected_changes" => config.policy.unexpected_changes = action,
            "environment_errors" => config.policy.environment_errors = action,
            "inconclusive" => config.policy.inconclusive = action,
            other => {
                return Err(ConfigError::new(format!("unknown policy `{other}`"))
                    .hint("policies are unexpected_changes, environment_errors and inconclusive"))
            }
        }
    }
    Ok(())
}

fn git_info(pull_request: Option<u64>) -> Option<GitInfo> {
    let var = |name: &str| std::env::var(name).ok().filter(|v| !v.is_empty());
    let git_ref = var("GITHUB_REF");
    let from_ref = git_ref
        .as_deref()
        .and_then(|r| r.strip_prefix("refs/pull/"))
        .and_then(|r| r.split('/').next())
        .and_then(|n| n.parse().ok());
    let run_url = match (var("GITHUB_SERVER_URL"), var("GITHUB_REPOSITORY"), var("GITHUB_RUN_ID")) {
        (Some(server), Some(repo), Some(run)) => Some(format!("{server}/{repo}/actions/runs/{run}")),
        _ => None,
    };
    let info = GitInfo {
        repository: var("GITHUB_REPOSITORY"),
        git_ref: var("GITHUB_HEAD_REF").or(git_ref),
        pull_request: pull_request.or(from_ref),
        workflow_run_url: run_url,
    };
    (!info.is_empty()).then_some(info)
}

fn write_file(path: &Path, contents: &str) -> Result<(), String> {
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent).map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
    }
    std::fs::write(path, contents).map_err(|e| format!("cannot write {}: {e}", path.display()))
}

fn describe_sources(loaded: &Loaded, total: usize) -> String {
    let n = loaded.sources.len();
    format!("{total} from {n} source{}", if n == 1 { "" } else { "s" })
}

// ───────────────────────────── compare ─────────────────────────────

/// Resolves on Ctrl-C, and on SIGTERM where the platform has it.
async fn interrupted() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        match signal(SignalKind::terminate()) {
            Ok(mut terminate) => {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = terminate.recv() => {}
                }
            }
            Err(_) => {
                let _ = tokio::signal::ctrl_c().await;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

async fn compare(args: CompareArgs, color: ColorChoice, quiet: bool) -> i32 {
    let style = Style::detect(color, args.ci, quiet, args.json);
    let Project { mut config, unset } = match load_config(&args.source, "compare") {
        Ok(c) => c,
        Err(e) => {
            style.config_error(&e);
            return exit::CONFIG;
        }
    };
    // A variable is needed when a request that carries it is about to be sent, and not before.
    // A dry run sends nothing, but it says where each request would go: it needs the addresses.
    if !unset.is_empty() {
        let is_address = |variable: &project::Unset| ["baseline", "candidate"].iter().any(|name| variable.is_address_of(name));
        let needed: Vec<project::Unset> = unset
            .iter()
            .filter(|variable| !args.dry_run || is_address(variable))
            .cloned()
            .collect();
        if !needed.is_empty() {
            let error = project::unset_error(&config_file(&args.source), &needed);
            style.config_error(&if needed.iter().all(is_address) {
                error.hint(
                    "export the variable, give it a default with ${NAME:-default}, or pass the address with --baseline or --candidate",
                )
            } else {
                error
            });
            return exit::CONFIG;
        }
        style.caution(&format!(
            "{}. A dry run sends nothing and goes on without; a comparison stops until {} set",
            project::unset_message(&unset),
            if unset.len() == 1 { "it is" } else { "they are" }
        ));
    }
    if let Err(e) = config
        .require_urls()
        .and_then(|_| apply_policy_overrides(&mut config, &args.policy))
    {
        style.config_error(&e);
        return exit::CONFIG;
    }
    if let Some(rev) = args.baseline_revision.clone().filter(|r| !r.is_empty()) {
        config.environments.baseline.revision = Some(rev);
    }
    if let Some(rev) = args.candidate_revision.clone().filter(|r| !r.is_empty()) {
        config.environments.candidate.revision = Some(rev);
    }
    if let Some(n) = args.concurrency {
        config.execution.concurrency = n;
    }
    if let Some(ms) = args.timeout_ms {
        config.execution.timeout_ms = ms;
    }
    let token = std::env::var("PARITY_TOKEN").ok().filter(|t| !t.is_empty());
    if let Some(token) = &token {
        config.add_secret(token.clone());
    }
    if let Err(e) = config.validate() {
        style.config_error(&e);
        return exit::CONFIG;
    }

    let loaded = match sources::load(&config).and_then(|loaded| select(loaded, &args.source)) {
        Ok(l) => l,
        Err(e) => {
            style.config_error(&e);
            return exit::CONFIG;
        }
    };
    let scenarios: &[Scenario] = &loaded.scenarios;

    let redactor = match parity_engine::redact::Redactor::for_config(&config) {
        Ok(redactor) => redactor,
        Err(e) => {
            style.config_error(&e);
            return exit::CONFIG;
        }
    };
    // From here on nothing this process prints holds a secret the configuration names.
    ui::guard(redactor.clone());

    // Every file this run is asked to write is checked now, before the first request: a run
    // changes the environments, and its report must not be what turns out to be missing.
    let output = args.output.clone().unwrap_or_else(|| config.resolve_path(&config.report.output));
    {
        let mut targets = Vec::new();
        // A plan of what would be sent leaves the report of the last run where it is.
        if args.output.is_some() || !(args.dry_run && holds_a_run(&output)) {
            targets.push(match &args.output {
                Some(path) => outputs::Target::flag("--output", path),
                None => outputs::Target::configured(&config.report.output, &output),
            });
        }
        for (flag, path) in [
            ("--html", &args.html),
            ("--junit", &args.junit),
            ("--summary", &args.summary),
            ("--outputs", &args.outputs),
        ] {
            if let Some(path) = path {
                targets.push(outputs::Target::flag(flag, path));
            }
        }
        if let Err(e) = outputs::check(&targets) {
            style.config_error(&e);
            return exit::CONFIG;
        }
    }
    // `parity rules`, as it reaches this project and this report from here: the rules file is
    // beside the configuration, and the proposals are in the report.
    let rules_flags = format!(
        "{}{}",
        config_flag(args.source.config.as_deref()),
        args.output
            .as_deref()
            .map(|path| format!(" --report {}", typed(path)))
            .unwrap_or_default()
    );
    ui::rules_flags(&rules_flags);
    for warning in &loaded.warnings {
        style.caution(warning);
    }
    let env = &config.environments;
    ui::header(
        &style,
        &runner::display_url(&redactor, &env.baseline.url),
        &runner::display_url(&redactor, &env.candidate.url),
        env.baseline.revision.as_deref(),
        env.candidate.revision.as_deref(),
        &format!(
            "{} · seed {} · concurrency {}{}",
            describe_sources(&loaded, scenarios.len()),
            config.generation.seed,
            config.execution.concurrency,
            if args.dry_run { " · dry run" } else { "" }
        ),
    );
    if !args.dry_run && runner::same_environment(&env.baseline, &env.candidate) {
        // The report says so too, and such a run never passes.
        style.caution("baseline and candidate are the same environment (same address, headers, credentials): every answer will be compared with another from the same place, which says nothing about a candidate, and workflows that create data will collide with themselves");
    }

    let transport = match HttpTransport::new(HttpOptions {
        timeout: Duration::from_millis(config.execution.timeout_ms),
        baseline_timeout: env.baseline.timeout_ms.map(Duration::from_millis),
        candidate_timeout: env.candidate.timeout_ms.map(Duration::from_millis),
        max_response_bytes: config.execution.max_response_bytes,
        connect_retries: config.execution.retries,
    }) {
        Ok(t) => t,
        Err(e) => {
            style.error(&e, None);
            return exit::CONFIG;
        }
    };

    // Ctrl-C — and SIGTERM, which is what a CI runner sends when a job is cancelled or times
    // out — cancel cleanly: teardown still runs and the report is still written. A second
    // signal exits immediately.
    let cancel = CancellationToken::new();
    {
        let cancel = cancel.clone();
        tokio::spawn(async move {
            interrupted().await;
            ui::err("\ncancelling — finishing teardown (interrupt again to abort)");
            cancel.cancel();
            interrupted().await;
            std::process::exit(exit::CANCELLED);
        });
    }

    // Where the progress line cannot be drawn (a pipe, a file, a CI log), a run that takes
    // long still says that it is running: a plain line on standard error, every ten seconds.
    let finished = std::sync::Arc::new(AtomicUsize::new(0));
    let still_running = (!style.interactive && !style.quiet && !args.dry_run).then(|| {
        let (finished, total) = (finished.clone(), scenarios.len());
        tokio::spawn(async move {
            let started = tokio::time::Instant::now();
            let mut every = tokio::time::interval_at(started + STILL_RUNNING, STILL_RUNNING);
            loop {
                every.tick().await;
                ui::err(&ui::guarded(&format!(
                    "  … {} of {} finished after {}s",
                    finished.load(Ordering::Relaxed),
                    count(total, "scenario", "scenarios"),
                    started.elapsed().as_secs()
                )));
            }
        })
    });
    let (changed, errors) = (AtomicUsize::new(0), AtomicUsize::new(0));
    let on_event = |event: Event| {
        if let Event::ScenarioFinished {
            completed, total, outcome, ..
        } = event
        {
            finished.store(completed, Ordering::Relaxed);
            match outcome {
                Outcome::Changed => {
                    changed.fetch_add(1, Ordering::Relaxed);
                }
                Outcome::Error => {
                    errors.fetch_add(1, Ordering::Relaxed);
                }
                _ => {}
            }
            style.progress(&format!(
                "  {}  {}",
                style.dim(&format!("{completed}/{total}")),
                style.dim(&format!(
                    "{} changed · {} errors",
                    changed.load(Ordering::Relaxed),
                    errors.load(Ordering::Relaxed)
                ))
            ));
        }
    };
    let options = RunOptions {
        dry_run: args.dry_run,
        allow_mutations: args.allow_mutations,
        nonce: args.nonce.clone(),
        git: git_info(args.pull_request),
    };
    let outcome = runner::run(&config, scenarios, &transport, &options, &cancel, &on_event).await;
    if let Some(still_running) = still_running {
        still_running.abort();
    }
    let mut report = match outcome {
        Ok(r) => r,
        Err(e) => {
            style.clear_progress();
            style.config_error(&e);
            // A report that could not be checked for secrets is not written, in any form:
            // that is a run that failed, not a configuration to correct.
            return if e.message.starts_with(parity_engine::redact::SEAL_FAILED) {
                exit::ENVIRONMENT
            } else {
                exit::CONFIG
            };
        }
    };
    style.clear_progress();
    // Which build produced the report: the same words `parity --version` prints.
    report.run.tool.revision = Some(REVISION.to_string());

    ui::print_report(&style, &report, args.verbose, ui::Reading::Run);

    // Artefacts.
    // The report of a run is what `parity rules` and `parity report` read. A plan of what
    // would be sent, or a run that selected nothing, does not take its place unless told
    // where to write with --output.
    let kept = args.output.is_none() && (report.run.dry_run || report.scenarios.is_empty()) && holds_a_run(&output);
    let json = serde_json::to_string_pretty(&report).unwrap_or_default();
    let mut written = Vec::new();
    let mut failed = false;
    let mut save = |path: &Path, contents: &str, label: &str| match write_file(path, contents) {
        Ok(()) => written.push(format!("{label}  {}", path.display().to_string().trim_start_matches("./"))),
        Err(e) => {
            style.error(&e, None);
            failed = true;
        }
    };
    if !kept {
        save(&output, &json, "report ");
    }
    if let Some(path) = &args.html {
        save(path, &render::html(&report), "html   ");
    }
    if let Some(path) = &args.junit {
        save(path, &render::junit(&report), "junit  ");
    }
    if let Some(path) = &args.summary {
        let markdown = render::markdown(&report);
        // The GitHub job summary file is shared by every step: append, never truncate.
        let result = std::fs::OpenOptions::new().create(true).append(true).open(path).and_then(|mut f| {
            use std::io::Write;
            f.write_all(markdown.as_bytes())
        });
        match result {
            Ok(()) => written.push(format!("summary  {}", path.display())),
            Err(e) => {
                style.error(&format!("cannot write {}: {e}", path.display()), None);
                failed = true;
            }
        }
    }
    if let Some(path) = &args.outputs {
        let s = &report.summary;
        let lines = format!(
            "verdict={}\nexit_code={}\ntotal={}\nunchanged={}\nchanged={}\nerrors={}\ninconclusive={}\nskipped={}\nrun_id={}\nreport={}\n",
            if report.policy.exit_code == exit::PASS { "pass" } else { "fail" },
            report.policy.exit_code,
            s.total,
            s.unchanged,
            s.changed,
            s.errors,
            s.inconclusive,
            s.skipped,
            report.run.id,
            if kept { String::new() } else { output.display().to_string() }
        );
        let result = std::fs::OpenOptions::new().create(true).append(true).open(path).and_then(|mut f| {
            use std::io::Write;
            f.write_all(lines.as_bytes())
        });
        if let Err(e) = result {
            style.error(&format!("cannot write {}: {e}", path.display()), None);
            failed = true;
        }
    }
    if !style.quiet {
        style.line("");
        for line in &written {
            style.line(&format!("  {}", style.dim(line)));
        }
        if kept {
            style.line(&format!(
                "  {}",
                style.dim(&format!(
                    "report   not written: {} holds the report of the last run and was left as it is (--output FILE writes this one)",
                    output.display().to_string().trim_start_matches("./")
                ))
            ));
        }
        // What is named here reads the report that was just written, wherever that is: the
        // commands work as printed, from the directory this one was run in.
        let named = match plain(&output) {
            path if path == DEFAULT_REPORT => String::new(),
            path => format!(" {}", typed(Path::new(&path))),
        };
        // A run in which an environment never answered has nothing to look at.
        let unanswered = render::unanswered(&report).is_some();
        let viewed = args.html.is_none() && !args.ci && !args.dry_run && !kept && !unanswered;
        if viewed {
            style.line(&format!("  {}", style.dim(&format!("view     parity report{named} --open"))));
        }
        // (The flags `parity rules` needs here are added to every line that names it.)
        if !rules_flags.is_empty() && !report.suggestions.is_empty() && !kept {
            style.line(&format!("  {}", style.dim("rules    parity rules")));
        }
        // What to do next: the last thing on the screen.
        let shown = match (&args.html, viewed) {
            (_, true) => "view".to_string(),
            (Some(html), _) => plain(html),
            _ => "the report".to_string(),
        };
        if let Some(next) = ui::next_steps(&report, &shown, &plain(&config_file(&args.source))) {
            style.line(&format!(
                "  {}",
                style.dim(&format!("next     {}", ui::wrapped(&next, 91, "           ")))
            ));
        }
        style.line("");
    }
    if args.ci && std::env::var("GITHUB_ACTIONS").as_deref() == Ok("true") {
        ui::github_annotations(&report);
    }
    if args.json {
        // The report on standard output is one of the outputs that were asked for.
        if let Err(e) = ui::data(&json, true) {
            style.error(&e, None);
            failed = true;
        }
    }

    if args.upload && !args.dry_run {
        let level = args.upload_data.unwrap_or(config.report.upload);
        match &token {
            None => style.warn(
                "--upload was requested but PARITY_TOKEN is not set; the report was not uploaded (expected for pull requests from forks)",
            ),
            Some(token) => match upload::upload(&report, level, &args.api_url, token).await {
                Ok(done) => {
                    style.say(&format!(
                        "  {}",
                        style.dim(&format!(
                            "uploaded {}{}",
                            done.run_url.unwrap_or_default(),
                            if done.duplicate { " (already present)" } else { "" }
                        ))
                    ));
                    style.say(&format!("  {}", style.dim(sent(level))));
                }
                // An upload problem is not a behavioural result and must not change the verdict.
                Err(e) => style.warn(&format!("upload failed: {e}")),
            },
        }
    }

    // An output that was asked for and is not there is exit 3, whatever the comparison found:
    // what reads the outputs afterwards must not take the run for one that left them. What
    // the comparison found is said beside it. A cancelled run stays a cancelled run.
    if failed && report.policy.exit_code != exit::CANCELLED {
        style.hint(&format!(
            "the comparison itself ended with exit code {} ({}); this run exits {} because an output that was asked for was not written",
            report.policy.exit_code,
            ui::exit_meaning(report.policy.exit_code),
            exit::CONFIG
        ));
        return exit::CONFIG;
    }
    report.policy.exit_code
}

// ───────────────────────────── validate ─────────────────────────────

fn validate(args: ValidateArgs, color: ColorChoice, quiet: bool) -> i32 {
    let style = Style::detect(color, false, quiet, args.json);
    let Project { config, unset } = match load_config(&args.source, "validate") {
        Ok(c) => c,
        Err(e) => {
            style.config_error(&e);
            return exit::CONFIG;
        }
    };
    let loaded = match sources::load(&config).and_then(|loaded| select(loaded, &args.source)) {
        Ok(l) => l,
        Err(e) => {
            style.config_error(&e);
            return exit::CONFIG;
        }
    };
    if let Err(e) = config.state.check() {
        style.config_error(&e);
        return exit::CONFIG;
    }
    let mut warnings = loaded.warnings.clone();
    // Checking a configuration sends nothing, so it does not need the values. It says which
    // are missing, because the comparison will.
    if !unset.is_empty() {
        let (it_is, it) = if unset.len() == 1 { ("it is", "it") } else { ("they are", "them") };
        warnings.push(format!(
            "{}. `parity compare{}` stops until {it_is} set{}",
            project::unset_message(&unset),
            source_flags(&args.source),
            if unset.iter().any(project::Unset::beyond_environments) {
                format!("; the fingerprint shown is of the configuration without {it}")
            } else {
                String::new()
            }
        ));
    }
    if config.state.is_empty() && loaded.scenarios.iter().any(|s| s.is_mutating()) {
        warnings.push(
            "scenarios change state and no `state` section resets, seeds or verifies it; if the two environments hold different data, differences can come from the data rather than the code"
                .to_string(),
        );
    }
    let env = &config.environments;
    for (name, e) in [("baseline", &env.baseline), ("candidate", &env.candidate)] {
        // An address taken from a variable that is not set is configured; that was said above.
        if e.url.trim().is_empty() && !unset.iter().any(|variable| variable.is_address_of(name)) {
            warnings.push(format!(
                "no URL configured for the {name} environment (pass --{name} when comparing)"
            ));
        }
    }
    let mutating = loaded.scenarios.iter().filter(|s| s.is_mutating()).count();
    let blocked: Vec<&str> = [("baseline", &env.baseline), ("candidate", &env.candidate)]
        .iter()
        .filter(|(_, e)| !e.url.trim().is_empty() && !e.mutations_allowed())
        .map(|(n, _)| *n)
        .collect();
    if mutating > 0 && !blocked.is_empty() {
        warnings.push(format!(
            "{} mutating requests, which are not authorised for the {} environment; they will be skipped unless you set `allow_mutations: true` there",
            count(mutating, "scenario sends", "scenarios send"),
            blocked.join(" and ")
        ));
    }

    if args.json {
        let doc = serde_json::json!({
            "valid": true,
            "scenarios": loaded.scenarios.len(),
            "mutating": mutating,
            "config_fingerprint": runner::config_fingerprint(&config),
            "sources": loaded.sources.iter().map(|s| serde_json::json!({"kind": s.kind, "label": s.label, "scenarios": s.scenarios})).collect::<Vec<_>>(),
            "warnings": warnings,
            "unset_variables": unset.iter().map(|variable| serde_json::json!({"name": variable.name, "used_by": variable.used_by})).collect::<Vec<_>>(),
            "ids": if args.list { loaded.scenarios.iter().map(|s| s.id.clone()).collect::<Vec<_>>() } else { Vec::new() },
        });
        return match ui::data(&ui::guarded(&serde_json::to_string_pretty(&doc).unwrap_or_default()), true) {
            Ok(()) => exit::PASS,
            Err(e) => {
                style.error(&e, None);
                exit::CONFIG
            }
        };
    }

    // Quiet: the outcome on one line, with a count of what is not printed beside it.
    if style.quiet {
        style.line(&format!(
            "  {} configuration is valid · {} ({} mutating){}",
            style.green("✓"),
            count(loaded.scenarios.len(), "scenario", "scenarios"),
            mutating,
            if warnings.is_empty() {
                String::new()
            } else {
                format!(" · {} (not shown with -q)", count(warnings.len(), "warning", "warnings"))
            }
        ));
        if args.list {
            for s in &loaded.scenarios {
                style.line(&format!("  {}  {}", s.id, style.dim(&s.name)));
            }
        }
        return exit::PASS;
    }
    style.line("");
    style.line(&format!("  {} configuration is valid", style.green("✓")));
    for source in &loaded.sources {
        let kind = format!("{:?}", source.kind).to_lowercase();
        style.line(&format!(
            "  {} {:<9} {}  {}",
            style.green("✓"),
            kind,
            source.label,
            style.dim(&count(source.scenarios, "scenario", "scenarios"))
        ));
    }
    style.line("");
    style.line(&format!(
        "  {} selected ({} mutating) · seed {} · {}",
        count(loaded.scenarios.len(), "scenario", "scenarios"),
        mutating,
        config.generation.seed,
        style.dim(&runner::config_fingerprint(&config).chars().take(19).collect::<String>())
    ));
    if args.list {
        style.line("");
        for s in &loaded.scenarios {
            style.line(&format!("  {}  {}", s.id, style.dim(&s.name)));
        }
    }
    style.line("");
    for warning in &warnings {
        style.warn(warning);
    }
    exit::PASS
}

// ───────────────────────────── report / upload ─────────────────────────────

fn read_report(path: &Path, style: &Style) -> Result<Report, i32> {
    let text = std::fs::read_to_string(path).map_err(|e| {
        style.error(
            &format!("cannot read {}: {e}", path.display()),
            Some("run `parity compare` first, or name the report: parity report FILE"),
        );
        exit::CONFIG
    })?;
    Report::from_json(&text).map_err(|e| {
        style.error(&format!("{}: {e}", path.display()), None);
        exit::CONFIG
    })
}

fn report(args: ReportArgs, color: ColorChoice, quiet: bool) -> i32 {
    let style = Style::detect(color, false, quiet, false);
    let report = match read_report(&args.file, &style) {
        Ok(r) => r,
        Err(code) => return code,
    };
    let done = if args.exit_code { report.policy.exit_code } else { exit::PASS };
    // What this report proposes is decided with `parity rules`, typed for where the report is.
    ui::rules_flags(&rules_flags_for(&args.file));

    if args.open {
        let path = args.output.clone().unwrap_or_else(|| args.file.with_extension("html"));
        if let Err(e) = write_file(&path, &render::html(&report)) {
            style.error(&e, None);
            return exit::CONFIG;
        }
        style.say(&format!("  {} {}", style.dim("html"), path.display()));
        let opener = if cfg!(target_os = "macos") {
            "open"
        } else if cfg!(target_os = "windows") {
            "explorer"
        } else {
            "xdg-open"
        };
        if std::process::Command::new(opener).arg(&path).status().is_err() {
            style.warn(&format!("could not launch a browser; open {} yourself", path.display()));
        }
        return done;
    }

    let rendered = match args.format {
        ReportFormat::Pretty => {
            if let Some(path) = &args.output {
                style.error(
                    &format!("--output {} needs --format markdown, junit, html or json", path.display()),
                    None,
                );
                return exit::CONFIG;
            }
            let env = &report.run;
            ui::header(
                &style,
                &env.baseline.url,
                &env.candidate.url,
                env.baseline.revision.as_deref(),
                env.candidate.revision.as_deref(),
                &format!("{} · seed {} · {}", report.summary.total, env.seed, env.started_at),
            );
            ui::print_report(
                &style,
                &report,
                args.verbose,
                ui::Reading::Report {
                    exits_as_run: args.exit_code,
                },
            );
            style.say("");
            return done;
        }
        ReportFormat::Markdown => render::markdown(&report),
        ReportFormat::Junit => render::junit(&report),
        ReportFormat::Html => render::html(&report),
        ReportFormat::Json => serde_json::to_string_pretty(&report).unwrap_or_default(),
    };
    match &args.output {
        Some(path) => {
            if let Err(e) = write_file(path, &rendered) {
                style.error(&e, None);
                return exit::CONFIG;
            }
        }
        None => {
            if let Err(e) = ui::data(&rendered, true) {
                style.error(&e, None);
                return exit::CONFIG;
            }
        }
    }
    done
}

async fn upload_command(args: UploadArgs, color: ColorChoice, quiet: bool) -> i32 {
    let style = Style::detect(color, false, quiet, false);
    let report = match read_report(&args.file, &style) {
        Ok(r) => r,
        Err(code) => return code,
    };
    let Some(token) = std::env::var("PARITY_TOKEN").ok().filter(|t| !t.is_empty()) else {
        style.error(
            "PARITY_TOKEN is not set",
            Some("create a project token in the workspace under Settings → Tokens and export it as PARITY_TOKEN"),
        );
        return exit::CONFIG;
    };
    match upload::upload(&report, args.upload_data, &args.api_url, &token).await {
        Ok(done) => {
            style.say(&format!("  {}", style.dim(sent(args.upload_data))));
            style.say(&format!(
                "  {} uploaded {}{}",
                style.green("✓"),
                done.run_url.unwrap_or_else(|| report.run.id.clone()),
                if done.duplicate {
                    style.dim(" (already present)")
                } else {
                    String::new()
                }
            ));
            exit::PASS
        }
        Err(e) => {
            style.error(&e, None);
            exit::ENVIRONMENT
        }
    }
}
