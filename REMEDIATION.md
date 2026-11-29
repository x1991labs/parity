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

**Note, 29 November 2026.** The rows of this tracker describe the programme up to the first
engine freeze (`engine-freeze-0`, `b664c42`, 28 November). After it only the managed-execution
rows were kept up, and the section "After the first freeze" was added on 29 November. What came
after is carried by [`agents/STATE.md`](./agents/STATE.md) (the present state, and what was run
to establish it) and [`RESEARCH_LEDGER.md`](./RESEARCH_LEDGER.md) (each experiment, its result
and the decision taken). Where a row here disagrees with either, they are the later record.
Test counts in the rows are those of the day a row was written.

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
| D5 | Assisted scenario proposals | Optional; proposals are inert files outside the sources; every proposal is parsed and checked against the description before it is written; credentials, header values, recorded values and response data are never sent; an external provider needs an explicit flag; no provider sees a result or takes part in a verdict | `propose::*` (5 unit tests), e2e "propose: proposals are inert files…", e2e "propose: a model provider is sent a digest without secrets…" (against a local stand-in for the model API) | Done with the rule-based provider and the model provider's request path. **Not measured with a real model: no inference credentials** |
| D6 | Sensible, visible normalisation defaults | Clock skew and secrets-by-presence are on by default, named in the report, and can be switched off | `audit::normalisation_defaults_*` | Done. **Superseded on 28 November by decision D1 (commit `347b213`):** clock skew and secrets-by-presence are off by default. Only the environment's own address is normalised without being asked (`crates/parity-engine/src/config.rs`, `default_normalize`). A clock a moment apart and a pair of secrets are reported, counted as neither change nor match, and settled only by a rule a person approves or by naming the normalisation in the configuration. No test of the name given here ever existed; the test that shows the present behaviour is `tests/audit.rs::clocks_and_secrets_are_not_normalised_unless_a_person_says_so` |

Phase 2 evidence: see "Phase 2 measurements" at the end of this file.

### D5 — assisted proposals: what was built and what was measured

`parity propose` (docs: `docs/proposals.md`). A provider interface with three implementations: built-in
rules (offline; the development substitute and the default), a recorded answer, and Anthropic's
Messages API over HTTP (`claude-opus-5-5`, structured output, behind `--allow-external`).

Measured with the rule-based provider, every proposal accepted unedited (`scripts/measure-discovery.mjs`,
30 identical-version runs each):

| API | Without proposals | With proposals | Identical runs reporting a change |
|---|---|---|---|
| Shop | 10 of 14 operations, 6 of 7 regressions | 11 of 14 operations, **7 of 7** regressions (`duplicate_payments` found by the proposed idempotency workflow) | 0 of 30 |
| Inventory | 8 of 8, 5 of 5 | 8 of 8, 5 of 5; one of two proposals matched only on an error and is reported as not exercised | 0 of 30 |

Not measured, and not to be inferred from the above:

- **What a language model adds over the rules.** No inference credentials were available. The model
  path is tested end to end against a local stand-in that returns a canned answer: the request
  format, the absence of secrets in what is sent, the rejection of an invented endpoint and of a
  credential header, the cost line. Whether a model's proposals are better than the rules' is unknown.
- **Inference cost per proposal.** Unmeasured for the same reason. What is known: the digest for the
  Shop API is 4,954 bytes; the price table in the code is the provider's list price ($4 and $20 per
  million input and output tokens for the default model). A measured figure needs one real call.
- "Accepted unedited" is not review. The benchmark measures what proposals reach, not whether a
  person would have accepted them.

## Owner decisions, 28 November 2026 (phase 2 accepted)

- **Distribution.** `x1991labs/parity-action` and `x1991labs/homebrew-tap` created, **private**, until the public release is approved. The Action wrapper, install scripts and standalone examples are MIT; the compiled binaries carry a separate distribution licence; no engine, CLI or application source is disclosed. The founder holds the production signing identity; the private key is never in source control or configuration. Paid platform-signing certificates are deferred. Sigstore and provenance to be evaluated.
- **Defaults approved.** Differences-only uploads; outline kept as the privacy option; redaction's limits disclosed. Mutating scenarios run one at a time; the default is not to be raised.
- **Managed execution.** A primary commercial capability. Read-only execution is not sufficient SSRF protection. No customer-controlled destination is exposed publicly until the complete outbound path is verified. Browser onboarding is prepared in parallel.
- **Assisted proposals.** Approved, with a provider abstraction and development substitutes until inference credentials exist. No credentials, raw payloads or repository content to an external model without authorisation and explicit controls. Never part of a verdict.
- **Production workspace.** Phase 4 preparation proceeds; public registration, managed execution and live billing stay off until their gates pass; no new paid infrastructure without approval.
- **Verification.** Beyond the internal fixtures: third-party APIs, repeated identical runs, human onboarding time when a fresh-user test is possible. Internal fixture results are not to be presented as general accuracy.
- **Commercial.** Free; Pro at $9.99 a month for one user; Team per seat. Limits stay configurable. No live billing.
- **Next milestone.** A real external developer installing Parity or running an authorised comparison in the browser, unaided.

## Owner decisions, 28 November 2026 (legal, commercial model, provenance)

- **Legal.** "The intended licensor is x1991 Labs, Inc., once incorporation is confirmed. Do not publish proprietary binaries under the founder's personal name merely to accelerate release. Delaware governing law is the proposed starting point, subject to appropriate legal review and mandatory protections in applicable jurisdictions. Do not finalize a zero-dollar liability cap or assume that describing the software as professional-use-only resolves consumer protection obligations. Prepare the binary licence, terms of service, privacy policy and remaining legal questions for review. Clearly mark drafts." MIT only for the Action wrapper, installation scripts and standalone examples.
- **Commercial model.** Free: accurate manual local comparisons, interactive reports, limited history, a time-limited CI integration trial, **no general-purpose managed cloud execution** (this supersedes "limited managed execution" above and the five-runs-a-day proposal). Pro, $9.99 a month: one user, continuous CI integration, managed execution access, scheduled comparisons, extended history, automation and notifications. Team, $19.99 a seat a month (proposed): everything in Pro, shared workspaces, review and approval workflows, organisation policies, roles, permissions and audit history. Managed execution billed separately per second at a provisional reference rate of $0.00005 per runner-second, to be benchmarked. No live billing until authorised. Third-party API monitoring out of scope for the initial managed release; destinations verified by DNS record or well-known HTTP token. Specification: `docs/reference/entitlements.md`.
- **Provenance.** "Prepare Sigstore signing and build provenance alongside the founder-controlled offline signing process where appropriate." See R9.

## Phase 3 — distribution

Prepared, rehearsed and tested. **Nothing is published.** Both distribution repositories exist and are private, holding only a placeholder.

