//! The verification probe: one GET of one origin's well-known challenge URL.
//!
//! A workspace proves it controls an origin by serving a token at
//! `https://<host>[:port]/.well-known/parity-challenge/<challenge id>`. The control plane makes no
//! request to a customer's host; it signs a probe, and this module carries it out through
//! [`GuardedTransport`], **constructed exactly as for a run and not modified**, so that a
//! verification request and a comparison request cannot diverge: the same name rules, the same
//! exact-origin authorisation, the same resolver that returns only what it validated, the same
//! peer-address check, no redirect followed, no proxy.
//!
//! The probe is its own authorisation: one origin, until the probe expires. It carries no
//! credential and has no field one could be put in. The request is built here, not received.
//!
//! What leaves this module about the response is four facts ([`ProbeFacts`]): whether anything
//! answered, whether the body was the token, the address that was validated and connected to,
//! and a failure class. No status code, no header, no byte of the body, no error text.

use crate::destination::{parse_target, Authorisation, Destination, HostRules, RefusalCode};
use crate::guard::{GuardOptions, GuardedTransport};
use crate::job::{open_probe, Envelope, Probe, MAX_PROBE_BODY_BYTES, MAX_PROBE_TIMEOUT_MS};
use crate::limits::{Budget, Limits};
use crate::netpolicy::{Cidr, NetPolicy};
use crate::resolve::{Lookup, ResolveRefusal};
use parity_engine::report::TransportErrorKind;
use parity_engine::transport::{HttpOptions, PreparedRequest, Side, Transport};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Write as _;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;
use subtle::ConstantTimeEq;
use tokio::io::AsyncBufReadExt as _;
use tokio_util::sync::CancellationToken;

/// Where the token is served, before the challenge id.
pub const CHALLENGE_PATH: &str = "/.well-known/parity-challenge/";
/// Names the traffic to a host's operator. A probe is not a run and says so.
pub const PROBE_USER_AGENT: &str = "parity-verification/1 (+https://parity.x1991labs.com; destination ownership check)";

/// Why a probe did not match. `None` only with `matched: true`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProbeFailure {
    /// The body was the token.
    None,
    /// The URL was refused before anything was resolved (name rules, an address literal).
    DestinationRefused,
    /// The name has no addresses.
    NoAddress,
    /// At least one address of the name is not a public one. Nothing was sent.
    AddressNotPublic,
    /// The lookup itself failed. Proves nothing.
    DnsUnavailable,
    /// No TCP connection, or the connection ended before a complete HTTP response. Proves nothing.
    Connect,
    /// The handshake or certificate verification failed. Proves nothing.
    Tls,
    /// No complete answer in time. Proves nothing.
    Timeout,
    /// Status 300–399. Never followed, wherever it points.
    Redirect,
    /// Any other status than 200.
    HttpStatus,
    /// Status 200 that is not `text/plain`.
    ContentType,
    /// More body than a token can be.
    BodyTooLarge,
    /// A readable body that is not the token.
    TokenMismatch,
    /// The executor's own failure. Proves nothing; nothing of the response is reported.
    Executor,
}

/// Everything a probe says about what it found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProbeFacts {
    /// An HTTP response was received from the origin, whatever it was.
    pub answered: bool,
    /// The body, less surrounding ASCII whitespace, had the expected SHA-256.
    pub matched: bool,
    /// The peer address of the connection, which the resolver validated. `None` when no
    /// response arrived on a connection.
    pub address: Option<IpAddr>,
    pub failure: ProbeFailure,
}

impl ProbeFacts {
    fn unanswered(failure: ProbeFailure, address: Option<IpAddr>) -> ProbeFacts {
        ProbeFacts {
            answered: false,
            matched: false,
            address,
            failure,
        }
    }

    fn answered(failure: ProbeFailure, address: IpAddr) -> ProbeFacts {
        ProbeFacts {
            answered: true,
            matched: false,
            address: Some(address),
            failure,
        }
    }

    /// The executor's own failure: nothing is said about the destination.
    pub fn executor() -> ProbeFacts {
        ProbeFacts::unanswered(ProbeFailure::Executor, None)
    }

