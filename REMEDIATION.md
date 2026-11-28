# Parity — remediation tracker

Baseline: [`PRODUCT_READINESS.md`](./PRODUCT_READINESS.md), 28 November 2026.

Rules for this file

- A row is **Done** only when its acceptance test exists, was written to fail first, and passes.
  The test is named in the row. "Implemented" is not a status.
- **Verified** means, in addition, that it was exercised through the real binary or a real
  deployment, as stated.
- Anything that publishes code, provisions paid infrastructure or takes live payments waits for
  the owner's authorisation and is marked **Needs owner**.

Status values: Open · In progress · Done · Verified · Needs owner · Deferred (with reason).

## Phase 1 — correctness and trust

| ID | Finding (audit section) | Acceptance criteria | Test | Status |
|---|---|---|---|---|
| T1 | Sensitive values leak through difference messages (§6, §8) | A removed, added or changed sensitive member never appears in any string of the serialised report, the terminal rendering, HTML, Markdown or JUnit. Holds for nested members and array elements | `audit::redaction_*`, e2e `sensitive values never reach any output` | Verified |
| T2 | Hosted ingestion trusts the client's redaction of difference values (§8) | The server redacts sensitive members inside difference values and replaces messages that could carry them | `ingest.test.ts` "difference values are redacted again" | Done |
| T3 | `report.max_body_bytes` does not bound difference values (§6) | No single difference value exceeds the limit; the report says it was shortened | `audit::difference_values_are_bounded` | Done |
| T4 | OpenAPI header parameters override configured credentials (§6) | A header named by `auth.header` (and `Authorization` with bearer/basic) is always the configured value | `audit::configured_credentials_win_over_generated_headers` | Done |
| T5 | External `$ref` silently becomes the string `"string"` (§6) | Relative file references inside the document's directory resolve, with depth, count and size limits and cycle detection. URL references, references outside the root and unreadable files are errors naming the reference | `openapi::external_refs_*` | Done |
| T6 | "Unchanged" counts matching errors as if they were coverage (§3, §5, §6) | Every unchanged scenario is one of: matched on success, matched on an expected error, matched on an unexpected error. Summary, terminal, Markdown, HTML and JUnit show the three counts. Matching unexpected errors are never worded as a pass | `audit::matching_errors_are_not_reported_as_success`, e2e | Verified |
| T7 | A run that proves almost nothing can exit 0 (§6) | A policy for unexpected matching errors exists (default: warn, visible in the verdict line); a run with no scenario matched on success says so and is not a clean pass | `report::a_run_with_no_successful_match_is_not_a_pass` | Verified |
| T8 | Nondeterminism detection hides real changes behind noisy containers (§6) | A candidate difference is attributed to noise only when the baseline varied at that same location. The reproduced case (list grows between replays, candidate changes a price) is reported as changed | `audit::noise_in_a_list_does_not_hide_a_changed_member` | Done |
| T9 | Mutating scenarios are never checked for nondeterminism, silently (§6) | The report states per scenario whether the check ran. Opt-in symmetric replay for mutating scenarios exists | `audit::unchecked_scenarios_say_so`, `audit::mutating_scenarios_can_be_replayed_on_both_sides` | Done |
| T10 | A failed replay silently ends the check (§6) | The scenario records that the check could not complete | `audit::a_failed_replay_is_reported` | Done |
| T11 | No way to put both environments in the same starting state (§3, §6) | `state.reset` and `state.seed` run per environment before any scenario, as HTTP requests or local commands; a failure stops the run with exit 2 and names the step | `audit::reset_and_seed_run_before_scenarios_on_both_sides` | Verified |
| T12 | Unequal starting state produces false regressions with no explanation (§3, §5) | `state.verify` probes are compared before scenarios; a mismatch is reported as "starting state differs" and the run does not report regressions (exit 4). Without any state configuration and with mutating scenarios, the report says equivalence was not established. One-sided conflicts carry a hint | `audit::unequal_starting_state_is_reported_not_blamed_on_the_candidate`, e2e on the Shop API | Verified |
| T13 | Configuration fingerprint ignores sources and scoped rules (§6) | Two configurations that differ in sources, filters or scoped comparison rules have different fingerprints | `audit::fingerprint_covers_everything_that_decides_the_comparison` | Done |
| T14 | Six documentation statements contradict the code (§6) | Each statement matches behaviour after the fixes above | Review against tests | Done |
| T15 | One-sided 401/403 reads as a behaviour change (§6) | Reported as inconclusive with a credentials hint, not as changed | `audit::one_sided_auth_rejection_is_not_a_behaviour_change` | Verified |
| T16 | Mutation guard treats private networks as local (§8) | Only loopback is local by default; private ranges and `.internal` need `allow_mutations` | `config::only_loopback_is_local` | Done |
| T17 | SIGTERM is not handled (§6) | SIGTERM behaves as Ctrl-C: teardown runs, report is written, exit 130 | e2e | Verified |