| ID | Item | Evidence | Status |
|---|---|---|---|
| R1 | Five targets built from a tag, checksums written, installers tested on real systems before any release exists | Release workflow, rehearsal run 46188003168, all jobs green | Verified in rehearsal |
| R2 | Install path that verifies the release signature and then the checksum, with no way to skip | `scripts/release/test-install.sh` 24 of 24 locally; in the rehearsal on Ubuntu x86-64 and arm64, macOS arm64 **and Intel**, Windows PowerShell 5.1 and 7 | Verified; **needs owner** to publish |
| R3 | Public repository tree assembled and scanned; the Action pinned to its own version, `latest` refused | `scripts/release/stage.mjs`; same tests | Verified; **needs owner** to publish |
| R4 | Homebrew | In the rehearsal `brew install` and `brew test` passed on macOS arm64, macOS Intel and Linux from a local tap serving the staged formula and archives; a formula with a wrong checksum was refused | Verified against a local tap. **Not** verified from `x1991labs/homebrew-tap` itself, which is private and empty |
| R5 | A first comparison on a machine that has never seen the repository | `test-install.sh`: fresh container, install, unpack the public example, compare; exit 0 for identical versions, 1 for seeded regressions | Verified locally |
| R6 | Operating-system warnings documented from observation where possible | macOS 27: the binary is ad-hoc, linker-signed, and `spctl --assess` answers `rejected`; it runs from a terminal when installed by the script (no quarantine attribute). Windows Server runner: installed and ran from PowerShell without a prompt. **Not observed:** a browser download on macOS or Windows, SmartScreen, Smart App Control; the README's statements about those are from documentation | Partly observed |
| R7 | The founder controls the signing key | The key never reaches CI: the workflow writes `SHA256SUMS` and an unsigned draft; `scripts/release/sign-release.sh` signs that exact list offline and refuses a key stored in the repository. Procedure for generation, storage, backup, rotation and revocation: `distribution/KEYS.md`. Key commands checked with OpenSSL 4.1 and LibreSSL 3.3 | Done; **needs the founder** to generate the key |
| R8 | Licences and legal drafts | `LICENSE` (MIT) for the wrapper, scripts and examples only. `BINARY-LICENSE.md` revised after the owner's decisions of 28 November 2026: licensor x1991 Labs, Inc. (pending incorporation, which blocks publication), Delaware proposed, liability cap left as an explicit open choice (not zero), non-excludable rights preserved, no reliance on professional-use-only. New drafts: `legal/TERMS-OF-SERVICE.md`, `legal/PRIVACY-POLICY.md`. One review packet with every question marked decided, proposed or open: `distribution/LEGAL-QUESTIONS.md`. Third-party notices (about 155 crates, no copyleft) generated per target and shipped in every archive | Drafts, **not reviewed by a lawyer, not in force**; **needs incorporation, a lawyer and the owner** |
| R9 | Sigstore and provenance | Prepared beside the founder's signature, never instead of it: job `provenance` in `release.yml` makes keyless cosign signatures and a GitHub build-provenance attestation of the archives and `SHA256SUMS`, each behind a switch that is **off**; output is a workflow artifact, not part of the draft release; installers unchanged. All actions in the workflow pinned to commit hashes. Looked up: attestations in a private repository need GitHub Enterprise Cloud (the organisation is on Free) and are not publicly verifiable; keyless signing permanently publishes the repository name, workflow path, refs and commit hashes. `distribution/SUPPLY-CHAIN.md` | Written; YAML parses. **Never run**: first-rehearsal checklist in `SUPPLY-CHAIN.md`. Switching either on **needs owner** |
| R10 | `security@x1991labs.com` | Test message sent 28 November 2026; **the owner confirmed it arrived** | Verified |
| R11 | Marketplace materials | — | Open |

Still needed before anything is published: **incorporation of x1991 Labs, Inc.** (the owner ruled that binaries are not published under the founder's personal name), the key (R7), legal review of the licence, terms and privacy policy (R8), the Sigstore decision (R9), and approval to make the repositories public.

## Verification beyond the internal fixtures

Two sets of third-party applications, run locally in containers, kept apart on purpose.

### Development set: `scripts/bench-external.sh`

Gitea, go-httpbin and json-server. **The engine was changed because of what these showed**, so
their numbers now flatter it and are not evidence of general accuracy.

What they exposed, none of which the internal fixtures could:

| Finding | Before | Fix | After |
|---|---|---|---|
| An API that links to itself: every answer carries the instance's own address | Gitea against itself: 424 of 500 scenarios "changed" | `normalize: address`: a string that differs only by each environment's own address is equal; counted and printed; a candidate that links to the *baseline* is warned about; redirect targets always compared | 0 from this cause |
| Discovery missed the description | Gitea's `/swagger.v1.json` not found | More conventional locations; the link a documentation page gives is followed; redirects to another origin are not | Found, 406 operations |
| A per-instance token returned as plain text | Reported in 20 of 20 runs | An endpoint whose path ends in a secret-like name is compared by presence and withheld | 0 |
| A line-delimited stream containing the address | 1 scenario every run | Address normalisation applies to text bodies | 0 |
| An endpoint that answers at random, baseline lucky | go-httpbin: 3 of 8 runs "changed" | The baseline is sampled up to four more times when the candidate varies; a match on a varying response is now inconclusive | 0–2 of 20 |

Last run (20 identical comparisons each): Gitea 3 of 20 runs report a change (`/admin/cron`, whose
scheduler state drifts with time), go-httpbin 0 of 20, json-server 0 of 20. Across real releases,
Gitea 1.21 → 1.22 and json-server 0.17 → 1.0 beta both produce differences that match the
releases' actual changes (new members on users, identifiers that became strings, removed nested
routes).

Not fixed, recorded as limits:

- **Time-dependent state** (a scheduler's run counts, data created minutes apart in the two
  environments) is reported as changed. Two samples seconds apart cannot show it varies. It needs
  an `ignore` rule or equal seeding.
- **A coin-flip endpoint** can still be reported as changed in a few percent of runs.
- **Read-only coverage of a large API on an empty instance is poor**: 76 of 500 scenarios got a
  successful answer on Gitea, because most paths need resources that do not exist and whose
  creation the generator cannot infer (two-parameter paths such as `/repos/{owner}/{repo}`).
- **An element inserted into a sorted list** is reported as a cascade of index-shifted
  differences instead of one insertion.

### Held-out set: `scripts/eval-heldout.mjs`

Directus, PostgREST and Kong's httpbin. **Not used to develop the engine.** They are run and
reported; the engine is not changed in response within the same piece of work, and an application
that is later fixed against is retired from this set and replaced. Regression detection is
measured by injecting generic faults (a dropped member, a changed type or value, a member set to
null, a shortened list, a changed status) into the candidate's answers through a proxy, on
endpoints and fields chosen by a seeded random draw.

#### Results, 28 November 2026 (single pass, engine not changed afterwards)

Eight comparisons of two identical instances and twenty fault draws per application. Raw output:
`tests/heldout/results-2026-11-28.json`. **Three applications, one pass, local containers: this is
a first reading, not a statement of general accuracy.**

| | Directus, as found | Directus, description fetched with the token | PostgREST |
|---|---|---|---|
| Description discovered | Yes, but only the 10 public operations | No (by hand) | No (served at the root address) |
| Commands · lines written by hand | 2 · 3 | 3 · 4 | 3 · 1 |
| Scenarios · requests | 24 · 68 | 392 · 1151 | 134 · 322 |
| Operations answered successfully | 2 of 5 | 22 of 43 | 6 of 11 |
| Matched: success / expected error / unsettled error / unexpected error | 8 / 4 / 4 / 4 | 143 / 76 / 39 / 30 | 35 / 47 / 39 / 13 |
| Inconclusive | 4 | 79 | 0 |
| **Identical runs reporting a change** | **0 of 8** | **8 of 8** | **0 of 8** |
| Injected faults detected | 17 of 17 (1 route) | 15 of 19 (13 routes) | 11 of 11 (2 routes) |
| Median seconds per run | 0.1 | 1.3 | 0.1 |

