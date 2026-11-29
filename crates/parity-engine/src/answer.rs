//! What an answer is, measured against what its operation promises.
//!
//! One classification, applied to each environment's answer on its own. Everything that
//! decides whether two equal answers are a success goes through it, whatever the scenario
//! came from: a description, a recording, cURL commands, a collection, a file written by
//! hand.
//!
//! Invariants:
//!
//! * An answer is a success only if it has the substance the operation promises. A status
//!   below 400 is not that: a redirect, an empty body where content is promised, a web page
//!   where an API answer is expected and an error document sent with status 200 are not
//!   successes.
//! * Only what a source knows is used: the responses a description declares, the kind of
//!   answer a recording saw, the `Accept` header a request gives itself. No word in a body
//!   and no name in an address is looked at.
//! * A web page is an operation's answer only where something names a page: an HTML media
//!   type in the description, in the recording, or first in the request's own `Accept`
//!   header; or a description that gives the answer as content of any type (`*/*`, `text/*`)
//!   that is not a document. A range in a request's `Accept` header names none: it is what
//!   clients send when they state no preference.
//! * A status the step's author named with `expect` settles what turns on the status alone
//!   (a redirect, an answer without content). It says nothing about content: a page under a
//!   named status is still a page.
//! * What was not compared is not what matched. A `HEAD` answer, and content the step's own
//!   `compare` rules leave out, matched on the status, and a match on a status is never a
//!   success: not where the step names that status either. A server that knows nothing of
//!   the operation and answers with that status matches as well. Only a header that was
//!   compared makes such a step more than its status.
//! * The classification never decides whether two answers are equal. It is applied to
//!   answers that already compared equal, and says what that equality is worth.
//! * An answer that something names as the operation's own is never evidence that an
//!   environment does not serve the operation: a page the request asks for, a "not found" the
//!   step expects, a redirect the description declares ([`unserved`]).

use crate::diff::{Observed, ObservedBody};
use serde_json::Value;

/// Where what is known about an operation's answers comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Origin {
    /// Nothing is known: a request written by hand, a cURL command, a collection.
    #[default]
    Nothing,
    /// An API description declares the operation's responses.
    Description,
    /// A recording saw one answer to this request.
    Recording,
}

/// The statuses one known answer covers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Statuses {
    /// One status code.
    Code(u16),
    /// A class of statuses, as `2XX` in a description: the hundreds digit.
    Class(u16),
    /// A description's `default`: whatever is not declared otherwise.
    Default,
}

/// One answer a source knows the operation gives. Its kind, never its values.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Promised {
    pub statuses: Statuses,
    /// The answer is one JSON document.
    pub json: bool,
    /// The answer may also come without content, although JSON is named for it (a Swagger 2
    /// response without a schema, under `produces`).
    pub may_be_empty: bool,
    /// Media types named for the answer that are not one JSON document, lower-cased and
    /// without parameters. A range (`*/*`, `text/*`) is kept as written.
    pub other: Vec<String>,
    /// For a JSON object: the members its schema requires. Empty when it requires none, or
    /// when the schema is not that of one object.
    pub required: Vec<String>,
}

impl Promised {
    pub fn new(statuses: Statuses) -> Promised {
        Promised {
            statuses,
            json: false,
            may_be_empty: false,
            other: Vec::new(),
            required: Vec::new(),
        }
    }

    /// Nothing is named for the answer's content: it is an answer without content.
    fn without_content(&self) -> bool {
        !self.json && self.other.is_empty()
    }

    /// A media type that is not one JSON document is named for the answer, and `kind` is it.
    fn names(&self, kind: &str) -> bool {
        self.other.iter().any(|named| {
            named == kind
                || named == "*/*"
                || named
                    .strip_suffix("/*")
                    .is_some_and(|family| kind.split('/').next() == Some(family))
        })
    }

    /// A web page is named for the answer: an HTML media type by name, or a range that
    /// covers one (`*/*`, `text/*`). Only a description holds a range here, and only where
    /// its schema is not that of a document: it says the answer is content of any type, and
    /// a page is that. (What a recording saw is one type, never a range; and a range in a
    /// request's own `Accept` header is a client's default, which names nothing.)
    fn names_a_page(&self) -> bool {
        self.other.iter().any(|named| is_html(named) || named == "*/*" || named == "text/*")
    }
}

/// What the source of a step knows about the answers its operation gives.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Promise {
    pub origin: Origin,
    pub answers: Vec<Promised>,
    /// A description gives the schema of the JSON document that the first success it declares
    /// returns (201, 200, 202, `2XX`, `default`, in that order). That was all the engine read
    /// of a description's answers before it read every declared response, and one decision
    /// still turns on it so that no outcome it gave is changed: two web pages in answer to
    /// such an operation are not compared with each other, whether or not they are the same
    /// page. `false` for every other source.
    pub schema_of_first_success: bool,
}

impl Promise {
    /// What a recording saw: the status and the media type of the one answer it holds. Kept as
    /// the kind of answer to expect, never as a value to compare.
    pub fn recorded(status: Option<u16>, content_type: Option<&str>) -> Promise {
        let mut answers = Vec::new();
        // A recording saw one media type; a range in its place says that nothing was seen.
        let kind = content_type.map(essence).filter(|kind| !kind.is_empty() && !kind.contains('*'));
        match (status, kind) {
            // A recorded redirect: the same redirect is the answer to expect.
            (Some(status), _) if is_redirect(status) => answers.push(Promised::new(Statuses::Code(status))),
            (Some(200..=299) | None, Some(kind)) => {
                let mut promised = Promised::new(Statuses::Class(2));
                if is_json_document(&kind) {
                    promised.json = true;
                } else {
                    promised.other.push(kind);
                }
                answers.push(promised);
            }
            _ => {}
        }
        Promise {
            origin: if answers.is_empty() { Origin::Nothing } else { Origin::Recording },
            answers,
            schema_of_first_success: false,
        }
    }

    /// What is known for an answer with this status: the entry for the code itself, then for
    /// its class, then `default`. A `default` beside declared successes describes the
    /// failures, so it says nothing about a success that is not declared.
    pub fn for_status(&self, status: u16) -> Option<&Promised> {
        let find = |wanted: Statuses| self.answers.iter().find(|answer| answer.statuses == wanted);
        find(Statuses::Code(status))
            .or_else(|| find(Statuses::Class(status / 100)))
            .or_else(|| {
                if (200..300).contains(&status) && self.declares_a_success() {
                    None
                } else {
                    find(Statuses::Default)
                }
            })
    }

    fn declares_a_success(&self) -> bool {
        self.answers.iter().any(|answer| match answer.statuses {
            Statuses::Code(code) => (200..300).contains(&code),
            Statuses::Class(class) => class == 2,
            Statuses::Default => false,
        })
    }

    /// The status is named: by its code, or by its class in a description (`2XX`, `3XX`).
    /// `default` names nothing, and neither does the class a recorded answer stands for: a
    /// recording that saw a document did not see "no content".
    pub fn names(&self, status: u16) -> bool {
        self.answers.iter().any(|answer| match answer.statuses {
            Statuses::Code(code) => code == status,
            Statuses::Class(class) => class == status / 100 && self.origin == Origin::Description,
            Statuses::Default => false,
        })
    }

