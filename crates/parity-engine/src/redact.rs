//! Redaction of secrets and sensitive fields before anything leaves the process.
//!
//! Comparison always runs on the real values; redaction is applied to what is
//! written into reports and terminal output. Four layers work where a value is recorded:
//!
//! 1. header names (`authorization`, `cookie`, …),
//! 2. JSON member names (`password`, `api_key`, …) and configured JSONPaths,
//! 3. literal secret values known to the run (from `${ENV}` interpolation and
//!    `auth:` blocks), in every spelling they travel in, scrubbed from every string wherever
//!    they appear,
//! 4. values that are recognisably credentials by their shape (a JSON Web Token, a
//!    `Bearer` token, a private key, the key formats of well-known providers), wherever
//!    they appear: under any member name, in a URL path, in a message.
//!
//! Those are applied by whatever code records a value, and code that records a value can
//! forget to. So the last word is not theirs. Everything the run *learns* to be sensitive (a
//! value an environment returned at a redacted location, a value a request carried under a
//! name that marks it as a credential) is kept, and [`Redactor::seal`] removes it, and every
//! configured secret, from the finished report whatever code built the string it sits in.
//! Nothing is written before that pass, and if it cannot be completed nothing is written.
//!
//! None of this is proof of absence. A secret with no recognisable shape, under a name that
//! is not listed, in a value the run never knew, passes through; see `docs/security.md`.

use crate::config::{ConfigError, Redaction};
use crate::diff::Difference;
use crate::jsonpath::{JsonPath, PathElem, PathSet};
use base64::Engine as _;
use indexmap::IndexMap;
use percent_encoding::percent_decode_str;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, RwLock};

pub const REDACTED: &str = "[REDACTED]";

const DEFAULT_HEADERS: &[&str] = &[
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "x-auth-token",
    "x-csrf-token",
    "x-amz-security-token",
];

/// Matched against member names lower-cased with `-` and `_` removed, as a suffix.
const DEFAULT_FIELDS: &[&str] = &[
    "password",
    "passwd",
    "secret",
    "token",
    "apikey",
    "accesskey",
    "privatekey",
    "authorization",
    "cardnumber",
    "cvv",
    "cvc",
    "ssn",
];

/// Query parameters whose values are withheld from a recorded address. Read by
/// [`Redactor::url`] only: nothing that is compared, paired or proposed consults it.
const SENSITIVE_QUERY: &[&str] = &["token", "key", "apikey", "secret", "password", "signature", "sig", "accesstoken"];
/// The same, for names that are a credential only when they are the whole name (`?auth=`,
/// `?sid=`): as a suffix they are too common (`oauth`, `uuid`).
const SENSITIVE_QUERY_WHOLE: &[&str] = &["auth", "sid", "jwt", "sessionid", "session", "pwd", "passwd", "credentials"];

/// A configured secret shorter than this is not searched for: replacing it wherever it
/// appears would shred unrelated text.
const SECRET_FLOOR: usize = 6;
/// A learned value longer than this is not searched for elsewhere: nothing that long is quoted
/// by accident, and each one is held in memory for the whole run.
const LEARNED_CEILING: usize = 16 * 1024;

#[derive(Debug, Clone)]
pub struct Redactor {
    headers: Vec<String>,
    fields: Vec<String>,
    paths: PathSet,
    /// The configured secrets, in every spelling: what is searched for where a value is recorded.
    known: Arc<Matcher>,
    recognise: bool,
    /// What the run learned to be sensitive. Shared by every copy of this redactor, added to
    /// while the run goes on, and applied once, by [`Redactor::seal`].
    learned: Arc<RwLock<HashSet<String>>>,
    /// The member names the configuration lists under `redaction.fields`, normalised.
    configured: Vec<String>,
    /// Values found at a place the configuration itself redacts (`redaction.paths`,
    /// `redaction.fields`) that are too short or too plain to be searched for everywhere.
    /// They are searched for, as whole words, in the one place that quotes body content on
    /// purpose: what is written about a pair of resources.
    declared: Arc<RwLock<HashSet<String>>>,
}

/// Whether a value an environment returned at a redacted location, or a request carried under
/// a credential's name, is searched for in everything else the run writes.
///
/// It is when it could not be there by accident: a string of at least eight bytes that mixes
/// two kinds of character (lower case, upper case, digits, anything else), or one of at least
/// sixteen bytes whatever it is made of. `1`, `true`, `secret`, `password`, `unchanged`,
/// `12345678` are not: blanking every occurrence of those would damage the report and hide
/// nothing. A value below this floor is still withheld where it was observed, by its name or
/// path, and wherever the engine itself carries it on (a variable it was extracted into, a
/// parameter it would fill): by where it came from, not by what it looks like.
pub fn distinctive(value: &str) -> bool {
    let length = value.len();
    if !(8..=LEARNED_CEILING).contains(&length) {
        return false;
    }
    if length >= 16 {
        return true;
    }
    let (mut lower, mut upper, mut digit, mut other) = (false, false, false, false);
    for c in value.chars() {
        match c {
            c if c.is_lowercase() => lower = true,
            c if c.is_uppercase() => upper = true,
            c if c.is_ascii_digit() => digit = true,
            _ => other = true,
        }
    }
    [lower, upper, digit, other].iter().filter(|kind| **kind).count() >= 2
}

/// The forms one secret is written in besides its own: with a space as `+` (a query), escaped
/// for JSON and for HTML (an answer that quotes it), percent-decoded (a URL password is
/// configured encoded and sent decoded), and without the scheme word in front of it
/// (`Token abc…`, which an answer quotes as `abc…`). Percent-encoded forms are not listed:
/// [`Matcher`] decodes what it searches, so every such spelling is found.
fn spellings(secret: &str, floor: usize, out: &mut Vec<String>) {
    // (The same form twice is harmless: the matcher files each string once.)
    let mut add = |form: String| {
        if form.len() >= floor {
            out.push(form);
        }
    };
    add(secret.to_string());
    if secret.contains(' ') {
        add(secret.replace(' ', "+"));
    }
    if let Ok(json) = serde_json::to_string(secret) {
        add(json[1..json.len() - 1].to_string());
    }
    if secret.contains(['&', '<', '>', '"', '\'']) {
        add(secret
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
            .replace('\'', "&#39;"));
    }
    if secret.contains('%') {
        if let Ok(decoded) = percent_decode_str(secret).decode_utf8() {
            add(decoded.into_owned());
        }
    }
    if let Some((scheme, rest)) = secret.split_once(' ') {
        let word = !scheme.is_empty() && scheme.len() <= 16 && scheme.chars().all(|c| c.is_ascii_alphabetic());
        if word && !rest.contains(' ') {
            add(rest.to_string());
            // `Basic dXNlcjpwYXNz`, configured already encoded: the pair it encodes, and its password.
            if scheme.eq_ignore_ascii_case("basic") {
                let pair = base64::engine::general_purpose::STANDARD
                    .decode(rest)
                    .ok()
                    .and_then(|bytes| String::from_utf8(bytes).ok());
                if let Some((_, password)) = pair.as_deref().and_then(|pair| pair.split_once(':')) {
                    add(password.to_string());
                }
            }
        }
    }
}

/// Finds any of a set of strings in a text, in one pass whatever the size of the set.
///
/// Each string is filed under its first four bytes, by its length. At a position of a text,
/// what is asked is whether the next `n` bytes are one of the strings, for each length `n`
/// filed under the four bytes found there: the cost does not grow with the number of strings,
/// even when thousands begin alike (`tok_…`). A text is searched as written and, where it
/// holds percent-escapes, as what it decodes to: `Hk%2F7d` and `Hk%2f7d` are both `Hk/7d`.
#[derive(Debug, Default)]
struct Matcher {
    entries: HashSet<Box<[u8]>>,
    /// The lengths filed under each four bytes, longest first, so that a secret containing
    /// another is replaced whole.
    lengths: HashMap<[u8; 4], Vec<usize>>,
    /// Which first two bytes any entry begins with: almost every position of a text is
    /// rejected by this before anything is looked up.
    starts: Vec<u64>,
}

