//! The project's configuration file, as the commands that read it or add to it see it.
//!
//! Reading: a command that sends no request has no use for the value of a `${NAME}` reference,
//! so it loads the configuration without one and says which are unset.
//!
//! Adding: `init` and `import` put a line into `parity.yaml` without rewriting the file, so
//! its comments and layout stay as they were. The change is decided on the parsed
//! configuration: the edited text is kept only if it parses to exactly the configuration that
//! was meant, and nothing is reported as done until the file has been read back.

use parity_engine::config::{interpolate_str, Config, ConfigError};
use parity_engine::sources::import::{self, Kind};
use serde_yaml_ng::{Mapping, Value};
use std::path::{Component, Path, PathBuf};

// ───────────────────────────── variables ─────────────────────────────

/// A `${NAME}` the process environment does not provide, and each place of the configuration
/// that refers to it (`environments.baseline.auth.bearer`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unset {
    pub name: String,
    pub used_by: Vec<String>,
}

impl Unset {
    /// `API_TOKEN, which the baseline and candidate environments need (auth.bearer)`.
    pub fn describe(&self) -> String {
        let mut environments: Vec<(&str, Vec<&str>)> = Vec::new();
        let mut elsewhere: Vec<&str> = Vec::new();
        for place in &self.used_by {
            let within = ["baseline", "candidate"]
                .into_iter()
                .find_map(|name| Some((name, place.strip_prefix("environments.")?.strip_prefix(name)?.strip_prefix('.')?)));
            match within {
                Some((name, rest)) => match environments.iter_mut().find(|(known, _)| *known == name) {
                    Some((_, places)) => places.push(rest),
                    None => environments.push((name, vec![rest])),
                },
                None => elsewhere.push(place),
            }
        }
        let mut text = match environments.as_slice() {
            [] => String::new(),
            [(name, places)] => format!("which the {name} environment needs ({})", places.join(", ")),
            [(first, places), (second, others)] if places == others => {
                format!("which the {first} and {second} environments need ({})", places.join(", "))
            }
            several => format!(
                "which {}",
                several
                    .iter()
                    .map(|(name, places)| format!("the {name} environment needs ({})", places.join(", ")))
                    .collect::<Vec<_>>()
                    .join(" and ")
            ),
        };
        if !elsewhere.is_empty() {
            text.push_str(if text.is_empty() { "used at " } else { ", and which is used at " });
            text.push_str(&elsewhere.join(", "));
        }
        format!("{}, {text}", self.name)
    }

    /// Whether any use is outside the two environments (in the sources or the starting state,
    /// say), where it can change which scenarios exist.
    pub fn beyond_environments(&self) -> bool {
        self.used_by.iter().any(|place| !place.starts_with("environments."))
    }
}

fn find_unset(value: &Value, at: &str, env: &dyn Fn(&str) -> Option<String>, out: &mut Vec<Unset>) {
    match value {
        Value::String(text) if text.contains("${") => {
            // The engine's own reading of the text decides what a reference is.
            let mut missing = Vec::new();
            interpolate_str(text, env, &mut Vec::new(), &mut missing);
            for name in missing {
                match out.iter_mut().find(|known| known.name == name) {
                    Some(known) if known.used_by.iter().any(|place| place == at) => {}
                    Some(known) => known.used_by.push(at.to_string()),
                    None => out.push(Unset {
                        name,
                        used_by: vec![at.to_string()],
                    }),
                }
            }
        }
        Value::Sequence(items) => {
            for (index, item) in items.iter().enumerate() {
                find_unset(item, &format!("{at}[{index}]"), env, out);
            }
        }
        Value::Mapping(map) => {
            for (key, item) in map {
                let key = match key {
                    Value::String(key) => key.clone(),
                    other => serde_yaml_ng::to_string(other).unwrap_or_default().trim().to_string(),
                };
                let place = if at.is_empty() { key } else { format!("{at}.{key}") };
                find_unset(item, &place, env, out);
            }
        }
        Value::Tagged(tagged) => find_unset(&tagged.value, at, env, out),
        _ => {}
    }
}

