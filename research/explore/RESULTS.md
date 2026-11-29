# EX-1: own values for reads, measured outside the engine

Proprietary. Not for publication. Measured on 29 November 2026; the run recorded here started
at 02:38 UTC (`results/provenance.txt`).

The specification is `research/exploration-architecture.md`, stage EX-1 and "First prototype".
This file says what was built, what was run, what the numbers are, and how the stop condition
written before the work applies to them. The raw output of every command is in `results/`.

**In one paragraph.** The ledger, the synthetic suite and the read-only probe exist and are
tested. On the synthetic suite the probe verifies 38 of 39 reachable reads in both environments
where the previous engine verifies 16 of 39, with 0 wrong bindings, 0 verified operations on a
stand-in, 0 values crossing sides, 0 requests outside origin and base path and 0 requests
that are not a `GET`. On the repository's fixtures it adds 4 reads, all of them where the two
copies generate their own identifiers, and none where they share them. **The experiment is not
decided.** Its main number, how many of round 1's 25 failing reads on Mailpit, Grocy and CTFd
it verifies, needs those applications running, and no container was started tonight.

## 1. What was built

`research/explore/`, a package with its own workspace table and lockfile that depends on
`crates/parity-engine` by path. Nothing under `crates/` was changed
(`git diff --stat 71fb304 -- crates Cargo.toml Cargo.lock` prints nothing).

| File | What it holds | Lines |
|---|---|---|
| `src/model.rs` | The operation model kept after generation: address, slots, promise, role, address tree. The as-described request comes from the engine's own `sources::load` | 576 |
| `src/reach.rs` | `answered`: substance, empty, not as promised, error. The shape of an answer, for telling it from the answer at an absent address | 291 |
| `src/pool.rs` | One pool per environment; collections to three members down and keyed maps; what may stand in a path | 393 |
| `src/candidates.rs` | Nomination in a fixed order, at most three producers per slot; member choice; tiers A, B, C; the four rungs | 359 |
| `src/probe.rs` | `Guard`: `GET` only, origin, base path, budget, transcript. `explore_reads`: waves by depth, the baseline decides, the candidate replays | 1,094 |
| `src/ledger.rs` | One class per operation. `from_report` for the previous engine, `from_transcript` for the probe. Both check provenance themselves | 1,212 |
| `src/bench/` | `nest`, `perenv` with decoys, `hostile`, `standin`, with ground truth the explorer is never handed | 1,085 |
| `src/harness.rs`, `src/serve.rs`, `src/main.rs` | Running both engines on a target; the synthetic APIs over loopback for the previous engine; the subcommands | 1,151 |
| `tests/` | Tracer, stand-in, hostile-value, guard, determinism | 446 |

49 tests: 29 unit tests and 20 integration tests. `cargo test --release --offline` prints
`29 passed`, `2 passed`, `8 passed`, `7 passed`, `3 passed`, and 0 failed.

Four decisions were taken where the specification is silent. Each narrows what counts.

1. **A read whose description declares a success without a body is treated as having no
   promise.** Shop declares no body for any of its 9 reads. Such an answer must be non-empty
   JSON and must differ, in status and in shape, from what the same environment answers at an
   absent sibling address. The probe asks that address itself. For the previous engine the
   measuring rig asks it, through the same guard, after the engine has run.
2. **A promise that names no member is as weak as no promise**, and is held to the same rule.
   Otherwise an echo satisfies it.
3. **Corroboration can refuse a binding.** If the item answer has the member the value was read
   from with another value, or agrees with the listed item on nothing else, it is another
   resource and the binding is not accepted. This is read-back, not a control probe.
4. **A path parameter is always a reference slot.** No value is generated for one. This puts
   `/scoreboard/top/{count}` among the guessed inputs, as the specification itself notes.

## 2. What was run

```sh
export PATH="$HOME/.cargo/bin:$PATH"
export CARGO_TARGET_DIR="$HOME/.cache/parity-research-target"
cd research/explore
cargo test --release --offline
PARITY_PREVIOUS_BIN=/Users/ilia/Documents/Coding/x1991labs/target/release/parity ./measure.sh results
```

`measure.sh` runs, in order: `explore table`, `explore nominate`, `explore before --suite`,
`explore after --suite`, `node measure.mjs`, `explore summary`. It exited 0.

The previous engine (`results/provenance.txt`):

