//! The pass every report goes through before anything is written from it.
//!
//! A report is a tree of typed values, and its strings are not all the same thing:
//!
//! * Some are **text** that an environment, a scenario or the engine itself wrote: a body, an
//!   address, a message, a label. They are scrubbed of everything the run knows or learned.
//! * Some **name a place**: a JSON path, the name of a member, and everything a rule is made
//!   of (its operation, its path, its key). The rest of the product refers to them as they
//!   are written: a rule whose path was rewritten cannot be loaded again, and a difference
//!   whose path was rewritten cannot be found. They are scrubbed of configured credentials
//!   and of credential shapes, and never of a value the run merely learned, whatever it is.
//! * Some are not text at all: `changed`, `value_changed`, `identity_unresolved` are the names
//!   of what was decided. A scrub that treated them as text could turn an outcome into
//!   `[REDACTED]`, and then the report could not be read any more.
//!
//! So the pass does not walk a JSON document. It serialises the typed report, and the type
//! says which is which: the name of an enum variant or of a struct field is not a string and
//! cannot be touched; the fields that name a place are listed in [`NAMES`] and
//! [`NAME_FIELDS`]; the few strings that are identifiers the engine computes (hashes, a run's
//! own id) are listed in [`OPAQUE`]. Everything else is text, and so is a string field that
//! nobody has heard of yet.

use serde::ser::{self, Serialize};
use serde_json::{Map, Value};

/// Fields that hold an identifier the engine computed, or a constant it wrote: `(struct, field)`.
/// They are not scrubbed. Everything below such a field is left alone too.
pub const OPAQUE: &[(&str, &str)] = &[
    ("Report", "schema"),
    ("RunInfo", "id"),
    ("RunInfo", "nonce"),
    ("RunInfo", "config_fingerprint"),
    ("RunInfo", "started_at"),
    ("RunInfo", "finished_at"),
    ("ToolInfo", "name"),
    ("ToolInfo", "version"),
    // The source revision of the program, where the program that ran the comparison records it.
    ("ToolInfo", "revision"),
    // sha256 over scenario, step, location and values.
    ("Difference", "id"),
    // The identifier of the rule that would settle a difference, and rule identifiers generally.
    ("Difference", "proposal"),
    ("Rule", "id"),
    ("AppliedRule", "id"),
    // Counts by rule identifier.
    ("Normalized", "approved"),
];

/// Structures that say where something is, in the words the rest of the product matches on:
/// a rule (its operation, its path, its key), a key that is proposed for one, the comparison
/// settings as the configuration wrote them. Every string in them, and below them, is a name.
///
/// What a scenario or a step is called is not listed, and is text: the name of an imported
/// request is its address, which can hold a credential the same file sends. A rule whose
/// operation would be changed by the scrub of text is not proposed at all (see the runner),
/// so a rule never names an operation the report shows differently.
pub const NAMES: &[&str] = &["Rule", "AppliedRule", "KeyProposal", "Comparison"];

/// Single fields that are names: `(struct, field)`. The member names of every JSON object are
/// names as well, wherever the object is.
pub const NAME_FIELDS: &[(&str, &str)] = &[
    // Where in an answer a difference is, and where a list of resources is.
    ("Difference", "path"),
    ("Ambiguity", "path"),
];

/// The structures that say what a pair of resources was made on, and the one field that says
/// through which pair a request was resolved. They quote body content on purpose, so a value
/// from a place the configuration redacts is searched for in them as a whole word, whatever
/// its length. Nowhere else: a short value would otherwise be blanked all over a report.
const QUOTING: &[&str] = &["Mapping", "Ambiguity", "Conflict"];
const QUOTING_FIELDS: &[(&str, &str)] = &[("RequestRecord", "resolved")];
/// Of those, the fields that hold a value of an answer as it was, of any JSON type: a number
/// from a place the configuration redacts is withheld there like a string.
const QUOTED_VALUES: &[(&str, &str)] = &[
    ("Mapping", "baseline"),
    ("Mapping", "candidate"),
    ("Conflict", "value"),
    ("Conflict", "claims"),
];

