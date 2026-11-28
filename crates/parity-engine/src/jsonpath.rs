//! A deliberately small JSONPath dialect.
//!
//! Supported: `$`, `.name`, `['name']`, `[0]`, `[-1]`, `[*]`, `.*`, `..name`, `..*`.
//! That subset is enough to address fields for ignore rules, tolerances,
//! array semantics, redaction and variable extraction, and it keeps matching
//! deterministic and cheap. Filters and slices are intentionally not supported.

use serde_json::Value;
use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum PathElem {
    Key(String),
    Index(usize),
}

/// Renders a concrete location, e.g. `$.items[0].price`.
pub fn render(path: &[PathElem]) -> String {
    let mut out = String::from("$");
    for elem in path {
        match elem {
            PathElem::Key(k) => {
                if is_simple_key(k) {
                    out.push('.');
                    out.push_str(k);
                } else {
                    out.push_str("['");
                    out.push_str(&k.replace('\\', "\\\\").replace('\'', "\\'"));
                    out.push_str("']");
                }
            }
            PathElem::Index(i) => {
                out.push('[');
                out.push_str(&i.to_string());
                out.push(']');
            }
        }
    }
    out
}

fn is_simple_key(k: &str) -> bool {
    let mut chars = k.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Selector {
    Key(String),
    Index(i64),
    Wildcard,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Segment {
    Child(Selector),
    Descendant(Selector),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsonPath {
    source: String,
    segments: Vec<Segment>,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("invalid JSONPath `{path}`: {reason}")]
pub struct JsonPathError {
    pub path: String,
    pub reason: String,
}

impl fmt::Display for JsonPath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.source)
    }
}

impl JsonPath {
    /// Parses a path. A leading `$` is optional: `data.id` means `$.data.id`.
    pub fn parse(input: &str) -> Result<Self, JsonPathError> {
        let err = |reason: &str| JsonPathError {
            path: input.to_string(),
            reason: reason.to_string(),
        };
        let trimmed = input.trim();
        if trimmed.is_empty() {
            return Err(err("path is empty"));
        }
        let normalised: String = if let Some(rest) = trimmed.strip_prefix('$') {
            rest.to_string()
        } else if trimmed.starts_with('[') || trimmed.starts_with('.') {
            trimmed.to_string()
        } else {
            format!(".{trimmed}")
        };
        let chars: Vec<char> = normalised.chars().collect();
        let mut i = 0;
        let mut segments = Vec::new();
        while i < chars.len() {
            let mut descendant = false;
            match chars[i] {
                '.' => {
                    i += 1;
                    if i < chars.len() && chars[i] == '.' {
                        descendant = true;
                        i += 1;
                    }
                    if i >= chars.len() {
                        return Err(err("path ends with `.`"));
                    }
                    if chars[i] == '[' {
                        if !descendant {
                            return Err(err("unexpected `[` after `.`"));
                        }
                        let (sel, next) = parse_bracket(&chars, i).map_err(|r| err(&r))?;
                        segments.push(Segment::Descendant(sel));
                        i = next;
                        continue;
                    }
                    let start = i;
                    while i < chars.len() && chars[i] != '.' && chars[i] != '[' {
                        i += 1;
                    }
                    let name: String = chars[start..i].iter().collect();
                    if name.is_empty() {
                        return Err(err("empty member name"));
                    }
                    let sel = if name == "*" { Selector::Wildcard } else { Selector::Key(name) };
                    segments.push(if descendant {
                        Segment::Descendant(sel)
                    } else {
                        Segment::Child(sel)
                    });
                }
                '[' => {
                    let (sel, next) = parse_bracket(&chars, i).map_err(|r| err(&r))?;
                    segments.push(Segment::Child(sel));
                    i = next;
                }
                other => return Err(err(&format!("unexpected character `{other}`"))),
            }
        }
        Ok(JsonPath {
            source: trimmed.to_string(),
            segments,
        })
    }

