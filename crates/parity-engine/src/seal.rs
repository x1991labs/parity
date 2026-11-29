//! The pass every report goes through before anything is written from it.
//!
//! A report is a tree of typed values. Some of its strings are text that an environment, a
//! scenario or the engine itself wrote: a body, an address, a message, a label. Others are not
//! text at all: `changed`, `value_changed`, `identity_unresolved` are the names of what was
//! decided. A scrub that treats both alike can turn an outcome into `[REDACTED]`, and then the
//! report cannot be read any more.
//!
//! So the pass does not walk a JSON document. It serialises the typed report, and the type
//! says which is which: a string is text and is scrubbed, the name of an enum variant or of a
//! struct field is not a string and cannot be touched. A string field that nobody has heard of
//! yet is text, and is scrubbed. The few strings that are identifiers the engine computes
//! (hashes, a run's own id) are listed in [`OPAQUE`]: a secret cannot be in them, and a chance
//! match would break what refers to them.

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
    // sha256 over scenario, step, location and values.
    ("Difference", "id"),
    // The identifier of the rule that would settle a difference, and rule identifiers generally.
    ("Difference", "proposal"),
    ("Rule", "id"),
    ("AppliedRule", "id"),
    // Counts by rule identifier.
    ("Normalized", "approved"),
];

/// The structures that say what a pair of resources was made on, and the one field that says
/// through which pair a request was resolved. They quote body content on purpose, so a value
/// from a place the configuration redacts is searched for in them as a whole word, whatever
/// its length. Nowhere else: a short value would otherwise be blanked all over a report.
const QUOTING: &[&str] = &["Mapping", "Ambiguity", "Conflict"];
const QUOTING_FIELDS: &[(&str, &str)] = &[("RequestRecord", "resolved")];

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

/// Serialises a value into JSON with every string that is text passed through `scrub`
/// (`None`: nothing to remove).
/// What a text is with its secrets taken out. `None`: it holds none.
pub type Scrub<'a> = &'a dyn Fn(&str) -> Option<String>;

#[derive(Clone, Copy)]
pub struct Sealer<'a> {
    scrub: Scrub<'a>,
    /// A second scrub, for what is written about a pair of resources.
    quoted: Option<Scrub<'a>>,
    opaque: bool,
    quoting: bool,
}

impl<'a> Sealer<'a> {
    pub fn new(scrub: Scrub<'a>) -> Self {
        Sealer {
            scrub,
            quoted: None,
            opaque: false,
            quoting: false,
        }
    }

    /// Also passes every string of the structures in [`QUOTING`] through `quoted`.
    pub fn quoting(mut self, quoted: Scrub<'a>) -> Self {
        self.quoted = Some(quoted);
        self
    }

    fn text(&self, text: &str) -> String {
        if self.opaque {
            return text.to_string();
        }
        let scrubbed = (self.scrub)(text).unwrap_or_else(|| text.to_string());
        match self.quoted.filter(|_| self.quoting) {
            Some(quoted) => quoted(&scrubbed).unwrap_or(scrubbed),
            None => scrubbed,
        }
    }

    fn within(&self, structure: &'static str, field: &'static str) -> Self {
        Sealer {
            scrub: self.scrub,
            quoted: self.quoted,
            opaque: self.opaque || OPAQUE.contains(&(structure, field)),
            quoting: self.quoting || QUOTING.contains(&structure) || QUOTING_FIELDS.contains(&(structure, field)),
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
        Ok(Value::from(v))
    }
    fn serialize_i16(self, v: i16) -> Result<Value, Error> {
        Ok(Value::from(v))
    }
    fn serialize_i32(self, v: i32) -> Result<Value, Error> {
        Ok(Value::from(v))
    }
    fn serialize_i64(self, v: i64) -> Result<Value, Error> {
        Ok(Value::from(v))
    }
    fn serialize_u8(self, v: u8) -> Result<Value, Error> {
        Ok(Value::from(v))
    }
    fn serialize_u16(self, v: u16) -> Result<Value, Error> {
        Ok(Value::from(v))
    }
    fn serialize_u32(self, v: u32) -> Result<Value, Error> {
        Ok(Value::from(v))
    }
    fn serialize_u64(self, v: u64) -> Result<Value, Error> {
        Ok(Value::from(v))
    }
    fn serialize_f32(self, v: f32) -> Result<Value, Error> {
        Ok(number(f64::from(v)))
    }
    fn serialize_f64(self, v: f64) -> Result<Value, Error> {
        Ok(number(v))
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

    /// A member name is text like any other: an answer keyed by its own tokens names them.
    fn serialize_key<T: ?Sized + Serialize>(&mut self, key: &T) -> Result<(), Error> {
        let key = match key.serialize(self.sealer)? {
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
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "crate::diff::present")]
        value: Option<Value>,
        counts: std::collections::BTreeMap<String, usize>,
    }

    /// What is text is scrubbed, member names included; what names a decision is not, although
    /// it is the same word; an identifier the engine computed is left as it is; `null` stays
    /// `null` and absent stays absent.
    #[test]
    fn text_is_scrubbed_and_what_is_not_text_is_left_alone() {
        let scrub = |text: &str| text.contains("secret").then(|| text.replace("secret", "[REDACTED]"));
        let seal =
            |document: &Difference| -> Difference { serde_json::from_value(document.serialize(Sealer::new(&scrub)).unwrap()).unwrap() };
        let sealed = seal(&Difference {
            id: "d_secret".into(),
            kind: Kind::Secret,
            message: "the secret is out".into(),
            value: Some(json!({"secret": ["a secret", 1, null], "other": "secret"})),
            counts: [("secret".to_string(), 2)].into(),
        });
        assert_eq!(sealed.id, "d_secret");
        assert_eq!(sealed.kind, Kind::Secret);
        assert_eq!(sealed.message, "the [REDACTED] is out");
        assert_eq!(
            sealed.value,
            Some(json!({"[REDACTED]": ["a [REDACTED]", 1, null], "other": "[REDACTED]"}))
        );
        assert_eq!(sealed.counts, [("[REDACTED]".to_string(), 2)].into());

        let null = seal(&Difference {
            id: String::new(),
            kind: Kind::Changed,
            message: String::new(),
            value: Some(Value::Null),
            counts: Default::default(),
        });
        assert_eq!(null.value, Some(Value::Null));
        let absent = seal(&Difference {
            id: String::new(),
            kind: Kind::Changed,
            message: String::new(),
            value: None,
            counts: Default::default(),
        });
        assert_eq!(absent.value, None);
    }

    /// Two member names that become the same name are both kept.
    #[test]
    fn member_names_that_collide_once_scrubbed_are_both_kept() {
        let scrub = |text: &str| text.starts_with("tok").then(|| "[REDACTED]".to_string());
        let sealed = json!({"tok1": 1, "tok2": 2, "plain": 3}).serialize(Sealer::new(&scrub)).unwrap();
        assert_eq!(sealed, json!({"[REDACTED]": 1, "[REDACTED] (2)": 2, "plain": 3}));
    }
}
