# The Map: a persistent, evidence-tiered graph of resources and operations that compiles recipes, not values

Replace one-shot generation with a persistent model of the API: resource addresses, the operations attached to them, and producer-consumer edges saying where each input's value comes from. Edges start as candidates from paths, names, links and recorded traffic, and become usable only when an executed request confirms them against a control. The map stores recipes (operation, pointer, selection rule), never values, so each environment builds the same scenario from its own answers. Exploration asks only for existence; comparison alone asks for correspondence. Feedback repairs the shared request template and never one side, so a regression cannot be adapted away. Coverage becomes a reported per-operation fact with a cause.

## Architecture
## 0. Basis

Read: the mandate, the engine-architecture report, ROUND2_PLAN section 1, EVALUATION section 5, ENGINE_QUALITY sections 8 and 9, the ledger's rules and open questions, and the code cited below at `781b38c`. Nothing was built, run or sent, and nothing in the repository was changed. Seven node scripts under `/tmp/parity-design/scripts/` read the saved round 1 descriptions and reports in `~/.cache/parity-bench/round1/acceptance-1/`; they are the reproducible static baseline for experiment X1.

New measurements from those files (four applications that serve a description, 469 operations):

| Fact | Count |
|---|---|
| OpenAPI `links` | 0 of 469 operations |
| Path parameters with an `example` | 0 of 365; with an `enum`: 10, all Grocy |
| Distinct parameter addresses (collection path plus parameter) | 95 for 365 occurrences; Unleash 44 for 207 |
| Failing parameterised operations with a GET-only producer chain by structure or name | 125 of 129. An upper bound: it includes wrong edges and says nothing about whether lists hold anything |
| Unleash error answers kept in the report | 103 of 319; 79 as `{name, message, details}`, some with `details[].path` such as `/body/parameters` |
| Unleash `POST /api/admin/context` | 15 failures caused by the optional member `project: "my-project"` (foreign key). Only `name` is required |
| Unleash `POST /api/admin/user-admin` | the description's own example e-mail is valid; `make_unique` (`openapi.rs:1109`) replaced it with `...@example.test`, which the API rejects |
| Unleash maintenance | the generated `POST /api/admin/maintenance {"enabled":true}` was answered 204; a later write was answered 503 "in maintenance mode" |
| Unleash writes with no item and no read on their path | 30 operations, 14 answered, among them `DELETE /api/admin/user-admin/scim-users` |
| Planka's recorded identifiers | 5 of 5 appear in an earlier kept answer of another recorded request (`$.items[*].id` of `GET /api/projects`, `$.included.boards[*].id`, `$.included.cards[*].id`) |

What this says: link-following cannot carry the design; the dependency structure is almost entirely in the paths; a binding is a property of about 95 addresses, not 365 parameters; a large part of the write failures needs no error parsing; ungoverned writes already damaged an environment.

## 1. The structural limit, and what replaces what

A scenario is a finished string when `sources::load` returns. `OperationPlan` and `Plans` (`openapi.rs:758-768, 1064`) die inside `generate` (`1426-1772`). The runner can late-bind one variable for one path parameter of a safe request (`Binding`, `scenario.rs:69-84`; `initial_vars`, `runner.rs:1790-1815`), and only from items established in both environments (`identity.rs:1429-1458`).

Three artefacts replace that and outlive generation:

1. **The map** (`model.rs`, new): operations, resource addresses, edges with their evidence. Built offline from every source, refined by execution, saved as `parity.map.json`.
2. **The harvest** (`harvest.rs`, new): per environment, what each executed read returned, with provenance. In memory only.
3. **Recipes** (`plan.rs`, new): per operation, where each input comes from, what must exist first, how to clean up. Scenarios are compiled from recipes.

| Replaced | By |
|---|---|
| `collection_of`, `chain_for`, `create_steps`, `collection_for`, `referenced`, `id_pointer`, `make_unique` (`openapi.rs:953-1238`) | model builder and planner |
| `Binding` and the `{{existing_id}}` branch of `build_scenario` (`openapi.rs:795-823`) | recipe inputs: any number, any location, chained |
| the harvesting half of `discover_identity` (`runner.rs:923-968`) and `IdentityMap.existing`, `existing_items`, `listed`, `unpaired` (`identity.rs:392-403, 438-472, 1428-1484`) | binding resolution over the harvest. `Builder::observe` is fed the same answers and still decides correspondence |
| value following in `import::write` (`import.rs:725-796`) | the `recorded` evidence extractor. The files it writes stay |
| canonical body with every optional member (`openapi.rs:333-335`) | minimal-first body; the full body becomes a variation |

Kept: `Sampler` and `Variations`, the `Scenario`/`Step`/`Extract` model, `execute_step`, the verdict ladder, nondeterminism replays, `diff`, `rules`, identity judging, redaction, `Transport`, `rng.rs`, the `Proposer` abstraction, every parser.

Attachment: `sources::model(config)` beside `sources::load` (`sources/mod.rs:338`); recipe resolution in `run()` where `discover_identity` is called (`runner.rs:193-197`), after state preparation and the credential preflight; a new `parity explore` entry that runs the same preparation, then the loop.

## 2. Nodes

- **Operation**: method, path template, origin (`described`, `observed`, `hypothesised`), slots, yields, role, promise (JSON object, JSON array, text, none, unknown), security.
- **Address** (the resource node): a collection path with parameter names erased plus the parameter after it, for example `/api/admin/projects/{}/features/{}`. Its parent is the nearest enclosing address. Every operation whose path passes through an address shares its binding.
- **Slot**: an input position (an address, a query parameter, a header, a body pointer).
- **Yield**: an output position: a generalised pointer in a successful answer (`$.projects[*].id`), the keys of a dictionary of objects, the last segment of a `Location` header.

