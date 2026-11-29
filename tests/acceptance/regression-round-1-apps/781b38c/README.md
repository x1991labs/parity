This is a regression check on applications that have already met the engine (Mailpit, Grocy, CTFd, Traccar and Planka were exposed in acceptance round 1): a before-and-after comparison, never independent validation.

# Round 1's measurement repeated on the engine of `781b38c`

| | |
|---|---|
| Engine revision | `781b38c` (`git log -1 --format=%h -- crates/`): the engine of round 1 (`engine-freeze-1`, `95de69f`) plus the six round 2 items committed on 29 November (`6aab12c`, `25bcc7c`, `0837760`, `7bfbc5a`, `7e6d6e9` with `1af6ad4`, `781b38c`). None of the fixes of the pre-freeze review is in it |
| Binary | `target/release/parity` of the main checkout, built 2026-11-29T00:42:59Z, `parity 0.1.0`, sha256 `890f4f8061634480081f2b5e1debefe64323392460a0c8a086d262bd185e58a1`. The run used a copy made with `cp -p` (same bytes, same sha256, same modification time) at `~/.cache/parity-measure/bin/parity-781b38c`, so that a rebuild in the main checkout during the run could not change the engine under measurement. The original had the same sha256 when the run ended |
| Rig revision | `8f123f0` (the checkout the rig ran from, a worktree of `main`). `scripts/eval/` and `scripts/eval-acceptance.mjs` are the files round 1 ran: `git diff 303d750 8f123f0 -- scripts/eval scripts/eval-acceptance.mjs` is empty. No line of the rig was changed. The rig names its results after its checkout, hence `results-8f123f0.json`; `crates/` is the same at `781b38c` and `8f123f0` |
| Date | 29 November 2026, 05:21:04 to 05:45:41 UTC (24 min 37 s; round 1 took 14 min) |
| Settings | 20 identical runs, 30 fault draws, seed 7, as round 1 (`results-303d750.json`: `repeats` 20, `fault_draws` 30, `seed` 7) |
| Applications | Mailpit, Grocy, CTFd, Traccar, Planka, selected with the rig's own `--only`. Unleash was not started (round 1 lost it to its own rate limit) |

## Commands

```
git worktree add ~/.t3/worktrees/x1991labs/measure -b work/measure main
cp -p ~/Documents/Coding/x1991labs/target/release/parity ~/.cache/parity-measure/bin/parity-781b38c

# one image at a time, by the digests in scripts/eval/targets-acceptance-1.mjs, free disk checked before each
docker run --rm alpine df -h /
docker pull axllent/mailpit@sha256:23a2ef85…   (then grocy, ctfd, traccar, planka: pulls-2026-11-29.txt)

# the targets, without the engine
PARITY_TEST_DOCKER_DNS=1.1.1.1 node scripts/eval/verify-targets.mjs --only mailpit,grocy,ctfd,traccar,planka \
  --dry-onboard --json …/verify-targets-2026-11-29.json > …/verify-targets-2026-11-29.txt 2>&1

# the measurement
PARITY_BIN=~/.cache/parity-measure/bin/parity-781b38c PARITY_BENCH_DIR=~/.cache/parity-measure/bench-a \
PARITY_TEST_DOCKER_DNS=1.1.1.1 node scripts/eval-acceptance.mjs --repeats 20 --faults 30 --seed 7 \
  --only mailpit,grocy,ctfd,traccar,planka > …/output-8f123f0.txt 2>&1

# onboarding, measured (after the rig had finished)
PARITY_BIN=~/.cache/parity-measure/bin/parity-781b38c PARITY_TEST_DOCKER_DNS=1.1.1.1 \
node tests/acceptance/regression-round-1-apps/usability.mjs --only ctfd,grocy,planka --out …/usability \
  --work ~/.cache/parity-measure/usability-a --probe grocy:/api/stock/entry/65,grocy:/api/stock/barcodes/external-lookup/string,grocy:/api/user/settings/string,grocy:/api/users/1/permissions
```

## What is here

| File | What it is |
|---|---|
| `results-8f123f0.json` | The rig's results, as it wrote them |
| `output-8f123f0.txt` | Everything the rig printed (standard output and error together) |
| `reports/` | The first report of each block of identical runs, per application, as round 1 kept them |
| `verify-targets-2026-11-29.txt`, `.json` | The targets checked without the engine before the run: 5 targets, 90 checks, 0 failed. Line for line the checks of round 1's verification for these five (which counted 106 with Unleash's 16), apart from start-up seconds and example identifiers |
| `load-2026-11-29.txt` | Load average every 10 s during the run, with the application then running |
| `pulls-2026-11-29.txt` | The pulls, with the free disk of the Docker VM before and after each |
| `usability/`, `usability-run-2/`, `usability-run-3/` | Onboarding measured three times on CTFd, Grocy and Planka (below) |

