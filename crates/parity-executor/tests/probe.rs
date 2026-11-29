//! The verification probe against real sockets.
//!
//! A probe is always `https`, so every server here speaks TLS on loopback with a certificate
//! the test tells the probe to trust. As in `guard.rs`, a "public" server is a loopback address
//! the test build is told to treat as public; every other loopback address keeps its real
//! classification, so a canary on the other loopback family is a genuinely forbidden
//! destination that would accept a connection if one were made.

mod support;

use parity_executor::destination::HostRules;
use parity_executor::job::{Probe, ProbeOrigin, PROBE_VERSION};
use parity_executor::netpolicy::{Cidr, NetPolicy};
use parity_executor::probe::{carry_out, ProbeEnvironment, ProbeFacts, ProbeFailure, PROBE_USER_AGENT};
use parity_executor::resolve::ScriptedLookup;
use sha2::Digest;
use std::net::IpAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use support::{loopback_pair, Handler, Reply, Server, TlsServer};

// The executor's own cap on a probe's timeout, whatever a signed probe asks for.
const _: () = assert!(parity_executor::job::MAX_PROBE_TIMEOUT_MS <= 10_000);

const NOW: u64 = 1_800_000_000;
const HOST: &str = "preview.acme-shop.com";
const CHALLENGE: &str = "0123456789abcdef0123456789abcdef";
const PATH: &str = "/.well-known/parity-challenge/0123456789abcdef0123456789abcdef";
const TOKEN: &str = "pc1_0f1e2d3c4b5a69788796a5b4c3d2e1f0_5a17c0de5a17c0de5a17c0de5a17c0de5a17c0de5a17c0de5a17c0de5a17c0de";

fn probe(port: u16) -> Probe {
    Probe {
        version: PROBE_VERSION,
        probe_id: "prb_test".to_string(),
        tenant_id: "ws_acme".to_string(),
        executor_id: "exec".to_string(),
        issued_at: NOW,
        expires_at: NOW + 60,
        nonce: "0123456789abcdef".to_string(),
        origin: ProbeOrigin {
            scheme: "https".to_string(),
            host: HOST.to_string(),
            port,
        },
        challenge_id: CHALLENGE.to_string(),
        expected_body_sha256: hex::encode(sha2::Sha256::digest(TOKEN.as_bytes())),
        timeout_ms: 5_000,
        max_body_bytes: 1_024,
    }
}

struct Setup<'a> {
    script: String,
    public: Vec<&'a str>,
    root: Option<Vec<u8>>,
    denied: Vec<&'a str>,
    hosts: HostRules,
    now: u64,
}

impl Setup<'_> {
    /// `HOST` resolves to IPv4 loopback, which counts as public, and `root` is trusted.
    fn public(root: &[u8]) -> Setup<'static> {
        Setup {
            script: format!("{HOST}=127.0.0.1"),
            public: vec!["127.0.0.1"],
            root: Some(root.to_vec()),
            denied: Vec::new(),
            hosts: HostRules::default(),
            now: NOW,
        }
    }
}

async fn carry(probe: &Probe, setup: Setup<'_>) -> (ProbeFacts, Arc<ScriptedLookup>) {
    let lookup = Arc::new(ScriptedLookup::parse(&setup.script).unwrap());
    let policy = NetPolicy::new()
        .with_test_public(setup.public.iter().map(|a| a.parse::<IpAddr>().unwrap()))
        .with_denied(setup.denied.iter().map(|b| Cidr::parse(b).unwrap()));
    let now = setup.now;
    let facts = carry_out(
        probe,
        ProbeEnvironment {
            lookup: lookup.clone(),
            policy: Arc::new(policy),
            hosts: setup.hosts,
            test_root_certificate: setup.root,
        },
        move || now,
    )
    .await;
    assert!(facts.consistent(), "{facts:?}");
    (facts, lookup)
}

