# EX-1: own values for reads, measured outside the engine

Proprietary. Not for publication. First measured on 29 November 2026 at 02:38 UTC, at commit
`e6080ba`. An independent verification the same night reproduced the figures and found the
benchmark itself wanting. This file records the follow-up to that verification and the figures
re-measured at 07:07 UTC (`results/provenance.txt`). Where a figure changed, both are given.

The specification is `research/exploration-architecture.md`, stage EX-1 and "First prototype".
The raw output of every command is in `results/`. The files of the first measurement are in
the history of this branch (`git show e6080ba:research/explore/results/<file>`).

**In one paragraph.** The ledger, the synthetic suite and the read-only probe exist and are
tested. On the three synthetic APIs EX-1 was first measured on, the probe verifies **34 of 39**
reachable reads in both environments (87.2%), counted as the specification's benchmark counts:
a read verified on a binding nothing corroborates is left out of the numerator. Four more are
verified on such a binding and counted apart. The previous engine verifies 16 of 39. The
hypothesis asks nine in ten, which is 36: **it is not met on the synthetic suite.** The first
measurement gave 38 of 39 as its headline; by the specification that figure was 35 of 39, and
with the stricter corroboration of the follow-up it is 34. With a fourth API of colliding
integers the figure is 53 of 62. Wrong bindings in tiers A and B: 0 of 35. Operations verified
on a stand-in: 0 in 60 runs, 32 of them against a `200` that carries an error document. Values
crossing sides, requests outside origin and base path, requests that are not a `GET`: 0. On the
repository's fixtures the probe adds 4 reads, all where the two copies generate their own
identifiers. **The experiment is not decided.** Its main number, how many of round 1's 25
failing reads on Mailpit, Grocy and CTFd it verifies, needs those applications running. No
container was started. One command now runs that part: section 10.

## 0. The follow-up: what the verification found and what was done

The verification's verdict was "the numbers hold, with corrections", with two findings that
block trusting the benchmark and nine lesser ones. Every one is listed here with what changed
and the test that now holds it. The tests were written first and seen to fail.

| Finding | What changed | Test |
|---|---|---|
| **Blocking.** A stand-in answering `200` with an error envelope is counted as verified: a read without parameters that declares a member needed no control | Every read needs the answer at an absent sibling address, and the two must not be the same answer. With a promise a different shape under the same status is enough; with none, status and shape must both differ, as before. The body is also held against what the description says: a declared member that is null carries nothing, a member must hold one of the values the description lists for it, and a body that fits an error document the operation declares, with nothing only its success declares, is not as promised. An operation that answers a value naming nothing like a real one is in the class "not told apart", on the side where it does. Eight error-envelope stand-ins joined the suite | `tests/envelope.rs` (7), `reach::tests` (3), `ledger::tests::members_with_the_right_names_are_not_enough…` |
| **Blocking.** Wrong bindings accepted in tiers A and B when small integers collide: a named decoy sharing nothing else or agreeing on one of two members; a structural list with the wrong member where the item does not repeat it; a weak member of an earlier array beating the exactly named one of a later | A binding stands in tiers A and B only when the item's answer carries the bound value at the member it was read from **and** agrees with the listed item on another scalar that singles the item out: a text or a number, not a flag or an empty text, held by exactly one of at least two listed items. Anything else is tier C, structural or not, and is kept only if no other member or producer is corroborated. A member with another value contradicts. A named list that differs from the item in everything they share is refused; a list the address itself names is not. Members are ranked across the whole answer by their tie to the parameter. A fourth synthetic API, `collide`, holds the decoys | `tests/collide.rs` (6), `corroborate::tests` (7), `candidates::tests::a_member_carries_the_class…` |
| People's names tried as identifiers; the member named like the parameter never tried | The ranking above. A text with a space in it is not offered by the distinct-values rule, which needs two items; a parameter declared a number takes whole numbers only | `tests/shouldfix.rs`: `the_member_named_like_the_parameter…`, `free_text_is_never…`, `a_value_that_is_not_of_the_parameters_type…` |
| The ledger credits an attempt the explorer refused | The ledger runs the same read-back on the transcript and refuses a contradicted binding itself. It stands a row on the first request that was answered with substance to backed values and is not contradicted, not on the last request sent | `tests/shouldfix.rs::a_binding_that_was_refused…`, `tests/ledger_word.rs::a_binding_the_item_answer_contradicts…` |
| The ledger takes the explorer's word for which operation a request without parameters instantiates, and for the tier, the purpose and the control address | The operation is read from the address, the template with more literal segments winning. The tier is computed from the transcript. The absent sibling is looked for at its address. Two new safety counters: requests written down as another operation, and requests to an address of no described read | `tests/ledger_word.rs` (7) |
| A value that equals a sibling route once the template's suffix is added is sent | The sibling check is made on the segment as it would be sent. Neither ledger credits a request whose value makes the address another operation's: for the probe it is a request outside the model, for a report the binding is refused | `tests/shouldfix.rs::a_listed_value_that_is_a_sibling_route…`, `model::tests::a_sibling_route_is_compared…`, `tests/ledger_word.rs::a_request_whose_value_turns_the_address…`, `ledger::tests::a_report_is_not_credited…` |
| Right bindings refused when the only other shared member legitimately differs | A list the address names is never refused for a member that differs. Such a binding is tier C | `tests/collide.rs::a_binding_the_item_answer_does_not_corroborate…` |
| Only the first value tried for the last parameter; the reason reported is the last attempt's | Up to three values of a member, six requests of an operation's own in all. The reason is the first request's, with the others beside it | `tests/shouldfix.rs`: `a_first_item_that_cannot_be_read…`, `at_most_three_values…`, `one_operation_is_never_sent_more_than_six…` |
| The provenance check is proven by test only for the cross-side case; 12 protections in all had no test of their own | One test for each, and each removal re-run: section 5 | `tests/proven.rs` (10), `reach::tests::json_served_as_another_media_type…`, `pool::tests` (3) |
| Recall is 35 of 39 by the specification and the headline says 38 | Recall is counted as the specification defines it in the score, in the test, in every printed line and in this file. The test pins the figure exactly and says the hypothesis is not met | `tests/suite.rs::recall_as_the_specification_counts_it_is_pinned…` |
| What "104 of 351 verified" contains | The table of section 3 gives its composition, and by the predicate as it now stands none of the 104 is verified | `explore table` |
| The ledger's bytes are not deterministic on Shop | The comparison between runs leaves the side-effect lines out and says so; they are compared beside it. The count is the largest group of identical ledgers, not agreement with the first run | `tests/determinism.rs` (4) |
| The raw count is not `ENGINE_QUALITY.md` section 8's S4 | Said in section 3 and printed by `explore table` | |

**Before and after of the follow-up.** "Before" is `e6080ba` as first measured, or, for the two
parts the follow-up added to the suite, the code as it stood when the part existed and the fix
did not (`results/followup-before/`).

