# EX-1 resource provenance follow-up

29 November 2026, on EX-1 at `bd86b78`. The experiment measures the standalone research probe.

EX-1 independently verifies that an identifier came from a prior response and that an item
response shares the identifier and a unique scalar with the source record. Two different
resource revisions can reuse those public fields. If both revisions produce identical
exchanges for every request, the probe cannot tell whether a list and item refer to the same
revision. The experiment measures whether EX-1 still certifies the relationship.

`tests/provenance_worlds.rs` creates two worlds with the same OpenAPI document and HTTP
behaviour. The list and item refer to the same internal revision in one world and to independent
revisions in the other. Both revisions expose the same two public IDs and titles. Only the
server's ground truth sees the revisions. The test compares complete probe transcripts and
scores fabricated successes and wrong bindings using the existing EX-1 oracle. The negative
control exposes an archival difference by giving the list different titles.

Run from `research/explore` with the Cargo target directory outside the repository:

```sh
cargo test --release --offline --test provenance_worlds -- --nocapture
```

| Source of the identifier | Equal exchanges per world | Matching revision, verified of eligible | Archived revision, verified of eligible | Additional ineligible item read | Wrong binding |
|---|---:|---:|---:|---:|---|
| `GET /allocations` | 10 | 2/2 | 1/1 | 1 | Tier A |
| `GET /reports/allocations` | 10 | 2/2 | 1/1 | 1 | Tier B |

The title control produced zero tier A or B certifications in both shapes. The ineligible read
counts as fabricated under the existing oracle because no producer exposes the addressed
revision. The evidence EX-1 sees can be insufficient to certify resource identity. The
frequency in deployed APIs remains unmeasured.

The preceding EX-1 measurements were repeated from a clean `bd86b78` using `./measure.sh`
with the saved `781b38c` binary. Its SHA-256 matched the original record
(`890f4f8061634480081f2b5e1debefe64323392460a0c8a086d262bd185e58a1`). The original
three synthetic APIs gave 16 → 34 verified reads of 39. Adding Collide gave 29 → 53 of 62.
Shop, Inventory and Notes on loopback gave 34 → 38 of 54, with every gain on the two pairings
where the installations wrote different identifiers. The probe credited zero operations in
60 stand-in runs. All 110 existing release tests passed. The paired-world test ran in process
and compares the probe with the ground-truth controls. The extended release suite passed
111 of 111 tests.

Retain EX-1 to measure which operations can be reached and use its read-back evidence to rank
candidate bindings. A comparison needs stronger evidence for identity, such as an explicit
relationship backed by the API or by the user, or a scenario-owned create whose result is
independently read back. The same ambiguous pairs should be tested when those sources of
evidence are introduced. EX-1's exposed-application measurement remains open.
