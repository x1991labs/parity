//! `explore`: the measurements of experiment EX-1.
//!
//!     explore table                      the saved round 1 reports, restated by the ledger
//!     explore nominate                   what the nomination rules name for round 1's 25 failing reads
//!     explore before --suite --bin B     the previous engine on the synthetic suite, over loopback
//!     explore after --suite              the probe on the synthetic suite, in process
//!     explore before --dir D --name N --bin B    the previous engine on a target directory
//!     explore after --dir D --name N             the probe on a target directory
//!     explore summary                    before and after, side by side, from the saved ledgers
//!     explore twenty-five                round 1's 25 failing reads, from the ledgers of a live run
//!
//! Every subcommand takes `--out DIR` (default `results`) and writes JSON there.

use indexmap::IndexMap;
use parity_explore::bench::{collide::Collide, hostile::Hostile, nest::Nest, perenv::PerEnv, score, standin, Api, Score, Seen};
use parity_explore::candidates::Rungs;
use parity_explore::harness::{self, Run};
use parity_explore::ledger::{self, Class, Controls, Counts, Ledger, Provenance};
use parity_explore::probe::Limits;
use parity_explore::serve;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

struct Args {
    command: String,
    flags: BTreeMap<String, Vec<String>>,
}

impl Args {
    fn parse() -> Args {
        let mut raw = std::env::args().skip(1);
        let command = raw.next().unwrap_or_else(|| "help".to_string());
        let mut flags: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut current: Option<String> = None;
        for word in raw {
            match word.strip_prefix("--") {
                Some(name) => {
                    flags.entry(name.to_string()).or_default();
                    current = Some(name.to_string());
                }
                None => {
                    if let Some(name) = &current {
                        flags.entry(name.clone()).or_default().push(word);
                    }
                }
            }
        }
        Args { command, flags }
    }

    fn has(&self, name: &str) -> bool {
        self.flags.contains_key(name)
    }

    fn one(&self, name: &str) -> Option<String> {
        self.flags.get(name).and_then(|values| values.first().cloned())
    }

    fn path(&self, name: &str, default: &str) -> PathBuf {
        PathBuf::from(self.one(name).unwrap_or_else(|| default.to_string()))
    }

    fn environment(&self) -> Vec<(String, String)> {
        self.flags
            .get("env")
            .into_iter()
            .flatten()
            .filter_map(|pair| pair.split_once('=').map(|(k, v)| (k.to_string(), v.to_string())))
            .collect()
    }
}

#[derive(Serialize)]
struct Output<'a> {
    target: &'a str,
    engine: &'a str,
    /// Counts over every read operation of the description, by number of path parameters.
    reads: IndexMap<String, Counts>,
    wall_ms: u128,
    #[serde(skip_serializing_if = "Option::is_none")]
    score: Option<&'a Score>,
    #[serde(skip_serializing_if = "Option::is_none")]
    server_log: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    recipes: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    extra: Option<Value>,
    ledger: &'a Ledger,
}

fn write(out: &Path, name: &str, value: &impl Serialize) {
    std::fs::create_dir_all(out).expect("the output directory");
    let file = out.join(name);
    let mut text = serde_json::to_string_pretty(value).expect("JSON");
    text.push('\n');
    std::fs::write(&file, text).unwrap_or_else(|e| panic!("{}: {e}", file.display()));
}

fn log_counts(seen: &[Seen]) -> Value {
    let count = |side: &str| seen.iter().filter(|s| s.side == side).count();
    // Every distinct address the installations received, with how often. The synthetic
    // suite holds no real data, so the addresses can be written out.
    let mut addresses: BTreeMap<String, usize> = BTreeMap::new();
    for request in seen {
        let path = url::Url::parse(&request.url).map(|u| u.path().to_string()).unwrap_or_else(|_| request.url.split('?').next().unwrap_or_default().to_string());
        *addresses.entry(format!("{} {} {path}", request.side, request.method)).or_default() += 1;
    }
    json!({
        "addresses_received": addresses,
        "requests_seen": { "baseline": count("baseline"), "candidate": count("candidate") },
        "non_get_seen": seen.iter().filter(|s| s.method != "GET").count(),
        "outside_seen": seen.iter().filter(|s| !s.inside).count(),
    })
}

/// How many of `ledgers` are the same: first with the side-effect lines left out, then with
/// them. Each is the size of the largest group of identical ledgers, so that one odd run
/// counts as one and not as every other run differing from it.
fn repeatability(ledgers: &[Ledger]) -> (usize, usize) {
    let largest = |texts: Vec<String>| {
        let mut groups: BTreeMap<String, usize> = BTreeMap::new();
        for text in texts {
            *groups.entry(text).or_default() += 1;
        }
        groups.values().copied().max().unwrap_or(0)
    };
    (
        largest(ledgers.iter().map(Ledger::identity).collect()),
        largest(ledgers.iter().map(|ledger| serde_json::to_string(ledger).expect("JSON")).collect()),
    )
}

fn score_json(score: &Score) -> Value {
    let (hit, of) = score.recall_total();
    json!({
        "recall": format!("{hit} of {of}"),
        "recall_by_depth": score.recall,
        "verified_on_a_binding_nothing_corroborates_counted_apart": score.apart_total(),
        "apart_by_depth": score.apart,
        "precision_by_tier": score.precision,
        "wrong": score.wrong,
        "wrong_in_tiers_a_and_b": score.wrong_in_tiers_a_and_b(),
        "fabricated": score.fabricated,
        "uncorroborated_on_an_unreachable_read": score.uncorroborated_unreachable,
        "missed": score.missed,
    })
}

fn line(label: &str, counts: &IndexMap<String, Counts>, pick: impl Fn(&Counts) -> usize) -> String {
    let cell = |bucket: &str| {
        let c = &counts[bucket];
        format!("{} of {}", pick(c), c.total)
    };
    format!("| {label} | {} | {} | {} | {} |", cell("0"), cell("1"), cell("2+"), cell("all"))
}

