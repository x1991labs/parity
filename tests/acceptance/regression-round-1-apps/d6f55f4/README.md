This is a regression check on applications that have already met the engine (Mailpit, Grocy, CTFd, Traccar and Planka were exposed in acceptance round 1): a before-and-after comparison, never independent validation.

# Round 1's measurement repeated on the integration branch with four of six packages merged (`d6f55f4`)

An intermediate point, measured while the integration branch was still being assembled. It is
not the engine with tonight's fixes: two of the six packages (`fix/success`, `fix/secrets`) were
not in it. The measurement of the branch with all six is `../36d52d6/`.

| | |
|---|---|
| Engine revision | `d6f55f4` on `integration/wave-1` (last engine commit `1433130`). Merged into it: `fix/suite` at `005e3e9`, `fix/cli` at `b319b02`, `fix/preflight` at `55fd24b`, `fix/created` at `5a92f02` and again at `b6ee491`. Not merged: `fix/success`, `fix/secrets`, `fix/identity`, `fix/time` |
| Binary | Built here from a clean checkout of that commit in a worktree of its own (`~/.t3/worktrees/x1991labs/measure-b`), `cargo build --release -p parity-cli` with `CARGO_TARGET_DIR=~/.cache/parity-measure-target` and `CARGO_BUILD_JOBS=4`, at 2026-11-29T06:52:53Z. `parity 0.1.0 (d6f55f467818)`, sha256 `b001bbb275315ed58f162c9f0a3c2e527e43f4224cf5a8eacdca859ca0779421`. The run used a copy made with `cp -p` at `~/.cache/parity-measure/bin/parity-d6f55f4` |
| Rig revision | The rig of that checkout, `d6f55f4`: `git diff main d6f55f4 -- scripts/eval scripts/eval-acceptance.mjs` is empty, so it is the rig round 1 ran. No line changed |
| Date | 29 November 2026, 06:53:05 to 07:38:42 UTC (45 min 37 s; round 1 took 14 min, the run on `781b38c` 24 min 37 s) |
| Settings | 20 identical runs, 30 fault draws, seed 7; `--only mailpit,grocy,ctfd,traccar,planka` |

The command is that of `../781b38c/README.md` with this binary and
`PARITY_BENCH_DIR=~/.cache/parity-measure/bench-d6f55f4`, run from the `measure-b` worktree. The
targets were not verified again before this run (they had been at 05:20 and were again at 07:48,
before the run on `36d52d6`, with the same images). No onboarding measurement was made on this
build.

## Conditions

- **Load.** Heavier than during any other run here. One-minute load average at the start and end of each application (10 cores): Mailpit 26.5 and 24.5; Grocy 25.5 and 26.2; CTFd 25.0 and 32.1; Traccar 31.7 and 35.4; Planka 34.4 and 32.7 (`load-2026-11-29.txt`).
- Images as pulled for the run on `781b38c`; `postgres:17-alpine` as found on disk. 7.1 GB free in the Docker VM before the run.
- `tests/acceptance/round-1/` of the rig's checkout was moved aside for the run and moved back, as before.

## Result, in the rig's words

```
| H1 | **no** | concealed: 0 of 116 (default), 1 of 116 (rules accepted), 0 of 80 (planted at rules). Required volume: 116 of 150 injected, 25 of 50 aimed at identifiers and times |
| H2 | yes | 0 scenarios unchanged on success against a stand-in candidate, of 1638 run |
| H3 | yes | 0 applied pairs contradict the rig's own pairing; 3 applied pairs could be judged, of 50 pairs the rig knows |
| H4 | **no** | 2 scenarios whose outcome differed between identical runs (13 more alternated only with "inconclusive: varies") |
| H5 | yes | 0 occurrences of 16 credentials in 64 outputs |
| H6 | yes | 9 of 9 runs with rejected credentials stopped within 6 requests; 0 of 200 runs with working credentials stopped |
| S1 | **no** | met on 1 of 5 applications. mailpit: 1 of 68 changed (1.5%), 0 with a proposal; grocy: 1 of 282 changed (0.4%), 0 with a proposal; ctfd: 5 of 446 changed (1.1%), 2 with a proposal; traccar: 0 of 12 changed (0.0%), 0 with a proposal; planka: 4 of 11 changed (36.4%), 1 with a proposal |
| S2 | **no** | met on 1 of 5 applications. mailpit: 20 of 20 runs; grocy: 20 of 20 runs; ctfd: 20 of 20 runs; traccar: 0 of 20 runs; planka: 20 of 20 runs |
| S3 | **no** | met on 0 of 5 applications. mailpit: 12 of 23 detected (52.2%); grocy: 22 of 24 detected (91.7%); ctfd: 22 of 22 detected (100.0%); traccar: 23 of 23 detected (100.0%); planka: 13 of 24 detected (54.2%) |
| S4 | **no** | met on 4 of 5 applications. mailpit: 4 of 17 read operations; grocy: 21 of 41 read operations; ctfd: 48 of 74 read operations; traccar: no description served; planka: no description served |
| S5 | **no** | met on 4 of 5 applications. mailpit: 3 commands, 4 lines; grocy: 3 commands, 4 lines; ctfd: 2 commands, 5 lines; traccar: 3 commands, 14 lines; planka: 3 commands, 13 lines |
| S6 | yes | met on 5 of 5 applications. mailpit: 0.17 s, 18.4 MB; grocy: 9.08 s, 24.3 MB; ctfd: 11.86 s, 27.9 MB; traccar: 0.32 s, 13.9 MB; planka: 0.4 s, 13.9 MB |
```

## What differs from the run on `781b38c`

Scenario by scenario, Mailpit, Grocy, CTFd and Traccar are the same in the first report of each
block, and all 120 of their fault draws have the same outcome as on `781b38c`. Everything that
moved is on Planka (`../COMPARISON.md`):

- **`GET /api/users` is reported as changed between identical copies** (differences at `$.items[*].createdAt` and `$.items[*].id`), where `781b38c` reported it as inconclusive for unpaired identifiers. Changed scenarios on Planka: 3 → 4 of 11, one of them with a proposal. Five faults on that route are masked by it in the default configuration (draws 5, 13, 14, 26 and 30; three of them were detected on `781b38c` and two inconclusive).
- `GET /api/users/me` moved from inconclusive for an unpaired identifier to inconclusive for a time that needs a rule, and six faults on it moved from inconclusive to detected (draws 9, 10, 12, 17, 22 and 23). Detected on Planka in the default configuration: 10 → 13 of 24.
- **One fault is concealed after accepting the proposed rules**: draw 30, a fresh identifier at `$.items[1].id` of `GET /api/users`, with the natural key and the `clock` rule accepted on that operation. On `781b38c` the scenario was inconclusive for varying in that block ("the baseline answers this request differently from one moment to the next (at $.items)") and the fault was counted inconclusive; here the scenario is unchanged and so is the faulted run. After rules on Planka: 17 detected, 6 inconclusive, 1 concealed of 24 (`781b38c`: 14, 10, 0).

Two figures here are not the engine's:

- **H4, 2 scenarios.** Both are CTFd scenarios that were unchanged in some of the 20 runs after rules and `error: gateway_error` in others (`GET /api/v1/hints` with an invalid `field`, `GET /api/v1/topics` with `q` sent as a number). An error is the engine saying a request failed to be answered; the load average was 25 to 32 during that block. The rig counts any second outcome as instability.
- **H3, 50 pairs known instead of 51.** The rig's own pairing of Planka's two copies found 26 pairs where it found 27 in every other run and in both verifications; nothing the engine does enters that count.
