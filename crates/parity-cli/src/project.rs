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
    /// The places among them where Parity reads the value itself, whatever the command: the
    /// name of a file it opens, a pattern that selects scenarios, a rule of the comparison.
    /// The other places are used only when a comparison runs.
    pub read: Vec<String>,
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

    /// Whether the variable gives an environment its address.
    pub fn is_address_of(&self, environment: &str) -> bool {
        self.used_by.contains(&address_place(environment))
    }
}

/// Where an environment's address is written.
fn address_place(environment: &str) -> String {
    format!("environments.{environment}.url")
}

/// An environment's address was given on the command line: the variables the configuration
/// takes it from are not needed for that any more.
pub fn address_given(unset: &mut Vec<Unset>, environment: &str) {
    let place = address_place(environment);
    for variable in unset.iter_mut() {
        variable.used_by.retain(|used| *used != place);
    }
    unset.retain(|variable| !variable.used_by.is_empty());
}

/// A step from the top of the configuration to one of its values.
enum Step {
    Key(String),
    Index(usize),
}

/// `environments.baseline.auth.bearer`, `sources[0].requests[2].headers.x-tenant`.
fn place(path: &[Step]) -> String {
    let mut text = String::new();
    for step in path {
        match step {
            Step::Key(key) if text.is_empty() => text.push_str(key),
            Step::Key(key) => {
                text.push('.');
                text.push_str(key);
            }
            Step::Index(index) => text.push_str(&format!("[{index}]")),
        }
    }
    text
}

/// Whether the value at this place is used only when a comparison runs: it is sent to an
/// environment, or handed to a command that prepares one. A command that sends nothing can
/// do its work without such a value. Every other place is read by Parity itself, and a place
/// this function does not know is taken for one of those.
fn used_only_by_a_run(path: &[Step]) -> bool {
    use Step::{Index, Key};
    // What a request carries, where a request is written out in the configuration.
    let carried = |member: &Step| matches!(member, Key(key) if ["headers", "query", "body", "body_text"].contains(&key.as_str()));
    match path {
        // An environment's address, credentials, headers, query and variables.
        [Key(top), ..] if top == "environments" => true,
        // A request listed in the configuration itself: `sources[0].requests[2].headers.…`.
        [Key(top), Index(_), Key(kind), Index(_), member, ..] if top == "sources" && kind == "requests" => carried(member),
        // A step that prepares or checks the starting state: its command, or what its request carries.
        [Key(top), Key(_), Index(_), Key(what)] if top == "state" => what == "command",
        [Key(top), Key(_), Index(_), Key(what), member, ..] if top == "state" && what == "request" => carried(member),
        _ => false,
    }
}

fn find_unset(value: &Value, path: &mut Vec<Step>, env: &dyn Fn(&str) -> Option<String>, out: &mut Vec<Unset>) {
    match value {
        Value::String(text) if text.contains("${") => {
            // The engine's own reading of the text decides what a reference is.
            let mut missing = Vec::new();
            interpolate_str(text, env, &mut Vec::new(), &mut missing);
            let at = place(path);
            let read = !used_only_by_a_run(path);
            for name in missing {
                let known = match out.iter().position(|known| known.name == name) {
                    Some(index) => &mut out[index],
                    None => {
                        out.push(Unset {
                            name,
                            used_by: Vec::new(),
                            read: Vec::new(),
                        });
                        out.last_mut().expect("just pushed")
                    }
                };
                if !known.used_by.contains(&at) {
                    known.used_by.push(at.clone());
                    if read {
                        known.read.push(at.clone());
                    }
                }
            }
        }
        Value::Sequence(items) => {
            for (index, item) in items.iter().enumerate() {
                path.push(Step::Index(index));
                find_unset(item, path, env, out);
                path.pop();
            }
        }
        Value::Mapping(map) => {
            for (key, item) in map {
                let key = match key {
                    Value::String(key) => key.clone(),
                    other => serde_yaml_ng::to_string(other).unwrap_or_default().trim().to_string(),
                };
                path.push(Step::Key(key));
                find_unset(item, path, env, out);
                path.pop();
            }
        }
        Value::Tagged(tagged) => find_unset(&tagged.value, path, env, out),
        _ => {}
    }
}