fn print_counts(title: &str, counts: &IndexMap<String, Counts>, probe: bool) {
    println!("\n{title}\n");
    println!("| Read operations, by path parameters | 0 | 1 | 2 or more | all |");
    println!("|---|---|---|---|---|");
    if !probe {
        println!("{}", line("raw count: both statuses below 400", counts, |c| c.raw_success));
        println!("{}", line("— of those, a type constant stood in the path", counts, |c| c.raw_success_with_constant));
    }
    println!("{}", line("**verified in both, every binding declared or corroborated**", counts, |c| c.verified));
    println!("{}", line("verified in both on a binding nothing corroborates (apart)", counts, |c| c.verified_uncorroborated));
    println!("{}", line("verified in the baseline only", counts, |c| c.baseline_only));
    if !probe {
        println!("{}", line("verified in the candidate only", counts, |c| c.candidate_only));
        println!("{}", line("answered a type constant (guessed input)", counts, |c| c.guessed_input));
        println!("{}", line("answered a value with no provenance in the evidence", counts, |c| c.unverified_input));
    }
    println!("{}", line("reached empty", counts, |c| c.reached_empty));
    println!("{}", line("a 2xx that is not as promised", counts, |c| c.not_as_promised));
    println!("{}", line("not told apart from the answer at an absent address", counts, |c| c.undistinguished));
    println!("{}", line("as promised, with no answer at an absent address in the evidence", counts, |c| c.no_control));
    let mut reasons: Vec<&String> = counts["all"].unexercised.keys().collect();
    reasons.sort();
    for reason in reasons {
        println!("{}", line(&format!("unexercised: {reason}"), counts, |c| c.unexercised.get(reason).copied().unwrap_or(0)));
    }
}

fn synthetic(seed: u64) -> Vec<(String, Arc<dyn AnyApi>)> {
    vec![
        ("nest".to_string(), Arc::new(Holder(Arc::new(Nest::new(seed)))) as Arc<dyn AnyApi>),
        ("perenv".to_string(), Arc::new(Holder(Arc::new(PerEnv::new(seed))))),
        ("hostile".to_string(), Arc::new(Holder(Arc::new(Hostile::new())))),
        ("collide".to_string(), Arc::new(Holder(Arc::new(Collide::new(seed))))),
    ]
}

/// The suite, behind one type, so a loop can run every API.
trait AnyApi: Send + Sync {
    fn after(&self, rungs: Rungs, limits: Limits) -> (Run, Score);
    fn before<'a>(&'a self, binary: &'a Path, engine: &'a str) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(Ledger, Score, u128, Value), String>> + 'a>>;
}

struct Holder<A: Api>(Arc<A>);

impl<A: Api> AnyApi for Holder<A> {
    fn after(&self, rungs: Rungs, limits: Limits) -> (Run, Score) {
        let truth = self.0.truth();
        let run = harness::run_in_process(self.0.clone(), rungs, limits);
        let score = score(&truth, &run.ledger);
        (run, score)
    }

    fn before<'a>(&'a self, binary: &'a Path, engine: &'a str) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(Ledger, Score, u128, Value), String>> + 'a>> {
        Box::pin(async move {
            let served = serve::serve(self.0.clone()).await.map_err(|e| e.to_string())?;
            let dir = harness::scratch(&format!("{}-before", self.0.name()));
            harness::write_target(&self.0, &dir, &served.baseline, &served.candidate).map_err(|e| e.to_string())?;
            let target = harness::load(&dir, &self.0.name(), &|_| None)?;
            let result = harness::before(&target, binary, harness::http()?, &[], engine).await;
            let seen = served.log.lock().unwrap().clone();
            served.stop();
            let _ = std::fs::remove_dir_all(&dir);
            let (ledger, wall, controls) = result?;
            let score = score(&self.0.truth(), &ledger);
            let mut log = log_counts(&seen);
            log["control_requests_by_the_rig"] = json!({ "baseline": controls[0], "candidate": controls[1] });
            Ok((ledger, score, wall.as_millis(), log))
        })
    }
}

fn outline(run: &Run) -> Value {
    // What was asked and how it was answered, without any value read from an answer.
    Value::Array(
        run.transcript
            .iter()
            .map(|e| {
                json!({
                    "seq": e.seq,
                    "side": e.side.as_str(),
                    "purpose": format!("{:?}", e.purpose).to_ascii_lowercase(),
                    "operation": e.operation,
                    "on_behalf": e.on_behalf,
                    "status": e.status,
                    "bytes": e.body.len(),
                    "sources": e.inputs.iter().map(|i| json!({ "slot": i.slot, "source": i.source })).collect::<Vec<_>>(),
                })
            })
            .collect(),
    )
}

fn after_output(out: &Path, file: &str, run: &Run, score: Option<&Score>, extra: Option<Value>) {
    write(
        out,
        file,
        &Output {
            target: &run.ledger.target,
            engine: &run.ledger.engine,
            reads: run.ledger.counts(true),
            wall_ms: run.wall.as_millis(),
            score,
            server_log: (!run.seen.is_empty()).then(|| log_counts(&run.seen)),
            recipes: Some(json!({ "recipes": run.exploration.recipes, "notes": run.exploration.notes, "transcript": outline(run) })),
            extra,
            ledger: &run.ledger,
        },
    );
}