/// Serves the token at the challenge path as `text/plain`, and 404 everywhere else.
fn token_handler() -> Handler {
    Arc::new(|hit| {
        if hit.path == PATH {
            Reply::text(200, Some("text/plain; charset=utf-8"), format!("{TOKEN}\n"))
        } else {
            Reply::text(404, Some("text/plain"), "not found")
        }
    })
}

fn fixed(reply: Reply) -> Handler {
    Arc::new(move |_| reply.clone())
}

fn matched(address: &str) -> ProbeFacts {
    ProbeFacts {
        answered: true,
        matched: true,
        address: Some(address.parse().unwrap()),
        failure: ProbeFailure::None,
    }
}

fn failure(facts: &ProbeFacts) -> (bool, bool, ProbeFailure) {
    (facts.answered, facts.matched, facts.failure)
}

// ───────────────────────── the address validated is the address dialled ─────────────────────────

#[tokio::test]
async fn a_probe_reaches_the_validated_address_and_reports_it() {
    let server = TlsServer::start(&[HOST], token_handler()).await;
    let (facts, lookup) = carry(&probe(server.port()), Setup::public(&server.certificate)).await;
    assert_eq!(facts, matched("127.0.0.1"));
    assert_eq!(
        facts.address,
        Some(server.addr.ip()),
        "the address reported is the one connected to"
    );
    assert_eq!(lookup.asked(HOST), 1, "one lookup served both the check and the connection");

    // The connection was made to the address, and spoke for the name: SNI and Host.
    assert_eq!(server.names(), vec![Some(HOST.to_string())]);
    let hits = server.hits();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].method, "GET");
    assert_eq!(hits[0].path, PATH, "the URL is built from the origin and the challenge id");
    assert_eq!(hits[0].header("host"), Some(format!("{HOST}:{}", server.port()).as_str()));
    assert_eq!(hits[0].header("user-agent"), Some(PROBE_USER_AGENT));
    assert_eq!(hits[0].header("accept"), Some("text/plain"));
    assert_eq!(hits[0].header("x-parity-run"), Some("probe:prb_test"));
    assert!(hits[0].body.is_empty());
}

#[tokio::test]
async fn dns_rebinding_public_first_then_private_never_reaches_the_private_address() {
    // The name answers a public address to the first query and a forbidden one (IPv6 loopback,
    // where a canary listens on the same port) to every later query. A probe that checked one
    // answer and let the client resolve again would connect to the canary.
    let (public, canary) = loopback_pair().await;
    let public = TlsServer::serve(public, &[HOST], token_handler());
    let canary = Server::ok_from(canary);
    let lookup = Arc::new(ScriptedLookup::parse(&format!("{HOST}=127.0.0.1|::1")).unwrap());
    let run = |lookup: Arc<ScriptedLookup>, root: Vec<u8>, port: u16| async move {
        carry_out(
            &probe(port),
            ProbeEnvironment {
                lookup,
                policy: Arc::new(NetPolicy::new().with_test_public(["127.0.0.1".parse().unwrap()])),
                hosts: HostRules::default(),
                test_root_certificate: Some(root),
            },
            || NOW,
        )
        .await
    };

    let first = run(lookup.clone(), public.certificate.clone(), public.port()).await;
    assert_eq!(first, matched("127.0.0.1"));
    assert_eq!(lookup.asked(HOST), 1, "exactly one lookup for the first probe");
    assert_eq!(public.connections(), 1);
    assert_eq!(canary.connections(), 0);

    // The name now points at the forbidden address: refused, nothing sent, three times over.
    for _ in 0..3 {
        let later = run(lookup.clone(), public.certificate.clone(), public.port()).await;
        assert_eq!(failure(&later), (false, false, ProbeFailure::AddressNotPublic));
        assert_eq!(later.address, None);
    }
    assert_eq!(canary.connections(), 0, "the forbidden address was never connected to");
    assert_eq!(public.connections(), 1);
    assert_eq!(lookup.asked(HOST), 4);
}