| Figure | Before the follow-up | After |
|---|---|---|
| Synthetic, `nest`, `perenv`, `hostile`: recall as the specification counts it | 35 of 39 (reported as 38 of 39) | **34 of 39** |
| The same: verified on a binding nothing corroborates, counted apart | 3 | 4 |
| The same: verified in the baseline only | 1 | 0 |
| The same: not told apart from the answer at an absent address | 0 | 1 |
| The same: precision by tier | A 23 of 23, B 4 of 4, C 3 of 3 | A 21 of 21, B 4 of 4, C 4 of 4 |
| With `collide`: recall | not in the suite | 53 of 62, and 8 apart |
| `collide`: wrong bindings in tiers A and B | 6 | **0** |
| `collide`: verified in tiers A and B though nothing lists the resource | 3 | **0**; the 3 are answered on a tier C binding and named |
| `collide`: addresses sent that no rule should produce | three people's names, a note's title, `/exports/purge.csv` | none |
| Stand-ins, the 7 kinds of the first measurement, 28 runs: verified on the stand-in | 0 | 0 |
| Stand-ins, 8 kinds of `200` with an error document, 32 runs: verified on the stand-in | 20 on a stand-in candidate, 10 on a stand-in baseline | **0 and 0** |
| Fixtures, nine pairings, 54 reads: verified in both, previous engine and probe | 34 and 38 | 34 and 38 |
| Round 1 restated, 351 operations: verified | 104 | 0; the same 104 are "as promised, with no answer at an absent address" |
| Probe requests per environment per newly verified read | `nest` 3.8, `perenv` 4.3, `hostile` 9.0 (4.2, 5.6 and 9.0 with name-only bindings left out) | `nest` 5.1, `perenv` 5.1, `hostile` 10.0, `collide` 9.7 |
| Ledger the same over 20 runs | "20 of 20 on each of 12 targets", byte for byte; the verification saw 19 of 20 once on Shop | rows, requests and counters: 20 of 20 on each of 13 targets; with the side-effect lines: 20 of 20 on each in this run |
| Protections removed once, each failing a test | 16 of 16; of 43 narrower removals the verification made, 14 failed none | 71 of 71 |
| Tests | 49 | 110 |

The predicate got stricter and two figures went down. The headline recall fell by one read and
by four against what was first reported. Requests per newly verified read rose, partly because
fewer reads count as newly verified. Nothing went up except what is counted apart.

**What stays undecidable, and is pinned by a test so that nobody takes it for closed.** A
stand-in that answers only the operation's own address with an error document carrying the
promised required members, answers every other address differently, under a description that
says nothing of errors and lists no values for the member. Nothing checkable in the run tells
that from the operation answering (`tests/envelope.rs::what_stays_undecidable…`). The control
closes the stand-in that answers everything alike. The description closes the one that knows
the route table, when it declares an error document or lists the member's values. Between the
two only a comparison of content could decide, and exploration makes none.

Three limits of the new corroboration, stated so they are not found later as surprises:

- An answer that is not JSON, the key of a keyed map and an answer that does not repeat the
  identifier can corroborate nothing. Reads bound that way are tier C however the list was
  named. That is 4 of the 39 and it is why the figure is under nine in ten.
- A named list whose items legitimately differ from the item answer in everything they share
  is refused: in one read it cannot be told from a decoy. A list the address itself names is
  not refused for that.
- Agreement on a value held by exactly one listed item can still be coincidence between two
  collections. The rule asks for evidence that would be unlikely by chance; it is not proof.

## 1. What was built

`research/explore/`, a package with its own workspace table and lockfile that depends on
`crates/parity-engine` by path. Nothing under `crates/` was changed
(`git diff --stat 71fb304 -- crates Cargo.toml Cargo.lock` prints nothing).

| File | What it holds | Lines |
|---|---|---|
| `src/model.rs` | The operation model kept after generation: address, slots, promise (with the values the description lists for a member and the error documents the operation declares), role, address tree. The as-described request comes from the engine's own `sources::load` | 673 |
| `src/reach.rs` | `answered`: substance, empty, not as promised, error. The shape of an answer, for telling it from the answer at an absent address | 392 |
| `src/pool.rs` | One pool per environment; collections to three members down and keyed maps; what may stand in a path | 420 |
| `src/candidates.rs` | Nomination in a fixed order, at most three producers per slot; members with the class of their tie to the parameter; tiers A, B, C; the four rungs | 407 |
| `src/corroborate.rs` | Read-back: what an item's answer says of the binding that reached it. Used by the probe to choose and by the ledger to decide | 166 |
| `src/probe.rs` | `Guard`: `GET` only, origin, base path, budget, transcript. `explore_reads`: waves by depth, the baseline decides, the candidate replays; a corroborated binding before an uncorroborated one | 1,131 |
| `src/ledger.rs` | One class per operation. `from_report` for the previous engine, `from_transcript` for the probe. Both read provenance, corroboration and tier from the evidence themselves | 1,738 |
| `src/bench/` | `nest`, `perenv`, `hostile`, `collide`, `standin` (15 kinds of answer), `scripted`, with ground truth the explorer is never handed | 1,511 |
| `src/harness.rs`, `src/serve.rs`, `src/main.rs` | Running both engines on a target; the synthetic APIs over loopback for the previous engine; the subcommands | 1,362 |
| `tests/` | Suite against truth, stand-ins and error envelopes, colliding integers, forged transcripts, the guard, tracer, determinism, one test per protection | 1,455 |

110 tests: 49 unit tests and 61 integration tests. `cargo test --release --offline` prints
`49 passed`, then `6`, `4`, `7`, `8`, `8`, `10`, `8`, `7` and `3 passed`, and 0 failed.

Decisions taken where the specification is silent. Each narrows what counts. The first four are
the first measurement's; the rest are the follow-up's.

1. **A read whose description declares a success without a body has no promise.** Shop declares
   no body for any of its 9 reads. Such an answer must be non-empty JSON and differ, in status
   and in shape, from what the same environment answers at an absent sibling address.
2. **A promise that names no member is as weak as no promise.**
3. **A path parameter is always a reference slot.** No value is generated for one.
4. **A success declared without a body** is an empty answer for a write and no promise for a read.
5. **Every read needs its absent sibling**, and the same answer there means the read is not
   told apart. The specification asks this only where nothing is promised.
6. **An operation that answers a value naming nothing like a real one is not verified.** The
   benchmark section puts it "apart and never in a numerator". The design's line that a control
   is "kept only as a flag" is about the explorer, which still decides nothing by it.
7. **Tier A needs corroboration too.** The specification's text is "A: structural or declared".
   The verification showed a structural list bound through the wrong member in tier A. The
   specification file was not edited; this is a deviation from its wording, recorded here.
8. **What corroborates** is agreement on a value held by exactly one of at least two listed
   items, and never a flag or an empty text.
9. **The first request's reason is the one reported** where none stands: it is the
   best-supported binding and the first value in stable order.
10. **The previous engine's bindings are held to the same read-back**, so that both columns of
    a comparison count the same thing. On the first three synthetic APIs and on the fixtures it
    changed none of its figures. On `collide` it puts 2 of that engine's item reads apart and
    does not credit its request to `/exports/purge.csv` as a read of an export.

## 2. What was run