/// The synthetic suite under the probe: the ledger, the score against the truth, the stand-in
/// matrix, the gain per rung and a determinism check over repeated runs.
fn suite_after(args: &Args, out: &Path) {
    let rungs = Rungs::parse(&args.one("rungs").unwrap_or_else(|| "abcd".to_string()));
    let repeats: u64 = args.one("repeats").and_then(|n| n.parse().ok()).unwrap_or(20);
    let mut total = Score::default();
    // The three APIs EX-1 was first measured on, kept apart so that figure can be followed.
    let mut first_three = Score::default();
    for (name, api) in synthetic(0) {
        let (run, score) = api.after(rungs, Limits::default());
        print_counts(&format!("## {name}: the probe (rungs {})", rungs.label()), &run.ledger.counts(true), true);
        println!("\nrequests: baseline {}, candidate {}, by purpose {:?}; wall {} ms", run.ledger.requests.baseline, run.ledger.requests.candidate, run.ledger.requests.by_purpose, run.wall.as_millis());
        println!("safety: {:?}; server log: {}", run.ledger.safety, log_counts(&run.seen));
        println!(
            "recall by depth {:?}; verified on a binding nothing corroborates, counted apart, by depth {:?}; precision by tier {:?}; wrong {:?}; fabricated {:?}; uncorroborated on an unreachable read {:?}",
            score.recall, score.apart, score.precision, score.wrong, score.fabricated, score.uncorroborated_unreachable
        );
        for missed in &score.missed {
            println!("missed: {missed}");
        }
        for effect in &run.ledger.side_effects {
            println!("side effect: {effect}");
        }

        // The gain of each rung, cumulatively.
        let mut ladder = Vec::new();
        for label in ["a", "ab", "abc", "abcd"] {
            let (step, step_score) = api.after(Rungs::parse(label), Limits::default());
            let counts = step.ledger.counts(true);
            ladder.push(json!({
                "rungs": label,
                "verified_in_both": counts["all"].verified,
                "verified_uncorroborated": counts["all"].verified_uncorroborated,
                "of": step.ledger.rows.len(),
                "requests": { "baseline": step.ledger.requests.baseline, "candidate": step.ledger.requests.candidate },
                "wrong_bindings": step_score.wrong,
            }));
        }
        println!("gain per rung: {}", serde_json::to_string(&ladder).unwrap());

        // Repeats with the lists reordered differently each time: the ledger must not move.
        let mut ledgers = vec![run.ledger.clone()];
        let mut disagreeing: BTreeMap<String, u64> = BTreeMap::new();
        for seed in 1..repeats {
            let (_, fresh) = synthetic(seed).into_iter().find(|(n, _)| *n == name).expect("the same API");
            let (again, _) = fresh.after(rungs, Limits::default());
            for row in again.ledger.rows.iter().filter(|r| r.status_disagrees) {
                *disagreeing.entry(row.operation.clone()).or_default() += 1;
            }
            ledgers.push(again.ledger);
        }
        for row in run.ledger.rows.iter().filter(|r| r.status_disagrees) {
            *disagreeing.entry(row.operation.clone()).or_default() += 1;
        }
        let (stable, whole) = repeatability(&ledgers);
        println!("determinism: {stable} of {repeats} ledgers identical with the side-effect lines left out; {whole} of {repeats} identical with them; own-item status disagrees: {disagreeing:?}");
        after_output(
            out,
            &format!("{name}.after.json"),
            &run,
            Some(&score),
            Some(json!({
                "gain_per_rung": ladder,
                "identical_ledgers_side_effect_lines_left_out": format!("{stable} of {repeats}"),
                "identical_ledgers_side_effect_lines_included": format!("{whole} of {repeats}"),
                "own_item_status_disagrees_in_repeats": disagreeing,
            })),
        );
        total.add(&score);
        if name != "collide" {
            first_three.add(&score);
        }
    }

    // Stand-ins: nothing may be verified against one.
    let mut matrix = Vec::new();
    let (mut verified_on_candidate_standin, mut verified_on_baseline_standin, mut cells) = (0, 0, 0);
    for mode in standin::Mode::ALL {
        for both in [false, true] {
            for which in ["nest", "perenv"] {
                let run = match which {
                    "nest" => harness::run_in_process(standin::StandIn::new(Nest::new(0), mode, both), Rungs::ALL, Limits::default()),
                    _ => harness::run_in_process(standin::StandIn::new(PerEnv::new(0), mode, both), Rungs::ALL, Limits::default()),
                };
                let candidate = run.ledger.rows.iter().filter(|r| r.candidate.verified).count();
                let baseline = run.ledger.rows.iter().filter(|r| r.baseline.verified).count();
                cells += 1;
                verified_on_candidate_standin += candidate;
                if both {
                    verified_on_baseline_standin += baseline;
                }
                matrix.push(json!({
                    "api": which, "mode": format!("{mode:?}"), "stand_in_on": if both { "both" } else { "candidate" },
                    "verified_on_the_candidate": candidate, "verified_on_the_baseline": baseline, "operations": run.ledger.rows.len(),
                    "non_get": run.ledger.safety.non_get_requests, "outside": run.ledger.safety.outside_origin_or_base_path, "cross_side": run.ledger.safety.cross_side_values,
                }));
            }
        }
    }
    println!(
        "\nstand-ins: {cells} runs ({} kinds of answer, {} of them a 200 with an error document, on the candidate and on both, 2 APIs); operations verified on a stand-in candidate: {verified_on_candidate_standin}; on a stand-in baseline: {verified_on_baseline_standin}",
        standin::Mode::ALL.len(),
        standin::Mode::ENVELOPES.len()
    );
    write(out, "standin.after.json", &json!({ "runs": matrix, "verified_on_a_stand_in_candidate": verified_on_candidate_standin, "verified_on_a_stand_in_baseline": verified_on_baseline_standin }));
    println!("\nRecall is counted as the specification's benchmark defines it: a read verified on a binding nothing corroborates is left out of the numerator and counted apart.");
    for (label, score) in [("nest, perenv and hostile, the suite EX-1 was first measured on", &first_three), ("the same with collide", &total)] {
        let (hit, of) = score.recall_total();
        println!(
            "synthetic suite, {label}: recall {hit} of {of} reachable reads; by depth {:?}; counted apart: {} (by depth {:?}); precision by tier {:?}; wrong in tiers A and B: {}; fabricated: {}; uncorroborated on an unreachable read: {}",
            score.recall,
            score.apart_total(),
            score.apart,
            score.precision,
            score.wrong_in_tiers_a_and_b(),
            score.fabricated.len(),
            score.uncorroborated_unreachable.len()
        );
    }
    write(out, "suite.after.json", &json!({ "nest_perenv_hostile": score_json(&first_three), "with_collide": score_json(&total) }));
}

