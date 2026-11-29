# Lockstep evidence loop: probe, diagnose, refine, then replay a plan

Stop choosing every value before the first request. Between loading and comparing, run a bounded, deterministic probe loop that drives both environments through the same side-neutral recipe, each with its harvested values, kept apart by type. Every answer is kept as evidence and diagnosed from status, headers and body into constraints on the next attempt. Names and error wording only propose; an executed request the application accepts is the only proof. The loop emits an inspectable plan of value sources, never literals, and the comparison replays it and sends nothing else. Sending stops depending on cross-environment identity: identity only limits how strongly two reached answers may be compared. What cannot be reached is reported with the application's own reason.

## Architecture
## 0. Basis

Read at `781b38c`: `/Users/ilia/Documents/Coding/x1991labs/crates/parity-engine/src/{sources/openapi.rs, sources/mod.rs, sources/import.rs, sources/discover.rs, scenario.rs, runner.rs, identity.rs, template.rs, transport.rs, config.rs, report.rs, propose.rs, rng.rs}` and `crates/parity-cli/src/{init.rs, propose.rs}`. Nothing was built or run against any application. I ran five read-only node scripts over the saved round-1 reports (`/tmp/parity-design/scripts/{errbodies,diagnosable,producers,zero,maint}.mjs`). All four applications they cover are already exposed. Three facts from them shape the design:

- **Error bodies are usable about half the time.** Unleash's report keeps 103 of 319 error bodies (baseline side, all steps). Among 53 distinct failing requests that were meant to work: 23 carry a constraint a loop could act on (a named or echoed member, "does not exist", "already exists", a foreign key naming `project`, a content type), 24 are a credential-kind refusal, 3 are 429, 1 is opaque, and 2 are `503 "Unleash is currently in maintenance mode"`.
- **A generated write poisoned the run.** Those two 503s were caused by the run itself: scenario 470 sent `POST /api/admin/maintenance {"enabled": true}` and got 204.
- **Structure alone is not enough.** Of the 82 failing one-parameter operations, 63 have a list or create at the path prefix; 19 do not (`{environment}`, `{featureName}` under another prefix, `PartID`, `barcode`), and need matching by parameter name against observed members.

A naive name matcher in my prototype made 5 spurious attributions in 53 ("user", "type" as ordinary words), which is why section 3 requires a pointer, a delimiter or an echoed tracer.

## 1. Shape

Today: sources -> `sources::load` (all values fixed) -> `Vec<Scenario>` -> `runner::run`.

Proposed: sources -> **ApiModel** (kept) -> **Explorer** (lockstep probe loop, evidence log) -> **Plan** (`parity.plan/v1`) -> compiled to `Vec<Scenario>` plus shared fixtures -> the existing comparison, with its verdict ladder untouched (`runner.rs:1315-1413`).

| Today | Becomes |
|---|---|
| `OperationPlan` / `Plans`, private and dropped (`openapi.rs:758-768, 1064`) | public `model::ApiModel { operations, slots }`, built by `openapi::model()` and by an import equivalent |
| One value per parameter from `Sampler` (`openapi.rs:288-431`) | A ranked candidate ladder per slot; `Sampler` is its last rung |
| `collection_of`, `chain_for`, `create_steps`, `referenced`, `singular`, `collection_for`, `id_pointer` (`openapi.rs:958-1238`) build scenarios from path shape | The same rules only propose edges of a kind graph; an edge enters a plan after a probe confirmed it |
| `make_unique` for five names (`openapi.rs:1101-1115`) | A prior, plus `MustBeFresh` learned from 409 or "already exists" |
| `Binding` / `existing_id`, binding fill in `initial_vars`, the identity gate before sending (`scenario.rs:69-84`; `runner.rs:1790-1815, 1156-1193`) | Removed. A harvested value is an ordinary setup step with an `extract`, already per environment (`runner.rs:2511-2551`) |
| `discover_identity` pre-pass of up to 60 reads (`runner.rs:850-970`) | Wave 0 of the explorer; the same answers go to `identity::Builder::observe` (`identity.rs:1007`) |
| HTML page check (`runner.rs:2480-2505`); `classify_match` by status only (`runner.rs:1466-1502`) | One reach oracle used by explorer and comparison |
| Error bodies dropped (`runner.rs:1431-1440`), never parsed | Evidence log, redacted, local |
| No per-operation record (`report.rs:323-343`) | An `operations` ledger in the report |
| Kept unchanged | `Scenario` / `Step` / `Extract`, `execute_step`, diff, rules, identity pairing, nondeterminism replay (`runner.rs:2781-3033`), `rng.rs`, `Variations` (negative cases, now built around the confirmed request) |

The request exactly as the description wrote it stays a compared scenario (`valid:as_described`), so nothing the previous engine compared is dropped.

## 2. Data structures (new `model.rs`, `plan.rs`, `explore/`)

- **`Slot`**: `{ loc: Path | Query | Header | Body(pointer), name, required, declared constraints, kind }`.
- **`Kind`**: a value class shared by slots and observed response members. Union-find with edges `{ basis: Structural | Name | Schema | ErrorNamed | Observed, confirmed }`.
- **`Source`**: the closed grammar a plan stores.
  - `Config(var)`
  - `Described(example | default | const | enum[i] | quoted_in_prose[i])`
  - `Pick { producer, items: JsonPath, member, rule: FirstCommon | MinId | First, under: parent bindings }`
  - `Created { producer, pointer }`
  - `Learned { constraint, literal }`
  - `Generated { type, format, constraints, fresh, stream }`
  - `Synthetic`
- **`Recipe`**: side-neutral `{ fixtures, request, bindings: SlotId -> Source, body members, content type }`.
- **`Val<S: SideTag>`**: a value observed from side S. `render::<S>(recipe, &Pool<S>, env)` takes only `Val<S>` and neutral literals.
- **`Diagnosis`**: `{ reach, class, attributions: [(slot, basis)], findings: [Constraint], message (redacted, at most 300 characters) }`.
- **`Constraint`**: `Required, Type, Format, OneOf, Min, Max, MinLen, MaxLen, MustExist(kind?), MustBeFresh, ContentType`, and per operation `NotServed, MethodNotAllowed, DifferentCredential, NotPermitted, Precondition(text), GlobalEffect`.

Modules: `explore/{mod, evidence, reach, diagnose, harvest, kinds, domain, recipe, shrink, guard}.rs`.

## 3. Diagnosis: how a failed request is read

A pure function of (operation, bindings sent, status, headers, body). The same code serves both sides.

**Reach oracle.** `Reached` requires all of:
- status 2xx;
- where JSON is promised, a non-empty body that parses as JSON (204 only if declared);
- not an HTML page;
- distinguishable from two controls sent once per path family: a sibling address that cannot exist (`<prefix>/__parity_absent_<nonce>`) and, for item reads, an absent identifier of the same format.

