//! Importers: turning requests that already work into scenarios.
//!
//! Generating requests from a description is guesswork about which inputs are
//! valid. A request somebody actually sent — recorded by a browser (HAR),
//! copied as cURL, saved in a Postman collection — is known to work, so these
//! are the preferred starting point, with or without an OpenAPI document.
//!
//! Every importer produces the same thing: the YAML Parity itself reads
//! (`requests:` and `workflows:` files). Imported scenarios are therefore
//! ordinary files a person can read, edit, review and commit; nothing is kept
//! in a private format.
//!
//! Credentials are never imported, wherever a recording carries them: a header, a cookie, a
//! key in the query string, the user and password of a URL, a password in the body of a
//! sign-in. Scenario files are meant to be committed. What was left out is named, per request,
//! in the file and to the person importing, with where to supply it instead. And what a
//! recording holds is data: nothing in it is ever rendered as a template.
//!
//! A credential is left out by what it is, not only by where it was first found. The value
//! that was taken out of a header is the same credential in the path of the next request, in
//! a query parameter called `k`, in a note in a body and under `password_confirmation`: every
//! other place of the recording that holds it is written with a reference to the environment
//! in its place. So is a value that is a credential by its shape, wherever it stands.
//!
//! That search is for a credential and not for a word. Only a value made the way a token is
//! is searched for, and only where it stands whole: a cookie `theme=default` and the password
//! `password` are left out where they were found, and `default` and `password` everywhere
//! else in the recording are what they were. What the importer itself wrote is not searched.

use crate::config::ConfigError;
use indexmap::IndexMap;
use serde_json::{json, Map, Value};

/// What a file turned out to be.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    OpenApi3,
    Swagger2,
    Postman,
    Har,
    Curl,
    Requests,
    Workflows,
}

impl Kind {
    pub fn label(&self) -> &'static str {
        match self {
            Kind::OpenApi3 => "OpenAPI 3",
            Kind::Swagger2 => "Swagger 2",
            Kind::Postman => "Postman collection",
            Kind::Har => "HAR recording",
            Kind::Curl => "cURL commands",
            Kind::Requests => "Parity requests",
            Kind::Workflows => "Parity workflows",
        }
    }
}

/// Recognises a file by its content, not its name.
pub fn detect(text: &str) -> Option<Kind> {
    let trimmed = text.trim_start();
    if let Ok(value) = serde_yaml_ng::from_str::<Value>(text) {
        if let Some(object) = value.as_object() {
            if object.get("openapi").and_then(Value::as_str).is_some_and(|v| v.starts_with("3.")) {
                return Some(Kind::OpenApi3);
            }
            if object.contains_key("swagger") {
                return Some(Kind::Swagger2);
            }
            if object.get("log").and_then(|l| l.get("entries")).is_some() {
                return Some(Kind::Har);
            }
            if object
                .get("info")
                .and_then(|i| i.get("_postman_id").or_else(|| i.get("schema")))
                .is_some()
                && object.contains_key("item")
            {
                return Some(Kind::Postman);
            }
            if object.contains_key("requests") {
                return Some(Kind::Requests);
            }
            if object.contains_key("workflows") || (object.contains_key("steps") && object.contains_key("name")) {
                return Some(Kind::Workflows);
            }
        }
    }
    let first = trimmed.lines().find(|l| !l.trim().is_empty() && !l.trim_start().starts_with('#'))?;
    first.trim_start().starts_with("curl ").then_some(Kind::Curl)
}

/// One imported request, before it is written as YAML.
#[derive(Debug, Clone, PartialEq)]
pub struct Imported {
    pub name: String,
    pub method: String,
    pub path: String,
    pub query: Vec<(String, String)>,
    pub headers: Vec<(String, String)>,
    pub body: Option<Value>,
    pub body_text: Option<String>,
    /// The status the recording saw, when there is one.
    pub status: Option<u16>,
    /// The media type of the answer the recording saw, when it names one; for a cURL command,
    /// which holds no answer, `text/html` when its own `Accept` header asks for a web page.
    /// With the status it is written to the scenario as `recorded`: the kind of answer to
    /// expect, never a value to compare.
    pub content_type: Option<String>,
    /// The recorded JSON response, used only to find identifiers that later requests reuse.
    pub response: Option<Value>,
    /// The request was recorded carrying a credential (an `Authorization` header, a cookie, an
    /// API key, `curl -u`). The credential itself is never kept; that it was there is, because
    /// it is the only evidence of which operations need one.
    pub credentialed: bool,
    /// What was left out of this request because it is a credential, in words: `header
    /// x-auth`, `query parameter api_key`, `body member password`.
    pub left_out: Vec<String>,
    /// The credentials themselves, as recorded. Never written: they are what the rest of the
    /// recording is searched for (see `leave_out_everywhere`).
    pub withheld: Vec<Withheld>,
}

/// A credential a recording carried: its value, what it was, and the environment variable
/// that stands for it wherever else the recording holds the same value.
#[derive(Clone, PartialEq)]
pub struct Withheld {
    pub value: String,
    pub what: String,
    pub variable: String,
}

/// The value is never printed, not even for debugging.
impl std::fmt::Debug for Withheld {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Withheld({}, read from ${})", self.what, self.variable)
    }
}

impl Withheld {
    fn new(value: impl Into<String>, what: impl Into<String>, name: &str) -> Self {
        Withheld {
            value: value.into(),
            what: what.into(),
            variable: variable_for(name),
        }
    }
}

/// The result of an import: files to write, and what the person should know.
#[derive(Debug, Clone, Default)]
pub struct Outcome {
    /// A `requests:` document, when there are stand-alone requests.
    pub requests_yaml: Option<String>,
    /// A `workflows:` document, when requests were found to depend on each other.
    pub workflows_yaml: Option<String>,
    pub requests: usize,
    pub workflows: usize,
    pub notes: Vec<String>,
}

/// Headers that carry credentials. Never written to a scenario file. The one definition of a
/// credential header by its name: the importers leave such a header out, the Postman source
/// marks a request that carried one, and the credential check takes one off the request it
/// sends without credentials.
pub(crate) fn is_credential(name: &str) -> bool {
    crate::redact::credential_header(name)
}

/// The environment variable a body value that was left out is read from when the scenario
/// runs: `IMPORTED_` and the member's name. (Not `PARITY_`: `PARITY_TOKEN` is the hosted
/// workspace's own token, and must never be what an API under test is sent.)
fn variable_for(member: &str) -> String {
    let mut name = String::from("IMPORTED_");
    for c in member.chars() {
        if c.is_ascii_alphanumeric() {
            name.push(c.to_ascii_uppercase());
        } else if !name.ends_with('_') {
            name.push('_');
        }
    }
    name.trim_end_matches('_').to_string()
}

fn placeholder(member: &str) -> String {
    format!("{{{{$env.{}}}}}", variable_for(member))
}

/// Replaces, in a JSON body, every value under a member named as a secret with a reference to
/// the environment. The body keeps its shape: a request with a member missing is another request.
fn withhold_members(value: &mut Value, left_out: &mut Vec<String>, withheld: &mut Vec<Withheld>) {
    withhold_members_of(value, None, left_out, withheld)
}

/// `parent`: the member this value is under. `card: { number }` is `card_number` written
/// another way.
fn withhold_members_of(value: &mut Value, parent: Option<&str>, left_out: &mut Vec<String>, withheld: &mut Vec<Withheld>) {
    fn replace_all(value: &mut Value, member: &str, withheld: &mut Vec<Withheld>) {
        match value {
            Value::String(_) | Value::Number(_) => {
                let recorded = match &*value {
                    Value::String(text) => crate::template::unliteral(text),
                    other => other.to_string(),
                };
                withheld.push(Withheld::new(recorded, format!("body member `{member}`"), member));
                *value = Value::String(placeholder(member));
            }
            Value::Array(items) => items.iter_mut().for_each(|item| replace_all(item, member, withheld)),
            Value::Object(map) => map.values_mut().for_each(|item| replace_all(item, member, withheld)),
            _ => {}
        }
    }
    match value {
        Value::Object(map) => {
            for (name, item) in map.iter_mut() {
                let joined = parent.is_some_and(|parent| crate::redact::is_default_sensitive_field(&format!("{parent}_{name}")));
                if (crate::redact::credential_member(name) || joined) && !item.is_null() && !item.is_boolean() {
                    replace_all(item, name, withheld);
                    let what = format!("body member `{name}` (read from ${})", variable_for(name));
                    if !left_out.contains(&what) {
                        left_out.push(what);
                    }
                } else {
                    withhold_members_of(item, Some(name), left_out, withheld);
                }
            }
        }
        Value::Array(items) => items
            .iter_mut()
            .for_each(|item| withhold_members_of(item, parent, left_out, withheld)),
        // Text inside a body that is itself written in another syntax: a GraphQL query, a
        // document quoted in a string.
        Value::String(text) => {
            if let Some(without) = withhold_inline(text, left_out, withheld) {
                *text = without;
            }
        }
        _ => {}
    }
}

/// Takes the value of a credential out of text that names it in a syntax of its own: an XML
/// element (`<password>…</password>`), a name followed by `:` or `=` and a quoted value
/// (`password: "…"` in a GraphQL query, `"password":"…"` in JSON quoted inside a string,
/// `password="…"` as an attribute), a name, `=` and a bare value (`token=…` inside the
/// value of a header), or a name, `:` and a bare value made the way a token is
/// (`client_secret:…`). An element or a quotation that is never closed holds the rest of the
/// text. `None` when the text holds none.
fn withhold_inline(text: &str, left_out: &mut Vec<String>, withheld: &mut Vec<Withheld>) -> Option<String> {
    let name_char = |c: char| c.is_alphanumeric() || c == '_' || c == '-' || c == '.';
    let mut out = String::with_capacity(text.len());
    let mut changed = false;
    let mut rest = text;
    while !rest.is_empty() {
        let Some(start) = rest.find(|c: char| c.is_alphabetic()) else {
            break;
        };
        out.push_str(&rest[..start]);
        let before = out.chars().next_back();
        rest = &rest[start..];
        let end = rest.find(|c: char| !name_char(c)).unwrap_or(rest.len());
        let (name, after) = rest.split_at(end);
        out.push_str(name);
        rest = after;
        if !crate::redact::credential_member(name) {
            continue;
        }
        // Where the value begins and ends, in `after`.
        let value = if before == Some('<') && after.starts_with('>') {
            // `<name>value</name>`; to the end of the text when the element is never closed.
            Some((1, after[1..].find('<').map_or(after.len(), |close| 1 + close)))
        } else {
            // `name: "value"`, `"name":"value"`, `name="value"`, with the quotes escaped or not.
            let mut at = 0;
            let skip = |at: &mut usize, what: &dyn Fn(char) -> bool| {
                while let Some(c) = after[*at..].chars().next().filter(|c| what(*c)) {
                    *at += c.len_utf8();
                }
            };
            skip(&mut at, &|c| c == '\\' || c == '"' || c == '\'');
            skip(&mut at, &char::is_whitespace);
            if !after[at..].starts_with([':', '=']) {
                continue;
            }
            let assigned = after[at..].starts_with('=');
            at += 1;
            let bare = at;
            skip(&mut at, &char::is_whitespace);
            let escaped = after[at..].starts_with('\\');
            at += usize::from(escaped);
            let ends = |c: char| c.is_whitespace() || matches!(c, '&' | ';' | ',' | '"' | '\'' | '<' | '>' | ')' | '\\');
            match after[at..].chars().next().filter(|c| *c == '"' || *c == '\'') {
                Some(quote) => {
                    let from = at + 1;
                    let closing: String = if escaped { format!("\\{quote}") } else { quote.to_string() };
                    // To the end of the text when the quotation is never closed.
                    Some((from, after[from..].find(&closing).map_or(after.len(), |close| from + close)))
                }
                // `name=value`: to the end of the word.
                None if assigned => Some((bare, bare + after[bare..].find(ends).unwrap_or(after.len() - bare))),
                // `name: value` with nothing around the value. A name and a colon are how
                // prose is written too (`password: required`), so the word that follows is
                // taken only when it is made the way a token is, or is a credential by shape.
                None => {
                    let to = at + after[at..].find(ends).unwrap_or(after.len() - at);
                    let word = &after[at..to];
                    (crate::redact::token_like(word) || crate::redact::looks_like_a_credential(word)).then_some((at, to))
                }
            }
        };
        let Some((from, to)) = value.filter(|(from, to)| to > from) else {
            continue;
        };
        let recorded = &after[from..to];
        if recorded.starts_with("{{") || recorded.starts_with('$') {
            // A variable of the request's own language, not a value.
            continue;
        }
        withheld.push(Withheld::new(
            crate::template::unliteral(recorded),
            format!("body member `{name}`"),
            name,
        ));
        let what = format!("body member `{name}` (read from ${})", variable_for(name));
        if !left_out.contains(&what) {
            left_out.push(what);
        }
        out.push_str(&after[..from]);
        out.push_str(&placeholder(name));
        rest = &after[to..];
        changed = true;
    }
    out.push_str(rest);
    changed.then_some(out)
}