/// The variables a configuration refers to without a default and `env` does not provide.
pub fn unset_variables(raw: &str, env: &dyn Fn(&str) -> Option<String>) -> Vec<Unset> {
    let mut out = Vec::new();
    if let Ok(tree) = serde_yaml_ng::from_str::<Value>(raw) {
        find_unset(&tree, "", env, &mut out);
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// The configuration text with an empty default given to every reference to an unset
/// variable: `${NAME}` becomes `${NAME:-}`. The engine then reads the file as it is written
/// and puts nothing where the value would be. Lines keep their numbers.
fn with_empty_defaults(raw: &str, unset: &[Unset]) -> String {
    let mut out = String::with_capacity(raw.len() + 2 * unset.len());
    let mut rest = raw;
    while let Some(start) = rest.find("${") {
        let (before, after) = (&rest[..start + 2], &rest[start + 2..]);
        out.push_str(before);
        rest = after;
        // `$${` is a literal `${`, and a reference does not run over the end of its line.
        if before.ends_with("$${") {
            continue;
        }
        let Some(end) = after.find(['}', '\n']).filter(|end| after[*end..].starts_with('}')) else {
            continue;
        };
        let expression = &after[..end];
        out.push_str(expression);
        if !expression.contains(":-") && unset.iter().any(|variable| variable.name == expression.trim()) {
            out.push_str(":-");
        }
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

/// A configuration, and the variables it refers to that are not set.
pub struct Project {
    pub config: Config,
    pub unset: Vec<Unset>,
}

fn process_env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

/// An address has to say how it is reached. Without a scheme, `127.0.0.1:8080` and
/// `api.example.test` are not addresses to a URL parser, and its complaint helps nobody.
pub fn check_address(name: &str, url: &str) -> Result<(), ConfigError> {
    let url = url.trim();
    if url.is_empty() || url.contains("://") || url.contains("${") {
        return Ok(());
    }
    Err(ConfigError::new(format!("the {name} address `{url}` has no scheme")).hint(format!("write it as http://{url} (or https://{url})")))
}

/// Parses configuration text that sits at `path`, without requiring its variables to be set.
pub fn parse(raw: &str, path: &Path, base_dir: PathBuf) -> Result<Project, ConfigError> {
    // An address written without a scheme is called that wherever it is written.
    if let Ok(tree) = serde_yaml_ng::from_str::<Value>(raw) {
        for name in ["baseline", "candidate"] {
            let written = tree
                .get("environments")
                .and_then(|all| all.get(name))
                .and_then(|own| own.get("url"));
            if let Some(url) = written.and_then(Value::as_str) {
                check_address(name, url).map_err(|error| error.in_file(path))?;
            }
        }
    }
    let unset = unset_variables(raw, &process_env);
    let mut config = if unset.is_empty() {
        Config::parse(raw, path, base_dir, &process_env)?
    } else {
        Config::parse(&with_empty_defaults(raw, &unset), path, base_dir, &process_env)?
    };
    config.load_rules()?;
    Ok(Project { config, unset })
}

/// Reads a configuration file without requiring its variables to be set. A command that is
/// about to send requests then refuses with [`unset_error`]; one that sends nothing goes on.
pub fn load(path: &Path) -> Result<Project, ConfigError> {
    match std::fs::read_to_string(path) {
        Ok(raw) => parse(&raw, path, base_dir(path)),
        // The engine's loader has the words for a file that cannot be read.
        Err(_) => Config::load(path).map(|config| Project { config, unset: Vec::new() }),
    }
}

/// The directory the paths in a configuration file are relative to.
pub fn base_dir(path: &Path) -> PathBuf {
    path.parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
        .to_path_buf()
}

/// `environment variable not set: NAME, which the … environment needs (…)`.
pub fn unset_message(unset: &[Unset]) -> String {
    format!(
        "environment variable{} not set: {}",
        if unset.len() == 1 { "" } else { "s" },
        unset.iter().map(Unset::describe).collect::<Vec<_>>().join("; ")
    )
}

/// The refusal of a command that needs the values: it names each variable and what needs it.
pub fn unset_error(path: &Path, unset: &[Unset]) -> ConfigError {
    ConfigError::new(unset_message(unset))
        .in_file(path)
        .hint("export the variable, or give it a default with ${NAME:-default}")
}

// ───────────────────────────── adding to the file ─────────────────────────────

/// What became of a request to add something to the configuration file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Edit {
    /// It is in the file now, where it belongs, and the file was read back.
    Added,
    /// It is in the file now, in a marked block at the end, because the file had no place for it.
    Appended,
    /// The configuration already had it. The file was not touched.
    Present,
    /// There is no configuration file.
    NoConfig,
    /// The file holds exactly what it held; why.
    Unchanged(String),
}

impl Edit {
    /// Whether the configuration has it now.
    pub fn holds(&self) -> bool {
        matches!(self, Edit::Added | Edit::Appended | Edit::Present)
    }
}

enum Refused {
    /// The edited text does not parse to the configuration that was meant.
    Different,
    /// The file could not be written, or did not hold what was written.
    Io(String),
}

/// Replaces the file's text by `edited` if, and only if, `edited` parses to exactly
/// `expected`, then reads the file back. On any failure the file holds what it held.
fn commit(path: &Path, original: &str, edited: &str, expected: &Value) -> Result<(), Refused> {
    match serde_yaml_ng::from_str::<Value>(edited) {
        Ok(parsed) if &parsed == expected => {}
        _ => return Err(Refused::Different),
    }
    std::fs::write(path, edited).map_err(|e| Refused::Io(format!("it cannot be written: {e}")))?;
    match std::fs::read_to_string(path) {
        Ok(now) if now == edited => Ok(()),
        _ => {
            let _ = std::fs::write(path, original);
            Err(Refused::Io("it did not hold what was written to it".to_string()))
        }
    }
}

fn read_tree(path: &Path) -> Result<(String, Value), Edit> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(Edit::NoConfig),
        Err(e) => return Err(Edit::Unchanged(format!("it cannot be read: {e}"))),
    };
    match serde_yaml_ng::from_str::<Value>(&text) {
        Ok(tree @ Value::Mapping(_)) => Ok((text, tree)),
        Ok(_) => Err(Edit::Unchanged("it is not a configuration".to_string())),
        Err(e) => Err(Edit::Unchanged(format!("it is not valid YAML: {e}"))),
    }
}

fn line_ending(row: &str) -> &str {
    if row.ends_with("\r\n") {
        "\r\n"
    } else if row.ends_with('\n') {
        "\n"
    } else {
        ""
    }
}

fn indentation(row: &str) -> usize {
    row.len() - row.trim_start().len()
}

/// Neither blank nor a comment.
fn significant(row: &str) -> bool {
    let text = row.trim();
    !text.is_empty() && !text.starts_with('#')
}

/// For a row that is `key:` at the given indentation, what follows the colon.
fn after_key<'a>(row: &'a str, indent: usize, key: &str) -> Option<&'a str> {
    (indentation(row) == indent)
        .then(|| row.trim_start().strip_prefix(key)?.strip_prefix(':'))
        .flatten()
        .map(str::trim)
}

