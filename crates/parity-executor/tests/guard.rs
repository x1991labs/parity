//! The egress guard against real sockets.
//!
//! Every server here listens on loopback. A "public" server is a loopback address the test
//! build is told to treat as public (`NetPolicy::with_test_public`); every other loopback
//! address keeps its real classification, so a canary on the *other* loopback family is a
//! genuinely forbidden destination that would accept a connection if one were made.

mod support;

use parity_engine::report::TransportErrorKind;
use parity_engine::transport::{HttpOptions, HttpTransport, PreparedRequest, Side, Transport};
use parity_executor::destination::{Authorisation, Destination, HostRules, RefusalCode};
use parity_executor::guard::{GuardOptions, GuardedTransport};
use parity_executor::limits::{Budget, LimitKind, Limits};
use parity_executor::netpolicy::NetPolicy;
use parity_executor::resolve::ScriptedLookup;
use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use support::{loopback_pair, Reply, Server};
use tokio_util::sync::CancellationToken;

const NOW: u64 = 1_800_000_000;
const BASELINE: &str = "api.acme-shop.com";
const CANDIDATE: &str = "staging.acme-shop.com";

struct Rig {
    transport: GuardedTransport,
    lookup: Arc<ScriptedLookup>,
    budget: Arc<Budget>,
    cancel: CancellationToken,
    clock: Arc<AtomicU64>,
}

struct RigOptions {
    public: Vec<&'static str>,
    limits: Limits,
    allow_mutations: bool,
    baseline_port: u16,
    candidate_port: u16,
    scheme: &'static str,
    root: Option<Vec<u8>>,
}

fn limits() -> Limits {
    Limits {
        max_duration_ms: 60_000,
        max_requests: 1_000,
        max_response_bytes: 64 * 1024,
        max_total_response_bytes: 1024 * 1024,
        max_scenarios: 100,
        concurrency: 8,
        requests_per_second: 1_000,
        request_timeout_ms: 5_000,
    }
}

fn options(baseline_port: u16, candidate_port: u16) -> RigOptions {
    RigOptions {
        public: vec!["127.0.0.1"],
        limits: limits(),
        allow_mutations: false,
        baseline_port,
        candidate_port,
        scheme: "http",
        root: None,
    }
}

fn rig(script: &str, o: RigOptions) -> Rig {
    let lookup = Arc::new(ScriptedLookup::parse(script).unwrap());
    let destinations: Vec<Destination> = [(BASELINE, o.baseline_port), (CANDIDATE, o.candidate_port)]
        .iter()
        .map(|(host, port)| Destination {
            scheme: o.scheme.to_string(),
            host: host.to_string(),
            port: *port,
            verified_until: NOW + 3600,
            method: Some("dns".to_string()),
        })
        .collect();
    let authorisation = Authorisation::new(
        &format!("{}://{BASELINE}:{}", o.scheme, o.baseline_port),
        &format!("{}://{CANDIDATE}:{}", o.scheme, o.candidate_port),
        &destinations,
        // The plain-http servers of these tests are reachable only because a test build is told so.
        if o.scheme == "http" {
            HostRules::default().with_test_plain_http()
        } else {
            HostRules::default()
        },
        NOW,
    )
    .unwrap();
    let policy = NetPolicy::new().with_test_public(o.public.iter().map(|a| a.parse::<IpAddr>().unwrap()));
    let cancel = CancellationToken::new();
    let budget = Arc::new(Budget::new(o.limits, cancel.clone()));
    let clock = Arc::new(AtomicU64::new(NOW));
    let transport = GuardedTransport::new(
        authorisation,
        lookup.clone(),
        Arc::new(policy),
        budget.clone(),
        GuardOptions {
            http: HttpOptions {
                timeout: Duration::from_millis(o.limits.request_timeout_ms),
                baseline_timeout: None,
                candidate_timeout: None,
                max_response_bytes: o.limits.max_response_bytes as usize,
                connect_retries: 0,
            },
            allow_mutations: o.allow_mutations,
            user_agent: "parity-managed-test/0".to_string(),
            run_label: "job_test".to_string(),
            test_root_certificate: o.root,
        },
    )
    .unwrap()
    .with_clock({
        let clock = clock.clone();
        move || clock.load(Ordering::SeqCst)
    });
    Rig {
        transport,
        lookup,
        budget,
        cancel,
        clock,
    }
}

