//! Which URLs a run may send a request to.
//!
//! A request is allowed only when its URL is HTTPS to a host name (never an address literal),
//! carries no credentials, and its exact scheme, host and port are (1) the origin of
//! the environment the request belongs to and (2) on the signed job's list of destinations the
//! workspace has verified, with a verification that has not expired.
//!
//! Nothing here resolves names; addresses are checked at connection time by [`crate::resolve`].

use parity_engine::transport::Side;
use serde::{Deserialize, Serialize};

/// A destination the control plane verified the workspace controls.
///
/// Scope: exactly this scheme, host name and port. Not sub-domains, not other ports, not the
/// other scheme. `verified_until` is the moment the verification stops authorising requests.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Destination {
    /// `https`. Plain `http` is not a managed-execution destination: a signed list that names it
    /// is refused (only a `test-hooks` build can be told to accept it, for loopback servers).
    pub scheme: String,
    /// Lower-case host name. Never an address.
    pub host: String,
    pub port: u16,
    /// Unix seconds. Requests are refused from this moment on, even in the middle of a run.
    pub verified_until: u64,
    /// How control was proved (`dns` or `http`). Recorded for the audit trail; not a permission.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
}

/// Scheme, host and port.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Origin {
    pub scheme: String,
    pub host: String,
    pub port: u16,
}

impl std::fmt::Display for Origin {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}://{}:{}", self.scheme, self.host, self.port)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RefusalCode {
    MalformedUrl,
    Scheme,
    Userinfo,
    AddressLiteral,
    DeniedHostName,
    NotAuthorised,
    PortNotAuthorised,
    SchemeNotAuthorised,
    WrongEnvironment,
    VerificationExpired,
    HostHeader,
    Method,
    DeniedAddress,
    Resolution,
    Limit,
    Cancelled,
    ConnectionMismatch,
}

/// A request the guard would not send, and why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    pub code: RefusalCode,
    pub message: String,
}

