//! Terminal presentation. Quiet by default, dense when something changed.

use parity_engine::config::ConfigError;
use parity_engine::redact::{self, Redactor};
use parity_engine::render;
use parity_engine::report::{exit, NoiseCheck, Outcome, Report, ScenarioResult, StepResult, Verdict};
use std::io::{IsTerminal, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::RwLock;

// ───────────────────────────── writing ─────────────────────────────
//
// Everything this process prints goes through the functions below, never through `println!`
// or `eprintln!`: those panic when the stream cannot be written, and a reader that has left
// (`| head`, a pager that was quit, a CI step that stopped listening) is not a reason for a
// command to stop. The command goes on in silence: a comparison finishes, its report is
// written, and the exit code is the one the command line documents.

/// Standard output took no more: nothing further is written to it.
static OUT_GONE: AtomicBool = AtomicBool::new(false);
/// The same for standard error.
static ERR_GONE: AtomicBool = AtomicBool::new(false);

fn write_to(mut stream: impl Write, gone: &AtomicBool, text: &str, newline: bool) -> std::io::Result<()> {
    if gone.load(Ordering::Relaxed) {
        return Ok(());
    }
    let written = stream
        .write_all(text.as_bytes())
        .and_then(|()| if newline { stream.write_all(b"\n") } else { Ok(()) })
        .and_then(|()| stream.flush());
    if written.is_err() {
        gone.store(true, Ordering::Relaxed);
    }
    written
}

/// A line on standard output. Whether anybody reads it does not concern the command.
pub fn out(text: &str) {
    let _ = write_to(std::io::stdout().lock(), &OUT_GONE, text, true);
}

/// A line on standard error, on the same terms.
pub fn err(text: &str) {
    let _ = write_to(std::io::stderr().lock(), &ERR_GONE, text, true);
}

/// A question on standard output: no line end, so that the answer is typed after it.
pub fn ask(text: &str) {
    let _ = write_to(std::io::stdout().lock(), &OUT_GONE, text, false);
}

/// What a command was asked to put on standard output: a report, a list as JSON, scenario
/// files. A reader that left has what it wanted, and that is no error. Anything else that
/// keeps it from being written (a full disk behind a redirection) is: an output that was
/// asked for and could not be written.
pub fn data(text: &str, newline: bool) -> Result<(), String> {
    match write_to(std::io::stdout().lock(), &OUT_GONE, text, newline) {
        Err(error) if error.kind() != std::io::ErrorKind::BrokenPipe => Err(format!("cannot write to standard output: {error}")),
        _ => Ok(()),
    }
}

/// What every line this process prints is passed through. Until a configuration is loaded it
/// knows no secret values, and still removes credentials from URLs and credentials that are
/// recognisable by their shape; once one is loaded, [`guard`] gives it that run's redactor.
static GUARD: RwLock<Option<Redactor>> = RwLock::new(None);

/// From here on, nothing this process prints holds a secret the configuration names.
pub fn guard(redactor: Redactor) {
    if let Ok(mut current) = GUARD.write() {
        *current = Some(redactor);
    }
}

/// The text as it may be printed. If the guard cannot be consulted, nothing of it is.
pub fn guarded(text: &str) -> String {
    let text = redact::without_url_credentials(text);
    match GUARD.read() {
        Ok(current) => match current.as_ref() {
            Some(redactor) => redactor.text(&text),
            None => match Redactor::new(&Default::default(), &[]) {
                Ok(redactor) => redactor.text(&text),
                Err(_) => redact::REDACTED.to_string(),
            },
        },
        Err(_) => redact::REDACTED.to_string(),
    }
}

/// What `parity rules` needs after it to reach the project this command is working on, from
/// the directory it was run in: ` --config api/parity.yaml`, ` --report out/run.json`.
static RULES_FLAGS: RwLock<String> = RwLock::new(String::new());

/// From here on, every `parity rules` this process prints is the command as it has to be
/// typed here: the sentences that name it are written in several places, some of them by the
/// engine, which does not know where the command was run.
pub fn rules_flags(flags: &str) {
    if let Ok(mut current) = RULES_FLAGS.write() {
        *current = flags.to_string();
    }
}

/// A line as it is printed: guarded, and with the commands it names typed for this directory.
fn printed(text: &str) -> String {
    let text = guarded(text);
    match RULES_FLAGS.read() {
        Ok(flags) if !flags.is_empty() => text.replace("parity rules", &format!("parity rules{flags}")),
        _ => text,
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Style {
    pub color: bool,
    pub interactive: bool,
    pub quiet: bool,
    /// Write human output to stderr (used when stdout carries JSON).
    pub to_stderr: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum ColorChoice {
    Auto,
    Always,
    Never,
}

impl Style {
    pub fn detect(choice: ColorChoice, ci: bool, quiet: bool, to_stderr: bool) -> Style {
        let tty = if to_stderr {
            std::io::stderr().is_terminal()
        } else {
            std::io::stdout().is_terminal()
        };
        let no_color = std::env::var_os("NO_COLOR").is_some_and(|v| !v.is_empty());
        let forced = std::env::var_os("FORCE_COLOR").is_some_and(|v| !v.is_empty() && v != "0");
        let color = match choice {
            ColorChoice::Always => true,
            ColorChoice::Never => false,
            ColorChoice::Auto => !no_color && (tty || forced),
        };
        Style {
            color,
            interactive: tty && !ci,
            quiet,
            to_stderr,
        }
    }

    fn paint(&self, code: &str, text: &str) -> String {
        if self.color {
            format!("\x1b[{code}m{text}\x1b[0m")
        } else {
            text.to_string()
        }
    }
    pub fn bold(&self, t: &str) -> String {
        self.paint("1", t)
    }
    pub fn dim(&self, t: &str) -> String {
        self.paint("2", t)
    }
    pub fn red(&self, t: &str) -> String {
        self.paint("31", t)
    }
    pub fn green(&self, t: &str) -> String {
        self.paint("32", t)
    }
    pub fn amber(&self, t: &str) -> String {
        self.paint("33", t)
    }

    pub fn line(&self, text: &str) {
        let text = printed(text);
        if self.to_stderr {
            err(&text);
        } else {
            out(&text);
        }
    }

    pub fn say(&self, text: &str) {
        if !self.quiet {
            self.line(text);
        }
    }

    /// Rewrites the current line (interactive terminals only).
    pub fn progress(&self, text: &str) {
        if self.interactive && !self.quiet {
            let _ = write_to(std::io::stderr().lock(), &ERR_GONE, &format!("\r\x1b[2K{}", guarded(text)), false);
        }
    }

    pub fn clear_progress(&self) {
        if self.interactive && !self.quiet {
            let _ = write_to(std::io::stderr().lock(), &ERR_GONE, "\r\x1b[2K", false);
        }
    }

    pub fn error(&self, message: &str, hint: Option<&str>) {
        err(&format!("{} {}", self.paint("1;31", "error:"), printed(message)));
        if let Some(hint) = hint {
            self.hint(hint);
        }
    }

    /// A line under an error that was just printed: what follows from it.
    pub fn hint(&self, hint: &str) {
        err(&format!("  {} {}", self.dim("hint:"), printed(hint)));
    }

    pub fn warn(&self, message: &str) {
        err(&format!("{} {}", self.paint("33", "warning:"), printed(message)));
    }

    /// A warning about the run itself. Left out when only the outcome was asked for: what it
    /// says is in the full output and, where it bears on the result, in the report.
    pub fn caution(&self, message: &str) {
        if !self.quiet {
            self.warn(message);
        }
    }

    pub fn config_error(&self, error: &ConfigError) {
        self.error(&error.to_string(), error.hint.as_deref());
    }
}

fn glyph(style: &Style, outcome: Outcome) -> String {
    match outcome {
        Outcome::Unchanged => style.green("✓"),
        Outcome::Changed => style.red("✗"),
        Outcome::Error => style.amber("!"),
        Outcome::Inconclusive => style.amber("?"),
        Outcome::Skipped => style.dim("–"),
    }
}

fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_string()
    } else {
        format!("{}…", text.chars().take(max.saturating_sub(1)).collect::<String>())
    }
}

fn short_revision(revision: &str) -> String {
    if revision.len() >= 12 && revision.chars().all(|c| c.is_ascii_hexdigit()) {
        revision[..7].to_string()
    } else {
        truncate(revision, 24)
    }
}

/// Strips control characters so report content cannot drive the terminal.
fn clean(text: &str) -> String {
    text.chars().map(|c| if c.is_control() { ' ' } else { c }).collect()
}

fn wrap(text: &str, width: usize, indent: &str) -> String {
    let mut lines = Vec::new();
    let mut current = String::new();
    for word in clean(text).split_whitespace() {
        if !current.is_empty() && current.chars().count() + word.chars().count() + 1 > width {
            lines.push(std::mem::take(&mut current));
        }
        if !current.is_empty() {
            current.push(' ');
        }
        current.push_str(word);
    }
    if !current.is_empty() {
        lines.push(current);
    }
    lines.join(&format!("\n{indent}"))
}

pub fn header(style: &Style, baseline: &str, candidate: &str, baseline_rev: Option<&str>, candidate_rev: Option<&str>, detail: &str) {
    let rev = |r: Option<&str>| r.map(|r| format!("  {}", style.dim(&short_revision(r)))).unwrap_or_default();
    style.say("");
    style.say(&format!("  {}  {}{}", style.dim("baseline "), baseline, rev(baseline_rev)));
    style.say(&format!("  {}  {}{}", style.dim("candidate"), candidate, rev(candidate_rev)));
    style.say(&format!("  {}  {}", style.dim("scenarios"), detail));
    style.say("");
}

/// A step as a person reads it: its name, and the request that was sent. A step named after
/// its request (`GET /orders/{id}`, `GET /orders/{{order_id}}`) is the request, printed once
/// with the address that was sent.
fn step_label(step: &StepResult) -> String {
    let request = [&step.baseline, &step.candidate]
        .into_iter()
        .flatten()
        .find_map(|exchange| exchange.request.as_ref());
    let Some(request) = request else {
        return clean(&step.name);
    };
    let sent = url_path(&request.url);
    let line = format!("{} {}", request.method, sent);
    if names_request(&step.name, &request.method, &sent) {
        clean(&line)
    } else {
        clean(&format!("{} · {line}", step.name))
    }
}

/// Whether a step's name is its request as the source wrote it: the method, and the path with
/// its parameters still in braces. The path that was sent may begin with the environment's
/// own base path.
fn names_request(name: &str, method: &str, sent: &str) -> bool {
    let Some((named_method, template)) = name.trim().split_once(' ') else {
        return false;
    };
    if !named_method.eq_ignore_ascii_case(method) || !template.starts_with('/') {
        return false;
    }
    let segments = |path: &str| -> Vec<String> {
        path.split(['?', '#'])
            .next()
            .unwrap_or_default()
            .split('/')
            .filter(|segment| !segment.is_empty())
            .map(str::to_string)
            .collect()
    };
    let (template, sent) = (segments(template), segments(sent));
    template.len() <= sent.len()
        && template
            .iter()
            .rev()
            .zip(sent.iter().rev())
            .all(|(written, sent)| written.contains('{') || written == sent)
}

/// What is printed for one changed scenario: what follows its name, the lines under it, and
/// what it says of itself.
struct Changed {
    meta: String,
    lines: Vec<String>,
    notes: Vec<String>,
    /// How many differences the lines say, one for all the elements of a list alike.
    said: usize,
    /// What the block shows, apart from the values that only name this scenario's own
    /// resources in an address: per step that differs, its place and name and each
    /// difference's kind and message, and what the scenario says of itself. Two scenarios
    /// with the same one show the same differences.
    shows: String,
}

fn changed(style: &Style, scenario: &ScenarioResult, verbose: bool) -> Changed {
    let total_steps = scenario.steps.len();
    let differing: Vec<usize> = scenario
        .steps
        .iter()
        .enumerate()
        .filter(|(_, step)| !step.differences.is_empty())
        .map(|(index, _)| index)
        .collect();
    // The steps are counted as the report holds them, whatever each is for (preparing,
    // comparing, cleaning up): the number in the header and the numbers under it are places
    // in the same list.
    let mut meta = format!("{:?}", scenario.source.kind).to_lowercase();
    match (total_steps > 1, differing.as_slice()) {
        (true, [only]) => meta.push_str(&format!(
            " · step {} of {total_steps} · {}",
            only + 1,
            step_label(&scenario.steps[*only])
        )),
        (true, _) => meta.push_str(&format!(" · {total_steps} steps")),
        _ => {}
    }
    if verbose {
        meta.push_str(&format!(" · {}ms", scenario.duration_ms));
    }

    let limit = if verbose { usize::MAX } else { 8 };
    let total = scenario.difference_count();
    // Per step that differs: what names it, and its differences as they are printed.
    let mut steps: Vec<(String, Vec<String>)> = Vec::new();
    let mut shown = 0;
    let mut said = 0;
    let mut shows = String::new();
    for index in &differing {
        let step = &scenario.steps[*index];
        // Every difference, also one past what is printed: scenarios are the same when all
        // of what they show is.
        let mut kinds: Vec<String> = step
            .differences
            .iter()
            .map(|d| {
                let general = parity_engine::runner::generalise(&d.path);
                format!(
                    "{:?} {}",
                    d.kind,
                    d.message.replace(&format!("`{}`", d.path), &format!("`{general}`"))
                )
            })
            .collect();
        kinds.sort();
        kinds.dedup();
        // Which step it is matters where there are several: by its place and its name. The
        // one request of a scenario is its operation, whatever name its author gave it.
        let which = if total_steps > 1 {
            format!("step {index} {}", step.name)
        } else {
            String::new()
        };
        shows.push_str(&format!("{which}\n{}\n", kinds.join("\n")));
        if shown >= limit {
            continue;
        }
        let mut lines = Vec::new();
        // Collapse the same change repeated across array elements into one line.
        let mut groups: Vec<(&parity_engine::diff::Difference, String, usize)> = Vec::new();
        for d in &step.differences {
            let general = parity_engine::runner::generalise(&d.path);
            let message = d.message.replace(&format!("`{}`", d.path), &format!("`{general}`"));
            match groups
                .iter_mut()
                .find(|(first, m, _)| first.kind == d.kind && *m == message && general != d.path)
            {
                Some((_, _, n)) => *n += 1,
                None => groups.push((d, message, 1)),
            }
        }
        for (d, general_message, count) in groups {
            if shown >= limit {
                break;
            }
            let sign = match (d.baseline.is_some(), d.candidate.is_some()) {
                (true, false) => style.red("-"),
                (false, true) => style.green("+"),
                _ => style.amber("~"),
            };
            let text = if count > 1 {
                format!("{general_message} ×{count}")
            } else {
                d.message.clone()
            };
            let mut message = wrap(&text, 96, "        ");
            if d.nondeterministic {
                message = style.dim(&message);
            }
            lines.push(format!("{sign} {message}"));
            shown += count;
            said += 1;
        }
        let label = format!("step {} · {}", index + 1, step_label(step));
        match steps.last_mut() {
            // A step that shows exactly what the one before it shows (what was created, read
            // back) is named beside it, and the differences are printed once.
            Some((before, same)) if *same == lines => {
                before.push_str(&format!(", and the same in {label}"));
                said -= lines.len();
            }
            _ => steps.push((label, lines)),
        }
    }
    let mut lines = Vec::new();
    for (label, differences) in steps {
        if differing.len() > 1 {
            lines.push(style.dim(&wrap(&label, 96, "      ")));
        }
        lines.extend(differences);
    }
    if total > shown {
        lines.push(style.dim(&format!("… {} more (use --verbose, or open the report)", total - shown)));
    }
    // What holds for many scenarios of a run is said once under the counts (`shared_notes`),
    // and under each scenario only where everything is printed.
    let mut notes = Vec::new();
    let unreplayed = scenario.noise_check == Some(NoiseCheck::NotRunMutating);
    match &scenario.reason {
        Some(reason) if !verbose && unreplayed => {
            let rest = reason.strip_suffix(parity_engine::runner::NOT_REPLAYED).unwrap_or(reason).trim();
            if !rest.is_empty() {
                notes.push(rest.to_string());
            }
        }
        Some(reason) => notes.push(reason.clone()),
        None => {}
    }
    if verbose && scenario.state_verified == Some(false) {
        notes.push(NEVER_READ_BACK.to_string());
    }
    shows.push_str(&notes.join("\n"));
    Changed {
        meta,
        lines,
        notes,
        said,
        shows,
    }
}

const NEVER_READ_BACK: &str = "note: this scenario never reads state back after its last mutation";

/// The changed scenarios. With `--verbose`, each in full. Otherwise scenarios of one
/// operation that show the same differences are printed once, under the first of them, and
/// the others are named beneath it: twenty variations of a request that all meet one
/// regression say it once, and every one of them is still on the screen by name.
fn print_changed(style: &Style, scenarios: &[&ScenarioResult], verbose: bool) {
    let blocks: Vec<Changed> = scenarios.iter().map(|scenario| changed(style, scenario, verbose)).collect();
    // Each block with the scenarios that are put under it, in the order of the first.
    let mut groups: Vec<(usize, Vec<usize>)> = Vec::new();
    for (index, scenario) in scenarios.iter().enumerate() {
        let same = |first: usize| {
            scenario.source.operation.is_some()
                && scenario.source.operation == scenarios[first].source.operation
                && blocks[index].shows == blocks[first].shows
        };
        match groups.iter_mut().find(|(first, _)| !verbose && same(*first)) {
            Some((_, others)) => others.push(index),
            None => groups.push((index, Vec::new())),
        }
    }
    for (first, others) in &groups {
        let (scenario, block) = (scenarios[*first], &blocks[*first]);
        style.line(&format!(
            "  {} {}  {}",
            glyph(style, scenario.outcome),
            style.bold(&clean(&scenario.name)),
            style.dim(&block.meta)
        ));
        for line in &block.lines {
            style.line(&format!("      {line}"));
        }
        for note in &block.notes {
            style.line(&format!("      {}", style.dim(&wrap(note, 96, "      "))));
        }
        if let Some(operation) = scenario.source.operation.as_deref().filter(|_| !others.is_empty()) {
            // The operation is said once: what tells the others apart is what follows it.
            let names: Vec<String> = others
                .iter()
                .map(|other| {
                    let name = scenarios[*other].name.as_str();
                    name.strip_prefix(operation)
                        .and_then(|rest| rest.strip_prefix(" · "))
                        .unwrap_or(name)
                        .to_string()
                })
                .collect();
            let tail = format!(
                "…and {} more {} of {operation} with the same {}: {}",
                others.len(),
                if others.len() == 1 { "scenario" } else { "scenarios" },
                if block.said == 1 { "difference" } else { "differences" },
                names.join("; ")
            );
            style.line(&format!("      {}", style.dim(&wrap(&tail, 96, "      "))));
        }
        if verbose {
            style.line("");
        }
    }
    if !verbose && !groups.is_empty() {
        style.line("");
    }
}

/// What is said once of the changed scenarios of a run, where it would otherwise be said
/// under each: how many were not replayed against the baseline, and how many never read
/// back what their last mutation left.
fn shared_notes(report: &Report) -> Vec<String> {
    let changed: Vec<&ScenarioResult> = report.scenarios.iter().filter(|s| s.outcome == Outcome::Changed).collect();
    let of_the_changed = |count: usize, one: &str, many: &str| match (count, changed.len()) {
        (1, 1) => format!("the changed scenario {one}"),
        (count, all) if count == all => format!("the {all} changed scenarios {many}"),
        (1, all) => format!("1 of the {all} changed scenarios {one}"),
        (count, all) => format!("{count} of the {all} changed scenarios {many}"),
    };
    let mut notes = Vec::new();
    let unreplayed = changed.iter().filter(|s| s.noise_check == Some(NoiseCheck::NotRunMutating)).count();
    if unreplayed > 0 {
        notes.push(of_the_changed(
            unreplayed,
            "was not checked for nondeterminism: it makes mutating requests (set `execution.replay_mutating` to check it)",
            "were not checked for nondeterminism: they make mutating requests (set `execution.replay_mutating` to check them)",
        ));
    }
    let unread = changed.iter().filter(|s| s.state_verified == Some(false)).count();
    if unread > 0 {
        notes.push(of_the_changed(
            unread,
            "never reads state back after its last mutation",
            "never read state back after their last mutation",
        ));
    }
    notes
}

fn url_path(url: &str) -> String {
    match url.find("://").and_then(|i| url[i + 3..].find('/').map(|j| i + 3 + j)) {
        Some(start) => url[start..].to_string(),
        None => url.to_string(),
    }
}

fn print_brief(style: &Style, scenario: &ScenarioResult) {
    style.line(&format!(
        "  {} {}",
        glyph(style, scenario.outcome),
        style.bold(&clean(&scenario.name))
    ));
    if let Some(reason) = &scenario.reason {
        style.line(&format!("      {}", style.dim(&wrap(reason, 96, "      "))));
    }
}

/// Scenarios that ended without a comparison, by what they say of it: a reason that fifty
/// scenarios share is said once, with their number and the first of their names.
fn print_by_reason(style: &Style, scenarios: &[&ScenarioResult], verbose: bool, what: &str, kind: &str) {
    let mut groups: Vec<(&str, Vec<&ScenarioResult>)> = Vec::new();
    for scenario in scenarios {
        let reason = scenario.reason.as_deref().unwrap_or_default();
        match groups.iter_mut().find(|(said, _)| *said == reason) {
            Some((_, members)) => members.push(scenario),
            None => groups.push((reason, vec![scenario])),
        }
    }
    let limit = if verbose { usize::MAX } else { 6 };
    for (reason, members) in groups.iter().take(limit) {
        let [only] = members.as_slice() else {
            style.line(&format!(
                "  {} {}",
                glyph(style, members[0].outcome),
                style.bold(&format!("{} scenarios {what}", members.len()))
            ));
            if !reason.is_empty() {
                style.line(&format!("      {}", style.dim(&wrap(reason, 96, "      "))));
            }
            let named = if verbose { members.len() } else { 3 };
            let mut names: Vec<String> = members.iter().take(named).map(|scenario| clean(&scenario.name)).collect();
            if members.len() > named {
                names.push(format!("and {} more (--verbose names them)", members.len() - named));
            }
            style.line(&format!("      {}", style.dim(&wrap(&names.join("; "), 96, "      "))));
            continue;
        };
        print_brief(style, only);
    }
    if groups.len() > limit {
        let rest: usize = groups.iter().skip(limit).map(|(_, members)| members.len()).sum();
        style.line(&format!("      {}", style.dim(&format!("… {rest} more {kind} (use --verbose)"))));
    }
    if !groups.is_empty() {
        style.line("");
    }
}

/// What to do next about a run that compared nothing because an environment did not answer:
/// which one to start, and where its address is set. `None` for any other run.
pub fn next_for_unanswered(report: &Report, config: &str) -> Option<String> {
    use parity_engine::report::ReasonCode;
    render::unanswered(report)?;
    let code = report
        .scenarios
        .iter()
        .find(|scenario| scenario.outcome == Outcome::Error)?
        .reason_code?;
    Some(match code {
        ReasonCode::BothUnreachable => {
            format!("start both, or correct their addresses (--baseline and --candidate, or `environments` in {config}), and run again")
        }
        other => {
            let name = if other == ReasonCode::BaselineUnreachable {
                "baseline"
            } else {
                "candidate"
            };
            format!("start the {name}, or correct its address (--{name}, or `environments.{name}.url` in {config}), and run again")
        }
    })
}

pub fn summary_line(style: &Style, report: &Report) -> String {
    let s = &report.summary;
    let mut parts = vec![format!("{} {}", s.total, if s.total == 1 { "scenario" } else { "scenarios" })];
    let mut push = |n: usize, label: &str, paint: &dyn Fn(&str) -> String| {
        if n > 0 {
            parts.push(paint(&format!("{n} {label}")));
        }
    };
    push(s.unchanged, "unchanged", &|t| style.green(t));
    push(s.changed, "changed", &|t| style.red(t));
    push(s.errors, if s.errors == 1 { "error" } else { "errors" }, &|t| style.amber(t));
    push(s.inconclusive, "inconclusive", &|t| style.amber(t));
    push(s.skipped, "skipped", &|t| style.dim(t));
    parts.join(&style.dim("  ·  "))
}

/// What an exit code of a comparison means, in the words of `parity --help`.
pub fn exit_meaning(code: i32) -> &'static str {
    match code {
        exit::PASS => "no policy violation",
        exit::CHANGES => "behavioural changes",
        exit::ENVIRONMENT => "environment errors",
        exit::CONFIG => "invalid configuration or usage",
        exit::CANCELLED => "cancelled",
        _ => "inconclusive, or nothing was compared",
    }
}

/// Whose result is being printed: the run that just ended, or a report read back, by a
/// command that exits 0 unless it was asked to exit as the run did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reading {
    Run,
    Report { exits_as_run: bool },
}

