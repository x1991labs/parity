# The adversarial record

This directory holds the defects found in the engine by the adversarial review of 29 November
2026 (`RESEARCH_LEDGER.md`, E-029), each with the scripts that reproduce it against the real
binary. It exists so that a defect, once found, stays found: while it is open its reproduction
keeps reproducing, and once it is fixed its reproduction coming back fails
`run.mjs --expect`. Nothing runs that command automatically yet: until the continuous
integration does, the record guards only when someone runs it.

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
about two minutes with four scripts at a time (`--jobs`): 1 min 43 s to 2 min 32 s in the runs
made so far, on a machine shared with other builds, and 3 min 12 s once.
Two scripts take a minute and a half each by design (one waits for the wall clock, one repeats
a comparison 330 times) and set the floor. Each script has `--timeout` seconds (300 by
default). `--verbose` prints each script's own verdict lines, `--logs DIR` keeps every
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
| `lib/guard.mjs` | What turns a crash into exit code 70, loaded by the runner before each script |
| `lib/isolated.mjs` | Servers, a scratch project and one way of ending, for the scripts written for this record |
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
  connection could be opened), 3 when the script's own control does not hold (see below), 70
  when the script itself crashed. A timeout or a signal is an error too.

"Does not reproduce" is a verdict: the defect was looked for where it would be, and was not
there. A script that could not have shown the defect has no ground for it. That is what exit
code 3 is for: the scenario no longer reaches the place (no rule is proposed any more, the
request is no longer rewritten, the conflict no longer arises), so the script says nothing, and
says so. The runner reports it as an error with that reason; like every error it is never
recorded and closes nothing. Repair the scenario so that its control holds again and it
asserts what it asserted. If the design changed so that no scenario can reach the place any
more, say so in the finding, move the script from `scripts` to `explorations` (kept, not run),
and list any script the finding shares with another as evidence: the finding is then one that
no script decides, and is closed on its regression test alone (see "Closing a finding").

The scripts written for this record end this way; of the review's scripts one does (F91's),
and the others exit 1 in that case, which is why their exit 1 must be read before it is
believed.

Node's own exit code for a crash is 1, and a crashed script would otherwise read as "the defect
is gone". Two things prevent that, and each is enough alone:

- `lib/guard.mjs` turns an uncaught error into exit code 70. The runner has Node load it
  before the script (`node --import`), so it also covers a script that **cannot be loaded**: a
  file it imports is gone, a name it imports is no longer exported (the rig's `proxy`, say), a
  syntax error. Node raises those before one line of the script has run.
- The runner believes a verdict, 0 or 1, only from a script that **started**. `lib/local.mjs`
  writes a mark for the runner when Node evaluates it, which Node does only once the script and
  everything it imports statically is loaded. Exit code 0 or 1 without the mark is an error. So
  every script must import `lib/local.mjs`, directly or through a helper.

Run by hand (`node findings/F.../script.mjs`), a script that cannot be loaded still ends with
Node's message and exit code 1: read the message. A script that loads is covered either way,
because `lib/local.mjs` imports the guard.

A script takes the binary, the repository and its scratch directory from `lib/local.mjs`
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

Two things follow from how the review's scripts were written, and both matter when a fix lands.

1. Most of them assert several things at once and exit 0 only when all of them hold. Exit 0 is
   strong evidence. Exit 1 says only that at least one of those things changed: a scenario that
   a fix made inconclusive, for instance, stops a script whose defect is still there.
2. A script that decides several findings therefore stops reproducing as soon as any one of them
   is fixed, and stays stopped whatever the others do. Sixteen scripts decide more than one
   finding (`--list` marks them).

So a reproduction that stops is a reason to look, never the proof of a fix. The proof is the
regression test.

### Every finding has a reproduction of its own

A finding decided only by scripts that also decide another finding would read as gone the moment
the other one is fixed, and nothing would notice it coming back. So every finding that has a
reproduction has at least one that decides **it alone**. `--expect` fails with `SHARED ONLY` for
a finding that has none, `--close` refuses it, `--list` and every run name such findings, and
the runner's tests check the record for them.

Fourteen findings of the review had none (F04, F12, F24, F30, F41, F47, F49, F58, F63, F67, F68,
F73, F77, F81), and F65 had no deciding script at all. Each now has a script written for this
record, cut from the part of the review's script that is about that finding, with the same
servers and the same assertion. The review's scripts are unchanged and still decide what they
decided, with one exception: the two scripts of F04 are evidence for F58 and no longer decide
it, because neither asserts what F58 states (the class of a scenario whose content was
ignored).

The scripts written for this record use `lib/isolated.mjs` and decide differently from the
review's: one exits 0 while **any** part of its finding's statement still holds, and 1 only when
none does. A part counts only while its control holds; the control shows that the scenario
still exercises what the part is about. So a partial fix leaves the finding reproducing, one
part coming back after the fix is noticed, and a script whose scenario no longer reaches the
defect says `DOES NOT HOLD` and ends with exit code 3. Where a part of a statement is a
judgement the fix has yet to make, the script prints it and does not let it decide; its `note`
in `finding.json` says which.

`F55`'s script was written for this record too (the review's listed script never exercised it),
and four scripts were written when findings were verified: two of F21, one of F36, one of F05.
F14's second script was written when the fix of the credential check was merged: the review's
script for F14 also asserts F07 (the check saying `accepted` on a redirect) and stopped with
that fix, while both environments answering with a redirect was still compared as a success.
F01's second script was written when the fix of created identifiers was merged, for the
opposite reason: the review's script for F01 still exits 0 with every generated case reported,
through its one case on a workflow written by hand, where a captured pair is equal by value by
the documented meaning of `extract`. The second script asserts the generated cases alone, so
that one of them coming back is noticed.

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

   The name is the Rust test's function name (a module path before it is allowed:
   `identity::a_pair_is_scoped`) or the title of the end-to-end test, as written. **The test
   must exist** under `crates/` or `tests/e2e/`, as `fn name(` or as the quoted title: a name
   that is found nowhere, or only mentioned in a comment, is refused before anything runs.
   `--close` may be given several times when several tests guard the finding.

   This runs the finding's scripts and, only if none that decides it reproduces and none ends in
   error, writes `"status": "fixed"` and `"fixed_by": { "commit", "test" }` (or `"tests"`) into
   its `finding.json` and rewrites its lines in `expected.json`: the finding becomes `fixed`,
   its scripts `does not reproduce`. (By hand it is the same two edits followed by
   `--only F<nn> --record`, which refuses to record a finding marked fixed that still
   reproduces, or that names no test that exists, and never records an error.)