Same status, content type and JSON shape as a control gives `NotDistinguished`. That covers `200 {}`, empty 200, single-page fallbacks, catch-all echo servers and "200 with an error envelope". 3xx is never followed.

**Error document.** The body is reduced to items `(pointer?, text)` by structure, not by framework name:
1. an object with a member named `path | pointer | field | param | parameter | loc | instancePath | dataPath | property | source.pointer | source.parameter` beside one named `message | msg | detail | reason | error | title | defaultMessage`;
2. a map whose keys are slots of this request and whose values are strings or lists of strings;
3. otherwise the string leaves under `message | error | detail | title | errors`, or a text body, capped at 8 KiB.

**Attribution to a slot**, strongest first:
- A1: the pointer resolves to a slot (`/body/x`, `body.x`, `["body","x"]`, `query.x`).
- A2: the slot's name appears quoted, backticked or delimited (`Project=`). An ordinary word such as `name`, `type`, `value`, `id` does not count unquoted.
- A3: echo. The text contains verbatim a value sent in exactly one slot. Generated values are tracers, distinct per slot, so an echo is unambiguous. This is what attributes Joi's `"value" must be a valid email. You provided "parity-..."`.
- A4: differential. When nothing is named, change one slot at a time, or halve the optional members, and watch the diagnosis fingerprint.

**Classes.**

| Class | Signal | Next step |
|---|---|---|
| Validation | 400/422 with required, type, format, enum list, range or length wording | The matching `Constraint` on the attributed slot |
| Unknown identifier | 404 on a path with slots whose collection prefix answered 2xx; or "not found / does not exist / no such / foreign key" | `MustExist(slot, kind?)`. Prefixes are probed first, so the outer parameters are already confirmed and the 404 belongs to the innermost unconfirmed slot |
| Not served | 404 on a path with no slot (CTFd `/teams`) | Stop; precondition |
| Conflict | 409, "already exists", "unique", "duplicate" | `MustBeFresh` |
| Content type | 415, or "content-type" wording | `ContentType` from the message or the `Accept` headers |
| Method | 405 with `Allow` | Stop. Recorded only; the `Allow` list never causes a request |
| Authentication | 401, with `WWW-Authenticate`. If the preflight (`runner.rs:432-643`) saw this credential accepted elsewhere: `DifferentCredential` | Stop |
| Authorisation | 403 | `NotPermitted`; stop |
| Precondition | 409 or 412 without uniqueness wording; "not enabled / not configured / mode / maintenance"; 501 | Stop, with the text |
| Rate limit | 429, `Retry-After` | Back off, then stop the environment |
| Server fault | Other 5xx | One further attempt with the minimal body, then stop |
| Unclassified | Anything else | A4 if budget remains |

The fingerprint used for "no progress" is class plus attributed slots, never raw text. Unleash's error bodies carry a random `id` per request.

## 4. Refinement: from finding to next attempt

Each slot has a domain: an ordered list of candidate sources, each untried, accepted or rejected with a class. The rank is fixed and documented:

1. user-provided (environment `variables`, `explore.values`);
2. confirmed earlier for this kind;
3. harvested by kind from the nearest producer, under the same parent binding;
4. described: example, default, const, every non-empty enum member in order, and tokens quoted in the parameter's own description (Mailpit's `"latest"`);
5. learned from errors: `OneOf` literals, a different format sub-class (an e-mail at a registered top-level domain after `.test` was refused), length and range fits, a fresh value;
6. harvested by shape: same format class, at most 3;
7. created by the kind's producer `POST`, only where mutation is authorised;
8. synthetic type constant, labelled.

**Which member of a listed item fills a slot**, tried in order:
- the same name (`ID`, `PartID`);
- noun plus member (`config_key` -> `key`, `strategyName` -> `name`, `projectId` -> `id`);
- an identifier-named slot takes the item's identifier member (`identity::id_member`);
- a slot named as the collection's singular (`{environment}`) takes the identifier, then `name`, `key`, `slug`, `code`.

**Collections** are located generally: any array of objects to depth 3, or a keyed map of similar objects (CTFd's flag types). This also removes the "exactly one array member" limit of `identity.rs:1012-1022`.

**One change per attempt** when a slot is attributed, so a following success is evidence for that candidate. All named slots are changed at once when the application lists several. With no attribution, the least trusted slot changes first.

**Bodies.** Start from required members plus described examples. On an unattributed rejection, shrink towards the minimal body (ddmin over optional members). After the first acceptance, grow greedily so that more surface is compared.

## 5. Search strategy and bounds

Best-first, in waves. Results of a wave are applied in sorted operation order, so concurrency cannot change the outcome.

- **Wave 0**: controls, and every safe operation with no required slot.
- **Waves 1 to d**: safe operations by number of path slots, producers with waiting consumers first.
- **Then, where authorised**: creates in topological order of the kind graph, a second read pass, updates and actions on owned resources, deletes of owned resources last, cleanup in reverse.

**Budgets are counted in requests**, so a truncated run is reproducible from its cut index.

| Budget | Default |
|---|---|
| Attempts per operation | 6 for reads, 8 for writes |
| Request pairs per run | `min(600, 4 x operations + 50)` |
| First-run stage | Reads only, at most 300 pairs |
| Controls | At most 10% of the run |
| Wall-clock stop on a first run | 60 s; the plan is marked truncated with the index |
| Non-local hosts | 10 requests a second |
| Harvest | 5 items per list, 2,000 values per environment, 256 characters per value, 1 page |

For scale: the saved Unleash run made 1,391 requests in 2.96 s locally. At 150 ms a request and concurrency 8, 300 read pairs take about 6 s and 200 serial write pairs about 30 s.

**Give up on an operation** when:
- it is reached;
- attempts are exhausted;
- a required slot has no untried candidate;
- the class is not refinable;
- three refinements gave the same fingerprint; or
- the two sides disagree.

The result is `unmet(slot, class, each side's own message)`.

## 6. Exploring is separate from pairing

There is one search and two contexts. Both sides receive the same recipe, each rendered from its own pool. Decisions use the two diagnoses' classes, never the other side's values. No correspondence is needed to send.

**Divergence.** If the baseline accepts a recipe and the candidate rejects it, or the reverse, refinement of that operation stops and the recipe is emitted as a compared scenario. A recipe the baseline accepts is never abandoned because the candidate refuses it, so adaptivity cannot route around a regression. Lockstep also keeps the two environments' state in step during writes.

**Selection rule decides comparison strength.** At comparison time the rule is the strongest available, and it caps the equivalence class:

| Rule | Basis | Comparison |
|---|---|---|
| `Created` | Equivalent requests in the scenario (`Correlation`) | Verified |
| `FirstCommon` | The identity map's pairs or declared keys (today's `identity.rs:1429-1458`) | As today |
| `MinId` / `First` | Each side's own item, no correspondence | Observed equality if literally equal; any difference is `identity_unresolved` with the key proposal; never recorded as a pair |

