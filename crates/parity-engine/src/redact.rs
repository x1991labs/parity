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
//! name that marks it as a credential) is kept, and a [`Boundary`] removes it, and every
//! configured secret, from the finished report whatever code built the string it sits in.
//! Nothing is written before that pass, and if it cannot be completed nothing is written.
//!
//! Two rules keep that pass from deciding or damaging anything:
//!
//! * **What is learned is only ever read by the last pass.** What is sent, and how an answer
//!   is judged, never depends on it: which answer arrived first would then decide a result.
//!   Where a value must not be *used* (a redacted member that would fill an address), that is
//!   decided by the place the value sits at, from the configuration and one answer, before
//!   any scenario runs ([`Redactor::observe_listing`]).
//! * **Only what could not be there by accident is searched for.** A learned value is held to
//!   the floor of [`distinctive`], an address of an environment keeps its host, and what names
//!   a place (a JSON path, a member, a rule) is never rewritten by a learned value at all
//!   ([`crate::seal`]).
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
/// A value the run observed is not searched for elsewhere when it is shorter than this.
const LEARNED_FLOOR: usize = 8;
/// So many letters in a row, with nothing between them, are a token or a passphrase and not a
/// word: see [`token_like`].
const UNBROKEN_LETTERS: usize = 16;
/// A learned value longer than this is not searched for elsewhere: nothing that long is quoted
/// by accident, and each one is held in memory for the whole run.
const LEARNED_CEILING: usize = 16 * 1024;
/// A value from a place the configuration redacts that is below the floor is still withheld
/// from what is written about a pair of resources, as a whole word, up to this length.
const DECLARED_CEILING: usize = 64;

/// Members found at redacted places of one answer: each one's name, and the value it holds
/// there as JSON writes it (so that the text `9` is not the number).
type Placed = HashSet<(String, String)>;

#[derive(Debug, Clone)]
pub struct Redactor {
    headers: Vec<String>,
    fields: Vec<String>,
    paths: PathSet,
    /// The configured secrets, in every spelling: what is searched for where a value is recorded.
    known: Arc<Matcher>,
    recognise: bool,
    /// What the run learned to be sensitive. Shared by every copy of this redactor, added to
    /// while the run goes on, and applied once, by [`Redactor::seal`]. Nothing that decides
    /// what is sent or how an answer is judged ever reads it: which answer arrived first
    /// would then decide a result.
    learned: Arc<RwLock<HashSet<String>>>,
    /// The member names the configuration lists under `redaction.fields`, normalised.
    configured: Vec<String>,
    /// Values found at a place the configuration itself redacts (`redaction.paths`,
    /// `redaction.fields`) that are below the floor of [`distinctive`]: short, plain, or a
    /// number. They are searched for, as whole words, in the one place that quotes body
    /// content on purpose: what is written about a pair of resources.
    declared: Arc<RwLock<HashSet<String>>>,
    /// What the run found inside an object beneath a member named as a secret
    /// (`access_token: { value: … }`), where which member is the secret is not known. Searched
    /// for like everything learned, except a value in `bound`.
    nested: Arc<RwLock<HashSet<String>>>,
    /// The identifiers Parity itself took from a place of a list answer that is not redacted
    /// and filled an address with. That is decided by place, before any scenario runs (see
    /// [`Redactor::withholds_member_of`]), and it is evidence of what the value is: when an
    /// answer repeats such an identifier inside an object beneath a secret's name, it is still
    /// the identifier. What a secret-named member holds as its own value is not excused by it.
    bound: Arc<RwLock<HashSet<String>>>,
    /// Member names the answers of this run use that are long enough to be a learned value.
    /// Where one names a place (a JSON path, a member, a rule, a path quoted in a message) it
    /// is a name and stays; anywhere else it is searched for like any other learned value.
    names: Arc<RwLock<HashSet<String>>>,
    /// For each request that lists resources: the members that sit at a redacted place in
    /// either environment's answer, each with the value it holds there. Written once, while
    /// identity is established and before any scenario runs; see
    /// [`Redactor::observe_listing`].
    listed: Arc<RwLock<HashMap<String, Placed>>>,
    /// Where each environment is: `http://host:port`, as its URL says and without what stands
    /// before the host. An address of an environment keeps this much whatever was learned.
    environments: Vec<String>,
}

/// Whether a value the run observed at a redacted place, or under a credential's name, is
/// searched for in everything else the run writes.
///
/// It is when it could not be there by accident, and that is judged by what the value is
/// made of, not by its length alone. It is at least eight bytes long, holds no white space (a
/// sentence such as `This field is required.`, or a person's name, is prose, and prose under
/// a member called `password` is a validation message), is not a date or a time
/// (`2026-02-01T00:00:00Z`), and is one of:
///
/// * made the way a token or a passphrase is ([`token_like`]): letters mixed with digits
///   (`sess_a1B2c3D4e5`, `hunter2-hunter2`, a hash, a UUID), or sixteen letters or more in a
///   row with nothing between them (`AbCdEfGhIjKlMnOpQrStUvWx`, `correcthorsebattery`);
/// * an e-mail address;
/// * at least twelve digits (a card or account number).
///
/// Words are not: `updated_at`, `display_name`, `production`, `changeme`, `Europe/Berlin`,
/// `application/json`, `password_too_short` are the vocabulary of an API and of a report, and
/// blanking every occurrence of one would damage the report (its messages name members) and
/// hide nothing. Nor are `1`, `true`, `12345678`.
///
/// A value below this floor is not left alone. It is withheld where it was observed, by the
/// name or the path of the place. It is withheld wherever the engine itself carries it on, by
/// where it came from: a variable it was extracted into is withheld wherever the variable is
/// used, and a member of a listed item at a redacted place never fills an address. And when the
/// place is one the configuration redacts, it is withheld as a whole word from what is written
/// about a pair of resources. What it is not is searched for in every string of a report.
pub fn distinctive(value: &str) -> bool {
    if token_like(value) {
        return true;
    }
    if !could_be_searched_for(value) {
        return false;
    }
    let digits = value.bytes().filter(u8::is_ascii_digit).count();
    digits >= 12 || is_an_email_address(value)
}

/// Long enough to be searched for, no white space in it, and not a date or a time.
fn could_be_searched_for(value: &str) -> bool {
    (LEARNED_FLOOR..=LEARNED_CEILING).contains(&value.len())
        && !value.chars().any(|c| c.is_whitespace() || c.is_control())
        && !written_as_a_time(value)
}

/// Whether a value is made the way a token or a passphrase is made, and not the way a word of
/// an API's vocabulary is: letters mixed with digits, or at least sixteen letters in a row.
/// A word is shorter, or is written with something between its parts (`password_too_short`,
/// `application/json`, `America/Argentina/Buenos_Aires`); a random token that happens to hold
/// no digit, and a passphrase typed without spaces, are not.
///
/// This is the whole of what makes a credential that a recording carried in one place *the
/// same credential* in another place of the recording: an importer asks this, and not
/// [`distinctive`], because an e-mail address and a long number are data there.
pub(crate) fn token_like(value: &str) -> bool {
    if !could_be_searched_for(value) {
        return false;
    }
    let letters = value.chars().any(char::is_alphabetic);
    let digits = value.bytes().any(|b| b.is_ascii_digit());
    (letters && digits) || longest_run_of_letters(value) >= UNBROKEN_LETTERS
}

fn longest_run_of_letters(value: &str) -> usize {
    let (mut longest, mut current) = (0, 0);
    for c in value.chars() {
        current = if c.is_alphabetic() { current + 1 } else { 0 };
        longest = longest.max(current);
    }
    longest
}

/// `2026-02-01`, `2026-02-01T00:00:00Z`, `23:59:59Z`, and what [`crate::diff::moment`] reads.
fn written_as_a_time(value: &str) -> bool {
    let bytes = value.as_bytes();
    let digits = |range: std::ops::Range<usize>| bytes.get(range).is_some_and(|part| part.iter().all(u8::is_ascii_digit));
    let date = digits(0..4) && bytes.get(4) == Some(&b'-') && digits(5..7) && bytes.get(7) == Some(&b'-') && digits(8..10);
    if date && matches!(bytes.get(10), None | Some(b'T') | Some(b't') | Some(b'Z') | Some(b'+')) {
        return true;
    }
    let clock = digits(0..2) && bytes.get(2) == Some(&b':') && digits(3..5) && matches!(bytes.get(5), None | Some(b':'));
    // `20260201T000000Z`, and the seconds or milliseconds since 1970 of a date in this century.
    let compact = digits(0..8) && matches!(bytes.get(8), Some(b'T') | Some(b't'));
    let epoch = matches!(bytes.len(), 10 | 13)
        && bytes.iter().all(u8::is_ascii_digit)
        && value[..10]
            .parse::<u64>()
            .is_ok_and(|seconds| (946_684_800..=4_102_444_800).contains(&seconds));
    clock || compact || epoch || crate::diff::moment(&Value::String(value.to_string()), None).is_some()
}

/// One `@`, something before it, and a dotted name after it.
fn is_an_email_address(value: &str) -> bool {
    match value.split_once('@') {
        Some((local, domain)) => {
            !local.is_empty()
                && !domain.contains('@')
                && domain.split('.').count() >= 2
                && domain
                    .split('.')
                    .all(|label| !label.is_empty() && label.chars().all(|c| c.is_alphanumeric() || c == '-'))
        }
        None => false,
    }
}

