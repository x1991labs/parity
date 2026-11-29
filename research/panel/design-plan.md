# The plan as the product: evidence-verified exploration that writes a committed, replayable exploration plan

Exploration should produce a reviewed, committed artefact, not a side effect of one run. A separate, budgeted explore phase builds an operation-and-resource graph from the description or recordings, treats every relationship as a hypothesis, and keeps only those a request confirmed: a value read from that environment's own response was accepted where a made-up control was refused. The result is parity.plan.yaml: per operation a recipe of value sources (never values), its prerequisites, per-environment verification evidence, or the reason it is blocked. Compare replays the plan and sends nothing else. The baseline is searched; the candidate is only verified. Identity stops gating what is sent and decides only how deeply answers are compared.

## Architecture
## 0. Shape of the change

Four artefacts, one job each: `parity.yaml` is intent (a person writes it), `parity.plan.yaml` is findings (`parity explore` writes it; committed; reviewed as a diff), `parity.rules.yaml` is approvals (unchanged), `.parity/report.json` is results. The second does not exist today: what generation infers lives in private `OperationPlan`/`Plans` (`sources/openapi.rs:758`, `:1064`) dropped when `generate` returns (`:1426-1772`); what the pre-pass learns lives in `IdentityMap` for one run (`identity.rs:394-403`).

Structural limits replaced, not patched: one-shot generation; no surviving operation model; harvesting gated by cross-environment identity (`identity.rs:1429-1458`, `runner.rs:1156-1193`); prerequisites created per scenario (`openapi.rs:1118-1238`); success judged by status alone (`runner.rs:1466-1502`).

Read-only grounding I ran on the saved round-1 data (script and output: `/tmp/parity-design/producers.mjs`, `/tmp/parity-design/producers.json`; nothing was sent): of the 82 one-parameter operations whose valid request failed, 48 have a list operation in the description whose item schema names the parameter, 15 have a list whose schema does not name it, 1 has only a create, 18 have nothing structural. Of the 47 failing with two or more: 4 / 18 / 6 / 19. On Unleash every operation that was "never sent" because a setup create failed, except one, had a list it could have read instead.

## 1. What the plan contains (`parity.plan/v1`)

```yaml
schema: parity.plan/v1
explorer: { version: 0.2.0, revision: <commit> }
seed: 42
sources: [{ openapi: openapi.json, sha256: 9c1e..., operations: 17 }]   # content hashes
explored: { writes: none, budget: { requests: 300 }, used: { baseline: 61, candidate: 23 }, complete: true }
resources:
  message: { listed_by: GET /api/v1/messages, items: "$.messages[*]", key: ID,
             seen: { baseline: 12, candidate: 9 }, correspondence: none }
bindings:
  b-41c07a9e: { slot: "GET /api/v1/message/{ID} path.ID", from: message.ID, basis: path_and_name,
                evidence: { accepted: [200, 200], control: [404, 404] } }
  b-0d7e11f2: { slot: "GET /view/{ID}.html path.ID", from: message.ID, basis: same_parameter, evidence: {...} }
operations:
  GET /api/v1/message/{ID}: { state: verified, needs: [message], compare: status }
  GET /api/v1/message/{ID}/part/{PartID}: { state: blocked, reason: prerequisite_missing, slot: PartID }
  GET /api/v1/chaos: { state: blocked, reason: precondition }
assumptions:
  a-5b2a90c3: { kind: comparison_depth, about: message, status: shown }
```

Sections: **sources** (content hashes); **explored** (budget, spend, whether writes were authorised, whether it completed); **resources** (dependency-graph nodes: listing operation, item location, addressing member, parent, verified create and delete recipes, item counts per environment, correspondence class); **bindings** (operation-relationship edges: consumer slot, producer, basis, evidence as statuses); **operations** (the ledger: every discovered operation, `verified | unverified | blocked`, its needs, its recipe, comparison depth, or a reason from a closed list); **assumptions** (stable ids, `accepted | pending | rejected | shown`); **volatility** (P7).

Closed reason list: `prerequisite_missing(side)`, `no_value_source(slot)`, `precondition`, `credentials`, `not_the_operation`, `invalid_request(slot)`, `server_error`, `write_not_authorised`, `destructive_excluded`, `rate_limited`, `budget`, `unstable`, `new`.

Never in the plan: URLs, credentials, response values, error text. A harvested value is stored as a selector (`from: message.ID, select: min`) and re-read from each environment at run time. Literals appear only with provenance `description` or `user`. Raw evidence (each probe, status, body shape, redacted error text, decision) goes to `.parity/explore/<plan-hash>.jsonl`, which is already ignored (`.gitignore:6`).

## 2. Components (new `crates/parity-engine/src/explore/`, about 3,100 lines)

- `model.rs`: `ApiModel { operations: Vec<Operation> }`, `Operation { id, method, path_template, slots: Vec<Slot>, promises: Promise, origin: Openapi|Recording|Probe, secured }`, `Slot { at: Path|Query|Body(pointer)|Header, schema, required, role: Reference|Data }`. Built by the parsing half of `generate` and kept. Replaces `OperationPlan`.
- `promise.rs`: `answered_as_promised(op, observed)`: 2xx; where JSON is promised the body parses and is not empty (204 and declared-empty exempt); no page where none is promised. One predicate for explorer and runner. Replaces the status test in `classify_match` and the page check at `runner.rs:2480-2505`.
- `graph.rs`: `Producer { op, items: JsonPath, member }`, `Hypothesis { consumer, producer, basis, rank }`, `Binding { hypothesis, evidence, status }`, `ResourceType`.
- `recipe.rs`: `SlotValue = Literal{from: Example|Enum|Default|Const|User} | Generated | Unique | From{resource, member, select} | Created{step, pointer} | ErrorLiteral | Model`. **A `Reference` slot has no `Generated` variant**: with no evidence-backed source the request is not sent as a valid request.
- `context.rs`: `EnvContext<S: SideMarker>` owns variables, the resource pool (items, `owned` flag), a value index (digest to operation and path) and the budget. Phantom-typed by side, so handing a baseline value to the candidate's builder does not compile.
- `explorer.rs`, `feedback.rs`, `plan.rs` (serde, canonical writer sorted like `RuleFile::save` `rules.rs:311-323`, ids hashed like `rule_id` `rules.rs:262`), `replay.rs`.

