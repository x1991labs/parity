//! Sending requests.
//!
//! The runner talks to a [`Transport`], not to HTTP directly. Today the only
//! production implementation is [`HttpTransport`]; the Watch workflow adds a
//! second one that replays a recorded snapshot as the baseline, with no
//! changes to the runner or the comparison code.

use crate::report::TransportErrorKind;
use std::future::Future;
use std::time::{Duration, Instant};

#[derive(Debug, Clone)]
pub struct PreparedRequest {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
}

#[derive(Debug, Clone)]
pub struct RawResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub duration: Duration,
}

#[derive(Debug, Clone)]
pub struct TransportError {
    pub kind: TransportErrorKind,
    pub message: String,
}

impl TransportError {
    pub fn new(kind: TransportErrorKind, message: impl Into<String>) -> Self {
        TransportError {
            kind,
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Baseline,
    Candidate,
}

impl Side {
    pub fn as_str(&self) -> &'static str {
        match self {
            Side::Baseline => "baseline",
            Side::Candidate => "candidate",
        }
    }
}

pub trait Transport: Send + Sync + 'static {
    fn send(&self, side: Side, request: &PreparedRequest) -> impl Future<Output = Result<RawResponse, TransportError>> + Send;
}

#[derive(Debug, Clone)]
pub struct HttpOptions {
    pub timeout: Duration,
    pub baseline_timeout: Option<Duration>,
    pub candidate_timeout: Option<Duration>,
    pub max_response_bytes: usize,
    /// Retries for failures that happen before the request reaches the server.
    pub connect_retries: u32,
}

/// Called with the peer address of the connection a response arrived on, before the
/// response is read. Returning an error discards the response.
pub type ConnectionCheck = dyn Fn(Option<std::net::SocketAddr>) -> Result<(), TransportError> + Send + Sync;

pub struct HttpTransport {
    client: reqwest::Client,
    options: HttpOptions,
    connection_check: Option<Box<ConnectionCheck>>,
}

impl HttpTransport {
    pub fn new(options: HttpOptions) -> Result<Self, String> {
        let client = reqwest::Client::builder()
            // Redirects are behaviour: a 302 that becomes a 200 is a difference worth seeing.
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(options.timeout.min(Duration::from_secs(10)))
            .user_agent(concat!("parity/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| format!("cannot initialise the HTTP client: {e}"))?;
        Ok(Self::with_client(client, options))
    }

    /// The same request handling over a client the caller configured (its own resolver, for
    /// instance). The caller is responsible for disabling redirects on it.
    pub fn with_client(client: reqwest::Client, options: HttpOptions) -> Self {
        HttpTransport {
            client,
            options,
            connection_check: None,
        }
    }

    /// Verifies the peer address of every response's connection before the response is used.
    pub fn with_connection_check(mut self, check: Box<ConnectionCheck>) -> Self {
        self.connection_check = Some(check);
        self
    }

    async fn attempt(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        let method = reqwest::Method::from_bytes(request.method.as_bytes())
            .map_err(|_| TransportError::new(TransportErrorKind::Protocol, format!("invalid HTTP method `{}`", request.method)))?;
        let timeout = match side {
            Side::Baseline => self.options.baseline_timeout,
            Side::Candidate => self.options.candidate_timeout,
        }
        .unwrap_or(self.options.timeout);
        let mut builder = self.client.request(method, &request.url);
        for (name, value) in &request.headers {
            builder = builder.header(name.as_str(), value.as_str());
        }
        if let Some(body) = &request.body {
            builder = builder.body(body.clone());
        }
        let started = Instant::now();
        let exchange = async {
            let mut response = builder.send().await.map_err(classify)?;
            if let Some(check) = &self.connection_check {
                check(response.remote_addr())?;
            }
            let status = response.status().as_u16();
            let headers: Vec<(String, String)> = response
                .headers()
                .iter()
                .map(|(k, v)| (k.as_str().to_ascii_lowercase(), String::from_utf8_lossy(v.as_bytes()).into_owned()))
                .collect();
            if let Some(length) = response.content_length() {
                if length as usize > self.options.max_response_bytes {
                    return Err(too_large(self.options.max_response_bytes));
                }
            }
            let mut body = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(classify)? {
                if body.len() + chunk.len() > self.options.max_response_bytes {
                    return Err(too_large(self.options.max_response_bytes));
                }
                body.extend_from_slice(&chunk);
            }
            Ok((status, headers, body))
        };
        match tokio::time::timeout(timeout, exchange).await {
            Ok(Ok((status, headers, body))) => Ok(RawResponse {
                status,
                headers,
                body,
                duration: started.elapsed(),
            }),
            Ok(Err(e)) => Err(e),
            Err(_) => Err(TransportError::new(
                TransportErrorKind::Timeout,
                format!("no complete response within {} ms", timeout.as_millis()),
            )),
        }
    }
}

fn too_large(limit: usize) -> TransportError {
    TransportError::new(
        TransportErrorKind::TooLarge,
        format!("response is larger than execution.max_response_bytes ({limit} bytes)"),
    )
}

fn classify(error: reqwest::Error) -> TransportError {
    // Build a description from the source chain; reqwest's top-level message is too terse to act on.
    let mut chain = Vec::new();
    let mut source: Option<&dyn std::error::Error> = Some(&error);
    while let Some(err) = source {
        chain.push(err.to_string());
        source = err.source();
    }
    let detail = chain.last().cloned().unwrap_or_default();
    let all = chain.join(": ").to_ascii_lowercase();
    let (kind, message) = if error.is_timeout() {
        (TransportErrorKind::Timeout, "timed out".to_string())
    // "dns error" is the connector's own wording. A bare "dns" also matches a TLS failure,
    // whose message names the certificate's `DnsName`.
    } else if all.contains("dns error")
        || all.contains("failed to lookup")
        || all.contains("name or service not known")
        || all.contains("nodename nor servname")
    {
        (TransportErrorKind::Dns, format!("host name could not be resolved ({detail})"))
    } else if all.contains("certificate") || all.contains("tls") || all.contains("handshake") {
        (TransportErrorKind::Tls, format!("TLS handshake failed ({detail})"))
    } else if error.is_connect() {
        let friendly = if all.contains("refused") {
            "connection refused".to_string()
        } else {
            format!("could not connect ({detail})")
        };
        (TransportErrorKind::Connect, friendly)
    } else {
        (TransportErrorKind::Protocol, format!("request failed ({detail})"))
    };
    TransportError { kind, message }
}

impl Transport for HttpTransport {
    async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        let mut attempt = 0;
        loop {
            match self.attempt(side, request).await {
                // Only failures that provably never reached the server are retried,
                // so a retry can never duplicate a mutation.
                Err(e)
                    if matches!(e.kind, TransportErrorKind::Connect | TransportErrorKind::Dns)
                        && attempt < self.options.connect_retries =>
                {
                    attempt += 1;
                    tokio::time::sleep(Duration::from_millis(150 * attempt as u64)).await;
                }
                other => return other,
            }
        }
    }
}

impl<T: Transport> Transport for std::sync::Arc<T> {
    async fn send(&self, side: Side, request: &PreparedRequest) -> Result<RawResponse, TransportError> {
        (**self).send(side, request).await
    }
}