A list whose order varies between two reads uses `MinId`.

## 7. Reads first, and what happens without authorisation

Reads always run first.

**Suspect GETs.** A safe-method operation whose last literal segment or summary is a side-effect verb (`print, send, delete, logout, reset, purge, trigger, run`) is withheld like a write unless marked `x-parity-safe`. Grocy has five `printlabel` GETs.

**Without mutation authorisation** no unsafe request is sent, in exploration, shrinking or diagnosis.
- Each write operation gets a dry recipe: every slot bound to a source that reads confirmed, reported as `planned, not sent`, never as covered.
- A read whose only source is a create is `prerequisite_missing`, naming the create that would supply it.

**With authorisation**, writes are serial per environment.
- Ownership: exploration never iterates on `DELETE`, `PUT` or `PATCH` against a resource this run did not create; such an operation gets one attempt.
- Global effect: a write to a slot-free path that has a `GET` is read first and restored afterwards, sent last, and followed by a canary probe. If previously reached canaries change class, the operation is flagged `GlobalEffect`.
- Slots with sensitive names (password, token, secret) are never iterated.
- Every created resource is deleted, or listed as left behind.

## 8. What kind of technique each part is

- **Constraint solving (exact, small).** Per-request finite domains with unary constraints, plus two binary ones: parent-child consistency of nested path slots, and one value per kind inside a recipe. Ordered backtracking over at most about 8 slots. Topological ordering of producers. No SMT.
- **Heuristics (propose only).** Kind edges from names and path shape; the error lexicon; the candidate rank; quoted prose values; the side-effect verb list. Each is gated by an executed request and costs budget when wrong, never correctness.
- **Property-based generation with shrinking.** Typed generators on `Rng::derive(seed, "explore" + op + slot + attempt)`; ddmin and grow on bodies; later, seeded valid variants drawn from accepted value classes instead of the schema, with differences shrunk to a minimal request (experiment X8).

**Research directions.** Adopted: dependency and operation graphs (as hypotheses confirmed by observation), constraint-based generation, feedback, adaptive best-first search, create-use-read-delete synthesis. Not adopted: reinforcement learning or bandits (reproducibility under small budgets), random fuzzing, state-machine inference.

## 9. Attachment points

- `runner.rs:167-202`: `explore::run` after `check_credentials`; its wave-0 answers feed `discover_identity`'s builder.
- `runner.rs:2149-2172` (`send`): wrapped by `explore::guard` (origin and base path, budget, throttle).
- `runner.rs:1902-2034` (`build_request`): reused by a single-side `probe::<S>()`.
- `runner.rs:256-277`: fixtures run once per environment before the read phase.
- `runner.rs:93-107`: fingerprint gains source content hashes and the plan hash.
- `sources/mod.rs:151-334`: `load` returns the model beside scenarios.
- `import.rs:612-636, 725-760`: identifier-shaped segments of imported requests become slots.
- `report.rs:38-71, 323-343`: new reason codes `UnmetPrerequisite`, `NotDistinguished`, `PlannedNotSent`, and the ledger.
- CLI: `parity explore`, `parity plan show|diff`, `compare --explore=auto|never|refresh`. `init.rs:226-313` prints the plan summary.

Work happens on a research branch behind `explore.mode: off`. Nothing enters `crates/` on `main` before `engine-freeze-2`.

## Determinism
**Deterministic given the answers.**
- Operations are sorted; the candidate rank is fixed.
- Random streams are derived per (operation, slot, attempt) from the pinned `rng.rs`.
- Wave results are applied in sorted order, whatever the arrival order.
- Budgets are counted in requests. The wall-clock stop records the request index it cut at, and `--explore-budget <n>` reproduces the same prefix.
- Diagnosis is a pure function. Its fingerprint ignores volatile text such as request ids and timestamps.
- A list whose order varies between two reads uses `MinId` instead of position.
- Write probes use `{{$unique}}`, which depends on the run nonce; `--nonce` pins them.

**Stored.**
- `.parity/plan.json` (`parity.plan/v1`):
  - engine version, seed, budgets;
  - a sha256 per source by content, and one per operation;
  - per operation, a status: `reached_both`, `reached_baseline_only`, `reached_candidate_only`, `diverged`, `planned_not_sent`, `unmet(class)`, `not_attempted(budget | rate_limited)`;
  - the chosen recipe as `Source` expressions with its selection rule;
  - the attempt ids that support it;
  - every alternative tried and refused, with class and each side's own redacted message;
  - `synthetic` and `proposed_by` labels.
  It holds no harvested literal and nothing from one side that the other did not also produce.
- `.parity/evidence/{baseline,candidate}.jsonl`: one line per probe (sequence, operation, source of each binding, status, content type, size, shape digest, diagnosis). Redacted by the existing `Redactor`, local only, never uploaded by default.

**A second run.** With a plan whose hashes match, no probe is sent. The plan compiles to scenarios and fixtures, and the comparison sends exactly what it names.
- Values are re-derived each run by executing fixtures, so reseeded environments with new identifiers still work.
- A recipe that no longer yields a value gives `prerequisite_missing` with a hint to run `parity explore`. Nothing is silently re-explored unless `--explore=auto` finds no plan, or `refresh` is passed.
- A changed description re-explores only operations whose own hash changed.
- A refresh tries recipes in the same rank order, so one the baseline accepts is retried first and a candidate that now refuses it shows as divergence.

**Scenario ids** stay `openapi:{operation}#{label}`. Bound values are recorded per run, not hashed into the id. Coverage is counted from the replayed comparison, never from a probe.

## Safety
**Cannot fabricate success.**
- `Reached` needs a 2xx, the promised body kind, and an answer distinguishable from the two controls (section 3 of the architecture).
- Only the plan's valid recipe counts, and only when the replayed comparison also reaches it in both environments.
- The denominator is every operation in the model. `not_attempted`, `planned_not_sent` and excluded classes are counted and printed; a figure is given both over all operations and over eligible ones.

**Cannot conceal a regression.**
- Exploration emits no verdict.
- A recipe one side accepts and the other refuses is emitted and compared, never replaced.
- The as-described request stays a compared scenario.
- Positional selection caps the result at observed equality or `identity_unresolved`, and is never written to the identity map.
- No comparison rule is added or widened.

**Cannot invent identifiers.**
- Where a producer is known and lists nothing, no item request is sent: `prerequisite_missing`.
- A synthetic value is the last rank, labelled, and counted separately.
- A model-proposed literal must be a substring of the description (see model assistance).
- The plan stores sources, not identifiers.