    /// The answers the source gives for failures: a client or server error status, or
    /// `default` beside a declared success.
    fn failures(&self) -> impl Iterator<Item = &Promised> {
        let beside_success = self.declares_a_success();
        self.answers.iter().filter(move |answer| match answer.statuses {
            Statuses::Code(code) => code >= 400,
            Statuses::Class(class) => class >= 4,
            Statuses::Default => beside_success,
        })
    }
}

/// What a request asked for, and what is known about the answer.
#[derive(Debug, Clone, Copy)]
pub struct Asked<'a> {
    pub method: &'a str,
    /// The `Accept` header the scenario itself gives the request. `None` when it gives none
    /// and the request went out with the `Accept: application/json` every request gets.
    pub accept: Option<&'a str>,
    pub promise: &'a Promise,
    /// A header named for comparison (`comparison.headers`) is carried by both answers, so
    /// something of the answer besides its status was compared.
    pub headers_compared: bool,
    /// The content of the answer is compared. `false` when the step's `compare` rules leave
    /// the body out (`body: ignore`): what was not compared is not what matched.
    pub body_compared: bool,
    /// The step's `expect` names the status of this answer: its author said that this status
    /// is the behaviour under test.
    pub named: bool,
}

/// What one answer is. The order is from the most to the least of a success, and
/// [`worse`] relies on it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Answer {
    /// The substance the operation promises; or, where nothing is known, content that is not
    /// a web page sent in place of an API answer.
    Substantive,
    /// No content, where none is promised: 204 or 205 to a write or where the status is
    /// named, a status the description names without content, a write answered without one.
    /// Or an answer without content under a status the step itself names.
    NoContent,
    /// Nothing but a status was compared: a `HEAD` request with no header compared, content
    /// the step's own comparison leaves out (both whether or not the step names the status),
    /// a read answered without content where nothing says it has none, 304 that nothing
    /// names. Or a write acknowledged without the document promised for it.
    StatusOnly,
    /// A redirect nothing names as the operation's answer: not the description, not the
    /// recording, not the step.
    Redirect,
    /// A success status and no content, where content is promised.
    Hollow,
    /// A success status and content that is not the JSON document promised.
    NotJson,
    /// A success status and a web page, where an API answer is expected.
    Page,
    /// A success status and a document of the shape the description gives for failures, and
    /// not of the shape it gives for this status.
    ErrorDocument,
    /// 401 or 403.
    Refusal,
    /// Another client error.
    ClientError,
    /// A server error.
    ServerError,
}

impl Answer {
    /// A success status whose content is not what the operation gives: the request did not
    /// reach the operation.
    pub fn not_the_operation(self) -> bool {
        matches!(self, Answer::Hollow | Answer::NotJson | Answer::Page)
    }
}

/// The lesser success of two answers.
pub fn worse(one: Answer, other: Answer) -> Answer {
    one.max(other)
}

/// On what an answer was measured.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Basis {
    /// The description names JSON for the status that was answered.
    Description,
    /// The recording the request was imported from saw JSON.
    Recording,
    /// A description names the operation's answers, and none of them is this: the status is
    /// not named, or is named without JSON.
    Undescribed,
    /// Nothing is known about the answer but the `Accept` header the request gives itself.
    Accept,
    /// Nothing is known. The request went out asking for JSON, as every request does that
    /// names nothing else.
    Nothing,
}

impl Basis {
    /// JSON is promised by a source that knows the operation, not merely asked for.
    pub fn promised(self) -> bool {
        matches!(self, Basis::Description | Basis::Recording)
    }
}

/// What an answer with this status is measured against.
pub fn basis(asked: &Asked<'_>, status: u16) -> Basis {
    match asked.promise.for_status(status) {
        Some(promised) if promised.json => match asked.promise.origin {
            Origin::Recording => Basis::Recording,
            _ => Basis::Description,
        },
        _ if asked.promise.origin == Origin::Description => Basis::Undescribed,
        _ if asked.accept.is_some() => Basis::Accept,
        _ => Basis::Nothing,
    }
}

fn is_redirect(status: u16) -> bool {
    (300..400).contains(&status) && status != 304
}

/// A media type without its parameters, lower-cased.
pub fn essence(media: &str) -> String {
    media.split(';').next().unwrap_or_default().trim().to_ascii_lowercase()
}

/// A media type without its parameters, in the letters it was sent in: what a message shows.
/// A header is text an environment chose. Shown as it was sent, a value the run withholds is
/// recognised in it and withheld; put into other letters first, it would not be.
pub fn as_sent(media: &str) -> String {
    media.split(';').next().unwrap_or_default().trim().to_string()
}

/// One JSON document. A stream of documents (`application/x-ndjson`, `application/json-seq`)
/// is not one.
pub fn is_json_document(media: &str) -> bool {
    let kind = essence(media);
    kind.contains("json")
        && !["ndjson", "jsonl", "json-seq", "jsonlines", "stream+json", "json-stream"]
            .iter()
            .any(|stream| kind.contains(stream))
}

fn is_html(media: &str) -> bool {
    let kind = essence(media);
    kind == "text/html" || kind == "application/xhtml+xml"
}

/// The weight an `Accept` header gives one of its entries: its `q` parameter, 1 when it has
/// none, 0 when it has one that cannot be read.
fn weight(entry: &str) -> f32 {
    entry
        .split(';')
        .skip(1)
        .find_map(|parameter| {
            let (name, value) = parameter.split_once('=')?;
            name.trim()
                .eq_ignore_ascii_case("q")
                .then(|| value.trim().parse::<f32>().ok().filter(|q| q.is_finite()).unwrap_or(0.0))
        })
        .unwrap_or(1.0)
        .clamp(0.0, 1.0)
}

/// Whether an `Accept` header asks for a web page: it names an HTML media type itself, and
/// names no JSON media type it likes as much. A range (`*/*`, `text/*`) names nothing. It is
/// what a browser's scripts and HTTP libraries send when they state no preference
/// (`*/*`; `application/json, text/plain, */*`), and says nothing about what the request is
/// for.
pub(crate) fn asks_for_a_page(accept: &str) -> bool {
    let (mut page, mut json) = (0.0f32, 0.0f32);
    for entry in accept.split(',') {
        let kind = essence(entry);
        if is_html(&kind) {
            page = page.max(weight(entry));
        } else if kind.contains("json") {
            json = json.max(weight(entry));
        }
    }
    page > 0.0 && json < page
}

/// A web page: text sent as HTML, or text sent with no type or as plain text that opens as
/// an HTML document does. JSON sent under an HTML type is JSON, not a page.
fn is_page(observed: &Observed) -> bool {
    let ObservedBody::Text(text) = &observed.body else {
        return false;
    };
    let kind = observed.header("content-type").map(essence).unwrap_or_default();
    if kind.contains("html") {
        return true;
    }
    if !kind.is_empty() && kind != "text/plain" {
        return false;
    }
    let opening: String = text
        .trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
        .chars()
        .take(14)
        .collect::<String>()
        .to_ascii_lowercase();
    opening.starts_with("<!doctype html") || opening.starts_with("<html")
}

/// What a web page looks like in answer to `HEAD`: a success status that announces HTML, and
/// no content, as no answer to `HEAD` has any.
fn announces_a_page(observed: &Observed) -> bool {
    (200..300).contains(&observed.status) && observed.header("content-type").is_some_and(is_html)
}

