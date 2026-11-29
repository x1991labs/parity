//! Shared fixtures for the integration tests: a small recording HTTP server.
#![allow(dead_code)]

use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[derive(Debug, Clone)]
pub struct Hit {
    pub method: String,
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub peer: SocketAddr,
}

impl Hit {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

#[derive(Debug, Clone)]
pub struct Reply {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    /// Wait this long before answering.
    pub delay: Duration,
    /// Written verbatim instead of the status line, headers and body above.
    pub raw: Option<Vec<u8>>,
    /// After writing, keep the connection open and send nothing more.
    pub hang: bool,
}

impl Reply {
    pub fn json(status: u16, body: &str) -> Reply {
        Reply {
            status,
            headers: vec![("content-type".to_string(), "application/json".to_string())],
            body: body.as_bytes().to_vec(),
            delay: Duration::ZERO,
            raw: None,
            hang: false,
        }
    }

    pub fn redirect(location: &str) -> Reply {
        Reply {
            status: 302,
            headers: vec![("location".to_string(), location.to_string())],
            body: Vec::new(),
            delay: Duration::ZERO,
            raw: None,
            hang: false,
        }
    }

    /// `status`, a body, and a `Content-Type` only when one is given.
    pub fn text(status: u16, content_type: Option<&str>, body: impl AsRef<[u8]>) -> Reply {
        Reply {
            status,
            headers: content_type
                .map(|value| vec![("content-type".to_string(), value.to_string())])
                .unwrap_or_default(),
            body: body.as_ref().to_vec(),
            delay: Duration::ZERO,
            raw: None,
            hang: false,
        }
    }

    /// These bytes exactly, then (with `hang`) silence on an open connection.
    pub fn raw(bytes: impl AsRef<[u8]>, hang: bool) -> Reply {
        Reply {
            raw: Some(bytes.as_ref().to_vec()),
            hang,
            ..Reply::text(200, None, "")
        }
    }

    pub fn after(mut self, delay: Duration) -> Reply {
        self.delay = delay;
        self
    }
}

pub type Handler = Arc<dyn Fn(&Hit) -> Reply + Send + Sync>;

/// A server that answers one request per connection and records everything it sees.
pub struct Server {
    pub addr: SocketAddr,
    connections: Arc<AtomicUsize>,
    hits: Arc<Mutex<Vec<Hit>>>,
    in_flight_peak: Arc<AtomicUsize>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Server {
    pub async fn start(bind: &str, handler: Handler) -> Server {
        let listener = TcpListener::bind(bind)
            .await
            .unwrap_or_else(|e| panic!("cannot bind {bind}: {e} (these tests need IPv4 and IPv6 loopback)"));
        Self::serve(listener, handler)
    }

    /// A server that answers `200 {"ok":true}` to everything.
    pub async fn ok(bind: &str) -> Server {
        Self::start(bind, Arc::new(|_| Reply::json(200, "{\"ok\":true}"))).await
    }

    pub fn ok_from(listener: TcpListener) -> Server {
        Self::serve(listener, Arc::new(|_| Reply::json(200, "{\"ok\":true}")))
    }

    pub fn serve(listener: TcpListener, handler: Handler) -> Server {
        let addr = listener.local_addr().unwrap();
        let connections = Arc::new(AtomicUsize::new(0));
        let hits = Arc::new(Mutex::new(Vec::new()));
        let in_flight = Arc::new(AtomicUsize::new(0));
        let in_flight_peak = Arc::new(AtomicUsize::new(0));
        let task = {
            let (connections, hits, peak) = (connections.clone(), hits.clone(), in_flight_peak.clone());
            tokio::spawn(async move {
                loop {
                    let Ok((mut stream, peer)) = listener.accept().await else { break };
                    connections.fetch_add(1, Ordering::SeqCst);
                    let (handler, hits, in_flight, peak) = (handler.clone(), hits.clone(), in_flight.clone(), peak.clone());
                    tokio::spawn(async move {
                        let Some(hit) = read_request(&mut stream, peer).await else { return };
                        let now = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                        peak.fetch_max(now, Ordering::SeqCst);
                        hits.lock().unwrap().push(hit.clone());
                        let reply = handler(&hit);
                        if !reply.delay.is_zero() {
                            tokio::time::sleep(reply.delay).await;
                        }
                        in_flight.fetch_sub(1, Ordering::SeqCst);
                        write_reply(&mut stream, &reply).await;
                    });
                }
            })
        };
        Server {
            addr,
            connections,
            hits,
            in_flight_peak,
            task,
        }
    }

    /// TCP connections accepted, whether or not a request followed.
    pub fn connections(&self) -> usize {
        self.connections.load(Ordering::SeqCst)
    }

    pub fn hits(&self) -> Vec<Hit> {
        self.hits.lock().unwrap().clone()
    }

    /// The most requests that were being handled at the same moment.
    pub fn peak(&self) -> usize {
        self.in_flight_peak.load(Ordering::SeqCst)
    }

    pub fn port(&self) -> u16 {
        self.addr.port()
    }
}

pub async fn write_reply<S: AsyncWriteExt + Unpin>(stream: &mut S, reply: &Reply) {
    match &reply.raw {
        Some(bytes) => {
            let _ = stream.write_all(bytes).await;
        }
        None => {
            let mut head = format!(
                "HTTP/1.1 {} X\r\ncontent-length: {}\r\nconnection: close\r\n",
                reply.status,
                reply.body.len()
            );
            for (name, value) in &reply.headers {
                head.push_str(&format!("{name}: {value}\r\n"));
            }
            head.push_str("\r\n");
            let _ = stream.write_all(head.as_bytes()).await;
            let _ = stream.write_all(&reply.body).await;
        }
    }
    let _ = stream.flush().await;
    if reply.hang {
        tokio::time::sleep(Duration::from_secs(600)).await;
    }
    let _ = stream.shutdown().await;
}

/// A TLS server on loopback with a self-signed certificate for the names it is given. Records
/// the server name of every handshake and every request, and answers one request per
/// connection like [`Server`].
pub struct TlsServer {
    pub addr: SocketAddr,
    /// The certificate, DER: what a test tells the client to trust, and nothing else.
    pub certificate: Vec<u8>,
    connections: Arc<AtomicUsize>,
    names: Arc<Mutex<Vec<Option<String>>>>,
    hits: Arc<Mutex<Vec<Hit>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for TlsServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl TlsServer {
    pub async fn start(names: &[&str], handler: Handler) -> TlsServer {
        Self::serve(TcpListener::bind("127.0.0.1:0").await.unwrap(), names, handler)
    }

    pub fn serve(listener: TcpListener, certified_names: &[&str], handler: Handler) -> TlsServer {
        use tokio_rustls::rustls;
        let certified = rcgen::generate_simple_self_signed(certified_names.iter().map(|n| n.to_string()).collect::<Vec<_>>()).unwrap();
        let certificate = certified.cert.der().clone();
        let key = rustls::pki_types::PrivateKeyDer::try_from(certified.signing_key.serialize_der()).unwrap();
        let config = rustls::ServerConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![certificate.clone()], key)
            .unwrap();
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
        let addr = listener.local_addr().unwrap();
        let connections = Arc::new(AtomicUsize::new(0));
        let names = Arc::new(Mutex::new(Vec::new()));
        let hits = Arc::new(Mutex::new(Vec::new()));
        let task = {
            let (connections, names, hits) = (connections.clone(), names.clone(), hits.clone());
            tokio::spawn(async move {
                loop {
                    let Ok((stream, peer)) = listener.accept().await else { break };
                    connections.fetch_add(1, Ordering::SeqCst);
                    let (acceptor, names, hits, handler) = (acceptor.clone(), names.clone(), hits.clone(), handler.clone());
                    tokio::spawn(async move {
                        let Ok(mut stream) = acceptor.accept(stream).await else {
                            names.lock().unwrap().push(None);
                            return;
                        };
                        names.lock().unwrap().push(stream.get_ref().1.server_name().map(str::to_string));
                        let Some(hit) = read_request(&mut stream, peer).await else { return };
                        hits.lock().unwrap().push(hit.clone());
                        let reply = handler(&hit);
                        if !reply.delay.is_zero() {
                            tokio::time::sleep(reply.delay).await;
                        }
                        write_reply(&mut stream, &reply).await;
                    });
                }
            })
        };
        TlsServer {
            addr,
            certificate: certificate.to_vec(),
            connections,
            names,
            hits,
            task,
        }
    }