## 3. Explore: the algorithm

Waves, deterministic. Within a wave requests may run concurrently; decisions are taken after the wave, in sorted operation order.

1. **Wave 0**: operations with no reference slot get the description's request (today's `Sampler`, `openapi.rs:288-431`). Each answer that passes `answered_as_promised` is scanned: every array of objects to depth 3 is a collection (any number of arrays, lifting `identity.rs:1012-1022`), at most 20 items; every scalar leaf is indexed.
2. **Hypothesise** producers for each unbound reference slot, in a fixed lexicographic rank with no tuned weights: (1) the GET at the path prefix, member named as the parameter; (2) same list, its identifier member when the parameter is identifier-named; (3) a producer already verified for the same parameter name under the same prefix; (4) name affinity (`featureName` against `features[*].name`; `environment` against the `environments` list: identifier member, then at most three string members in schema order); (5) value flow, for recordings: the recorded literal appears at that location; (6) a same-named member in any verified answer, nearest path first; (7) the description's non-empty enum values and examples, in order. Today's `collection_of`, `collection_for`, `referenced`, `singular`, `id_pointer` (`openapi.rs:958-1096`) survive only as generators of ranked hypotheses, never as decisions.
3. **Verify**: at most 4 candidates per slot. A candidate holds when the request passes `answered_as_promised` and a **control** (a seeded non-existent value of the same shape) is refused or answered with a different shape. An operation that answers the control the same way is `not_the_operation`.
4. **Feedback** from failures, a closed table with bounded actions: 404 leads to the next candidate; 400/422 whose JSON names a slot (`loc`, `path`, `field`, `param`, `pointer`, `instancePath`, keys under `errors`) leads to repair of that slot (add if missing, next entry of a fixed format table, or reclassify as a reference and hypothesise producers); 409 to regenerating unique members once; 415/406 to the declared media types then `application/json`; 401/403 stop (`credentials`); 429 honours Retry-After once and halves concurrency, a second stops exploring; 5xx gets one identical retry.
5. **Next wave**: operations whose reference slots are now all bound. Their answers feed the index (`PartID` from a verified message read). Fixpoint, depth 5, or budget.
6. **Candidate**: each verified recipe is replayed once with the candidate's own pool. **No search runs on the candidate**, so exploration cannot adapt around a regression. A recipe that verifies on the baseline only is recorded as such.
7. **Writes**, only where authorised (the gate at `runner.rs:1140-1154`, `config.rs:1305-1331`): **observe before create**. A type is created only when its pool is empty or a destructive consumer needs its own instance. The create's body starts with required members; free strings are unique by default (replacing `make_unique`'s five names, `openapi.rs:1101-1115`); the new item's addressing member is found by diffing the listing before and after (replacing the `$.id` guess). Parents first, in topological order. **PUT, PATCH and DELETE act only on resources the plan created.** Everything created is deleted in reverse order, on cancellation too.

Budgets: implicit first run 300 requests per environment and 45 s, reads only; `parity explore` 2,000 and 5 minutes; 40 creates; 20 requests per second local, 5 otherwise. Truncation is breadth-first and recorded as `budget`.

## 4. Compare replays the plan (attachment in `runner::run`)

At the seam `runner.rs:167-202`: state, preflight, then **prepare(plan)**: the plan's harvest reads once per side and the fixture creates, serially in plan order; the same answers feed `identity::Builder::observe`, replacing the 60-read heuristic of `discover_identity` (`runner.rs:850-970`). Then reads, writes (`:256-277`), fixture teardown.

`Scenario.bindings` (`scenario.rs:69-84`) becomes `needs: Vec<Need>`; `initial_vars` (`runner.rs:1790-1815`) resolves needs from that side's pool. `existing`, `existing_items`, `existing_for` leave `identity.rs`. The gate at `runner.rs:1156-1193` becomes "a need has no item on side X", giving `prerequisite_missing`. No probing, no alternative values, no feedback in compare. `Sampler`, `Variations` and `bound_operation` are kept: variations mutate one data slot of the verified recipe, so they inherit real references. The made-up path value survives only as an explicit negative variation expecting a client error.

## 5. Identity decides comparison depth, not sending

- `full`: every reference in the compared steps resolves to a resource with correspondence (shared identifiers, declared key or stated map, or created by the same plan step in both environments and paired as `Correlation` does at `runner.rs:2513-2551`).
- `status`: each environment's own, unpaired resource. Status and content type are compared; values are not. **The outcome is never `unchanged`**: `changed` on a status difference, otherwise `inconclusive` (identity unresolved, values not compared), counted as exercised. This keeps H1 intact.

With writes authorised, item reads target the plan-created pair and get `full` depth.

## 6. Staleness and CI

- Description hash changed: operations are diffed. New or changed ones are `new`; they still run with the description's request, labelled "not explored". Removed ones are dropped with a note.
- Data drift: a need unmet at replay gives `inconclusive / prerequisite_missing`, naming resource and side, never `changed`. The list read itself is still compared, so an emptied candidate list is reported there.
- `parity explore --refresh` re-verifies every recipe (one request pair each) and searches only for what is not verified; `--only PATTERN` narrows. Accepted assumptions whose subject hash is unchanged are kept; those whose evidence no longer holds return to `pending`.
- CI (`CI` set, or `--frozen`): never explores, never writes the plan, never accepts. Optional `policy.coverage.min_exercised` fails a run that exercised much less than the plan verified.
- The plan is keyed by role, not URL, and holds selectors, so a plan explored locally replays against CI's fresh containers.
- `config_fingerprint` (`runner.rs:93-107`) hashes source content and the plan hash instead of file names.

## 7. Commands and the first run

`parity compare` with no plan explores within the first-run budget, writes the plan, compares, prints ledger and review. `parity explore [--writes] [--refresh] [--only P] [--budget N] [--assist]`. `parity plan`, `plan show OP`, `plan why OP`, `plan diff`, `plan accept`. `parity init` (`parity-cli/src/init.rs:192-374`) keeps its role and then explores. `parity import` is unchanged. A managed explore is one executor job through the same `Transport`, with the plan as its versioned artefact.