/// One line under a failed outcome: a rule of the policy the run broke, with the exit code
/// that rule gives a run on its own.
fn policy_line(style: &Style, violation: &str, code: Option<i32>) -> String {
    let exit = code.map(|code| format!(" → exit {code}")).unwrap_or_default();
    format!("    {}", style.dim(&format!("policy: {violation}{exit}")))
}

/// The lines under a failed outcome: each rule the run broke with its own exit code, and the
/// exit code of the run, said once. Where one rule was broken its line says it. Where several
/// were, the run has one code all the same (changes come before environment errors, and those
/// before inconclusive results), and a line of its own says which.
fn policy_lines(style: &Style, report: &Report, reading: Reading) -> Vec<String> {
    let codes = report.violation_codes();
    let mut lines: Vec<String> = report
        .policy
        .violations
        .iter()
        .zip(&codes)
        .map(|(violation, code)| policy_line(style, violation, *code))
        .collect();
    let code = report.policy.exit_code;
    let said_by_its_line = codes.len() == 1 && codes[0] == Some(code);
    let of_the_run = format!("{code} ({})", exit_meaning(code));
    let last = match reading {
        Reading::Run if !said_by_its_line => Some(format!("exit code of this run: {of_the_run}")),
        Reading::Report { exits_as_run: true } if !said_by_its_line => Some(format!("exit code of that run: {of_the_run}")),
        Reading::Report { exits_as_run: false } => Some(format!(
            "exit code of that run: {of_the_run}; this command exits 0 unless --exit-code is given"
        )),
        _ => None,
    };
    lines.extend(last.map(|line| format!("    {}", style.dim(&line))));
    lines
}