/// Whether something names a web page as the answer with this status: the request's own
/// `Accept` header, or the description or the recording for that status. A status the step
/// names with `expect` does not: it says nothing about content.
fn page_is_named(asked: &Asked<'_>, status: u16) -> bool {
    let by_request = asked.accept.is_some_and(asks_for_a_page);
    let by_promise = asked
        .promise
        .for_status(status)
        .is_some_and(|promised| !promised.json && promised.names_a_page());
    by_request || by_promise
}

/// What a server answers a request it has no operation for: an address it does not know, a
/// method it does not take there, somewhere else to go, the page it shows for anything.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Unserved {
    /// 404.
    NotFound,
    /// 405.
    MethodNotAllowed,
    /// A redirect (not 304).
    Redirect,
    /// A success status and a web page; to `HEAD`, a success status that announces one.
    Page,
}

/// Whether an answer is of a kind a server gives a request it has no operation for, and if
/// so, whether something names that very answer as the operation's own (`true`): the step's
/// `expect` for a "not found" or a refusal of the method, the description, the recording or
/// the step for a redirect, the request's `Accept`, the description or the recording for a
/// page.
///
/// An answer that is named is what was asked for. It is no evidence that the environment
/// does not serve the operation, and none that it does: a server that serves nothing gives
/// the same "not found" to a request that expects one.
pub fn unserved(asked: &Asked<'_>, observed: &Observed) -> Option<(Unserved, bool)> {
    let status = observed.status;
    match status {
        404 => Some((Unserved::NotFound, asked.named)),
        405 => Some((Unserved::MethodNotAllowed, asked.named)),
        _ if is_redirect(status) => Some((Unserved::Redirect, asked.promise.names(status) || asked.named)),
        200..=299 => {
            let page = if asked.method.eq_ignore_ascii_case("HEAD") {
                announces_a_page(observed)
            } else {
                is_page(observed)
            };
            page.then(|| (Unserved::Page, page_is_named(asked, status)))
        }
        _ => None,
    }
}

/// Text that is one JSON document, whatever it was sent as. Neither a byte order mark
/// before it (RFC 8259 lets a reader ignore one) nor a guard some servers put before JSON so
/// that it cannot be run as a script is part of the document.
fn parses_as_json(text: &str) -> bool {
    let trimmed = text.trim_start_matches('\u{feff}').trim();
    let document = [")]}',", ")]}'", "while(1);", "for(;;);"]
        .iter()
        .find_map(|guard| trimmed.strip_prefix(guard))
        .unwrap_or(trimmed);
    serde_json::from_str::<Value>(document).is_ok()
}

/// Structural evidence that a document is the description's failure and not its success:
/// it has none of the members the answer for this status requires, and every member that an
/// answer the description gives for failures requires. Nothing is concluded where either
/// schema requires nothing.
fn is_error_document(promise: &Promise, declared: &Promised, document: &Value) -> bool {
    let Some(members) = document.as_object() else {
        return false;
    };
    if declared.required.is_empty() || declared.required.iter().any(|member| members.contains_key(member)) {
        return false;
    }
    promise
        .failures()
        .any(|failure| !failure.required.is_empty() && failure.required.iter().all(|member| members.contains_key(member)))
}

/// Classifies one answer.
pub fn classify(asked: &Asked<'_>, observed: &Observed) -> Answer {
    let status = observed.status;
    // An answer that has no content, under a status the step names, is the answer its author
    // said to expect: that it has none was observed, and compared.
    let status_alone = if asked.named { Answer::NoContent } else { Answer::StatusOnly };
    match status {
        200..=299 => {}
        // Not modified: the answer says the representation was not sent.
        304 => return status_alone,
        300..=399 => {
            return if asked.promise.names(status) || asked.named {
                Answer::Substantive
            } else {
                Answer::Redirect
            }
        }
        401 | 403 => return Answer::Refusal,
        400..=499 => return Answer::ClientError,
        500..=599 => return Answer::ServerError,
        _ => return status_alone,
    }
    // A `HEAD` answer never has content, whatever is declared for it: what it promises is
    // its headers. With none of them compared only the status was, and a status the step
    // names is still only a status: any server that answers with it matches.
    if asked.method.eq_ignore_ascii_case("HEAD") {
        return if asked.headers_compared {
            Answer::NoContent
        } else {
            Answer::StatusOnly
        };
    }
    let declared = asked.promise.for_status(status);
    let write = !crate::scenario::is_safe_method(asked.method);
    if matches!(observed.body, ObservedBody::Empty) {
        if status == 204 || status == 205 {
            // The status itself says there is no content. A read answered that way, where
            // nothing names the status, is not counted as a read of anything.
            return if asked.promise.names(status) || write {
                Answer::NoContent
            } else {
                status_alone
            };
        }
        return match declared {
            // A read is nothing but the document it returns: without it, nothing was read. A
            // write was acknowledged by its status, and what is missing is its answer. A
            // status the step names does not stand in for content its source promises.
            Some(promised) if promised.json && !promised.may_be_empty => {
                if write {
                    Answer::StatusOnly
                } else {
                    Answer::Hollow
                }
            }
            Some(promised) if promised.json || promised.without_content() => Answer::NoContent,
            // A different 2xx code cannot supply a success contract the description did not
            // give it. Preserve the status match, including an author's explicit expectation.
            None if asked.promise.origin == Origin::Description && asked.promise.declares_a_success() => status_alone,
            _ if write => Answer::NoContent,
            _ => status_alone,
        };
    }
    match of_content(asked, observed, declared) {
        // Content the step's own comparison leaves out was not compared, so it is not what
        // matched: the status is, unless a header was compared as well, and that is so
        // whether or not the step names the status. What the content is (a page, not the
        // JSON promised) does not depend on whether it was compared.
        Answer::Substantive if !asked.body_compared && !asked.headers_compared => Answer::StatusOnly,
        class => class,
    }
}

