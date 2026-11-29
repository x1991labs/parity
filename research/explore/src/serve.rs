//! A synthetic API on the loopback address, for the previous engine's binary.
//!
//! The probe talks to the synthetic suite in process. The previous engine is a separate
//! program, so each installation is also served over HTTP on `127.0.0.1`, on a port the
//! system picks. The server answers one request per connection and understands nothing but a
//! request line and headers, which is all a `GET` needs.

use crate::bench::{segments_below, Answer, Api, Request, Seen, BASE};
use parity_engine::transport::Side;
use serde_json::json;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

pub struct Served {
    pub baseline: String,
    pub candidate: String,
    pub log: Arc<Mutex<Vec<Seen>>>,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl Served {
    pub fn stop(self) {
        for task in self.tasks {
            task.abort();
        }
    }
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        204 => "No Content",
        302 => "Found",
        404 => "Not Found",
        405 => "Method Not Allowed",
        _ => "Status",
    }
}

async fn handle<A: Api>(api: Arc<A>, side: Side, log: Arc<Mutex<Vec<Seen>>>, mut stream: tokio::net::TcpStream) {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 4096];
    while !buffer.windows(4).any(|w| w == b"\r\n\r\n") && buffer.len() < 64 * 1024 {
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => buffer.extend_from_slice(&chunk[..n]),
        }
    }
    let text = String::from_utf8_lossy(&buffer);
    let mut lines = text.split("\r\n");
    let mut first = lines.next().unwrap_or_default().split(' ');
    let (method, target) = (first.next().unwrap_or_default().to_string(), first.next().unwrap_or("/").to_string());
    let headers: Vec<(String, String)> = lines
        .take_while(|line| !line.is_empty())
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_string()))
        .collect();
    let (path, query) = target.split_once('?').unwrap_or((target.as_str(), ""));
    let segments = segments_below(path, BASE);
    log.lock().unwrap().push(Seen {
        side: side.as_str().to_string(),
        method: method.clone(),
        url: target.clone(),
        inside: segments.is_some(),
    });
    let answer = match segments {
        Some(segments) => api.answer(&Request {
            side,
            method: &method,
            segments,
            query: url::form_urlencoded::parse(query.as_bytes()).map(|(k, v)| (k.into_owned(), v.into_owned())).collect(),
            headers: &headers,
        }),
        None => Answer::json(404, json!({ "error": "no such route" })),
    };
    let mut head = format!("HTTP/1.1 {} {}\r\nconnection: close\r\ncontent-length: {}\r\n", answer.status, reason(answer.status), answer.body.len());
    if let Some(content_type) = &answer.content_type {
        head.push_str(&format!("content-type: {content_type}\r\n"));
    }
    for (name, value) in &answer.headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes()).await;
    if method != "HEAD" {
        let _ = stream.write_all(&answer.body).await;
    }
    let _ = stream.shutdown().await;
}

/// Serves both installations of `api` on the loopback address until [`Served::stop`].
pub async fn serve<A: Api>(api: Arc<A>) -> std::io::Result<Served> {
    let log = Arc::new(Mutex::new(Vec::new()));
    let mut addresses = Vec::new();
    let mut tasks = Vec::new();
    for side in [Side::Baseline, Side::Candidate] {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        addresses.push(format!("http://{}", listener.local_addr()?));
        let (api, log) = (api.clone(), log.clone());
        tasks.push(tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else { break };
                tokio::spawn(handle(api.clone(), side, log.clone(), stream));
            }
        }));
    }
    let candidate = addresses.pop().unwrap_or_default();
    let baseline = addresses.pop().unwrap_or_default();
    Ok(Served {
        baseline,
        candidate,
        log,
        tasks,
    })
}
