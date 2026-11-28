//! Turns the `sources:` section of the configuration into scenarios.

pub mod discover;
pub mod import;
pub mod openapi;
pub mod postman;

use crate::config::{Config, ConfigError, RequestsSource, SourceSpec};
use crate::scenario::{self, Scenario, SourceKind};
use serde_json::Value;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct SourceSummary {
    pub kind: SourceKind,
    pub label: String,
    pub scenarios: usize,
}

#[derive(Debug, Default)]
pub struct Loaded {
    pub scenarios: Vec<Scenario>,
    pub sources: Vec<SourceSummary>,
    pub warnings: Vec<String>,
}

fn read(path: &Path, what: &str) -> Result<String, ConfigError> {
    std::fs::read_to_string(path).map_err(|e| ConfigError::new(format!("cannot read {what}: {e}")).in_file(path))
}

fn display(config: &Config, path: &Path) -> String {
    path.strip_prefix(&config.base_dir)
        .unwrap_or(path)
        .to_string_lossy()
        .trim_start_matches("./")
        .to_string()
}

fn parse_document(raw: &str, path: &Path) -> Result<Value, ConfigError> {
    // YAML is a superset of JSON for our purposes, so one parser handles both.
    serde_yaml_ng::from_str::<Value>(raw).map_err(|e| ConfigError::from_yaml(e, path))
}

fn workflow_files(root: &Path) -> Result<Vec<PathBuf>, ConfigError> {
    if root.is_file() {
        return Ok(vec![root.to_path_buf()]);
    }
    if !root.is_dir() {
        return Err(ConfigError::new("workflow path does not exist")
            .in_file(root)
            .hint("create the directory or fix `sources[].workflows`"));
    }
    let mut files = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let entries = std::fs::read_dir(&dir).map_err(|e| ConfigError::new(format!("cannot list directory: {e}")).in_file(&dir))?;
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if matches!(path.extension().and_then(|e| e.to_str()), Some("yaml") | Some("yml")) {
                files.push(path);
            }
        }
    }
    files.sort();
    Ok(files)
}

/// Every API description the configuration names, read and made self-contained, with the
/// label it is known by. Swagger 2 documents are converted, as they are for generation.
pub fn openapi_documents(config: &Config) -> Result<Vec<(String, serde_json::Value)>, ConfigError> {
    let mut out = Vec::new();
    for file in config.sources.iter().filter_map(|spec| spec.openapi.as_ref()) {
        let path = config.resolve_path(file);
        let mut document = parse_document(&read(&path, "OpenAPI document")?, &path)?;
        if document.get("swagger").is_some() {
            document = import::swagger2_to_openapi3(document).map_err(|e| e.in_file(&path))?;
        }
        let document = openapi::bundle(document, &path).map_err(|e| if e.file.is_none() { e.in_file(&path) } else { e })?;
        out.push((display(config, &path), document));
    }
    Ok(out)
}

/// The directories and files the configuration reads workflows from.
pub fn workflow_roots(config: &Config) -> Vec<std::path::PathBuf> {
    config
        .sources
        .iter()
        .filter_map(|spec| spec.workflows.as_ref())
        .map(|dir| config.resolve_path(dir))
        .collect()
}

/// A base path written in the configuration: always a path.
fn normalise_base_path(raw: &str) -> String {
    let path = if raw.starts_with('/') || raw.is_empty() {
        raw.to_string()
    } else {
        format!("/{raw}")
    };
    path.trim_end_matches('/').to_string()
}