/// The same for a body that is text: `name=value&…`, or a document in a syntax of its own.
fn withhold_form(text: &str, left_out: &mut Vec<String>, withheld: &mut Vec<Withheld>) -> String {
    if !text.contains('=') || text.contains(['\n', '{', '<']) {
        return withhold_inline(text, left_out, withheld).unwrap_or_else(|| text.to_string());
    }
    text.split('&')
        .map(|pair| {
            let (raw_name, _) = pair.split_once('=').unwrap_or((pair, ""));
            let (name, value) = url::form_urlencoded::parse(pair.as_bytes())
                .next()
                .map(|(name, value)| (name.into_owned(), value.into_owned()))
                .unwrap_or_default();
            if pair.contains('=') && (crate::redact::credential_member(&name) || crate::redact::credential_query(&name)) {
                withheld.push(Withheld::new(
                    crate::template::unliteral(&value),
                    format!("body member `{name}`"),
                    &name,
                ));
                let what = format!("body member `{name}` (read from ${})", variable_for(&name));
                if !left_out.contains(&what) {
                    left_out.push(what);
                }
                format!("{raw_name}={}", placeholder(&name))
            } else {
                pair.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("&")
}

/// Takes the credentials out of one recorded request, wherever they sit, and writes down what
/// was taken. What remains is made literal: a recorded value is data, and is never rendered
/// as a template, whatever it contains.
fn withhold_credentials(request: &mut Imported, dropped: &mut Vec<String>) {
    let mut left_out = std::mem::take(&mut request.left_out);
    let mut drop = |what: String, short: String, left_out: &mut Vec<String>| {
        if !left_out.contains(&what) {
            left_out.push(what);
        }
        if !dropped.contains(&short) {
            dropped.push(short);
        }
    };
    let shaped = crate::redact::looks_like_a_credential;
    let mut withheld = std::mem::take(&mut request.withheld);
    let headers = std::mem::take(&mut request.headers);
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        if is_credential(&name) || shaped(&value) {
            // The header as it was, what follows its scheme word, and each cookie under the
            // cookie's own name: two cookies are two things.
            if lower == "cookie" {
                withheld.push(Withheld::new(value.trim(), format!("header `{lower}`"), &lower));
            }
            for (called, part) in crate::redact::header_credentials(&name, &value) {
                let what = match called.strip_prefix("cookie ") {
                    Some(cookie) => format!("cookie `{cookie}`"),
                    None => format!("header `{lower}`"),
                };
                withheld.push(Withheld::new(part, what, &called));
            }
            drop(format!("header `{lower}`"), lower, &mut left_out);
        } else if !is_transport_noise(&name) {
            // A credential named inside the value of a header nobody lists (`token=…`).
            let literal = crate::template::literal(&value);
            let before = left_out.len();
            let kept = withhold_inline(&literal, &mut left_out, &mut withheld).unwrap_or(literal);
            let lower = name.to_ascii_lowercase();
            for said in left_out.iter_mut().skip(before) {
                *said = said.replacen("body member", &format!("in header `{lower}`:"), 1);
            }
            if left_out.len() > before {
                let said = left_out.pop().unwrap_or_default();
                drop(said, lower, &mut left_out);
            }
            request.headers.push((name, kept));
        }
    }
    let query = std::mem::take(&mut request.query);
    for (name, value) in query {
        if crate::redact::credential_query(&name) || shaped(&value) {
            withheld.push(Withheld::new(value, format!("query parameter `{name}`"), &name));
            drop(format!("query parameter `{name}`"), format!("query {name}"), &mut left_out);
        } else {
            request.query.push((name, crate::template::literal(&value)));
        }
    }
    request.path = crate::template::literal(&request.path);
    if let Some(body) = request.body.as_mut() {
        *body = crate::template::literal_json(body);
        let before = left_out.len();
        withhold_members(body, &mut left_out, &mut withheld);
        for what in &left_out[before..] {
            let short = format!("body {}", what.split('`').nth(1).unwrap_or_default());
            if !dropped.contains(&short) {
                dropped.push(short);
            }
        }
    }
    if let Some(text) = request.body_text.as_mut() {
        let before = left_out.len();
        *text = withhold_form(&crate::template::literal(text), &mut left_out, &mut withheld);
        for what in &left_out[before..] {
            let short = format!("body {}", what.split('`').nth(1).unwrap_or_default());
            if !dropped.contains(&short) {
                dropped.push(short);
            }
        }
    }
    request.credentialed |= !left_out.is_empty();
    request.left_out = left_out;
    request.withheld = withheld;
}

/// What stands for a value that is a credential by its shape, wherever it was found.
const SHAPED: &str = "credential";

/// `text` with `scrub` applied to what is not a reference: a `{{…}}` the importer wrote
/// (`{{$env.IMPORTED_PASSWORD}}`, the `{{$open}}` of a recorded `{{`) is not a recorded value,
/// and is never searched for one. `None` when nothing changed.
fn outside_references(text: &str, scrub: &dyn Fn(&str) -> Option<String>) -> Option<String> {
    if !text.contains("{{") {
        return scrub(text);
    }
    let mut out = String::with_capacity(text.len());
    let mut changed = false;
    let mut rest = text;
    while !rest.is_empty() {
        let (piece, reference, after) = match rest.find("{{") {
            Some(start) => match rest[start..].find("}}") {
                Some(end) => (&rest[..start], &rest[start..start + end + 2], &rest[start + end + 2..]),
                None => (rest, "", ""),
            },
            None => (rest, "", ""),
        };
        match scrub(piece) {
            Some(next) => {
                out.push_str(&next);
                changed = true;
            }
            None => out.push_str(piece),
        }
        out.push_str(reference);
        rest = after;
    }
    changed.then_some(out)
}

/// One variable for each credential that the rest of a recording is searched for. A
/// credential is named after where it was found (`IMPORTED_X_API_KEY`, `IMPORTED_COOKIE_SID`),
/// and the first one found under a name keeps it. Another value under the same name is
/// another credential and is given a number (`IMPORTED_X_API_KEY_2`): one variable does not
/// stand for two different values. A value that is part of another under the same name
/// (`ci:secret` and `secret`, `Bearer abc` and `abc`) is the same credential in another form.
///
/// Not where a place of the recording already reads the name: a member of a body is written
/// `{{$env.IMPORTED_PASSWORD}}` where it stood, by its name, and what else holds that
/// password reads the same variable as the place it came from.
fn name_credentials(requests: &mut [Imported]) {
    struct Named {
        value: String,
        base: String,
        variable: String,
    }
    let written = serde_json::to_string(&requests.iter().map(request_yaml).collect::<Vec<_>>()).unwrap_or_default();
    let bases: Vec<String> = requests
        .iter()
        .flat_map(|request| &request.withheld)
        .map(|w| w.variable.clone())
        .collect();
    let mut named: Vec<Named> = Vec::new();
    for w in requests.iter_mut().flat_map(|request| &mut request.withheld) {
        // Only what is searched for needs a name of its own.
        if !crate::redact::token_like(&w.value) || written.contains(&format!("{{{{$env.{}}}}}", w.variable)) {
            continue;
        }
        let same = named
            .iter()
            .find(|known| known.base == w.variable && (known.value.contains(&w.value) || w.value.contains(&known.value)));
        let variable = match same {
            Some(known) => known.variable.clone(),
            None => {
                let mut variable = w.variable.clone();
                let mut count = 1;
                while named.iter().any(|known| known.variable == variable) || (count > 1 && bases.contains(&variable)) {
                    count += 1;
                    variable = format!("{}_{count}", w.variable);
                }
                variable
            }
        };
        named.push(Named {
            value: w.value.clone(),
            base: w.variable.clone(),
            variable: variable.clone(),
        });
        w.variable = variable;
    }
}

/// The second pass over a recording, once every request has given up its credentials: each
/// of those values is the same credential wherever else the recording holds it, and a value
/// shaped like a credential is one wherever it stands. In a path, a query, a header nobody
/// lists, a body and a name, it is written as a reference to the environment, and the request
/// says so. Returns what the person importing is told.
///
/// What is searched for is a value made the way a token is ([`crate::redact::token_like`]),
/// where it stands whole. A cookie `theme=default`, a password that is the word `password`
/// and a pin of six digits are left out where they were found, by their name, and are not
/// searched for: `default`, `password` and `123456` elsewhere in a recording are a theme, a
/// member's name and part of an order number, and a request that holds one of those holds no
/// credential.
fn leave_out_everywhere(requests: &mut [Imported]) -> Option<String> {
    use crate::redact::{token_like, without_credential_shapes, Replacements};
    use crate::template::literal;
    name_credentials(requests);
    let known: Vec<&Withheld> = requests
        .iter()
        .flat_map(|request| &request.withheld)
        .filter(|w| token_like(&w.value) && !w.value.starts_with("{{"))
        .collect();
    let what: IndexMap<String, String> = known
        .iter()
        .map(|w| (w.variable.clone(), w.what.clone()))
        .chain(std::iter::once((
            variable_for(SHAPED),
            "a value shaped like a credential".to_string(),
        )))
        .collect();
    let reference = |w: &Withheld| format!("{{{{$env.{}}}}}", w.variable);
    let values = Replacements::new(known.iter().map(|w| (w.value.clone(), reference(w))));
    // A credential that itself holds `{{` is written with it made literal, across what
    // would otherwise be read as a reference.
    let braced = Replacements::new(
        known
            .iter()
            .filter(|w| w.value.contains("{{"))
            .map(|w| (literal(&w.value), reference(w))),
    );
    let shaped = placeholder(SHAPED);
    let recorded = |text: &str| -> Option<String> {
        let mut out = (!values.is_empty()).then(|| values.apply(text)).flatten();
        if let Some(next) = without_credential_shapes(out.as_deref().unwrap_or(text), &shaped) {
            out = Some(next);
        }
        out
    };
    let scrub = |text: &str| -> Option<String> {
        let mut out = (!braced.is_empty()).then(|| braced.apply(text)).flatten();
        if let Some(next) = outside_references(out.as_deref().unwrap_or(text), &recorded) {
            out = Some(next);
        }
        // An address quoted inside a value, with a user and a password of its own.
        let current = out.as_deref().unwrap_or(text);
        let bare = crate::redact::without_url_credentials(current);
        if bare != current {
            out = Some(bare);
        }
        out
    };
    fn body(value: &mut Value, scrub: &dyn Fn(&str) -> Option<String>, changed: &mut bool) {
        match value {
            Value::String(text) => {
                if let Some(next) = scrub(text) {
                    *text = next;
                    *changed = true;
                }
            }
            Value::Array(items) => items.iter_mut().for_each(|item| body(item, scrub, changed)),
            Value::Object(map) => map.values_mut().for_each(|item| body(item, scrub, changed)),
            _ => {}
        }
    }
    let mut places: Vec<&str> = Vec::new();
    for request in requests.iter_mut() {
        let before = serde_json::to_string(&request_yaml(request)).unwrap_or_default();
        let mut found: Vec<&str> = Vec::new();
        if let Some(path) = scrub(&request.path) {
            request.path = path;
            found.push("path");
        }
        for (_, value) in &mut request.query {
            if let Some(next) = scrub(value) {
                *value = next;
                found.push("query");
            }
        }
        for (_, value) in &mut request.headers {
            if let Some(next) = scrub(value) {
                *value = next;
                found.push("headers");
            }
        }
        let mut changed = false;
        if let Some(value) = request.body.as_mut() {
            body(value, &scrub, &mut changed);
        }
        if let Some(next) = request.body_text.as_deref().and_then(scrub) {
            request.body_text = Some(next);
            changed = true;
        }
        if changed {
            found.push("body");
        }
        // The recorded answer is only read for the identifiers later requests reuse. It is
        // not written, and it does not keep what it issued either.
        if let Some(answer) = request.response.as_mut() {
            body(answer, &scrub, &mut false);
        }
        // A name is not rendered: it says which variable, and not the value.
        if let Some(name) = scrub(&request.name) {
            request.name = name.replace("{{$env.", "{").replace("}}", "}");
        }
        if found.is_empty() {
            continue;
        }
        found.dedup();
        let after = serde_json::to_string(&request_yaml(request)).unwrap_or_default();
        for (variable, what) in &what {
            let reference = format!("{{{{$env.{variable}}}}}");
            if after.matches(&reference).count() > before.matches(&reference).count() {
                let said = format!("{what} repeated in the {} (read from ${variable})", found.join(", "));
                if !request.left_out.contains(&said) {
                    request.left_out.push(said);
                }
            }
        }
        for place in found {
            if !places.contains(&place) {
                places.push(place);
            }
        }
    }
    (!places.is_empty()).then(|| {
        format!(
            "a credential that was left out is also written elsewhere in the recording (in a {}), or a value there is shaped like one; each such place now reads the environment (`{{{{$env.IMPORTED_…}}}}`), and those requests are not sent until the variable is set",
            places.join(", a ")
        )
    })
}

/// What the person importing is told about the credentials that were left out, and where
/// each kind is supplied instead.
fn credentials_note(dropped: &[String]) -> String {
    let mut note = format!(
        "credentials were not imported ({}); set `auth` for each environment instead",
        dropped.join(", ")
    );
    if dropped.iter().any(|d| d.starts_with("query ")) {
        note.push_str(". A key that travels in the address goes under `environments.<name>.query`, as `${VARIABLE}`");
    }
    if dropped.iter().any(|d| d.starts_with("body ")) {
        note.push_str(
            ". A value in a body is read from the environment where the file says `{{$env.IMPORTED_…}}`; until that variable is set the request is not sent",
        );
    }
    note
}

/// Whether a request carried a credential somewhere other than a header: in the userinfo of
/// its address (`https://user:secret@host`), or in a query parameter named like a secret.
/// Asked of the address as it was recorded, before anything is left out of it. The names are
/// the ones [`withhold_credentials`] leaves out ([`crate::redact::credential_query`]), so that
/// the mark and the removal agree: `api_key` and `access_token` are a credential's, a
/// `page_token` is a place in a list and marks nothing.
fn carried_in_the_address(raw_url: &str, query: &[(String, String)]) -> bool {
    url::Url::parse(raw_url).is_ok_and(|parsed| !parsed.username().is_empty() || parsed.password().is_some())
        || query.iter().any(|(name, _)| crate::redact::credential_query(name))
}

/// Headers a client adds on its own; they say nothing about the request's meaning.
fn is_transport_noise(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n.starts_with(':')
        || n.starts_with("sec-")
        || n.starts_with("if-")
        || matches!(
            n.as_str(),
            "host"
                | "user-agent"
                | "accept"
                | "accept-encoding"
                | "accept-language"
                | "content-length"
                | "content-type"
                | "connection"
                | "origin"
                | "referer"
                | "cache-control"
                | "pragma"
                | "dnt"
                | "te"
                | "priority"
                | "upgrade-insecure-requests"
                | "x-requested-with"
        )
}

/// Host (with port), path and query pairs of a URL, and whether it carried a user or a password.
type UrlParts = (String, String, Vec<(String, String)>, bool);

fn split_url(raw: &str) -> Option<UrlParts> {
    let parsed = url::Url::parse(raw).ok()?;
    let host = match parsed.port() {
        Some(port) => format!("{}:{port}", parsed.host_str()?),
        None => parsed.host_str()?.to_string(),
    };
    let query = parsed.query_pairs().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    let userinfo = !parsed.username().is_empty() || parsed.password().is_some();
    Some((host, parsed.path().to_string(), query, userinfo))
}

const URL_CREDENTIALS: &str = "the user and password in the URL";

/// The user and the password a URL carries before its host, as they were typed.
fn url_userinfo(raw: &str) -> Vec<Withheld> {
    let Ok(parsed) = url::Url::parse(raw) else {
        return Vec::new();
    };
    let decode = |text: &str| percent_encoding::percent_decode_str(text).decode_utf8_lossy().into_owned();
    let mut out = Vec::new();
    if let Some(password) = parsed.password() {
        out.push(Withheld::new(decode(password), "the password in the URL", "url_password"));
    } else if !parsed.username().is_empty() {
        // A key given as the user, with no password.
        out.push(Withheld::new(decode(parsed.username()), "the user in the URL", "url_user"));
    }
    out
}

fn body_from(text: &str, content_type: &str) -> (Option<Value>, Option<String>) {
    if text.is_empty() {
        return (None, None);
    }
    let looks_json = content_type.contains("json") || matches!(text.trim_start().as_bytes().first(), Some(b'{') | Some(b'['));
    match looks_json.then(|| serde_json::from_str::<Value>(text).ok()).flatten() {
        Some(json) => (Some(json), None),
        None => (None, Some(text.to_string())),
    }
}

// ───────────────────────────── HAR ─────────────────────────────

/// The secrets a recorded answer holds under members named as credentials: the member's own
/// value, when it is made the way a token is ([`crate::redact::token_like`]).
fn issued(answer: &Value, out: &mut Vec<Withheld>) {
    match answer {
        Value::Object(map) => {
            for (name, value) in map {
                match value {
                    Value::String(text) if crate::redact::credential_member(name) && crate::redact::token_like(text) => {
                        out.push(Withheld::new(text.clone(), format!("`{name}` that a recorded answer issued"), name));
                    }
                    other => issued(other, out),
                }
            }
        }
        Value::Array(items) => items.iter().for_each(|item| issued(item, out)),
        _ => {}
    }
}

const STATIC_EXTENSIONS: [&str; 16] = [
    ".js", ".mjs", ".css", ".map", ".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".webp", ".woff", ".woff2", ".ttf", ".html", ".htm",
];

/// Requests recorded by a browser or a proxy. `host` narrows the recording to one
/// API (normally the baseline's host); without it the most frequent host is taken.
pub fn from_har(text: &str, host: Option<&str>) -> Result<(Vec<Imported>, Vec<String>), ConfigError> {
    let root: Value = serde_json::from_str(text).map_err(|e| ConfigError::new(format!("not a HAR file: {e}")))?;
    let entries = root
        .get("log")
        .and_then(|l| l.get("entries"))
        .and_then(Value::as_array)
        .ok_or_else(|| ConfigError::new("not a HAR file: `log.entries` is missing"))?;
    let mut notes = Vec::new();
    let mut dropped = Vec::new();

    struct Entry {
        host: String,
        imported: Imported,
    }
    let mut parsed: Vec<Entry> = Vec::new();
    for entry in entries {
        let Some(request) = entry.get("request") else { continue };
        let (Some(method), Some(url)) = (
            request.get("method").and_then(Value::as_str),
            request.get("url").and_then(Value::as_str),
        ) else {
            continue;
        };
        if !matches!(method, "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD") {
            continue;
        }
        let Some((entry_host, path, query, userinfo)) = split_url(url) else {
            continue;
        };
        let response = entry.get("response");
        let mime = response
            .and_then(|r| r.get("content"))
            .and_then(|c| c.get("mimeType"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_ascii_lowercase();
        let lower_path = path.to_ascii_lowercase();
        let post = request.get("postData");
        let post_mime = post
            .and_then(|p| p.get("mimeType"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_ascii_lowercase();
        // An API call: it answered with JSON, or it sent JSON, or it changes something. Pages, scripts
        // and images are the application around the API, not the API.
        let api = mime.contains("json") || post_mime.contains("json") || (method != "GET" && !mime.contains("html"));
        if !api || STATIC_EXTENSIONS.iter().any(|ext| lower_path.ends_with(ext)) {
            continue;
        }
        let headers: Vec<(String, String)> = request
            .get("headers")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|h| Some((h.get("name")?.as_str()?.to_string(), h.get("value")?.as_str()?.to_string())))
            .collect();
        let (body, body_text) = body_from(
            post.and_then(|p| p.get("text")).and_then(Value::as_str).unwrap_or_default(),
            &post_mime,
        );
        let status = response
            .and_then(|r| r.get("status"))
            .and_then(Value::as_u64)
            .map(|s| s as u16)
            .filter(|s| *s > 0);
        let recorded = response
            .and_then(|r| r.get("content"))
            .and_then(|c| c.get("text"))
            .and_then(Value::as_str)
            .and_then(|t| serde_json::from_str::<Value>(t).ok());
        let mut imported = Imported {
            name: format!("{method} {path}"),
            method: method.to_string(),
            path,
            // Marked for what its address carried; `withhold_credentials` adds whatever else
            // is left out of it (a header, a cookie, a member of its body).
            credentialed: userinfo || carried_in_the_address(url, &query),
            query,
            headers,
            body,
            body_text,
            status,
            content_type: Some(mime.split(';').next().unwrap_or_default().trim().to_string()).filter(|kind| !kind.is_empty()),
            withheld: {
                let mut withheld = if userinfo { url_userinfo(url) } else { Vec::new() };
                // Cookies as the recording lists them, beside the `Cookie` header.
                for cookie in request.get("cookies").and_then(Value::as_array).into_iter().flatten() {
                    if let Some(value) = cookie.get("value").and_then(Value::as_str) {
                        let name = cookie.get("name").and_then(Value::as_str).unwrap_or_default();
                        withheld.push(Withheld::new(value, format!("cookie `{name}`"), &format!("cookie {name}")));
                    }
                }
                // A secret the answer issued (`{"token": …}`) is a credential in the requests
                // that follow it.
                if let Some(answer) = &recorded {
                    issued(answer, &mut withheld);
                }
                withheld
            },
            response: recorded,
            left_out: if userinfo { vec![URL_CREDENTIALS.to_string()] } else { Vec::new() },
        };
        if userinfo && !dropped.contains(&"url user and password".to_string()) {
            dropped.push("url user and password".to_string());
        }
        withhold_credentials(&mut imported, &mut dropped);
        parsed.push(Entry {
            host: entry_host,
            imported,
        });
    }
    if parsed.is_empty() {
        return Err(ConfigError::new("the recording contains no API requests")
            .hint("record while using the application, with the network panel's \"Fetch/XHR\" requests included, then export as HAR"));
    }

    let chosen = match host {
        Some(wanted) if parsed.iter().any(|e| e.host == wanted) => wanted.to_string(),
        _ => {
            let mut counts: IndexMap<&str, usize> = IndexMap::new();
            for entry in &parsed {
                *counts.entry(entry.host.as_str()).or_default() += 1;
            }
            let (top, _) = counts.iter().max_by_key(|(_, n)| **n).expect("at least one entry");
            if counts.len() > 1 {
                notes.push(format!(
                    "the recording covers {} hosts; requests to {top} were imported (the one called most)",
                    counts.len()
                ));
            }
            top.to_string()
        }
    };
    let mut out: Vec<Imported> = Vec::new();
    for entry in parsed.into_iter().filter(|e| e.host == chosen) {
        // The same call recorded twice is one scenario.
        let duplicate = out.iter_mut().find(|known| {
            known.method == entry.imported.method
                && known.path == entry.imported.path
                && known.query == entry.imported.query
                && known.body == entry.imported.body
                && known.body_text == entry.imported.body_text
        });
        match duplicate {
            // The credentials it carried are still credentials of the recording.
            Some(known) => known.withheld.extend(entry.imported.withheld),
            None => out.push(entry.imported),
        }
    }
    if !dropped.is_empty() {
        notes.push(credentials_note(&dropped));
    }
    notes.extend(leave_out_everywhere(&mut out));
    Ok((out, notes))
}

// ───────────────────────────── cURL ─────────────────────────────

/// Options of `curl` that take a value and carry a credential: the value is never kept, and
/// that the command carried one is.
const CURL_CREDENTIALS: &[&str] = &[
    "--user",
    "--cookie",
    "--proxy-user",
    "--oauth2-bearer",
    "--proxy-header",
    "--cert",
    "--key",
    "--pass",
    "--proxy-cert",
    "--proxy-key",
    "--proxy-pass",
    "--tlsuser",
    "--tlspassword",
    "--proxy-tlsuser",
    "--proxy-tlspassword",
    "--netrc-file",
    "--login-options",
    "--sasl-authzid",
    "--aws-sigv4",
    "--krb",
    "--delegation",
];

/// Options that take a value and are no part of the request that is compared.
const CURL_VALUES: &[&str] = &[
    "--user-agent",
    "--referer",
    "--output",
    "--max-time",
    "--connect-timeout",
    "--write-out",
    "--cacert",
    "--capath",
    "--proxy",
    "--retry",
    "--retry-delay",
    "--retry-max-time",
    "--cookie-jar",
    "--dump-header",
    "--upload-file",
    "--form",
    "--form-string",
    "--config",
    "--resolve",
    "--connect-to",
    "--interface",
    "--dns-servers",
    "--dns-interface",
    "--dns-ipv4-addr",
    "--dns-ipv6-addr",
    "--ciphers",
    "--tls-max",
    "--tls13-ciphers",
    "--curves",
    "--limit-rate",
    "--rate",
    "--max-redirs",
    "--max-filesize",
    "--range",
    "--continue-at",
    "--speed-time",
    "--speed-limit",
    "--time-cond",
    "--trace",
    "--trace-ascii",
    "--trace-config",
    "--stderr",
    "--unix-socket",
    "--abstract-unix-socket",
    "--proxy-cacert",
    "--proxy-capath",
    "--proxy-ciphers",
    "--proxy-tls13-ciphers",
    "--proxy-cert-type",
    "--proxy-key-type",
    "--proxy-crlfile",
    "--proxy-pinnedpubkey",
    "--proxy-service-name",
    "--proxy1.0",
    "--noproxy",
    "--preproxy",
    "--socks4",
    "--socks4a",
    "--socks5",
    "--socks5-hostname",
    "--socks5-gssapi-service",
    "--local-port",
    "--keepalive-time",
    "--keepalive-cnt",
    "--expect100-timeout",
    "--happy-eyeballs-timeout-ms",
    "--cert-type",
    "--key-type",
    "--pinnedpubkey",
    "--crlfile",
    "--engine",
    "--egd-file",
    "--random-file",
    "--hostpubmd5",
    "--hostpubsha256",
    "--pubkey",
    "--proto",
    "--proto-default",
    "--proto-redir",
    "--request-target",
    "--service-name",
    "--alt-svc",
    "--hsts",
    "--doh-url",
    "--create-file-mode",
    "--output-dir",
    "--variable",
    "--telnet-option",
    "--quote",
    "--ftp-port",
    "--ftp-account",
    "--ftp-alternative-to-user",
    "--ftp-method",
    "--ftp-ssl-ccc-mode",
    "--mail-from",
    "--mail-rcpt",
    "--mail-auth",
    "--tftp-blksize",
    "--parallel-max",
    "--libcurl",
    "--ech",
    "--haproxy-clientip",
    "--ipfs-gateway",
    "--netrc-optional-file",
];

/// The short options that take a value, with the long option each one stands for.
const CURL_SHORT: &[(char, &str)] = &[
    ('X', "--request"),
    ('H', "--header"),
    ('d', "--data"),
    ('u', "--user"),
    ('b', "--cookie"),
    ('U', "--proxy-user"),
    ('E', "--cert"),
    ('A', "--user-agent"),
    ('e', "--referer"),
    ('o', "--output"),
    ('m', "--max-time"),
    ('w', "--write-out"),
    ('x', "--proxy"),
    ('c', "--cookie-jar"),
    ('D', "--dump-header"),
    ('T', "--upload-file"),
    ('F', "--form"),
    ('K', "--config"),
    ('r', "--range"),
    ('C', "--continue-at"),
    ('y', "--speed-time"),
    ('Y', "--speed-limit"),
    ('z', "--time-cond"),
    ('t', "--telnet-option"),
    ('Q', "--quote"),
    ('P', "--ftp-port"),
];

/// Options that take no value. After one of these the next word is not its value.
const CURL_FLAGS: &[&str] = &[
    "--compressed",
    "--location",
    "--location-trusted",
    "--silent",
    "--show-error",
    "--insecure",
    "--verbose",
    "--include",
    "--fail",
    "--fail-with-body",
    "--fail-early",
    "--globoff",
    "--http0.9",
    "--http1.0",
    "--http1.1",
    "--http2",
    "--http2-prior-knowledge",
    "--http3",
    "--http3-only",
    "--ipv4",
    "--ipv6",
    "--path-as-is",
    "--raw",
    "--remote-name",
    "--remote-name-all",
    "--remote-header-name",
    "--remote-time",
    "--tcp-nodelay",
    "--tcp-fastopen",
    "--tlsv1",
    "--tlsv1.0",
    "--tlsv1.1",
    "--tlsv1.2",
    "--tlsv1.3",
    "--sslv2",
    "--sslv3",
    "--ssl",
    "--ssl-reqd",
    "--ssl-allow-beast",
    "--ssl-no-revoke",
    "--ssl-revoke-best-effort",
    "--ssl-auto-client-cert",
    "--basic",
    "--digest",
    "--ntlm",
    "--ntlm-wb",
    "--negotiate",
    "--anyauth",
    "--netrc",
    "--netrc-optional",
    "--progress-bar",
    "--create-dirs",
    "--crlf",
    "--disable",
    "--next",
    "--parallel",
    "--parallel-immediate",
    "--post301",
    "--post302",
    "--post303",
    "--retry-all-errors",
    "--retry-connrefused",
    "--styled-output",
    "--xattr",
    "--tr-encoding",
    "--ignore-content-length",
    "--junk-session-cookies",
    "--proxy-insecure",
    "--proxy-anyauth",
    "--proxy-basic",
    "--proxy-digest",
    "--proxy-ntlm",
    "--proxy-negotiate",
    "--proxy-ssl-allow-beast",
    "--proxy-ssl-auto-client-cert",
    "--proxy-tlsv1",
    "--proxy-http2",
    "--proxy-ca-native",
    "--proxytunnel",
    "--socks5-basic",
    "--socks5-gssapi",
    "--socks5-gssapi-nec",
    "--cert-status",
    "--false-start",
    "--list-only",
    "--use-ascii",
    "--append",
    "--metalink",
    "--compressed-ssh",
    "--disallow-username-in-url",
    "--haproxy-protocol",
    "--suppress-connect-headers",
    "--trace-time",
    "--trace-ids",
    "--remove-on-error",
    "--doh-insecure",
    "--doh-cert-status",
    "--ca-native",
    "--mptcp",
    "--manual",
    "--help",
    "--version",
    "--ftp-create-dirs",
    "--ftp-pasv",
    "--ftp-skip-pasv-ip",
    "--ftp-pret",
    "--ftp-ssl-ccc",
    "--ftp-ssl-control",
    "--disable-eprt",
    "--disable-epsv",
    "--mail-rcpt-allowfails",
    "--sasl-ir",
    "--tftp-no-options",
];

/// Whether a word of a command can be the address it asks: one written with its scheme, or a
/// host (with a dot, a port, or `localhost`) and whatever follows. A word that is none of
/// these is not taken for a URL, whatever option it followed: `user:password` is not an
/// address, and neither is a token.
fn url_like(word: &str) -> bool {
    if word.starts_with("http://") || word.starts_with("https://") {
        return true;
    }
    if word.contains("://") || word.contains(char::is_whitespace) {
        return false;
    }
    let authority = word.split(['/', '?', '#']).next().unwrap_or_default();
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (authority, None),
    };
    let host_ok = !host.is_empty() && host.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-') && !host.starts_with('-');
    let port_ok = port.map_or(true, |port| {
        !port.is_empty() && port.len() <= 5 && port.bytes().all(|b| b.is_ascii_digit())
    });
    host_ok && port_ok && (host.contains('.') || host.eq_ignore_ascii_case("localhost") || port.is_some())
}

/// Splits a shell command into words: single quotes, double quotes, `$'…'` and backslashes.
fn shell_words(command: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut current = String::new();
    let mut started = false;
    let mut chars = command.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\'' => {
                started = true;
                for q in chars.by_ref() {
                    if q == '\'' {
                        break;
                    }
                    current.push(q);
                }
            }
            '"' => {
                started = true;
                while let Some(q) = chars.next() {
                    match q {
                        '"' => break,
                        '\\' => {
                            if let Some(next) = chars.next() {
                                if !matches!(next, '"' | '\\' | '$' | '`') {
                                    current.push('\\');
                                }
                                if next != '\n' {
                                    current.push(next);
                                }
                            }
                        }
                        other => current.push(other),
                    }
                }
            }
            '$' if chars.peek() == Some(&'\'') => {
                chars.next();
                started = true;
                while let Some(q) = chars.next() {
                    match q {
                        '\'' => break,
                        '\\' => match chars.next() {
                            Some('n') => current.push('\n'),
                            Some('t') => current.push('\t'),
                            Some('r') => current.push('\r'),
                            Some(other) => current.push(other),
                            None => {}
                        },
                        other => current.push(other),
                    }
                }
            }
            '\\' => {
                if let Some(next) = chars.next() {
                    if next != '\n' {
                        started = true;
                        current.push(next);
                    }
                }
            }
            c if c.is_whitespace() => {
                if started {
                    words.push(std::mem::take(&mut current));
                    started = false;
                }
            }
            other => {
                started = true;
                current.push(other);
            }
        }
    }
    if started {
        words.push(current);
    }
    words
}

/// Joins continuation lines and returns one string per `curl` command.
fn curl_commands(text: &str) -> Vec<String> {
    let mut commands = Vec::new();
    let mut current = String::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if current.is_empty() && (trimmed.is_empty() || trimmed.starts_with('#')) {
            continue;
        }
        let continued = trimmed.ends_with('\\') || trimmed.ends_with('^');
        current.push_str(if continued { &trimmed[..trimmed.len() - 1] } else { trimmed });
        current.push(' ');
        if !continued {
            commands.push(std::mem::take(&mut current));
        }
    }
    if !current.trim().is_empty() {
        commands.push(current);
    }
    commands.into_iter().filter(|c| c.trim_start().starts_with("curl")).collect()
}

/// One request per `curl` command, as copied from a terminal, documentation or a browser's
/// "Copy as cURL".
pub fn from_curl(text: &str) -> Result<(Vec<Imported>, Vec<String>), ConfigError> {
    let mut out = Vec::new();
    let mut notes = Vec::new();
    let mut dropped = Vec::new();
    let mut hosts: Vec<String> = Vec::new();
    for (index, command) in curl_commands(text).iter().enumerate() {
        let words = shell_words(command);
        let mut method: Option<String> = None;
        let mut url: Option<String> = None;
        let mut headers: Vec<(String, String)> = Vec::new();
        let mut data: Vec<String> = Vec::new();
        let mut json_flag = false;
        let mut get = false;
        // `--url-query`: added to the address whatever else the command sends.
        let mut extra_query: Vec<String> = Vec::new();
        // A credential that is not a header: `-u`, `-b`, a client certificate, a proxy's user.
        let mut carried: Vec<String> = Vec::new();
        let mut withheld: Vec<Withheld> = Vec::new();
        let mut i = 1;
        while i < words.len() {
            let word = words[i].clone();
            // The long name of the option, and the value written against it (`-XPOST`, `-dq=1`).
            let (option, mut attached): (String, Option<String>) = if word.starts_with("--") {
                (word.clone(), None)
            } else if word.starts_with('-') && word.len() > 1 {
                // A cluster of short options: flags, and at most one that takes a value, last.
                let mut found: (String, Option<String>) = (String::new(), None);
                for (at, c) in word.char_indices().skip(1) {
                    if let Some((_, long)) = CURL_SHORT.iter().find(|(short, _)| *short == c) {
                        let rest = &word[at + c.len_utf8()..];
                        found = (long.to_string(), (!rest.is_empty()).then(|| rest.to_string()));
                        break;
                    }
                    match c {
                        'G' => get = true,
                        'I' => method = Some("HEAD".to_string()),
                        _ => {}
                    }
                }
                found
            } else {
                // Not an option: the address, when it can be one. Never anything else.
                if url.is_none() && url_like(&word) {
                    url = Some(word);
                }
                i += 1;
                continue;
            };
            let mut value = |i: &mut usize| -> Option<String> {
                attached.take().or_else(|| {
                    *i += 1;
                    words.get(*i).cloned()
                })
            };
            match option.as_str() {
                "" => {}
                "--request" => method = value(&mut i).map(|m| m.to_ascii_uppercase()),
                "--header" => {
                    if let Some((name, v)) = value(&mut i).as_deref().and_then(|h| h.split_once(':')) {
                        headers.push((name.trim().to_string(), v.trim().to_string()));
                    }
                }
                "--data" | "--data-raw" | "--data-binary" | "--data-ascii" | "--data-urlencode" => {
                    if let Some(v) = value(&mut i) {
                        data.push(v);
                    }
                }
                "--json" => {
                    json_flag = true;
                    if let Some(v) = value(&mut i) {
                        data.push(v);
                    }
                }
                "--url" => {
                    let given = value(&mut i);
                    if url.is_none() {
                        url = given.filter(|word| url_like(word));
                    }
                }
                "--url-query" => {
                    if let Some(v) = value(&mut i) {
                        extra_query.push(v);
                    }
                }
                "--get" => get = true,
                "--head" => method = Some("HEAD".to_string()),
                known if CURL_CREDENTIALS.contains(&known) => {
                    let given = value(&mut i).unwrap_or_default();
                    let name = match known {
                        "--user" => "-u".to_string(),
                        "--cookie" => "cookie".to_string(),
                        other => other.to_string(),
                    };
                    // The value as given, and the part of it that is the secret: what follows
                    // the user, or each cookie under its own name.
                    withheld.push(Withheld::new(given.clone(), format!("`{name}`"), known));
                    match known {
                        "--cookie" => {
                            for (called, part) in crate::redact::header_credentials("cookie", &given) {
                                let cookie = called.strip_prefix("cookie ").unwrap_or_default();
                                withheld.push(Withheld::new(part, format!("cookie `{cookie}`"), &called));
                            }
                        }
                        _ => {
                            if let Some((_, secret)) = given.split_once(':') {
                                withheld.push(Withheld::new(secret, format!("`{name}`"), known));
                            }
                        }
                    }
                    if !carried.contains(&name) {
                        carried.push(name);
                    }
                }
                known if CURL_VALUES.contains(&known) => {
                    value(&mut i);
                }
                unknown => {
                    // An option this importer has not heard of. If a word follows that is not
                    // an option and is not written as an address, it is that option's value:
                    // it is not the URL, and it is not repeated anywhere.
                    let flag = unknown.starts_with("--no-") || CURL_FLAGS.contains(&unknown);
                    if let Some(next) = words.get(i + 1).filter(|_| !flag && attached.is_none()) {
                        if !next.starts_with('-') && !next.starts_with("http://") && !next.starts_with("https://") {
                            i += 1;
                        }
                    }
                }
            }
            i += 1;
        }
        let Some(raw_url) = url else {
            notes.push(format!("command {} has no URL and was skipped", index + 1));
            continue;
        };
        let with_scheme = if raw_url.contains("://") {
            raw_url.clone()
        } else {
            format!("http://{raw_url}")
        };
        // What could not be read as an address is not repeated: it may be anything.
        let Some((host, path, mut query, userinfo)) = split_url(&with_scheme) else {
            notes.push(format!("command {} has no URL that can be read and was skipped", index + 1));
            continue;
        };
        for pair in extra_query.iter().flat_map(|q| q.split('&')).filter(|p| !p.is_empty()) {
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            query.push((k.to_string(), v.to_string()));
        }
        if !hosts.contains(&host) {
            hosts.push(host);
        }
        let content_type = headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case("content-type"))
            .map(|(_, v)| v.to_ascii_lowercase())
            .unwrap_or_else(|| if json_flag { "application/json".to_string() } else { String::new() });
        let joined = data.join("&");
        let (body, body_text) = if get {
            for (k, v) in url::form_urlencoded::parse(joined.as_bytes()) {
                query.push((k.to_string(), v.to_string()));
            }
            (None, None)
        } else {
            body_from(&joined, &content_type)
        };
        let method = method.unwrap_or_else(|| {
            if !data.is_empty() && !get {
                "POST".to_string()
            } else {
                "GET".to_string()
            }
        });
        let mut left_out: Vec<String> = carried.iter().map(|name| format!("`{name}`")).collect();
        for name in &carried {
            if !dropped.contains(name) {
                dropped.push(name.clone());
            }
        }
        if userinfo {
            left_out.push(URL_CREDENTIALS.to_string());
            if !dropped.contains(&"url user and password".to_string()) {
                dropped.push("url user and password".to_string());
            }
        }
        // A command has no answer to go by. What it has is what its own `Accept` header asks
        // for: a command that asks for a web page (an HTML type, liked more than any JSON
        // type) is kept as a request whose answer is a page. The header itself is not
        // imported: the request goes out asking for JSON, as every imported request does, so
        // that what is sent, and what the credential check asks, does not turn on a client's
        // defaults.
        let asks_for_a_page = headers
            .iter()
            .any(|(name, value)| name.eq_ignore_ascii_case("accept") && crate::answer::asks_for_a_page(value));
        let mut imported = Imported {
            name: format!("{method} {path}"),
            method,
            path,
            // Marked when an option or its address carried a credential; `withhold_credentials`
            // adds whatever else is left out of it (a header, a member of its body).
            credentialed: !left_out.is_empty() || carried_in_the_address(&with_scheme, &query),
            query,
            headers,
            body,
            body_text,
            status: None,
            content_type: asks_for_a_page.then(|| "text/html".to_string()),
            response: None,
            left_out,
            withheld: {
                if userinfo {
                    withheld.extend(url_userinfo(&with_scheme));
                }
                withheld
            },
        };
        withhold_credentials(&mut imported, &mut dropped);
        out.push(imported);
    }
    if out.is_empty() {
        return Err(ConfigError::new("no `curl` command found").hint("paste one command per request; each must start with `curl`"));
    }
    if hosts.len() > 1 {
        notes.push(format!(
            "the commands address {} hosts ({}); every request will be sent to the baseline and the candidate you configure",
            hosts.len(),
            hosts.join(", ")
        ));
    }
    if !dropped.is_empty() {
        notes.push(credentials_note(&dropped));
    }
    notes.extend(leave_out_everywhere(&mut out));
    Ok((out, notes))
}

