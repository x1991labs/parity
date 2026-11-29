//! The first exact-vacancy preview stored last-segment locators implicitly.
//! Verify its original receipt before restoring that representation in memory.
use super::*;

pub(super) fn open(mut raw: Value) -> Result<Frozen, &'static str> {
    const ERROR: &str = "This preview lacks a valid exact-address proof. Relearn it from the recording on a restored baseline.";
    let digest_fields = [
        "version",
        "plan",
        "recording_sha256",
        "context_sha256",
        "conditional_probes",
        "baseline_observations",
    ];
    let signed: Vec<_> = digest_fields.iter().map(|k| &raw[k]).collect();
    if raw["sha256"].as_str() != Some(&digest(&serde_json::to_vec(&signed).unwrap())) {
        return Err(ERROR);
    }
    let mut paths = Vec::new();
    let guards = raw.pointer("/plan/guards").and_then(Value::as_array).ok_or(ERROR)?;
    let steps = raw.pointer("/plan/steps").and_then(Value::as_array).ok_or(ERROR)?;
    if steps.len() > MAX_STEPS || guards.len() > steps.len() {
        return Err(ERROR);
    }
    for g in guards {
        let write = g["write"].as_u64().ok_or(ERROR)? as usize;
        let read = g["item_read"].as_u64().ok_or(ERROR)? as usize;
        if write >= read || g["key_pointer"].as_str().is_none() || g.get("locator").is_some() {
            return Err(ERROR);
        }
        let path = steps
            .get(read)
            .and_then(|s| s["path"].as_array())
            .filter(|p| !p.is_empty())
            .ok_or(ERROR)?;
        paths.push((write, read, path.clone()));
    }
    for (g, (_, _, path)) in raw
        .pointer_mut("/plan/guards")
        .and_then(Value::as_array_mut)
        .ok_or(ERROR)?
        .iter_mut()
        .zip(&paths)
    {
        g["locator"] = serde_json::to_value(Locator::Path {
            index: path.len() - 1,
            suffix: String::new(),
        })
        .unwrap();
    }
    for (i, s) in raw
        .pointer_mut("/plan/steps")
        .and_then(Value::as_array_mut)
        .ok_or(ERROR)?
        .iter_mut()
        .enumerate()
    {
        if s.get("subject").is_some() || s.get("query_bindings").is_some() {
            return Err(ERROR);
        }
        let path = s["path"].as_array().ok_or(ERROR)?;
        if let Some((write, _, _)) = paths
            .iter()
            .filter(|(w, _, prefix)| *w < i && path.starts_with(prefix))
            .max_by_key(|(_, _, p)| p.len())
        {
            s["subject"] = serde_json::json!(write);
        }
    }
    serde_json::from_value(raw).map_err(|_| ERROR)
}