impl Matcher {
    fn new<'a>(values: impl IntoIterator<Item = &'a str>) -> Self {
        let mut matcher = Matcher {
            entries: HashSet::new(),
            lengths: HashMap::new(),
            starts: vec![0u64; 1024],
        };
        for value in values {
            let bytes = value.as_bytes();
            if bytes.len() < 4 || !matcher.entries.insert(bytes.into()) {
                continue;
            }
            let pair = usize::from(bytes[0]) << 8 | usize::from(bytes[1]);
            matcher.starts[pair >> 6] |= 1 << (pair & 63);
            let lengths = matcher.lengths.entry([bytes[0], bytes[1], bytes[2], bytes[3]]).or_default();
            if !lengths.contains(&bytes.len()) {
                lengths.push(bytes.len());
            }
        }
        for lengths in matcher.lengths.values_mut() {
            lengths.sort_unstable_by(|a, b| b.cmp(a));
        }
        matcher
    }

    fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// The length of the entry that begins at `at`, if one does.
    fn at(&self, bytes: &[u8], at: usize) -> Option<usize> {
        let head = bytes.get(at..at + 4)?;
        let pair = usize::from(head[0]) << 8 | usize::from(head[1]);
        if self.starts[pair >> 6] & (1 << (pair & 63)) == 0 {
            return None;
        }
        let lengths = self.lengths.get(&[head[0], head[1], head[2], head[3]])?;
        lengths
            .iter()
            .copied()
            .find(|length| bytes.get(at..at + length).is_some_and(|candidate| self.entries.contains(candidate)))
    }

    /// Every entry found in `bytes`, leftmost first and never overlapping, as byte ranges.
    fn ranges(&self, bytes: &[u8]) -> Vec<(usize, usize)> {
        let mut found = Vec::new();
        let mut i = 0;
        while i + 4 <= bytes.len() {
            match self.at(bytes, i) {
                Some(length) => {
                    found.push((i, i + length));
                    i += length;
                }
                None => i += 1,
            }
        }
        found
    }

    /// `text` with every entry replaced, however it is percent-encoded. `None` when it holds none.
    fn replace(&self, text: &str) -> Option<String> {
        if self.is_empty() || text.len() < 4 {
            return None;
        }
        let bytes = text.as_bytes();
        let ranges = if bytes.contains(&b'%') {
            // Search what the text decodes to, and replace the stretch of the text that
            // decoded to each match.
            let mut decoded = Vec::with_capacity(bytes.len());
            let mut origin = Vec::with_capacity(bytes.len() + 1);
            let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
            let mut i = 0;
            while i < bytes.len() {
                origin.push(i);
                match (
                    bytes[i],
                    bytes.get(i + 1).copied().and_then(hex),
                    bytes.get(i + 2).copied().and_then(hex),
                ) {
                    (b'%', Some(high), Some(low)) => {
                        decoded.push(high << 4 | low);
                        i += 3;
                    }
                    (byte, _, _) => {
                        decoded.push(byte);
                        i += 1;
                    }
                }
            }
            origin.push(bytes.len());
            self.ranges(&decoded)
                .into_iter()
                .map(|(start, end)| (origin[start], origin[end]))
                // An escape that decodes into the middle of a character of the text cannot
                // be cut there.
                .filter(|(start, end)| text.is_char_boundary(*start) && text.is_char_boundary(*end))
                .collect()
        } else {
            self.ranges(bytes)
        };
        if ranges.is_empty() {
            return None;
        }
        let mut out = String::with_capacity(text.len());
        let mut from = 0;
        for (start, end) in ranges {
            out.push_str(&text[from..start]);
            out.push_str(REDACTED);
            from = end;
        }
        out.push_str(&text[from..]);
        Some(out)
    }
}

/// Whether a member name marks its value as a secret, by the built-in list alone.
pub fn is_default_sensitive_field(name: &str) -> bool {
    let n = normalise(name);
    DEFAULT_FIELDS.iter().any(|f| n.ends_with(f))
}

fn normalise(name: &str) -> String {
    name.chars()
        .filter(|c| *c != '-' && *c != '_')
        .flat_map(|c| c.to_lowercase())
        .collect()
}

impl Redactor {
    pub fn new(config: &Redaction, secrets: &[String]) -> Result<Self, ConfigError> {
        let mut headers: Vec<String> = DEFAULT_HEADERS.iter().map(|s| s.to_string()).collect();
        headers.extend(config.headers.iter().map(|h| h.to_ascii_lowercase()));
        let mut fields: Vec<String> = DEFAULT_FIELDS.iter().map(|s| s.to_string()).collect();
        fields.extend(config.fields.iter().map(|f| normalise(f)));
        // Trivially short values are ignored: they would shred unrelated text.
        let mut forms: Vec<String> = Vec::new();
        for secret in secrets.iter().filter(|s| s.len() >= SECRET_FLOOR) {
            spellings(secret, SECRET_FLOOR, &mut forms);
        }
        Ok(Redactor {
            headers,
            fields,
            paths: PathSet::parse(&config.paths).map_err(|e| ConfigError::new(e.to_string()))?,
            known: Arc::new(Matcher::new(forms.iter().map(String::as_str))),
            recognise: config.recognise_secrets,
            learned: Arc::default(),
            configured: config.fields.iter().map(|f| normalise(f)).collect(),
            declared: Arc::default(),
        })
    }

    /// The redactor of a run: [`Redactor::new`] with every credential the configuration holds,
    /// in every form it is sent in. Besides the values the configuration registers itself
    /// (`${ENV}` values, `auth`, a URL password): a URL password as it is sent (decoded), the
    /// `user:password` pair as `Basic` sends it (base64), and what an environment sends under a
    /// header or a query parameter named as a credential, however it was written.
    pub fn for_config(config: &crate::config::Config) -> Result<Self, ConfigError> {
        let mut secrets = config.secrets.clone();
        let basic = |user: &str, password: &str| base64::engine::general_purpose::STANDARD.encode(format!("{user}:{password}"));
        let probe = Redactor::new(&config.redaction, &[])?;
        for env in [&config.environments.baseline, &config.environments.candidate] {
            if let Some(crate::config::Auth::Basic { username, password }) = &env.auth {
                secrets.push(basic(username, password));
            }
            if let Ok(parsed) = url::Url::parse(&env.url) {
                if let Some(password) = parsed.password() {
                    let decode = |text: &str| percent_decode_str(text).decode_utf8_lossy().into_owned();
                    let (user, password) = (decode(parsed.username()), decode(password));
                    secrets.push(basic(&user, &password));
                    secrets.push(password);
                }
            }
            for (name, value) in &env.headers {
                if probe.is_sensitive_header(name) || credential_header(name) {
                    secrets.extend(header_secrets(name, value));
                }
            }
            for (name, value) in &env.query {
                if probe.carries_a_secret(name) {
                    secrets.push(value.clone());
                }
            }
        }
        Redactor::new(&config.redaction, &secrets)
    }

    pub fn has_secrets(&self) -> bool {
        !self.known.is_empty()
    }

    /// Whether a finished document needs the final pass of [`Redactor::scrub`].
    pub fn scrubs(&self) -> bool {
        self.recognise || !self.known.is_empty()
    }

    pub fn is_sensitive_header(&self, name: &str) -> bool {
        let lower = name.to_ascii_lowercase();
        self.headers.contains(&lower)
    }

    pub fn is_sensitive_field(&self, name: &str) -> bool {
        let n = normalise(name);
        self.fields.iter().any(|f| n.ends_with(f.as_str()))
    }

    /// Whether the value of a query parameter of this name is withheld from a recorded address.
    pub fn is_sensitive_query(&self, name: &str) -> bool {
        let n = normalise(name);
        SENSITIVE_QUERY.iter().any(|s| n == *s || n.ends_with(s))
            || SENSITIVE_QUERY_WHOLE.contains(&n.as_str())
            || self.is_sensitive_field(name)
    }

    /// Whether what a query parameter (or a form field) of this name carries is a secret to
    /// be searched for everywhere else. Narrower than [`Redactor::is_sensitive_query`], which
    /// only withholds a value from the address it is in: `sort_key=created_at` is withheld
    /// there and costs nothing, but `created_at` must not be blanked in the rest of a report.
    fn carries_a_secret(&self, name: &str) -> bool {
        credential_query(name) || self.is_sensitive_field(name)
    }

    /// The one question about a place in a JSON body: is what is there withheld from what is
    /// written? It is when the place is at or below a path listed under `redaction.paths`, or
    /// at or below a member whose name marks it as sensitive (built in, or listed under
    /// `redaction.fields`). Recording a body, reporting a difference, deciding whether a value
    /// may be carried on into a later request: all of them ask this.
    pub fn withholds(&self, path: &[PathElem]) -> bool {
        (1..=path.len()).any(|depth| self.paths.matches(&path[..depth]))
            || path
                .iter()
                .any(|elem| matches!(elem, PathElem::Key(k) if self.is_sensitive_field(k)))
    }