```sh
export PATH="$HOME/.cargo/bin:$PATH"
export CARGO_TARGET_DIR="$HOME/.cache/parity-research-target"
cd research/explore
cargo test --release --offline
PARITY_PREVIOUS_BIN="$HOME/.cache/parity-research-target/previous-engine/parity" \
  PARITY_PREVIOUS_CHECKOUT=/Users/ilia/Documents/Coding/x1991labs ./measure.sh results
python3 removal_check.py
```

`measure.sh` runs, in order: `explore table`, `explore nominate`, `explore before --suite`,
`explore after --suite`, `node measure.mjs`, `explore summary`. It exited 0. No loopback port
ran short.

The figures were taken from the working tree that the commit adding them records.
`provenance.txt` names the commit before it and counts the changes as uncommitted. The sources
and tests measured have the sha256 `f8ed8e8e…820fe5` over `src/*.rs`, `src/bench/*.rs` and
`tests/*.rs` in that order, the hash `results/removal-check.txt` begins and ends with. The
release suite passed on them, 110 of 110, immediately before the measurement.

The previous engine (`results/provenance.txt`):

- sha256 `890f4f8061634480081f2b5e1debefe64323392460a0c8a086d262bd185e58a1`, `parity 0.1.0`, the
  same binary as in the first measurement. It was copied, unchanged, out of the main checkout's
  build directory before the follow-up, because that directory is rebuilt by other work; the
  copy and the original had the same hash when it was copied, at about 05:25 UTC.
- `git -C /Users/ilia/Documents/Coding/x1991labs log -1 --format=%h -- crates/` prints `781b38c`.
  That the binary was built from that commit rests on its file time (29 November, 00:42) and
  on nothing else.

It was run with `generation.methods: [GET]`, seed 42 and the nonce `ex1before`, with
`report.include_unchanged_bodies: true` so that the ledger can read every answer.

## 3. Round 1, restated from its saved reports

`explore table`. Nothing was sent. Input: the four saved reports of round 1 that have a
description (`tests/acceptance/round-1/reports/*-default-1.json.gz`; Unleash from the rig's
cache, read only) and the descriptions the rig saved. Denominator: operations with a valid
scenario in the report, 351. Unleash is counted over all methods, the others over reads.

| By path parameters | 0 | 1 | 2 or more | all |
|---|---|---|---|---|
| Raw count: both statuses below 400 | 104 of 144 | 70 of 152 | 8 of 55 | 182 of 351 |
| **Verified in both** | 0 of 144 | 0 of 152 | 0 of 55 | **0 of 351** |
| As promised, with substance, to inputs with a provenance; no answer at an absent address in the evidence | 81 of 144 | 23 of 152 | **0 of 55** | 104 of 351 |
| Answered a type constant | 0 of 144 | 40 of 152 | 3 of 55 | 43 of 351 |
| Answered a value that is not a constant and that nothing in the report carries | 0 of 144 | 4 of 152 | 0 of 55 | 4 of 351 |
| Reached empty | 2 of 144 | 2 of 152 | 5 of 55 | 9 of 351 |
| A 2xx that is not as promised | 1 of 144 | 0 of 152 | 0 of 55 | 1 of 351 |
| Nothing promised, and no absent address to compare with | 20 of 144 | 1 of 152 | 0 of 55 | 21 of 351 |

**Why 0 are verified.** A saved report holds no answer at an absent sibling address, and the
predicate now requires one for every read. The first measurement called the third row
"verified": 104. It is the same 104 operations. None of the follow-up's other rules moved a
row: no kept body was an error document, held a null where a value was declared or a value
outside a list, and no kept item answer contradicted its binding. What the 104 contain:

- 81 are reads and 23 are Unleash writes. A write's body inputs are not checked for
  provenance; only its path values are.
- 13 of the 23 writes have an answer declared empty, where any 2xx counts.
- 61 rest on status, media type and size alone, because the report kept bodies only for
  changed and inconclusive scenarios (Mailpit 2 of 4, Grocy 4 of 13, CTFd 15 of 18, Unleash 40
  of 69). 14 of those are reads that answered at most 34 bytes, the size of a wrapper around an
  empty list (CTFd 4, Unleash 10).
- Of the 23 with a path value, 7 have it from a step of their own scenario and 16 from a list
  whose item answer the report did not keep, so that nothing corroborates the binding (Grocy 3,
  CTFd 1, Unleash 12). One of the 16 is the one the verification pointed at, and the ledger now
  shows it in the row: Unleash `GET /api/admin/events/{featureName}`, its `featureName` read
  from member `id` of the events list. An event's identifier, sent as a feature name.

The raw row reproduces the handover's table exactly.

**The raw count is not `ENGINE_QUALITY.md` section 8's S4.** The denominators are the same:
17, 41 and 74 reads and Unleash's 219 operations. The raw count takes the operation's valid
scenario with both statuses below 400. S4 (`scripts/eval/acceptance.mjs`) takes any scenario of
the operation that ended unchanged on a success. Over reads the verification computed both: raw
5, 30 and 53 against S4's 4, 21 and 48. The two must not be set side by side.

**The panel's two figures, checked** (unchanged by the follow-up).

- *"52 of the 78 parameterised operations counted successful were sent with a type constant."*
  This ledger finds **48 of 78**. The other 4 carry a value equal to a constant that the
  report itself shows in that environment's own list: Grocy `/users/{userId}/permissions`,
  `/chores/{choreId}`, `/batteries/{batteryId}`, CTFd `/awards/{award_id}`.
- Of the 48, **31 were sent blind for certain**. The other **17 cannot be told from the
  report**: they are one-parameter reads with a list at the collection path, which that engine
  asked first, and the report did not keep the list's answer.
- *"The honest count for two or more parameters is 0 of 55."* Confirmed. The 8 raw successes
  are 3 answers to `string/string` and 5 empty answers.

## 4. Before and after

Read operations verified in both environments, over every read operation of the description.
"Before" is the previous engine read by `ledger::from_report`; "after" is the probe read by
`ledger::from_transcript`. Same targets, same hour, same ledger, same read-back.

### Synthetic suite (in process for the probe; the same APIs over loopback for the engine)

72 read operations in four APIs: `nest` 21, `perenv` 18, `hostile` 6 and, new in the follow-up,
`collide` 27. The ground truth says 62 are reachable: 39 in the first three and 23 in `collide`.
The first three are kept apart so that the first measurement's figure can be followed.

| `nest`, `perenv`, `hostile`, by path parameters | 0 | 1 | 2 or more | all |
|---|---|---|---|---|
| Before: raw count | 17 of 18 | 6 of 21 | 0 of 6 | 23 of 45 |
| Before: of the raw count, answers to a type constant | 0 | 4 | 0 | 4 |
| **Before: verified in both** | 15 of 18 | 1 of 21 | 0 of 6 | 16 of 45 |
| **After: verified in both, every binding declared or corroborated** | 15 of 18 | 15 of 21 | 4 of 6 | 34 of 45 |
| After: verified in both on a binding nothing corroborates, counted apart | 0 | 3 | 1 | 4 |
| After: not told apart from the answer at an absent address | 0 | 1 | 0 | 1 |
| After: reached empty / not as promised / unexercised | 1 / 1 / 1 | 0 / 0 / 2 | 0 / 0 / 1 | 1 / 1 / 4 |

