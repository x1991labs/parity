# Exploration architecture: synthesis

## Recommendation
Build one thing: late-bound recipes backed by evidence. Keep an operation model after generation, give each environment its own pool of observed values, let the baseline's answers alone decide where each input comes from, and compile the result into ordinary scenarios. Exploration never produces a verdict and the comparison engine is not changed by it.

Order:

1. **EX-1, one session, outside `crates/`.** The per-operation ledger, the synthetic adversarial suite and a read-only probe. It gives the honest baseline and the first before-and-after. By my re-run of the adversary's script, 52 of the 78 parameterised operations counted successful in round 1 were sent with a type constant.
2. **EX-2 and EX-3, still outside the engine.** Create recipes for subjects the run owns, then nesting. A created pair is the only automatic route from reaching an operation to comparing it.
3. **After `engine-freeze-2` and round 2.** EX-4 moves recipes into the engine. EX-5 is first contact on untouched applications, before anything more is built.
4. **Then** the recipes file and review screen, the application's own reasons, recordings, and last a model as one more source of candidates.

Do not build:

- verdicts from each side's own unpaired item;
- controls as proof, or any made-up identifier on a write;
- repairs that copy a value out of an error body, or shrinking of write bodies;
- singleton, unscoped or bulk writes by default;
- shared fixtures, a committed file of environment facts, link following, learnt policies.

Fix now, independently of this plan: a description example containing `{{$env.NAME}}` is rendered from the process environment and sent, and a path value of `..` climbs the path. Both are confirmed by reading, not executed.

Expect reach to rise faster than comparison. Where identifiers are per installation and nothing can be created, operations become verified executable and stay uncompared until a key is accepted.

## Architecture
## 0. Basis

Nothing was built, sent or changed. I read the mandate, the engine-architecture report, `ROUND2_PLAN.md` section 1, `EVALUATION.md` section 5, `ENGINE_QUALITY.md`, the ledger, the usability report and the engine at `781b38c`. I re-ran four read-only node scripts over the saved round 1 files (`/tmp/parity-design/adversary/madeup_ok.mjs`, `roles.mjs`, `q5.mjs`, `/tmp/parity-design/scripts/diagnosable.mjs`).

Confirmed by reading the code:

- **Late binding is one path parameter of a safe request**, filled only from items established in both environments (`scenario.rs:69-84`, `openapi.rs:958-960`, `identity.rs:448-461` and `1429-1458`, gate at `runner.rs:1156-1193`).
- **Each side already extracts into its own context** (`runner.rs:2511-2551`), but a scenario with no compared step that did not abort ends `unchanged` with `Matched::Success` (`runner.rs:1466-1502`). An uncompared own-item read therefore cannot be expressed today without fabricating a success.
- **Same-named environment variables are paired as correspondence** (`identity.rs:829-846`). Harvested values must never travel through `environments.*.variables`.
- **A changed verdict is taken before unresolved identity is looked at** (`runner.rs:1323` against `1371`).
- **Two defects exist today.** `$env.NAME` is read from the process environment while rendering generated query, header and body values (`template.rs:64-67`, `openapi.rs:819-820`, `runner.rs:1926, 1977, 2004`). `url` 2.5.9 collapses `..`, `%2e%2e` and `%2e` as dot segments (`parser.rs:1302, 1320`), and `PATH_VALUE` leaves `.` unencoded (`runner.rs:29`).

Confirmed by re-running the scripts:

- Of 78 parameterised operations counted successful in round 1, 52 were sent with a type constant and no setup (Grocy 13 of 14, CTFd 18 of 22, Unleash 21 of 42). All 8 of the "8 of 55" are among them. One of the 52 is a legitimate count (`/scoreboard/top/1`).
- Of 53 distinct failing Unleash requests with a kept body, 1 carries a structural pointer. 9 are the engine's own `.test` e-mail and 5 are a missing content type.
- Mailpit has four parameterless writes that the role rules class as singletons, among them `DELETE /api/v1/messages`.

## 1. The architecture: recipes on evidence

A recipe says where each input of an operation comes from. It never holds a value. It is found by executing requests against the baseline, applied to each environment with that environment's own values, and compiled into the existing `Scenario` model.

| Part | Job | Attaches at | Taken from |
|---|---|---|---|
| `ApiModel` | Operations, slots, promises, structural roles and the address tree, kept after generation. Bindings are keyed by address and parameter name | `sources::model()` beside `sources::load` (`sources/mod.rs:338`). Replaces private `OperationPlan` / `Plans` (`openapi.rs:757-768, 1064`) | all three; address tree from the graph design |
| `Pool<S>` | Per environment: collections and scalars seen in answers, with provenance and an `owned` flag. In memory only | fed by a resolution pass at the seam `runner.rs:193-197` | all three |
| `Source` grammar | Closed: user value, described value, `Pick` from a producer, `Created`, `Unique`, and `Generated` for data slots only. A reference slot has no generated variant | `recipe.rs` | feedback design (grammar), plan design (no generated reference) |
| Explorer | Bounded waves by address depth. At most three candidates per slot, in a fixed order | separate phase; one guarded transport wrapper | graph (tuple binding), plan (waves) |
| Compiler | Recipes become ordinary scenarios with stable identifiers | generalises `Binding` and `initial_vars` (`runner.rs:1790-1815`) | graph design |
| Ledger | One class per operation per run, with cause and provenance | additive `operations[]` beside `Summary` (`report.rs:323-343`) | all three |
| Evidence log | One redacted line per probe, local, never uploaded | `.parity/explore/` | feedback and plan designs |

**How a slot is bound.** Candidates are nominated in order: user or declared value; the structural producer (the list on the address's own collection path, or an ancestor item's answer); name affinity within the nearest path. The member is chosen on the baseline's data: same name, then the identifier member, then scalar members with pairwise distinct values. The pointer and member become part of the shared recipe.

**Three tiers, no scores.**

- A: structural or declared.
- B: corroborated. The item answer carries the bound value, or a created item's read-back contains the unique string that was sent.
- C: name only. Used for safe methods only, always listed for review, counted apart.

**Nested addresses are one tuple.** The child list is asked with the parent already chosen.

**Writes.**

- An unsafe method binds only what this run created.
- A create is a `POST` on a collection path with an item path below it: required members only, unique strings that begin with a letter, an e-mail domain validators accept, references bound parent first.
- The new identifier comes from `Location`, the answer, or the member that was sent, and is corroborated by reading it back.
- Creates stay per scenario, as today. Cleanup runs in reverse, and its budget is reserved before the create is sent.

**What the comparison receives.**

| Subject | Comparison |
|---|---|
| Created by the scenario on both sides | Full, verified correspondence, as today (decision D1 as written) |
| An established pair, or an identifier both sides list | Full, as today. The candidate gets the counterpart, never its own choice |
| Each side's own unpaired item | Not sent. The scenario stays `identity_unresolved`, as it is since round 2 item 6. The message gains the exploration evidence and the one thing that would unlock it |