#[tokio::test]
async fn dns_rebinding_over_ipv6_never_reaches_the_private_ipv4_address() {
    // The mirror image: the public address is IPv6, the rebind target is IPv4 loopback.
    let (canary, public) = loopback_pair().await;
    let public = TlsServer::serve(public, &[HOST], token_handler());
    let canary = Server::ok_from(canary);
    let lookup = Arc::new(ScriptedLookup::parse(&format!("{HOST}=::1|127.0.0.1")).unwrap());
    let mut results = Vec::new();
    for _ in 0..2 {
        results.push(
            carry_out(
                &probe(public.port()),
                ProbeEnvironment {
                    lookup: lookup.clone(),
                    policy: Arc::new(NetPolicy::new().with_test_public(["::1".parse().unwrap()])),
                    hosts: HostRules::default(),
                    test_root_certificate: Some(public.certificate.clone()),
                },
                || NOW,
            )
            .await,
        );
    }
    assert_eq!(results[0], matched("::1"));
    assert_eq!(public.hits()[0].peer.ip(), "::1".parse::<IpAddr>().unwrap());
    assert_eq!(failure(&results[1]), (false, false, ProbeFailure::AddressNotPublic));
    assert_eq!(canary.connections(), 0);
    assert_eq!(public.connections(), 1);
}

#[tokio::test]
async fn dns_rebinding_private_first_is_refused_and_proves_nothing_about_the_token() {
    let (public, canary) = loopback_pair().await;
    let public = TlsServer::serve(public, &[HOST], token_handler());
    let canary = Server::ok_from(canary);
    let mut setup = Setup::public(&public.certificate);
    setup.script = format!("{HOST}=::1|127.0.0.1");
    let (facts, lookup) = carry(&probe(public.port()), setup).await;
    // One probe is one lookup: the public answer that would have come next is never asked for.
    assert_eq!(failure(&facts), (false, false, ProbeFailure::AddressNotPublic));
    assert_eq!(lookup.asked(HOST), 1);
    assert_eq!(canary.connections() + public.connections(), 0);
}

#[tokio::test]
async fn a_name_resolving_to_each_forbidden_range_sends_nothing() {
    let canary = TlsServer::start(&[HOST], token_handler()).await;
    let port = canary.port();
    for address in [
        // IPv4: every special-purpose block.
        "0.0.0.0",
        "0.1.2.3",
        "10.0.0.1",
        "100.64.0.1",
        "127.0.0.1",
        "127.255.255.254",
        "169.254.169.254",
        "172.16.0.1",
        "172.31.255.255",
        "192.0.0.1",
        "192.0.2.1",
        "192.88.99.1",
        "192.168.0.1",
        "198.18.0.1",
        "198.51.100.7",
        "203.0.113.9",
        "224.0.0.1",
        "240.0.0.1",
        "255.255.255.255",
        // IPv6: everything outside 2000::/3 and the special blocks carved from it.
        "::",
        "::1",
        "::ffff:127.0.0.1",
        "::ffff:10.0.0.1",
        "::ffff:169.254.169.254",
        "::ffff:8.8.8.8",
        "::7f00:1",
        "64:ff9b::7f00:1",
        "64:ff9b:1::1",
        "100::1",
        "2001::1",
        "2001:db8::1",
        "2002:7f00:1::1",
        "3fff::1",
        "fc00::1",
        "fd00:ec2::254",
        "fe80::1",
        "fec0::1",
        "ff02::1",
        "4000::1",
        // An answer with a public and a private address, in either order, is refused whole.
        "93.184.216.34,10.0.0.1",
        "10.0.0.1,93.184.216.34",
        "2606:4700:4700::1111,::1",
        "93.184.216.34,fd00::1",
    ] {
        let mut setup = Setup::public(&canary.certificate);
        setup.script = format!("{HOST}={address}");
        setup.public = Vec::new();
        let (facts, lookup) = carry(&probe(port), setup).await;
        assert_eq!(failure(&facts), (false, false, ProbeFailure::AddressNotPublic), "{address}");
        assert_eq!(facts.address, None, "{address}");
        assert_eq!(lookup.asked(HOST), 1, "{address}");
    }
    assert_eq!(canary.connections(), 0, "nothing was connected to for any of them");

    // The operator's own blocks (the executor's address, its network) are refused too, even
    // when the address would otherwise count as public.
    let mut setup = Setup::public(&canary.certificate);
    setup.denied = vec!["127.0.0.0/8"];
    let (facts, _) = carry(&probe(port), setup).await;
    assert_eq!(failure(&facts), (false, false, ProbeFailure::AddressNotPublic));
    assert_eq!(canary.connections(), 0);

    // A name with no address, and a lookup that fails, are different answers.
    let mut setup = Setup::public(&canary.certificate);
    setup.script = format!("{HOST}=");
    assert_eq!(carry(&probe(port), setup).await.0.failure, ProbeFailure::NoAddress);
    let mut setup = Setup::public(&canary.certificate);
    setup.script = "other.acme-shop.com=127.0.0.1".to_string();
    assert_eq!(carry(&probe(port), setup).await.0.failure, ProbeFailure::DnsUnavailable);
    assert_eq!(canary.connections(), 0);
}