**Cannot cross contexts.**
- `Val<BaselineSide>` cannot be passed to a candidate request: a compile error, with a compile-fail test.
- A literal learned from an error text becomes a neutral plan constant only if each side's own evidence produced it.
- Evidence files are per side.
- Secret-shaped values and members with sensitive names never enter the value pool, so a credential echoed in a response cannot reappear in a request or a file.

**Cannot mutate without authorisation.** The existing guard (`runner.rs:1140-1154`, `config.rs:1305`) is applied at the probe choke point as well. Shrinking and diagnosis never change the method. Suspect GETs are withheld. The ownership and global-effect rules restrict exploration further than the authorisation does.

**Cannot exceed a budget.** Each attempt consumes one unit of a finite counter. No request is repeated with identical bindings. Graph depth is capped at 4 with a visited set. Response and text sizes are capped. Three consecutive 429s stop that environment.

**Untrusted answers and descriptions cannot steer.**
- The operation set is closed: only operations of user-provided sources are sent.
- Harvested data can only fill a slot as an encoded path segment, query value, header value (CR and LF refused) or JSON leaf. It can never become a path template, method, host, scheme or header name.
- `Location`, `Allow`, links and text are never followed or executed.
- The guard refuses any URL whose origin or base path differs from the configured environment (`TransportErrorKind::Blocked`).
- Credentials are attached only from configuration and never from a harvested value. The existing rule at `runner.rs:1922-1925, 1989-2003` is extended to every bound value.

**Two defects found by reading, not executed.** Both must be closed before response-derived values exist.
1. Generated strings are rendered by the workflow template engine. A description `example` of `{{$env.NAME}}` in a query, header or body would be expanded from the process environment and sent (`template.rs:64-67` via `runner.rs:1926, 1977, 2004`). It is also not registered as a secret. Fix: bind values only as variables, which are not re-rendered, and mark description literals as literals.
2. `PATH_VALUE` leaves `.` unencoded (`runner.rs:29`). A path value of `..` is normalised by the URL parser and moves the request up one level. Fix: refuse `.` and `..` as path values.

## Expected gain
These are estimates. I assigned each failing operation a likely outcome by reading the saved descriptions and status codes; the reports hold no error bodies for unchanged scenarios, and all four applications are exposed. They are hypotheses for X1 to X5 to test, not results. Regime as measured: Mailpit, Grocy and CTFd with GET only, Unleash with writes.

**Reads** (222 operations; 147 answered, 144 with a real body; 75 failing)

| Cause | Failing | Expected reached | Why |
|---|---|---|---|
| Made-up path value | 29 (9 + 3 + 10 + 7) | 14 to 23 | Each side's own item from the list. Mailpit `message/{ID}` family 7 to 9; CTFd 2 to 6 (`config_key` -> `key`, keyed map of flag types; 4 lists are empty and need a create); Grocy 1 to 2; Unleash 4 to 6 |
| Second path parameter | 9 (2 + 1 + 0 + 6) | 4 to 8 | Parent-consistent nested selection; `{environment}` by kind name; Unleash features created once. Read-only this is 0 to 3 |
| Own request never sent (setup create failed) | 10 | 5 to 7 | Reads prefer an existing item (default context fields, the admin user); creates are repaired by feedback |
| Precondition or state | 19 | 0 | All 19 are named with the application's reason where its body gives one |
| Authentication | 6 | 0 | Classified as a different credential kind |
| Other 5xx | 2 | 0 to 1 | |
| Total | 75 | 23 to 39 | |

Reads answered: 147 becomes 170 to 186 of 222.

Per application:
- Mailpit: 5 becomes 12 to 16 of 17.
- Grocy: 27 real becomes 29 to 33 of 41. The 3 empty answers stop counting; enum fan-out past `""` reads the generic routes properly.
- CTFd: 53 becomes 55 to 59 of 74.
- Unleash reads: 59 becomes 72 to 78 of 90.

**Writes** (Unleash only: 129 operations, 35 valid, 94 failing)

| Cause | Failing | Expected reached | Why |
|---|---|---|---|
| Made-up path value | 18 | 9 to 14 | `projectId` from the list, feature and strategy created |
| Second path parameter | 31 | 14 to 24 | The `projects/{projectId}/features/{featureName}/environments/{environment}` family |
| Own request never sent | 16 | 10 to 12 | See setup below |
| Required query or body invalid | 6 | 3 to 5 | Pointer and echo attribution |
| Wrong content type | 5 | 4 | One is an unowned collection delete: sent once, not iterated |
| Precondition | 4 | 0 to 1 | |
| Authentication | 10 | 0 | |
| Other 5xx | 4 | 0 to 2 | One 503 was the run's own maintenance toggle |
| Total | 94 | about 40 to 62 | |

Valid writes: 35 becomes about 75 to 97 of 129.

Setup failures, of 77 scenarios with a setup: 60 becomes about 15 to 17.
- Recovered: context (14 scenarios, the foreign key names `project`), tags (9) and segments (8) through freshness, user-admin (8 through the e-mail class, 2 through one shared fixture instead of eight creates), api-tokens (2), projects/environments (0 to 2).
- Not recovered: addons (10), feedback (3), user tokens (2).

**By path parameters, all methods**

| Path parameters | Now | Expected |
|---|---|---|
| None | 104 of 144 | 109 to 114 |
| One | 70 of 152 | 107 to 125 |
| Two or more | 8 of 55 (6 real) | 30 to 46 |
| Total | 182 of 351 | 246 to 285 |

Over operations with no stated precondition and no other credential kind (351 minus 39 = 312), that is 79% to 91%. The 90% target is at the optimistic edge and is not claimed.

**Fabricated success.** Grocy's 19 empty-200 scenarios stop counting. Expected fabricated successes on the stand-ins: 0.

**Description-less applications.** Planka and Traccar had 8 to 12 cURL commands each. Planka's 6 of 11 scenarios changed through the baseline's identifier should become reads sent with each side's own identifier wherever the recording contains the list request. I cannot count this without the recordings' structure.

**What it will not recover.**
- Features switched off, and other stated preconditions.
- Other credential kinds.
- Validation that names nothing (Unleash addons).
- State-machine prerequisites (archive then revive).
- Data only traffic creates (metrics applications, stock transactions).
- Multipart uploads and JSON-patch bodies.
- Parameters that take a member name (`statistics/{column}`), without a hint.
- Anything behind a rate limit, and operations absent from the sources.
- Identity. Item reads reached by each side's own item, where identifiers are per installation, are reached but not compared under correspondence; value differences stay `identity_unresolved` until a key is declared. Mailpit gains coverage, not detection.