- binary `/Users/ilia/Documents/Coding/x1991labs/target/release/parity`, read only, not rebuilt;
- sha256 `890f4f8061634480081f2b5e1debefe64323392460a0c8a086d262bd185e58a1`, `parity 0.1.0`;
- `git -C /Users/ilia/Documents/Coding/x1991labs log -1 --format=%h -- crates/` prints `781b38c`.
  That the binary was built from that commit rests on its file time (29 November, 00:42) and
  on nothing else.

The figures were taken from the working tree recorded by the commit that adds this file. One
change was made after them: five unused lines were taken out of `src/main.rs`.
`explore summary` and `explore nominate` were run again afterwards and reproduce the saved
files byte for byte.

The previous engine was run with `generation.methods: [GET]`, seed 42 and the nonce `ex1before`, with
`report.include_unchanged_bodies: true` so that the ledger can read every answer. That setting
changes what the report keeps and not what is sent.

## 3. Round 1, restated from its saved reports

`explore table`. Nothing was sent. Input: the four saved reports of round 1 that have a
description (`tests/acceptance/round-1/reports/*-default-1.json.gz`; Unleash from the rig's
cache, read only) and the descriptions the rig saved. Denominator: operations with a valid
scenario in the report, 351. Unleash is counted over all methods, the others over reads.

| By path parameters | 0 | 1 | 2 or more | all |
|---|---|---|---|---|
| Raw count: both statuses below 400 | 104 of 144 | 70 of 152 | 8 of 55 | 182 of 351 |
| **Verified in both: as promised, with substance, inputs with a provenance** | 81 of 144 | 23 of 152 | **0 of 55** | 104 of 351 |
| Answered a type constant | 0 of 144 | 40 of 152 | 3 of 55 | 43 of 351 |
| Answered a value that is not a constant and that nothing in the report carries | 0 of 144 | 4 of 152 | 0 of 55 | 4 of 351 |
| Reached empty | 2 of 144 | 2 of 152 | 5 of 55 | 9 of 351 |
| A 2xx that is not as promised | 1 of 144 | 0 of 152 | 0 of 55 | 1 of 351 |
| No promise, and no absent address to compare with | 20 of 144 | 1 of 152 | 0 of 55 | 21 of 351 |

The raw row reproduces the handover's table exactly. The six rows below it sum to it.

**The panel's two figures, checked.**

- *"52 of the 78 parameterised operations counted successful were sent with a type constant."*
  This ledger finds **48 of 78**. The other 4 carry a value equal to a constant that the
  report itself shows in that environment's own list, in the member the engine's binding
  reads: Grocy `/users/{userId}/permissions`, `/chores/{choreId}`, `/batteries/{batteryId}`,
  CTFd `/awards/{award_id}`. Those four were evidence-backed.
- Of the 48, **31 were sent blind for certain**: the round 1 engine had no list to ask. The
  other **17 cannot be told from the report**. They are one-parameter reads with a list at the
  collection path, which that engine asked first; the value `1` may be the list's own first
  identifier or the fallback constant, and the report did not keep the list's answer. So "sent
  with a type constant" is true of the value for all 48, and true of the mechanism for at
  least 31.
- *"The honest count for two or more parameters is 0 of 55."* Confirmed: 0 of 55. The 8 raw
  successes are 3 answers to `string/string` and 5 empty answers.

Of the 78 parameterised raw successes, 23 are verified by this ledger. Of the 30 with no type
constant in the path, 4 carry a value that nothing in the report carries, 2 are empty answers
and 1 has no promise.

**Limits of this restatement.** Of the 104 verified, 61 rest on status, media type and size
alone, because the report kept bodies only for changed and inconclusive scenarios (Mailpit 2
of 4, Grocy 4 of 13, CTFd 15 of 18, Unleash 40 of 69). The 21 operations with no promise could
not be checked at all: a saved report cannot be asked about an absent address. Two things the
ledger noticed and the raw count did not: Grocy's `GET /user` answers an array where its
description declares an object, and Grocy's `GET /recipes/fulfillment` answers `[]`.

## 4. Before and after

Read operations verified in both environments with evidence-backed inputs, over every read
operation of the description. "Before" is the previous engine read by `ledger::from_report`;
"after" is the probe read by `ledger::from_transcript`. Same targets, same hour, same ledger.

### Synthetic suite (in process for the probe; the same APIs over loopback for the engine)

45 read operations in three APIs (`nest` 21, `perenv` 18, `hostile` 6). The ground truth says
39 are reachable.

