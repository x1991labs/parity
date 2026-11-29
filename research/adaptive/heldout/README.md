# Held-out native application evaluation

The five arms execute against pinned native releases of Memos, PocketBase and etcd.
Each case uses a separate pair of disposable databases. The benchmark creates its
own fixture data and listeners. The Rust `parity compare` binary executes all
requests and computes the comparisons. A separate application witness validates
the intended subject and state transition.

The locked design is in [PREREGISTRATION.md](PREREGISTRATION.md). The pilot tag is
`research/adaptive-pilot-2026-11-29`. The evaluation code lock is `9f8c722`.
The recorded run is in [RESULTS.md](RESULTS.md).

## Artifacts

Use Apple Silicon macOS with Node.js 22 or later, the captured engine binary, and
the signed-in Codex CLI for the live model arms. The adapters verify binary hashes
before using them. The application archives are available from their pinned releases.

| Executable | Release | Extracted binary SHA-256 |
| --- | --- | --- |
| Parity | `b0c329e` | `75b993342d766c24554cb18d084d244b48c61e0d503d66d74c60cf9e0e3e3fe2` |
| Memos | [26.11.3](https://github.com/usememos/memos/releases/tag/26.11.3) | `246cbf522c7fd6d4c33d34c33e91f911a94ef051b9e6c6f3ec1490a507d71fc1` |
| PocketBase | [v0.39.9](https://github.com/pocketbase/pocketbase/releases/tag/v0.39.9) | `45299ddf90af5a52dbca4ea62c5020c9de6606f16dded91e6849d2d4b4c01de7` |
| etcd | [v3.6.16](https://github.com/etcd-io/etcd/releases/tag/v3.6.16) | `69b1d6fe1a81d2735ae7b0de31add9f7f4a5dd626f54f39f67f86d9da2302714` |

A fresh Parity build may produce a different binary digest. A run with a different
engine binary is a new measurement. The model ID is pinned in the frozen adapter.
Live model proposals may vary across runs. The recorded recipes can be replayed
independently of model availability.

```sh
export PARITY_HELDOUT_MEMOS_BIN=/absolute/path/to/memos
export PARITY_POCKETBASE_BIN=/absolute/path/to/pocketbase
export PARITY_HELDOUT_ETCD=/absolute/path/to/etcd
parity_engine=/absolute/path/to/captured/parity-b0c329e
evaluation_file=/absolute/path/to/new-evaluation.json

node --test research/adaptive/bench/{model,hybrid}.test.mjs \
  research/adaptive/heldout/native.test.mjs
node research/adaptive/heldout/run.mjs \
  --binary "$parity_engine" --out "$evaluation_file" \
  --authorize-fixture-writes
node research/adaptive/heldout/analyze.mjs "$evaluation_file"
node research/adaptive/heldout/verify.mjs \
  --binary "$parity_engine" --evidence "$evaluation_file" \
  --authorize-fixture-writes
```

Use `--qualify-only` to verify the three native references without model calls.
Use `--only memos,pocketbase,etcd` to select applications. The engine error state,
exact comparison paths and independently proved state are recorded in the JSON.
Raw API bodies, cookies, authorization headers and local app databases stay in
the disposable execution scope. Model input consists of the projected catalog,
operation plans and status and alias observations.

`verify.mjs` uses fresh app pairs to replay each recorded recipe and prints the
compiled workflow plus its clean and fault results. It runs three deliberate
wrong bindings as separate controls. Memos and etcd use an outbound
loopback-only process policy. PocketBase binds to loopback and uses the
benchmark proxy and fixture database. Its process has no separate outbound
sandbox in this run.

## Interpretation

Each cell carries one task and three or four operation opportunities. HTTP
coverage counts the declared status on both sides. Workflow proof also requires
side-local resource provenance and the intended business postcondition on both
fresh copies. A comparison qualifies when both independent clean replays exit
zero. A qualified detection requires the exact readback field to differ in the
Rust report. The response overlays are controlled comparison checks.

Adapting the app slices required authoring route allowlists, wire envelopes, seed
records and independent witnesses. The arms used no per-cell manual binding
overrides. This experiment did not time app onboarding or measure alternative
configuration effort.
