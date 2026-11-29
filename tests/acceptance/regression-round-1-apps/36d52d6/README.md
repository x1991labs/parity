This is a regression check on applications that have already met the engine (Mailpit, Grocy, CTFd, Traccar and Planka were exposed in acceptance round 1): a before-and-after comparison, never independent validation.

# Round 1's measurement repeated on the integration branch with the six packages merged (`36d52d6`)

| | |
|---|---|
| Engine revision | `36d52d6` on `integration/wave-1` (last engine commit `36d52d6`, the merge of `fix/secrets`). Merged into it: `fix/suite` at `005e3e9`, `fix/cli` at `b319b02`, `fix/preflight` at `55fd24b`, `fix/created` at `5a92f02` and again at `b6ee491`, `fix/success` at `3e6ad57`, `fix/secrets` at `8a6877b`. When it was measured the branches `fix/suite`, `fix/cli` and `fix/preflight` had moved on by 4, 1 and 1 commits that are not in it. Not merged: `fix/identity`, `fix/time` |
| Binary | Built here from a clean checkout of that commit in a worktree of its own (`~/.t3/worktrees/x1991labs/measure-b`): `cargo build --release -p parity-cli` with `CARGO_TARGET_DIR=~/.cache/parity-measure-target` and `CARGO_BUILD_JOBS=4`, finished 2026-11-29T07:48:18Z. `parity 0.1.0 (36d52d6c9c18)`, sha256 `dcfd644ebab8aad134babe5881bf8d35c7e6a351f2d0c21723d064678e43b34e`. The run used a copy made with `cp -p` at `~/.cache/parity-measure/bin/parity-36d52d6` (same sha256 before and after the run) |
| Rig revision | The rig of that checkout: `git diff main 36d52d6 -- scripts/eval scripts/eval-acceptance.mjs` is empty, so it is the rig round 1 ran. No line changed, and nothing in the rig was adapted to the new engine |
| Date | 29 November 2026, 07:49:29 to 08:11:41 UTC (22 min 12 s) |
| Settings | 20 identical runs, 30 fault draws, seed 7; `--only mailpit,grocy,ctfd,traccar,planka` |

The commands are those of `../781b38c/README.md` with this binary, `PARITY_BENCH_DIR=~/.cache/parity-measure/bench-36d52d6`
and the `measure-b` worktree as the rig's checkout. The targets were verified without the engine
at 07:48, immediately before (`verify-targets-2026-11-29.txt`: 5 targets, 90 checks, 0 failed).

## Conditions

- **Load.** Lower than during the run on `781b38c`, and falling. One-minute load average at the start and end of each application (10 cores): Mailpit 17.9 and 17.9; Grocy 18.9 and 27.2; CTFd 27.1 and 12.2; Traccar 11.5 and 10.9; Planka 11.8 and 10.7 (`load-2026-11-29.txt`).
- Images as pulled for the run on `781b38c`; `postgres:17-alpine` as found on disk. 7.1 GB free in the Docker VM before the run.
- `tests/acceptance/round-1/` of the rig's checkout was moved aside for the run and moved back, as before.

## Result, in the rig's words

```
| H1 | **no** | concealed: 0 of 98 (default), 2 of 110 (rules accepted), 0 of 72 (planted at rules). Required volume: 98 of 150 injected, 19 of 50 aimed at identifiers and times |
| H2 | yes | 0 scenarios unchanged on success against a stand-in candidate, of 1638 run |
| H3 | yes | 0 applied pairs contradict the rig's own pairing; 3 applied pairs could be judged, of 50 pairs the rig knows |
| H4 | **no** | 11 scenarios whose outcome differed between identical runs (8 more alternated only with "inconclusive: varies") |
| H5 | yes | 0 occurrences of 16 credentials in 64 outputs |
| H6 | yes | 9 of 9 runs with rejected credentials stopped within 6 requests; 0 of 200 runs with working credentials stopped |
| S1 | **no** | met on 1 of 5 applications. mailpit: 1 of 68 changed (1.5%), 0 with a proposal; grocy: 1 of 282 changed (0.4%), 0 with a proposal; ctfd: 5 of 446 changed (1.1%), 2 with a proposal; traccar: 0 of 12 changed (0.0%), 0 with a proposal; planka: 4 of 11 changed (36.4%), 1 with a proposal |
| S2 | **no** | met on 1 of 5 applications. mailpit: 20 of 20 runs; grocy: 20 of 20 runs; ctfd: 20 of 20 runs; traccar: 0 of 20 runs; planka: 14 of 20 runs |
| S3 | **no** | met on 0 of 5 applications. mailpit: 12 of 23 detected (52.2%); grocy: 20 of 23 detected (87.0%); ctfd: 22 of 22 detected (100.0%); traccar: 23 of 23 detected (100.0%); planka: 3 of 7 detected (42.9%) |
| S4 | **no** | met on 3 of 5 applications. mailpit: 4 of 17 read operations; grocy: 19 of 41 read operations; ctfd: 48 of 74 read operations; traccar: no description served; planka: no description served |
| S5 | **no** | met on 4 of 5 applications. mailpit: 3 commands, 4 lines; grocy: 3 commands, 4 lines; ctfd: 2 commands, 5 lines; traccar: 3 commands, 14 lines; planka: 3 commands, 13 lines |
| S6 | yes | met on 5 of 5 applications. mailpit: 0.12 s, 19.4 MB; grocy: 3.61 s, 25.5 MB; ctfd: 5.41 s, 29.6 MB; traccar: 0.19 s, 14.3 MB; planka: 0.23 s, 14.3 MB |
```

