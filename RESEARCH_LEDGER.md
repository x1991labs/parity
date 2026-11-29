# Parity: engineering research ledger

Proprietary. Not for publication.

The owner asked for this ledger on 29 November 2026: "Maintain an engineering research ledger
recording successful and unsuccessful approaches. The accumulated knowledge is part of our
intellectual property."

It records what was tried on the engine and on the way the engine is measured, what was
measured, and what was decided, including what failed and what was reversed. `agents/STATE.md`
says where things stand; `ENGINE_QUALITY.md` holds the criteria; this file holds the experiments.

**Entries E-001 to E-028 were reconstructed on 29 November 2026** from the documents, the commit
history and the saved result files of 28 and 29 November. They were not written at the time.
Where the record does not give a field, the entry says "not recorded". Nothing was invented to
fill one.

## Rules for an entry

The owner's requirement, as written: "Each significant R&D experiment must have:"

> - A clearly identified failure mechanism.
> - A hypothesis.
> - A reproducible baseline.
> - A proposed general solution.
> - Objective success metrics.
> - Adversarial tests.
> - A comparison against the previous engine.
> - A decision to retain, revise or discard the change.

Each entry also gives the date, the engine revision, the evidence files, and what we would do
differently. In addition:

- The hypothesis and the success metrics are written before the work. If they were not, the
  entry says "not recorded"; they are never written afterwards to fit the result.
- Every figure is a count over its denominator, at a named revision, with the file it is in.
- An experiment that failed, was reversed or was invalidated stays in the ledger and says so in
  its title.
- An entry is not rewritten when later work changes the picture. A dated line is added to it.
- "What we would do differently" in the reconstructed entries was written on 29 November, in
  hindsight. It is a judgement, not a record.
- An entry that only measures, and changes nothing, says so in the fields that do not apply.

## How applications are classed

The owner's words: "Keep separate:"

> - Unit and adversarial tests.
> - Internal demonstration fixtures.
> - Previously exposed development applications.
> - Genuinely untouched held-out applications.
>
> Once an application influences engine development, it is no longer held out.

Membership on 29 November 2026:

| Class | Members | Where |
|---|---|---|
| Unit and adversarial tests | No application. In-process synthetic servers only. On 29 November at `781b38c`: 175 engine tests, 2 CLI tests, 107 executor tests and 1 ignored, 44 end-to-end tests | `crates/*/src`, `crates/*/tests`, `tests/e2e/parity.test.mjs` |
| Internal demonstration fixtures | Shop (`examples/shop-api`), Inventory (`tests/fixtures/apis/inventory.mjs`), Notes (`tests/fixtures/apis/notes.mjs`), and Parity's own backend against itself (`tests/self`). Written in this repository; never evidence of general accuracy | `scripts/measure-discovery.mjs`, `tests/self/run.mjs` |
| Previously exposed development applications | Gitea, go-httpbin, json-server (development set from the start). Directus, PostgREST, Kong's httpbin (first held-out set, retired on 28 November; httpbin was only ever smoke-run). Vikunja, Meilisearch (second held-out set, retired within hours). Mealie, Gotify, Homebox (second held-out set; the engine was changed at `347b213` for defects they showed, EVALUATION §5.2 and §5.5, so they are exposed, although `scripts/eval/targets-heldout.mjs` still calls them held out). Mailpit, Grocy, Unleash, CTFd, Traccar, Planka (acceptance round 1; round 2's items were designed from their saved reports). Swagger Petstore is listed as not eligible in both selection files; no run of it is recorded | `scripts/bench-external.sh`, `scripts/eval/targets-development.mjs`, `targets-heldout.mjs`, `targets-acceptance-1.mjs` |
| Genuinely untouched held-out applications | The ten of round 2. Selected: Jellyfin, Komga, Weaviate, InfluxDB, Umami, Linkding. Reserves in order: Shlink, Healthchecks, Flipt, RabbitMQ. A check on 29 November between 00:40 and 00:52 UTC found no evidence that any of them has been run through Parity. Nine have been started without Parity while the rig was prepared; RabbitMQ has never been pulled. Pi-hole, a round 1 reserve, was never pulled or started and is in no set | `tests/acceptance/round-2/SELECTION.md` on branch `t3/prepare-round-two-targets` (commit `a0d3c54`); not on `main` |

Nothing learnt about a held-out application's API while preparing it may be used in engine work
before the freeze. A rerun on an exposed application is a regression check, never validation.

## Entries

### E-001 The audit's run of the Shop example (a first measurement)

- **When, revision.** 28 November 2026, `39dd981`.
- **Failure mechanism.** None yet. The run is the demonstration in the product audit. It showed
  noise from generated identifiers, timestamps and an API key; regressions that appear only in
  multi-step flows; false regressions from unequal starting state; and matching errors counted
  as unchanged.
- **Hypothesis.** Not recorded. An audit, not a change.
- **Baseline.** This is the baseline. With no hand-written configuration: 84 scenarios, 16
  changed, about eight of them noise, four of the seven seeded regressions missed. With the
  configuration shipped in the example: 89 scenarios, 73 unchanged, 14 changed, 2 inconclusive.
  Of 72 unchanged generated scenarios 36 compared a 422, 24 a 404 and 4 a 409; 8 compared a
  successful response. A used baseline against a fresh candidate, identical code: two false
  regressions (409 against 201).
- **General solution.** None in the audit. Its findings became phases 1 and 2 of the tracker.
- **Success metrics.** Not recorded.
- **Adversarial tests.** None.
- **Against the previous engine.** None. First measurement.
- **Decision.** Phase 1, correctness and trust, started from it.
- **Evidence.** `PRODUCT_READINESS.md` §3A and §5, where the output is quoted. No result file is
  cited.
- **What we would do differently.** Save the raw report of a demonstration run with its
  revision. The counts 73, 14 and 2 are still printed in `README.md`, three documentation pages
  and the landing page's product visual. One pass on 29 November got 67 unchanged, 20 changed
  and 2 inconclusive from the engine at `781b38c` on the same example, and no record says which
  change moved them or which result is intended.

### E-002 Resource-aware generation: create, extract the identifier, act on it (retained)

- **When, revision.** 28 November 2026. The tracker states no revision; the commit whose
  subject is "Generation that reaches the success path" is `9002d25`. Measured later that day,
  "after F1–F3", with the release binary.
- **Failure mechanism.** Generated requests to an item address used a made-up identifier, were
  answered 404 by both sides and counted as unchanged (E-001: 8 of 72 on a success).
- **Hypothesis.** Not recorded.
- **Baseline.** Shop with chaining off: 5 of 14 operations reached on success, 3 of 7 seeded
  regressions found, 0 of 60 identical runs reporting a change.
- **General solution.** Infer from path shape and schemas which request creates a resource,
  extract its identifier and use it in the requests that act on it.
- **Success metrics.** The tracker's acceptance line says "measured rise in scenarios matched on
  success". No figure was set beforehand.
- **Adversarial tests.** `openapi::requests_act_on_resources_that_exist`,
  `openapi::chaining_does_not_guess`.
- **Against the previous engine.** Shop 5 → 10 of 14 operations and 3 → 6 of 7 regressions.
  Inventory 8 of 8 and 5 of 5. Notes, from a recording, 8 of 8 and 5 of 5. 0 of 60 identical
  runs changed on each.
- **Decision.** Retained. Phase 2 accepted by the owner.
- **Evidence.** `REMEDIATION.md`, "Phase 2 measurements"; `scripts/measure-discovery.mjs`.
- **What we would do differently.** These three are fixtures written in this repository. On
  third-party applications the same generator later reached between 2 of 42 and 51 of 74
  operations (EVALUATION §5.7). A change to generation should be measured on applications nobody
  wrote for the purpose before it is called accepted.

### E-003 Distinct values for each variation of a creating request (retained)

- **When, revision.** 28 November 2026. The tracker states no revision; the commit whose
  subject begins "Generated variations no longer race each other" is `bcf4979`.
- **Failure mechanism.** Two identical environments were reported as different on CI: two
  variations of one creating request sent the same e-mail address and raced.
- **Hypothesis.** Not recorded.
- **Baseline.** Found on CI. How often it happened before the fix is not recorded.
- **General solution.** Every variation of a creating request gets its own value for members
  that are unique by convention, except the member the variation is about.
- **Success metrics.** Not recorded beforehand.
- **Adversarial tests.** `openapi::variations_of_a_creating_request_do_not_collide`.
- **Against the previous engine.** After: 30 of 30 identical runs clean.
- **Decision.** Retained. The internal benchmark now compares each identical pair repeatedly
  (`PARITY_MEASURE_REPEATS`, default 10).
- **Evidence.** `REMEDIATION.md`, rows F1 and the line after the F table.
- **What we would do differently.** Measure the rate before fixing. "30 of 30" cannot be compared
  with a number nobody took.

### E-004 Reads before writes, and writers one at a time (retained)

- **When, revision.** 28 November 2026. The tracker states no revision; the commit whose
  subject begins "Scenarios no longer observe each other's writes" is `82450c6`.
- **Failure mechanism.** About one identical-version run in fifty reported a change. A request
  listing a collection ran while other scenarios wrote to it, and the two environments
  interleaved differently.
- **Hypothesis.** Not recorded.
- **Baseline.** About 1 run in 50.
- **General solution.** Read-only scenarios run before anything writes. Writing scenarios run one
  at a time unless `execution.mutating_concurrency` is raised.
- **Success metrics.** Not recorded beforehand.
- **Adversarial tests.** `audit::scenarios_do_not_observe_each_others_writes`.
- **Against the previous engine.** 480 of 480 identical runs clean across the three fixtures.
- **Decision.** Retained. The owner ruled that the default is not to be raised.
- **Evidence.** `REMEDIATION.md`, row F2, and the owner's decisions recorded there for phase 2.
- **What we would do differently.** One clean run was what hid this defect and E-003. Nothing in
  the record says what serial writes cost in run time; that should have been measured with it.

### E-005 Cloudflare's options against the destination-security requirements (a review)

- **When, revision.** 28 November 2026, specification revision 2 (`88b3f53`). Nothing was run.
- **Failure mechanism.** A hosted run that connects to an address other than the one it
  validated can be turned against private networks and metadata endpoints.
- **Hypothesis.** Not recorded.
- **Baseline.** None. A review of documentation and of the open-source runtime. The document
  says its quotations "were read through a summarising tool and must be re-opened before this
  section is cited externally".
- **General solution.** The native engine in a hardened executor outside Cloudflare, with a
  resolver that validates and pins the address. About $6–10 a month.
