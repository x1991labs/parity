# The adversarial record

This directory holds the defects found in the engine by the adversarial review of 29 November
2026 (`RESEARCH_LEDGER.md`, E-029), each with the scripts that reproduce it against the real
binary. It exists so that a defect, once found, stays found: while it is open its reproduction
keeps reproducing, and once it is fixed its reproduction coming back fails the build.

It is a fourth class of evidence beside the unit tests, the engine's integration tests
(`crates/*/tests`) and the end-to-end tests (`tests/e2e`). Those assert correct behaviour and
pass. A reproduction asserts a defect: it "succeeds" while the defect is there. It is a record,
not a test of correctness, and it does not replace the regression test a fix must bring.

The record is proprietary. It is never published: not in a release archive, not in the public
Action repository, not in the documentation. It describes exactly how the engine can be made to
conceal a regression, fabricate a success or disclose a secret.

Everything here runs on the loopback address against servers the scripts start themselves. Never
point a reproduction, or `parity`, at a real application from here.

## Run it

```bash
cargo build                                        # target/debug/parity
node tests/adversarial/run.mjs --expect            # the whole record against expected.json
node tests/adversarial/run.mjs                     # the same, only printing what reproduces
node tests/adversarial/run.mjs --only F05,F10      # some findings
node tests/adversarial/run.mjs --area identity     # one area
node tests/adversarial/run.mjs --list              # what would run
```

The binary is `PARITY_BIN`, or `target/debug/parity` of this checkout. The whole record takes
two to two and a half minutes with four scripts at a time (`--jobs`), measured on a machine busy
with other builds; two scripts take a minute and a half each by design (one waits for the wall
clock, one repeats a comparison 330 times) and set the floor. Each script has `--timeout` seconds
(300 by default). `--verbose` prints each script's own verdict lines, `--logs DIR` keeps every
script's whole output, `--json FILE` writes the results for a program to read.

The runner makes each script's environment instead of passing its own on: `PATH`, the locale
and the time zone are inherited; the binary, an empty home and an empty temporary directory are
the script's own; nothing else gets through (not `CI`, not a token or a key, not a proxy
setting). It kills whatever a script leaves running, and prints findings in the order of their
numbers whatever order the scripts finished in.

Exit code of `run.mjs`: without `--expect`, 0 when every script gave a verdict and 2 when one
ended in error; with `--expect`, 0 when nothing differs from `expected.json` and 1 when anything
does; 2 for a wrong argument or a missing binary.

The runner has tests of its own, on made-up findings with a stand-in for the binary:
`node --test tests/adversarial/run.test.mjs`.

## What is here

| Path | What it is |
|---|---|
| `findings/F<nn>-<slug>/finding.json` | One finding: what is wrong, where, how serious, whether it was verified, the direction of the fix, its status, and its scripts |
| `findings/F<nn>-<slug>/*.mjs` | The scripts of that finding |
| `lib/local.mjs` | Where a script finds the binary, the repository and a scratch directory of its own |
| `lib/*.mjs` (the rest) | Helpers that several scripts of one review lens share |
| `expected.json` | What every finding and every script is expected to do today |
| `run.mjs`, `run.test.mjs` | The runner and its tests |

Of the 95 findings, 40 were examined by a second pass that tried to refute them: for those,
`statement` is the corrected statement of that pass and `verification` says `confirmed` or
`confirmed in part`. For the other 55, `statement` is the claim as made and `verification` says
`unverified`: reproduce and read before relying on one.

Comments inside a script keep the numbering of the review lens that wrote it ("Finding 3",
"E2"). The finding it belongs to is the directory it is in. `origin` in `finding.json` names
the lens and the file the script was carried from.

## What a script must do

A reproduction is a Node script that starts its own servers on `127.0.0.1` with ephemeral ports,
writes a scratch project, runs the binary and decides:

- **exit 0: the defect reproduces;**
- **exit 1: it does not;**
- anything else is an **error**: 2 when the machine got in the way (no report written, no
  connection could be opened), 70 when the script itself crashed. `lib/local.mjs` turns an
  uncaught error into 70, because Node's own exit code for a crash is 1 and a crashed script
  would otherwise read as "the defect is gone". A timeout or a signal is an error too.

It takes the binary, the repository and its scratch directory from `lib/local.mjs`
(`parityBinary`, `repositoryRoot`, `scratchRoot`), names no absolute path, depends on nothing
outside the repository and on nothing another script left behind, and does not pass `CI` on to
the binary. Inside the repository the scripts use two things besides the binary: the evaluation
rig's fault proxy (`scripts/eval/harness.mjs`: `proxy`, `leaves`, `rng`, `FAULT_KINDS`,
`IDENTITY_KINDS`), used by nine reproductions and two explorations, and the bundled example as shipped
(`examples/shop-api/`: `server.mjs`, `openapi.yaml`, `parity.yaml`, `tests/`), used by eight.
A change to either changes what those scripts do.

## How a finding gets its verdict

A script listed in `finding.json` either **decides** the finding or is **evidence** for it
(`"decides": false`): its exit code is about another finding, and only what it prints bears on
this one. A script may be listed by several findings; the file lives with one of them and the
others name it by a relative path. It is run once.

- A finding **reproduces** when at least one script that decides it exits 0.
- It **does not reproduce** when all of them exit 1.
- It is in **error** when none reproduces and one ended in error.
- **evidence only**: it has scripts, none of which decides it. **no script**: it has none.
- **quarantined**: every script that decides it is on the flaky list.

Two things follow from how the scripts were written, and both matter when a fix lands.