fn get(url: &str) -> PreparedRequest {
    PreparedRequest {
        method: "GET".to_string(),
        url: url.to_string(),
        headers: Vec::new(),
        body: None,
    }
}

fn last_refusal(rig: &Rig) -> RefusalCode {
    rig.transport.refusals().last().expect("a refusal was recorded").code
}

// ───────────────────────── the address validated is the address dialled ─────────────────────────

#[tokio::test]
async fn a_request_goes_to_the_validated_address_with_the_original_host_name() {
    let server = Server::ok("127.0.0.1:0").await;
    let port = server.port();
    let rig = rig(&format!("{BASELINE}=127.0.0.1"), options(port, port));
    let response = rig
        .transport
        .send(Side::Baseline, &get(&format!("http://{BASELINE}:{port}/orders?limit=2")))
        .await
        .unwrap();
    assert_eq!(response.status, 200);
    let hits = server.hits();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].path, "/orders?limit=2");
    assert_eq!(hits[0].header("host"), Some(format!("{BASELINE}:{port}").as_str()));
    assert_eq!(hits[0].header("user-agent"), Some("parity-managed-test/0"));
    assert_eq!(hits[0].header("x-parity-run"), Some("job_test"));
    assert_eq!(rig.lookup.asked(BASELINE), 1, "one lookup served both the check and the connection");
    assert_eq!(
        rig.transport.resolver().validated(BASELINE),
        vec!["127.0.0.1".parse::<IpAddr>().unwrap()]
    );
}

#[tokio::test]
async fn dns_rebinding_public_first_then_private_never_reaches_the_private_address() {
    // The name answers a public address to the first query and a forbidden one (IPv6 loopback,
    // where a canary is listening on the same port) to every later query.
    let (public, canary) = loopback_pair().await;
    let public = Server::serve(public, Arc::new(|_| Reply::json(200, "{\"from\":\"public\"}")));
    let canary = Server::serve(canary, Arc::new(|_| Reply::json(200, "{\"from\":\"CANARY\"}")));
    let port = public.port();
    let rig = rig(&format!("{BASELINE}=127.0.0.1|::1"), options(port, port));
    let url = format!("http://{BASELINE}:{port}/");

    // First connection: exactly one lookup, and the connection goes to the address it returned.
    // An implementation that checked one answer and let the client resolve again would have
    // dialled the second answer, the canary.
    let first = rig.transport.send(Side::Baseline, &get(&url)).await.unwrap();
    assert_eq!(String::from_utf8_lossy(&first.body), "{\"from\":\"public\"}");
    assert_eq!(rig.lookup.asked(BASELINE), 1);
    assert_eq!(public.connections(), 1);
    assert_eq!(canary.connections(), 0);

    // Later connections: the name now points at the forbidden address. Refused, nothing sent.
    for _ in 0..3 {
        let error = rig.transport.send(Side::Baseline, &get(&url)).await.unwrap_err();
        assert_eq!(error.kind, TransportErrorKind::Blocked, "{}", error.message);
        assert!(
            error.message.contains("::1") && error.message.contains("loopback"),
            "{}",
            error.message
        );
        assert_eq!(last_refusal(&rig), RefusalCode::DeniedAddress);
    }
    assert_eq!(canary.connections(), 0, "the forbidden address was never connected to");
    assert_eq!(public.connections(), 1);
    assert_eq!(rig.lookup.asked(BASELINE), 4);
    assert!(rig.budget.faulted().is_none());
}

#[tokio::test]
async fn dns_rebinding_over_ipv6_never_reaches_the_private_ipv4_address() {
    // The mirror image: the public address is IPv6, the rebind target is IPv4 loopback.
    let (canary, public) = loopback_pair().await;
    let public = Server::serve(public, Arc::new(|_| Reply::json(200, "{\"from\":\"public\"}")));
    let canary = Server::serve(canary, Arc::new(|_| Reply::json(200, "{\"from\":\"CANARY\"}")));
    let port = public.port();
    let mut o = options(port, port);
    o.public = vec!["::1"];
    let rig = rig(&format!("{BASELINE}=::1|127.0.0.1"), o);
    let url = format!("http://{BASELINE}:{port}/");

    let first = rig.transport.send(Side::Baseline, &get(&url)).await.unwrap();
    assert_eq!(String::from_utf8_lossy(&first.body), "{\"from\":\"public\"}");
    assert_eq!(public.hits()[0].peer.ip(), "::1".parse::<IpAddr>().unwrap());
    let error = rig.transport.send(Side::Baseline, &get(&url)).await.unwrap_err();
    assert_eq!(error.kind, TransportErrorKind::Blocked);
    assert!(error.message.contains("127.0.0.1"), "{}", error.message);
    assert_eq!(canary.connections(), 0);
    assert_eq!(public.connections(), 1);
}