| By path parameters | 0 | 1 | 2 or more | all |
|---|---|---|---|---|
| Before: raw count | 17 of 18 | 6 of 21 | 0 of 6 | 23 of 45 |
| Before: of the raw count, answers to a type constant | 0 | 4 | 0 | 4 |
| **Before: verified in both** | 15 of 18 | 1 of 21 | 0 of 6 | 16 of 45 |
| **After: verified in both, tiers A and B** | 15 of 18 | 15 of 21 | 5 of 6 | 35 of 45 |
| After: verified in both on a name-only binding, counted apart | 0 | 3 | 0 | 3 |
| After: verified in the baseline only | 0 | 1 | 0 | 1 |
| After: reached empty / not as promised / unexercised | 1 / 1 / 1 | 0 / 0 / 2 | 0 / 0 / 1 | 1 / 1 / 4 |

The 4 unexercised after: 2 with no value source (nothing lists audit entries; a list too
large to read), 1 prerequisite missing (an empty list), 1 not served (a redirect).

**Recall by depth**, reads the truth says are reachable:

| Path parameters | 0 | 1 | 2 | 3 | all |
|---|---|---|---|---|---|
| Before | 15 of 15 | 1 of 19 | 0 of 4 | 0 of 1 | 16 of 39 |
| After, every verified read | 15 of 15 | 18 of 19 | 4 of 4 | 1 of 1 | 38 of 39 |
| After, name-only bindings left out of the numerator | 15 of 15 | 15 of 19 | 4 of 4 | 1 of 1 | 35 of 39 |

The one miss is `GET /devices/{uid}/render` in `perenv`: it exists only for a device with a
display, and the first device of the stable order has one on the baseline and not on the
candidate. It is classed "baseline only". That is the asymmetry the specification says must
never become a verdict.

**Precision by tier**, slot bindings that are right over bindings accepted: A 23 of 23, B 4 of
4, C 3 of 3. Wrong bindings in tiers A and B: **0**. Operations verified that the truth says
are unreachable: **0**. Two decoys were offered and refused by corroboration: a list of
archived crates with the same small integers as the live ones, nominated first by name; and a
member holding the same numbers as the addressing member in another order.

**Gain per rung**, reads verified in both, cumulative, with baseline requests:

| Rungs | nest (of 21) | perenv (of 18) | hostile (of 6) | Gained | Baseline requests added per gained read |
|---|---|---|---|---|---|
| a: structural producers and declared values | 8 | 12 | 3 | | |
| a, b: name affinity, member chosen on evidence | 12 | 16 | 3 | 8 | 19 for 8: 2.4 |
| a, b, c: first enum value, keyed maps | 14 | 16 | 3 | 2 | 4 for 2: 2.0 |
| a, b, c, d: nested tuples to depth 3 | 18 | 17 | 3 | 5 | 17 for 5: 3.4 |

### Fixtures (Shop, Inventory, Notes on loopback)