Phase 1 evidence (28 November 2026): `cargo test --workspace` 83 passed (19 in `tests/audit.rs`);
`node --test tests/e2e` 32 passed against the real binary; `npm test -w @x1991/parity-web` 221 passed.
"Verified" rows were also exercised through the release binary against the packaged Shop API example.

Carried over from phase 1 and closed in phase 2

| ID | Concern | What was done | Test | Status |
|---|---|---|---|---|
| T6b | The hosted workspace did not show, at run level, how the unchanged scenarios break down or whether the starting state was the same | A `coverage` column on runs (migration `20261128190000_parity_run_coverage`), filled on ingestion and only when the breakdown adds up to the run's own total; returned by the API; shown in the run facts and the headline | `ingest.test.ts` "a run records how its unchanged scenarios break down…" | Done (migration is in the repository; **not applied to any deployed database**) |
| T9b | Candidate-only nondeterminism | After the baseline check, the candidate is asked once more; a location where it disagrees with itself and the baseline did not is marked `candidate_varies`, stays a change, and is named in the scenario's note | `audit::candidate_only_nondeterminism_is_a_change_and_says_what_kind` | Done |
| T18 | A secret in a URL path or under an unlisted name was not recognised | Credentials are also recognised by shape (JWT, `Bearer`/`Basic`, PEM private keys, GitHub, GitLab, Stripe, Slack, AWS, Google, npm, Shopify, `sk-…`) in every string of the report, in the CLI and again on the server. Uploads are reduced by default (`differences`): bodies and headers stay on the machine unless `--upload-data full` | `redact::recognises_credentials_by_shape_wherever_they_are`, `redact::leaves_ordinary_values_alone`, e2e "T18…", e2e "uploads carry the differences and not the bodies", `ingest.test.ts` "credential-shaped values…" | Verified |
| T19 | `expected_error` included edge cases whose validity the description does not settle | A fourth category, `unsettled_error`, shown as "on an edge-case error (validity not settled)" | `audit::an_edge_case_rejected_by_both_is_not_called_an_expected_error`, e2e T6 | Verified |
| T12b | "Equivalent" starting state read as a stronger claim than the probes support | Worded "the same on the configured probes (state they do not read was not compared)"; `docs/configuration.md` says what it does and does not mean | Review | Done |

Limits that remain, stated rather than fixed

- A secret with no recognisable shape, under an ordinary name, that the run never knew as a secret, is not redacted. `outline` uploads exist for when no returned value may leave.
- A candidate that is unstable but happened to agree with the baseline on this run is not detected: unchanged scenarios are not replayed.
- State verification covers what the probes read and nothing else.

Defects found by CI and by the benchmark during phase 2 (not in the audit)

| ID | Defect | Fix | Test | Status |
|---|---|---|---|---|
| F1 | Two identical environments reported as different on CI: two variations of a creating request sent the same e-mail address and raced | Every variation of a creating request gets its own value for conventionally unique members, except the member the variation is about | `openapi::variations_of_a_creating_request_do_not_collide`; 30 of 30 identical runs clean | Verified |
| F2 | About one identical-version run in fifty reported a change: a request listing a collection ran while other scenarios wrote to it, and the two environments interleaved differently | Scheduling: read-only scenarios run before anything writes; writing scenarios run one at a time unless `execution.mutating_concurrency` is raised | `audit::scenarios_do_not_observe_each_others_writes`; 480 of 480 identical runs clean across the three sample APIs | Verified |
| F3 | The final scrub of the report was skipped when the run had no known secrets, so a key in a scenario's path survived in `source.operation` | The scrub runs whenever recognition is on | e2e "T18…" | Verified |