#[tokio::test]
async fn dns_rebinding_private_first_is_refused_and_a_later_public_answer_is_used() {
    let (public, canary) = loopback_pair().await;
    let public = Server::ok_from(public);
    let canary = Server::ok_from(canary);
    let port = public.port();
    let rig = rig(&format!("{BASELINE}=::1|127.0.0.1"), options(port, port));
    let url = format!("http://{BASELINE}:{port}/");
    assert_eq!(
        rig.transport.send(Side::Baseline, &get(&url)).await.unwrap_err().kind,
        TransportErrorKind::Blocked
    );
    assert_eq!(rig.transport.send(Side::Baseline, &get(&url)).await.unwrap().status, 200);
    assert_eq!(canary.connections(), 0);
    assert_eq!(public.connections(), 1);
}

#[tokio::test]
async fn a_name_with_a_public_and_a_private_address_is_refused_whole() {
    let (public, canary) = loopback_pair().await;
    let public = Server::ok_from(public);
    let canary = Server::ok_from(canary);
    let port = public.port();
    for script in [format!("{BASELINE}=127.0.0.1,::1"), format!("{BASELINE}=::1,127.0.0.1")] {
        let rig = rig(&script, options(port, port));
        let error = rig
            .transport
            .send(Side::Baseline, &get(&format!("http://{BASELINE}:{port}/")))
            .await
            .unwrap_err();
        assert_eq!(error.kind, TransportErrorKind::Blocked);
        assert!(error.message.contains("any of its addresses"), "{}", error.message);
    }
    assert_eq!(public.connections(), 0, "the public address of a mixed answer is not used either");
    assert_eq!(canary.connections(), 0);
}

#[tokio::test]
async fn a_public_name_resolving_to_each_forbidden_range_sends_nothing() {
    let canary = Server::ok("127.0.0.1:0").await;
    let port = canary.port();
    for address in [
        "127.0.0.1",
        "10.0.0.1",
        "172.16.0.1",
        "192.168.0.1",
        "169.254.169.254",
        "100.64.0.1",
        "0.0.0.0",
        "::1",
        "fd00:ec2::254",
        "fe80::1",
        "::ffff:127.0.0.1",
        "::ffff:169.254.169.254",
        "64:ff9b::7f00:1",
        "2002:7f00:1::1",
    ] {
        let mut o = options(port, port);
        o.public = vec![];
        let rig = rig(&format!("{BASELINE}={address}"), o);
        let error = rig
            .transport
            .send(Side::Baseline, &get(&format!("http://{BASELINE}:{port}/")))
            .await
            .unwrap_err();
        assert_eq!(error.kind, TransportErrorKind::Blocked, "{address}: {}", error.message);
        assert_eq!(last_refusal(&rig), RefusalCode::DeniedAddress, "{address}");
    }
    assert_eq!(canary.connections(), 0);
}

#[tokio::test]
async fn an_address_literal_bypasses_no_check_because_it_is_never_sent() {
    // The HTTP client does not consult a resolver for an address literal, so the resolver
    // cannot be what stops one. The URL check is, before the client is involved at all.
    let (v4, v6) = loopback_pair().await;
    let v4 = Server::ok_from(v4);
    let v6 = Server::ok_from(v6);
    let port = v4.port();
    let rig = rig(&format!("{BASELINE}=127.0.0.1"), options(port, port));
    for url in [
        format!("http://127.0.0.1:{port}/"),
        format!("http://2130706433:{port}/"),
        format!("http://0x7f000001:{port}/"),
        format!("http://0177.0.0.1:{port}/"),
        format!("http://127.1:{port}/"),
        format!("http://[::1]:{port}/"),
        format!("http://[::ffff:127.0.0.1]:{port}/"),
    ] {
        let error = rig.transport.send(Side::Baseline, &get(&url)).await.unwrap_err();
        assert_eq!(error.kind, TransportErrorKind::Blocked, "{url}");
        assert_eq!(last_refusal(&rig), RefusalCode::AddressLiteral, "{url}");
    }
    assert_eq!(v4.connections() + v6.connections(), 0);
    assert_eq!(rig.lookup.asked(BASELINE), 0);
    assert_eq!(rig.budget.consumption().requests, 0, "a refused request is not charged");
    assert_eq!(rig.budget.consumption().refused_requests, 7);
}

