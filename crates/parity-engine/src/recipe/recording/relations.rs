//! Declared foreign keys provide direction and resource scope. The displayed
//! relationship is checked on a new item read using this side's parent witness.
use super::learn::{Entity, Exchange};
use super::*;

struct Edge {
    owner: String,
    field: String,
    parent: String,
    key: String,
}

fn name(s: &Value) -> Result<String, &'static str> {
    s.as_str()
        .filter(|s| safe_segment(s))
        .map(str::to_owned)
        .ok_or("Invalid relation schema name.")
}

type Catalog = (Vec<Edge>, Vec<String>, Vec<ItemView>);

fn declarations(bytes: &[u8]) -> Result<Catalog, &'static str> {
    let root: Value = serde_json::from_slice(bytes).map_err(|_| "Supply a JSON collection or foreign-key export.")?;
    let views: Vec<ItemView> = root
        .get("complete_item_views")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|_| "Invalid complete item view declaration.")?
        .unwrap_or_default();
    let empty = vec![];
    let tables = root
        .as_array()
        .or_else(|| root["collections"].as_array())
        .or_else(|| root["tables"].as_array())
        .or_else(|| (!views.is_empty()).then_some(&empty))
        .ok_or("Expected collection definitions, table definitions or a complete item view.")?;
    let mut edges = vec![];
    let mut names = Vec::new();
    for table in tables {
        let owner = name(&table["name"])?;
        names.push(owner.clone());
        if let Some(fields) = table["fields"].as_array() {
            for field in fields {
                if let Some(reference) = field["reference"].as_str() {
                    let (parent, key) = reference.split_once('.').ok_or("A foreign key needs an explicit table and key.")?;
                    if !safe_segment(parent) || !safe_segment(key) {
                        return Err("Unsupported foreign-key declaration.");
                    }
                    edges.push(Edge {
                        owner: owner.clone(),
                        field: name(&field["name"])?,
                        parent: parent.into(),
                        key: key.into(),
                    });
                }
            }
        }
        if let Some(rows) = table["foreign_keys"].as_array() {
            for fk in rows {
                if fk["seq"].as_u64().unwrap_or(0) != 0 {
                    return Err("Composite foreign keys need a joint identity contract.");
                }
                edges.push(Edge {
                    owner: owner.clone(),
                    field: name(&fk["from"])?,
                    parent: name(&fk["table"])?,
                    key: name(&fk["to"])?,
                });
            }
        }
    }
    Ok((edges, names, views))
}

pub(super) fn bind(plan: &mut Proposal, trace: &[Exchange], entities: &[Entity], schema: Option<&[u8]>) -> Result<(), &'static str> {
    let (edges, names, views) = schema.map(declarations).transpose()?.unwrap_or_default();
    for view in views {
        let mut used = false;
        for guard in &mut plan.guards {
            let write = &trace[guard.write];
            if matches!(write.method.as_str(), "POST" | "PUT")
                && (plan.steps[guard.write].query.is_empty() || view.request.is_some())
                && format!("/{}", write.path.join("/")) == view.collection_path
            {
                if (!view.items_pointer.is_empty() && !view.items_pointer.starts_with('/')) || guard.complete_view.is_some() {
                    return Err("A complete item view must name a unique item identity in the same collection.");
                }
                guard.complete_view = Some(view.clone());
                used = true;
            }
        }
        if !used {
            return Err("The declared complete view does not address a recorded collection POST.");
        }
    }
    let owner = |e: &Entity| {
        let path = &e.address[..e.address.len() - 1];
        let start = entities
            .iter()
            .filter(|p| p.address.len() < e.address.len() && path.starts_with(&p.address))
            .map(|p| p.address.len())
            .max()
            .unwrap_or(0);
        let mut matches = path[start..].iter().filter(|s| names.contains(s));
        let found = matches.next().cloned();
        matches.next().is_none().then_some(found).flatten()
    };
    for child in entities {
        let mut active: BTreeMap<String, Source> = BTreeMap::new();
        for (i, exchange) in trace.iter().enumerate().skip(child.birth) {
            if i != child.birth && !exchange.path.starts_with(&child.address) {
                continue;
            }
            if exchange.method == "GET" {
                if exchange.path != child.address {
                    continue;
                }
                if let Some(w) = plan.steps[i].witness.as_mut() {
                    for (ptr, source) in &active {
                        let observed = exchange.output.pointer(ptr);
                        if observed.is_none() || observed != trace[source.step].output.pointer(&source.pointer) {
                            return Err("A read did not corroborate the declared relationship.");
                        }
                        w.fields.insert(ptr.clone(), Expected::From(source.clone()));
                    }
                }
                continue;
            }
            let Some(body) = &exchange.input else { continue };
            for edge in edges.iter().filter(|e| owner(child).as_ref() == Some(&e.owner)) {
                let ptr = format!("/{}", pointer_key(&edge.field));
                let Some(value) = body.pointer(&ptr) else {
                    continue;
                };
                let mut parents = entities.iter().filter(|entity| {
                    entity.read < i
                        && owner(entity).as_ref() == Some(&edge.parent)
                        && entity.identity_pointer == format!("/{}", pointer_key(&edge.key))
                        && trace[entity.read].output.pointer(&entity.identity_pointer) == Some(value)
                });
                let parent = parents
                    .next()
                    .ok_or("No earlier independently read parent supports this declared foreign key.")?;
                if parents.next().is_some() {
                    return Err("Two witnessed resources could supply the same foreign key.");
                }
                let source = Source {
                    step: parent.read,
                    pointer: parent.identity_pointer.clone(),
                };
                let op = &mut plan.steps[i];
                if op.bindings.insert(ptr.clone(), source.clone()).is_some() {
                    return Err("The same input has conflicting binding contracts.");
                }
                *op.body
                    .as_mut()
                    .and_then(|b| b.pointer_mut(&ptr))
                    .ok_or("Missing declared relation input.")? = Value::Null;
                active.insert(ptr, source);
            }
            // Do not forward a captured foreign id into another resource's
            // untyped input. A schema or independently established relation is needed.
            {
                for (ptr, v) in leaves(body)? {
                    if !plan.steps[i].bindings.contains_key(&ptr)
                        && entities.iter().any(|e| {
                            e.read < i
                                && e.birth != child.birth
                                && !child.address.starts_with(&e.address)
                                && trace[e.read].output.pointer(&e.identity_pointer) == Some(&v)
                        })
                    {
                        return Err("An input coincides with another resource's identifier. Supply its collection or foreign-key export with --context.");
                    }
                }
            }
        }
    }
    Ok(())
}