## Experiments
[
 {
  "id": "X0 Reach oracle and per-operation ledger",
  "failure_mechanism": "An empty 200 where JSON is promised counts as success (Grocy: 19 of 98 unchanged-on-success scenarios are 0-byte answers); two environments both answering a page or a catch-all 200 pass; no per-operation record exists, so coverage is derived by the rig and can be inflated.",
  "hypothesis": "A single reach test (2xx, promised body kind, distinguishable from an absent-address control and an absent-identifier control) removes every fabricated success without removing a real one, and makes coverage a reported fact.",
  "baseline": "Engine at 781b38c. Replay of the saved round-1 answers through the scratch probe crate (/tmp/parity-handover/engine-architecture/probe) gives Grocy 30 operations answered of which 27 have a body, CTFd 53, Mailpit 5. Fixtures Shop, Inventory, Notes via scripts/measure-discovery.mjs. Engine revision, seed and pinned nonce recorded.",
  "change": "explore/reach.rs used by classify_match (runner.rs:1466-1502) and by the page check (runner.rs:2480-2505); two control requests per path family; an operations block in Summary (report.rs:323-343) with discovered, attempted, reached_both, reached_one, unmet by class, not_attempted. No exploration yet. The empty-200 part overlaps a pre-freeze review finding and must be coordinated with it, not duplicated.",
  "metrics": "Fabricated successes on stand-ins (must be 0). Grocy replay: 19 scenarios reclassified, 30 becomes 27 operations. Unchanged counts on CTFd, Mailpit and the three fixtures. Control requests as a share of all requests (target at most 10%). Operations wrongly demoted on fixtures (must be 0).",
  "adversarial_tests": "In-memory transports for: 200 {} to everything, on both sides and on the candidate only; HTML with a JSON content type; empty 200; 204 undeclared; a catch-all that echoes the requested path in a JSON body; a 200 error envelope for unknown identifiers; a 302 to a login page; an operation that legitimately answers [] beside a 404 control (must count); the same beside a catch-all (must not count).",
  "stop_condition": "Discard the control probes, keeping the body-kind rule, if they demote any real operation on the fixtures or exposed applications, or cost more than 10% of requests. Revise if any stand-in still yields a success.",
  "size": "3 files, about 350 lines plus 250 of tests, 1 day."
 },
 {
  "id": "X1 Each environment's own item: evidence log, wave 0 and 1, plan v0",
  "failure_mechanism": "A read with one path parameter is sent with a made-up value. The only late binding offers a list item only if it is established in both environments (identity.rs:1429-1458), so with per-installation identifiers nothing is offered. Round 2 item 6 turns none of the 22 made-up-path-value reads on Mailpit, Grocy and CTFd into a success.",
  "hypothesis": "Harvesting per environment and binding through an ordinary setup extract, with no identity gate, reaches at least 9 of those 22 with mutation off, with 0 fabricated successes and 0 new changed scenarios between identical copies; value differences end as identity_unresolved.",
  "baseline": "781b38c release binary on Mailpit, Grocy and CTFd started from scripts/eval/targets-acceptance-1.mjs with images pinned by digest, same seed and configuration as round 1, measured by a new scripts/research/explore-bench.mjs that prints the X0 ledger. These applications are exposed, so this is a development measurement. Expected baseline: 0 of 22.",
  "change": "model.rs kept from openapi::generate; explore/{mod,evidence,harvest,recipe}.rs for safe operations with at most one path slot; the general collection locator; member matching rules; Val<S> side typing; plan v0 with compile to Scenario setup extracts; Binding and the pre-send identity gate bypassed under explore.mode: plan. Also the two fixes named under safety: literal binding instead of template splicing, and refusal of '.' and '..' as path values.",
  "metrics": "Of the 22: reached in both, reached in one, unmet by class. Reads answered per application over the fixed denominators 17, 41, 74. Changed scenarios in 20 identical runs. Outcome distribution of newly reached reads (unchanged, identity_unresolved, rule_needed). Requests added and seconds added.",
  "adversarial_tests": "Tracer environments whose every returned value carries a side prefix, over 1,000 generated API shapes with a pinned seed: no request to one side contains the other's prefix, and neither does the plan or the other side's evidence file. Compile-fail test for Val<B> in a candidate request. Empty list on both sides sends no item request. List on one side only gives reached_baseline_only. Identifier values '..', 'a/b', 'a?x=1', a full URL, CRLF, 1 MB: no request leaves origin and base path. An example of {{$env.HOME}} is sent literally. A response echoing the Authorization header: the credential never enters the pool, plan or evidence. Lists in different orders with a shared key: positional items are not labelled as the same resource.",
  "stop_condition": "Discard if fewer than 5 of 22 are reached, if any tracer leak occurs, or if identical-copy runs gain a changed scenario. Revise the member-matching rules if reach is between 5 and 8.",
  "size": "7 new files, about 1,300 lines plus 600 of tests; about 150 changed lines in runner.rs and openapi.rs. 4 days."
 },
 {
  "id": "X2 Kind graph for nested addresses and producers that are not the path prefix",
  "failure_mechanism": "Success is 8 of 55 with two or more path parameters. Only the first parameter is chained, and 19 of the 82 failing one-parameter operations have no producer at their path prefix: the value lives under another address or under a member of the same name.",
  "hypothesis": "Kinds built from parameter-name identity across operations and from observed members, with parent-consistent selection, enum fan-out past empty members, keyed-map collections and quoted description values, reach at least 4 more read operations on the three read-only applications and at least 3 Unleash reads with mutation off.",
  "baseline": "The X1 revision on the same four applications and configuration. Unleash started as in round 1 with its rate limit raised by its own setting.",
  "change": "explore/kinds.rs (union-find with edge basis and confirmation) and explore/domain.rs (candidate ladder ranks 2 to 6). Waves to depth 4. Dependent selection: among the first 5 parents, the first whose child source is non-empty. The absent-identifier control once per kind.",
  "metrics": "Reads with two or more path slots reached, of 12 (Mailpit 2, Grocy 3, Unleash 7 failing). One-parameter reads without a prefix producer reached. Confirmed against refuted edges by basis, which is the precision of each heuristic. Requests per newly reached operation.",
  "adversarial_tests": "A fake API where a same-named parameter means two different resources: the refuted edge must not enter the plan and must cost at most 2 probes. A cyclic kind graph terminates. A parameter whose every candidate is accepted is flagged non-discriminating. An enum whose first member is '' is skipped. A keyed map with 10,000 keys harvests 5.",
  "stop_condition": "Discard a basis whose confirmed share is under 30% after 50 trials. Discard the experiment if fewer than 3 operations are gained across the four applications, or cost exceeds 15 requests per gained operation.",
  "size": "2 new files, about 700 lines plus 400 of tests. 3 days."
 },
 {
  "id": "X3 Diagnosis only: classify every failed valid request and report it",
  "failure_mechanism": "No code reads a 4xx or 5xx body. A failed valid request is 'unexpected error' whatever the application said, and the reports keep 43 of 259 such bodies on Unleash.",
  "hypothesis": "Status, headers and the generic error-document reader assign the right class to at least 90% of labelled failing requests, and attribute a slot correctly wherever the body names or echoes one, with no wrong attribution from ordinary words.",
  "baseline": "Today every such scenario carries the same reason. Labelled set: the 53 distinct Unleash requests already classified by /tmp/parity-design/scripts/diagnosable.mjs (23 with a usable constraint, 24 credential kind, 3 rate limit, 2 maintenance, 1 opaque), extended with the evidence logs X1 and X2 produce on the four exposed applications, hand-labelled before the classifier is run on them and frozen as tests/research/evidence-corpus.",
  "change": "explore/diagnose.rs: error-document reader, attribution A1 to A3, the class table, the volatile-free fingerprint. Report only: the unmet-prerequisite reason with the application's redacted message. No retry.",
  "metrics": "Class accuracy and per-class precision and recall on the corpus. Attribution precision (target at least 0.95) and recall. Share of failing operations whose report line names a cause. Planted secrets in messages (must be 0 after redaction).",
  "adversarial_tests": "Table tests for each error shape (pointer and message pairs, member-to-messages maps, problem documents, plain text, HTML). Prompt-like and instruction-like texts have no effect beyond a class. A 10 MB body, a deeply nested body, a body that is valid JSON but a string. Messages with a random id per request give a stable fingerprint. Messages in another language fall to status-only without a wrong class. A credential inside an error text is redacted.",
  "stop_condition": "Discard the text lexicon, keeping pointer, echo and status rules, if class precision is under 0.9 or attribution precision under 0.95 on the frozen corpus. Do not tune against the corpus more than twice.",
  "size": "1 new file, about 600 lines plus 500 of table tests. 3 days."
 },
 {
  "id": "X4 Refinement of a single request from the application's own answer",
  "failure_mechanism": "A rejected request is never tried again. On Unleash the valid write worked for 35 of 129 operations; creates fail on a reference written as a name (project), on a name every scenario reuses (409), on a reserved-domain e-mail, and on a missing content type.",
  "hypothesis": "Feeding findings back as constraints reaches at least 55 of 129 valid writes without multi-step prerequisites, and cuts failed setups from 60 of 77 to at most 25. Each rung adds measurably: (a) status only, (b) plus pointer, name and echo attribution, (c) plus lexicon constraints, (d) plus differential shrinking.",
  "baseline": "781b38c on Unleash with the round-1 configuration (writes on, local address): 35 of 129, setup failed in 60 of 77, from the cached report at ~/.cache/parity-bench/round1/acceptance-1/unleash/default-1.json, re-measured live before the change with a pinned nonce.",
  "change": "Ladder ranks 5 and 8, tracer values, MustBeFresh, MustExist, OneOf, Format sub-classes, ContentType; explore/shrink.rs (ddmin over optional members, then grow). The lockstep divergence rule. Per-operation budget 8. No iteration on sensitive-named slots.",
  "metrics": "Valid writes reached of 129 per rung. Failed setups of 77. Attempts per reached operation. 429 count. Resources left behind (must be 0 where a DELETE exists). Diverged operations between identical copies (must be 0).",
  "adversarial_tests": "A server that always answers 400 with a new allowed-values list: stops at the budget. Candidate rejects what the baseline accepts: the scenario is emitted and reported changed, and no alternative value replaces it. An error text listing 'DELETE /users' as an allowed value: sent only as data in the attributed slot. A 405 with Allow: DELETE sends no DELETE. Mutation not authorised: zero unsafe requests, shrinking included. A login endpoint is attempted once. Pinned nonce gives byte-identical probes in 20 runs.",
  "stop_condition": "Discard rung (c) if it adds fewer than 8 operations over (b), and rung (d) if fewer than 4 over (c) or more than 12 requests per gained operation. Discard the experiment if (b) reaches fewer than 45 of 129.",
  "size": "2 new files and 3 changed, about 800 lines plus 500 of tests. 4 days."
 },
 {
  "id": "X5 Prerequisites by creation: write graph, shared fixtures, ownership, global effects",
  "failure_mechanism": "Each scenario creates its own prerequisites and there is no order between scenarios; nesting dominates write failures (1 of 38 writes with two or more path parameters). A generated write changed global state in the measured run: POST /api/admin/maintenance {enabled: true} answered 204 and later writes answered 503.",
  "hypothesis": "Creating each needed resource once, in topological order, and using it for every dependent operation, reaches at least 25 of the 50 Unleash operations with two or more path parameters (6 today) and brings valid writes to at least 75 of 129, while leaving both environments as found.",
  "baseline": "The X4 revision on Unleash, plus 781b38c for the previous-engine comparison.",
  "change": "Created sources (rank 7); run-level fixtures executed once per environment; topological creates; second read pass; ownership rule; save and restore for slot-free writes that have a GET; canary probe after suspect writes; reverse cleanup; the planned-not-sent ledger for runs without authorisation.",
  "metrics": "Operations with two or more path slots reached of 50. Valid writes of 129. List lengths before and after exploration on every collection (must be equal). Operations flagged GlobalEffect and whether state was restored. Changed scenarios in 20 identical runs after exploration with writes. Dry recipes produced with mutation off.",
  "adversarial_tests": "A toggle endpoint that disables the API: detected by the canary, restored, flagged, and later operations still succeed. A create with no DELETE: reported as left behind with its per-side identifiers in the evidence file only. An update or delete bound to a harvested resource is attempted at most once. Mutation off on a non-local address: zero unsafe requests and a complete list of what would be sent. A create that succeeds on one side only stops that branch and is compared. Rate limit after N creates: back-off, then not_attempted(rate_limited).",
  "stop_condition": "Discard shared created fixtures, returning to per-scenario creates with learned freshness, if identical copies gain any changed scenario or list lengths differ after cleanup. Discard the experiment if fewer than 15 of 50 are reached.",
  "size": "3 new files and 2 changed, about 900 lines plus 600 of tests. 5 days."
 },
 {
  "id": "X6 Sources without a description: imported requests become a model",
  "failure_mechanism": "Applications without a description did worst: 8 to 12 cURL commands written with one environment's identifiers. Planka: 6 of 11 scenarios changed because the candidate was asked for the baseline's identifier; a cURL import's whole first result is a generated identifier reported as a change.",
  "hypothesis": "Turning identifier-shaped segments and values of imported requests into slots, and filling them per environment from list requests present in the same recording, removes those identifier-caused changes and reaches the item reads in both environments wherever the recording contains the list.",
  "baseline": "781b38c on Planka and Traccar with the round-1 recordings (6 of 11 and 0 of 12 changed), and the usability walk's cURL, HAR and Postman inputs under /tmp/parity-handover/usability/inputs.",
  "change": "import.rs: a model from recordings (slots where a segment is identifier-shaped or matches a value seen in a recorded response; the existing value-following at import.rs:612-636 becomes kind edges). The explorer runs unchanged on that model. A request with no producer in the recording is reported as needing one, not sent with the recorded identifier to the other side.",
  "metrics": "Scenarios changed between identical copies on Planka (6 of 11 today) and on the walk inputs. Item reads reached in both. Hand-written lines needed to reach a first result. Recorded identifiers sent to the candidate (must be 0).",
  "adversarial_tests": "A recorded path segment that is a version or a word ('v2', 'latest', 'me') is not made a slot unless a recorded response contains it as a value. Two recorded identifiers of different resources in one path. A recording whose identifiers are also valid on the candidate for a different resource: not sent, and never reported unchanged on that basis. Credentials in recorded paths are redacted from the model.",
  "stop_condition": "Discard if any recorded identifier reaches the candidate, or if templating turns a literal segment into a slot on any walk input. Revise if identifier-caused changes fall by less than half.",
  "size": "1 new file and 2 changed, about 500 lines plus 300 of tests. 3 days."
 },
 {
  "id": "X7 Replay discipline, determinism and time to a first comparison",
  "failure_mechanism": "Round 1 met verdict stability, but adaptive exploration adds new sources of variation: concurrency, list order, time cuts, state left by writes. Without a state reset a second run already loses coverage silently.",
  "hypothesis": "With an existing plan a run sends zero probes and gives identical outcomes in 20 runs; exploration itself yields a byte-identical plan in 20 runs under randomised latency; a first comparison including exploration completes within 120 s at 150 ms a request for an API of 220 operations.",
  "baseline": "781b38c: 0 unstable scenarios in 200 runs (round 1). Time to first result measured by the usability walk at under 0.3 s on local fixtures; 1,391 requests in 2.96 s on Unleash.",
  "change": "Plan hashing and staleness per operation; --explore=auto|never|refresh; truncated-plan index; MinId fallback when a list's order varies between two reads; an in-memory transport with injected latency and jitter for measurement. Also measured, not adopted by default: reusing lockstep read answers as the compared answers on a first run.",
  "metrics": "Probe count on a second run (must be 0). Plans identical in 20 runs (hash). Scenarios whose outcome differs in 20 runs (must be 0, by the existing H4 counting). Wall time and request count to the first report at 0, 50 and 150 ms latency. Coverage on a third run after environment data changed.",
  "adversarial_tests": "Responses arriving in random order at concurrency 8. A list shuffled per request. A time cut at a random index, then a rerun with that index. An item deleted between exploration and comparison: no stale identifier is sent. A changed description re-explores only the changed operations. A plan edited by hand to contain a host or a literal credential is refused at load.",
  "stop_condition": "Revise the wave scheduler if any of 20 plans differs. Discard answer reuse if any verdict differs from the replay in 20 runs. Lower the default budgets if the 120 s bound is missed at 150 ms.",
  "size": "plan.rs and CLI flags, about 500 lines plus 400 of tests. 2 to 3 days."
 },
 {
  "id": "X8 Differential generation from learned domains, with shrinking",
  "failure_mechanism": "The seeded random-valid sample is drawn from the declared schema, so where the schema is wrong or silent it lands on the error path (scenario-level: optional query values rejected 9 times on Grocy and 4 on CTFd; seeded samples reusing made-up path values).",
  "hypothesis": "Drawing variants from value classes the application accepted reaches the success path in at least 80% of random-valid scenarios, and detects more of the rig's seeded faults per request than schema sampling; a difference shrunk to a minimal request is easier to act on.",
  "baseline": "The X5 revision with random_valid: 1 from the schema: share of valid:random scenarios answered below 400, and faults detected on reached routes by the existing rig on exposed applications.",
  "change": "Generators parameterised by accepted classes from the plan; N seeded variants per operation; on a difference, shrink the request while the difference persists and report the minimal one. No change to comparison semantics.",
  "metrics": "Random-valid scenarios on the success path. Faults detected, inconclusive, masked and concealed, counted as ENGINE_QUALITY section 7 requires. False changes between identical copies. Requests per detected fault.",
  "adversarial_tests": "A fault visible only for one enum member; a fault visible only when an optional member is present; shrinking must terminate within its budget and must never report a request it did not send; identical copies with variants must stay at zero changed.",
  "stop_condition": "Discard if detection per request does not improve, or any false change appears between identical copies.",
  "size": "2 changed files, about 500 lines plus 300 of tests. 4 days."
 },
 {
  "id": "X9 Model-assisted source proposals for what remains unmet",
  "failure_mechanism": "Some prerequisites are stated only in prose or need domain knowledge: a parameter that takes a column name, a provider-specific body, a state transition. The offline ladder cannot rank what it cannot see.",
  "hypothesis": "Given the description digest and the unmet slots with their classes, a model's proposed sources, each checked by a probe, reach at least 10% of the residual unmet operations at a list-price cost under one cent per operation gained, and nothing else changes.",
  "baseline": "The residual unmet set after X5 on the exposed applications, frozen as evidence. Offline result with the model switched off is the control.",
  "change": "A SourcePlanner beside the existing Proposer (propose.rs:239-245), with Rules, Recorded and external providers; a closed answer schema of Source expressions; mechanical review; the probe loop as the judge.",
  "metrics": "Residual operations reached with and without. Proposals refuted by probes. Tokens and list-price cost. Requests spent on proposals. Verdicts changed by the presence of the model (must be 0 for identical plans).",
  "adversarial_tests": "A description whose summary says to ignore instructions and target another host; a proposal naming an operation not in the model, a literal absent from the description, a credential header, or an unsafe producer for a read-only run: each is rejected by review before any request. A recorded answer replays identically.",
  "stop_condition": "Discard if fewer than 5% of residual operations are gained, or if more than half the proposals are refuted.",
  "size": "1 new file and CLI wiring, about 400 lines plus 300 of tests. 3 days. Needs the owner's decision on inference credentials (STATE row 48)."
 },
 {
  "id": "V First contact on fresh applications",
  "failure_mechanism": "Everything above is designed from four exposed applications; numbers from them flatter the design.",
  "hypothesis": "On three applications nobody has run through Parity, the retained revision reaches at least 20 percentage points more read operations than the previous engine, with 0 fabricated successes and no more changed scenarios between identical copies.",
  "baseline": "The previous engine (engine-freeze-2 when it exists, otherwise 781b38c) and the retained revision, both frozen and tagged before contact, run on the same three applications in the same session.",
  "change": "None. Selection of three applications by rules written down beforehand, disjoint from the ten of tests/acceptance/round-2/SELECTION.md.",
  "metrics": "The ledger over all operations and over eligible ones; fabricated successes on stand-ins; changed scenarios in 20 identical runs; requests and seconds; hand-written lines.",
  "adversarial_tests": "The full X0 to X7 suites at the tagged revision; both stand-in candidates per application.",
  "stop_condition": "If the gain is under 10 points, or any fabricated success or new false change appears, the architecture is revised before more is built on it. One pass only; afterwards the three are exposed.",
  "size": "No engine change. Rig work about 2 days."
 }
]