/// What of a value is judged by [`distinctive`]. An address is not a secret, and learning one
/// whole would blank every address under it; the tokens in it are: each segment of its path,
/// each value of its query, its fragment and its password. Anything else is judged whole.
fn parts(value: &str) -> Vec<String> {
    let address = value
        .contains("://")
        .then(|| url::Url::parse(value).ok())
        .flatten()
        .filter(url::Url::has_host);
    let Some(address) = address else {
        return vec![value.to_string()];
    };
    let decode = |text: &str| percent_decode_str(text).decode_utf8_lossy().into_owned();
    let mut out: Vec<String> = address.path_segments().into_iter().flatten().map(decode).collect();
    out.extend(address.query_pairs().map(|(_, value)| value.into_owned()));
    out.extend(address.fragment().map(decode));
    out.extend(address.password().map(decode));
    out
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

    /// Where the entries are in `text`, however they are percent-encoded: the stretch of the
    /// text, and the entry found there as it is filed.
    fn found(&self, text: &str) -> Vec<(usize, usize, Vec<u8>)> {
        if self.is_empty() || text.len() < 4 {
            return Vec::new();
        }
        let bytes = text.as_bytes();
        if !bytes.contains(&b'%') {
            return self
                .ranges(bytes)
                .into_iter()
                .map(|(start, end)| (start, end, bytes[start..end].to_vec()))
                .collect();
        }
        // Search what the text decodes to, and give the stretch of the text that decoded to
        // each match.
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
            .map(|(start, end)| (origin[start], origin[end], decoded[start..end].to_vec()))
            // An escape that decodes into the middle of a character of the text cannot be
            // cut there.
            .filter(|(start, end, _)| text.is_char_boundary(*start) && text.is_char_boundary(*end))
            .collect()
    }

    /// `text` with every entry that `with` has another text for replaced by it. `None` when
    /// nothing was replaced.
    fn rewrite<'t>(&self, text: &str, with: impl Fn(&[u8]) -> Option<&'t str>) -> Option<String> {
        self.rewrite_at(text, |_, _, entry| with(entry))
    }

    /// [`Matcher::rewrite`], where `with` is also told which stretch of the text was found.
    fn rewrite_at<'t>(&self, text: &str, with: impl Fn(usize, usize, &[u8]) -> Option<&'t str>) -> Option<String> {
        let mut out = String::with_capacity(text.len());
        let mut from = 0;
        let mut changed = false;
        for (start, end, entry) in self.found(text) {
            if let Some(replacement) = with(start, end, &entry) {
                out.push_str(&text[from..start]);
                out.push_str(replacement);
                from = end;
                changed = true;
            }
        }
        out.push_str(&text[from..]);
        changed.then_some(out)
    }

    /// `text` with every entry replaced, however it is percent-encoded. `None` when it holds none.
    fn replace(&self, text: &str) -> Option<String> {
        self.rewrite(text, |_| Some(REDACTED))
    }
}

/// Values to take out of text wherever they stand, in every spelling they travel in, each
/// with what is written in its place. For an importer: a credential that a recording carries
/// in one place is the same credential in every other place of the recording. Which values
/// are given is the importer's to decide ([`token_like`]): a word that happens to be
/// somebody's password is not searched for, because it is also a word.
pub(crate) struct Replacements {
    matcher: Matcher,
    with: HashMap<Vec<u8>, String>,
}

impl Replacements {
    /// `pairs`: a value, and what to write where it stood. The first pair to name a value wins.
    pub(crate) fn new(pairs: impl IntoIterator<Item = (String, String)>) -> Self {
        let mut with: HashMap<Vec<u8>, String> = HashMap::new();
        for (value, replacement) in pairs {
            let mut forms = Vec::new();
            spellings(&value, SECRET_FLOOR, &mut forms);
            for form in forms {
                with.entry(form.into_bytes()).or_insert_with(|| replacement.clone());
            }
        }
        let matcher = Matcher::new(with.keys().filter_map(|form| std::str::from_utf8(form).ok()));
        Replacements { matcher, with }
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.matcher.is_empty()
    }