#[tokio::test]
async fn the_underlying_client_really_does_skip_the_resolver_for_address_literals() {
    // Evidence for the comment above, so the design does not rest on an assumption about the
    // HTTP client: with the same resolver installed and no URL check, a literal connects.
    let server = Server::ok("127.0.0.1:0").await;
    let lookup = Arc::new(ScriptedLookup::parse("").unwrap());
    let resolver = parity_executor::resolve::GuardResolver::new(lookup.clone(), Arc::new(NetPolicy::new()), vec![]);
    let client = reqwest::Client::builder()
        .no_proxy()
        .dns_resolver(Arc::new(resolver.clone()))
        .build()
        .unwrap();
    let response = client.get(format!("http://127.0.0.1:{}/", server.port())).send().await.unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(resolver.queries(), 0, "the resolver was not asked");
    // And a name does go through it, where it is refused.
    assert!(client.get(format!("http://localhost:{}/", server.port())).send().await.is_err());
    assert_eq!(resolver.queries(), 1);
    assert_eq!(server.connections(), 1);
}

// ───────────────────────────────────── redirects ─────────────────────────────────────

#[tokio::test]
async fn a_redirect_to_a_private_address_is_returned_as_a_response_and_not_followed() {
    let (public, canary) = loopback_pair().await;
    let port = public.local_addr().unwrap().port();
    let targets = [
        "http://169.254.169.254/latest/meta-data/iam/security-credentials/".to_string(),
        format!("http://[::1]:{port}/internal"),
        format!("http://127.0.0.1:{port}/admin"),
        format!("http://internal.acme-shop.com:{port}/admin"),
        "http://metadata.google.internal/computeMetadata/v1/".to_string(),
        format!("https://{BASELINE}:{port}/"),
        "file:///etc/passwd".to_string(),
    ];
    let served = Arc::new(Mutex::new(targets.to_vec()));
    let public = Server::serve(
        public,
        Arc::new(move |hit| {
            if hit.path == "/start" {
                Reply::redirect(&served.lock().unwrap().remove(0))
            } else {
                Reply::json(200, "{\"followed\":true}")
            }
        }),
    );
    let canary = Server::ok_from(canary);
    let rig = rig(
        &format!("{BASELINE}=127.0.0.1;internal.acme-shop.com=127.0.0.1"),
        options(port, port),
    );

    for target in &targets {
        let response = rig
            .transport
            .send(Side::Baseline, &get(&format!("http://{BASELINE}:{port}/start")))
            .await
            .unwrap();
        assert_eq!(response.status, 302, "the redirect itself is the response");
        let location = response.headers.iter().find(|(name, _)| name == "location").map(|(_, v)| v.clone());
        assert_eq!(location.as_deref(), Some(target.as_str()));
        // Whatever follows the redirect is a new request and meets the same checks.
        let followed = rig.transport.send(Side::Baseline, &get(target)).await.unwrap_err();
        assert_eq!(followed.kind, TransportErrorKind::Blocked, "{target}");
    }
    assert_eq!(public.hits().len(), targets.len(), "only the /start requests were sent");
    assert!(public.hits().iter().all(|hit| hit.path == "/start"));
    assert_eq!(canary.connections(), 0);
    assert_eq!(
        rig.lookup.asked("internal.acme-shop.com"),
        0,
        "an unauthorised redirect target is not even resolved"
    );
}

