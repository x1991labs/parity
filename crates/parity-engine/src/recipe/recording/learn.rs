use super::*;
use url::Url;

pub(super) struct Exchange {
    pub(super) method: String,
    pub(super) path: Vec<String>,
    query: Vec<(String, String)>,
    pub(super) input: Option<Value>,
    pub(super) output: Value,
    status: u16,
    if_match: Option<String>,
    etag: Option<String>,
}

fn header(obj: &Value, key: &str) -> Option<String> {
    obj["headers"]
        .as_array()?
        .iter()
        .find(|h| h["name"].as_str().is_some_and(|n| n.eq_ignore_ascii_case(key)))?["value"]
        .as_str()
        .map(str::to_owned)
}

fn parse(bytes: &[u8], redactor: &Redactor) -> Result<Vec<Exchange>, &'static str> {
    let har: Value = serde_json::from_slice(bytes).map_err(|_| "Supply a HAR saved with response content.")?;
    let entries = har
        .pointer("/log/entries")
        .and_then(Value::as_array)
        .ok_or("Missing HAR log.entries.")?;
    if entries.len() > MAX_STEPS {
        return Err("Record a single bounded journey with at most 48 requests.");
    }
    let mut origin = None;
    let mut trace = vec![];
    for e in entries {
        let req = &e["request"];
        let res = &e["response"];
        let raw = req["url"].as_str().ok_or("Missing recorded URL.")?;
        let url = Url::parse(raw).map_err(|_| "Invalid recorded URL.")?;
        if !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
            || origin.as_ref().is_some_and(|o| *o != url.origin())
            || redactor.url(raw).contains("REDACTED")
        {
            return Err("Use a single API origin and remove credentials from recorded URLs.");
        }
        origin = Some(url.origin());
        let path: Vec<_> = url
            .path_segments()
            .ok_or("Expected an HTTP resource path.")?
            .map(|s| {
                percent_encoding::percent_decode_str(s)
                    .decode_utf8()
                    .map(|s| s.into_owned())
                    .map_err(|_| "Invalid path encoding.")
            })
            .collect::<Result<_, _>>()?;
        let method = req["method"].as_str().ok_or("Missing method.")?.to_owned();
        let status = res["status"]
            .as_u64()
            .and_then(|n| u16::try_from(n).ok())
            .ok_or("Missing recorded status.")?;
        let post = req.pointer("/postData/text").and_then(Value::as_str).filter(|s| !s.is_empty());
        let input = post
            .map(|s| serde_json::from_str(s).map_err(|_| "Only JSON request bodies are supported."))
            .transpose()?;
        let content = res.pointer("/content/text").and_then(Value::as_str).unwrap_or("");
        if res.pointer("/content/encoding").is_some() {
            return Err("Supply decoded JSON response content.");
        }
        let output = if content.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(content).map_err(|_| "Record only JSON API exchanges with their response content.")?
        };
        if method == "GET" && (!output.is_object() && !output.is_array()) {
            return Err("Independent reads need structured JSON response bodies.");
        }
        if input.as_ref().is_some_and(|v| redactor.body(v) != *v) {
            return Err("Replace sensitive write data with synthetic fixture values.");
        }
        if ["if-none-match", "if-modified-since", "if-unmodified-since", "if-range"]
            .iter()
            .any(|h| header(req, h).is_some())
            || (method == "GET" && header(req, "if-match").is_some())
        {
            return Err("The recording contains an unsupported conditional request. Its precondition cannot be dropped.");
        }
        trace.push(Exchange {
            method,
            path,
            query: url.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect(),
            input,
            output,
            status,
            if_match: header(req, "if-match"),
            etag: header(res, "etag"),
        });
    }
    Ok(trace)
}

#[derive(Clone)]
pub(super) struct Entity {
    pub(super) birth: usize,
    pub(super) read: usize,
    pub(super) address: Vec<String>,
    creation_id: Option<Source>,
    pub(super) identity_pointer: String,
    key: String,
    fixed: bool,
}