Two minutes, with a description: discovery (total cap 10 s; `discover.rs:255-279` is sequential at 3 s per address and must become concurrent), explore at most 45 s, compare at most 60 s. Without one: `--curl/--har/--postman FILE`; recorded requests become operations; segments whose literal the baseline returned somewhere become reference slots; each observed path gets at most two parent GET probes. With neither, it says so and stops.

Review, one screen:

```
137 operations · 96 run successfully in both environments (48 before exploring)
41 do not yet: 12 need data that is not there · 10 switched off here · 6 need other credentials · ...
To confirm (2)                                          parity plan accept
 1 Create and delete test data in both (local) environments: 1 project, 1 feature, 1 segment. Unlocks 31.
 2 `latest` in GET /message/{ID} comes from the description's text, not from a response.
For information: 25 item reads are compared on status only (no key says which message is which): parity rules
```

Shown for confirmation: anything with an external effect (writes) or a value not backed by an executed response. Hidden behind `plan show` / `plan why`: every binding verified against a control. `parity plan accept` accepts exactly what was shown for that plan hash, refuses if the plan changed, refuses on CI. It never accepts anything that makes two values equal; that stays with `parity rules`.

## 8. What the report gains

An additive `coverage` object in `parity.report/v1` beside `Summary` (`report.rs:323-343`): discovered (by source); verified executable (per environment, from the plan); exercised in this run (compared in full, or on status only); unexercised, each with its reason and next action; prerequisites established (read or created and removed); plan hash and drift. Each request records the provenance of every bound value. `not_reached` in `parity-cli/src/propose.rs:73-89` is replaced by the ledger.

## 9. Kept as is

`diff.rs`, identity pairing and key proposals, `rules.rs`, `rng.rs`, `template.rs`, transport, preflight, state preparation, the nondeterminism replay, scenario ids (`openapi.rs:931`), `resolve_identifiers` (`runner.rs:1844-1900`) for hand-written scenarios.

## Determinism
**Explore is a function of (sources, config, seed, budget in requests, the answers received).** Operations are processed in sorted order, wave by wave; concurrency affects only when answers arrive, because decisions are taken after a wave completes. Candidate values come in a fixed rank order with fixed caps (4 per slot, 3 repairs per create, depth 5, 20 items per list). Random choices use `Rng::derive(seed, "explore\u{1f}<operation>\u{1f}<slot>\u{1f}<attempt>")` on the pinned generator (`rng.rs:22-32`), with literal-pinning tests like `stream_is_stable_forever`. No decision reads the clock. The time cap is a safety valve only: if it fires the plan is marked `complete: false`, so the deterministic budget is the request count.

**Selectors, not values.** `select: min` takes the item whose addressing member is smallest (by JSON type, then number or bytes) on the first page of the listing, so a server that reorders its list does not change the choice. With correspondence it is the smallest baseline identifier among established pairs and the candidate gets its counterpart.

**Stable identities.** Scenario ids stay `openapi:{METHOD path}#{label}`; bound values are recorded per run, never hashed into an id; difference fingerprints are unchanged. Plan entry ids are hashes of their subject (as `rule_id`, `rules.rs:262`) and the file is written in canonical order, so a diff of the plan is a diff of findings.

**What is stored.** Committed: `parity.plan.yaml` (structure, selectors, evidence as statuses and counts, reasons, assumptions; no values, URLs, credentials or error text). Local: `.parity/explore/<plan-hash>.jsonl` (every probe with its redacted answer shape and the decision) and, if assistance was used, the cached model answer whose hash the plan records. Per run: the report carries the plan hash, drift, and the provenance and (redacted) value of every bound slot.

**What a second run does.** A second `parity compare` checks source hashes, then replays: the plan's harvest reads, its fixture creates, the scenarios, teardown. It sends the same set of requests per side, apart from harvested values and the run nonce (`runner.rs:143`, pinnable with `--nonce`), and never probes. A second `parity explore` against unchanged environments writes a byte-identical plan. `--refresh` re-verifies each recipe once and searches only where something is not verified.

**Limits, stated.** The plan is deterministic only as far as the environments are. An operation that answers the same request differently is `unstable` and not counted as verified (verification needs the baseline success, the refused control, and the candidate replay to agree). Pagination is not followed, so `min` is the minimum of the first page. Replay verdicts still depend on live data, as any comparison does; the report shows which values were bound.

## Safety
**Cannot fabricate success.** One predicate, `answered_as_promised`, decides success in both phases: 2xx, and where JSON is promised a non-empty body that parses. This closes the empty-200 gap (Grocy: 19 scenarios, 3 operations) and subsumes the page check. Parameterised operations must also beat a control: a made-up value answered the same way makes the operation `not_the_operation`. So a stand-in answering `200 {}`, a page, an empty body, `[]`, or an echo verifies nothing. Each run replays up to five sentinel controls from the plan; a sentinel answered as a success downgrades that prefix group on that side. Coverage counts are sums over the closed state list; blocked and status-only are never in a success numerator. A run that exercised nothing still exits 4.

**Cannot conceal a regression.** The candidate is never searched, only verified with the baseline's recipe, so exploration cannot find a workaround for something the candidate broke. Status-only comparisons never yield `unchanged`. No exploration result makes two values equal: D1 is untouched and rules stay with `parity rules`. A need missing on one side is `prerequisite_missing(side)`, and the list read that shows it is still compared.

**Cannot invent identifiers.** `SlotValue` gives a reference slot no generated variant; with no evidence-backed source the valid request is not sent and the operation is `no_value_source`. Every bound value carries provenance from a closed enum and is shown in the report. Description examples are candidates that must verify like any other. Literals from model proposals stay `pending` and out of CI replay until accepted. (Error-literal extraction is a deferred idea; if built, such literals are treated the same way.)

**Cannot cross the two contexts.** `EnvContext<S>` is phantom-typed by side; request builders accept only their own side's context. What the joiner sees from each side is structural (statuses, shapes, counts), with value digests salted per side so they cannot be compared. Cross-environment value comparison remains only inside `identity.rs`, under its existing rules.

**Cannot mutate without authorisation.** Write probing passes the same gate as scenarios (`runner.rs:1140-1154`; local addresses by default, otherwise `allow_mutations` or the flag). The implicit first run is read-only. Additional rules: PUT, PATCH and DELETE only on resources the plan created (pre-existing ones are `destructive_excluded`); at most 40 creates per environment; reverse-order teardown that also runs on cancellation; leftovers are reported. `--read-only` forbids all of it.