#[derive(Debug)]
pub struct Error(String);

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Error {}

impl ser::Error for Error {
    fn custom<T: std::fmt::Display>(message: T) -> Self {
        Error(message.to_string())
    }
}

/// What a string is with what must not be written taken out. `None`: there is nothing to take out.
pub type Scrub<'a> = &'a dyn Fn(&str) -> Option<String>;

/// The scrub for each kind of string.
pub struct Passes<'a> {
    /// For text: everything the run knows or learned.
    pub text: Scrub<'a>,
    /// For what names a place or a thing: configured credentials and credential shapes.
    pub name: Scrub<'a>,
    /// A further scrub, after `text`, for what is written about a pair of resources.
    pub quoted: Scrub<'a>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Text,
    Quoted,
    Name,
    Opaque,
}

/// Serialises a value into JSON with every string passed through the scrub for its kind.
#[derive(Clone, Copy)]
pub struct Sealer<'a> {
    passes: &'a Passes<'a>,
    kind: Kind,
    /// Below a field of [`QUOTED_VALUES`]: numbers are values of an answer too.
    values: bool,
}

impl<'a> Sealer<'a> {
    pub fn new(passes: &'a Passes<'a>) -> Self {
        Sealer {
            passes,
            kind: Kind::Text,
            values: false,
        }
    }

    fn text(&self, text: &str) -> String {
        match self.kind {
            Kind::Opaque => text.to_string(),
            Kind::Name => self.name(text),
            Kind::Text => (self.passes.text)(text).unwrap_or_else(|| text.to_string()),
            Kind::Quoted => {
                let scrubbed = (self.passes.text)(text).unwrap_or_else(|| text.to_string());
                (self.passes.quoted)(&scrubbed).unwrap_or(scrubbed)
            }
        }
    }

    fn name(&self, text: &str) -> String {
        match self.kind {
            Kind::Opaque => text.to_string(),
            _ => (self.passes.name)(text).unwrap_or_else(|| text.to_string()),
        }
    }

    /// A number as it is written, or withheld when it is a value of an answer that is quoted
    /// about a pair and comes from a place the configuration redacts.
    fn number(&self, value: Value) -> Value {
        if self.values && self.kind == Kind::Quoted {
            let written = value.to_string();
            if (self.passes.quoted)(&written).is_some_and(|shown| shown != written) {
                return Value::String(crate::redact::REDACTED.to_string());
            }
        }
        value
    }

    fn within(&self, structure: &'static str, field: &'static str) -> Self {
        let at = (structure, field);
        let kind = if self.kind == Kind::Opaque || OPAQUE.contains(&at) {
            Kind::Opaque
        } else if self.kind == Kind::Name || NAMES.contains(&structure) || NAME_FIELDS.contains(&at) {
            Kind::Name
        } else if self.kind == Kind::Quoted || QUOTING.contains(&structure) || QUOTING_FIELDS.contains(&at) {
            Kind::Quoted
        } else {
            Kind::Text
        };
        Sealer {
            passes: self.passes,
            kind,
            values: self.values || QUOTED_VALUES.contains(&at),
        }
    }
}

fn number(value: f64) -> Value {
    serde_json::Number::from_f64(value).map_or(Value::Null, Value::Number)
}

fn variant(name: &'static str, value: Value) -> Value {
    let mut map = Map::with_capacity(1);
    map.insert(name.to_string(), value);
    Value::Object(map)
}

impl<'a> ser::Serializer for Sealer<'a> {
    type Ok = Value;
    type Error = Error;
    type SerializeSeq = Sequence<'a>;
    type SerializeTuple = Sequence<'a>;
    type SerializeTupleStruct = Sequence<'a>;
    type SerializeTupleVariant = Sequence<'a>;
    type SerializeMap = Entries<'a>;
    type SerializeStruct = Fields<'a>;
    type SerializeStructVariant = Fields<'a>;

