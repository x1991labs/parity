//! Compile a data-owner-designated complete listing without requesting a
//! handwritten route or response map. The declaration of completeness comes
//! from the caller; one successful HTTP response cannot establish it.
use super::learn::{entities, parse, Exchange};
use super::*;

fn arrays<'a>(value: &'a Value, pointer: String, out: &mut Vec<(String, &'a [Value])>) {
    match value {
        Value::Array(rows) => out.push((pointer, rows)),
        Value::Object(obj) => {
            for (k, v) in obj {
                arrays(v, format!("{pointer}/{}", pointer_key(k)), out);
            }
        }
        _ => {}
    }
}

pub fn from_capture(journey: &[u8], capture: &[u8], page_ends: &[String], redactor: &Redactor) -> Result<Vec<u8>, &'static str> {
    let trace = parse(journey, redactor)?;
    let listing = parse(capture, redactor)?;
    let [request] = listing.as_slice() else {
        return Err("Supply one explicitly authorized read-only inventory exchange.");
    };
    if !(200..300).contains(&request.status) || !matches!(request.method.as_str(), "GET" | "POST") {
        return Err("The inventory must be a successful, explicitly read-only GET or POST.");
    }
    // Use the HAR origin only to check that both captures describe one API.
    // Execution always takes its destination and credentials from the project.
    fn origin(bytes: &[u8]) -> Option<url::Origin> {
        let har: Value = serde_json::from_slice(bytes).ok()?;
        url::Url::parse(har.pointer("/log/entries/0/request/url")?.as_str()?)
            .ok()
            .map(|u| u.origin())
    }
    if origin(journey) != origin(capture) {
        return Err("Capture the journey and inventory from the same demonstration origin.");
    }
    let mut lists = Vec::new();
    arrays(&request.output, String::new(), &mut lists);
    let mut found = Vec::new();
    for entity in entities(&trace)? {
        let id = trace[entity.read]
            .output
            .pointer(&entity.identity_pointer)
            .ok_or("Missing recorded item identity.")?;
        let final_read = trace
            .iter()
            .rev()
            .find(|op| op.method == "GET" && entity.item(op))
            .ok_or("Missing demonstrated item.")?;
        let example = leaves(&final_read.output)?;
        for (items, rows) in &lists {
            for row in *rows {
                let fields = leaves(row)?;
                let id_paths: Vec<_> = fields
                    .iter()
                    .filter(|(p, v)| *v == id && p.rsplit('/').next() == entity.identity_pointer.rsplit('/').next())
                    .collect();
                let [(identity, _)] = id_paths.as_slice() else {
                    continue;
                };
                let corroborated = fields.iter().any(|(p, v)| {
                    p != *identity
                        && v != id
                        && v.is_string()
                        && example.iter().any(|(q, x)| q.rsplit('/').next() == p.rsplit('/').next() && x == v)
                });
                if corroborated {
                    found.push((entity.birth, items.clone(), (*identity).clone()));
                }
            }
        }
    }
    let [(birth, items, identity)] = found.as_slice() else {
        return Err("The complete listing must contain exactly one identifiable demonstrated subject with a matching business field. Supply explicit collection metadata if it is ambiguous.");
    };
    let mut completion = Vec::new();
    for pointer in page_ends {
        let expect = match request.output.pointer(pointer) {
            None => CompletionValue::Absent(true),
            Some(v) if v.is_null() || v == &Value::Bool(false) => CompletionValue::Equals(v.clone()),
            _ => return Err("A selected page-end marker must be absent, null or false on the demonstrated last page."),
        };
        completion.push(Completion {
            pointer: pointer.clone(),
            expect,
        });
    }
    fn path(op: &Exchange) -> String {
        format!("/{}", op.path.join("/"))
    }
    let view = ItemView {
        collection_path: path(&trace[*birth]),
        items_pointer: items.clone(),
        identity_pointer: identity.clone(),
        request: Some(InventoryRequest {
            method: request.method.clone(),
            path: path(request),
            query: request.query.clone(),
            body: request.input.clone(),
        }),
        completion,
        predicates: BTreeMap::new(),
    };
    if !view.valid(redactor) {
        return Err("The capture does not produce a safe bounded inventory declaration.");
    }
    serde_json::to_vec(&serde_json::json!({"complete_item_views":[view],"inventory_capture_sha256":digest(capture)}))
        .map_err(|_| "Cannot encode inventory evidence.")
}