- **Success metrics.** Six requirements, (a) to (f), stated in §5.4, and nine tests, T1 to T9,
  in §5.6. None of the nine has been run: they need a deployed test Worker and a test domain.
- **Adversarial tests.** For the executor built afterwards, on loopback only: the rebinding,
  forbidden-range and redirect tests listed in `REMEDIATION.md` rows M2 to M5.
- **Against the previous engine.** Not applicable.
- **Decision.** The external executor is the path. Cloudflare-native paths stay open behind
  tests. Finding that decided it: nothing on Cloudflare is documented to connect to the
  validated address.
- **Evidence.** `MANAGED_EXECUTION.md` §5.4 to §5.6.
- **What we would do differently.** The conclusion rests on documentation. Tests T4 and T8 gate
  the chosen path and have still not been run.

### E-006 Release rehearsal on real runners (retained, nothing published)

- **When, revision.** 28 November 2026, 20:44 UTC, workflow run 46188003168 at `baf40a1`.
- **Failure mechanism.** Nobody outside the repository can install the CLI.
- **Hypothesis.** Not recorded.
- **Baseline.** None before it.
- **General solution.** Five targets built by the release workflow; a checksum list signed
  offline by the founder (the rehearsal used a throwaway key); installers that verify the
  signature and then the checksum, with no way to skip.
- **Success metrics.** Not recorded beforehand.
- **Adversarial tests.** A modified archive, a modified checksum list, a missing signature and
  another key are each refused; a Homebrew formula with a wrong checksum is refused; an
  unstaged installer refuses to run.
- **Against the previous engine.** Not applicable.
- **Decision.** Retained. Nothing is published. Measured: all jobs green; the installer test 24
  of 24 locally; `brew install` on three systems from a local tap; `spctl` answers `rejected`
  for the unsigned macOS binary.
- **Evidence.** `REMEDIATION.md` rows R1 to R6. On 29 November the macOS half of
  `scripts/release/test-install.sh` was run again: 13 passed, 0 failed.
- **What we would do differently.** The workflow was changed by 148 lines after its last green
  rehearsal (`3a344e9`) and has not run since, and the rehearsed binaries were the engine of
  `baf40a1`. A rehearsal is of one revision of the workflow and one of the engine; record both
  and repeat it when either changes.

### E-007 Workflow proposals from offline rules (retained; the model's value not measured)

- **When, revision.** 28 November 2026, `e34f15e`. The measured revision is not stated.
- **Failure mechanism.** After E-002 the Shop example still missed one seeded regression,
  `duplicate_payments`, which needs a three-step chain the generator does not infer.
- **Hypothesis.** Not recorded.
- **Baseline.** Shop 10 of 14 operations and 6 of 7 regressions. Inventory 8 of 8 and 5 of 5.
- **General solution.** `parity propose`: proposals are inert files outside the sources, checked
  against the description before they are written. Providers: built-in rules, a recorded answer,
  and a language model behind an explicit flag.
- **Success metrics.** Not recorded beforehand.
- **Adversarial tests.** End-to-end, against a local stand-in for the model: no secret in what
  is sent, an invented endpoint rejected, a credential header rejected.
- **Against the previous engine.** With every proposal accepted unedited: Shop 11 of 14 and 7 of
  7; Inventory unchanged; 0 of 30 identical runs changed.
- **Decision.** Retained with the rule-based provider. What a model adds over the rules, and
  what inference costs, were not measured: no credentials.
- **Evidence.** `REMEDIATION.md`, "D5".
- **What we would do differently.** "Accepted unedited" is not review, and two fixtures are not
  a measurement of proposals. The owner's mandate now asks for exactly the missing comparison:
  "Measure whether inference actually improves results over the offline rule-based approach."

### E-008 The development set: Gitea, go-httpbin, json-server (retained, with limits)

- **When, revision.** 28 November 2026, `5d4e11a` and `a3149a9`.
- **Failure mechanism.** Five, none visible on the fixtures. An API that links to itself, so
  every answer carries the installation's own address. A description at an address discovery
  did not try. A token issued per installation and returned as plain text. A line-delimited
  stream containing the address. An endpoint that answers at random.
- **Hypothesis.** Not recorded.
- **Baseline.** Gitea against itself: 424 of 500 scenarios changed; its description not found;
  the token reported in 20 of 20 runs. go-httpbin: 3 of 8 runs changed.
- **General solution.** A string that differs only by each environment's own address is equal,
  counted and printed. More conventional locations for a description. An endpoint whose path
  ends in a secret-like name compared by presence. The baseline sampled up to four more times
  when the candidate varies; a match on a varying response is inconclusive.
- **Success metrics.** Not recorded beforehand.
- **Adversarial tests.** Not recorded per fix in the tracker.
- **Against the previous engine.** Gitea 424 of 500 → 0 from that cause; description found, 406
  operations; token 20 of 20 → 0. go-httpbin 3 of 8 → 0–2 of 20. Last run, 20 comparisons each:
  Gitea 3 of 20, the others 0 of 20. Two real upgrades produced differences that match the
  releases' own changes.
- **Decision.** Retained. Four limits recorded: time-dependent state, a coin-flip endpoint
  (E-009), poor read-only coverage of a large API on an empty installation (76 of 500 scenarios
  answered successfully on Gitea), and an inserted list element reported as a cascade.
  Decision D1 later took secret presence off the list of what is automatic (E-021) and left
  the environment's own address as the one automatic normalisation. Whether the plain-text
  token rule survived that is not established here.
- **Evidence.** `REMEDIATION.md`, "Development set"; `scripts/bench-external.sh`. No raw result
  file is cited.
- **What we would do differently.** Keep the raw output. The tracker says of these numbers that
  they "now flatter" the engine; without the files they cannot even be rerun against.

### E-009 An endpoint that fails half the time (a documented limit)

- **When, revision.** Not stated. The text is in the committed `docs/comparison-rules.md`.
- **Failure mechanism.** An endpoint that answers at random on both sides will have agreed with
  itself a few times by luck, and the candidate is then held responsible.
- **Hypothesis.** Not recorded.
- **Baseline.** Not recorded.
- **General solution.** The extra baseline samples of E-008. They lower the chance of a wrong
  attribution and cannot remove it.
- **Success metrics.** Not recorded.
- **Adversarial tests.** Not recorded.
- **Against the previous engine.** Not recorded.
- **Decision.** Documented limit: a 50% failure endpoint was still reported as changed in about
  7% of runs, and needs an `ignore` rule or an `exclude`.
- **Evidence.** `docs/comparison-rules.md`, the list under "Nondeterminism detection".
- **What we would do differently.** Record how the 7% was obtained: the number of runs is not
  written down anywhere.

### E-010 The first held-out set: Directus, PostgREST (a first reading)

- **When, revision.** 28 November 2026, engine `928f6d5`.
- **Failure mechanism.** None beforehand. It found one: identifiers that existed before the run
  and differ consistently between two installations are not paired.
- **Hypothesis.** Not recorded.
- **Baseline.** This is one. Eight comparisons of two identical installations and twenty fault
  draws per application, faults injected into the candidate's answers through a proxy.
- **General solution.** None in this entry. Three follow-ups were written down: pairing of
  pre-existing identifiers, discovery at the root address and `/spec.json`, discovery with the
  configured credential.
- **Success metrics.** None set.
- **Adversarial tests.** The injected faults: a dropped member, a changed type or value, a
  member set to null, a shortened list, a changed status.
- **Against the previous engine.** None. Results: Directus as found, 0 of 8 runs changed and 17
  of 17 faults detected on 1 route. Directus with its full description, **8 of 8 runs changed**
  and 15 of 19 faults detected. PostgREST 0 of 8 and 11 of 11 on 2 routes. Operations answered
  successfully: 2 of 5, 22 of 43, 6 of 11.
- **Decision.** The follow-ups became E-012 and the discovery changes made in the same commit.
  The set was retired to development. Kong's httpbin
  was never completed: a run took about 54 seconds and the measurement was lost three times to
  faults in the measuring proxy.
- **Evidence.** `REMEDIATION.md`, "Held-out set"; `tests/heldout/results-2026-11-28.json`.
- **What we would do differently.** Nothing in how it was run. It is the model for a first
  reading: one pass, raw output kept, engine not changed in the same piece of work.

### E-011 What a runner-second costs (an estimate, not a benchmark)

- **When, revision.** 28 November 2026 (`3a344e9`). Nothing was provisioned or measured.
- **Failure mechanism.** The provisional rate of $0.00005 per runner-second has no cost behind
  it.
- **Hypothesis.** Not recorded.
- **Baseline.** None.
- **General solution.** Not applicable.
- **Success metrics.** Not recorded.
- **Adversarial tests.** Not applicable.
- **Against the previous engine.** Not applicable.
- **Decision.** The rate stays provisional. Break-even at that rate is 22 billed hours a month
  for a $4 machine, 58 for $10.50 and 89 for $16; the prices are marked as unconfirmed.
- **Evidence.** `docs/reference/entitlements.md`, "Our cost per runner-second".
- **What we would do differently.** Nothing until an executor exists. Not measured: how many
  concurrent runs the machine sustains, how long real runs take, what share of time is billable.

### E-012 Pairing resources automatically on matching content (kept, then REVERSED)

- **When, revision.** 28 November 2026. Introduced at `923fe0f`, narrowed at `b664c42`, removed
  at `347b213`.
- **Failure mechanism.** Two identical Directus installations each generate their own
  identifiers at first start, and every run of the fuller comparison reported a change (E-010).
- **Hypothesis.** Not recorded. The intended fix was written down before the work, as a
  follow-up: "consistent pairing of pre-existing identifiers that differ between the two sides".
- **Baseline.** E-010, Directus with its full description: 8 of 8 runs changed, 15 of 19 faults.
- **General solution.** Pair resources on stated evidence. Two of the evidence tiers were
  automatic and rested on resemblance: a member that identifies by meaning and is unique, and
  whole content when unique. Up to 60 extra reads of each environment per run.
- **Success metrics.** Not recorded beforehand.
- **Adversarial tests.** `tests/identity.rs`, 17 tests then, among them
  `identity_does_not_conceal_regressions` and five more that between them planted eleven
  defects. All passed.
- **Against the previous engine.** On the application it was built for: 8 of 8 → 0 of 8 runs
  changed, 15 → 18 of 19 faults detected, 1151 → 1250 requests, median run 1.3 s → 2.8 s on a
  debug build.
- **What it concealed.** At `923fe0f`, on first contact with Meilisearch (E-014): a fault that
  replaced the identifier of one document, and one that replaced a count named `id`, were both
  reported as unchanged. The engine had paired "same content, different identifier" in a single
  object, in environments where every other identifier was the same.