    /// Scrubs literal secrets, and values shaped like credentials, from free text.
    pub fn text(&self, input: &str) -> String {
        let mut out = self.known.replace(input).unwrap_or_else(|| input.to_string());
        if self.recognise {
            if let Some(scrubbed) = recognised(&out) {
                out = scrubbed;
            }
        }
        out
    }

    fn touches(&self, text: &str) -> bool {
        self.known.replace(text).is_some() || (self.recognise && recognised(text).is_some())
    }

    pub fn headers(&self, headers: &[(String, String)]) -> IndexMap<String, String> {
        let mut out = IndexMap::new();
        for (name, value) in headers {
            let key = name.to_ascii_lowercase();
            let value = if self.is_sensitive_header(&key) {
                REDACTED.to_string()
            } else {
                self.text(value)
            };
            match out.get_mut(&key) {
                Some(existing) => {
                    let existing: &mut String = existing;
                    if existing != REDACTED {
                        existing.push_str(", ");
                        existing.push_str(&value);
                    }
                }
                None => {
                    out.insert(key, value);
                }
            }
        }
        out
    }

    /// Strips credentials from a URL and redacts sensitive query parameters.
    pub fn url(&self, raw: &str) -> String {
        let Ok(mut parsed) = url::Url::parse(raw) else {
            return self.text(&display_address(raw));
        };
        let _ = parsed.set_username("");
        let _ = parsed.set_password(None);
        if parsed.query().is_some() {
            let pairs: Vec<(String, String)> = parsed
                .query_pairs()
                .map(|(k, v)| {
                    let withheld = self.is_sensitive_query(&k);
                    (k.to_string(), if withheld { REDACTED.to_string() } else { v.to_string() })
                })
                .collect();
            parsed.query_pairs_mut().clear().extend_pairs(pairs);
        }
        self.text(parsed.as_str())
    }

    /// Redacts a JSON document rooted at `$`.
    pub fn body(&self, value: &Value) -> Value {
        let mut path = Vec::new();
        self.walk(value, &mut path)
    }

    fn walk(&self, value: &Value, path: &mut Vec<PathElem>) -> Value {
        if !path.is_empty() && self.is_sensitive_leaf(path) && !value.is_null() {
            return Value::String(REDACTED.to_string());
        }
        match value {
            Value::String(s) => Value::String(self.text(s)),
            Value::Array(items) => Value::Array(
                items
                    .iter()
                    .enumerate()
                    .map(|(i, v)| {
                        path.push(PathElem::Index(i));
                        let out = self.walk(v, path);
                        path.pop();
                        out
                    })
                    .collect(),
            ),
            Value::Object(map) => {
                let mut out = serde_json::Map::with_capacity(map.len());
                for (k, v) in map {
                    path.push(PathElem::Key(k.clone()));
                    out.insert(k.clone(), self.walk(v, path));
                    path.pop();
                }
                Value::Object(out)
            }
            other => other.clone(),
        }
    }

    fn is_sensitive_leaf(&self, path: &[PathElem]) -> bool {
        if self.paths.matches(path) {
            return true;
        }
        matches!(path.last(), Some(PathElem::Key(k)) if self.is_sensitive_field(k))
    }

    /// Redacts the values carried by a difference. The location and kind of
    /// the difference stay visible; only the values are withheld.
    pub fn difference(&self, diff: &mut Difference) {
        use crate::diff::Location;
        let sensitive = match diff.location {
            Location::Header => self.is_sensitive_header(&diff.path),
            Location::Body => JsonPath::parse(&diff.path)
                .ok()
                .and_then(|p| p.to_concrete())
                .map(|concrete| self.withholds(&concrete))
                .unwrap_or(false),
            _ => false,
        };
        if sensitive {
            if diff.baseline.as_ref().is_some_and(|v| !v.is_null()) {
                diff.baseline = Some(Value::String(REDACTED.to_string()));
            }
            if diff.candidate.as_ref().is_some_and(|v| !v.is_null()) {
                diff.candidate = Some(Value::String(REDACTED.to_string()));
            }
            diff.delta = None;
            diff.redacted = true;
            diff.message = match diff.location {
                Location::Header => format!("Header `{}` differs (values redacted).", diff.path),
                _ => format!("`{}` differs (values redacted).", diff.path),
            };
            return;
        }
        // Not sensitive itself, but it may carry sensitive members or literal secrets.
        let prefix = if diff.location == Location::Body {
            JsonPath::parse(&diff.path).ok().and_then(|p| p.to_concrete()).unwrap_or_default()
        } else {
            Vec::new()
        };
        let mut changed = false;
        for value in [&mut diff.baseline, &mut diff.candidate].into_iter().flatten() {
            let mut path = prefix.clone();
            let redacted = self.walk_from(value, &mut path);
            changed |= redacted != *value;
            *value = redacted;
        }
        let withheld = Some(Value::String(REDACTED.to_string()));
        if changed && diff.baseline == diff.candidate && diff.baseline == withheld {
            // Both values were credentials by their shape: nothing of them is left to show.
            diff.delta = None;
            diff.redacted = true;
            diff.message = format!("`{}` differs (values redacted).", diff.path);
        } else if changed {
            // The message was written from the original values. Write it again from the
            // redacted ones; if this kind of message cannot be rebuilt, say less rather than risk more.
            // (`redacted` stays false: the difference still carries its non-sensitive members.)
            diff.message = crate::diff::message_from_values(diff.kind, &diff.path, diff.baseline.as_ref(), diff.candidate.as_ref())
                .unwrap_or_else(|| format!("`{}` differs (values partly redacted).", diff.path));
        }
        diff.message = self.text(&diff.message);
    }

    fn walk_from(&self, value: &Value, path: &mut Vec<PathElem>) -> Value {
        match value {
            Value::Object(_) | Value::Array(_) => {
                // Children are checked against their full paths; the root itself was judged by the caller.
                match value {
                    Value::Array(items) => Value::Array(
                        items
                            .iter()
                            .enumerate()
                            .map(|(i, v)| {
                                path.push(PathElem::Index(i));
                                let out = self.walk(v, path);
                                path.pop();
                                out
                            })
                            .collect(),
                    ),
                    Value::Object(map) => {
                        let mut out = serde_json::Map::with_capacity(map.len());
                        for (k, v) in map {
                            path.push(PathElem::Key(k.clone()));
                            out.insert(k.clone(), self.walk(v, path));
                            path.pop();
                        }
                        Value::Object(out)
                    }
                    _ => unreachable!(),
                }
            }
            Value::String(s) => Value::String(self.text(s)),
            other => other.clone(),
        }
    }

    /// Scrubs literal secrets from every string in a serialised document: for documents that
    /// are not a report (a digest, a listing). A report goes through [`Redactor::seal`].
    pub fn scrub(&self, value: &mut Value) {
        if self.known.is_empty() && !self.recognise {
            return;
        }
        match value {
            Value::String(s) => {
                if self.touches(s) {
                    *s = self.text(s);
                }
            }
            Value::Array(items) => items.iter_mut().for_each(|v| self.scrub(v)),
            Value::Object(map) => {
                let keys: Vec<String> = map.keys().filter(|k| self.touches(k)).cloned().collect();
                for key in keys {
                    if let Some(v) = map.shift_remove(&key) {
                        map.insert(self.text(&key), v);
                    }
                }
                map.values_mut().for_each(|v| self.scrub(v));
            }
            _ => {}
        }
    }

    // ───────────────────────────── what the run learns ─────────────────────────────

    /// Records a value the run found at a place that marks it as sensitive. It is removed
    /// from everything the run writes, wherever it turns up, if it is [`distinctive`].
    pub fn learn(&self, value: &str) {
        if distinctive(value) {
            self.remember(value);
        }
    }

    /// Records a credential: a value read from the process environment, or carried under a
    /// header that is a credential by its name. Held to the floor of configured secrets (six
    /// bytes), not to that of values an environment merely returned.
    pub fn learn_secret(&self, value: &str) {
        if (SECRET_FLOOR..=LEARNED_CEILING).contains(&value.len()) {
            self.remember(value);
        }
    }

    fn remember(&self, value: &str) {
        let known = self.learned.read().map(|set| set.contains(value)).unwrap_or(false);
        if !known {
            if let Ok(mut set) = self.learned.write() {
                set.insert(value.to_string());
            }
        }
    }

    /// Whether [`Redactor::seal`] will remove this exact value: it is a configured secret or
    /// one the run has learned.
    pub fn is_secret(&self, value: &str) -> bool {
        self.learned.read().map(|set| set.contains(value)).unwrap_or(false) || self.known.replace(value).as_deref() == Some(REDACTED)
    }