**Cannot exceed a budget.** One `Budget` per side is charged at the single send point (`runner.rs:2149-2172`); exhaustion stops scheduling and is recorded as `budget`. Pacing is 20 requests per second local and 5 otherwise; a second 429 ends exploration with a partial plan.

**Untrusted input stays data.** Values from answers and descriptions reach only a percent-encoded path segment, a form-encoded query value or a JSON body member. Never the authority, the method, a header name, or any header value except content type from the description's list. `servers` never changes the destination. Error bodies are read by a closed set of structural extractors that identify which slot failed; their text is never interpreted. Links in answers are not followed.

## Expected gain
These are predictions for the four exposed applications, so they are regression checks, never validation. Ranges are wide where the outcome rests on one application's create succeeding. Baseline: valid request answered below 400 by both sides for 182 of 351 operations (104 of 144 with no path parameter, 70 of 152 with one, 8 of 55 with two or more). Three of Grocy's are empty answers, so the honest figure is 179.

| Failure class (operations) | Expected recovered | Why |
|---|---|---|
| Path parameter filled with a made-up value: 47 (Mailpit 9, Grocy 3, CTFd 10, Unleash reads 7, writes 18) | 20 to 34 | Read-only (P1, P2): 11 to 19 of the 29 reads. Mailpit 7 to 9 (7 have a schema-named list; `/view/{ID}` shares the parameter); Grocy 1 to 3 (needs enum fan-out first); CTFd 1 to 3 (`config_key` from `key`; 4 lists are empty); Unleash reads 2 to 4. With writes (P3, P4): Unleash writes 8 to 13 of 18 |
| A second path parameter: 40 (Mailpit 2, Grocy 1, Unleash reads 6, writes 31) | 13 to 28 | Nested harvest (P2) and graph-ordered creates (P4). Almost all hinge on creating one feature under an existing project on Unleash |
| Own request never sent because a setup create failed: 26 (Unleash reads 10, writes 16) | 12 to 22 | Observe before create: all but one had a list to read. Reads 6 to 9 of 10; writes 6 to 13 of 16 |
| Required query or body missing or invalid: 6 | 2 to 4 | Slot-level repair from the error body |
| Wrong content type (415): 5 | 1 to 5 | Bounded media-type retry; 2 also need a feature |
| Precondition or state: 23 | 0 | By design. Each is reported as `precondition` with evidence |
| Authentication: 16 | 0 | Reported once as "needs other credentials" |
| Other 5xx: 6 | 0 | Reported as a failure of the application |

Total: 48 to 93 of 169 failures, giving 230 to 275 of 351. By path parameters: none 106 to 111 of 144; one 101 to 122 of 152; two or more 23 to 42 of 55. Over operations not blocked by precondition, credentials or 5xx (306): 75% to 90%. The 90% target is reached only at the top of the range.

**Setup failures (Unleash, 60 of 77 scenarios).** Per-scenario setup is replaced by one pool. Matching the mechanisms in the kept bodies: tags 9 and segments 8 (409 collisions, fixed by unique values and one create per type), 2 with a made-up project, user-admin 8 (refused e-mail, format-table repair) and 2 (429, far fewer creates): 29 of 60 with a mechanism match, up to 45 if the `context` 500 (14) and addons 400 (10) are also collisions or repairable. Feedback 500 (3) and tokens 403 (2) are not expected to change.

**Read-only mode alone** (reads, 144 honest of 222): plus 18 to 32, so 162 to 176 of 222.

**Scenario level.** Variations inherit bound references, so the 78 "made-up path value" and 24 "second parameter" scenarios on Mailpit, Grocy and CTFd follow their operations.

**False successes.** Grocy's 19 empty-answer scenarios stop counting at P0 (30 to 27), and the three operations return honestly through enum fan-out in P2.

**No description.** Planka-shaped requests written with the baseline's identifiers (6 of 11 in round 1; not sent after round 2 item 4 without a key) become exercised at status depth, and at full depth once a key is declared.

**What it will not recover.**
- Features switched off, modes not enabled, missing hardware or external services (23).
- Credentials of another kind (16).
- Operations the application fails on (6).
- Parameters that are not resources and have no enum, example or observed source (CTFd `column`, 3; Grocy `fileName`) without assistance or a user value.
- Empty collections where writes are not authorised or the create needs multipart.
- Pagination; non-JSON bodies; workflows longer than create, act, read, delete.
- M4 (values an installation computes for itself) and M8 beyond what plan-created pairs give.
- A description that is wrong.

**A cost to state up front.** Newly reached routes enter the fault denominator. Where they are compared at status depth, a fault inside a value is inconclusive, so S3 can fall while coverage rises, unless the pair was created by the plan.