fn same_target(a: &Exchange, b: &Exchange) -> bool {
    a.path == b.path && a.query == b.query
}

fn unique_pointer(body: &Value, key: &str) -> Result<Option<String>, &'static str> {
    let candidates: Vec<_> = leaves(body)?
        .into_iter()
        .filter(|(_, v)| as_segment(v).as_deref() == Some(key))
        .map(|(p, _)| p)
        .collect();
    // First prefer a unique immediate scalar in a resource representation.
    let mut direct = candidates.iter().filter(|s| s.matches('/').count() == 1);
    if let Some(first) = direct.next() {
        return Ok(direct.next().is_none().then(|| first.clone()));
    }
    Ok((candidates.len() == 1).then(|| candidates[0].clone()))
}

fn entities(trace: &[Exchange]) -> Result<Vec<Entity>, &'static str> {
    let mut entities = vec![];
    for (birth, op) in trace
        .iter()
        .enumerate()
        .filter(|(_, s)| matches!(s.method.as_str(), "POST" | "PUT"))
    {
        let Some((read, item)) = trace.iter().enumerate().skip(birth + 1).find(|(_, s)| {
            s.method == "GET"
                && ((s.path.starts_with(&op.path) && s.path.len() == op.path.len() + 1) || (s.path == op.path && op.method == "PUT"))
        }) else {
            continue;
        };
        if entities.iter().any(|e: &Entity| e.address == item.path)
            || trace[..birth].iter().any(|s| s.method == "GET" && same_target(s, item))
        {
            continue;
        }
        let key = item.path.last().ok_or("Missing item locator.")?;
        let Some(identity_pointer) = unique_pointer(&item.output, key)? else {
            continue;
        };
        let response_pointer = unique_pointer(&op.output, key)?;
        let fixed = op.path == item.path
            || op
                .input
                .as_ref()
                .and_then(|v| v.pointer(&identity_pointer))
                .and_then(as_segment)
                .as_ref()
                == Some(key);
        let creation_id = response_pointer.map(|p| Source { step: birth, pointer: p });
        if !fixed && creation_id.is_none() {
            continue;
        }
        entities.push(Entity {
            birth,
            read,
            address: item.path.clone(),
            key: key.clone(),
            creation_id,
            identity_pointer,
            fixed,
        });
    }
    Ok(entities)
}

/// A demonstrated detail URL authorizes an additional independent read.
/// Use the creation payload only to propose the missing pre-state. Live
/// baseline execution must independently reproduce it before compilation.
fn insert_missing_reads(trace: &mut Vec<Exchange>) -> Result<(), &'static str> {
    let entities = entities(trace)?;
    for e in entities.iter().rev() {
        if !trace[e.birth + 1..e.read]
            .iter()
            .any(|op| op.method != "GET" && op.path.starts_with(&e.address))
        {
            continue;
        }
        let birth = &trace[e.birth];
        let terminal = &trace[e.read];
        let Some(mut projection) = birth.input.clone().filter(Value::is_object) else {
            continue;
        };
        if let Some(fields) = birth.output.as_object() {
            for (k, v) in fields {
                projection[k] = v.clone();
            }
        }
        let Some(field) = e.identity_pointer.strip_prefix('/').filter(|p| !p.contains('/')) else {
            continue;
        };
        projection[field.replace("~1", "/").replace("~0", "~")] =
            terminal.output.pointer(&e.identity_pointer).cloned().unwrap_or(Value::Null);
        let read = Exchange {
            method: "GET".into(),
            path: terminal.path.clone(),
            query: terminal.query.clone(),
            input: None,
            output: projection,
            status: terminal.status,
            if_match: None,
            etag: None,
        };
        trace.insert(e.birth + 1, read);
    }
    if trace.len() > MAX_STEPS {
        return Err("The additional independent reads exceed the bounded workflow limit.");
    }
    Ok(())
}