#[tokio::test]
async fn an_address_literal_or_denied_name_is_refused() {
    let canary = TlsServer::start(&[HOST], token_handler()).await;
    for host in [
        // Address literals in every spelling the URL parser knows.
        "127.0.0.1",
        "2130706433",
        "0x7f000001",
        "0177.0.0.1",
        "127.1",
        "169.254.169.254",
        "[::1]",
        "[::ffff:127.0.0.1]",
        "[fd00:ec2::254]",
        "8.8.8.8",
        // Names that are never a destination.
        "localhost",
        "metadata",
        "metadata.google.internal",
        "db.internal",
        "printer.local",
        "preview.acme-shop.com.",
        "x.home.arpa",
        "1.0.0.127.in-addr.arpa",
        // The operator's own names (added below, as the service does from its settings).
        "parity.x1991labs.com",
        "control.parity-internal.net",
        // Not a host name at all: an attempt to put something else into the URL.
        "preview.acme-shop.com/..",
        "user:pass@preview.acme-shop.com",
        "evil.org#",
        "evil.org?x=",
        "preview.acme-shop.com:443@evil.org",
        "preview acme-shop.com",
        "",
    ] {
        let mut p = probe(canary.port());
        p.origin.host = host.to_string();
        let mut setup = Setup::public(&canary.certificate);
        // Were any of these looked up, it would resolve to the canary.
        setup.script = format!("{host}=127.0.0.1;{HOST}=127.0.0.1;evil.org=127.0.0.1");
        setup.hosts = HostRules::default().with_denied_suffixes(["x1991labs.com".to_string(), "control.parity-internal.net".to_string()]);
        let scripted = ScriptedLookup::parse(&setup.script);
        if scripted.is_err() {
            setup.script = format!("{HOST}=127.0.0.1;evil.org=127.0.0.1");
        }
        let (facts, lookup) = carry(&p, setup).await;
        assert_eq!(failure(&facts), (false, false, ProbeFailure::DestinationRefused), "{host:?}");
        assert_eq!(facts.address, None, "{host:?}");
        assert_eq!(
            lookup.asked(host) + lookup.asked(HOST) + lookup.asked("evil.org"),
            0,
            "{host:?}: nothing was looked up"
        );
    }
    assert_eq!(canary.connections(), 0);

    // A probe that is not https is refused before anything else looks at it.
    let mut plain = probe(canary.port());
    plain.origin.scheme = "http".to_string();
    let (facts, lookup) = carry(&plain, Setup::public(&canary.certificate)).await;
    assert_eq!(failure(&facts), (false, false, ProbeFailure::DestinationRefused));
    assert_eq!(lookup.asked(HOST), 0);
    assert_eq!(canary.connections(), 0);
}

