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