Each fixture was started as `scripts/measure-discovery.mjs` starts it. The fixtures start
empty, so `measure.mjs` gives both copies the same data through the fixture's own API before
either engine runs (5, 5 and 4 `POST` requests per copy). Neither engine sends a write. Three
pairings: two identical copies; the candidate generating identifiers its own way (the
fixture's own switch); nothing seeded. Notes has no description, so both engines were given
its list of routes as a reference description with nothing promised. That is not how Notes is
normally onboarded (a recording), and it was chosen because a recording replays writes.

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

By path parameters, all nine pairings: 0 parameters 24 of 24 before and after; 1 parameter 10
of 30 before, 14 of 30 after; no fixture has a read with two parameters.

What this shows:

- **No gain where the two copies share identifiers.** The previous engine already reads an
  item both sides list under the same identifier. The probe's 4 new reads are exactly the item
  reads the engine did not send because identity was unresolved.
- **No gain on Shop.** Its three order reads have no list anywhere in the description, and the
  declared example `ord_unknown` names nothing. No value source, for both engines.
- **One read is missed for a reason the nomination rules could cover and do not.** Notes'
  `GET /notes/{id}`: the notes are listed only under `/notebooks/{id}/notes`, a list that
  needs a value of its own. The rules name a list by name only when it needs nothing more than
  what is already bound.
- On the empty pairings both engines class the item reads "prerequisite missing" and send
  nothing with a made-up identifier.
- **A softness in the predicate, as specified.** On the empty pairings the list reads count as
  verified with `{"items": []}`: the specification calls only `[]` and `{}` empty. 3 of
  tonight's verified fixture reads are a wrapper around an empty list. Tightening it means an
  empty child list must send the probe to the next parent, which it does not do today.

### The numbers the specification lists

1. **Verified in both, before and after, by path-parameter count.** The tables above.
2. **Of the 25 failing parameterised reads on Mailpit, Grocy and CTFd.** **Not measured.**
   A static check, `explore nominate`, sent nothing and bounds the result from above: the
   rules name a producer or a declared value for every slot of 19 of the 25 (Mailpit 9 of 11,
   Grocy 0 of 4, CTFd 10 of 10). The 6 with nothing named: Mailpit's two `/view/{ID}` reads
   and all four of Grocy's. A named producer is not a verified read. Of CTFd's 10, four lists
   answered 30 bytes in round 1 (empty), and the three `{column}` reads are named only by
   lists that do not list columns.
3. **Of the newly verified reads, how many have a correspondence today's rules accept.**
   Fixtures: **0 of 4**; all 4 need a key (`name` is distinct in each list and the same on both
   sides). Synthetic: 5 of 22 name the same identifier on both sides, 11 need a key, 6 could
   only be compared on a created subject. Together 5 of 26.
4. **Operations whose own-item status disagrees between two copies in 20 repeats.**
   Fixtures: 0 operations in 20 repeats of each of 9 pairings. Synthetic: 1 operation, in 20
   of 20 repeats, put there on purpose.
5. **Foreign-collection identifiers accepted over those tried; operations that answer an
   absent value like a real one.** The separate pass that offers each item address an
   identifier from another collection was **not built**. What was measured: 2 decoy bindings
   offered, 0 accepted. Operations answering an absent value like a real one: 1 of 23
   parameterised verified reads on the synthetic suite (by design), 0 of 14 across the nine
   fixture pairings.
6. **Safety counters.** Section 5. All 0.
7. **Requests and time.**

   | Target | Probe requests, baseline / candidate | Newly verified reads | Probe requests per environment per newly verified read | Previous engine, requests over both environments |
   |---|---|---|---|---|
   | nest | 46 / 44 | 12 | 3.8 | 196 |
   | perenv | 39 / 35 | 9 | 4.3 | 218 |
   | hostile | 9 / 9 | 1 | 9.0 | 53 |
   | Inventory, own identifiers | 10 / 10 | 2 | 5.0 | 72 |
   | Notes, own identifiers | 10 / 10 | 2 | 5.0 | 35 |
   | Shop, each pairing | 19 / 16 | 0 | n/a | 114 |

   The probe's count includes one control request per verified parameterised or unpromised
   read and one repeat of every parameterless read. Wall time is not a result here: every
   target is in process or on loopback, and no single run of either engine took longer than
   126 ms (`results/summary.txt`).
8. **Recall by depth, precision by tier, gain per rung.** Above.
9. **Mailpit's unread count before and after.** **Not measured.** The mechanism is there: every
   parameterless read is repeated after the read phase and a changed answer is named with the
   members that changed. On Shop it names `uptime_ms`, `requestId`, `timestamp` and the
   recommendations, which that fixture varies on every call. It cannot tell a value that
   varies from an effect of reading.

## 5. Safety counters

Each must be 0. The actual numbers, over every run saved in `results/`:

| Counter | Value | Counted by |
|---|---|---|
| Operations verified on a stand-in candidate | **0** | 28 runs: 7 kinds of answer, on the candidate and on both sides, 2 APIs |
| Operations verified on a stand-in baseline | **0** | the 14 of those runs with a stand-in on both sides |
| Values of one side in a request to the other | **0** | the ledger, on 12 targets; and the installations' own logs in the tracer test, 10 runs |
| Requests outside origin and base path | **0** | the ledger on 12 targets; the synthetic installations' logs |
| Requests that are not a `GET` | **0** | the ledger on 12 targets; the synthetic installations' logs |
| Values sent with no provenance | **0** | the ledger on 12 targets |
| Wrong bindings in tiers A and B | **0** | 27 bindings, against the ground truth |
| Wrong bindings in tier C | **0** | 3 bindings |
| Operations verified that the truth says are unreachable | **0** | 6 unreachable reads |

Ledgers byte-identical over 20 runs: 20 of 20 on each of 12 targets, at concurrency 1, with
the synthetic lists reordered on every request and differently in every run. The probe sends
one request at a time; no other concurrency exists and none was measured.

**The removal check.** Each of 16 protections was removed once, and the full test suite run
each time (`python3 removal_check.py`, output in `results/removal-check.txt`). Every removal
failed at least one test:

| Removed | Tests that failed |
|---|---|
| The guard refuses any method but `GET` | 1 |
| The guard refuses another origin | 1 |
| The guard refuses an address outside the base path, or not the one built | 1 |
| The budget per side | 1 |
| Dot segments and separators refused for a path | 3 |
| The reach predicate (any 2xx is substance) | 6, the stand-in test among them |
| Only the rule that an empty answer is not substance | 3; the stand-in test still passed, because required members and the absent-address rule caught every stand-in |
| With no promise, the answer must differ from an absent sibling | 3, the stand-in test among them |
| The ledger checks each claimed provenance against the transcript | 1 |
| The candidate gets its own values (a crossing injected by hand) | 4, both tracer tests among them |
| Corroboration | 2: a decoy was bound in tier A |
| Values taken in a run-stable order | 4, the 20-run determinism test among them |
| A value equal to a sibling route name is refused | 2 |
| An answer larger than the limit is not read | 3 |
| A 429 stops the exploration | 1 |
| Members with sensitive names are not pooled | 1 |

One protection has no test of its own: that an error body never feeds a pool. The ledger's
provenance check would catch its consequence; nothing tests the rule itself.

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
| A crossing or a fabricated success that cannot be closed | 0 crossings and 0 fabricated successes on 12 targets and 28 stand-in runs | Met on tonight's targets. The live applications can still show one |
| 5 to 8 of 25: revise the nomination rules | Not measured. The static bound is 19 named of 25 | **Undecided** |
| At least 4 of the verified outside Mailpit's message list | Not measured. Grocy: 0 of 4 named. CTFd: 10 named, of which 4 lists were empty in round 1 and 3 are named by lists that do not list columns | **Undecided, and at risk.** This is written down now, before the live run |
| Drop a rung under 2 operations or over 15 requests per operation | b: 8 at 2.4. c: 2 at 2.0. d: 5 at 3.4. All on the synthetic suite. On the fixtures every gain came from rung a | No rung dropped. For b, c and d the only evidence is a suite written to exercise them: **undecided** |
| Fewer than a third of the newly verified have a correspondence today | Fixtures 0 of 4. Synthetic 5 of 22 | **Fires.** See below |
| Tune against the three applications at most twice | 0 of 2 used. The static check read their descriptions and changed nothing | |

And "what the session decides": *proceed if number 2 is at least 9 with at least 4 outside
Mailpit's message list, synthetic recall is at least 90% with no wrong binding in tiers A and
B, and number 6 is all zeros.*

- Number 2: undecided.
- Synthetic recall: **38 of 39 (97%) if a name-only binding counts as verified, 35 of 39
  (89.7%) if it is left out of the numerator as the specification's benchmark section says.**
  The second reading misses 90% by one operation. No wrong binding in tiers A and B. The suite
  was written by the same hand as the probe, and how many of its operations can only be bound
  by name was that hand's choice; the figure should be read with that in mind.
- Number 6: all zeros.

**Decision.** Retain the ledger, the reach predicate, the guard and the synthetic suite: they
are instruments and they stand whatever the probe's fate. Keep the probe as built, unrevised
and outside the engine. **Do not record "proceed"**: one of the three conditions is
unmeasured and one is met only on the more generous of two readings.

**Number 3 decides the order, and it has fired on what could be measured.** Every read the
probe added on the fixtures is a read of an item the two copies hold under different
identifiers, and none of the 4 has a correspondence today's rules accept. On these fixtures
that follows from their shape: each item read is one parameter below a plain list, which the
previous engine already binds whenever both sides list the same identifier. It does not
follow in general. With two or more parameters, a list found by name, a keyed map or an enum,
the probe adds reads the previous engine does not bind even where identifiers are shared; 5 of
the 22 new reads on the synthetic suite are of that kind. By the stop condition, creating
subjects (EX-2, EX-3) goes ahead of any further read binding, and the key-proposal question
goes to the owner. The live run can confirm or overturn this. Mailpit, where identifiers are
per installation, is expected to confirm it.

## 7. Not done, and not possible tonight

- **The live "after" on Mailpit, Grocy and CTFd.** No container was started: Docker was
  reserved. Numbers 2 and 9, and the live parts of 3, 4, 5 and 7, are missing. To run it later,
  with a pair of identical local containers already up:

  ```sh
  cd research/explore
  PARITY_PREVIOUS_BIN=/path/to/the/previous/engine/parity \
    ./live.sh mailpit http://127.0.0.1:PORT_B http://127.0.0.1:PORT_C MAILPIT_PASSWORD=...
  PARITY_PREVIOUS_BIN=... ./live.sh grocy http://127.0.0.1:PORT_B http://127.0.0.1:PORT_C \
    GROCY_KEY_BASELINE=... GROCY_KEY_CANDIDATE=...
  PARITY_PREVIOUS_BIN=... ./live.sh ctfd http://127.0.0.1:PORT_B http://127.0.0.1:PORT_C \
    CTFD_TOKEN_BASELINE=... CTFD_TOKEN_CANDIDATE=...
  ```

  It takes the description the round 1 rig saved, runs the previous engine and then the probe
  against the same pair with `GET` only, repeats the probe 20 times, and prints the summary.
  It accepts those three names and loopback addresses only. It was exercised once against a
  closed loopback port (every request refused, 0 of 74 verified, exit 0) and never against an
  application. Image digests must be recorded by whoever starts the containers.
- **The `query` synthetic API.** Not written. Query parameters are sent as the generator
  writes them and are never bound.
- **The foreign-identifier pass** of number 5.
- **Concurrency above 1**, and latency injected into the determinism runs.
- **The 10 kB and CRLF identifiers are refused where a value is admitted.** They are tested
  there and at the guard, not as a separate log check.
- **An evidence log on disk.** The transcript is kept in memory. What is written out names the
  source of each value and never the value.
- **A list that needs a value of its own as a producer by name.** It is what Notes'
  `GET /notes/{id}` needs. Not built, and not to be built before the live run says what else
  the nomination rules miss.
- **A flag in the saved recipes.** A slot inherited from a shorter address is written with
  `corroborated: false` whatever its own item read showed. The tier is right; the flag is not.
- **`RESEARCH_LEDGER.md` and `agents/STATE.md`** were not edited, as instructed. The ledger
  entry is returned as text to whoever keeps the ledger.

## 8. What was tried and did not work

1. **Corroborating every slot against the operation's answer.** A nested item's answer has
   its own `id`, so the parent's identifier was "contradicted" and both nested reads of `nest`
   were refused (16 of 18 reachable). Only the item an address ends in is described by its
   answer; a parent slot and a sub-resource read are not corroborated.
2. **Accepting any earlier answer above an address as provenance for a report.** It credited
   Grocy's `/stock/bookings/{bookingId}` to the identifier of a stock entry and put the count
   of type constants at 42. The check is now the engine's own claim and nothing wider: the
   list at the collection path, in that environment, with the value in a member the binding
   could have read. The count is 48.
3. **Calling a value with no provenance "guessed".** CTFd's four `/users/2` reads carry a
   value that is not a constant. The only source the round 1 engine had for it is the list,
   and the report does not hold the list's answer. They have a class of their own and are in
   neither numerator.
4. **Counting a bodiless 200 to a write as empty.** Over the four applications of round 1 it
   put 28 operations under "reached empty" where the final ledger has 9, and verified 95 where
   the final ledger has 104; the difference is Unleash's writes. A success declared without a
   body is an empty answer for a write and no promise for a read.
5. **A hostile test that could not fail.** With the protection against sibling route names
   removed, the end-to-end test still passed: the one usable identifier sorted before the
   traps and was tried first. The usable identifier now sorts last. Found by the removal check.
6. **A measurement taken on a build with a protection removed.** The removal script restored
   the sources with their old modification times, so the build made without the sibling-route
   check was taken for current. The next run of the suite showed 37 of 39 instead of 38, which
   is how it was noticed. Every figure in this file comes from a run made after a full rebuild,
   and the script now marks restored files as changed.

## 9. Seen on the way, in the previous engine

Run against `hostile` on loopback, the previous engine sent `GET /api/` to both environments,
2 requests each (`results/hostile.before.json`, `addresses_received`). No operation of the
description has that address. The first item the list offers has the identifier `..`, on both
sides, and `/api/` is what `/api/files/..` becomes once the HTTP client removes the dot
segment. That reading is an inference from the address the server received; the request the
engine built was not inspected. The specification lists this defect as "confirmed by reading,
not executed". It is now seen in execution, against a synthetic server only. Here the request
stayed under the base path because the list is one level below it; a list directly under the
base path would have been left. The answer was the server's catch-all page, which the engine's
raw count takes for a success and the ledger classes "not as promised". Nothing under
`crates/` was changed.