    /// Learns every string an answer, or a request, holds at a redacted place of its JSON body.
    pub fn learn_body(&self, body: &Value) {
        let mut values = Vec::new();
        self.collect_body(body, &mut values);
        for (value, declared) in values {
            if distinctive(value) {
                self.remember(value);
            } else if declared && !value.is_empty() && value.len() <= 64 {
                let known = self.declared.read().map(|set| set.contains(value)).unwrap_or(false);
                if !known {
                    if let Ok(mut set) = self.declared.write() {
                        set.insert(value.to_string());
                    }
                }
            }
        }
    }

    /// Whether a place is redacted because the configuration says so, by path or by name.
    fn is_declared_leaf(&self, path: &[PathElem]) -> bool {
        self.paths.matches(path)
            || matches!(path.last(), Some(PathElem::Key(k)) if { let n = normalise(k); self.configured.iter().any(|f| n.ends_with(f.as_str())) })
    }

    /// Every string a JSON body holds at a redacted place, and whether the configuration is
    /// what redacts that place.
    fn collect_body<'v>(&self, body: &'v Value, out: &mut Vec<(&'v str, bool)>) {
        fn every_string<'v>(value: &'v Value, declared: bool, out: &mut Vec<(&'v str, bool)>) {
            match value {
                Value::String(text) => out.push((text, declared)),
                Value::Array(items) => items.iter().for_each(|item| every_string(item, declared, out)),
                Value::Object(map) => map.values().for_each(|item| every_string(item, declared, out)),
                _ => {}
            }
        }
        fn walk<'v>(redactor: &Redactor, value: &'v Value, path: &mut Vec<PathElem>, out: &mut Vec<(&'v str, bool)>) {
            if !path.is_empty() && redactor.is_sensitive_leaf(path) {
                every_string(value, redactor.is_declared_leaf(path), out);
                return;
            }
            match value {
                Value::Array(items) => {
                    for (index, item) in items.iter().enumerate() {
                        path.push(PathElem::Index(index));
                        walk(redactor, item, path, out);
                        path.pop();
                    }
                }
                Value::Object(map) => {
                    for (key, item) in map {
                        path.push(PathElem::Key(key.clone()));
                        walk(redactor, item, path, out);
                        path.pop();
                    }
                }
                _ => {}
            }
        }
        walk(self, body, &mut Vec::new(), out);
    }

    /// Learns what the headers of a request or an answer carry under a redacted name.
    pub fn learn_headers(&self, headers: &[(String, String)]) {
        for (name, value) in headers {
            if self.is_sensitive_header(name) {
                for secret in header_secrets(name, value) {
                    self.learn_secret(&secret);
                }
            }
        }
    }

    /// Learns from a body that is `name=value&…` text: the values under credential names.
    pub fn learn_form(&self, text: &str) {
        if text.contains('=') && !text.contains(['\n', '{', '<']) {
            for (name, value) in url::form_urlencoded::parse(text.as_bytes()) {
                if self.carries_a_secret(&name) {
                    self.learn(&value);
                }
            }
        }
    }

    /// Learns from an answer as it arrived: its redacted headers, and what its body holds at
    /// redacted places when the body is JSON.
    pub fn learn_response(&self, headers: &[(String, String)], body: &[u8]) {
        self.learn_headers(headers);
        let json = matches!(body.iter().find(|b| !b.is_ascii_whitespace()), Some(b'{') | Some(b'['));
        if json {
            if let Ok(value) = serde_json::from_slice::<Value>(body) {
                self.learn_body(&value);
            }
        }
    }

    /// Learns what a request holds under a credential's name as its scenario wrote it, before
    /// anything is sent: a dry run sends nothing and still writes what it would send. What is
    /// a template is not a value, and is learned when it is rendered.
    pub fn learn_written(&self, request: &crate::scenario::RequestSpec) {
        let literal = |text: &str| !text.contains("{{");
        if let Some((_, query)) = request.path.split_once('?') {
            for (name, value) in url::form_urlencoded::parse(query.as_bytes()) {
                if self.carries_a_secret(&name) && literal(&value) {
                    self.learn(&value);
                }
            }
        }
        for (name, value) in &request.query {
            if let (true, Value::String(text)) = (self.carries_a_secret(name), value) {
                if literal(text) {
                    self.learn(text);
                }
            }
        }
        for (name, value) in &request.headers {
            if self.is_sensitive_header(name) && literal(value) {
                for secret in header_secrets(name, value) {
                    self.learn_secret(&secret);
                }
            }
        }
        match &request.body {
            crate::scenario::Body::Json(body) => {
                let mut values = Vec::new();
                self.collect_body(body, &mut values);
                for (value, _) in values.iter().filter(|(value, _)| literal(value)) {
                    self.learn(value);
                }
            }
            crate::scenario::Body::Text(text) if literal(text) => self.learn_form(text),
            _ => {}
        }
    }

    /// Learns the query values of an address that sit under credential names.
    pub fn learn_query(&self, pairs: &[(String, String)]) {
        for (name, value) in pairs {
            if self.carries_a_secret(name) {
                self.learn(value);
            }
        }
    }

    // ───────────────────────────── the boundary ─────────────────────────────

    /// The last thing that happens to a report, and the only thing between it and everything
    /// that is written from it: the file, the terminal, HTML, Markdown, JUnit, the rules file,
    /// an upload.
    ///
    /// Every string of the report is passed through the full scrub (the configured secrets and
    /// everything the run learned, in every spelling, and credentials by shape), whatever code
    /// built it. What decides a meaning is left alone by construction, not by a list of
    /// exceptions: an outcome, a kind, a reason code is not a string to this pass, and the
    /// identifiers the engine computes (of a run, a difference, a rule) are named in
    /// [`crate::seal::OPAQUE`]. A field added to the report tomorrow is scrubbed without anyone
    /// remembering to.
    ///
    /// It fails closed. If the scrubbed report cannot be read back as a report, the answer is
    /// an error and never the report as it was.
    pub fn seal<T: serde::Serialize + serde::de::DeserializeOwned>(&self, document: &T) -> Result<T, SealError> {
        let learned: Vec<String> = {
            let set = self
                .learned
                .read()
                .map_err(|_| SealError("the values learned during the run could not be read".to_string()))?;
            let mut forms = Vec::new();
            for value in set.iter() {
                spellings(value, SECRET_FLOOR, &mut forms);
            }
            forms
        };
        let learned = Matcher::new(learned.iter().map(String::as_str));
        let scrub = |text: &str| -> Option<String> {
            let mut out: Option<String> = self.known.replace(text);
            if let Some(next) = learned.replace(out.as_deref().unwrap_or(text)) {
                out = Some(next);
            }
            if self.recognise {
                if let Some(next) = recognised(out.as_deref().unwrap_or(text)) {
                    out = Some(next);
                }
            }
            // A replacement must not leave, or make, anything that is still a secret.
            if let Some(done) = &out {
                if self.known.replace(done).is_some() || learned.replace(done).is_some() {
                    return Some(REDACTED.to_string());
                }
            }
            out
        };
        // What is written about a pair of resources quotes body content on purpose (`users[name=Ada]`).
        // There, and only there, a value from a place the configuration redacts is withheld as
        // a whole word whatever its length.
        let (words, phrases): (HashSet<String>, Vec<String>) = {
            let set = self
                .declared
                .read()
                .map_err(|_| SealError("the values learned during the run could not be read".to_string()))?;
            // A word is what an identifier is made of: `usr_b_0001` is one word, not three.
            let mut phrases: Vec<String> = set.iter().filter(|v| !v.chars().all(in_a_word)).cloned().collect();
            phrases.sort_by(|a, b| b.len().cmp(&a.len()).then(a.cmp(b)));
            (set.iter().filter(|v| v.chars().all(in_a_word)).cloned().collect(), phrases)
        };
        let quoted = |text: &str| -> Option<String> {
            if words.is_empty() && phrases.is_empty() {
                return None;
            }
            let mut out = String::with_capacity(text.len());
            let mut changed = false;
            let mut rest = text;
            while !rest.is_empty() {
                let word = rest.find(|c: char| !in_a_word(c)).unwrap_or(rest.len());
                if word > 0 {
                    if words.contains(&rest[..word]) {
                        out.push_str(REDACTED);
                        changed = true;
                    } else {
                        out.push_str(&rest[..word]);
                    }
                    rest = &rest[word..];
                } else {
                    let width = rest.chars().next().map_or(1, char::len_utf8);
                    out.push_str(&rest[..width]);
                    rest = &rest[width..];
                }
            }
            for phrase in &phrases {
                if out.contains(phrase.as_str()) {
                    let next = without_value(&out, phrase);
                    changed |= next != out;
                    out = next;
                }
            }
            changed.then_some(out)
        };
        let value = document
            .serialize(crate::seal::Sealer::new(&scrub).quoting(&quoted))
            .map_err(|e| SealError(e.to_string()))?;
        serde_json::from_value(value).map_err(|e| SealError(e.to_string()))
    }
}