// ───────────────────────────── writing scenarios ─────────────────────────────

fn slug(text: &str) -> String {
    let mut out = String::new();
    for c in text.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    out.trim_end_matches('-').to_string()
}

/// A value that identifies something: long enough, or numeric enough, not to appear by accident.
fn identifier_text(value: &Value) -> Option<String> {
    match value {
        Value::String(s) if s.len() >= 4 && s.len() <= 128 && !s.contains(' ') => Some(s.clone()),
        Value::Number(n) if n.as_u64().is_some_and(|n| n >= 1000) => Some(n.to_string()),
        _ => None,
    }
}

/// Identifiers in a recorded response: members named `id`, `…_id`, `…Id` or `uuid`, at the
/// top level and one level down.
fn recorded_identifiers(response: &Value) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let named = |key: &str| {
        let lower = key.to_ascii_lowercase();
        lower == "id" || lower == "uuid" || lower.ends_with("_id") || key.ends_with("Id") || key.ends_with("ID")
    };
    let mut visit = |prefix: &str, object: &Map<String, Value>| {
        for (key, value) in object {
            if named(key) {
                if let Some(text) = identifier_text(value) {
                    out.push((format!("{prefix}.{key}"), text));
                }
            }
        }
    };
    if let Some(object) = response.as_object() {
        visit("$", object);
        for (key, value) in object {
            if let Some(inner) = value.as_object() {
                visit(&format!("$.{key}"), inner);
            }
        }
    }
    out
}