    /// Whether the four facts agree with each other. A probe process that prints facts that
    /// do not is treated as broken.
    pub fn consistent(&self) -> bool {
        let answered_class = matches!(
            self.failure,
            ProbeFailure::Redirect
                | ProbeFailure::HttpStatus
                | ProbeFailure::ContentType
                | ProbeFailure::BodyTooLarge
                | ProbeFailure::TokenMismatch
        );
        if self.matched {
            return self.answered && self.failure == ProbeFailure::None && self.address.is_some();
        }
        self.failure != ProbeFailure::None && self.answered == answered_class && (!self.answered || self.address.is_some())
    }
}

/// What a probe needs besides itself: where addresses come from, which are refused, and which
/// names are.
pub struct ProbeEnvironment {
    pub lookup: Arc<dyn Lookup>,
    pub policy: Arc<NetPolicy>,
    pub hosts: HostRules,
    /// TEST BUILDS ONLY: an extra trusted root, DER-encoded, for a local TLS server.
    #[cfg(feature = "test-hooks")]
    pub test_root_certificate: Option<Vec<u8>>,
}

/// The URL a probe requests. Built from the origin and the challenge id, never received.
pub fn challenge_url(probe: &Probe) -> String {
    let port = if probe.origin.port == 443 {
        String::new()
    } else {
        format!(":{}", probe.origin.port)
    };
    format!("https://{}{port}{CHALLENGE_PATH}{}", probe.origin.host, probe.challenge_id)
}

/// `text/plain`, case-insensitively, with or without parameters.
fn is_text_plain(value: &str) -> bool {
    value
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .eq_ignore_ascii_case("text/plain")
}

/// Whether `body`, less surrounding ASCII whitespace (TAB, LF, FF, CR, SPACE), has the SHA-256
/// `expected_hex`. The two digests are compared in constant time.
fn body_matches(body: &[u8], expected_hex: &str) -> bool {
    let Ok(expected) = hex::decode(expected_hex) else { return false };
    let digest = Sha256::digest(body.trim_ascii());
    expected.len() == digest.len() && bool::from(digest.as_slice().ct_eq(&expected))
}