The benchmark now compares each identical pair repeatedly (`PARITY_MEASURE_REPEATS`, default 10) because one clean run was what hid F1 and F2.

## Owner decisions recorded after phase 1 (28 November 2026)

- **Distribution.** A separate public repository, `x1991labs/parity-action`, will hold the action
  wrapper, install scripts, documentation and versioned compiled binaries as release assets.
  Engine, CLI, application and backend source stay proprietary in the private repository.
  `parity.x1991labs.com/downloads/` provides stable links. Signed SHA-256 release manifests, pinned
  versions, integrity verification at install and in CI. Homebrew, Linux and Windows paths are
  prepared. No signing certificates are bought: macOS notarisation and Windows code signing are
  deferred for the beta, the resulting warnings are documented accurately, and checksum signing is
  never described as a substitute. **Nothing is published without approval.**
- **Onboarding.** Target: a meaningful first comparison in 60–120 seconds for a developer with two
  accessible, authorised environments. No organisation, project name, token, plan, configuration
  file or tour before the first comparison. Measured with fresh environments: time, required
  interactions, failure rate, manual configuration effort. Never at the cost of authorisation,
  security, correctness or coverage.
- **Commercial model.** Free: accurate manual comparisons, generation, local execution, the diff
  viewer, limited managed execution. Paid: continuous CI, scheduled comparisons, pull-request
  annotations, extended history, notifications, collaboration. 14-day CI trial without a card.
  A $9.99/month workspace subscription is evaluated before per-seat pricing; entitlements stay
  configurable. No invasive licence enforcement; an expired entitlement never turns a failed or
  unexecuted check into a success.
- **Managed execution.** Specification first: [`MANAGED_EXECUTION.md`](./MANAGED_EXECUTION.md),
  awaiting review.
- **Sensitive data.** A continuing requirement: hosted reports default to minimal, explicitly
  permitted data rather than relying on field-name redaction.

## Phase 2 — scenario discovery

| ID | Item | Acceptance criteria | Test | Status |
|---|---|---|---|---|
| D1 | One import architecture (OpenAPI, Swagger 2, Postman, cURL, HAR, manual) | Every importer produces the same scenario model; `parity import <file>` writes editable YAML | `import::*` unit tests; e2e "a HAR recording becomes workflows", "a cURL command becomes a request" | Verified |
| D2 | OpenAPI discovery | `parity init` finds a document on disk or at the usual addresses of a running baseline | e2e "init discovers a description from the running baseline" | Verified |
| D3 | Resource-aware generation | Create → extract identifier → act on it, inferred from path shape and schemas; measured rise in scenarios matched on success | `openapi::requests_act_on_resources_that_exist`, `openapi::chaining_does_not_guess`; benchmark | Verified |
| D4 | Measurement | A repeatable benchmark over independently shaped APIs reports operations reached, match breakdown, false positives and seeded regressions found | `scripts/measure-discovery.mjs` | Verified |
| D5 | AI-assisted proposal (investigation) | Written design; if built: proposals are files the user reviews, never executed unapproved, never part of a verdict | Design below; nothing built | Done (design); build not started, **needs owner** |
| D6 | Sensible, visible normalisation defaults | Clock skew and secrets-by-presence are on by default, named in the report, and can be switched off | `audit::normalisation_defaults_*` | Done |

Phase 2 evidence: see "Phase 2 measurements" at the end of this file.

### D5 — AI-assisted scenario proposal: design, not built

What the deterministic generator cannot do, measured: on the Shop API it reaches 10 of 14 operations
and misses `duplicate_payments`, because paying for an order is a three-step chain (customer → order
→ payment) whose third link is a body member (`order_id`) on a different collection, and because
whether a second identical payment should be refused is a business rule no schema states. Those
are the two things a language model is plausibly good for: multi-step chains that need domain
sense, and assertions about intent.

- **Where it sits.** `parity propose` (CLI) and, later, a button in the review step of managed
  execution. It is a separate command, never part of `compare`. No model is called unless the user
  runs it, and the engine has no dependency on one.
- **Input.** The API description or imported requests, and the *list of what generation did not
  reach* from a previous report (operations not matched on success). Never response bodies, never
  credentials, never anything from a run unless the user passes `--with-report`, in which case the
  report is reduced to `outline` first (no returned values).