- **Decision.** Kept at `923fe0f`. Narrowed at `b664c42`, where one object alone no longer
  established a pair and the two faults were detected (E-019). Reversed by the owner's decision
  D1: "Remove automatic equivalence based on matching object contents, inferred natural keys,
  creation timestamps, clock values, array ordering or secret presence." At `347b213` both tiers
  became proposed natural keys that pair nothing until a person declares them (E-021).
- **Evidence.** `REMEDIATION.md` rows Q1, Q2 and Q7;
  `tests/heldout/development-after-identity-2026-11-28.json`; `EVALUATION.md` §2 and §5.3;
  `tests/heldout/heldout-2-first-pass-2026-11-28.json`.
- **What we would do differently.** Its own adversarial tests passed, and its only measurement
  was on the application it was written for. An untouched application found the concealment
  within hours. Anything that makes two different values equal needs faults planted by
  something other than the tests written alongside it, on an application it was not built for,
  before it is on by default.

### E-013 Setting aside creation times automatically (REVERSED)

- **When, revision.** 28 November 2026. Introduced at `923fe0f` as `normalize: resource_times`,
  on by default; removed as a default at `347b213`.
- **Failure mechanism.** Resources created separately in each installation carry each
  installation's own creation times, which read as changes.
- **Hypothesis.** Not recorded.
- **Baseline.** Not recorded separately from E-012.
- **General solution.** Past timestamps inside a separately created, paired resource are set
  aside; a list in the order of generated values is accepted from four elements.
- **Success metrics.** Not recorded.
- **Adversarial tests.** Three tests in `tests/identity.rs` at the time; all passed. The cost
  was documented when it shipped: a regression in a computed past timestamp on such a resource
  "is not detected while the rule is on".
- **Against the previous engine.** Not measured apart from E-012.
- **What it concealed.** On Mealie at `923fe0f`, a creation time moved by three days on a paired
  resource was reported as unchanged. The evaluation's words: "This is the timestamp rule
  working as designed, and the design is the problem." It was still concealed at `b664c42`, the
  1 concealed fault of the final pass.
- **Decision.** Reversed by decision D1 at `347b213`. Its rule form, `recorded_time`, was then
  switched off by default in round 2 item 1 (`6aab12c`).
- **Evidence.** `EVALUATION.md` §2 item 3, §4 and §5.2; `REMEDIATION.md` row Q4.
- **What we would do differently.** The concealment was known and documented on the day the rule
  became a default. A documented concealment is still a concealment. The question to ask of a
  default is not whether its cost is written down but whether a planted fault at its own
  location is still seen.

### E-014 First contact with the second held-out set: Mealie, Vikunja, Gotify, Meilisearch

- **When, revision.** 28 November 2026, engine `923fe0f`.
- **Failure mechanism.** None beforehand. A measurement.
- **Hypothesis.** Not recorded.
- **Baseline.** This is one. Ten identical comparisons and 24 fault draws per application.
- **General solution.** None in this entry.
- **Success metrics.** None set.
- **Adversarial tests.** The injected faults of E-010.
- **Against the previous engine.** None; first contact. What it showed:
  - **Fabricated success.** Vikunja's description puts the API under `/api/v2`. The engine
    ignored that, every request reached the web application's front page with a 200, and 487
    scenarios were reported as unchanged on success. Operations really reached: none.
  - **Concealed faults.** 2 on Meilisearch, with 3 more masked (E-012). 1 on Mealie (E-013).
  - **False changes on every run**, 10 of 10, on Mealie and Meilisearch, from values each
    installation computes or derives for itself.
  - Gotify: 84 scenarios rejected by both environments and 43 failed in their setup.
  - Faults detected: Mealie 18 of 21, Gotify 4 of 4, Meilisearch 14 of 19, Vikunja 0 of 0.
    Pairs correct on Mealie: 20 of 20.
- **Decision.** Two defects were fixed the same day (E-015, E-019) and Vikunja and Meilisearch
  were retired to the development set. The timestamp rule was named a design problem.
- **Evidence.** `EVALUATION.md` §2; `tests/heldout/heldout-2-first-pass-2026-11-28.json`.
- **What we would do differently.** Nothing in how it was run. The evaluation calls it "the only
  table in this report that is independent evidence", and every later rerun on these four is a
  regression check.

### E-015 The description's base path, and a web page is not a JSON answer (retained; INTRODUCED A REGRESSION)

- **When, revision.** 28 November 2026, `256fec6`.
- **Failure mechanism.** The fabricated success of E-014.
- **Hypothesis.** Not recorded.
- **Baseline.** E-014, Vikunja: 0 operations really reached, 487 scenarios unchanged on success.
- **General solution.** The path in an OpenAPI 3 server address, or a Swagger 2 base path, is
  part of every request. A web page where the description promises JSON is not a match.
- **Success metrics.** Not recorded beforehand.
- **Adversarial tests.** `tests/audit.rs`: `a_descriptions_base_path_is_part_of_every_request`,
  `a_web_page_in_place_of_json_is_not_a_match`.
- **Against the previous engine.** Vikunja, as a regression check at `b664c42`: 51 of 74
  operations answered, from none.
- **The regression it introduced.** Directus publishes a server address without a scheme,
  `127.0.0.1:8055`. The new code took it for a path, every request went to a wrong address, and
  0 of 43 operations were reached where `923fe0f` had reached 23. Nothing was reported as a
  success, but the comparison was empty. Also recorded at the first freeze, its cause not
  attributed: a Swagger 2 base path added even when the environment's address already ended
  with it (fixed at `01d527a`).
- **Decision.** Retained. The regression was fixed in E-020.
- **Evidence.** `EVALUATION.md` §1, §4 and §5.1, §5.9.
- **What we would do differently.** The change was kept without rerunning the applications
  already in hand, and the regression surfaced only because the next pass happened to include
  Directus (E-017). A change to how requests are addressed is rerun on every exposed
  application before it is kept. Two gaps of the same kind were reproduced on 29 November and
  are in E-open.

### E-016 Restore drill and migration rehearsal (retained, local only)

- **When, revision.** 28 November 2026 (`1af8327`). A local PostgreSQL on a laptop, once.
- **Failure mechanism.** No procedure for migrating or restoring the hosted database had been
  exercised.
- **Hypothesis.** Not recorded.
- **Baseline.** None.
- **General solution.** Migrations applied to a named database through a staging gate; a restore
  drill at a synthetic 100,000 runs.
- **Success metrics.** Not recorded beforehand.
- **Adversarial tests.** A file edited after being applied is refused; production is refused
  until staging has applied and verified the identical file.
- **Against the previous engine.** Not applicable.
- **Decision.** Retained. Measured: 849,056 rows in 28 tables, 368 MiB; backup 1.5 s, restore
  12.0 s, verification 6.7 s. A previous schema with 159,200 rows migrated with every existing
  table byte-identical; the gate blocked twice, then opened.
- **Evidence.** `REMEDIATION.md` rows W3 and W5a.
- **What we would do differently.** Nothing locally. The managed provider's backups have never
  been restored and no recovery objective is defined.

### E-017 The second evaluation pass (INVALIDATED by a full disk)

- **When, revision.** 28 November 2026, `dad2fee`.
- **Failure mechanism.** Not applicable. A measurement that failed as a measurement.
- **Hypothesis.** Not recorded.
- **Baseline.** E-014.
- **General solution.** Not applicable.
- **Success metrics.** Not applicable.
- **Adversarial tests.** Not applicable.
- **Against the previous engine.** Unusable. The Docker disk reached 100% during the pass.
  PostgREST failed to start. Homebox, new in this pass, rejected 114 of 125 scenarios; the next
  pass showed the same with disk space free, so the disk does not explain it, and its cause was
  never established. The rig miscounted faults on item reads as concealed.
- **Decision.** Discarded whole: "Nothing from this pass is used as a result", except that it
  revealed the regression of E-015.
- **Evidence.** `EVALUATION.md` §3 and §5.6;
  `tests/heldout/heldout-2-second-pass-dad2fee-2026-11-28.json`;
  `tests/heldout/development-dad2fee-2026-11-28.json`.
- **What we would do differently.** Check `docker run --rm alpine df -h /` before a pass, and
  keep an invalid pass out of every table. On 29 November the same disk had 2.3 GB free of
  58.8 GB, and one round 2 application had already refused writes during preparation because
  the disk was above 90% full.

### E-018 The rig: masked is not concealed; results carry the engine revision (retained)

- **When, revision.** 28 November 2026, `91ade9c` and `5db35af`. The rig, not the engine.
- **Failure mechanism.** Three miscounts. A fault lost inside a scenario that already reports a
  false change was counted as concealed. Faults on item reads were miscounted as concealed. A
  result did not say which engine produced it.
- **Hypothesis.** Not recorded.
- **Baseline.** E-017.
- **General solution.** Four outcomes for a fault: detected, inconclusive, masked, concealed.
  Item-read faults matched on the candidate's address. Every result records the revision, and
  the rig refuses a binary built before the last engine commit.
- **Success metrics.** Not applicable.
- **Adversarial tests.** None recorded for the rig. No automated test in the repository runs
  anything under `scripts/eval/`.
- **Against the previous engine.** Not applicable.
- **Decision.** Retained.
- **Evidence.** `EVALUATION.md` §1; `scripts/eval/harness.mjs`, `scripts/eval/acceptance.mjs`.
- **What we would do differently.** The refusal compares dates only, and `parity --version`
  prints no commit, so nothing ties a binary's contents to a revision.
  `scripts/measure-discovery.mjs` and `scripts/bench-external.sh` use the same release binary
  with no check at all. On 29 November that binary was found to predate all seven round 2
  commits; its build time, 23:21:11, is the one recorded in round 1's results.

### E-019 One object alone does not show identifiers are per environment; the pass at the first freeze

- **When, revision.** 28 November 2026, `b664c42`, tagged `engine-freeze-0`. The result files
  record `5db35af`, which differs only in the rig.
- **Failure mechanism.** The concealment of E-012 on Meilisearch.
- **Hypothesis.** Not recorded.
- **Baseline.** E-014.
- **General solution.** A single object no longer establishes that identifiers are generated
  per environment. Lists still did.
- **Success metrics.** Not recorded.
- **Adversarial tests.** Not recorded in the evaluation.
- **Against the previous engine.** A regression check, not validation: every one of the seven
  applications had been seen before. Meilisearch's two concealed identifier faults were now
  detected. Across the seven: 67 of 74 injected faults detected, 1 inconclusive, 5 masked, 1
  concealed (E-013). A change on 10 of 10 identical runs on three applications. Directus 0 of
  43 operations (E-015). The evaluation says the total "must not be quoted as a detection rate".