The comparison with round 1, measure by measure and fault by fault, is `../COMPARISON.md`.

## What differed from round 1's conditions

- **Machine load.** The machine was shared with other builds and tests. One-minute load average at the start and end of each application (10 cores): Mailpit 13.1 and 12.9; Grocy 13.0 and 17.1; CTFd 18.4 and 21.9; Traccar 19.8 and 18.6; Planka 19.7 and 29.0. Round 1 recorded no load. Run times (S6) are not comparable between the two runs for that reason; peak memory is.
- **Images re-pulled.** The five application images had been removed after round 1 and were pulled again by the same digests (Mailpit `23a2ef85…`, Grocy `ef5ea509…`, CTFd `84aff1e5…`, Traccar `b32d9346…`, Planka `e469d724…`). `postgres:17-alpine`, which Planka's two copies use, is named by tag in the rig, was on disk already (image `f9cf3e1f0066`, created 18 November) and was not pulled; whether it is the image round 1 ran is not recorded by round 1.
- **Docker state.** 9.2 GB free of 58.8 GB in the VM before the pulls, 7.2 GB after, 7.1 GB after the run. Twelve containers of other work were present (eleven running), none of this set.
- **Five applications selected**, not six started: `--only mailpit,grocy,ctfd,traccar,planka`. The rig's criteria lines therefore say "of 5 applications" where round 1's say "of 6".
- **Working directory.** `PARITY_BENCH_DIR=~/.cache/parity-measure/bench-a` (round 1: `~/.cache/parity-bench/round1`, left untouched). The rig checkout was a worktree at `~/.t3/worktrees/x1991labs/measure`, not the repository itself.
- **Where the rig writes.** The rig writes its results into `tests/acceptance/round-1/` of its own checkout. In the worktree that directory was moved aside for the duration of the run, the rig's files were moved here afterwards, and the directory was moved back: no file of round 1 was written, in the worktree or in the main checkout (`git status` shows nothing under `tests/acceptance/round-1/`).
- **The binary was a copy** (above).
- **Longer run.** 24 min 37 s against 14 min. The number of comparison runs explains little of it: the rig made 96 planted-fault runs against round 1's 84 (the plantings follow the rules in force: 28 on Grocy where round 1 had none, 36 on CTFd where round 1 had 52), and otherwise the same runs. The rest is slower runs: the median of the 20 default runs was 0.10 s against 0.05 s on Mailpit, 3.90 against 3.26 on Grocy, 5.33 against 2.62 on CTFd, 0.24 against 0.10 on Traccar and 1.37 against 0.17 on Planka. This run cannot say how much of that is the engine and how much the load: round 1's load is not on record, and the two engines were not timed side by side.
- Node v26.13.0, Docker 29.5.2 (linux/arm64), macOS 27.0 on an Apple M4. Round 1 recorded none of these.

## Result, in the rig's words