    pub fn as_str(&self) -> &str {
        &self.source
    }

    /// True when this pattern addresses exactly `path`.
    pub fn matches(&self, path: &[PathElem]) -> bool {
        matches_from(&self.segments, path)
    }

    /// All values addressed by this path, in document order.
    pub fn select<'a>(&self, root: &'a Value) -> Vec<&'a Value> {
        let mut current = vec![root];
        for segment in &self.segments {
            let mut next = Vec::new();
            for value in current {
                match segment {
                    Segment::Child(sel) => select_child(sel, value, &mut next),
                    Segment::Descendant(sel) => select_descendant(sel, value, &mut next),
                }
            }
            current = next;
            if current.is_empty() {
                break;
            }
        }
        current
    }

    /// The concrete location this path denotes, when it has no wildcards or descents.
    pub fn to_concrete(&self) -> Option<Vec<PathElem>> {
        self.segments
            .iter()
            .map(|segment| match segment {
                Segment::Child(Selector::Key(k)) => Some(PathElem::Key(k.clone())),
                Segment::Child(Selector::Index(i)) if *i >= 0 => Some(PathElem::Index(*i as usize)),
                _ => None,
            })
            .collect()
    }

    pub fn first<'a>(&self, root: &'a Value) -> Option<&'a Value> {
        self.select(root).into_iter().next()
    }
}

fn parse_bracket(chars: &[char], start: usize) -> Result<(Selector, usize), String> {
    // chars[start] == '['
    let mut i = start + 1;
    if i >= chars.len() {
        return Err("unterminated `[`".into());
    }
    let sel = match chars[i] {
        '*' => {
            i += 1;
            Selector::Wildcard
        }
        quote @ ('\'' | '"') => {
            i += 1;
            let mut name = String::new();
            loop {
                if i >= chars.len() {
                    return Err("unterminated quoted member name".into());
                }
                let c = chars[i];
                if c == '\\' && i + 1 < chars.len() {
                    name.push(chars[i + 1]);
                    i += 2;
                    continue;
                }
                if c == quote {
                    i += 1;
                    break;
                }
                name.push(c);
                i += 1;
            }
            Selector::Key(name)
        }
        _ => {
            let begin = i;
            while i < chars.len() && chars[i] != ']' {
                i += 1;
            }
            let raw: String = chars[begin..i].iter().collect();
            let n: i64 = raw
                .trim()
                .parse()
                .map_err(|_| format!("`[{raw}]` is not an index, `*` or a quoted name"))?;
            Selector::Index(n)
        }
    };
    if i >= chars.len() || chars[i] != ']' {
        return Err("expected `]`".into());
    }
    Ok((sel, i + 1))
}

fn selector_matches(sel: &Selector, elem: &PathElem) -> bool {
    match (sel, elem) {
        (Selector::Wildcard, _) => true,
        (Selector::Key(a), PathElem::Key(b)) => a == b,
        (Selector::Index(a), PathElem::Index(b)) => *a >= 0 && *a as usize == *b,
        _ => false,
    }
}

fn matches_from(segments: &[Segment], path: &[PathElem]) -> bool {
    let Some((segment, rest)) = segments.split_first() else {
        return path.is_empty();
    };
    match segment {
        Segment::Child(sel) => match path.split_first() {
            Some((head, tail)) => selector_matches(sel, head) && matches_from(rest, tail),
            None => false,
        },
        Segment::Descendant(sel) => (0..path.len()).any(|i| selector_matches(sel, &path[i]) && matches_from(rest, &path[i + 1..])),
    }
}

fn select_child<'a>(sel: &Selector, value: &'a Value, out: &mut Vec<&'a Value>) {
    match (sel, value) {
        (Selector::Key(k), Value::Object(map)) => {
            if let Some(v) = map.get(k) {
                out.push(v);
            }
        }
        (Selector::Index(i), Value::Array(items)) => {
            let idx = if *i < 0 { items.len() as i64 + *i } else { *i };
            if idx >= 0 {
                if let Some(v) = items.get(idx as usize) {
                    out.push(v);
                }
            }
        }
        (Selector::Wildcard, Value::Object(map)) => out.extend(map.values()),
        (Selector::Wildcard, Value::Array(items)) => out.extend(items.iter()),
        _ => {}
    }
}