What it shows:

- **A false positive on every run of the fuller Directus comparison.** 25 scenarios on `/users`,
  `/users/me`, `/roles` and `/settings` differ between two identical installations because each
  generates its own random identifiers (user, role, policy and project ids) at first start. The
  engine correlates identifiers it sees created during a run; it has no rule for identifiers that
  existed before the run and differ consistently between the two sides. A user would have to
  write ignore rules by hand. **This is the most important defect found by either third-party
  set, and it is not fixed.**
- **The four missed faults** follow from it or from randomness: two shortened lists and one changed
  value (`$.data.role`) sat in scenarios that were already reported as changed, so the injected
  fault added nothing visible; one dropped member on `/utils/random/string` was reported
  inconclusive, which is the honest answer for a random endpoint but is still not a detection.
- **Fault coverage is narrow where successful coverage is narrow.** On Directus as found and on
  PostgREST every applicable fault was caught, but they landed on one and two routes. 9 of 20
  draws on PostgREST had nowhere to apply.
- **Discovery misses common locations**: a description served at the root address (PostgREST) and
  one that is only complete for an authenticated caller (Directus). The second is silent: the
  user is told ten operations were found and has no reason to suspect there are more.
- **79 inconclusive** scenarios on Directus are mostly `403` answers to made-up identifiers: the
  engine cannot tell "forbidden" from "does not exist" and says so.
- Half or fewer of the operations got a successful answer in every case.

Kong's httpbin was not completed: its delay endpoints make one run take about 54 seconds, and the
full measurement was lost to faults in the measuring proxy three times. An early two-repeat smoke
run (description not discovered at `/spec.json`, 190 scenarios, 44 of 73 operations answered
successfully) is not counted as a result.

Follow-ups, **not started** (each one retires the application that showed it from this set):
consistent pairing of pre-existing identifiers that differ between the two sides; discovery at
the root address and `/spec.json`; discovery with the configured credential and a warning when
the description looks partial.

## Engine quality remediation (owner, 28 November 2026, after the held-out report)

Directus, PostgREST and httpbin are **development examples from here on**: the engine was changed
because of what they showed. A new held-out set replaces them (below).

| ID | Item | Evidence | Status |
|---|---|---|---|
| Q1 | Resources that exist in both environments under different identifiers are paired on stated evidence (explicit mapping, declared natural key, a member that identifies by meaning and is unique, whole content when unique, environment variables), relationship-aware, with ambiguity and conflict detected and every pair reported | `crates/parity-engine/src/identity.rs`; `tests/identity.rs` (17 tests): identical installations with their own identifiers are equal; every mapping is in the report with its evidence and how often it was applied; a shared name pairs neither; a contradicted mapping is a conflict | Verified by test. On the application that exposed it (Directus, full description): identical runs reporting a change **8 of 8 → 0 of 8**, injected faults detected **15 of 19 → 18 of 19** (the remaining one is a random-string endpoint, inconclusive). **Superseded on 28 November by decision D1 (commit `347b213`):** pairing on a member that identifies by meaning and is unique, and on whole content, was removed. Such members are proposed as natural keys and pair nothing until a person declares or approves them. What still pairs: an explicit mapping, a declared natural key, per-environment variables, and identifiers created by the same request of a scenario (`ENGINE_QUALITY.md` section 6, D1). Two identical installations with their own identifiers and nothing declared are now inconclusive, not equal: `tests/identity.rs::with_nothing_declared_nothing_is_paired_and_nothing_is_called_equal`. That file has 29 tests on 29 November, not 17. The Directus figures hold for `923fe0f` only: no result for Directus was saved after `b664c42`, so what the present engine does there is not established. Round 2 item 3 (`7bfbc5a`) added a pairing on evidence seen in two requests, which is under review (row AF5) |
| Q2 | Identity must not conceal regressions | `tests/identity.rs::identity_does_not_conceal_regressions` and five more: wrong role, wrong owner, dangling reference, lost policy, wrong current user, renamed resource, wrong link, identifier type change, missing resource, changed permission, real change of order are each still reported; in environments that share identifiers nothing is downgraded | Verified by test. **Superseded on 28 November by decision D1 (commit `347b213`):** the test named here was removed together with automatic pairing. The property is now tested in the configuration that sets the most aside, every key declared and every proposed rule approved: `tests/identity.rs::declared_keys_and_approved_rules_do_not_conceal_regressions` (nine planted defects, each still a change at the place it was made), and `in_shared_environments_a_different_identifier_is_a_change` |
| Q3 | Where correspondence cannot be established the scenario is inconclusive, not matched and not changed | Reason code `identity_unresolved`; difference flag `unresolved_identity`. Directus: 15 scenarios (role → access rows that carry no content to match on) | Verified by test. **Superseded on 28 November by decision D1 (commit `347b213`):** the reason code and the flag remain, and now cover every resource whose correspondence nobody declared, because nothing is paired on resemblance. With nothing declared, every scenario of the test installation ends `identity_unresolved`: `tests/identity.rs::with_nothing_declared_nothing_is_paired_and_nothing_is_called_equal`. The Directus count is for `923fe0f` |
| Q4 | Two consequences of an established pair, each counted and switchable: past timestamps inside a separately created resource (`normalize: resource_times`), and lists in the order of generated values (accepted from four elements; two or three are inconclusive) | `tests/identity.rs::times_are_set_aside_only_where_each_environment_recorded_its_own`, `a_short_list_in_generated_order_is_inconclusive_not_matched`, `a_real_change_of_order_is_still_a_change_of_order` | Verified by test. **Known cost, documented:** a regression in a computed past timestamp on a separately created resource is not detected while the rule is on. **Superseded on 28 November by decision D1 (commit `347b213`):** neither consequence is automatic any longer. `resource_times` is not a default (`default_normalize` in `crates/parity-engine/src/config.rs` returns only the address), and with keys declared each installation's own creation times and a list in the order of identifiers are left open, not assumed away: `tests/identity.rs::declared_keys_pair_resources_and_assume_nothing_else`. Order is compared until a person approves an `unordered` rule: `order_is_compared_until_a_person_says_it_does_not_matter`. The three tests named here were removed at `347b213`. Since round 2 item 1 (`6aab12c`) the rule kind `recorded_time` is also off unless `experimental_rules` names it |
| Q5 | Discovery at the root address and `/spec.json` | `tests/e2e`: "a description served at the root address is found". PostgREST: not discovered → discovered, **3 commands · 1 line → 2 commands · 0 lines** | Verified |
| Q6 | A description is never presented as the whole API; a description that depends on credentials is detected and can be fetched with them | `parity init --bearer-env NAME` / `--header-env HEADER=NAME`; `tests/e2e` "a description read without credentials is never presented as the whole API", "a server that asks for credentials is reported as such" | Verified by test. The value is never written; the configuration refers to the variable |
| Q8 | Successful-path coverage for reads: an item read (`GET /things/{id}`, one path parameter, no way to create the thing) is sent for a resource found in both environments instead of for a made-up identifier | `tests/identity.rs::an_item_read_asks_for_a_resource_that_exists_in_both_environments`; `docs/openapi.md` | Verified by test. Written before any result of the second held-out set had been read |
| Q7 | Cost of Q1: up to `identity.discover` (60) extra read-only requests to each environment per run | Directus: 1151 → 1250 requests, median run 1.3 s → 2.8 s (debug build) | Measured once |