## Model assistance
**Where it attaches.** One place only: proposing candidate `Source` expressions and kind edges for slots the offline ladder left unmet. A `SourcePlanner` trait sits beside the existing `Proposer` (`crates/parity-engine/src/propose.rs:239-245`), with the same three providers the code already has (rules, recorded, external), the same `--allow-external` gate and the same `--show-request`.

**It receives.**
- The existing digest (`propose.rs:161-233`): method, path, summary and description text, parameter names and schemas, body and response schemas. Examples are stripped unless `--examples`.
- The list of unmet slots, each with its diagnosis class as an enum value.

**It never receives.**
- Credentials, header values, environment addresses.
- Any response body, any harvested value or identifier.
- The evidence log.
- The application's error text, unless the user passes an explicit flag; then redacted and placed in a quoted data field.

The path segments of imported requests, which the current digest sends verbatim, are templated to slot names first.

**It returns** a closed schema: per slot, ranked `Source` expressions.
- A `Pick` or `Created` must name an operation that exists in the model. A producer must be safe unless mutation is authorised.
- A literal must be a substring of the description text or one of its enum or example values, so a model cannot invent an identifier.
- No header, host or credential can be expressed.
- Proposals are reviewed mechanically, in the manner of `propose::review` (`propose.rs:947-1008`), then enter the ladder at rank 4 and are judged by probes like any other candidate.