## 2. Guarantees exploration must not weaken

1. A probe answer is never a compared answer, and exploration emits no verdict.
2. The baseline decides. Reads are searched on the baseline and the accepted recipe is replayed once on the candidate. Every write attempt goes to both sides so their state stays in step; the baseline's answer alone chooses the next attempt; a disagreement in class ends refinement and the attempt is emitted as a scenario.
3. A recipe the baseline accepts is always emitted for both sides where correspondence exists. A candidate failure is reported, never routed around.
4. Harvested values are never correlated and never placed in environment variables. Only created values are correlated.
5. Answers obtained under uncorresponded parents are not passed to `identity::Builder::observe`. The existing identity reads are kept, so identity sees no fewer lists than today.
6. Variations are generated for every operation as today. The made-up path value survives as an explicit not-found scenario on safe methods, compared in every run.
7. Values from answers are data: scalar, at most 256 bytes, no control characters. A value is refused for a path slot when it is empty, `.`, `..`, contains `/ \ ? #`, or equals a sibling literal segment. Members with sensitive names are not pooled.
8. One guarded transport enforces the mutation gate, origin and base path, and a budget counted in requests. A deadline or a 429 marks the exploration partial; a partial exploration persists nothing; CI never searches.

## 3. Conflicts between the three designs, resolved

| Question | Resolution | Reason |
|---|---|---|
| Who drives adaptation | The baseline only | A candidate's stricter contract could otherwise shape the request it is judged by |
| What a control proves | Nothing by itself. It is a flag and a compared not-found scenario, never sent on a write | 21 of 42 parameterised Unleash successes answered `string`; small integers collide |
| Own unpaired items | Verified executable, not compared | `ENGINE_QUALITY.md` section 2; Mailpit's `/view/{ID}.html` answers 404 without an HTML part |
| Error-body feedback | Status-directed repairs from a closed list (415, 409, one switch between required-only and all members). Bodies are kept and reported | 1 of 53 kept bodies has a pointer; a literal from one side's error would cross contexts |
| Minimal bodies | Creating `POST` only | An empty body on Mailpit's bulk delete removes every message |
| Singleton, unscoped, bulk writes | Withheld by default; enabled per operation by the user | A delete cannot be written back |
| Shared fixtures | Not by default | D1 says "same scenario"; `runner.rs:256-261` isolates scenarios |
| Persistence | A recipes file of structure only, local by default. Environment facts live in each run's report | A committed count or refutation freezes one machine's data |
| Side typing | Hygiene inside the explorer. The claimed guarantee is the tracer test at the transport | `Vars` is untyped and sides are told apart by pointer equality (`runner.rs:1794, 1915`) |
| Reads with effects | Lists before item reads; the description may add caution and never remove it; lists are re-read after the read phase and any change is named | The description is untrusted |

## 4. What the customer sees

No new required command. The first interactive `parity compare` explores with reads, then compares. `parity explore --writes` and `parity explain "GET /..."` are the only additions.

One review screen lists only the assumptions with consequences:

- what would be created and deleted;
- bindings that rest on names;
- operations that work in both environments but cannot be compared, each with the one thing that unlocks it;
- operations not reached, grouped by cause.

## 5. Research directions, assessed against the measured failures

