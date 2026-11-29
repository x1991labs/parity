//! An item selector is a specific part of a recorded URL. It must link an
//! acknowledgment, an independent representation and a distinguishable address.
use super::learn::{Entity, Exchange};
use super::*;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(super) enum Locator {
    Path { index: usize, suffix: String },
    Query { index: usize },
}

impl Locator {
    pub(super) fn candidates(op: &Exchange, key: &str) -> Vec<Self> {
        let mut found = Vec::new();
        for (index, part) in op.path.iter().enumerate() {
            if let Some(suffix) = part.strip_prefix(key) {
                if suffix.is_empty()
                    || suffix
                        .strip_prefix('.')
                        .is_some_and(|s| !s.is_empty() && s.len() <= 12 && s.bytes().all(|b| b.is_ascii_alphabetic()))
                {
                    found.push(Self::Path {
                        index,
                        suffix: suffix.into(),
                    });
                }
            }
        }
        for (index, (_, value)) in op.query.iter().enumerate() {
            if value == key {
                found.push(Self::Query { index });
            }
        }
        found
    }
    pub(super) fn bind(&self, step: &mut Operation, source: &Source) {
        match self {
            Self::Path { index, suffix } if suffix.is_empty() => step.path[*index] = Segment::From(source.clone()),
            Self::Path { index, suffix } => {
                step.path[*index] = Segment::Decorated {
                    source: source.clone(),
                    suffix: suffix.clone(),
                }
            }
            Self::Query { index } => {
                step.query_bindings.insert(*index, source.clone());
            }
        }
    }
}

pub(super) enum Target {
    Url(Locator),
    Body(String),
}
impl Entity {
    pub(super) fn item(&self, op: &Exchange) -> bool {
        op.path == self.address && op.query == self.read_query
    }

    pub(super) fn target(&self, op: &Exchange) -> Option<Target> {
        if self.item(op) {
            return Some(Target::Url(self.locator.clone()));
        }
        if !op.path.starts_with(&self.namespace) || self.namespace.is_empty() {
            return None;
        }
        let candidates = Locator::candidates(op, &self.key);
        if let [slot] = candidates.as_slice() {
            // A path selector must stay within this resource's route family.
            // A query selector keeps its independently demonstrated parameter.
            match (slot, &self.locator) {
                (Locator::Path { index, .. }, Locator::Path { index: original, .. })
                    if index == original && op.path[..*index] == self.address[..*original] =>
                {
                    return Some(Target::Url(slot.clone()))
                }
                (Locator::Query { index }, Locator::Query { index: original }) if op.query[*index].0 == self.read_query[*original].0 => {
                    return Some(Target::Url(slot.clone()))
                }
                _ => {}
            }
        }
        if !candidates.is_empty() {
            return None;
        }
        let key_name = match self.locator {
            Locator::Query { index } => self.read_query[index].0.as_str(),
            Locator::Path { .. } => self.identity_pointer.rsplit('/').next()?,
        };
        let body = op.input.as_ref()?;
        let fields = leaves(body).ok()?;
        let mut matching = fields
            .iter()
            .filter(|(p, v)| p.rsplit('/').next() == Some(key_name) && as_segment(v).as_ref() == Some(&self.key));
        if let Some((p, _)) = matching.next() {
            return matching.next().is_none().then(|| Target::Body(p.clone()));
        }
        // A captured singleton batch can address a caller-owned key through
        // the same collection field as the creation envelope. A larger batch
        // would require independent evidence for every member.
        let envelope = self.supplied_key.as_ref()?.split('/').nth(1)?;
        let ptr = format!("/{envelope}");
        let items = body.pointer(&ptr)?.as_array()?;
        (items.len() == 1 && as_segment(&items[0]).as_ref() == Some(&self.key)).then(|| Target::Body(format!("{ptr}/0")))
    }
}