/// Carries out one probe: exactly one request, and four facts about the answer.
pub async fn carry_out(probe: &Probe, environment: ProbeEnvironment, clock: impl Fn() -> u64 + Send + Sync + 'static) -> ProbeFacts {
    if probe.origin.scheme != "https" {
        return ProbeFacts::unanswered(ProbeFailure::DestinationRefused, None);
    }
    let timeout_ms = probe.timeout_ms.clamp(1, MAX_PROBE_TIMEOUT_MS);
    let max_body_bytes = probe.max_body_bytes.clamp(1, MAX_PROBE_BODY_BYTES);
    let url = challenge_url(probe);

    // The URL was built from the probe's fields; make sure it denotes exactly the origin that was
    // signed and the challenge path, and nothing a crafted host could have turned it into
    // (`host/..`, `user@host`, `host#`, an address in any spelling, a denied name).
    let hosts = environment.hosts;
    match parse_target(&url, &hosts) {
        Ok(target) => {
            let origin = &target.origin;
            let same = origin.scheme == "https" && origin.host == probe.origin.host && origin.port == probe.origin.port;
            if !same || target.url != url {
                return ProbeFacts::unanswered(ProbeFailure::DestinationRefused, None);
            }
        }
        Err(_) => return ProbeFacts::unanswered(ProbeFailure::DestinationRefused, None),
    }

    // The probe is its own authorisation: this one origin, until the probe expires.
    let destination = Destination {
        scheme: "https".to_string(),
        host: probe.origin.host.clone(),
        port: probe.origin.port,
        verified_until: probe.expires_at,
        method: None,
    };
    let authorisation = match Authorisation::new(&url, &url, &[destination], hosts, clock()) {
        Ok(authorisation) => authorisation,
        Err(refusal) => return ProbeFacts::unanswered(refused_before_sending(refusal.code), None),
    };
    // One request: no retry, no second attempt on another address.
    let limits = Limits {
        max_duration_ms: timeout_ms,
        max_requests: 1,
        max_response_bytes: max_body_bytes,
        max_total_response_bytes: max_body_bytes,
        max_scenarios: 1,
        concurrency: 1,
        requests_per_second: 1,
        request_timeout_ms: timeout_ms,
    };
    let budget = Arc::new(Budget::new(limits, CancellationToken::new()));
    let transport = match GuardedTransport::new(
        authorisation,
        environment.lookup,
        environment.policy,
        budget.clone(),
        GuardOptions {
            http: HttpOptions {
                timeout: Duration::from_millis(timeout_ms),
                baseline_timeout: None,
                candidate_timeout: None,
                max_response_bytes: max_body_bytes as usize,
                connect_retries: 0,
            },
            allow_mutations: false,
            user_agent: PROBE_USER_AGENT.to_string(),
            run_label: format!("probe:{}", probe.probe_id),
            #[cfg(feature = "test-hooks")]
            test_root_certificate: environment.test_root_certificate,
        },
    ) {
        Ok(transport) => transport.with_clock(clock),
        Err(_) => return ProbeFacts::executor(),
    };
    let request = PreparedRequest {
        method: "GET".to_string(),
        url,
        headers: vec![("accept".to_string(), "text/plain".to_string())],
        body: None,
    };
    let outcome = transport.send(Side::Baseline, &request).await;
    // The only source of the address: the peer the guard's connection check approved.
    let peer = transport.last_peer().map(|socket| socket.ip());
    if budget.faulted().is_some() {
        // A connection to an address the resolver did not validate. Ours; say nothing more.
        return ProbeFacts::executor();
    }
    match outcome {
        Ok(response) => {
            let Some(address) = peer else { return ProbeFacts::executor() };
            if (300..400).contains(&response.status) {
                return ProbeFacts::answered(ProbeFailure::Redirect, address);
            }
            if response.status != 200 {
                return ProbeFacts::answered(ProbeFailure::HttpStatus, address);
            }
            let content_type = response.headers.iter().find(|(name, _)| name.eq_ignore_ascii_case("content-type"));
            if !content_type.is_some_and(|(_, value)| is_text_plain(value)) {
                return ProbeFacts::answered(ProbeFailure::ContentType, address);
            }
            if response.body.len() as u64 > max_body_bytes {
                return ProbeFacts::answered(ProbeFailure::BodyTooLarge, address);
            }
            if body_matches(&response.body, &probe.expected_body_sha256) {
                ProbeFacts {
                    answered: true,
                    matched: true,
                    address: Some(address),
                    failure: ProbeFailure::None,
                }
            } else {
                ProbeFacts::answered(ProbeFailure::TokenMismatch, address)
            }
            // The body, its length and its digest end here. None of them is returned or logged.
        }
        Err(error) => {
            if let Some(refusal) = transport.refusals().last() {
                let failure = match refusal.code {
                    RefusalCode::DeniedAddress => ProbeFailure::AddressNotPublic,
                    other => refused_before_sending(other),
                };
                return ProbeFacts::unanswered(failure, None);
            }
            match error.kind {
                TransportErrorKind::Dns => {
                    let failure = match transport.resolver().last_refusal(&probe.origin.host.to_ascii_lowercase()) {
                        Some(ResolveRefusal::NoAddresses(_)) => ProbeFailure::NoAddress,
                        Some(ResolveRefusal::Denied(_)) => ProbeFailure::AddressNotPublic,
                        Some(ResolveRefusal::UnexpectedHost(_)) => ProbeFailure::Executor,
                        Some(ResolveRefusal::Failed(_)) | None => ProbeFailure::DnsUnavailable,
                    };
                    ProbeFacts::unanswered(failure, None)
                }
                TransportErrorKind::Tls => ProbeFacts::unanswered(ProbeFailure::Tls, None),
                TransportErrorKind::Timeout => ProbeFacts::unanswered(ProbeFailure::Timeout, peer),
                TransportErrorKind::TooLarge => match peer {
                    Some(address) => ProbeFacts::answered(ProbeFailure::BodyTooLarge, address),
                    None => ProbeFacts::executor(),
                },
                // Refused, unreachable, or closed before a complete response: nothing answered.
                TransportErrorKind::Connect | TransportErrorKind::Protocol => ProbeFacts::unanswered(ProbeFailure::Connect, peer),
                TransportErrorKind::Cancelled | TransportErrorKind::Template | TransportErrorKind::Blocked => ProbeFacts::executor(),
            }
        }
    }
}