    fn serialize_bool(self, v: bool) -> Result<Value, Error> {
        Ok(Value::Bool(v))
    }
    fn serialize_i8(self, v: i8) -> Result<Value, Error> {
        Ok(self.number(Value::from(v)))
    }
    fn serialize_i16(self, v: i16) -> Result<Value, Error> {
        Ok(self.number(Value::from(v)))
    }
    fn serialize_i32(self, v: i32) -> Result<Value, Error> {
        Ok(self.number(Value::from(v)))
    }
    fn serialize_i64(self, v: i64) -> Result<Value, Error> {
        Ok(self.number(Value::from(v)))
    }
    fn serialize_u8(self, v: u8) -> Result<Value, Error> {
        Ok(self.number(Value::from(v)))
    }
    fn serialize_u16(self, v: u16) -> Result<Value, Error> {
        Ok(self.number(Value::from(v)))
    }
    fn serialize_u32(self, v: u32) -> Result<Value, Error> {
        Ok(self.number(Value::from(v)))
    }
    fn serialize_u64(self, v: u64) -> Result<Value, Error> {
        Ok(self.number(Value::from(v)))
    }
    fn serialize_f32(self, v: f32) -> Result<Value, Error> {
        Ok(self.number(number(f64::from(v))))
    }
    fn serialize_f64(self, v: f64) -> Result<Value, Error> {
        Ok(self.number(number(v)))
    }
    fn serialize_char(self, v: char) -> Result<Value, Error> {
        Ok(Value::String(v.to_string()))
    }
    fn serialize_str(self, v: &str) -> Result<Value, Error> {
        Ok(Value::String(self.text(v)))
    }
    fn serialize_bytes(self, v: &[u8]) -> Result<Value, Error> {
        Ok(Value::Array(v.iter().map(|b| Value::from(*b)).collect()))
    }
    fn serialize_none(self) -> Result<Value, Error> {
        Ok(Value::Null)
    }
    fn serialize_some<T: ?Sized + Serialize>(self, value: &T) -> Result<Value, Error> {
        value.serialize(self)
    }
    fn serialize_unit(self) -> Result<Value, Error> {
        Ok(Value::Null)
    }
    fn serialize_unit_struct(self, _name: &'static str) -> Result<Value, Error> {
        Ok(Value::Null)
    }
    /// The name of what was decided. Not text: never scrubbed.
    fn serialize_unit_variant(self, _name: &'static str, _index: u32, variant: &'static str) -> Result<Value, Error> {
        Ok(Value::String(variant.to_string()))
    }
    fn serialize_newtype_struct<T: ?Sized + Serialize>(self, _name: &'static str, value: &T) -> Result<Value, Error> {
        value.serialize(self)
    }
    fn serialize_newtype_variant<T: ?Sized + Serialize>(
        self,
        _name: &'static str,
        _index: u32,
        name: &'static str,
        value: &T,
    ) -> Result<Value, Error> {
        Ok(variant(name, value.serialize(self)?))
    }
    fn serialize_seq(self, len: Option<usize>) -> Result<Sequence<'a>, Error> {
        Ok(Sequence {
            sealer: self,
            items: Vec::with_capacity(len.unwrap_or(0)),
            variant: None,
        })
    }
    fn serialize_tuple(self, len: usize) -> Result<Sequence<'a>, Error> {
        self.serialize_seq(Some(len))
    }
    fn serialize_tuple_struct(self, _name: &'static str, len: usize) -> Result<Sequence<'a>, Error> {
        self.serialize_seq(Some(len))
    }
    fn serialize_tuple_variant(self, _name: &'static str, _index: u32, name: &'static str, len: usize) -> Result<Sequence<'a>, Error> {
        Ok(Sequence {
            sealer: self,
            items: Vec::with_capacity(len),
            variant: Some(name),
        })
    }
    fn serialize_map(self, len: Option<usize>) -> Result<Entries<'a>, Error> {
        Ok(Entries {
            sealer: self,
            map: Map::with_capacity(len.unwrap_or(0)),
            key: None,
        })
    }
    fn serialize_struct(self, name: &'static str, len: usize) -> Result<Fields<'a>, Error> {
        Ok(Fields {
            sealer: self,
            structure: name,
            map: Map::with_capacity(len),
            variant: None,
        })
    }
    fn serialize_struct_variant(self, structure: &'static str, _index: u32, name: &'static str, len: usize) -> Result<Fields<'a>, Error> {
        Ok(Fields {
            sealer: self,
            structure,
            map: Map::with_capacity(len),
            variant: Some(name),
        })
    }
}

