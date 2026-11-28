//! Name resolution that validates what it returns and returns only what it validated.
//!
//! [`GuardResolver`] is installed as the HTTP client's resolver. The client asks it for the
//! addresses of a host once per connection and connects to the addresses it is given, so the
//! answer that is checked and the answer that is dialled are the same value: there is no second
//! lookup for a rebinding name to answer differently. Tests prove this with a resolver stub that
//! changes its answer between queries (`tests/guard.rs`).
//!
//! Rule for answers with several addresses (A and AAAA together, or several of one kind):
//! **if any address in the answer is refused, the whole answer is refused.** A name that
//! resolves to a public and a private address at once is misconfigured or hostile, and picking
//! the public one would make the outcome depend on resolver ordering.

use crate::netpolicy::NetPolicy;
use std::collections::HashMap;
use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::{Arc, Mutex};

pub type LookupFuture = Pin<Box<dyn Future<Output = std::io::Result<Vec<IpAddr>>> + Send>>;

/// Where addresses come from. The production implementation asks the operating system; tests
/// script the answers.
pub trait Lookup: Send + Sync + 'static {
    fn lookup(&self, host: &str) -> LookupFuture;
}

/// The operating system's resolver.
#[derive(Debug, Clone, Default)]
pub struct SystemLookup;

impl Lookup for SystemLookup {
    fn lookup(&self, host: &str) -> LookupFuture {
        // The trailing dot makes the name absolute, so a resolver search list cannot turn
        // `api.customer.com` into `api.customer.com.some.internal.zone`.
        let absolute = format!("{host}.");
        Box::pin(async move {
            let found = tokio::net::lookup_host((absolute.as_str(), 0)).await?;
            Ok(found.map(|socket| socket.ip()).collect())
        })
    }
}

/// Why a resolution was refused. Carried inside the client's error and recovered by the guard.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResolveRefusal {
    /// The client asked about a host this run is not authorised for.
    UnexpectedHost(String),
    /// The name has no addresses.
    NoAddresses(String),
    /// At least one address in the answer is refused; the message names it.
    Denied(String),
    /// The lookup itself failed.
    Failed(String),
}

