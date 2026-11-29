use clap::{Args, Subcommand};
use parity_engine::config::{Config, DEFAULT_CONFIG_FILE};
use parity_engine::recipe::{compare, prove, recording, Frozen};
use parity_engine::redact::Redactor;
use parity_engine::report::exit;
use parity_engine::transport::{HttpOptions, HttpTransport};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Args)]
pub struct RecipeArgs {
    #[command(subcommand)]
    action: Action,
    /// Project environments, credentials and execution settings
    #[arg(long, short, global=true, env="PARITY_CONFIG", default_value=DEFAULT_CONFIG_FILE)]
    config: PathBuf,
}

#[derive(Args)]
struct InventoryCapture {
    /// One data-owner-designated complete, read-only inventory HAR from the same demonstration
    #[arg(long, requires = "recording", conflicts_with = "context")]
    complete_inventory: Option<PathBuf>,
    /// Pointer to a terminal paging marker. Each must stay absent, null or false exactly as captured
    #[arg(long, requires = "complete_inventory")]
    page_end: Vec<String>,
}

impl InventoryCapture {
    fn context(&self, journey: &[u8], file: Option<&Path>, redactor: &Redactor) -> Result<Option<Vec<u8>>, Error> {
        if let Some(path) = &self.complete_inventory {
            recording::inventory_from_capture(journey, &read(path)?, &self.page_end, redactor)
                .map(Some)
                .map_err(|s| (exit::INCONCLUSIVE, s.into()))
        } else {
            file.map(read).transpose()
        }
    }
}

#[derive(Subcommand)]
enum Action {
    /// Plan a transition from a collection export and business goal, run it on baseline, and freeze the proven recipe
    Learn {
        #[arg(long, requires = "goal", conflicts_with = "recording", required_unless_present = "recording")]
        schema: Option<PathBuf>,
        #[arg(long, requires = "schema", conflicts_with = "recording")]
        goal: Option<PathBuf>,
        /// A synthetic single-origin HAR with successful writes and independent JSON item reads
        #[arg(long)]
        recording: Option<PathBuf>,
        /// Native collection metadata or an exported table/foreign-key catalog for cross-resource bindings
        #[arg(long, requires = "recording")]
        context: Option<PathBuf>,
        #[command(flatten)]
        inventory: InventoryCapture,
        /// Local JSON nominations of extra business fields on recorded GETs. Learning requires stable independent readbacks.
        #[arg(long, requires = "recording")]
        hypotheses: Option<PathBuf>,
        /// New recipe file. Learning leaves a test record on the baseline.
        #[arg(long)]
        recipe: PathBuf,
    },
    /// Inspect an offline workflow proposal, including writes, subject checks and observed fields
    Inspect {
        #[arg(long)]
        recording: PathBuf,
        #[arg(long)]
        context: Option<PathBuf>,
        #[command(flatten)]
        inventory: InventoryCapture,
        /// Local JSON file of proposed additional observable fields.
        #[arg(long)]
        hypotheses: Option<PathBuf>,
        /// Print candidate changed-field names and types without field values or request URLs.
        #[arg(long,conflicts_with_all=["context","hypotheses","complete_inventory"])]
        objective_fields: bool,
    },
    /// Verify the frozen contract on two restored copies and report the outcome
    Compare {
        #[arg(long)]
        recipe: PathBuf,
        /// Return inconclusive for a repeatable uncontracted endpoint divergence from an equivalent starting value.
        #[arg(long)]
        strict_observations: bool,
        /// Print the machine-readable report with both sides' observations
        #[arg(long)]
        json: bool,
    },
}

type Error = (i32, String);
fn config_error(message: &str) -> Error {
    (exit::CONFIG, message.to_owned())
}

fn read(path: &Path) -> Result<Vec<u8>, Error> {
    const MAX: u64 = 4 * 1024 * 1024;
    let f = fs::File::open(path).map_err(|_| config_error("Cannot open the specified input file."))?;
    let mut bytes = Vec::new();
    f.take(MAX + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| config_error("Could not read the specified input file."))?;
    if bytes.len() as u64 > MAX {
        return Err(config_error("Input exceeds the 4 MiB recipe limit."));
    }
    Ok(bytes)
}