/// A value written as YAML on one line: plain where that reads back as the same text, quoted
/// otherwise.
pub fn scalar(text: &str) -> String {
    let plain = serde_yaml_ng::from_str::<Value>(&format!("k: {text}"))
        .ok()
        .is_some_and(|parsed| parsed.get("k").and_then(Value::as_str) == Some(text));
    if plain {
        text.to_string()
    } else {
        serde_json::to_string(text).unwrap_or_else(|_| text.to_string())
    }
}

fn normal(path: &str) -> PathBuf {
    Path::new(path)
        .components()
        .filter(|part| !matches!(part, Component::CurDir))
        .collect()
}

/// Whether a `sources` entry already reads `path`: the same file under the same key, or, for
/// workflows, a directory above it (a workflows directory is read with everything under it).
fn reads(entry: &Value, key: &str, path: &str) -> bool {
    let Some(listed) = entry.get(key).and_then(Value::as_str) else {
        return false;
    };
    let (listed, wanted) = (normal(listed), normal(path));
    listed == wanted || (key == "workflows" && wanted.starts_with(&listed))
}

/// Puts `item` directly under the top-level `key:` of a block-style file, at the indentation
/// the entries already there have.
fn insert_under(text: &str, key: &str, item: &str) -> Option<String> {
    let rows: Vec<&str> = text.split_inclusive('\n').collect();
    let at = rows
        .iter()
        .position(|row| after_key(row.trim_end(), 0, key).is_some_and(|rest| rest.is_empty() || rest.starts_with('#')))?;
    let indent = rows[at + 1..]
        .iter()
        .find(|row| significant(row))
        .filter(|row| row.trim() == "-" || row.trim_start().starts_with("- "))
        .map_or(2, |row| indentation(row));
    let newline = match line_ending(rows[at]) {
        "" => "\n",
        ending => ending,
    };
    let mut out = String::with_capacity(text.len() + item.len() + indent + 2);
    for (index, row) in rows.iter().enumerate() {
        out.push_str(row);
        if index == at {
            if line_ending(row).is_empty() {
                out.push_str(newline);
            }
            out.push_str(&" ".repeat(indent));
            out.push_str(item);
            out.push_str(newline);
        }
    }
    Some(out)
}