4. `node tests/adversarial/run.mjs --expect` is clean again. From now on a script of the closed
   finding that reproduces is reported as a regression and fails the run, and so does the
   regression test going away: every run with `--expect` looks for the test each fixed finding
   names.

A finding that **no script decides** is closed the same way, on its regression test alone: F75
(the tests of item 6 do not cover the owner's section 6) has no script and can have none, and
the same holds for a finding with evidence only or whose deciding scripts are all quarantined.
The runner says that the test is all that guards it and records it as `fixed, no script`
(`fixed, evidence only`, `fixed, quarantined`), which is weaker evidence than `fixed` and is
kept apart from it: every run counts such findings, and one that later gets a reproduction, or
a finding closed as `fixed` that later loses its reproductions, is a difference.

Do not delete a script or a finding when it is fixed: the script is what notices the defect
coming back.

What `--expect` reports, and what to do:

| It says | It means | Do |
|---|---|---|
| `REGRESSION` | A finding recorded as fixed reproduces again | Fix it. Never record it away |
| `REPRODUCES AGAIN` | A script recorded as not reproducing exits 0 | The same, script by script |
| `FIXED BUT NOT RECORDED` | A finding recorded as open no longer reproduces | Read its scripts' lines (`--verbose`): a script also stops when its scenario no longer reaches the defect. Check that it is really fixed and has its regression test, then close it as above |
| `NO LONGER REPRODUCES` | A script recorded as reproducing exits 1 | Part of the line above; or a script that several findings share, stopped by the fix of one of them: closing that finding records it. Otherwise record it with `--record` once understood |
| `ERROR` | A script crashed, could not be loaded, timed out, could not use the machine, or its control does not hold (exit code 3) | Run it through the runner alone (`--only F<nn> --verbose`) and read it. An error is never recorded |
| `SHARED ONLY` | Every script that decides the finding also decides another | Write it a script that asserts it alone |
| `NO TEST` | A finding marked fixed names no regression test, or one that is no longer there | Restore the test, or name the one that replaced it in `fixed_by` |
| `CHANGED` | A finding is recorded as one thing and is now another (it gained or lost its reproductions, say) | Understand why, then `--record` |
| `NOT RECORDED`, `MISSING`, `BOOKKEEPING` | `expected.json`, the scripts on disk and `finding.json` disagree | Bring them back in line |

## Flaky scripts

Several findings are about outcomes that differ between identical runs, and their scripts are
statistical by nature: they repeat a comparison and exit 0 when the outcomes differed at least
once. `finding.json` records for each such script how many trials it makes and what chance
decides (`statistical`). A script whose verdict differs between runs of the whole record is not
deleted and not weakened. It is put on the `flaky` list of `expected.json` with the reason and
what was seen:

```json
"flaky": [{ "script": "F02-.../03-clock-boundary.mjs", "reason": "...", "trials": 30, "seen": ["reproduces", "does not reproduce", "reproduces"], "observed": "when, against what, and what it printed" }]
```

A quarantined script is still run and printed, but decides nothing and is never a difference.
`--record` keeps the list as it is.

One script is on the list today, `08-identical-reports-across-processes.mjs` of F17, which is
evidence for F17 and F91 and decides no finding. It is a check that found nothing: it compares the whole
reports of 150 processes and exits 0 when any two differ. In twelve whole runs of the record
against the engine of `71fb304` it found nothing eleven times, and once, on a busy machine,
exited 0 because one process could not open a loopback connection ("Can't assign requested
address"). Every other script gave the same verdict in all twelve runs. That script has no guard
against a run the machine spoiled, and none can be put beside it yet: a failed identity read
changes outcomes and leaves no trace in the report (F38). Until it comes off the list, nothing
in the record fails when per-process randomness reaches a report.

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
2. Write the reproduction as described under "What a script must do", with `lib/isolated.mjs`:
   it gives the servers, the scratch project, a `compare` that ends with exit code 2 when the
   machine spoiled the run, and `controls`, `parts` and `finish`. The script asserts **this
   finding alone**: a finding needs a reproduction of its own, and `--expect` fails without
   one. Give it a control, exit 0 while any part of the statement holds, 3 when the control
   does not, and print one line per control and per part. State in its first lines what each
   exit code means.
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