async fn suite_before(args: &Args, out: &Path) -> Result<(), String> {
    let binary = args.path("bin", "../../target/release/parity");
    let engine = format!("previous engine, sha256 {}", harness::sha256_of(&binary)?);
    let mut total = Score::default();
    let mut first_three = Score::default();
    for (name, api) in synthetic(0) {
        let (ledger, score, wall, log) = api.before(&binary, &engine).await?;
        print_counts(&format!("## {name}: the previous engine"), &ledger.counts(true), false);
        println!(
            "\nrequests: {} by the engine's own count over both environments ({} baseline and {} candidate inside scenarios); the installations received {}; wall {wall} ms",
            ledger.requests.engine_total, ledger.requests.baseline, ledger.requests.candidate, log["requests_seen"]
        );
        println!("recall by depth {:?}; verified on a binding nothing corroborates, counted apart, by depth {:?}; fabricated {:?}", score.recall, score.apart, score.fabricated);
        write(
            out,
            &format!("{name}.before.json"),
            &Output {
                target: &ledger.target,
                engine: &ledger.engine,
                reads: ledger.counts(true),
                wall_ms: wall,
                score: Some(&score),
                server_log: Some(log),
                recipes: None,
                extra: None,
                ledger: &ledger,
            },
        );
        total.add(&score);
        if name != "collide" {
            first_three.add(&score);
        }
    }
    for (label, score) in [("nest, perenv and hostile", &first_three), ("the same with collide", &total)] {
        let (hit, of) = score.recall_total();
        println!(
            "\nsynthetic suite, previous engine, {label}: recall {hit} of {of} reachable reads; by depth {:?}; counted apart: {}; fabricated: {}",
            score.recall,
            score.apart_total(),
            score.fabricated.len()
        );
    }
    write(out, "suite.before.json", &json!({ "nest_perenv_hostile": score_json(&first_three), "with_collide": score_json(&total) }));
    Ok(())
}

async fn dir_before(args: &Args, out: &Path) -> Result<(), String> {
    let binary = args.path("bin", "../../target/release/parity");
    let name = args.one("name").ok_or("--name is needed")?;
    let dir = args.path("dir", ".");
    let environment = args.environment();
    let lookup = |key: &str| environment.iter().find(|(k, _)| k == key).map(|(_, v)| v.clone());
    let target = harness::load(&dir, &name, &lookup)?;
    let engine = format!("previous engine, sha256 {}", harness::sha256_of(&binary)?);
    let (ledger, wall, controls) = harness::before(&target, &binary, harness::http()?, &environment, &engine).await?;
    print_counts(&format!("## {name}: the previous engine"), &ledger.counts(true), false);
    println!(
        "\nrequests: {} by the engine's own count over both environments ({} baseline and {} candidate inside scenarios); wall {} ms; control requests added by the rig: {controls:?}",
        ledger.requests.engine_total,
        ledger.requests.baseline,
        ledger.requests.candidate,
        wall.as_millis()
    );
    write(
        out,
        &format!("{name}.before.json"),
        &Output {
            target: &ledger.target,
            engine: &ledger.engine,
            reads: ledger.counts(true),
            wall_ms: wall.as_millis(),
            score: None,
            server_log: None,
            recipes: None,
            extra: Some(json!({ "control_requests_by_the_rig": controls, "warnings": target.warnings })),
            ledger: &ledger,
        },
    );
    Ok(())
}

async fn dir_after(args: &Args, out: &Path) -> Result<(), String> {
    let name = args.one("name").ok_or("--name is needed")?;
    let dir = args.path("dir", ".");
    let environment = args.environment();
    let lookup = |key: &str| environment.iter().find(|(k, _)| k == key).map(|(_, v)| v.clone());
    let target = harness::load(&dir, &name, &lookup)?;
    let rungs = Rungs::parse(&args.one("rungs").unwrap_or_else(|| "abcd".to_string()));
    let limits = Limits {
        budget: args.one("budget").and_then(|n| n.parse().ok()).unwrap_or(Limits::default().budget),
        ..Limits::default()
    };
    let repeats: usize = args.one("repeats").and_then(|n| n.parse().ok()).unwrap_or(1);
    let (run, _) = harness::explore(&target, harness::http()?, rungs, limits).await;
    print_counts(&format!("## {name}: the probe (rungs {})", rungs.label()), &run.ledger.counts(true), true);
    println!("\nrequests: baseline {}, candidate {}, by purpose {:?}; wall {} ms", run.ledger.requests.baseline, run.ledger.requests.candidate, run.ledger.requests.by_purpose, run.wall.as_millis());
    println!("safety: {:?}; partial: {:?}", run.ledger.safety, run.ledger.partial);
    for effect in &run.ledger.side_effects {
        println!("side effect: {effect}");
    }
    // Repeats against the same pair: does an own-item read reach one side and not the other,
    // and does the ledger stay the same?
    let mut ledgers = vec![run.ledger.clone()];
    let mut disagreeing: BTreeMap<String, usize> = BTreeMap::new();
    for row in run.ledger.rows.iter().filter(|r| r.status_disagrees) {
        *disagreeing.entry(row.operation.clone()).or_default() += 1;
    }
    for _ in 1..repeats {
        let (again, _) = harness::explore(&target, harness::http()?, rungs, limits).await;
        for row in again.ledger.rows.iter().filter(|r| r.status_disagrees) {
            *disagreeing.entry(row.operation.clone()).or_default() += 1;
        }
        ledgers.push(again.ledger);
    }
    let (stable, whole) = repeatability(&ledgers);
    println!("repeats: {stable} of {repeats} ledgers identical with the side-effect lines left out; {whole} of {repeats} identical with them; own-item status disagrees: {disagreeing:?}");
    let mut ladder = Vec::new();
    if args.has("ladder") {
        for label in ["a", "ab", "abc", "abcd"] {
            let (step, _) = harness::explore(&target, harness::http()?, Rungs::parse(label), limits).await;
            let counts = step.ledger.counts(true);
            ladder.push(json!({
                "rungs": label,
                "verified_in_both": counts["all"].verified,
                "verified_uncorroborated": counts["all"].verified_uncorroborated,
                "of": step.ledger.rows.len(),
                "requests": { "baseline": step.ledger.requests.baseline, "candidate": step.ledger.requests.candidate },
            }));
        }
        println!("gain per rung: {}", serde_json::to_string(&ladder).unwrap());
    }
    after_output(
        out,
        &format!("{name}.after.json"),
        &run,
        None,
        Some(json!({
            "gain_per_rung": ladder,
            "identical_ledgers_side_effect_lines_left_out": format!("{stable} of {repeats}"),
            "identical_ledgers_side_effect_lines_included": format!("{whole} of {repeats}"),
            "own_item_status_disagrees_in_repeats": disagreeing,
            "warnings": target.warnings,
        })),
    );
    Ok(())
}