/// What a word is made of, where words are told apart in what is written about a pair.
fn in_a_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '-'
}

/// Why a report could not be sealed. Nothing is written when this is the answer.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{SEAL_FAILED}: {0}")]
pub struct SealError(pub String);

/// How every message about a report that could not be sealed begins.
pub const SEAL_FAILED: &str = "the report could not be checked for secrets, so nothing was written";

/// The values a header named as a credential carries: the whole value, what follows a scheme
/// word (`Bearer abc`, `Token abc`), and for a cookie each cookie's value.
fn header_secrets(name: &str, value: &str) -> Vec<String> {
    let mut out = vec![value.trim().to_string()];
    let lower = name.to_ascii_lowercase();
    if lower == "cookie" || lower == "set-cookie" {
        // `Set-Cookie` values are joined with `, ` when a response sets several.
        for cookie in value.split([';', ',']) {
            if let Some((_, text)) = cookie.split_once('=') {
                out.push(text.trim().trim_matches('"').to_string());
            }
        }
    } else if let Some((scheme, rest)) = value.trim().split_once(' ') {
        if scheme.chars().all(|c| c.is_ascii_alphabetic()) {
            out.push(rest.trim().to_string());
        }
    }
    out
}

/// An address for a message or a header line, without the credentials it may carry. Unlike
/// [`Redactor::url`] it needs no redactor and no valid URL: it is what an error about an
/// address that could not be parsed prints.
pub fn display_address(raw: &str) -> String {
    if let Some(mut parsed) = url::Url::parse(raw).ok().filter(url::Url::has_host) {
        if parsed.username().is_empty() && parsed.password().is_none() {
            return raw.to_string();
        }
        let _ = parsed.set_username("");
        let _ = parsed.set_password(None);
        let shown = parsed.to_string();
        return if raw.ends_with('/') {
            shown
        } else {
            shown.trim_end_matches('/').to_string()
        };
    }
    // Not a URL as written. Whatever stands before the last `@` may be `user:password`, and a
    // password may hold any character, `/` and `#` included: none of it is shown.
    match (raw.find("://"), raw.rfind('@')) {
        (Some(scheme), Some(at)) if at > scheme => format!("{}{}", &raw[..scheme + 3], &raw[at + 1..]),
        (None, Some(at)) => raw[at + 1..].to_string(),
        _ => raw.to_string(),
    }
}