impl Refusal {
    pub fn new(code: RefusalCode, message: impl Into<String>) -> Self {
        Refusal {
            code,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// A URL that passed the syntactic rules.
#[derive(Debug, Clone)]
pub struct Target {
    pub origin: Origin,
    /// The URL as the parser normalised it. This, not the caller's text, is what is sent, so
    /// the client cannot read the text differently from the check.
    pub url: String,
}

/// Host names that are refused whatever a job says.
#[derive(Debug, Clone)]
pub struct HostRules {
    denied_suffixes: Vec<String>,
    /// Whether `http` URLs are accepted at all. Never in a production build.
    plain_http: bool,
}

/// Names that never denote a customer's public API: special-use top-level names, the names
/// cloud platforms give their metadata services, and common internal-only suffixes.
pub const DENIED_HOST_SUFFIXES: &[&str] = &[
    "localhost",
    "local",
    "internal",
    "test",
    "invalid",
    "example",
    "onion",
    "alt",
    "lan",
    "home",
    "corp",
    "intranet",
    "private",
    "home.arpa",
    "in-addr.arpa",
    "ip6.arpa",
    "metadata.azure.com",
    "metadata.goog",
];

impl Default for HostRules {
    fn default() -> Self {
        HostRules {
            denied_suffixes: DENIED_HOST_SUFFIXES.iter().map(|s| s.to_string()).collect(),
            plain_http: false,
        }
    }
}

impl HostRules {
    /// Adds the operator's own names (Parity's domains, the control plane's host).
    pub fn with_denied_suffixes(mut self, suffixes: impl IntoIterator<Item = String>) -> Self {
        for suffix in suffixes {
            let suffix = suffix.trim().trim_matches('.').to_ascii_lowercase();
            if !suffix.is_empty() && !self.denied_suffixes.contains(&suffix) {
                self.denied_suffixes.push(suffix);
            }
        }
        self
    }

    /// TEST BUILDS ONLY: accept `http` URLs, for servers on loopback that speak no TLS.
    #[cfg(feature = "test-hooks")]
    pub fn with_test_plain_http(mut self) -> Self {
        self.plain_http = true;
        self
    }

    pub fn plain_http(&self) -> bool {
        self.plain_http
    }

    pub fn denied_suffixes(&self) -> &[String] {
        &self.denied_suffixes
    }

    /// `host` is lower-case, as the URL parser leaves it.
    pub fn check(&self, host: &str) -> Result<(), Refusal> {
        let refuse = |why: &str| {
            Err(Refusal::new(
                RefusalCode::DeniedHostName,
                format!("host `{host}` is refused: {why}"),
            ))
        };
        if host.is_empty() || host.len() > 253 {
            return refuse("not a valid host name");
        }
        if host.ends_with('.') {
            return refuse("a trailing dot is not accepted; use the name exactly as it was verified");
        }
        if !host.contains('.') {
            return refuse("single-label names only exist on private networks");
        }
        if !host.split('.').all(|label| {
            !label.is_empty() && label.len() <= 63 && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        }) {
            return refuse("not a valid host name");
        }
        // A final label that is a number can only be an address spelling; the URL parser already
        // turns those into addresses, and this keeps the rule independent of the parser.
        let last = host.rsplit('.').next().unwrap_or_default();
        if last.bytes().all(|b| b.is_ascii_digit()) || last.starts_with("0x") {
            return refuse("it is an address spelling, not a name");
        }
        for suffix in &self.denied_suffixes {
            if host == suffix || host.ends_with(&format!(".{suffix}")) {
                return refuse(&format!("`{suffix}` names are never a managed-execution destination"));
            }
        }
        Ok(())
    }
}

/// Applies the URL rules that do not depend on the job: scheme, credentials, address literals
/// in every spelling, and the host-name deny-list.
pub fn parse_target(raw: &str, hosts: &HostRules) -> Result<Target, Refusal> {
    if raw.bytes().any(|b| b <= b' ' || b == 0x7f || b == b'\\') {
        return Err(Refusal::new(
            RefusalCode::MalformedUrl,
            "the URL contains whitespace, a control character or a backslash",
        ));
    }
    let parsed = url::Url::parse(raw).map_err(|e| Refusal::new(RefusalCode::MalformedUrl, format!("not a valid URL: {e}")))?;
    let scheme = parsed.scheme();
    if scheme != "https" && scheme != "http" {
        return Err(Refusal::new(
            RefusalCode::Scheme,
            format!("scheme `{scheme}` is refused; only https"),
        ));
    }
    if scheme == "http" && !hosts.plain_http {
        return Err(Refusal::new(
            RefusalCode::Scheme,
            "plain http is not supported in managed execution: requests and credentials would travel unencrypted; use https",
        ));
    }
    // The parser drops an empty `user:password@`; the `@` is refused on the text as written.
    let authority = raw
        .split_once("://")
        .map(|(_, rest)| rest.split(['/', '?', '#']).next().unwrap_or_default());
    if !parsed.username().is_empty() || parsed.password().is_some() || authority.is_some_and(|a| a.contains('@')) {
        return Err(Refusal::new(RefusalCode::Userinfo, "the URL carries credentials before the host"));
    }
    let host = match parsed.host() {
        Some(url::Host::Domain(host)) => host.to_string(),
        Some(url::Host::Ipv4(ip)) => {
            return Err(Refusal::new(
                RefusalCode::AddressLiteral,
                format!("the URL names the address {ip}, in some spelling, instead of a verified host name"),
            ))
        }
        Some(url::Host::Ipv6(ip)) => {
            return Err(Refusal::new(
                RefusalCode::AddressLiteral,
                format!("the URL names the address {ip} instead of a verified host name"),
            ))
        }
        None => return Err(Refusal::new(RefusalCode::MalformedUrl, "the URL has no host")),
    };
    // Independent of how the URL parser classified it: nothing that parses as an address goes on.
    if host.parse::<std::net::IpAddr>().is_ok() {
        return Err(Refusal::new(
            RefusalCode::AddressLiteral,
            "the URL names an address instead of a verified host name",
        ));
    }
    hosts.check(&host)?;
    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| Refusal::new(RefusalCode::MalformedUrl, "the URL has no port"))?;
    Ok(Target {
        origin: Origin {
            scheme: scheme.to_string(),
            host,
            port,
        },
        url: parsed.to_string(),
    })
}

/// What one run may reach: each environment's own origin, if the job's signed list verifies it.
#[derive(Debug, Clone)]
pub struct Authorisation {
    baseline: Origin,
    candidate: Origin,
    destinations: Vec<Destination>,
    hosts: HostRules,
}

impl Authorisation {
    /// Fails when either environment URL is not an unexpired entry of `destinations`.
    pub fn new(
        baseline_url: &str,
        candidate_url: &str,
        destinations: &[Destination],
        hosts: HostRules,
        now: u64,
    ) -> Result<Authorisation, Refusal> {
        let named = |label: &str, refusal: Refusal| Refusal::new(refusal.code, format!("{label} environment: {}", refusal.message));
        let baseline = parse_target(baseline_url, &hosts).map_err(|e| named("baseline", e))?.origin;
        let candidate = parse_target(candidate_url, &hosts).map_err(|e| named("candidate", e))?.origin;
        let authorisation = Authorisation {
            baseline,
            candidate,
            destinations: destinations.to_vec(),
            hosts,
        };
        authorisation
            .verified(&authorisation.baseline, now)
            .map_err(|e| named("baseline", e))?;
        authorisation
            .verified(&authorisation.candidate, now)
            .map_err(|e| named("candidate", e))?;
        Ok(authorisation)
    }

    pub fn origin(&self, side: Side) -> &Origin {
        match side {
            Side::Baseline => &self.baseline,
            Side::Candidate => &self.candidate,
        }
    }

    pub fn hosts(&self) -> &HostRules {
        &self.hosts
    }

    /// The moment from which this authorisation no longer covers both environments: the earlier
    /// of the two origins' expiries (for each, the latest `verified_until` among its entries).
    pub fn authorised_until(&self) -> u64 {
        let until = |origin: &Origin| {
            self.destinations
                .iter()
                .filter(|d| d.host.eq_ignore_ascii_case(&origin.host) && d.port == origin.port && d.scheme == origin.scheme)
                .map(|d| d.verified_until)
                .max()
                .unwrap_or(0)
        };
        until(&self.baseline).min(until(&self.candidate))
    }

    /// The host names a resolver may be asked about during this run.
    pub fn host_names(&self) -> Vec<String> {
        let mut names = vec![self.baseline.host.clone()];
        if self.candidate.host != self.baseline.host {
            names.push(self.candidate.host.clone());
        }
        names
    }

    fn verified(&self, origin: &Origin, now: u64) -> Result<&Destination, Refusal> {
        let same_host: Vec<&Destination> = self
            .destinations
            .iter()
            .filter(|d| d.host.eq_ignore_ascii_case(&origin.host))
            .collect();
        if same_host.is_empty() {
            return Err(Refusal::new(
                RefusalCode::NotAuthorised,
                format!("host `{}` is not a verified destination of this workspace", origin.host),
            ));
        }
        let same_port: Vec<&Destination> = same_host.iter().copied().filter(|d| d.port == origin.port).collect();
        if same_port.is_empty() {
            return Err(Refusal::new(
                RefusalCode::PortNotAuthorised,
                format!("port {} of `{}` was not verified", origin.port, origin.host),
            ));
        }
        let exact: Vec<&Destination> = same_port.iter().copied().filter(|d| d.scheme == origin.scheme).collect();
        if exact.is_empty() {
            return Err(Refusal::new(
                RefusalCode::SchemeNotAuthorised,
                format!("`{}` was not verified for {}", origin.host, origin.scheme),
            ));
        }
        exact.into_iter().find(|d| d.verified_until > now).ok_or_else(|| {
            Refusal::new(
                RefusalCode::VerificationExpired,
                format!("the verification of `{}` has expired; verify the host again", origin.host),
            )
        })
    }

    /// Checks one request URL for one environment at time `now`.
    pub fn check(&self, side: Side, raw_url: &str, now: u64) -> Result<Target, Refusal> {
        let target = parse_target(raw_url, &self.hosts)?;
        let own = self.origin(side);
        if &target.origin != own {
            // Say which rule failed: a destination nobody verified, or one that belongs to the
            // other environment (whose credentials must not meet this one's requests).
            self.verified(&target.origin, now)?;
            return Err(Refusal::new(
                RefusalCode::WrongEnvironment,
                format!("a {} request may only go to {own}, not to {}", side.as_str(), target.origin),
            ));
        }
        self.verified(&target.origin, now)?;
        Ok(target)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: u64 = 1_800_000_000;

    fn destination(scheme: &str, host: &str, port: u16) -> Destination {
        Destination {
            scheme: scheme.to_string(),
            host: host.to_string(),
            port,
            verified_until: NOW + 3600,
            method: Some("dns".to_string()),
        }
    }

    fn authorisation() -> Authorisation {
        Authorisation::new(
            "https://api.acme-shop.com",
            "https://staging.acme-shop.com/v2",
            &[
                destination("https", "api.acme-shop.com", 443),
                destination("https", "staging.acme-shop.com", 443),
            ],
            HostRules::default(),
            NOW,
        )
        .unwrap()
    }

    fn code(side: Side, url: &str) -> Result<String, RefusalCode> {
        authorisation().check(side, url, NOW).map(|t| t.url).map_err(|r| r.code)
    }

    #[test]
    fn allows_the_environments_own_origin() {
        assert_eq!(
            code(Side::Baseline, "https://api.acme-shop.com/orders?x=1").unwrap(),
            "https://api.acme-shop.com/orders?x=1"
        );
        assert_eq!(
            code(Side::Baseline, "HTTPS://API.Acme-Shop.com:443/orders").unwrap(),
            "https://api.acme-shop.com/orders"
        );
        assert!(code(Side::Candidate, "https://staging.acme-shop.com/v2/orders").is_ok());
    }

    #[test]
    fn refuses_hosts_nobody_verified() {
        for url in [
            "https://evil.example.org/",
            "https://api.acme-shop.com.evil.org/",
            "https://evil.org/api.acme-shop.com",
            "https://evil.org#@api.acme-shop.com/",
            "https://evil.org?@api.acme-shop.com/",
            "https://sub.api.acme-shop.com/",
            "https://acme-shop.com/",
            "https://xn--pi-acme-shop-qfb.com/",
        ] {
            assert_eq!(code(Side::Baseline, url), Err(RefusalCode::NotAuthorised), "{url}");
        }
    }

    #[test]
    fn refuses_the_other_environments_origin() {
        assert_eq!(
            code(Side::Baseline, "https://staging.acme-shop.com/v2"),
            Err(RefusalCode::WrongEnvironment)
        );
        assert_eq!(
            code(Side::Candidate, "https://api.acme-shop.com/"),
            Err(RefusalCode::WrongEnvironment)
        );
    }

    #[test]
    fn refuses_credentials_in_the_url() {
        for url in [
            "https://user:pass@api.acme-shop.com/",
            "https://user@api.acme-shop.com/",
            "https://api.acme-shop.com@evil.org/",
            "https://api.acme-shop.com:443@evil.org/",
            "https://:@api.acme-shop.com/x",
            "https://:secret@api.acme-shop.com/x",
        ] {
            let got = code(Side::Baseline, url);
            assert!(matches!(got, Err(RefusalCode::Userinfo)), "{url}: {got:?}");
        }
    }

    #[test]
    fn refuses_every_scheme_but_https() {
        for url in [
            "http://api.acme-shop.com/",
            "http://api.acme-shop.com:443/",
            "HTTP://api.acme-shop.com/orders",
            "ftp://api.acme-shop.com/",
            "file:///etc/passwd",
            "gopher://api.acme-shop.com:70/",
            "ws://api.acme-shop.com/",
            "wss://api.acme-shop.com/",
            "javascript:alert(1)",
            "data:text/plain,hi",
            "unix:/var/run/docker.sock",
        ] {
            assert_eq!(code(Side::Baseline, url), Err(RefusalCode::Scheme), "{url}");
        }
    }

    #[test]
    fn refuses_address_literals_in_every_spelling() {
        for url in [
            "https://127.0.0.1/",
            "https://8.8.8.8/",
            "https://2130706433/",
            "https://017700000001/",
            "https://0x7f000001/",
            "https://0x7f.0.0.1/",
            "https://0177.0.0.1/",
            "https://127.1/",
            "https://127.0.1/",
            "https://0/",
            "https://169.254.169.254/latest/meta-data/",
            "https://2852039166/",
            "https://0xa9fea9fe/",
            "https://[::1]/",
            "https://[::ffff:127.0.0.1]/",
            "https://[::ffff:7f00:1]/",
            "https://[fd00:ec2::254]/",
            "https://[2606:4700:4700::1111]/",
            "https://127.0.0.1./",
            "https://1.1.1.1:443/",
            "https://%31%32%37.0.0.1/",
            "https://１２７.０.０.１/",
        ] {
            assert_eq!(code(Side::Baseline, url), Err(RefusalCode::AddressLiteral), "{url}");
        }
    }

    #[test]
    fn refuses_malformed_and_ambiguous_urls() {
        for url in [
            "https://api.acme-shop.com\\@evil.org/",
            "https://api.acme-shop.com /",
            "https://api.acme-shop.com/\r\nHost: evil.org",
            "https://api.acme-shop.com/\tx",
            "https://",
            "//api.acme-shop.com/",
            "api.acme-shop.com",
            "https://1.2.3.4.5/",
            "https://0x100000000/",
            "https://256.0.0.1/",
            "https://[::1/",
            "",
        ] {
            assert_eq!(code(Side::Baseline, url), Err(RefusalCode::MalformedUrl), "{url:?}");
        }
    }

    #[test]
    fn refuses_names_that_are_never_public() {
        for url in [
            "https://localhost/",
            "https://metadata/",
            "https://intranet/",
            "https://foo.localhost/",
            "https://printer.local/",
            "https://metadata.google.internal/computeMetadata/v1/",
            "https://db.internal/",
            "https://ci.test/",
            "https://api.acme-shop.com./",
            "https://router.lan/",
            "https://x.home.arpa/",
            "https://1.0.0.127.in-addr.arpa/",
            "https://abc.onion/",
        ] {
            assert_eq!(code(Side::Baseline, url), Err(RefusalCode::DeniedHostName), "{url}");
        }
    }

    #[test]
    fn a_denied_name_cannot_be_authorised_even_by_a_signed_job() {
        let result = Authorisation::new(
            "https://metadata.google.internal",
            "https://api.acme-shop.com",
            &[
                destination("https", "metadata.google.internal", 443),
                destination("https", "api.acme-shop.com", 443),
            ],
            HostRules::default(),
            NOW,
        );
        assert_eq!(result.unwrap_err().code, RefusalCode::DeniedHostName);
    }

    #[test]
    fn operator_names_are_refused() {
        let hosts = HostRules::default().with_denied_suffixes(["x1991labs.com".to_string()]);
        let result = Authorisation::new(
            "https://parity.x1991labs.com",
            "https://api.acme-shop.com",
            &[
                destination("https", "parity.x1991labs.com", 443),
                destination("https", "api.acme-shop.com", 443),
            ],
            hosts,
            NOW,
        );
        assert_eq!(result.unwrap_err().code, RefusalCode::DeniedHostName);
    }

    #[test]
    fn plain_http_is_refused_even_when_a_signed_job_lists_it() {
        // The control plane never signs an http destination; if one arrives anyway, nothing runs.
        for (baseline, candidate) in [
            ("http://api.acme-shop.com", "https://staging.acme-shop.com"),
            ("https://api.acme-shop.com", "http://staging.acme-shop.com:8080"),
        ] {
            let result = Authorisation::new(
                baseline,
                candidate,
                &[
                    destination("http", "api.acme-shop.com", 80),
                    destination("https", "api.acme-shop.com", 443),
                    destination("http", "staging.acme-shop.com", 8080),
                    destination("https", "staging.acme-shop.com", 443),
                ],
                HostRules::default(),
                NOW,
            );
            let refusal = result.unwrap_err();
            assert_eq!(refusal.code, RefusalCode::Scheme, "{baseline} {candidate}");
            assert!(refusal.message.contains("plain http is not supported"), "{}", refusal.message);
        }
        assert!(!HostRules::default().plain_http());
    }

    #[test]
    fn ports_and_schemes_are_part_of_the_scope() {
        assert_eq!(
            code(Side::Baseline, "https://api.acme-shop.com:8443/"),
            Err(RefusalCode::PortNotAuthorised)
        );
        assert_eq!(
            code(Side::Baseline, "https://api.acme-shop.com:22/"),
            Err(RefusalCode::PortNotAuthorised)
        );

        // With the test hook that lets a loopback server speak plain http, the scheme is still
        // part of the scope: an origin verified for one is not verified for the other.
        let odd = Authorisation::new(
            "http://api.acme-shop.com:8080",
            "http://api.acme-shop.com:8081",
            &[
                destination("http", "api.acme-shop.com", 8080),
                destination("http", "api.acme-shop.com", 8081),
            ],
            HostRules::default().with_test_plain_http(),
            NOW,
        )
        .unwrap();
        assert!(odd.check(Side::Baseline, "http://api.acme-shop.com:8080/x", NOW).is_ok());
        assert_eq!(
            odd.check(Side::Baseline, "http://api.acme-shop.com:8081/x", NOW).unwrap_err().code,
            RefusalCode::WrongEnvironment
        );
        assert_eq!(
            odd.check(Side::Baseline, "https://api.acme-shop.com:8080/x", NOW).unwrap_err().code,
            RefusalCode::SchemeNotAuthorised
        );
        assert_eq!(
            odd.check(Side::Baseline, "http://api.acme-shop.com/x", NOW).unwrap_err().code,
            RefusalCode::PortNotAuthorised
        );
    }

    #[test]
    fn the_authorisation_ends_with_the_first_destination_to_expire() {
        let mut soon = destination("https", "staging.acme-shop.com", 443);
        soon.verified_until = NOW + 90;
        let mut renewed = destination("https", "staging.acme-shop.com", 443);
        renewed.verified_until = NOW + 120;
        let authorisation = Authorisation::new(
            "https://api.acme-shop.com",
            "https://staging.acme-shop.com",
            &[destination("https", "api.acme-shop.com", 443), soon, renewed],
            HostRules::default(),
            NOW,
        )
        .unwrap();
        assert_eq!(authorisation.authorised_until(), NOW + 120);
        assert!(authorisation
            .check(Side::Candidate, "https://staging.acme-shop.com/", NOW + 119)
            .is_ok());
        assert_eq!(
            authorisation
                .check(Side::Candidate, "https://staging.acme-shop.com/", NOW + 120)
                .unwrap_err()
                .code,
            RefusalCode::VerificationExpired
        );
    }

    #[test]
    fn an_expired_verification_refuses_the_job_and_later_requests() {
        let mut expired = destination("https", "api.acme-shop.com", 443);
        expired.verified_until = NOW;
        let result = Authorisation::new(
            "https://api.acme-shop.com",
            "https://staging.acme-shop.com",
            &[expired, destination("https", "staging.acme-shop.com", 443)],
            HostRules::default(),
            NOW,
        );
        assert_eq!(result.unwrap_err().code, RefusalCode::VerificationExpired);

        // Valid when the run started, expired while it was running.
        let authorisation = authorisation();
        assert!(authorisation
            .check(Side::Baseline, "https://api.acme-shop.com/", NOW + 3599)
            .is_ok());
        assert_eq!(
            authorisation
                .check(Side::Baseline, "https://api.acme-shop.com/", NOW + 3600)
                .unwrap_err()
                .code,
            RefusalCode::VerificationExpired
        );
    }

    #[test]
    fn an_environment_that_is_not_on_the_signed_list_refuses_the_job() {
        let result = Authorisation::new(
            "https://api.acme-shop.com",
            "https://staging.acme-shop.com",
            &[destination("https", "api.acme-shop.com", 443)],
            HostRules::default(),
            NOW,
        );
        let refusal = result.unwrap_err();
        assert_eq!(refusal.code, RefusalCode::NotAuthorised);
        assert!(refusal.message.starts_with("candidate environment"), "{}", refusal.message);
    }
}
