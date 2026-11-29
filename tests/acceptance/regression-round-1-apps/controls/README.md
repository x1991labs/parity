These are control runs on applications that have already met the engine (Planka, Traccar and Grocy were exposed in acceptance round 1): they explain a regression check and are never independent validation.

# Control runs for the measurement on `36d52d6`

The run of the whole set on `36d52d6` (`../36d52d6/`) was disturbed on two applications by things
outside the engine: Planka's two copies shared an identifier and whole runs on it failed, and
Grocy answered one request differently, which changed the faults drawn. These runs were made
afterwards, between 08:16 and 08:30 UTC on 29 November 2026, to see what the figures are without
those disturbances. Each is the unchanged round-1 entry point (`scripts/eval-acceptance.mjs
--repeats 20 --faults 30 --seed 7`) on one or two applications, with one of the two binaries;
the faults drawn for an application depend on the seed, its name and its routes, not on which
other applications run, so they are the faults of the full runs. Load average 7 to 14.

| Directory | Binary | `--only` | What it shows |
|---|---|---|---|
| `781b38c-planka-1` … `-4` | `781b38c` (sha256 `890f4f80…`) | `planka` | Four runs, the same figures each time, equal to the full run on `781b38c` |
| `781b38c-traccar-planka-1` … `-3` | `781b38c` | `traccar,planka` | Planka started after another application, as in a full run: the same figures again |
| `36d52d6-planka-1` … `-4` | `36d52d6` (sha256 `dcfd644e…`) | `planka` | Four runs, the same figures each time, **equal to those of `781b38c`** |
| `36d52d6-grocy-1` | `36d52d6` | `grocy` | The external lookup answered, so the draws are those of `781b38c`: every fault has the same outcome |
| `planka-150-runs-each.json` | both | | `repeat-runs.mjs`: 150 consecutive `parity compare --quiet` with each binary on one pair of Planka copies |

Each directory holds the rig's `results.json`, its full `output.txt`, the first report of each
block under `reports/`, and `conditions.txt` (start, end, load average, the binary's sha256).

## Planka, all eleven runs of the rig, both binaries

In every one the two copies had different identifiers for every resource (27 pairs known to the
rig), which is the state of round 1 and of the full run on `781b38c`.

| Figure | Every run with `781b38c` (7) | Every run with `36d52d6` (4) |
|---|---|---|
| Scenarios changed between identical copies / inconclusive / unchanged, of 11 | 3 / 6 / 2 | 3 / 6 / 2 |
| Faults, default: detected / inconclusive / masked / concealed of injected | 10 / 14 / 0 / 0 of 24 | 10 / 14 / 0 / 0 of 24 |
| Faults after accepting rules | 14 / 10 / 0 / 0 of 24 | 14 / 10 / 0 / 0 of 24 |
| Planted at and beside rules | 10 / 18 / 0 / 0 of 28 | 10 / 18 / 0 / 0 of 28 |
| Rules accepted (accept commands) | 12 (2) | 12 (2) |
| Identical runs still reporting a change after rules | 20 of 20 | 20 of 20 |
| Scenarios whose outcome differed between identical runs, default + after rules | 0 + 0 | 0 + 0 |
| Median run time, default block | 0.12 to 0.17 s | 0.14 to 0.18 s |

What these runs do not show is either engine on a pair of copies that share an identifier: that
state did not occur in any of them.

## 150 consecutive runs with each binary

`planka-150-runs-each.json`: on one freshly started pair of Planka copies, onboarded as the rig
does, `36d52d6` first and then `781b38c`. Runs with an error in the report: 0 of 150 and 0 of
150. Median run 149 ms and 151 ms. Most sockets of the machine waiting to be released at the end
of a run: 3096 and 3763 (the second figure includes what the first binary left). The failures of
the full run were not reproduced.

## Grocy with `36d52d6`

27 routes answered JSON with a scalar, as in every run but the full run on `36d52d6`. Faults:
22 detected and 2 masked of 24, the same before and after rules, and 28 of 28 planted: the same
faults with the same outcomes as the full run on `781b38c`, one by one. In the first run: 217
unchanged (79 on a success), 63 inconclusive (19 `not_the_operation`, 42 waiting for a `clock`
rule, 1 unpaired identifier, 1 varying). In this run the external barcode lookup was reported as
changed in some of the 20 identical runs and as unchanged in others, so the rig counts 2 of 282
scenarios changed and 1 unstable scenario. Median run 1.86 s, peak memory 24.9 MB.
