# Research

Proprietary. Not for publication. The owner's mandate of 29 November 2026 makes research assets
part of the company's intellectual property, and nothing in this directory is shipped.

This directory holds engine research that is measured outside the comparison engine before any
of it is allowed in. Nothing here is built by the workspace at the repository root, and nothing
under `crates/` depends on it.

## What is here

| Path | What it is |
|---|---|
| `exploration-architecture.md` | The specification: the synthesis of a design panel on evidence-backed exploration. Architecture, the staged plan EX-1 to EX-9 with a stop condition per stage, the first prototype, the benchmark design, and the list of ideas examined and rejected |
| `panel/design-*.md` | The three designs the synthesis was drawn from, unchanged |
| `panel/critique-*.md` | The adversarial critique of each design, unchanged. Their "fatal" and "serious" sections are the ways the prototype can go wrong |
| `explore/` | Experiment EX-1: a standalone Rust package with its own workspace table and lockfile. A per-operation ledger, a synthetic adversarial suite with ground truth, and a read-only probe that asks each environment for its own values |
| `explore/RESULTS.md` | What EX-1 measured, with the raw JSON beside it in `explore/results/` |

The design record is kept with the code it led to so that a later reader can check the code
against what was decided, and the decisions against what was rejected.

## Rules

- The probe sends `GET` and nothing else. It is never pointed at an application of a held-out
  selection. Targets are the in-process synthetic suite, fixtures of this repository on the
  loopback address, and previously exposed applications as regression checks.
- A probe answer is never a compared answer, and exploration emits no verdict.
- Every figure is a count over its denominator, produced by a command that is quoted next to it.
- A result is recorded in `RESEARCH_LEDGER.md` by whoever keeps the ledger. The experiment
  returns the entry as text and does not edit the ledger.

## How the experiment is run

Rust is not on `PATH` on the development machine, and the repository sits in a synchronised
folder, so the build directory is kept outside it.

```sh
export PATH="$HOME/.cargo/bin:$PATH"
export CARGO_TARGET_DIR="$HOME/.cache/parity-research-target"
cd research/explore

cargo test --release            # tracer, stand-in, hostile-value, determinism and unit tests
cargo run --release -- table    # the honest restatement of round 1 from the saved reports
./measure.sh                    # before and after on the synthetic suite and the fixtures
```

`measure.sh` starts the fixtures and the synthetic servers on the loopback address, runs the
previous engine's release binary against them with `GET` only, runs the probe, and writes the
ledgers to `explore/results/`. It stops only the processes it started. `RESULTS.md` gives the
exact command for the live applications, which need a pair of local containers each.