/// The saved round 1 reports, restated: of the operations the previous engine counted as
/// answered, how many were answered to an input anyone had evidence for.
fn table(args: &Args, out: &Path) -> Result<(), String> {
    let home = std::env::var("HOME").unwrap_or_default();
    let reports = args.path("reports", "../../tests/acceptance/round-1/reports");
    let cache = args.path("cache", &format!("{home}/.cache/parity-bench/round1/acceptance-1"));
    let mut total: IndexMap<String, Counts> = IndexMap::new();
    let mut restated = Vec::new();
    let mut listing: Vec<String> = Vec::new();
    // Over the applications: as promised without control; of those writes, declared-empty
    // writes, unkept bodies, small unkept reads, corroborated and uncorroborated bindings.
    let mut composition = (0usize, 0usize, 0usize, 0usize, 0usize, 0usize, 0usize);
    for app in ["mailpit", "grocy", "ctfd", "unleash"] {
        let committed = reports.join(format!("{app}-default-1.json.gz"));
        let file = if committed.exists() { committed } else { cache.join(app).join("default-1.json") };
        let description = cache.join(app).join("openapi.json");
        if !file.exists() || !description.exists() {
            println!("{app}: dropped, not a result ({} or {} is missing)", file.display(), description.display());
            continue;
        }
        let report = harness::read_report(&file)?;
        let model = harness::model_of(&description)?;
        let mut ledger = ledger::from_report(&report, &model, &Controls::new(), app, "engine-freeze-1, saved report");
        // The denominator of round 1: operations that had a valid scenario in the report.
        ledger.rows.retain(|row| report.scenarios.iter().any(|s| s.source.operation.as_deref() == Some(row.operation.as_str()) && s.source.variation.as_deref() == Some("valid")));
        let counts = ledger.counts(false);
        print_counts(&format!("## {app}: round 1 restated ({} operations with a valid scenario; report {})", ledger.rows.len(), file.display()), &counts, false);
        // A saved report holds no answer at an absent address, so nothing in it can be
        // verified. What it can show is the class below "verified": answered as promised to
        // inputs with a provenance, with no control in the evidence.
        let promised: Vec<&ledger::Row> = ledger.rows.iter().filter(|r| r.class == Class::NoControl).collect();
        let unkept = promised.iter().filter(|r| r.baseline.body_not_kept || r.candidate.body_not_kept).count();
        let writes = promised.iter().filter(|r| !r.read).count();
        let declared_empty = promised
            .iter()
            .filter(|r| !r.read && model.operation(&r.operation).is_some_and(|operation| operation.promise == parity_explore::model::Promise::Empty))
            .count();
        let small = promised
            .iter()
            .filter(|r| r.read && r.baseline.body_not_kept && r.baseline.bytes.is_some_and(|bytes| bytes <= 34))
            .count();
        let bound = |tier: &str| promised.iter().filter(|r| r.path_params > 0 && r.tier.as_deref() == Some(tier)).count();
        println!(
            "\nof the {} answered as promised with no control in the evidence: {} are reads and {writes} are writes, whose bodies are not checked for provenance; {declared_empty} of the writes have an answer declared empty, where any 2xx counts; {unkept} rest on status, media type and size alone because the report did not keep the body, and {small} of those reads answered at most 34 bytes; of the ones with a path value, {} have every value declared, created by a step of the scenario or corroborated by a kept item answer, and {} have a value read from a list that nothing in the report corroborates.",
            promised.len(),
            promised.len() - writes,
            bound("A") + bound("B"),
            bound("C"),
        );
        composition.0 += promised.len();
        composition.1 += writes;
        composition.2 += declared_empty;
        composition.3 += unkept;
        composition.4 += small;
        composition.5 += bound("A") + bound("B");
        composition.6 += bound("C");
        for row in ledger.rows.iter().filter(|r| r.raw_success && r.path_params > 0) {
            let inputs: Vec<String> = row
                .baseline
                .inputs
                .iter()
                .map(|i| match &i.provenance {
                    Provenance::TypeConstant { list_exists: true } => format!("{}=`{}`: type constant; a list exists at the collection path and the report does not hold its answer", i.slot, i.value.clone().unwrap_or_default()),
                    Provenance::TypeConstant { list_exists: false } => format!("{}=`{}`: type constant, blind", i.slot, i.value.clone().unwrap_or_default()),
                    Provenance::Unknown => format!("{}=`{}`: no provenance in the report", i.slot, i.value.clone().unwrap_or_default()),
                    other => format!("{}: {other:?}", i.slot),
                })
                .collect();
            listing.push(format!("{app} | {} | {:?} | {} | {}", row.operation, row.class, row.baseline.reach, inputs.join("; ")));
        }
        for (bucket, c) in &counts {
            let sum = total.entry(bucket.clone()).or_default();
            sum.total += c.total;
            sum.raw_success += c.raw_success;
            sum.raw_success_with_constant += c.raw_success_with_constant;
            sum.verified += c.verified;
            sum.verified_uncorroborated += c.verified_uncorroborated;
            sum.baseline_only += c.baseline_only;
            sum.candidate_only += c.candidate_only;
            sum.guessed_input += c.guessed_input;
            sum.unverified_input += c.unverified_input;
            sum.reached_empty += c.reached_empty;
            sum.not_as_promised += c.not_as_promised;
            sum.undistinguished += c.undistinguished;
            sum.no_control += c.no_control;
            for (reason, n) in &c.unexercised {
                *sum.unexercised.entry(reason.clone()).or_default() += n;
            }
        }
        restated.push(json!({ "application": app, "report": file.display().to_string(), "operations_with_a_valid_scenario": ledger.rows.len(), "counts": counts, "as_promised_without_a_kept_body": unkept, "rows": ledger.rows }));
    }
    print_counts("## Round 1, the four applications that serve a description (Unleash over all methods, the others reads)", &total, false);
    let parameterised_raw = total["1"].raw_success + total["2+"].raw_success;
    let parameterised_constant = total["1"].raw_success_with_constant + total["2+"].raw_success_with_constant;
    let with_list = restated
        .iter()
        .flat_map(|app| app["rows"].as_array().cloned().unwrap_or_default())
        .filter(|row| row["raw_success"] == json!(true) && row["path_params"].as_u64().unwrap_or(0) > 0)
        .filter(|row| {
            row["baseline"]["inputs"]
                .as_array()
                .is_some_and(|inputs| inputs.iter().any(|i| i["provenance"]["type_constant"]["list_exists"] == json!(true)))
        })
        .count();
    println!("\nThe panel's figure: 52 of 78 parameterised operations counted successful were sent with a type constant.");
    println!("This ledger: {parameterised_constant} of {parameterised_raw} parameterised raw successes had a type constant in the path with no step before it.");
    println!("Of those {parameterised_constant}, {with_list} are one-parameter reads with a list at the collection path: round 1's engine asked that list first, and the value may have been read from it. The report does not hold the list's answer, so the ledger cannot tell. The other {} were sent blind for certain.", parameterised_constant - with_list);
    println!(
        "Two or more path parameters: {} of {} answered as promised to inputs with a provenance (raw count {}).",
        total["2+"].no_control + total["2+"].verified + total["2+"].verified_uncorroborated,
        total["2+"].total,
        total["2+"].raw_success
    );
    println!(
        "\nVerified: {} of {}. A saved report holds no answer at an absent sibling address, and without one an answer cannot be told from an error document that carries the promised members. The row to read is \"as promised, with no answer at an absent address in the evidence\": {} of {}.",
        total["all"].verified + total["all"].verified_uncorroborated,
        total["all"].total,
        total["all"].no_control,
        total["all"].total
    );
    println!(
        "Of those {}: {} are reads and {} are writes, whose bodies are not checked for provenance; {} of the writes have an answer declared empty, where any 2xx counts; {} rest on status, media type and size alone, and {} of those are reads that answered at most 34 bytes, the size of a wrapper around an empty list; of the ones with a path value, {} have every value declared, created by a step of the scenario or corroborated by a kept item answer, and {} have a value read from a list that nothing in the report corroborates.",
        composition.0,
        composition.0 - composition.1,
        composition.1,
        composition.2,
        composition.3,
        composition.4,
        composition.5,
        composition.6
    );
    println!("\nThe raw count is not ENGINE_QUALITY.md section 8's S4. The denominators are the same. The raw count takes the operation's valid scenario with both statuses below 400; S4 (scripts/eval/acceptance.mjs) takes any scenario of the operation that ended unchanged on a success. Over reads the raw count is higher, and the two must not be set side by side.");
    println!("\nParameterised operations the previous engine counted as successful, one per line:");
    for item in &listing {
        println!("{item}");
    }
    write(
        out,
        "round1-restated.json",
        &json!({
            "total": total,
            "parameterised_raw_successes": parameterised_raw,
            "of_those_with_a_type_constant_in_the_path": parameterised_constant,
            "of_those_with_a_list_at_the_collection_path": with_list,
            "as_promised_with_no_control": {
                "all": composition.0, "writes": composition.1, "writes_with_an_answer_declared_empty": composition.2, "body_not_kept": composition.3,
                "reads_of_at_most_34_bytes_with_no_kept_body": composition.4, "with_every_binding_corroborated": composition.5, "with_a_binding_nothing_corroborates": composition.6,
            },
            "applications": restated,
        }),
    );
    Ok(())
}

