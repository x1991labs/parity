//! Per-run limits and the accounting that enforces them.
//!
//! Limits arrive in the signed job and are capped again by the executor's own maximums
//! ([`Limits::capped`]), so a control-plane bug cannot ask for more than the operator allows.
//! [`Budget`] is shared by every request of a run. The first limit that is exceeded is recorded
//! and cancels the run; the result names it.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Limits {
    /// Wall-clock time from the start of execution, in milliseconds.
    pub max_duration_ms: u64,
    /// Requests sent, both environments together, replays and teardown included.
    pub max_requests: u64,
    /// Largest single response body, in bytes.
    pub max_response_bytes: u64,
    /// Response bodies read during the whole run, in bytes.
    pub max_total_response_bytes: u64,
    pub max_scenarios: u64,
    /// Requests in flight at once.
    pub concurrency: u32,
    /// Requests started per second, per destination host.
    pub requests_per_second: u32,
    /// Longest wait for one complete response, in milliseconds.
    pub request_timeout_ms: u64,
}

impl Limits {
    /// The executor's defaults for its own maximums: the proposed paid-plan values of
    /// MANAGED_EXECUTION.md §8.
    pub const fn default_caps() -> Limits {
        Limits {
            max_duration_ms: 15 * 60 * 1000,
            max_requests: 10_000,
            max_response_bytes: 1024 * 1024,
            max_total_response_bytes: 512 * 1024 * 1024,
            max_scenarios: 1_000,
            concurrency: 8,
            requests_per_second: 20,
            request_timeout_ms: 30_000,
        }
    }

    /// The smaller of each value. Fails on a zero, which would be a run that can do nothing.
    pub fn capped(&self, caps: &Limits) -> Result<Limits, String> {
        let limits = Limits {
            max_duration_ms: self.max_duration_ms.min(caps.max_duration_ms),
            max_requests: self.max_requests.min(caps.max_requests),
            max_response_bytes: self.max_response_bytes.min(caps.max_response_bytes),
            max_total_response_bytes: self.max_total_response_bytes.min(caps.max_total_response_bytes),
            max_scenarios: self.max_scenarios.min(caps.max_scenarios),
            concurrency: self.concurrency.min(caps.concurrency),
            requests_per_second: self.requests_per_second.min(caps.requests_per_second),
            request_timeout_ms: self.request_timeout_ms.min(caps.request_timeout_ms),
        };
        let zero = [
            ("max_duration_ms", limits.max_duration_ms),
            ("max_requests", limits.max_requests),
            ("max_response_bytes", limits.max_response_bytes),
            ("max_total_response_bytes", limits.max_total_response_bytes),
            ("max_scenarios", limits.max_scenarios),
            ("concurrency", limits.concurrency as u64),
            ("requests_per_second", limits.requests_per_second as u64),
            ("request_timeout_ms", limits.request_timeout_ms),
        ]
        .into_iter()
        .find(|(_, value)| *value == 0);
        match zero {
            Some((name, _)) => Err(format!("limit `{name}` is zero")),
            None => Ok(limits),
        }
    }
}

/// The limit that stopped a run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LimitKind {
    Duration,
    Requests,
    TotalResponseBytes,
    Scenarios,
    /// Not a quantity: the authorisation to reach a destination ended while the run was going.
    VerificationExpired,
}

impl LimitKind {
    pub fn describe(&self, limits: &Limits) -> String {
        match self {
            LimitKind::Duration => format!("the run reached its time limit of {} ms", limits.max_duration_ms),
            LimitKind::Requests => format!("the run reached its limit of {} requests", limits.max_requests),
            LimitKind::TotalResponseBytes => format!(
                "the run reached its limit of {} bytes of responses",
                limits.max_total_response_bytes
            ),
            LimitKind::Scenarios => format!("the plan has more than the limit of {} scenarios", limits.max_scenarios),
            LimitKind::VerificationExpired => "the verification of a destination expired during the run, so no further request was sent; \
                                               verify the host again and start a new run"
                .to_string(),
        }
    }
}

/// What a run consumed.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Consumption {
    pub requests: u64,
    pub response_bytes: u64,
    /// Requests the guard refused before anything was sent.
    pub refused_requests: u64,
}

/// Shared accounting for one run.
pub struct Budget {
    limits: Limits,
    requests: AtomicU64,
    bytes: AtomicU64,
    refused: AtomicU64,
    tripped: Mutex<Option<LimitKind>>,
    fault: Mutex<Option<String>>,
    cancel: CancellationToken,
    in_flight: Semaphore,
    next_slot: Mutex<HashMap<String, Instant>>,
}

impl Budget {
    /// `cancel` is the run's token: exceeding a limit cancels the run through it.
    pub fn new(limits: Limits, cancel: CancellationToken) -> Budget {
        Budget {
            limits,
            requests: AtomicU64::new(0),
            bytes: AtomicU64::new(0),
            refused: AtomicU64::new(0),
            tripped: Mutex::new(None),
            fault: Mutex::new(None),
            cancel,
            in_flight: Semaphore::new(limits.concurrency.max(1) as usize),
            next_slot: Mutex::new(HashMap::new()),
        }
    }

    pub fn limits(&self) -> &Limits {
        &self.limits
    }

    /// Records the first limit exceeded and stops the run.
    pub fn trip(&self, kind: LimitKind) {
        let mut tripped = self.tripped.lock().unwrap_or_else(|p| p.into_inner());
        if tripped.is_none() {
            *tripped = Some(kind);
        }
        drop(tripped);
        self.cancel.cancel();
    }