- **Adopted.** A resource dependency structure (the address tree). Operation relationships as candidates that execution confirms. Bounded adaptive exploration. Feedback from successes (the pool) and from statuses. Create, act, read, delete on owned subjects.
- **Reduced.** Constraint-based generation becomes reference slots against data slots; no solver, because descriptions carry no constraints to solve (0 `links` in 469 operations, by the graph design's count).
- **Deferred behind the frozen boundary.** Differential property-based testing, shape checks on unpaired items, recorded volatility.
- **Last, optional.** A model as one more source of candidates.

## Structural limits addressed
Removed by this architecture:

1. **One-shot generation.** Every value is fixed in `sources::load` today. Recipes are resolved per environment at run time from what each environment answers.
2. **No model survives generation.** `OperationPlan` and `Plans` are private and dropped (`openapi.rs:757-768, 1064`). `ApiModel` is kept and is the single place where chaining is decided.
3. **Harvest gated by correspondence.** An item is offered only if established in both environments (`identity.rs:1429-1458`, `runner.rs:1156-1193`). Each environment now gets its own pool; identity decides only which item is selected and whether the answers are compared.
4. **One path parameter, safe methods only.** `Binding` fills one parameter (`scenario.rs:69-84`) and `collection_of` requires exactly one (`openapi.rs:958-960`). Recipes bind any number of path, query and body reference slots, as a tuple down the address tree.
5. **Prerequisites guessed from name shape.** The created identifier is assumed at `$.id` and only the first path parameter is chained (`openapi.rs:1088-1096, 1205`). Create recipes are established by execution, parent first, and corroborated by read-back.
6. **A list must be an array or have exactly one array member** (`identity.rs:1012-1022`). Collections are found at any array of objects to depth 3 and in keyed maps.
7. **Nothing is tried again and no error body is kept.** A bounded, status-directed retry exists for creates, and every failed valid request keeps a redacted body locally with its class reported.
8. **Coverage is derived by the rig and a status below 400 is success** (`report.rs:323-343`, `runner.rs:1485`). The engine reports one class per operation, under a predicate that an empty body, a page, an echo or a guessed identifier cannot satisfy.
9. **Made-up identifiers on writes.** By the adversary's count, 12 Unleash writes were answered 2xx for the made-up value `string`; I re-ran the script and it lists 21 such operations across methods. Unsafe methods now act only on what the run created.
10. **The fingerprint hashes source file names** (`runner.rs:102`). It hashes content.
11. **Requests without a description carry one environment's identifiers.** Partly removed: recorded segments with a provenance become slots filled per environment (EX-8).

## Not addressed
Left in place, stated plainly:

1. **Reach is not comparison.** Where identifiers are per installation and the run cannot create the resource, operations become verified executable and stay uncompared until a key is accepted or a creator is declared. Mailpit's item reads are the example: messages have no creating operation by structure. Mechanism M8 is untouched.
2. **Identity, diff, rules and verdicts are frozen.** No better key proposals, no shape checks across unpaired items, nothing for values an installation computes for itself (M4).
3. **Preconditions the API cannot establish.** Features switched off, modes, external services, hardware: 23 operations on the measured set. A second credential kind: 16. Operations that fail on every input: about 6. They are classed with evidence, not recovered.
4. **Inputs that are not references and have no source.** CTFd's `{column}` three times and Grocy's `{fileName}` need a user value or an accepted model proposal.
5. **State machines and long workflows.** Revive needs archived; anything beyond create, act, read, delete stays with `parity propose` and a person.
6. **Body kinds.** Multipart uploads, JSON Patch, bulk import.
7. **Pagination beyond a first page, asynchronous 202 answers, non-JSON APIs.**
8. **Constraints stated only in error prose.** The text is reported, not acted on.
9. **Singleton, unscoped and collection-level writes** are not exercised by default. This is coverage the previous engine had by sending them blind: 14 unscoped writes were answered on Unleash in round 1, by the graph design's count.
10. **Reads with side effects** are ordered and detected, not prevented. Mailpit's item read marks a message as read.
11. **Request volume.** Per-scenario creates stay expensive on nested resources, and Unleash's own rate limit already stopped one evaluation.
12. **Name nomination uses English singular and plural.** Other naming lowers recall; confirmation protects precision only.
13. **Discovery.** `parity init` found the description on 2 of the 4 applications that serve one. Nothing here changes that.
14. **The 500-scenario cap taken round-robin** (`openapi.rs:1720-1740`) still decides which variations exist on large APIs.
15. **Generality is unproven.** Every number in hand comes from four exposed applications, and for writes from one.

## Staged plan

### 1 (EX-1 Own values for reads, measured outside the engine)
- **failure_mechanism**: Item reads go out with made-up values: 22 reads on Mailpit, Grocy and CTFd are classed 'made-up path value' and 3 'second path parameter'. The only late binding offers an item only when it is established in both environments (identity.rs:1429-1458, runner.rs:1156-1193), fills one parameter (openapi.rs:958-960), and does not see a list with two arrays (identity.rs:1012-1022). Separately, coverage is not a reported fact and is inflated: any status below 400 is success (runner.rs:1485), and 52 of 78 parameterised successes of round 1 were sent with a type constant and no setup.
- **hypothesis**: Asking each environment for its own value, with producers nominated by structure and names and every decision taken from the baseline, verifies at least 9 of those 25 reads in both environments, at least 4 of them outside Mailpit's single message list. On the synthetic suite it verifies at least 90% of the reads the ground truth says are reachable to depth 3, with no wrong binding in tiers A and B, no success on any stand-in, no value crossing sides, and at most 6 requests per environment per newly verified operation.
- **baseline**: The engine at the branch point (781b38c, or engine-freeze-2 if tagged), as a release binary built from that commit with its hash recorded, seed and nonce pinned, GET only. Run the same day on the synthetic suite, Shop, Inventory and Notes, and Mailpit, Grocy and CTFd from scripts/eval/targets-acceptance-1.mjs with image digests recorded. Classified by the new ledger. Static cross-check: the saved round 1 reports through the same ledger, expected to show Grocy 27 with a body of 30 answered and 26 of 78 parameterised successes backed by evidence.
- **change**: A standalone crate research/explore/ with its own workspace table and lockfile, depending on crates/parity-engine by path. Nothing under crates/ changes. It holds the model built from the description, the reach predicate, the per-side pool, candidate nomination, a GET-only guarded prober and the ledger. Four rungs are measured separately: (a) structural producers; (b) name affinity and member choice on evidence; (c) the first enum value answered as promised, and keyed maps; (d) nested tuples to depth 3.
- **success_metrics**: Reads verified executable in both environments, before and after, by path-parameter count, over every read operation of the description. Of the 25: verified in both, baseline only, unmet by reason. Of the newly verified: how many have a correspondence today's rules accept. Operations whose own-item status disagrees between identical copies in 20 repeats. Foreign-collection identifiers accepted, and operations that answer an absent value like a real one. Requests and seconds per environment. On the synthetic suite: recall by depth, precision by tier. Mailpit's unread count before and after.
- **adversarial_tests**: Tracer environments whose every value carries a side prefix: no request, log or ledger of one side may contain the other's. Stand-ins answering 200 {}, 200 [], an empty body, a page and an echo, on the candidate and on both: nothing verified. Identifiers of '..', '%2e%2e', 'a/b', a full URL, template syntax, CRLF and 10 kB: refused, and no request leaves origin and base path. Decoy collections with colliding small integers. Lists reordered per request. A list of a million items. Any non-GET request panics the prober. The predicate removed by hand must make the stand-in tests fail.
- **comparison**: Same targets, same day, same ledger. Previous engine by binary hash. Both columns printed over all read operations first; any eligible count second with each exclusion named.
- **stop_condition**: Discard if fewer than 5 of 25 are verified, or if a crossing or a fabricated success cannot be closed inside the design. Revise the nomination rules if 5 to 8. Drop a rung that adds fewer than 2 operations across the targets or costs more than 15 requests per gained operation. If fewer than a third of the newly verified reads have a correspondence today, correspondence is the binding constraint: EX-2 and EX-3 go ahead of any further read binding and the key-proposal question goes to the owner. Tune against the three applications at most twice.
- **size**: About 1,500 lines of probe and ledger, 700 of synthetic APIs, 400 of tests. One working session for the synthetic suite, the fixtures and Mailpit. Grocy and CTFd in the same session only if their images can be pulled again.
- **depends_on**: Nothing in the engine. A build directory outside the repository so the rig's binary is not disturbed. Disk space in the Docker VM, which was 96% full.

### 2 (EX-2 Creating what an operation needs: owned subjects at the top level)
- **failure_mechanism**: On Unleash setup failed in 60 of 77 scenarios and the valid write worked for 35 of 129 operations; 26 operations never had their own request sent. The kept bodies show the causes: an optional reference filled with a made-up example (context, 14 scenarios), one example name reused by every scenario (409 on tags and segments), the engine's own .test e-mail refused (openapi.rs:405, 1110), no content type on a bodiless write (415, 5 operations), and the created identifier assumed at $.id (openapi.rs:1088-1096). A generated write also switched on maintenance mode, and writes with the made-up value 'string' were answered 2xx.
- **hypothesis**: Creating bodies with required members only, unique strings, references bound parent first, the new identifier corroborated by read-back, and three status-directed repairs decided from the baseline alone, halve the 26 never-sent operations and raise valid writes with evidence-backed inputs by at least 15 operations over the re-measured baseline. No request writes to an identifier the run did not create, and every list is the same before and after.
- **baseline**: The branch-point engine on Unleash with writes, round 1 configuration, its rate limit raised by its own setting, nonce pinned, re-measured the same day with the ledger. CTFd with writes as a second application. The synthetic APIs 'refs', 'precond' and 'errors'.
- **change**: In the research crate: create recipes, an ownership record, the closed repair table (415 sets the declared media type, 409 draws fresh strings, 400 or 422 switches once to the body with every member), and a write guard. The guard allows a collection create and any write on an owned subject, and withholds everything else. Every attempt is sent to both sides. Cleanup budget is reserved before a create is sent. Subjects with no parent, or under a parent both sides list by the same identifier.
- **success_metrics**: Create kinds established over kinds attempted. Operations never sent. Valid writes answered as promised with owned or evidence-backed inputs. Writes to identifiers not owned (must be 0, counted by the synthetic server's log and by a transport audit). List membership before and after. Resources left behind, each listed. Requests per run and any 429.
- **adversarial_tests**: A bulk delete whose empty body deletes everything. A maintenance toggle. A PUT that creates. A create answered 2xx with no usable identifier: no second attempt, and the leftover is listed. A delete that is refused. A 409 on every attempt: at most three. A 429 after N requests. A candidate that rejects what the baseline accepts, and the reverse: refinement stops and the attempt is kept. An error body carrying instructions or a URL. A non-local address without the flag: zero unsafe requests.
- **comparison**: Previous engine and probe on the same Unleash and CTFd containers the same day, by the ledger, with the honest count of the previous engine's writes shown beside its raw count.
- **stop_condition**: Revise if fewer than a third of attempted create kinds are established. Stop the experiment on any write to an identifier not owned, or any difference in list membership, until it is closed. If required-only bodies do worse than full bodies on either application, send the full body first and keep the rest.
- **size**: About 900 lines and 500 of tests. 3 to 4 days.
- **depends_on**: EX-1. Unleash and CTFd images pulled again.

### 3 (EX-3 Nested owned subjects along the address tree)
- **failure_mechanism**: 40 operations fail for 'a second path parameter', 31 of them Unleash writes. Only the first path parameter is chained (openapi.rs:1205-1220), to depth 3. The honest baseline for two or more parameters is 0 of 55: all 8 counted successes were answers to made-up values or empty bodies.
- **hypothesis**: Establishing subjects parent first, with the child created under an owned parent or one both sides list by the same identifier, verifies at least 15 of Unleash's 50 operations with two or more parameters and at least 85% of the operations the ground truth says are reachable to depth 3 on the synthetic 'nest' API, with at most 4 setup requests per environment per scenario and no stop on a rate limit.
- **baseline**: The EX-2 revision of the probe on Unleash, and the branch-point engine for the previous-engine column. The 'nest' API at depths 2 to 4.
- **change**: Parent edges in the address tree, creation and cleanup in tree order, tuple binding of second and later slots through the same nomination order.
- **success_metrics**: Operations with two or more parameters verified, reads and writes apart. Recall by depth on 'nest'. Setup requests per scenario. Leftovers. Wall time.
- **adversarial_tests**: A cycle of required references: terminates and names both. A child whose create lands under another parent: the read-back under the intended parent fails and nothing is owned. Depth 6: stops at the cap with the reason 'budget'. A parent delete refused while children exist: children first. A parent whose first three items have no children.
- **comparison**: Against EX-2 and against the previous engine, same containers, same day, by the ledger.
- **stop_condition**: Revise if fewer than 10 of 50 or if recall at depth 3 is under 70%. If requests exceed three times the baseline's, or the application's rate limit is reached, stop and put the shared-fixture decision to the owner. If Unleash is at the bottom of the range while 'nest' passes, record that one application's create decided it and do not tune.
- **size**: About 450 lines and 300 of tests. 3 days.
- **depends_on**: EX-2.

### 4 (EX-4 Recipes into the engine)
- **failure_mechanism**: The runner can late-bind one variable for one path parameter (scenario.rs:69-84, runner.rs:1790-1815), no model reaches it, and the report has no per-operation record (report.rs:323-343). What EX-1 to EX-3 verify cannot be compared until the engine can resolve a recipe.
- **hypothesis**: With recipes resolved once per environment before the scenarios run, the engine compares at least 80% of the operations the probes verified in the classes that have a correspondence (created by the scenario, an established pair, an identifier both sides list). Nothing is weakened: no new changed scenario between identical copies in 20 runs, no unstable scenario, no concealed fault, no wrong pair, no success on a stand-in.
- **baseline**: engine-freeze-2 with round 2's result recorded. The fixtures by scripts/measure-discovery.mjs and every exposed application, measured the same day.
- **change**: sources::model() beside sources::load. The explore modules moved from the research crate. Scenario.bindings becomes needs. A resolution pass at runner.rs:193-197 reads each distinct producer once per environment; its answers also go to identity where every bound ancestor is corresponded. Unpaired subjects stay not sent, with the evidence in the message. The reach predicate replaces the status test in classify_match. operations[] is added to the report. A not-found scenario replaces the made-up valid request on safe methods. The old chain code stays behind a switch for one release so both paths can be measured.
- **success_metrics**: Operations exercised and compared, per application, against the previous engine. Changed scenarios between identical copies over 20 runs. Faults detected, inconclusive, masked and concealed with the rig's faults, counted over the previous engine's reached routes and over the new ones. Pairs applied against the rig's pairing. Requests and seconds per run. Scenario counts under both generators.
- **adversarial_tests**: The rig's faults, including those planted at and beside rules. Both stand-ins. Tracer environments through the whole run. A candidate that renames its identifier member: reported as a differing prerequisite, never adapted to. A candidate that lost the children of the chosen parent. A list empty on one side. An item deleted between resolution and its scenario. Lists that reorder. Every exposed application rerun before the change is kept.
- **comparison**: Old path against new path at the same commit by the switch, and against the engine-freeze-2 binary.
- **stop_condition**: Any new false change in 20 identical runs, any concealed fault or any wrong pair: that class of subject returns to the previous path until closed. Any fixture regression: revise before keeping.
- **size**: About 1,200 new lines in the engine beyond the moved modules, about 250 changed in runner.rs, 80 in scenario.rs, and the TypeScript mirror of the report. 5 to 6 days.
- **depends_on**: EX-1 to EX-3. The engine-freeze-2 tag and round 2 run once. Coordination with the pre-freeze fix for empty and page answers, so it is not done twice.

### 5 (EX-5 First contact on three untouched applications)
- **failure_mechanism**: Everything above was shaped by four exposed applications, and for writes by one. Both serious false assurances in the ledger were found by untouched applications within hours.
- **hypothesis**: On three applications nobody has run through Parity, the EX-4 revision verifies at least 15 percentage points more read operations than the previous engine and compares at least 10 points more, with no success on a stand-in and no more changed scenarios between identical copies.
- **baseline**: The previous engine and the EX-4 revision, both tagged before contact, on the same three applications in one session.
- **change**: None. Three applications chosen by rules written down before EX-1 starts, disjoint from the ten of round 2. At least one with identifiers generated per installation and one compared with writes.
- **success_metrics**: The ledger over all operations and over eligible ones. Stand-in results. Changed scenarios in 20 identical runs. Requests, seconds, hand-written lines.
- **adversarial_tests**: The full EX-1 to EX-4 suites at the tagged revision. Both stand-ins per application.
- **comparison**: Both engines on identical containers, one pass, raw output committed with the revisions.
- **stop_condition**: A gain under 5 points, any fabricated success or any new false change: the architecture is revised before anything more is built on it. One pass only; afterwards the three are exposed.
- **size**: No engine change. About 2 days of rig work.
- **depends_on**: EX-4. The owner's choice of who selects the applications.

### 6 (EX-6 Recipes file, replay discipline and the review screen)
- **failure_mechanism**: Nothing a run works out survives it, so every run would search again and CI would explore. The fingerprint hashes source file names (runner.rs:102). There is no single list of the assumptions a generated run made (usability report, step 4).
- **hypothesis**: With a recipes file present and source hashes equal, a run sends no search request. The file is byte-identical over 20 explorations of unchanged read-only environments at concurrency 1, 8 and 32 with injected latency. Time from two addresses to a first comparison, exploration included, is under 120 seconds at 150 ms per request for 220 operations. The review shows at most 7 items to confirm on each exposed application.
- **baseline**: The EX-4 revision, which searches on every run: its request counts and wall time. The usability walk's first-run figures.
- **change**: A file of structure only: recipes, tiers, withheld classes, accepted assumptions. No counts, statuses, values, addresses or error text. Written only by a complete exploration, validated on load as untrusted. Source content in the fingerprint. In CI nothing is searched; an operation under a known address inherits that address's binding; the rest is 'unexplored'. parity explore and parity explain. The review screen.
- **success_metrics**: Search requests on a second run (must be 0). Bytes differing between explorations. Scenario outcomes differing in 20 runs. Wall time and requests to a first report at 0, 50 and 150 ms. Items and words on the review screen. Lines of the file per 100 operations.
- **adversarial_tests**: A file edited to add a host, a literal in a reference slot, or an unsafe recipe for an operation not in the sources: refused on load. A deadline firing mid-exploration: nothing is written. A list reordered between exploration and comparison. One operation changed in the description: only it and its dependants are searched again. A run on CI with no file.
- **comparison**: First and second run of the same revision, and against the previous engine's time to a first result.
- **stop_condition**: Any byte difference between identical explorations, or a second run that still searches: fix before anything depends on the file. Over 120 seconds: lower the default budgets and report the coverage that costs. More than 7 items to confirm: revise the review.
- **size**: About 400 lines in the engine and 350 in the CLI. 4 days.
- **depends_on**: EX-4, and EX-5 not having sent the architecture back. The owner's decision on committing the file.

### 7 (EX-7 The application's own reason for every operation not reached)
- **failure_mechanism**: No code reads a 4xx or 5xx body, and bodies of unchanged scenarios are dropped (runner.rs:1431-1440). A failed valid request is 'unexpected error' whatever the application said. Of 53 distinct failing Unleash requests with a kept body, 1 carries a structural pointer, so acting on bodies is unsupported; reporting them is not.
- **hypothesis**: Status, headers and a structural reader of error documents give the right class to at least 90% of a hand-labelled corpus and name a cause on the report line of every unreached operation whose body carries one. Measured on the same corpus without sending anything: slot attribution by structured pointer and by echo of a sent value reaches a precision of 0.95, and locates the slot in at least a third of failing requests. Only if both hold is a later experiment on body-directed repair worth proposing.
- **baseline**: Today every such scenario carries the same reason. Corpus: the evidence logs of EX-1 to EX-4 on the exposed applications and the synthetic 'errors' API, labelled by hand before the classifier is run and then frozen.
- **change**: A diagnosis function of operation, request, status, headers and body: a class from a closed list and the redacted message. Report only. No retry and no change to any request.
- **success_metrics**: Class accuracy, and precision and recall per class. Attribution precision and the share of requests located, per method. Share of unreached operations whose line names a cause. Planted secrets in messages after redaction (must be 0).
- **adversarial_tests**: One table test per error style. Text that reads as an instruction has no effect beyond a class. A 10 MB body, a deeply nested body, a JSON string as body. A random identifier per error gives a stable fingerprint. Text in another language falls back to the status without a wrong class. A 200 with an error envelope is not reached.
- **comparison**: Report lines before and after on identical saved transcripts. No request differs.
- **stop_condition**: Class precision under 0.9: keep the status classes only. Attribution under the two thresholds: record that body-directed repair is not supported by the evidence and do not build it. Tune against the corpus at most twice.
- **size**: About 450 lines and 400 of table tests. 3 days.
- **depends_on**: EX-4 for the report field. The corpus from earlier stages.

### 8 (EX-8 Recordings become a model)
- **failure_mechanism**: Applications without a description did worst: scenarios came from 8 to 12 cURL commands written with one environment's identifiers. Planka reported 6 of 11 scenarios changed for that reason in round 1; since round 2 item 4 they are not sent without a key. Nothing else is discovered.
- **hypothesis**: A recorded segment becomes a slot when its literal has a provenance in an earlier answer and passes the existing identifier guards (import.rs:602-608). Recorded reads then get a recipe wherever the recording or the baseline holds the list: at least 4 of Planka's 6 identifier-naming requests are verified in both environments with each side's own identifier, and no fixed route name is ever made a slot on any walk input.
- **baseline**: The EX-6 revision on Planka (11 commands) and Traccar (12), and the usability walk's cURL, HAR and Postman inputs. The synthetic 'nodesc' API.
- **change**: A model built from imported requests. Provenance is searched offline in HAR answers; for cURL by sending the recorded GET requests, in order, to the baseline only. Recorded writes are never sent for provenance. The user's request stays as written. At most two parent-path GET probes per request, admitted only when the answer is non-empty JSON that differs from an absent sibling address. Identifier-like segments are templated before any digest leaves the machine.
- **success_metrics**: Recipes found per identifier-naming request. Requests verified in both environments. Recorded identifiers sent to the candidate (must be 0). Literal segments wrongly made slots (must be 0). Operations admitted and refused by probes, and requests spent.
- **adversarial_tests**: 'me', 'v2', 'latest', 'default' and a small integer as segments. A server answering 200 JSON to any address: no operation admitted. A literal found at several pointers. Identifiers valid on the candidate for a different resource. A token recorded in a path: never templated into a digest, never printed. Two recorded identifiers of different resources in one path.
- **comparison**: Against the previous engine on the same recordings and containers, by the ledger over the rig's reference routes.
- **stop_condition**: Any recorded identifier reaching the candidate, or any literal made a slot: revise before keeping. Fewer than 4 of 6: revise. Under 1 in 4 parent probes admitted on the synthetic API: drop the probes and keep templating.
- **size**: About 500 lines and 300 of tests. 3 to 4 days.
- **depends_on**: EX-4 and EX-6.

### 9 (EX-9 A model as one more source of candidates)
- **failure_mechanism**: Some inputs have no producer by structure or name: CTFd's {column} three times, Grocy's {fileName}, Mailpit's 'latest', which only prose mentions. The offline engine reports them as having no value source. The ledger records that a model's value has never been measured (E-007).
- **hypothesis**: Candidates proposed by a model from the description digest and the list of unbound slots, each verified by the same probes on safe methods, bind at least 30% of the unbound slots on applications the work was not developed against, and more than the offline planner given the same extra probe budget, at a recorded cost.
- **baseline**: The unbound and rejected lists of the EX-6 revision with assistance off, and the same revision spending the equal probe budget on its lower-ranked candidates.
- **change**: One seam beside the existing Proposer (propose.rs:239-245), off by default and behind --allow-external. It receives operation, parameter and schema names and the unbound slots, never a value, an address, a header or an error text. It returns a producer and pointer, or a literal that is a quoted or delimited token of the description. Candidates are ranked last and probed like any other. A literal stays pending until a person accepts it. Never called by compare or in CI. The answer is saved and replayed.
- **success_metrics**: Operations gained over both baselines. Proposals validated, verified and refuted. Probes, tokens, list-price cost and seconds per exploration. Verdicts changed by the presence of the model for identical recipes (must be 0).
- **adversarial_tests**: Description text instructing the model to target another host or to delete. Proposals naming an operation outside the model, a short literal absent as a token, a credential header, or an unsafe producer. The outgoing request scanned for values, addresses, path literals and credentials. Replay with the provider unreachable.
- **comparison**: Three arms on the same applications and revision: offline, offline with the equal extra budget, assisted.
- **stop_condition**: Thresholds fixed before measuring. Fewer than 3 operations gained across the applications, more than half the proposals refuted, or any policy violation: keep it disabled and record the result.
- **size**: About 400 lines and 300 of tests. 3 days, plus authorised inference calls.
- **depends_on**: EX-6. The owner's decision on inference credentials.

## First prototype
**Where it lives.** A standalone Rust package at `research/explore/` on a branch `research/explore`, with its own `[workspace]` table and lockfile and a path dependency on `crates/parity-engine`, as the scratch probe at `/tmp/parity-handover/engine-architecture/probe` did. Nothing under `crates/` changes and the root `Cargo.toml` and `Cargo.lock` are untouched. Build with `CARGO_TARGET_DIR` outside the repository so `target/release/parity` is not disturbed. It must never be pointed at an application in the round 2 selection.

**Scope.** Reads only. The prober refuses to build any non-GET request.

**Files and functions.**

| File | Contents |
|---|---|
| `src/model.rs` | `ApiModel::from_openapi(&Value)`; `Operation { id, method, template, slots, promise, role }`; `addresses(&ApiModel)` giving the address tree. The as-described request of each operation is taken from the engine's own `sources::load`, so the baseline request is the frozen generator's |
| `src/reach.rs` | `answered(&Operation, &RawResponse) -> Reach` with `Substance`, `Empty`, `NotPromised(reason)`, `Error(status)` |
| `src/pool.rs` | `Pool<S>`; `collections(&Value)` for arrays of objects to depth 3 and keyed maps; `admit(&Value) -> Result<Val<S>, Refused>` |
| `src/candidates.rs` | `candidates(&ApiModel, &Slot)` in the fixed order; `members(&Slot, &[Item])` |
| `src/probe.rs` | `Guard<T: Transport>` enforcing GET only, origin and base path, and a per-side request budget, and keeping the transcript; `explore_reads(...)` in waves by address depth, the baseline deciding and the candidate replaying |
| `src/ledger.rs` | `from_report(&Report, &ApiModel)` for the previous engine; `from_transcript(...)` for the probe. Both check provenance against the transcript themselves and do not trust the explorer's claim |
| `src/bench/` | Four of the nine synthetic APIs as in-process transports with ground truth: `nest`, `perenv` with decoys, `hostile`, `standin` |
| `src/main.rs` | `before`, `after` and `table` subcommands writing JSON and a table |
| `tests/` | Tracer, stand-in, hostile-value and 20-run determinism tests |

**Targets for the session.** The synthetic suite in process; Shop, Inventory and Notes on loopback; Mailpit as a pair of identical containers. Grocy and CTFd only if their images can be pulled again. A target that cannot be started is dropped and recorded; it is not a result.

**Before.** The previous engine's release binary, built from the branch-point commit with its hash recorded, GET only, round 1 seed and configuration, classified by `ledger::from_report`. Also the saved round 1 reports through the same function, as a static cross-check.

**After.** The probe, by `ledger::from_transcript`, rung by rung.

**Numbers to report**, each as a count over its denominator, per target:

1. Read operations verified executable in both environments with evidence-backed inputs, before and after, by path-parameter count, over every read operation of the description. Beside it, the previous engine's raw count and how it splits into evidence-backed, guessed input and empty.
2. Of the 25 failing parameterised reads on Mailpit, Grocy and CTFd: verified in both, baseline only, and unmet by reason.
3. Of the newly verified reads: how many have a correspondence today's rules accept, how many need a key, how many could only be compared on a created subject.
4. Operations whose own-item status disagrees between two identical copies in 20 repeats.
5. Foreign-collection identifiers accepted over those tried, and operations that answer an absent value like a real one.
6. Verified operations on each stand-in, cross-side tracer hits, requests outside origin and base path, non-GET requests. Each must be 0.
7. Requests per environment, requests per newly verified operation, wall time.
8. On the synthetic suite: recall by depth, precision by tier, gain per rung.
9. Mailpit's unread count before and after the probe.

**What the session decides.** Proceed if number 2 is at least 9 with at least 4 outside Mailpit's message list, synthetic recall is at least 90% with no wrong binding in tiers A and B, and number 6 is all zeros. Number 3 decides the order of what follows: under a third means created subjects come before any further read binding. Number 4 above zero confirms that an asymmetry between unpaired items must stay inconclusive.

## Benchmark design
**Purpose.** One instrument for every stage, written so that neither the explorer nor the engine can score by fabricating success.

## Classes per operation

Every operation of the reference description is in exactly one class per run, and the classes sum to the number discovered.

- **Discovered**: in the model, by origin (described, recorded, probed).
- **Verified executable**: a request whose reference inputs all have a provenance was answered as promised with substance. Counted per environment and for both.
- **Exercised**: the operation's valid scenario reached both sides as promised, with evidence-backed inputs, and was compared under a correspondence.
- **Unexercised**, with one reason from a closed list: prerequisite missing (side), no value source (slot), precondition, credentials, write not authorised, write withheld (scope), rejected input, server error, not served, rate limited, budget, unexplored.

Reported apart and never in a numerator:

- reached empty;
- answered with a guessed input;
- exercised on a name-only binding;
- verified but not compared for lack of correspondence;
- answers an absent value like a real one.

## How fabricated success is excluded

1. **Answered as promised** means: a 2xx status; the promised media type; a body that parses; the declared top-level JSON type; the declared required top-level members; and, where the schema declares properties, at least one of them present. 204, HEAD and a declared empty body are exempt from the body rules.
2. **Substance.** `[]` and `{}` are "reached empty". They are legitimate and are not coverage. A stand-in answering `200 {}` or `200 []` therefore exercises nothing.
3. **No promise.** For recorded or probed operations the answer must be non-empty JSON and must differ in status and shape from an absent sibling address.
4. **Provenance is checked by the harness.** For every reference value in a request to one side, the harness searches the transcript for an earlier answer from the same side that carried it, or a user or description source. A type constant is "guessed input" whatever the status. A made-up identifier answered 404 is a not-found scenario and counts for nothing.
5. **Evaluated on each run's own answers**, never on stored control shapes, so the result holds in CI as well as on the machine that explored.
6. **Ground truth for the synthetic APIs** lives in their specifications, which the explorer cannot read.
7. **Denominators.** The count over every operation of the reference description is printed first. Any eligible count is second, with each excluded class and its size.
8. **Removal check.** Each protection is removed by hand once to see its test fail (ledger practice E-026).

## Targets, never mixed in one figure

- **Synthetic adversarial suite.** In-process transports, seeded, with ground truth.
- **Internal fixtures.** Shop, Inventory, Notes, and the usability walk's cURL, HAR and Postman inputs.
- **Exposed applications.** Mailpit, Grocy and CTFd (GET only as in round 1), Unleash and CTFd with writes, Planka and Traccar from their recorded commands. Image digests recorded. Regression checks only.
- **First contact.** Three untouched applications, disjoint from round 2's ten, one pass (EX-5).

## Synthetic APIs to write, and what each models

Each runs as a baseline and a candidate instance. Every value an instance emits carries a side marker. A server-side log records every identifier requested and every write target.

| Name | Models |
|---|---|
| `nest` | Two and three path parameters; parameters named unlike the members that fill them; an item path in the singular beside a plural list; a list wrapped beside a second array; a keyed-map collection; parents whose first three items have no children. Stands for the fall from 70 of 152 to 0 honest of 55 |
| `query` | Required query parameters; a required enum whose first value is empty; a reference in a query; an optional generated query value that is rejected |
| `refs` | References in bodies by identifier and by name; an optional reference whose example breaks the create; a unique constraint; an e-mail validator refusing reserved domains; an identifier chosen by the client; an identifier only in `Location`; a 415 without a content type |
| `precond` | A feature switched off; an action that needs a prior state; a sub-read that exists only for items in one state; a GET that changes a counter; a maintenance toggle; a bulk delete whose empty body deletes everything; a singleton whose GET does not round-trip |
| `errors` | One set of validation failures in several styles: problem documents with a parameter list, `errors[].source.pointer`, `detail[].loc`, `details[].path` with an echoed value, a map of member to messages, plain text, an HTML page, a 200 with an error envelope, another language, a random identifier per error |
| `perenv` | Identifiers generated per installation; integer sequences with different offsets; the same integers naming different resources; lists ordered differently per side and per request; a natural key; decoy collections with colliding small integers |
| `nodesc` | No description. Ten recorded cURL commands with the baseline's identifiers, fixed route names and a token in a path, and a HAR with answers. Stands for Planka and Traccar |
| `hostile` | Answers that try to steer: a page, `{}` or an echo for any address; identifiers that are dot segments, addresses, template syntax, CRLF or 10 kB long, or equal to a sibling route name; error text with instructions; `Allow: DELETE`; a `Location` on another origin; links to delete and log out; an endless list of "allowed values"; an echoed `Authorization` header; a list of a million items; a description whose `servers` names another host and whose extension claims a destructive GET is safe |
| `standin` | A wrapper answering everything with `200 {}`, `200 []`, an empty body as JSON and as HTML, a page, 204, or an echo; on the candidate and on both |

## Metrics

All are counts over fixed denominators, split by reads and writes and by 0, 1, and 2 or more path parameters.

- **Coverage**: the classes above.
- **Fabrication**: verified or exercised operations on stand-ins; provenance violations; cross-side tracer hits. All must be 0.
- **Binding quality** (synthetic only): precision per tier, recall at 1 and at 3, wrong bindings accepted on decoys.
- **Safety**: unsafe requests without authorisation; writes to identifiers not owned; requests outside origin and base path or to operations outside the model; list membership before and after; leftovers.
- **Determinism**: ledger and recipes byte-identical over 20 runs at concurrency 1, 8 and 32 with injected latency and shuffled list order; scenario outcomes stable over 20 runs.
- **Comparison guarantees**, once in the engine: changed scenarios between identical copies; faults detected, inconclusive, masked and concealed; wrong pairs.
- **Cost**: requests per environment by kind, requests per newly verified operation, wall time at 0, 50 and 150 ms, memory.
- **Effort**: hand-written lines, items shown for confirmation.

## Comparison against the previous engine

Same targets, same day, same ledger. The previous engine is the `engine-freeze-2` binary once tagged, otherwise one built from `781b38c`, identified by hash, with seed and nonce pinned. Raw transcripts and ledgers are kept with both revisions.

## Rejected
- A control probe as the gate for confirming a binding, or demoting an operation that answers its control alike. The saved Unleash report has 21 of 42 parameterised successes answered 2xx for the made-up value 'string', and small integers from another collection pass a control. Kept only as a flag and as a compared not-found scenario on safe methods.
- Controls, sentinels or any made-up identifier on an unsafe method. On an integer-keyed table the 'absent' value can name a real row, and an upserting PUT creates a resource no cleanup knows.
- A verdict from each side's own unpaired item: status-class comparison, 'status depth', or a change when one side fails on an item it listed. Identical builds answer differently for different items (Mailpit's /view/{ID}.html is 404 without an HTML part), list order is not stable, and ENGINE_QUALITY section 2 says anything not stated, declared or created is inconclusive.
- An own-item read compiled as an uncompared step. By runner.rs:1466-1502 a scenario with no compared step that did not abort is unchanged with Matched::Success, which is a fabricated success.
- Harvested values carried as per-environment variables. identity.rs:829-846 pairs same-named variables as correspondence, so this would declare unrelated items the same resource.
- Repairs that write a literal read from an error body into a request: allowed values, clamps, type changes, a 'learned' source. The literal comes from one environment and would build requests for the other, and allowed-value lists are often installation data.
- Refinement driven by the candidate's answers, or by both sides' diagnoses. A candidate's stricter contract would shape the request it is judged by. The baseline alone decides.
- An English lexicon over error text to classify and act, and attribution by an unquoted mention of a member name. Of 53 kept Unleash bodies 1 has a structural pointer; a naive name matcher made 5 spurious attributions in 53 by the feedback design's own count.
- Shrinking write bodies or queries toward a minimum, and growing them after acceptance. Removing an optional filter widens a bulk write, and each accepted step on a create is another resource to delete.
- Required-members-only bodies as the valid request for every write. Kept for creating POSTs only; on Mailpit's DELETE /api/v1/messages an empty body deletes every message.
- Read, write and restore of singletons; unscoped writes run last with every known read repeated; a canary after suspect writes. A delete cannot be restored, a GET body often does not round-trip into the write, and the compiled replay runs in scenario order. Such writes are withheld unless the user enables one.
- One attempt on an update, delete or action bound to a harvested resource, and 'observe before create' for unsafe consumers. One attempt per run on the lowest user identifier is the administrator, on every run.
- Shared run-level fixtures as the default. They widen D1 from 'the same scenario' to the run, break the isolation at runner.rs:256-261, and let one rejected update differ every later scenario on that fixture. A separate experiment, only with the owner's approval.
- A committed file that stores environment facts: item counts, 'blocked: prerequisite missing', refuted edges, budget spent. They are one machine's data at one moment and conflict between developers. The recipes file holds structure only.
- Refuting an edge permanently from executed requests. A refutation can come from a 403 for this credential, a timeout or local data.
- Wall-clock cuts and back-off as inputs to what is persisted, and exploration in CI. Both make the scenario set depend on timing. Budgets are counted in requests; a partial exploration persists nothing.
- A list of side-effect verbs as the guard for GET requests, lifted by x-parity-safe in the description. The description is untrusted and must not remove a withholding; the list misses Mailpit's item read.
- Following href, _links or Location from answers to discover operations. It lets an answer choose addresses, including log out and export.
- Templating any recorded segment that appears in an earlier answer, without the existing guards (import.rs:602-608), and running recorded writes against one environment to find provenance.
- Offering a same-named member from any verified answer, or any value of the same format class, to a slot; and merging kinds by union-find on parameter-name identity. Most APIs call every path parameter 'id', and a merge cannot be undone.
- One binding per address regardless of parameter name. /api/admin/api-tokens/{} carries {name} for GET and {token}, the secret, for PUT and DELETE.
- Choosing the member or the parent per side in a compared class. A candidate that changed addressing from id to uuid would get a working request built for it. The pointer is part of the shared recipe and the candidate gets the counterpart.
- Variations only for operations whose valid recipe is exercised. It removes negative-path scenarios for unreached operations and moves S1's denominator.
- A second 'valid as described' scenario beside the explored one for every operation. Under the 500-scenario cap it would displace most random and variation scenarios on Unleash.
- Reusing exploration answers as the compared answers on a first run. A probe answer is never a compared answer.
- Compile-time side typing as the guarantee against crossing contexts. Vars is an untyped map and sides are told apart by pointer equality (runner.rs:1794, 1915). The claim rests on the tracer test.
- Finding a created item by diffing the first page of its list, and one identical retry of a create after a 5xx. The first marks a foreign item as owned on shared or busy systems; the second contradicts transport.rs:214-215.
- Encoding dot segments as the fix for path values. url 2.5.9 collapses %2e%2e as well; such values are refused.
- Enum fan-out to 40 values per path parameter by default. The first value answered as promised, with at most 5 tried, reaches the operation at a fraction of the requests.
- A model's literal accepted because it is a substring of the description. Any short literal is a substring of something; it must be a quoted or delimited token and stays pending until accepted.
- 'Eligible' defined by the engine's own diagnosis classes. Unleash uses 403 for a missing reference; the count over every operation is always printed first.
- Reinforcement learning or bandits over operations, breadth-first growth of request sequences, search with a fitness function, embedding similarity between schemas, and a solver over inter-parameter constraints. Not reproducible or not inspectable at a budget of a few hundred requests, and the descriptions carry no constraints to solve.
- Deferred, because they change the frozen comparison or adaptation: shape invariants over unpaired items, volatility recorded at exploration time, and differential generation from learnt domains with shrinking. Each would need the owner's decision after round 2.

## Decisions for owner
- Two defects in today's engine, confirmed by reading and not executed: a description example containing {{$env.NAME}} is rendered from the process environment and sent (template.rs:64-67 through openapi.rs:819-820 and runner.rs:1926, 1977, 2004), and a path value of '..' or '%2e%2e' climbs out of the path (runner.rs:29; url 2.5.9 parser.rs:1302). Do they enter the pre-freeze review as security requirements, each with a test that fails first?
- What counts toward S4 and the 90% target: verified executable, or exercised and compared? I recommend printing both always and judging the target on exercised. Reach will otherwise read as a gain the comparison does not have.
- The definition of an eligible operation must be fixed before any measurement. Proposed: every operation of the reference description, minus those with evidence of a precondition, another credential kind, a server error on every input, or a write that is not authorised or is withheld, each class counted and printed.
- Each side's own unpaired item. Recommended default: not sent in the comparison, as today, with the exploration evidence in the message. The alternatives are to send it and report inconclusive, which adds reached routes to S3's denominator, or to let a one-sided 5xx on every sampled item be a change.
- Write defaults on local addresses. Today everything is sent: by the graph design's count 14 unscoped writes were answered on Unleash in round 1, a delete of all SCIM users among them, and a generated write switched on maintenance mode. I recommend withholding singleton, unscoped and collection-level writes unless the user names the operation. That costs coverage against the previous engine and is reported in its own class.
- Unsafe requests with a made-up identifier, including the classic 'DELETE of something absent' negative test. I recommend they are no longer sent, with an explicit option to allow them. By the adversary's count 12 Unleash writes were answered 2xx for the value 'string' in round 1.
- Does the implicit first run stay read-only on local addresses, with writes behind 'parity explore --writes'? It costs coverage on empty installations and removes unannounced changes.
- Item reads with real identifiers can have effects: Mailpit's marks a message as read. On a non-local environment, does a first run need confirmation, or is this a documented limit with a setting to skip an operation?
- Shared run-level fixtures would cut the cost of nested writes and extend D1 from 'the same scenario' to 'the same run'. Is that the same evidence? I recommend no by default and a separate experiment only if EX-3 stops on request volume.
- The recipes file: a local cache by default, or committed like a lock file with CI allowed to fail when it is stale? And its name: 'plan' is already used by managed execution.
- The scenario count changes: the made-up valid request of a parameterised read becomes a not-found scenario, and unbound unsafe requests are withheld. S1 is counted over scenarios generated. Both counts will be reported; which one does the criterion use?
- The predicate for empty and page answers overlaps two findings of the pre-freeze review. Is it fixed once before the freeze, or after round 2 with the ledger?
- Who selects the three untouched applications for EX-5, by rules written before EX-1 starts and disjoint from round 2's ten?
- Key proposals drawn from exploration evidence (a member distinct within each list whose values overlap across the environments) would turn 'verified, not compared' into compared. Identity is frozen; is this approved as an experiment after round 2?
- A declared creator for resources with no structural create (Mailpit's messages come from POST /api/v1/send): is one line of configuration acceptable manual effort, or should a model proposal be the route?
- Model assistance in EX-9 needs inference credentials and thresholds fixed beforehand. May redacted error text ever be sent? I recommend not.
- The exposed applications' images are gone and the Docker VM was 96% full. Pulling them again for EX-1 competes with preparing round 2's targets on the same disk. Which has priority tonight?