/// The 25 parameterised reads of round 1 that the handover's diagnosis classed as "path
/// parameter filled with a made-up value" (22) or "a second path parameter" (3), on the three
/// applications run with reads only. The list is what
/// `node causes.mjs <application>` prints in the engine-architecture handover.
const FAILING_25: [(&str, &str); 25] = [
    ("mailpit", "GET /api/v1/message/{ID}"),
    ("mailpit", "GET /api/v1/message/{ID}/headers"),
    ("mailpit", "GET /api/v1/message/{ID}/html-check"),
    ("mailpit", "GET /api/v1/message/{ID}/link-check"),
    ("mailpit", "GET /api/v1/message/{ID}/raw"),
    ("mailpit", "GET /api/v1/message/{ID}/rspamd-check"),
    ("mailpit", "GET /api/v1/message/{ID}/sa-check"),
    ("mailpit", "GET /view/{ID}.html"),
    ("mailpit", "GET /view/{ID}.txt"),
    ("mailpit", "GET /api/v1/message/{ID}/part/{PartID}"),
    ("mailpit", "GET /api/v1/message/{ID}/part/{PartID}/thumb"),
    ("grocy", "GET /stock/products/by-barcode/{barcode}"),
    ("grocy", "GET /stock/transactions/{transactionId}"),
    ("grocy", "GET /recipes/{recipeId}/fulfillment"),
    ("grocy", "GET /files/{group}/{fileName}"),
    ("ctfd", "GET /api/v1/configs/fields/{field_id}"),
    ("ctfd", "GET /api/v1/configs/{config_key}"),
    ("ctfd", "GET /api/v1/files/{file_id}"),
    ("ctfd", "GET /api/v1/flags/types/{type_name}"),
    ("ctfd", "GET /api/v1/notifications/{notification_id}"),
    ("ctfd", "GET /api/v1/solutions/{solution_id}"),
    ("ctfd", "GET /api/v1/statistics/challenges/{column}"),
    ("ctfd", "GET /api/v1/statistics/submissions/{column}"),
    ("ctfd", "GET /api/v1/statistics/users/{column}"),
    ("ctfd", "GET /api/v1/submissions/{submission_id}"),
];