fn replace_in_value(value: &mut Value, needle: &str, template: &str) -> bool {
    match value {
        Value::String(s) if s == needle => {
            *s = template.to_string();
            true
        }
        Value::Number(n) if n.to_string() == needle => {
            *value = Value::String(template.to_string());
            true
        }
        Value::Array(items) => items
            .iter_mut()
            .fold(false, |hit, item| replace_in_value(item, needle, template) | hit),
        Value::Object(map) => map
            .values_mut()
            .fold(false, |hit, item| replace_in_value(item, needle, template) | hit),
        _ => false,
    }
}

/// Replaces a recorded identifier wherever a request uses it. Returns whether it did.
fn use_identifier(request: &mut Imported, needle: &str, variable: &str) -> bool {
    let template = format!("{{{{{variable}}}}}");
    let mut hit = false;
    let segments: Vec<String> = request
        .path
        .split('/')
        .map(|segment| {
            if segment == needle {
                hit = true;
                template.clone()
            } else {
                segment.to_string()
            }
        })
        .collect();
    request.path = segments.join("/");
    for (_, value) in &mut request.query {
        if value == needle {
            *value = template.clone();
            hit = true;
        }
    }
    if let Some(body) = request.body.as_mut() {
        hit |= replace_in_value(body, needle, &template);
    }
    hit
}