/// The path part of a `servers` URL. Descriptions write these as a path (`/api/v2`), as a full
/// URL, as a URL without its scheme (`//api.example.com/v4`) and as a bare address with no
/// scheme at all (`127.0.0.1:8055`, `api.example.com/v2`). Only the first is a path; in every
/// other form the path is what follows the address, and may be nothing.
fn server_path(raw: &str) -> String {
    let raw = raw.trim();
    let path = if raw.starts_with("//") {
        url::Url::parse(&format!("http:{raw}"))
            .map(|u| u.path().to_string())
            .unwrap_or_default()
    } else if raw.starts_with('/') || raw.is_empty() {
        raw.to_string()
    } else if raw.contains("://") {
        url::Url::parse(raw).map(|u| u.path().to_string()).unwrap_or_default()
    } else {
        url::Url::parse(&format!("http://{raw}"))
            .map(|u| u.path().to_string())
            .unwrap_or_default()
    };
    path.trim_end_matches('/').to_string()
}

/// The path an OpenAPI 3 description says its operations are served under: the path of the
/// first entry of `servers`, with its variables at their defaults.
/// `None` when it declares none, or one that cannot be resolved.
pub fn declared_base_path(document: &Value) -> Option<String> {
    // Swagger 2's `basePath` is already folded into the paths when the document is converted.
    if document.get("swagger").is_some() {
        return None;
    }
    let server = document.get("servers")?.as_array()?.first()?;
    let mut url = server.get("url")?.as_str()?.to_string();
    if let Some(variables) = server.get("variables").and_then(Value::as_object) {
        for (name, variable) in variables {
            if let Some(default) = variable.get("default").and_then(Value::as_str) {
                url = url.replace(&format!("{{{name}}}"), default);
            }
        }
    }
    if url.contains('{') {
        return None;
    }
    Some(server_path(&url)).filter(|b| !b.is_empty())
}