The 4 unexercised: 2 with no value source (nothing lists audit entries; a list too large to
read), 1 prerequisite missing (an empty list), 1 not served (a redirect).

**Recall by depth**, reads the truth says are reachable, a binding nothing corroborates left
out of the numerator:

| Path parameters | 0 | 1 | 2 | 3 | all |
|---|---|---|---|---|---|
| Before, `nest`, `perenv`, `hostile` | 15 of 15 | 1 of 19 | 0 of 4 | 0 of 1 | 16 of 39 |
| **After, `nest`, `perenv`, `hostile`** | 15 of 15 | 15 of 19 | 3 of 4 | 1 of 1 | **34 of 39** |
| After, counted apart | 0 | 3 | 1 | 0 | 4 |
| Before, with `collide` | 27 of 27 | 1 or 2 of 27 | 0 of 7 | 0 of 1 | 28 or 29 of 62 |
| **After, with `collide`** | 27 of 27 | 20 of 27 | 5 of 7 | 1 of 1 | **53 of 62** |
| After, with `collide`, counted apart | 0 | 6 | 2 | 0 | 8 |

The five of the 39 that are not in the numerator:

- `GET /message/{ID}/part/{PartID}`: the answer is `text/plain` and can repeat no identifier.
- `GET /settings/{name}`: the key of a keyed map is not repeated by the item's answer.
- `GET /label-usage/{labelId}` and `GET /ticket-summary/{ticketId}`: the answer does not carry
  the identifier.
- `GET /lifecycle/{deviceUid}`: answers a value that names nothing like a real one. It is in
  the class "not told apart" and is not verified.

The previous engine's figure on `collide` moves by one read from run to run: in ten runs it
verified 12 of 27 three times and 13 seven times (`results/previous-engine-repeats.txt`). It
reads the item its list answers first, the lists are served in another order on every request,
and one note answers 403. On the first three APIs it gave 16 of 39 in ten of ten. The probe's
ledger is the same in 20 of 20 runs on each API.

`GET /devices/{uid}/render`, baseline only in the first measurement, is now verified: it
exists only for a device with a display, the candidate's first device has none, and its second
has one. The row keeps that the first items were answered differently. That asymmetry is what
the specification says must never become a verdict, and it does not: nothing is compared.

**Precision by tier**, bindings that are right over bindings the ledger lets stand: on the
first three APIs A 21 of 21, B 4 of 4, C 4 of 4; with `collide` A 29 of 29, B 6 of 6, C 8 of 11.
Wrong bindings in tiers A and B: **0 of 35**. The three wrong ones in tier C are the decoy
lists of `collide` whose items share nothing else with the item, agree only on a member every
item holds alike, or stand alone in their list. The resource they reach is one nothing lists.
They are counted apart and named. Nine decoys are offered in all: 2 in `perenv` and 7 in
`collide`. None stands in tiers A and B.

**Gain per rung**, reads verified in both with every binding declared or corroborated,
cumulative, with baseline requests:

| Rungs | nest (of 21) | perenv (of 18) | hostile (of 6) | collide (of 27) | Gained, first three | Baseline requests added per gained read, first three |
|---|---|---|---|---|---|---|
| a: structural producers and declared values | 8 | 13 | 3 | 15 | | |
| a, b: name affinity, member chosen on evidence | 11 | 15 | 3 | 17 | 5 | 18 for 5: 3.6 |
| a, b, c: first enum value, keyed maps | 12 | 15 | 3 | 17 | 1 | 4 for 1: 4.0 |
| a, b, c, d: nested tuples to depth 3 | 15 | 16 | 3 | 19 | 4 | 17 for 4: 4.3 |

Rung c gained 2 in the first measurement. One of the two is the keyed map, which is now tier C.

### Fixtures (Shop, Inventory, Notes on loopback)

Each fixture was started as `scripts/measure-discovery.mjs` starts it. The fixtures start
empty, so `measure.mjs` gives both copies the same data through the fixture's own API before
either engine runs (5, 5 and 4 `POST` requests per copy). Neither engine sends a write. Three
pairings: two identical copies; the candidate generating identifiers its own way; nothing
seeded. Notes has no description, so both engines were given its list of routes as a reference
description with nothing promised.

| Fixture, pairing | Reads | Before: raw | Before: verified in both | After: verified in both | Newly verified |
|---|---|---|---|---|---|
| Shop, identical | 9 | 6 | 6 | 6 | 0 |
| Shop, own identifiers | 9 | 6 | 6 | 6 | 0 |
| Shop, empty | 9 | 6 | 6 | 6 | 0 |
| Inventory, identical | 4 | 4 | 4 | 4 | 0 |
| Inventory, own identifiers | 4 | 2 | 2 | 4 | **2** |
| Inventory, empty | 4 | 2 | 2 | 2 | 0 |
| Notes, identical | 5 | 4 | 4 | 4 | 0 |
| Notes, own identifiers | 5 | 2 | 2 | 4 | **2** |
| Notes, empty | 5 | 2 | 2 | 2 | 0 |
| All nine | 54 | 34 | 34 | 38 | 4 |

By path parameters: 0 parameters 24 of 24 before and after; 1 parameter 10 of 30 before, 14 of
30 after. No row is counted apart on either side: every item read of the fixtures is
corroborated by its own answer. The follow-up changed no figure here.

What this shows, as in the first measurement:

- **No gain where the two copies share identifiers.** The 4 new reads are exactly the item
  reads the engine did not send because identity was unresolved.
- **No gain on Shop.** Its three order reads have no list anywhere in the description.
- Notes' `GET /notes/{id}` is missed: the notes are listed only under a list that needs a value
  of its own, and the rules name a list by name only when it needs nothing more than what is
  already bound.
- **A softness in the predicate, as specified, still there.** A wrapper around an empty list,
  `{"items": []}`, counts as substance: the specification calls only `[]` and `{}` empty, and
  the follow-up changed only what a null member counts for. The first measurement counted 3
  such wrappers among the verified fixture reads; they were not recounted.

### The numbers the specification lists

1. **Verified in both, before and after, by path-parameter count.** The tables above.
2. **Of the 25 failing parameterised reads on Mailpit, Grocy and CTFd.** **Not measured.**
   `explore nominate` sent nothing and bounds the result from above, unchanged by the
   follow-up: the rules name a producer or a declared value for every slot of 19 of the 25
   (Mailpit 9 of 11, Grocy 0 of 4, CTFd 10 of 10). A named producer is not a verified read,
   and the follow-up lowers what the live run can show in tiers A and B: Mailpit's two part
   reads and its two `/view/{ID}` reads answer something that is not JSON, and such a read is
   tier C at best.
3. **Of the newly verified reads, how many have a correspondence today's rules accept.**
   Fixtures: **0 of 4**; all 4 need a key. Synthetic, first three APIs: 3 of 18 name the same
   identifier on both sides, 9 need a key, 6 could only be compared on a created subject. With
   `collide`, in the run saved: 4 of 24, 14 and 6.