pub struct Sequence<'a> {
    sealer: Sealer<'a>,
    items: Vec<Value>,
    variant: Option<&'static str>,
}

impl Sequence<'_> {
    fn push<T: ?Sized + Serialize>(&mut self, value: &T) -> Result<(), Error> {
        self.items.push(value.serialize(self.sealer)?);
        Ok(())
    }

    fn finish(self) -> Value {
        match self.variant {
            Some(name) => variant(name, Value::Array(self.items)),
            None => Value::Array(self.items),
        }
    }
}

impl ser::SerializeSeq for Sequence<'_> {
    type Ok = Value;
    type Error = Error;
    fn serialize_element<T: ?Sized + Serialize>(&mut self, value: &T) -> Result<(), Error> {
        self.push(value)
    }
    fn end(self) -> Result<Value, Error> {
        Ok(self.finish())
    }
}

impl ser::SerializeTuple for Sequence<'_> {
    type Ok = Value;
    type Error = Error;
    fn serialize_element<T: ?Sized + Serialize>(&mut self, value: &T) -> Result<(), Error> {
        self.push(value)
    }
    fn end(self) -> Result<Value, Error> {
        Ok(self.finish())
    }
}

impl ser::SerializeTupleStruct for Sequence<'_> {
    type Ok = Value;
    type Error = Error;
    fn serialize_field<T: ?Sized + Serialize>(&mut self, value: &T) -> Result<(), Error> {
        self.push(value)
    }
    fn end(self) -> Result<Value, Error> {
        Ok(self.finish())
    }
}

impl ser::SerializeTupleVariant for Sequence<'_> {
    type Ok = Value;
    type Error = Error;
    fn serialize_field<T: ?Sized + Serialize>(&mut self, value: &T) -> Result<(), Error> {
        self.push(value)
    }
    fn end(self) -> Result<Value, Error> {
        Ok(self.finish())
    }
}

pub struct Entries<'a> {
    sealer: Sealer<'a>,
    map: Map<String, Value>,
    key: Option<String>,
}

impl ser::SerializeMap for Entries<'_> {
    type Ok = Value;
    type Error = Error;

    /// A member name is a name: a JSON path refers to it as it is written. It is scrubbed of
    /// configured credentials and credential shapes, and of nothing the run merely learned.
    fn serialize_key<T: ?Sized + Serialize>(&mut self, key: &T) -> Result<(), Error> {
        let names = Sealer {
            kind: if self.sealer.kind == Kind::Opaque {
                Kind::Opaque
            } else {
                Kind::Name
            },
            values: false,
            ..self.sealer
        };
        let key = match key.serialize(names)? {
            Value::String(text) => text,
            Value::Number(number) => number.to_string(),
            Value::Bool(flag) => flag.to_string(),
            other => return Err(Error(format!("a map is keyed by {other}, which JSON cannot write"))),
        };
        self.key = Some(key);
        Ok(())
    }

    fn serialize_value<T: ?Sized + Serialize>(&mut self, value: &T) -> Result<(), Error> {
        let mut key = self.key.take().ok_or_else(|| Error("a map value without its key".to_string()))?;
        // Two names that are the same once scrubbed are both kept.
        let mut n = 2;
        while self.map.contains_key(&key) {
            key = format!("{key} ({n})");
            n += 1;
        }
        self.map.insert(key, value.serialize(self.sealer)?);
        Ok(())
    }

    fn end(self) -> Result<Value, Error> {
        Ok(Value::Object(self.map))
    }
}