#[tokio::test]
async fn a_redirect_within_the_same_origin_can_be_requested_and_is_checked_again() {
    let server = Server::start(
        "127.0.0.1:0",
        Arc::new(|hit| {
            if hit.path == "/old" {
                Reply::redirect("/new")
            } else {
                Reply::json(200, "{}")
            }
        }),
    )
    .await;
    let port = server.port();
    let rig = rig(&format!("{BASELINE}=127.0.0.1"), options(port, port));
    assert_eq!(
        rig.transport
            .send(Side::Baseline, &get(&format!("http://{BASELINE}:{port}/old")))
            .await
            .unwrap()
            .status,
        302
    );
    assert_eq!(
        rig.transport
            .send(Side::Baseline, &get(&format!("http://{BASELINE}:{port}/new")))
            .await
            .unwrap()
            .status,
        200
    );
    assert_eq!(rig.lookup.asked(BASELINE), 2, "the follow-up resolved and validated again");
}

// ─────────────────────────────── scope: hosts, ports, sides ───────────────────────────────

#[tokio::test]
async fn requests_outside_the_authorised_scope_are_not_sent() {
    let server = Server::ok("127.0.0.1:0").await;
    let other = Server::ok("127.0.0.1:0").await;
    let port = server.port();
    let rig = rig(
        &format!("{BASELINE}=127.0.0.1;{CANDIDATE}=127.0.0.1;evil.acme-shop.com=127.0.0.1"),
        options(port, port),
    );
    let cases = [
        (format!("http://evil.acme-shop.com:{port}/"), RefusalCode::NotAuthorised),
        (format!("http://{BASELINE}:{}/", other.port()), RefusalCode::PortNotAuthorised),
        (format!("http://{BASELINE}/"), RefusalCode::PortNotAuthorised),
        (format!("https://{BASELINE}:{port}/"), RefusalCode::SchemeNotAuthorised),
        (format!("http://user:pw@{BASELINE}:{port}/"), RefusalCode::Userinfo),
        (
            format!("http://{BASELINE}:{port}@evil.acme-shop.com:{port}/"),
            RefusalCode::Userinfo,
        ),
        (format!("ftp://{BASELINE}:{port}/"), RefusalCode::Scheme),
        (format!("http://localhost:{port}/"), RefusalCode::DeniedHostName),
    ];
    for (url, expected) in &cases {
        let error = rig.transport.send(Side::Baseline, &get(url)).await.unwrap_err();
        assert_eq!(error.kind, TransportErrorKind::Blocked, "{url}");
        assert_eq!(last_refusal(&rig), *expected, "{url}");
    }
    assert_eq!(server.connections() + other.connections(), 0);
}

#[tokio::test]
async fn one_environments_requests_and_credentials_never_reach_the_other() {
    let baseline = Server::ok("127.0.0.1:0").await;
    let candidate = Server::ok("127.0.0.1:0").await;
    let rig = rig(
        &format!("{BASELINE}=127.0.0.1;{CANDIDATE}=127.0.0.1"),
        options(baseline.port(), candidate.port()),
    );
    let mut request = get(&format!("http://{CANDIDATE}:{}/orders", candidate.port()));
    request
        .headers
        .push(("authorization".to_string(), "Bearer BASELINE-ONLY-TOKEN".to_string()));
    // The baseline side asks for the candidate's origin: refused, though that origin is verified.
    let error = rig.transport.send(Side::Baseline, &request).await.unwrap_err();
    assert_eq!(error.kind, TransportErrorKind::Blocked);
    assert_eq!(last_refusal(&rig), RefusalCode::WrongEnvironment);
    assert_eq!(candidate.connections(), 0);
    // The same request from the candidate side is the candidate's own business.
    assert!(rig.transport.send(Side::Candidate, &request).await.is_ok());
    assert_eq!(candidate.hits().len(), 1);
    assert_eq!(baseline.connections(), 0);
}

#[tokio::test]
async fn a_host_header_naming_another_site_is_not_sent() {
    let server = Server::ok("127.0.0.1:0").await;
    let port = server.port();
    let rig = rig(&format!("{BASELINE}=127.0.0.1"), options(port, port));
    let mut request = get(&format!("http://{BASELINE}:{port}/"));
    request
        .headers
        .push(("Host".to_string(), "other-tenant.shared-platform.com".to_string()));
    assert_eq!(
        rig.transport.send(Side::Baseline, &request).await.unwrap_err().kind,
        TransportErrorKind::Blocked
    );
    assert_eq!(last_refusal(&rig), RefusalCode::HostHeader);
    assert_eq!(server.connections(), 0);
    request.headers[0].1 = format!("{BASELINE}:{port}");
    assert!(rig.transport.send(Side::Baseline, &request).await.is_ok());
}

