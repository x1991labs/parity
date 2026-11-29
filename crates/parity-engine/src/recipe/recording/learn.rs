use super::*;
use url::Url;

pub(super) struct Exchange {
    pub(super) recorded_step: Option<usize>,
    pub(super) method: String,
    pub(super) path: Vec<String>,
    pub(super) query: Vec<(String, String)>,
    pub(super) input: Option<Value>,
    pub(super) output: Value,
    pub(super) status: u16,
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

pub(super) fn parse(bytes: &[u8], redactor: &Redactor) -> Result<Vec<Exchange>, &'static str> {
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
            recorded_step: Some(trace.len() + 1),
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
    pub(super) creation_id: Option<Source>,
    pub(super) identity_pointer: String,
    pub(super) key: String,
    pub(super) locator: Locator,
    pub(super) read_query: Vec<(String, String)>,
    pub(super) namespace: Vec<String>,
    pub(super) fixed: bool,
    pub(super) supplied_key: Option<String>,
}

pub(super) fn same_target(a: &Exchange, b: &Exchange) -> bool {
    a.path == b.path && a.query == b.query
}

fn unique_pointer(body: &Value, key: &str) -> Result<Option<String>, &'static str> {
    let candidates: Vec<_> = leaves(body)?
        .into_iter()
        .filter(|(_, v)| as_segment(v).as_deref() == Some(key))
        .map(|(p, _)| p)
        .collect();
    Ok((candidates.len() == 1).then(|| candidates[0].clone()))
}

