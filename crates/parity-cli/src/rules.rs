//! `parity rules` — review what the last run proposed, and decide.
//!
//! A rule is accepted by naming it. There is no "accept everything": a rule replaces equality
//! by something weaker at one place, and a person has to have looked at that place.

use crate::ui::Style;
use clap::{Args, Subcommand};
use parity_engine::config::Config;
use parity_engine::report::{exit, Report};
use parity_engine::rules::{Rule, RuleFile, RuleKind, Suggestion};
use std::io::{BufRead, IsTerminal};
use std::path::PathBuf;

#[derive(Args)]
pub struct RulesArgs {
    #[command(subcommand)]
    action: Option<Action>,

    /// Configuration file (the rules file is kept beside it)
    #[arg(short, long, global = true, env = "PARITY_CONFIG", value_name = "FILE")]
    config: Option<PathBuf>,

    /// The report whose proposals are reviewed
    #[arg(long, global = true, value_name = "FILE")]
    report: Option<PathBuf>,
}

#[derive(Subcommand)]
enum Action {
    /// The rules in force, the rules the last run proposed, and the proposals that were refused
    List,
    /// One rule in full: its scope, what it still checks, the evidence, and what it would change
    Show { id: String },
    /// Go through the proposals one at a time and decide each
    Review,
    /// Accept proposed rules by identifier. They are written to the rules file and applied from the next run
    Accept {
        #[arg(required = true, value_name = "ID")]
        ids: Vec<String>,
    },
    /// Refuse proposed rules, so that they are not proposed again
    Reject {
        #[arg(required = true, value_name = "ID")]
        ids: Vec<String>,
    },
    /// Take accepted rules out of force (or forget a refusal)
    Remove {
        #[arg(required = true, value_name = "ID")]
        ids: Vec<String>,
    },
}

struct Context {
    path: PathBuf,
    file: RuleFile,
    report: Option<Report>,
    /// Where the report was looked for.
    report_path: PathBuf,
    /// Whether there is a configuration: the one that was named, or `parity.yaml` here.
    configured: bool,
    /// `parity compare`, as it has to be typed here to run this project.
    compare: String,
}

fn today() -> String {
    parity_engine::runner::now_rfc3339().chars().take(10).collect()
}

fn context(args: &RulesArgs, style: &Style) -> Result<Context, i32> {
    // Every `parity rules` named from here on reaches the same rules file and the same report.
    let config_flag = crate::config_flag(args.config.as_deref());
    crate::ui::rules_flags(&format!(
        "{config_flag}{}",
        args.report
            .as_deref()
            .map(|path| format!(" --report {}", crate::typed(path)))
            .unwrap_or_default()
    ));
    let config_path = args.config.clone().unwrap_or_else(|| PathBuf::from("parity.yaml"));
    let configured = config_path.exists();
    let config = if configured {
        match crate::project::load(&config_path).map(|project| project.config) {
            Ok(config) => config,
            Err(error) => {
                style.config_error(&error);
                return Err(exit::CONFIG);
            }
        }
    } else {
        Config::default()
    };
    let path = config.rules_path();
    let file = match RuleFile::load(&path) {
        Ok(file) => file,
        Err(message) => {
            style.error(&message, None);
            return Err(exit::CONFIG);
        }
    };
    let report_path = args.report.clone().unwrap_or_else(|| config.base_dir.join(&config.report.output));
    let report = std::fs::read_to_string(&report_path)
        .ok()
        .and_then(|text| Report::from_json(&text).ok());
    Ok(Context {
        path,
        file,
        report,
        report_path,
        configured,
        compare: format!("parity compare{config_flag}"),
    })
}

fn describe(style: &Style, rule: &Rule) -> String {
    let what = match rule.kind {
        RuleKind::NaturalKey => format!(
            "{} are identified by {}",
            rule.resource.as_deref().unwrap_or("resources"),
            rule.key.join(" + ")
        ),
        RuleKind::Clock => format!("clock, within {} s", rule.seconds.unwrap_or(60)),
        other => other.as_str().replace('_', " "),
    };
    format!("{}  {}  {}", style.bold(&rule.id), what, style.dim(&rule.scope()))
}

fn show(style: &Style, suggestion: Option<&Suggestion>, rule: &Rule, status: &str) {
    style.line("");
    style.line(&format!("  {}  {}", style.bold(&rule.id), status));
    style.line(&format!("  scope      {}", rule.scope()));
    style.line(&format!("  sets aside {}", rule.kind.disregards(rule)));
    style.line(&format!("  compares   {}", rule.kind.semantics(rule)));
    if !rule.evidence.is_empty() {
        style.line(&format!("  evidence   {}", rule.evidence));
    }
    style.line(&format!("  could hide {}", rule.kind.caution()));
    if let Some(s) = suggestion {
        if rule.kind != RuleKind::NaturalKey {
            style.line(&format!(
                "  changes    {} in {} of the last run would no longer be reported; {} would have nothing left to report",
                plural(s.differences, "difference", "differences"),
                plural(s.scenarios.len(), "scenario", "scenarios"),
                plural(s.would_settle, "scenario", "scenarios")
            ));
        }
        if let Some((baseline, candidate)) = &s.example {
            style.line(&format!("  example    {baseline}  |  {candidate}"));
        }
        for scenario in s.scenarios.iter().take(4) {
            style.line(&format!("             {}", style.dim(scenario)));
        }
        if s.scenarios.len() > 4 {
            style.line(&format!(
                "             {}",
                style.dim(&format!("and {} more", s.scenarios.len() - 4))
            ));
        }
    }
}

fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

fn proposals(context: &Context) -> Vec<&Suggestion> {
    context
        .report
        .iter()
        .flat_map(|r| &r.suggestions)
        .filter(|s| !context.file.accepted(&s.rule.id) && !context.file.was_rejected(&s.rule.id))
        .collect()
}

fn accept(context: &mut Context, rule: Rule) {
    context.file.rejected.retain(|r| r.id != rule.id);
    if !context.file.accepted(&rule.id) {
        context.file.rules.push(Rule {
            decided: Some(today()),
            ..rule
        });
    }
}

fn reject(context: &mut Context, rule: Rule) {
    context.file.rules.retain(|r| r.id != rule.id);
    if !context.file.was_rejected(&rule.id) {
        context.file.rejected.push(Rule {
            decided: Some(today()),
            ..rule
        });
    }
}

fn save(context: &Context, style: &Style) -> i32 {
    match context.file.save(&context.path) {
        Ok(()) => {
            style.line(&format!("  {} {}", style.dim("written"), context.path.display()));
            exit::PASS
        }
        Err(message) => {
            style.error(&message, None);
            exit::CONFIG
        }
    }
}

/// Decisions are made by a person at a keyboard, and reviewed like any other change to the
/// repository. A pipeline does not get to weaken its own comparison.
fn refuse_in_ci(style: &Style) -> bool {
    let ci = std::env::var("CI").is_ok_and(|v| !v.is_empty() && v != "false" && v != "0");
    if ci {
        style.error(
            "rules are not accepted, refused or removed on a CI runner",
            Some("decide on your own machine and commit the rules file"),
        );
    }
    ci
}