/// Turns a top-level `key: []` into a block list holding `item`. A comment on the line stays.
fn replace_empty_list(text: &str, key: &str, item: &str) -> Option<String> {
    let rows: Vec<&str> = text.split_inclusive('\n').collect();
    let empty = |rest: &str| matches!(serde_yaml_ng::from_str::<Value>(rest), Ok(Value::Sequence(items)) if items.is_empty());
    let at = rows.iter().position(|row| after_key(row.trim_end(), 0, key).is_some_and(&empty))?;
    let newline = match line_ending(rows[at]) {
        "" => "\n",
        ending => ending,
    };
    let comment = rows[at].find('#').map(|start| format!("  {}", rows[at][start..].trim_end()));
    let mut out = String::with_capacity(text.len() + item.len() + 4);
    for (index, row) in rows.iter().enumerate() {
        if index == at {
            out.push_str(&format!("{key}:{}{newline}  {item}{newline}", comment.as_deref().unwrap_or("")));
        } else {
            out.push_str(row);
        }
    }
    Some(out)
}

/// Adds a marked block for a top-level key the file does not have.
fn append_block(text: &str, key: &str, item: &str, by: &str) -> String {
    let newline = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let mut out = text.to_string();
    if !out.is_empty() && !out.ends_with('\n') {
        out.push_str(newline);
    }
    out.push_str(&format!(
        "{newline}# Added by `{by}`: this file had no `{key}`.{newline}{key}:{newline}  {item}{newline}"
    ));
    out
}

/// Lists a source (`key: path`) in the configuration, first among its sources. `by` is the
/// command doing it, named in the comment that marks a block added at the end of the file.
pub fn add_source(config_path: &Path, key: &str, path: &str, by: &str) -> Edit {
    let (text, old) = match read_tree(config_path) {
        Ok(read) => read,
        Err(outcome) => return outcome,
    };
    let listed = match old.get("sources") {
        Some(Value::Sequence(entries)) => entries.as_slice(),
        _ => &[],
    };
    if listed.iter().any(|entry| reads(entry, key, path)) {
        return Edit::Present;
    }
    // The configuration that is meant: the one in the file, with this source first.
    let entry = Value::Mapping(Mapping::from_iter([(Value::from(key), Value::from(path))]));
    let mut expected = old.clone();
    let has_key = match expected.as_mapping_mut().map(|root| (root.contains_key("sources"), root)) {
        Some((true, root)) => match root.get_mut("sources") {
            Some(Value::Sequence(entries)) => {
                entries.insert(0, entry);
                true
            }
            Some(slot @ Value::Null) => {
                *slot = Value::Sequence(vec![entry]);
                true
            }
            _ => return Edit::Unchanged("its `sources` is not a list".to_string()),
        },
        Some((false, root)) => {
            root.insert(Value::from("sources"), Value::Sequence(vec![entry]));
            false
        }
        None => return Edit::Unchanged("it is not a configuration".to_string()),
    };
    let item = format!("- {key}: {}", scalar(path));
    let attempts: Vec<(String, Edit)> = if has_key {
        [insert_under(&text, "sources", &item), replace_empty_list(&text, "sources", &item)]
            .into_iter()
            .flatten()
            .map(|edited| (edited, Edit::Added))
            .collect()
    } else {
        vec![(append_block(&text, "sources", &item, by), Edit::Appended)]
    };
    for (edited, outcome) in attempts {
        match commit(config_path, &text, &edited, &expected) {
            Ok(()) => return outcome,
            Err(Refused::Io(problem)) => return Edit::Unchanged(problem),
            Err(Refused::Different) => {}
        }
    }
    Edit::Unchanged("its `sources` are written in a way that cannot be added to without rewriting the file".to_string())
}

