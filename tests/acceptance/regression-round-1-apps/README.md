These are regression checks on applications that have already met the engine: Mailpit, Grocy, CTFd, Traccar and Planka were exposed in acceptance round 1, so nothing here is independent validation.

# Round 1's measurement, repeated on later engines

Acceptance round 1 (`../round-1/`, engine `engine-freeze-1`) was run once, on 28 November 2026, and
failed. Each directory here holds the same measurement made again on the same five applications
with the same rig, the same number of identical runs and fault draws and the same seed, against a
later engine. The purpose is a before-and-after comparison: what a set of changes to the engine
did to the figures of round 1. Unleash, which round 1 lost to its own rate limit, is not run.

| Directory | Engine | What it shows |
|---|---|---|
| `../round-1/` | `engine-freeze-1` (`95de69f`), rig checkout `303d750` | The reference: round 1 as it was run |
| `781b38c/` | `781b38c`: round 1's engine plus the six round 2 items | What those six items changed |
| `d6f55f4/` | `integration/wave-1` at `d6f55f4`: `781b38c` plus four of the six fix packages of 29 November (`fix/suite`, `fix/cli`, `fix/preflight`, `fix/created`) | An intermediate point, measured while the branch was being assembled |
| `36d52d6/` | `integration/wave-1` at `36d52d6`: all six packages (`fix/suite`, `fix/cli`, `fix/preflight`, `fix/created`, `fix/success`, `fix/secrets`) | What the six packages changed, as far as this run can say: read its README first, the run was disturbed on Planka and Grocy |
| `controls/` | `781b38c` and `36d52d6`, on Planka and Grocy alone | The same entry point repeated on single applications, to separate the engine from what disturbed the run on `36d52d6` |

`COMPARISON.md` puts the runs side by side, every figure as a count over its denominator, per
application and in total, and then fault by fault. It is written by `compare.mjs`, which reads
the results and the kept reports and runs nothing:

```
bash tests/acceptance/regression-round-1-apps/compare.sh
```

`repeat-runs.mjs` is a diagnostic: many consecutive comparisons of one application with several
binaries on the same two copies, recording errors (`controls/planka-150-runs-each.json`).

`usability.mjs` measures onboarding on applications of this set (commands, hand-written lines,
seconds to the first report, what the first report says); what it wrote is under `usability/` in
each directory.

## How the faults are compared one by one

The rig draws its faults from the seed, the application's name and the sorted list of routes on
which the candidate answered JSON holding at least one scalar. With the same seed and the same
routes, two engines are given the same 30 draws, so the outcome of each can be compared. The rig
stores only the faults it did not detect, so `compare.mjs` rebuilds the draws and checks the
rebuilding against the rig's own figures: the number of routes must equal the rig's, every fault
the rig lists as not detected must be among the draws in the order drawn, and the remaining
draws must number exactly the detected faults plus the draws that found nothing to act on.
Where that holds the 30 draws of an application are known. A draw the results do not list as
missed was detected or found nothing to act on; which of the two is settled for draws of a kind
that always acts (a dropped member, a changed type, a changed value, a changed status), for
draws another run of the same application lists as missed (they were applied there, so the
answer gives them something to act on), and otherwise left open, the same in every column.

Two facts about the applications' answers are used in rebuilding the list of routes and were
established by asking the applications themselves (`781b38c/usability/usability.json`): Grocy's
four-byte answers are `null`, which the rig does not count as a route, and Planka's
`GET /api/notifications` answers an object holding only empty lists, in which the rig finds no
scalar.

The reason given for an outcome is read from the first report of the block concerned, which is
the report the rig keeps: what the scenarios that make the faulted request were reported as
between identical copies, and which accepted rules cover their operation. The reports of the
fault runs themselves are not kept by the rig.

## The three headline figures, per engine

All on applications the engine was developed against. Each is a count over its denominator; the
table with every other measure is `COMPARISON.md`.

| | Round 1 (`95de69f`) | `781b38c` | `d6f55f4` (four packages) | `36d52d6` (six packages), as the rig counted | `36d52d6`, with the control runs for Grocy and Planka in place of the disturbed blocks |
|---|---|---|---|---|---|
| Injected regressions caught: faults detected of faults injected, default configuration | 77 of 116 | 89 of 116 | 92 of 116 | 80 of 98 | 89 of 116 (Mailpit 12 of 23, Grocy 22 of 24, CTFd 22 of 22, Traccar 23 of 23, Planka 10 of 24: fault for fault the outcomes of `781b38c`) |
| Identical copies reported as changed: scenarios changed in any of 20 runs, of scenarios, no rule accepted | 66 of 819 | 10 of 819 | 11 of 819 | 11 of 819 | 11 of 819 (Planka 3 of 11 as on `781b38c`; Grocy 2 of 282, the second being its external lookup, which varied in that control run) |
| Onboarding effort: commands and hand-written lines, five applications | 14 and 40 | 14 and 40 | 14 and 40 | 14 and 40 | the same |