- **Decision.** The engine was frozen here. The evaluation's verdict: the engine is "not ready
  for an unrestricted public release".
- **Evidence.** `EVALUATION.md` §4 to §7;
  `tests/heldout/heldout-2-final-pass-b664c42-2026-11-28.json`;
  `tests/heldout/development-b664c42-2026-11-28.json`.
- **What we would do differently.** The narrowing left pairing by resemblance in place for
  lists, and it was removed whole a few hours later (E-021). See the lesson on closing a class.

### E-020 A server address without a scheme is an address (retained)

- **When, revision.** 28 November 2026, `34ce105`. The first task of the phase, by the owner's
  instruction: "Fix the scheme-less server address regression as the first task of the new
  phase. Add a regression test and include it in subsequent verification."
- **Failure mechanism.** The regression of E-015.
- **Hypothesis.** Not recorded.
- **Baseline.** E-019: Directus 0 of 43 operations.
- **General solution.** A server address written without a scheme is read as an address, not
  as a base path.
- **Success metrics.** Not recorded.
- **Adversarial tests.** Eight cases added to
  `tests/audit.rs::a_descriptions_base_path_is_part_of_every_request`.
- **Against the previous engine.** Not measured. A unit test only. No run on Directus was
  recorded after `b664c42`, so what the present engine does there is not established.
- **Decision.** Retained.
- **Evidence.** `git show 34ce105`.
- **What we would do differently.** Rerun the application that showed the defect. The fix is
  verified only against the eight spellings chosen when it was written.

### E-021 Nothing is assumed equal: proposed rules, declared identity, a credential preflight (retained, then revised)

- **When, revision.** 28 November 2026, `347b213`, with `01d527a` and `952817d`.
- **Failure mechanism.** Automatic rules concealed regressions (E-012, E-013). False changes had
  no way to be resolved. Rejected credentials produced a run full of inconclusive scenarios: 84
  on Gotify, 114 on Homebox.
- **Hypothesis.** No numeric expectation was recorded. The design was written before the work in
  `ENGINE_QUALITY.md` section 1: four classes of result, suggestions instead of silence, a rule
  accepted by one command and remembered. The owner's instruction: "These may become suggested
  rules, but must not silently alter comparison verdicts."
- **Baseline.** E-019, the engine at the first freeze.
- **General solution.** Only the environment's own address is automatic. Everything else that
  differs is unsettled and may carry a proposed rule (`volatile`, `secret`, `clock`,
  `recorded_time`, `unordered`, `natural_key`), accepted by name with `parity rules` and stored
  in the project. Identity only by declaration. A preflight of at most six requests.
- **Success metrics.** The criteria H1 to H6 and S1 to S6 of `ENGINE_QUALITY.md` section 3,
  approved and frozen before the round that measured them.
- **Adversarial tests.** `tests/identity.rs`, notably
  `declared_keys_and_approved_rules_do_not_conceal_regressions`; `tests/preflight.rs`;
  `tests/audit.rs::clocks_and_secrets_are_not_normalised_unless_a_person_says_so`.
- **Against the previous engine.** A rehearsal on two exposed applications, PostgREST and
  Vikunja, 3 runs and 12 fault draws, engine `952817d`: 1 of 1268 scenarios unchanged on success
  against a stand-in candidate; 1 of 4 faults planted at rules concealed; Vikunja changed in 3
  of 3 runs after the proposals were accepted. Detected: 7 of 7 and 8 of 10.
- **Decision.** Retained. Revised at once (E-023), measured in round 1 (E-025, not met), and
  revised again in round 2 (E-028). One part of it failed outright: E-022.
- **Evidence.** `tests/acceptance/round-rehearsal/results-6606d61.json`; `ENGINE_QUALITY.md`
  sections 1, 6 and 7.
- **What we would do differently.** This entry and its two companions (E-022, E-023) are the
  only engine changes before round 2 that were measured against metrics fixed beforehand, and
  their failure was unambiguous for that reason. Do that every time.

### E-022 A `volatile` rule wherever something varies, a whole answer included (UNSUCCESSFUL, discarded)

- **When, revision.** Introduced on 28 November 2026 with E-021 (`347b213`). Measured at
  `engine-freeze-1` in round 1. Discarded on 29 November at `6aab12c`.
- **Failure mechanism.** The one it was meant for: a value that changes on every request.
- **Hypothesis.** Not recorded.
- **Baseline.** Not recorded.
- **General solution.** Propose a rule that accepts any value of the same JSON type wherever a
  scalar is seen to vary between two runs of the baseline.
- **Success metrics.** H1, as for E-021.
- **Adversarial tests.** The first rehearsal concealed 1 of 4 faults planted at rules, and the
  fix that followed stopped `volatile` rules over a list (E-023). A rule over a whole answer was
  not tested.
- **Against the previous engine.** Round 1. A text body that varies per request, an HTML error
  page with a nonce or a calendar export, is a single string to the engine, so it qualified as
  a scalar that varies and a rule was proposed at `$`. A rule applies to its operation, so once
  accepted it also covered that operation's JSON answers, where "same type on both sides" holds
  for any two objects. 4 proposals of 20, on CTFd (3 operations) and Grocy (1). **Every
  concealed fault of the round came from it: 4 of 116 after acceptance, 17 of 68 planted at and
  beside rules.**
- **Decision.** Discarded. The owner, 29 November: "Whole-response volatile rules are
  prohibited." Since `6aab12c` no value rule is proposed for an answer, an object, a list or a
  text body; a rules file is refused when a rule's path has that shape; a value rule settles
  nothing unless both values are scalars; and `volatile`, `secret` and `recorded_time` are off
  unless the configuration names them under `experimental_rules`, because a fault at such a
  rule's own location cannot be seen. That last step was the previous session's decision under
  the plan's fallback, reported to the owner only in its last message.
- **Evidence.** `ROUND2_PLAN.md` section 1, M5; `ENGINE_QUALITY.md` section 8, H1;
  `tests/acceptance/round-1/results-303d750.json`.
- **What we would do differently.** The owner's instruction after the round is the method that
  was missing before it: "Test every supported normalization rule against faults planted at its
  scope and adjacent to it."

### E-023 Fixes from the first rehearsal, and the second freeze (retained)

- **When, revision.** 28 November 2026, `1c7a4f2`, then `95de69f`, tagged `engine-freeze-1`.
- **Failure mechanism.** The three findings of E-021's rehearsal.
- **Hypothesis.** Not recorded.
- **Baseline.** E-021's rehearsal.
- **General solution.** A list with no identifier in common is generated per environment
  whatever other lists share. A key is proposed only where identifiers differ. No `volatile`
  rule over a list. Then, in `95de69f`: a numeric identifier in use in both environments,
  replaced by another, is a change.
- **Success metrics.** The criteria, as for E-021.
- **Adversarial tests.** Two unit tests in `src/identity.rs` and
  `tests/audit.rs::a_list_that_varies_is_not_proposed_as_volatile_elements`, all in `1c7a4f2`.
  `95de69f` added none.
- **Against the previous engine.** Second rehearsal, 4 runs and 15 draws, engine `1c7a4f2`:
  0 of 1268 against the stand-in; concealed 0 of 20 by default, 0 of 20 with rules, 0 of 40
  planted at rules; Vikunja changed in 0 of 4 runs after accepting. Vikunja's reads answered
  fell from 51 to 45 of 74. Detected: 8 of 8 and 10 of 12.
- **Decision.** Retained and frozen. `95de69f` changed the engine after the second rehearsal and
  no rehearsal is recorded after it.
- **Evidence.** `tests/acceptance/round-rehearsal/results-1c7a4f2.json`.
- **What we would do differently.** The rehearsal found a rule that was too broad, and the fix
  closed the instance it found, a list, and left the class open, a whole answer (E-022). And the
  frozen revision was not the rehearsed one.

### E-024 Two launches of round 1 that ran nothing (UNSUCCESSFUL; nothing was exposed)

- **When, revision.** 28 November 2026, about 23:21 UTC, between the freeze and the round.
- **Failure mechanism.** A scripted edit left `scripts/eval-acceptance.mjs` empty, so the first
  launch of the round ran nothing. By the previous session's own summary, a second launch
  stopped on a JavaScript syntax error and also ran nothing.
- **Hypothesis.** Not applicable.
- **Baseline.** Not applicable.
- **General solution.** The entry point was restored from `164f9c6` (commit `6de7fa2`).
- **Success metrics.** Not applicable.
- **Adversarial tests.** None.
- **Against the previous engine.** Not applicable.
- **Decision.** No application was run by either launch, so the round's first contact was
  intact. The third launch is E-025.
- **Evidence.** The subject of commit `6de7fa2`: "Restore the acceptance entry point (it had
  been emptied by a bad edit; no application was run)". The second launch rests on the session
  summary alone, which is not in the repository.
- **What we would do differently.** In a held-out round the first run is the result, and a
  launch that had half run would have spent the applications. The rig was also changed once
  more (`303d750`, 5 lines added and 3 removed in `scripts/eval/acceptance.mjs`) five seconds
  before the round began, with no rehearsal after it. Rehearse the exact rig revision on
  exposed applications immediately before the round, and change nothing after.

### E-025 Acceptance round 1 (NOT MET)

- **When, revision.** 28 November 2026, 23:22 to 23:36 UTC. `engine-freeze-1`, last engine
  commit `95de69f`; the results record `303d750`, the commit checked out. 20 identical runs and
  30 fault draws per application, seed 7.
- **Failure mechanism.** None beforehand. The measurement of E-021 to E-023.
- **Hypothesis.** Not recorded.
- **Baseline.** E-019 for the engine. For the applications there is none: first contact with
  six applications. Mailpit, Grocy, CTFd, Traccar and Planka completed. Unleash was lost when
  it answered one of the rig's own requests with 429, and is spent.
- **General solution.** Not applicable.
- **Success metrics.** `ENGINE_QUALITY.md` sections 3 and 7, frozen before the round.
- **Adversarial tests.** The rig's faults, a stand-in candidate, wrong credentials, planted
  secrets, and faults planted at and beside every accepted rule.