Not done in this item: identifiers of resources created during a scenario in independent
environments are paired only where a workflow or generated chain extracts them (as before);
resources nested in lists inside lists are not discovered; evidence comes from the first page of
a list.

### Second held-out set, and the freeze

Mealie, Vikunja, Gotify, Meilisearch at first contact (`923fe0f`); Homebox added later. Two
serious defects were found within hours (web pages counted as successes; a changed identifier
explained away), fixed, and their applications retired. The engine was then frozen at `b664c42`,
which is the tag `engine-freeze-0`: the first freeze, and the engine `EVALUATION.md` describes.
**Results, revisions and that engine's known defects: [`EVALUATION.md`](./EVALUATION.md).**
The acceptance criteria and stopping condition in [`ENGINE_QUALITY.md`](./ENGINE_QUALITY.md)
were approved by the owner with amendments on 28 November (commit `2ffc409`); its section 9
records the owner's amendments of 29 November. **The engine is not frozen at `b664c42` today.**
It changed after that freeze, was frozen again as `engine-freeze-1` (`95de69f`) for acceptance
round 1, and changed again in round 2 (next section). The statement in Q1 above about Directus
holds for revision `923fe0f` only: at `b664c42` Directus reached nothing (EVALUATION §5.1),
which `34ce105` then fixed (row AF1).

(Corrected on 29 November 2026. This paragraph used to say that the engine is frozen at
`b664c42` and that the criteria were proposed and awaiting approval.)

## After the first freeze

Added on 29 November 2026: what was done to the engine after `engine-freeze-0` (`b664c42`), one
row each. The owner's decisions behind the rows are in `ENGINE_QUALITY.md` sections 6 to 9 and
`ROUND2_PLAN.md` section 6. What each change was measured to do, and what was reversed, is in
`RESEARCH_LEDGER.md`.

Every test named below passed on 29 November 2026 at `781b38c`: `cargo test --workspace`, 284
passed, 0 failed, 1 ignored (the engine's share: 90 unit tests, `audit` 33, `identity` 29,
`preflight` 8, `rules` 7, `runner` 8), and `node --test tests/e2e/`, 44 of 44. Whether each was
written to fail first is not established, so the statuses below say "Done by test" and no more.
The last two rows carry a result and a state that are, on purpose, not among this file's status
values.

