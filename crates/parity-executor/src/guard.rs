//! The egress guard: the only way a run sends a request.
//!
//! [`GuardedTransport`] implements the engine's `Transport`. For every request it
//!
//! 1. refuses anything the job does not authorise ([`crate::destination`]): scheme, credentials
//!    in the URL, address literals, denied names, another host, another port, the other
//!    environment's origin, an expired verification, a `Host` header naming something else, a
//!    writing method when the job does not allow writes;
//! 2. charges the run's budget ([`crate::limits`]): request count, concurrency, pacing;
//! 3. sends through a client whose resolver is [`crate::resolve::GuardResolver`], so the only
//!    addresses it can connect to are addresses that were validated in that same lookup;
//! 4. checks, when response headers arrive, that the peer address of the connection is one the
//!    resolver validated. A mismatch can only be a defect in this executor, so it is recorded as
//!    an executor fault and the run stops;
//!    An authorisation that has expired stops the run, not only the request;
//! 5. never follows a redirect. A redirect is a response the engine compares. If anything asks
//!    for the redirect's target, that is a new request and starts again at step 1.
//!
//! The client reads no proxy settings from the environment.

use crate::destination::{Authorisation, Refusal, RefusalCode, Target};
use crate::limits::{Budget, LimitKind};
use crate::netpolicy::NetPolicy;
use crate::resolve::{GuardResolver, Lookup, ResolveRefusal};
use parity_engine::report::TransportErrorKind;
use parity_engine::transport::{HttpOptions, HttpTransport, PreparedRequest, RawResponse, Side, Transport, TransportError};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Everything a guard needs besides the job's authorisation.
pub struct GuardOptions {
    pub http: HttpOptions,
    /// Whether methods other than GET and HEAD may be sent.
    pub allow_mutations: bool,
    /// Sent as `User-Agent`, so a target's operator can recognise the traffic.
    pub user_agent: String,
    /// Sent as `x-parity-run`, so a target's operator can report a specific run.
    pub run_label: String,
    /// TEST BUILDS ONLY: an extra trusted root, DER-encoded, for a local TLS server.
    #[cfg(feature = "test-hooks")]
    pub test_root_certificate: Option<Vec<u8>>,
}

/// One refused request, kept so the result can say what was refused and why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefusedRequest {
    pub side: &'static str,
    pub code: RefusalCode,
    pub message: String,
}

pub struct GuardedTransport {
    authorisation: Authorisation,
    resolver: GuardResolver,
    budget: Arc<Budget>,
    inner: HttpTransport,
    allow_mutations: bool,
    run_label: String,
    refusals: Mutex<Vec<RefusedRequest>>,
    /// The peer address of the most recent connection the check below approved.
    last_peer: Arc<Mutex<Option<std::net::SocketAddr>>>,
    clock: Box<dyn Fn() -> u64 + Send + Sync>,
}

const KEPT_REFUSALS: usize = 50;

impl GuardedTransport {
    pub fn new(
        authorisation: Authorisation,
        lookup: Arc<dyn Lookup>,
        policy: Arc<NetPolicy>,
        budget: Arc<Budget>,
        options: GuardOptions,
    ) -> Result<GuardedTransport, String> {
        let resolver = GuardResolver::new(lookup, policy, authorisation.host_names());
        let builder = reqwest::Client::builder()
            // A redirect is a response to compare, never an instruction to this client.
            .redirect(reqwest::redirect::Policy::none())
            // No HTTP_PROXY / HTTPS_PROXY / ALL_PROXY: a proxy would do its own resolution.
            .no_proxy()
            .referer(false)
            .dns_resolver(Arc::new(resolver.clone()))
            .connect_timeout(options.http.timeout.min(Duration::from_secs(10)))
            .user_agent(options.user_agent.clone());
        #[cfg(feature = "test-hooks")]
        let builder = match &options.test_root_certificate {
            // Only this root, verified by the bundled verifier rather than the platform's, so the
            // test does not depend on the machine's trust settings.
            Some(der) => builder
                .tls_certs_only([reqwest::Certificate::from_der(der).map_err(|e| format!("the test root certificate is not valid: {e}"))?]),
            None => builder,
        };
        let client = builder.build().map_err(|e| format!("cannot initialise the HTTP client: {e}"))?;

        let check_resolver = resolver.clone();
        let check_budget = budget.clone();
        let last_peer = Arc::new(Mutex::new(None));
        let approved = last_peer.clone();
        let inner = HttpTransport::with_client(client, options.http).with_connection_check(Box::new(move |peer| {
            let verdict = match peer {
                None => Err("the connection's peer address is unknown".to_string()),
                Some(peer) => {
                    if let Err(denial) = check_resolver.policy().check(peer.ip()) {
                        Err(format!("connected to {}, which is {}", denial.address, denial.reason))
                    } else if !check_resolver.was_validated_for_any(peer.ip()) {
                        Err(format!("connected to {}, which the resolver did not validate", peer.ip()))
                    } else {
                        *approved.lock().unwrap_or_else(|p| p.into_inner()) = Some(peer);
                        Ok(())
                    }
                }
            };
            verdict.map_err(|message| {
                let message = format!("egress guard: {message}; the response was discarded");
                check_budget.fault(message.clone());
                TransportError::new(TransportErrorKind::Blocked, message)
            })
        }));
        Ok(GuardedTransport {
            authorisation,
            resolver,
            budget,
            inner,
            allow_mutations: options.allow_mutations,
            run_label: options.run_label,
            refusals: Mutex::new(Vec::new()),
            last_peer,
            clock: Box::new(crate::unix_now),
        })
    }

