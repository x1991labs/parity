//! Parity's managed-execution executor.
//!
//! Runs the native comparison engine for jobs signed by the control plane. Everything a job
//! can make this process do on the network goes through [`guard::GuardedTransport`]; every
//! job is verified by [`job`] before anything else looks at it; every run is a separate
//! process started by [`supervisor`]. A verification [`probe`] is one request through the same
//! guard, in a process of its own.
//!
//! The design, its trade-offs and the list of what is and is not verified live in
//! `infra/executor/ARCHITECTURE.md`.
pub mod child;
pub mod control;
pub mod destination;
pub mod guard;
pub mod job;
pub mod keys;
pub mod limits;
pub mod netpolicy;
pub mod probe;
pub mod resolve;
pub mod settings;
pub mod supervisor;

/// Seconds since the Unix epoch.
pub fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Whether this build contains the loopback test hooks. A production build must print `false`.
pub const TEST_HOOKS: bool = cfg!(feature = "test-hooks");