| ID | Item | Evidence | Check | Status |
|---|---|---|---|---|
| AF1 | A server address without a scheme is an address, not a base path (`34ce105`, 28 November). This is the regression of EVALUATION §5.1: the base-path change `256fec6` took Directus's `127.0.0.1:8055` for a path and nothing was reached | `crates/parity-engine/src/sources/mod.rs`; eight cases added to `tests/audit.rs::a_descriptions_base_path_is_part_of_every_request` | `cargo test -p parity-engine --test audit a_descriptions_base_path` | Done by test. Not measured on Directus since: no result for it was saved after `b664c42` |
| AF2 | Nothing is assumed equal (owner's decision D1): rules are proposed, and approved by name with `parity rules`; identity only by declaration; a credential preflight of at most six requests (`347b213`). Their documentation, and a Swagger 2 base path no longer added twice (`01d527a`). Proposal example values follow the upload level (`952817d`). This supersedes rows Q1 to Q4 and D6 | `crates/parity-engine/src/rules.rs`, `identity.rs`, `runner.rs`, `crates/parity-cli/src/rules.rs`. Tests: `tests/identity.rs` (`with_nothing_declared_nothing_is_paired_and_nothing_is_called_equal`, `declared_keys_pair_resources_and_assume_nothing_else`, `declared_keys_and_approved_rules_do_not_conceal_regressions`), `tests/audit.rs` (`clocks_and_secrets_are_not_normalised_unless_a_person_says_so`, `a_proposals_example_values_follow_the_upload_level`), `tests/preflight.rs` (new in `347b213`). Rehearsal on two exposed applications, PostgREST and Vikunja, engine `952817d`: `tests/acceptance/round-rehearsal/results-6606d61.json` (1 of 1268 scenarios unchanged on success against a stand-in candidate; 1 of 4 faults planted at rules concealed; Vikunja changed in 3 of 3 runs after accepting the proposals) | `cargo test -p parity-engine --test identity --test audit --test preflight`; the rehearsal file | Done by test. The rehearsal's three findings were fixed in AF3. The preflight and the rule kinds were changed again in round 2 (AF5) |
| AF3 | Rehearsal fixes before the second freeze: a list with no identifier in common is generated per environment whatever other lists share; a key is proposed only where identifiers differ; no `volatile` rule over a list (`1c7a4f2`). A numeric identifier in use in both environments, replaced by another, is a change (`95de69f`, tagged `engine-freeze-1`) | Unit tests in `src/identity.rs` (`a_list_with_no_identifier_in_common_is_generated_per_environment_whatever_other_lists_share`, `a_key_is_proposed_only_for_resources_whose_identifiers_differ`), `tests/audit.rs::a_list_that_varies_is_not_proposed_as_volatile_elements`. Second rehearsal, engine `1c7a4f2`: `tests/acceptance/round-rehearsal/results-1c7a4f2.json` (stand-in 0 of 1268; concealed 0 of 20 by default, 0 of 20 with rules accepted, 0 of 40 planted at rules; Vikunja reads answered 45 of 74, from 51) | `cargo test -p parity-engine --lib identity`; `cargo test -p parity-engine --test audit a_list_that_varies`; the rehearsal file | Done by test for `1c7a4f2`. `95de69f` adds no test of its own, and no rehearsal was recorded after it |
| AF4 | Acceptance round 1, at `engine-freeze-1` (the results were recorded with `303d750` checked out), 28 November 23:22 to 23:36 UTC. Mailpit, Grocy, CTFd, Traccar and Planka completed; Unleash was lost to its own rate limit | `ENGINE_QUALITY.md` section 8; `tests/acceptance/round-1/results-303d750.json`, `output-303d750.txt`, `reports/`, `SELECTION.md` | Read the `criteria` array of the results file against section 8 | **Not met.** H1 and H6 failed, and S1 to S5. The owner, 29 November: "Round 1 is formally failed. Accept the five completed applications as the available evidence." |
| AF5 | Round 2 items 1 to 6, approved by the owner on 29 November at 00:08 UTC (`ROUND2_PLAN.md` section 6). **Item 1** (`6aab12c`): no rule covers an answer, an object, a list or a text body; `volatile`, `secret` and `recorded_time` are off unless `experimental_rules` names them. **Item 5** (`25bcc7c`): imported requests keep that they carried a credential; the credential check has three outcomes. **Item 2** (`0837760`): times recognised in more formats, for reporting and proposing only. **Item 3** (`7bfbc5a`): the identifier member found whatever its capitals; a further identifier paired on evidence seen in two requests. **Item 4** (`7e6d6e9`, completed by `1af6ad4`): a request naming the baseline's identifier is resolved per environment, or not sent. **Item 6** (`781b38c`): an item read is tied to its list; an empty list is a missing prerequisite | Item 1: `tests/rules.rs` (new: `nothing_is_proposed_for_an_answer_an_object_a_list_or_a_text_body`, `a_value_rule_never_settles_an_object_a_list_or_an_answer`, `the_loader_refuses_broad_rules_and_kinds_that_are_switched_off`, `a_rule_is_on_by_default_only_if_a_fault_at_its_own_location_is_still_seen`), `src/rules.rs::a_value_rule_must_name_one_value`, `tests/identity.rs::every_kind_of_rule_still_reports_what_it_does_not_cover`, `tests/e2e/parity.test.mjs`. Item 5: `tests/preflight.rs` (`a_public_operation_answering_does_not_hide_rejected_credentials_in_imported_requests`, `working_credentials_are_established_not_assumed`, `a_public_operation_succeeding_is_not_proof_that_credentials_work`). Item 2: `tests/rules.rs` (`times_are_recognised_in_common_formats_and_nothing_is_made_equal_by_that`, `a_number_is_a_time_only_under_a_member_named_as_one`). Item 3: unit tests in `src/identity.rs` only (`the_identifier_member_is_found_whatever_its_capitals_and_used_as_written`, `two_members_that_differ_only_in_capitals_are_an_ambiguity`, `a_further_identifier_is_paired_only_on_corroborated_consistent_evidence`); no test runs a comparison. Item 4: `tests/identity.rs` (`a_request_naming_the_baselines_identifier_is_not_blamed_on_the_candidate`, `resolving_an_identifier_does_not_hide_what_the_candidate_answers`). Item 6: seven tests in `tests/identity.rs`, from `an_item_is_found_in_the_list_of_the_same_noun` to `a_list_without_identifiers_does_not_withhold_the_item_read` | `cargo test -p parity-engine --lib --test rules --test preflight --test identity` (90, 7, 8 and 29 passed on 29 November). `7e6d6e9` alone does not compile its own tests: check it out and run `cargo test -p parity-engine --test identity --no-run` | **Implemented, under review, not measured.** No evaluation has run on these commits. Their documentation is written and uncommitted. A review before the freeze is running; the mapping pass that preceded it reproduced defects in items 2, 3 and 5, each still to be verified independently: `agents/STATE.md`, and `RESEARCH_LEDGER.md` entry E-open |

## Phase 4 — production workspace

Preparation only. **Nothing provisioned, nothing deployed, no migration applied to any remote
database.** Procedures and their local rehearsals are in [`docs/operations/`](./docs/operations/README.md);
each document there ends with a table of what was run locally and what can only be verified on the
managed providers. Hosted suite on PostgreSQL 17.12, run serially: **351 tests, all passing**
(223 before this work).

| ID | Item | Evidence | Status |
|---|---|---|---|
| W3 | Migrations on a production-shaped database, with a staging gate | `apps/web/scripts/migrate-env.ts` applies pending migrations to a *named* database and records name, SHA-256, environment, who and duration in `x1991.migration_log`. Production is refused unless staging applied **and verified** the identical file; a file edited after being applied is refused (drift). No override exists. Rehearsed with `scripts/rehearse-migrations.sh`: fresh database → 5 migrations → suite 351/351; previous schema with 159,200 rows → new migration, every pre-existing table byte-identical; gate blocked twice, then open. `tests/operations.test.ts` (6 gate tests) | Verified locally. **Not applied to the Supabase project.** Behaviour with Supabase's roles and pooler is unverified |
| W5a | Backup and restore | `apps/web/scripts/restore-drill.sh --synthetic 100000`: 849,056 rows in 28 tables (100,000 runs, 500,000 scenarios, 80,050 ledger entries), 368 MiB. Backup 1.5 s (12 MiB — synthetic rows compress far better than real ones), restore 12.0 s, verification 6.7 s. Identical row counts, content hashes, recorded migrations and 149 index / trigger / constraint definitions; the restored copy still refuses `UPDATE` on the ledger and the audit log; nothing left to migrate | Verified locally at that size, once, on a laptop. **The managed provider's backups have never been restored; recovery objectives are not defined; R2 has no backup; the data key's off-provider copy is the owner's** |
| W1 | Staging and production configuration separated | Registry of what belongs to which environment (`src/server/ops/environment.ts`), `env.staging` added to `wrangler.jsonc`, `PARITY_ENVIRONMENT` declared in every section. `npm run env:check -- <staging\|production>` refuses a configuration that points at the other environment's database, bucket, queue, Hyperdrive, origin or Clerk instance, shares a resource, sets a development switch, or cannot be checked; `cf:deploy:staging` / `cf:deploy:production` run it first; the readiness endpoint runs it at runtime. 23 tests, both directions, including that no message contains a credential | Verified locally. **No staging environment exists.** The staging names and hostname are proposals awaiting the owner. Both checks refuse today with "not created", correctly |
| W1b | Four independent release gates | `src/server/gates.ts`: public registration (`PARITY_PUBLIC_REGISTRATION`, new), uploads (`PARITY_UPLOADS`, new; `PARITY_INGEST_DISABLED` stays the kill switch), managed execution (`PARITY_MANAGED_EXECUTION`, new), live billing (`PARITY_ALLOW_LIVE_BILLING`, existing). A deployed build starts with all four shut; only the value `1` opens one. `tests/gates.test.ts` (24): all 16 combinations, each gate exercised through what it guards | Verified locally. Registration and uploads default to **open in development** (a deliberate reading; see `docs/operations/environments.md`). Clerk's own sign-up restriction must be set in the Clerk dashboard |
| W2 | Clerk production instance | — | Needs owner |
| W4 | R2, queues, connection pooling | — | Needs owner (infrastructure) |
| W5b | Monitoring, alerting, rollback | `GET /api/health/ready` added: database, schema, configuration, environment; 503 when any fails; discloses only which (7 tests). Monitoring **specification** with thresholds and destinations in `docs/operations/monitoring.md`. Rollback procedure in `docs/operations/rollback.md`: four of five migrations are not reversible and the fifth only while the ledger is empty; forward-fix procedure. Schema part rehearsed locally (reverse, refuse, forward-fix through the gate). The previous commit's suite on the new schema: 221 of 223, the 2 being assertions on the migration list | Endpoint and schema rollback verified locally. **No alert is configured anywhere. `wrangler rollback` has never been run: no Worker with a backend exists** |
| W6 | Hardening list from audit §8 | Discovery no longer follows a redirect to another origin (it could have carried a custom credential header) | Open otherwise |

## Phase 5 — managed cloud execution

Specification, revision 2: [`MANAGED_EXECUTION.md`](./MANAGED_EXECUTION.md). Its §5.4 evaluates Workers
`fetch`, Workers VPC egress through Gateway, Containers with outbound interception, raw sockets and an
executor outside Cloudflare against the destination-security requirements; §5.6 lists the nine tests
that documentation cannot replace; §14 is the decision summary; §15 is the browser flow.

Finding that decides the shape: nothing on Cloudflare is documented to connect to the address that
was validated, and the runtime rejects a caller-chosen TLS server name. The recommended path is the
native engine in a small hardened executor outside Cloudflare (about $6–10 a month), which **needs
approval to provision**. No customer-controlled destination is reachable.

### The executor, implemented locally (28 November 2026)

`crates/parity-executor`, a library and a binary. **Nothing is provisioned, deployed or reachable;**
every test below ran on a developer machine against servers on loopback. Design, wire format and
the test-by-test evidence: [`infra/executor/ARCHITECTURE.md`](./infra/executor/ARCHITECTURE.md).
"Done" here means the executor's code has the property and an executed test shows it. No row is
"Verified": that needs the deployed host, and the gates of `MANAGED_EXECUTION.md` §12 remain open.

| ID | Item | Evidence (tests in `crates/parity-executor`) | Status |
|---|---|---|---|
| M1 | Authorised destinations: exact scheme, host and port from the signed job, with expiry, per environment | `destination::*` (13), `guard::requests_outside_the_authorised_scope_are_not_sent`, `guard::a_verification_that_expires_during_a_run_stops_requests`, `executor::a_tenant_cannot_target_a_host_its_job_does_not_list` | Done |
| M2 | The address validated is the address connected to; forbidden ranges refused in IPv4 and IPv6, including mapped, NAT64, 6to4 and Teredo forms; a mixed answer is refused whole | `netpolicy::*` (8), `resolve::*` (6), `guard::a_request_goes_to_the_validated_address_with_the_original_host_name`, `guard::a_public_name_resolving_to_each_forbidden_range_sends_nothing`, `guard::a_name_with_a_public_and_a_private_address_is_refused_whole`, `guard::https_connects_to_the_validated_address_and_speaks_tls_for_the_original_name` | Done |
| M3 | DNS rebinding: a name that answers public then private never causes a connection to the private address | `guard::dns_rebinding_*` (four: IPv4, IPv6, private first, HTTPS), `executor::dns_rebinding_through_the_whole_executor_never_reaches_the_private_address`. With the address policy removed the tests fail (checked once by hand) | Done |
| M4 | Redirects are compared, never followed; a follow-up request meets every check again | `guard::a_redirect_to_a_private_address_is_returned_as_a_response_and_not_followed`, `executor::a_redirect_to_the_metadata_address_is_compared_and_never_followed` | Done |
| M5 | Address literals in every spelling, credentials in the URL, other schemes, unverified ports, foreign `Host` headers and environment proxies are refused | `destination::refuses_*`, `guard::an_address_literal_bypasses_no_check_because_it_is_never_sent`, `guard::a_host_header_naming_another_site_is_not_sent`, `guard::proxy_settings_in_the_environment_are_ignored` | Done |
| M6 | Signed dispatch: Ed25519 envelopes, pinned keys, expiry, replay protection across restarts, signed cancellation | `job::*` (13), `executor::forged_replayed_and_misaddressed_jobs_start_nothing` | Done |
| M7 | Outbound-only polling: no listening socket; executor requests signed; forged jobs rejected; lost control plane cancels runs | `polling::*` (6), against a local stand-in for the control plane; and the real binary against the real control-plane routes, locally (row P9) | Done |
| M8 | Credentials sealed to the executor; one process per run with an empty environment and its own directory; nothing in arguments, environment, files, logs, result or report | `executor::credentials_reach_only_their_own_host_and_appear_nowhere_else`, `executor::the_run_process_starts_with_an_empty_environment`, `executor::a_job_whose_credentials_were_sealed_for_another_job_is_refused`, `job::credentials_*` | Done |
| M9 | Tenant isolation: two tenants at once share nothing; the result's tenant comes from the signed job only | `executor::two_tenants_running_at_once_share_nothing`, `executor::nothing_a_run_process_prints_can_change_the_tenant_of_its_result` | Done |
| M10 | Limits: duration, requests, response size, total bytes, scenarios, concurrency, pacing; capped by the executor; each named when exceeded | `limits::*` (5), `executor::the_time_limit_…`, `executor::the_request_limit_…`, `executor::a_plan_over_the_scenario_limit_…`, `executor::an_oversized_response_…`, `executor::a_job_cannot_ask_for_more_than_the_executor_allows`, `guard::no_more_requests_are_in_flight_than_the_concurrency_limit` | Done |
| M11 | Cancellation stops the run process promptly, with a partial report; a process that ignores it is killed | `executor::a_signed_cancellation_stops_the_run_and_returns_a_partial_report`, `executor::a_run_process_that_ignores_cancellation_is_killed_after_the_grace_period`, `polling::a_cancellation_is_delivered_by_the_poll_that_is_already_open` | Done |
| M12 | Runner time measured from process start to exit, queue time excluded; executor faults flagged and not billable | `executor::time_spent_waiting_for_a_slot_is_not_runner_time`, `executor::a_run_process_that_dies_is_the_executors_fault_and_is_not_billed` | Done |
| M13 | A managed plan cannot run commands, read files outside the job, read the environment, raise its limits or allow its own writes | `child::*` (7) | Done |
| M14 | A production build contains no test hook | `executor::a_production_build_has_no_test_hooks` (run on purpose against a build without the feature; see ARCHITECTURE.md §6) | Done |
| M15 | Host firewall per user, service hardening, no inbound ports | `infra/executor/nftables.conf`, `infra/executor/parity-executor.service`: **design only, not run on any host** | Open |
| M16 | Gates G1–G9 and tests T4, T8 on the deployed executor | Mapped in ARCHITECTURE.md §6.2–6.3. None can pass without a host | Needs owner (provisioning) |
| M17 | Control plane: host verification, signing and sealing, leases, kill switch, metering | Built locally, gated off: the next table (P1–P10). There is no queue: dispatch is the executor's poll | Done locally; not deployed |

### The control plane, implemented locally (28 November 2026)

`apps/web/src/server/managed/`, migrations `20261128210000_parity_managed_execution` and
`20261129000000_parity_managed_probes`, behind the managed execution gate (`PARITY_MANAGED_EXECUTION`, shut) and the `managed_execution` entitlement
(never Free). **Nothing is deployed, no migration is applied to any remote database, no key
exists for any deployment, and no gate of `MANAGED_EXECUTION.md` §12 has passed.** No screen was
added: the design is frozen. "Done" means the code has the property and an executed test shows
it, on a developer machine. Tests are in `apps/web/tests/`.

| ID | Item | Evidence | Status |
|---|---|---|---|
| P1 | Destination verification by DNS TXT record and by well-known HTTP token, for an exact `https` origin (host + port) and one workspace; no wildcards, no address literals, deny-list including our own domains, localhost, internal names and public suffixes | `managed-verification.test.ts` (36), `managed-address-policy.test.ts`. The HTTP method is exercised through a **stand-in executor**: this application makes no request to the host (P14, P15) | Done on the control plane. **The HTTP method cannot verify anything until the executor implements the probe (P15)** |
| P2 | Expiry and re-checks for a name the customer's organisation registered: 30 days after the last successful check; a definite negative re-check revokes at once; one that could not get an answer changes nothing; the periodic job re-checks after 7 days (DNS method by lookup, HTTP method by a probe for the executor) | `managed-verification.test.ts`, "expiry and re-checks" (10); `managed-probes.test.ts` "the periodic job re-checks an HTTP-verified custom domain by probe…" | Done. The periods and the reading of "failed re-check" need the owner's confirmation (`MANAGED_EXECUTION.md` §14, rows 12, 13, 23) |
| P3 | ~~Stronger verification: plain-http origins and shared-platform names need the DNS record~~ **Reversed by the owner (28 November 2026).** Shared-platform names (Public Suffix List, private section; Vercel, Heroku, …) are verified by the HTTPS token for their exact origin, with a short authorisation (8 hours, **proposed**), never renewed automatically; plain http is not a destination (P17) | `managed-probes.test.ts`, "a host name on a shared platform" (7): not a sibling deployment, not `vercel.app`, not a sub-domain, not another port, not another organisation, not after expiry (admission, hand-out and the job's `verified_until`), not by the periodic job; `managed-address-policy.test.ts`, "which methods verify an origin…" (5) | Done on the control plane; the number of hours awaits the owner (`MANAGED_EXECUTION.md` §14, rows 21, 22). In practice blocked on P15 |
| P4 | The executor's address rules written once in TypeScript: every special-purpose IPv4 block, IPv4-mapped and -compatible IPv6, NAT64, 6to4, Teredo, metadata addresses, unique-local, link-local, CGNAT; a mixed answer refused whole; no request sent to a host that resolves to one | `managed-address-policy.test.ts` (the executor's own address lists, copied; its deny-list of names is read from the crate's source by the test) | Done. Connection-time enforcement stays the executor's; **the control plane's own verification GET is not protected against DNS rebinding** (`MANAGED_EXECUTION.md` §5.1) |
| P5 | Abuse bound on verification: attempts per hour per destination, per workspace and per host across workspaces, counted in the database before a probe is stored; one probe in flight per destination; a limited attempt stores nothing for the executor to send | `managed-verification.test.ts`, "a workspace cannot make this service send many requests…" (3) | Done |
| P6 | Admission: gate, entitlement, verification freshness, an atomic spending reservation sized from the maximum duration, concurrency and daily ceilings; a refusal leaves nothing behind | `managed-dispatch.test.ts`, "admission" (10): 12 simultaneous runs with room for 3 → exactly 3; 6 racing for one place → 1 | Done |
| P7 | Credentials: sealed to the executor's X25519 key before anything is stored; plaintext only in the memory of the request that supplied it; names only in the database and the audit log; deleted with the run | `managed-dispatch.test.ts` "credentials never reach the database, the audit log, the response or an error"; `managed-e2e.test.ts` (the real executor opens the box; each token reaches only its own server; database and executor log searched) | Done. Stored credentials (`MANAGED_EXECUTION.md` §7) are not built |
| P8 | The executor's protocol: requests authenticated by Ed25519 signature, timestamp and nonce; jobs signed at hand-out with expiry, limits and the verified destinations; one hand-out; leases; signed cancellation; results idempotent by job id and nonce; a kill switch | `managed-wire.test.ts` (14: byte-identical to the crate, from vectors generated from the crate); `managed-dispatch.test.ts`, "executor requests are authenticated…" (4), "hand-out" (9), "the kill switch" (4), "cancellation" (3) | Done |
| P9 | End to end, locally: the real `parity-executor` binary polls the control-plane routes, runs a job against two stub servers, the report is stored through ingestion and the ledger is settled; a cancellation signed here stops it; a job it does not trust is rejected; a plan naming an unverified host sends nothing | `managed-e2e.test.ts` (5). The binary is a `test-hooks` build reaching loopback; the routes are served by a small HTTP server in the test process, not by `next start` or a Worker | Done locally. **Skipped, and reported as skipped, when the binary is not built** |
| P10 | Settlement: from the reported runner time, whole seconds rounded up, never more than the time since hand-out or the reservation; queue time recorded and not billed; executor fault, lease expiry, a rejected dispatch and an operator's cancellation at zero with the reason | `managed-dispatch.test.ts`, "results are settled into the ledger…" (16) | Done. Who pays in each case is a table in `MANAGED_EXECUTION.md` §16.3 for the owner to confirm |
| P11 | The gate: with `PARITY_MANAGED_EXECUTION` shut, every route this work added answers `503 managed_execution_disabled` to a fully authorised caller and writes nothing | `managed-dispatch.test.ts`, "managed execution stays off" (5): all 11 route files and 14 handlers, found by reading the source, the probe-results route included | Done |
| P12 | Tenant isolation on every managed route and query | `tenancy.test.ts` (the sweep now covers the eight organisation-scoped managed routes); `managed-dispatch.test.ts` "two tenants…", "a result is matched to exactly one dispatch" | Done |
| P13 | Not built: the browser flow; stored credentials; mutation authorisations (jobs are always read-only); per-host request limits across workspaces; "differences only" storage for managed reports; **the executor's side of the verification probe (P15)**; discovery | — | Open. The last three need changes to the executor's protocol: `infra/executor/ARCHITECTURE.md` §8 and "Deferred until acceptance round 1 concludes" |
| P14 | **The control plane sends no request to a customer-controlled host** (owner: "Do not accept DNS rebinding exposure in the control plane, even for a single unauthenticated GET"). Its HTTP probe, the adapter and the setting `PARITY_MANAGED_HTTP_PROBE` are deleted. Every outbound call site of the application is listed with its destination | `managed-boundary.test.ts` (8): the list of call sites (a new one fails); `fetch` and socket connections recorded while verification by both methods, a whole run, the periodic job and every managed route are exercised: only the configured DNS resolver is contacted; no setting brings the probe back. The table: `MANAGED_EXECUTION.md` §5.7 | Done. A test in Node, not a deployed Worker |
| P15 | **Verification probe as an executor job**: stored, signed at hand-out under its own context, bound to organisation + exact origin + challenge, no credentials; handed only to an executor that names the capability; the result signed twice, parsed strictly (answered, matched, address, failure class and nothing else), matched to exactly one probe, applied once; a contradictory result or a non-public reported address verifies nothing | `managed-probes.test.ts`, "the verification probe" (13); `managed-wire.test.ts` (the payload's bytes; the contexts collide with none of the crate's); with the real binary, `managed-e2e.test.ts`: today's executor is offered no probe and the method answers 503 | **Control plane: done, against a stand-in executor. Executor: not built** — `crates/` is frozen for the acceptance evaluation; the exact change is in `infra/executor/ARCHITECTURE.md`, "Deferred until acceptance round 1 concludes". Until then nothing verifies by HTTP |
| P16 | **Tokens bound to organisation, exact origin, challenge and expiry**, and the binding checked on the server before a check starts and before a verification is written | `managed-probes.test.ts`, "a token is bound…" (5): another organisation's token, a sibling origin's, an earlier challenge's and a moved expiry all end `token_binding`; survives a data-key rotation | Done. Whether a custom domain's token should also expire while the verification is kept up: `MANAGED_EXECUTION.md` §14, row 23 |
| P17 | **Plain `http` destinations refused** with a stated reason, at challenge, admission and hand-out; the `allow_plaintext` opt-in and the DNS-only path for http removed; the database refuses such a row | `managed-verification.test.ts`, "plain http is not a managed-execution destination" (2); `managed-dispatch.test.ts` (admission); `managed-address-policy.test.ts`; `managed-e2e.test.ts` (the end-to-end test now runs over TLS, with certificates made for the run) | Done |
| P18 | **One boundary**: a table of every kind of request that can reach a customer-controlled host and where it is enforced, in the specification and the executor's architecture | `MANAGED_EXECUTION.md` §5.7, `infra/executor/ARCHITECTURE.md` §3 "One boundary". Found in the web application: one such request (the probe of P14), removed. Discovery does not exist; when built it must be an executor job | Done as a document and a test (P14); **the probe's and discovery's own enforcement is code not yet written** |

Evidence for P14–P18 and the changed rows: at the end of this section ("Evidence, second round").

Evidence, first round (28 November 2026, macOS, Node 26.13, PostgreSQL 17 in a local container): in `apps/web`,
`PARITY_TEST_DATABASE_URL=… PARITY_DB_SSL=disable npx vitest run --no-file-parallelism`:
**477 tests, all passing** (351 before this work, 126 added), with the executor binary built
(`cargo build -p parity-executor --features test-hooks`); `npx tsc --noEmit -p apps/web` clean;
`npx next build` succeeds and lists the ten new routes; the same suite also passes on the embedded
database (`npx vitest run`, 477). Not run: anything on Workers (`cf:build`,
the Workers preview), anything against a remote service.

Found while building it, in the specification: the well-known token was in the URL (an echoing
page would have verified a host); fixed. In the executor's protocol, nine observations, none of
them changed in the crate: `infra/executor/ARCHITECTURE.md` §8. The first matters most: the
executor polls again the moment a poll returns, so a control plane that answers an empty poll at
once is hammered; this one holds the poll.

Evidence (28 November 2026, macOS, Rust 1.100.1): `cargo test -p parity-executor` 107 passed, 1
ignored (M14, then run on purpose: passed); `cargo test --workspace`, `cargo fmt --all -- --check`
and `cargo clippy --workspace --all-targets -- -D warnings` clean. Not run: anything on Linux, the
firewall, the service unit, the separate run user, the conformance suite through the executor,
load, a build with Rust 1.80.

**Evidence, second round** (28–29 November 2026, macOS, Node 26.13, PostgreSQL 17 in a local
container with `--dns 1.1.1.1` and its data on the host disk), for P14–P18 and the rows they
changed. In `apps/web`:
`PARITY_TEST_DATABASE_URL=postgres://…@127.0.0.1:55733/parity_test PARITY_DB_SSL=disable npx vitest run --no-file-parallelism`:
**513 tests in 21 files: 512 passed, 1 skipped, none failed** (the skipped one needs the crate's
vectors program, which was not built), with the executor binary built unchanged from `crates/`
(`cargo build -p parity-executor --features test-hooks`); the same on the embedded database
(`npx vitest run`: 512 passed, 1 skipped); `npx tsc --noEmit -p apps/web` clean; `npx next build`
succeeds and lists the eleven managed routes. 477 tests before this round, 36 more after it
(two new files, `managed-probes.test.ts` with 25 and `managed-boundary.test.ts` with 8; the rest
are additions to and removals from existing files). Removing any one of five protections by hand
(the token's binding, the shared-platform cap, "never without a person", the reported-address
check, the probe's binding to its result) made at least one test fail; they were then restored.

What that does **not** show: nothing ran on Workers or against a remote service; no DNS query
reached a real resolver; **no verification probe was carried out by the real executor, which
does not implement one** (the probe tests use a stand-in written in TypeScript); `cargo test`
was not run; `crates/` was not changed.

Two things found on the way, neither caused by this round. (1) The end-to-end test as merged
failed against an executor built from the merged `crates/`: the engine now sends a credential
preflight by default, so the plan's six requests were twelve. The test's plan now turns the
preflight off; whether a managed run should preflight, and who pays for those requests, is
undecided. (2) `tests/quotas.test.ts` "the organisation quota holds the rest back…" fails in the
last 30 minutes of a UTC day, on the unmodified tree as well (held email waits at most until
midnight; the test looks one second before it). The counts above were taken after midnight UTC.

Found while building it: the engine classified a TLS certificate-name failure as "host name could
not be resolved" (its message contains `DnsName`); fixed in `transport.rs` and covered by
`guard::https_connects_to_the_validated_address_and_speaks_tls_for_the_original_name`. Thirteen
places where the implementation departs from, or needs a decision on, the specification are listed
in ARCHITECTURE.md §7.

Commercial update (28 November 2026): §8, §10 and §14 of the specification now follow
`docs/reference/entitlements.md`. Free has no general-purpose managed execution; usage is billed
per runner-second with atomic reservations and hard spending limits (§8.1, gate G5b). Decisions 3
and 4 of §14 are decided, decision 5 is superseded, and one new question is open: how a new
account runs its first managed comparison.

## Phase 6 — commercial readiness

| ID | Item | Status |
|---|---|---|
| C1 | Entitlement review: what is worth paying for | **Decided by the owner, 28 November 2026**, and written as one specification: `docs/reference/entitlements.md` (Free; Pro $9.99 a month, one user; Team $19.99 a seat, proposed; managed execution billed per runner-second at a provisional $0.00005). Each entitlement is marked exists / specified, not built / not started. **The code does not match it yet**: eleven differences are listed there; no code was changed. Nine decisions remain open |
| C2 | Stripe test-mode lifecycle verified against Stripe | Needs owner (test credentials) |
| C3 | Seat enforcement, and Pro limited to one user | Open. Neither is enforced |
| C4 | Live billing | Needs owner; after legal and operational prerequisites |
| C5 | Free CI trial (time-limited) | Open. No trial exists in the code; Free ingests CI uploads indefinitely |
| C6 | Notifications on Pro | Done in code and tests (`server/entitlements.ts`). The pricing page and one settings string still say Team: copy is frozen until the owner says otherwise |
| C7 | Usage metering for managed execution | Built and tested as a ledger independent of Stripe: see the next table (its row C5). Nothing calls it yet, because managed execution does not exist. Invoice generation from a statement is not built |
| C8 | Rate benchmark: our cost per runner-second on the real executor | Open. Only an estimate exists, on unconfirmed prices; needs the executor provisioned (needs owner) |
| C9 | Terms of service and privacy policy | Drafts for review (R8). No acceptance step exists in the product |
**No live billing. Nothing here moves money or talks to Stripe.** Managed execution does not
exist; what exists is the accounting that will meter it, gated off by `PARITY_MANAGED_EXECUTION`.

| ID | Item | Evidence | Status |
|---|---|---|---|
| C1 | Plan definitions aligned with the owner's (28 November) | `server/entitlements.ts`: notifications moved to Pro; `managed_execution` capability (Pro, Team; never Free); `max_seats` and `ci_trial_days` limits; managed execution limits per plan, configurable. `NAMED_ENTITLEMENTS` lists all sixteen named entitlements with what stands behind each; a test pins the six that have **nothing** behind them: time-limited CI trial, managed execution, scheduled comparisons, automation, one-user Pro, shared workspaces as a Team entitlement | Configuration and tests only. **The public pricing page (`pricing-data.ts`) and one workspace string (project settings, "Part of the Team plan.") still say notifications are Team** — design frozen, not touched; they need the owner's go-ahead |
| C5 | Usage accounting for managed execution | Migration `20261128200000_x1991_usage_ledger` and `server/usage-ledger.ts`: product and meter dimensions; rate in integer micro-dollars (50 µ$ per runner-second, provisional); atomic reservations under a row lock; idempotent settlement from execution start to end; queue time and failures attributable to us at zero, with the reason; credits with expiry and consumption order; customer-set hard monthly limit (default $5, 0 = off); per-run cost and a monthly statement readable by members; append-only (the database refuses `UPDATE` and `DELETE`); imports no billing code. `tests/usage-ledger.test.ts`, 62 tests on real PostgreSQL. Concurrency: 40 simultaneous reservations for room for 10 → exactly 10; with the lock removed the same tests fail with an overspend (checked by hand, then restored) | Built and tested locally. **Applied to no remote database. Nothing calls it: there is no executor.** The rate is provisional and has not been benchmarked. No operator tool for granting credits; no invoice is produced from a statement |
| C2 | Stripe test-mode lifecycle verified against Stripe | — | Needs owner (test credentials) |
| C3 | Seat enforcement | `max_seats` is configuration only | Open |
| C4 | Live billing | — | Needs owner; after legal and operational prerequisites |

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