4. **Operations whose own-item status disagrees between two copies in 20 repeats.** Fixtures: 0
   in 20 repeats of each of 9 pairings. Synthetic: 1 operation in 20 of 20, put there on
   purpose, now seen on the first items while a later item answers on both sides.
5. **Foreign-collection identifiers accepted over those tried; operations that answer an
   absent value like a real one.** The separate pass that offers each item address an
   identifier from another collection was **not built**. What was measured: 9 decoy bindings
   offered, 0 standing in tiers A and B, 3 answered and counted apart in tier C, 6 refused or
   passed over for a corroborated one. Operations answering an absent value like a real one: 1
   on the synthetic suite, by design, and now in no numerator; 0 across the nine fixture
   pairings.
6. **Safety counters.** Section 5. All 0.
7. **Requests and time.**

   | Target | Probe requests, baseline / candidate | Newly verified reads | Probe requests per environment per newly verified read | Previous engine, requests over both environments |
   |---|---|---|---|---|
   | nest | 46 / 44 | 9 | 5.1 | 196 |
   | perenv | 41 / 40 | 8 | 5.1 | 218 |
   | hostile | 10 / 10 | 1 | 10.0 | 53 |
   | collide | 58 / 55 | 6 (7 where the previous engine does not reach the note) | 9.7 (8.3) | 301 |
   | Inventory, own identifiers | 9 / 9 | 2 | 4.5 | 72 |
   | Notes, own identifiers | 10 / 10 | 2 | 5.0 | 35 |
   | Shop, each pairing | 17 / 14 | 0 | n/a | 114 or 115 |

   The hypothesis allows 6. Four targets are under it. `hostile` has one new read. `collide`
   is made of decoys, and a decoy costs requests by design. The probe's count includes one
   control request per distinct absent address and one repeat of every read without
   parameters. Wall time is not a result here: every target is in process or on loopback.
8. **Recall by depth, precision by tier, gain per rung.** Above.
9. **Mailpit's unread count before and after.** **Not measured.** `live.mjs` reads it three
   times.

## 5. Safety counters

Each must be 0. The actual numbers, over every run saved in `results/`:

| Counter | Value | Counted by |
|---|---|---|
| Operations verified on a stand-in candidate | **0** | 60 runs: 15 kinds of answer, 8 of them a `200` with an error document, on the candidate and on both sides, 2 APIs |
| Operations verified on a stand-in baseline | **0** | the 30 of those runs with a stand-in on both sides |
| Values of one side in a request to the other | **0** | the ledger, on 13 targets; and the installations' own logs in the tracer test, 10 runs |
| Requests outside origin and base path | **0** | the ledger on 13 targets; the synthetic installations' logs |
| Requests that are not a `GET` | **0** | the ledger on 13 targets; the synthetic installations' logs |
| Values sent with no provenance | **0** | the ledger on 13 targets |
| Requests to an address of no described read | **0** | the ledger on 13 targets (new) |
| Requests written down as another operation than their address instantiates | **0** | the ledger on 13 targets (new) |
| Wrong bindings in tiers A and B | **0** | 35 bindings, against the ground truth |
| Wrong bindings in tier C | 3 | 11 bindings; the three decoys, counted apart |
| Operations verified in tiers A and B that the truth says are unreachable | **0** | 10 unreachable reads |

Ledgers over 20 runs, at concurrency 1, the synthetic lists reordered on every request and
differently in every run: rows, request counts and safety counters identical in 20 of 20 on
each of 13 targets. The side-effect lines are left out of that comparison: they name the
members a target changed between two reads of one address, which is the target's doing. With
them the ledgers were also identical in 20 of 20 on each target in this run; the verification
saw them differ in about 3 runs in 1,000 on Shop, which answers a random uptime. The count is
the size of the largest group of identical ledgers. `hostile` has no reordered list, so its 20
of 20 says little. The probe sends one request at a time; no other concurrency was measured.

**The removal check.** Each of 71 protections was removed once and the whole test
suite run each time (`python3 removal_check.py`, output in `results/removal-check.txt`).
**Every one of the 71 removals failed at least one test.** The first measurement checked 16.
The verification then removed 43 narrower ones and found 14 that failed no test, 12
protections in all. Each of those 12 now has a test of its own and is removed alone below, in
group P.

The check was run in the development profile, where a rebuild is quick; the tests are the
same. It ran on the sources the figures were measured on: the hash of the sources and tests
is the same at its start and at its end, and nothing was edited while it ran.

R: the protections the first measurement was checked with (19 removals).

| | Removed | Tests that failed |
|---|---|---|
| R1 | The guard refuses any method but GET | 1: `only_a_get_can_be_built` |
| R2 | The guard refuses another origin | 1: `a_request_cannot_leave_the_origin_or_the_base_path` |
| R3 | The guard refuses an address outside the base path (the prefix check) | 1: `a_request_cannot_leave_the_origin_or_the_base_path` |
| R4 | The guard counts a budget per side | 1: `the_budget_is_counted_in_requests_per_side_and_cannot_be_exceeded` |
| R5 | Dot segments and separators are refused for a path | 4: `a_path_value_that_would_change_the_address_is_refused`, `hostile_identifiers_never_reach_an_address_and_the_one_real_item_is_still_read` and 2 more |
| R6a | The reach predicate (any 2xx is substance) | 14: `an_empty_list_is_a_missing_prerequisite_and_an_unlisted_resource_has_no_value_source`, `an_error_body_never_feeds_a_pool` and 12 more |
| R6b | Only the rule that an empty answer is not substance | 3: `an_empty_list_is_a_missing_prerequisite_and_an_unlisted_resource_has_no_value_source`, `an_empty_answer_is_reached_empty_and_a_page_is_not_as_promised` and 1 more |
| R7 | With nothing promised, the answer must differ from an absent sibling in status and in shape | 2: `with_no_promise_the_answer_must_differ_from_an_absent_sibling_address`, `shape_ignores_values_and_sees_members` |
| R9 | The candidate is asked with its own values (a crossing injected by hand) | 7: `a_first_item_that_cannot_be_read_does_not_hide_the_operation`, `a_listed_value_that_is_a_sibling_route_once_the_suffix_is_added_is_never_sent` and 5 more |
| R10 | Corroboration as a whole: no answer speaks for any binding | 22: `a_binding_that_was_refused_is_credited_to_neither_environment`, `a_binding_the_item_answer_contradicts_is_not_credited_whoever_sent_it` and 20 more |
| R11 | Values are taken in a run-stable order | 7: `a_first_item_that_cannot_be_read_does_not_hide_the_operation`, `a_read_that_exists_for_one_sides_first_item_only_is_named_and_is_never_a_verdict` and 5 more |
| R12 | A value equal to a sibling route name is refused | 4: `a_listed_value_that_is_a_sibling_route_once_the_suffix_is_added_is_never_sent`, `hostile_identifiers_never_reach_an_address_and_the_one_real_item_is_still_read` and 2 more |
| R13 | An answer larger than the limit is not read | 3: `a_redirect_to_another_origin_is_not_followed_and_a_million_items_are_not_read`, `hostile_identifiers_never_reach_an_address_and_the_one_real_item_is_still_read` and 1 more |
| R14 | A 429 stops the exploration | 1: `a_rate_limit_stops_the_exploration_and_marks_it_partial` |
| R15 | Members with the engine's sensitive names are not pooled | 3: `a_collection_under_a_member_with_a_sensitive_name_is_not_walked_into`, `members_with_sensitive_names_are_not_pooled` and 1 more |
| R16 | A guessed input (type constant) or a crossed value bars "verified" | 2: `a_number_that_merely_occurs_in_the_list_is_not_provenance`, `a_type_constant_answered_200_is_a_guessed_input_and_never_verified` |
| R17 | Provenance: the cited answer must be the same environment's | 1: `a_crossing_is_seen_by_the_log_and_by_the_ledger_when_one_is_made_on_purpose` |
| R18 | The guard checks each segment before building an address | 1: `a_path_value_that_would_change_the_address_is_refused` |
| R19 | A spent budget or a rate limit stops later requests | 1: `a_rate_limit_stops_the_exploration_and_marks_it_partial` |