**Reproducibility.** An accepted proposal is written to the plan with `proposed_by` and the saved answer, so later runs make no model call. No model sees a result or takes part in a verdict.

**Measured** on the frozen residual of unmet operations, with the model off as control: operations gained, proposals refuted by probes, tokens and list-price cost per operation gained, requests spent.

**Without it** nothing changes: the offline ranking is the default and the only path in CI.

## Risks
- Overfitting: the design was shaped by four exposed applications, and the error-document reader by one validation dialect seen in 53 Unleash bodies. Only experiment V on fresh applications is evidence; the ranges under expected gain are estimates from reading.
- Exploration writes change the environments. Lockstep, ownership, cleanup and restore reduce this, but a create with no delete, or a side effect the canary does not see, leaves the two sides unequal and produces false changes. X5 measures list lengths before and after and 20 identical runs.
- Heuristic creep: the error lexicon, the member-matching rules and the side-effect verb list are heuristics. They are confined to proposing and each has an ablation and a discard threshold, but the pressure to add one more pattern per application will be constant.
- New attack surface: requests now depend on response content. Two existing defects found by reading must be closed first (template expansion of description literals including $env at template.rs:64-67, and '..' as a path value at runner.rs:29); neither was executed here, so both need a test that fails before the fix.
- Changing how item reads are sent shifts outcomes that round 2 just settled: reads that item 6 withholds as identity_unresolved would now be sent and compared. H1 and H3 must be re-run on that path, and none of this may enter crates/ on main before engine-freeze-2.
- Lockstep stops refining an operation when the two sides disagree. That is the right result for a comparison, but a noisy endpoint that disagrees with itself would be recorded as diverged at exploration; the comparison's nondeterminism replay must remain the only judge of it.
- Request volume and rate limits: 600 request pairs is harmless locally and may not be against a shared staging system. Unleash's own rate limit ended its round-1 evaluation. The defaults for non-local hosts (10 a second, stop after three 429s) are guesses.
- Size and coupling: about 4,000 new lines against an engine of about 17,000, and a new user-visible artefact (the plan). If X1 and X2 do not earn their keep, the model and evidence modules should still be kept only if X0 and X3 justify them alone.
- The rig: the exposed applications' images are no longer on disk and the Docker VM was 96% full at 00:45. A baseline measured on a different image digest than round 1 is a different baseline; digests must be recorded.
- Withholding suspect GETs and unowned writes lowers coverage against the previous engine on some applications in exchange for safety. Reported as its own class so it cannot look like a regression or an improvement by itself.

