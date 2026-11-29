# Native checkout comparison

Development protocol fixed before implementing the engine. Use the PocketBase
0.39.9 equipment and checkout collections from the existing native study at
`3683bd2`. Use the pinned executable and fresh SQLite directories for every side.
The application instance and collection metadata are real. This application has
already been exposed and is ineligible for independent acceptance.

One objective is eligible. Select equipment by its business key (STUDIO-7)
and active flag, request a checkout, transition to checked_out, and observe
the correct record, relation and original title. The new command gets a
collection export and the objective. It must derive the requests and their
bindings, prove the initial and final state with independent reads on baseline,
and freeze a recipe before contacting a candidate. Customer-owned resets
must be explicit. No model calls are required for this structural hypothesis.

Measure the incumbent CLI with both generated OpenAPI and a hand-authored
workflow supplied as an upper-bound control. The native service exposes the
same business operations to each arm. Use 20 clean fresh pairs and one pair
each with three independently installed SQLite triggers on the candidate:
revert the new status, change the related equipment to the archived row,
or overwrite the title. No response overlays. Eligibility is fixed even if
the engine never reaches an update. Record trigger firings, SQLite final
state and CLI outcomes separately. Only count a qualified detection with a
clean control, an exercised fault, a correct baseline checkout and a report
identifying the affected observation. A changed raw generated ID alone earns
no credit. Report inconclusive, unexercised and false changed separately.
Report all clean executions, timings and denominators, including failures.
A replay against an unreset environment and a missing prerequisite must
abstain. Keep those controls outside the fault and clean populations.

## Reproduce the comparison

Run this on macOS with Apple silicon, Rust, Node.js 24 or newer, Git and access to this private repository. The native study pins a macOS executable and verifies its SHA-256 before every process family starts. The script downloads the pinned PocketBase release or uses `PARITY_POCKETBASE_BIN`. It builds both Parity binaries from source in temporary directories. All application instances bind only to loopback.

```sh
tests/recipe-slice/run.sh
```

The command prints an output directory. Pass a directory such as `"$HOME/.cache"` to keep results there. Inspect `evidence/measurements.json` for the operation, workflow, binding, detection, absence-of-evidence and timing measurements. Every pair uses new SQLite data. The archived native runs contain the per-side audit trail, final records and field signals. The recipe arm also preserves both sides' readback evidence. [Checked-in measurements](evidence/measurements.json) · [Example frozen recipe](evidence/checkout.recipe.json) · [Wrong-equipment report](evidence/relationship.report.json)

The incumbent inputs come from the prior native study. Its generated arm receives the projected OpenAPI description. Its authored arm receives four HTTP steps and two extractions. The recipe arm receives actual collection metadata and three goal properties during learning. Replay receives the saved recipe and environment configuration. The judge reads SQLite independently of all three engines. A paired successful operation needs a 200 on the same business operation on both sides. The two absence checks and auxiliary readbacks add no operations to the four-operation denominator.

The initial-result figure sums the learning trial where applicable and the first fresh comparison. Each trial includes native service startup, fixture and config creation, and CLI execution. The intervals exclude fixture teardown, building binaries, fetching dependencies, authoring inputs and customer setup time. All arms run locally with zero inference calls. CPU time, customer labour and provider costs are unmeasured. A zero exit from generated requests earns no workflow credit without independent state evidence.

## Separate controls

The native recipe checks also cover shared storage reached through two hostnames and a baseline that persists a wrong transition. The separate archive-intake schema exercises different collection, field and state names, reversed enum order, two required text fields, and a decoy with the same shelf value. One control writes the selected box ID into an ordinary text field. Another changes an observed date by one second. These checks are outside the checkout denominators and have no independent acceptance status.

The permanent differential harness runs a 12-case compatibility sample of the existing `compare` entry point, with seed 20261129 and five clean repeats. The script saves both a reference-only run and a two-binary run. Those generated cases measure compatibility of the incumbent path. They cannot measure the new recipe planner on unfamiliar APIs. The normal CLI end-to-end suite also checks bad evidence, unavailable services, blocked writes, per-side authentication and edited recipes.