    /// TCP connections accepted, whether or not a handshake or a request followed.
    pub fn connections(&self) -> usize {
        self.connections.load(Ordering::SeqCst)
    }

    /// The server name of each completed handshake; `None` for a handshake that failed.
    pub fn names(&self) -> Vec<Option<String>> {
        self.names.lock().unwrap().clone()
    }

    pub fn hits(&self) -> Vec<Hit> {
        self.hits.lock().unwrap().clone()
    }

    pub fn port(&self) -> u16 {
        self.addr.port()
    }
}

pub async fn read_request<S: AsyncReadExt + Unpin>(stream: &mut S, peer: SocketAddr) -> Option<Hit> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        if let Some(position) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
            break position;
        }
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
    };
    let head = String::from_utf8_lossy(&buffer[..header_end]).to_string();
    let mut lines = head.split("\r\n");
    let mut request_line = lines.next()?.split(' ');
    let method = request_line.next()?.to_string();
    let path = request_line.next()?.to_string();
    let headers: Vec<(String, String)> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_string()))
        .collect();
    let length: usize = headers
        .iter()
        .find(|(name, _)| name == "content-length")
        .and_then(|(_, value)| value.parse().ok())
        .unwrap_or(0);
    let mut body = buffer[header_end + 4..].to_vec();
    while body.len() < length {
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..read]);
    }
    Some(Hit {
        method,
        path,
        headers,
        body,
        peer,
    })
}

/// Two listeners on the same port, one on IPv4 loopback and one on IPv6 loopback.
pub async fn loopback_pair() -> (TcpListener, TcpListener) {
    for _ in 0..50 {
        let v4 = TcpListener::bind("127.0.0.1:0").await.expect("IPv4 loopback is required");
        let port = v4.local_addr().unwrap().port();
        if let Ok(v6) = TcpListener::bind(("::1", port)).await {
            return (v4, v6);
        }
    }
    panic!("could not bind the same port on 127.0.0.1 and ::1; these tests need IPv6 loopback");
}