// A returned server-issued key can appear in a nested ownership field. Its
// pointer must be copied from an independent read to the same input pointer,
// absent from creation inputs, and track a *different* generated key on the
// learning baseline. Numeric business values never enter this rule.
pub(super) fn bind_echoed_keys(plan: &mut Proposal, trace: &[Exchange], entities: &[Entity]) -> Result<(), &'static str> {
    for entity in entities.iter().filter(|e| !e.fixed) {
        let creation = trace[entity.birth].input.as_ref();
        let read = &trace[entity.read].output;
        let Some(key) = read
            .pointer(&entity.identity_pointer)
            .filter(|v| v.as_str().is_some_and(|s| s.len() >= 12 && !s.bytes().all(|b| b.is_ascii_digit())))
        else {
            continue;
        };
        let mut pointers = std::collections::BTreeSet::new();
        for (i, op) in trace.iter().enumerate().skip(entity.read + 1) {
            if plan.steps[i].subject != Some(entity.birth) || op.method == "GET" {
                continue;
            }
            for (p, v) in op.input.as_ref().map(leaves).transpose()?.unwrap_or_default() {
                if &v != key || read.pointer(&p) != Some(key) || creation.and_then(|b| b.pointer(&p)).is_some() {
                    continue;
                }
                let source = Source {
                    step: entity.read,
                    pointer: entity.identity_pointer.clone(),
                };
                plan.steps[i].bindings.insert(p.clone(), source);
                *plan.steps[i]
                    .body
                    .as_mut()
                    .and_then(|b| b.pointer_mut(&p))
                    .ok_or("Missing copied ownership field.")? = Value::Null;
                if p != entity.identity_pointer {
                    pointers.insert(p);
                }
            }
        }
        let guard = plan.guards.iter_mut().find(|g| g.write == entity.birth).unwrap();
        guard.echoed_keys = pointers.into_iter().collect();
        for (i, op) in trace
            .iter()
            .enumerate()
            .skip(entity.read)
            .filter(|(_, op)| op.method == "GET" && entity.item(op))
        {
            let witness = plan.steps[i]
                .witness
                .as_mut()
                .ok_or("Ownership requires an independent item read.")?;
            for p in &guard.echoed_keys {
                if op.output.pointer(p) != Some(key) {
                    return Err("The observed ownership field changed independently of the subject.");
                }
                witness.fields.insert(
                    p.clone(),
                    Expected::From(entity.creation_id.clone().ok_or("Missing creation acknowledgment.")?),
                );
            }
        }
    }
    Ok(())
}