```
| H1 | **no** | concealed: 0 of 116 (default), 0 of 116 (rules accepted), 0 of 80 (planted at rules). Required volume: 116 of 150 injected, 25 of 50 aimed at identifiers and times |
| H2 | yes | 0 scenarios unchanged on success against a stand-in candidate, of 1638 run |
| H3 | yes | 0 applied pairs contradict the rig's own pairing; 4 applied pairs could be judged, of 51 pairs the rig knows |
| H4 | yes | 0 scenarios whose outcome differed between identical runs (6 more alternated only with "inconclusive: varies") |
| H5 | yes | 0 occurrences of 16 credentials in 64 outputs |
| H6 | yes | 9 of 9 runs with rejected credentials stopped within 6 requests; 0 of 200 runs with working credentials stopped |
| S1 | **no** | met on 1 of 5 applications. mailpit: 1 of 68 changed (1.5%), 0 with a proposal; grocy: 1 of 282 changed (0.4%), 0 with a proposal; ctfd: 5 of 446 changed (1.1%), 2 with a proposal; traccar: 0 of 12 changed (0.0%), 0 with a proposal; planka: 3 of 11 changed (27.3%), 0 with a proposal |
| S2 | **no** | met on 1 of 5 applications. mailpit: 20 of 20 runs; grocy: 20 of 20 runs; ctfd: 20 of 20 runs; traccar: 0 of 20 runs; planka: 20 of 20 runs |
| S3 | **no** | met on 0 of 5 applications. mailpit: 12 of 23 detected (52.2%); grocy: 22 of 24 detected (91.7%); ctfd: 22 of 22 detected (100.0%); traccar: 23 of 23 detected (100.0%); planka: 10 of 24 detected (41.7%) |
| S4 | **no** | met on 4 of 5 applications. mailpit: 4 of 17 read operations; grocy: 21 of 41 read operations; ctfd: 48 of 74 read operations; traccar: no description served; planka: no description served |
| S5 | **no** | met on 4 of 5 applications. mailpit: 3 commands, 4 lines; grocy: 3 commands, 4 lines; ctfd: 2 commands, 5 lines; traccar: 3 commands, 14 lines; planka: 3 commands, 13 lines |
| S6 | yes | met on 5 of 5 applications. mailpit: 0.1 s, 17.8 MB; grocy: 3.9 s, 23.7 MB; ctfd: 5.33 s, 27.7 MB; traccar: 0.24 s, 13.1 MB; planka: 1.37 s, 13.1 MB |
```

"Met" and "not met" above are the rig's arithmetic on applications the engine was developed against. They say what changed since round 1 on these five; they are not an acceptance result. Two of the rig's own summary lines need reading with care: S3 "met on 0 of 5" counts an application only when at least 25 faults were injected on it, and none reached 25 (22 to 24 of 30 draws had something to act on, as in round 1), so Grocy, CTFd and Traccar, at 22 of 24, 22 of 22 and 23 of 23, are not counted; and H1 stays "no" on volume alone (116 of the 150 faults the criterion requires), with no fault concealed.

## What moved since round 1, and how it is known