fn select_descendant<'a>(sel: &Selector, value: &'a Value, out: &mut Vec<&'a Value>) {
    select_child(sel, value, out);
    match value {
        Value::Object(map) => {
            for v in map.values() {
                select_descendant(sel, v, out);
            }
        }
        Value::Array(items) => {
            for v in items {
                select_descendant(sel, v, out);
            }
        }
        _ => {}
    }
}

/// A set of compiled paths with "does any pattern address this location" lookup.
#[derive(Debug, Clone, Default)]
pub struct PathSet {
    paths: Vec<JsonPath>,
}

impl PathSet {
    pub fn parse<S: AsRef<str>>(paths: &[S]) -> Result<Self, JsonPathError> {
        Ok(PathSet {
            paths: paths.iter().map(|p| JsonPath::parse(p.as_ref())).collect::<Result<_, _>>()?,
        })
    }

    pub fn matches(&self, path: &[PathElem]) -> bool {
        self.paths.iter().any(|p| p.matches(path))
    }

    pub fn is_empty(&self) -> bool {
        self.paths.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn k(s: &str) -> PathElem {
        PathElem::Key(s.to_string())
    }

    #[test]
    fn renders_concrete_paths() {
        assert_eq!(render(&[]), "$");
        assert_eq!(render(&[k("items"), PathElem::Index(2), k("price")]), "$.items[2].price");
        assert_eq!(render(&[k("odd key")]), "$['odd key']");
    }

    #[test]
    fn matches_exact_wildcard_and_descendant() {
        let p = JsonPath::parse("$.items[*].id").unwrap();
        assert!(p.matches(&[k("items"), PathElem::Index(3), k("id")]));
        assert!(!p.matches(&[k("items"), PathElem::Index(3), k("sku")]));
        assert!(!p.matches(&[k("items"), PathElem::Index(3)]));

        let d = JsonPath::parse("$..updatedAt").unwrap();
        assert!(d.matches(&[k("updatedAt")]));
        assert!(d.matches(&[k("a"), PathElem::Index(0), k("b"), k("updatedAt")]));
        assert!(!d.matches(&[k("a"), k("updatedAt"), k("x")]));
    }

    #[test]
    fn dollar_prefix_is_optional() {
        let p = JsonPath::parse("meta.requestId").unwrap();
        assert!(p.matches(&[k("meta"), k("requestId")]));
        assert_eq!(JsonPath::parse("$").unwrap().select(&json!(1)), vec![&json!(1)]);
    }

    #[test]
    fn selects_values() {
        let doc = json!({"a": {"b": [10, 20, 30]}, "list": [{"id": 1}, {"id": 2}]});
        assert_eq!(JsonPath::parse("$.a.b[1]").unwrap().first(&doc), Some(&json!(20)));
        assert_eq!(JsonPath::parse("$.a.b[-1]").unwrap().first(&doc), Some(&json!(30)));
        assert_eq!(JsonPath::parse("$.list[*].id").unwrap().select(&doc), vec![&json!(1), &json!(2)]);
        assert_eq!(JsonPath::parse("$..id").unwrap().select(&doc).len(), 2);
        assert_eq!(JsonPath::parse("$['a']['b'][0]").unwrap().first(&doc), Some(&json!(10)));
        assert!(JsonPath::parse("$.missing.deep").unwrap().first(&doc).is_none());
    }

    #[test]
    fn rejects_malformed_paths() {
        for bad in ["", "$.", "$[", "$[abc]", "$.a[1", "$['x"] {
            assert!(JsonPath::parse(bad).is_err(), "{bad} should fail");
        }
    }
}
