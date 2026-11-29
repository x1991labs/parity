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
| `explore/RESULTS.md` | What EX-1 measured, what an independent verification found wrong with the benchmark, what was changed for it and the figures before and after, with the raw JSON beside it in `explore/results/` |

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

cargo test --release --offline  # the suite against its truth, stand-ins, forged transcripts, the guard
PARITY_PREVIOUS_BIN=/path/to/the/previous/engine/parity ./measure.sh results
python3 removal_check.py        # each protection taken out once; every removal must fail a test
```

`removal_check.py` edits the sources in place, one protection at a time, and puts each file
back. Nothing else may build, measure or edit in `explore/` while it runs.

`measure.sh` restates round 1 from its saved reports, serves the synthetic suite on the
loopback address for the previous engine's release binary, runs the probe on the same suite in
process, starts each fixture as `scripts/measure-discovery.mjs` does and runs both engines
against it with `GET` only, and writes the ledgers and the raw output to `explore/results/`.
Every server lives inside a process the script starts and ends with it.

`node live.mjs` is the live part, and it has not been run: it starts a pair of identical local
containers of Mailpit, Grocy and CTFd from the images round 1 pinned by digest
(`scripts/eval/targets-acceptance-1.mjs`), seeds both alike, and calls `live.sh`, which runs
the previous engine and the probe against the pair and reads both with the ledger.
`node live.mjs --dry-run` prints what it would start and starts nothing. Both accept those
three names and addresses on 127.0.0.1 only. `RESULTS.md` gives the exact commands.