fn owns_write(index: usize, trace: &[Exchange], entity: &Entity, entities: &[Entity]) -> bool {
    if let Some(birth) = entities.iter().find(|e| e.birth == index) {
        return birth.birth == entity.birth;
    }
    let op = &trace[index];
    op.method != "GET"
        && entities
            .iter()
            .filter(|e| e.birth < index && op.path.starts_with(&e.address))
            .max_by_key(|e| e.address.len())
            .is_some_and(|e| e.birth == entity.birth)
}

fn safe_values(v: &Value, redactor: &Redactor) -> Result<BTreeMap<String, Value>, &'static str> {
    let safe = redactor.body(v);
    Ok(leaves(v)?
        .into_iter()
        .filter(|(p, v)| safe.pointer(p) == Some(v) && !p.is_empty() && redactor.text(p) == *p)
        .collect())
}

fn supplied(fields: &BTreeMap<String, Value>, p: &str, v: &Value) -> bool {
    fields
        .iter()
        .any(|(source, x)| x == v && (p == source || p.ends_with(source) || source.ends_with(p)))
}

pub fn propose(bytes: &[u8], context: Option<&[u8]>, redactor: &Redactor) -> Result<Proposal, &'static str> {
    let mut trace = parse(bytes, redactor)?;
    insert_missing_reads(&mut trace)?;
    let entities = entities(&trace)?;
    let mut plan = Proposal {
        steps: vec![],
        guards: vec![],
    };
    let mut justified = std::collections::BTreeSet::new();
    for (i, op) in trace.iter().enumerate() {
        let mut step = Operation {
            method: op.method.clone(),
            path: op.path.iter().cloned().map(Segment::Text).collect(),
            query: op.query.clone(),
            body: op.input.clone(),
            bindings: BTreeMap::new(),
            if_match: None,
            conditional_fields: vec![],
            status: op.status,
            witness: None,
        };
        for entity in entities.iter().filter(|e| e.birth < i && op.path.starts_with(&e.address)) {
            if let Some(source) = &entity.creation_id {
                step.path[entity.address.len() - 1] = Segment::From(source.clone());
            }
        }
        if let Some(entity) = entities.iter().find(|e| e.birth < i && e.address == op.path && op.method == "GET") {
            let id = entity
                .creation_id
                .clone()
                .map(Expected::From)
                .unwrap_or_else(|| Expected::Literal(value_hash(op.output.pointer(&entity.identity_pointer).unwrap_or(&Value::Null))));
            let mut identity = BTreeMap::new();
            identity.insert(entity.identity_pointer.clone(), id);
            let writes: Vec<_> = trace
                .iter()
                .enumerate()
                .take(i)
                .filter(|(n, _)| owns_write(*n, &trace, entity, &entities))
                .collect();
            let mut inputs = vec![];
            for (_, s) in &writes {
                if let Some(body) = &s.input {
                    inputs.push(leaves(body)?);
                }
            }
            let observed = safe_values(&op.output, redactor)?;
            let previous = (entity.birth + 1..i)
                .rev()
                .find(|j| trace[*j].method == "GET" && same_target(&trace[*j], op));
            let since = writes.iter().filter(|(n, _)| previous.map_or(true, |prior| *n > prior)).count();
            if since > 1 {
                return Err("Multiple changes to one subject need a separate readback for each transition.");
            }
            let initial = &trace[previous.unwrap_or(entity.read)].output;
            let mut fields = BTreeMap::new();
            for (p, v) in &observed {
                if p == &entity.identity_pointer {
                    continue;
                }
                if inputs.iter().any(|f| supplied(f, p, v)) {
                    fields.insert(p.clone(), Expected::Literal(value_hash(v)));
                }
            }
            let is_final = previous.is_some() && since == 1;
            if is_final {
                // An action with no target value in its request can still have an
                // observable effect. Require an independently read categorical transition.
                if !fields.keys().any(|p| initial.pointer(p) != op.output.pointer(p)) {
                    for (p, v) in &observed {
                        let simple = |v: &Value| {
                            v.is_boolean()
                                || v.as_str().is_some_and(|s| {
                                    !s.is_empty() && s.len() <= 40 && s.bytes().all(|b| b.is_ascii_alphabetic() || b == b'_' || b == b' ')
                                })
                        };
                        if let Some(prior) = initial.pointer(p) {
                            if prior != v && simple(prior) && simple(v) {
                                fields.insert(p.clone(), Expected::Literal(value_hash(v)));
                                if let Some(w) = plan.steps.get_mut(previous.unwrap_or(entity.read)).and_then(|s| s.witness.as_mut()) {
                                    w.fields.insert(p.clone(), Expected::Literal(value_hash(prior)));
                                }
                            }
                        }
                    }
                }
                if fields.keys().all(|p| initial.pointer(p) == op.output.pointer(p)) {
                    return Err("The recording does not demonstrate a changed business field on independent reads.");
                }
            }
            if fields.is_empty() {
                return Err("The item read lacks an independent business witness from the recorded write.");
            }
            for (n, _) in writes {
                justified.insert(n);
            }
            step.witness = Some(Witness {
                identity,
                fields,
                after_mutation: is_final,
            });
        }
        if op.method != "GET" {
            let prior = (0..i).rev().find(|j| trace[*j].method == "GET" && same_target(&trace[*j], op));
            if let Some(j) = prior {
                let previous = &trace[j];
                if let Some(condition) = &op.if_match {
                    if previous.etag.as_ref() != Some(condition) {
                        return Err("Cannot establish If-Match provenance from the preceding item read.");
                    }
                    step.if_match = Some(j);
                }
                let inputs = op.input.as_ref().map(leaves).transpose()?.unwrap_or_default();
                for (p, v) in inputs {
                    // A server-issued opaque token observed at creation, read on
                    // this exact item, consumed at the same field, and replaced
                    // by the update. Numeric business values never qualify.
                    if !v.as_str().is_some_and(|s| s.len() >= 12 && safe_segment(s)) || previous.output.pointer(&p) != Some(&v) {
                        continue;
                    }
                    if let Some(entity) = entities.iter().find(|e| e.address == op.path && e.birth < j) {
                        let original = &trace[entity.birth];
                        let issued = leaves(&original.output)?.values().any(|x| x == &v)
                            && !leaves(original.input.as_ref().unwrap_or(&Value::Null))?.values().any(|x| x == &v);
                        let replaced = trace
                            .iter()
                            .skip(i + 1)
                            .find(|s| s.method == "GET" && same_target(s, op))
                            .and_then(|s| s.output.pointer(&p))
                            .is_some_and(|x| x != &v && x.is_string() && leaves(&op.output).is_ok_and(|m| m.values().any(|v| v == x)));
                        if issued && replaced {
                            step.conditional_fields.push(p.clone());
                            step.bindings.insert(
                                p.clone(),
                                Source {
                                    step: j,
                                    pointer: p.clone(),
                                },
                            );
                            *step.body.as_mut().unwrap().pointer_mut(&p).unwrap() = Value::Null;
                        }
                    }
                }
            } else if op.if_match.is_some() {
                return Err("Missing observed version for conditional request.");
            }
        }
        plan.steps.push(step);
    }
    for e in &entities {
        plan.guards.push(CreateGuard {
            write: e.birth,
            item_read: e.read,
            fixed: e.fixed,
            recorded_key: e.key.clone(),
            key_pointer: e.identity_pointer.clone(),
            numeric_value: trace[e.read].output.pointer(&e.identity_pointer).is_some_and(Value::is_number),
            acknowledgement: e.creation_id.clone(),
            complete_view: None,
        });
    }
    if trace.iter().enumerate().any(|(i, s)| s.method != "GET" && !justified.contains(&i)) {
        return Err("A recorded write has no independently witnessed subject and effect. Include item GETs before and after the change.");
    }
    super::relations::bind(&mut plan, &trace, &entities, context)?;
    plan.validate(redactor)?;
    Ok(plan)
}