- **Against the previous engine.** Not comparable: different applications. Result:
  - H1 **no**: concealed 0 of 116 by default, 4 of 116 after accepting the proposals, 17 of 68
    planted at and beside rules, all on CTFd (E-022). Volume short: 116 of 150 injected, 25 of
    50 aimed at identifiers and times.
  - H2 yes: 0 of 1638. H3 yes on little evidence: 0 wrong, 3 pairs judged of 51 the rig knows.
    H4 yes: 0 unstable in 200 runs. H5 yes: 0 of 16 credentials in 64 outputs.
  - H6 **no**: 5 of 9 runs with rejected credentials stopped; 0 of 200 with working ones.
  - S1 no: changed between identical copies on 11 of 68, 44 of 282, 5 of 446, 0 of 12 and 6 of
    11 scenarios. S2 no: still changed in 20 of 20 runs on four applications after accepting.
    S3 no: detected 12 of 23, 10 of 24, 22 of 22, 23 of 23, 10 of 24. S4 no: reads answered 4
    of 17, 21 of 41, 48 of 74. S5 no. S6 yes: at most 3.3 s and 28 MB.
- **Decision.** Not met. The owner, 29 November: "Round 1 is formally failed. Accept the five
  completed applications as the available evidence."
- **Evidence.** `ENGINE_QUALITY.md` section 8; `tests/acceptance/round-1/results-303d750.json`,
  `output-303d750.txt`, `reports/`, `SELECTION.md`. The Unleash report exists only in the rig's
  cache on the machine that ran it, not in the repository.
- **What we would do differently.** Section 8 gives S3 as met on 2 of 5; the raw file records it
  as met on 0 of 6, because 22 and 23 faults are under the minimum of 25 per application. Same
  verdict, but the document should carry the rig's count. The fault volume fell short because 7
  of 30 draws per application had nothing to act on, and one application was lost to a rate
  limit: both are the rig's, and both were foreseeable from E-010, where 9 of 20 draws on
  PostgREST had nowhere to apply.

### E-026 Removing a protection by hand to see its test fail (retained as a practice)

- **When, revision.** 28 and 29 November 2026, in three pieces of work. Revisions not stated.
- **Failure mechanism.** A test that passes may not be testing the protection it names.
- **Hypothesis.** Not recorded.
- **Baseline.** Not applicable.
- **General solution.** Remove the protection, run the tests, see one fail, restore it.
- **Success metrics.** At least one test fails with the protection removed.
- **Adversarial tests.** This is one.
- **Against the previous engine.** Not applicable. Done for: the executor's address policy (the
  rebinding tests fail without it); the usage ledger's row lock (40 simultaneous reservations
  for room for 10 then overspend); five control-plane protections (each removal failed at least
  one test).
- **Decision.** Retained, by hand. Nothing automates it.
- **Evidence.** `REMEDIATION.md` row M3, the "Evidence, second round" paragraph of phase 5, and
  the usage-accounting row of phase 6.
- **What we would do differently.** It was not done for the round 2 items: the verification of
  29 November says that whether the new tests would fail without the implementation was not
  checked. Do it for every test that guards a hard criterion.

### E-027 Diagnosis of round 1 by mechanism, from the saved reports (retained)

- **When, revision.** 29 November 2026, 00:06 UTC (`5f52992`). Nothing was run.
- **Failure mechanism.** Ten, M1 to M10 in `ROUND2_PLAN.md`. Of 819 scenarios, 66 were reported
  as changed between identical copies: 46 from timestamps recognised only in RFC 3339 (M1), 10
  from identifiers recognised only under three spellings (M2), 6 from requests written with the
  baseline's identifier (M3), 4 from values an installation computes for itself (M4). One
  mechanism caused every concealed fault (M5, E-022) and one every preflight miss (M6).
- **Hypothesis.** Not applicable to the diagnosis. It is where the hypotheses of E-028 come from.
- **Baseline.** E-025.
- **General solution.** Six engine items and a list of rig changes, each general and none
  naming an application, as the owner required: "Group findings by underlying mechanism, not
  application."
- **Success metrics.** Stated per item and in section 4 of the plan, before the work.
- **Adversarial tests.** Named per item in the plan.
- **Against the previous engine.** Not applicable.
- **Decision.** Approved by the owner on 29 November at 00:08 UTC, all six items.
- **Evidence.** `ROUND2_PLAN.md`, with the owner's message in its section 6.
- **What we would do differently.** Nothing in the method: it is the only step in this ledger
  that wrote down expected effects before the work. Its counts come from the saved reports by
  reading; nothing was rerun to check them.

### E-028 Round 2, items 1 to 6 (IMPLEMENTED, NOT MEASURED)

- **When, revision.** 29 November 2026, 00:12 to 00:29 UTC. Item 1 `6aab12c`, item 5 `25bcc7c`,
  item 2 `0837760`, item 3 `7bfbc5a`, item 4 `7e6d6e9` with `1af6ad4`, item 6 `781b38c`.
- **Failure mechanism.** M5, M6, M1, M2, M3 and M9 of E-027, in that order of items.
- **Hypothesis.** The plan's stated expectations, written before the work:
  - Item 1: "False positives: none. Detection: removes every concealment seen in round 1."
  - Item 2: "removes 46 of 66 changed scenarios (they become inconclusive with a proposal, then
    settled by accepted rules)", and unmasks the faults in those scenarios.
  - Item 3: "removes the remaining 10 of 66", and "converts masked faults into inconclusive
    until a key is declared, and into detected afterwards".
  - Item 4: "removes 6 of 66", and those scenarios reach the success path once a key is accepted.
  - Item 5: "H6: stops the four runs it missed."
  - Item 6: "Coverage only. It does not affect any hard criterion."
  - For the round (plan, section 4): H1 and H6 "have identified single causes with direct
    fixes"; S1 "is likely to be met only where M4 is absent"; S2 "will not be met on an
    application dominated by M4"; S3 "will improve where false changes disappear"; S4 "will
    remain a documented limitation on applications whose item addresses need more than R6".
- **Baseline.** E-025, round 1 at `engine-freeze-1`.
- **General solution.** As committed, which is not in every case as planned. Item 1 switches
  three rule kinds off instead of replacing `volatile` by a format-class rule (E-022). Item 3
  pairs a second identifier on evidence seen in two requests, with no rule and no approval.
- **Success metrics.** The criteria, thresholds and denominators of `ENGINE_QUALITY.md` sections
  3 and 7, unchanged, and the five further reports the owner asked for (section 9.3 there).
- **Adversarial tests.** 24 tests added, all passing at `781b38c`: `tests/rules.rs` (7),
  `tests/preflight.rs` (3 added), `tests/identity.rs` (9 added), 5 unit tests. Item 3 has unit
  tests only and no test that runs a comparison. `7e6d6e9` does not compile its own tests;
  `1af6ad4` repairs it 74 seconds later.
- **Against the previous engine.** **None. Nothing has been measured.** No evaluation, internal
  benchmark or regression check has run on these commits. The one thing done is a replay of
  saved round 1 answers through the engine at `781b38c`, with no request sent: one Grocy read is
  now `rule_needed` instead of changed; Mailpit's `/messages` is now `identity_unresolved` with
  no key proposed; and of 22 operations classed as "made-up path value", none becomes a
  successful read by default (13 replayed, the rest by reading).
- **Decision.** Open. It waits on E-open, then the internal benchmark, regression checks on
  exposed applications, a rehearsal of the rig, the freeze, and round 2, once.
- **Evidence.** `git log 5f52992..781b38c`; `ROUND2_PLAN.md` sections 2, 4 and 6. The six
  documentation files for the items are written and uncommitted.
- **What we would do differently.** 2,394 lines went in between 00:07 and 00:29 with no
  measurement between items, one commit that did not compile, and one item without a
  comparison-level test. "Each with its test first" (plan, section 5) is not established. An
  item is not finished when its tests pass; it is finished when the entry has a number in
  "against the previous engine".

### E-029 Adversarial review of the engine before the second freeze (COMPLETED; the freeze was called off)

- **When, revision.** 29 November 2026, 00:57 to 02:20 UTC, engine at `781b38c` (`main` at
  `71fb304`, which differs in documents only).
- **Failure mechanism.** Round 2's six items (E-028) were written in seventeen minutes and never
  reviewed. Whatever is wrong at a freeze is what the fresh applications measure, once.
- **Hypothesis.** Stated before the review, from a mapping pass that reproduced six defects: the
  items contain further defects that would fail a hard criterion, and finding them on synthetic
  servers costs less than finding them on applications that cannot be used twice.
- **Method.** Nine reviewers, one lens each (H1 through rules; H1 in the default configuration;
  H3 and request rewriting; H2; H4; H5; H6; item reads and generation; the command line). Every
  finding needed an executable reproduction against the binary at `781b38c`, on two synthetic
  servers on the loopback address. Findings were merged by root cause, and each of the forty most
  serious went to a separate skeptic instructed to refute it: re-run the reproduction, read the
  code, check the owner's texts for authorisation, and say whether the round as scripted would
  observe it.
- **Result.** 120 findings, 232 reproduction scripts, 95 distinct defects. Of the 40 examined by
  a skeptic: 38 confirmed, 2 confirmed in part, none refuted; 39 to be fixed before a freeze.
  After verification: 11 blockers, 21 high, 8 medium. 55 further findings (4 high, 36 medium, 15
  low) were not examined by a skeptic. Reviewers also recorded 110 things they tried to break and
  could not.
- **What it showed, by mechanism rather than by item.**
  1. *Correspondence by bare value.* Every identity pair is stored and applied as a value with
     no resource and no type (F05). After accepting the one key the engine itself proposed, an
     unrelated `?limit=17` was rewritten and an identical list of another resource was aligned
     one against two. Derived pairs (item 3) made a consistently wrong reference equal in the
     default configuration (F09, F10). A created identifier is paired wherever the two values
     meet, across JSON types (F01). With a key accepted, the candidate's own identifier in the
     keyed list is checked by nothing (F08).
  2. *Outcome by coincidence.* A time each environment stamps while answering gives `unchanged`
     when the two readings fall in the same tick and `inconclusive` or `changed` when they do
     not (F02): 2 to 5 of 83 scenarios unstable on the bundled example by the rig's own H4 rule.
     A member with a few random values is unchanged, changed or varying by sample (F39). One
     failed identity read turns inconclusive scenarios into changed ones (F38).
  3. *Success without substance.* A redirect from both sides (F14), an empty or non-JSON body
     where JSON is promised (F15), the same web page for every source but a description (F16)
     all count as matched success.
  4. *The credential check decides on status alone.* Any answer under 400 from a declared
     operation is "accepted": redirects, sign-in pages, a stand-in (F07). A single 401 is a
     rejection (F25, F26). The budget goes to operations that answer anyone (F27).
  5. *Redaction left to each producer.* The importer keeps credentials from query strings,
     unlisted headers and bodies under a comment saying they were left out (F11). Item 6 can put
     a secret into an address (F12). A secret issued in a workflow is in clear wherever a later
     step uses it (F13).
  6. *Defaults that conceal.* `parity init` writes active ignores for `$.requestId` and
     `$.timestamp` (F04), since the first commit.
  7. *Rules.* An accepted `clock` rule on a number hides a value moved by one (F03); a changed
     spelling of a time is not a change (F20); values settled inside lists are not attributed to
     a rule, the scenario is called observed equality and the rule is reported as possibly
     obsolete (F32, F33).