/// A refusal made before any lookup. Definite about the destination, except an authorisation
/// that ran out (the probe waited too long here: ours, and it proves nothing about the host).
fn refused_before_sending(code: RefusalCode) -> ProbeFailure {
    match code {
        RefusalCode::MalformedUrl
        | RefusalCode::Scheme
        | RefusalCode::Userinfo
        | RefusalCode::AddressLiteral
        | RefusalCode::DeniedHostName => ProbeFailure::DestinationRefused,
        RefusalCode::DeniedAddress => ProbeFailure::AddressNotPublic,
        _ => ProbeFailure::Executor,
    }
}

// ───────────────────────────── the probe process ─────────────────────────────

/// The one line the supervisor writes to a probe process. No key, no credential.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProbeSetup {
    pub envelope: Envelope,
    /// The control plane's public keys, base64. The probe process verifies the probe again.
    pub control_keys: Vec<String>,
    pub executor_id: String,
    pub denied_cidrs: Vec<String>,
    pub denied_host_suffixes: Vec<String>,
}

async fn execute(setup: ProbeSetup) -> ProbeFacts {
    let mut keys = Vec::new();
    for key in &setup.control_keys {
        match crate::keys::verifying_key(key) {
            Ok(key) => keys.push(key),
            Err(_) => return ProbeFacts::executor(),
        }
    }
    let Ok(probe) = open_probe(&setup.envelope, &keys, &setup.executor_id) else {
        return ProbeFacts::executor();
    };
    let mut blocks = Vec::new();
    for block in &setup.denied_cidrs {
        match Cidr::parse(block) {
            Ok(block) => blocks.push(block),
            Err(_) => return ProbeFacts::executor(),
        }
    }
    let policy = NetPolicy::new().with_denied(blocks);
    let lookup: Arc<dyn Lookup> = Arc::new(crate::resolve::SystemLookup);
    let hosts = HostRules::default().with_denied_suffixes(setup.denied_host_suffixes.iter().cloned());
    // The same three variables as a run process. A probe is https by type, so the fourth
    // (plain http for loopback servers) is not read here.
    #[cfg(feature = "test-hooks")]
    let (lookup, policy, test_root_certificate) = match crate::child::test_environment() {
        Ok(test) => (test.lookup.unwrap_or(lookup), policy.with_test_public(test.public), test.root),
        Err(_) => return ProbeFacts::executor(),
    };
    carry_out(
        &probe,
        ProbeEnvironment {
            lookup,
            policy: Arc::new(policy),
            hosts,
            #[cfg(feature = "test-hooks")]
            test_root_certificate,
        },
        crate::unix_now,
    )
    .await
}

