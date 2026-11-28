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

Still open after phase 1

| ID | Limitation | Why it is not done |
|---|---|---|
| T6b | The hosted workspace stores a run's counts in columns, so `summary.matched` and `state` are not shown at run level there (the per-scenario note is) | Needs a migration; belongs with the production workspace work (phase 4) |
| T9b | Candidate-only nondeterminism is not detected | Needs a candidate self-comparison; low value until mutating replay is in use |
| T18 | Redaction is by member name and literal value; a secret in a URL path or under an unlisted name is not recognised | Inherent to rule-based redaction; documented in `docs/security.md` |
| T19 | `expected_error` includes edge cases whose validity the description does not settle | By design; documented in `docs/reports.md` |

## Phase 2 — scenario discovery

| ID | Item | Acceptance criteria | Status |
|---|---|---|---|
| D1 | One import architecture (OpenAPI, Swagger 2, Postman, cURL, HAR, manual) | Every importer produces the same scenario model; `parity import <file>` writes editable YAML | Open |
| D2 | OpenAPI discovery | `parity init` finds a document on disk or at the usual URLs of a running baseline | Open |
| D3 | Resource-aware generation | Create → extract id → read chains inferred from links, path shape and schemas; measured rise in scenarios matched on success for the Shop API | Open |
| D4 | Measurement | A repeatable benchmark reports success-path coverage, negative coverage, false positives and seeded regressions found, before and after | Open |
| D5 | AI-assisted proposal (investigation) | Written design; if built: proposals are files the user reviews, never executed unapproved, never part of a verdict | Open |

## Phase 3 — distribution

| ID | Item | Acceptance criteria | Status |
|---|---|---|---|
| R1 | Binaries for macOS, Linux, Windows with checksums and signing | Built by CI from a tag; checksum and signature verify | Open |
| R2 | Install path | One command on a clean machine with no repository access | Needs owner (where binaries are hosted) |
| R3 | Public action wrapper | Separate public repository containing only the wrapper; downloads and verifies the binary | Needs owner (publication) |
| R4 | Marketplace materials | Listing text, icon, examples prepared; not published | Open |
| R5 | Clean-environment test | Scripted install and comparison in a container without credentials | Open |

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

Blocked on input: the remediation brief refers to "the managed execution specification". No such
document is in the repository; the earlier design was never written to a file. **Needs owner**:
supply the specification, or confirm that I should write one for approval before implementing.

## Phase 6 — commercial readiness

| ID | Item | Status |
|---|---|---|
| C1 | Entitlement review: what is worth paying for | Open |
| C2 | Stripe test-mode lifecycle verified against Stripe | Needs owner (test credentials) |
| C3 | Seat enforcement | Open |
| C4 | Live billing | Needs owner; after legal and operational prerequisites |