- **Several of these predate round 2.** F01, F04, F05's diff side, F14 and F02's RFC 3339 case
  were present at `engine-freeze-0` and `engine-freeze-1`: round 1 measured an engine that had
  them, on applications where they happened not to show or were not looked for (round 1 compared
  no writes from a description).
- **Comparison against the previous engine.** Not a change to the engine: a measurement of it.
  Round 1 reported H2, H3, H4 and H5 as met. This review reproduces violations of each on
  synthetic servers at that same revision or its successor. The lesson is about the instrument:
  six applications and thirty random faults each do not find what directed reviewers with
  synthetic servers find in ninety minutes.
- **Decision.** The freeze and round 2 are postponed. Retained as practice: a directed
  adversarial review with executable reproductions and independent refutation before every
  freeze. The reproductions become a committed suite (`tests/adversarial/`). Fixes follow by
  root mechanism, in two waves, each package verified independently, then a second review.
- **What we would do differently.** Review before spending round 1. Treat a remediation written
  in minutes as a hypothesis.
- **Evidence.** The 95 findings with their reproductions are being committed under
  `tests/adversarial/`; until then they are in `~/.cache/parity-night-2026-11-29/` on the
  owner's machine.

### E-030 A design panel for evidence-driven exploration (RETAINED as a plan; not yet measured)

- **When, revision.** 29 November 2026, about 01:20 to 01:50 UTC, engine read at `781b38c`.
- **Failure mechanism.** Generation is one-shot: every request value is chosen from the schema
  before any request is sent, and nothing reads a failed answer. Success of the valid request
  falls with path parameters: 104 of 144 operations with none, 70 of 152 with one, 8 of 55 with
  two or more, across four exposed applications. Harvesting a value for a path parameter is
  coupled to cross-environment identity, so where identifiers are per installation nothing is
  offered.
- **Hypothesis.** An architecture that keeps a model of operations after generation, gives each
  environment its own pool of observed values, and lets the baseline's answers alone decide
  where each input comes from, raises verified-executable reads substantially without
  fabricating success, and does so without touching the comparison engine.
- **Method.** Three independent designs from three angles (structure first; feedback first; the
  plan as the product), each attacked by an adversary, then one synthesis.
- **Result.** Each design had four fatal flaws by its adversary's count. Among them: a
  "required members only" body would have emptied a mailbox, because that application's bulk
  delete reads an empty body as "all"; a repair taken from the candidate's error message lets a
  regression shape the request it is judged by; a value read from one environment's error body
  would be sent to the other; a verdict from each side's own unpaired item compares two
  different resources. The synthesis keeps late-bound recipes backed by evidence, the baseline
  alone deciding, reads first, and a benchmark that cannot be scored by fabricated success. It
  also restates round 1: by its count 52 of the 78 parameterised operations counted successful
  were sent with a made-up type constant, and none of the 8 "successes" with two or more
  parameters was honest. That count is being re-derived independently in EX-1.
- **Rejected, with reasons** (kept so that they are not rebuilt): control probes as proof of a
  binding; any made-up identifier on a write; verdicts from each side's own unpaired item;
  repairs that copy a literal out of an error body; refinement driven by the candidate's
  answers; shrinking write bodies; singleton, unscoped and bulk writes by default; shared
  run-level fixtures by default; a committed file of environment facts; following links from
  answers; learnt policies, bandits and fitness search at a budget of a few hundred requests.
- **Decision.** Proceed in stages, each a ledger entry: EX-1 (own values for reads, measured
  outside the engine), EX-2 and EX-3 (created subjects, nesting), then after the second freeze
  EX-4 (recipes into the engine) and EX-5 (first contact on three untouched applications).
- **Evidence.** `research/exploration-architecture.md` and `research/panel/` on branch
  `research/explore`.

### EX-1 Own values for reads, measured outside the engine (NOT DECIDED; instruments retained)

- **When, revision.** 29 November 2026, 02:00 to 07:45 UTC, branch `research/explore`
  (`e6080ba`, then the follow-up to `bd86b78`). Previous engine: the binary built from `781b38c`.
  No container was started: the live applications were not measured.
- **Failure mechanism, hypothesis, stop condition.** As written before the work in
  `research/exploration-architecture.md`, stage EX-1.
- **What was built.** Outside `crates/`: an operation model, a reach predicate, per-environment
  pools of observed values, a read-only probe behind a guard (GET only, origin and base path, a
  request budget, no value of one environment in a request to the other), a per-operation ledger
  that checks provenance itself, and a synthetic suite with ground truth the explorer cannot
  read.
- **Round 1 restated from its saved reports** (nothing sent; re-derived independently by the
  verifier with no disagreement over 351 rows). Counted successful in round 1 against "as
  promised, with inputs that have a provenance": no path parameter 104 of 144 against 81; one
  parameter 70 of 152 against 23; two or more 8 of 55 against 0; all 182 of 351 against 104. Of
  78 parameterised successes, 48 were sent a type constant (the design panel had said 52). The
  follow-up tightened the predicate further: a saved report holds no control request, so by the
  final predicate none of the 104 is *verified*; they are "as promised, no control".