/// Removes `user:password@` from every URL in free text.
pub fn without_url_credentials(text: &str) -> String {
    if !text.contains("://") || !text.contains('@') {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find("://") {
        let (before, after) = rest.split_at(at + 3);
        out.push_str(before);
        // The address ends at white space or at a character that closes a quotation.
        let end = after
            .find(|c: char| c.is_whitespace() || matches!(c, '`' | '"' | '\'' | '<' | '>' | ')' | ']'))
            .unwrap_or(after.len());
        let address = &after[..end];
        let authority = address.find(['/', '?', '#']).unwrap_or(address.len());
        let cut = match address[..authority].rfind('@') {
            Some(at) => Some(at),
            // `user:pass/word@host`: what follows the colon is not a port, so the address was
            // cut short by a character of the password.
            None => address[..authority]
                .split_once(':')
                .filter(|(_, port)| !port.is_empty() && !port.bytes().all(|b| b.is_ascii_digit()))
                .and_then(|_| address.rfind('@')),
        };
        out.push_str(match cut {
            Some(at) => &address[at + 1..],
            None => address,
        });
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

/// `text` without `value` wherever it stands as a whole word: not as part of a longer run of
/// letters and digits. For a value known to be withheld at one particular place, whatever its
/// length: a short one cannot be searched for in a whole report, and can in one line.
pub fn without_value(text: &str, value: &str) -> String {
    if value.is_empty() || !text.contains(value) {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    let mut before: Option<char> = None;
    while let Some(at) = rest.find(value) {
        let after = rest[at + value.len()..].chars().next();
        let previous = rest[..at].chars().next_back().or(before);
        let whole = !previous.is_some_and(char::is_alphanumeric) && !after.is_some_and(char::is_alphanumeric);
        out.push_str(&rest[..at]);
        out.push_str(if whole { REDACTED } else { value });
        before = value.chars().next_back();
        rest = &rest[at + value.len()..];
    }
    out.push_str(rest);
    out
}

// ───────────────────────────── what a recording must not keep ─────────────────────────────
//
// An importer removes credentials from what it writes, and removing is not redacting: a
// request with a member missing is a different request. So these are narrower than the names
// redaction withholds from display. `page_token`, `sort_key`, `Idempotency-Key` and a `code`
// are request data and stay.

/// Whether a value is a credential by its shape, whatever it is called: a JSON Web Token, a
/// `Bearer` value, a private key, a well-known provider's key format.
pub fn looks_like_a_credential(value: &str) -> bool {
    recognised(value).is_some()
}

/// Whether a request header carries a credential, by its name.
pub fn credential_header(name: &str) -> bool {
    let n = normalise(name);
    matches!(
        n.as_str(),
        "authorization" | "proxyauthorization" | "cookie" | "setcookie" | "auth" | "token" | "session" | "sessionid"
    ) || is_default_sensitive_field(name)
        || ["apikey", "authtoken", "csrf", "xsrf", "signature", "credential"]
            .iter()
            .any(|part| n.contains(part))
        || [
            "auth",
            "authentication",
            "sessionid",
            "sessiontoken",
            "secretkey",
            "subscriptionkey",
            "licensekey",
            "authkey",
        ]
        .iter()
        .any(|end| n.ends_with(end))
}

/// Whether a query parameter carries a credential, by its name.
pub fn credential_query(name: &str) -> bool {
    let n = normalise(name);
    matches!(
        n.as_str(),
        "token"
            | "key"
            | "auth"
            | "authorization"
            | "secret"
            | "password"
            | "passwd"
            | "pwd"
            | "signature"
            | "sig"
            | "sid"
            | "jwt"
            | "bearer"
            | "session"
            | "credentials"
    ) || [
        "apikey",
        "accesskey",
        "secretkey",
        "privatekey",
        "authkey",
        "licensekey",
        "subscriptionkey",
        "accesstoken",
        "authtoken",
        "apitoken",
        "idtoken",
        "refreshtoken",
        "sessiontoken",
        "bearertoken",
        "securitytoken",
        "csrftoken",
        "sessionid",
        "clientsecret",
        "apisecret",
        "password",
        "passwd",
        "signature",
    ]
    .iter()
    .any(|end| n.ends_with(end))
}

/// Whether a member of a request body carries a secret, by its name: the built-in names
/// redaction withholds, which is what would be withheld from every report of the request.
pub fn credential_member(name: &str) -> bool {
    is_default_sensitive_field(name)
}

/// Key formats that identify themselves by a fixed prefix: the prefix, and the least number of
/// key characters that must follow it. Publishable identifiers (`pk_live_…`) are not secrets
/// and are not listed.
const KEY_PREFIXES: &[(&str, usize)] = &[
    ("github_pat_", 30),
    ("ghp_", 30),
    ("gho_", 30),
    ("ghu_", 30),
    ("ghs_", 30),
    ("ghr_", 30),
    ("glpat-", 20),
    ("sk_live_", 16),
    ("sk_test_", 16),
    ("rk_live_", 16),
    ("rk_test_", 16),
    ("whsec_", 16),
    ("xoxb-", 20),
    ("xoxp-", 20),
    ("xoxa-", 20),
    ("xoxr-", 20),
    ("xoxs-", 20),
    ("sk-ant-", 20),
    ("npm_", 36),
    ("shpat_", 32),
    ("AIza", 35),
];

const fn is_token_char(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_' || c == b'-'
}

/// Whether `run`, a maximal stretch of token characters and dots, is a credential by its shape.
/// Returns how many bytes of it are the credential.
fn credential_len(run: &str) -> Option<usize> {
    let bytes = run.as_bytes();
    // A JSON Web Token: three (signed) or five (encrypted) base64url segments, the first of
    // which is the encoding of a JSON object and so begins `eyJ`.
    if run.starts_with("eyJ") {
        let segments: Vec<&str> = run.trim_end_matches('.').split('.').collect();
        if (segments.len() == 3 || segments.len() == 5) && segments[0].len() >= 10 && segments[1].len() >= 10 {
            return Some(run.trim_end_matches('.').len());
        }
    }
    for (prefix, least) in KEY_PREFIXES {
        if let Some(rest) = run.strip_prefix(prefix) {
            let key = rest.bytes().take_while(|c| is_token_char(*c)).count();
            if key >= *least {
                return Some(prefix.len() + key);
            }
        }
    }
    // An AWS access key identifier: `AKIA` or `ASIA` and sixteen upper-case letters or digits.
    if (run.starts_with("AKIA") || run.starts_with("ASIA")) && bytes.len() >= 20 {
        let id = &bytes[..20];
        let ends = bytes.get(20).map_or(true, |c| !c.is_ascii_alphanumeric());
        if ends && id.iter().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit()) {
            return Some(20);
        }
    }
    // The generic `sk-…` form: long, and with digits, so that hyphenated words are left alone.
    if let Some(rest) = run.strip_prefix("sk-") {
        let key = rest.bytes().take_while(|c| is_token_char(*c)).count();
        if key >= 32 && rest.bytes().take(key).any(|c| c.is_ascii_digit()) {
            return Some(3 + key);
        }
    }
    None
}

/// Replaces everything in `input` that is a credential by its shape. `None` when nothing is.
fn recognised(input: &str) -> Option<String> {
    // Cheap rejection first: almost every string in a report is nothing like a credential.
    let interesting = input.len() >= 20
        && (input.contains("eyJ")
            || input.contains("-----BEGIN")
            || input.contains("earer ")
            || input.contains("asic ")
            || input.contains("AKIA")
            || input.contains("ASIA")
            || input.contains("sk-")
            || KEY_PREFIXES.iter().any(|(prefix, _)| input.contains(prefix)));
    if !interesting {
        return None;
    }
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut changed = false;
    let mut i = 0;
    while i < bytes.len() {
        // A PEM private key, to its end marker or the end of the text.
        if input[i..].starts_with("-----BEGIN ") {
            let head = &input[i..];
            let label_end = head[11..].find("-----").map(|n| n + 11);
            if let Some(label_end) = label_end.filter(|end| head[..*end].ends_with("PRIVATE KEY")) {
                let end = head[label_end..]
                    .find("-----END ")
                    .and_then(|start| {
                        let from = label_end + start + 9;
                        head[from..].find("-----").map(|n| from + n + 5)
                    })
                    .unwrap_or(head.len());
                out.push_str(REDACTED);
                changed = true;
                i += end;
                continue;
            }
        }
        // `Bearer <token>` and `Basic <credentials>`, as they appear in headers and in error
        // messages that quote a header back.
        let scheme = ["bearer ", "basic "]
            .iter()
            .find(|scheme| {
                input.get(i..i + scheme.len()).is_some_and(|head| head.eq_ignore_ascii_case(scheme))
                    && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric())
            })
            .map(|scheme| scheme.len());
        if let Some(scheme) = scheme {
            let start = i + scheme;
            let len = bytes[start..]
                .iter()
                .take_while(|c| is_token_char(**c) || matches!(**c, b'.' | b'~' | b'+' | b'/' | b'='))
                .count();
            if len >= 16 {
                out.push_str(&input[i..start]);
                out.push_str(REDACTED);
                changed = true;
                i = start + len;
                continue;
            }
        }
        if is_token_char(bytes[i]) && (i == 0 || !(is_token_char(bytes[i - 1]) || bytes[i - 1] == b'.')) {
            let len = bytes[i..].iter().take_while(|c| is_token_char(**c) || **c == b'.').count();
            if let Some(secret) = credential_len(&input[i..i + len]) {
                out.push_str(REDACTED);
                changed = true;
                i += secret;
                continue;
            }
            out.push_str(&input[i..i + len]);
            i += len;
            continue;
        }
        // One whole character, whatever its width.
        let width = input[i..].chars().next().map_or(1, char::len_utf8);
        out.push_str(&input[i..i + width]);
        i += width;
    }
    changed.then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diff::{DifferenceKind, Location};
    use serde_json::json;

    fn redactor() -> Redactor {
        Redactor::new(
            &Redaction {
                headers: vec!["X-Internal".into()],
                fields: vec!["iban".into()],
                paths: vec!["$.customer.email".into()],
                ..Redaction::default()
            },
            &["tok_live_abcdef123456".to_string(), "abc".to_string()],
        )
        .unwrap()
    }

    #[test]
    fn redacts_headers_fields_paths_and_literals() {
        let r = redactor();
        let headers = r.headers(&[
            ("Authorization".into(), "Bearer tok_live_abcdef123456".into()),
            ("X-Internal".into(), "1".into()),
            ("X-Trace".into(), "t-tok_live_abcdef123456".into()),
            ("Content-Type".into(), "application/json".into()),
        ]);
        assert_eq!(headers["authorization"], REDACTED);
        assert_eq!(headers["x-internal"], REDACTED);
        assert_eq!(headers["x-trace"], "t-[REDACTED]");
        assert_eq!(headers["content-type"], "application/json");

        let body = r.body(&json!({
            "customer": {"email": "a@b.c", "name": "Ada", "api_key": "k", "IBAN": "DE00"},
            "items": [{"accessToken": "x", "note": "uses tok_live_abcdef123456", "token_count": 3}],
            "password": null
        }));
        assert_eq!(
            body,
            json!({
                "customer": {"email": REDACTED, "name": "Ada", "api_key": REDACTED, "IBAN": REDACTED},
                "items": [{"accessToken": REDACTED, "note": "uses [REDACTED]", "token_count": 3}],
                "password": null
            })
        );
        // Short "secrets" are not scrubbed: that would mangle unrelated text.
        assert_eq!(r.text("abcabc"), "abcabc");
    }

    #[test]
    fn redacts_urls() {
        let r = redactor();
        assert_eq!(
            r.url("https://user:pw@api.example.com/v1/x?api_key=123&limit=5&X-Signature=zz"),
            "https://api.example.com/v1/x?api_key=%5BREDACTED%5D&limit=5&X-Signature=%5BREDACTED%5D"
        );
    }

    #[test]
    fn redacts_difference_values_but_keeps_the_finding() {
        let r = redactor();
        let mut d = Difference {
            id: String::new(),
            kind: DifferenceKind::ValueChanged,
            location: Location::Body,
            path: "$.customer.api_key".into(),
            baseline: Some(json!("old-key")),
            candidate: Some(json!("new-key")),
            message: "`$.customer.api_key` changed from \"old-key\" to \"new-key\".".into(),
            delta: None,
            nondeterministic: false,
            candidate_varies: false,
            redacted: false,
            unresolved_identity: false,
            unsettled: None,
            proposal: None,
        };
        r.difference(&mut d);
        assert!(d.redacted);
        assert_eq!(d.baseline, Some(json!(REDACTED)));
        assert!(!d.message.contains("old-key") && !d.message.contains("new-key"));

        let mut d = Difference {
            id: String::new(),
            kind: DifferenceKind::FieldRemoved,
            location: Location::Body,
            path: "$.account".into(),
            baseline: Some(json!({"id": 1, "password": "hunter2"})),
            candidate: None,
            message: "`$.account` was removed (baseline had {\"id\":1,\"password\":\"hunter2\"}).".into(),
            delta: None,
            nondeterministic: false,
            candidate_varies: false,
            redacted: false,
            unresolved_identity: false,
            unsettled: None,
            proposal: None,
        };
        r.difference(&mut d);
        assert!(!d.redacted);
        assert_eq!(d.baseline, Some(json!({"id": 1, "password": REDACTED})));
        assert!(!d.message.contains("hunter2"), "{}", d.message);
        assert!(d.message.contains("was removed"), "{}", d.message);
    }

    #[test]
    fn scrub_reaches_every_string() {
        let r = redactor();
        let mut doc = json!({"a": ["x tok_live_abcdef123456 y"], "tok_live_abcdef123456": {"b": "tok_live_abcdef123456"}});
        r.scrub(&mut doc);
        assert!(!doc.to_string().contains("tok_live_abcdef123456"));
    }

    /// F54: a secret is found however it is written: percent-encoded in either case, partly
    /// encoded, with a space as `+`, escaped for JSON or HTML, decoded when it was configured
    /// encoded, and without the scheme word it was configured with.
    #[test]
    fn a_secret_is_found_in_every_spelling() {
        let r = Redactor::new(
            &Redaction::default(),
            &[
                "Qk+b64/9fA3x==Zm9v YmFy0123".to_string(),
                "p%40ss%2Fw0rd-123456".to_string(),
                "Token s3ss10n-Kq9Zt4mVx".to_string(),
                "Basic Y2k6cHJlLWVuY29kZWQtcGFzc3dvcmQ=".to_string(),
                "quo\"te<&>'d-secret".to_string(),
            ],
        )
        .unwrap();
        for (written, expected) in [
            ("x Qk+b64/9fA3x==Zm9v YmFy0123 y", "x [REDACTED] y"),
            ("/hooks/Qk%2Bb64%2F9fA3x%3D%3DZm9v%20YmFy0123/d", "/hooks/[REDACTED]/d"),
            (
                "/hooks/qk%2bb64%2f9fa3x%3d%3dzm9v%20ymfy0123/d",
                "/hooks/qk%2bb64%2f9fa3x%3d%3dzm9v%20ymfy0123/d",
            ),
            ("/hooks/Qk%2bb64%2f9fA3x%3d%3dZm9v%20YmFy0123/d", "/hooks/[REDACTED]/d"),
            ("?auth=Qk%2Bb64%2F9fA3x%3D%3DZm9v+YmFy0123&p=2", "?auth=[REDACTED]&p=2"),
            ("?auth=Qk+b64/9fA3x%3D%3DZm9v%20YmFy0123", "?auth=[REDACTED]"),
            ("signed in with ci:p@ss/w0rd-123456.", "signed in with ci:[REDACTED]."),
            ("url http://ci:p%40ss%2Fw0rd-123456@h/", "url http://ci:[REDACTED]@h/"),
            ("session s3ss10n-Kq9Zt4mVx expired", "session [REDACTED] expired"),
            ("header Token s3ss10n-Kq9Zt4mVx", "header [REDACTED]"),
            ("as Basic Y2k6cHJlLWVuY29kZWQtcGFzc3dvcmQ=", "as [REDACTED]"),
            ("as Y2k6cHJlLWVuY29kZWQtcGFzc3dvcmQ=", "as [REDACTED]"),
            ("ci signed in with pre-encoded-password", "ci signed in with [REDACTED]"),
            (r#"{"k":"quo\"te<&>'d-secret"}"#, r#"{"k":"[REDACTED]"}"#),
            ("<b>quo&quot;te&lt;&amp;&gt;&#39;d-secret</b>", "<b>[REDACTED]</b>"),
            ("100% of it, and 50%2", "100% of it, and 50%2"),
            ("é%C3%A9 unrelated", "é%C3%A9 unrelated"),
        ] {
            assert_eq!(r.text(written), expected, "{written}");
        }
        // The address of a request is scrubbed by what it decodes to.
        assert_eq!(
            r.url("http://h.test/hooks/Qk%2Bb64%2F9fA3x%3D%3DZm9v%20YmFy0123/x?auth=Qk%2Bb64%2F9fA3x%3D%3DZm9v+YmFy0123&sid=abc"),
            "http://h.test/hooks/[REDACTED]/x?auth=%5BREDACTED%5D&sid=%5BREDACTED%5D"
        );
    }

    /// The floor below which a learned value is not searched for elsewhere, and the one for
    /// configured secrets.
    #[test]
    fn only_a_distinctive_value_is_searched_for_elsewhere() {
        for value in [
            "1",
            "true",
            "abc",
            "12345",
            "secret",
            "password",
            "string",
            "unchanged",
            "changeme",
            "12345678",
            "production",
            "",
            "a@b.c",
        ] {
            assert!(!distinctive(value), "{value}");
        }
        for value in [
            "hunter2-hunter2",
            "Password1",
            "ada@x.io",
            "RESETTOKb-7a7a8b8b9c9c0d0d",
            "4111111111111111",
            "correcthorsebattery",
            "550e8400-e29b-41d4-a716-446655440000",
        ] {
            assert!(distinctive(value), "{value}");
        }
        let r = Redactor::new(&Redaction::default(), &[]).unwrap();
        for value in ["1", "password", "unchanged", "hunter2-hunter2", "ada@x.io"] {
            r.learn(value);
        }
        // Nothing learned is applied where a value is recorded: only by the last pass.
        assert_eq!(r.text("hunter2-hunter2"), "hunter2-hunter2");
        let sealed: Value = r
            .seal(&json!({"a": "1 password unchanged", "b": "it was hunter2-hunter2", "c": ["mail ada@x.io", 1, true]}))
            .unwrap();
        assert_eq!(
            sealed,
            json!({"a": "1 password unchanged", "b": "it was [REDACTED]", "c": ["mail [REDACTED]", 1, true]})
        );
        assert!(r.is_secret("hunter2-hunter2") && !r.is_secret("password") && !r.is_secret("hunter2"));
        // A credential is held to the lower floor.
        r.learn_secret("abc123");
        r.learn_secret("abc12");
        assert_eq!(r.seal(&json!("abc123 abc12")).unwrap(), json!("[REDACTED] abc12"));
        // What one copy of a redactor learns, every copy knows.
        let copy = r.clone();
        copy.learn("learned-by-the-copy-1");
        assert_eq!(r.seal(&json!("learned-by-the-copy-1")).unwrap(), json!("[REDACTED]"));
    }

    /// What an answer holds at a redacted place is learned: under a name, under a configured
    /// path (and everything below it), in a redacted header, in a cookie. Numbers, booleans and
    /// what sits elsewhere are not.
    #[test]
    fn what_an_answer_holds_at_a_redacted_place_is_learned() {
        let r = redactor();
        r.learn_response(
            &[
                ("Set-Cookie".into(), "sid=COOKIE-1a2b3c4d5e; Path=/; HttpOnly".into()),
                ("X-Auth-Token".into(), "HEADER-2b3c4d5e6f".into()),
                ("X-Trace".into(), "TRACE-3c4d5e6f7a".into()),
            ],
            br#"{"customer": {"email": "ada.lovelace@corp.example", "name": "Ada Lovelace-Byron", "api_key": "KEY-4d5e6f7a8b", "pin": 12345678},
                "items": [{"access_token": {"value": "NESTED-5e6f7a8b9c", "kind": "bearer-kind-x"}, "note": "NOTE-6f7a8b9c0d"}], "IBAN": "DE00-1234-5678-9012"}"#,
        );
        for learned in [
            "COOKIE-1a2b3c4d5e",
            "HEADER-2b3c4d5e6f",
            "ada.lovelace@corp.example",
            "KEY-4d5e6f7a8b",
            "NESTED-5e6f7a8b9c",
            "bearer-kind-x",
            "DE00-1234-5678-9012",
        ] {
            assert!(r.is_secret(learned), "{learned}");
        }
        for not in ["TRACE-3c4d5e6f7a", "Ada Lovelace-Byron", "NOTE-6f7a8b9c0d", "12345678"] {
            assert!(!r.is_secret(not), "{not}");
        }
    }

    /// A parameter that is only named a little like a credential is withheld from the address
    /// it is in, and its value is not searched for anywhere else: an ordinary word under
    /// `sort_key` must not be blanked throughout a report.
    #[test]
    fn a_value_under_a_name_that_only_resembles_a_credential_is_not_learned() {
        let r = Redactor::new(&Redaction::default(), &[]).unwrap();
        r.learn_query(&[
            ("sort_key".into(), "created_at".into()),
            ("partition_key".into(), "tenant-eu-1".into()),
            ("api_key".into(), "KEY-1a2b3c4d5e".into()),
            ("access_token".into(), "TOKEN-2b3c4d5e6f".into()),
            ("auth".into(), "AUTH-3c4d5e6f7a".into()),
        ]);
        assert_eq!(
            r.url("http://h.test/x?sort_key=created_at&api_key=KEY-1a2b3c4d5e"),
            "http://h.test/x?sort_key=%5BREDACTED%5D&api_key=%5BREDACTED%5D"
        );
        let sealed: Value = r
            .seal(&json!({"path": "$.items[0].created_at", "note": "tenant-eu-1 KEY-1a2b3c4d5e TOKEN-2b3c4d5e6f AUTH-3c4d5e6f7a"}))
            .unwrap();
        assert_eq!(
            sealed,
            json!({"path": "$.items[0].created_at", "note": "tenant-eu-1 [REDACTED] [REDACTED] [REDACTED]"})
        );
    }

    /// F40 note 3: one question about a place, with subtree semantics, for every consumer.
    #[test]
    fn a_place_below_a_redacted_place_is_redacted() {
        let r = Redactor::new(
            &Redaction {
                paths: vec!["$.customer.address".into(), "$.items[*].card".into()],
                fields: vec!["iban".into()],
                ..Redaction::default()
            },
            &[],
        )
        .unwrap();
        let path = |text: &str| JsonPath::parse(text).unwrap().to_concrete().unwrap();
        for withheld in [
            "$.customer.address",
            "$.customer.address.city",
            "$.customer.address.lines[0]",
            "$.items[3].card.number",
            "$.account.iban",
            "$.account.iban.country",
            "$.session.token",
        ] {
            assert!(r.withholds(&path(withheld)), "{withheld}");
        }
        for shown in ["$.customer", "$.customer.name", "$.items[3].sku", "$.address.city"] {
            assert!(!r.withholds(&path(shown)), "{shown}");
        }
    }

    /// F56: an address is shown without what stands before its `@`, whether or not it can be
    /// read as a URL; and credentials are taken out of any URL in a line of text.
    #[test]
    fn an_address_is_shown_without_its_credentials() {
        for (raw, shown) in [
            ("https://api.example.test/v1", "https://api.example.test/v1"),
            ("https://api.example.test/v1/", "https://api.example.test/v1/"),
            ("https://ci:pw@api.example.test/v1", "https://api.example.test/v1"),
            ("https://ci:Up/w#rd-SECRET@staging.example.test", "https://staging.example.test"),
            (
                "https://ci:Up/w#rd-SECRET@staging.example.test:99999/x",
                "https://staging.example.test:99999/x",
            ),
            ("ci:pw@host:8080/x", "host:8080/x"),
            ("not a url", "not a url"),
        ] {
            assert_eq!(display_address(raw), shown, "{raw}");
        }
        for (text, shown) in [
            ("http://ci:pw@127.0.0.1:9 did not answer", "http://127.0.0.1:9 did not answer"),
            (
                "(http://a:b@h.test/x and http://c:d@i.test).",
                "(http://h.test/x and http://i.test).",
            ),
            (
                "`https://ci:Up/w#rd@staging.example.test` is not valid",
                "`https://staging.example.test` is not valid",
            ),
            ("see https://h.test/path?email=a@b.c", "see https://h.test/path?email=a@b.c"),
            ("see https://h.test:8443/p?e=a@b.c", "see https://h.test:8443/p?e=a@b.c"),
            ("mail a@b.c about it", "mail a@b.c about it"),
        ] {
            assert_eq!(without_url_credentials(text), shown, "{text}");
        }
    }

    /// A value known to be withheld at one place is taken out of a line as a whole word,
    /// whatever its length, and never out of the middle of another.
    #[test]
    fn a_value_is_withheld_from_a_line_as_a_whole_word() {
        assert_eq!(
            without_value("`17` → `23` (users[id=17])", "17"),
            "`[REDACTED]` → `23` (users[id=[REDACTED]])"
        );
        assert_eq!(without_value("order 1789 of 17", "17"), "order 1789 of [REDACTED]");
        assert_eq!(without_value("171717 17", "17"), "171717 [REDACTED]");
        assert_eq!(without_value("nothing here", "17"), "nothing here");
        assert_eq!(without_value("17", ""), "17");
    }

    /// F11: the names an importer removes are narrower than the names redaction withholds from
    /// display. Request data that is named a little like a credential stays.
    #[test]
    fn what_an_importer_removes_is_a_credential_by_its_name() {
        for header in [
            "Authorization",
            "Proxy-Authorization",
            "Cookie",
            "X-Api-Key",
            "X-Auth",
            "X-Auth-Token",
            "Token",
            "X-Acme-Token",
            "X-CSRF-Token",
            "X-XSRF-TOKEN",
            "X-Amz-Security-Token",
            "Ocp-Apim-Subscription-Key",
            "X-Session-Id",
            "X-Hub-Signature",
            "X-Client-Secret",
        ] {
            assert!(credential_header(header), "{header}");
        }
        for header in [
            "Idempotency-Key",
            "X-Tenant",
            "X-Request-Id",
            "Content-Type",
            "X-Trace",
            "Accept-Language",
            "X-Partition-Key",
        ] {
            assert!(!credential_header(header), "{header}");
        }
        for query in [
            "api_key",
            "apikey",
            "apiKey",
            "key",
            "token",
            "access_token",
            "auth",
            "sid",
            "sig",
            "signature",
            "password",
            "client_secret",
            "jwt",
            "session_id",
            "X-Amz-Signature",
            "refresh_token",
        ] {
            assert!(credential_query(query), "{query}");
        }
        for query in [
            "limit",
            "page_token",
            "next_token",
            "sort_key",
            "code",
            "q",
            "author",
            "keyword",
            "monkey",
            "token_count",
            "continuation_token",
        ] {
            assert!(!credential_query(query), "{query}");
        }
    }

    /// REMEDIATION.md T18: a credential is recognised by what it is, not only by where it is.
    #[test]
    fn recognises_credentials_by_shape_wherever_they_are() {
        let r = Redactor::new(&Redaction::default(), &[]).unwrap();
        let jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
        let github = "ghp_0123456789abcdefghijABCDEFGHIJ012345";
        let stripe = "sk_test_4eC39HqLyjWDarjtT1zdp7dc";
        let aws = "AKIAIOSFODNN7EXAMPLE";
        let pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----";

        // Under a member name nobody listed, and nested.
        let body = r.body(&json!({"session": jwt, "meta": {"note": format!("issued {github}."), "k": [stripe]}, "pem": pem}));
        let text = body.to_string();
        for secret in [jwt, github, stripe, "MIIEpAIBAAKCAQEA"] {
            assert!(!text.contains(secret), "{secret} survived in {text}");
        }
        assert_eq!(
            body["meta"]["note"],
            json!(format!("issued {REDACTED}.")),
            "the rest of the text stays"
        );

        // In a URL path, where no parameter name marks it.
        let url = r.url(&format!("https://api.example.test/hooks/{github}/deliveries?page=2"));
        assert_eq!(url, format!("https://api.example.test/hooks/{REDACTED}/deliveries?page=2"));
        assert!(!r.url(&format!("https://x.test/keys/{aws}")).contains(aws));

        // Quoted back in a message.
        let quoted = r.text("rejected header Authorization: Bearer abcdefghijklmnop0123456789 (expired)");
        assert_eq!(quoted, format!("rejected header Authorization: Bearer {REDACTED} (expired)"));

        // A difference whose two values are both credentials keeps its location and nothing else.
        let mut d = Difference {
            id: String::new(),
            kind: DifferenceKind::ValueChanged,
            location: Location::Body,
            path: "$.session".into(),
            baseline: Some(json!(jwt)),
            candidate: Some(json!(format!("{jwt}x"))),
            message: format!("`$.session` changed from \"{jwt}\" to \"{jwt}x\"."),
            delta: None,
            nondeterministic: false,
            candidate_varies: false,
            redacted: false,
            unresolved_identity: false,
            unsettled: None,
            proposal: None,
        };
        r.difference(&mut d);
        assert!(d.redacted);
        assert!(!serde_json::to_string(&d).unwrap().contains("eyJhbGci"), "{d:?}");

        // The last pass over a finished document catches what earlier passes never saw.
        let mut doc = json!({"notes": [format!("see {stripe}")], "deep": {"x": jwt}});
        r.scrub(&mut doc);
        assert!(!doc.to_string().contains(stripe) && !doc.to_string().contains("eyJhbGci"));
    }

    /// Recognition must not shred ordinary values: identifiers, hashes, prose, publishable keys.
    #[test]
    fn leaves_ordinary_values_alone() {
        let r = Redactor::new(&Redaction::default(), &[]).unwrap();
        for ordinary in [
            "ord_01HZX3V8Q2K9T7M4N6P5R8S1W0",
            "9f86d081884c7d659a2f9eacf0b3d2c1e4a7b6d5c8f1e2d3a4b5c6d7e8f9a0b1",
            "pk_live_51H8abcdefghijklmnopqrstuv",
            "sk-and-a-long-hyphenated-slug-with-no-numbers-in-it",
            "The basic plan includes everything in the bearer documentation",
            "eyJ is how the encoding of a JSON object begins",
            "550e8400-e29b-41d4-a716-446655440000",
            "AKIAVERYLONGUPPERCASEIDENTIFIER123",
            "Ünïcödé text with ghp_short",
        ] {
            assert_eq!(r.text(ordinary), ordinary);
        }
        // And it can be switched off.
        let off = Redactor::new(
            &Redaction {
                recognise_secrets: false,
                ..Redaction::default()
            },
            &[],
        )
        .unwrap();
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
        assert_eq!(off.text(jwt), jwt);
    }
}