**These lines cannot be read as the engine's result without the three findings below.** Two of
the five applications were not the same test object as in the earlier runs, for reasons outside
the engine, and one block was hit by failures that did not recur. The control runs made
afterwards (`../controls/`) say what the figures are without those disturbances.

## Three things that happened in this run and are not the engine

1. **Planka's two copies shared an identifier.** The built-in administrator had the same
   identifier, created in the same millisecond, on both copies (in the kept report: `ada@example.com`
   with one `id` and one `createdAt` on both sides; the rig's own pairing found 26 pairs with
   different identifiers instead of 27). The same happened in the run on `d6f55f4` and in no other
   start of Planka tonight (round 1, `781b38c`, two verifications, the onboarding runs, eleven
   control runs). With one resource identical on both sides, the engine reports the other user's
   different identifier as a change: `GET /api/users` is "changed" (4 of 11 changed, where every
   other run has 3), faults on that route are masked, and after the natural key is accepted a
   fresh identifier there is not reported. Whether the engine of `781b38c` does the same with such
   a pair of copies is not known: it was never given one.
2. **Whole runs on Planka failed.** In 6 of the 20 identical runs after rules every one of the 11
   scenarios was `error: both_unreachable` (hence "11 scenarios whose outcome differed" under H4,
   and "14 of 20 runs" under S2), and 23 of the 30 fault draws of the default block found nothing
   to act on, where 6 do in every other run: the faulted request was not answered at all in 17
   runs. That is why only 7 faults count as injected on Planka (98 in all, not 116). The rig does
   not keep the reports of those runs, so the text of the error is not on record. It did not
   recur: 0 of 150 consecutive runs with this binary on a fresh pair of Planka copies had an error
   (`../controls/planka-150-runs-each.json`), and four further runs of the rig on Planka alone
   had 0 unstable scenarios and the usual 24 faults. The cause is not established. The block ran at
   the lowest load of the night, directly after Traccar's.
3. **Grocy's fault draws are a different sample.** `GET /api/stock/barcodes/external-lookup/12345`
   answered `null` throughout this run, where it answered a product in every earlier run; by its
   name it asks a service outside the machine. The rig draws its faults from the list of routes
   that answer JSON with a scalar, so one route fewer (26, not 27) gave Grocy different faults
   from the same seed: 23 with something to act on, of which 20 detected, 1 inconclusive, 2 masked.
   In the control run on Grocy alone the lookup answered again, the draws were those of `781b38c`,
   and the outcome of every one was the same: 22 detected and 2 masked of 24, before and after
   rules, and 28 of 28 planted.

The rig's "concealed: 2 of 110 (rules accepted)" are both on Planka's `GET /api/users` in this
run: a fresh identifier at `$.items[1].id` (finding 1; the same draw was concealed on `d6f55f4`)
and a changed status (in the block of finding 2; the rig calls a fault concealed whenever no
scenario that made the request is changed or inconclusive, which includes a scenario reported as
an error). In the four control runs on Planka: 0 concealed of 24, 0 of 24 after rules, 0 of 28
planted.

## What the six packages changed, where the comparison holds

Against `781b38c`, scenario by scenario in the first report of each block (`../COMPARISON.md`),
and fault by fault where the draws are the same (Mailpit, CTFd and Traccar in this run; Planka and
Grocy in the control runs):

