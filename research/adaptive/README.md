# Adaptive application exploration

This experiment asks whether semantic plan generation with execution feedback produces more
verified workflows than the existing deterministic generator or a fixed model plan. A separate
structural planner receives the same feedback to test whether any gain requires a model.

## Execution boundary

The model sees the projection of a locally defined operation catalog and, in the adaptive
arm, the status code and names of output fields observed on the clean baseline. Each hypothesis
names operations and binds their inputs to fields issued by earlier steps. Model output carries
no URLs, bodies, credentials, comparison options, assertions, or status expectations. The
model adapter uses an ephemeral, tool-free Codex invocation and records token usage.

The Rust compiler fixes the request methods, paths, expected statuses and extraction pointers
from the catalog. It uses the unchanged Parity runner and a deterministic, in-process transport
that can reach only the registered fixture operations. Mutation authorization is required on
the command line. Each fixture copy caps its request count. The runner keeps extracted values
in its own environment. Setup responses can supply evidence but only a final read is compared.

A compiled recipe is saved only after two clean copies exercise the planned steps. Fixture
receipts independently establish the subject of every step and bind each input to the exact
earlier issuance in that environment. A 2xx for a different subject fails proof. The saved
recipe contains the scope, proposed dependencies, clean-copy evidence counts, catalog hash
and recipe hash. A replay checks the scope and regenerates the proof on fresh copies before
using the recipe. An adaptive model never sees the faulted candidate, and no model output can
become a comparison or normalization rule.

## Benchmark protocol

The initial manifest has three synthetic business application families and two seeds per family.
Each case has four eligible operations, one meaningful mutation-and-readback workflow and one
planted regression. Family and seed are fixed before planning. Every fixture pair starts fresh.
The two model arms use the same catalog projections, model, two-turn limit and step cap. The
static arm freezes both hypotheses before either executes. The adaptive arm observes its first
attempt's projected clean-baseline response before proposing once more. Both proposals are
executed and the deterministic verifier selects the longest fully proven read-ended plan. The
model arms alternate order by seed. The original OpenAPI generator uses the same operation
descriptions and Parity revision. The structural planning control matches catalog field
descriptions and can choose an observed field on its second attempt.

Coverage counts successful operations that reached the same independently identified business
subject on both clean copies. Discovery coverage can include a prefix that did not produce a
full workflow, so the reports also show replay coverage separately. A full workflow requires
all four operations and a verified receipt for the business readback. Detection requires a
changed readback on a reached planted regression without a changed clean control. Incorrect
bindings count successful responses for the wrong subject. Rejected reference attempts have
their own counter. The report also retains clean false positives, unreached and concealed
fault counts, actual token use, Rust execution time, elapsed time and manual setup per arm.
Ordinary fixture-catalog authoring is shared and outside the zero per-arm configuration edits.

The two seeds share a workflow topology within each fixture family. These trials measure
execution-grounded planning and the stated behavior of this prototype on the manifest.
Validation on structurally distinct and unfamiliar real applications remains open. Persisted
knowledge is scoped to the verified fixture and seed. Repeating a compiled replay and
repeating model inference are separate experiments.

## Run

Build the standalone research crate with the workspace's installed Rust toolchain.

```sh
CARGO_TARGET_DIR=/private/tmp/parity-adaptive-target \
  cargo build --locked --manifest-path research/adaptive/Cargo.toml
node research/adaptive/bench/run.mjs \
  --binary /private/tmp/parity-adaptive-target/debug/parity-adaptive \
  --out /private/tmp/parity-adaptive-results.json \
  --authorize-fixture-writes
```

The live model arms require an existing signed-in ChatGPT Codex CLI. Replay the captured
hypotheses without making inference calls by adding
`--recorded /private/tmp/parity-adaptive-results.json` and selecting a new output path.
Each arm checkpoints its completed evidence as it runs. Timing and token usage in recorded
replay remain labeled as historical observations.

See [the paper notes](PAPERS.md) for the results that motivated this experiment.