/// Gives an environment its `auth`, written as the YAML of what goes under `auth:`
/// (`bearer: ${API_TOKEN}`). An environment that already has one is left alone.
pub fn add_auth(config_path: &Path, environment: &str, auth: &str) -> Edit {
    let (text, old) = match read_tree(config_path) {
        Ok(read) => read,
        Err(outcome) => return outcome,
    };
    let Ok(value) = serde_yaml_ng::from_str::<Value>(auth) else {
        return Edit::Unchanged("the credential cannot be written as YAML".to_string());
    };
    let mut expected = old.clone();
    match expected
        .get_mut("environments")
        .and_then(|all| all.get_mut(environment))
        .and_then(Value::as_mapping_mut)
    {
        Some(settings) if settings.contains_key("auth") => return Edit::Present,
        Some(settings) => {
            settings.insert(Value::from("auth"), value);
        }
        None => return Edit::Unchanged(format!("it has no `environments.{environment}` to add to")),
    }
    let rows: Vec<&str> = text.split_inclusive('\n').collect();
    let edited = (|| {
        let block = rows
            .iter()
            .position(|row| after_key(row.trim_end(), 0, "environments").is_some_and(|rest| rest.is_empty() || rest.starts_with('#')))?;
        // The environment's own line: the first `name:` below, before the next top-level key.
        let end = rows[block + 1..]
            .iter()
            .position(|row| significant(row) && indentation(row) == 0)
            .map_or(rows.len(), |offset| block + 1 + offset);
        let own = (block + 1..end).find(|index| {
            let row = rows[*index].trim_end();
            indentation(row) > 0
                && after_key(row, indentation(row), environment).is_some_and(|rest| rest.is_empty() || rest.starts_with('#'))
        })?;
        let depth = indentation(rows[own]);
        let members: Vec<usize> = (own + 1..end)
            .take_while(|index| !significant(rows[*index]) || indentation(rows[*index]) > depth)
            .filter(|index| significant(rows[*index]))
            .collect();
        let indent = indentation(rows[*members.first()?]);
        // After the address when there is one, so that the block reads as `init` writes it.
        let after = members
            .iter()
            .copied()
            .find(|index| after_key(rows[*index].trim_end(), indent, "url").is_some())
            .unwrap_or(own);
        let newline = match line_ending(rows[after]) {
            "" => "\n",
            ending => ending,
        };
        let pad = " ".repeat(indent);
        let mut out = String::with_capacity(text.len() + auth.len() + 2 * indent + 16);
        for (index, row) in rows.iter().enumerate() {
            out.push_str(row);
            if index == after {
                if line_ending(row).is_empty() {
                    out.push_str(newline);
                }
                out.push_str(&format!("{pad}auth:{newline}{pad}  {auth}{newline}"));
            }
        }
        Some(out)
    })();
    match edited.map(|edited| commit(config_path, &text, &edited, &expected)) {
        Some(Ok(())) => Edit::Added,
        Some(Err(Refused::Io(problem))) => Edit::Unchanged(problem),
        _ => Edit::Unchanged("its `environments` are written in a way that cannot be added to without rewriting the file".to_string()),
    }
}

/// Whether `path` is `root` or lies under it, comparing the paths as written.
pub fn within(path: &Path, root: &Path) -> bool {
    let plain = |path: &Path| -> PathBuf { path.components().filter(|part| !matches!(part, Component::CurDir)).collect() };
    plain(path).starts_with(plain(root))
}

/// Whether two paths written differently (`./a/b`, `a/b/`) name the same place.
pub fn same_path(one: &str, other: &str) -> bool {
    normal(one) == normal(other)
}