// ─────────────────────────────────────── redirects ───────────────────────────────────────

#[tokio::test]
async fn a_redirect_is_reported_and_never_followed() {
    // Where the redirects point: a server that would answer with the token, on the forbidden
    // loopback family and on the public one.
    let target = TlsServer::start(&[HOST], token_handler()).await;
    let private_target = Server::start("[::1]:0", fixed(Reply::text(200, Some("text/plain"), TOKEN))).await;
    let locations = [
        format!("https://{HOST}:{}{PATH}", target.port()),
        format!("https://127.0.0.1:{}{PATH}", target.port()),
        format!("http://[::1]:{}{PATH}", private_target.port()),
        "http://169.254.169.254/latest/meta-data/".to_string(),
        "http://metadata.google.internal/computeMetadata/v1/".to_string(),
        PATH.to_string(),
        "/elsewhere".to_string(),
    ];
    for status in [301u16, 302, 303, 307, 308] {
        for location in &locations {
            // The redirect even carries the token as its own body: it is still a redirect.
            let mut reply = Reply::text(status, Some("text/plain"), TOKEN);
            reply.headers.push(("location".to_string(), location.clone()));
            let server = TlsServer::start(&[HOST], fixed(reply)).await;
            let (facts, lookup) = carry(&probe(server.port()), Setup::public(&server.certificate)).await;
            assert_eq!(failure(&facts), (true, false, ProbeFailure::Redirect), "{status} {location}");
            assert_eq!(facts.address, Some("127.0.0.1".parse().unwrap()));
            assert_eq!(server.hits().len(), 1, "{status} {location}");
            assert_eq!(lookup.asked(HOST), 1, "{status} {location}: nothing was resolved for the target");
        }
    }
    assert_eq!(target.connections(), 0, "no redirect was followed to the server holding the token");
    assert_eq!(private_target.connections(), 0, "no redirect was followed to the private address");
    // 300 and 304 are redirects too, with or without a Location.
    for status in [300u16, 304, 399] {
        let server = TlsServer::start(&[HOST], fixed(Reply::text(status, Some("text/plain"), TOKEN))).await;
        let (facts, _) = carry(&probe(server.port()), Setup::public(&server.certificate)).await;
        assert_eq!(facts.failure, ProbeFailure::Redirect, "{status}");
    }
}

// ─────────────────────────────────────── the body ───────────────────────────────────────