/// What the content of an answer with a success status is, measured against what is known.
fn of_content(asked: &Asked<'_>, observed: &Observed, declared: Option<&Promised>) -> Answer {
    if is_page(observed) {
        // A status the step names says nothing about content: a page is a page under it.
        return if page_is_named(asked, observed.status) {
            Answer::Substantive
        } else {
            Answer::Page
        };
    }
    let Some(promised) = declared.filter(|promised| promised.json) else {
        return Answer::Substantive;
    };
    let sent_as = observed.header("content-type").map(essence).unwrap_or_default();
    match &observed.body {
        ObservedBody::Json(document) if is_error_document(asked.promise, promised, document) => Answer::ErrorDocument,
        ObservedBody::Json(_) => Answer::Substantive,
        ObservedBody::Text(text) if parses_as_json(text) => Answer::Substantive,
        // The description names another media type as well, and that is what was sent.
        _ if promised.names(&sent_as) => Answer::Substantive,
        _ => Answer::NotJson,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn observed(status: u16, content_type: Option<&str>, body: &[u8]) -> Observed {
        let headers: Vec<(String, String)> = content_type
            .into_iter()
            .map(|kind| ("content-type".to_string(), kind.to_string()))
            .collect();
        let kind = content_type.unwrap_or_default().to_ascii_lowercase();
        let body = if body.is_empty() {
            ObservedBody::Empty
        } else {
            match std::str::from_utf8(body) {
                Ok(text) => {
                    let looks = kind.contains("json") || matches!(text.trim_start().as_bytes().first(), Some(b'{') | Some(b'['));
                    match looks.then(|| serde_json::from_str::<Value>(text).ok()).flatten() {
                        Some(document) => ObservedBody::Json(document),
                        None => ObservedBody::Text(text.to_string()),
                    }
                }
                Err(_) => ObservedBody::Binary(body.len(), "hash".to_string()),
            }
        };
        Observed { status, headers, body }
    }

    fn json_at(statuses: Statuses) -> Promised {
        Promised {
            json: true,
            ..Promised::new(statuses)
        }
    }

    fn described(answers: Vec<Promised>) -> Promise {
        Promise {
            origin: Origin::Description,
            answers,
            schema_of_first_success: false,
        }
    }

    const PAGE: &[u8] = b"<!doctype html><title>App</title><div id=app></div>";

    /// The whole classification, one line per kind of answer: what was asked, what is known,
    /// what came back, what it is.
    #[test]
    fn every_kind_of_answer_has_one_class() {
        let nothing = Promise::default();
        let json_200 = described(vec![json_at(Statuses::Code(200))]);
        let json_2xx = described(vec![json_at(Statuses::Class(2))]);
        let json_default_only = described(vec![json_at(Statuses::Default)]);
        let no_content_204_beside_default = described(vec![Promised::new(Statuses::Code(204)), json_at(Statuses::Default)]);
        let bodiless_200 = described(vec![Promised::new(Statuses::Code(200))]);
        let json_201 = described(vec![json_at(Statuses::Code(201))]);
        let bodiless_201_beside_json_200 = described(vec![Promised::new(Statuses::Code(201)), json_at(Statuses::Code(200))]);
        let html_200 = described(vec![Promised {
            other: vec!["text/html".to_string()],
            ..Promised::new(Statuses::Code(200))
        }]);
        let json_and_html_200 = described(vec![Promised {
            json: true,
            other: vec!["text/html".to_string()],
            ..Promised::new(Statuses::Code(200))
        }]);
        let json_and_csv_200 = described(vec![Promised {
            json: true,
            other: vec!["text/csv".to_string()],
            ..Promised::new(Statuses::Code(200))
        }]);
        let anything_200 = described(vec![Promised {
            other: vec!["*/*".to_string()],
            ..Promised::new(Statuses::Code(200))
        }]);
        let any_text_200 = described(vec![Promised {
            other: vec!["text/*".to_string()],
            ..Promised::new(Statuses::Code(200))
        }]);
        let stream_200 = described(vec![Promised {
            other: vec!["application/x-ndjson".to_string()],
            ..Promised::new(Statuses::Code(200))
        }]);
        let json_if_any_200 = described(vec![Promised {
            json: true,
            may_be_empty: true,
            ..Promised::new(Statuses::Code(200))
        }]);
        let redirect_302 = described(vec![Promised::new(Statuses::Code(302))]);
        let redirect_3xx = described(vec![Promised::new(Statuses::Class(3))]);
        let shaped = described(vec![
            Promised {
                json: true,
                required: vec!["id".to_string(), "name".to_string()],
                ..Promised::new(Statuses::Code(200))
            },
            Promised {
                json: true,
                required: vec!["code".to_string(), "message".to_string()],
                ..Promised::new(Statuses::Default)
            },
        ]);
        let recorded_json = Promise::recorded(Some(200), Some("application/json; charset=utf-8"));
        let recorded_page = Promise::recorded(Some(200), Some("text/html"));
        let recorded_redirect = Promise::recorded(Some(302), None);
        let recorded_anything = Promise::recorded(Some(200), Some("*/*"));

        // (what the case is, method, own Accept, headers compared, what is known, status, content type, body, the class)
        // One row a line: it is read as a table.
        #[rustfmt::skip]
        #[allow(clippy::type_complexity)]
        let table: Vec<(&str, &str, Option<&str>, bool, &Promise, u16, Option<&str>, &[u8], Answer)> = vec![
            // ── a substantive answer, as promised ──
            ("a document where JSON is described", "GET", None, false, &json_200, 200, Some("application/json"), br#"{"id":1}"#, Answer::Substantive),
            ("an empty object is a document", "GET", None, false, &json_200, 200, Some("application/json"), b"{}", Answer::Substantive),
            ("an empty list is a document", "GET", None, false, &json_200, 200, Some("application/json"), b"[]", Answer::Substantive),
            ("null is a document", "GET", None, false, &json_200, 200, Some("application/json"), b"null", Answer::Substantive),
            ("a number sent as plain text is a document", "GET", None, false, &json_200, 200, Some("text/plain"), b"42", Answer::Substantive),
            ("a document behind a script guard", "GET", None, false, &json_200, 200, Some("application/json"), b")]}',\n{\"id\":1}", Answer::Substantive),
            ("a document behind a byte order mark", "GET", None, false, &json_200, 200, Some("application/json"), b"\xef\xbb\xbf{\"id\":1}", Answer::Substantive),
            ("a document behind a byte order mark, JSON recorded", "GET", None, false, &recorded_json, 200, Some("application/json; charset=utf-8"), b"\xef\xbb\xbf[1,2]", Answer::Substantive),
            ("JSON sent under an HTML type is JSON", "GET", None, false, &json_200, 200, Some("text/html"), br#"{"id":1}"#, Answer::Substantive),
            ("a document under a class of statuses", "POST", None, false, &json_2xx, 201, Some("application/json"), br#"{"id":1}"#, Answer::Substantive),
            ("a document under `default`, nothing else declared", "GET", None, false, &json_default_only, 200, Some("application/json"), br#"{"id":1}"#, Answer::Substantive),
            ("CSV, where the description names CSV beside JSON", "GET", None, false, &json_and_csv_200, 200, Some("text/csv"), b"id\n1\n", Answer::Substantive),
            ("a stream of documents is not held to be one", "GET", None, false, &stream_200, 200, Some("application/x-ndjson"), b"{\"id\":1}\n{\"id\":2}\n", Answer::Substantive),
            ("a page, where the description names a page", "GET", None, false, &html_200, 200, Some("text/html"), PAGE, Answer::Substantive),
            ("a page, where the description names any type", "GET", None, false, &anything_200, 200, Some("text/html"), PAGE, Answer::Substantive),
            ("a page, where the description names any text", "GET", None, false, &any_text_200, 200, Some("text/html"), PAGE, Answer::Substantive),
            ("a page, where the recording saw a page", "GET", None, false, &recorded_page, 200, Some("text/html; charset=utf-8"), PAGE, Answer::Substantive),
            ("a page, where the request itself asks for one", "GET", Some("text/html"), false, &nothing, 200, Some("text/html"), PAGE, Answer::Substantive),
            ("a page, where the request asks as a browser asks for a page", "GET", Some("text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8"), false, &nothing, 200, Some("text/html"), PAGE, Answer::Substantive),
            ("a page, where the request prefers a page to JSON", "GET", Some("text/html, application/json;q=0.9"), false, &nothing, 200, Some("text/html"), PAGE, Answer::Substantive),
            ("a page, where the request asks for XHTML", "GET", Some("application/xhtml+xml"), false, &nothing, 200, Some("application/xhtml+xml"), b"<html xmlns=\"http://www.w3.org/1999/xhtml\"></html>", Answer::Substantive),
            ("text, where nothing is known", "GET", None, false, &nothing, 200, Some("text/plain"), b"pong", Answer::Substantive),
            ("text, where the description names any type", "GET", None, false, &anything_200, 200, Some("text/plain"), b"pong", Answer::Substantive),
            ("text, where the description names any text", "GET", None, false, &any_text_200, 200, Some("text/csv"), b"id\n1\n", Answer::Substantive),
            ("a document, where nothing is known", "GET", None, false, &nothing, 200, Some("application/json"), br#"{"ok":true}"#, Answer::Substantive),
            ("bytes, where nothing is known", "GET", None, false, &nothing, 200, Some("application/pdf"), &[0xff, 0xfe, 0x00, 0x01], Answer::Substantive),
            ("a redirect the description names", "GET", None, false, &redirect_302, 302, None, b"", Answer::Substantive),
            ("a redirect in a class the description names", "GET", None, false, &redirect_3xx, 307, None, b"", Answer::Substantive),
            ("a redirect the recording saw", "POST", None, false, &recorded_redirect, 302, None, b"", Answer::Substantive),
            // ── no content, where none is promised ──
            ("204 to a write", "DELETE", None, false, &json_200, 204, None, b"", Answer::NoContent),
            ("204 where the description names it", "GET", None, false, &no_content_204_beside_default, 204, None, b"", Answer::NoContent),
            ("205 to a write", "PUT", None, false, &nothing, 205, None, b"", Answer::NoContent),
            ("an empty 200 the description names without content", "GET", None, false, &bodiless_200, 200, None, b"", Answer::NoContent),
            ("an empty 201 to a write, nothing known", "POST", None, false, &nothing, 201, None, b"", Answer::NoContent),
            ("an empty 200 to a write where 201 JSON is described", "POST", None, false, &json_201, 200, None, b"", Answer::StatusOnly),
            ("an empty 201 the description names without content", "POST", None, false, &bodiless_201_beside_json_200, 201, None, b"", Answer::NoContent),
            ("an empty answer where JSON is named and may be absent", "POST", None, false, &json_if_any_200, 200, Some("application/json"), b"", Answer::NoContent),
            ("HEAD, with a header compared", "HEAD", None, true, &nothing, 200, Some("application/pdf"), b"", Answer::NoContent),
            // ── nothing but a status to compare ──
            ("HEAD, no header compared", "HEAD", None, false, &nothing, 200, Some("application/pdf"), b"", Answer::StatusOnly),
            ("HEAD, though the description names the status without content", "HEAD", None, false, &bodiless_200, 200, None, b"", Answer::StatusOnly),
            ("204 to a read, not named", "GET", None, false, &json_200, 204, None, b"", Answer::StatusOnly),
            ("204 to a read, nothing known", "GET", None, false, &nothing, 204, None, b"", Answer::StatusOnly),
            ("204 to a read, where the recording saw a document", "GET", None, false, &recorded_json, 204, None, b"", Answer::StatusOnly),
            ("204 to a read, in a class the description names", "GET", None, false, &json_2xx, 204, None, b"", Answer::NoContent),
            ("an empty 200 to a read, nothing known", "GET", None, false, &nothing, 200, Some("text/html"), b"", Answer::StatusOnly),
            ("an empty 200 to a read, a status the description does not name", "GET", None, false, &no_content_204_beside_default, 200, None, b"", Answer::StatusOnly),
            ("an empty 201 to a write, where JSON is described for it", "POST", None, false, &json_2xx, 201, None, b"", Answer::StatusOnly),
            ("304", "GET", None, false, &json_200, 304, None, b"", Answer::StatusOnly),
            // ── a redirect nothing names ──
            ("302 where 200 is described", "GET", None, false, &json_200, 302, None, b"", Answer::Redirect),
            ("301 where nothing is known", "GET", None, false, &nothing, 301, Some("text/html"), b"<a href=\"/x/\">Moved</a>", Answer::Redirect),
            ("302 under `default` alone is not named", "GET", None, false, &json_default_only, 302, None, b"", Answer::Redirect),
            ("307 where the recording saw 200", "GET", None, false, &recorded_json, 307, None, b"", Answer::Redirect),
            // ── a success status without the content promised ──
            ("zero bytes sent as JSON, JSON described", "GET", None, false, &json_200, 200, Some("application/json"), b"", Answer::Hollow),
            ("zero bytes sent as HTML, JSON described", "GET", None, false, &json_200, 200, Some("text/html; charset=UTF-8"), b"", Answer::Hollow),
            ("zero bytes with no type, JSON described", "GET", None, false, &json_200, 200, None, b"", Answer::Hollow),
            ("zero bytes, JSON described under a class of statuses", "GET", None, false, &json_2xx, 200, None, b"", Answer::Hollow),
            ("zero bytes, JSON recorded", "GET", None, false, &recorded_json, 200, Some("application/json"), b"", Answer::Hollow),
            ("a document cut off", "GET", None, false, &json_200, 200, Some("application/json"), br#"{"id":1,"na"#, Answer::NotJson),
            ("words sent as JSON", "GET", None, false, &json_200, 200, Some("application/json"), b"Internal error", Answer::NotJson),
            ("plain text, JSON described", "GET", None, false, &json_200, 200, Some("text/plain"), b"maintenance", Answer::NotJson),
            ("bytes, JSON described", "GET", None, false, &json_200, 200, Some("application/octet-stream"), &[0xff, 0xfe, 0x00, 0x01], Answer::NotJson),
            ("plain text, JSON recorded", "GET", None, false, &recorded_json, 200, Some("text/plain"), b"maintenance", Answer::NotJson),
            ("text where JSON is named and may be absent", "GET", None, false, &json_if_any_200, 200, Some("text/plain"), b"maintenance", Answer::NotJson),
            // ── a web page where an API answer is expected ──
            ("a page, JSON described", "GET", None, false, &json_200, 200, Some("text/html; charset=utf-8"), PAGE, Answer::Page),
            ("a page, JSON described beside a page", "GET", None, false, &json_and_html_200, 200, Some("text/html"), PAGE, Answer::Page),
            ("a page, JSON described under another success", "GET", None, false, &bodiless_201_beside_json_200, 200, Some("text/html"), PAGE, Answer::Page),
            ("a page, the description names no content", "GET", None, false, &bodiless_200, 200, Some("text/html"), PAGE, Answer::Page),
            ("a page, a status the description does not name", "GET", None, false, &no_content_204_beside_default, 200, Some("text/html"), PAGE, Answer::Page),
            ("a page, JSON recorded", "GET", None, false, &recorded_json, 200, Some("text/html"), PAGE, Answer::Page),
            ("a page, nothing known", "GET", None, false, &nothing, 200, Some("text/html"), PAGE, Answer::Page),
            ("a page, the request itself asks for JSON", "GET", Some("application/json"), false, &nothing, 200, Some("text/html"), PAGE, Answer::Page),
            ("a page, the request refuses pages", "GET", Some("application/json, text/html;q=0"), false, &nothing, 200, Some("text/html"), PAGE, Answer::Page),
            // A range in a request's `Accept` header names no page: it is what clients send when
            // they state no preference. Nor does one written where a recording's type belongs.
            ("a page, a recording is said to have seen any type", "GET", None, false, &recorded_anything, 200, Some("text/html"), PAGE, Answer::Page),
            ("a page, the request accepts anything (a browser's script)", "GET", Some("*/*"), false, &nothing, 200, Some("text/html"), PAGE, Answer::Page),
            ("a page, the request accepts anything after JSON (an HTTP library)", "GET", Some("application/json, text/plain, */*"), false, &nothing, 200, Some("text/html"), PAGE, Answer::Page),
            ("a page, the request accepts anything, barely", "GET", Some("application/json, text/javascript, */*; q=0.01"), false, &nothing, 200, Some("text/html"), PAGE, Answer::Page),
            ("a page, the request accepts any text", "GET", Some("text/*"), false, &nothing, 200, Some("text/html"), PAGE, Answer::Page),
            ("a page, the request likes JSON as much as a page", "GET", Some("application/json, text/html"), false, &nothing, 200, Some("text/html"), PAGE, Answer::Page),
            ("a page, the request likes JSON more than a page", "GET", Some("text/html;q=0.8, application/vnd.api+json"), false, &nothing, 200, Some("text/html"), PAGE, Answer::Page),
            ("a page, the request's weight for a page cannot be read", "GET", Some("text/html;q=often"), false, &nothing, 200, Some("text/html"), PAGE, Answer::Page),
            ("a page, where the request accepts anything and JSON is recorded", "GET", Some("*/*"), false, &recorded_json, 200, Some("text/html"), PAGE, Answer::Page),
            ("a page sent as XHTML", "GET", None, false, &nothing, 200, Some("application/xhtml+xml"), b"<html xmlns=\"http://www.w3.org/1999/xhtml\"></html>", Answer::Page),
            ("a page sent with no type", "GET", None, false, &nothing, 200, None, PAGE, Answer::Page),
            ("a page sent as plain text", "GET", None, false, &nothing, 200, Some("text/plain"), b"\n  <HTML><body>Sign in</body></HTML>", Answer::Page),
            ("a page to a write", "POST", None, false, &nothing, 200, Some("text/html"), PAGE, Answer::Page),
            // ── the description's failure, sent with a success status ──
            ("the failure's members and none of the success's", "GET", None, false, &shaped, 200, Some("application/json"), br#"{"code":404,"message":"no such user"}"#, Answer::ErrorDocument),
            ("one member of the success is enough to leave it", "GET", None, false, &shaped, 200, Some("application/json"), br#"{"id":1,"code":0,"message":"ok"}"#, Answer::Substantive),
            ("not every member of the failure", "GET", None, false, &shaped, 200, Some("application/json"), br#"{"message":"hello"}"#, Answer::Substantive),
            ("a list is not judged by an object's members", "GET", None, false, &shaped, 200, Some("application/json"), b"[]", Answer::Substantive),
            ("no schema requires anything: nothing is concluded", "GET", None, false, &json_200, 200, Some("application/json"), br#"{"error":"not found"}"#, Answer::Substantive),
            // ── failures ──
            ("401", "GET", None, false, &json_200, 401, Some("application/json"), br#"{"error":"who"}"#, Answer::Refusal),
            ("403", "GET", None, false, &nothing, 403, None, b"", Answer::Refusal),
            ("404", "GET", None, false, &json_200, 404, Some("text/html"), b"<html>Not Found</html>", Answer::ClientError),
            ("422", "POST", None, false, &json_2xx, 422, Some("application/json"), br#"{"error":"invalid"}"#, Answer::ClientError),
            ("500", "GET", None, false, &json_200, 500, Some("text/plain"), b"boom", Answer::ServerError),
        ];
        let mut wrong = Vec::new();
        for (case, method, accept, headers_compared, promise, status, content_type, body, expected) in &table {
            let asked = Asked {
                method,
                accept: *accept,
                promise,
                headers_compared: *headers_compared,
                body_compared: true,
                named: false,
            };
            let got = classify(&asked, &observed(*status, *content_type, body));
            if got != *expected {
                wrong.push(format!("{case}: expected {expected:?}, got {got:?}"));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));

        // What leaving the body out of the comparison (`compare: { body: ignore }`) does: content
        // that was not compared is not what matched. The status is, or a header that was compared.
        // (what the case is, a header compared, the step names the status, what is known, status, content type, body, the class)
        #[rustfmt::skip]
        #[allow(clippy::type_complexity)]
        let left_out: Vec<(&str, bool, bool, &Promise, u16, Option<&str>, &[u8], Answer)> = vec![
            ("a document, not compared", false, false, &nothing, 200, Some("application/json"), br#"{"id":1}"#, Answer::StatusOnly),
            ("a document where JSON is described, not compared", false, false, &json_200, 200, Some("application/json"), br#"{"id":1}"#, Answer::StatusOnly),
            ("text, not compared", false, false, &nothing, 200, Some("text/plain"), b"pong", Answer::StatusOnly),
            ("a document, not compared, a header compared", true, false, &nothing, 200, Some("application/json"), br#"{"id":1}"#, Answer::Substantive),
            // A status the step names is still only a status: what was not compared did not match.
            ("a document, not compared, the step names the status", false, true, &nothing, 200, Some("application/json"), br#"{"id":1}"#, Answer::StatusOnly),
            ("a document, not compared, the step names the status, a header compared", true, true, &nothing, 200, Some("application/json"), br#"{"id":1}"#, Answer::Substantive),
            // What the answer is does not depend on whether it was compared.
            ("a page, not compared", false, false, &nothing, 200, Some("text/html"), PAGE, Answer::Page),
            ("a page, not compared, the step names the status", false, true, &nothing, 200, Some("text/html"), PAGE, Answer::Page),
            ("zero bytes where JSON is described, not compared", false, false, &json_200, 200, None, b"", Answer::Hollow),
            ("words where JSON is described, not compared", false, false, &json_200, 200, Some("text/plain"), b"maintenance", Answer::NotJson),
            ("the failure's members, not compared", false, false, &shaped, 200, Some("application/json"), br#"{"code":404,"message":"no such user"}"#, Answer::ErrorDocument),
            ("404, not compared", false, false, &nothing, 404, Some("application/json"), br#"{"error":"gone"}"#, Answer::ClientError),
            ("a redirect the step names, not compared", false, true, &nothing, 302, None, b"", Answer::Substantive),
            ("204 to a write, not compared", false, false, &nothing, 204, None, b"", Answer::NoContent),
        ];
        let mut wrong = Vec::new();
        for (case, headers_compared, named, promise, status, content_type, body, expected) in &left_out {
            let method = if case.contains("write") { "DELETE" } else { "GET" };
            let asked = Asked {
                method,
                accept: None,
                promise,
                headers_compared: *headers_compared,
                body_compared: false,
                named: *named,
            };
            let got = classify(&asked, &observed(*status, *content_type, body));
            if got != *expected {
                wrong.push(format!("{case}: expected {expected:?}, got {got:?}"));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));

        // What a status the step itself names (`expect`) settles, and what it does not. The
        // same answer twice: with nothing naming its status, then with the step naming it.
        // (what the case is, method, own Accept, what is known, status, content type, body, unnamed, named)
        #[rustfmt::skip]
        #[allow(clippy::type_complexity)]
        let named: Vec<(&str, &str, Option<&str>, &Promise, u16, Option<&str>, &[u8], Answer, Answer)> = vec![
            // ── it settles what turns on the status alone ──
            ("a redirect", "GET", None, &nothing, 302, None, b"", Answer::Redirect, Answer::Substantive),
            ("a redirect where 200 is described", "GET", None, &json_200, 301, None, b"", Answer::Redirect, Answer::Substantive),
            ("an empty 200 to a read, nothing known", "GET", None, &nothing, 200, None, b"", Answer::StatusOnly, Answer::NoContent),
            ("204 to a read, nothing known", "GET", None, &nothing, 204, None, b"", Answer::StatusOnly, Answer::NoContent),
            ("204 to a read, where 200 is described", "GET", None, &json_200, 204, None, b"", Answer::StatusOnly, Answer::NoContent),
            ("304", "GET", None, &nothing, 304, None, b"", Answer::StatusOnly, Answer::NoContent),
            // ── it does not make a status that was all there was to compare into more ──
            ("HEAD, no header compared", "HEAD", None, &nothing, 200, Some("application/pdf"), b"", Answer::StatusOnly, Answer::StatusOnly),
            // ── it changes nothing where the answer already is one, or is a failure ──
            ("a document", "GET", None, &nothing, 200, Some("application/json"), br#"{"id":1}"#, Answer::Substantive, Answer::Substantive),
            ("204 to a write", "DELETE", None, &nothing, 204, None, b"", Answer::NoContent, Answer::NoContent),
            ("404", "GET", None, &nothing, 404, Some("application/json"), br#"{"error":"gone"}"#, Answer::ClientError, Answer::ClientError),
            ("401", "GET", None, &nothing, 401, None, b"", Answer::Refusal, Answer::Refusal),
            ("503", "GET", None, &nothing, 503, None, b"", Answer::ServerError, Answer::ServerError),
            // ── it says nothing about content ──
            ("a page, nothing known", "GET", None, &nothing, 200, Some("text/html"), PAGE, Answer::Page, Answer::Page),
            ("a page to a write, nothing known", "POST", None, &nothing, 200, Some("text/html"), PAGE, Answer::Page, Answer::Page),
            ("a page, the request accepts anything", "GET", Some("*/*"), &nothing, 200, Some("text/html"), PAGE, Answer::Page, Answer::Page),
            ("a page, JSON recorded", "GET", None, &recorded_json, 200, Some("text/html"), PAGE, Answer::Page, Answer::Page),
            ("a page, JSON described", "GET", None, &json_200, 200, Some("text/html"), PAGE, Answer::Page, Answer::Page),
            ("zero bytes, JSON recorded", "GET", None, &recorded_json, 200, Some("application/json"), b"", Answer::Hollow, Answer::Hollow),
            ("zero bytes, JSON described", "GET", None, &json_200, 200, None, b"", Answer::Hollow, Answer::Hollow),
            ("words, JSON recorded", "GET", None, &recorded_json, 200, Some("text/plain"), b"maintenance", Answer::NotJson, Answer::NotJson),
            ("a write acknowledged without the document recorded for it", "POST", None, &recorded_json, 201, None, b"", Answer::StatusOnly, Answer::StatusOnly),
            ("the failure's members and none of the success's", "GET", None, &shaped, 200, Some("application/json"), br#"{"code":404,"message":"no such user"}"#, Answer::ErrorDocument, Answer::ErrorDocument),
            // ── and a page that something names is the answer either way ──
            ("a page, where the request itself asks for one", "GET", Some("text/html"), &nothing, 200, Some("text/html"), PAGE, Answer::Substantive, Answer::Substantive),
            ("a page, where the recording saw a page", "GET", None, &recorded_page, 200, Some("text/html"), PAGE, Answer::Substantive, Answer::Substantive),
        ];
        let mut wrong = Vec::new();
        for (case, method, accept, promise, status, content_type, body, unnamed, when_named) in &named {
            for (named, expected) in [(false, unnamed), (true, when_named)] {
                let asked = Asked {
                    method,
                    accept: *accept,
                    promise,
                    headers_compared: false,
                    body_compared: true,
                    named,
                };
                let got = classify(&asked, &observed(*status, *content_type, body));
                if got != *expected {
                    wrong.push(format!("{case} (status named: {named}): expected {expected:?}, got {got:?}"));
                }
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
        // Every class is in the table.
        for class in [
            Answer::Substantive,
            Answer::NoContent,
            Answer::StatusOnly,
            Answer::Redirect,
            Answer::Hollow,
            Answer::NotJson,
            Answer::Page,
            Answer::ErrorDocument,
            Answer::Refusal,
            Answer::ClientError,
            Answer::ServerError,
        ] {
            assert!(table.iter().any(|row| row.8 == class), "{class:?} has no case");
        }
    }

    #[test]
    fn what_an_answer_is_measured_against_is_said() {
        let nothing = Promise::default();
        let described = described(vec![json_at(Statuses::Code(200)), Promised::new(Statuses::Code(201))]);
        let recorded = Promise::recorded(Some(200), Some("application/json"));
        let asked = |promise, accept| Asked {
            method: "GET",
            accept,
            promise,
            headers_compared: false,
            body_compared: true,
            named: false,
        };
        assert_eq!(basis(&asked(&described, None), 200), Basis::Description);
        // A status the description names without JSON promises none.
        assert_eq!(basis(&asked(&described, None), 201), Basis::Undescribed);
        assert_eq!(basis(&asked(&described, None), 202), Basis::Undescribed);
        assert_eq!(basis(&asked(&recorded, None), 200), Basis::Recording);
        assert_eq!(basis(&asked(&nothing, Some("application/json")), 200), Basis::Accept);
        assert_eq!(basis(&asked(&nothing, None), 200), Basis::Nothing);
        assert!(Basis::Description.promised() && Basis::Recording.promised());
        assert!(!Basis::Accept.promised() && !Basis::Nothing.promised() && !Basis::Undescribed.promised());
    }

    #[test]
    fn a_recording_is_kept_as_a_kind_of_answer() {
        assert_eq!(Promise::recorded(None, None), Promise::default());
        // A recorded failure is not an answer to expect.
        assert_eq!(Promise::recorded(Some(404), Some("application/json")), Promise::default());
        let json = Promise::recorded(Some(201), Some("Application/JSON; charset=utf-8"));
        assert_eq!(json.origin, Origin::Recording);
        assert!(
            json.for_status(200).is_some_and(|answer| answer.json),
            "a recorded success stands for its class"
        );
        assert!(json.for_status(404).is_none());
        let stream = Promise::recorded(Some(200), Some("application/x-ndjson"));
        assert!(stream.for_status(200).is_some_and(|answer| !answer.json));
        // A recording saw one media type. A range written in its place says nothing was seen.
        assert_eq!(Promise::recorded(Some(200), Some("*/*")), Promise::default());
        assert_eq!(Promise::recorded(Some(200), Some("text/*")), Promise::default());
    }

    #[test]
    fn the_worse_of_two_answers_decides() {
        assert_eq!(worse(Answer::Substantive, Answer::NoContent), Answer::NoContent);
        assert_eq!(worse(Answer::Redirect, Answer::Substantive), Answer::Redirect);
        assert_eq!(worse(Answer::Page, Answer::StatusOnly), Answer::Page);
        assert!(Answer::Page.not_the_operation() && Answer::Hollow.not_the_operation() && Answer::NotJson.not_the_operation());
        assert!(!Answer::Redirect.not_the_operation() && !Answer::ErrorDocument.not_the_operation());
    }

    /// What a server gives a request it has no operation for, and when that very answer is
    /// what the step, the request or the source names as the operation's own. A named answer
    /// is never held against an environment.
    #[test]
    fn an_answer_that_is_named_is_not_held_against_the_environment() {
        let nothing = Promise::default();
        let json_200 = described(vec![json_at(Statuses::Code(200))]);
        let json_200_and_404 = described(vec![json_at(Statuses::Code(200)), json_at(Statuses::Code(404))]);
        let html_200 = described(vec![Promised {
            other: vec!["text/html".to_string()],
            ..Promised::new(Statuses::Code(200))
        }]);
        let anything_200 = described(vec![Promised {
            other: vec!["*/*".to_string()],
            ..Promised::new(Statuses::Code(200))
        }]);
        let redirect_302 = described(vec![Promised::new(Statuses::Code(302))]);
        let recorded_page = Promise::recorded(Some(200), Some("text/html"));
        let recorded_redirect = Promise::recorded(Some(302), None);
        const NOT_FOUND: &[u8] = br#"{"error":"not found"}"#;

        // (what the case is, method, own Accept, the step names the status, what is known, status, content type, body, what it is)
        #[rustfmt::skip]
        #[allow(clippy::type_complexity)]
        let table: Vec<(&str, &str, Option<&str>, bool, &Promise, u16, Option<&str>, &[u8], Option<(Unserved, bool)>)> = vec![
            // ── "not found" ──
            ("404, nothing known", "GET", None, false, &nothing, 404, Some("application/json"), NOT_FOUND, Some((Unserved::NotFound, false))),
            ("404 as a page", "GET", None, false, &json_200, 404, Some("text/html"), PAGE, Some((Unserved::NotFound, false))),
            ("404 to HEAD", "HEAD", None, false, &nothing, 404, None, b"", Some((Unserved::NotFound, false))),
            ("404 the step names", "GET", None, true, &nothing, 404, Some("application/json"), NOT_FOUND, Some((Unserved::NotFound, true))),
            // A description that lists 404 among an operation's answers says the operation can
            // give one, not that this request is to get one.
            ("404 the description lists", "GET", None, false, &json_200_and_404, 404, Some("application/json"), NOT_FOUND, Some((Unserved::NotFound, false))),
            ("404, the request asks for a page", "GET", Some("text/html"), false, &nothing, 404, Some("text/html"), PAGE, Some((Unserved::NotFound, false))),
            // ── a method the server does not take ──
            ("405 to a write", "POST", None, false, &nothing, 405, Some("text/html"), b"<h1>405 Not Allowed</h1>", Some((Unserved::MethodNotAllowed, false))),
            ("405 the step names", "DELETE", None, true, &nothing, 405, None, b"", Some((Unserved::MethodNotAllowed, true))),
            // ── somewhere else to go ──
            ("302, nothing known", "GET", None, false, &nothing, 302, None, b"", Some((Unserved::Redirect, false))),
            ("301 where 200 is described", "GET", None, false, &json_200, 301, Some("text/html"), b"<a href=\"/x/\">Moved</a>", Some((Unserved::Redirect, false))),
            ("302 the step names", "GET", None, true, &nothing, 302, None, b"", Some((Unserved::Redirect, true))),
            ("302 the description names", "GET", None, false, &redirect_302, 302, None, b"", Some((Unserved::Redirect, true))),
            ("302 the recording saw", "POST", None, false, &recorded_redirect, 302, None, b"", Some((Unserved::Redirect, true))),
            // ── the page shown for anything ──
            ("a page, nothing known", "GET", None, false, &nothing, 200, Some("text/html"), PAGE, Some((Unserved::Page, false))),
            ("a page, JSON described", "GET", None, false, &json_200, 200, Some("text/html; charset=utf-8"), PAGE, Some((Unserved::Page, false))),
            ("a page, the description names any type", "GET", None, false, &anything_200, 200, Some("text/html"), PAGE, Some((Unserved::Page, true))),
            ("a page, the request accepts anything", "GET", Some("*/*"), false, &nothing, 200, Some("text/html"), PAGE, Some((Unserved::Page, false))),
            // A status the step names says nothing about content.
            ("a page under a status the step names", "GET", None, true, &nothing, 200, Some("text/html"), PAGE, Some((Unserved::Page, false))),
            ("a page the request asks for", "GET", Some("text/html"), false, &nothing, 200, Some("text/html"), PAGE, Some((Unserved::Page, true))),
            ("a page the description names", "GET", None, false, &html_200, 200, Some("text/html"), PAGE, Some((Unserved::Page, true))),
            ("a page the recording saw", "GET", None, false, &recorded_page, 200, Some("text/html; charset=utf-8"), PAGE, Some((Unserved::Page, true))),
            ("a page announced to HEAD", "HEAD", None, false, &nothing, 200, Some("text/html"), b"", Some((Unserved::Page, false))),
            ("a page announced to HEAD, the request asks for one", "HEAD", Some("text/html"), false, &nothing, 200, Some("text/html"), b"", Some((Unserved::Page, true))),
            // ── answers that are none of these ──
            ("a document", "GET", None, false, &nothing, 200, Some("application/json"), br#"{"id":1}"#, None),
            ("JSON sent under an HTML type", "GET", None, false, &nothing, 200, Some("text/html"), br#"{"id":1}"#, None),
            ("an empty 200", "GET", None, false, &json_200, 200, None, b"", None),
            ("HEAD answered without a type", "HEAD", None, false, &nothing, 200, None, b"", None),
            ("204", "DELETE", None, false, &nothing, 204, None, b"", None),
            ("304", "GET", None, false, &nothing, 304, None, b"", None),
            ("400", "POST", None, false, &nothing, 400, Some("application/json"), br#"{"error":"invalid"}"#, None),
            ("401", "GET", None, false, &nothing, 401, None, b"", None),
            ("410", "GET", None, false, &nothing, 410, None, b"", None),
            ("422", "POST", None, false, &nothing, 422, Some("application/json"), br#"{"error":"invalid"}"#, None),
            ("500", "GET", None, false, &nothing, 500, Some("text/plain"), b"boom", None),
        ];
        let mut wrong = Vec::new();
        for (case, method, accept, named, promise, status, content_type, body, expected) in &table {
            let asked = Asked {
                method,
                accept: *accept,
                promise,
                headers_compared: false,
                body_compared: true,
                named: *named,
            };
            let got = unserved(&asked, &observed(*status, *content_type, body));
            if got != *expected {
                wrong.push(format!("{case}: expected {expected:?}, got {got:?}"));
            }
            // The two classifications agree: what `classify` calls the operation's answer is
            // never held against the environment.
            let class = classify(&asked, &observed(*status, *content_type, body));
            if matches!(class, Answer::Substantive) && matches!(got, Some((_, false))) {
                wrong.push(format!(
                    "{case}: the operation's answer by `classify`, and held against the environment"
                ));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }
}