pub struct Fields<'a> {
    sealer: Sealer<'a>,
    structure: &'static str,
    map: Map<String, Value>,
    variant: Option<&'static str>,
}

impl Fields<'_> {
    fn put<T: ?Sized + Serialize>(&mut self, field: &'static str, value: &T) -> Result<(), Error> {
        let value = value.serialize(self.sealer.within(self.structure, field))?;
        self.map.insert(field.to_string(), value);
        Ok(())
    }

    fn finish(self) -> Value {
        match self.variant {
            Some(name) => variant(name, Value::Object(self.map)),
            None => Value::Object(self.map),
        }
    }
}

impl ser::SerializeStruct for Fields<'_> {
    type Ok = Value;
    type Error = Error;
    fn serialize_field<T: ?Sized + Serialize>(&mut self, field: &'static str, value: &T) -> Result<(), Error> {
        self.put(field, value)
    }
    fn end(self) -> Result<Value, Error> {
        Ok(self.finish())
    }
}

impl ser::SerializeStructVariant for Fields<'_> {
    type Ok = Value;
    type Error = Error;
    fn serialize_field<T: ?Sized + Serialize>(&mut self, field: &'static str, value: &T) -> Result<(), Error> {
        self.put(field, value)
    }
    fn end(self) -> Result<Value, Error> {
        Ok(self.finish())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;
    use serde_json::json;

    #[derive(Debug, PartialEq, serde::Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    enum Kind {
        Secret,
        Changed,
    }

    #[derive(Debug, PartialEq, serde::Serialize, Deserialize)]
    struct Difference {
        id: String,
        kind: Kind,
        path: String,
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "crate::diff::present")]
        value: Option<Value>,
        counts: std::collections::BTreeMap<String, usize>,
    }

    fn sealed<T: Serialize>(document: &T, learned: &'static str, configured: &'static str) -> Value {
        let text = move |text: &str| {
            (text.contains(learned) || text.contains(configured))
                .then(|| text.replace(learned, "[REDACTED]").replace(configured, "[REDACTED]"))
        };
        let name = move |text: &str| text.contains(configured).then(|| text.replace(configured, "[REDACTED]"));
        let quoted = |_: &str| None;
        let passes = Passes {
            text: &text,
            name: &name,
            quoted: &quoted,
        };
        document.serialize(Sealer::new(&passes)).unwrap()
    }

    /// What is text is scrubbed. What names a decision is not, although it is the same word;
    /// an identifier the engine computed is left as it is; `null` stays `null` and absent
    /// stays absent.
    ///
    /// F13 fix notes, hazard 1: what names a place (a JSON path, the name of a member) is
    /// never rewritten by a value the run learned, and is still scrubbed of a configured
    /// credential.
    #[test]
    fn text_is_scrubbed_and_what_is_not_text_is_left_alone() {
        let seal = |document: &Difference| -> Difference { serde_json::from_value(sealed(document, "secret", "CONFIGURED")).unwrap() };
        let result = seal(&Difference {
            id: "d_secret".into(),
            kind: Kind::Secret,
            path: "$.secret.CONFIGURED".into(),
            message: "the secret at `$.secret` is out, with CONFIGURED".into(),
            value: Some(json!({"secret": ["a secret", 1, null], "other": "secret", "CONFIGURED": "x"})),
            counts: [("secret".to_string(), 2)].into(),
        });
        assert_eq!(result.id, "d_secret");
        assert_eq!(result.kind, Kind::Secret);
        assert_eq!(result.path, "$.secret.[REDACTED]", "a learned value is not applied to a path");
        assert_eq!(result.message, "the [REDACTED] at `$.[REDACTED]` is out, with [REDACTED]");
        assert_eq!(
            result.value,
            Some(json!({"secret": ["a [REDACTED]", 1, null], "other": "[REDACTED]", "[REDACTED]": "x"})),
            "a learned value is not applied to the name of a member"
        );
        assert_eq!(result.counts, [("secret".to_string(), 2)].into());

        let null = seal(&Difference {
            id: String::new(),
            kind: Kind::Changed,
            path: String::new(),
            message: String::new(),
            value: Some(Value::Null),
            counts: Default::default(),
        });
        assert_eq!(null.value, Some(Value::Null));
        let absent = seal(&Difference {
            id: String::new(),
            kind: Kind::Changed,
            path: String::new(),
            message: String::new(),
            value: None,
            counts: Default::default(),
        });
        assert_eq!(absent.value, None);
    }

    /// A rule is made of names from its first field to its last: nothing learned rewrites its
    /// operation, its path or its key.
    #[test]
    fn a_rule_is_never_rewritten_by_what_the_run_learned() {
        #[derive(serde::Serialize)]
        struct Rule {
            id: String,
            operation: String,
            path: String,
            key: Vec<String>,
        }
        #[derive(serde::Serialize)]
        struct Suggestion {
            rule: Rule,
            caution: String,
        }
        let result = sealed(
            &Suggestion {
                rule: Rule {
                    id: "r-updated_at".into(),
                    operation: "GET /things/updated_at".into(),
                    path: "$.updated_at".into(),
                    key: vec!["updated_at".into()],
                },
                caution: "updated_at is set aside".into(),
            },
            "updated_at",
            "CONFIGURED",
        );
        assert_eq!(
            result,
            json!({
                "rule": {"id": "r-updated_at", "operation": "GET /things/updated_at", "path": "$.updated_at", "key": ["updated_at"]},
                "caution": "[REDACTED] is set aside",
            })
        );
    }

    /// What is written about a pair is scrubbed a second time, and a number that is a value of
    /// an answer is withheld there like a string; a count beside it is not a value.
    #[test]
    fn what_is_written_about_a_pair_withholds_a_declared_value_of_any_type() {
        #[derive(serde::Serialize)]
        struct Mapping {
            label: String,
            baseline: Value,
            candidate: Value,
            source: String,
            applied: usize,
        }
        let text = |_: &str| None;
        let quoted = |text: &str| text.contains("1042").then(|| text.replace("1042", "[REDACTED]"));
        let passes = Passes {
            text: &text,
            name: &text,
            quoted: &quoted,
        };
        let result = Mapping {
            label: "users[k=1042]".into(),
            baseline: json!(1042),
            candidate: json!([1042, "1042", 7]),
            source: "GET /users".into(),
            applied: 1042,
        }
        .serialize(Sealer::new(&passes))
        .unwrap();
        assert_eq!(
            result,
            json!({
                "label": "users[k=[REDACTED]]",
                "baseline": "[REDACTED]",
                "candidate": ["[REDACTED]", "[REDACTED]", 7],
                "source": "GET /users",
                "applied": 1042,
            })
        );
    }

    /// Two member names that become the same name are both kept.
    #[test]
    fn member_names_that_collide_once_scrubbed_are_both_kept() {
        let scrub = |text: &str| text.starts_with("tok").then(|| "[REDACTED]".to_string());
        let none = |_: &str| None;
        let passes = Passes {
            text: &none,
            name: &scrub,
            quoted: &none,
        };
        let result = json!({"tok1": 1, "tok2": 2, "plain": 3}).serialize(Sealer::new(&passes)).unwrap();
        assert_eq!(result, json!({"[REDACTED]": 1, "[REDACTED] (2)": 2, "plain": 3}));
    }
}