- **Output.** Ordinary workflow YAML in `tests/parity/proposed/`, each file headed by a comment
  saying it was proposed by a model and has not been run. The files are inert: `sources` does not
  include that directory.
- **Gate.** Each proposed file is validated by the existing parser (`parity validate`): unknown
  variables, undefined steps and malformed requests are rejected mechanically. To use one, the
  user moves it into `tests/parity/` — a reviewed commit. Mutating requests still need the
  environment's mutation authorisation; a proposal cannot grant it.
- **Reproducibility.** Once accepted, a proposed workflow is a file like any other: same input,
  same requests, same comparison. The model's nondeterminism ends at the file.
- **Verdict.** Unchanged: the engine compares, the policy decides. A model never sees a result in
  order to judge it and has no way to mark anything as passing.
- **How it would be judged.** The existing benchmark: operations reached on success, seeded
  regressions found, and identical runs reporting a change (which must stay at zero), with and
  without accepted proposals. A proposal that does not validate, or that reports a change between
  identical versions, counts against it.
- **Cost and data.** Each proposal sends the API description to a model provider. That is a
  data-handling decision for the customer and a spending decision for us; it needs the owner's
  approval and an explicit opt-in before it exists in any hosted form.

## Phase 3 — distribution

Prepared and tested locally. **Nothing is published**: no public repository, no release, no
download, no formula, no Marketplace listing.

| ID | Item | Acceptance criteria | Evidence | Status |
|---|---|---|---|---|
| R1 | Binaries for macOS, Linux and Windows with signed checksums | Built by CI from a tag for five targets; `SHA256SUMS` signed (ECDSA P-256); the workflow verifies its own signature and installs the result on Linux, macOS and Windows runners before any release exists | `.github/workflows/release.yml`; rehearsal run 46186116071 on commit `6fa44ea`, all jobs green | Verified in rehearsal (throwaway key; no release created) |
| R2 | Install path | One command on a clean machine with no repository access; the installer verifies the signature, then the checksum, and installs nothing if either fails; no option to skip | `scripts/release/test-install.sh`: 24 of 24 on macOS (system LibreSSL, empty environment), Alpine, Debian, PowerShell 7 | Done locally; **Needs owner** to publish |
| R3 | Public action wrapper | `x1991labs/parity-action` tree assembled by `scripts/release/stage.mjs` with a scan that refuses private paths, links to the private repository, unfilled placeholders and private keys; the action runs the exact version it was released with and refuses `latest` | Same test: action install step, refusal of `latest`, refusal of a tampered release | Done locally; **Needs owner** to create the repository and publish |
| R4 | Homebrew | Formula generated from the signed checksums | `distribution/homebrew/parity.rb.tmpl`; not installed with `brew` (needs published assets) | Prepared, untested end to end |
| R5 | Clean-environment first comparison | In a fresh container: install, unpack the public Shop API example, compare; identical versions exit 0, seeded regressions exit 1 | `test-install.sh` "A first comparison in a fresh container" | Verified locally |
| R6 | Operating-system warnings documented accurately | The public README says the binaries are not notarised and not code-signed, what macOS and Windows do as a result, and that the release signature replaces neither | `distribution/public/README.md` | Written; statements about Gatekeeper, SmartScreen and Smart App Control are from documentation, **not observed on those systems** |
| R7 | Marketplace materials | Listing text, icon, examples | — | Open |

Rehearsal of the release workflow (run by hand in the private repository, 28 November 2026)

- Five targets built on GitHub's runners: `x86_64-` and `aarch64-unknown-linux-musl` (checked to be statically linked), `aarch64-` and `x86_64-apple-darwin`, `x86_64-pc-windows-msvc`.
- `SHA256SUMS` written for six files, signed, and the signature verified against the public key in a separate step.
- The staged installers were then run with no checkout of this repository on `ubuntu-latest` (x86-64), `ubuntu-24.04-arm`, `macos-latest` (Apple silicon) and `windows-latest`: `install.sh`; `install.ps1` under **Windows PowerShell 5.1 and PowerShell 7**; and the GitHub Action's own install step, including under Git Bash on Windows. Each installed `parity 0.1.0` and ran it.
- On every system a modified archive was refused ("checksum mismatch"); on Windows a modified checksum list was also refused ("not signed by an x1991 Labs release key"). Nothing was installed in either case.
- The staged tree was marked NOT PUBLISHABLE (throwaway key, draft licence), as intended.