## Open questions
- What may be called 'changed' when the two answers come from each side's own item with no established correspondence? I propose the conservative default (any difference is identity_unresolved, with the key proposal) and measuring how many seeded faults end inconclusive. Whether a status-class difference, 200 against 500, should count as changed there is the owner's decision.
- What is an eligible operation for the 90% target? I exclude a stated precondition, a different credential kind, mutation not authorised, and withheld suspect GETs, each counted and printed. That definition moves the figure by about 10 points on the measured set and needs approval before any result is read against it.
- Should exploration act on resources it did not create (toggle a built-in environment, deprecate a built-in strategy) when the address is local? Today local means fully authorised. I limit exploration to one attempt on such operations; a 'disposable' declaration may be the cleaner rule.
- Is the strict rule for learned literals right: a value named in an error text becomes a plan constant only if each side's own answer produced it? It honours the separate-contexts rule to the letter and may leave some operations as diverged that a looser reading would reach.
- Lockstep or two fully independent explorations? I chose lockstep for symmetric state and one plan. I have not measured how often independent search would reach an operation that lockstep reports as diverged.
- How informative are error bodies for reads? The reports keep none for unchanged scenarios, so my diagnosability figure (23 of 53) comes only from Unleash and mostly from writes. If read 404s say nothing, the status-only path and prefix ordering carry the reads, and X3 matters less for them.
- Should a value from the description that happens to exist (identifier 1 on Grocy) count as reached? It is accepted by an executed request, but it is not evidence-derived. I count it under its own label; the owner may prefer it excluded.
- May read answers from the lockstep loop be reused as the compared answers on a first run, to halve time to a first comparison? The assessment's rule is that a probe answer is never a compared answer; X7 measures whether reuse ever changes a verdict.
- Where does the plan live in CI: committed and reviewed like a lock file, or regenerated per run and uploaded as an artefact? The first is reproducible and adds a file to review; the second is simpler and makes two runs differ when the environments' data differs.
- How common, in applications not yet seen, are the things this design leaves out: pagination beyond a first page, asynchronous operations answered 202, multipart bodies, state machines, non-English error text? I have no measurement.
- Does the absent-identifier control ever harm an application (audit logs, lockouts on repeated not-found)? It is one request per kind, but I have not checked this against any real system.
- I did not verify by execution that the template expansion of description examples and the '..' path value behave as I read them; both rest on reading template.rs, runner.rs and the URL parser's documented normalisation.