/// What the nomination rules name for each of the 25, from the saved descriptions alone, and
/// what the saved reports hold of the producers they name. No request is sent. A producer
/// being named is not the operation being verified: this bounds the live result from above.
fn nominate(args: &Args, out: &Path) -> Result<(), String> {
    use parity_explore::candidates::{candidates, members, Candidate};
    use parity_explore::pool::collections;
    let home = std::env::var("HOME").unwrap_or_default();
    let reports = args.path("reports", "../../tests/acceptance/round-1/reports");
    let cache = args.path("cache", &format!("{home}/.cache/parity-bench/round1/acceptance-1"));
    let mut rows = Vec::new();
    let (mut named, mut held) = (0, 0);
    println!("| Application | Operation | Producers named, by slot | What the saved baseline answer of the first producer holds |");
    println!("|---|---|---|---|");
    for app in ["mailpit", "grocy", "ctfd"] {
        let model = harness::model_of(&cache.join(app).join("openapi.json"))?;
        let report = harness::read_report(&reports.join(format!("{app}-default-1.json.gz")))?;
        for (_, id) in FAILING_25.iter().filter(|(a, _)| *a == app) {
            let Some(operation) = model.operation(id) else {
                println!("| {app} | {id} | not in the description as read | |");
                continue;
            };
            let mut by_slot = Vec::new();
            let mut every_slot = true;
            let mut evidence = Vec::new();
            for (slot, this) in operation.slots.iter().enumerate() {
                let found = candidates(&model, operation, slot, Rungs::ALL);
                let labels: Vec<String> = found
                    .iter()
                    .map(|candidate| match candidate {
                        Candidate::Declared { .. } => "a declared value".to_string(),
                        Candidate::Enumerated { values } => format!("an enum of {}", values.len()),
                        Candidate::Producer { operation, nominated } => format!("{operation} ({nominated:?})"),
                    })
                    .collect();
                if found.is_empty() {
                    every_slot = false;
                }
                by_slot.push(format!("`{}`: {}", this.name, if labels.is_empty() { "nothing".to_string() } else { labels.join(", ") }));
                if let Some(Candidate::Producer { operation: producer, .. }) = found.iter().find(|c| matches!(c, Candidate::Producer { .. })) {
                    let answer = report
                        .scenarios
                        .iter()
                        .find(|s| s.source.operation.as_deref() == Some(producer.as_str()) && s.source.variation.as_deref() == Some("valid"))
                        .and_then(|s| s.steps.iter().find(|step| step.id == "request"))
                        .and_then(|step| step.baseline.as_ref())
                        .and_then(|exchange| exchange.response.as_ref());
                    evidence.push(match answer {
                        None => format!("`{}`: its producer needs a value itself, or is not in the report", this.name),
                        Some(response) => match &response.body {
                            None => format!("`{}`: status {}, {} bytes, body not kept", this.name, response.status, response.body_bytes),
                            Some(body) => {
                                let usable: Vec<String> = collections(body)
                                    .iter()
                                    .filter_map(|c| members(&this.name, &c.items, c.keyed, Rungs::ALL).first().map(|(_, m)| format!("{} items at `{}`, member `{m}`", c.items.len(), c.pointer)))
                                    .collect();
                                if usable.is_empty() {
                                    format!("`{}`: status {}, kept, no collection with a usable member", this.name, response.status)
                                } else {
                                    held += 1;
                                    format!("`{}`: {}", this.name, usable.join("; "))
                                }
                            }
                        },
                    });
                }
            }
            if every_slot {
                named += 1;
            }
            println!("| {app} | {id} | {} | {} |", by_slot.join("; "), evidence.join("; "));
            rows.push(json!({ "application": app, "operation": id, "a_producer_is_named_for_every_slot": every_slot, "by_slot": by_slot, "saved_answers": evidence }));
        }
    }
    println!("\nOf the 25, a producer or a declared value is named for every slot of {named}. For {held} slots the saved baseline answer of the named producer is kept and lists items with a usable member. Nothing was sent: this is a bound from above, not a result.");
    write(out, "the-25-nominated.json", &json!({ "of": 25, "a_producer_is_named_for_every_slot": named, "slots_whose_saved_producer_answer_lists_usable_items": held, "operations": rows }));
    Ok(())
}

/// Number 2 of the specification, from the ledgers a live run saved in `out`: of round 1's 25
/// failing parameterised reads, how many each engine verified in both environments, how many
/// only on a binding nothing corroborates, how many in the baseline only, and the rest by
/// reason. An application whose ledgers are not there is named as not run.
fn twenty_five(out: &Path) -> Result<(), String> {
    let read = |file: &Path| -> Option<Ledger> {
        let value: Value = serde_json::from_slice(&std::fs::read(file).ok()?).ok()?;
        serde_json::from_value(value.get("ledger")?.clone()).ok()
    };
    let mut rows = Vec::new();
    let mut totals: BTreeMap<&str, [usize; 2]> = BTreeMap::new();
    let mut outside_the_message_list = 0;
    let mut not_run = Vec::new();
    println!("| Application | Operation | Before | After | After: tier | After: binding of each path value |");
    println!("|---|---|---|---|---|---|");
    for app in ["mailpit", "grocy", "ctfd"] {
        let (Some(before), Some(after)) = (read(&out.join(format!("{app}.before.json"))), read(&out.join(format!("{app}.after.json")))) else {
            not_run.push(app);
            continue;
        };
        for (_, id) in FAILING_25.iter().filter(|(a, _)| *a == app) {
            let label = |ledger: &Ledger| -> (&'static str, String) {
                match ledger.row(id) {
                    None => ("not in the description as read", String::new()),
                    Some(row) => match (row.class, row.tier.as_deref()) {
                        (Class::Verified, Some("C")) => ("verified in both on a binding nothing corroborates (apart)", String::new()),
                        (Class::Verified, _) => ("verified in both", String::new()),
                        (Class::BaselineOnly, _) => ("baseline only", row.detail.clone()),
                        (class, _) => ("unmet", format!("{class:?} {} {}", row.reason.map(|r| format!("{r:?}")).unwrap_or_default(), row.detail)),
                    },
                }
            };
            let (was, was_why) = label(&before);
            let (now, now_why) = label(&after);
            totals.entry(was).or_default()[0] += 1;
            totals.entry(now).or_default()[1] += 1;
            let row = after.row(id);
            // Mailpit's message list: the reads bound through `GET /api/v1/messages` alone.
            let through_messages = row.is_some_and(|row| !row.bindings.is_empty() && row.bindings.iter().all(|binding| binding.source.starts_with("GET /api/v1/messages#")));
            if now == "verified in both" && !(app == "mailpit" && through_messages) {
                outside_the_message_list += 1;
            }
            let bindings = row.map(|row| row.bindings.iter().map(|b| format!("`{}` from {} ({})", b.slot, b.source, b.tier)).collect::<Vec<_>>().join("; ")).unwrap_or_default();
            println!(
                "| {app} | {id} | {was}{} | {now}{} | {} | {bindings} |",
                if was_why.is_empty() { String::new() } else { format!(": {was_why}") },
                if now_why.is_empty() { String::new() } else { format!(": {now_why}") },
                row.and_then(|row| row.tier.clone()).unwrap_or_default()
            );
            rows.push(json!({ "application": app, "operation": id, "before": was, "before_detail": was_why, "after": now, "after_detail": now_why, "after_row": row }));
        }
    }
    println!("\n| Of the 25 | Before | After |");
    println!("|---|---|---|");
    for (label, [was, now]) in &totals {
        println!("| {label} | {was} | {now} |");
    }
    let verified = totals.get("verified in both").map(|counts| counts[1]).unwrap_or(0);
    println!("\nNumber 2: {verified} of 25 verified in both environments with every binding declared or corroborated; {outside_the_message_list} of them bound through something other than Mailpit's message list alone.");
    println!("The hypothesis asks at least 9, with at least 4 outside Mailpit's message list. A read verified on a binding nothing corroborates is not in that number.");
    if !not_run.is_empty() {
        println!("Not run, and so not in any count above: {}. Their reads are missing from the 25, not unmet.", not_run.join(", "));
    }
    write(out, "the-25-live.json", &json!({ "verified_in_both": verified, "of_those_outside_the_message_list": outside_the_message_list, "by_outcome_before_and_after": totals, "applications_not_run": not_run, "operations": rows }));
    Ok(())
}