fn unset_in(tree: &Value, env: &dyn Fn(&str) -> Option<String>) -> Vec<Unset> {
    let mut out = Vec::new();
    find_unset(tree, &mut Vec::new(), env, &mut out);
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// The variables a configuration refers to without a default and `env` does not provide.
#[cfg(test)]
pub fn unset_variables(raw: &str, env: &dyn Fn(&str) -> Option<String>) -> Vec<Unset> {
    serde_yaml_ng::from_str::<Value>(raw)
        .map(|tree| unset_in(&tree, env))
        .unwrap_or_default()
}

/// One value of the configuration with an empty default given to every reference to an unset
/// variable: `${NAME}` becomes `${NAME:-}`. The engine then reads the value as it is written
/// and puts nothing where the variable would be. References are found as the engine finds them.
fn with_empty_defaults(text: &str, unset: &[Unset]) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    let mut rest = text;
    while let Some(start) = rest.find("${") {
        let (before, after) = rest.split_at(start + 2);
        out.push_str(before);
        rest = after;
        // `$${` is a literal `${`.
        if before.ends_with("$${") {
            continue;
        }
        let Some(end) = after.find('}') else {
            break;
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

/// Replaces the references in every value, as the engine does, with nothing where an unset
/// variable would be. The values of the variables that are set are collected as secrets.
fn interpolate(value: &mut Value, unset: &[Unset], env: &dyn Fn(&str) -> Option<String>, secrets: &mut Vec<String>) {
    match value {
        Value::String(text) if text.contains("${") => {
            *text = interpolate_str(&with_empty_defaults(text, unset), env, secrets, &mut Vec::new());
        }
        Value::Sequence(items) => items.iter_mut().for_each(|item| interpolate(item, unset, env, secrets)),
        Value::Mapping(map) => map.iter_mut().for_each(|(_, item)| interpolate(item, unset, env, secrets)),
        Value::Tagged(tagged) => interpolate(&mut tagged.value, unset, env, secrets),
        _ => {}
    }
}

/// The configuration a file parses to, with nothing where an unset variable would be.
///
/// This is the second half of the engine's own reading of a configuration
/// ([`Config::parse`]), step for step: the references are replaced in the values the file
/// parses to, the configuration is built from them, and it is checked. Working on the values,
/// not on the text, a reference is found however the file writes it: quoted, with an escape,
/// or folded over two lines. The first half, which reports a mistake at its line, has been
/// done by the caller on the file as it is written.
///
/// One value is not read with a gap in it: an environment's address. `http://${API_HOST}:8080`
/// without the variable is not the address `http://:8080`, it is an address that is not known
/// yet, exactly as `${BASELINE_URL}` is. It is left empty, so that nothing judges, names or
/// prints what remains of it: what remains can be the credentials it carries.
fn without_unset_values(
    mut tree: Value,
    unset: &[Unset],
    env: &dyn Fn(&str) -> Option<String>,
    path: &Path,
    base_dir: PathBuf,
) -> Result<Config, ConfigError> {
    let mut secrets = Vec::new();
    interpolate(&mut tree, unset, env, &mut secrets);
    for name in ["baseline", "candidate"] {
        if !unset.iter().any(|variable| variable.is_address_of(name)) {
            continue;
        }
        let address = tree
            .get_mut("environments")
            .and_then(|all| all.get_mut(name))
            .and_then(|own| own.get_mut("url"));
        if let Some(address) = address {
            *address = Value::String(String::new());
        }
    }
    let mut config: Config = serde_yaml_ng::from_value(tree).map_err(|e| ConfigError::from_yaml(e, path))?;
    config.base_dir = base_dir;
    config.secrets = secrets;
    config.collect_auth_secrets();
    config.validate().map_err(|e| if e.file.is_none() { e.in_file(path) } else { e })?;
    Ok(config)
}

/// A configuration, and the variables it refers to that are not set. Every one of them is
/// used only when a comparison runs: a configuration that needs an unset variable to be read
/// at all does not load.
pub struct Project {
    pub config: Config,
    pub unset: Vec<Unset>,
}

fn process_env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

/// A value with its `${NAME}` references replaced from the process environment. `None` when
/// one of them is not set and has no default.
pub fn resolve(text: &str) -> Option<String> {
    let mut missing = Vec::new();
    let resolved = interpolate_str(text, &process_env, &mut Vec::new(), &mut missing);
    missing.is_empty().then_some(resolved)
}

// ───────────────────────────── addresses ─────────────────────────────

/// An address as it may be printed. An address can carry credentials (`user:password@host`,
/// `?api_key=…`), and nothing that is printed may. Everything up to the last `@` is left out,
/// and so is everything from the first `?` or `#`. No URL parser is asked where the user
/// information stops: a password written with a `/` or a `:` in it ends the host early for
/// one. Where an `@` follows a `?` or `#`, either the password holds that character or the
/// query holds an `@`, and which cannot be told: nothing but the scheme is shown then.
/// An address that carries none of these is returned as it is written.
pub fn shown_address(raw: &str) -> String {
    let raw = raw.trim();
    let scheme = |text: &str| {
        text.split_once("://")
            .map(|(scheme, _)| scheme)
            .filter(|scheme| is_scheme(scheme))
            .map(|scheme| format!("{scheme}://"))
            .unwrap_or_default()
    };
    let cut = raw.find(['?', '#']).unwrap_or(raw.len());
    match raw.rfind('@') {
        None => raw[..cut].to_string(),
        Some(at) if at < cut => format!("{}{}", scheme(&raw[..at]), &raw[at + 1..cut]),
        Some(_) => format!("{}…", scheme(&raw[..cut])),
    }
}

/// `http`, `https`, and whatever else is written like the start of a URL.
fn is_scheme(text: &str) -> bool {
    text.starts_with(|c: char| c.is_ascii_alphabetic()) && text.chars().all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c))
}

/// Whether an address starts by saying how it is reached: `http://`, `https://`, or any other
/// scheme written before `//`. `http:` and `https:` say it without the slashes too: a URL
/// parser reads `http:/host` and `http:host` as `http://host`, and so they have always been
/// addresses here. `localhost:8080` and `deploy:password@host` do not say it.
fn has_scheme(url: &str) -> bool {
    url.split_once(':').is_some_and(|(scheme, rest)| {
        is_scheme(scheme) && (rest.starts_with("//") || scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
    })
}

/// An address has to say how it is reached, and where. Without a scheme, `127.0.0.1:8080`
/// and `api.example.test` are not addresses to a URL parser, and its complaint helps nobody.
///
/// Everything the engine would refuse in an address is refused here first, because what is
/// said about an address here never repeats the credentials it carries. The address is the
/// one requests would go to, with its variables replaced: whatever is in it is judged as part
/// of it, a `${` included.
pub fn check_address(name: &str, url: &str) -> Result<(), ConfigError> {
    let url = url.trim();
    if url.is_empty() {
        return Ok(());
    }
    let shown = shown_address(url);
    if !has_scheme(url) {
        let bare = shown.trim_start_matches('/');
        return Err(
            ConfigError::new(format!("the {name} address `{shown}` has no scheme")).hint(if shown == url {
                format!("write it as http://{bare} (or https://{bare})")
            } else {
                "start it with http:// or https://. It is not repeated in full here: an address can carry credentials".to_string()
            }),
        );
    }
    let parsed = url::Url::parse(url).map_err(|e| ConfigError::new(format!("the {name} address `{shown}` is not a valid URL: {e}")))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(ConfigError::new(format!(
            "the {name} address `{shown}` must use http or https (got `{}`)",
            parsed.scheme()
        )));
    }
    if parsed.host_str().is_none() {
        return Err(ConfigError::new(format!("the {name} address `{shown}` has no host")));
    }
    Ok(())
}

/// The same, for an address as it is written where it may take parts from variables
/// (`${BASELINE_URL}`, `http://${API_HOST}:8080`): it is judged as it resolves. While one of
/// its variables is not set there is no address to judge.
pub fn check_written_address(name: &str, written: &str) -> Result<(), ConfigError> {
    match resolve(written) {
        Some(url) => check_address(name, &url),
        None => Ok(()),
    }
}

/// An environment's address in a configuration file.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Address {
    /// As the file writes it: `http://localhost:8080`, `${BASELINE_URL}`. Empty when it writes none.
    pub written: String,
    /// What that is now, with its variables replaced. `None` when the file writes no address
    /// or one of its variables is not set.
    pub resolved: Option<String>,
}