pub(super) fn entities(trace: &[Exchange]) -> Result<Vec<Entity>, &'static str> {
    let mut entities = vec![];
    for (birth, op) in trace
        .iter()
        .enumerate()
        .filter(|(_, s)| matches!(s.method.as_str(), "POST" | "PUT"))
    {
        let mut found = None;
        let ack = leaves(&op.output)?;
        let submitted = op.input.as_ref().map(leaves).transpose()?.unwrap_or_default();
        for (read, item) in trace.iter().enumerate().skip(birth + 1).filter(|(_, op)| op.method == "GET") {
            if entities.iter().any(|e: &Entity| e.item(item)) || trace[..birth].iter().any(|s| s.method == "GET" && same_target(s, item)) {
                continue;
            }
            let mut matches = vec![];
            let canonical =
                (item.path.starts_with(&op.path) && item.path.len() == op.path.len() + 1) || (item.path == op.path && op.method == "PUT");
            let mut keys = std::collections::BTreeSet::new();
            if canonical {
                if let Some(k) = item.path.last() {
                    keys.insert(k.clone());
                }
            } else {
                keys.extend(ack.values().filter_map(as_segment));
            }
            for key in keys {
                let ack_pointer = unique_pointer(&op.output, &key)?;
                let identity_pointer = unique_pointer(&item.output, &key)?.or_else(|| {
                    ack_pointer
                        .as_ref()
                        .filter(|p| item.output.pointer(p).and_then(as_segment).as_ref() == Some(&key))
                        .cloned()
                });
                let Some(identity_pointer) = identity_pointer else {
                    continue;
                };
                let provided: Vec<_> = submitted
                    .iter()
                    .filter(|(p, v)| {
                        p.rsplit('/').next() == identity_pointer.rsplit('/').next() && *v == item.output.pointer(&identity_pointer).unwrap()
                    })
                    .map(|(p, _)| p.clone())
                    .collect();
                let supplied_key = if provided.len() == 1 { provided.first().cloned() } else { None };
                if ack_pointer.is_none() && !(canonical && (op.path == item.path || supplied_key.is_some())) {
                    continue;
                }
                let carriers = Locator::candidates(item, &key);
                if let [locator] = carriers.as_slice() {
                    if !canonical && supplied_key.is_none() && submitted.values().any(|v| as_segment(v).as_ref() == Some(&key)) {
                        continue;
                    }
                    matches.push((key, identity_pointer, ack_pointer, locator.clone(), supplied_key));
                }
            }
            if matches.len() > 1 {
                return Err("More than one recorded value could select this subject. Supply unambiguous item addressing.");
            }
            if let Some((key, id, response, locator, supplied_key)) = matches.pop() {
                found = Some((read, item, key, id, response, locator, supplied_key));
                break;
            }
            if trace[birth + 1..read].iter().any(|op| op.method == "POST") {
                break;
            }
        }
        let Some((read, item, key, identity_pointer, response_pointer, locator, supplied_key)) = found else {
            continue;
        };
        let namespace = op
            .path
            .iter()
            .zip(&item.path)
            .take_while(|(a, b)| a == b)
            .map(|(s, _)| s.clone())
            .collect();
        let fixed = op.path == item.path || supplied_key.is_some();
        let creation_id = response_pointer.map(|p| Source { step: birth, pointer: p });
        if !fixed && creation_id.is_none() {
            continue;
        }
        entities.push(Entity {
            birth,
            read,
            address: item.path.clone(),
            key,
            locator,
            read_query: item.query.clone(),
            namespace,
            creation_id,
            identity_pointer,
            fixed,
            supplied_key,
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
            .any(|op| op.method != "GET" && e.target(op).is_some())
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
            recorded_step: None,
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

pub(super) fn owns_write(index: usize, trace: &[Exchange], entity: &Entity, entities: &[Entity]) -> bool {
    if let Some(birth) = entities.iter().find(|e| e.birth == index) {
        return birth.birth == entity.birth;
    }
    let op = &trace[index];
    op.method != "GET"
        && entities
            .iter()
            .filter(|e| e.birth < index && e.target(op).is_some())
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
    fields.iter().any(|(source, x)| {
        x == v && (p == source || p.ends_with(source) || source.ends_with(p) || p.rsplit('/').next() == source.rsplit('/').next())
    })
}

pub fn propose(bytes: &[u8], context: Option<&[u8]>, redactor: &Redactor) -> Result<Proposal, &'static str> {
    propose_with_hypotheses(bytes, context, None, redactor)
}

pub fn propose_with_hypotheses(
    bytes: &[u8],
    context: Option<&[u8]>,
    input: Option<&[u8]>,
    redactor: &Redactor,
) -> Result<Proposal, &'static str> {
    let mut pending = hypotheses::parse(input, redactor)?;
    let mut trace = parse(bytes, redactor)?;
    insert_missing_reads(&mut trace)?;
    let entities = entities(&trace)?;
    let mut plan = Proposal {
        steps: vec![],
        guards: vec![],
        hypotheses_sha256: input.map(digest),
        unverified: None,
    };
    let mut justified = std::collections::BTreeSet::new();
    for (i, op) in trace.iter().enumerate() {
        let mut step = Operation {
            method: op.method.clone(),
            path: op.path.iter().cloned().map(Segment::Text).collect(),
            query: op.query.clone(),
            query_bindings: BTreeMap::new(),
            subject: None,
            body: op.input.clone(),
            bindings: BTreeMap::new(),
            if_match: None,
            conditional_fields: vec![],
            status: op.status,
            witness: None,
        };
        for entity in entities.iter().filter(|e| e.birth < i) {
            if let Some(target) = entity.target(op) {
                match target {
                    super::locator::Target::Url(slot) => {
                        if let Some(source) = &entity.creation_id {
                            slot.bind(&mut step, source);
                        }
                    }
                    super::locator::Target::Body(ptr) => {
                        step.bindings.insert(
                            ptr.clone(),
                            Source {
                                step: entity.read,
                                pointer: entity.identity_pointer.clone(),
                            },
                        );
                        *step
                            .body
                            .as_mut()
                            .and_then(|v| v.pointer_mut(&ptr))
                            .ok_or("Missing recorded selector.")? = Value::Null;
                    }
                }
                if step.subject.replace(entity.birth).is_some() && !entities.iter().any(|e| e.birth == i) {
                    return Err("Two resource identities could address the same operation.");
                }
            }
        }
        if let Some(entity) = entities.iter().find(|e| e.birth < i && e.item(op) && op.method == "GET") {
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
            let mut nominated = vec![];
            if is_final {
                // A rename/action can submit a differently named value. Bind
                // only the unique independently observed changed business field;
                // this is a literal outcome, never an identity correspondence.
                if let Some(last) = inputs.last() {
                    for v in last.values().filter(|v| v.is_string()) {
                        let mut candidates = observed.iter().filter(|(p, after)| {
                            p.as_str() != entity.identity_pointer
                                && *after == v
                                && initial.pointer(p).is_some_and(|before| before != *after)
                        });
                        if let Some((p, after)) = candidates.next() {
                            if candidates.next().is_none() {
                                fields.insert(p.clone(), Expected::Literal(value_hash(after)));
                            }
                        }
                    }
                }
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
                if let Some(paths) = op.recorded_step.and_then(|n| pending.remove(&n)) {
                    let pre = previous.ok_or("A nominated transition needs a preceding item read.")?;
                    if trace[pre].recorded_step.is_none() {
                        return Err("Include a recorded independent item read before the nominated transition.");
                    }
                    let prior = plan.steps[pre]
                        .witness
                        .as_mut()
                        .ok_or("A nominated transition lacks a proven subject.")?;
                    let changes = hypotheses::Changes::new(initial, &op.output, redactor);
                    for p in paths {
                        let (a, b) = changes
                            .observation(&p, redactor)
                            .filter(|_| p != entity.identity_pointer)
                            .ok_or("A nominated field must be a present, changed, non-sensitive business scalar on both item reads.")?;
                        prior.fields.insert(p.clone(), Expected::Literal(value_hash(a)));
                        fields.insert(p.clone(), Expected::Literal(value_hash(b)));
                        if !prior.nominated.contains(&p) {
                            prior.nominated.push(p.clone());
                        }
                        nominated.push(p);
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
                nominated,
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
                    // by the update. A numeric proposal must also occupy the
                    // same response pointer and pass the live rejection challenge.
                    let numeric = v.is_i64() || v.is_u64();
                    if !(numeric || v.as_str().is_some_and(|s| s.len() >= 12 && safe_segment(s))) || previous.output.pointer(&p) != Some(&v)
                    {
                        continue;
                    }
                    if let Some(entity) = entities.iter().find(|e| e.address == op.path && e.birth < j) {
                        let original = &trace[entity.birth];
                        let issued = if numeric {
                            original.output.pointer(&p) == Some(&v) && original.input.as_ref().and_then(|b| b.pointer(&p)).is_none()
                        } else {
                            leaves(&original.output)?.values().any(|x| x == &v)
                                && !leaves(original.input.as_ref().unwrap_or(&Value::Null))?.values().any(|x| x == &v)
                        };
                        let replaced = trace
                            .iter()
                            .skip(i + 1)
                            .find(|s| s.method == "GET" && same_target(s, op))
                            .and_then(|s| s.output.pointer(&p))
                            .is_some_and(|x| {
                                x != &v
                                    && if numeric {
                                        (x.is_i64() || x.is_u64()) && op.output.pointer(&p) == Some(x)
                                    } else {
                                        x.is_string() && leaves(&op.output).is_ok_and(|m| m.values().any(|v| v == x))
                                    }
                            });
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
            locator: e.locator.clone(),
            key_pointer: e.identity_pointer.clone(),
            numeric_value: trace[e.read].output.pointer(&e.identity_pointer).is_some_and(Value::is_number),
            acknowledgement: e.creation_id.clone(),
            complete_view: None,
            echoed_keys: Vec::new(),
        });
    }
    if trace.iter().enumerate().any(|(i, s)| s.method != "GET" && !justified.contains(&i)) {
        return Err("A recorded write has no independently witnessed subject and effect. Include item GETs before and after the change.");
    }
    if !pending.is_empty() {
        return Err("A nomination must address an observed GET after a same-subject mutation.");
    }
    super::relations::bind_echoed_keys(&mut plan, &trace, &entities)?;
    super::relations::bind(&mut plan, &trace, &entities, context)?;
    plan.unverified = Some(hypotheses::Unverified::discover(&plan, &trace, redactor)?);
    plan.validate(redactor)?;
    Ok(plan)
}