/// The full human-readable result.
pub fn print_report(style: &Style, report: &Report, verbose: bool, reading: Reading) {
    // Quiet: the outcome line and nothing else. It is the line the full output ends on.
    if style.quiet {
        let headline = style.bold(&render::headline(report));
        style.line(&match (report.run.dry_run, report.policy.verdict) {
            (true, _) => format!("  {headline}"),
            (false, Verdict::Pass) => format!("  {} {headline}", style.green("✓")),
            (false, Verdict::Fail) => format!("  {} {headline}", style.red("✗")),
        });
        // A run that ended without a result on behaviour (environment errors, a usage error,
        // nothing compared) says why, in the line the full output has under its outcome: one
        // line is all a CI log shows, and "nothing was compared" alone names no cause.
        // The line is the rule that decided the exit code, where the run broke several.
        let unconcluded = [exit::ENVIRONMENT, exit::CONFIG, exit::INCONCLUSIVE].contains(&report.policy.exit_code);
        if unconcluded && !report.run.dry_run {
            let codes = report.violation_codes();
            let decided = codes.iter().position(|code| *code == Some(report.policy.exit_code)).unwrap_or(0);
            if let Some(violation) = report.policy.violations.get(decided) {
                style.line(&policy_line(style, violation, codes.get(decided).copied().flatten()));
            }
        }
        return;
    }
    let of = |outcome: Outcome| report.scenarios.iter().filter(move |s| s.outcome == outcome);

    if report.run.dry_run {
        for scenario in &report.scenarios {
            style.line(&format!("  {} {}", style.dim("○"), clean(&scenario.name)));
            if verbose || scenario.steps.len() > 1 {
                for step in &scenario.steps {
                    if let Some(request) = step.baseline.as_ref().and_then(|e| e.request.as_ref()) {
                        style.line(&format!(
                            "      {}",
                            style.dim(&format!("{:<6} {}", request.method, clean(&url_path(&request.url))))
                        ));
                    }
                }
            }
        }
        style.line("");
        style.line(&format!("  {}", style.bold(&render::headline(report))));
        style.line(&format!("  {}", style.dim("No requests were sent. Remove --dry-run to execute.")));
        style.line("");
        return;
    }

    let changed: Vec<_> = of(Outcome::Changed).collect();
    print_changed(style, &changed, verbose);
    // An environment that never answered is the outcome of the run, said once below: the
    // scenarios that could not be executed for it are not listed above it.
    if render::unanswered(report).is_none() {
        let errors: Vec<_> = of(Outcome::Error).collect();
        print_by_reason(style, &errors, verbose, "could not be executed", "environment errors");
    }
    let inconclusive: Vec<_> = of(Outcome::Inconclusive).collect();
    print_by_reason(style, &inconclusive, verbose, "inconclusive", "inconclusive");
    let skipped: Vec<_> = of(Outcome::Skipped).collect();
    if !skipped.is_empty() {
        // Group by reason: a hundred identical "mutation blocked" lines help nobody.
        let mut groups: Vec<(String, usize)> = Vec::new();
        for scenario in &skipped {
            let reason = scenario.reason.clone().unwrap_or_else(|| "skipped".to_string());
            match groups.iter_mut().find(|(r, _)| *r == reason) {
                Some((_, n)) => *n += 1,
                None => groups.push((reason, 1)),
            }
        }
        for (reason, n) in groups {
            style.line(&format!("  {} {}", style.dim("–"), style.bold(&format!("{n} skipped"))));
            style.line(&format!("      {}", style.dim(&wrap(&reason, 96, "      "))));
        }
        style.line("");
    }
    if verbose {
        for scenario in of(Outcome::Unchanged) {
            style.line(&format!(
                "  {} {}",
                glyph(style, scenario.outcome),
                style.dim(&clean(&scenario.name))
            ));
        }
        style.line("");
    }

    let unexercised: Vec<_> = report.scenarios.iter().filter(|s| render::not_exercised(s)).collect();
    if !unexercised.is_empty() {
        let redirects = unexercised
            .iter()
            .any(|s| s.matched == Some(parity_engine::report::Matched::Redirect));
        let errors = unexercised
            .iter()
            .any(|s| s.matched == Some(parity_engine::report::Matched::UnexpectedError));
        style.line(&format!(
            "  {} {}",
            style.amber("!"),
            style.bold(&format!(
                "{} matched only on {} — not exercised",
                if unexercised.len() == 1 {
                    "1 scenario".to_string()
                } else {
                    format!("{} scenarios", unexercised.len())
                },
                match (errors, redirects) {
                    (true, true) => "an error response or a redirect",
                    (false, true) => "a redirect",
                    _ => "an error response",
                }
            ))
        ));
        for scenario in unexercised.iter().take(if verbose { usize::MAX } else { 5 }) {
            style.line(&format!(
                "      {}",
                style.dim(&format!("{}  {}", render::matched_statuses(scenario), clean(&scenario.name)))
            ));
        }
        if !verbose && unexercised.len() > 5 {
            style.line(&format!(
                "      {}",
                style.dim(&format!("… {} more (use --verbose)", unexercised.len() - 5))
            ));
        }
        style.line("");
    }
    if let Some(state) = report
        .state
        .as_ref()
        .filter(|s| !s.differences.is_empty() || s.steps.iter().any(|x| !x.ok))
    {
        style.line(&format!("  {} {}", style.red("✗"), style.bold("Starting state")));
        for step in state.steps.iter().filter(|x| !x.ok) {
            style.line(&format!(
                "      {}",
                style.dim(&format!(
                    "{} · {} · baseline {} · candidate {}",
                    step.phase,
                    clean(&step.name),
                    step.baseline.as_deref().unwrap_or("—"),
                    step.candidate.as_deref().unwrap_or("—")
                ))
            ));
        }
        for difference in state.differences.iter().take(8) {
            style.line(&format!("      ~ {}", clean(&difference.message)));
        }
        style.line("");
    }

    style.line(&format!("  {}", summary_line(style, report)));
    if !verbose {
        for note in shared_notes(report) {
            style.line(&format!("  {}", style.dim(&wrap(&note, 100, "  "))));
        }
    }
    if let Some(breakdown) = render::matched_breakdown(report) {
        style.line(&format!("  {}", style.dim(&format!("unchanged: {breakdown}"))));
    }
    if let Some(line) = render::equivalence_line(report) {
        style.line(&format!("  {}", style.dim(&format!("equivalence: {line}"))));
    }
    if let Some(normalized) = render::normalized_line(report) {
        style.line(&format!("  {}", style.dim(&format!("verified correspondence: {normalized}"))));
    }
    if let Some(approved) = render::approved_line(report) {
        style.line(&format!("  {}", style.dim(&format!("approved rules: {approved}"))));
    }
    if !report.suggestions.is_empty() {
        style.line(&format!(
            "  {}",
            style.bold(&format!(
                "{} proposed, none applied. Review: parity rules",
                if report.suggestions.len() == 1 {
                    "1 rule".to_string()
                } else {
                    format!("{} rules", report.suggestions.len())
                }
            ))
        ));
        for line in render::proposal_lines(report, 5) {
            style.line(&format!("    {}", style.dim(&line)));
        }
    }
    for line in render::identity_lines(report) {
        style.line(&format!("  {}", style.dim(&format!("identity: {line}"))));
    }
    if let Some(state) = render::state_line(report) {
        style.line(&format!("  {}", style.dim(&format!("starting state: {state}"))));
    }
    if let Some(credentials) = render::credentials_line(report) {
        style.line(&format!("  {}", style.dim(&format!("credentials: {credentials}"))));
    }
    style.line(&format!(
        "  {}",
        style.dim(&format!(
            "{} differences · {} requests · {:.1}s · seed {}",
            report.summary.differences,
            report.summary.requests,
            report.run.duration_ms as f64 / 1000.0,
            report.run.seed
        ))
    ));
    style.line("");

    let headline = render::headline(report);
    match report.policy.verdict {
        Verdict::Pass => style.line(&format!("  {} {}", style.green("✓"), style.bold(&headline))),
        Verdict::Fail => {
            style.line(&format!("  {} {}", style.red("✗"), style.bold(&headline)));
            for line in policy_lines(style, report, reading) {
                style.line(&line);
            }
        }
    }
    for warning in &report.policy.warnings {
        style.line(&format!("    {}", style.dim(&format!("warning: {warning}"))));
    }
}

/// GitHub Actions workflow commands. Values are escaped per the runner's rules.
pub fn github_annotations(report: &Report) {
    fn data(s: &str) -> String {
        s.replace('%', "%25").replace('\r', "%0D").replace('\n', "%0A")
    }
    fn property(s: &str) -> String {
        data(s).replace(':', "%3A").replace(',', "%2C")
    }
    let mut emitted = 0;
    for scenario in &report.scenarios {
        let level = match scenario.outcome {
            Outcome::Changed => "error",
            Outcome::Error => "warning",
            Outcome::Inconclusive => "notice",
            _ => continue,
        };
        if emitted == 10 {
            break;
        }
        let title = match scenario.outcome {
            Outcome::Changed => format!("Behaviour changed: {}", scenario.name),
            Outcome::Error => format!("Environment error: {}", scenario.name),
            _ => format!("Inconclusive: {}", scenario.name),
        };
        let file = scenario
            .source
            .file
            .as_deref()
            .map(|f| format!("file={},", property(f)))
            .unwrap_or_default();
        out(&guarded(&format!(
            "::{level} {file}title={}::{}",
            property(&truncate(&title, 120)),
            data(&render::annotation(scenario))
        )));
        emitted += 1;
    }
}