#[tokio::test]
async fn only_200_text_plain_with_exactly_the_token_matches() {
    let plain = Some("text/plain");
    // (what the server answers, the failure class expected)
    let cases: Vec<(&str, Reply, ProbeFailure)> = vec![
        ("the token", Reply::text(200, plain, TOKEN), ProbeFailure::None),
        (
            "a trailing newline",
            Reply::text(200, plain, format!("{TOKEN}\n")),
            ProbeFailure::None,
        ),
        (
            "surrounding ASCII whitespace",
            Reply::text(200, plain, format!(" \t\r\n{TOKEN}\r\n\x0c ")),
            ProbeFailure::None,
        ),
        (
            "parameters and case in the content type",
            Reply::text(200, Some("Text/Plain; Charset=UTF-8"), TOKEN),
            ProbeFailure::None,
        ),
        ("404 with the token", Reply::text(404, plain, TOKEN), ProbeFailure::HttpStatus),
        ("206 with the token", Reply::text(206, plain, TOKEN), ProbeFailure::HttpStatus),
        ("201 with the token", Reply::text(201, plain, TOKEN), ProbeFailure::HttpStatus),
        ("204", Reply::text(204, plain, ""), ProbeFailure::HttpStatus),
        ("401", Reply::text(401, plain, TOKEN), ProbeFailure::HttpStatus),
        ("500 with the token", Reply::text(500, plain, TOKEN), ProbeFailure::HttpStatus),
        ("text/html", Reply::text(200, Some("text/html"), TOKEN), ProbeFailure::ContentType),
        (
            "application/octet-stream",
            Reply::text(200, Some("application/octet-stream"), TOKEN),
            ProbeFailure::ContentType,
        ),
        (
            "text/plainly",
            Reply::text(200, Some("text/plainly"), TOKEN),
            ProbeFailure::ContentType,
        ),
        ("no content type", Reply::text(200, None, TOKEN), ProbeFailure::ContentType),
        (
            "a suffix",
            Reply::text(200, plain, format!("{TOKEN}x")),
            ProbeFailure::TokenMismatch,
        ),
        (
            "a prefix",
            Reply::text(200, plain, format!("x{TOKEN}")),
            ProbeFailure::TokenMismatch,
        ),
        (
            "another case",
            Reply::text(200, plain, TOKEN.to_ascii_uppercase()),
            ProbeFailure::TokenMismatch,
        ),
        (
            "the token twice",
            Reply::text(200, plain, format!("{TOKEN}\n{TOKEN}")),
            ProbeFailure::TokenMismatch,
        ),
        (
            "the token in a sentence",
            Reply::text(200, plain, format!("token: {TOKEN}")),
            ProbeFailure::TokenMismatch,
        ),
        (
            "the token in JSON",
            Reply::text(200, plain, format!("{{\"token\":\"{TOKEN}\"}}")),
            ProbeFailure::TokenMismatch,
        ),
        (
            "a NUL after the token",
            Reply::text(200, plain, format!("{TOKEN}\0")),
            ProbeFailure::TokenMismatch,
        ),
        ("an empty body", Reply::text(200, plain, ""), ProbeFailure::TokenMismatch),
        ("only whitespace", Reply::text(200, plain, " \n"), ProbeFailure::TokenMismatch),
        (
            "the expected digest itself",
            Reply::text(200, plain, hex::encode(sha2::Sha256::digest(TOKEN.as_bytes()))),
            ProbeFailure::TokenMismatch,
        ),
        (
            "a body over the cap",
            Reply::text(200, plain, format!("{TOKEN}{}", " ".repeat(2_000))),
            ProbeFailure::BodyTooLarge,
        ),
        (
            "a body over the cap with no declared length",
            Reply::raw(
                format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\n{}",
                    "A".repeat(5_000)
                ),
                false,
            ),
            ProbeFailure::BodyTooLarge,
        ),
    ];
    for (what, reply, expected) in cases {
        let server = TlsServer::start(&[HOST], fixed(reply)).await;
        let (facts, _) = carry(&probe(server.port()), Setup::public(&server.certificate)).await;
        assert!(facts.answered, "{what}");
        assert_eq!(facts.failure, expected, "{what}");
        assert_eq!(facts.matched, expected == ProbeFailure::None, "{what}");
        assert_eq!(facts.address, Some("127.0.0.1".parse().unwrap()), "{what}");
        assert_eq!(server.hits().len(), 1, "{what}");
    }

    // A server that echoes the request path back does not thereby know the token: the URL
    // names the challenge, and the body must be the token.
    let echo: Handler = Arc::new(|hit| Reply::text(200, Some("text/plain"), hit.path.rsplit('/').next().unwrap_or_default()));
    let server = TlsServer::start(&[HOST], echo).await;
    let (facts, _) = carry(&probe(server.port()), Setup::public(&server.certificate)).await;
    assert_eq!(failure(&facts), (true, false, ProbeFailure::TokenMismatch));

    // The executor's own cap applies whatever the signed probe asks for.
    let big = format!("{}{TOKEN}", " ".repeat(4_200));
    let server = TlsServer::start(&[HOST], fixed(Reply::text(200, plain, big))).await;
    let mut greedy = probe(server.port());
    greedy.max_body_bytes = 10_000_000;
    let (facts, _) = carry(&greedy, Setup::public(&server.certificate)).await;
    assert_eq!(failure(&facts), (true, false, ProbeFailure::BodyTooLarge));
}