fn request_yaml(request: &Imported) -> Value {
    let mut out = Map::new();
    out.insert("method".into(), json!(request.method));
    out.insert("path".into(), json!(request.path));
    if !request.query.is_empty() {
        let mut query = Map::new();
        for (k, v) in &request.query {
            query.insert(k.clone(), json!(v));
        }
        out.insert("query".into(), Value::Object(query));
    }
    if !request.headers.is_empty() {
        let mut headers = Map::new();
        for (k, v) in &request.headers {
            headers.insert(k.clone(), json!(v));
        }
        out.insert("headers".into(), Value::Object(headers));
    }
    if let Some(body) = &request.body {
        out.insert("body".into(), body.clone());
    }
    if let Some(text) = &request.body_text {
        out.insert("body_text".into(), json!(text));
    }
    Value::Object(out)
}

/// What the recording saw in answer: the status and the media type, nothing of the content.
/// For a cURL command that asks for a web page: that a page is its answer.
fn recorded_yaml(request: &Imported) -> Option<Value> {
    let mut out = Map::new();
    if let Some(status) = request.status {
        out.insert("status".into(), json!(status));
    }
    if let Some(kind) = &request.content_type {
        out.insert("type".into(), json!(kind));
    }
    (!out.is_empty()).then_some(Value::Object(out))
}

/// What a request file says about the credentials one of its requests was recorded with.
fn left_out_sentence(left_out: &[String]) -> String {
    format!("Recorded with credentials that were left out: {}.", left_out.join(", "))
}

fn to_yaml(value: &Value, header: &str) -> String {
    format!("{header}{}", serde_yaml_ng::to_string(value).unwrap_or_default())
}

/// Turns imported requests into scenario files.
///
/// Requests that reuse an identifier a recorded response returned become one workflow:
/// the creating request first, then the requests that use what it created, in recorded
/// order, with the identifier extracted and substituted. Each environment then works
/// with its own identifier instead of one recorded somewhere else. Everything else
/// becomes a stand-alone request.
pub fn write(mut requests: Vec<Imported>, origin: &str, mut notes: Vec<String>) -> Outcome {
    // Whoever made the requests, nothing is written before this pass. (The importers above
    // have already made it. Made twice, it finds nothing the second time: what it wrote the
    // first time is a reference, and a reference is not searched.)
    notes.extend(leave_out_everywhere(&mut requests));
    let mut used = vec![false; requests.len()];
    let mut workflows: Vec<Value> = Vec::new();
    let mut variables = 0usize;
    let mut left_out_anywhere = false;

    for creator in 0..requests.len() {
        if used[creator] || matches!(requests[creator].method.as_str(), "GET" | "HEAD" | "DELETE") {
            continue;
        }
        // Follow the identifiers outwards: what the first request created, what was created
        // with that, and so on. Every request that uses one of them joins the workflow.
        let mut members: Vec<usize> = vec![creator];
        let mut extracts: IndexMap<usize, Map<String, Value>> = IndexMap::new();
        let mut cursor = 0;
        while cursor < members.len() {
            let current = members[cursor];
            cursor += 1;
            let creates = !matches!(requests[current].method.as_str(), "GET" | "HEAD" | "DELETE");
            let Some(response) = requests[current].response.clone().filter(|_| creates) else {
                continue;
            };
            for (pointer, text) in recorded_identifiers(&response) {
                let stem = slug(pointer.trim_start_matches("$.")).replace('-', "_");
                let variable = format!("{}_{}", if stem.is_empty() { "id".to_string() } else { stem }, variables + 1);
                let mut hit = false;
                for later in (current + 1)..requests.len() {
                    if used[later] {
                        continue;
                    }
                    if use_identifier(&mut requests[later], &text, &variable) {
                        hit = true;
                        if !members.contains(&later) {
                            members.push(later);
                        }
                    }
                }
                if hit {
                    variables += 1;
                    extracts.entry(current).or_default().insert(variable, json!(pointer));
                }
            }
            // Keep recorded order, so a step never runs before the one that made what it needs.
            members[cursor..].sort_unstable();
        }
        if members.len() < 2 {
            continue;
        }
        members.sort_unstable();
        let steps: Vec<Value> = members
            .iter()
            .map(|index| {
                let mut step = Map::new();
                step.insert("request".into(), request_yaml(&requests[*index]));
                if let Some(recorded) = recorded_yaml(&requests[*index]) {
                    step.insert("recorded".into(), recorded);
                }
                if let Some(extract) = extracts.get(index) {
                    step.insert("extract".into(), Value::Object(extract.clone()));
                }
                Value::Object(step)
            })
            .collect();
        for index in &members {
            used[*index] = true;
        }
        let mut workflow = json!({
            "name": format!("{} and what follows", requests[creator].name),
            "tags": ["imported"],
            "steps": steps,
        });
        let mut gone: Vec<String> = Vec::new();
        for index in &members {
            for what in &requests[*index].left_out {
                if !gone.contains(what) {
                    gone.push(what.clone());
                }
            }
        }
        if !gone.is_empty() {
            workflow["description"] = json!(left_out_sentence(&gone));
            left_out_anywhere = true;
        }
        if members.iter().any(|index| requests[*index].credentialed) {
            workflow["credentials"] = json!(true);
        }
        workflows.push(workflow);
    }

    let mut names: Vec<String> = Vec::new();
    let mut stand_alone: Vec<Value> = Vec::new();
    for (index, request) in requests.iter().enumerate() {
        if used[index] {
            continue;
        }
        // Names are identifiers; make repeats distinguishable.
        let mut name = request.name.clone();
        if !request.query.is_empty() {
            name.push_str(&format!(
                " ?{}",
                request.query.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>().join("&")
            ));
        }
        let mut unique = name.clone();
        let mut n = 2;
        while names.contains(&unique) {
            unique = format!("{name} ({n})");
            n += 1;
        }
        names.push(unique.clone());
        let mut item = Map::new();
        item.insert("name".into(), json!(unique));
        if let Value::Object(fields) = request_yaml(request) {
            item.extend(fields);
        }
        item.insert("tags".into(), json!(["imported"]));
        if !request.left_out.is_empty() {
            item.insert("description".into(), json!(left_out_sentence(&request.left_out)));
            left_out_anywhere = true;
        }
        if request.credentialed {
            item.insert("credentials".into(), json!(true));
        }
        if let Some(recorded) = recorded_yaml(request) {
            item.insert("recorded".into(), recorded);
        }
        stand_alone.push(Value::Object(item));
    }

    // Names of workflows must be unique too.
    let mut seen: Vec<String> = Vec::new();
    for workflow in &mut workflows {
        let base = workflow["name"].as_str().unwrap_or_default().to_string();
        let mut unique = base.clone();
        let mut n = 2;
        while seen.contains(&unique) {
            unique = format!("{base} ({n})");
            n += 1;
        }
        seen.push(unique.clone());
        workflow["name"] = json!(unique);
    }

    let recorded_ids = requests
        .iter()
        .enumerate()
        .filter(|(index, request)| {
            !used[*index]
                && request
                    .path
                    .split('/')
                    .any(|s| s.len() >= 8 && s.chars().any(|c| c.is_ascii_digit()))
        })
        .count();
    if recorded_ids > 0 {
        notes.push(format!(
            "{recorded_ids} request{} name a specific resource in the path; they only compare real behaviour if that resource exists in both environments",
            if recorded_ids == 1 { "" } else { "s" }
        ));
    }

    // The file says what is true of it: what was left out, or nothing about credentials at all.
    let mut header = format!("# Imported from {origin}. Edit freely: this is an ordinary Parity file.\n");
    if left_out_anywhere {
        header.push_str(
            "# Credentials in the recording were left out on purpose: each request says which, under `description`.\n# Supply them per environment in parity.yaml: `auth` for a header or a user and password, `query` for a key in\n# the address (as `${VARIABLE}`). A value in a body is read from the environment where it says {{$env.NAME}}.\n",
        );
    }
    Outcome {
        requests: stand_alone.len(),
        workflows: workflows.len(),
        requests_yaml: (!stand_alone.is_empty()).then(|| to_yaml(&json!({ "requests": stand_alone }), &header)),
        workflows_yaml: (!workflows.is_empty()).then(|| to_yaml(&json!({ "workflows": workflows }), &header)),
        notes,
    }
}

// ───────────────────────────── Swagger 2 ─────────────────────────────