impl std::fmt::Display for ResolveRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ResolveRefusal::UnexpectedHost(host) => write!(f, "refused to resolve `{host}`: it is not a destination of this run"),
            ResolveRefusal::NoAddresses(host) => write!(f, "`{host}` has no addresses"),
            ResolveRefusal::Denied(message) => f.write_str(message),
            ResolveRefusal::Failed(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for ResolveRefusal {}

/// What happened in the resolver, for the guard to read after a failed or finished request.
#[derive(Debug, Default)]
pub struct ResolutionLog {
    /// Addresses most recently validated for each host.
    validated: HashMap<String, Vec<IpAddr>>,
    /// Every address ever validated for each host during this run (connections may be reused).
    ever: HashMap<String, Vec<IpAddr>>,
    last_refusal: HashMap<String, ResolveRefusal>,
    queries: usize,
}

/// Validating resolver. One per run.
#[derive(Clone)]
pub struct GuardResolver {
    lookup: Arc<dyn Lookup>,
    policy: Arc<NetPolicy>,
    hosts: Arc<Vec<String>>,
    log: Arc<Mutex<ResolutionLog>>,
}

impl GuardResolver {
    pub fn new(lookup: Arc<dyn Lookup>, policy: Arc<NetPolicy>, hosts: Vec<String>) -> Self {
        GuardResolver {
            lookup,
            policy,
            hosts: Arc::new(hosts),
            log: Arc::new(Mutex::new(ResolutionLog::default())),
        }
    }

    fn log(&self) -> std::sync::MutexGuard<'_, ResolutionLog> {
        self.log.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Resolves and validates. Every address returned has passed the policy.
    pub async fn resolve_validated(&self, host: &str) -> Result<Vec<IpAddr>, ResolveRefusal> {
        let host = host.to_ascii_lowercase();
        let result = self.resolve_inner(&host).await;
        let mut log = self.log();
        log.queries += 1;
        match &result {
            Ok(addresses) => {
                log.last_refusal.remove(&host);
                let ever = log.ever.entry(host.clone()).or_default();
                for address in addresses {
                    if !ever.contains(address) {
                        ever.push(*address);
                    }
                }
                log.validated.insert(host, addresses.clone());
            }
            Err(refusal) => {
                log.validated.remove(&host);
                log.last_refusal.insert(host, refusal.clone());
            }
        }
        result
    }

    async fn resolve_inner(&self, host: &str) -> Result<Vec<IpAddr>, ResolveRefusal> {
        if !self.hosts.iter().any(|allowed| allowed == host) {
            return Err(ResolveRefusal::UnexpectedHost(host.to_string()));
        }
        let mut addresses = self
            .lookup
            .lookup(host)
            .await
            .map_err(|e| ResolveRefusal::Failed(format!("host name `{host}` could not be resolved ({e})")))?;
        addresses.dedup();
        if addresses.is_empty() {
            return Err(ResolveRefusal::NoAddresses(host.to_string()));
        }
        for address in &addresses {
            if let Err(denial) = self.policy.check(*address) {
                return Err(ResolveRefusal::Denied(format!(
                    "`{host}` resolves to {}, which is {}; nothing was sent{}",
                    denial.address,
                    denial.reason,
                    if addresses.len() > 1 {
                        " (a name is refused when any of its addresses is)"
                    } else {
                        ""
                    }
                )));
            }
        }
        Ok(addresses)
    }

    /// Whether `address` was validated for `host` at any point in this run.
    pub fn was_validated(&self, host: &str, address: IpAddr) -> bool {
        self.log().ever.get(host).is_some_and(|known| known.contains(&address))
    }

    /// Whether `address` was validated for any host of this run.
    pub fn was_validated_for_any(&self, address: IpAddr) -> bool {
        self.log().ever.values().any(|known| known.contains(&address))
    }

    /// The most recent refusal for `host`, if its last resolution was refused.
    pub fn last_refusal(&self, host: &str) -> Option<ResolveRefusal> {
        self.log().last_refusal.get(host).cloned()
    }

    /// The addresses the most recent resolution of `host` validated.
    pub fn validated(&self, host: &str) -> Vec<IpAddr> {
        self.log().validated.get(host).cloned().unwrap_or_default()
    }

    /// How many times the client asked this resolver for addresses.
    pub fn queries(&self) -> usize {
        self.log().queries
    }

    pub fn policy(&self) -> &NetPolicy {
        &self.policy
    }
}

impl reqwest::dns::Resolve for GuardResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let resolver = self.clone();
        let host = name.as_str().to_string();
        Box::pin(async move {
            let addresses = resolver.resolve_validated(&host).await?;
            // Port 0: the client substitutes the URL's port.
            let sockets: Vec<SocketAddr> = addresses.into_iter().map(|ip| SocketAddr::new(ip, 0)).collect();
            Ok(Box::new(sockets.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// A fixed table of answers, for tests: `host=addr,addr|addr;other=addr`. Within one host,
/// `|` separates successive answers (the last one repeats), so `a=1.1.1.1|10.0.0.1` rebinds
/// after the first query.
#[cfg(feature = "test-hooks")]
#[derive(Debug, Default)]
pub struct ScriptedLookup {
    answers: HashMap<String, Vec<Vec<IpAddr>>>,
    asked: Mutex<HashMap<String, usize>>,
}

#[cfg(feature = "test-hooks")]
impl ScriptedLookup {
    pub fn parse(text: &str) -> Result<Self, String> {
        let mut answers = HashMap::new();
        for entry in text.split(';').map(str::trim).filter(|e| !e.is_empty()) {
            let (host, sequence) = entry.split_once('=').ok_or_else(|| format!("`{entry}` is not host=addresses"))?;
            let mut rounds = Vec::new();
            for round in sequence.split('|') {
                let mut addresses = Vec::new();
                for address in round.split(',').map(str::trim).filter(|a| !a.is_empty()) {
                    addresses.push(address.parse::<IpAddr>().map_err(|_| format!("`{address}` is not an address"))?);
                }
                rounds.push(addresses);
            }
            answers.insert(host.trim().to_ascii_lowercase(), rounds);
        }
        Ok(ScriptedLookup {
            answers,
            asked: Mutex::new(HashMap::new()),
        })
    }

    /// How many times `host` was looked up.
    pub fn asked(&self, host: &str) -> usize {
        self.asked.lock().unwrap().get(host).copied().unwrap_or(0)
    }
}

#[cfg(feature = "test-hooks")]
impl Lookup for ScriptedLookup {
    fn lookup(&self, host: &str) -> LookupFuture {
        let index = {
            let mut asked = self.asked.lock().unwrap();
            let count = asked.entry(host.to_string()).or_insert(0);
            *count += 1;
            *count - 1
        };
        let answer = self.answers.get(host).map(|rounds| rounds[index.min(rounds.len() - 1)].clone());
        Box::pin(async move { answer.ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "no such host (scripted)")) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn resolver(script: &str, hosts: &[&str]) -> GuardResolver {
        GuardResolver::new(
            Arc::new(ScriptedLookup::parse(script).unwrap()),
            Arc::new(NetPolicy::new()),
            hosts.iter().map(|h| h.to_string()).collect(),
        )
    }

    #[tokio::test]
    async fn returns_public_answers_unchanged() {
        let r = resolver("api.acme-shop.com=93.184.216.34,2606:2800:220:1::1", &["api.acme-shop.com"]);
        let got = r.resolve_validated("api.acme-shop.com").await.unwrap();
        assert_eq!(
            got,
            vec!["93.184.216.34".parse::<IpAddr>().unwrap(), "2606:2800:220:1::1".parse().unwrap()]
        );
        assert!(r.was_validated("api.acme-shop.com", "93.184.216.34".parse().unwrap()));
    }

    #[tokio::test]
    async fn a_public_name_pointing_at_each_forbidden_range_is_refused() {
        for address in [
            "127.0.0.1",
            "10.0.0.5",
            "172.16.3.4",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "255.255.255.255",
            "192.0.2.1",
            "::1",
            "::",
            "fd00:ec2::254",
            "fe80::1",
            "::ffff:10.0.0.1",
            "::ffff:169.254.169.254",
            "64:ff9b::a00:1",
            "2002:a00:1::1",
            "2001:0:a00:1::1",
            "ff02::1",
        ] {
            let r = resolver(&format!("api.acme-shop.com={address}"), &["api.acme-shop.com"]);
            let refusal = r.resolve_validated("api.acme-shop.com").await.unwrap_err();
            assert!(matches!(refusal, ResolveRefusal::Denied(_)), "{address}: {refusal:?}");
            assert!(r.validated("api.acme-shop.com").is_empty());
        }
    }

    #[tokio::test]
    async fn a_mixed_answer_is_refused_whole() {
        // Public A with a private AAAA, and the reverse, in both orders.
        for script in [
            "h.acme-shop.com=93.184.216.34,fd00::1",
            "h.acme-shop.com=fd00::1,93.184.216.34",
            "h.acme-shop.com=2606:4700::1111,10.0.0.1",
            "h.acme-shop.com=10.0.0.1,2606:4700::1111",
            "h.acme-shop.com=93.184.216.34,93.184.216.35,127.0.0.1",
        ] {
            let r = resolver(script, &["h.acme-shop.com"]);
            let refusal = r.resolve_validated("h.acme-shop.com").await.unwrap_err();
            match refusal {
                ResolveRefusal::Denied(message) => assert!(message.contains("any of its addresses"), "{message}"),
                other => panic!("{script}: {other:?}"),
            }
        }
    }

    #[tokio::test]
    async fn a_host_outside_the_run_is_never_looked_up() {
        let lookup = Arc::new(ScriptedLookup::parse("other.acme-shop.com=93.184.216.34").unwrap());
        let r = GuardResolver::new(lookup.clone(), Arc::new(NetPolicy::new()), vec!["api.acme-shop.com".to_string()]);
        let refusal = r.resolve_validated("other.acme-shop.com").await.unwrap_err();
        assert_eq!(refusal, ResolveRefusal::UnexpectedHost("other.acme-shop.com".to_string()));
        assert_eq!(lookup.asked("other.acme-shop.com"), 0);
    }

    #[tokio::test]
    async fn an_empty_answer_and_a_failed_lookup_are_refused() {
        let r = resolver("api.acme-shop.com=", &["api.acme-shop.com", "gone.acme-shop.com"]);
        assert!(matches!(
            r.resolve_validated("api.acme-shop.com").await,
            Err(ResolveRefusal::NoAddresses(_))
        ));
        assert!(matches!(
            r.resolve_validated("gone.acme-shop.com").await,
            Err(ResolveRefusal::Failed(_))
        ));
    }

    #[tokio::test]
    async fn a_later_private_answer_replaces_the_validated_set() {
        let r = resolver("api.acme-shop.com=93.184.216.34|10.0.0.1", &["api.acme-shop.com"]);
        assert!(r.resolve_validated("api.acme-shop.com").await.is_ok());
        assert!(r.resolve_validated("api.acme-shop.com").await.is_err());
        assert!(r.validated("api.acme-shop.com").is_empty());
        assert!(!r.was_validated("api.acme-shop.com", "10.0.0.1".parse().unwrap()));
        assert_eq!(r.queries(), 2);
    }
}