    /// `text` without the values, wherever one stands whole: not as part of a longer run of
    /// letters and digits, which is another value (`123456` in `1234567`, a token that begins
    /// like a shorter one). `None` when it holds none of them.
    pub(crate) fn apply(&self, text: &str) -> Option<String> {
        self.matcher.rewrite_at(text, |start, end, entry| {
            let before = text[..start].chars().next_back();
            let after = text[end..].chars().next();
            let whole = !before.is_some_and(char::is_alphanumeric) && !after.is_some_and(char::is_alphanumeric);
            self.with.get(entry).filter(|_| whole).map(String::as_str)
        })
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
            nested: Arc::default(),
            bound: Arc::default(),
            names: Arc::default(),
            listed: Arc::default(),
            environments: Vec::new(),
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
            // And whatever else the address carries, however it is written.
            secrets.extend(address_secrets(&env.url));
            for (name, value) in &env.headers {
                if probe.is_sensitive_header(name) || credential_header(name) {
                    // The header as configured is the credential. Of a cookie header, each
                    // cookie that is shaped like one: `theme=default` beside the session is not.
                    secrets.push(value.trim().to_string());
                    let cookies = matches!(name.to_ascii_lowercase().as_str(), "cookie" | "set-cookie");
                    secrets.extend(header_values(name, value).into_iter().filter(|part| !cookies || distinctive(part)));
                }
            }
            // A variable the configuration declares under a secret's name is a credential.
            for (name, value) in &env.variables {
                if let (true, Value::String(text)) = (probe.is_sensitive_field(name), value) {
                    secrets.push(text.clone());
                }
            }
            for (name, value) in &env.query {
                if probe.carries_a_secret(name) {
                    secrets.push(value.clone());
                }
            }
        }
        let mut redactor = Redactor::new(&config.redaction, &secrets)?;
        redactor.environments = [&config.environments.baseline, &config.environments.candidate]
            .into_iter()
            .flat_map(|env| origins(&env.url))
            .collect();
        Ok(redactor)
    }

    pub fn has_secrets(&self) -> bool {
        !self.known.is_empty()
    }

    /// Whether a finished document needs the final pass of [`Redactor::scrub`].
    pub fn scrubs(&self) -> bool {
        self.recognise || !self.known.is_empty()
    }

    /// Whether a header's value is withheld from what is written: a header the built-in list
    /// or the configuration names, or one whose own name reads as a credential's
    /// (`X-Session-Token`, `X-Functions-Key`): the rule an importer leaves headers out by.
    pub fn is_sensitive_header(&self, name: &str) -> bool {
        let lower = name.to_ascii_lowercase();
        self.headers.contains(&lower) || credential_header(name)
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
    /// from everything the run writes, wherever it turns up, if it is [`distinctive`]. Of an
    /// address, the parts are judged one by one (`parts`).
    pub fn learn(&self, value: &str) {
        for part in parts(value) {
            if distinctive(&part) {
                self.remember(&part);
            }
        }
    }

    /// Records a credential the user handed to the run: a value read from the process
    /// environment, a literal a workflow or a request file writes in a header that is a
    /// credential by its name. Held to the floor of configured secrets (six bytes) whatever it
    /// is made of, not to that of values an environment merely returned.
    pub fn learn_secret(&self, value: &str) {
        if (SECRET_FLOOR..=LEARNED_CEILING).contains(&value.len()) {
            self.remember(value);
        }
    }

    fn remember(&self, value: &str) {
        note(&self.learned, value);
    }

    /// Whether a value is a credential the configuration itself gave the run. What is
    /// configured is known before anything is sent, so this may decide what is sent; what the
    /// run learns from answers may not, and nothing here reads it.
    pub fn is_configured_secret(&self, value: &str) -> bool {
        self.known.replace(value).as_deref() == Some(REDACTED)
    }

    /// Learns what an answer, or a request, holds at a redacted place of its JSON body.
    ///
    /// Under a path the configuration lists, or a member it names, that is everything at and
    /// below the place: the configuration said so. Under a member named as a secret by the
    /// built-in list it is the member's own value (a string, or the strings of a list), and,
    /// when that value is an object, every string inside it: `access_token: { value: … }`
    /// holds the token, and which member of the object is the secret is not known. For that
    /// reason alone, what was found inside such an object is kept apart: an identifier that
    /// Parity itself read from a place that is not redacted, and that an answer repeats in
    /// there, is not searched for (see [`Redactor::bound`]).
    pub fn learn_body(&self, body: &Value) {
        let mut leaves = Vec::new();
        self.collect_body(body, &mut leaves);
        for leaf in leaves {
            match leaf {
                Leaf::Text(value, declared) => {
                    self.learn(value);
                    if declared && !value.is_empty() && value.len() <= DECLARED_CEILING && !distinctive(value) {
                        note(&self.declared, value);
                    }
                }
                Leaf::Inside(value) => self.learn_inside(value),
                // A number is never searched for in a whole report.
                Leaf::Number(value) => note(&self.declared, &value),
                Leaf::Name(name) => note(&self.names, name),
            }
        }
    }

    /// [`Redactor::learn`], for what was found inside an object beneath a secret's name.
    fn learn_inside(&self, value: &str) {
        for part in parts(value) {
            if distinctive(&part) {
                note(&self.nested, &part);
            }
        }
    }

    /// Notes an identifier that Parity took from a place of a list answer that is not
    /// redacted, to fill an address with: see the field. Called with what was decided before
    /// any scenario ran, so what it adds up to is the same on every run.
    pub fn bound(&self, identifier: &str) {
        note(&self.bound, identifier);
    }

    /// Whether a place is redacted because the configuration says so, by path or by name.
    fn is_declared_leaf(&self, path: &[PathElem]) -> bool {
        self.paths.matches(path)
            || matches!(path.last(), Some(PathElem::Key(k)) if { let n = normalise(k); self.configured.iter().any(|f| n.ends_with(f.as_str())) })
    }

    /// What a JSON body holds at its redacted places, and the member names it uses that are
    /// long enough to be taken for a learned value.
    fn collect_body<'v>(&self, body: &'v Value, out: &mut Vec<Leaf<'v>>) {
        fn name<'v>(key: &'v str, out: &mut Vec<Leaf<'v>>) {
            if key.len() >= SECRET_FLOOR {
                out.push(Leaf::Name(key));
            }
        }
        /// Everything below a place the configuration redacts.
        fn every_leaf<'v>(value: &'v Value, out: &mut Vec<Leaf<'v>>) {
            match value {
                Value::String(text) => out.push(Leaf::Text(text, true)),
                Value::Number(number) => out.push(Leaf::Number(number.to_string())),
                Value::Array(items) => items.iter().for_each(|item| every_leaf(item, out)),
                Value::Object(map) => {
                    for (key, item) in map {
                        name(key, out);
                        every_leaf(item, out);
                    }
                }
                _ => {}
            }
        }
        /// `within`: inside an object beneath a member named as a secret.
        fn walk<'v>(redactor: &Redactor, value: &'v Value, path: &mut Vec<PathElem>, within: bool, out: &mut Vec<Leaf<'v>>) {
            if !path.is_empty() && redactor.is_declared_leaf(path) {
                every_leaf(value, out);
                return;
            }
            // Named as a secret by the built-in list: the member's own value is the secret.
            // What an object in its place holds may be: each string in it is taken note of
            // apart, unless a member in there is itself named as one.
            let named = matches!(path.last(), Some(PathElem::Key(k)) if redactor.is_sensitive_field(k));
            match value {
                Value::String(text) if named => out.push(Leaf::Text(text, false)),
                Value::String(text) if within => out.push(Leaf::Inside(text)),
                Value::Array(items) => {
                    for (index, item) in items.iter().enumerate() {
                        match item {
                            Value::String(text) if named => out.push(Leaf::Text(text, false)),
                            Value::String(text) if within => out.push(Leaf::Inside(text)),
                            _ => {
                                path.push(PathElem::Index(index));
                                walk(redactor, item, path, within || named, out);
                                path.pop();
                            }
                        }
                    }
                }
                Value::Object(map) => {
                    for (key, item) in map {
                        name(key, out);
                        path.push(PathElem::Key(key.clone()));
                        walk(redactor, item, path, within || named, out);
                        path.pop();
                    }
                }
                _ => {}
            }
        }
        walk(self, body, &mut Vec::new(), false, out);
    }

    /// Learns what the headers of a request or an answer carry under a redacted name: the
    /// value, what follows a scheme word, and of a cookie header the cookies' values (never
    /// `Path`, `Domain`, `Max-Age` or another attribute). Each is held to [`distinctive`].
    pub fn learn_headers(&self, headers: &[(String, String)]) {
        for (name, value) in headers {
            if self.is_sensitive_header(name) {
                for secret in header_values(name, value) {
                    self.learn(&secret);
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

    /// Learns what a request holds under a credential's name as a person wrote it, before
    /// anything is sent: a dry run sends nothing and still writes what it would send. What is
    /// a template is not a value, and is learned when it is rendered.
    ///
    /// For a workflow, a request file or a collection only. What a request generated from an
    /// API description holds is made up from the description (an example, a default, one
    /// value of an enumeration): data, and the vocabulary of the API, not a credential.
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
                // The person who wrote the request put this in a header that is a credential
                // by its name: it is one, whatever it is made of. A cookie's own value is held
                // to the floor: `theme=default` travels in the same header.
                let cookies = matches!(name.to_ascii_lowercase().as_str(), "cookie" | "set-cookie");
                for secret in header_values(name, value) {
                    if cookies {
                        self.learn(&secret);
                    } else {
                        self.learn_secret(&secret);
                    }
                }
            }
        }
        match &request.body {
            crate::scenario::Body::Json(body) => {
                let mut leaves = Vec::new();
                self.collect_body(body, &mut leaves);
                for leaf in leaves {
                    match leaf {
                        Leaf::Text(value, _) if literal(value) => self.learn(value),
                        Leaf::Inside(value) if literal(value) => self.learn_inside(value),
                        _ => {}
                    }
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

    // ───────────────────────────── a listed item and the address it would fill ─────────────────────────────

    /// Notes, for a request that lists resources, what sits at a redacted place (a path the
    /// configuration lists, a member named as a secret, and everything below either) in
    /// either environment's answer: each member there, with the value it holds. Called while
    /// identity is established, before any scenario runs: what it records is a fact about
    /// the configuration and that one answer, the same on every run and whatever other
    /// scenarios do.
    pub fn observe_listing(&self, source: &str, answers: [&Value; 2]) {
        fn member(key: &str, item: &Value, out: &mut Placed) {
            if matches!(item, Value::String(_) | Value::Number(_) | Value::Bool(_)) {
                out.insert((key.to_string(), item.to_string()));
            }
        }
        /// Everything below a redacted place is at a redacted place.
        fn below(value: &Value, out: &mut Placed) {
            match value {
                Value::Array(items) => items.iter().for_each(|item| below(item, out)),
                Value::Object(map) => {
                    for (key, item) in map {
                        member(key, item, out);
                        below(item, out);
                    }
                }
                _ => {}
            }
        }
        fn walk(redactor: &Redactor, value: &Value, path: &mut Vec<PathElem>, out: &mut Placed) {
            match value {
                Value::Array(items) => {
                    for (index, item) in items.iter().enumerate() {
                        path.push(PathElem::Index(index));
                        // A list the configuration redacts element by element (`$.data[0]`).
                        if redactor.withholds(path) {
                            below(item, out);
                        } else {
                            walk(redactor, item, path, out);
                        }
                        path.pop();
                    }
                }
                Value::Object(map) => {
                    for (key, item) in map {
                        path.push(PathElem::Key(key.clone()));
                        if redactor.withholds(path) {
                            member(key, item, out);
                            below(item, out);
                        } else {
                            walk(redactor, item, path, out);
                        }
                        path.pop();
                    }
                }
                _ => {}
            }
        }
        let mut members = HashSet::new();
        for answer in answers {
            walk(self, answer, &mut Vec::new(), &mut members);
        }
        if let Ok(mut listed) = self.listed.write() {
            listed.entry(source.to_string()).or_default().extend(members);
        }
    }

    /// Whether what `member` of an item `source` lists would give an address is at a redacted
    /// place: by the member's name, or because the answer holds that very value under that
    /// very member at a place that is redacted ([`Redactor::observe_listing`]). `values` are
    /// what the member holds in the baseline's item and in the candidate's. Such a value is
    /// never what Parity fills an address with, whatever it is: a number, a short code and a
    /// long token are refused alike, because the place is what was redacted.
    ///
    /// A member of the same name somewhere else in the answer (`$.meta.id`, the `id` of a card
    /// inside each item) holds another value, and says nothing about the item's own.
    pub fn withholds_member_of(&self, source: &str, member: &str, values: [&Value; 2]) -> bool {
        self.is_sensitive_field(member)
            || self
                .listed
                .read()
                .map(|listed| {
                    listed
                        .get(source)
                        .is_some_and(|found| values.iter().any(|value| found.contains(&(member.to_string(), value.to_string()))))
                })
                // What cannot be read is not shown to be safe.
                .unwrap_or(true)
    }

    // ───────────────────────────── the boundary ─────────────────────────────

    /// The last thing that happens to a report, and the only thing between it and everything
    /// that is written from it: the file, the terminal, HTML, Markdown, JUnit, the rules file,
    /// an upload. See [`Boundary`].
    ///
    /// It fails closed. If the scrubbed report cannot be read back as a report, the answer is
    /// an error and never the report as it was.
    pub fn seal<T: serde::Serialize + serde::de::DeserializeOwned>(&self, document: &T) -> Result<T, SealError> {
        self.boundary(std::iter::empty::<&str>())?.seal(document)
    }

    /// The boundary as it stands now: every configured secret and everything the run has
    /// learned. `labels` are the names the run gave to pairs of resources
    /// (`users[email=ada@example.com]`): text the engine wrote that quotes body content, and
    /// that other text quotes in turn.
    pub fn boundary<'l>(&self, labels: impl IntoIterator<Item = &'l str>) -> Result<Boundary<'_>, SealError> {
        let unreadable = |_| SealError("the values learned during the run could not be read".to_string());
        let learned = {
            let set = self.learned.read().map_err(unreadable)?;
            let nested = self.nested.read().map_err(unreadable)?;
            let bound = self.bound.read().map_err(unreadable)?;
            let mut forms = Vec::new();
            // What was found inside an object beneath a secret's name is searched for too,
            // unless it is an identifier Parity itself read from a place that is not redacted.
            for value in set.iter().chain(nested.iter().filter(|value| !bound.contains(*value))) {
                spellings(value, SECRET_FLOOR, &mut forms);
            }
            Matcher::new(forms.iter().map(String::as_str))
        };
        let names = self.names.read().map_err(unreadable)?.clone();
        let (words, phrases) = {
            let set = self.declared.read().map_err(unreadable)?;
            // A word is what an identifier is made of: `usr_b_0001` is one word, not three.
            let mut phrases: Vec<String> = set.iter().filter(|v| !v.chars().all(in_a_word)).cloned().collect();
            phrases.sort_by(|a, b| b.len().cmp(&a.len()).then(a.cmp(b)));
            (set.iter().filter(|v| v.chars().all(in_a_word)).cloned().collect(), phrases)
        };
        let mut boundary = Boundary {
            redactor: self,
            learned,
            names,
            words,
            phrases,
            labels: Matcher::default(),
            relabelled: HashMap::new(),
        };
        // A label that quotes a withheld value is written without it wherever it is quoted.
        let mut relabelled = HashMap::new();
        for label in labels {
            if label.len() < 4 || relabelled.contains_key(label) {
                continue;
            }
            let scrubbed = boundary.text(label).unwrap_or_else(|| label.to_string());
            let shown = boundary.quoted(&scrubbed).unwrap_or(scrubbed);
            if shown != label {
                relabelled.insert(label.to_string(), shown);
            }
        }
        boundary.labels = Matcher::new(relabelled.keys().map(String::as_str));
        boundary.relabelled = relabelled;
        Ok(boundary)
    }
}

/// What stands between a finished report and everything written from it.
///
/// Every string of the report is passed through a scrub, whatever code built it, and which
/// scrub depends on what the string is ([`crate::seal`] tells them apart by the type of the
/// report, not by a list of exceptions):
///
/// * **Text** (a body, an address, a header, a message, a reason, a name a scenario was
///   given): the configured secrets in every spelling, everything the run learned, and
///   credentials by shape.
/// * **What is written about a pair of resources** (its label, what it was made on, the pair
///   a request was resolved through): the same, and besides every value found at a place the
///   configuration redacts, as a whole word, whatever its length or type.
/// * **What names a place or a thing** (a JSON path, the name of a member, an operation, the
///   identifier of a scenario, a rule): the configured secrets and credentials by shape only.
///   A value learned while the run went on is never applied to these: a rule whose path was
///   rewritten is a rule that cannot be loaded, and a difference whose path was rewritten is a
///   difference nobody can find. Of a learned value that an answer uses as a member's name,
///   the name therefore stays, there and where text quotes the path; as a value it is
///   removed like any other.
/// * **What decides a meaning** (an outcome, a kind, a reason code) is not a string to this
///   pass at all, and the identifiers the engine computes are named in [`crate::seal::OPAQUE`].
///
/// An address of an environment keeps its scheme, host and port whatever was learned, so that
/// it is still an address; any other link is text. A field added to the report tomorrow is
/// text, and is scrubbed without anyone remembering to.
pub struct Boundary<'r> {
    redactor: &'r Redactor,
    learned: Matcher,
    /// The member names the answers of the run use: see [`Boundary::without_learned`].
    names: HashSet<String>,
    words: HashSet<String>,
    phrases: Vec<String>,
    labels: Matcher,
    relabelled: HashMap<String, String>,
}

impl Boundary<'_> {
    /// `text` with what the run learned removed.
    ///
    /// In an address of an environment, only after the host: a value learned somewhere must
    /// not turn a recorded address into something that is not one. That is the environment's
    /// own address and nothing else: the host of any other link, what stands before a host,
    /// and a sentence that merely begins with an address are text like any other.
    ///
    /// A learned value that an answer of this run uses as the name of a member is left where
    /// it names a place, as one component of a JSON path a message quotes (`$.updated_at`):
    /// there it is the name, as it is in the path of the difference itself. Anywhere else it
    /// is removed.
    fn without_learned(&self, text: &str) -> Option<String> {
        if self.learned.is_empty() {
            return None;
        }
        let from = self.after_host(text).unwrap_or(0);
        let rest = &text[from..];
        let scrubbed = self.learned.rewrite_at(rest, |start, end, entry| {
            let name = std::str::from_utf8(entry).is_ok_and(|entry| self.names.contains(entry)) && names_a_place(rest, start, end);
            (!name).then_some(REDACTED)
        })?;
        Some(format!("{}{scrubbed}", &text[..from]))
    }

    /// Where the host of an environment's own address ends in `text`, the slash that begins
    /// the path included. `None` when the text is not an address of an environment.
    fn after_host(&self, text: &str) -> Option<usize> {
        self.redactor.environments.iter().find_map(|origin| {
            let rest = text.strip_prefix(origin.as_str())?;
            match rest.chars().next() {
                None | Some('?' | '#') => Some(origin.len()),
                Some('/') => Some(origin.len() + 1),
                // A longer host or another port that begins the same way.
                Some(_) => None,
            }
        })
    }

    /// The scrub of text. `None`: nothing to remove.
    pub(crate) fn text(&self, text: &str) -> Option<String> {
        let known = &self.redactor.known;
        let mut out: Option<String> = known.replace(text);
        if let Some(next) = self.without_learned(out.as_deref().unwrap_or(text)) {
            out = Some(next);
        }
        if !self.labels.is_empty() {
            let relabelled = self.labels.rewrite(out.as_deref().unwrap_or(text), |label| {
                std::str::from_utf8(label)
                    .ok()
                    .and_then(|label| self.relabelled.get(label))
                    .map(String::as_str)
            });
            if let Some(next) = relabelled {
                out = Some(next);
            }
        }
        if self.redactor.recognise {
            if let Some(next) = recognised(out.as_deref().unwrap_or(text)) {
                out = Some(next);
            }
        }
        // A replacement must not leave, or make, anything that is still a secret.
        if let Some(done) = &out {
            if known.replace(done).is_some() {
                return Some(REDACTED.to_string());
            }
            if self.without_learned(done).is_some() {
                return Some(match self.after_host(done) {
                    Some(at) => format!("{}{REDACTED}", &done[..at]),
                    None => REDACTED.to_string(),
                });
            }
        }
        out
    }

    /// The scrub of what names a place or a thing: configured secrets and credential shapes.
    pub(crate) fn name(&self, text: &str) -> Option<String> {
        let known = &self.redactor.known;
        let mut out: Option<String> = known.replace(text);
        if self.redactor.recognise {
            if let Some(next) = recognised(out.as_deref().unwrap_or(text)) {
                out = Some(next);
            }
        }
        if out.as_deref().is_some_and(|done| known.replace(done).is_some()) {
            return Some(REDACTED.to_string());
        }
        out
    }

    /// The further scrub of what is written about a pair of resources: every value from a
    /// place the configuration redacts, as a whole word.
    pub(crate) fn quoted(&self, text: &str) -> Option<String> {
        if self.words.is_empty() && self.phrases.is_empty() {
            return None;
        }
        let mut out = String::with_capacity(text.len());
        let mut changed = false;
        let mut rest = text;
        while !rest.is_empty() {
            let word = rest.find(|c: char| !in_a_word(c)).unwrap_or(rest.len());
            if word > 0 {
                if self.words.contains(&rest[..word]) {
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
        for phrase in &self.phrases {
            if out.contains(phrase.as_str()) {
                let next = without_value(&out, phrase);
                changed |= next != out;
                out = next;
            }
        }
        changed.then_some(out)
    }

    /// Whether writing `text` would change it: it holds something this boundary removes. A
    /// rule is offered only when its operation and its path can be written as they are.
    pub fn alters(&self, text: &str) -> bool {
        self.text(text).is_some()
    }

    /// The report with everything removed that must not leave. An error, and never the report
    /// as it was, when what was scrubbed can no longer be read back.
    pub fn seal<T: serde::Serialize + serde::de::DeserializeOwned>(&self, document: &T) -> Result<T, SealError> {
        let (text, name, quoted) = (
            |text: &str| self.text(text),
            |text: &str| self.name(text),
            |text: &str| self.quoted(text),
        );
        let passes = crate::seal::Passes {
            text: &text,
            name: &name,
            quoted: &quoted,
        };
        let value = document
            .serialize(crate::seal::Sealer::new(&passes))
            .map_err(|e| SealError(e.to_string()))?;
        serde_json::from_value(value).map_err(|e| SealError(e.to_string()))
    }
}

/// Where an environment is, as every address recorded for it begins: `scheme://host:port`,
/// in the form a URL is normalised to and in the form it was written in, without what stands
/// before the host.
fn origins(raw: &str) -> Vec<String> {
    let parsed = url::Url::parse(raw)
        .ok()
        .filter(|url| url.has_host() && matches!(url.scheme(), "http" | "https"));
    let Some(parsed) = parsed else {
        return Vec::new();
    };
    let host = parsed.host_str().unwrap_or_default();
    let port = parsed.port().map(|port| format!(":{port}")).unwrap_or_default();
    let mut out = vec![format!("{}://{host}{port}", parsed.scheme())];
    if let Some(scheme) = raw.find("://") {
        let rest = &raw[scheme + 3..];
        let authority = &rest[..rest.find(['/', '?', '#']).unwrap_or(rest.len())];
        let written = format!(
            "{}{}",
            &raw[..scheme + 3],
            authority.rsplit_once('@').map_or(authority, |(_, host)| host)
        );
        // Only when that is the same place: a password may hold a `/` or an `@` of its own.
        let same = url::Url::parse(&written).is_ok_and(|url| url.host_str() == parsed.host_str() && url.port() == parsed.port());
        if same && !out.contains(&written) {
            out.push(written);
        }
    }
    out
}

/// Whether the stretch `start..end` of `text` is one whole component of a JSON path written
/// in it: `updated_at` in `$.updated_at`, in `$.items[*].updated_at`, in `$['updated_at']`.
fn names_a_place(text: &str, start: usize, end: usize) -> bool {
    let in_a_name = |c: char| c.is_alphanumeric() || c == '_' || c == '-';
    if text[end..].chars().next().is_some_and(in_a_name) {
        return false;
    }
    let before = &text[..start];
    if !(before.ends_with('.') || before.ends_with("['") || before.ends_with("[\"")) {
        return false;
    }
    // From the `$` a path begins with to here, nothing but what a path is written with.
    let Some(root) = before.rfind('$') else {
        return false;
    };
    let path = &before[root..];
    (path.starts_with("$.") || path.starts_with("$["))
        && !before[..root].chars().next_back().is_some_and(in_a_name)
        && path[1..]
            .chars()
            .all(|c| in_a_name(c) || matches!(c, '.' | '[' | ']' | '*' | '\'' | '"'))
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

/// What a JSON body holds that the run takes note of.
enum Leaf<'v> {
    /// A string at a redacted place, and whether the configuration is what redacts the place.
    Text(&'v str, bool),
    /// A string inside an object beneath a member named as a secret.
    Inside(&'v str),
    /// A number at a place the configuration redacts, as it is written.
    Number(String),
    /// A member name long enough to be taken for a learned value.
    Name(&'v str),
}

fn note(set: &RwLock<HashSet<String>>, value: &str) {
    let known = set.read().map(|set| set.contains(value)).unwrap_or(false);
    if !known {
        if let Ok(mut set) = set.write() {
            set.insert(value.to_string());
        }
    }
}

/// The values a header named as a credential carries: the whole value and what follows a
/// scheme word (`Bearer abc`, `Token abc`). For a cookie header, the cookies' values and
/// nothing else: a `Set-Cookie` says one cookie and then attributes of it (`Path=/api/v1`,
/// `Domain=localhost`, `Max-Age=2592000`, `SameSite=Strict`), which are not secrets and are
/// parts of every address the run records.
pub(crate) fn header_values(name: &str, value: &str) -> Vec<String> {
    let cookie = |pair: &str| pair.split_once('=').map(|(_, text)| text.trim().trim_matches('"').to_string());
    match name.to_ascii_lowercase().as_str() {
        "cookie" => value.split(';').filter_map(cookie).collect(),
        "set-cookie" => {
            let mut out = Vec::new();
            for (index, piece) in value.split(';').enumerate() {
                if index == 0 {
                    out.extend(cookie(piece));
                } else {
                    // Several cookies written on one line: after a comma, `name=value` begins
                    // the next one. (`Expires=Wed, 21 Oct 2026 …` has no name after its comma.)
                    for next in piece.split(", ").skip(1) {
                        let named = next
                            .split_once('=')
                            .is_some_and(|(name, _)| !name.is_empty() && !name.contains(char::is_whitespace));
                        if named {
                            out.extend(cookie(next));
                        }
                    }
                }
            }
            out
        }
        _ => {
            let mut out = vec![value.trim().to_string()];
            if let Some((scheme, rest)) = value.trim().split_once(' ') {
                if scheme.chars().all(|c| c.is_ascii_alphabetic()) {
                    out.push(rest.trim().to_string());
                }
            }
            out
        }
    }
}

/// [`header_values`], each with what it is called: the header's name, and for a cookie header
/// `cookie` and the cookie's own name. For an importer, which names what it leaves out: two
/// cookies of one header are two things.
pub(crate) fn header_credentials(name: &str, value: &str) -> Vec<(String, String)> {
    let lower = name.to_ascii_lowercase();
    if lower == "cookie" {
        return value
            .split(';')
            .filter_map(|pair| pair.split_once('='))
            .map(|(cookie, text)| (format!("cookie {}", cookie.trim()), text.trim().trim_matches('"').to_string()))
            .collect();
    }
    header_values(name, value).into_iter().map(|part| (lower.clone(), part)).collect()
}

/// An address for a message or a header line, without the credentials it may carry: the user
/// and password before its host, and the value of a query parameter named as a credential.
/// Unlike [`Redactor::url`] it needs no redactor and no valid URL: it is what an error about
/// an address that could not be parsed prints.
pub fn display_address(raw: &str) -> String {
    if let Some(mut parsed) = url::Url::parse(raw).ok().filter(url::Url::has_host) {
        let keyed = parsed.query_pairs().any(|(name, _)| credential_query(&name));
        if parsed.username().is_empty() && parsed.password().is_none() && !keyed {
            return without_named_values(raw, false);
        }
        let _ = parsed.set_username("");
        let _ = parsed.set_password(None);
        if keyed {
            let pairs: Vec<(String, String)> = parsed
                .query_pairs()
                .map(|(name, value)| {
                    let withheld = credential_query(&name);
                    (name.to_string(), if withheld { REDACTED.to_string() } else { value.to_string() })
                })
                .collect();
            parsed.query_pairs_mut().clear().extend_pairs(pairs);
        }
        let shown = without_named_values(parsed.as_str(), false);
        return if raw.ends_with('/') {
            shown
        } else {
            shown.trim_end_matches('/').to_string()
        };
    }
    // Not a URL as written. Whatever stands before the last `@` may be `user:password`, and a
    // password may hold any character, `/` and `#` included: none of it is shown. Nor is a
    // key in what is left, wherever an address carries one.
    let bare = match (raw.find("://"), raw.rfind('@')) {
        (Some(scheme), Some(at)) if at > scheme => format!("{}{}", &raw[..scheme + 3], &raw[at + 1..]),
        (None, Some(at)) => raw[at + 1..].to_string(),
        _ => raw.to_string(),
    };
    without_named_values(&bare, true)
}

/// The values an address carries after its path under names that are credentials': after a
/// `;` in a segment of the path (`;jsessionid=…`), in its fragment (`#access_token=…`), and,
/// when `query` says so, in its query. Read from the text as it is written, so that an
/// address with no scheme, which is not a URL, is read like any other.
fn named_values(address: &str, query: bool) -> Vec<String> {
    let rest = &address[address.find("://").map_or(0, |at| at + 3)..];
    let (rest, fragment) = rest.split_once('#').unwrap_or((rest, ""));
    let (path, asked) = rest.split_once('?').unwrap_or((rest, ""));
    path.split('/')
        .filter_map(|segment| segment.split_once(';'))
        .flat_map(|(_, parameters)| parameters.split(';'))
        .chain(fragment.split('&'))
        .chain(asked.split('&').filter(|_| query))
        .filter_map(|pair| pair.split_once('='))
        .filter(|(name, value)| !value.is_empty() && credential_query(name))
        .map(|(_, value)| value.to_string())
        .collect()
}

/// `address` with each of [`named_values`] withheld.
fn without_named_values(address: &str, query: bool) -> String {
    let mut out = address.to_string();
    for value in named_values(address, query) {
        out = out.replace(&format!("={value}"), &format!("={REDACTED}"));
    }
    out
}

/// Everything an address carries besides the place it names: every value of its query,
/// whatever it is called, what follows a `;` in a segment of its path, and its fragment.
/// For an address a person gives a command only to say where an API is: none of this is
/// needed to say that, and a key travels there under any name (`?code=…`), so a command
/// that only has to name the address registers all of it before it prints anything.
pub fn address_values(raw: &str) -> Vec<String> {
    let decode = |text: &str| percent_decode_str(text).decode_utf8_lossy().into_owned();
    let rest = &raw[raw.find("://").map_or(0, |at| at + 3)..];
    let (rest, fragment) = rest.split_once('#').unwrap_or((rest, ""));
    let (path, asked) = rest.split_once('?').unwrap_or((rest, ""));
    let mut out: Vec<String> = path
        .split('/')
        .filter_map(|segment| segment.split_once(';'))
        .flat_map(|(_, parameters)| parameters.split(';'))
        .chain(fragment.split('&'))
        .chain(asked.split('&'))
        .map(|pair| pair.split_once('=').map_or(pair, |(_, value)| value))
        .flat_map(|value| [value.to_string(), decode(value)])
        .filter(|value| !value.is_empty())
        .collect();
    out.sort();
    out.dedup();
    out
}

/// The credentials an address carries, as they are written and as they are sent: the password
/// before its host (or the user, when a key is given as the user), and the values named as
/// credentials in its query, after a `;` in its path and in its fragment. For an address that cannot be read as a URL, whatever
/// stands between the scheme and the last `@`. What a command is given on its command line is
/// registered with these before it prints anything, so that no message can repeat one,
/// whatever code wrote the message and however the address was malformed.
pub fn address_secrets(raw: &str) -> Vec<String> {
    let decode = |text: &str| percent_decode_str(text).decode_utf8_lossy().into_owned();
    let mut out = Vec::new();
    let parsed = url::Url::parse(raw).ok().filter(url::Url::has_host);
    // Whether anything stands before the host at all. An `@` further on is a value's own.
    let userinfo = parsed
        .as_ref()
        .map_or(true, |parsed| parsed.password().is_some() || !parsed.username().is_empty());
    match parsed {
        Some(parsed) => {
            match parsed.password() {
                Some(password) => out.extend([password.to_string(), decode(password)]),
                // A user with no password is a credential when it is a key (`https://KEY@host`),
                // and a name when it is a word: `deploy` is not searched for in a whole report.
                None if distinctive(&decode(parsed.username())) => out.extend([parsed.username().to_string(), decode(parsed.username())]),
                None => {}
            }
            out.extend(
                parsed
                    .query_pairs()
                    .filter(|(name, _)| credential_query(name))
                    .map(|(_, value)| value.into_owned()),
            );
            out.extend(
                named_values(parsed.as_str(), false)
                    .iter()
                    .flat_map(|value| [value.clone(), decode(value)]),
            );
        }
        None => {
            let start = raw.find("://").map_or(0, |at| at + 3);
            let mut rest = &raw[start..];
            if let Some(at) = raw.rfind('@').filter(|at| *at > start) {
                let userinfo = &raw[start..at];
                match userinfo.split_once(':') {
                    Some((_, password)) => out.extend([password.to_string(), decode(password)]),
                    None if distinctive(&decode(userinfo)) => out.extend([userinfo.to_string(), decode(userinfo)]),
                    None => {}
                }
                rest = &raw[at + 1..];
            }
            // An address with no scheme carries a key in its query like any other.
            out.extend(named_values(rest, true).iter().flat_map(|value| [value.clone(), decode(value)]));
        }
    }
    // As it was typed, too: a password with a space or a `#` in it is not sent as written.
    if let Some(at) = raw.rfind('@').filter(|_| userinfo) {
        let start = raw.find("://").map_or(0, |at| at + 3);
        if let Some((_, password)) = raw.get(start..at).and_then(|userinfo| userinfo.split_once(':')) {
            out.push(password.to_string());
        }
    }
    out.retain(|secret| !secret.is_empty());
    out.sort();
    out.dedup();
    out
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

/// The words a name is made of: split where it is punctuated, where its case changes
/// (`passwordConfirm`) and where letters meet digits (`password2`), in lower case.
fn words(name: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut previous: Option<char> = None;
    for c in name.chars() {
        let boundary = match previous {
            _ if !c.is_alphanumeric() => true,
            Some(p) => (p.is_lowercase() && c.is_uppercase()) || (p.is_alphabetic() != c.is_alphabetic()),
            None => false,
        };
        if boundary && !current.is_empty() {
            out.push(std::mem::take(&mut current));
        }
        if c.is_alphanumeric() {
            current.extend(c.to_lowercase());
        }
        previous = Some(c).filter(|c| c.is_alphanumeric());
    }
    if !current.is_empty() {
        out.push(current);
    }
    out
}

/// Words that make a name a credential's wherever they stand in it: `password_confirmation`,
/// `X-Client-Secret`, `X-JWT-Assertion`.
const CREDENTIAL_WORDS: &[&str] = &[
    "password",
    "passwd",
    "passphrase",
    "passcode",
    "secret",
    "credential",
    "credentials",
    "jwt",
    "otp",
    "csrf",
    "xsrf",
    "authorization",
    "authentication",
    "apikey",
    "bearer",
    "signature",
    "cookie",
];
/// Words that do when they are what the name ends in, the thing itself: `X-Storage-Pass`,
/// `device_pin`, `X-Session`. In front of another word they describe something else
/// (`pass_through`, `session_timeout`, `auth_method`).
const CREDENTIAL_LAST_WORDS: &[&str] = &["pass", "pwd", "pw", "pin", "sig", "sid", "auth", "session"];
/// `token` beside one of these is a position in a list, a count or a property of a token.
const TOKEN_THAT_IS_DATA: &[&str] = &[
    "page",
    "next",
    "prev",
    "previous",
    "continuation",
    "cursor",
    "sync",
    "count",
    "type",
    "pagination",
    "start",
    "resume",
    "watch",
    "max",
    "limit",
    "expiry",
    "expires",
    "ttl",
    "lifetime",
    "endpoint",
    "url",
    "uri",
];
/// `key` beside one of these names a record or a place, not a credential.
const KEY_THAT_IS_DATA: &[&str] = &[
    "idempotency",
    "partition",
    "sort",
    "primary",
    "foreign",
    "cache",
    "routing",
    "dedup",
    "deduplication",
    "public",
    "row",
    "object",
    "shard",
    "group",
    "order",
    "lookup",
    "search",
    "id",
    "ids",
    "name",
    "names",
    "type",
    "count",
    "version",
    "path",
    "prefix",
    "usage",
];

/// Whether a name, read as words, is the name of a credential. For what a recording must not
/// keep: the same rule for a header, a query parameter, a member of a body and a variable.
/// A `token` is one unless the name says it is a place in a list (`page_token`); a `key`
/// beside another word is one unless the name says it is a record's (`sort_key`,
/// `Idempotency-Key`).
pub fn named_as_a_credential(name: &str) -> bool {
    let words = words(name);
    let has = |list: &[&str]| words.iter().any(|word| list.contains(&word.as_str()));
    has(CREDENTIAL_WORDS)
        || words.last().is_some_and(|last| CREDENTIAL_LAST_WORDS.contains(&last.as_str()))
        || (has(&["token"]) && !has(TOKEN_THAT_IS_DATA))
        || (words.len() > 1 && has(&["key"]) && !has(KEY_THAT_IS_DATA))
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
        || named_as_a_credential(name)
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
        || named_as_a_credential(name)
}

/// Whether a member of a request body, or a variable, carries a secret, by its name: the
/// built-in names redaction withholds, and a name that reads as a credential's.
pub fn credential_member(name: &str) -> bool {
    is_default_sensitive_field(name) || named_as_a_credential(name)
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
    recognised_as(input, REDACTED)
}

/// `text` with every credential it holds by shape replaced by `with`: for a file that is
/// meant to be committed, where what is left out is named.
pub fn without_credential_shapes(text: &str, with: &str) -> Option<String> {
    recognised_as(text, with)
}

fn recognised_as(input: &str, with: &str) -> Option<String> {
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
                out.push_str(with);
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
                out.push_str(with);
                changed = true;
                i = start + len;
                continue;
            }
        }
        if is_token_char(bytes[i]) && (i == 0 || !(is_token_char(bytes[i - 1]) || bytes[i - 1] == b'.')) {
            let len = bytes[i..].iter().take_while(|c| is_token_char(**c) || **c == b'.').count();
            if let Some(secret) = credential_len(&input[i..i + len]) {
                out.push_str(with);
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

    /// Whether the last pass removes `value` from a text it stands alone in.
    fn removed(r: &Redactor, value: &str) -> bool {
        r.seal(&json!(format!("a {value} b"))).unwrap() == json!(format!("a {REDACTED} b"))
    }

    /// The floor below which a learned value is not searched for elsewhere, and the one for
    /// configured secrets. What is below it is the vocabulary of an API and of a report:
    /// words, names of members, sentences, dates, short numbers.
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
            // The names of members, and the values an enumeration is made of.
            "updated_at",
            "created_at",
            "display_name",
            "displayName",
            "sort_order",
            "Europe/Berlin",
            "application/json",
            "read:users",
            "SameSite=Strict",
            // Prose, whatever its length: what a validation answer says under `password`.
            "This field is required.",
            "Ada Lovelace-Byron",
            "must be at least 8 characters, with 1 digit",
            "correct horse battery staple 42",
            // Words joined by something, however long the whole is: codes, kinds, zones.
            "password_too_short",
            "authentication_failed",
            "correct-horse-battery-staple",
            "America/Argentina/Buenos_Aires",
            "urn:ietf:params:oauth:grant-type:jwt-bearer",
            "bearer-kind-x",
            "hunterhunter",
            // Dates and times.
            "2026-02-01",
            "2026-02-01T00:00:00Z",
            "2026-02-01T00:00:00.123+02:00",
            "2026-02-01 10:30:00",
            "23:59:59Z",
            "20260201T000000Z",
            "1764374400000",
            "1764374400",
            // Parts of an address.
            "localhost",
            "/api/v1",
            "2592000",
        ] {
            assert!(!distinctive(value), "{value}");
        }
        for value in [
            "hunter2-hunter2",
            "Password1",
            "ada@x.io",
            "ada.lovelace@corp.example",
            "RESETTOKb-7a7a8b8b9c9c0d0d",
            "sess_a1B2c3D4e5",
            "4111111111111111",
            "4111-1111-1111-1111",
            "550e8400-e29b-41d4-a716-446655440000",
            "9f86d081884c7d659a2f9eacf0b3d2c1",
            // A long value with no digit in it: a passphrase typed without spaces, and a
            // random token that happens to hold none (one in sixteen of sixteen characters).
            "correcthorsebattery",
            "CorrectHorseBatteryStaple",
            "AbCdEfGhIjKlMnOpQrStUvWx",
            "HeaderTokenWithNoDigitsAtAll",
            "tok_AbCdEfGhIjKlMnOpQrSt",
        ] {
            assert!(distinctive(value), "{value}");
        }
        // What an importer searches a recording for is narrower: what is made like a token.
        // An e-mail address and a long number are data there.
        for value in [
            "hunter2-hunter2",
            "sess_a1B2c3D4e5",
            "correcthorsebattery",
            "AbCdEfGhIjKlMnOpQrStUvWx",
        ] {
            assert!(token_like(value), "{value}");
        }
        for value in [
            "ada.lovelace@corp.example",
            "4111111111111111",
            "123456",
            "password",
            "default",
            "Europe/Berlin",
            "accepted",
            "PASSWORD",
            "API_KEY",
            "service-account",
            "2026-02-01T00:00:00Z",
        ] {
            assert!(!token_like(value), "{value}");
        }
        let r = Redactor::new(&Redaction::default(), &[]).unwrap();
        for value in ["1", "password", "unchanged", "updated_at", "hunter2-hunter2", "ada@x.io"] {
            r.learn(value);
        }
        // Nothing learned is applied where a value is recorded: only by the last pass.
        assert_eq!(r.text("hunter2-hunter2"), "hunter2-hunter2");
        let sealed: Value = r
            .seal(&json!({"a": "1 password unchanged updated_at", "b": "it was hunter2-hunter2", "c": ["mail ada@x.io", 1, true]}))
            .unwrap();
        assert_eq!(
            sealed,
            json!({"a": "1 password unchanged updated_at", "b": "it was [REDACTED]", "c": ["mail [REDACTED]", 1, true]})
        );
        assert!(removed(&r, "hunter2-hunter2") && !removed(&r, "password") && !removed(&r, "hunter2"));
        // A long value with no digit, learned at a redacted place, is removed elsewhere.
        r.learn("correcthorsebattery");
        r.learn("password_too_short");
        assert_eq!(
            r.seal(&json!("it was correcthorsebattery, not password_too_short")).unwrap(),
            json!("it was [REDACTED], not password_too_short")
        );
        // A credential the user handed over is held to the lower floor, whatever it is made of.
        r.learn_secret("abc123");
        r.learn_secret("abc12");
        r.learn_secret("changeme");
        assert_eq!(
            r.seal(&json!("abc123 abc12 changeme")).unwrap(),
            json!("[REDACTED] abc12 [REDACTED]")
        );
        // What one copy of a redactor learns, every copy knows.
        let copy = r.clone();
        copy.learn("learned-by-the-copy-1");
        assert_eq!(r.seal(&json!("learned-by-the-copy-1")).unwrap(), json!("[REDACTED]"));
    }

    /// What an answer holds at a redacted place is learned: under a name, under a configured
    /// path (and everything below it), in a redacted header, in a cookie, and inside an object
    /// beneath a secret's name. Numbers, booleans, words and what sits elsewhere are not.
    #[test]
    fn what_an_answer_holds_at_a_redacted_place_is_learned() {
        let answer = br#"{"customer": {"email": "ada.lovelace@corp.example", "name": "Ada Lovelace-Byron", "api_key": "KEY-4d5e6f7a8b", "pin": 12345678},
                "items": [{"access_token": {"value": "NESTED-5e6f7a8b9c", "kind": "bearer-kind-x", "created_at": "2026-01-05T10:00:00Z", "session_id": "sess_a1B2c3D4e5",
                           "refresh_token": "INNER-7a8b9c0d1e", "owner": {"name": "Ada Lovelace", "role": "display_name", "key": ["DEEP-9c0d1e2f3a"]}}, "note": "NOTE-6f7a8b9c0d"}],
                "api_tokens": {"token": ["LISTED-8b9c0d1e2f"]}, "IBAN": "DE00-1234-5678-9012"}"#;
        let headers = [
            ("Set-Cookie".to_string(), "sid=COOKIE-1a2b3c4d5e; Path=/; HttpOnly".to_string()),
            ("X-Auth-Token".to_string(), "HEADER-2b3c4d5e6f".to_string()),
            ("X-Trace".to_string(), "TRACE-3c4d5e6f7a".to_string()),
        ];
        let r = redactor();
        r.learn_response(&headers, answer);
        for learned in [
            "COOKIE-1a2b3c4d5e",
            "HEADER-2b3c4d5e6f",
            "ada.lovelace@corp.example",
            "KEY-4d5e6f7a8b",
            "INNER-7a8b9c0d1e",
            "LISTED-8b9c0d1e2f",
            "DE00-1234-5678-9012",
            // Inside an object that a secret's name covers: `access_token: { value: … }` holds
            // the token, and which member of the object is the secret is not known.
            "NESTED-5e6f7a8b9c",
            "DEEP-9c0d1e2f3a",
            "sess_a1B2c3D4e5",
        ] {
            assert!(removed(&r, learned), "{learned}");
        }
        for not in [
            "TRACE-3c4d5e6f7a",
            "Ada Lovelace-Byron",
            "NOTE-6f7a8b9c0d",
            "12345678",
            // In there too, a word, a name and a time are what they are.
            "bearer-kind-x",
            "display_name",
            "Ada Lovelace",
            "2026-01-05T10:00:00Z",
        ] {
            assert!(!removed(&r, not), "{not}");
        }
        // Where they are, all of it is withheld as before.
        let recorded = r.body(&json!({"items": [{"access_token": {"value": "NESTED-5e6f7a8b9c"}}]}));
        assert_eq!(recorded, json!({"items": [{"access_token": REDACTED}]}));

        // An identifier that Parity itself read from a place that is not redacted, and filled
        // an address with, is still the identifier where an answer repeats it inside such an
        // object: the address it was put in stays readable. That excuses nothing a
        // secret-named member holds as its own value.
        let r = redactor();
        for identifier in ["sess_a1B2c3D4e5", "KEY-4d5e6f7a8b", "INNER-7a8b9c0d1e"] {
            r.bound(identifier);
        }
        r.learn_response(&headers, answer);
        assert!(!removed(&r, "sess_a1B2c3D4e5"));
        assert!(removed(&r, "NESTED-5e6f7a8b9c") && removed(&r, "KEY-4d5e6f7a8b") && removed(&r, "INNER-7a8b9c0d1e"));

        // Below a path the configuration lists, everything is what the configuration said,
        // inside an object beneath a secret's name too.
        let r = Redactor::new(
            &Redaction {
                paths: vec!["$.token.owner".into()],
                ..Redaction::default()
            },
            &[],
        )
        .unwrap();
        r.bound("usr_a1b2c3d4");
        r.learn_body(&json!({"token": {"owner": {"id": "usr_a1b2c3d4"}}}));
        assert!(removed(&r, "usr_a1b2c3d4"));
    }

    /// A cookie header says cookies and, when an environment sets one, attributes of it. The
    /// attributes are not secrets: they are the base path, the host name and the lifetime,
    /// which is to say parts of every address the run records. And a cookie that is a word
    /// (`theme=default`) is not searched for either.
    #[test]
    fn the_attributes_of_a_cookie_are_not_secrets() {
        assert_eq!(
            header_values(
                "Set-Cookie",
                "sid=SESSION-1a2b3c4d5e; Path=/api/v1; Domain=localhost; Max-Age=2592000; Expires=Wed, 21 Oct 2026 07:28:00 GMT; HttpOnly; SameSite=Strict"
            ),
            vec!["SESSION-1a2b3c4d5e"]
        );
        // Several cookies on one line.
        assert_eq!(
            header_values(
                "set-cookie",
                "sid=SESSION-1a2b3c4d5e; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT, csrf=\"CSRF-2b3c4d5e6f\"; Path=/api"
            ),
            vec!["SESSION-1a2b3c4d5e", "CSRF-2b3c4d5e6f"]
        );
        assert_eq!(
            header_values("Cookie", "session=SESSION-1a2b3c4d5e; theme=default; tz=Europe/Berlin"),
            vec!["SESSION-1a2b3c4d5e", "default", "Europe/Berlin"]
        );
        let r = Redactor::new(&Redaction::default(), &[]).unwrap();
        r.learn_response(
            &[(
                "Set-Cookie".into(),
                "sid=SESSION-1a2b3c4d5e; Path=/api/v1; Domain=localhost; Max-Age=2592000; HttpOnly; SameSite=Strict".into(),
            )],
            b"",
        );
        r.learn_headers(&[("Cookie".into(), "session=SESSION-9z8y7x6w5v; theme=default".into())]);
        let address = "http://localhost:58085/api/v1/items/2592000?theme=default&mode=Strict";
        assert_eq!(r.seal(&json!(address)).unwrap(), json!(address));
        assert!(removed(&r, "SESSION-1a2b3c4d5e") && removed(&r, "SESSION-9z8y7x6w5v"));

        // The same for a cookie the configuration sends: the header is a credential, and so
        // is the cookie in it that is shaped like one; the word beside it is not.
        let mut config: crate::config::Config = crate::config::Config::parse(
            "version: 1\nenvironments:\n  baseline: { url: \"http://localhost:1/api/v1\", headers: { Cookie: \"session=SESSION-1a2b3c4d5e; theme=default\" } }\n  candidate: { url: \"http://localhost:2/api/v1\" }\n",
            std::path::Path::new("parity.yaml"),
            std::path::PathBuf::from("."),
            &|_| None,
        )
        .unwrap();
        config.execution.preflight = false;
        let r = Redactor::for_config(&config).unwrap();
        assert_eq!(
            r.text("the default theme, as session=SESSION-1a2b3c4d5e; theme=default and SESSION-1a2b3c4d5e"),
            "the default theme, as [REDACTED] and [REDACTED]"
        );
    }

    /// An address of an environment stays an address. Whatever was learned, the scheme, the
    /// host and the port of what is recorded for an environment are left alone, and what is
    /// removed from the path leaves the slash the path begins with. That is the environment's
    /// own address and nothing more: another host, what stands before a host, and a sentence
    /// that begins with an address are text, and a learned value is removed from them.
    #[test]
    fn an_address_of_an_environment_keeps_its_host_whatever_was_learned() {
        let config: crate::config::Config = crate::config::Config::parse(
            "version: 1\nenvironments:\n  baseline: { url: \"http://api-v2.internal.example/base\" }\n  candidate: { url: \"http://ci:pw-1a2b3c@127.0.0.1:58085\" }\n",
            std::path::Path::new("parity.yaml"),
            std::path::PathBuf::from("."),
            &|_| None,
        )
        .unwrap();
        let r = Redactor::for_config(&config).unwrap();
        for value in [
            "api-v2.internal.example",
            "127.0.0.1:58085",
            "/api/v1/items/9",
            "items-2026-archive",
            "KEY-4d5e6f7a8b",
        ] {
            r.remember(value);
        }
        for (written, expected) in [
            (
                "http://api-v2.internal.example/items-2026-archive/1",
                "http://api-v2.internal.example/[REDACTED]/1",
            ),
            ("http://127.0.0.1:58085/api/v1/items/9", "http://127.0.0.1:58085/api/v1/items/9"),
            (
                "http://127.0.0.1:58085/base/api/v1/items/9?k=KEY-4d5e6f7a8b",
                "http://127.0.0.1:58085/base[REDACTED]?k=[REDACTED]",
            ),
            ("http://127.0.0.1:58085", "http://127.0.0.1:58085"),
            (
                "http://127.0.0.1:58085?next=KEY-4d5e6f7a8b",
                "http://127.0.0.1:58085?next=[REDACTED]",
            ),
        ] {
            let sealed: Value = r.seal(&json!(written)).unwrap();
            assert_eq!(sealed, json!(expected), "{written}");
            let parsed = url::Url::parse(sealed.as_str().unwrap()).unwrap();
            assert_eq!(parsed.host_str(), url::Url::parse(written).unwrap().host_str(), "{written}");
        }
        for (written, expected) in [
            // Not an address: text that mentions one.
            ("asked api-v2.internal.example for it", "asked [REDACTED] for it"),
            // Not an environment's: a link an answer holds, to a host that is a key.
            (
                "https://KEY-4d5e6f7a8b.console.example.test",
                "https://[REDACTED].console.example.test",
            ),
            // What stands before a host is no part of where an environment is.
            (
                "https://hook:KEY-4d5e6f7a8b@hooks.example.test/in",
                "https://hook:[REDACTED]@hooks.example.test/in",
            ),
            (
                "http://hook:KEY-4d5e6f7a8b@127.0.0.1:58085/in",
                "http://hook:[REDACTED]@[REDACTED]/in",
            ),
            // A sentence that begins with an address.
            (
                "https://docs.example.test (use KEY-4d5e6f7a8b as the key)",
                "https://docs.example.test (use [REDACTED] as the key)",
            ),
            // Another port of the same host, and a longer host that begins the same way.
            ("http://127.0.0.1:580850/x", "http://[REDACTED]0/x"),
            ("http://api-v2.internal.example.evil.test/x", "http://[REDACTED].evil.test/x"),
        ] {
            assert_eq!(r.seal(&json!(written)).unwrap(), json!(expected), "{written}");
        }
        // With no environment known, nothing is an environment's address.
        let bare = Redactor::new(&Redaction::default(), &[]).unwrap();
        bare.remember("api-v2.internal.example");
        assert_eq!(
            bare.seal(&json!("http://api-v2.internal.example/x")).unwrap(),
            json!("http://[REDACTED]/x")
        );
    }

    /// An address is not a secret; the tokens in it are. A link at a redacted place is learned
    /// part by part, so the environment's own address is never blanked because a redacted
    /// member held a link.
    #[test]
    fn of_an_address_at_a_redacted_place_the_parts_are_learned() {
        let r = Redactor::new(
            &Redaction {
                paths: vec!["$.links".into()],
                ..Redaction::default()
            },
            &[],
        )
        .unwrap();
        r.learn_body(&json!({"links": {
            "self": "http://127.0.0.1:58085/api/v1/items/1",
            "reset": "https://app.example.test/reset/RESETTOKb-7a7a8b8b9c9c0d0d?code=CODE-1a2b3c4d5e&from=mail"
        }}));
        assert!(removed(&r, "RESETTOKb-7a7a8b8b9c9c0d0d") && removed(&r, "CODE-1a2b3c4d5e"));
        let address = "http://127.0.0.1:58085/api/v1/items/1";
        assert_eq!(r.seal(&json!(address)).unwrap(), json!(address));
        assert_eq!(
            r.seal(&json!("see https://app.example.test/reset/x for it")).unwrap(),
            json!("see https://app.example.test/reset/x for it")
        );
    }

    /// A learned value that an answer uses as the name of a member is the name where it names
    /// a place, in a path a message quotes; anywhere else it is a value like any other learned
    /// one, and is removed. Whatever floor it was learned at.
    #[test]
    fn a_value_that_is_the_name_of_a_member_stays_where_it_names_a_place() {
        let r = Redactor::new(&Redaction::default(), &[]).unwrap();
        r.learn_query(&[("key".into(), "address_line_1".into()), ("token".into(), "TOKEN-2b3c4d5e6f".into())]);
        // What a workflow read from the environment, and it is the name of a member.
        r.learn_secret("updated_at");
        // A token one answer issues, and another answer uses as the name of a member.
        r.learn("sess_a1B2c3D4e5f6");
        r.learn_response(
            &[],
            br#"{"address_line_1": "1 Main Street", "updated_at": "2026-01-05T10:00:00Z", "sessions": {"sess_a1B2c3D4e5f6": {"device": "laptop"}}}"#,
        );
        let sealed: Value = r
            .seal(&json!({
                "message": "`$.address_line_1` changed, with TOKEN-2b3c4d5e6f",
                "reason": "The two answers differ at $.updated_at, $.items[*].updated_at and $['updated_at'], in a way",
                "elsewhere": "sorted by updated_at; address_line_1 first; not_updated_at; $.updated_at_utc",
                "session": "`$.sessions.sess_a1B2c3D4e5f6.device` differs",
                "current": "sess_a1B2c3D4e5f6",
                "echo": "your session is sess_a1B2c3D4e5f6",
            }))
            .unwrap();
        assert_eq!(
            sealed,
            json!({
                "message": "`$.address_line_1` changed, with [REDACTED]",
                "reason": "The two answers differ at $.updated_at, $.items[*].updated_at and $['updated_at'], in a way",
                "elsewhere": "sorted by [REDACTED]; [REDACTED] first; not_[REDACTED]; $.[REDACTED]_utc",
                "session": "`$.sessions.sess_a1B2c3D4e5f6.device` differs",
                "current": "[REDACTED]",
                "echo": "your session is [REDACTED]",
            })
        );
        // A name no answer uses is not excused by being written like a path.
        assert_eq!(r.seal(&json!("`$.TOKEN-2b3c4d5e6f`")).unwrap(), json!("`$.[REDACTED]`"));
    }

    /// F12, F40: where a member of a listed item sits decides whether it may fill an address,
    /// whatever its value is: a number and a short code like a long token. The place is the
    /// item's own. A member of the same name elsewhere in the answer holds another value, and
    /// its being redacted says nothing about the item.
    #[test]
    fn a_member_of_a_listed_item_is_judged_by_its_place() {
        let r = Redactor::new(
            &Redaction {
                paths: vec![
                    "$[*].code".into(),
                    "$.data[1].pin".into(),
                    "$.owner".into(),
                    "$.meta.id".into(),
                    "$.data[*].card.id".into(),
                    "$.hidden".into(),
                ],
                fields: vec!["iban".into()],
                ..Redaction::default()
            },
            &[],
        )
        .unwrap();
        r.observe_listing(
            "GET /things",
            [
                &json!([{"id": 1, "code": 48213377, "name": "a", "IBAN": "x", "api_key": "k"}]),
                &json!([{"id": 2, "code": "X7", "name": "b"}]),
            ],
        );
        r.observe_listing(
            "GET /wrapped",
            [
                &json!({"data": [{"id": 101, "pin": 1, "card": {"id": "card_101"}}, {"id": 102, "pin": 2, "card": {"id": "card_102"}}],
                        "owner": {"id": 9, "slug": "s"}, "meta": {"id": "page-1"}, "hidden": [{"id": 777, "name": "h"}]}),
                &json!({"data": []}),
            ],
        );
        for (source, member, values, withheld) in [
            ("GET /things", "code", [json!(48213377), json!("X7")], true),
            ("GET /things", "IBAN", [json!("x"), json!("y")], true),
            ("GET /things", "api_key", [json!("k"), json!("k")], true),
            ("GET /things", "id", [json!(1), json!(2)], false),
            ("GET /things", "name", [json!("a"), json!("b")], false),
            // Redacted at one position of the list on one side: withheld for the item there,
            // and for no other.
            ("GET /wrapped", "pin", [json!(2), json!(2)], true),
            ("GET /wrapped", "pin", [json!(1), json!(1)], false),
            // The items' own `id` is not redacted, although `$.meta.id`, `$.owner.id` and the
            // `id` of the card inside each item are.
            ("GET /wrapped", "id", [json!(101), json!(101)], false),
            ("GET /wrapped", "id", [json!(102), json!(102)], false),
            // Those are, where they are.
            ("GET /wrapped", "id", [json!("page-1"), json!("page-1")], true),
            ("GET /wrapped", "id", [json!(9), json!(9)], true),
            ("GET /wrapped", "id", [json!("card_101"), json!("card_101")], true),
            // Everything below a redacted place is at a redacted place.
            ("GET /wrapped", "id", [json!(777), json!(777)], true),
            ("GET /wrapped", "slug", [json!("s"), json!("s")], true),
            // A value is the value of its type: the text `9` is not the number.
            ("GET /wrapped", "id", [json!("9"), json!("9")], false),
            // One side is enough.
            ("GET /wrapped", "id", [json!(101), json!(9)], true),
            // Another request's listing says nothing about this one.
            ("GET /wrapped", "code", [json!(48213377), json!("X7")], false),
            ("GET /other", "code", [json!(48213377), json!("X7")], false),
            // By its name, wherever it is and whatever it holds.
            ("GET /other", "password", [json!(1), json!(2)], true),
        ] {
            assert_eq!(
                r.withholds_member_of(source, member, [&values[0], &values[1]]),
                withheld,
                "{source} {member} {values:?}"
            );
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
        // F56, the repair: a key in the query of an address is not shown either.
        assert_eq!(
            display_address("http://h.test/api?password=QPASS-1a2b3c&page=2&api_key=QKEY-4d5e6f"),
            "http://h.test/api?password=%5BREDACTED%5D&page=2&api_key=%5BREDACTED%5D"
        );
        assert_eq!(
            display_address("http://h.test/api?page=2&sort_key=name"),
            "http://h.test/api?page=2&sort_key=name"
        );
        // What an address carries, as written and as sent, parsed or not.
        for (raw, secrets) in [
            ("https://ci:p%40ss@h.test/x", vec!["p%40ss", "p@ss"]),
            ("https://ci:pa ssWORD-1a2b@h.test", vec!["pa ssWORD-1a2b", "pa%20ssWORD-1a2b"]),
            ("https://KEYASUSER-1a2b3c@h.test", vec!["KEYASUSER-1a2b3c"]),
            ("https://deploy@staging.example.test", vec![]),
            ("deploy@staging.example.test", vec![]),
            ("ci:NOSCHEME-1a2b3c@h.test", vec!["NOSCHEME-1a2b3c"]),
            ("https://ci:Up/w#rd-1a2b@h.test:99999/x", vec!["Up/w#rd-1a2b"]),
            ("http://h.test/api?password=QPASS-1a2b3c&page=2", vec!["QPASS-1a2b3c"]),
            ("http://h.test/api?email=a@b.c", vec![]),
            ("http://h.test:8080/api?email=a@b.c", vec![]),
            ("http://h.test:8080/api", vec![]),
            ("not a url", vec![]),
            // The second repair: with no scheme, after a `;` in the path, in the fragment.
            ("127.0.0.1:8080/api?token=NOSCHEME-4d5e6f&page=2", vec!["NOSCHEME-4d5e6f"]),
            ("http://h.test/api;jsessionid=PATHPARAM-7a8b9c;v=2/x", vec!["PATHPARAM-7a8b9c"]),
            ("http://h.test/api#access_token=FRAGMENT-1a2b3c&state=xyz", vec!["FRAGMENT-1a2b3c"]),
            ("http://h.test/api;v=2/x#section-2", vec![]),
        ] {
            let mut expected: Vec<String> = secrets.iter().map(|s| s.to_string()).collect();
            expected.sort();
            assert_eq!(address_secrets(raw), expected, "{raw}");
        }
        for (raw, shown) in [
            (
                "127.0.0.1:8080/api?token=NOSCHEME-4d5e6f&page=2",
                "127.0.0.1:8080/api?token=[REDACTED]&page=2",
            ),
            (
                "ci:pw@127.0.0.1:8080/api?token=NOSCHEME-4d5e6f",
                "127.0.0.1:8080/api?token=[REDACTED]",
            ),
            (
                "http://h.test/api;jsessionid=PATHPARAM-7a8b9c;v=2/x",
                "http://h.test/api;jsessionid=[REDACTED];v=2/x",
            ),
            (
                "http://h.test/api#access_token=FRAGMENT-1a2b3c&state=xyz",
                "http://h.test/api#access_token=[REDACTED]&state=xyz",
            ),
            ("http://h.test/api;v=2/x#section-2", "http://h.test/api;v=2/x#section-2"),
        ] {
            assert_eq!(display_address(raw), shown, "{raw}");
        }
        // What a command that only names an address registers before it prints: every value
        // after the path, whatever it is called.
        assert_eq!(
            address_values("http://h.test/api;sid=P1-aaaaaa/x?code=Q1-bbbbbb&page=2&next=a%2Fb#F1-cccccc"),
            vec!["2", "F1-cccccc", "P1-aaaaaa", "Q1-bbbbbb", "a%2Fb", "a/b"]
        );
        assert_eq!(address_values("127.0.0.1:8080/api?code=Q1-bbbbbb"), vec!["Q1-bbbbbb"]);
        assert!(address_values("http://h.test:8080/api/v1").is_empty());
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
            // Read as words: a `key`, a `token`, a `pass` beside any other word.
            "X-Functions-Key",
            "X-Parse-Master-Key",
            "X-Auth-Email-Key",
            "X-JWT-Assertion",
            "X-Session",
            "X-Sid",
            "X-Passphrase",
            "X-Device-Pin",
            "X-Otp",
            "X-Bearer",
            "X-Storage-Pass",
            "Private-Token",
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
            "private_token",
            "secret_token",
            "login_token",
            "app_key",
            "user_key",
            "pass",
            "pw",
            "pin",
            "otp",
            "passcode",
            "passphrase",
            "csrf",
            "credential",
        ] {
            assert!(credential_query(query), "{query}");
        }
        for member in [
            "password",
            "password_confirmation",
            "passwordConfirm",
            "password2",
            "new_password1",
            "client_secret",
            "pin",
            "otp",
            "pass",
            "pwd",
            "session",
            "signature",
            "credentials",
            "auth",
        ] {
            assert!(credential_member(member), "{member}");
        }
        for member in [
            "key",
            "value",
            "code",
            "token_count",
            "pass_through",
            "passThrough",
            "session_timeout",
            "auth_method",
            "pinned",
            "passenger",
            "bypass",
            "key_id",
            "sort_key",
            "author",
            "signed",
        ] {
            assert!(!credential_member(member), "{member}");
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
            "key_id",
            "token_type",
            "partition_key",
        ] {
            assert!(!credential_query(query), "{query}");
        }
        assert_eq!(words("passwordConfirm"), ["password", "confirm"]);
        assert_eq!(words("X-Parse-Master-Key"), ["x", "parse", "master", "key"]);
        assert_eq!(words("password2"), ["password", "2"]);
        assert_eq!(words("new_password1"), ["new", "password", "1"]);
        assert_eq!(words("DD-API-KEY"), ["dd", "api", "key"]);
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