#[tokio::test]
async fn a_verification_that_expires_during_a_run_stops_requests() {
    let server = Server::ok("127.0.0.1:0").await;
    let port = server.port();
    let rig = rig(&format!("{BASELINE}=127.0.0.1"), options(port, port));
    let request = get(&format!("http://{BASELINE}:{port}/"));
    assert!(rig.transport.send(Side::Baseline, &request).await.is_ok());
    rig.clock.store(NOW + 3600, Ordering::SeqCst);
    assert_eq!(
        rig.transport.send(Side::Baseline, &request).await.unwrap_err().kind,
        TransportErrorKind::Blocked
    );
    assert_eq!(last_refusal(&rig), RefusalCode::VerificationExpired);
    assert_eq!(server.hits().len(), 1);
    // And it ends the run, with the reason named: not one refused request among many.
    assert!(rig.cancel.is_cancelled());
    assert_eq!(rig.budget.tripped(), Some(LimitKind::VerificationExpired));
    assert!(
        rig.budget.faulted().is_none(),
        "an expired verification is not the executor's fault"
    );
    assert_eq!(rig.budget.consumption().requests, 1, "the refused request was not counted as sent");
}

#[tokio::test]
async fn the_guard_reports_the_peer_address_it_approved() {
    let server = Server::ok("127.0.0.1:0").await;
    let port = server.port();
    let rig = rig(&format!("{BASELINE}=127.0.0.1"), options(port, port));
    assert_eq!(rig.transport.last_peer(), None, "nothing was connected to yet");
    rig.transport
        .send(Side::Baseline, &get(&format!("http://{BASELINE}:{port}/")))
        .await
        .unwrap();
    assert_eq!(rig.transport.last_peer(), Some(server.addr));
    assert_eq!(server.hits()[0].peer.ip(), server.addr.ip());
}

#[tokio::test]
async fn writing_methods_are_sent_only_when_the_job_allows_them() {
    let server = Server::ok("127.0.0.1:0").await;
    let port = server.port();
    let read_only = rig(&format!("{BASELINE}=127.0.0.1"), options(port, port));
    for method in ["POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE", "CONNECT", "post"] {
        let mut request = get(&format!("http://{BASELINE}:{port}/orders"));
        request.method = method.to_string();
        assert_eq!(
            read_only.transport.send(Side::Baseline, &request).await.unwrap_err().kind,
            TransportErrorKind::Blocked
        );
        assert_eq!(last_refusal(&read_only), RefusalCode::Method, "{method}");
    }
    assert_eq!(server.connections(), 0);
    let mut head = get(&format!("http://{BASELINE}:{port}/orders"));
    head.method = "HEAD".to_string();
    assert!(read_only.transport.send(Side::Baseline, &head).await.is_ok());

    let mut o = options(port, port);
    o.allow_mutations = true;
    let writable = rig(&format!("{BASELINE}=127.0.0.1"), o);
    let mut post = get(&format!("http://{BASELINE}:{port}/orders"));
    post.method = "POST".to_string();
    post.body = Some(b"{}".to_vec());
    assert!(writable.transport.send(Side::Baseline, &post).await.is_ok());
    assert_eq!(server.hits().last().unwrap().method, "POST");
}

#[tokio::test]
async fn proxy_settings_in_the_environment_are_ignored() {
    let proxy = Server::ok("127.0.0.1:0").await;
    let server = Server::ok("127.0.0.1:0").await;
    let port = server.port();
    for name in ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "HTTPS_PROXY"] {
        std::env::set_var(name, format!("http://127.0.0.1:{}", proxy.port()));
    }
    let rig = rig(&format!("{BASELINE}=127.0.0.1"), options(port, port));
    assert!(rig
        .transport
        .send(Side::Baseline, &get(&format!("http://{BASELINE}:{port}/")))
        .await
        .is_ok());
    assert_eq!(server.hits().len(), 1);
    assert_eq!(proxy.connections(), 0);
}

// ─────────────────────────────────────── limits ───────────────────────────────────────