- **Probe against the previous engine, reads only.** Synthetic suite: 16 of 39 reachable reads
  verified before; 35 of 39 after by the specification's count in the first measurement
  (the implementer's headline of 38 counted three name-only bindings), and **34 of 39 (87.2%)
  after the follow-up made the predicate stricter: the hypothesis's nine in ten is not met on
  the synthetic suite.** With a fourth synthetic API of colliding small integers: 53 of 62.
  Fixtures: 34 to 38 of 54; every gain where the copies keep their own identifiers, none on the
  Shop example and none where identifiers are shared.
- **Adversarial tests.** The verifier broke the first benchmark: a stand-in answering 200 with
  an error envelope was counted verified; wrong bindings were accepted in the two strongest
  tiers when small integers collide; 14 of its 43 narrower protection removals failed no test.
  After the follow-up: verified on a stand-in 0 in 60 runs; wrong bindings in the strongest
  tiers 0 of 35; 71 protections removed once each, every removal fails a test.
- **What it showed that was not asked.** None of the four newly reached fixture reads has a
  correspondence today's rules accept: reaching an operation is not comparing it. The previous
  engine sent `GET /api/` when a list offered the identifier `..`.
- **Failed along the way** (kept): corroborating every slot against the operation's answer
  refused nested reads (a nested item's answer has its own identifier); accepting any earlier
  answer above an address as provenance credited the wrong collection; a hostile test that
  could not fail, found by the removal check; a measurement taken on a build with a protection
  removed, noticed because the next run showed one read fewer.
- **Decision.** Retain the instruments. The main clause (at least 9 of the 25 failing
  parameterised reads of Mailpit, Grocy and CTFd, at least 4 outside Mailpit's message list) is
  undecided until the live run, which is one command and has never run. The correspondence
  clause fired: created subjects (EX-2, EX-3) go ahead of further read binding.

### E-031 Fix wave 1: eight packages by root mechanism, and why it did not converge in one pass (IN PROGRESS)

- **When, revision.** 29 November 2026, from 02:40 UTC. Packages branched from `71fb304`.
- **Failure mechanism.** The 95 findings of E-029, grouped by cause: correspondence by bare
  value; created identifiers; the credential check; times and outcome stability; what counts
  as a success; secrets; the command line; and the reproductions as a committed record.
- **Hypothesis.** Fixing the mechanism of each group, tests first, with an independent verifier
  per package, yields a merged engine in which the reproductions no longer reproduce and
  nothing is worse than before.
- **Method.** One branch per package; an implementer; a verifier who rebuilt the branch, re-ran
  every reproduction and attacked the fix; a repair; a second verifier; a second repair; a third
  verifier. The reproductions were committed as `tests/adversarial/`.
- **Result so far.** The first verifiers found new defects introduced by the fixes in six of
  eight packages. After repair, the next verifiers again found blocking defects in created
  identifiers (outcomes that differ between identical runs where identifiers are random and
  their form varies), the credential check (its last repair stops working two-part credentials:
  that repair is **rejected**, the earlier head is kept), success classification (two
  environments answering everything with the same 404 pass when one request declares that
  status), identity (its last repair reopened one shape of a concealment) and time (identical
  copies reported changed in part of the runs when a value refreshes on its own schedule).
  Sound after verification: the adversarial record, the command line, secrets, and the CI and
  usage-ledger branch. Six packages are merged in `integration/wave-1`: 413 engine and CLI
  tests and the end-to-end suite pass there, and of their findings only one hand-written
  workflow case of F01 still reproduces.
- **What each round found was narrower than the last, and found the same way:** by running the
  same input through the main binary and the fixed one on shapes nobody had scripted.
- **Unsuccessful, recorded so that it is not rebuilt.**
  - *Time, first design:* deciding whether a time is "a clock reading" from whether it lies
    within the run and from asking both environments again 1.1 seconds later. Each repair moved
    the flip to another shape (period starts, expiries, derived times, local times without a
    zone) and the last made identical copies `changed` in 8 of 20 runs at a 2-second refresh.
    Discarded. Reworked on the merged tree under a simpler policy: two times written the same
    way within the allowance are never a change and are always reported the same way.
  - *Identity, automatic derived pairing* (round 2 item 3): removed; a consistently wrong
    reference was reported unchanged.
  - *Identity, acting on a guess about what a value refers to* (the last word of an address, a
    member's name): produced false changes on honest identical copies in three shapes. Being
    replaced by: "changed" needs certainty; a guess gives "unsettled" at most.
  - *Created identifiers, deciding by what a value looks like* (does this draw contain a
    digit): unstable by construction for random identifiers.
  - *Credential check, third repair:* 120 of 176 runs with working credentials stopped, against
    20 at the previous head and 64 on main.
- **Decision.** Keep the method, add the instrument it lacked: a permanent differential harness
  (old binary against new on generated synthetic APIs, with the absolute properties as oracles),
  under construction as `tests/differential/`. A repair is merged only when it is no worse than
  main on any generated shape, except where its finding requires the difference. `main` receives
  only verified branches.
- **What we would do differently.** Build the differential harness before the first fix, not
  after the third verification.

### E-032 Round 1's measurement repeated on its five applications, three engines (a regression check)

- **When, revision.** 29 November 2026, 05:21 to 08:30 UTC. Round 1's rig unchanged, 20
  identical runs, 30 fault draws, seed 7, Mailpit, Grocy, CTFd, Traccar, Planka. Engines:
  round 1 (`95de69f`, from its saved results), `781b38c` (round 2's six items), and
  `integration/wave-1` with six fix packages (`36d52d6`, the same tree as `c649c8a`).
  **These applications are exposed: this is a before-and-after comparison, never validation.**
- **Hypothesis.** Round 2's items improve precision and remove the concealments of round 1 on
  the applications they were diagnosed from; the fix packages, which mostly concern writes,
  secrets, redirects and defaults, change little on five applications compared read-only.
- **Result** (round 1, then `781b38c`, then the merged packages with controls for two
  disturbed blocks). Injected faults detected: 77, 89, 89 of 116 (after accepting the proposed
  rules: 77, 93, 93). Concealed after accepting rules: 4, 0, 0. Planted at and beside rules,
  concealed: 17 of 68, 0 of 80, 0. Scenarios reported changed between identical copies: 66, 10,
  11 of 819. Inconclusive on the first run: 25, 93, 110 of 819 (19 of the last are Grocy
  answers with an empty body, no longer counted a success). Runs with rejected credentials
  stopped: 5, 9, 9 of 9; with working credentials stopped: 0 of 200 each. Reads answered
  successfully: 73, 73, 71 of 132. Onboarding: 14 commands and 40 hand-written lines, unchanged.
- **What it showed.** No fault changed outcome between `781b38c` and the merged packages
  wherever the draws were comparable. What still reports a change after accepting everything
  proposed has no proposal: values an installation computes for itself, and three requests
  naming the baseline's identifier answered 404. Undetected faults are inconclusive for
  unpaired identity (Planka 14 of 24) or masked by those false changes (Mailpit). The terminal
  never prints the command that accepts a rule.
- **Disturbances, not the engine as far as established.** In the full run of the merged
  packages Planka's two copies came up sharing an identifier and whole runs failed to reach the
  servers (cause not established; not seen again in 150 runs); a partly merged tree showed one
  fresh identifier in a keyed list concealed after accepting the natural key, which is finding
  F08 seen on a real application; two CTFd scenarios alternated with a gateway error under a
  load average of 25 to 32.
- **Decision.** Keep as the standing regression check. The numbers that matter next are not
  moved by more fixes of this kind: they need pairing that can be confirmed (identity) and
  inputs with evidence (exploration).
- **Evidence.** `tests/acceptance/regression-round-1-apps/` on branch `work/measure`.

29 November recovery addendum: the six-package run contains a substituted CTFd control
and omitted or disturbed Planka observations. Its untouched counts were 80/98 default
detections, 90/110 after accepting rules and 2/110 concealed after rules. The substituted
89/116 and 93/116 were diagnostic recomputations. They do not establish acceptance or form
an independent comparison. The five-application baseline on main remains 89/116 default
and 93/116 after approved rules, with 10/819 false-positive scenarios, 0/116 concealed
after rules, 9/9 invalid-credential runs stopped and unchanged onboarding.

### E-033 Differential harness recovery and evidence gates (IN PROGRESS)

- **When, revision.** 29 November 2026. The recovered harness is `e3507dc`, based on
  `integration/wave-1` at `d627790`. It is assessed independently of those engine changes.
- **Failure mechanism.** A run can lose observations to the machine and still return the
  successful differential exit code. A saved result identifies binaries by path, version
  and modification time, which do not identify the bytes that were compared.
- **Hypothesis.** Exiting with an infrastructure error when observations are lost, and
  recording a content digest for each binary, makes the result suitable as a repeatable
  pre-verification check on the selected synthetic cases.
- **Checks.** The recovered harness and the amendment run the same instrument tests. Add a
  stub that repeatedly reports loopback exhaustion and require a non-verdict with the
  original run counts visible. Record the binary SHA-256 and compare independently built
  candidates using the same seed and case selection. Run a same-binary control using two
  paths. Record load and contamination. Keep all absolute violations visible.
- **Early evidence.** The host-loss stub, the no-setup stub and the missing-exchange stub
  reproduce false successes in the recovered version. They now return exit 2. Independent
  review found that a changed auxiliary request could be credited as detection, and that an
  earlier baseline probe could cancel a fault. The fixture now links the compared candidate
  and baseline exchanges by receipts. A same-binary control at `b0c329e`, seed 20261129,
  48 cases, five runs per binary plus confirmation, completed 856 comparisons. Neither side
  was confirmed worse, and no observation was discarded. The ten-core host's load average
  was 4.70/6.48/5.63 at the start and 4.88/6.27/5.60 at the end.
- **Comparative evidence.** The four generated comparisons ran serially, one case at a
  time, on the native ten-core host. All preserved their full planned case sets and
  discarded zero runs. Start and end one-minute load values were between 4.70 and 8.05.
  The local JSON reports retain the seed, case numbers, run budgets, binary SHA-256 and
  observed load. The case counts and engine results were:

  | Old and new | Cases | Comparisons | Confirmed worse | Confirmed better |
  |---|---:|---:|---:|---:|
  | Two paths to the bytes of `b0c329e` | 48 | 856 | 0 | 0 |
  | `d627790` → `16c7c02`, success | 96 | 1,608 | 0 | 6 |
  | `d627790` → `0ec4061`, epoch-millisecond shifts | 24 | 706 | 3 | 0 |
  | `3fd0413` → `0cb9413`, mixed identifiers | 48 | 984 | 0 | 0 |

  The success result left one inherited absolute hollow pass, case 95. Both engines
  credited an undeclared empty 200 response to a write. The earlier preflight also
  could not establish the credentials in that case. The time rework masked two
  previously detected faults after rules, cases 1 and 8. The created-ID change fixed
  the fixed and affixed mixed-identifier reproductions. Independent verification
  found that a genuine decimal change can become inconclusive when its digits coincide
  with two created identifiers. A shared text identifier can still produce the old
  classification flip. Neither of those controls was generated by the 48 cases.
- **Decision.** Retain the differential instrument. All 61 instrument tests passed. Keep the time and created-ID changes
  separate pending resolution of their independent findings. The engine benchmark is
  synthetic and leaves the original acceptance denominators unchanged.
- **Artifacts.** Full JSON and text in the recovery evidence bundle. The instrument
  revision used in the table is `aae3ebd`.

29 November follow-up: `cd10ed6` against `16c7c02` completed 1,707 comparisons over the
same 96 cases with zero discarded runs, no confirmed regressions and two confirmed improved
cases. The single absolute hollow pass disappeared in the sampled cases. Independent CLI
checks covered three empty undeclared success responses and seven controls. The patch is
staged on `integration/wave-1-success` with the earlier success repair. The initial recovery
harness and CI check are on main. The engine remains at its previous revision on main.

### E-034 Exploration and provenance (REMEASURED ON FIXTURES)

- **When, revisions.** 29 November 2026, `bd86b78` with the same release binary of
  `781b38c`. Allocation experiment `510c693` on `research/ex1-provenance-recovery`.
- **Verification of EX-1.** Loopback remeasurement again found 16 to 34 of 39 original
  synthetic reads, 29 to 53 of 62 with the collision fixture, and 34 to 38 of 54 internal
  fixture reads. The probe credited 0 of 60 stand-in runs. The original 90% threshold was
  missed. The original probe test suite passed 110 tests; the new research test raised
  this to 111.
- **Failure mechanism.** An item response can corroborate its list's public keys even when
  neither refers to the same stored revision. Two paired-world experiments produced
  identical transcripts, ten exchanges per world. In each archived world EX-1 credited
  one wrong binding and one ineligible read. The false certifications used both the
  same-path and related-name routes.
- **Decision.** Keep the results as evidence of endpoint reach. Require verifiable
  relationship provenance before treating those inputs as a resource correspondence.
  Real-application measurement remains open.
- **Evidence.** `research/explore/PROVENANCE.md` on the experiment branch. Remeasurement
  logs are in `/private/tmp/parity-ex1-recovery.QRC8zp/results`.

### E-035 Expiry compared relative to its issuance (SYNTHETIC EXPERIMENT)

- **When, revision.** 29 November 2026, `7270e09` on `research/time-reference`.
- **Failure mechanism and hypothesis.** A one-second clock offset can produce the same
  expiry drift as a real one-second lifetime change. The issue time from the same
  issuance and clock can expose the changed lifetime.
- **Method and result.** Compare each candidate with a control at six fixed instants in
  one hour. The two candidate expiry traces were identical in 6/6 observations. The
  elapsed lifetime was 60 seconds throughout the control and clock-offset cases and
  61 seconds throughout the changed-lifetime case. Both tests passed.
- **Decision.** Keep the result as a limit of what expiry observations alone can establish.
  Test a same-issuance relationship before making any engine rule normalize these values.
  This is a ground-truth experiment separate from the candidate engine benchmark.
- **Evidence.** `node --test research/time/reference.test.mjs` on the experiment branch.

### E-036 Raw-equal references at the latest identity head (VERIFICATION FAILED)

- **When, revision.** 29 November 2026, `49f661cd184f`, on the synthetic members and loans
  API from the earlier review, with exact binary revision and hash recorded.
- **Method.** Change a member's referrer to a different member whose candidate identifier
  equals the original referrer's baseline identifier. Run keys alone and keys with an
  explicit reference. Repeat with the default nondeterminism check and with it off.
- **Result.** The default keys-only item read was `unchanged (verified)` despite the wrong
  reference. The identity warning did report the comparison by raw value. Configuring the
  explicit reference made the same item read `changed`.
- **Decision.** Keep this identity package outside integration. The raw-equal case is a known
  concealed regression when the role is undeclared.
- **Evidence.** `identity-reference/results.log` in the recovery evidence bundle.

### E-037 Mailpit exploration and reset qualification (EXPOSED APPLICATION)

- **When, revisions.** 29 November 2026, the native arm64 build of Mailpit v1.34.0 and the
  matching Round 1 Swagger. This is the previously exposed application with six synthetic
  messages. The native binary uses the same release as the original pinned OCI image.
- **EX-1.** Read coverage in the eleven nominated Mailpit operations rose from 0 to 4.
  All four added reads were bound through the message collection. Grocy and CTFd account
  for 14 other nominations and remain unmeasured. Both copies had six unread messages
  after the previous engine. The probe left one unread on the baseline and five on the
  candidate. HTTP GETs changed mailbox state. These results show reach and the need to
  validate the effects of a read before drawing comparison conclusions.
- **State experiment.** Two fresh seeded pairs ran 20 times each. Parity's native reset
  restored all six unread messages before every run in its block. Without reset, runs
  2 through 20 started with five unread messages after the initial read. Start and end observations matched each block's expected mailbox state in all 40 runs. Both blocks returned
  `inconclusive:identity_unresolved` on 20/20 runs, so the observed drift left the verdict
  unchanged in this workflow.
- **Decision.** Keep the native replay and its limits. This qualifies one reset method and
  measures a single drift workflow. The amended five-application regression check and
  acceptance remain pending.
- **Evidence.** Runner and all observations at `7969661` on `research/ex1-mailpit-native`.

### E-038 Managed admission parsing resource use (LOCAL MEASUREMENT)

- **When, revisions.** 29 November 2026, `8a1f167` and `a8c2d86` on
  `work/managed-admission-memory`.
- **Change.** Bound control-plane admission at 65,536 YAML lexemes and stop composition
  at the first error. Over-budget plans defer to the existing executor authority.
- **Method and result.** Four fresh processes, baseline/candidate/candidate/baseline,
  read the same valid 219,049-byte plan on arm64 Node 26.13.0 with a 64 MiB old-space
  ceiling. Mean peak process RSS declined by 18.1 MiB. The baseline parsed the plan
  and the candidate deferred it. Load averaged 5.90 at start and 5.75 at the end.
  Dispatch passed 72 tests. Real loopback executor and wire tests passed 38 with
  OpenSSL 3. TypeScript and an independent rerun of the three parsing boundary tests passed.
- **Decision.** Keep the admission candidate separate from managed-execution integration.
  The test measures process RSS and leaves Worker isolate use and executor alias expansion
  unmeasured. The YAML Composer diagnostic hook is dependency-specific and guarded.

### E-039 Model-assisted workflow planning with verified execution (INITIAL PILOT)

- **When, revisions.** 29 November 2026, experiment `48819e2` and frozen engine source
  `b0c329e`. Results and captured hypotheses are at `eb4c41f` on
  `research/ai-adaptive-exploration`.
- **Hypothesis.** A semantic planner that receives execution evidence can repair incomplete
  workflows. Comparing it with structural planning under the same feedback tests whether
  the model is responsible for any gains.
- **Method.** Six isolated synthetic cases across three business families. Fixed
  denominators of 24 operations and six planted regressions. An unchanged Rust engine
  runs approved scenarios using an in-process transport. The compiler validates dependencies
  on two clean copies, checks subject and side-local provenance, and hashes the recipe.
  Model proposals carry no comparison authority. Synthetic credential and instruction
  values were excluded from the model input.
- **Result.** Existing deterministic exploration, static model, adaptive model and
  structural feedback reached 6, 20, 24 and 24 of 24 operations. The same arms produced
  0, 4, 6 and 6 complete workflows, and detected 0, 4, 6 and 6 of six faults. The two
  feedback arms selected the same six recipe hashes. The static and adaptive arms each
  made 12 calls. Static used 152,251 input and 1,540 output tokens in 70.6 seconds.
  Adaptive used 152,713 input and 1,550 output tokens in 68.7 seconds. The structural
  feedback arm took 0.198 seconds. No mode required manual edits during the pilot.
- **Independent checks.** All 24 case/arm records reproduced offline. A wrong-project
  response with successful statuses failed proof. An approved billing workflow caught
  the business change. Unauthorized writes and modified recipes were rejected.
- **Decision.** Retain the isolated hybrid architecture and record the feedback gain.
  The current fixtures share a four-step structure and expose compatible field descriptions.
  Evidence of model advantage, stronger structural baselines and trials on unfamiliar
  applications remain open.
- **Evidence.** [Pilot results and captured hypotheses](https://github.com/x1991labs/parity/blob/eb4c41f/research/adaptive/RESULTS.md).

### E-040 Native held-out exploration and targeted model escalation (MEASURED)

- **When, revisions.** 29 November 2026, 16:22–16:27 UTC. Pilot tag
  `research/adaptive-pilot-2026-11-29` at `eb4c41f`. The held-out protocol
  and implementation were locked at `9f8c722`. Native measurements and fresh
  recipe replays are at `3683bd2` on `research/adaptive-heldout`. The
  comparison binary was built from `b0c329e`.
- **Design.** Five planning arms on pinned releases of Memos, PocketBase and
  etcd. Three documentation variants per native application. Nine cases, 33
  operation-stage opportunities. Fresh disposable instances and a separate
  witness for subject identity and state transitions. No planner tuning after
  registration. The round-two acceptance reserve stayed untouched.
- **Result.** Deterministic, static model, adaptive model, structural feedback,
  and structure-first escalation reached 12, 31, 31, 24, and 20 paired HTTP
  stages. They proved 0, 6, 6, 2, and 2 workflows and detected 0, 4, 4, 2,
  and 2 qualified exact readback overlays. Both model arms produced identical
  first and second proposals in all cells. Each produced two proved Memos
  workflows that still had generated-name differences in clean Rust
  comparisons.
- **Escalation tradeoff.** The hybrid used 25,115 metered tokens and 14.78 s
  wall time against 229,175 and 121.19 s for adaptive. It missed the workflow
  comparability threshold by completing four fewer cases, a 44.4 percentage
  point gap. It escalated twice and recovered the sparse PocketBase case once.
  On the two PocketBase cells both completed, it used 75.4% fewer tokens,
  77.4% less wall time, and 16.3% less Rust time.
- **Independent controls.** Replayed three known wrong bindings with paired
  expected HTTP statuses. The business witness rejected all three. The
  PocketBase and etcd negative controls returned Rust exit zero because the
  two sides made the same mistake. Fourteen offline tests passed. The
  comparator and production engine were kept at their pinned revisions.
- **Interpretation.** The held-out policies see authored catalog slices and
  wire envelopes. The native releases provide real state and constraints.
  The state witness identified gaps in both binding-only escalation and
  status-and-alias feedback. The experiment measured single readback overlays.
  It did not estimate general onboarding or upstream regression rates.
- **Evidence.** [Protocol, measurements, and compiled replays](https://github.com/x1991labs/parity/blob/3683bd2/research/adaptive/heldout/RESULTS.md).

## Standing lessons

Each is backed by the entries named. They are what the entries show. Where the owner has made
one of them a rule, the rule is in `agents/RULES.md` or `ENGINE_QUALITY.md` and governs.

1. **One clean run proves nothing about false positives.** Two defects appeared in about one
   run in fifty or only on CI. Compare identical pairs repeatedly. (E-003, E-004)
2. **Only first contact is evidence.** Numbers from an application the engine was changed for
   flatter it; both serious false assurances were found by untouched applications within hours.
   (E-008, E-012, E-014, E-019)
3. **Whatever makes two different values equal can hide a regression that produces another
   value of the same kind.** Content pairing and creation times passed their own tests,
   `volatile` passed a rehearsal, and each concealed a planted fault. (E-012, E-013, E-022)
4. **A documented concealment is still a concealment.** The test of a default is whether a
   fault planted at its own location is still seen. (E-013, E-022)
5. **A 200 is not a success.** Web pages were counted as coverage once, and by one pass's
   reproduction empty bodies still are. (E-014, E-015, E-open)
6. **Close the class, not the instance.** Pairing was narrowed to exclude a single object,
   and `volatile` to exclude a list; each time the next instance was left to an evaluation to
   find. (E-019, E-022, E-023)
7. **A change to how requests are addressed or generated is rerun on every exposed application
   before it is kept.** One fix emptied a whole comparison, and its repair has still not been
   rerun on the application that showed it. (E-015, E-020)
8. **Write the hypothesis and the metric before the work.** Almost no entry before E-021 has
   either. The criteria fixed before round 1 and the expectations written into the round 2 plan
   are what made those results impossible to argue with. (E-021, E-025, E-027, E-028)
9. **Tests passing is not a measurement.** 24 new tests pass, and the passes that looked for
   defects on 29 November reproduced five in the engine, three of them in the new items.
   (E-026, E-028, E-open)
10. **The rig fails too.** A full disk, a rate limit, an emptied script, a stale binary and an
    unrehearsed last-minute change each cost or endangered a result. Rehearse the exact rig, and
    discard a failed pass whole. (E-017, E-018, E-024, E-025)
11. **Fault volume is met by drawing more, never by counting less, and inconclusive is not
    detection.** Count detected, inconclusive, masked and concealed apart, over what the rig
    did. (E-018, E-025)
12. **Keep the raw output with its revision.** Three early results cannot be rerun against,
    because only their summaries were kept. (E-001, E-008, E-009)

## Open research questions

From the assessment of the engine's architecture on 29 November 2026, at `781b38c`. The
measurements are from the saved round 1 reports, which keep the bodies of changed and
inconclusive scenarios only, so causes were assigned from the status, the address sent, the
description and neighbouring operations. Unleash's report is the only evidence about writes and
is not in the repository. These are questions, with what motivates them. They are not plans.

1. **Does generating every request before any is sent set a ceiling on what can be reached?**
   Every request value is chosen when the sources are loaded. No code reads the body of a 4xx
   or 5xx answer, and nothing is tried again with another value. On the four round 1
   applications that serve a description (Unleash counted over all methods, the others over
   reads), the valid request of an operation was answered below 400 by both sides for 104 of
   144 operations with no path parameter.
2. **Why does success fall with each path parameter, and what would stop it?** 104 of 144 with
   none, 70 of 152 with one, 8 of 55 with two or more. Only one late-bound value exists: one
   path parameter, on a safe request, filled from a list read beforehand. Of 22 operations whose
   path parameter was filled with a made-up value, round 2 item 6 turns none into a successful
   read by default.
3. **Would a graph of operations and resources make creating requests succeed?** There is none:
   dependencies are inferred per operation from path shape and member names, flattened into each
   scenario, and dropped. On Unleash 77 scenarios had setup steps and the setup failed in 60.
   The valid write succeeded for 35 of 129 operations: 19 of 44 with no path parameter, 15 of
   47 with one, 1 of 38 with two or more.
4. **Can exploring an environment be separated from pairing it with the other one?** A value
   read from a list is offered to a later request only if its resource is established in both
   environments. Where each installation generates its own identifiers, nothing is offered
   without a declared key: by replay, all 7 of Mailpit's item reads that item 6 now ties to a
   list are still sent with a made-up identifier and answered 404. (A second cause there: a
   list answer with two array members is not recognised as a list.) Exploration needs each
   environment's own value; comparison needs correspondence; today the second blocks the first.
5. **How much of what fails could be repaired from what the application says?** The error
   bodies carry the constraint: a project that "does not exist", a value that "must be a valid
   email", a content type that was not provided. Nothing reads them, and the reports keep 43 of
   259 such bodies on Unleash.