fn load_source(config: &Config, spec: &SourceSpec) -> Result<(SourceKind, String, Vec<Scenario>, Vec<String>), ConfigError> {
    let filter = openapi::Filter {
        include: spec.include.clone(),
        exclude: spec.exclude.clone(),
    };
    let mut warnings = Vec::new();
    if let Some(file) = &spec.openapi {
        let path = config.resolve_path(file);
        let label = display(config, &path);
        let mut document = parse_document(&read(&path, "OpenAPI document")?, &path)?;
        let declared = declared_base_path(&document);
        // Swagger 2's `basePath` is folded into every path by the conversion below.
        let folded = document
            .get("swagger")
            .and_then(|_| document.get("basePath"))
            .and_then(Value::as_str)
            .map(normalise_base_path)
            .filter(|base| !base.is_empty());
        if document.get("swagger").is_some() {
            // Swagger 2 is read through the same generator, after conversion.
            document = import::swagger2_to_openapi3(document).map_err(|e| e.in_file(&path))?;
        }
        let document = openapi::bundle(document, &path).map_err(|e| if e.file.is_none() { e.in_file(&path) } else { e })?;
        let mut scenarios = openapi::generate(&document, &label, &config.generation, &filter, &spec.tags).map_err(|e| {
            if e.file.is_none() {
                e.in_file(&path)
            } else {
                e
            }
        })?;
        // An environment URL that already ends with a Swagger 2 base path is not given it twice.
        if let Some(base) = &folded {
            let included = |url: &str| {
                url::Url::parse(url)
                    .map(|u| u.path().trim_end_matches('/').ends_with(base.as_str()))
                    .unwrap_or(false)
            };
            if spec.base_path.is_none() && included(&config.environments.baseline.url) {
                for scenario in &mut scenarios {
                    for step in scenario
                        .setup
                        .iter_mut()
                        .chain(scenario.steps.iter_mut())
                        .chain(scenario.teardown.iter_mut())
                    {
                        if let Some(rest) = step.request.path.strip_prefix(base.as_str()) {
                            step.request.path = rest.to_string();
                        }
                    }
                    for binding in &mut scenario.bindings {
                        if let Some((method, path)) = binding.collection.split_once(' ') {
                            if let Some(rest) = path.strip_prefix(base.as_str()) {
                                binding.collection = format!("{method} {rest}");
                            }
                        }
                    }
                }
            }
        }
        // A description's paths are relative to the address it says the API is served at.
        // `/projects` under `servers: [{ url: /api/v2 }]` is `/api/v2/projects`.
        let base = match &spec.base_path {
            Some(explicit) => normalise_base_path(explicit),
            None => declared.clone().unwrap_or_default(),
        };
        if !base.is_empty() {
            let included = |url: &str| {
                url::Url::parse(url)
                    .map(|u| u.path().trim_end_matches('/').ends_with(base.as_str()))
                    .unwrap_or(false)
            };
            let (in_baseline, in_candidate) = (
                included(&config.environments.baseline.url),
                included(&config.environments.candidate.url),
            );
            if in_baseline != in_candidate {
                warnings.push(format!(
                    "{label}: the description is served under `{base}`, which one environment URL ends with and the other does not; requests are sent {} it, as the baseline needs",
                    if in_baseline { "without adding" } else { "under" }
                ));
            }
            if !in_baseline {
                for scenario in &mut scenarios {
                    for step in scenario
                        .setup
                        .iter_mut()
                        .chain(scenario.steps.iter_mut())
                        .chain(scenario.teardown.iter_mut())
                    {
                        step.request.path = format!("{base}{}", step.request.path);
                    }
                    for binding in &mut scenario.bindings {
                        if let Some((method, path)) = binding.collection.split_once(' ') {
                            binding.collection = format!("{method} {base}{path}");
                        }
                    }
                }
                if spec.base_path.is_none() {
                    warnings.push(format!(
                        "{label}: requests are sent under `{base}`, the base path the description declares. If the API is served elsewhere, set `base_path` on this source (`\"\"` sends the paths as written)"
                    ));
                }
            }
        }
        if scenarios.is_empty() {
            warnings.push(format!(
                "{label}: no scenarios were generated (check `include`/`exclude`, `generation.methods` and `generation.variations`)"
            ));
        }
        return Ok((SourceKind::Openapi, label, scenarios, warnings));
    }
    let (kind, label, mut scenarios) = if let Some(dir) = &spec.workflows {
        let root = config.resolve_path(dir);
        let mut scenarios = Vec::new();
        for file in workflow_files(&root)? {
            let label = display(config, &file);
            scenarios.extend(scenario::parse_workflows(&read(&file, "workflow")?, &file, &label)?);
        }
        (SourceKind::Workflow, display(config, &root), scenarios)
    } else if let Some(requests) = &spec.requests {
        match requests {
            RequestsSource::File(file) => {
                let path = config.resolve_path(file);
                let label = display(config, &path);
                let scenarios = scenario::parse_requests(&read(&path, "requests file")?, &path, &label)?;
                (SourceKind::Request, label, scenarios)
            }
            RequestsSource::Inline(items) => (
                SourceKind::Request,
                "parity.yaml (inline requests)".to_string(),
                scenario::parse_inline_requests(items)?,
            ),
        }
    } else if let Some(file) = &spec.postman {
        let path = config.resolve_path(file);
        let label = display(config, &path);
        let document = parse_document(&read(&path, "Postman collection")?, &path)?;
        let (scenarios, import_warnings) =
            postman::import(&document, &label).map_err(|e| if e.file.is_none() { e.in_file(&path) } else { e })?;
        warnings.extend(import_warnings);
        (SourceKind::Postman, label, scenarios)
    } else if let Some(file) = spec.har.as_ref().or(spec.curl.as_ref()) {
        // Recorded and copied requests go through the same files a person would write by hand.
        let path = config.resolve_path(file);
        let label = display(config, &path);
        let text = read(&path, "recording")?;
        let (requests, notes) = if spec.har.is_some() {
            let host = url::Url::parse(&config.environments.baseline.url).ok().and_then(|u| {
                u.host_str().map(|h| match u.port() {
                    Some(port) => format!("{h}:{port}"),
                    None => h.to_string(),
                })
            });
            import::from_har(&text, host.as_deref())
        } else {
            import::from_curl(&text)
        }
        .map_err(|e| if e.file.is_none() { e.in_file(&path) } else { e })?;
        let outcome = import::write(requests, &label, notes);
        warnings.extend(outcome.notes.iter().map(|note| format!("{label}: {note}")));
        let mut scenarios = Vec::new();
        if let Some(yaml) = &outcome.workflows_yaml {
            scenarios.extend(scenario::parse_workflows(yaml, &path, &label)?);
        }
        if let Some(yaml) = &outcome.requests_yaml {
            scenarios.extend(scenario::parse_requests(yaml, &path, &label)?);
        }
        (SourceKind::Request, label, scenarios)
    } else {
        return Err(ConfigError::new(
            "a source must define one of `openapi`, `workflows`, `requests`, `postman`, `har` or `curl`",
        ));
    };
    scenarios.retain(|s| {
        filter.allows(&s.name)
            || (!filter.include.is_empty()
                && filter.include.iter().any(|p| openapi::glob_match(p, &s.id))
                && !filter.exclude.iter().any(|p| openapi::glob_match(p, &s.id)))
    });
    for s in &mut scenarios {
        s.tags.extend(spec.tags.iter().cloned());
    }
    Ok((kind, label, scenarios, warnings))
}

