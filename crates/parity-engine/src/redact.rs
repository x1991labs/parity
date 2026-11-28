//! Redaction of secrets and sensitive fields before anything leaves the process.
//!
//! Comparison always runs on the real values; redaction is applied to what is
//! written into reports and terminal output. Three layers:
//!
//! 1. header names (`authorization`, `cookie`, …),
//! 2. JSON member names (`password`, `api_key`, …) and configured JSONPaths,
//! 3. literal secret values known to the run (from `${ENV}` interpolation and
//!    `auth:` blocks), scrubbed from every string wherever they appear,
//! 4. values that are recognisably credentials by their shape (a JSON Web Token, a
//!    `Bearer` token, a private key, the key formats of well-known providers), wherever
//!    they appear: under any member name, in a URL path, in a message.
//!
//! None of this is proof of absence. A secret with no recognisable shape, under a name that
//! is not listed, in a value the run never knew, passes through; see `docs/security.md`.

use crate::config::{ConfigError, Redaction};
use crate::diff::Difference;
use crate::jsonpath::{JsonPath, PathElem, PathSet};
use indexmap::IndexMap;
use serde_json::Value;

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

const SENSITIVE_QUERY: &[&str] = &["token", "key", "apikey", "secret", "password", "signature", "sig", "accesstoken"];

#[derive(Debug, Clone)]
pub struct Redactor {
    headers: Vec<String>,
    fields: Vec<String>,
    paths: PathSet,
    secrets: Vec<String>,
    recognise: bool,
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
        // Longest first, and ignore trivially short values that would shred unrelated text.
        let mut secrets: Vec<String> = secrets.iter().filter(|s| s.len() >= 6).cloned().collect();
        secrets.sort_by(|a, b| b.len().cmp(&a.len()).then(a.cmp(b)));
        secrets.dedup();
        Ok(Redactor {
            headers,
            fields,
            paths: PathSet::parse(&config.paths).map_err(|e| ConfigError::new(e.to_string()))?,
            secrets,
            recognise: config.recognise_secrets,
        })
    }

    pub fn has_secrets(&self) -> bool {
        !self.secrets.is_empty()
    }

    /// Whether a finished document needs the final pass of [`Redactor::scrub`].
    pub fn scrubs(&self) -> bool {
        self.recognise || !self.secrets.is_empty()
    }

    pub fn is_sensitive_header(&self, name: &str) -> bool {
        let lower = name.to_ascii_lowercase();
        self.headers.contains(&lower)
    }

    pub fn is_sensitive_field(&self, name: &str) -> bool {
        let n = normalise(name);
        self.fields.iter().any(|f| n.ends_with(f.as_str()))
    }

    fn is_sensitive_path(&self, path: &[PathElem]) -> bool {
        if self.paths.matches(path) {
            return true;
        }
        path.iter()
            .any(|elem| matches!(elem, PathElem::Key(k) if self.is_sensitive_field(k)))
    }

    /// Scrubs literal secrets, and values shaped like credentials, from free text.
    pub fn text(&self, input: &str) -> String {
        let mut out = input.to_string();
        for secret in &self.secrets {
            if out.contains(secret.as_str()) {
                out = out.replace(secret.as_str(), REDACTED);
            }
        }
        if self.recognise {
            if let Some(scrubbed) = recognised(&out) {
                out = scrubbed;
            }
        }
        out
    }

    fn touches(&self, text: &str) -> bool {
        self.secrets.iter().any(|secret| text.contains(secret.as_str())) || (self.recognise && recognised(text).is_some())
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
            return self.text(raw);
        };
        let _ = parsed.set_username("");
        let _ = parsed.set_password(None);
        if parsed.query().is_some() {
            let pairs: Vec<(String, String)> = parsed
                .query_pairs()
                .map(|(k, v)| {
                    let n = normalise(&k);
                    let sensitive = SENSITIVE_QUERY.iter().any(|s| n == *s || n.ends_with(s)) || self.is_sensitive_field(&k);
                    (k.to_string(), if sensitive { REDACTED.to_string() } else { v.to_string() })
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
                .map(|concrete| self.is_sensitive_path(&concrete))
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

    /// Last line of defence: scrub literal secrets from every string in a serialised document.
    pub fn scrub(&self, value: &mut Value) {
        if self.secrets.is_empty() && !self.recognise {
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