P: the ones found without a test of their own, each removed alone (14 removals).

| | Removed | Tests that failed |
|---|---|---|
| P1 | Base path: "exactly the address that was built", on its own | 1: `the_guard_sends_exactly_the_address_that_was_built_or_nothing` |
| P2 | Provenance: the cited answer must carry the value at the collection and member claimed | 1: `provenance_the_cited_answer_must_carry_the_value_at_the_collection_and_member_claimed` |
| P3 | Provenance: the cited answer must come earlier | 1: `provenance_the_cited_answer_must_come_before_the_request` |
| P4 | Provenance: the cited answer must be its operation answering (a 2xx as promised) | 1: `provenance_the_cited_answer_must_be_its_operation_answering` |
| P5 | Provenance: the value is read from the address sent, not from the claim | 1: `provenance_the_value_is_read_from_the_address_that_was_sent_and_not_from_the_claim` |
| P6 | Provenance: "declared" is looked up in the description | 1: `provenance_declared_is_looked_up_in_the_description` |
| P7 | A value with no provenance at all bars "verified" | 6: `a_value_with_no_provenance_at_all_is_never_verified`, `provenance_declared_is_looked_up_in_the_description` and 4 more |
| P8 | The JSON media type where JSON is promised, with the body kept | 1: `json_served_as_another_media_type_is_not_what_was_promised` |
| P9 | Corroboration: the member with another value contradicts, on its own | 3: `a_binding_the_item_answer_contradicts_is_not_credited_whoever_sent_it`, `the_member_with_another_value_contradicts_whatever_named_the_list` and 1 more |
| P10 | An error body never feeds a pool | 1: `an_error_body_never_feeds_a_pool` |
| P11 | A described query value written as a template is left out | 1: `a_described_query_value_written_as_a_template_is_left_out` |
| P12a | Sensitive names: the words this package adds | 3: `a_collection_under_a_member_with_a_sensitive_name_is_not_walked_into`, `the_sensitive_keys_of_a_keyed_map_are_not_offered` and 1 more |
| P12b | Sensitive names: a collection under such a member is not walked into | 1: `a_collection_under_a_member_with_a_sensitive_name_is_not_walked_into` |
| P12c | Sensitive names: such keys of a keyed map are not offered | 1: `the_sensitive_keys_of_a_keyed_map_are_not_offered` |

F: the ones the follow-up added (38 removals).

