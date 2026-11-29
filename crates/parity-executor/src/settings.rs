//! Configuration, from the environment only.
//!
//! Secrets are read from a file named by `<NAME>_FILE`, or from `<NAME>` itself. Nothing has a
//! built-in secret default. `.env.example` beside this crate lists every variable.

use crate::limits::Limits;
use crate::netpolicy::Cidr;
use crate::supervisor::SupervisorSettings;
use ed25519_dalek::{SigningKey, VerifyingKey};
use std::path::PathBuf;
use std::time::Duration;
use zeroize::Zeroizing;

pub struct Settings {
    pub executor_id: String,
    pub control_url: String,
    pub control_keys: Vec<VerifyingKey>,
    pub sealing_key: crypto_box::SecretKey,
    pub signing_key: SigningKey,
    pub supervisor: SupervisorSettings,
    /// How long one poll may be held open by the control plane.
    pub poll_wait: Duration,
    /// Runs are cancelled when the control plane has been unreachable this long.
    pub control_loss: Duration,
}

type Env<'a> = &'a dyn Fn(&str) -> Option<String>;

fn plain(env: Env, name: &str) -> Option<String> {
    env(name).map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

fn required(env: Env, name: &str) -> Result<String, String> {
    plain(env, name).ok_or_else(|| format!("{name} is not set"))
}

/// `<NAME>_FILE` (a path) wins over `<NAME>` (the value).
fn secret(env: Env, name: &str) -> Result<Zeroizing<String>, String> {
    if let Some(path) = plain(env, &format!("{name}_FILE")) {
        let text = std::fs::read_to_string(&path).map_err(|e| format!("{name}_FILE: cannot read {path}: {e}"))?;
        return Ok(Zeroizing::new(text.trim().to_string()));
    }
    plain(env, name)
        .map(Zeroizing::new)
        .ok_or_else(|| format!("neither {name}_FILE nor {name} is set"))
}

fn number<T: std::str::FromStr>(env: Env, name: &str, default: T) -> Result<T, String> {
    match plain(env, name) {
        Some(text) => text.parse().map_err(|_| format!("{name}: `{text}` is not a valid number")),
        None => Ok(default),
    }
}

fn list(env: Env, name: &str) -> Vec<String> {
    plain(env, name)
        .map(|text| {
            text.split(',')
                .map(|item| item.trim().to_string())
                .filter(|item| !item.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

/// The control plane is reached over HTTPS. Plain HTTP is accepted only for loopback, which is
/// what a local stand-in uses.
pub fn check_control_url(raw: &str) -> Result<String, String> {
    let parsed = url::Url::parse(raw).map_err(|e| format!("PARITY_EXECUTOR_CONTROL_URL is not a URL: {e}"))?;
    let loopback = match parsed.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain(host)) => host == "localhost",
        None => false,
    };
    match parsed.scheme() {
        "https" => {}
        "http" if loopback => {}
        _ => return Err("PARITY_EXECUTOR_CONTROL_URL must be https (http is accepted for loopback only)".to_string()),
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("PARITY_EXECUTOR_CONTROL_URL must not contain credentials".to_string());
    }
    Ok(raw.trim_end_matches('/').to_string())
}

impl Settings {
    pub fn from_env(env: Env) -> Result<Settings, String> {
        let executor_id = required(env, "PARITY_EXECUTOR_ID")?;
        let control_url = check_control_url(&required(env, "PARITY_EXECUTOR_CONTROL_URL")?)?;
        let mut control_keys = Vec::new();
        for key in secret(env, "PARITY_EXECUTOR_CONTROL_PUBLIC_KEYS")?
            .split([',', '\n'])
            .map(str::trim)
            .filter(|k| !k.is_empty())
        {
            control_keys.push(crate::keys::verifying_key(key).map_err(|e| format!("PARITY_EXECUTOR_CONTROL_PUBLIC_KEYS: {e}"))?);
        }
        if control_keys.is_empty() {
            return Err("PARITY_EXECUTOR_CONTROL_PUBLIC_KEYS holds no key".to_string());
        }
        let sealing_key = crate::keys::sealing_secret(&secret(env, "PARITY_EXECUTOR_SEALING_KEY")?)
            .map_err(|e| format!("PARITY_EXECUTOR_SEALING_KEY: {e}"))?;
        let signing_key = crate::keys::signing_key(&secret(env, "PARITY_EXECUTOR_SIGNING_KEY")?)
            .map_err(|e| format!("PARITY_EXECUTOR_SIGNING_KEY: {e}"))?;

        let denied_cidrs = list(env, "PARITY_EXECUTOR_DENY_CIDRS");
        for block in &denied_cidrs {
            Cidr::parse(block).map_err(|e| format!("PARITY_EXECUTOR_DENY_CIDRS: {e}"))?;
        }
        let defaults = Limits::default_caps();
        let caps = Limits {
            max_duration_ms: number(env, "PARITY_EXECUTOR_MAX_DURATION_MS", defaults.max_duration_ms)?,
            max_requests: number(env, "PARITY_EXECUTOR_MAX_REQUESTS", defaults.max_requests)?,
            max_response_bytes: number(env, "PARITY_EXECUTOR_MAX_RESPONSE_BYTES", defaults.max_response_bytes)?,
            max_total_response_bytes: number(env, "PARITY_EXECUTOR_MAX_TOTAL_RESPONSE_BYTES", defaults.max_total_response_bytes)?,
            max_scenarios: number(env, "PARITY_EXECUTOR_MAX_SCENARIOS", defaults.max_scenarios)?,
            concurrency: number(env, "PARITY_EXECUTOR_MAX_CONCURRENCY", defaults.concurrency)?,
            requests_per_second: number(env, "PARITY_EXECUTOR_MAX_REQUESTS_PER_SECOND", defaults.requests_per_second)?,
            request_timeout_ms: number(env, "PARITY_EXECUTOR_MAX_REQUEST_TIMEOUT_MS", defaults.request_timeout_ms)?,
        };
        let work_root = PathBuf::from(required(env, "PARITY_EXECUTOR_WORK_DIR")?);
        if !work_root.is_dir() {
            return Err(format!("PARITY_EXECUTOR_WORK_DIR: {} is not a directory", work_root.display()));
        }
        let run_uid = plain(env, "PARITY_EXECUTOR_RUN_UID")
            .map(|v| v.parse::<u32>().map_err(|_| "PARITY_EXECUTOR_RUN_UID is not a number".to_string()))
            .transpose()?;
        let run_gid = plain(env, "PARITY_EXECUTOR_RUN_GID")
            .map(|v| v.parse::<u32>().map_err(|_| "PARITY_EXECUTOR_RUN_GID is not a number".to_string()))
            .transpose()?;
        if run_uid.is_some() != run_gid.is_some() {
            return Err("PARITY_EXECUTOR_RUN_UID and PARITY_EXECUTOR_RUN_GID must be set together".to_string());
        }
        let mut denied_host_suffixes = vec!["x1991labs.com".to_string()];
        denied_host_suffixes.extend(list(env, "PARITY_EXECUTOR_DENY_HOST_SUFFIXES"));
        if let Some(host) = url::Url::parse(&control_url).ok().and_then(|u| u.host_str().map(str::to_string)) {
            denied_host_suffixes.push(host);
        }
        let supervisor = SupervisorSettings {
            child_program: std::env::current_exe().map_err(|e| format!("cannot find this executable: {e}"))?,
            work_root,
            max_concurrent_runs: number(env, "PARITY_EXECUTOR_MAX_CONCURRENT_RUNS", 2usize)?.max(1),
            caps,
            cancel_grace: Duration::from_millis(number(env, "PARITY_EXECUTOR_CANCEL_GRACE_MS", 8_000u64)?),
            denied_cidrs,
            denied_host_suffixes,
            user_agent: plain(env, "PARITY_EXECUTOR_USER_AGENT").unwrap_or_else(|| {
                concat!(
                    "parity/",
                    env!("CARGO_PKG_VERSION"),
                    " (managed execution; +https://parity.x1991labs.com)"
                )
                .to_string()
            }),
            max_output_bytes: number(env, "PARITY_EXECUTOR_MAX_OUTPUT_BYTES", 256usize * 1024 * 1024)?,
            run_uid,
            run_gid,
            max_concurrent_probes: number(env, "PARITY_EXECUTOR_MAX_PROBES", 4usize)?.max(1),
            #[cfg(feature = "test-hooks")]
            test_child_env: [
                "PARITY_EXECUTOR_TEST_RESOLVE",
                "PARITY_EXECUTOR_TEST_PUBLIC",
                "PARITY_EXECUTOR_TEST_ROOT_CA",
                "PARITY_EXECUTOR_TEST_PLAIN_HTTP",
            ]
            .iter()
            .filter_map(|name| env(name).map(|value| (name.to_string(), value)))
            .collect(),
        };
        Ok(Settings {
            executor_id,
            control_url,
            control_keys,
            sealing_key,
            signing_key,
            supervisor,
            poll_wait: Duration::from_secs(number(env, "PARITY_EXECUTOR_POLL_WAIT_S", 25u64)?.clamp(1, 55)),
            control_loss: Duration::from_secs(number(env, "PARITY_EXECUTOR_CONTROL_LOSS_S", 120u64)?.max(1)),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_control_plane_must_be_https_unless_it_is_loopback() {
        assert!(check_control_url("https://parity.x1991labs.com").is_ok());
        assert!(check_control_url("http://127.0.0.1:8787").is_ok());
        assert!(check_control_url("http://localhost:8787/").is_ok());
        assert!(check_control_url("http://parity.x1991labs.com").is_err());
        assert!(check_control_url("http://10.0.0.5:8787").is_err());
        assert!(check_control_url("https://user:pw@parity.x1991labs.com").is_err());
        assert!(check_control_url("ftp://parity.x1991labs.com").is_err());
    }

    #[test]
    fn missing_keys_are_an_error_not_a_default() {
        let env = |name: &str| match name {
            "PARITY_EXECUTOR_ID" => Some("exec-1".to_string()),
            "PARITY_EXECUTOR_CONTROL_URL" => Some("https://parity.x1991labs.com".to_string()),
            _ => None,
        };
        let error = Settings::from_env(&env).err().unwrap();
        assert!(error.contains("PARITY_EXECUTOR_CONTROL_PUBLIC_KEYS"), "{error}");
    }
}