fn rewrite_swagger_refs(value: &mut Value) {
    match value {
        Value::Object(map) => {
            if let Some(Value::String(reference)) = map.get_mut("$ref") {
                for (from, to) in [
                    ("#/definitions/", "#/components/schemas/"),
                    ("#/parameters/", "#/components/parameters/"),
                    ("#/responses/", "#/components/responses/"),
                ] {
                    if let Some(rest) = reference.strip_prefix(from) {
                        *reference = format!("{to}{rest}");
                        break;
                    }
                }
            }
            for child in map.values_mut() {
                rewrite_swagger_refs(child);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(rewrite_swagger_refs),
        _ => {}
    }
}

/// Converts a Swagger 2.0 document into the OpenAPI 3 shape the generator reads: body
/// parameters become request bodies, `definitions` become component schemas, response
/// schemas move under `content`, and `basePath` is folded into the paths. Only what
/// generation uses is converted; form uploads and security definitions are left out.
pub fn swagger2_to_openapi3(mut root: Value) -> Result<Value, ConfigError> {
    if !root.get("swagger").and_then(Value::as_str).is_some_and(|v| v.starts_with("2.")) {
        return Err(ConfigError::new("not a Swagger 2.0 document"));
    }
    rewrite_swagger_refs(&mut root);
    let base = root
        .get("basePath")
        .and_then(Value::as_str)
        .map(|b| b.trim_end_matches('/').to_string())
        .filter(|b| !b.is_empty() && b != "/")
        .unwrap_or_default();

    let convert_param = |param: &Value| -> Value {
        // In OpenAPI 3 the type of a parameter lives under `schema`.
        let Some(object) = param.as_object() else { return param.clone() };
        if object.contains_key("$ref") || object.contains_key("schema") {
            return param.clone();
        }
        let mut out = Map::new();
        let mut schema = Map::new();
        for (key, value) in object {
            match key.as_str() {
                "name" | "in" | "required" | "description" => {
                    out.insert(key.clone(), value.clone());
                }
                "x-example" => {
                    out.insert("example".into(), value.clone());
                }
                _ => {
                    schema.insert(key.clone(), value.clone());
                }
            }
        }
        out.insert("schema".into(), Value::Object(schema));
        Value::Object(out)
    };
    // `produces` names the media types of an operation's answers. It is carried beside each
    // response as `x-parity-produces`, and `content` stays what it was (a response with a
    // schema is listed as JSON, one without lists nothing), so nothing that reads `content`
    // sees a different document. What the answer is expected to be is read from the two
    // together: a response without a schema declares no content of its own in Swagger 2, yet
    // many descriptions leave the schema out of answers that have content, so for those the
    // types say what the content is if there is any.
    let produced = |operation: Option<&Value>| -> Vec<Value> {
        operation
            .and_then(|operation| operation.get("produces"))
            .or_else(|| root.get("produces"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|kind| kind.is_string())
            .cloned()
            .collect()
    };
    let convert_response = |response: &Value, produces: &[Value]| -> Value {
        let Some(object) = response.as_object() else {
            return response.clone();
        };
        let mut out = Map::new();
        out.insert("description".into(), object.get("description").cloned().unwrap_or(json!("")));
        if let Some(schema) = object.get("schema") {
            out.insert("content".into(), json!({ "application/json": { "schema": schema } }));
        }
        if !produces.is_empty() {
            out.insert("x-parity-produces".into(), Value::Array(produces.to_vec()));
        }
        if object.contains_key("$ref") {
            return response.clone();
        }
        Value::Object(out)
    };
    let convert_operation = |operation: &Value| -> Value {
        let Some(object) = operation.as_object() else {
            return operation.clone();
        };
        let mut out = Map::new();
        let mut parameters = Vec::new();
        for (key, value) in object {
            match key.as_str() {
                "parameters" => {
                    for param in value.as_array().into_iter().flatten() {
                        match param.get("in").and_then(Value::as_str) {
                            Some("body") => {
                                let mut media = Map::new();
                                media.insert("schema".into(), param.get("schema").cloned().unwrap_or(json!({})));
                                if let Some(example) = param.get("x-example") {
                                    media.insert("example".into(), example.clone());
                                }
                                out.insert(
                                    "requestBody".into(),
                                    json!({ "required": param.get("required").cloned().unwrap_or(json!(false)), "content": { "application/json": media } }),
                                );
                            }
                            Some("formData") => {}
                            _ => parameters.push(convert_param(param)),
                        }
                    }
                }
                "responses" => {
                    let produces = produced(Some(operation));
                    let converted: Map<String, Value> = value
                        .as_object()
                        .into_iter()
                        .flatten()
                        .map(|(code, response)| (code.clone(), convert_response(response, &produces)))
                        .collect();
                    out.insert("responses".into(), Value::Object(converted));
                }
                "consumes" | "produces" | "schemes" => {}
                _ => {
                    out.insert(key.clone(), value.clone());
                }
            }
        }
        if !parameters.is_empty() {
            out.insert("parameters".into(), Value::Array(parameters));
        }
        Value::Object(out)
    };

    let mut paths = Map::new();
    for (path, item) in root.get("paths").and_then(Value::as_object).into_iter().flatten() {
        let mut converted = Map::new();
        for (key, value) in item.as_object().into_iter().flatten() {
            match key.as_str() {
                "parameters" => {
                    let shared: Vec<Value> = value
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|p| !matches!(p.get("in").and_then(Value::as_str), Some("body") | Some("formData")))
                        .map(convert_param)
                        .collect();
                    converted.insert(key.clone(), Value::Array(shared));
                }
                "get" | "put" | "post" | "delete" | "patch" | "head" | "options" => {
                    converted.insert(key.clone(), convert_operation(value));
                }
                _ => {
                    converted.insert(key.clone(), value.clone());
                }
            }
        }
        paths.insert(format!("{base}{path}"), Value::Object(converted));
    }

    let mut components = Map::new();
    if let Some(definitions) = root.get("definitions") {
        components.insert("schemas".into(), definitions.clone());
    }
    if let Some(parameters) = root.get("parameters").and_then(Value::as_object) {
        components.insert(
            "parameters".into(),
            Value::Object(parameters.iter().map(|(k, v)| (k.clone(), convert_param(v))).collect()),
        );
    }
    if let Some(responses) = root.get("responses").and_then(Value::as_object) {
        components.insert(
            "responses".into(),
            Value::Object(
                responses
                    .iter()
                    .map(|(k, v)| (k.clone(), convert_response(v, &produced(None))))
                    .collect(),
            ),
        );
    }
    let mut converted = json!({
        "openapi": "3.0.3",
        "info": root.get("info").cloned().unwrap_or(json!({ "title": "API", "version": "1" })),
        "paths": paths,
        "components": components,
    });
    // Which operations need credentials is written the same way in both versions, at the
    // root and on an operation, and is kept: it says which operations to ask first when the
    // credentials are checked. (The schemes themselves are not converted; nothing reads them.)
    if let Some(security) = root.get("security") {
        converted["security"] = security.clone();
    }
    Ok(converted)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn files_are_recognised_by_content() {
        assert_eq!(detect("openapi: 3.0.3\npaths: {}\n"), Some(Kind::OpenApi3));
        assert_eq!(detect("{\"swagger\": \"2.0\", \"paths\": {}}"), Some(Kind::Swagger2));
        assert_eq!(detect("{\"log\": {\"entries\": []}}"), Some(Kind::Har));
        assert_eq!(
            detect("{\"info\": {\"schema\": \"https://schema.getpostman.com/json/collection/v2.1.0/collection.json\"}, \"item\": []}"),
            Some(Kind::Postman)
        );
        assert_eq!(detect("# my calls\ncurl https://api.example.test/orders\n"), Some(Kind::Curl));
        assert_eq!(detect("requests:\n  - name: a\n    path: /a\n"), Some(Kind::Requests));
        assert_eq!(detect("hello"), None);
    }

    #[test]
    fn curl_commands_become_requests_without_their_credentials() {
        let text = r#"
# list
curl -s 'https://api.example.test/v1/orders?limit=2&status=open' -H 'Accept: application/json' -H 'Authorization: Bearer live-secret-token'

curl -X POST https://api.example.test/v1/orders \
  -H "Content-Type: application/json" \
  -H "X-Tenant: acme" \
  -H "X-Api-Key: k-123456" \
  --data-raw '{"customer_id": "cus_1", "items": [{"sku": "A \"quoted\" one", "quantity": 2}]}'

curl -G https://api.example.test/v1/search -d q=books -d limit=5 -u admin:hunter2
curl --json '{"a":1}' api.example.test/v1/things
"#;
        let (requests, notes) = from_curl(text).unwrap();
        assert_eq!(requests.len(), 4);
        assert_eq!((requests[0].method.as_str(), requests[0].path.as_str()), ("GET", "/v1/orders"));
        assert_eq!(
            requests[0].query,
            vec![("limit".into(), "2".into()), ("status".into(), "open".into())]
        );
        assert!(requests[0].headers.is_empty(), "{:?}", requests[0].headers);
        assert_eq!(requests[1].method, "POST");
        assert_eq!(requests[1].headers, vec![("X-Tenant".to_string(), "acme".to_string())]);
        assert_eq!(requests[1].body.as_ref().unwrap()["items"][0]["sku"], json!("A \"quoted\" one"));
        assert_eq!((requests[2].method.as_str(), requests[2].query.len()), ("GET", 2));
        assert_eq!((requests[3].method.as_str(), requests[3].path.as_str()), ("POST", "/v1/things"));
        let all = format!(
            "{requests:?} {}",
            write(requests.clone(), "calls.sh", notes.clone()).requests_yaml.unwrap()
        );
        for secret in ["live-secret-token", "k-123456", "hunter2"] {
            assert!(!all.contains(secret), "{secret} was imported");
        }
        assert!(notes.iter().any(|n| n.contains("credentials were not imported")), "{notes:?}");
    }

    /// Everything an import says and writes: the requests, the files, the notes.
    fn everything(requests: &[Imported], notes: &[String], origin: &str) -> String {
        let out = write(requests.to_vec(), origin, notes.to_vec());
        format!(
            "{requests:?}\n{}\n{}\n{:?}",
            out.requests_yaml.unwrap_or_default(),
            out.workflows_yaml.unwrap_or_default(),
            out.notes
        )
    }

    const CARRIERS: [(&str, &str); 9] = [
        ("a listed query name", "QKEY-1a2b3c4d5e6f"),
        ("an access token in the query", "QTOKEN-2b3c4d5e6f7a"),
        ("a query name redaction does not list", "QAUTH-3c4d5e6f7a8b"),
        ("a session id in the query", "QSID-4d5e6f7a8b9c"),
        ("a header redaction does not list", "XAUTH-5e6f7a8b9c0d"),
        ("a header called Token", "HTOKEN-6f7a8b9c0d1e"),
        ("a JSON body", "BODYPASS-7a8b9c0d1e2f"),
        ("a form body", "FORMPASS-8b9c0d1e2f3a"),
        ("the URL's password", "URLPASS-9c0d1e2f3a4b"),
    ];

    /// F11, the repair: a credential is left out by what it is, not only by where it was first
    /// found. The value a header carried is the same credential in the path of another request,
    /// under a query parameter called `k`, in a note in a body and in the request's name; a
    /// password is the same password under `password_confirmation`, `passwordConfirm` and
    /// `password2`; a token a recorded answer issued is the same token in the address of the
    /// request that follows. And a value shaped like a credential is one in a path and in a
    /// body, in the file as much as on the terminal. None of them is in anything the import
    /// writes or says, each request says what it was recorded with, and what is written is a
    /// file Parity reads.
    #[test]
    fn a_credential_is_left_out_of_every_place_of_a_recording_that_holds_it() {
        const PASSWORD: &str = "Sign-Up-Passw0rd-7c1e9a";
        const KEY: &str = "APIKEY-3d5f7a9b1c2e4f60";
        const ISSUED: &str = "ISSUED-TOKEN-8b6d4f2a0c1e3a5b";
        const JWT: &str = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
        const STRIPE: &str = "sk_live_4eC39HqLyjWDarjtT1zdp7dc";
        let curl = format!(
            r#"
curl https://api.example.test/users -H 'Content-Type: application/json' -d '{{"email":"ci@x.io","password":"{PASSWORD}","password_confirmation":"{PASSWORD}"}}'
curl https://api.example.test/password -X PUT -H 'Content-Type: application/json' -d '{{"current_password":"{PASSWORD}","password":"{PASSWORD}-new","passwordConfirm":"{PASSWORD}-new","password2":"{PASSWORD}-new"}}'
curl https://api.example.test/orders -H 'X-Api-Key: {KEY}'
curl https://api.example.test/keys/{KEY}/rotate -X POST
curl 'https://api.example.test/export?k={KEY}&limit=5'
curl https://api.example.test/echo -H 'Content-Type: application/json' -d '{{"note":"my key is {KEY}","card":{{"number":"4111111111111111","holder":"Ada"}}}}'
curl https://api.example.test/trace -H 'X-Trace: t-{KEY}' -H 'X-Custom: token=INLINE-9a8b7c6d5e; mode=fast'
curl https://api.example.test/verify/{JWT}
curl https://api.example.test/pay -H 'Content-Type: application/json' -d '{{"provider_key":"x","memo":"charged with {STRIPE}"}}'
curl https://api.example.test/graphql -H 'Content-Type: application/json' -d '{{"query":"mutation {{ login(email: \"ci@x.io\", password: \"GRAPHQL-PASS-1a2b3c\") {{ token }} }}"}}'
curl https://api.example.test/soap -H 'Content-Type: application/xml' -d '<login><user>ci</user><password>XML-PASS-4d5e6f7a</password></login>'
curl 'https://api.example.test/redirect?next=http%3A%2F%2Fu%3ANEXTPASS-7a8b9c0d%40h.test%2Fx'
curl -u 'ci:USERPASS-2b3c4d5e6f' https://api.example.test/me
curl https://api.example.test/audit -H 'Content-Type: application/json' -d '{{"seen":"USERPASS-2b3c4d5e6f"}}'
"#
        );
        let (requests, notes) = from_curl(&curl).unwrap();
        let outcome = write(requests.clone(), "calls.sh", notes.clone());
        let file = outcome.requests_yaml.clone().unwrap();
        let all = format!("{}\n{}\n{requests:?}", file, outcome.notes.join("\n"));
        for secret in [
            PASSWORD,
            KEY,
            JWT,
            STRIPE,
            "4111111111111111",
            "INLINE-9a8b7c6d5e",
            "GRAPHQL-PASS-1a2b3c",
            "XML-PASS-4d5e6f7a",
            "NEXTPASS-7a8b9c0d",
            "USERPASS-2b3c4d5e6f",
        ] {
            assert!(!all.contains(secret), "`{secret}` is in what the import wrote or said:\n{all}");
        }
        // Each place says what stood there, and reads it from the environment.
        for said in [
            "password_confirmation: '{{$env.IMPORTED_PASSWORD_CONFIRMATION}}'",
            "passwordConfirm: '{{$env.IMPORTED_PASSWORDCONFIRM}}'",
            "password2: '{{$env.IMPORTED_PASSWORD2}}'",
            "path: /keys/{{$env.IMPORTED_X_API_KEY}}/rotate",
            "name: POST /keys/{IMPORTED_X_API_KEY}/rotate",
            "k: '{{$env.IMPORTED_X_API_KEY}}'",
            "note: my key is {{$env.IMPORTED_X_API_KEY}}",
            "X-Trace: t-{{$env.IMPORTED_X_API_KEY}}",
            "X-Custom: token={{$env.IMPORTED_TOKEN}}; mode=fast",
            "header `x-api-key` repeated in the path (read from $IMPORTED_X_API_KEY)",
            "path: /verify/{{$env.IMPORTED_CREDENTIAL}}",
            "a value shaped like a credential repeated in the path (read from $IMPORTED_CREDENTIAL)",
            "memo: charged with {{$env.IMPORTED_CREDENTIAL}}",
            "<password>{{$env.IMPORTED_PASSWORD}}</password>",
            "next: http://h.test/x",
            "seen: '{{$env.IMPORTED_USER}}'",
            "holder: Ada",
            "limit: '5'",
        ] {
            assert!(file.contains(said), "the file does not say `{said}`:\n{file}");
        }
        assert!(
            outcome
                .notes
                .iter()
                .any(|note| note.contains("also written elsewhere in the recording")),
            "{:?}",
            outcome.notes
        );
        let parsed = crate::scenario::parse_requests(&file, std::path::Path::new("calls.yaml"), "calls.yaml").unwrap();
        assert_eq!(parsed.len(), requests.len());

        // A recording: the token an answer issued is the credential of what follows it.
        let recording = har(json!([
            entry("POST", "https://api.example.test/login", Some(json!({"username": "ci", "password": PASSWORD})), 200, json!({"token": ISSUED, "user_id": "usr_12345678"})),
            {"request": {"method": "GET", "url": format!("https://api.example.test/session/{ISSUED}/items"), "headers": [{"name": "Authorization", "value": format!("Bearer {ISSUED}")}],
                         "cookies": [{"name": "sid", "value": "HARCOOKIE-1a2b3c4d5e6f"}]},
             "response": {"status": 200, "content": {"mimeType": "application/json", "text": "[]"}}},
            entry("GET", &format!("https://api.example.test/items?t={ISSUED}&c=HARCOOKIE-1a2b3c4d5e6f"), None, 200, json!([])),
        ]));
        let (requests, notes) = from_har(&recording, None).unwrap();
        let outcome = write(requests.clone(), "rec.har", notes);
        let files = format!(
            "{}{}",
            outcome.requests_yaml.clone().unwrap_or_default(),
            outcome.workflows_yaml.clone().unwrap_or_default()
        );
        let all = format!("{files}\n{}\n{requests:?}", outcome.notes.join("\n"));
        for secret in [PASSWORD, ISSUED, "HARCOOKIE-1a2b3c4d5e6f"] {
            assert!(!all.contains(secret), "`{secret}` is in what the import wrote or said:\n{all}");
        }
        assert!(files.contains("/session/{{$env.IMPORTED_TOKEN}}/items"), "{files}");
        assert!(files.contains("t: '{{$env.IMPORTED_TOKEN}}'"), "{files}");
        // The identifier beside the token is not a credential, and a value that short of one
        // is not searched for.
        assert!(!all.contains("IMPORTED_USER_ID"), "{all}");
    }

    /// F11, the repair: what is not a credential is still imported as recorded, when it stands
    /// beside one and when it is named a little like one.
    #[test]
    fn what_stands_beside_a_credential_is_imported_as_recorded() {
        let curl = r#"
curl 'https://api.example.test/items?page_token=PAGE-1a2b3c4d5e&sort_key=created_at&code=PROMO-2026&key_id=kid_12345678' -H 'Idempotency-Key: idem-1a2b3c4d' -H 'X-Partition-Key: tenant-eu-1' -H 'X-Api-Key: SECRETKEY-1a2b3c4d5e'
curl https://api.example.test/settings -H 'Content-Type: application/json' -d '{"key":"theme","value":"dark","token_count":3,"pass_through":true,"session_timeout":"30m","note":"password: required"}'
"#;
        let (requests, notes) = from_curl(curl).unwrap();
        let file = write(requests, "calls.sh", notes).requests_yaml.unwrap();
        for kept in [
            "page_token: PAGE-1a2b3c4d5e",
            "sort_key: created_at",
            "code: PROMO-2026",
            "key_id: kid_12345678",
            "Idempotency-Key: idem-1a2b3c4d",
            "X-Partition-Key: tenant-eu-1",
            "key: theme",
            "value: dark",
            "token_count: 3",
            "session_timeout: 30m",
            "note: 'password: required'",
        ] {
            assert!(file.contains(kept), "`{kept}` was not imported as recorded:\n{file}");
        }
        assert!(!file.contains("SECRETKEY-1a2b3c4d5e"), "{file}");
    }

    /// The second repair of F11: what is searched for in the rest of a recording is a
    /// credential, not a word. A cookie `theme=default`, the password `password`, a pin of six
    /// digits and `session=active` are left out where they stand, by their names; the theme
    /// in another address, the member `password_changed_at`, an order number that contains
    /// the digits and the word `inactive` are what they were, and those requests are sent as
    /// recorded. Before, each became a reference to the environment and was not sent.
    #[test]
    fn a_word_that_is_also_somebodys_credential_is_imported_as_recorded() {
        let curl = r#"
curl http://api.example.test/api/me -b 'theme=default; sid=SIDVALUE-1a2b3c4d5e; csrf=CSRFVALUE-6f7a8b9c0d'
curl http://api.example.test/api/themes/default
curl 'http://api.example.test/api/items?sort=default&limit=5'
curl http://api.example.test/api/settings -H 'Content-Type: application/json' -d '{"layout":"default","note":"as SIDVALUE-1a2b3c4d5e and CSRFVALUE-6f7a8b9c0d"}'
curl http://api.example.test/api/login -H 'Content-Type: application/json' -d '{"username":"ci","password":"password"}'
curl http://api.example.test/api/password/policy
curl 'http://api.example.test/api/users?fields=name,password_changed_at'
curl 'http://api.example.test/api/unlock?pin=123456'
curl http://api.example.test/api/orders/1234567
curl http://api.example.test/api/invoices/9123456
curl 'http://api.example.test/api/devices?session=active'
curl http://api.example.test/api/users/inactive
curl http://api.example.test/api/subscriptions/active
curl http://api.example.test/api/sessions/SIDVALUE-1a2b3c4d5e9
"#;
        let (requests, notes) = from_curl(curl).unwrap();
        let file = write(requests.clone(), "calls.sh", notes).requests_yaml.unwrap();
        for kept in [
            "path: /api/themes/default",
            "sort: default",
            "layout: default",
            "path: /api/password/policy",
            "fields: name,password_changed_at",
            "path: /api/orders/1234567",
            "path: /api/invoices/9123456",
            "path: /api/users/inactive",
            "path: /api/subscriptions/active",
            // A longer value that begins like a credential is another value.
            "path: /api/sessions/SIDVALUE-1a2b3c4d5e9",
            // What was left out where it stood still is, and each cookie has its own name.
            "password: '{{$env.IMPORTED_PASSWORD}}'",
            "note: as {{$env.IMPORTED_COOKIE_SID}} and {{$env.IMPORTED_COOKIE_CSRF}}",
        ] {
            assert!(file.contains(kept), "`{kept}` was not imported as recorded:\n{file}");
        }
        assert!(
            !file.contains("CSRFVALUE-6f7a8b9c0d") && !file.contains("pin:") && !file.contains("session:"),
            "{file}"
        );
        assert_eq!(file.matches("{{$env.IMPORTED_").count(), 3, "{file}");

        // The same for a recording, whose cookies are listed one by one.
        let recording = har(json!([
            {"request": {"method": "GET", "url": "https://api.example.test/api/me", "headers": [{"name": "Cookie", "value": "tz=Europe/Berlin; consent=accepted"}],
                         "cookies": [{"name": "tz", "value": "Europe/Berlin"}, {"name": "consent", "value": "accepted"}]},
             "response": {"status": 200, "content": {"mimeType": "application/json", "text": "{}"}}},
            entry("GET", "https://api.example.test/api/offers/accepted", None, 200, json!({})),
            entry("POST", "https://api.example.test/api/profile", Some(json!({"timezone": "Europe/Berlin", "terms": "accepted"})), 200, json!({})),
        ]));
        let (requests, notes) = from_har(&recording, None).unwrap();
        let outcome = write(requests, "rec.har", notes);
        let files = format!(
            "{}{}",
            outcome.requests_yaml.unwrap_or_default(),
            outcome.workflows_yaml.unwrap_or_default()
        );
        for kept in ["path: /api/offers/accepted", "timezone: Europe/Berlin", "terms: accepted"] {
            assert!(files.contains(kept), "`{kept}` was not imported as recorded:\n{files}");
        }
        assert!(!files.contains("{{$env.IMPORTED_"), "{files}");
    }

    /// What the importer writes is never searched for what it left out. A credential that
    /// happens to be part of the name of the variable that stands for it (`PASSWORD` under
    /// `password`, `API_KEY` under `X-Api-Key`) left a reference inside a reference, which no
    /// variable can satisfy: the request could never be sent. And the pass that is made
    /// again when the file is written finds nothing the second time.
    #[test]
    fn a_reference_the_importer_wrote_is_never_rewritten() {
        let curl = r#"
curl http://api.example.test/api/login -H 'Content-Type: application/json' -d '{"username":"ci","password":"PASSWORD"}'
curl http://api.example.test/api/orders -H 'X-Api-Key: API_KEY'
curl http://api.example.test/api/keys -H 'Content-Type: application/json' -d '{"api_key":"API_KEY","label":"ci"}'
curl -u 'USERNAME:PASSWORD' http://api.example.test/api/me
curl http://api.example.test/api/users -H 'Content-Type: application/json' -d '{"username":"USERNAME","password":"PASSWORD"}'
curl http://api.example.test/api/a -H 'X-Api-Key: IMPORTED9-1a2b3c4d5e'
curl http://api.example.test/api/b -H 'X-Api-Key: OTHERKEY-6f7a8b9c0d'
curl http://api.example.test/api/c -H 'Content-Type: application/json' -d '{"first":"IMPORTED9-1a2b3c4d5e","second":"OTHERKEY-6f7a8b9c0d","token":"IMPORTED9-1a2b3c4d5e"}'
"#;
        let (requests, notes) = from_curl(curl).unwrap();
        let once = write(requests.clone(), "calls.sh", notes.clone());
        let file = once.requests_yaml.clone().unwrap();
        // Every reference is one reference.
        for (at, _) in file.match_indices("{{") {
            let inside = &file[at + 2..];
            let end = inside
                .find("}}")
                .unwrap_or_else(|| panic!("a reference that does not end:\n{file}"));
            assert!(!inside[..end].contains("{{"), "a reference inside a reference:\n{file}");
        }
        for said in [
            "password: '{{$env.IMPORTED_PASSWORD}}'",
            "api_key: '{{$env.IMPORTED_API_KEY}}'",
            "username: USERNAME",
            "label: ci",
            // One variable for each credential: the second key under the same header is
            // another key, and a place that reads a name of its own keeps it.
            "first: '{{$env.IMPORTED_X_API_KEY}}'",
            "second: '{{$env.IMPORTED_X_API_KEY_2}}'",
            "token: '{{$env.IMPORTED_TOKEN}}'",
        ] {
            assert!(file.contains(said), "the file does not say `{said}`:\n{file}");
        }
        assert!(
            !file.contains("IMPORTED9-1a2b3c4d5e") && !file.contains("OTHERKEY-6f7a8b9c0d"),
            "{file}"
        );
        let parsed = crate::scenario::parse_requests(&file, std::path::Path::new("calls.yaml"), "calls.yaml").unwrap();
        assert_eq!(parsed.len(), requests.len());
        // Made again on what it made, the pass changes nothing.
        let mut again = requests.clone();
        assert_eq!(leave_out_everywhere(&mut again), None);
        assert_eq!(again, requests);
    }

    /// F11, text that names a credential in its own way and is not well formed: a quotation
    /// or an element that is never closed, and a name, a colon and a bare value. The value is
    /// left out; a word after a colon in prose is not one.
    #[test]
    fn a_credential_named_in_text_that_is_not_well_formed_is_left_out() {
        const SECRET: &str = "PLANTED-9z8y7x6w5v4u";
        for (carrier, content_type) in [
            (format!("\"password\":\"{SECRET}"), "text/plain"),
            (format!("<password>{SECRET}"), "application/xml"),
            (format!("{{\"q\":\"password: \\\"{SECRET}\"}}"), "application/json"),
            (format!("client_secret:{SECRET}"), "text/plain"),
            (format!("client_secret: {SECRET}"), "text/plain"),
        ] {
            let curl = format!("curl http://api.example.test/b -H 'Content-Type: {content_type}' --data-raw '{carrier}'");
            let (requests, notes) = from_curl(&curl).unwrap();
            let all = everything(&requests, &notes, "calls.sh");
            assert!(!all.contains(SECRET), "`{carrier}`: the value was imported:\n{all}");
            assert!(
                all.contains("{{$env.IMPORTED_"),
                "`{carrier}`: nothing stands where it stood:\n{all}"
            );
        }
        for header in [format!("X-Custom: é token=\"{SECRET}"), format!("X-Odd: password:{SECRET}")] {
            let (requests, notes) = from_curl(&format!("curl http://api.example.test/h -H '{header}'")).unwrap();
            let all = everything(&requests, &notes, "calls.sh");
            assert!(!all.contains(SECRET), "`{header}`: the value was imported:\n{all}");
        }
        // Prose is prose.
        let (requests, notes) = from_curl(
            r#"curl http://api.example.test/n -H 'Content-Type: application/json' -d '{"note":"password: required, token: see the wiki, secret: none"}'"#,
        )
        .unwrap();
        let file = write(requests, "calls.sh", notes).requests_yaml.unwrap();
        assert!(
            file.contains("note: 'password: required, token: see the wiki, secret: none'"),
            "{file}"
        );
    }

    /// F11: a recording carries a credential in the query string, in a header no list names,
    /// in a body, in the URL. None of the values is in anything the import writes or says;
    /// each request that carried one is marked and says what was left out; the note names each
    /// and where to supply it. The same for curl, for `curl -G -d`, and for HAR.
    #[test]
    fn a_recordings_credentials_are_left_out_wherever_they_sit() {
        let curl = r#"
curl 'https://api.example.test/v1/orders?api_key=QKEY-1a2b3c4d5e6f&limit=2'
curl 'https://api.example.test/v1/positions?access_token=QTOKEN-2b3c4d5e6f7a'
curl 'https://api.example.test/v1/reports?auth=QAUTH-3c4d5e6f7a8b&sid=QSID-4d5e6f7a8b9c'
curl https://api.example.test/v1/groups -H 'X-Auth: XAUTH-5e6f7a8b9c0d' -H 'Token: HTOKEN-6f7a8b9c0d1e' -H 'X-Tenant: acme'
curl -X POST https://api.example.test/v1/login -H 'Content-Type: application/json' -d '{"username": "admin", "password": "BODYPASS-7a8b9c0d1e2f", "remember": true}'
curl -X POST https://api.example.test/v1/token -d 'grant_type=password&username=admin&password=FORMPASS-8b9c0d1e2f3a'
curl https://ci:URLPASS-9c0d1e2f3a4b@api.example.test/v1/me
"#;
        let get = r#"
curl -G https://api.example.test/v1/orders -d api_key=QKEY-1a2b3c4d5e6f -d limit=2
curl --get 'https://api.example.test/v1/positions' --data-urlencode 'access_token=QTOKEN-2b3c4d5e6f7a'
curl -G https://api.example.test/v1/reports -d 'auth=QAUTH-3c4d5e6f7a8b&sid=QSID-4d5e6f7a8b9c'
"#;
        let recording = har(json!([
            entry("GET", "https://api.example.test/v1/orders?api_key=QKEY-1a2b3c4d5e6f&limit=2", None, 200, json!({})),
            entry("GET", "https://api.example.test/v1/positions?access_token=QTOKEN-2b3c4d5e6f7a", None, 200, json!({})),
            entry("GET", "https://api.example.test/v1/reports?auth=QAUTH-3c4d5e6f7a8b&sid=QSID-4d5e6f7a8b9c", None, 200, json!({})),
            {"request": {"method": "GET", "url": "https://api.example.test/v1/groups", "headers": [
                {"name": "X-Auth", "value": "XAUTH-5e6f7a8b9c0d"}, {"name": "Token", "value": "HTOKEN-6f7a8b9c0d1e"}, {"name": "X-Tenant", "value": "acme"}]},
             "response": {"status": 200, "content": {"mimeType": "application/json", "text": "{}"}}},
            entry("POST", "https://api.example.test/v1/login", Some(json!({"username": "admin", "password": "BODYPASS-7a8b9c0d1e2f", "remember": true})), 200, json!({})),
            {"request": {"method": "POST", "url": "https://api.example.test/v1/token", "headers": [],
                "postData": {"mimeType": "application/x-www-form-urlencoded", "text": "grant_type=password&username=admin&password=FORMPASS-8b9c0d1e2f3a"}},
             "response": {"status": 200, "content": {"mimeType": "application/json", "text": "{}"}}},
            entry("GET", "https://ci:URLPASS-9c0d1e2f3a4b@api.example.test/v1/me", None, 200, json!({})),
        ]));
        for (source, (requests, notes), carriers) in [
            ("curl", from_curl(curl).unwrap(), &CARRIERS[..]),
            ("curl -G", from_curl(get).unwrap(), &CARRIERS[..4]),
            ("HAR", from_har(&recording, None).unwrap(), &CARRIERS[..]),
        ] {
            let all = everything(&requests, &notes, "calls");
            for (carrier, secret) in carriers {
                assert!(
                    !all.contains(secret),
                    "{source}: {carrier}: `{secret}` is in what the import wrote or said:\n{all}"
                );
            }
            // Every request that carried a credential is marked and says what was left out.
            for request in &requests {
                assert!(request.credentialed, "{source}: {} is not marked", request.name);
                assert!(!request.left_out.is_empty(), "{source}: {}", request.name);
            }
            let note = notes
                .iter()
                .find(|n| n.contains("credentials were not imported"))
                .unwrap_or_else(|| panic!("{source}: {notes:?}"));
            for named in ["query api_key", "query access_token", "query auth", "query sid"] {
                assert!(note.contains(named), "{source}: the note does not name {named}: {note}");
            }
            assert!(note.contains("environments.<name>.query"), "{source}: {note}");
            if source != "curl -G" {
                for named in ["x-auth", "token", "body password", "url user and password", "IMPORTED_"] {
                    assert!(note.contains(named), "{source}: the note does not name {named}: {note}");
                }
            }
            // What is not a credential is still there.
            assert!(all.contains("limit: '2'"), "{source}: {all}");
            // The file says what is true of it.
            let file = write(requests.clone(), "calls", notes.clone()).requests_yaml.unwrap();
            assert!(
                file.contains("Credentials in the recording were left out on purpose"),
                "{source}: {file}"
            );
            let said = file
                .lines()
                .find(|line| line.contains("Recorded with credentials that were left out"))
                .unwrap_or_default();
            assert!(said.contains("query parameter `api_key`"), "{source}: {file}");
            // And it is a file Parity reads.
            let parsed = crate::scenario::parse_requests(&file, std::path::Path::new("calls.yaml"), "calls.yaml").unwrap();
            assert_eq!(parsed.len(), requests.len());
            assert!(
                parsed.iter().all(|scenario| scenario.secured),
                "{source}: every one of these is marked"
            );
        }
    }

    /// F11: a body keeps its shape. The member is still there, and holds a reference to the
    /// environment in place of the recorded value; a sign-in is still a sign-in.
    #[test]
    fn a_secret_in_a_body_is_replaced_not_removed() {
        let (requests, _) = from_curl(
            r#"curl -X POST https://api.example.test/login -H 'Content-Type: application/json' -d '{"username": "admin", "password": "hunter2-hunter2", "profile": {"api_key": "k-123456789", "plan": "team"}, "codes": [{"token": "t-1"}], "remember": true, "secret": null}'
curl -X POST https://api.example.test/token -d 'grant_type=password&username=ad%40min&client_secret=cs-123&password=pw+1'"#,
        )
        .unwrap();
        assert_eq!(
            requests[0].body,
            Some(json!({
                "username": "admin",
                "password": "{{$env.IMPORTED_PASSWORD}}",
                "profile": {"api_key": "{{$env.IMPORTED_API_KEY}}", "plan": "team"},
                "codes": [{"token": "{{$env.IMPORTED_TOKEN}}"}],
                "remember": true,
                "secret": null,
            }))
        );
        assert_eq!(
            requests[1].body_text.as_deref(),
            Some("grant_type=password&username=ad%40min&client_secret={{$env.IMPORTED_CLIENT_SECRET}}&password={{$env.IMPORTED_PASSWORD}}")
        );
        assert!(
            requests[0]
                .left_out
                .contains(&"body member `password` (read from $IMPORTED_PASSWORD)".to_string()),
            "{:?}",
            requests[0].left_out
        );
        // The hosted workspace's own token is never what a body reads.
        assert!(!format!("{requests:?}").contains("PARITY_TOKEN"));
    }

    /// F11, the controls: parameters that are named a little like credentials and are request
    /// data stay exactly as recorded, and a recording with no credential is not told it had one.
    #[test]
    fn what_is_not_a_credential_is_imported_as_recorded() {
        let (requests, notes) = from_curl(
            r#"curl 'https://api.example.test/v1/orders?limit=5&page_token=p2&sort_key=created&code=TEN&next_token=n3' -H 'Idempotency-Key: idem-1' -H 'X-Tenant: acme'
curl -X POST https://api.example.test/v1/discounts -H 'Content-Type: application/json' -d '{"code": "TEN", "token_count": 3, "keyboard": "qwerty"}'"#,
        )
        .unwrap();
        assert_eq!(
            requests[0].query,
            vec![
                ("limit".to_string(), "5".to_string()),
                ("page_token".to_string(), "p2".to_string()),
                ("sort_key".to_string(), "created".to_string()),
                ("code".to_string(), "TEN".to_string()),
                ("next_token".to_string(), "n3".to_string()),
            ]
        );
        assert_eq!(
            requests[0].headers,
            vec![
                ("Idempotency-Key".to_string(), "idem-1".to_string()),
                ("X-Tenant".to_string(), "acme".to_string())
            ]
        );
        assert_eq!(
            requests[1].body,
            Some(json!({"code": "TEN", "token_count": 3, "keyboard": "qwerty"}))
        );
        assert!(requests.iter().all(|r| !r.credentialed && r.left_out.is_empty()), "{requests:?}");
        assert!(notes.iter().all(|n| !n.contains("credentials")), "{notes:?}");
        let file = write(requests, "calls.sh", notes).requests_yaml.unwrap();
        assert!(
            !file.to_lowercase().contains("credential"),
            "the file says nothing about credentials it never saw:\n{file}"
        );
        assert!(!file.contains("description"), "{file}");
    }

    /// F55: an option the importer does not act on still has its value. The value is not the
    /// URL, is not a host, and is not repeated in any note; the real address is still found.
    #[test]
    fn the_value_of_a_curl_option_is_never_taken_for_the_address_or_repeated() {
        let text = r#"
curl --proxy-user puser:PROXYPASS-1a2b3c4d5e https://api.example.test/v1/a
curl --oauth2-bearer OAUTHTOKEN-2b3c4d5e6f https://api.example.test/v1/b
curl -U puser:PROXYPASS2-3c4d5e6f7a -E client.pem:CERTPASS-4d5e6f7a8b api.example.test/v1/c
curl --some-new-option NEWVALUE-5e6f7a8b9c https://api.example.test/v1/d
curl --pass KEYPASS-6f7a8b9c0d --tlspassword TLSPASS-7a8b9c0d1e 'https://api.example.test/v1/e'
curl --compressed --location -sS localhost:8080/v1/f
curl -uadmin:ATTACHED-8b9c0d1e2f https://api.example.test/v1/g
curl --some-new-option ONLYVALUE-9c0d1e2f3a
curl -K ONLYCONFIG-0d1e2f3a4b
"#;
        let (requests, notes) = from_curl(text).unwrap();
        let paths: Vec<&str> = requests.iter().map(|r| r.path.as_str()).collect();
        assert_eq!(paths, ["/v1/a", "/v1/b", "/v1/c", "/v1/d", "/v1/e", "/v1/f", "/v1/g"], "{notes:?}");
        let all = everything(&requests, &notes, "calls.sh");
        for secret in [
            "PROXYPASS-1a2b3c4d5e",
            "OAUTHTOKEN-2b3c4d5e6f",
            "PROXYPASS2-3c4d5e6f7a",
            "CERTPASS-4d5e6f7a8b",
            "NEWVALUE-5e6f7a8b9c",
            "KEYPASS-6f7a8b9c0d",
            "TLSPASS-7a8b9c0d1e",
            "ATTACHED-8b9c0d1e2f",
            "ONLYVALUE-9c0d1e2f3a",
            "ONLYCONFIG-0d1e2f3a4b",
            "puser",
        ] {
            assert!(!all.contains(secret), "`{secret}` is in what the import wrote or said:\n{all}");
        }
        // The commands address two hosts, and only hosts are called hosts.
        assert!(
            notes.iter().any(|n| n.contains("2 hosts (api.example.test, localhost:8080)")),
            "{notes:?}"
        );
        assert_eq!(notes.iter().filter(|n| n.contains("has no URL")).count(), 2, "{notes:?}");
        // The options that carry a credential mark the request, and are named.
        for index in [0, 1, 2, 4, 6] {
            assert!(requests[index].credentialed, "{}", requests[index].name);
        }
        assert!(!requests[3].credentialed && !requests[5].credentialed);
        let note = notes.iter().find(|n| n.contains("credentials were not imported")).unwrap();
        for named in ["--proxy-user", "--oauth2-bearer", "--cert", "--pass", "--tlspassword", "-u"] {
            assert!(note.contains(named), "{named}: {note}");
        }
    }

    /// A recording is data. A value in it that reads as a template is written so that it is
    /// sent as the text it is: it does not read the process environment, and it does not make
    /// the file unreadable for naming a variable nobody defines.
    #[test]
    fn a_recorded_value_is_never_a_template() {
        let (requests, notes) = from_curl(
            r#"curl -X POST 'https://api.example.test/v1/notes?q={{$env.HOME}}' -H 'X-Trace: {{$env.HOME}}' -H 'Content-Type: application/json' -d '{"text": "hello {{name}}", "home": "{{$env.HOME}}"}'"#,
        )
        .unwrap();
        let file = write(requests, "calls.sh", notes).requests_yaml.unwrap();
        let scenarios = crate::scenario::parse_requests(&file, std::path::Path::new("calls.yaml"), "calls.yaml").unwrap();
        assert!(scenarios[0].undefined_variables(&[]).is_empty(), "{file}");
        let request = &scenarios[0].steps[0].request;
        let vars = crate::template::Vars::new();
        let context = crate::template::TemplateContext::new(&vars, "r", 1, "now", "s");
        assert_eq!(context.render_json(&request.query[0].1).unwrap(), json!("{{$env.HOME}}"));
        assert_eq!(context.render(&request.headers[0].1).unwrap(), json!("{{$env.HOME}}"));
        match &request.body {
            crate::scenario::Body::Json(body) => {
                assert_eq!(
                    context.render_json(body).unwrap(),
                    json!({"text": "hello {{name}}", "home": "{{$env.HOME}}"})
                );
            }
            other => panic!("{other:?}"),
        }
    }

    fn har(entries: Value) -> String {
        json!({ "log": { "version": "1.2", "entries": entries } }).to_string()
    }

    fn entry(method: &str, url: &str, body: Option<Value>, status: u16, response: Value) -> Value {
        json!({
            "request": {
                "method": method,
                "url": url,
                "headers": [
                    { "name": "Cookie", "value": "session=abcdef123456" },
                    { "name": "Authorization", "value": "Bearer recorded-secret" },
                    { "name": "User-Agent", "value": "Mozilla/5.0" },
                    { "name": "X-Client-Version", "value": "7" }
                ],
                "postData": body.map(|b| json!({ "mimeType": "application/json", "text": b.to_string() })),
            },
            "response": { "status": status, "content": { "mimeType": "application/json", "text": response.to_string() } }
        })
    }

    #[test]
    fn a_recording_becomes_requests_and_workflows_that_use_their_own_identifiers() {
        let text = har(json!([
            { "request": { "method": "GET", "url": "https://app.example.test/main.js", "headers": [] }, "response": { "status": 200, "content": { "mimeType": "application/javascript" } } },
            entry("GET", "https://api.example.test/products?limit=5", None, 200, json!({"items": []})),
            entry("GET", "https://api.example.test/products?limit=5", None, 200, json!({"items": []})),
            entry("POST", "https://api.example.test/orders", Some(json!({"sku": "BOOK-1"})), 201, json!({"id": "ord_7f3a91", "status": "pending"})),
            entry("POST", "https://api.example.test/orders/ord_7f3a91/discount", Some(json!({"code": "TEN"})), 200, json!({"applied": true})),
            entry("GET", "https://api.example.test/orders/ord_7f3a91", None, 200, json!({"id": "ord_7f3a91"})),
            entry("GET", "https://telemetry.example.test/v1/ping", None, 200, json!({"ok": true})),
        ]));
        let (requests, notes) = from_har(&text, None).unwrap();
        assert_eq!(
            requests.len(),
            4,
            "the script, the duplicate and the other host are left out: {requests:?}"
        );
        assert!(requests
            .iter()
            .all(|r| r.headers == vec![("X-Client-Version".to_string(), "7".to_string())]));
        let out = write(requests, "session.har", notes);
        assert_eq!((out.requests, out.workflows), (1, 1));
        let workflows = out.workflows_yaml.unwrap();
        assert!(
            !workflows.contains("ord_7f3a91"),
            "a recorded identifier must not be replayed:\n{workflows}"
        );
        assert!(
            workflows.contains("/orders/{{id_1}}/discount") && workflows.contains("/orders/{{id_1}}"),
            "{workflows}"
        );
        // The files are ones Parity reads.
        let parsed = crate::scenario::parse_workflows(&workflows, std::path::Path::new("w.yaml"), "w.yaml").unwrap();
        assert_eq!(parsed[0].steps.len(), 3);
        assert_eq!(parsed[0].state_verified(), Some(true));
        let requests = crate::scenario::parse_requests(&out.requests_yaml.unwrap(), std::path::Path::new("r.yaml"), "r.yaml").unwrap();
        assert_eq!(requests.len(), 1);
        for secret in ["recorded-secret", "abcdef123456"] {
            assert!(!workflows.contains(secret));
        }
        assert!(out.notes.iter().any(|n| n.contains("credentials were not imported")));
        assert!(out.notes.iter().any(|n| n.contains("2 hosts")), "{:?}", out.notes);
    }

    #[test]
    fn swagger_2_is_converted_to_what_the_generator_reads() {
        let swagger: Value = serde_yaml_ng::from_str(
            r##"
swagger: "2.0"
info: { title: Inventory, version: "1" }
basePath: /api/v1
paths:
  /items:
    post:
      parameters:
        - in: body
          name: body
          required: true
          schema: { $ref: "#/definitions/Item" }
      responses:
        "201": { description: created, schema: { $ref: "#/definitions/Item" } }
  /items/{itemId}:
    parameters:
      - { name: itemId, in: path, required: true, type: string }
    get:
      parameters:
        - { name: expand, in: query, type: string, enum: [stock, none] }
      responses:
        "200": { description: ok, schema: { $ref: "#/definitions/Item" } }
definitions:
  Item:
    type: object
    required: [name]
    properties:
      id: { type: string }
      name: { type: string, example: Widget }
      quantity: { type: integer, minimum: 0, example: 3 }
"##,
        )
        .unwrap();
        let converted = swagger2_to_openapi3(swagger).unwrap();
        let scenarios = super::super::openapi::generate(
            &converted,
            "swagger.yaml",
            &crate::config::Generation::default(),
            &super::super::openapi::Filter::default(),
            &[],
        )
        .unwrap();
        let ids: Vec<&str> = scenarios.iter().map(|s| s.id.as_str()).collect();
        assert!(ids.contains(&"openapi:POST /api/v1/items#valid"), "{ids:?}");
        assert!(
            ids.contains(&"openapi:GET /api/v1/items/{itemId}#invalid_enum:query.expand"),
            "{ids:?}"
        );
        let read = scenarios
            .iter()
            .find(|s| s.id == "openapi:GET /api/v1/items/{itemId}#valid")
            .unwrap();
        assert_eq!(read.setup.len(), 1, "the item is created first");
        match &read.setup[0].request.body {
            crate::scenario::Body::Json(body) => assert_eq!((&body["name"], &body["quantity"]), (&json!("Widget"), &json!(3))),
            other => panic!("{other:?}"),
        }
    }
}