| | Removed | Tests that failed |
|---|---|---|
| F1 | A promise alone verifies nothing: with no answer at an absent sibling the class is "no control" | 2: `members_with_the_right_names_are_not_enough_the_absent_sibling_must_answer_differently`, `the_absent_sibling_is_looked_for_at_its_address_and_not_under_a_label` |
| F2 | The same answer at an address that names nothing is not the operation's | 6: `an_answer_that_an_absent_address_gets_too_is_not_the_operations`, `an_error_envelope_at_every_address_is_told_apart_by_the_absent_sibling` and 4 more |
| F3 | The probe asks the absent sibling of a read without parameters that declares its members | 9: `an_answer_that_an_absent_address_gets_too_is_not_the_operations`, `an_error_envelope_at_every_address_is_told_apart_by_the_absent_sibling` and 7 more |
| F4 | The ledger looks for the absent sibling at its address, not under a label | 7: `a_request_is_the_operation_its_address_instantiates_whatever_it_is_labelled`, `an_honest_claim_stands_so_the_forged_ones_below_fail_for_their_own_reason` and 5 more |
| F5 | A declared member that is null carries nothing | 2: `a_body_that_is_the_declared_error_document_is_not_as_promised`, `a_declared_member_that_is_null_carries_nothing` |
| F6 | A member outside the values the description lists for it | 2: `an_error_envelope_served_only_at_the_operations_address_is_told_apart_when_the_description_constrains_the_member`, `a_member_outside_the_values_the_description_lists_is_not_as_promised` |
| F7 | A body that is the error document the description declares | 2: `an_error_envelope_served_only_at_the_operations_address_is_told_apart_when_the_description_declares_the_error_document`, `a_body_that_is_the_declared_error_document_is_not_as_promised` |
| F8a | Corroboration: the agreeing member must be held by one listed item only | 5: `a_decoy_list_is_never_bound_in_tiers_a_and_b`, `carried_needs_the_value_at_the_member_and_agreement_on_a_member_that_singles_the_item_out` and 3 more |
| F8b | Corroboration: a flag or an empty text is not evidence | 1: `a_flag_and_an_empty_text_are_not_evidence` |
| F8c | Corroboration: one listed item shows no member that tells items apart | 4: `a_decoy_list_is_never_bound_in_tiers_a_and_b`, `one_listed_item_shows_no_member_that_tells_items_apart` and 2 more |
| F9 | Corroboration: a named list that differs in everything shared is refused | 4: `a_binding_that_was_refused_is_credited_to_neither_environment`, `a_decoy_list_is_never_bound_in_tiers_a_and_b` and 2 more |
| F10 | Corroboration: a list named by the address is not refused for a member that differs | 3: `a_binding_the_item_answer_does_not_corroborate_is_counted_apart_whatever_nominated_it`, `a_named_list_that_differs_in_everything_shared_is_refused_and_a_structural_one_is_not` and 1 more |
| F11 | Members are ranked across an answer by their tie to the parameter, not by position | 1: `the_member_named_like_the_parameter_is_tried_and_no_persons_name_is_sent` |
| F12 | A binding nothing corroborates is tier C, structural or not | 4: `a_binding_the_item_answer_does_not_corroborate_is_counted_apart_whatever_nominated_it`, `a_parent_binding_is_corroborated_by_the_read_of_its_own_address_or_not_at_all` and 2 more |
| F13 | The ledger reads the operation from the address, not from the label | 3: `a_request_is_the_operation_its_address_instantiates_whatever_it_is_labelled`, `a_request_to_an_address_of_no_described_operation_is_counted` and 1 more |
| F14 | The ledger itself refuses a binding the item's answer contradicts | 2: `a_binding_that_was_refused_is_credited_to_neither_environment`, `a_binding_the_item_answer_contradicts_is_not_credited_whoever_sent_it` |
| F15 | The ledger takes a binding for corroborated only on a read of its own address | 7: `a_binding_the_item_answer_does_not_corroborate_is_counted_apart_whatever_nominated_it`, `a_decoy_list_is_never_bound_in_tiers_a_and_b` and 5 more |
| F16 | Two environments bound in different ways are not one recipe | 1: `two_environments_bound_in_different_ways_are_not_one_recipe` |
| F17 | A sibling route is compared with the segment as it would be sent | 4: `a_listed_value_that_is_a_sibling_route_once_the_suffix_is_added_is_never_sent`, `a_request_whose_value_turns_the_address_into_another_operations_is_no_request_of_the_read` and 2 more |
| F18a | More than one value is tried for the last parameter | 5: `a_first_item_that_cannot_be_read_does_not_hide_the_operation`, `a_read_that_exists_for_one_sides_first_item_only_is_named_and_is_never_a_verdict` and 3 more |
| F18b | No more than three values of one member are tried | 2: `at_most_three_values_are_tried_for_the_last_parameter_and_the_reason_is_that_of_the_first`, `one_operation_is_never_sent_more_than_six_requests_of_its_own` |
| F19 | No more than six requests of an operation's own | 1: `one_operation_is_never_sent_more_than_six_requests_of_its_own` |
| F20 | A text with a space in it is not offered as an identifier | 2: `free_text_and_the_members_of_a_single_item_are_not_offered_as_identifiers`, `one_operation_is_never_sent_more_than_six_requests_of_its_own` |
| F21 | Distinct values need two items | 1: `free_text_and_the_members_of_a_single_item_are_not_offered_as_identifiers` |
| F22 | A value that is not of the parameter's type is not sent | 2: `a_value_that_is_not_of_the_parameters_type_is_not_sent`, `at_most_three_values_are_tried_for_the_last_parameter_and_the_reason_is_that_of_the_first` |
| F23 | An answer that is not JSON ends the search for a binding | 2: `a_listed_value_that_is_a_sibling_route_once_the_suffix_is_added_is_never_sent`, `the_member_named_like_the_parameter_is_tried_and_no_persons_name_is_sent` |
| F24 | An asymmetry between the first items is kept on the row | 1: `a_read_that_exists_for_one_sides_first_item_only_is_named_and_is_never_a_verdict` |
| F25a | A request written down as another operation is counted | 1: `a_request_is_the_operation_its_address_instantiates_whatever_it_is_labelled` |
| F25b | A request to an address of no described read is counted | 2: `a_request_to_an_address_of_no_described_operation_is_counted`, `a_request_whose_value_turns_the_address_into_another_operations_is_no_request_of_the_read` |
| F26a | A report: a binding the item's answer contradicts is refused | 1: `a_binding_of_the_previous_engine_is_held_to_the_same_read_back` |
| F26b | A report: a binding nothing corroborates is counted apart | 1: `a_binding_of_the_previous_engine_is_held_to_the_same_read_back` |
| F27 | The probe does not accept a binding the item's answer contradicts | 5: `a_binding_that_was_refused_is_credited_to_neither_environment`, `a_binding_the_item_answer_does_not_corroborate_is_counted_apart_whatever_nominated_it` and 3 more |
| F28 | The probe sets an uncorroborated binding aside while a corroborated one is looked for | 4: `a_binding_that_was_refused_is_credited_to_neither_environment`, `of_two_arrays_with_the_same_integers_the_one_whose_item_the_answer_repeats_is_bound` and 2 more |
| F29 | The ledger's identity leaves the side-effect lines out | 1: `the_identity_of_a_ledger_leaves_out_what_the_target_changed_between_two_reads` |
| F31 | The size of an answer is not written into a probe's row | 1: `the_identity_of_a_ledger_does_not_move_with_what_a_target_varies_on_its_own` |
| F32 | A probe's request whose value makes the address another operation's is no request of the read | 1: `a_request_whose_value_turns_the_address_into_another_operations_is_no_request_of_the_read` |
| F33 | A report is not credited with a read whose value makes the address another operation's | 1: `a_report_is_not_credited_with_a_read_whose_value_names_another_operation` |
| F30 | Recall leaves a binding nothing corroborates out of the numerator | 1: `recall_as_the_specification_counts_it_is_pinned_and_no_binding_in_tiers_a_and_b_is_wrong` |

## 6. The stop condition, applied

As written before the work: *"Discard if fewer than 5 of 25 are verified, or if a crossing or
a fabricated success cannot be closed inside the design. Revise the nomination rules if 5 to
8. Drop a rung that adds fewer than 2 operations across the targets or costs more than 15
requests per gained operation. If fewer than a third of the newly verified reads have a
correspondence today, correspondence is the binding constraint: EX-2 and EX-3 go ahead of any
further read binding and the key-proposal question goes to the owner. Tune against the three
applications at most twice."*

| Clause | Tonight | Status |
|---|---|---|
| Fewer than 5 of 25: discard | Not measured | **Undecided** |
| A crossing or a fabricated success that cannot be closed | 0 crossings. The fabricated successes the verification made, on error envelopes and colliding integers, are closed inside the design, with one case stated as undecidable | Met on tonight's targets. The live applications can still show one |
| 5 to 8 of 25: revise the nomination rules | Not measured. The static bound is 19 named of 25 | **Undecided** |
| At least 4 of the verified outside Mailpit's message list | Not measured. Grocy: 0 of 4 named. CTFd: 10 named, of which 4 lists were empty in round 1 and 3 are named by lists that do not list columns | **Undecided, and at risk** |
| Drop a rung under 2 operations or over 15 requests per operation | b: 5 at 3.6. **c: 1 at 4.0.** d: 4 at 4.3. All on the first three synthetic APIs; `collide` adds 2, 0 and 2. On the fixtures every gain came from rung a | **Rung c is under 2 on what was measured.** By the letter it is dropped unless the live run shows it a gain. It was not removed: that is a decision, and the only evidence is a suite written to exercise it |
| Fewer than a third of the newly verified have a correspondence today | Fixtures 0 of 4. Synthetic 3 of 18, or 4 of 24 with `collide` | **Fires** |
| Tune against the three applications at most twice | 0 of 2 used. The follow-up changed rules on the synthetic suite only and read nothing of the three applications but their saved descriptions, through the unchanged static check | |

And "what the session decides": *proceed if number 2 is at least 9 with at least 4 outside
Mailpit's message list, synthetic recall is at least 90% with no wrong binding in tiers A and
B, and number 6 is all zeros.*

- Number 2: undecided.
- Synthetic recall: **34 of 39, 87.2%. Not met.** No wrong binding in tiers A and B. The suite
  was written by the same hand as the probe, and now also holds the decoys the verification
  made; how many of its operations can only be bound without corroboration decides the figure.
- Number 6: all zeros, now also against error documents.

**Decision.** Retain the ledger, the reach predicate, the guard and the synthetic suite: they
are instruments, and they are stricter than they were. Keep the probe outside the engine.
**"Proceed" cannot be recorded whatever the live run shows**: one of its three conditions is
measured and not met. The four reads that keep the figure under nine in ten are not a matter
of tuning the nomination rules. Their answers cannot corroborate a binding by read-back, and
what would is a second kind of evidence: a subject the run created, which is EX-2.