#[tokio::test]
async fn a_slow_or_silent_server_times_out() {
    // Slow to answer.
    let slow = TlsServer::start(
        &[HOST],
        fixed(Reply::text(200, Some("text/plain"), TOKEN).after(Duration::from_secs(5))),
    )
    .await;
    let mut p = probe(slow.port());
    p.timeout_ms = 400;
    let started = Instant::now();
    let (facts, _) = carry(&p, Setup::public(&slow.certificate)).await;
    assert_eq!(failure(&facts), (false, false, ProbeFailure::Timeout));
    assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());

    // A body that never ends: the headers and the token arrive, the end does not. Not a match:
    // what was read is not known to be the whole body.
    let endless = TlsServer::start(
        &[HOST],
        fixed(Reply::raw(
            format!("HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\n\r\n{TOKEN}"),
            true,
        )),
    )
    .await;
    let mut p = probe(endless.port());
    p.timeout_ms = 400;
    let (facts, _) = carry(&p, Setup::public(&endless.certificate)).await;
    assert_eq!(failure(&facts), (false, false, ProbeFailure::Timeout));

    // Accepts the connection and never says anything (no TLS handshake).
    let silent = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = silent.local_addr().unwrap().port();
    let held = Arc::new(std::sync::Mutex::new(Vec::new()));
    let task = {
        let held = held.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = silent.accept().await {
                held.lock().unwrap().push(stream);
            }
        })
    };
    let mut p = probe(port);
    p.timeout_ms = 400;
    let started = Instant::now();
    let (facts, _) = carry(&p, Setup::public(&slow.certificate)).await;
    assert_eq!(failure(&facts), (false, false, ProbeFailure::Timeout));
    assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());
    assert_eq!(held.lock().unwrap().len(), 1, "one connection, not a retry");
    task.abort();
}

#[tokio::test]
async fn a_bad_certificate_is_tls() {
    // A certificate for another name, from a root the probe trusts.
    let other_name = TlsServer::start(&["other.acme-shop.com"], token_handler()).await;
    let (facts, _) = carry(&probe(other_name.port()), Setup::public(&other_name.certificate)).await;
    assert_eq!(failure(&facts), (false, false, ProbeFailure::Tls));
    assert_eq!(facts.address, None);
    assert!(other_name.hits().is_empty(), "no request was sent over the refused connection");

    // A certificate for the right name, from a root the probe does not trust.
    let untrusted = TlsServer::start(&[HOST], token_handler()).await;
    let (facts, _) = carry(&probe(untrusted.port()), Setup::public(&other_name.certificate)).await;
    assert_eq!(failure(&facts), (false, false, ProbeFailure::Tls));
    assert!(untrusted.hits().is_empty());

    // Not TLS at all: a plain-http server on the port. The token is served there, in the
    // clear, and verifies nothing.
    let plain = Server::start("127.0.0.1:0", fixed(Reply::text(200, Some("text/plain"), TOKEN))).await;
    let (facts, _) = carry(&probe(plain.port()), Setup::public(&other_name.certificate)).await;
    assert!(!facts.answered && !facts.matched, "{facts:?}");
    assert!(
        matches!(facts.failure, ProbeFailure::Tls | ProbeFailure::Connect | ProbeFailure::Timeout),
        "{facts:?}"
    );
    assert!(plain.hits().is_empty(), "no HTTP request was sent without TLS");
}

// ───────────────────────────────── one request, no credentials ─────────────────────────────────