    /// Replaces the clock that verification expiry is checked against.
    pub fn with_clock(mut self, clock: impl Fn() -> u64 + Send + Sync + 'static) -> Self {
        self.clock = Box::new(clock);
        self
    }

    pub fn resolver(&self) -> &GuardResolver {
        &self.resolver
    }

    pub fn budget(&self) -> &Arc<Budget> {
        &self.budget
    }

    /// The peer address of the most recent response's connection, as the connection check saw
    /// and approved it: an address the resolver validated. `None` until a response arrived.
    pub fn last_peer(&self) -> Option<std::net::SocketAddr> {
        *self.last_peer.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// The first refusals of the run (at most fifty), in order.
    pub fn refusals(&self) -> Vec<RefusedRequest> {
        self.refusals.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    /// Every check that needs no network.
    pub fn admit(&self, side: Side, request: &PreparedRequest) -> Result<Target, Refusal> {
        let target = self.authorisation.check(side, &request.url, (self.clock)())?;
        let method = request.method.to_ascii_uppercase();
        if !self.allow_mutations && method != "GET" && method != "HEAD" {
            return Err(Refusal::new(
                RefusalCode::Method,
                format!("{method} was not sent: this run is authorised for GET and HEAD only"),
            ));
        }
        for (name, value) in &request.headers {
            if name.eq_ignore_ascii_case("host") {
                let value = value.trim().to_ascii_lowercase();
                let origin = &target.origin;
                if value != origin.host && value != format!("{}:{}", origin.host, origin.port) {
                    return Err(Refusal::new(
                        RefusalCode::HostHeader,
                        format!("a Host header naming `{value}` was not sent to {origin}"),
                    ));
                }
            }
        }
        Ok(target)
    }

    fn refuse(&self, side: Side, refusal: Refusal) -> TransportError {
        self.budget.note_refused();
        if refusal.code == RefusalCode::VerificationExpired {
            // Not one refused request among others: the authorisation is over, so the run is.
            self.budget.trip(LimitKind::VerificationExpired);
        }
        let mut kept = self.refusals.lock().unwrap_or_else(|p| p.into_inner());
        if kept.len() < KEPT_REFUSALS {
            kept.push(RefusedRequest {
                side: side.as_str(),
                code: refusal.code,
                message: refusal.message.clone(),
            });
        }
        TransportError::new(
            TransportErrorKind::Blocked,
            format!("not sent by managed execution: {}", refusal.message),
        )
    }

    fn limit(&self, kind: LimitKind) -> TransportError {
        TransportError::new(TransportErrorKind::Cancelled, kind.describe(self.budget.limits()))
    }
}

impl Transport for GuardedTransport {
    async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        let target = self.admit(side, request).map_err(|refusal| self.refuse(side, refusal))?;
        self.budget.take_request().map_err(|kind| self.limit(kind))?;
        let _slot = self.budget.in_flight().await;
        self.budget.pace(&target.origin.host).await;

        let mut outgoing = request.clone();
        // Send the URL as the check read it, not as it was written.
        outgoing.url = target.url.clone();
        if !outgoing.headers.iter().any(|(name, _)| name.eq_ignore_ascii_case("x-parity-run")) {
            outgoing.headers.push(("x-parity-run".to_string(), self.run_label.clone()));
        }
        match self.inner.send(side, &outgoing).await {
            Ok(response) => {
                self.budget
                    .add_response_bytes(response.body.len())
                    .map_err(|kind| self.limit(kind))?;
                Ok(response)
            }
            Err(error) => {
                // A refusal inside the resolver reaches us as the client's DNS error. Report
                // the refusal itself: "resolves to a private address" is not "DNS is down".
                if error.kind == TransportErrorKind::Dns {
                    if let Some(refusal) = self.resolver.last_refusal(&target.origin.host) {
                        let code = match refusal {
                            ResolveRefusal::Denied(_) | ResolveRefusal::UnexpectedHost(_) => RefusalCode::DeniedAddress,
                            ResolveRefusal::NoAddresses(_) | ResolveRefusal::Failed(_) => RefusalCode::Resolution,
                        };
                        if code == RefusalCode::DeniedAddress {
                            return Err(self.refuse(side, Refusal::new(code, refusal.to_string())));
                        }
                        return Err(TransportError::new(TransportErrorKind::Dns, refusal.to_string()));
                    }
                }
                Err(error)
            }
        }
    }
}