## Experiments
[
 {
  "id": "P0",
  "failure_mechanism": "An empty 200 where JSON is promised counts as success (Grocy: 19 of 98 unchanged-on-success scenarios; 3 operations). Two environments both answering a page pass with exit 0 (usability E3). No per-operation record exists, so coverage is something only the rig derives.",
  "hypothesis": "One success predicate plus a per-operation ledger makes coverage a reported fact that neither an empty body nor a page can inflate, without reclassifying any true success.",
  "baseline": "Engine at 781b38c (re-baseline at engine-freeze-2 once tagged). (a) Replay of the saved round-1 reports through an in-memory transport, promoting the scratch probe at /tmp/parity-handover/engine-architecture/probe into crates/parity-engine/tests/support. (b) Internal fixtures with node scripts/measure-discovery.mjs, 10 repeats. (c) A new seeded 'maze' generator of in-process APIs with known ground truth (Scripted transport pattern, crates/parity-engine/tests/runner.rs:17-80): nesting 1 to 4, per-installation identifiers, parameter names that differ from member names, an empty first enum value, wrappers with two arrays, unique constraints, references by name, 415, e-mail validation, switched-off features, a catch-all page, an empty-200 handler. All later experiments reuse (c).",
  "change": "explore/promise.rs with answered_as_promised, used by classify_match (runner.rs:1466-1502) in place of the status test and the page check (2480-2505). An additive coverage object in the report with the closed reason list. The parsing half of generate returns a public ApiModel (no request changes). The ledger is dumped to .parity/plan.json.",
  "metrics": "Operations by state per application. Grocy: 19 scenarios and 3 operations leave 'success' (30 to 27). Stand-in runs: 0 unchanged-on-success. Fixtures: 0 scenarios that were truly successful reclassified. Requests sent: unchanged against the previous engine.",
  "adversarial_tests": "Candidate, and both sides, replaced by stand-ins answering everything with 200 {}, a page, an empty body as text/html and as application/json, 204, 200 [], and 200 with an error object: no scenario unchanged on success, exit 4. Ledger property test: the states sum to discovered and no operation is in two classes. Remove the predicate by hand and confirm the stand-in tests fail (ledger practice E-026).",
  "stop_condition": "Discard or revise the predicate if any fixture operation that returns a legitimate empty 2xx (204, a declared empty body) is reclassified, or if a stand-in still yields a success. Retain otherwise.",
  "size": "4 files (explore/promise.rs, explore/model.rs, runner.rs, report.rs) plus the test support; about 450 new lines; 1.5 days, plus 1.5 days for the maze generator."
 },
 {
  "id": "P1",
  "failure_mechanism": "A value read from a list is offered to an item request only if the resource is established in both environments (identity.rs:1429-1458; runner.rs:1156-1193). With per-installation identifiers nothing is offered: by replay all 7 Mailpit item reads still go out as /message/string and get 404.",
  "hypothesis": "Giving each environment its own item, and letting correspondence decide only the comparison depth, turns one-parameter item reads into exercised operations without any pairing: at least 5 of Mailpit's 9, and the 6 Planka-shaped scenarios move from not sent to exercised.",
  "baseline": "781b38c. One-parameter reads: Mailpit 0 of 9, Grocy 12 of 21 (11 honest), CTFd 22 of 37, Unleash reads 21 of 38. Maze suite, class 'per-installation identifiers, parameter named as the member'. Live regression check on Mailpit with the round-1 rig target.",
  "change": "EnvContext<S> with a per-side pool filled from the pre-pass answers. Scenario.bindings becomes needs; initial_vars resolves from the side's pool; select: min. A comparison-depth flag: full with correspondence, otherwise status, whose outcome is changed or inconclusive, never unchanged. existing_for leaves identity.rs. Structural matching stays as round 2 item 6 left it.",
  "metrics": "Operations whose valid request is answered as promised by both sides, per application, against P0. Scenarios by depth. False changes over 20 identical runs. Requests per run.",
  "adversarial_tests": "Mazes with disjoint identifier spaces (b-..., c-...): an audit transport asserts no baseline value reaches the candidate and the reverse, replays and teardown included. A compile-fail test for the phantom-typed context. Integer identifiers 1..n naming different resources on each side: a value difference is inconclusive, neither unchanged nor changed. Baseline list with 3 items, candidate with 0: the candidate request is not sent, reason prerequisite_missing(candidate). Faults in status, in a value and in a removed member on a status-depth scenario: the first is changed, the others inconclusive, none unchanged.",
  "stop_condition": "Discard if any identical-pair run reports a change that did not exist before, or if any fault is reported unchanged at status depth. Revise if fewer than 5 Mailpit operations are exercised (then the binding step, not the decoupling, is the limit: go to P2).",
  "size": "5 files (explore/context.rs, scenario.rs, runner.rs, identity.rs, diff call site); about 500 lines; 2 to 3 days."
 },
 {
  "id": "P1b",
  "failure_mechanism": "At status depth a fault that removes a member or changes a type inside an unpaired resource is inconclusive (the cost of M8: Planka, 14 of 24 faults inconclusive).",
  "hypothesis": "Shape invariants taken from three of the baseline's own items (a member present in all, one type at a path in all) and tested on three candidate items detect removed members and type changes with no false change between identical copies.",
  "baseline": "P1 on the maze suite and Mailpit: counts of faults detected, inconclusive and concealed at status depth; false changes over 20 identical runs.",
  "change": "For status-depth scenarios only, read the three smallest items per side; report a difference as changed only when all candidate samples violate something all baseline samples satisfy; anything else stays inconclusive.",
  "metrics": "Faults detected, inconclusive, masked and concealed on status-depth scenarios, before and after. False changes in 20 identical runs. Extra requests.",
  "adversarial_tests": "Collections whose items legitimately differ in optional members, nullable members and polymorphic types: no change reported. A member removed on the candidate from every item: reported. A member removed from one item only: inconclusive. Planted faults at and beside every invariant: none unchanged.",
  "stop_condition": "Discard on any false change in identical runs or any concealed fault. Retain only if it moves at least a third of previously inconclusive structural faults to detected on the mazes.",
  "size": "2 files; about 250 lines; 2 days. Independent of everything after P1."
 },
 {
  "id": "P2",
  "failure_mechanism": "The item address must look like its list's and the parameter must be named as the member. Only enum[0] is tried (Grocy's begins with an empty string). A list answer with two arrays is not a list. Nothing is harvested from an item read. Of 129 failing parameterised operations, 33 have a list whose schema does not name the parameter and 37 have no structural producer.",
  "hypothesis": "Ranked hypotheses verified by a control probe bind reference slots that structure alone cannot, read-only: on the mazes at least 90% of ground-truth-reachable reads to depth 3; on the exposed applications 11 to 19 of the 29 'made-up value' reads and 6 to 9 of the 10 never-sent Unleash reads.",
  "baseline": "P1. Reads with path parameters failing: Mailpit 11, Grocy 10, CTFd 15, Unleash 24. Structural counts from /tmp/parity-design/producers.json. Maze recall and precision of bindings against ground truth.",
  "change": "explore/graph.rs and explorer.rs for safe methods only: waves, the seven-rank hypothesis order, at most 4 candidates per slot, the control probe, parameter classes, enum fan-out over non-empty values, harvest from any verified answer, collections at any array to depth 3. The baseline is searched; the candidate replays the recipe once. Output is the in-memory plan and its JSON dump.",
  "metrics": "Verified-executable reads per application over discovered reads. Maze recall and precision by depth. Probes per verified operation. Total requests against the budget. Bindings refuted. Operations per reason class.",
  "adversarial_tests": "An echo server and a 200-for-any-identifier server: 0 verified (control). A candidate that renames the identifier member or rejects the baseline's value format: the explorer does not search the candidate and the difference is reported. Harvested values containing ../, ?, #, CRLF, a full URL or 10 MB of text: the request stays on the configured origin as one encoded segment. Lists returned in random order: identical plan. Provenance audit over 200 seeded mazes: every reference value in every request was previously returned by the same side or is a description or user literal.",
  "stop_condition": "Discard the ranks below (3) if their refuted rate exceeds 80% on the mazes or they add under 5 points of recall. Revise if requests per verified operation exceed 6. Stop if maze precision is below 100% (a binding verified against a control that is nevertheless wrong means the control is not discriminating).",
  "size": "3 new files (graph.rs, explorer.rs, recipe.rs) plus openapi.rs hooks; about 1,200 lines; 4 days."
 },
 {
  "id": "P3",
  "failure_mechanism": "Every scenario creates its own prerequisites from the same example values. On Unleash setup failed in 60 of 77 scenarios (409 on tags and segments, 400 on a refused e-mail, a made-up project, 429), 26 operations were never sent, and the valid write worked for 35 of 129.",
  "hypothesis": "A shared pool that reads before it creates, creates once per type with values unique by default, and repairs a create from the slot its error names, establishes at least 4 of the 9 failing create types and recovers 12 to 22 of the 26 never-sent operations, and 3 to 9 of the 11 body and content-type failures.",
  "baseline": "P2. Unleash live regression check with writes, round-1 target: valid write 35 of 129; no-parameter writes 19 of 44; setups failing 60 of 77. Maze classes: unique constraint, reference by name, 415, e-mail validation.",
  "change": "Top-level resource types only. feedback.rs (the closed table), the fixture phase in run() between preflight and reads, the listing diff to find the created item's addressing member, owned-only PUT, PATCH and DELETE, reverse teardown. chain_for and create_steps are no longer called for planned operations.",
  "metrics": "Resource types established per environment over types needed. Operations never sent. Valid writes answered as promised. Creates and deletes sent. Resources left behind (must be 0). 429s received.",
  "adversarial_tests": "A maze with pre-existing resources and a DELETE: no PUT, PATCH or DELETE targets a pre-existing identifier, and server state after the run equals state before, including after cancellation mid-wave. A non-local address without the flag: 0 unsafe requests. An error body that carries instructions or a URL: only the structural extractors act. A server that returns 409 forever: at most 3 attempts. A 429 after N requests: exploration stops, the plan is partial, no retry storm.",
  "stop_condition": "Discard error-body repair (keep status-class feedback only) if the failing slot is identified in under a third of the 43 kept Unleash bodies and the maze cases. Discard unique-by-default if it breaks any fixture create that works today. Stop the experiment if any resource is left behind in any run.",
  "size": "4 files (feedback.rs, explorer.rs, runner.rs, recipe.rs); about 900 lines; 5 days."
 },
 {
  "id": "P4",
  "failure_mechanism": "Chaining covers only the first path parameter, to depth 3, by name shape. Two or more parameters: 8 of 55; Unleash writes 1 of 38. Forty operations fail for 'a second path parameter'.",
  "hypothesis": "Establishing resources parent-first from the graph (a child created under an existing or owned parent) makes nested operations reachable: maze recall at depth up to 4 of at least 85%; on the exposed applications 13 to 28 of the 40.",
  "baseline": "P3. Two-or-more class: Mailpit 0 of 2, Grocy 2 of 3 (0 honest), Unleash 6 of 50. Mazes at nesting 2 to 4.",
  "change": "Parent edges in ResourceType, topological establishment and teardown, child creates whose path references come from the pool, binding of second and later slots through the same hypothesis ranks.",
  "metrics": "Operations with two or more parameters answered as promised, reads and writes apart. Maze recall by depth. Creates per run. Explore time.",
  "adversarial_tests": "Cyclic references between types: terminates, both reported as unestablishable. A child whose create silently lands under another parent: the listing diff under the intended parent finds nothing and the type is not established. Depth 6: stops at 5 with reason budget. Teardown order violated by the server (parent delete refused while children exist): children first, nothing left behind.",
  "stop_condition": "Revise if maze recall at depth 3 is below 70%. Discard depth above 3 if it adds fewer than 2 operations per application for more than a third of the budget. If the Unleash result is at the bottom of the range while the mazes pass, record that one application's create decided it and do not tune against it.",
  "size": "2 files; about 450 lines; 3 days."
 },
 {
  "id": "P5",
  "failure_mechanism": "Nothing the engine works out survives a run or can be reviewed. config_fingerprint hashes source file names, not content (runner.rs:93-107). There is no single list of the assumptions a generated run made (usability step 4). CI cannot tell a hollow run from a healthy one except by exit 4.",
  "hypothesis": "A committed plan replayed without probing gives identical request sets and verdicts across runs, turns data and description drift into named, non-behavioural outcomes, and reduces review to a screen of at most 7 items.",
  "baseline": "P4 engine with the plan held in memory. H4-style stability on the fixtures (200 runs). Current first-run counts from the usability walk: 2 commands, 0 lines, 0.14 s, 83 scenarios.",
  "change": "plan.rs (canonical YAML, ids, diff), replay.rs, source-content and plan hashes in the fingerprint, staleness rules, --frozen under CI, policy.coverage.min_exercised, the CLI commands explore, plan, plan show, plan why, plan diff, plan accept, compare's implicit first-run explore, and the coverage section in the terminal, Markdown and HTML reports.",
  "metrics": "Plan bytes identical over 20 explores at concurrency 1, 8 and 32 with seeded latency jitter. Requests outside the plan during compare: 0. Unstable verdicts in 200 runs: 0. Machine time from two URLs to a first comparison on the fixtures, with and without a description, against 120 s. Items shown for confirmation and words on the review screen for each exposed application. Lines of the plan per 100 operations. Human time, when a person can be timed (tests/heldout/ONBOARDING-STUDY.md).",
  "adversarial_tests": "Delete a planned resource before a run: prerequisite_missing, never changed. Empty the candidate's list only: the list scenario reports the change and the item read is prerequisite_missing(candidate). Change one operation's schema: only that operation and its dependants become new. A plan edited by hand to name an unknown operation, another host or a raw value in a reference slot: refused at load. plan accept after the plan changed, or on CI: refused. The time cap firing mid-explore: complete: false and no change in which scenarios exist.",
  "stop_condition": "Revise the file format if a refresh on unchanged environments produces any diff. Revise the review if any exposed application shows more than 7 items to confirm. Discard committing the plan (keep it as a cache) only if byte stability cannot be reached.",
  "size": "Engine 2 files and CLI 3 files, plus render.rs; about 1,300 lines; 5 days."
 },
 {
  "id": "P6",
  "failure_mechanism": "Applications without a description did worst: scenarios came from 8 to 12 cURL commands written with one environment's identifiers, replayed one request at a time. Requests naming the baseline's identifier are not sent without a declared key.",
  "hypothesis": "Treating recorded requests as operations, turning a path segment into a reference slot when the baseline returned that literal somewhere, and probing at most two parent paths per request, exercises the recorded requests on both sides with each side's own identifiers and discovers their listing operations.",
  "baseline": "P5. The usability walk's cURL, HAR and Postman inputs (1, 3 and 4 scenarios). Round-1 figures: Traccar 12 scenarios, Planka 11 with 6 false changes at engine-freeze-1. Mazes served without a description, with a generated recording of 10 requests.",
  "change": "An ApiModel built from imports (import.rs keeps credential stripping), the value-flow hypothesis rank, parent GET probes with origin: probe kept only when answered as promised, and templating of identifier segments before any digest leaves the machine (closing the path-segment leak noted for parity propose).",
  "metrics": "Recorded requests exercised on both sides over requests recorded. Sibling operations discovered and verified. Requests carrying the other side's identifier: 0. Extra requests spent on parent probes.",
  "adversarial_tests": "A recording whose identifiers exist in neither environment: no_value_source, nothing sent with them. A parent path that answers a page or an empty 200: not counted as discovered. A segment that looks like an identifier but is a fixed route name: the control distinguishes it and it stays literal. A token recorded in a path: never templated into a digest, never printed.",
  "stop_condition": "Discard parent probing if under 1 in 4 probes yields a verified operation on the mazes. Revise if any recorded request that works today stops being sent.",
  "size": "3 files (model.rs, import.rs, explorer.rs); about 500 lines; 3 days."
 },
 {
  "id": "P7",
  "failure_mechanism": "Rule proposals depend on luck within one run: on the served-description path proposals appeared in runs 1, 2, 3, 4, 9 and 11 of 14, and after five accepted rules 9 scenarios were still inconclusive (usability E2). Evidence of variation is re-derived every run and then discarded.",
  "hypothesis": "Recording in the plan where each verified read varied across three baseline samples spaced at least a second apart makes the set of proposed rules identical from run to run and lets the review converge in one pass.",
  "baseline": "781b38c on the served-description walk: proposals per run over 14 runs, and inconclusive scenarios after accepting everything proposed (9 of 83).",
  "change": "During explore, two extra baseline samples of each verified read, spaced; a volatility section in the plan (operation, member path, how it varied: nothing about values). propose_rules (runner.rs:649-843) reads it as additional evidence. Verdicts are unchanged: a rule still needs approval and the per-run replay still runs.",
  "metrics": "Distinct proposal sets over 20 runs (target 1). Inconclusive scenarios after one accept pass. Explore requests added. Concealed faults at and beside every location a resulting rule covers (must stay 0).",
  "adversarial_tests": "A value that changes once an hour: not proposed from one explore, and nothing becomes equal. A value that varies in the baseline but is a real regression in the candidate (format changed): still reported under the accepted rule. A whole answer that varies: no proposal, as round 2 item 1 requires.",
  "stop_condition": "Discard if the proposal set still differs between runs, or if any planted fault becomes concealed. This touches adaptation, so it is retained only with the H1 planted-fault test passing.",
  "size": "3 files; about 300 lines; 2 days. Independent of P3, P4 and P6."
 },
 {
  "id": "P8",
  "failure_mechanism": "Some values have no executable source: prose says a parameter may be 'latest' (Mailpit); a parameter is a column name (CTFd, 3 operations); business workflows longer than create, act, read. The offline planner leaves these blocked. E-007 never measured a model's value.",
  "hypothesis": "A model given the description digest and the plan's blocked list (reasons and slot names, no values) proposes hypotheses of which enough survive probe verification to justify the cost: more verified operations and workflows than the offline planner given the same extra probe budget.",
  "baseline": "The offline plan at the P5 revision on a frozen application set, plus an ablation in which the offline planner spends the same extra probe budget on its lower-ranked candidates. Cost baseline: 0.",
  "change": "A HypothesisSource trait generalising Proposer (propose.rs:239-245) with Structural, Recorded and the existing external provider; parity explore --assist --allow-external; closed answer schema (binding, literal with a verbatim quote, workflow, edge case); mechanical validation; the same probes and budgets; the answer cached and its hash stored in the plan.",
  "metrics": "Additional verified-executable operations over discovered, and additional verified multi-step workflows, against both baselines. Hypotheses proposed, validated, verified, refuted. Extra probes. Tokens, cost and seconds per explore. All on applications the model work was not developed against.",
  "adversarial_tests": "A description whose summaries contain injected instructions: output still confined to the schema, operations outside the model and other hosts rejected. A recorded answer with invented identifiers or a quote that is not a substring of the digest: rejected before any request. A literal proposed for a write: not sent before acceptance. --show-request output scanned for credentials, header values, query strings, response values and identifier-like path segments: none. Replay and CI with the network to the provider blocked: unaffected.",
  "stop_condition": "Fix the thresholds before measuring. Proposed: retain only if it adds at least 5 verified operations per 100 discovered, or 2 verified workflows per application the offline planner lacks, at under $0.25 per explore with at most half its hypotheses refuted; otherwise discard and record it in the ledger.",
  "size": "2 engine files and 1 CLI file; about 500 lines; 3 days, plus one authorised paid call per application (decision row 48)."
 }
]

