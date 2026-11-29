# Native recording transfer evaluation

These are development benchmarks. The three four-stage workflows test transfer from a single successful recording of an unfamiliar service. A separate ten-stage Typesense case tests a chain of three declared relationships, side-local numeric-string IDs, a competing valid relationship target and an integer business quantity. The fourth workflow reuses Typesense. Count the two populations separately. The protocol and inputs for each population were fixed before its first engine run. [Three-service protocol](PROTOCOL.md) · [Relationship protocol](GRAPH-PROTOCOL.md)

## Reproduce

On macOS with Apple silicon, install Rust, Node.js and npm. From the repository root, run the following command. Its optional argument selects the parent directory for the results. It builds both historical revisions from local Git objects, builds the current worktree and runs the real CLI on disposable local services.

```sh
bash tests/recipe-transfer/run.sh "$TMPDIR"
```

The runner prints a unique evidence directory. The summary for each population is in `measurements.json`. Expand the accompanying gzip files for each arm’s actual command exits, final native state, request method/path/status traces, report pointers, timings and executable SHA-256. The input HARs and native schema export have their own digests. A separate graph run omits the native schema export. The checked-in `evidence/graph/first-contact` preserves the initial recording-only result before relationship support.

To reuse built binaries, set `PARITY_TRANSFER_INCUMBENT`, `PARITY_TRANSFER_PRIOR` and/or `PARITY_TRANSFER_REPLACEMENT` to their absolute paths. Use `PARITY_TRANSFER_TOOLS` to override the dependency cache directory. Installation uses a checked-in npm lock and verifies both archive and binary hashes for the native Typesense release. These applications start directly on loopback. Each baseline and candidate has independent storage. The harness obtains candidate credentials through environment configuration and verifies that recipe learning sends no candidate requests.

The engine receives the original demonstration's HTTP status, request and response JSON, normalized request origins and no recorded credentials. The recording driver supplied the actual workflow. The engine receives no human-written binding rules, field exclusions, recipe steps or goals. The graph’s schema arm additionally supplies a native collection-schema export, including three reference declarations. The incumbent’s supported HAR input and the original PocketBase recipe command also run on the frozen recordings. The incumbent does not accept a Typesense schema export as a comparison source.

## What the evidence measures

The harness restores known state before every pair. For each clean run, it checks the native initial state and final state, attempts to write to incorrect subjects, successful ordered HTTP stages, exits and verdict stability. Each planted fault alters an already successful persisted business operation using a second native write. A qualified finding must point to the frozen final GET and field and agree with the independent state inspection. The rows distinguish an unsupported learning input, a fault that never fired and an incorrect green result. Repeated identical runs measure repeatability for these workflows.

The PouchDB oracle reads the native store through an independent process channel. Typesense inspection searches its indexes and resolves persisted reference targets. The mountebank oracle calls its distinct application listener and checks its actual HTTP reply. The recording intermediary forwards native JSON bodies and statuses. Its separate state mutations do not replace response bodies. Initial and final data-plane probes on mountebank increment its request counter equally on both sides. Judge and fixture code never enter the engine build. [PouchDB server](https://github.com/pouchdb/pouchdb-server) · [Typesense](https://github.com/typesense/typesense) · [mountebank](https://github.com/bbyars/mountebank)

Learning and replay times cover CLI processes against already running local services. The measurements exclude installation, service startup, dataset restoration and the human effort of demonstrating the workflow. The harness does not measure unattended goal discovery, general onboarding time, real-release regression rates or hosted inference cost. The recordings contain synthetic data. The pinned macOS Typesense executable makes this runner platform-specific.

`verifiedCleanWithRecordedAllocation` adds a stricter condition to the business workflow check. Every created subject must receive its identifier from the native service, as in the original recording. The per-side `allocation` rows compare creation inputs with acknowledged identifiers. A client-selected, independently checked vacant key may support a valid business transition while leaving the service's allocation behavior unexercised. The strict fault metric has the same condition.

The optional [synthetic objective nomination study](planning/PROTOCOL.md) has its own frozen inputs, oracle and measurements. It does not run during native replay. Inspect `planning/nomination.json` for the actual model answer and usage, and run `node tests/recipe-transfer/planning/score.mjs` to recalculate all four arms without making another model request. The original receipt's event classifier included a CLI diagnostic of type `error`; the event preceded the model turn. There was one completed response and no tool use. The saved CLI preflight receipt records a configuration error before that trial. The study used the existing authenticated CLI and incurred no separately metered service charge observed by the harness.

The [functional follow-up](planning/REPLAY-PROTOCOL.md) exercises the real CLI on six synthetic business operations with the previously saved first-answer nominations. Run `node tests/recipe-transfer/planning/replay.mjs /absolute/path/to/parity /tmp/replay.json` for both offline learning arms and fresh controls. It validates the checked-in recordings against the service and writes native state, command exits, exact final-field detections and learning proof. Inspect its `summary` for the fixed denominators. The model originally saw invented public wording and before/after JSON. This experiment did not measure a model receiving only projected field names and types.

For a customer-owned recording, `parity recipe inspect --recording journey.har --objective-fields` emits local changed-field names and scalar types. A local file of the form `{"observations":[{"step":4,"fields":["/amountDue"]}]}` can be passed to `parity recipe inspect` or `parity recipe learn` with `--hypotheses FILE`. Step numbers refer to the original recording. Learning and verification require repeatable pre-action and post-action observations on the same subject for each nominated field. CI consumes the frozen recipe.

The [unverified-transition study](planning/GAPS-PROTOCOL.md) checks whether recording an additional observed change justifies interrupting CI. Run the three commands below against a built current CLI and the preserved 00fd508 binary. Each creates fresh local copies and emits a separate JSON receipt.

```sh
node tests/recipe-transfer/planning/gaps.mjs /absolute/path/to/parity-00fd508 /absolute/path/to/parity /tmp/gap-controls.json
node tests/recipe-transfer/planning/replay.mjs /absolute/path/to/parity /tmp/ordinary-replay.json
node tests/recipe-transfer/planning/replay.mjs /absolute/path/to/parity /tmp/strict-replay.json strict
```

For newly learned recipes, ordinary `recipe compare` shows which unverified observed fields had a repeatably different endpoint after the same starting value. Its exit covers the verified contract. Add `--strict-observations` to return inconclusive when such a difference remains outside the contract. The checked evidence includes benign clocks with matching starting values and different stable endpoints. Neutral repeats establish the observed values during this run. Domain context determines which ones constitute business regressions.