pub fn run(args: RulesArgs, style: &Style) -> i32 {
    let mut context = match context(&args, style) {
        Ok(context) => context,
        Err(code) => return code,
    };
    match args.action.unwrap_or(Action::List) {
        Action::List => {
            let proposed = proposals(&context);
            style.line("");
            style.line(&format!("  {} ({})", style.bold("In force"), context.file.rules.len()));
            for rule in &context.file.rules {
                let applied = context
                    .report
                    .as_ref()
                    .and_then(|r| r.rules.iter().find(|a| a.id == rule.id))
                    .map(|a| format!("decided {} in the last run", plural(a.applied, "value", "values")))
                    .unwrap_or_else(|| "not in the last run".to_string());
                style.line(&format!("    {}  {}", describe(style, rule), style.dim(&applied)));
            }
            style.line("");
            style.line(&format!(
                "  {} ({})",
                style.bold("Proposed by the last run, not applied"),
                proposed.len()
            ));
            for s in &proposed {
                let effect = if s.rule.kind == RuleKind::NaturalKey {
                    plural(s.scenarios.len(), "scenario unresolved", "scenarios unresolved")
                } else {
                    format!(
                        "{} in {}",
                        plural(s.differences, "difference", "differences"),
                        plural(s.scenarios.len(), "scenario", "scenarios")
                    )
                };
                style.line(&format!("    {}  {}", describe(style, &s.rule), style.dim(&effect)));
            }
            if !context.file.rejected.is_empty() {
                style.line("");
                style.line(&format!("  {} ({})", style.bold("Refused"), context.file.rejected.len()));
                for rule in &context.file.rejected {
                    style.line(&format!("    {}", describe(style, rule)));
                }
            }
            style.line("");
            if context.report.is_none() {
                let looked = crate::plain(&context.report_path);
                style.line(&format!(
                    "  {}",
                    style.dim(&if context.configured {
                        format!(
                            "No report at {looked}, so there are no proposals to show. Run `{}` first.",
                            context.compare
                        )
                    } else {
                        // Run beside a project instead of in it, the command finds nothing, and says what it looked for.
                        format!(
                            "No report at {looked}, and no parity.yaml in this directory. If the project is somewhere else, name its configuration: parity rules --config DIR/parity.yaml"
                        )
                    })
                ));
            } else if !proposed.is_empty() {
                style.line(&format!(
                    "  {}   look at one       {}   decide each in turn",
                    style.bold(&format!("parity rules show {}", proposed[0].rule.id)),
                    style.bold("parity rules review")
                ));
                style.line(&format!(
                    "  {}   accept the ones you name",
                    style.bold(&format!("parity rules accept {}", proposed[0].rule.id))
                ));
            }
            style.line("");
            exit::PASS
        }
        Action::Show { id } => {
            let suggestion = context.report.iter().flat_map(|r| &r.suggestions).find(|s| s.rule.id == id);
            let accepted = context.file.rules.iter().find(|r| r.id == id);
            let refused = context.file.rejected.iter().find(|r| r.id == id);
            match (accepted, refused, suggestion) {
                (Some(rule), _, s) => show(
                    style,
                    s,
                    rule,
                    &format!("in force since {}", rule.decided.as_deref().unwrap_or("?")),
                ),
                (None, Some(rule), s) => show(style, s, rule, &format!("refused on {}", rule.decided.as_deref().unwrap_or("?"))),
                (None, None, Some(s)) => show(style, Some(s), &s.rule, "proposed, not applied"),
                (None, None, None) => {
                    style.error(
                        &format!("no rule `{id}` in the rules file or in the last report"),
                        Some("`parity rules` lists them"),
                    );
                    return exit::CONFIG;
                }
            }
            style.line("");
            exit::PASS
        }
        Action::Accept { ids } | Action::Reject { ids } if refuse_in_ci(style) => {
            let _ = ids;
            exit::CONFIG
        }
        Action::Accept { ids } => {
            let available: Vec<Suggestion> = context.report.iter().flat_map(|r| r.suggestions.clone()).collect();
            for id in &ids {
                if context.file.accepted(id) {
                    style.line(&format!("  {} is already in force", style.bold(id)));
                    continue;
                }
                let rule = available
                    .iter()
                    .find(|s| s.rule.id == *id)
                    .map(|s| s.rule.clone())
                    .or_else(|| context.file.rejected.iter().find(|r| r.id == *id).cloned());
                match rule {
                    Some(rule) => {
                        style.line(&format!("  {} {}", style.green("accepted"), describe(style, &rule)));
                        style.line(&format!("    {}", style.dim(&rule.kind.semantics(&rule))));
                        accept(&mut context, rule);
                    }
                    None => {
                        style.error(
                            &format!("`{id}` is not a rule the last run proposed"),
                            Some("`parity rules` lists the proposals; a rule is accepted by its identifier, one rule at a time or several named together"),
                        );
                        return exit::CONFIG;
                    }
                }
            }
            let code = save(&context, style);
            style.line(&format!(
                "  Run `{}` again: the rules apply from the next run, and each run says what they decided.",
                context.compare
            ));
            code
        }
        Action::Reject { ids } => {
            let available: Vec<Suggestion> = context.report.iter().flat_map(|r| r.suggestions.clone()).collect();
            for id in &ids {
                let rule = available
                    .iter()
                    .find(|s| s.rule.id == *id)
                    .map(|s| s.rule.clone())
                    .or_else(|| context.file.rules.iter().find(|r| r.id == *id).cloned());
                match rule {
                    Some(rule) => {
                        style.line(&format!("  {} {}", style.amber("refused"), describe(style, &rule)));
                        reject(&mut context, rule);
                    }
                    None => {
                        style.error(
                            &format!("`{id}` is not a rule the last run proposed"),
                            Some("`parity rules` lists them"),
                        );
                        return exit::CONFIG;
                    }
                }
            }
            save(&context, style)
        }
        Action::Remove { ids } => {
            if refuse_in_ci(style) {
                return exit::CONFIG;
            }
            for id in &ids {
                let before = context.file.rules.len() + context.file.rejected.len();
                context.file.rules.retain(|r| r.id != *id);
                context.file.rejected.retain(|r| r.id != *id);
                if context.file.rules.len() + context.file.rejected.len() == before {
                    style.error(&format!("no rule `{id}` in {}", context.path.display()), None);
                    return exit::CONFIG;
                }
                style.line(&format!("  {} {}", style.dim("removed"), style.bold(id)));
            }
            save(&context, style)
        }
        Action::Review => {
            if refuse_in_ci(style) {
                return exit::CONFIG;
            }
            let pending: Vec<Suggestion> = proposals(&context).into_iter().cloned().collect();
            if pending.is_empty() {
                style.line("  Nothing is proposed.");
                return exit::PASS;
            }
            if !std::io::stdin().is_terminal() {
                style.error(
                    "`parity rules review` asks about each rule and needs a terminal",
                    Some("use `parity rules show <id>` and `parity rules accept <id>` instead"),
                );
                return exit::CONFIG;
            }
            let stdin = std::io::stdin();
            let mut decided = 0;
            for (index, suggestion) in pending.iter().enumerate() {
                show(
                    style,
                    Some(suggestion),
                    &suggestion.rule,
                    &format!("proposal {} of {}", index + 1, pending.len()),
                );
                crate::ui::ask("\n  [a]ccept  [r]efuse  [s]kip  [q]uit > ");
                let mut answer = String::new();
                if stdin.lock().read_line(&mut answer).is_err() {
                    break;
                }
                match answer.trim().to_ascii_lowercase().as_str() {
                    "a" | "accept" => {
                        accept(&mut context, suggestion.rule.clone());
                        decided += 1;
                    }
                    "r" | "refuse" | "reject" => {
                        reject(&mut context, suggestion.rule.clone());
                        decided += 1;
                    }
                    "q" | "quit" => break,
                    _ => {}
                }
            }
            if decided == 0 {
                return exit::PASS;
            }
            save(&context, style)
        }
    }
}