/// Loads every configured source. Fails on anything that would make the run
/// misleading (duplicate ids, variables that nothing defines).
pub fn load(config: &Config) -> Result<Loaded, ConfigError> {
    let mut loaded = Loaded::default();
    for spec in &config.sources {
        let (kind, label, mut scenarios, warnings) = load_source(config, spec)?;
        if let Some(source_rules) = &spec.compare {
            for s in &mut scenarios {
                s.comparison = Some(match &s.comparison {
                    Some(own) => source_rules.merged(own),
                    None => source_rules.clone(),
                });
            }
        }
        loaded.sources.push(SourceSummary {
            kind,
            label,
            scenarios: scenarios.len(),
        });
        loaded.warnings.extend(warnings);
        loaded.scenarios.extend(scenarios);
    }

    let mut seen = std::collections::HashMap::new();
    for s in &loaded.scenarios {
        if let Some(previous) = seen.insert(s.id.clone(), s.source.file.clone()) {
            return Err(ConfigError::new(format!(
                "two scenarios share the id `{}` ({} and {})",
                s.id,
                previous.unwrap_or_else(|| "inline".into()),
                s.source.file.clone().unwrap_or_else(|| "inline".into())
            ))
            .hint("give one of them an explicit `id`"));
        }
    }

    // A variable is usable only if both environments will have it.
    let envs = &config.environments;
    let shared: Vec<&str> = envs
        .baseline
        .variables
        .keys()
        .filter(|k| envs.candidate.variables.contains_key(*k))
        .map(|k| k.as_str())
        .collect();
    for s in &loaded.scenarios {
        if let Some((step, name)) = s.undefined_variables(&shared).into_iter().next() {
            let one_sided = envs.baseline.variables.contains_key(&name) != envs.candidate.variables.contains_key(&name);
            let mut err = ConfigError::new(format!(
                "scenario `{}`: step `{step}` uses `{{{{{name}}}}}`, which nothing defines",
                s.name
            ));
            if let Some(file) = &s.source.file {
                err = err.in_file(config.resolve_path(file));
            }
            return Err(err.hint(if one_sided {
                format!("`{name}` is set for only one environment; define it under both environments' `variables`")
            } else {
                format!("add `{name}` to the scenario's `variables`, to both environments' `variables`, or `extract` it in an earlier step")
            }));
        }
        if s.source.kind == SourceKind::Workflow && s.state_verified() == Some(false) {
            loaded.warnings.push(format!(
                "workflow `{}` ends on a mutation that is never read back. Matching responses do not prove matching state — add a follow-up GET.",
                s.name
            ));
        }
    }
    if loaded.scenarios.is_empty() {
        loaded
            .warnings
            .push("no scenarios found — add `sources` to parity.yaml (an OpenAPI document, workflows or requests)".to_string());
    }
    Ok(loaded)
}