/// Entry point of `parity-executor run-probe`. Reads one line, prints one line, exits.
pub async fn main() -> i32 {
    // A panic message could quote data from a response; say where, not what.
    std::panic::set_hook(Box::new(|info| {
        let location = info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_default();
        eprintln!("internal error at {location}");
    }));
    let mut lines = tokio::io::BufReader::new(tokio::io::stdin()).lines();
    let facts = match lines.next_line().await {
        Ok(Some(line)) => match serde_json::from_str::<ProbeSetup>(&line) {
            Ok(setup) => execute(setup).await,
            Err(_) => ProbeFacts::executor(),
        },
        _ => ProbeFacts::executor(),
    };
    let code = if facts.failure == ProbeFailure::Executor { 1 } else { 0 };
    let mut out = std::io::stdout().lock();
    if let Ok(line) = serde_json::to_string(&facts) {
        let _ = writeln!(out, "{line}");
        let _ = out.flush();
    }
    code
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_url_is_built_from_the_origin_and_the_challenge_and_nothing_else() {
        let mut probe = Probe {
            version: 1,
            probe_id: "prb_1".to_string(),
            tenant_id: "ws_acme".to_string(),
            executor_id: "exec".to_string(),
            issued_at: 0,
            expires_at: 60,
            nonce: "0123456789abcdef".to_string(),
            origin: crate::job::ProbeOrigin {
                scheme: "https".to_string(),
                host: "api.acme-shop.com".to_string(),
                port: 443,
            },
            challenge_id: "0123456789abcdef0123456789abcdef".to_string(),
            expected_body_sha256: "00".repeat(32),
            timeout_ms: 5_000,
            max_body_bytes: 1_024,
        };
        assert_eq!(
            challenge_url(&probe),
            "https://api.acme-shop.com/.well-known/parity-challenge/0123456789abcdef0123456789abcdef"
        );
        probe.origin.port = 8443;
        assert_eq!(
            challenge_url(&probe),
            "https://api.acme-shop.com:8443/.well-known/parity-challenge/0123456789abcdef0123456789abcdef"
        );
    }

    #[test]
    fn the_body_is_trimmed_of_ascii_whitespace_only_and_compared_by_digest() {
        let token = "pc1_0123456789abcdef0123456789abcdef_feedface";
        let expected = hex::encode(Sha256::digest(token.as_bytes()));
        for body in [
            token.to_string(),
            format!("{token}\n"),
            format!("{token}\r\n"),
            format!(" \t\r\n\x0c{token}\x0c\n\r\t "),
        ] {
            assert!(body_matches(body.as_bytes(), &expected), "{body:?}");
        }
        for body in [
            String::new(),
            " ".to_string(),
            format!("{token}x"),
            format!("x{token}"),
            token.to_ascii_uppercase(),
            token[..token.len() - 1].to_string(),
            format!("{token}\n{token}"),
            // Whitespace that is not ASCII whitespace is part of the body: vertical tab, NUL,
            // a no-break space, a byte-order mark.
            format!("{token}\x0b"),
            format!("{token}\0"),
            format!("{token}\u{a0}"),
            format!("\u{feff}{token}"),
            "pc1_0123456789abcdef 0123456789abcdef_feedface".to_string(),
        ] {
            assert!(!body_matches(body.as_bytes(), &expected), "{body:?}");
        }
        assert!(!body_matches(token.as_bytes(), "not hex"));
        assert!(!body_matches(token.as_bytes(), &expected[..62]));
    }

    #[test]
    fn only_text_plain_is_text_plain() {
        for value in ["text/plain", "TEXT/Plain", "text/plain; charset=utf-8", " text/plain ;x=y"] {
            assert!(is_text_plain(value), "{value}");
        }
        for value in [
            "",
            "text/html",
            "text/plainx",
            "application/json",
            "text/plain2; charset=utf-8",
            "x; text/plain",
        ] {
            assert!(!is_text_plain(value), "{value}");
        }
    }

    #[test]
    fn facts_that_contradict_each_other_are_not_consistent() {
        let address: IpAddr = "93.184.216.34".parse().unwrap();
        let good = ProbeFacts {
            answered: true,
            matched: true,
            address: Some(address),
            failure: ProbeFailure::None,
        };
        assert!(good.consistent());
        assert!(ProbeFacts::answered(ProbeFailure::Redirect, address).consistent());
        assert!(ProbeFacts::unanswered(ProbeFailure::Timeout, None).consistent());
        assert!(ProbeFacts::unanswered(ProbeFailure::Timeout, Some(address)).consistent());
        assert!(ProbeFacts::executor().consistent());
        for bad in [
            ProbeFacts {
                address: None,
                ..good.clone()
            },
            ProbeFacts {
                answered: false,
                ..good.clone()
            },
            ProbeFacts {
                failure: ProbeFailure::TokenMismatch,
                ..good.clone()
            },
            ProbeFacts {
                matched: false,
                ..good.clone()
            },
            ProbeFacts::unanswered(ProbeFailure::Redirect, None),
            ProbeFacts {
                answered: true,
                ..ProbeFacts::unanswered(ProbeFailure::Connect, Some(address))
            },
        ] {
            assert!(!bad.consistent(), "{bad:?}");
        }
    }

    #[test]
    fn the_facts_have_exactly_four_fields() {
        let facts = ProbeFacts::answered(ProbeFailure::HttpStatus, "2606:2800:220:1::1".parse().unwrap());
        assert_eq!(
            serde_json::to_string(&facts).unwrap(),
            r#"{"answered":true,"matched":false,"address":"2606:2800:220:1::1","failure":"http_status"}"#
        );
        assert_eq!(
            serde_json::to_string(&ProbeFacts::executor()).unwrap(),
            r#"{"answered":false,"matched":false,"address":null,"failure":"executor"}"#
        );
        // A process that prints anything else has not printed facts.
        assert!(serde_json::from_str::<ProbeFacts>(
            r#"{"answered":true,"matched":false,"address":null,"failure":"http_status","status":404}"#
        )
        .is_err());
        assert!(serde_json::from_str::<ProbeFacts>(r#"{"answered":true,"matched":false,"address":null,"failure":"teapot"}"#).is_err());
    }
}