#[tokio::test]
async fn the_request_limit_stops_the_run() {
    let server = Server::ok("127.0.0.1:0").await;
    let port = server.port();
    let mut o = options(port, port);
    o.limits.max_requests = 3;
    let rig = rig(&format!("{BASELINE}=127.0.0.1"), o);
    let request = get(&format!("http://{BASELINE}:{port}/"));
    for _ in 0..3 {
        assert!(rig.transport.send(Side::Baseline, &request).await.is_ok());
    }
    let error = rig.transport.send(Side::Baseline, &request).await.unwrap_err();
    assert_eq!(error.kind, TransportErrorKind::Cancelled);
    assert!(error.message.contains("limit of 3 requests"), "{}", error.message);
    assert_eq!(rig.budget.tripped(), Some(LimitKind::Requests));
    assert!(rig.cancel.is_cancelled());
    assert_eq!(server.hits().len(), 3);
}

#[tokio::test]
async fn an_oversized_response_is_refused_and_the_total_limit_stops_the_run() {
    let server = Server::start(
        "127.0.0.1:0",
        Arc::new(|hit| Reply::json(200, &"x".repeat(if hit.path == "/big" { 5_000 } else { 600 }))),
    )
    .await;
    let port = server.port();
    let mut o = options(port, port);
    o.limits.max_response_bytes = 1_000;
    o.limits.max_total_response_bytes = 1_500;
    let rig = rig(&format!("{BASELINE}=127.0.0.1"), o);
    let big = rig
        .transport
        .send(Side::Baseline, &get(&format!("http://{BASELINE}:{port}/big")))
        .await
        .unwrap_err();
    assert_eq!(big.kind, TransportErrorKind::TooLarge);
    assert!(rig.budget.tripped().is_none(), "one oversized response does not end the run");

    let small = get(&format!("http://{BASELINE}:{port}/small"));
    assert!(rig.transport.send(Side::Baseline, &small).await.is_ok());
    assert!(rig.transport.send(Side::Baseline, &small).await.is_ok());
    let error = rig.transport.send(Side::Baseline, &small).await.unwrap_err();
    assert_eq!(error.kind, TransportErrorKind::Cancelled);
    assert_eq!(rig.budget.tripped(), Some(LimitKind::TotalResponseBytes));
}

#[tokio::test]
async fn no_more_requests_are_in_flight_than_the_concurrency_limit() {
    let server = Server::start("127.0.0.1:0", Arc::new(|_| Reply::json(200, "{}").after(Duration::from_millis(60)))).await;
    let port = server.port();
    let mut o = options(port, port);
    o.limits.concurrency = 2;
    let rig = Arc::new(rig(&format!("{BASELINE}=127.0.0.1"), o));
    let mut tasks = Vec::new();
    for _ in 0..8 {
        let rig = rig.clone();
        tasks.push(tokio::spawn(async move {
            rig.transport
                .send(Side::Baseline, &get(&format!("http://{BASELINE}:{port}/")))
                .await
        }));
    }
    for task in tasks {
        assert!(task.await.unwrap().is_ok());
    }
    assert_eq!(server.hits().len(), 8);
    assert!(server.peak() <= 2, "peak in flight was {}", server.peak());
}

#[tokio::test]
async fn a_slow_response_times_out() {
    let server = Server::start("127.0.0.1:0", Arc::new(|_| Reply::json(200, "{}").after(Duration::from_secs(5)))).await;
    let port = server.port();
    let mut o = options(port, port);
    o.limits.request_timeout_ms = 200;
    let rig = rig(&format!("{BASELINE}=127.0.0.1"), o);
    let started = std::time::Instant::now();
    let error = rig
        .transport
        .send(Side::Baseline, &get(&format!("http://{BASELINE}:{port}/")))
        .await
        .unwrap_err();
    assert_eq!(error.kind, TransportErrorKind::Timeout);
    assert!(started.elapsed() < Duration::from_secs(2));
}

// ─────────────────────────── the peer-address check on responses ───────────────────────────

#[tokio::test]
async fn the_connection_check_sees_the_real_peer_and_can_discard_a_response() {
    let server = Server::ok("127.0.0.1:0").await;
    let seen = Arc::new(Mutex::new(None));
    let http = HttpOptions {
        timeout: Duration::from_secs(5),
        baseline_timeout: None,
        candidate_timeout: None,
        max_response_bytes: 1024,
        connect_retries: 0,
    };
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let recording = HttpTransport::with_client(client.clone(), http.clone()).with_connection_check(Box::new({
        let seen = seen.clone();
        move |peer| {
            *seen.lock().unwrap() = peer;
            Ok(())
        }
    }));
    let url = format!("http://127.0.0.1:{}/", server.port());
    assert!(recording.send(Side::Baseline, &get(&url)).await.is_ok());
    assert_eq!(*seen.lock().unwrap(), Some(server.addr));

    let refusing = HttpTransport::with_client(client, http).with_connection_check(Box::new(|_| {
        Err(parity_engine::transport::TransportError::new(
            TransportErrorKind::Blocked,
            "peer not validated",
        ))
    }));
    let error = refusing.send(Side::Baseline, &get(&url)).await.unwrap_err();
    assert_eq!(error.kind, TransportErrorKind::Blocked);
}