// Publish a complete file once. A concurrent learner cannot replace another verified recipe.
fn publish(path: &Path, bytes: &[u8]) -> Result<(), Error> {
    let tmp = path.with_file_name(format!(".parity-recipe-{}.tmp", std::process::id()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&tmp)
        .map_err(|_| config_error("Cannot stage the recipe beside its destination."))?;
    let result = file
        .write_all(bytes)
        .and_then(|_| file.sync_all())
        .and_then(|_| fs::hard_link(&tmp, path));
    drop(file);
    let _ = fs::remove_file(tmp);
    result.map_err(|_| config_error("Could not publish the recipe at a new path. Restore the baseline before retrying."))
}

async fn execute(args: RecipeArgs) -> Result<i32, Error> {
    if let Action::Inspect {
        recording,
        context,
        inventory,
        hypotheses,
        objective_fields,
    } = &args.action
    {
        let redactor = if args.config.exists() {
            let cfg = Config::load(&args.config).map_err(|_| config_error("Unable to load project redaction settings."))?;
            Redactor::new(&cfg.redaction, &cfg.secrets)
        } else {
            Redactor::new(&Default::default(), &[])
        }
        .map_err(|_| config_error("Invalid redaction settings."))?;
        let bytes = read(recording)?;
        if *objective_fields {
            let fields = recording::objective_candidates(&bytes, &redactor).map_err(|s| (exit::INCONCLUSIVE, s.to_owned()))?;
            println!("{}", serde_json::to_string_pretty(&fields).unwrap());
            return Ok(exit::PASS);
        }
        let journey = read(recording)?;
        let context = inventory.context(&journey, context.as_deref(), &redactor)?;
        let plan = recording::propose_with_hypotheses(
            &journey,
            context.as_deref(),
            hypotheses.as_deref().map(read).transpose()?.as_deref(),
            &redactor,
        )
        .map_err(|s| (exit::INCONCLUSIVE, s.into()))?;
        println!("Proposed workflow, pending baseline verification.\n{}", plan.description());
        return Ok(exit::PASS);
    }
    let config = Config::load(&args.config)
        .map_err(|_| config_error("Unable to load the project configuration. Check the file and credential environment variables."))?;
    let redactor = Redactor::new(&config.redaction, &config.secrets).map_err(|_| config_error("Invalid project redaction settings."))?;
    let transport = HttpTransport::new(HttpOptions {
        timeout: Duration::from_millis(config.execution.timeout_ms),
        baseline_timeout: config.environments.baseline.timeout_ms.map(Duration::from_millis),
        candidate_timeout: config.environments.candidate.timeout_ms.map(Duration::from_millis),
        max_response_bytes: config.execution.max_response_bytes,
        connect_retries: config.execution.retries,
    })
    .map_err(|_| config_error("Could not initialize HTTP transport."))?;
    match args.action {
        Action::Inspect { .. } => unreachable!(),
        Action::Learn {
            schema,
            goal,
            recording,
            context,
            inventory,
            hypotheses,
            recipe,
        } => {
            if recipe
                .try_exists()
                .map_err(|_| config_error("Cannot inspect recipe destination."))?
            {
                return Err(config_error("Recipe already exists. Use it for comparison or select a new path."));
            }
            let contents = if let Some(path) = recording {
                let journey = read(&path)?;
                let context = inventory.context(&journey, context.as_deref(), &redactor)?;
                let frozen = recording::learn_with_hypotheses(
                    &config,
                    &transport,
                    &journey,
                    context.as_deref(),
                    hypotheses.as_deref().map(read).transpose()?.as_deref(),
                    &redactor,
                )
                .await?;
                serde_json::to_vec_pretty(&frozen).unwrap()
            } else {
                let frozen = prove(&config, &transport, &read(&schema.unwrap())?, &read(&goal.unwrap())?, &redactor).await?;
                serde_json::to_vec_pretty(&frozen).unwrap()
            };
            publish(&recipe, &contents)?;
            println!("Baseline transition verified and recipe saved. Restore the baseline before comparing.");
            Ok(exit::PASS)
        }
        Action::Compare {
            recipe,
            json,
            strict_observations,
        } => {
            let bytes = read(&recipe)?;
            let version: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| config_error("Invalid recipe JSON."))?;
            if version["version"]
                .as_str()
                .is_some_and(|v| v.starts_with("parity.recorded-transition/"))
            {
                let frozen = recording::Frozen::open(&bytes, &redactor).map_err(config_error)?;
                if strict_observations && !frozen.tracks_unverified_observations() {
                    return Err(config_error("Relearn this recipe to check observations outside the contract."));
                }
                let mut report = recording::compare(&config, &transport, &frozen).await.map_err(config_error)?;
                if strict_observations {
                    report.require_consistent_observations().map_err(config_error)?;
                }
                if json {
                    println!("{}", serde_json::to_string_pretty(&report).unwrap());
                } else {
                    println!("{report}");
                }
                return Ok(report.outcome.code());
            }
            if strict_observations {
                return Err(config_error(
                    "Strict observation checking requires a newly learned recorded recipe.",
                ));
            }
            let frozen = Frozen::open(&bytes, &redactor).map_err(config_error)?;
            let report = compare(&config, &transport, &frozen, &redactor).await.map_err(config_error)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&report).unwrap());
            } else {
                println!("{report}");
            }
            Ok(report.outcome.code())
        }
    }
}

pub async fn run(args: RecipeArgs) -> i32 {
    match execute(args).await {
        Ok(code) => code,
        Err((code, message)) => {
            eprintln!("{message}");
            code
        }
    }
}