/// The scenario files under a project's `tests/parity/`, by what they are: workflows first,
/// request files second, as paths from the project directory. A file is a request file when
/// its content says so; any other YAML file there is taken for a workflow, as a `workflows`
/// directory source would take it.
pub fn scenario_files(dir: &Path) -> (Vec<String>, Vec<String>) {
    let (mut workflows, mut requests) = (Vec::new(), Vec::new());
    let mut pending = vec![PathBuf::from("tests/parity")];
    while let Some(relative) = pending.pop() {
        let Ok(entries) = std::fs::read_dir(dir.join(&relative)) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = relative.join(entry.file_name());
            let path = entry.path();
            if path.is_dir() {
                pending.push(name);
            } else if matches!(path.extension().and_then(|e| e.to_str()), Some("yaml") | Some("yml")) {
                let shown = name.to_string_lossy().replace('\\', "/");
                match std::fs::read_to_string(&path).ok().as_deref().and_then(import::detect) {
                    Some(Kind::Requests) => requests.push(shown),
                    _ => workflows.push(shown),
                }
            }
        }
    }
    workflows.sort();
    requests.sort();
    (workflows, requests)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str, text: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("parity-project-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("parity.yaml");
        std::fs::write(&path, text).unwrap();
        path
    }

    fn sources(path: &Path) -> Vec<String> {
        let tree: Value = serde_yaml_ng::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        tree.get("sources")
            .and_then(Value::as_sequence)
            .map(|entries| {
                entries
                    .iter()
                    .flat_map(|entry| entry.as_mapping().into_iter().flatten())
                    .map(|(key, value)| format!("{}={}", key.as_str().unwrap_or("?"), value.as_str().unwrap_or("?")))
                    .collect()
            })
            .unwrap_or_default()
    }

    // F44: a commented template line is not a source; the edit is judged by what the file parses to.
    #[test]
    fn a_commented_line_is_not_a_listed_source() {
        let before = "version: 1\nsources:\n  # - openapi: ./openapi.yaml   # generate requests\n  # - postman: ./collection.postman.json\n\npolicy:\n  inconclusive: warn\n";
        let path = scratch("commented", before);
        assert_eq!(add_source(&path, "openapi", "./openapi.yaml", "parity import"), Edit::Added);
        assert_eq!(sources(&path), ["openapi=./openapi.yaml"]);
        assert_eq!(
            add_source(&path, "postman", "./collection.postman.json", "parity import"),
            Edit::Added
        );
        assert_eq!(sources(&path), ["postman=./collection.postman.json", "openapi=./openapi.yaml"]);
        // Every line that was there is still there, in order: only lines were added.
        let after = std::fs::read_to_string(&path).unwrap();
        let mut rest = after.lines();
        for line in before.lines() {
            assert!(rest.any(|kept| kept == line), "lost `{line}`");
        }
        // A second request changes nothing and says the source is there.
        assert_eq!(add_source(&path, "openapi", "openapi.yaml", "parity import"), Edit::Present);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), after);
    }

    // F44: every form a `sources` section takes is either added to correctly or left untouched.
    #[test]
    fn each_form_of_the_sources_section_is_added_to_or_left_alone() {
        let item = ("har", "./session.har");
        // (file, outcome, sources afterwards)
        let cases: [(&str, Edit, &[&str]); 9] = [
            (
                "version: 1\nsources:\n  - openapi: ./a.yaml\n",
                Edit::Added,
                &["har=./session.har", "openapi=./a.yaml"],
            ),
            // Entries at the key's own indentation.
            (
                "version: 1\nsources:\n- openapi: ./a.yaml\n- requests: ./b.yaml\n",
                Edit::Added,
                &["har=./session.har", "openapi=./a.yaml", "requests=./b.yaml"],
            ),
            (
                "version: 1\nsources:\n    - openapi: ./a.yaml\n",
                Edit::Added,
                &["har=./session.har", "openapi=./a.yaml"],
            ),
            (
                "version: 1\nsources:   # what to compare\n  # nothing yet\npolicy:\n  inconclusive: warn\n",
                Edit::Added,
                &["har=./session.har"],
            ),
            ("version: 1\nsources: []  # none yet\n", Edit::Added, &["har=./session.har"]),
            // The last line, with no line ending.
            ("version: 1\nsources:", Edit::Added, &["har=./session.har"]),
            (
                "version: 1\r\nsources:\r\n  - openapi: ./a.yaml\r\n",
                Edit::Added,
                &["har=./session.har", "openapi=./a.yaml"],
            ),
            // No `sources` at all: a marked block at the end.
            ("version: 1\npolicy:\n  inconclusive: warn", Edit::Appended, &["har=./session.har"]),
            // A list written on one line cannot be added to without rewriting it.
            (
                "version: 1\nsources: [{ openapi: ./a.yaml }]\n",
                Edit::Unchanged(String::new()),
                &["openapi=./a.yaml"],
            ),
        ];
        for (index, (before, outcome, expected)) in cases.into_iter().enumerate() {
            let path = scratch(&format!("form-{index}"), before);
            let got = add_source(&path, item.0, item.1, "parity import");
            let after = std::fs::read_to_string(&path).unwrap();
            match (&outcome, &got) {
                (Edit::Unchanged(_), Edit::Unchanged(reason)) => {
                    assert!(!reason.is_empty());
                    assert_eq!(after, before, "a file that is not added to is not touched");
                }
                _ => assert_eq!(got, outcome, "case {index}: {before:?}"),
            }
            assert_eq!(sources(&path), expected, "case {index}: {after:?}");
            if got == Edit::Appended {
                assert!(
                    after.starts_with(before) && after.contains("# Added by `parity import`"),
                    "{after:?}"
                );
            }
            if before.contains("\r\n") {
                assert!(
                    !after.replace("\r\n", "").contains('\n'),
                    "line endings stay as they were: {after:?}"
                );
            }
        }
    }

    // F44: a path that plain YAML would read as something else is quoted, not mangled.
    #[test]
    fn a_path_is_written_so_that_it_reads_back_as_itself() {
        for name in ["./my api.yaml", "./notes #2.yaml", "./a: b.json", "./ünïcode.yaml", "./it's.yaml"] {
            let path = scratch("quoted", "version: 1\nsources:\n  - openapi: ./a.yaml\n");
            assert_eq!(add_source(&path, "postman", name, "parity import"), Edit::Added, "{name}");
            assert_eq!(sources(&path), [format!("postman={name}"), "openapi=./a.yaml".to_string()]);
        }
    }

    // A workflows directory reads everything under it: a file inside is already a source.
    #[test]
    fn a_workflows_directory_already_reads_the_files_under_it() {
        let path = scratch("covered", "version: 1\nsources:\n  - workflows: ./tests/parity/\n");
        assert_eq!(
            add_source(&path, "workflows", "./tests/parity/session.workflows.yaml", "parity import"),
            Edit::Present
        );
        assert_eq!(
            add_source(&path, "workflows", "./tests/other/flow.yaml", "parity import"),
            Edit::Added
        );
        // The same path under another key is another source.
        assert_eq!(add_source(&path, "requests", "./tests/parity/", "parity import"), Edit::Added);
    }

    #[test]
    fn a_file_that_is_missing_or_not_yaml_is_reported_as_such() {
        let path = scratch("broken", "version: 1\nsources: [\n");
        assert!(
            matches!(add_source(&path, "har", "./x.har", "parity import"), Edit::Unchanged(reason) if reason.contains("not valid YAML"))
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "version: 1\nsources: [\n");
        assert_eq!(
            add_source(&path.with_file_name("absent.yaml"), "har", "./x.har", "parity import"),
            Edit::NoConfig
        );
    }

    // F79: credentials are added to a configuration that exists, without rewriting it.
    #[test]
    fn credentials_are_added_to_an_environment_that_has_none() {
        let before = "# mine\nversion: 1\n\nenvironments:\n  baseline:\n    url: http://localhost:8080   # the old one\n    timeout_ms: 500\n  candidate:\n    url: http://localhost:8081\n    auth:\n      bearer: ${OTHER}\n\nsources:\n  - openapi: ./a.yaml\n";
        let path = scratch("auth", before);
        assert_eq!(add_auth(&path, "baseline", "bearer: ${API_TOKEN}"), Edit::Added);
        assert_eq!(add_auth(&path, "candidate", "bearer: ${API_TOKEN}"), Edit::Present);
        let after = std::fs::read_to_string(&path).unwrap();
        assert_eq!(
            after,
            before.replace("# the old one\n", "# the old one\n    auth:\n      bearer: ${API_TOKEN}\n"),
            "the lines go under the address, and nothing else moves"
        );
        // Written on one line, an environment cannot be added to; the file is not touched.
        let flow = "version: 1\nenvironments:\n  baseline: { url: \"http://a.test\" }\n  candidate: { url: \"http://b.test\" }\n";
        let path = scratch("auth-flow", flow);
        assert!(matches!(add_auth(&path, "baseline", "bearer: ${API_TOKEN}"), Edit::Unchanged(_)));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), flow);
    }

    // F95: which variables are unset, where they are used, and how that is said.
    #[test]
    fn unset_variables_are_found_with_the_places_that_use_them() {
        let raw = "version: 1\nenvironments:\n  baseline:\n    url: http://a.test\n    auth:\n      bearer: ${API_TOKEN}\n  candidate:\n    url: ${CANDIDATE_URL:-http://b.test}\n    auth:\n      bearer: ${API_TOKEN}\n    headers:\n      x-tenant: \"t-${TENANT}\"\nstate:\n  reset:\n    - request: POST /reset\n      headers:\n        x-admin: ${ADMIN}\n# ${IN_A_COMMENT}\nname: \"$${LITERAL}\"\n";
        let env = |name: &str| (name == "TENANT").then(|| "acme".to_string());
        let unset = unset_variables(raw, &env);
        assert_eq!(unset.iter().map(|u| u.name.as_str()).collect::<Vec<_>>(), ["ADMIN", "API_TOKEN"]);
        assert_eq!(
            unset[1].used_by,
            ["environments.baseline.auth.bearer", "environments.candidate.auth.bearer"]
        );
        assert_eq!(
            unset[1].describe(),
            "API_TOKEN, which the baseline and candidate environments need (auth.bearer)"
        );
        assert_eq!(unset[0].describe(), "ADMIN, used at state.reset[0].headers.x-admin");
        assert!(unset[0].beyond_environments() && !unset[1].beyond_environments());
        assert_eq!(
            unset_message(&unset),
            "environment variables not set: ADMIN, used at state.reset[0].headers.x-admin; API_TOKEN, which the baseline and candidate environments need (auth.bearer)"
        );
        let one = Unset {
            name: "KEY".into(),
            used_by: vec![
                "environments.candidate.auth.header.value".into(),
                "sources[0].requests[0].headers.x".into(),
            ],
        };
        assert_eq!(
            one.describe(),
            "KEY, which the candidate environment needs (auth.header.value), and which is used at sources[0].requests[0].headers.x"
        );
    }

    // F95: the engine reads the tolerant text exactly as it reads the original with the
    // variables empty, and nothing else in the file changes.
    #[test]
    fn an_unset_variable_is_read_as_empty_and_nothing_else_changes() {
        let raw = "a: ${UNSET}\nb: \"x-${UNSET}-y ${SET} ${OTHER:-kept}\"\nc: $${UNSET}\nd: ${UNCLOSED\ne: ${ UNSET }\n";
        let unset = vec![Unset {
            name: "UNSET".into(),
            used_by: Vec::new(),
        }];
        let tolerant = with_empty_defaults(raw, &unset);
        assert_eq!(
            tolerant,
            "a: ${UNSET:-}\nb: \"x-${UNSET:-}-y ${SET} ${OTHER:-kept}\"\nc: $${UNSET}\nd: ${UNCLOSED\ne: ${ UNSET :-}\n"
        );
        assert_eq!(tolerant.lines().count(), raw.lines().count());
        let env = |name: &str| (name == "SET").then(|| "value".to_string());
        for (line, expected) in tolerant
            .lines()
            .zip(["a: ", "b: \"x--y value kept\"", "c: ${UNSET}", "d: ${UNCLOSED", "e: "])
        {
            let mut missing = Vec::new();
            assert_eq!(interpolate_str(line, &env, &mut Vec::new(), &mut missing), expected);
            assert!(missing.is_empty(), "{line}");
        }
    }

    #[test]
    fn a_configuration_loads_without_its_credentials_and_says_which_are_unset() {
        let raw = "version: 1\nenvironments:\n  baseline:\n    url: http://a.test\n    auth:\n      bearer: ${PARITY_TEST_SURELY_UNSET_TOKEN}\n  candidate:\n    url: http://b.test\n";
        let project = parse(raw, Path::new("parity.yaml"), std::env::temp_dir().join("parity-project-no-rules")).unwrap();
        assert_eq!(project.unset.len(), 1);
        assert!(project.config.secrets.is_empty(), "nothing stands in for the value");
        let error = unset_error(Path::new("parity.yaml"), &project.unset);
        assert_eq!(
            error.to_string(),
            "parity.yaml: environment variable not set: PARITY_TEST_SURELY_UNSET_TOKEN, which the baseline environment needs (auth.bearer)"
        );
        // A mistake in the file is still reported where it is.
        let wrong = raw.replace("    url: http://b.test\n", "    url: http://b.test\n    colour: blue\n");
        let error = parse(&wrong, Path::new("parity.yaml"), PathBuf::from(".")).err().unwrap();
        assert_eq!(error.line, Some(9), "{error}");
    }

    #[test]
    fn scenario_files_are_told_apart_by_what_they_hold() {
        let dir = std::env::temp_dir().join(format!("parity-project-{}-files", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("tests/parity/requests")).unwrap();
        std::fs::write(
            dir.join("tests/parity/checkout.yaml"),
            "name: Checkout\nsteps:\n  - request: GET /items\n",
        )
        .unwrap();
        std::fs::write(dir.join("tests/parity/requests/calls.yaml"), "requests:\n  - path: /items\n").unwrap();
        std::fs::write(dir.join("tests/parity/requests.yml"), "requests:\n  - path: /items\n").unwrap();
        std::fs::write(dir.join("tests/parity/example.yaml.txt"), "name: Example\nsteps: []\n").unwrap();
        assert_eq!(
            scenario_files(&dir),
            (
                vec!["tests/parity/checkout.yaml".to_string()],
                vec![
                    "tests/parity/requests.yml".to_string(),
                    "tests/parity/requests/calls.yaml".to_string()
                ]
            )
        );
        assert_eq!(scenario_files(&dir.join("nowhere")), (Vec::new(), Vec::new()));
        assert!(within(Path::new("./tests/parity/requests/a.yaml"), Path::new("tests/parity/")));
        assert!(!within(Path::new("tests/requests/a.yaml"), Path::new("./tests/parity")));
    }
}