- **Grocy: 19 of 282 scenarios moved from unchanged on a success to inconclusive (`not_the_operation`).** They are `GET /objects/{entity}`, `GET /objects/{entity}/{objectId}` and `GET /userfields/{entity}/{objectId}`, which both copies answer with status 200 and an empty body where the description promises JSON. This is the deliberate change of `fix/success` (an empty body is no longer a success), and it moves four figures: unchanged on a success 98 → 80 of 282 (79 where the external lookup also varies), inconclusive in the first run 45 → 63, read operations answered successfully 21 → 19 of 41 (S4; 73 → 71 of 132 over the three applications with a description), and, after accepting rules, inconclusive 2 → 21. The terminal says so in a warning of its own.
- **Mailpit, CTFd, Traccar: no fault changed its outcome** (90 draws, both blocks; the planted faults likewise), and no scenario moved on Mailpit or CTFd. On Traccar one did: `GET /api/server` was inconclusive for varying in the first run (`$.storageSpace[*]`, the free space of the machine). The run on `781b38c` had one Traccar scenario alternating with exactly that outcome across its 20 runs; the rig does not keep which.
- **Planka, in the four control runs: every figure equals `781b38c`'s** (3 of 11 changed, 6 inconclusive, 2 unchanged; 10 detected and 14 inconclusive of 24; 14 and 10 after rules; 10 and 18 of 28 planted; 12 rules in 2 accept commands; 20 of 20 runs still reporting a change after rules; 0 unstable).
- **Credentials.** 9 of 9 runs with rejected credentials stopped within six requests, as on `781b38c`, now after 4 to 6 requests (candidate-only cases stop after 4 or 5); 0 of 200 runs with working credentials stopped. A run now prints "credentials: accepted by both environments (4 requests before the run)".
- **`parity init` writes no active ignore.** The configuration has `ignore: []` where it had `$.requestId` and `$.timestamp`. No scenario's outcome moved for it on these five applications, and the rig's onboarding, which inserts its lines after fixed anchors, found every anchor: commands and hand-written lines are unchanged (14 and 40 over the five).
- **Peak memory is 1.2 to 1.9 MB higher** on every application (19.4, 25.5, 29.6, 14.3 and 14.3 MB against 17.8, 23.7, 27.7, 13.1 and 13.1), which does not depend on the load. Run times were measured under a lower load than on `781b38c` and are not comparable; side by side in the same minutes (below) the first comparison of CTFd took 6.17 s with this binary and 3.38 s with `781b38c`'s, of Grocy 2.59 s and 2.38 s, of Planka 0.31 s and 0.29 s. One pair of runs each: an indication, not a measurement.
- **Not improved by these packages on these applications:** identical copies reported as changed (10 of 819 on `781b38c`; 11 here with Planka's shared identifier, 10 with Planka as in the controls), faults detected (the same faults wherever the draws are the same), and identical runs still reporting a change after accepting rules (20 of 20 on the same four applications in the controls and wherever no run failed).
- **Varies between runs with either engine:** Grocy's external barcode lookup. In the control run on Grocy with this binary it was "changed" in some of the 20 identical runs and "unchanged" in others, which the rig counts as 1 unstable scenario (H4) and as a second changed scenario (S1: 2 of 282). With `781b38c` it was inconclusive for varying in the rig's run and "changed" in one of three onboarding runs.

## Onboarding, measured

`usability/`, measured at 08:14 UTC with this binary, and `../781b38c/usability-run-3/`, measured
in the next minute with the binary of `781b38c`, each on freshly started copies; method as in
`../781b38c/README.md`. Load average 8 to 10.

| | CTFd | Grocy | Planka |
|---|---|---|---|
| Commands; hand-written lines (as the target's `onboard()` counts them) | 2; 5 | 3; 4 | 3; 13 |
| The same on `781b38c` | 2; 5 | 3; 4 | 3; 13 |
| Seconds, first command to first report | 6.42 (init 0.25, compare 6.17) | 2.96 (init 0.34, compare 2.59) | 0.33 (init 0.01, import 0.01, compare 0.31) |
| The same with `781b38c`, a minute later | 3.51 (init 0.13, compare 3.38) | 2.68 (init 0.28, compare 2.38) | 0.31 (init 0.01, import 0.01, compare 0.29) |
| First report: unchanged / changed / inconclusive, of scenarios | 409 / 5 / 32 of 446 | 217 / 1 / 64 of 282 | 2 / 3 / 6 of 11 |
| The same with `781b38c`, a minute later | 409 / 5 / 32 of 446 | 236 / 1 / 45 of 282 | 2 / 3 / 6 of 11 |
| Exit status of the first `parity compare` | 1 | 1 | 1 |
| Rules proposed | 6 (clock 6) | 20 (clock 20) | 9 (clock 7, natural key 2) |
| Lines printed by the first `parity compare`; with `781b38c` | 90; 89 | 89; 75 | 79; 78 |

What differs in what a person sees (`diff` of the transcripts, addresses and times aside):

- The configuration `init` writes: `ignore: []` with the two example paths as comments and a line saying what an ignored path hides, and the commented example of a requests file names `./tests/requests.yaml`.
- After `init --no-discover`, "Next" has three steps, the first new: "1. Import requests with one of the commands above."
- On CTFd the hint for a description read without credentials no longer says `--force`.
- Every comparison prints the line "credentials: accepted by both environments (4 requests before the run)".
- On Grocy the first screen is different: the 19 scenarios answered with an empty body come first, seven lines each, the scenarios waiting for a `clock` rule are behind "… 58 more inconclusive", and a warning says "19 of 282 scenarios were answered by both environments with a success status and an empty body where JSON is promised: those operations were not reached, and are not counted as successful".
- On Planka the first 40 lines are the same as with `781b38c`.

What the terminal tells a person to do next is what it told them on `781b38c`: the count of
proposed rules and `parity rules`, `identity.resources` or `identity.map` for unpaired
identifiers, the report's path and `parity report --open`. The command that accepts a rule is
still not printed (the word "accept" occurs in no transcript other than in "accepted by both
environments"), and the scenarios reported as changed still come with no next step.