The last column is not a run of the rig over the five applications: it puts the control runs
(`controls/`: Grocy once, Planka four times, every Planka run alike) where the full run on
`36d52d6` was disturbed by things outside the engine (`36d52d6/README.md`). The fourth column is
what that full run printed. On `d6f55f4` and in the full run on `36d52d6`, Planka's two copies
shared an identifier, which no run with `781b38c` or round 1's engine met; the 92 and the two 11s
that include Planka's fourth changed scenario come from that state.

## Every measure, compact

Written by `summary-table.mjs` from the kept results. In each cell the total is in bold and the applications follow in the order Mailpit, Grocy, CTFd, Traccar, Planka. The last column is the full run on `36d52d6` as the rig counted it; its Planka and Grocy figures are those of a disturbed run (`36d52d6/README.md`), and the control runs give Planka 3/11 changed, 10/14/0/0 of 24 faults, 14/10/0/0 after rules, 10/18/0/0 of 28 planted, 20/20 runs after rules and 0 differing scenarios, and Grocy 22/0/2/0 of 24 faults before and after rules. Run times were measured under different loads (each directory's README) and are not comparable between columns.

| Measure | Round 1 (95de69f) | Phase A (781b38c) | Intermediate (d6f55f4, 4 packages) | Phase B (36d52d6, 6 packages), as the rig counted |
|---|---|---|---|---|
| Scenarios generated | **819** (68, 282, 446, 12, 11) | **819** (68, 282, 446, 12, 11) | **819** (68, 282, 446, 12, 11) | **819** (68, 282, 446, 12, 11) |
| S1 changed between identical copies, no rule (any of 20 runs), of scenarios | **66 of 819** (11/68, 44/282, 5/446, 0/12, 6/11) | **10 of 819** (1/68, 1/282, 5/446, 0/12, 3/11) | **11 of 819** (1/68, 1/282, 5/446, 0/12, 4/11) | **11 of 819** (1/68, 1/282, 5/446, 0/12, 4/11) |
| … of those, carrying a proposal | **12 of 66** (10/11, 0/44, 2/5, 0/0, 0/6) | **2 of 10** (0/1, 0/1, 2/5, 0/0, 0/3) | **3 of 11** (0/1, 0/1, 2/5, 0/0, 1/4) | **3 of 11** (0/1, 0/1, 2/5, 0/0, 1/4) |
| Inconclusive in the first run, of scenarios | **25 of 819** (0/68, 2/282, 20/446, 0/12, 3/11) | **93 of 819** (10/68, 45/282, 32/446, 0/12, 6/11) | **92 of 819** (10/68, 45/282, 32/446, 0/12, 5/11) | **110 of 819** (10/68, 63/282, 32/446, 1/12, 4/11) |
| Rules proposed in the first run | **20** (1, 1, 9, 0, 9) | **36** (1, 20, 6, 0, 9) | **36** (1, 20, 6, 0, 9) | **34** (1, 20, 6, 0, 7) |
| S2 identical runs still reporting a change after accepting the proposed rules, of runs | **80 of 100** (20/20, 20/20, 20/20, 0/20, 20/20) | **80 of 100** (20/20, 20/20, 20/20, 0/20, 20/20) | **80 of 100** (20/20, 20/20, 20/20, 0/20, 20/20) | **74 of 100** (20/20, 20/20, 20/20, 0/20, 14/20) |
| S3/H1 faults, default: detected / inconclusive / masked / concealed of injected | **77 / 14 / 25 / 0 of 116** (12/0/11/0 of 23; 10/0/14/0 of 24; 22/0/0/0 of 22; 23/0/0/0 of 23; 10/14/0/0 of 24) | **89 / 18 / 9 / 0 of 116** (12/4/7/0 of 23; 22/0/2/0 of 24; 22/0/0/0 of 22; 23/0/0/0 of 23; 10/14/0/0 of 24) | **92 / 10 / 14 / 0 of 116** (12/4/7/0 of 23; 22/0/2/0 of 24; 22/0/0/0 of 22; 23/0/0/0 of 23; 13/6/5/0 of 24) | **80 / 7 / 11 / 0 of 98** (12/4/7/0 of 23; 20/1/2/0 of 23; 22/0/0/0 of 22; 23/0/0/0 of 23; 3/2/2/0 of 7) |
| H1 same faults after accepting rules | **77 / 10 / 25 / 4 of 116** (12/0/11/0 of 23; 10/0/14/0 of 24; 18/0/0/4 of 22; 23/0/0/0 of 23; 14/10/0/0 of 24) | **93 / 14 / 9 / 0 of 116** (12/4/7/0 of 23; 22/0/2/0 of 24; 22/0/0/0 of 22; 23/0/0/0 of 23; 14/10/0/0 of 24) | **96 / 10 / 9 / 1 of 116** (12/4/7/0 of 23; 22/0/2/0 of 24; 22/0/0/0 of 22; 23/0/0/0 of 23; 17/6/0/1 of 24) | **90 / 9 / 9 / 2 of 110** (12/4/7/0 of 23; 19/1/2/0 of 22; 22/0/0/0 of 22; 23/0/0/0 of 23; 14/4/0/2 of 20) |
| H1 planted at and beside rules | **25 / 18 / 8 / 17 of 68** (0/0/4/0 of 4; 0/0/0/0 of 0; 15/0/4/17 of 36; 0/0/0/0 of 0; 10/18/0/0 of 28) | **54 / 22 / 4 / 0 of 80** (0/4/0/0 of 4; 28/0/0/0 of 28; 16/0/4/0 of 20; 0/0/0/0 of 0; 10/18/0/0 of 28) | **57 / 19 / 4 / 0 of 80** (0/4/0/0 of 4; 28/0/0/0 of 28; 16/0/4/0 of 20; 0/0/0/0 of 0; 13/15/0/0 of 28) | **50 / 18 / 4 / 0 of 72** (0/4/0/0 of 4; 28/0/0/0 of 28; 16/0/4/0 of 20; 0/0/0/0 of 0; 6/14/0/0 of 20) |
| H2 unchanged on success against the stand-in candidate, of scenarios run | **0 of 1638** (0/136, 0/564, 0/892, 0/24, 0/22) | **0 of 1638** (0/136, 0/564, 0/892, 0/24, 0/22) | **0 of 1638** (0/136, 0/564, 0/892, 0/24, 0/22) | **0 of 1638** (0/136, 0/564, 0/892, 0/24, 0/22) |
| H3 wrong pairs; pairs judged of pairs the rig knows (Mailpit, Grocy, Planka) | **0 wrong; 3 of 51 judged** (0/12, 0/12, 3/27) | **0 wrong; 4 of 51 judged** (0/12, 1/12, 3/27) | **0 wrong; 3 of 50 judged** (0/12, 1/12, 2/26) | **0 wrong; 3 of 50 judged** (0/12, 1/12, 2/26) |
| H4 scenarios whose outcome differed between the 20 identical runs, both blocks, of scenarios in both | **0 of 1638** (0/136, 0/564, 0/892, 0/24, 0/22); alternating only with "inconclusive: varies": **1** (0, 1, 0, 0, 0) | **0 of 1638** (0/136, 0/564, 0/892, 0/24, 0/22); alternating only with "inconclusive: varies": **6** (0, 5, 0, 1, 0) | **2 of 1638** (0/136, 0/564, 2/892, 0/24, 0/22); alternating only with "inconclusive: varies": **13** (0, 12, 0, 1, 0) | **11 of 1638** (0/136, 0/564, 0/892, 0/24, 11/22); alternating only with "inconclusive: varies": **8** (0, 7, 0, 1, 0) |
| H6 runs with rejected credentials stopped within 6 requests, of such runs | **5 of 9** (1/1, 2/2, 2/2, 0/2, 0/2) | **9 of 9** (1/1, 2/2, 2/2, 2/2, 2/2) | **9 of 9** (1/1, 2/2, 2/2, 2/2, 2/2) | **9 of 9** (1/1, 2/2, 2/2, 2/2, 2/2) |
| H6 runs with working credentials wrongly stopped, of such runs | **0 of 200** (0/40, 0/40, 0/40, 0/40, 0/40) | **0 of 200** (0/40, 0/40, 0/40, 0/40, 0/40) | **0 of 200** (0/40, 0/40, 0/40, 0/40, 0/40) | **0 of 200** (0/40, 0/40, 0/40, 0/40, 0/40) |
| S4 read operations answered successfully, of reads in the served description (Mailpit, Grocy, CTFd) | **73 of 132** (4/17, 21/41, 48/74) | **73 of 132** (4/17, 21/41, 48/74) | **73 of 132** (4/17, 21/41, 48/74) | **71 of 132** (4/17, 19/41, 48/74) |
| S5 commands; hand-written lines | **14** (3, 3, 2, 3, 3); **40** (4, 4, 5, 14, 13) | **14** (3, 3, 2, 3, 3); **40** (4, 4, 5, 14, 13) | **14** (3, 3, 2, 3, 3); **40** (4, 4, 5, 14, 13) | **14** (3, 3, 2, 3, 3); **40** (4, 4, 5, 14, 13) |
| S6 median run time, default block, s | (0.05, 3.26, 2.62, 0.1, 0.17) | (0.1, 3.9, 5.33, 0.24, 1.37) | (0.17, 9.08, 11.86, 0.32, 0.4) | (0.12, 3.61, 5.41, 0.19, 0.23) |
| S6 peak memory, default block, MB | (17.2, 23.4, 27.8, 13, 13.8) | (17.8, 23.7, 27.7, 13.1, 13.1) | (18.4, 24.3, 27.9, 13.9, 13.9) | (19.4, 25.5, 29.6, 14.3, 14.3) |
