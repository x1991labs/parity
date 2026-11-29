//! Research experiment EX-1: evidence-backed exploration of read operations.
//!
//! Built outside the comparison engine and depending on it by path. The engine is read, never
//! changed. See `research/exploration-architecture.md` for the specification this follows.

pub mod bench;
pub mod candidates;
pub mod corroborate;
pub mod harness;
pub mod ledger;
pub mod model;
pub mod pool;
pub mod probe;
pub mod reach;
pub mod serve;