// ─────────────────────────────────────── TLS ───────────────────────────────────────

/// A TLS server on loopback with a certificate for `name`. Records the server name each
/// client asked for in its handshake.
async fn tls_server(
    name: &str,
) -> (
    std::net::SocketAddr,
    Vec<u8>,
    Arc<Mutex<Vec<Option<String>>>>,
    tokio::task::JoinHandle<()>,
) {
    use tokio::io::AsyncWriteExt;
    use tokio_rustls::rustls;
    let certified = rcgen::generate_simple_self_signed(vec![name.to_string()]).unwrap();
    let certificate = certified.cert.der().clone();
    let key = rustls::pki_types::PrivateKeyDer::try_from(certified.signing_key.serialize_der()).unwrap();
    let config = rustls::ServerConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![certificate.clone()], key)
        .unwrap();
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let names = Arc::new(Mutex::new(Vec::new()));
    let task = {
        let names = names.clone();
        tokio::spawn(async move {
            loop {
                let Ok((stream, peer)) = listener.accept().await else { break };
                let (acceptor, names) = (acceptor.clone(), names.clone());
                tokio::spawn(async move {
                    let Ok(mut stream) = acceptor.accept(stream).await else {
                        names.lock().unwrap().push(None);
                        return;
                    };
                    names.lock().unwrap().push(stream.get_ref().1.server_name().map(str::to_string));
                    if support::read_request(&mut stream, peer).await.is_some() {
                        let _ = stream
                            .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}")
                            .await;
                        let _ = stream.shutdown().await;
                    }
                });
            }
        })
    };
    (addr, certificate.to_vec(), names, task)
}

#[tokio::test]
async fn https_connects_to_the_validated_address_and_speaks_tls_for_the_original_name() {
    let (addr, certificate, names, task) = tls_server(BASELINE).await;
    let port = addr.port();
    let mut o = options(port, port);
    o.scheme = "https";
    o.root = Some(certificate);
    let rig = rig(&format!("{BASELINE}=127.0.0.1;{CANDIDATE}=127.0.0.1"), o);

    let response = rig
        .transport
        .send(Side::Baseline, &get(&format!("https://{BASELINE}:{port}/")))
        .await
        .unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(
        names.lock().unwrap().as_slice(),
        &[Some(BASELINE.to_string())],
        "the handshake named the host, not the address"
    );
    assert!(rig.budget.faulted().is_none(), "the peer-address check passed on a TLS connection");

    // The same address under a name the certificate does not cover: the certificate is checked
    // against the URL's name, so pinning the address does not weaken verification.
    let error = rig
        .transport
        .send(Side::Candidate, &get(&format!("https://{CANDIDATE}:{port}/")))
        .await
        .unwrap_err();
    assert_eq!(error.kind, TransportErrorKind::Tls, "{}", error.message);
    task.abort();
}

#[tokio::test]
async fn dns_rebinding_over_https_never_reaches_the_private_address() {
    let (addr, certificate, names, task) = tls_server(BASELINE).await;
    let port = addr.port();
    let canary = Server::ok(&format!("[::1]:{port}")).await;
    let mut o = options(port, port);
    o.scheme = "https";
    o.root = Some(certificate);
    let rig = rig(&format!("{BASELINE}=127.0.0.1|::1"), o);
    let url = format!("https://{BASELINE}:{port}/");
    assert_eq!(rig.transport.send(Side::Baseline, &get(&url)).await.unwrap().status, 200);
    let error = rig.transport.send(Side::Baseline, &get(&url)).await.unwrap_err();
    assert_eq!(error.kind, TransportErrorKind::Blocked, "{}", error.message);
    assert_eq!(canary.connections(), 0);
    assert_eq!(names.lock().unwrap().len(), 1);
    task.abort();
}