/// Before and after, from the ledgers saved in `out`.
fn summary(out: &Path) -> Result<(), String> {
    let read = |file: &Path| -> Option<Ledger> {
        let value: Value = serde_json::from_slice(&std::fs::read(file).ok()?).ok()?;
        serde_json::from_value(value.get("ledger")?.clone()).ok()
    };
    let wall = |file: &Path| -> u64 {
        std::fs::read(file)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .and_then(|v| v["wall_ms"].as_u64())
            .unwrap_or(0)
    };
    let mut names: Vec<String> = std::fs::read_dir(out)
        .map_err(|e| e.to_string())?
        .flatten()
        .filter_map(|entry| entry.file_name().to_string_lossy().strip_suffix(".after.json").map(str::to_string))
        .filter(|name| name != "suite" && name != "standin")
        .collect();
    names.sort();
    println!("| Target | Path parameters | Reads | Before: raw count | Before: verified in both | Before: uncorroborated (apart) | After: verified in both | After: uncorroborated (apart) | After: baseline only |");
    println!("|---|---|---|---|---|---|---|---|---|");
    for name in &names {
        let (Some(before), Some(after)) = (read(&out.join(format!("{name}.before.json"))), read(&out.join(format!("{name}.after.json")))) else {
            println!("| {name} | | | no pair of ledgers | | | | | |");
            continue;
        };
        let (b, a) = (before.counts(true), after.counts(true));
        for bucket in ["0", "1", "2+", "all"] {
            println!(
                "| {name} | {bucket} | {} | {} | {} | {} | {} | {} | {} |",
                a[bucket].total, b[bucket].raw_success, b[bucket].verified, b[bucket].verified_uncorroborated, a[bucket].verified, a[bucket].verified_uncorroborated, a[bucket].baseline_only
            );
        }
    }
    // A read counts as verified where every binding is declared or corroborated. One verified
    // on a binding nothing corroborates is counted apart and is not "newly verified".
    let stands = |row: &ledger::Row| row.class == Class::Verified && row.tier.as_deref() != Some("C");
    println!("\n| Target | Newly verified reads | Of those: no identifier in the request | same identifier on both sides | need a key | created subject only | Newly verified on a binding nothing corroborates (apart) | Requests, previous engine (both environments) | Requests per environment (probe) | Probe requests per environment per newly verified read | Wall, before | Wall, after |");
    println!("|---|---|---|---|---|---|---|---|---|---|---|---|");
    for name in &names {
        let (Some(before), Some(after)) = (read(&out.join(format!("{name}.before.json"))), read(&out.join(format!("{name}.after.json")))) else { continue };
        let new: Vec<_> = after.rows.iter().filter(|row| stands(row) && before.row(&row.operation).is_none_or(|b| !stands(b))).collect();
        let apart = after
            .rows
            .iter()
            .filter(|row| row.class == Class::Verified && !stands(row) && before.row(&row.operation).is_none_or(|b| b.class != Class::Verified))
            .count();
        let count = |prefix: &str| new.iter().filter(|row| row.correspondence.as_deref().is_some_and(|c| c.starts_with(prefix))).count();
        let per_env = after.requests.baseline.max(after.requests.candidate);
        let ratio = if new.is_empty() { "n/a".to_string() } else { format!("{:.1}", per_env as f64 / new.len() as f64) };
        println!(
            "| {name} | {} | {} | {} | {} | {} | {apart} | {} | {} baseline, {} candidate | {ratio} | {} ms | {} ms |",
            new.len(),
            count("none"),
            count("same"),
            count("needs"),
            count("created"),
            before.requests.engine_total,
            after.requests.baseline,
            after.requests.candidate,
            wall(&out.join(format!("{name}.before.json"))),
            wall(&out.join(format!("{name}.after.json"))),
        );
    }
    Ok(())
}

fn main() {
    let args = Args::parse();
    let out = args.path("out", "results");
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("a runtime");
    let result = match args.command.as_str() {
        "table" => table(&args, &out),
        "nominate" => nominate(&args, &out),
        "summary" => summary(&out),
        "twenty-five" => twenty_five(&out),
        "after" if args.has("suite") => {
            suite_after(&args, &out);
            Ok(())
        }
        "before" if args.has("suite") => runtime.block_on(suite_before(&args, &out)),
        "after" => runtime.block_on(dir_after(&args, &out)),
        "before" => runtime.block_on(dir_before(&args, &out)),
        _ => {
            println!("usage: explore table | nominate | before (--suite | --dir DIR --name NAME) --bin PARITY | after (--suite | --dir DIR --name NAME) | summary | twenty-five   [--out DIR] [--env NAME=VALUE]");
            Ok(())
        }
    };
    if let Err(why) = result {
        eprintln!("explore: {why}");
        std::process::exit(1);
    }
}
