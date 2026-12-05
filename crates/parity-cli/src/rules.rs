//! `parity rules` — review what the last run proposed, and decide.
//!
//! A rule replaces equality by something weaker at one place, so a rule is accepted by a
//! person who was shown what it could hide: by name, one at a time in `review`, or all the
//! last run proposed with `accept --all`, which prints each with its caution. Nothing is
//! decided on a CI runner, and nothing is decided in part: a command that names one rule
//! that is not there changes nothing.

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
    Show {
        /// The rule's identifier, as `parity rules` lists it (with or without its `r-`)
        #[arg(value_name = "ID")]
        id: String,
    },
    /// Go through the proposals one at a time and decide each
    Review,
    /// Accept proposed rules by identifier, or all of them with --all. They are written to the
    /// rules file and applied from the next run
    Accept {
        /// Identifiers of the proposed rules to accept, as `parity rules` lists them
        #[arg(value_name = "ID", required_unless_present = "all")]
        ids: Vec<String>,

        /// Accept every rule the last run proposed. Each is printed with what it could hide;
        /// a proposal that was refused stays refused
        #[arg(long, conflicts_with = "ids")]
        all: bool,
    },
    /// Refuse proposed rules, so that they are not proposed again. A rule in force that is
    /// refused is taken out of force
    Reject {
        /// Identifiers of the rules to refuse: proposed ones, or ones in force
        #[arg(required = true, value_name = "ID")]
        ids: Vec<String>,
    },
    /// Take accepted rules out of force (or forget a refusal)
    Remove {
        /// Identifiers of rules in force, or of refusals, in the rules file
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
                "  changes    {} in {} of the last run would no longer be reported; {}",
                plural(s.differences, "difference", "differences"),
                plural(s.scenarios.len(), "scenario", "scenarios"),
                left_after(s.scenarios.len(), s.would_settle)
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

/// What is left of the scenarios a rule touches once its differences are set aside: how many
/// of the `touched` have no other difference (`settled`).
fn left_after(touched: usize, settled: usize) -> String {
    match (touched, settled) {
        (1, 0) => "that scenario still has other differences".to_string(),
        (1, _) => "that scenario has no other difference".to_string(),
        (_, 0) => "each of them still has other differences".to_string(),
        (n, k) if k >= n => "none of them has another difference".to_string(),
        (_, k) => format!("{k} of them {} no other difference", if k == 1 { "has" } else { "have" }),
    }
}

fn proposals(context: &Context) -> Vec<&Suggestion> {
    context
        .report
        .iter()
        .flat_map(|r| &r.suggestions)
        .filter(|s| !context.file.accepted(&s.rule.id) && !context.file.was_rejected(&s.rule.id))
        .collect()
}

/// The rule an identifier names, among the proposals of the last run and the rules file. An
/// identifier is the same with or without its `r-`.
fn known(context: &Context, given: &str) -> Option<Rule> {
    let find = |id: &str| {
        context
            .file
            .rules
            .iter()
            .chain(&context.file.rejected)
            .chain(context.report.iter().flat_map(|r| &r.suggestions).map(|s| &s.rule))
            .find(|rule| rule.id == id)
            .cloned()
    };
    find(given).or_else(|| find(&format!("r-{given}")))
}

/// Every identifier resolved to its rule, or the ones that name none. Nothing is decided
/// until all of them do. A rule named twice is one rule.
fn resolve(context: &Context, ids: &[String]) -> Result<Vec<Rule>, Vec<String>> {
    let mut rules: Vec<Rule> = Vec::new();
    let mut unknown: Vec<String> = Vec::new();
    for id in ids {
        match known(context, id) {
            Some(rule) if rules.iter().any(|earlier| earlier.id == rule.id) => {}
            Some(rule) => rules.push(rule),
            None if unknown.contains(id) => {}
            None => unknown.push(id.clone()),
        }
    }
    if unknown.is_empty() {
        Ok(rules)
    } else {
        Err(unknown)
    }
}

/// `` `a` is not ``, `` `a` and `b` are not ``.
fn named(ids: &[String], one: &str, many: &str) -> String {
    let quoted: Vec<String> = ids.iter().map(|id| format!("`{id}`")).collect();
    match quoted.as_slice() {
        [only] => format!("{only} {one}"),
        [first @ .., last] => format!("{} and {last} {many}", first.join(", ")),
        [] => String::new(),
    }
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

/// An accepted rule as it is announced: the rule, what is still compared at its place, and
/// what it could hide. Whoever accepts a rule is shown that.
fn announce_accepted(style: &Style, rule: &Rule) {
    style.say(&format!("  {} {}", style.green("accepted"), describe(style, rule)));
    style.say(&format!("    {}", style.dim(&format!("compares: {}", rule.kind.semantics(rule)))));
    style.say(&format!("    {}", style.dim(&format!("could hide: {}", rule.kind.caution()))));
}

/// Writes the rules file when something was decided, and only then says it was written.
/// `applies` is whether a rule came into force: the comparison has to be run again for it.
fn finish(context: &Context, style: &Style, changed: bool, applies: bool) -> i32 {
    let path = crate::plain(&context.path);
    if !changed {
        style.say(&format!("  Nothing changed: {path} is as it was."));
        return exit::PASS;
    }
    if let Err(message) = context.file.save(&context.path) {
        style.error(&message, Some("nothing was decided: the rules file is as it was"));
        return exit::CONFIG;
    }
    style.say(&format!("  {} {path}", style.dim("written")));
    if applies {
        style.say(&format!(
            "  Run `{}` again: the rules apply from the next run, and each run says what they decided.",
            context.compare
        ));
    }
    exit::PASS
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

/// One answer in `review`.
#[derive(Debug, PartialEq)]
enum Answer {
    Accept,
    Refuse,
    Skip,
    Quit,
    Help,
    Unknown(String),
}

fn answer(typed: &str) -> Answer {
    match typed.trim().to_ascii_lowercase().as_str() {
        "a" | "accept" => Answer::Accept,
        "r" | "refuse" | "reject" => Answer::Refuse,
        "s" | "skip" => Answer::Skip,
        "q" | "quit" => Answer::Quit,
        "?" | "h" | "help" => Answer::Help,
        other => Answer::Unknown(other.to_string()),
    }
}

/// What a review came to.
#[derive(Debug, Default, PartialEq)]
struct Reviewed {
    accepted: usize,
    refused: usize,
    /// Asked about and left undecided, or not reached before the review was stopped.
    undecided: usize,
    stopped: bool,
}

/// Goes through `pending`, asking `prompt` for each until the answer is one it knows. An
/// answer it does not know is not a decision: it says so and asks again. Every decision is
/// said back. Input that ends is a review that was stopped.
fn review(
    context: &mut Context,
    style: &Style,
    pending: &[Suggestion],
    input: &mut dyn BufRead,
    prompt: &dyn Fn(),
    say: &dyn Fn(&str),
) -> Reviewed {
    let mut done = Reviewed::default();
    'rules: for (index, suggestion) in pending.iter().enumerate() {
        let rule = &suggestion.rule;
        show(
            style,
            Some(suggestion),
            rule,
            &format!("proposal {} of {}", index + 1, pending.len()),
        );
        loop {
            prompt();
            let mut typed = String::new();
            let read = input.read_line(&mut typed);
            let stopped = !matches!(read, Ok(n) if n > 0);
            match if stopped { Answer::Quit } else { answer(&typed) } {
                Answer::Accept => {
                    accept(context, rule.clone());
                    done.accepted += 1;
                    say(&format!("  {} {}", style.green("accepted"), style.bold(&rule.id)));
                }
                Answer::Refuse => {
                    reject(context, rule.clone());
                    done.refused += 1;
                    say(&format!(
                        "  {} {}  {}",
                        style.amber("refused"),
                        style.bold(&rule.id),
                        style.dim("it will not be proposed again")
                    ));
                }
                Answer::Skip => {
                    done.undecided += 1;
                    say(&format!(
                        "  {} {}  {}",
                        style.dim("skipped"),
                        style.bold(&rule.id),
                        style.dim("left undecided")
                    ));
                }
                Answer::Quit => {
                    done.stopped = true;
                    done.undecided += pending.len() - index;
                    break 'rules;
                }
                Answer::Help => {
                    say("  a accepts the rule, r refuses it (it is not proposed again), s leaves it undecided, q stops; what was decided before q is kept");
                    continue;
                }
                Answer::Unknown(other) => {
                    say(&format!("  `{other}` is not an answer: a, r, s or q (? explains them)"));
                    continue;
                }
            }
            break;
        }
    }
    done
}

pub fn run(args: RulesArgs, style: &Style) -> i32 {
    let mut context = match context(&args, style) {
        Ok(context) => context,
        Err(code) => return code,
    };
    let rules_file = crate::plain(&context.path);
    match args.action.unwrap_or(Action::List) {
        Action::List => {
            let proposed = proposals(&context);
            style.line("");
            style.line(&format!("  {} ({})", style.bold("In force"), context.file.rules.len()));
            for rule in &context.file.rules {
                let applied = match &context.report {
                    None => "no run on record yet".to_string(),
                    Some(report) => match report.rules.iter().find(|a| a.id == rule.id) {
                        Some(a) => format!("decided {} in the last run", plural(a.applied, "value", "values")),
                        // In force now, and the last run was made without it.
                        None => format!("accepted since the last run: it applies from the next `{}`", context.compare),
                    },
                };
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
                    "  {}   accept the ones you name       {}   accept all {}, each shown with what it could hide",
                    style.bold(&format!("parity rules accept {}", proposed[0].rule.id)),
                    style.bold("parity rules accept --all"),
                    proposed.len()
                ));
            }
            style.line("");
            exit::PASS
        }
        Action::Show { id } => {
            let Some(rule) = known(&context, &id) else {
                style.error(
                    &format!("no rule `{id}` in the rules file or in the last report"),
                    Some("`parity rules` lists them"),
                );
                return exit::CONFIG;
            };
            let suggestion = context.report.iter().flat_map(|r| &r.suggestions).find(|s| s.rule.id == rule.id);
            let decided = |rule: &Rule| rule.decided.clone().unwrap_or_else(|| "?".to_string());
            match (
                context.file.rules.iter().find(|r| r.id == rule.id),
                context.file.rejected.iter().find(|r| r.id == rule.id),
            ) {
                (Some(rule), _) => show(style, suggestion, rule, &format!("in force since {}", decided(rule))),
                (None, Some(rule)) => show(style, suggestion, rule, &format!("refused on {}", decided(rule))),
                (None, None) => show(style, suggestion, &rule, "proposed, not applied"),
            }
            style.line("");
            exit::PASS
        }
        Action::Accept { .. } | Action::Reject { .. } | Action::Remove { .. } | Action::Review if refuse_in_ci(style) => exit::CONFIG,
        Action::Accept { ids, all } => {
            let rules: Vec<Rule> = if all {
                let proposed: Vec<Rule> = proposals(&context).into_iter().map(|s| s.rule.clone()).collect();
                if proposed.is_empty() {
                    style.say(&match &context.report {
                        None => format!(
                            "  No report at {}, so there is nothing to accept. Run `{}` first.",
                            crate::plain(&context.report_path),
                            context.compare
                        ),
                        Some(_) => "  Nothing is proposed that is not already decided: the last run proposed no rule that is neither in force nor refused.".to_string(),
                    });
                    return exit::PASS;
                }
                proposed
            } else {
                match resolve(&context, &ids) {
                    Ok(rules) => rules,
                    Err(unknown) => {
                        style.error(
                            &named(
                                &unknown,
                                "is not a rule the last run proposed",
                                "are not rules the last run proposed",
                            ),
                            Some("nothing was accepted and nothing was written; `parity rules` lists the proposals, and `parity rules accept --all` accepts every one of them"),
                        );
                        return exit::CONFIG;
                    }
                }
            };
            let mut accepted = 0;
            for rule in rules {
                if context.file.accepted(&rule.id) {
                    style.say(&format!("  {} is already in force", style.bold(&rule.id)));
                    continue;
                }
                announce_accepted(style, &rule);
                accept(&mut context, rule);
                accepted += 1;
            }
            if all {
                // A refusal is a decision too: accepting everything does not undo it.
                let refused: Vec<&str> = context
                    .report
                    .iter()
                    .flat_map(|r| &r.suggestions)
                    .filter(|s| context.file.was_rejected(&s.rule.id))
                    .map(|s| s.rule.id.as_str())
                    .collect();
                if !refused.is_empty() {
                    style.say(&format!(
                        "  {} refused earlier and {} left refused ({}); naming one accepts it: parity rules accept {}",
                        plural(refused.len(), "proposal was", "proposals were"),
                        if refused.len() == 1 { "was" } else { "were" },
                        refused.join(", "),
                        refused[0]
                    ));
                }
                style.say(&format!("  {} accepted.", plural(accepted, "rule", "rules")));
            }
            finish(&context, style, accepted > 0, true)
        }
        Action::Reject { ids } => {
            let rules = match resolve(&context, &ids) {
                Ok(rules) => rules,
                Err(unknown) => {
                    style.error(
                        &named(
                            &unknown,
                            "is not a rule the last run proposed, nor one in force",
                            "are not rules the last run proposed, nor rules in force",
                        ),
                        Some("nothing was refused and nothing was written; `parity rules` lists them"),
                    );
                    return exit::CONFIG;
                }
            };
            let mut refused = 0;
            for rule in rules {
                if context.file.was_rejected(&rule.id) {
                    style.say(&format!("  {} is already refused", style.bold(&rule.id)));
                    continue;
                }
                let in_force = context.file.accepted(&rule.id);
                style.say(&format!("  {} {}", style.amber("refused"), describe(style, &rule)));
                style.say(&format!(
                    "    {}",
                    style.dim(if in_force {
                        "it was in force: it no longer applies, and it will not be proposed again"
                    } else {
                        "it will not be proposed again"
                    })
                ));
                reject(&mut context, rule);
                refused += 1;
            }
            finish(&context, style, refused > 0, false)
        }
        Action::Remove { ids } => {
            // Only what the rules file holds can be taken out of it.
            let held = |context: &Context, id: &str| context.file.accepted(id) || context.file.was_rejected(id);
            let rules = resolve(&context, &ids).and_then(|rules| {
                let absent: Vec<String> = rules
                    .iter()
                    .filter(|rule| !held(&context, &rule.id))
                    .map(|rule| rule.id.clone())
                    .collect();
                if absent.is_empty() {
                    Ok(rules)
                } else {
                    Err(absent)
                }
            });
            let rules = match rules {
                Ok(rules) => rules,
                Err(unknown) => {
                    style.error(
                        &format!(
                            "{} {rules_file}",
                            named(
                                &unknown,
                                "is not a rule in force or a refusal in",
                                "are not rules in force or refusals in"
                            )
                        ),
                        Some("nothing was removed and nothing was written; `parity rules` lists what the file holds"),
                    );
                    return exit::CONFIG;
                }
            };
            for rule in &rules {
                let in_force = context.file.accepted(&rule.id);
                context.file.rules.retain(|r| r.id != rule.id);
                context.file.rejected.retain(|r| r.id != rule.id);
                style.say(&format!(
                    "  {} {}  {}",
                    style.dim("removed"),
                    style.bold(&rule.id),
                    style.dim(if in_force {
                        "it was in force: it no longer applies, and a run may propose it again"
                    } else {
                        "the refusal is forgotten: the rule can be proposed again"
                    })
                ));
            }
            finish(&context, style, !rules.is_empty(), false)
        }
        Action::Review => {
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
            let done = review(
                &mut context,
                style,
                &pending,
                &mut std::io::stdin().lock(),
                &|| crate::ui::ask("\n  [a]ccept  [r]efuse  [s]kip  [q]uit > "),
                &|text| style.line(text),
            );
            style.line("");
            let changed = done.accepted + done.refused > 0;
            if changed {
                style.line(&format!(
                    "  {} accepted, {} refused, {} left undecided.",
                    done.accepted, done.refused, done.undecided
                ));
            } else {
                style.line(&format!(
                    "  {}{} left undecided. Nothing changed.",
                    if done.stopped { "Stopped: " } else { "" },
                    plural(done.undecided, "proposal", "proposals")
                ));
                return exit::PASS;
            }
            finish(&context, style, changed, done.accepted > 0)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use parity_engine::rules::Suggestion;

    fn rule(id: &str) -> Rule {
        serde_yaml_ng::from_str(&format!(
            "id: {id}\nkind: clock\noperation: GET /orders/1\npath: $.created_at\nseconds: 60\n"
        ))
        .unwrap()
    }

    fn suggestion(id: &str) -> Suggestion {
        let rule = rule(id);
        Suggestion {
            semantics: rule.kind.semantics(&rule),
            caution: rule.kind.caution().to_string(),
            disregards: String::new(),
            differences: 1,
            scenarios: vec!["order".to_string()],
            would_settle: 1,
            example: None,
            rule,
        }
    }

    fn context_with(accepted: &[&str], refused: &[&str]) -> Context {
        Context {
            path: PathBuf::from("parity.rules.yaml"),
            file: RuleFile {
                rules: accepted.iter().map(|id| rule(id)).collect(),
                rejected: refused.iter().map(|id| rule(id)).collect(),
                ..Default::default()
            },
            report: None,
            report_path: PathBuf::from(".parity/report.json"),
            configured: true,
            compare: "parity compare".to_string(),
        }
    }

    fn style() -> Style {
        Style {
            color: false,
            interactive: false,
            quiet: true,
            to_stderr: false,
        }
    }

    // What is typed at the prompt: the letters, the words, and everything else as unknown.
    #[test]
    fn an_answer_is_one_of_four_letters_or_their_words_and_anything_else_is_not_a_decision() {
        assert_eq!(answer("a\n"), Answer::Accept);
        assert_eq!(answer(" Accept "), Answer::Accept);
        assert_eq!(answer("r"), Answer::Refuse);
        assert_eq!(answer("reject"), Answer::Refuse);
        assert_eq!(answer("S"), Answer::Skip);
        assert_eq!(answer("q"), Answer::Quit);
        assert_eq!(answer("?"), Answer::Help);
        for other in ["x", "", "yes", "aa", "accept all"] {
            assert_eq!(answer(other), Answer::Unknown(other.to_string()), "{other}");
        }
    }

    // cli-rules-command-rough-edges: an unknown key moved on to the next proposal in silence.
    #[test]
    fn a_review_asks_again_until_it_knows_the_answer_and_says_each_decision_back() {
        let pending = [suggestion("r-00000001"), suggestion("r-00000002"), suggestion("r-00000003")];
        let mut context = context_with(&[], &[]);
        let asked = std::cell::Cell::new(0);
        let said = std::cell::RefCell::new(Vec::<String>::new());
        let mut input = std::io::Cursor::new("?\nx\n\na\nr\nwhat\ns\n");
        let done = review(
            &mut context,
            &style(),
            &pending,
            &mut input,
            &|| asked.set(asked.get() + 1),
            &|text| said.borrow_mut().push(text.to_string()),
        );
        assert_eq!(
            done,
            Reviewed {
                accepted: 1,
                refused: 1,
                undecided: 1,
                stopped: false
            }
        );
        assert_eq!(asked.get(), 7, "three rules, and four answers that were asked again");
        let said = said.borrow();
        assert!(said.iter().any(|line| line.contains("`x` is not an answer")), "{said:?}");
        assert!(said.iter().any(|line| line.contains("`` is not an answer")), "{said:?}");
        assert!(said.iter().any(|line| line.contains("accepted r-00000001")), "{said:?}");
        assert!(said.iter().any(|line| line.contains("refused r-00000002")), "{said:?}");
        assert!(said.iter().any(|line| line.contains("skipped r-00000003")), "{said:?}");
        assert!(context.file.accepted("r-00000001") && context.file.was_rejected("r-00000002"));
        assert!(!context.file.accepted("r-00000003") && !context.file.was_rejected("r-00000003"));
    }

    #[test]
    fn a_review_that_is_stopped_or_runs_out_of_input_keeps_what_was_decided_and_counts_the_rest() {
        let pending = [suggestion("r-00000001"), suggestion("r-00000002"), suggestion("r-00000003")];
        for typed in ["a\nq\n", "a\n"] {
            let mut context = context_with(&[], &[]);
            let done = review(&mut context, &style(), &pending, &mut std::io::Cursor::new(typed), &|| {}, &|_| {});
            assert_eq!(
                done,
                Reviewed {
                    accepted: 1,
                    refused: 0,
                    undecided: 2,
                    stopped: true
                },
                "{typed:?}"
            );
            assert!(context.file.accepted("r-00000001"));
        }
    }

    // All or nothing: one identifier that names no rule, and none of them is resolved.
    #[test]
    fn identifiers_resolve_together_or_not_at_all_with_or_without_the_prefix() {
        let context = context_with(&["r-00000001"], &["r-00000002"]);
        let ids = |ids: &[&str]| ids.iter().map(|id| id.to_string()).collect::<Vec<_>>();
        let resolved = resolve(&context, &ids(&["r-00000001", "00000002", "r-00000001"])).unwrap();
        assert_eq!(
            resolved.iter().map(|rule| rule.id.as_str()).collect::<Vec<_>>(),
            ["r-00000001", "r-00000002"]
        );
        assert_eq!(
            resolve(&context, &ids(&["r-00000001", "r-nope", "zz", "r-nope"])).unwrap_err(),
            ["r-nope", "zz"]
        );
        assert_eq!(named(&ids(&["a"]), "is not", "are not"), "`a` is not");
        assert_eq!(named(&ids(&["a", "b", "c"]), "is not", "are not"), "`a`, `b` and `c` are not");
    }

    #[test]
    fn what_is_left_of_the_scenarios_a_rule_touches_is_said_in_words() {
        assert_eq!(left_after(1, 1), "that scenario has no other difference");
        assert_eq!(left_after(1, 0), "that scenario still has other differences");
        assert_eq!(left_after(2, 0), "each of them still has other differences");
        assert_eq!(left_after(3, 3), "none of them has another difference");
        assert_eq!(left_after(3, 1), "1 of them has no other difference");
        assert_eq!(left_after(3, 2), "2 of them have no other difference");
    }
}
