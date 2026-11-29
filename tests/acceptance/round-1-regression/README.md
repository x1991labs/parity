# Regression check on round 1's applications

**Not an acceptance round. Nothing here validates anything.**

`ENGINE_QUALITY.md` section 10 (the owner's amendment of 29 November 2026): "Where an exposed
round 1 application can be run again, it is run under the amended protocol and reported beside
the original figures, as a regression check on an application the engine has already seen and
never as validation."

This directory is where that check writes, and nothing else writes here:

- `regression-check-results-<revision>.json`: the results of the check.
- `reports/regression-check-<application>-….json.gz`: the first report of each block and the
  first and last of the state-drift experiment.
- `regression-check-beside-round-1-<revision>.json`: each application beside what round 1
  recorded of it.
- `regression-check-output-<revision>.txt`: what the program printed, when its output is
  redirected here.

Round 1's own results are in `tests/acceptance/round-1/` and are not changed by the check: it
reads `results-303d750.json` and writes nothing there.

```sh
# The applications and their resets, without Parity:
PARITY_TEST_DOCKER_DNS=1.1.1.1 node scripts/eval/verify-targets.mjs --round 1-regression --pull-missing --reads --reset
# The check itself (it runs the engine):
PARITY_TEST_DOCKER_DNS=1.1.1.1 node scripts/eval-acceptance-1-regression.mjs > tests/acceptance/round-1-regression/regression-check-output-<revision>.txt
```

As of 29 November 2026 the check has not been run. What each application's target says about
its state, and what was verified of it without Parity, is in
`scripts/eval/targets-acceptance-1-regression.mjs` and in the files beside this one.
