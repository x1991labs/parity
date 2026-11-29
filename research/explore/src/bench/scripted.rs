//! `scripted`: a small API written where it is used, for one decoy or one test.
//!
//! The description and the answers are given by the caller. Both installations run the same
//! closure, which is told the side and how many requests came before.

use super::{Answer, Api, Request, Truth};
use serde_json::Value;
use std::sync::atomic::{AtomicUsize, Ordering};

type Respond = dyn Fn(&Request, usize) -> Answer + Send + Sync;

pub struct Scripted {
    name: String,
    description: Value,
    respond: Box<Respond>,
    calls: AtomicUsize,
    truth: Vec<Truth>,
}

impl Scripted {
    pub fn new(name: &str, description: Value, respond: impl Fn(&Request, usize) -> Answer + Send + Sync + 'static) -> Scripted {
        Scripted {
            name: name.to_string(),
            description,
            respond: Box::new(respond),
            calls: AtomicUsize::new(0),
            truth: Vec::new(),
        }
    }

    pub fn with_truth(mut self, truth: Vec<Truth>) -> Scripted {
        self.truth = truth;
        self
    }
}

impl Api for Scripted {
    fn name(&self) -> String {
        self.name.clone()
    }

    fn description(&self) -> Value {
        self.description.clone()
    }

    fn answer(&self, request: &Request) -> Answer {
        let turn = self.calls.fetch_add(1, Ordering::Relaxed);
        (self.respond)(request, turn)
    }

    fn truth(&self) -> Vec<Truth> {
        self.truth.clone()
    }
}