    pub fn tripped(&self) -> Option<LimitKind> {
        *self.tripped.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Records a failure that is the executor's own (never the customer's) and stops the run.
    pub fn fault(&self, message: impl Into<String>) {
        let mut fault = self.fault.lock().unwrap_or_else(|p| p.into_inner());
        if fault.is_none() {
            *fault = Some(message.into());
        }
        drop(fault);
        self.cancel.cancel();
    }

    pub fn faulted(&self) -> Option<String> {
        self.fault.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    pub fn cancelled(&self) -> bool {
        self.cancel.is_cancelled()
    }

    /// Reserves one request. Fails, and stops the run, once the request limit is spent.
    pub fn take_request(&self) -> Result<(), LimitKind> {
        let taken = self.requests.fetch_add(1, Ordering::SeqCst);
        if taken >= self.limits.max_requests {
            self.requests.fetch_sub(1, Ordering::SeqCst);
            self.trip(LimitKind::Requests);
            return Err(LimitKind::Requests);
        }
        Ok(())
    }

    /// Accounts for a response body. Fails, and stops the run, past the total-bytes limit.
    pub fn add_response_bytes(&self, bytes: usize) -> Result<(), LimitKind> {
        let total = self.bytes.fetch_add(bytes as u64, Ordering::SeqCst) + bytes as u64;
        if total > self.limits.max_total_response_bytes {
            self.trip(LimitKind::TotalResponseBytes);
            return Err(LimitKind::TotalResponseBytes);
        }
        Ok(())
    }

    pub fn note_refused(&self) {
        self.refused.fetch_add(1, Ordering::SeqCst);
    }

    pub fn consumption(&self) -> Consumption {
        Consumption {
            requests: self.requests.load(Ordering::SeqCst),
            response_bytes: self.bytes.load(Ordering::SeqCst),
            refused_requests: self.refused.load(Ordering::SeqCst),
        }
    }

    /// Waits for a free in-flight slot. The permit is held for the duration of the request.
    pub async fn in_flight(&self) -> tokio::sync::SemaphorePermit<'_> {
        self.in_flight.acquire().await.expect("the semaphore is never closed")
    }

    /// Waits until this host's next send slot, spacing requests `1 / requests_per_second` apart.
    pub async fn pace(&self, host: &str) {
        let spacing = Duration::from_secs_f64(1.0 / self.limits.requests_per_second.max(1) as f64);
        let slot = {
            let mut slots = self.next_slot.lock().unwrap_or_else(|p| p.into_inner());
            let now = Instant::now();
            let slot = slots.get(host).copied().filter(|at| *at > now).unwrap_or(now);
            slots.insert(host.to_string(), slot + spacing);
            slot
        };
        tokio::time::sleep_until(slot.into()).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn limits() -> Limits {
        Limits {
            max_duration_ms: 1_000,
            max_requests: 3,
            max_response_bytes: 100,
            max_total_response_bytes: 250,
            max_scenarios: 5,
            concurrency: 2,
            requests_per_second: 20,
            request_timeout_ms: 1_000,
        }
    }

    #[test]
    fn job_limits_cannot_exceed_the_executors_caps() {
        let asked = Limits {
            max_duration_ms: u64::MAX,
            max_requests: u64::MAX,
            max_response_bytes: u64::MAX,
            max_total_response_bytes: u64::MAX,
            max_scenarios: u64::MAX,
            concurrency: u32::MAX,
            requests_per_second: u32::MAX,
            request_timeout_ms: u64::MAX,
        };
        assert_eq!(asked.capped(&Limits::default_caps()).unwrap(), Limits::default_caps());
        assert_eq!(limits().capped(&Limits::default_caps()).unwrap(), limits());
    }

    #[test]
    fn a_zero_limit_is_rejected() {
        let mut zero = limits();
        zero.max_requests = 0;
        assert_eq!(zero.capped(&Limits::default_caps()).unwrap_err(), "limit `max_requests` is zero");
    }

    #[test]
    fn the_request_limit_stops_the_run_and_is_named() {
        let cancel = CancellationToken::new();
        let budget = Budget::new(limits(), cancel.clone());
        assert!(budget.take_request().is_ok());
        assert!(budget.take_request().is_ok());
        assert!(budget.take_request().is_ok());
        assert!(!cancel.is_cancelled());
        assert_eq!(budget.take_request(), Err(LimitKind::Requests));
        assert!(cancel.is_cancelled());
        assert_eq!(budget.tripped(), Some(LimitKind::Requests));
        assert_eq!(budget.consumption().requests, 3);
    }

    #[test]
    fn the_total_bytes_limit_stops_the_run_and_the_first_limit_is_kept() {
        let cancel = CancellationToken::new();
        let budget = Budget::new(limits(), cancel.clone());
        assert!(budget.add_response_bytes(100).is_ok());
        assert!(budget.add_response_bytes(150).is_ok());
        assert_eq!(budget.add_response_bytes(1), Err(LimitKind::TotalResponseBytes));
        assert!(cancel.is_cancelled());
        budget.trip(LimitKind::Duration);
        assert_eq!(budget.tripped(), Some(LimitKind::TotalResponseBytes));
    }

    #[tokio::test]
    async fn requests_to_one_host_are_spaced() {
        let mut slow = limits();
        slow.requests_per_second = 20;
        let budget = Budget::new(slow, CancellationToken::new());
        let started = Instant::now();
        for _ in 0..5 {
            budget.pace("api.acme-shop.com").await;
        }
        // Five sends at 20 a second: the fifth starts 200 ms after the first.
        assert!(started.elapsed() >= Duration::from_millis(195), "{:?}", started.elapsed());
        let other = Instant::now();
        budget.pace("staging.acme-shop.com").await;
        assert!(other.elapsed() < Duration::from_millis(40), "a different host has its own slots");
    }
}