## Model assistance
**Where it attaches.** One seam: a `HypothesisSource` trait in `explore/`, generalising today's `Proposer` (`crates/parity-engine/src/propose.rs:239-245`). Implementations: `Structural` (offline, the default, always on), `Recorded` (a saved answer) and the existing external provider. It is called only by `parity explore --assist --allow-external`. Never by `compare`, never in CI, never in replay.

**What it receives.** The description digest as built today (`propose.rs:161-233`: methods, paths, summaries, parameter and body schemas, with examples stripped unless `--examples`), plus plan state without values: for each blocked operation its reason class and the slot at fault; the resource graph as names (listing operations and member names). `--show-request` prints exactly what would leave.

**What it never receives.** Credentials, header values, query strings, environment URLs, response values, error text. A known leak is closed first: identifier-like path segments of imported requests, which today go verbatim, are templated before any digest is built (P6).

**What comes back.** Hypotheses in a closed schema: a binding (consumer slot, producer operation, JSON path), a literal (slot, value, and a quote that must be a verbatim substring of the digest), a workflow (steps naming modelled operations), an edge case. Each is validated mechanically, as `review` does today (`propose.rs:947-1008`): every operation exists, paths parse, quotes are found, literals are short and of a plain character set, at most 50 in total.

**What happens to them.** They join the same queue as offline hypotheses and are tested by the same probes under the same budgets, mutation gate and control check. A binding that verifies is evidence-backed like any other. A literal or a workflow enters the plan with provenance `model` and status `pending`: shown in the review, excluded from CI replay until accepted, and for writes not sent at all before acceptance. The model executes nothing, has no tools, decides no verdict, and sees no result.