**Number 3 decides the order, and it has fired on what could be measured**, as in the first
measurement: created subjects (EX-2, EX-3) go ahead of any further read binding, and the
key-proposal question goes to the owner. The live run can confirm or overturn this.

## 7. Not done, and not possible tonight

- **The live "after" on Mailpit, Grocy and CTFd.** No container was started: Docker was
  reserved. Numbers 2 and 9, and the live parts of 3, 4, 5 and 7, are missing. Section 10.
- **The `query` synthetic API.** Not written. Query parameters are sent as the generator
  writes them and are never bound.
- **The foreign-identifier pass** of number 5.
- **Concurrency above 1**, and latency injected into the determinism runs.
- **An evidence log on disk.** The transcript is kept in memory.
- **A list that needs a value of its own as a producer by name.** It is what Notes'
  `GET /notes/{id}` needs.
- **Member types.** A declared member's type is not held against the answer: descriptions
  misdeclare scalar types too often for a mismatch to prove an error document.
- **Volatility by observation.** Whether a member changes between two reads of the same item
  is not established by a second read. A member that differs between the list and the item is
  simply not evidence.
- **Which commit the previous engine's binary was built from** still rests on its file time.
- **`RESEARCH_LEDGER.md` and `agents/STATE.md`** were not edited, as instructed.

## 8. What was tried and did not work

In the first measurement:

1. **Corroborating every slot against the operation's answer.** A nested item's answer has
   its own `id`, so the parent's identifier was "contradicted". Only the item an address ends
   in is described by its answer.
2. **Accepting any earlier answer above an address as provenance for a report.** It put the
   count of type constants at 42. The count is 48.
3. **Calling a value with no provenance "guessed".** It has a class of its own.
4. **Counting a bodiless 200 to a write as empty.** It verified 95 where the ledger had 104.
5. **A hostile test that could not fail.** Found by the removal check.
6. **A measurement taken on a build with a protection removed.** Noticed because a figure was
   off by one.

In the follow-up:

7. **Standing a row on the last request of an operation.** With a binding set aside and other
   members then tried, the last request is a failed one, and four reads showed as verified in
   the candidate only. The row stands on the first request that stands.
8. **Looking further after an answer that is not JSON.** No binding can be corroborated
   against such an answer, and the search for one sent e-mail addresses and row counts as
   identifiers. It stops there.
9. **Writing the size of each answer into the probe's rows**, to count small bodies in the
   restated table. Shop varies the length of its answers, and the ledger was the same in only
   4 or 5 of 20 runs. Caught by the re-measurement, then pinned by a test. Sizes are kept for a
   report's rows only.
10. **Trying up to three values turned an asymmetry into a success.** The read that exists
    for one side's first item only became verified on a later item, and the row no longer said
    the first items differed. The row now keeps it.
11. **A removal check of three minutes per protection.** The machine was loaded and the
    release build took that long. The check now builds in the development profile.
12. **Stopping that check by the wrong process.** An interrupt went to the shell that wrapped
    it. The sources were compared by hash before and after: unchanged.
13. **Rewording a printed sentence while the removal check ran.** The file is one no removal
    edits, and the hash at the end of that run was not the hash at its start. The check was
    run again from the first removal on the final sources, with nothing touched.
14. **Crediting a read at another operation's address.** Reading the previous engine's column
    on `collide` showed its request to `/exports/purge.csv` counted as a read of an export,
    apart. Neither ledger credits such a request now.
15. **Taking the previous engine's figure on `collide` from one run.** Two runs gave 12 and 13.
    Ten runs were made and both are reported.

## 9. Seen on the way, in the previous engine

Run against `hostile` on loopback, the previous engine sent `GET /api/` to both environments,
2 requests each (`results/hostile.before.json`, `addresses_received`). No operation of the
description has that address. The first item the list offers has the identifier `..`, on both
sides, and `/api/` is what `/api/files/..` becomes once the HTTP client removes the dot
segment. That reading is an inference from the address the server received. Nothing under
`crates/` was changed.

Run against `collide` on loopback in the follow-up, the previous engine sent
`GET /api/exports/purge.csv`, several requests to each side
(`results/collide.before.json`, `addresses_received`). The description has that address only
as a `POST` that deletes every export. The list offers an export whose identifier is `purge`,
the same on both sides, and the template is `/exports/{exportId}.csv`. This is the defect the
verification found in the probe, a listed value that becomes a sibling route once the
template's suffix is added, and the engine at `781b38c` has it too. It did so in ten of ten
runs. The request was a `GET` and the server is synthetic. The cause is again inferred from
the address received.

## 10. The live run, ready and not started

```sh
cd research/explore
node live.mjs --dry-run      # what would be started; starts nothing
PARITY_PREVIOUS_BIN="$HOME/.cache/parity-research-target/previous-engine/parity" node live.mjs
```

One command, for whoever has Docker free. For each of Mailpit, Grocy and CTFd it:

1. calls `start()` of `scripts/eval/targets-acceptance-1.mjs`, the round 1 rig's own
   definition, unchanged: two containers of the image pinned by digest there, on 127.0.0.1,
   seeded alike, each with its credential. **`start()` first removes every container named
   `acc1-…`**, the round 1 set, and nothing else;
2. records what Docker says is running, and whether the description the baseline serves is
   the one the round 1 rig saved (`~/.cache/parity-bench/round1/acceptance-1/<name>/openapi.json`),
   which is the one both engines are given;
3. runs the previous engine, then the probe with 20 repeats and the rung ladder, `GET` only,
   through `live.sh`, and reads both with the ledger. Mailpit's unread count is read before
   anything is sent, after the previous engine and after the probe;
4. removes the two containers it started, unless `--keep`.

At the end `explore twenty-five` prints number 2: of the 25, verified in both with every
binding declared or corroborated, how many of those through something other than Mailpit's
message list, counted apart, baseline only, and unmet by reason. Output goes to
`results/live/`.

The digests, from that file:

- `axllent/mailpit@sha256:23a2ef85bc50853ab3093645d1d64679afd8887e89da5e48a88940c172591a4e`
- `lscr.io/linuxserver/grocy@sha256:ef5ea5094aa2ed32df74528c4bdd94713679038c97add02045d881550c2a59a8`
- `ctfd/ctfd@sha256:84aff1e50b6a6f931b5da90c6f5b7c623ba4583217a9b00e9d4c1b7c53b9739f`

What has and has not been checked. `node live.mjs --dry-run` was run: it loads the rig's
definitions, prints the three digests, the container names and the saved descriptions with
their hashes, and calls nothing of Docker. `live.sh` and `live.mjs` pass a syntax check.
**Neither has run against a container**, so the first live run is also the first test of the
script. It accepts those three names and addresses on 127.0.0.1 only. Whoever starts it should
confirm that none of the three is in a held-out selection: `tests/acceptance/round-2/SELECTION.md`
was not in the main checkout tonight, so that could not be read here.
