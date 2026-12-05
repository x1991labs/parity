//! Parity's comparison engine.
//!
//! Deterministic, language-agnostic behavioural comparison of two HTTP/JSON
//! API environments. No account, network service or model is involved in
//! deciding an outcome: results are a pure function of the configuration, the
//! scenarios and the responses observed.
pub mod answer;
pub mod config;
pub mod diff;
pub mod identity;
pub mod jsonpath;
pub mod propose;
pub mod redact;
pub mod render;
pub mod report;
pub mod rng;
pub mod rules;
pub mod runner;
pub mod scenario;
pub mod seal;
pub mod sources;
pub mod template;
pub mod transport;
pub mod upload;