**Reproducible and inexpensive.** The answer is cached under `.parity/assist/` and its hash is recorded in the plan; a refresh reuses it unless asked not to. Ordinary use (replay) never calls a model.

**How its value is measured (P8).** On a frozen application set that the assistance was not developed against: the offline plan; the offline planner given the same extra probe budget (so the comparison is not model against nothing); and the assisted plan. Reported: additional verified-executable operations over discovered, additional verified workflows, hypotheses proposed, validated, verified and refuted, extra probes, tokens, cost and time. Thresholds are fixed before the measurement.

**Without it.** Nothing else changes. Blocked operations stay blocked with their reasons, and a person can supply a value in `parity.yaml` (`explore.values`), which carries provenance `user`.

## Risks
- The control probe may not discriminate on some APIs: upserting PUTs, endpoints that answer 200 with an empty object for unknown identifiers, or search-like item routes. Those operations become not_the_operation and are lost to coverage even though they work. The maze suite measures how often; real APIs may differ.
- The expected counts rest on four exposed applications, and for writes and nesting on one (Unleash) whose causes I assigned from statuses and 43 kept error bodies, not from full answers. A single create (a feature under a project) decides most of the two-or-more class. The ranges may be wrong at either end.
- Coverage can rise while detection falls: newly reached routes enter the fault denominator, and at status depth a value fault is inconclusive. Without writes, or with per-installation identifiers and no declared key, S3 may look worse after this work.
- Name affinity and parameter classes are still heuristics for ordering hypotheses. They are safe because a probe decides, but they cost requests, and on an API with unusual naming the 4-candidate cap may be reached before the right producer is tried.
- Exploration multiplies requests (roughly 3 per operation and environment). Rate limits (Unleash stopped the round-1 rig with 429), slow remote APIs and the first-run 45 s cap can leave a partial plan; the two-minute target may be met only with a shallow first plan.
- Creating data, even on local addresses and even with teardown, can leave residue when a delete is refused or absent, and creating under a pre-existing parent changes that parent's listing. Applications with side effects on create (e-mails, webhooks, billing) are a real hazard outside disposable environments.
- Plan determinism depends on the environments. Flapping endpoints, background jobs that change data between waves, and lists longer than one page can make two explores differ; the design records this as unstable rather than preventing it.
- The plan may be too long to review like code on large APIs (about 400 to 600 lines for 219 operations). If customers do not commit it, replay in CI falls back to unexplored requests and the gain is local only.
- Pool-created pairs extend 'identifiers created by equivalent requests in the same scenario' (decision D1) to 'in the same plan step of the same run'. If the owner does not accept that as the same evidence, item reads on created resources stay at status depth and the detection benefit of writes is lost.
- This is a different structure for generation and the pre-pass. It must not touch the engine before engine-freeze-2 and round 2, and it must never be run against the ten round-2 applications before they are measured. Validating it needs a further set of untouched applications that has not been selected.
- Error-body formats vary widely. If the structural extractors rarely identify the failing slot, feedback reduces to status classes and the body and create repairs recover little.
- 'plan' is already a term in managed execution (planDisablesPreflight). Two meanings in one product will confuse unless one is renamed.