Roles are structural. A path with an item path below it is a collection (`GET` lists, `POST` creates). A path ending in a parameter is an item. A static segment below an item is a sub-read or an action. A parameterless path with a `GET` and a write is a singleton. A parameterless write with neither is unscoped. Observation refines this: a `GET` answer holding an array of objects with at least one scalar member whose values are pairwise distinct is a list, whatever the path says and however many arrays the answer has (today's rule accepts exactly one, `identity.rs:1012-1022`).

## 3. Edges and their evidence

`binds(yield, slot)`, `creates(operation, address, yield)`, `removes(operation, address)`, `restores(read, write)`, `alias(address, address)`.

An edge has no numeric score. It has an ordered set of facts, and the strongest decides what the edge may be used for.

| Tier | Evidence | How it is inferred | Use |
|---|---|---|---|
| declared | OpenAPI `links`; `exploration.sources` in the configuration | read from the source | directly; still checked when run |
| confirmed | an executed request | a value from the yield, placed in the slot, was answered successfully in that environment, and a control value naming nothing was not answered the same way. Counted per environment | directly |
| recorded | HAR, Postman | a value in a recorded answer reappears in a later recorded request | directly; checked on the first run |
| structural | paths and schemas | the list on the address's own collection path; a `GET` on an ancestor item whose answer holds a list; the same schema `$ref` in two operations | candidate; must be confirmed |
| named | names | slot name equals a yielded member name that fewer than three addresses yield; slot name splits into resource noun plus member (`config_key`, `featureName`); same slot name as a confirmed slot elsewhere (`/view/{ID}.html`) | candidate; must be confirmed |
| proposed | a model, when enabled | see model assistance | candidate, tried last |
| refuted | executed requests | section 4 | never, until the sources change |

Candidates for a slot are ordered by tier, then by the number of already-bound ancestor slots the producer shares with the consumer, then common path prefix, then path length, then name. At most three are tried.

**Which member of a listed item fills the slot** is decided on evidence from the environment, not a name list: scalar members whose values are pairwise distinct across the listed items and fit the slot's type, ordered by same name, noun plus member, the configured identifier names, document order. At most three are probed. `contextField` gets `name` this way with no rule about the word "field".

**Body and query references**: a member named as a resource noun, or noun plus member (`project`, `projects[]`, `customer_id`), is a `named` candidate to that address's identifying member. Optional references are left out of the minimal body; required ones are bound.

**`creates`**: `POST` on a collection path. The new identifier is looked for in the `Location` header, then in the answer by the member rule, then in the request's own body (client-chosen identifiers: Unleash features are addressed by the `name` that was sent). It is confirmed by reading the item back.

## 4. How a wrong edge is found and removed

- **Control.** Every confirmation is paired with one request whose value names nothing. If the control is answered like the harvested value, the endpoint does not discriminate and nothing is confirmed.
- **Refuted** in an environment when two distinct harvested values (or all, if fewer) are answered like the control while the producer listed something. Refuted in both: the edge leaves the map with a transcript reference and is not retried. Refuted in one and confirmed in the other: kept and marked asymmetric, so the comparison reports it.
- **Coincidence** (another collection's numeric identifiers that happen to exist): the structural producer is always tried first, and a binding that rests on `named` evidence alone is listed for review.
- **Drift.** A comparison run never edits the map. A recipe that stops working is reported and its operation is not covered.

## 5. From the graph to ordered requests

Goal-directed, depth-first and bounded. Not a search over sequences.

```
solve(operation):
  for each address on its path, left to right:
    for candidate in the top 3 binds edges of the address:
      instance = the producer, its shared ancestor slots set to the values already bound
      answer[env] = fetched once per environment, memoised in that environment's harvest
      empty in both  -> remember, next candidate
      bind per environment: member rule, control, first item (or an established pair)
      bound          -> next address
    nothing bound:
      a creates edge exists and both environments authorise mutations
                     -> prerequisite: solve(create), bind from what it returns
      otherwise      -> prerequisite_missing or unbound_input, with the evidence; stop
  then required query and body slots: declared value, bound reference, sampled value
```

- **Several parameters** are one tuple, not independent values. `featureName` is asked of `GET /projects/{projectId}/features` with the `projectId` already chosen. If the first parent has no children, the next two parents are tried.
- **Sub-resources** come through the ancestor rule: `PartID` from `$.Attachments[*].PartID` of `GET /message/{ID}`.
- **Order** is the address tree: producers by depth, creates parent first, cleanup in reverse. Reads still run before writes (`runner.rs:256-277`). Within writes the planner adds a stage: scoped, singleton, unscoped.

At the start of a comparison run the recipes' distinct producer instances are read once per environment in that order. The same answers feed `identity::Builder::observe`, so identity costs no extra request.

## 6. Existence is not correspondence

Each environment is always asked for its own value. What may be claimed depends on the subject.

| Subject | Needs | Comparison |
|---|---|---|
| created by the scenario in both environments | mutation authorised | full; verified correspondence, as today |
| an established pair, or the same identifier listed by both | a stated pair, a declared or accepted key, or shared identifiers | full, as today |
| each environment's own first item | nothing | status class and the scenario's assertions only. Bodies are not compared. Both successful: inconclusive `identity_unresolved`, the operation counted as reached, a key proposed. One side fails on an item it listed itself: a change |

An item listed by one side only is `inconclusive: prerequisite differs`, pointing at the list difference. It is never sent with a made-up value and never unchanged.

A key can be proposed from the harvest itself: a scalar member distinct within each list whose value sets overlap across the environments while the identifier's do not. Proposed only, never applied (decision D1).

## 7. Writes

- **Minimal first.** The valid body holds the required members only, references bound, every unconstrained string in a creating body unique per scenario. The body with every optional member becomes `valid:all_members`.
- **Never change what was already there.** Update, delete and action run on a resource the scenario created. With no creator the operation is `prerequisite_missing` (only existing resources; allowed by `exploration.mutate_existing`).
- **Singletons** are read, written, compared, and written back with each environment's own original answer.
- **Unscoped writes** run last and alone. The reads the run already knows are read again afterwards and any that changed is named in the report.
- **Lifecycle.** Where `creates`, item read, update and `removes` of one address are all confirmed, create, read, list contains, update, read reflects, delete, read is gone is a path in the graph. It is emitted through `parity propose` as a workflow to approve, because ENGINE_QUALITY section 2 leaves longer sequences to a person.

## 8. Feedback

Two layers. Both change the shared template and never one side.

1. From the status alone: 415 sets the described content type (JSON when none) with an empty object; 406 sets `Accept`; 404 on a bound address tries the next candidate; 409 makes string members unique.
2. From the body (experiment X6): find the member by a structured pointer (`details[].path`, `errors[].source.pointer`, `detail[].loc`, a problem document's parameter list, an object keyed by member names), then by an echo of a value that was sent, then by a single mention of a member name. Repairs come from a closed list: bind a reference, make unique, take a listed allowed value, drop an optional member, add a required one, change type, clamp. At most three attempts per operation.

A template is valid when at least one environment accepts it. Repair continues only while both reject. An attempt the two sides answered differently is kept as a scenario, so the comparison reports it.

## 9. Without a description

- Recorded requests become operations by templating. A segment is a parameter when its value is found in an earlier answer: offline for HAR, and for cURL by running the commands in order against the environment they were written for and searching each answer. Ambiguous provenance is settled by the distinctness rule, then identifier names, then the earliest request.
- The user's request stays as written, under round 2 item 4's rules. The templated operation gets its own recipe with each environment's values.
- Symmetry probes, `GET` only: the collection of an observed item, the item of an observed list. A hypothesised operation enters the map only if it answers with non-empty JSON and a canary address beside it does not.
- Links in answers (`Location`, `href`, `_links`): same origin, under the base path, `GET`, same admission test.

## 10. Coverage as a reported fact

`report.operations[]` carries one class per operation per run: `exercised` (compared, or reached and not compared), `asymmetric`, `prerequisite_missing`, `prerequisite_differs`, `unbound_input`, `rejected_input`, `not_served`, `credential`, `server_error`, `not_attempted` (filter, budget, mutation not authorised).

Answered successfully means, for both sides: status below 400; the promised media type; a non-empty body where JSON is promised (204 and `HEAD` excepted); the promised top-level type and required top-level members; and, where a control exists, an answer that differs from it.

The count over every operation of the description is always printed first. The count over eligible operations comes second, each exclusion with its class and evidence.

Variations are generated only for operations whose valid recipe is exercised. For the rest the one valid attempt is reported as not covered.

## 11. What the user reviews

`parity explore`, and the first `parity compare` in a terminal, write `parity.map.json` and print the map as a tree of resources: how one is found, how one is made and removed, on what evidence. Then only the assumptions with consequences:

1. what will be created and deleted, and what cannot be deleted and will be left behind (named `parity-<run>-...`);
2. bindings in use that are not confirmed in both environments;
3. resources whose items are per installation: reached, compared once a key is accepted, with the proposal beside it;
4. addresses treated as the same resource;
5. operations not reachable, grouped by cause, each with the one thing that would change it (a credential, a value for `{column}`, authorisation to write);
6. repairs learnt (an example replaced, a content type added).

`parity map --explain "GET /..."` shows a recipe and the transcript lines behind it. Overrides live in `parity.yaml` under `exploration` (`sources`, `values`, `skip`, `mutate_existing`).

## 12. Against the published approaches

| Approach | Taken | Not taken, and why |
|---|---|---|
| Producer-consumer inference in stateful fuzzing (RESTler) | dependencies between answers and inputs; values from executed answers; cleaning up what was created | breadth-first growth of sequences over hours with fuzzing dictionaries, and a 500 as the oracle. Here the budget is minutes and the output must repeat |
| Operation dependency graph (RestTestGen); property graph refined at run time (Morest) | a graph where satisfied operations unlock dependants; edges added and removed by feedback | name matching as a decision (here it only nominates); random traversal |
| Resource-based sampling from the path hierarchy (EvoMaster) | resources from the hierarchy; create, read, update, delete templates | search with a fitness function; white-box instrumentation; writing rows to the database |
| Link following (Schemathesis stateful, hypermedia) | `links` as the top tier where present; links in answers for discovery | as the main mechanism: 0 of 469 operations declare one |
| Schema similarity | an equal `$ref` as structural evidence that two operations concern one resource | embedding or fuzzy similarity: not reproducible across versions and not inspectable |
| Inter-parameter constraints (RESTest) | its vocabulary for what a repair may express | a solver over annotations descriptions do not carry |
| Reinforcement learning over operations and parameters (ARAT-RL and successors) | feedback reorders candidates | a learnt stochastic policy: not reproducible, and unproven at a few hundred requests |
| Differential regression testing over fuzzing logs; noise subtraction with a second baseline (Diffy) | already present as baseline replays | they assume shared data, or accept manual triage of noise |

Differential comparison changes three things that single-system fuzzing never faces. A dependency edge is needed twice over: it is the recipe by which each environment gets its own value. Adaptation must act on the shared template, or a regression is repaired away on one side. And a created resource is worth more than a found one, because creation is the only automatic source of correspondence.

## Determinism
**The offline model** is a pure function of the bytes of every source and the `generation` and `exploration` settings. Containers are sorted by path and method, and node and edge identifiers are derived from content.

**Exploration** is deterministic given the environments' answers:
- fixed order (addresses by depth then path; candidates in the order of section 3);
- the request budget is reserved in plan order before dispatch, never on completion;
- decisions are taken from answers collected in plan order (ordered buffering, as `runner.rs:954-961` already does);
- no clock and no randomness except `Rng::derive(seed, label)`; `rng.rs` stays pinned;
- unique values come from the existing `{{$unique}}` under a separate exploration scope.

Only a deadline or a cancel depends on timing. Either marks the map `partial`, and a partial map never overwrites a complete one.

**Stored, committable: `parity.map.json`.** Source hash over file contents (today's `config_fingerprint` hashes file names, `runner.rs:93-107`), engine version, seed, and per operation its class, recipe, the evidence tier of each edge with counts per environment, and the alternatives refused with their cause; then the list of assumptions. It holds no answer values, no harvested identifiers, no credentials and no host names.

**Stored, local and not committed: `.parity/explore/<id>.jsonl`.** One redacted line per probe: method, templated address, status, classification, repair chosen, a bounded error excerpt.

**In every report:** for each bound value its provenance (operation, concrete pointer, environment). Scenario identifiers stay `openapi:{METHOD path}#{label}` (`openapi.rs:931`); bound values are recorded per run and not hashed into the identifier.

**A second run:**
- Map present and source hash equal: zero probes. One read per distinct producer instance per environment, then the scenarios. The requests are the same except for live values.
- Sources changed, in a terminal: only operations whose definition changed, and their dependants, are explored again.
- Sources changed, in CI: nothing is explored. New operations are `not_attempted: not in the map`, and policy decides the exit code.
- `parity explore --refresh` explores everything again and prints what was gained, lost or changed. A lost operation is never dropped silently.

**Verdicts** use the existing machinery unchanged. A probe answer is never a compared answer. No exploration outcome and no model output enters the verdict ladder (`runner.rs:1315-1413`) except through the scenarios it caused to exist, which are executed and compared like any other.

**To reproduce a run:** the map, the seed and a pinned `--nonce` give identical requests for identical environment state.

## Safety
**Fabricated success**
- A 2xx counts only under the predicate of section 10: promised media type, non-empty body where JSON is promised, promised top-level type and required members.
- An item answer must differ from its control's answer. A hypothesised operation must differ from a canary address beside it.
- An environment that answers its controls as if things existed is flagged as non-discriminating, and none of its item-level successes count.
- A value with no provenance (a type constant) is used as a control or as a labelled last resort, and its successes are counted in a separate class.

**Concealed regression**
- A binding or a template is adopted when one environment supports it. The other side's failure is kept as a finding, never used to drop the scenario.
- Repairs change the shared template only, and only while both sides reject.
- An attempt the two sides answered differently becomes a scenario.
- A list empty on one side gives `prerequisite differs`, never unchanged.
- CI never explores, so a candidate cannot reshape the plan it is judged by. A refresh prints every operation lost.
- Bodies of uncorresponded items are not compared, so two successes there are inconclusive, never unchanged.

**Invented identifiers**
- Every bound value in a valid scenario carries (environment, request number, pointer). Reference values come only from that environment's own answers or its own creates.
- Nothing is sent to an item address from a type constant when a producer exists but is empty; the operation is `prerequisite_missing`.

**Crossing the two contexts**
- `Harvest<S>` and `Bound<S>` are typed by side, and `build_request` for a side accepts only that side's values, so a crossing does not compile.
- Selection rules (`first`, `paired`) are independent of the other environment's data. Only an established pair links the two, as today.
- A transport wrapper in the tests stamps each side's answers with a marker and fails if a request to the other side carries it.

**Mutation**
- One choke point. A budgeted transport refuses any non-safe method unless `mutations_allowed()` or `--allow-mutations` holds for both environments (`config.rs:1305`, `runner.rs:1140-1154`). One side is never written alone.
- Without authorisation, exploration is `GET` only.
- By default nothing that existed before the run is updated or deleted; singletons are restored; unscoped writes run last.

**Request budget**
- `exploration.max_requests` per environment, with separate caps for mutating requests, three attempts per operation, three candidates per slot, three members per candidate, five items kept per yield.
- A 429 stops the affected class after one bounded wait.
- The budget is enforced in the transport wrapper, so no caller can exceed it. Exhaustion is the class `not_attempted: budget`.

**Untrusted answers and descriptions**
- A harvested value is data. It fills one path segment, a query value or a body leaf: scalar, at most 256 bytes, no control characters, percent-encoded. Dot segments must be encoded too: `PATH_VALUE` leaves `.` unencoded today (`runner.rs:29`), by reading and not run.
- It is never rendered as a template, never placed in a header name or in the host, and never followed to another origin.
- Only the configured environment addresses are contacted. `servers`, link targets and `x-` extensions in a description cannot change the destination or enable writes.
- The map is validated on load like the rules file: a closed schema, operations must exist in the model, no absolute addresses, no templates outside the built-in set.
- All exploration traffic uses the same `Transport`, so managed execution keeps one outbound boundary.

## Expected gain
**Status of these numbers.** They are projections from static analysis of the saved descriptions and from reading the kept error bodies. Nothing was executed. All four applications are exposed, so even a measured gain there is development evidence, not validation. Each experiment's stop condition sits at the low end of its range.

**By path parameters** (valid request answered by both sides; denominators from the handover):

| Path parameters | Today | Expected | What moves it |
|---|---|---|---|
| none | 104 of 144 | 110 to 112 | minimal bodies and uniqueness fix the collection creates (context, segments, user-admin, api-tokens, probably addons); a content type; maintenance restored |
| one | 70 of 152 | 103 to 118 | Mailpit 7 to 9; Grocy 0 to 3; CTFd 1 to 2 without writes; Unleash reads 11 to 14, writes 14 to 20 |
| two or more | 8 of 55 | 32 to 45 | Mailpit 0 to 2; Unleash reads 5 to 7, writes 19 to 28 |
| all | 182 of 351 (179 once Grocy's three empty answers stop counting) | about 245 to 280 | |

**By cause** (operation level; 169 failing operations):

| Cause | Failing | Expected recovered | Why |
|---|---|---|---|
| Path parameter filled with a made-up value | 47 | 21 to 33 | per-environment harvest with the sibling, noun-plus-member and same-slot rules. In CTFd five item reads sit on empty lists and become `prerequisite_missing`; three `{column}` parameters have no producer |
| A second path parameter | 40 | 22 to 32 | tuple binding down the address tree; a created feature opens most of Unleash's nested addresses |
| Own request never sent (setup create failed) | 26 | 18 to 23 | harvest first, so most reads need no create; the remaining creates use minimal bodies |
| Wrong content type | 5 | 3 to 5 | status-directed repair; two act on a project that already existed and are held back by default |
| Required query or body missing or invalid | 6 | 2 to 4 | structured pointers in error bodies (X6) |
| Other (5xx) | 6 | 0 to 1 | only the 503 caused by the maintenance write |
| Precondition or state | 23 | 0 | classed with evidence (the list itself is not served; a feature is off) instead of reported as an unexpected error |
| Authentication | 16 | 0 | reported once as a credential group |

**Other measured classes**
- Setup failed in 60 of 77 scenarios: expected at most 15 of the scenarios that still need a creating setup.
- Fabricated success: Grocy's 3 operations (19 scenarios) of empty answers: expected 0. With enum fan-out the same three generic routes should be reached for real.
- No description: Planka's 6 requests that name a baseline identifier (6 of 11 scenarios were false changes in round 1) should each get a recipe; all 5 identifiers have a provenance in the saved answers. They are then reached by both sides and compared once a key per resource is accepted. The number of further operations found by symmetry probes is not estimated.

**Against the target.** If credential (16), not served or precondition (23), server error on every input (about 5) and inputs with no producer (4) are not eligible, 303 operations remain, and 245 to 280 is 81 to 92 per cent. The 90 per cent target is reached only at the top of the range, on exposed applications.

**What it will not recover**
- operations needing a second credential (16);
- preconditions the API cannot establish: CTFd team mode, Grocy label printing, Mailpit chaos, an external client that must register first;
- inputs that are not identifiers and have no producer (`{column}` three times, `{fileName}`), without a user value or a confirmed model proposal;
- bodies with undocumented structure (batch import, JSON patch) and state machines (revive needs archived);
- application errors on every input;
- comparison of per-installation items without a key: Mailpit's item reads will be reached and stay inconclusive until one key is accepted;
- values an installation computes for itself (M4), pagination beyond a first page, non-JSON APIs.

## Experiments
[
 {
  "id": "X0 Ledger",
  "failure_mechanism": "Coverage is derived by the rig, not reported by the engine (`Summary`, `report.rs:323-343`, has no operation counts). An empty 200 where JSON is promised counts as success (19 of Grocy's 98 unchanged-on-success scenarios; 3 of its 30 answered operations). Error bodies of unchanged scenarios are dropped (`runner.rs:1431-1440`; Unleash kept 103 of 319), so the engine cannot assign a cause.",
  "hypothesis": "A per-operation record written by the engine reproduces the handover's hand classification on at least 90% of the 351 operations, and removes every known fabricated success without removing a real one.",
  "baseline": "Saved round 1 reports at `engine-freeze-1` (`tests/acceptance/round-1/reports/*-default-1.json.gz`; Unleash from `~/.cache/parity-bench/round1/acceptance-1/unleash/default-1.json`), with the tables regenerated by `/tmp/parity-handover/engine-architecture/causes.mjs` and `unleash.mjs`. The stand-in check of H2 is rerun at the branch point (`engine-freeze-2` once tagged, otherwise `781b38c`).",
  "change": "Add `operations[]` and coverage counts to the report; classify each operation after the run into the classes of section 10; apply the strict success predicate; keep the body of a non-2xx answer to a valid request locally (4 KiB, redacted). No request changes.",
  "metrics": "Agreement with the hand classification per operation. Counts equal 104 of 144, 70 of 152 and 8 of 55 under the old predicate; Grocy 27 of 41 under the new one. Stand-in candidates: 0 operations exercised. A list of every operation whose class changed, each checked by hand.",
  "adversarial_tests": "Candidates that answer everything with `200 {}`, an empty body, an HTML page, 204, or an echo of the request. Legitimate empties must still count: 204, `HEAD`, `[]` from an empty list, `{}` where the schema requires nothing. Truncated and binary bodies.",
  "stop_condition": "Agreement below 90%: revise the classes. Any real success lost: revise the predicate. A stand-in still counted: do not proceed to X2.",
  "size": "3 files (`report.rs`, `runner.rs`, the TypeScript mirror in `packages/report`), about 350 lines plus tests, 2 days. It changes what counts as success, so it must not land before the round 2 freeze."
 },
 {
  "id": "X1 Map, offline",
  "failure_mechanism": "No model of the API survives generation: `Plans` is a local slice (`openapi.rs:1064`) and chaining is re-inferred per operation from path shape and discarded (`openapi.rs:953-1238`).",
  "hypothesis": "From the description alone, the true producer of a path parameter is among the top three candidates for at least 85% of addresses, and is the first for at least 60%.",
  "baseline": "`/tmp/parity-design/scripts/bindable.mjs` on the four saved descriptions: a GET-only chain exists for 125 of 129 failing parameterised operations (an upper bound with known wrong edges). Ground truth: all 95 addresses of the four applications labelled by hand from the applications' own documentation, before the builder is written.",
  "change": "New `model.rs`: operations, addresses, slots, yields, candidate edges with tiers, from OpenAPI and from imported requests. `parity map --offline` prints it as JSON. Not wired into generation.",
  "metrics": "Precision at 1 and recall at 3 over the 95 labelled addresses, per application. Byte-identical output over 20 runs on two platforms. Build time for 219 operations.",
  "adversarial_tests": "Synthetic descriptions: `id` in ten collections; a generic `{name}`; two consecutive parameters; a parameter inside a segment (`{ID}.html`); the same noun at two depths; cyclic schema references; 5,000 operations; a description whose `links` point at another host.",
  "stop_condition": "Recall at 3 below 85% or precision at 1 below 60%: revise the rules before any live work. If recall cannot reach 85% without lists of names, the structural approach is weaker than claimed and X9 moves forward.",
  "size": "1 new file of about 700 lines, 400 lines of tests, 120 in the CLI; 3 to 4 days. No engine behaviour changes; it can start on a branch now."
 },
 {
  "id": "X2 Harvest",
  "failure_mechanism": "A list item is offered to a path parameter only if it is established in both environments (`identity.rs:1429-1458`), so per-installation identifiers yield nothing. `Binding` fills one parameter of a safe request (`scenario.rs:69-84`). A list answer with two arrays is not a list (`identity.rs:1012-1022`).",
  "hypothesis": "With reads only: Mailpit 5 to at least 12 of 17; CTFd 53 to at least 54 of 74, with five item reads over empty lists classed `prerequisite_missing`; Unleash reads 59 to at least 64 of 90; Grocy not below 27 real of 41. No fabricated success, no cross-environment value, no rise in false changes.",
  "baseline": "The branch-point engine on the exposed applications (images must be pulled again; they are no longer on disk), GET-only as the round 1 rig ran them, measured with the X0 ledger, three runs, on the same day as the treatment.",
  "change": "New `harvest.rs`; split `discover_identity` (`runner.rs:850-970`) into observation and correspondence; recipes with chained inputs replace `Binding`; controls and refutation; the subject table of section 6; resolved provenance in the report.",
  "metrics": "Read operations exercised per application, split into compared and reached-not-compared. Requests added per environment and wall time. Scenarios changed between identical copies before and after. Verdict stability over 20 runs.",
  "adversarial_tests": "Side markers in every answer, with a transport that fails on a crossing. A server that logs every item identifier requested: each must have been emitted by that server first. A candidate whose item reads all answer 500, one whose list is empty, one that returns another item's data. Lists that reorder per request. Identifiers `..`, `%2e%2e`, an absolute address, template syntax, 10 kB long. Decoy collections with colliding numeric identifiers. A list of a million items.",
  "stop_condition": "Fewer than 12 read operations gained across the four applications, or Mailpit below 10 of 17, or more false changes than the baseline, or any adversarial test that cannot be fixed inside the design: revise or discard.",
  "size": "`harvest.rs` about 500 lines, `runner.rs` about 250 changed, `scenario.rs` 80, `openapi.rs` about 120; 5 days."
 },
 {
  "id": "X3 Enumerate",
  "failure_mechanism": "Only `enum[0]` is tried (`openapi.rs:310-314`). Grocy's entity enum begins with an empty string, so the generic routes over 36 entities were never read and three empty answers counted as success. A collection answered as a dictionary keyed by name offers nothing.",
  "hypothesis": "Trying each enum value of a path parameter on a read (bounded), and treating the keys of a dictionary of objects as identifiers, makes Grocy's three empty-answer operations real successes, opens at least one of by-barcode, transactions and fulfillment, and reaches CTFd's `/flags/types/{type_name}`.",
  "baseline": "X2's result on Grocy and CTFd.",
  "change": "Enum fan-out for path parameters of safe operations, capped at 40 values; each value makes an instance that can be a producer. Dictionary keys as a yield.",
  "metrics": "Operations exercised; requests added; lists made available to other addresses.",
  "adversarial_tests": "An enum of 5,000 values. Enum values that are empty, null or path-hostile. An enum on a mutating operation (no fan-out: first working value only). A dictionary whose values are not homogeneous objects.",
  "stop_condition": "No new real operation on either application: discard.",
  "size": "About 150 lines, 1 day."
 },
 {
  "id": "X4 Minimal-first writes",
  "failure_mechanism": "The canonical body includes every optional member with a made-up value (`openapi.rs:333-335`): Unleash `POST /api/admin/context` failed 15 times on the optional `project`. `make_unique` covers five name patterns and writes a `.test` address the API rejects (`openapi.rs:1101-1115`). The same example name is created by every scenario (409). No content type is sent without a body (415, 5 operations). A generated write switched on maintenance mode and the next write was answered 503.",
  "hypothesis": "Collection creates on Unleash go from 4 of 22 to at least 12 of 22. Setup fails in at most 15 scenarios. The 415 class goes from 5 to at most 2. No 503 from maintenance.",
  "baseline": "Unleash with writes at the branch point, measured with the X0 ledger. Round 1 reference: valid write 35 of 129; setup failed 60 of 77.",
  "change": "Required-only body as the valid request; `valid:all_members` as a variation; unconstrained strings in creating bodies unique per scenario; an e-mail domain validators accept; status-directed repairs for 415 and 406; singletons read, written and restored; unscoped writes last, with the known reads repeated afterwards.",
  "metrics": "Creates answered; setup failures; operations per class; state-changing operations reported; requests per run.",
  "adversarial_tests": "An API where an undeclared member is in fact required (one bounded fallback to the full body). Uniqueness must not touch enum, format or pattern members. A maintenance toggle and a delete-everything endpoint. A candidate that rejects what the baseline accepts, and the reverse: both must end as changes. Non-local addresses without authorisation: zero non-safe requests to either side.",
  "stop_condition": "Creates below 9 of 22, or any state-damage test failing: revise. Minimal bodies doing worse than full bodies on any exposed application: discard minimal-first and keep the rest.",
  "size": "Sampler option about 120 lines, planner about 300, stage ordering in the runner about 100; 4 days."
 },
 {
  "id": "X5 Lifecycles",
  "failure_mechanism": "Only the first path parameter is chained, to depth 3, and each scenario invents its own prerequisites (`openapi.rs:1118-1238`). On Unleash the valid write worked for 1 of 38 operations with two or more parameters.",
  "hypothesis": "With prerequisites ordered by the address tree and subjects created by the scenario: Unleash operations with two or more parameters from 6 to at least 30 of 50; writes with one parameter from 15 to at least 28 of 47. No resource that existed before the run is modified by default.",
  "baseline": "X4's result on Unleash; CTFd with writes enabled at the branch point as a second application.",
  "change": "Planner: create parent first, bind children, clean up in reverse; update, delete and action only on created subjects; second instance where an operation refers to another resource of its own kind; leftovers listed in the report; the lifecycle workflow emitted through `parity propose`.",
  "metrics": "Operations exercised by parameter count; setup requests per scenario; leftovers; writes to pre-existing identifiers (must be 0); wall time; any 429 from the application.",
  "adversarial_tests": "A server that records every write to an identifier it did not issue during the run. A delete that fails. A parent whose first three items have no children. A cycle of required references. Soft delete where the name stays reserved.",
  "stop_condition": "Fewer than 20 of 50: revise. More than three times the baseline's requests, or the application's rate limit reached: the shared-fixture question must be settled before going on.",
  "size": "Planner about 500 lines, runner about 150; 5 days."
 },
 {
  "id": "X6 Feedback",
  "failure_mechanism": "No code reads a 4xx body, and a failed setup aborts the scenario (`runner.rs:2627-2646`). The bodies carry the constraint: `details[].path`, `Project=project-851 does not exist`, a tag `already exists`, `must be a valid email`.",
  "hypothesis": "Of the operations still `rejected_input` after X5 whose error body locates a member, at least half become exercised within three attempts, with no repair that removes the behaviour a scenario is about.",
  "baseline": "The `rejected_input` list after X5 on Unleash and CTFd with writes, and the kept error bodies from X0 on every exposed application.",
  "change": "New `feedback.rs`: locate by structured pointer, then value echo, then a single member mention; repairs from the closed list of section 8; shared template; asymmetric attempts promoted to scenarios.",
  "metrics": "Operations recovered per repair kind. Attempts per success. Share of error bodies located by each method, per application: a result in itself, since only Unleash's 103 bodies are known today.",
  "adversarial_tests": "A body that names a member other than the culprit. A body carrying instructions as text. HTML and 10 MB error bodies. An error containing template syntax. A candidate that rejects what the baseline accepts, and the reverse. A variation whose point is the member the repair would drop.",
  "stop_condition": "Fewer than 3 operations recovered across the exposed applications beyond X5, or any concealment: discard the text cues and keep structured pointers only.",
  "size": "`feedback.rs` about 450 lines, tests about 400; 4 days."
 },
 {
  "id": "X7 Map file",
  "failure_mechanism": "Nothing learnt in a run survives it, and `config_fingerprint` hashes source file names, not their content (`runner.rs:93-107`). Without persistence every run pays for exploration again, and CI would explore.",
  "hypothesis": "A second run sends no probe. The map is byte-identical over 20 explorations of an unchanged environment. Time from `parity init` to a first comparison, exploration included, is under 120 seconds on each exposed application.",
  "baseline": "Request counts and wall time of X5's runs, which explore on every run.",
  "change": "New `plan.rs`: write, load, validate and hash `parity.map.json`; `parity explore`, `parity map`, `--explain`, `--refresh`; no exploration in CI; the review output of section 11.",
  "metrics": "Requests on the first and second run. Wall time to first comparison. Bytes changed between explorations. Lines a person must read in the review output.",
  "adversarial_tests": "A map edited to add a host, a template, or a mutating recipe for an operation not in the sources: refused on load. Exploration cut by the deadline: the complete map stays. A list that reorders between exploration and comparison. A source changed by one operation: only it and its dependants are explored.",
  "stop_condition": "The map differs between identical explorations, or the second run still probes: fix before anything depends on it. Over 120 seconds locally on more than one exposed application: lower the default budgets and report what that costs in coverage.",
  "size": "`plan.rs` about 400 lines, CLI about 350; 4 days."
 },
 {
  "id": "X8 No description",
  "failure_mechanism": "Without a description the scenarios are the 8 to 12 cURL commands, written with one environment's identifiers. In round 1 Planka reported 6 of 11 scenarios changed for that reason; after item 4 they are not sent without a key. Nothing else is discovered.",
  "hypothesis": "Planka: all 6 requests that name an identifier get a recipe chain and are answered by both sides with each side's own identifier. At least 3 further `GET` operations are found and verified by symmetry. No hypothesised operation is admitted on a server that answers every address.",
  "baseline": "Planka (11 commands) and Traccar (12) at the branch point. Offline check already done: `/tmp/parity-design/scripts/planka_shapes.mjs` finds all 5 recorded identifiers in earlier kept answers.",
  "change": "Model builder for observed requests; live provenance search for cURL, offline for HAR; templated operations beside the user's own requests; symmetry and link probes with canaries.",
  "metrics": "Recipes found per literal request. Operations in the model before and after. Hypothesised operations admitted and refused. Requests spent.",
  "adversarial_tests": "A catch-all server answering 200 JSON to any address. `/users/me` beside `/users/{id}`. A numeric segment that is a version. A literal found at several pointers. Identifiers valid only in the candidate. A HAR whose answers hold secrets: only shapes and pointers may persist.",
  "stop_condition": "Fewer than 4 of 6 chains found, or any false operation admitted: revise. No further operation discovered on either application: keep templating and drop the probes.",
  "size": "About 400 lines in the model builder and 250 in exploration; 4 days."
 },
 {
  "id": "X9 Assisted candidates",
  "failure_mechanism": "Some inputs have no producer by structure or name: CTFd's `{column}` three times, Grocy's `{fileName}`, Mailpit's `latest`, which only the description's prose mentions. The offline engine reports them as `unbound_input`.",
  "hypothesis": "Candidates proposed by a model from the digest, then confirmed by probe, bind at least 30% of the unbound slots at a recorded cost per application. Otherwise assistance is not worth shipping for exploration.",
  "baseline": "The `unbound_input` and `rejected_input` lists after X6, on the same engine revision with assistance off.",
  "change": "Extend the digest with the map's structure and the list of unbound slots, without values; accept candidates as data (a literal or a producer and pointer); rank them last; probe them like any other candidate.",
  "metrics": "Operations gained over offline. Proposals confirmed and refuted. Requests, seconds and inference cost per application. The comparison is repeated with the `Recorded` provider so that it can be rerun.",
  "adversarial_tests": "Description text that instructs the model to propose a delete or another host. Proposals with templates, long strings or unknown operations. An audit of the request showing no value, host name, path literal or credential.",
  "stop_condition": "Fewer than 3 operations gained across the exposed applications, or any policy violation: keep it disabled and record the result in the ledger.",
  "size": "About 300 lines over the existing `propose` module; 3 days."
 },
 {
  "id": "X10 Properties without correspondence",
  "failure_mechanism": "An item reached with each environment's own identifier cannot be compared value by value, so a fault in its body is inconclusive until a key is accepted (M8). On an application like Mailpit that is every item read.",
  "hypothesis": "Two checks that need no correspondence detect at least half of the rig's member-removed and type-changed faults on such operations, with no false change between identical copies: every listed item can be read; and the union of member names and types over three items is the same on both sides.",
  "baseline": "X2's result on Mailpit and Planka with the round 1 rig's faults, counting detected, inconclusive and concealed.",
  "change": "Read up to three items per address per environment; compare status class and the union shape; report a shape difference as unsettled unless the owner allows it to be a change.",
  "metrics": "Faults detected, inconclusive and concealed over the rig's denominators. False changes over 20 identical runs. Requests added.",
  "adversarial_tests": "Items with optional members present on one side only by data. Empty arrays against arrays of objects. Null against object. Lists with one item. A fault confined to one item.",
  "stop_condition": "Any false change between identical copies that the three-item union does not remove: discard. Detection below a quarter of the eligible faults: discard.",
  "size": "About 250 lines; 3 days."
 }
]

## Model assistance
**Where it attaches.** As one more source of candidates, in three places:
1. inputs with no producer (`{column}`, a literal such as `latest` that only prose mentions);
2. reference edges that names do not reveal (a body member `feature` that means a parent feature);
3. business workflows, which `parity propose` already does.

It uses the existing `Proposer` abstraction (`propose.rs:239-245`) and its providers. Off by default and behind `--allow-external`, as today.

**What it receives.** The existing digest (`propose.rs:161-233`): operation names, parameter names and schemas, summaries, body shapes, with examples stripped unless asked for. Added: the map's structure (addresses, edges with their tiers) and the list of unbound slots with their failure class.

**What it never receives.** Credentials, header values, answer bodies, harvested values, environment addresses, query strings. Error bodies are untrusted and may hold data, so they are not sent. A separate opt-in could send the message with every echoed value replaced by a placeholder; that is not proposed for the first experiment. One existing leak must be closed first: path segments of imported requests go out verbatim today (`/api/boards/1918620227105457158`, per the architecture report). Only templated paths may leave.

**What comes back.** Data only: a slot, and either literal values or a producer operation and pointer, with a reason. Each is validated (the operation exists in the map, the pointer parses, literals are short scalars) and then probed like any candidate, ranked below every evidence tier. An unconfirmed proposal is never used. The map records "proposed by <provider>, confirmed by probe n".

**What it cannot do.** Add an operation, a host or a header; authorise a write; raise a budget; touch a verdict. A hostile description can at worst waste the candidate budget for a slot.

**How its value is measured.** Experiment X9: the same engine revision and applications, with and without assistance. Reported: operations gained, proposals confirmed and refuted, requests, seconds and inference cost. The answer is saved and replayed with the `Recorded` provider so the comparison can be rerun.

**Without it.** Nothing else changes. Unbound slots are reported with the override that would resolve them (`exploration.values`).

I have not measured any model on this task; no claim about its benefit is made here.

## Risks
- Every expected gain is a projection from static analysis and kept error bodies on four exposed applications. Nothing was executed. First contact with an untouched application may show much less.
- A wrong edge can be confirmed by coincidence when another collection's numeric identifiers happen to exist. Trying the structural producer first reduces this; it does not remove it.
- Exploration with writes changes both environments before the comparison. Applications without a delete accumulate resources, and Unleash's own rate limit already stopped the round 1 rig.
- Operations reached with each environment's own item, and not compared, can be read as coverage. S4 as written counts them. They must be shown apart everywhere.
- Generating variations only for exercised operations changes the number of scenarios, which is S1's denominator. Both counts must be reported, and the owner must decide which one the criterion uses.
- Locating a member from error text by echo and mention is keyword matching on English messages. It is a heuristic, measured separately in X6 and disposable.
- Singular and plural matching for alias candidates is English morphology. Other naming lowers recall; confirmation protects precision only.
- Minimal bodies exercise less. Regressions in optional members would be missed unless `valid:all_members` stays as a scenario with its references bound.
- Adopting a binding that only one side supports can report a change caused by data that differs between the environments. Measure on identical copies before keeping it.
- About 4,000 new lines against a 17,000-line engine, and the chain code in generation is removed. Standing lesson 7 applies: rerun every exposed application before keeping any stage.
- None of this may land before `engine-freeze-2`. The images of the exposed applications are no longer on disk, so every live baseline needs them pulled again and re-measured on the same day as the treatment.
- The map is a second source of truth beside hand-written workflows and the rules file. It can go stale or be edited by hand; the loader must treat it as untrusted.
- "Eligible" can become a way to move a denominator. The count over all operations must always be printed first and every exclusion must carry its class and evidence.

## Open questions
- Decision D1 says identifiers created by equivalent requests in the same scenario correspond. May a resource created once per run be used by every scenario on the same evidence? This decides whether nested writes cost up to four setup requests each.
- Does an operation answered by both sides, each with its own uncorresponded item, count toward S4 and the 90% target, or only once it is compared?
- What is the default for unscoped writes on local addresses? Today they run: 14 were answered on Unleash, including a delete of all SCIM users. I propose running them last and reporting their effect. Excluding unscoped DELETE and PUT by default is the safer alternative and costs coverage.
- May a shape difference across uncorresponded items (X10) be a change, or only unsettled?
- Is `parity.map.json` committed like a lock file, and may CI fail when it is stale?
- How structured are error bodies outside Unleash? Only 103 bodies from one application were available. X0 will answer this.
- How often do numeric identifier collisions confirm a wrong edge on real applications? I do not know.
- Can a path be templated reliably from a single observation (`/users/me` beside `/users/{id}`)? The live provenance search worked on Planka's saved answers; one application is thin evidence.
- Does status-only comparison on each side's own item produce false changes on equivalently prepared environments that are not identical?
- The definition of eligible must be fixed by the owner before anything is measured against the 90% target. Mine is in section 10.
- PUT that creates, and state machines (revive needs archived), are outside this design. Are they worth a later experiment?
- Which untouched applications serve as first contact for this work? Round 2's ten are reserved. A separate set must be chosen and recorded before X2 starts, and each used once.
- I did not verify by execution that a harvested `..` survives as a dot segment in a request address; it rests on reading `PATH_VALUE`.