1. Most scripts assert several things at once and exit 0 only when all of them hold. Exit 0 is
   strong evidence. Exit 1 says only that at least one of those things changed.
2. A script that several findings share therefore stops reproducing as soon as any one of them
   is fixed. The runner says so when it reports a finding as fixed but not recorded. Read the
   script's own lines (`--verbose`) before believing that the others are gone.

So a reproduction that stops is a reason to look, never the proof of a fix. The proof is the
regression test.

## Closing a finding

1. The fix lands **with its own regression test**, which asserts the correct behaviour (a Rust
   integration test with synthetic servers in `crates/parity-engine/tests/`, or an end-to-end
   test in `tests/e2e/` when the defect is in the command line), fails before the fix and passes
   after. The finding's number goes in a comment above the test.
2. Every script that decides the finding exits 1 against the fixed binary. Where correct
   behaviour differs from what a script assumed, say so in the finding.
3. Close it, naming the regression test:

   ```bash
   node tests/adversarial/run.mjs --only F<nn> --close <name of the regression test> --commit <sha of the fix>
   ```

   This runs the finding's scripts and, only if none that decides it reproduces and none ends in
   error, writes `"status": "fixed"` and `"fixed_by": { "commit", "test" }` into its
   `finding.json` and rewrites its lines in `expected.json`: the finding becomes `fixed`, its
   scripts `does not reproduce`. (By hand it is the same two edits followed by
   `--only F<nn> --record`, which refuses to record a finding marked fixed that still reproduces
   and never records an error.)
4. `node tests/adversarial/run.mjs --expect` is clean again, unless the fix also silenced a script
   that another open finding shares: see the table below. From now on a script of the closed
   finding that reproduces is reported as a regression and fails the run.

Do not delete a script or a finding when it is fixed: the script is what notices the defect
coming back.

What `--expect` reports, and what to do:

| It says | It means | Do |
|---|---|---|
| `REGRESSION` | A finding recorded as fixed reproduces again | Fix it. Never record it away |
| `REPRODUCES AGAIN` | A script recorded as not reproducing exits 0 | The same, script by script |
| `FIXED BUT NOT RECORDED` | A finding recorded as open no longer reproduces | Check that it is really fixed and has its regression test, then close it as above. If it only lost its reproduction to another finding's fix, give it a script that isolates it, or record that with `--record`: it stays open and is listed as having no reproduction left |
| `NO LONGER REPRODUCES` | A script recorded as reproducing exits 1 | Usually part of the line above. Alone, it is a partial fix: record it with `--record` once understood |
| `ERROR` | A script crashed, timed out or could not use the machine | Run it alone and read it. An error is never recorded |
| `NOT RECORDED`, `MISSING`, `BOOKKEEPING` | `expected.json`, the scripts on disk and `finding.json` disagree | Bring them back in line |

## Flaky scripts

Several findings are about outcomes that differ between identical runs, and their scripts are
statistical by nature: they repeat a comparison and exit 0 when the outcomes differed at least
once. `finding.json` records for each such script how many trials it makes and what chance
decides (`statistical`). A script whose verdict differs between runs of the whole record is not
deleted and not weakened. It is put on the `flaky` list of `expected.json` with the reason and
what was seen:

```json
"flaky": [{ "script": "F02-.../03-clock-boundary.mjs", "reason": "...", "trials": 30, "seen": ["reproduces", "does not reproduce", "reproduces"] }]
```

A quarantined script is still run and printed, but decides nothing and is never a difference.
`--record` keeps the list as it is. The list is empty today: the record was run three times
against the binary of `71fb304` and every script gave the same verdict each time.

Do not make a script stable by lowering what it asserts, and do not change what a script tests.
If a script is wrong, say so in the finding and write a second one beside it.

## Explorations

Seven scripts of the review print evidence and decide nothing: two sweeps of the rig's faults
over a synthetic application, two small probes, and the decision table of the credential check
with the program that prints it and a simulation of the check. They are kept with their
findings under `explorations` in `finding.json`, made runnable from here like the others, and
`run.mjs` does not run them. Run one by hand:

```bash
SEEDS=12 node tests/adversarial/findings/F01-created-identifier-pairs-by-value/sweep-writes-draws.mjs
MATRIX_JSON=/tmp/matrix.json node tests/adversarial/findings/F07-credential-check-accepts-under-400/matrix.mjs   # long
MATRIX_JSON=/tmp/matrix.json node tests/adversarial/findings/F07-credential-check-accepts-under-400/table.mjs
```

## Adding a finding, or a script

1. Take the next number. Make `findings/F<nn>-<short-slug>/`.
2. Write the reproduction as described under "What a script must do". Start from a script of the
   same area. Print the decisive facts, one line per thing asserted, each saying whether it
   reproduced; a reader of `--verbose` should see which part holds. Prefer a script that asserts
   one finding. State in its first lines what exits 0 and what exits 1.
3. Write `finding.json`: `id`, `title`, `severity` (`blocker`, `high`, `medium`, `low`),
   `criterion`, `area`, `status: "open"`, `verification` (`unverified` until someone other than
   the finder has tried to refute it), `statement`, `mechanism` with file and line,
   `fix_direction`, and `scripts`: for each, `path`, and where they apply `"decides": false`,
   `statistical: { trials, of, chance }` and a `note`.
4. Run it three times: `node tests/adversarial/run.mjs --only F<nn>`. It must give the same
   verdict each time, or go on the flaky list with the reason.
5. Record it: `node tests/adversarial/run.mjs --only F<nn> --record`, and commit the finding,
   its scripts and `expected.json` together.

A new script for an existing finding is steps 2, 4 and 5, and one more entry in its `scripts`.