## Open questions
- Is an identifier pair created by the same plan step in both environments, in the same run, within the automatic class of decision D1? The design assumes yes; it is the owner's call.
- How is 'eligible operation where prerequisites can be established' defined for the 90% target? I propose: discovered operations minus those with evidence of precondition, credentials or server_error, reported beside the count over all discovered operations. The rule must be fixed before any measurement, since it is the denominator.
- Should the implicit first run create test data when both addresses are local (as scenarios may today), or stay read-only until `parity explore --writes`? I chose read-only for the first minute; it costs coverage on empty installations.
- Should a status-depth scenario count toward S4-style coverage? It is exercised but its values are not compared. I report it separately; whether the acceptance protocol counts it needs a decision.
- Is `select: min` the right default selector? The oldest resource is usually the most stable, but it may be atypical (an administrator, a default project). An alternative is the smallest among established pairs only.
- How often does a made-up value get a success-shaped answer on real APIs? I have no measurement outside the round-1 data; the maze suite will not answer this for third-party applications.
- Will customers commit a machine-written plan and review its diff, as they do a lockfile? Not established; nobody has been timed on any onboarding step.
- On which untouched applications is the new exploration validated after round 2, and who selects them? The round-2 ten are spent once measured.
- I am unsure that slot-level repair from error bodies is worth its complexity against status-class feedback alone. P3 measures it on the 43 kept Unleash bodies, which is a small and single-application sample.
- Whether discovery by following same-origin links from a JSON root would help applications with neither a description nor recordings. I left it out; I do not know how common such roots are.
- Whether the saved Unleash report's 16 never-sent writes include two without a path parameter: my cross-tabulation finds 14 with one, and I inferred the rest.