Not covered by the rehearsal: the Intel macOS binary was built but not run (GitHub's macOS runners are Apple silicon); Homebrew; a download through a browser on macOS or Windows, which is where Gatekeeper and SmartScreen act.

Needs owner before anything is published

1. **The release key.** Who creates and holds it (`distribution/README.md` has the command; the private half goes straight into a repository secret). Until `distribution/release.pub.pem` exists, only test-key trees can be staged and they are marked not publishable.
2. **The licence text** for the public repository. `distribution/public/LICENSE.md` is a draft I wrote; it needs your approval, and ideally a lawyer's. Staging refuses to mark a tree publishable while it says DRAFT.
3. **Creating `x1991labs/parity-action` and `x1991labs/homebrew-tap`**, and publishing to them.
4. **`security@x1991labs.com`** is named as the vulnerability contact; confirm the mailbox exists.

## Phase 4 — production workspace

| ID | Item | Status |
|---|---|---|
| W1 | Staging and production configuration separated | Open |
| W2 | Clerk production instance | Needs owner |
| W3 | Migrations verified on a production-shaped database | Open |
| W4 | R2, queues, connection pooling provisioned | Needs owner (infrastructure) |
| W5 | Monitoring, alerting, backups, restore drill, rollback rehearsal | Open |
| W6 | Hardening list from audit §8 | Open |

## Phase 5 — managed cloud execution

Specification written for review: [`MANAGED_EXECUTION.md`](./MANAGED_EXECUTION.md). **Needs owner**:
the seven decisions in its §14. No implementation before approval; no public availability before
its release gates G1–G9 pass.

## Phase 6 — commercial readiness

| ID | Item | Status |
|---|---|---|
| C1 | Entitlement review: what is worth paying for | Open |
| C2 | Stripe test-mode lifecycle verified against Stripe | Needs owner (test credentials) |
| C3 | Seat enforcement | Open |
| C4 | Live billing | Needs owner; after legal and operational prerequisites |

## Phase 2 measurements

`node scripts/measure-discovery.mjs`, release binary, 28 November 2026, after F1–F3. Three sample APIs
written separately with different conventions: a documented stateful API with bearer authentication
(`examples/shop-api`), one that serves a Swagger 2 description under a base path with HTTP Basic and
numeric identifiers (`tests/fixtures/apis/inventory.mjs`), and one with no description at all and an
API-key header (`tests/fixtures/apis/notes.mjs`). They are fixtures in this repository, not third-party
services; real external APIs have not been measured yet.

| API | Scenarios from | Commands · lines written by hand | Tool time to first result | Operations reached on success | Unchanged: success / expected error / edge-case error / not exercised | Identical runs reporting a change | Seeded regressions found |
|---|---|---|---:|---:|---:|---:|---:|
| Shop | before phase 2 (chaining off) | 2 · 1 | 0.03 s | 5 of 14 | 15 / 32 / 28 / 5 | 0 of 60 | 3 of 7 |
| Shop | `parity init` | 2 · 0 | 0.03 s | 10 of 14 | 31 / 32 / 17 / 0 | 0 of 60 | 6 of 7 |
| Inventory | `parity init`, description discovered from the running API | 2 · 2 | 0.03 s | 8 of 8 | 26 / 20 / 25 / 0 | 0 of 60 | 5 of 5 |
| Notes | `parity import session.har` | 3 · 2 | 0.02 s | 8 of 8 | 2 / 0 / 0 / 0 | 0 of 60 | 5 of 5 |

Reading it honestly:

- "Tool time" is the time Parity takes against local servers. It is not the time a person takes; no
  person has been timed. The human measurements the onboarding brief asks for (interactions, failure
  rate, effort, with fresh environments and real APIs) are still to be made.
- "Lines written by hand" are the credentials only.
- Shop still misses one seeded regression (`duplicate_payments`) and does not reach `POST /payments`,
  `/health`, `/recommendations` (both nondeterministic, reported inconclusive) or `/admin/stats`.
  Reaching payments needs a three-step chain the generator does not infer.
- The Notes result is two workflows replayed from a recording: it covers exactly what the recorded
  session did and nothing else.