#[tokio::test]
async fn one_request_and_no_more() {
    // Whatever the answer, one request.
    for reply in [
        Reply::text(200, Some("text/plain"), TOKEN),
        Reply::text(404, Some("text/plain"), "no"),
        Reply::text(500, Some("text/plain"), "no"),
        Reply::text(503, Some("text/plain"), "no"),
        Reply::text(429, Some("text/plain"), "no"),
        Reply::text(200, Some("text/plain"), "wrong"),
    ] {
        let server = TlsServer::start(&[HOST], fixed(reply)).await;
        carry(&probe(server.port()), Setup::public(&server.certificate)).await;
        assert_eq!((server.connections(), server.hits().len()), (1, 1));
    }

    // A server that drops the first connection is not asked a second time, although the second
    // attempt would have succeeded.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let accepted = Arc::new(AtomicUsize::new(0));
    let task = {
        let accepted = accepted.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                accepted.fetch_add(1, Ordering::SeqCst);
                drop(stream);
            }
        })
    };
    let certificate = TlsServer::start(&[HOST], token_handler()).await.certificate.clone();
    let (facts, lookup) = carry(&probe(port), Setup::public(&certificate)).await;
    assert!(!facts.answered && !facts.matched, "{facts:?}");
    assert!(matches!(facts.failure, ProbeFailure::Connect | ProbeFailure::Tls), "{facts:?}");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(accepted.load(Ordering::SeqCst), 1, "one connection: no retry");
    assert_eq!(lookup.asked(HOST), 1, "one lookup: no retry");
    task.abort();

    // Nothing listening at all.
    let unused = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = unused.local_addr().unwrap().port();
    drop(unused);
    let (facts, lookup) = carry(&probe(port), Setup::public(&certificate)).await;
    assert_eq!(failure(&facts), (false, false, ProbeFailure::Connect));
    assert_eq!(lookup.asked(HOST), 1);
}

#[tokio::test]
async fn the_request_carries_no_credentials() {
    // A proxy in the environment would do its own name resolution: it must be ignored.
    std::env::set_var("HTTPS_PROXY", "http://127.0.0.1:1");
    std::env::set_var("ALL_PROXY", "http://127.0.0.1:1");
    let server = TlsServer::start(&[HOST], token_handler()).await;
    let (facts, _) = carry(&probe(server.port()), Setup::public(&server.certificate)).await;
    std::env::remove_var("HTTPS_PROXY");
    std::env::remove_var("ALL_PROXY");
    assert_eq!(facts, matched("127.0.0.1"), "the request went straight to the validated address");

    let hits = server.hits();
    let names: Vec<&str> = hits[0].headers.iter().map(|(name, _)| name.as_str()).collect();
    for forbidden in ["authorization", "proxy-authorization", "cookie", "x-api-key", "referer", "origin"] {
        assert!(!names.contains(&forbidden), "{forbidden} was sent: {names:?}");
    }
    // Everything that was sent, and nothing else.
    let mut sent = names.clone();
    sent.sort_unstable();
    assert_eq!(sent, ["accept", "accept-encoding", "host", "user-agent", "x-parity-run"]);
    assert!(
        !format!("{:?}", hits[0]).contains(TOKEN),
        "the probe does not know the token, so it cannot send it"
    );
}

#[tokio::test]
async fn a_probe_that_has_expired_sends_nothing_and_blames_nobody() {
    let server = TlsServer::start(&[HOST], token_handler()).await;
    let mut setup = Setup::public(&server.certificate);
    // The probe waited too long before it was carried out.
    setup.now = NOW + 60;
    let (facts, lookup) = carry(&probe(server.port()), setup).await;
    // Not `destination_refused`, which would revoke a verification: this is ours.
    assert_eq!(failure(&facts), (false, false, ProbeFailure::Executor));
    assert_eq!(lookup.asked(HOST), 0);
    assert_eq!(server.connections(), 0);
}