/// The baseline and candidate addresses of the configuration at `config_path`, when the file
/// can be read as YAML.
pub fn addresses(config_path: &Path) -> Option<(Address, Address)> {
    let tree: Value = serde_yaml_ng::from_str(&std::fs::read_to_string(config_path).ok()?).ok()?;
    let of = |name: &str| {
        let written = tree
            .get("environments")
            .and_then(|all| all.get(name))
            .and_then(|own| own.get("url"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string();
        let resolved = resolve(&written).map(|url| url.trim().to_string()).filter(|url| !url.is_empty());
        Address { written, resolved }
    };
    Some((of("baseline"), of("candidate")))
}

// ───────────────────────────── reading the file ─────────────────────────────

/// What the engine says when a variable is not set. Its wording is matched whole: an error
/// that says anything else is another error.
fn engine_says_unset(unset: &[Unset]) -> String {
    format!(
        "environment variable{} not set: {}",
        if unset.len() == 1 { "" } else { "s" },
        unset.iter().map(|variable| variable.name.as_str()).collect::<Vec<_>>().join(", ")
    )
}

/// Parses configuration text that sits at `path`. Variables that are used only when a
/// comparison runs do not have to be set; they come back in [`Project::unset`]. A variable
/// Parity has to read to load the configuration at all is an error that names it.
pub fn parse(raw: &str, path: &Path, base_dir: PathBuf) -> Result<Project, ConfigError> {
    let tree = serde_yaml_ng::from_str::<Value>(raw).ok();
    // An address is judged as it resolves, wherever it is written.
    if let Some(tree) = &tree {
        for name in ["baseline", "candidate"] {
            let written = tree
                .get("environments")
                .and_then(|all| all.get(name))
                .and_then(|own| own.get("url"))
                .and_then(Value::as_str);
            if let Some(written) = written {
                check_written_address(name, written).map_err(|error| error.in_file(path))?;
            }
        }
    }
    let unset = tree.as_ref().map(|tree| unset_in(tree, &process_env)).unwrap_or_default();
    let strict = Config::parse(raw, path, base_dir.clone(), &process_env);
    let tree = match (strict, tree) {
        (Ok(mut config), _) => {
            config.load_rules()?;
            return Ok(Project { config, unset: Vec::new() });
        }
        // The file as it is written is in order, but for the variables.
        (Err(error), Some(tree)) if !unset.is_empty() && error.message == engine_says_unset(&unset) => tree,
        // Any other mistake is reported where it is.
        (Err(error), _) => return Err(error),
    };
    let needed: Vec<Unset> = unset.iter().filter(|variable| !variable.read.is_empty()).cloned().collect();
    if !needed.is_empty() {
        return Err(unset_error(path, &needed));
    }
    let mut config = without_unset_values(tree, &unset, &process_env, path, base_dir)?;
    config.load_rules()?;
    Ok(Project { config, unset })
}

/// Reads a configuration file. A command that is about to send requests then refuses with
/// [`unset_error`] while [`Project::unset`] names a variable; one that sends nothing goes on.
pub fn load(path: &Path) -> Result<Project, ConfigError> {
    match std::fs::read_to_string(path) {
        Ok(raw) => parse(&raw, path, base_dir(path)),
        // The engine's loader has the words for a file that cannot be read.
        Err(_) => Config::load(path).map(|config| Project { config, unset: Vec::new() }),
    }
}

/// A command that reads the project in `dir`, as it has to be typed from the working
/// directory: `parity compare`, or `parity compare --config api/parity.yaml` when the project
/// is somewhere else.
pub fn command(dir: &Path, command: &str) -> String {
    if dir == Path::new(".") {
        format!("parity {command}")
    } else {
        format!("parity {command} --config {}", crate::typed(&dir.join("parity.yaml")))
    }
}

/// ` --dir api`, for the commands that take the project directory, when it is not this one.
pub fn dir_flag(dir: &Path) -> String {
    if dir == Path::new(".") {
        String::new()
    } else {
        format!(" --dir {}", crate::typed(dir))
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

/// Where a path leads, so that two paths written differently can be told to name one place:
/// from the working directory when it is relative, without its `.` parts, and with links
/// followed as far as the path exists. What does not exist yet is taken as it is written.
pub fn located(path: &Path) -> PathBuf {
    let mut head = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    let mut beyond = Vec::new();
    let real = loop {
        match head.canonicalize() {
            Ok(real) => break real,
            Err(_) => match head.file_name().map(|name| name.to_os_string()) {
                Some(name) if head.pop() => beyond.push(name),
                // It ends in `..`, or nothing of it exists: as written.
                _ => break head.clone(),
            },
        }
    };
    beyond.into_iter().rev().fold(real, |mut whole, name| {
        whole.push(name);
        whole
    })
}

/// Where a path listed in a configuration leads. It is written from the directory of the
/// configuration, and may take parts from variables.
pub fn listed_location(base: &Path, listed: &str) -> PathBuf {
    located(&base.join(resolve(listed).unwrap_or_else(|| listed.to_string())))
}

/// Whether a `sources` entry already reads `path`: the same file under the same key, or, for
/// workflows, a directory above it (a workflows directory is read with everything under it).
fn reads(base: &Path, entry: &Value, key: &str, path: &str) -> bool {
    entry
        .get(key)
        .and_then(Value::as_str)
        .is_some_and(|listed| reads_source(base, key, listed, key, path))
}

/// Whether a source listed as `listed_key: listed` reads what `key: path` names: the same
/// file under the same key, or, for workflows, a directory above it. Both are paths as a
/// configuration in the directory `base` lists them, and are compared by where they lead: a
/// file listed by its full path, or by a variable, is the same file.
pub fn reads_source(base: &Path, listed_key: &str, listed: &str, key: &str, path: &str) -> bool {
    let (listed, wanted) = (listed_location(base, listed), listed_location(base, path));
    listed_key == key && (listed == wanted || (key == "workflows" && wanted.starts_with(&listed)))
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
    let base = base_dir(config_path);
    if listed.iter().any(|entry| reads(&base, entry, key, path)) {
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

/// The sources a configuration file lists, as `(key, path)`, when the file can be read as
/// YAML. Requests written out in the file itself have no path.
pub fn listed_sources(config_path: &Path) -> Option<Vec<(String, String)>> {
    let tree: Value = serde_yaml_ng::from_str(&std::fs::read_to_string(config_path).ok()?).ok()?;
    let entries = match tree.get("sources") {
        Some(Value::Sequence(entries)) => entries.as_slice(),
        _ => &[],
    };
    Some(
        entries
            .iter()
            .filter_map(|entry| {
                ["openapi", "workflows", "requests", "postman", "har", "curl"]
                    .into_iter()
                    .find_map(|key| Some((key.to_string(), entry.get(key)?.as_str().unwrap_or_default().to_string())))
            })
            .collect(),
    )
}

/// Whether `path` is `root` or lies under it, by where the two lead: a directory named by its
/// full path, or through a link, is the same directory.
pub fn within(path: &Path, root: &Path) -> bool {
    located(path).starts_with(located(root))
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
            read: Vec::new(),
        };
        assert_eq!(
            one.describe(),
            "KEY, which the candidate environment needs (auth.header.value), and which is used at sources[0].requests[0].headers.x"
        );
    }

    // F95: a value is done without only where it is known to be used by a run and by nothing
    // else. Every other place is read by Parity itself, and so is a place nobody thought of.
    #[test]
    fn a_variable_is_done_without_only_where_a_run_alone_uses_it() {
        let raw = r#"version: 1
environments:
  baseline:
    url: ${BASE_URL}
    auth:
      basic: { username: admin, password: "${PASSWORD}" }
    headers:
      x-key: ${KEY}
    query:
      tenant: ${TENANT}
    variables:
      account: ${ACCOUNT}
sources:
  - openapi: ./specs/${API_VERSION}/openapi.yaml
    include: ["${PATTERN}"]
    base_path: /${PREFIX}
  - requests: ${REQUESTS_FILE}
  - requests:
      - name: ${REQUEST_NAME}
        path: /orders/${ORDER}
        headers: { authorization: "Bearer ${INLINE_TOKEN}" }
        query: { key: "${INLINE_KEY}" }
        body: { secret: { nested: ["${INLINE_BODY}"] } }
        body_text: ${INLINE_TEXT}
comparison:
  ignore: ["${IGNORED}"]
rules: ${RULES_FILE}
state:
  reset:
    - command: ./reset.sh ${DATABASE_URL}
    - request: POST /reset/${RESET_PATH}
    - request:
        path: /${RESET_FULL_PATH}
        headers: { x-admin: "${ADMIN}" }
        body: { token: "${RESET_BODY}" }
  seed:
    - name: ${STEP_NAME}
      command: ./seed.sh
"#;
        let unset = unset_variables(raw, &|_| None);
        let read: Vec<&str> = unset.iter().filter(|u| !u.read.is_empty()).map(|u| u.name.as_str()).collect();
        let done_without: Vec<&str> = unset.iter().filter(|u| u.read.is_empty()).map(|u| u.name.as_str()).collect();
        assert_eq!(
            done_without,
            [
                "ACCOUNT",
                "ADMIN",
                "BASE_URL",
                "DATABASE_URL",
                "INLINE_BODY",
                "INLINE_KEY",
                "INLINE_TEXT",
                "INLINE_TOKEN",
                "KEY",
                "PASSWORD",
                "RESET_BODY",
                "TENANT"
            ]
        );
        assert_eq!(
            read,
            [
                "API_VERSION",
                "IGNORED",
                "ORDER",
                "PATTERN",
                "PREFIX",
                "REQUESTS_FILE",
                "REQUEST_NAME",
                "RESET_FULL_PATH",
                "RESET_PATH",
                "RULES_FILE",
                "STEP_NAME"
            ]
        );
        for variable in &unset {
            assert!(variable.read.iter().all(|place| variable.used_by.contains(place)));
        }
        // A variable used in both kinds of place is one Parity has to read.
        let both = unset_variables(
            "environments:\n  baseline:\n    auth:\n      bearer: ${TOKEN}\nsources:\n  - openapi: ./${TOKEN}.yaml\n",
            &|_| None,
        );
        assert_eq!(both[0].used_by, ["environments.baseline.auth.bearer", "sources[0].openapi"]);
        assert_eq!(both[0].read, ["sources[0].openapi"]);
        assert!(!both[0].is_address_of("baseline"));
        assert!(unset
            .iter()
            .any(|variable| variable.name == "BASE_URL" && variable.is_address_of("baseline")));
    }

    // F95: the engine reads the relaxed value exactly as it reads the original with the
    // variables empty, and nothing else in the value changes.
    #[test]
    fn an_unset_variable_is_read_as_empty_and_nothing_else_changes() {
        let unset = vec![Unset {
            name: "UNSET".into(),
            used_by: Vec::new(),
            read: Vec::new(),
        }];
        let env = |name: &str| (name == "SET").then(|| "value".to_string());
        for (value, relaxed, read_as) in [
            ("${UNSET}", "${UNSET:-}", ""),
            (
                "x-${UNSET}-y ${SET} ${OTHER:-kept}",
                "x-${UNSET:-}-y ${SET} ${OTHER:-kept}",
                "x--y value kept",
            ),
            ("$${UNSET}", "$${UNSET}", "${UNSET}"),
            ("$$${UNSET}", "$$${UNSET}", "$${UNSET}"),
            ("${UNCLOSED", "${UNCLOSED", "${UNCLOSED"),
            ("${ UNSET }", "${ UNSET :-}", ""),
            // Folded over two lines, the reference reaches the engine with the line break in it.
            ("${UNSET\n}", "${UNSET\n:-}", ""),
            ("${UNSET}${UNSET}", "${UNSET:-}${UNSET:-}", ""),
            ("${UNSET:-given}", "${UNSET:-given}", "given"),
            ("no reference", "no reference", "no reference"),
        ] {
            assert_eq!(with_empty_defaults(value, &unset), relaxed, "{value:?}");
            let mut missing = Vec::new();
            assert_eq!(interpolate_str(relaxed, &env, &mut Vec::new(), &mut missing), read_as, "{value:?}");
            assert!(missing.is_empty(), "{value:?}");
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

    // F95: reading a configuration without its unset values is the engine's own reading in
    // every other respect. With nothing unset, the two give the same configuration.
    #[test]
    fn a_configuration_read_without_unset_values_is_the_one_the_engine_reads() {
        let raw = r#"version: 1
environments:
  baseline:
    url: ${BASELINE_URL:-http://a.test}
    auth:
      bearer: ${API_TOKEN}
    headers: { x-tenant: "t-${TENANT}", x-literal: "$${NOT_A_VARIABLE}" }
    query: { key: "${API_KEY:-none}" }
    variables: { account: 7, name: "${TENANT}" }
    allow_mutations: true
  candidate:
    url: http://deploy:${PASSWORD}@b.test/v2
    auth:
      basic: { username: admin, password: "${PASSWORD}" }
    timeout_ms: 500
sources:
  - requests:
      - name: order
        path: /orders/42
        headers: { x-admin: "${ADMIN}" }
        body: { note: null, tags: ["${TENANT}"] }
    include: ["order*"]
  - openapi: ./openapi.yaml
    base_path: ""
    compare:
      ignore: [$.trace]
comparison:
  status: class
  ignore: [$.requestId]
  arrays: unordered
generation:
  seed: 7
execution:
  concurrency: 2
policy:
  inconclusive: fail
redaction:
  paths: [$.secret]
report:
  output: out/report.json
state:
  reset:
    - request: POST /reset
    - command: ./seed.sh ${TENANT}
      only: candidate
rules: my.rules.yaml
"#;
        let env = |name: &str| match name {
            "API_TOKEN" => Some("tok-0123456789abcdef".to_string()),
            "TENANT" => Some("acme".to_string()),
            "PASSWORD" => Some("hunter2hunter2".to_string()),
            "ADMIN" => Some("adm-0123456789".to_string()),
            _ => None,
        };
        let path = Path::new("somewhere/parity.yaml");
        let engine = Config::parse(raw, path, PathBuf::from("somewhere"), &env).unwrap();
        let tree: Value = serde_yaml_ng::from_str(raw).unwrap();
        assert!(unset_in(&tree, &env).is_empty());
        let ours = without_unset_values(tree.clone(), &[], &env, path, PathBuf::from("somewhere")).unwrap();
        assert_eq!(format!("{ours:#?}"), format!("{engine:#?}"));
        assert!(ours.secrets.contains(&"hunter2hunter2".to_string()) && ours.secrets.contains(&"tok-0123456789abcdef".to_string()));

        // With some of them unset, it is the configuration the engine reads with those empty,
        // and no value stands in for a missing one.
        let partly = |name: &str| env(name).filter(|_| name != "API_TOKEN" && name != "ADMIN");
        let unset = unset_in(&tree, &partly);
        assert_eq!(unset.iter().map(|u| u.name.as_str()).collect::<Vec<_>>(), ["ADMIN", "API_TOKEN"]);
        let relaxed = without_unset_values(tree, &unset, &partly, path, PathBuf::from("somewhere")).unwrap();
        let emptied = raw.replace("${API_TOKEN}", "${API_TOKEN:-}").replace("${ADMIN}", "${ADMIN:-}");
        let engine = Config::parse(&emptied, path, PathBuf::from("somewhere"), &partly).unwrap();
        assert_eq!(format!("{relaxed:#?}"), format!("{engine:#?}"));
        assert!(!relaxed.secrets.iter().any(|secret| secret.is_empty() || secret.starts_with("tok-")));
        // What the engine refuses, this refuses in the same words.
        let wrong: Value = serde_yaml_ng::from_str(&raw.replace("concurrency: 2", "concurrency: 0")).unwrap();
        assert_eq!(
            without_unset_values(wrong, &unset, &partly, path, PathBuf::from("somewhere"))
                .err()
                .unwrap()
                .to_string(),
            "somewhere/parity.yaml: execution.concurrency must be between 1 and 256"
        );
    }

    // F95: a section the file names and leaves empty is read as the engine reads it.
    #[test]
    fn an_empty_section_beside_an_unset_credential_is_still_an_empty_section() {
        let raw = "version: 1\nenvironments:\n  baseline:\n    url: http://a.test\n    auth:\n      bearer: ${PARITY_TEST_SURELY_UNSET_TOKEN}\n  candidate:\n    url: http://b.test\nsources:\n  # - openapi: ./openapi.yaml\ncomparison:\npolicy:\n";
        let project = parse(raw, Path::new("parity.yaml"), std::env::temp_dir().join("parity-project-no-rules")).unwrap();
        assert_eq!(project.unset.len(), 1);
        assert!(project.config.sources.is_empty());
    }

    // F95: a reference is found in the value, however the file writes it.
    #[test]
    fn a_reference_written_with_an_escape_or_folded_is_still_done_without() {
        let rules = std::env::temp_dir().join("parity-project-no-rules");
        for auth in [
            "    auth:\n      bearer: \"\\x24{PARITY_TEST_SURELY_UNSET_TOKEN}\"\n",
            "    headers:\n      x-a: >-\n        ${PARITY_TEST_SURELY_UNSET_TOKEN\n        }\n",
            "    auth:\n      bearer: '${PARITY_TEST_SURELY_UNSET_TOKEN}'\n",
            "    auth: { bearer: \"${PARITY_TEST_SURELY_UNSET_TOKEN}\" }\n",
        ] {
            let raw =
                format!("version: 1\nenvironments:\n  baseline:\n    url: http://a.test\n{auth}  candidate:\n    url: http://b.test\n");
            let project = parse(&raw, Path::new("parity.yaml"), rules.clone()).unwrap_or_else(|error| panic!("{error}\n{raw}"));
            assert_eq!(project.unset.len(), 1, "{raw}");
            assert_eq!(project.unset[0].name, "PARITY_TEST_SURELY_UNSET_TOKEN");
            assert!(project.config.secrets.is_empty());
            assert_eq!(project.config.environments.candidate.url, "http://b.test");
        }
    }

    // F95: where Parity has to read the value itself, the error is the variable, by name and
    // place, not whatever reading an empty value leads to.
    #[test]
    fn a_variable_parity_has_to_read_is_an_error_that_names_it() {
        let head = "version: 1\nenvironments:\n  baseline:\n    url: http://a.test\n    auth:\n      bearer: ${PARITY_TEST_SURELY_UNSET_TOKEN}\n  candidate:\n    url: http://b.test\n";
        for (rest, said) in [
            (
                "sources:\n  - openapi: ./specs/${PARITY_TEST_SURELY_UNSET_VERSION}/openapi.yaml\n",
                "parity.yaml: environment variable not set: PARITY_TEST_SURELY_UNSET_VERSION, used at sources[0].openapi",
            ),
            (
                "sources:\n  - requests: ${PARITY_TEST_SURELY_UNSET_VERSION}\n",
                "parity.yaml: environment variable not set: PARITY_TEST_SURELY_UNSET_VERSION, used at sources[0].requests",
            ),
            (
                "rules: ${PARITY_TEST_SURELY_UNSET_VERSION}.rules.yaml\n",
                "parity.yaml: environment variable not set: PARITY_TEST_SURELY_UNSET_VERSION, used at rules",
            ),
            (
                "comparison:\n  ignore: [\"$.${PARITY_TEST_SURELY_UNSET_VERSION}\"]\n",
                "parity.yaml: environment variable not set: PARITY_TEST_SURELY_UNSET_VERSION, used at comparison.ignore[0]",
            ),
        ] {
            let error = parse(&format!("{head}{rest}"), Path::new("parity.yaml"), PathBuf::from("."))
                .err()
                .unwrap();
            // The credential, which a run alone uses, is not what stops the reading.
            assert_eq!(error.to_string(), said);
            assert!(error.hint.as_deref().is_some_and(|hint| hint.contains("${NAME:-default}")));
        }
    }

    // Principle G: what is said about an address never repeats the credentials it carries.
    #[test]
    fn an_address_is_shown_without_the_credentials_it_carries() {
        let secret = "hunter2hunter2hunter2";
        for (written, shown) in [
            ("http://localhost:8080", "http://localhost:8080"),
            ("http://localhost:8080/", "http://localhost:8080/"),
            ("  https://api.example.test/v2  ", "https://api.example.test/v2"),
            ("127.0.0.1:9", "127.0.0.1:9"),
            ("api.example.test/v1", "api.example.test/v1"),
            ("http://deploy:hunter2hunter2hunter2@127.0.0.1:9", "http://127.0.0.1:9"),
            ("http://deploy:hunter2hunter2hunter2@127.0.0.1:9/", "http://127.0.0.1:9/"),
            ("https://hunter2hunter2hunter2@api.example.test/v1/", "https://api.example.test/v1/"),
            ("http://deploy:hunter2hunter2hunter2@[::1]:9/v1", "http://[::1]:9/v1"),
            ("http://127.0.0.1:9/v1?api_key=hunter2hunter2hunter2", "http://127.0.0.1:9/v1"),
            ("http://127.0.0.1:9/#hunter2hunter2hunter2", "http://127.0.0.1:9/"),
            ("deploy:hunter2hunter2hunter2@127.0.0.1:9", "127.0.0.1:9"),
            ("deploy_bot:hunter2hunter2hunter2@127.0.0.1:9", "127.0.0.1:9"),
            ("hunter2hunter2hunter2@127.0.0.1:9", "127.0.0.1:9"),
            ("127.0.0.1:9/v1?api_key=hunter2hunter2hunter2", "127.0.0.1:9/v1"),
            ("//deploy:hunter2hunter2hunter2@127.0.0.1:9", "127.0.0.1:9"),
            // A password written with characters that end the host early for a URL parser.
            ("http://deploy:hunter2/hunter2hunter2@127.0.0.1:9", "http://127.0.0.1:9"),
            ("http://deploy:8080/hunter2hunter2hunter2@127.0.0.1:9", "http://127.0.0.1:9"),
            ("deploy:hunter2://hunter2hunter2@127.0.0.1:9/v1", "127.0.0.1:9/v1"),
            ("http://deploy:hunter2@hunter2@127.0.0.1:9/v1", "http://127.0.0.1:9/v1"),
            ("http://deploy:hunter2hunter2hunter2@", "http://"),
            // A `?` or `#` before the last `@`: in the password, or the `@` is in the query.
            ("http://deploy:hunter2?hunter2hunter2@127.0.0.1:9/v1", "http://…"),
            ("http://deploy:hunter2#hunter2hunter2@127.0.0.1:9/v1", "http://…"),
            ("http://127.0.0.1:9/v1?key=hunter2@hunter2hunter2", "http://…"),
            ("http://deploy:hunter2hunter2hunter2@127.0.0.1:9/?mail=hunter2@hunter2", "http://…"),
            ("127.0.0.1:9/v1?key=hunter2@hunter2hunter2", "…"),
        ] {
            let got = shown_address(written);
            assert_eq!(got, shown, "{written}");
            for part in [secret, "hunter2", "deploy"] {
                assert!(!got.contains(part), "{written} is shown as {got}");
            }
        }
        // The price of asking no parser: an `@` in a path is taken for the end of credentials.
        assert_eq!(shown_address("https://api.example.test/users/@me"), "https://me");
    }

    // Principle G, E13: an address that cannot be used is refused in words that name its
    // host and never its credentials.
    #[test]
    fn an_address_that_cannot_be_used_is_refused_without_repeating_its_credentials() {
        let secret = "hunter2hunter2hunter2";
        assert!(check_address("baseline", "http://localhost:8080").is_ok());
        assert!(check_address("baseline", "https://deploy:hunter2hunter2hunter2@api.example.test/v1").is_ok());
        assert!(check_address("baseline", "").is_ok());
        let said = |url: &str| {
            let error = check_address("baseline", url).err().unwrap_or_else(|| panic!("{url} was accepted"));
            let text = format!("{error} | {}", error.hint.clone().unwrap_or_default());
            assert!(!text.contains(secret), "{text}");
            text
        };
        assert_eq!(
            said("127.0.0.1:9"),
            "the baseline address `127.0.0.1:9` has no scheme | write it as http://127.0.0.1:9 (or https://127.0.0.1:9)"
        );
        assert_eq!(
            said("//api.example.test"),
            "the baseline address `//api.example.test` has no scheme | write it as http://api.example.test (or https://api.example.test)"
        );
        for url in [
            format!("deploy:{secret}@127.0.0.1:9"),
            format!("deploy_bot:{secret}@127.0.0.1:9"),
            format!("{secret}@127.0.0.1:9"),
            format!("//deploy:{secret}@127.0.0.1:9"),
        ] {
            assert_eq!(
                said(&url),
                "the baseline address `127.0.0.1:9` has no scheme | start it with http:// or https://. It is not repeated in full here: an address can carry credentials"
            );
        }
        assert!(said(&format!("127.0.0.1:9/v1?api_key={secret}"))
            .starts_with("the baseline address `127.0.0.1:9/v1` has no scheme | start it with http:// or https://."));
        assert_eq!(
            said(&format!("ftp://deploy:{secret}@files.example.test")),
            "the baseline address `ftp://files.example.test` must use http or https (got `ftp`) | "
        );
        assert!(said(&format!("http://deploy:{secret}@127.0.0.1:port"))
            .starts_with("the baseline address `http://127.0.0.1:port` is not a valid URL: "));
        assert!(said(&format!("http://deploy:{secret}@")).starts_with("the baseline address `http://` is not a valid URL: "));
        assert!(said(&format!("http://deploy:{secret}@/v1")).starts_with("the baseline address `http:///v1` "));
    }

    // E13: what a URL parser reads as an http address has always been one here. It is not
    // refused for the slashes it leaves out, and never told to put a scheme before its scheme.
    #[test]
    fn an_address_that_says_http_without_the_slashes_is_still_an_address() {
        for url in [
            "http:/127.0.0.1:9",
            "http:127.0.0.1:9",
            "http:\\\\127.0.0.1:9",
            "HTTPS:/api.example.test/v1",
            "https:api.example.test",
        ] {
            assert!(check_address("baseline", url).is_ok(), "{url}");
        }
        // With nothing after it, it has a scheme and no host, and that is what is said.
        for url in ["http:", "https:/", "http:///"] {
            let error = check_address("baseline", url).err().unwrap_or_else(|| panic!("{url} was accepted"));
            let text = format!("{error} | {}", error.hint.clone().unwrap_or_default());
            assert!(!text.contains("has no scheme") && !text.contains("http://http"), "{url}: {text}");
        }
        // A host and a port are still not a scheme and an address.
        for url in ["localhost:8080", "api.example.test:443/v1", "https.example.test:8443", "httpd:8080"] {
            let error = check_address("baseline", url).err().unwrap_or_else(|| panic!("{url} was accepted"));
            assert!(error.to_string().ends_with("has no scheme"), "{url}: {error}");
        }
    }

    // Principle G: an address is judged as requests would use it. A `${` that is left in it is
    // part of it, and does not send it past this check to words that repeat it whole.
    #[test]
    fn an_address_with_a_literal_reference_in_it_is_judged_like_any_other() {
        let secret = "hunter2hunter2hunter2";
        for url in [
            format!("{secret}@127.0.0.1:9/${{x}}"),
            format!("deploy:{secret}@127.0.0.1:9/${{x}}"),
            format!("127.0.0.1:9/${{x}}?api_key={secret}"),
        ] {
            let error = check_address("baseline", &url)
                .err()
                .unwrap_or_else(|| panic!("{url} was accepted"));
            let text = format!("{error} | {}", error.hint.clone().unwrap_or_default());
            assert!(text.starts_with("the baseline address `127.0.0.1:9/${x}` has no scheme"), "{text}");
            assert!(!text.contains(secret), "{text}");
        }
        assert!(check_address("baseline", &format!("https://deploy:{secret}@api.example.test/${{x}}")).is_ok());
        // Written with variables, an address is judged as it resolves, and not at all while
        // one of them is missing.
        assert!(check_written_address("baseline", "${PARITY_TEST_SURELY_UNSET_URL}").is_ok());
        assert!(check_written_address("baseline", "http://${PARITY_TEST_SURELY_UNSET_HOST}:8080").is_ok());
        assert!(check_written_address("baseline", "${PARITY_TEST_SURELY_UNSET_URL:-http://127.0.0.1:9}").is_ok());
        let error = check_written_address(
            "baseline",
            &format!("${{PARITY_TEST_SURELY_UNSET_USER:-deploy}}:{secret}@127.0.0.1:9"),
        )
        .err()
        .unwrap();
        assert_eq!(error.to_string(), "the baseline address `127.0.0.1:9` has no scheme");
        // An escaped `$${` is a literal `${` in the address that is judged.
        let error = check_written_address("baseline", &format!("{secret}@127.0.0.1:9/$${{x}}"))
            .err()
            .unwrap();
        assert_eq!(error.to_string(), "the baseline address `127.0.0.1:9/${x}` has no scheme");
    }

    // F95, principle G: an address with a part that is not set is an address that is not known
    // yet. It is not read with a gap in it: nothing judges what is left, and nothing prints it.
    #[test]
    fn an_address_with_a_part_that_is_not_set_is_not_an_address_yet() {
        let secret = "hunter2Zq9hunter2Zq9";
        let env = |name: &str| match name {
            "API_PASSWORD" => Some(secret.to_string()),
            "TENANT_KEY" => Some("tenant-0123456789".to_string()),
            _ => None,
        };
        let path = Path::new("parity.yaml");
        for (address, missing) in [
            ("http://${API_HOST}:8080", vec!["API_HOST"]),
            ("http://${API_HOST}", vec!["API_HOST"]),
            ("${SCHEME}://127.0.0.1:9", vec!["SCHEME"]),
            ("https://deploy:${API_PASSWORD}@${API_HOST}", vec!["API_HOST"]),
            (
                "https://deploy:${API_PASSWORD}@${API_HOST}:${API_PORT}/v1",
                vec!["API_HOST", "API_PORT"],
            ),
            // These would still read as addresses with the gap in them, of somewhere else.
            ("http://127.0.0.1:${API_PORT}", vec!["API_PORT"]),
            ("https://${PR}.preview.example.test", vec!["PR"]),
            ("http://127.0.0.1:9/${TENANT}", vec!["TENANT"]),
            ("${BASELINE_URL}", vec!["BASELINE_URL"]),
        ] {
            let raw = format!(
                "version: 1\nenvironments:\n  baseline:\n    url: \"{address}\"\n    headers:\n      x-key: \"k-${{TENANT_KEY}}\"\n  candidate:\n    url: http://b.test\n"
            );
            let tree: Value = serde_yaml_ng::from_str(&raw).unwrap();
            let unset = unset_in(&tree, &env);
            assert_eq!(unset.iter().map(|u| u.name.as_str()).collect::<Vec<_>>(), missing, "{address}");
            assert!(unset.iter().all(|u| u.is_address_of("baseline") && u.read.is_empty()), "{address}");
            let config =
                without_unset_values(tree, &unset, &env, path, PathBuf::from(".")).unwrap_or_else(|error| panic!("{address}: {error}"));
            assert_eq!(config.environments.baseline.url, "", "{address}");
            assert_eq!(config.environments.candidate.url, "http://b.test");
            // Everything else is read as before, and what the address carried is still a secret.
            assert_eq!(
                config.environments.baseline.headers.get("x-key").map(String::as_str),
                Some("k-tenant-0123456789")
            );
            assert_eq!(
                config.secrets.contains(&secret.to_string()),
                address.contains("${API_PASSWORD}"),
                "{address}"
            );
        }
        // The candidate's address, and both at once.
        let raw = "version: 1\nenvironments:\n  baseline:\n    url: http://${PARITY_TEST_SURELY_UNSET_HOST}:8080\n  candidate:\n    url: http://${PARITY_TEST_SURELY_UNSET_HOST}:8081\n";
        let project = parse(raw, path, std::env::temp_dir().join("parity-project-no-rules")).unwrap();
        assert_eq!(project.config.environments.baseline.url, "");
        assert_eq!(project.config.environments.candidate.url, "");
        assert_eq!(
            unset_message(&project.unset),
            "environment variable not set: PARITY_TEST_SURELY_UNSET_HOST, which the baseline and candidate environments need (url)"
        );
        // Given on the command line, an address needs none of the variables the file takes it from.
        let mut unset = project.unset.clone();
        address_given(&mut unset, "baseline");
        assert!(unset[0].is_address_of("candidate") && !unset[0].is_address_of("baseline"));
        address_given(&mut unset, "candidate");
        assert!(unset.is_empty());
        // A mistake in an address that is whole is still a mistake.
        let wrong = "version: 1\nenvironments:\n  baseline:\n    url: \"${PARITY_TEST_SURELY_UNSET_HOST:-127.0.0.1}:8080\"\n    auth:\n      bearer: ${PARITY_TEST_SURELY_UNSET_TOKEN}\n  candidate:\n    url: http://b.test\n";
        assert_eq!(
            parse(wrong, path, PathBuf::from(".")).err().unwrap().to_string(),
            "parity.yaml: the baseline address `127.0.0.1:8080` has no scheme"
        );
    }

    // F95: wherever a run alone uses a value, the configuration loads without it, whole or as
    // a part of the value. No reading of what is left stops a command that sends nothing.
    #[test]
    fn every_place_a_run_alone_uses_can_be_left_unset() {
        let raw = r#"version: 1
environments:
  baseline:
    url: https://${USER_NAME}:${PASSWORD}@${HOST}:${PORT}/${BASE}?key=${KEY}
    auth:
      basic: { username: "${USER_NAME}", password: "${PASSWORD}" }
    headers:
      x-key: ${KEY}
      x-part: "k-${KEY}-v"
    query:
      tenant: ${TENANT}
    variables:
      account: ${ACCOUNT}
  candidate:
    url: ${CANDIDATE_URL}
    auth:
      header: { name: "${HEADER_NAME}", value: "${KEY}" }
sources:
  - requests:
      - name: order
        path: /orders/42
        headers: { authorization: "Bearer ${INLINE_TOKEN}" }
        query: { key: "${INLINE_KEY}" }
        body: { secret: { nested: ["${INLINE_BODY}"] } }
      - name: note
        method: POST
        path: /notes
        body_text: ${INLINE_TEXT}
state:
  reset:
    - command: ./reset.sh ${DATABASE_URL}
    - request:
        path: /reset
        headers: { x-admin: "${ADMIN}" }
        body: { token: "${RESET_BODY}" }
"#;
        // No name here is one the environment of the tests could happen to hold.
        let raw = raw.replace("${", "${PARITY_TEST_SURELY_UNSET_");
        let project = parse(&raw, Path::new("parity.yaml"), std::env::temp_dir().join("parity-project-no-rules"))
            .unwrap_or_else(|error| panic!("{error}"));
        assert_eq!(project.unset.len(), 17, "{:?}", project.unset);
        assert!(project.unset.iter().all(|variable| variable.read.is_empty()));
        assert_eq!(project.config.environments.baseline.url, "");
        assert_eq!(project.config.environments.candidate.url, "");
        assert_eq!(project.config.sources.len(), 1);
        assert!(project.config.secrets.is_empty(), "nothing stands in for a value");
    }

    // F44: a source is the file it reads, however the configuration names it. Listed by its
    // full path, through a variable or through a link, it is listed, and is not added again.
    #[test]
    fn a_source_listed_by_another_name_for_the_same_file_is_already_listed() {
        let path = scratch("same-file", "version: 1\n");
        let dir = path.parent().unwrap().to_path_buf();
        std::fs::create_dir_all(dir.join("tests/parity/requests")).unwrap();
        std::fs::write(dir.join("tests/parity/requests/calls.yaml"), "requests:\n  - path: /items\n").unwrap();
        let full = dir.join("tests/parity/requests/calls.yaml");
        let listings = [
            format!("{}", full.display()),
            "tests/parity/requests/../requests/calls.yaml".to_string(),
            "${PARITY_TEST_SURELY_UNSET_DIR:-./tests/parity}/requests/calls.yaml".to_string(),
        ];
        for listed in &listings {
            let before = format!("version: 1\nsources:\n  - requests: {}\n", scalar(listed));
            std::fs::write(&path, &before).unwrap();
            assert_eq!(
                add_source(&path, "requests", "./tests/parity/requests/calls.yaml", "parity import"),
                Edit::Present,
                "{listed}"
            );
            assert_eq!(std::fs::read_to_string(&path).unwrap(), before);
            // Another file is another source.
            assert_eq!(
                add_source(&path, "requests", "./tests/parity/requests/other.yaml", "parity import"),
                Edit::Added,
                "{listed}"
            );
        }
        // A workflows directory named by its full path reads the files under it.
        std::fs::write(
            &path,
            format!("version: 1\nsources:\n  - workflows: {}\n", dir.join("tests/parity").display()),
        )
        .unwrap();
        assert_eq!(
            add_source(&path, "workflows", "./tests/parity/session.workflows.yaml", "parity import"),
            Edit::Present
        );
        assert!(within(
            &dir.join("tests/parity/requests/calls.yaml"),
            &dir.join("tests").join(".").join("parity")
        ));
        assert!(!within(&dir.join("tests/requests/calls.yaml"), &dir.join("tests/parity")));
        assert_eq!(
            listed_location(&dir, "${PARITY_TEST_SURELY_UNSET_DIR:-./tests/parity}/"),
            located(&dir.join("tests/parity"))
        );
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(dir.join("tests/parity"), dir.join("scenarios")).unwrap();
            std::fs::write(&path, "version: 1\nsources:\n  - requests: ./scenarios/requests/calls.yaml\n").unwrap();
            assert_eq!(
                add_source(&path, "requests", "./tests/parity/requests/calls.yaml", "parity import"),
                Edit::Present
            );
            assert!(within(&dir.join("scenarios/requests/new.yaml"), &dir.join("tests/parity")));
        }
    }

    // F79: the address `init` asks is the one the configuration holds, as it resolves now.
    #[test]
    fn the_addresses_of_a_configuration_are_read_as_written_and_as_they_resolve() {
        let path = scratch(
            "addresses",
            "version: 1\nenvironments:\n  baseline:\n    url: http://127.0.0.1:3001   # the old one\n  candidate:\n    url: ${PARITY_TEST_SURELY_UNSET_URL}\n",
        );
        let (baseline, candidate) = addresses(&path).unwrap();
        assert_eq!(baseline.written, "http://127.0.0.1:3001");
        assert_eq!(baseline.resolved.as_deref(), Some("http://127.0.0.1:3001"));
        assert_eq!(candidate.written, "${PARITY_TEST_SURELY_UNSET_URL}");
        assert_eq!(candidate.resolved, None);
        let none = scratch("addresses-none", "version: 1\n");
        assert_eq!(addresses(&none).unwrap(), (Address::default(), Address::default()));
        assert!(addresses(&none.with_file_name("absent.yaml")).is_none());
        assert!(addresses(&scratch("addresses-broken", "version: [\n")).is_none());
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