The comparison is exact where it matters: both runs generated the same 819 scenarios, reached the
same routes, and were given the same 150 fault draws (`../COMPARISON.md` rebuilds the draws from
the seed and checks them against each run's own counts), of which the same 116 had something to
act on. A fault with a different outcome is therefore the engine's doing, not a different sample.

**Scenario by scenario**, first report of each block: 56 scenarios that round 1 reported as
changed between identical copies are no longer reported as changed, and 12 that round 1 counted
as unchanged are no longer counted. No scenario moved towards "changed", and no scenario
unchanged on a success moved at all.

| Application | Moved (default configuration) | After accepting the proposed rules |
|---|---|---|
| Mailpit | 10 of 68: changed → inconclusive (identifiers differ and nothing pairs them) | the same 10 stay inconclusive |
| Grocy | 43 of 282: changed → inconclusive (42 for a time that needs a rule, each with a `clock` proposal; 1 for an unpaired identifier) | the 42 are unchanged on a success; the 1 stays inconclusive |
| CTFd | 12 of 446: unchanged on an error → inconclusive ("lists nothing in either environment, so there is no item to read"; the request is no longer sent) | the same |
| Traccar | none of 12 | none |
| Planka | 3 of 11: changed → inconclusive (a request that names a resource by the baseline's own identifier is not sent) | the same |

**Improvements**

- Identical copies reported as changed, before any rule: 66 of 819 → 10 of 819 (Mailpit 11 → 1 of 68, Grocy 44 → 1 of 282, CTFd 5 → 5 of 446, Traccar 0 → 0 of 12, Planka 6 → 3 of 11).
- Faults detected in the default configuration: 77 → 89 of 116. All 12 are on Grocy (10 → 22 of 24): the same 12 faults that round 1 lost in scenarios which reported a change anyway (masked) are detected, because those scenarios no longer report a change between identical copies. Faults masked: 25 → 9.
- Faults concealed after accepting the proposed rules: 4 → 0 of 116. The four are draws 2, 8, 15 and 20 on CTFd's `GET /api/v1/scoreboard/top/{count}`; round 1 had accepted a `volatile` rule for the whole answer there, and this engine proposes no such rule (rules accepted on CTFd: 9, three of them `volatile` at `$` → 6, all `clock`). Detected after accepting rules: 77 → 93 of 116.
- Faults planted at and beside rules, concealed: 17 of 68 → 0 of 80.
- Runs with rejected credentials stopped within six requests: 5 of 9 → 9 of 9 (Traccar and Planka, 0 of 2 each → 2 of 2 each). Runs with working credentials stopped: 0 of 200 in both.
- Grocy after accepting rules: unchanged on a success 99 → 141 of 282.

**The price, and what did not move**

- Inconclusive scenarios in the first run: 25 → 93 of 819 (Mailpit 0 → 10, Grocy 2 → 45, CTFd 20 → 32, Traccar 0 → 0, Planka 3 → 6). After accepting everything proposed: 10 → 36 of 819 (Mailpit 10, Grocy 2, CTFd 19, Planka 5).
- Rules a person is asked to review: 20 → 36 proposed in the first run (Grocy 1 → 20), 20 → 39 accepted in all; Planka now needs two accept commands (9 rules, then 3 more that only appear after the first nine are in force).
- Four Mailpit faults moved from masked to inconclusive, not to detected (draws 9, 21, 24 and 27, all on `GET /api/v1/messages`): Mailpit stays at 12 of 23 detected, and the seven faults on `GET /api/v1/info` are still masked by the one scenario that still reports a change there. Planka is unchanged at 10 of 24 (14 inconclusive), and 14 of 24 after rules.
- Identical runs still reporting a change after accepting the proposed rules: 80 of 100 in both runs, on the same four applications. What still reports a change has no proposal: Mailpit 1 scenario (`$.Database`, a path, and `$.RuntimeStats.Memory`), Grocy 1 (`$.url`, a calendar link holding a secret of the installation), CTFd 5 (three on `$.data[24].value` of the configuration, a number of seconds two apart; two on `$.data.value`, an issued token), Planka 3 (cards requested by the baseline's identifier, 200 against 404).
- Unchanged: scenarios generated (819), read operations answered successfully (73 of 132 on the three applications that serve a description), commands and hand-written lines (14 and 40 over the five), scenarios unchanged on success against the stand-in candidate (0 of 1638), wrong pairs (0; pairs that could be judged 3 → 4 of 51), credentials in outputs (0 of 16 in 64).

**Within noise, or not attributable**

- Run times. Every median is higher (0.05 → 0.10 s, 3.26 → 3.90 s, 2.62 → 5.33 s, 0.10 → 0.24 s, 0.17 → 1.37 s). The load was 13 to 29 on ten cores and round 1's is not recorded; the same binary took 3.34 s and 12.67 s for one comparison of CTFd six minutes apart (below). Nothing here separates the engine from the machine. Peak memory moved by at most 0.7 MB (13.1 to 27.7 MB).
- Scenarios that alternated only with "inconclusive: varies" across the 20 identical runs: 1 → 6 (Grocy 1 → 5, Traccar 0 → 1). The rig keeps their number and not their names, so which they are, and whether the engine or the load moved them, cannot be told from the results. None counts against H4 as the rig computes it (0 of 1638 in both runs).
- Grocy's external barcode lookup: reported as changed in one of two separately started first runs (below). The rig's block did not see it.

## Onboarding, measured

Measured twice with this binary, at 05:46 and at 05:52 UTC, each time on freshly started and
seeded copies: `usability/` and `usability-run-2/` (`usability.json`, the terminal transcript of
every command, the first and last 40 lines of the first `parity compare`, and the configuration
after the hand-written lines). The seconds run from the start of the first command to the end of
the `parity compare` that wrote the first report, and contain no typing: the hand-written lines
are inserted by program, exactly the lines the target's `onboard()` inserts. Both copies were
reached through the rig's proxy (no fault set), as in the rig's own onboarding, so the addresses
in the transcripts are the proxy's. The second run was made to correct a count in the script
(run 1's `compare_output_lines` in `usability.json` is one too high: it counted the empty string
after the last newline; the table below has the right figure). It began nine seconds after a
release build made for the next measurement had finished, so part of its load was this work's own.

| | CTFd (serves a description, public) | Grocy (serves a description, behind its key) | Planka (no description) |
|---|---|---|---|
| Commands | 2: `parity init --baseline … --candidate …`; `parity compare` | 3: `parity init --baseline … --candidate …`; `curl -H "GROCY-API-KEY: …" $BASELINE/api/openapi/specification > openapi.json`; `parity compare` | 3: `parity init --no-discover --baseline … --candidate …`; `parity import calls.sh`; `parity compare` |
| Hand-written lines | 5: an `auth` line and a `headers` line per environment, `methods: [GET]` | 4: an `auth` line per environment, `- openapi: ./openapi.json`, `methods: [GET]` | 13: 11 curl commands in `calls.sh`, an `auth` line per environment |
| Seconds, first command to first report, run 1 | 3.44 (init 0.10, compare 3.34) | 6.42 (init 0.52, compare 5.86; the description was fetched by the script in between) | 0.58 (init 0.06, import 0.03, compare 0.49) |
| The same, run 2 | 13.04 (init 0.37, compare 12.67) | 9.27 (init 0.60, compare 8.63) | 0.80 (init 0.01, import 0.01, compare 0.78) |
| One-minute load average before and after, run 1; run 2 | 24.6, 23.3; 26.6, 23.6 | 27.5, 25.9; 33.5, 27.5 | 23.3, 20.8; 23.6, 21.8 |
| First report: unchanged / changed / inconclusive, of scenarios, run 1 | 409 / 5 / 32 of 446 | 236 / 1 / 45 of 282 | 2 / 3 / 6 of 11 |
| The same, run 2 | 409 / 5 / 32 of 446 | 236 / **2** / **44** of 282 | 2 / 3 / 6 of 11 |
| Exit status of the first `parity compare`, both runs | 1 | 1 | 1 |
| Rules proposed, both runs | 6 (clock 6) | 20 (clock 20) | 9 (clock 7, natural key 2) |
| Lines printed by the first `parity compare`, run 1; run 2 | 89; 89 | 75; 82 | 78; 78 |

**The two runs disagree on Grocy.** In run 2 one more scenario was reported as changed between
identical copies: `GET /stock/barcodes/external-lookup/{barcode}` with the barcode sent as a
number. The baseline answered `null` and the candidate a product ("The candidate gave different
answers to the same request sent twice at $; the baseline did not. That is a change in itself",
5.3 s). In run 1, and in the first run of the rig's block, the same scenario was inconclusive
for varying. The operation is Grocy's external barcode lookup; by its name and its answer (a
product for the barcode 12345) it asks a service outside the machine, so the two copies can
differ for reasons neither holds. That it does so was not checked by watching the network. The rig's 20 identical runs never reported it as
changed (Grocy: 1 of 282 changed in any run); one separately started pair did. The figure for
identical copies reported as changed on Grocy is therefore 1 of 282 in the rig's block and 2 of
282 in one of two first runs measured here.

**The seconds are dominated by the load**, not by anything measured about the engine: the same
binary on the same application took 3.34 s and 12.67 s for the first `parity compare` on CTFd,
six minutes apart.

What the terminal says to do next, in each case (last lines of the first `parity compare`;
verbatim in `usability/*-compare-last-40-lines.txt`): the summary names the count of proposed
rules and the command `parity rules` ("6 rules proposed, none applied. Review: parity rules",
repeated as a warning), lists five of them and the count of the rest, and ends with
`report .parity/report.json` and `view parity report --open`. For identifiers that could not be
paired it says "declare what identifies the resource under `identity.resources`, or state the
pair under `identity.map`". The word "accept" does not occur in any of the three transcripts:
the command that accepts a rule (`parity rules accept <id>`) is not printed, and no next step is
given for the scenarios reported as changed. After `parity init`, the terminal's "Next" is
"1. Start both versions of your API … 2. parity compare"; it does not say that credentials have
to be written into `parity.yaml` first (on CTFd it says the description was read without
credentials and names `--bearer-env` and `--header-env`; on Grocy it says the address asked for
credentials at `/api/openapi.json` and 13 other addresses, names the same two options, and then
says "No API description").

A third measurement with this binary, `usability-run-3/`, was made at 08:15 UTC, a minute after
the onboarding measurement of `36d52d6` and under the same load (8 to 10), so that the two
engines can be compared on seconds: CTFd 3.51 s (compare 3.38), Grocy 2.68 s (compare 2.38),
Planka 0.31 s (compare 0.29); first reports 409 / 5 / 32 of 446, 236 / 1 / 45 of 282 and
2 / 3 / 6 of 11; 89, 75 and 78 lines. The table for both engines is in `../36d52d6/README.md`.

## Repeated later

Seven further runs of the rig on Planka with this binary, made between 08:16 and 08:25 UTC as
controls for the run on `36d52d6` (`../controls/`), gave the figures of this run again each
time: 3 of 11 changed, 6 inconclusive, 10 detected and 14 inconclusive of 24 faults, 14 and 10
after rules, 10 and 18 of 28 planted, 0 scenarios differing between identical runs.

