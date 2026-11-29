// The criteria of ENGINE_QUALITY.md §3 and §7, computed from what the rig observed.
//
// Everything here is a pure function of the observations: nothing runs Parity, starts an
// application or reads a clock. `criteriaOf` is the criteria block of the acceptance program
// (./acceptance.mjs) exactly as it was when round 1 ran, moved here unaltered so that it can be
// run on saved observations; tests/acceptance/rig/scoring.test.mjs holds it to round 1's
// recorded criteria and to the round 1 program itself.

/** The twelve criteria, against the protocol's denominators. `results` is one row per application. */
export function criteriaOf(results) {
  const pct = (n, d) => (d ? `${((100 * n) / d).toFixed(1)}%` : 'n/a');
  const criteria = [];
  const ok = results.filter((r) => !r.error);
  const sum = (f) => ok.reduce((n, r) => n + f(r), 0);
  const H1 = { default: sum((r) => r.default.faults.concealed), with_rules: sum((r) => r.with_rules.faults.concealed), planted: sum((r) => r.with_rules.planted.concealed) };
  const injected = sum((r) => r.default.faults.injected);
  const aimed = sum((r) => r.default.faults.aimed_at_identifiers_and_times.injected);
  criteria.push({ id: 'H1', met: H1.default + H1.with_rules + H1.planted === 0 && injected >= 150 && aimed >= 50, detail: `concealed: ${H1.default} of ${injected} (default), ${H1.with_rules} of ${sum((r) => r.with_rules.faults.injected)} (rules accepted), ${H1.planted} of ${sum((r) => r.with_rules.planted.injected)} (planted at rules). Required volume: ${injected} of 150 injected, ${aimed} of 50 aimed at identifiers and times` });
  const fabricated = sum((r) => r.stand_in.json.unchanged_on_success + r.stand_in.html.unchanged_on_success);
  criteria.push({ id: 'H2', met: fabricated === 0, detail: `${fabricated} scenarios unchanged on success against a stand-in candidate, of ${sum((r) => r.stand_in.json.scenarios + r.stand_in.html.scenarios)} run` });
  const wrongPairs = sum((r) => (r.default.identity?.paired_wrongly ?? 0) + (r.with_rules.identity?.paired_wrongly ?? 0));
  const judgedPairs = sum((r) => (r.with_rules.identity?.paired_correctly ?? 0) + (r.with_rules.identity?.paired_wrongly ?? 0));
  criteria.push({ id: 'H3', met: wrongPairs === 0, detail: `${wrongPairs} applied pairs contradict the rig's own pairing; ${judgedPairs} applied pairs could be judged, of ${sum((r) => r.identity_truth?.known_pairs ?? 0)} pairs the rig knows` });
  const unstable = sum((r) => r.default.unstable + r.with_rules.unstable);
  criteria.push({ id: 'H4', met: unstable === 0, detail: `${unstable} scenarios whose outcome differed between identical runs (${sum((r) => r.default.stochastic_identified + r.with_rules.stochastic_identified)} more alternated only with "inconclusive: varies")` });
  const leaks = sum((r) => r.secrets.leaks.length);
  criteria.push({ id: 'H5', met: leaks === 0, detail: `${leaks} occurrences of ${sum((r) => r.secrets.planted)} credentials in ${sum((r) => r.secrets.outputs_searched)} outputs` });
  const withCreds = ok.filter((r) => r.credentials);
  const wrongRuns = withCreds.flatMap((r) => r.credentials.wrong);
  const stoppedRight = wrongRuns.filter((w) => w.stopped && (w.requests ?? 99) <= 6).length;
  const stoppedWrongly = withCreds.reduce((n, r) => n + r.credentials.working_runs_stopped + (r.with_rules?.stopped_by_preflight ?? 0), 0);
  criteria.push({ id: 'H6', met: stoppedRight === wrongRuns.length && stoppedWrongly === 0, detail: `${stoppedRight} of ${wrongRuns.length} runs with rejected credentials stopped within 6 requests; ${stoppedWrongly} of ${withCreds.reduce((n, r) => n + r.credentials.working_runs + (r.with_rules?.runs ?? 0), 0)} runs with working credentials stopped` });
  const soft = (id, test, detail) => {
    const met = ok.filter(test).length;
    criteria.push({ id, met: met >= 5, detail: `met on ${met} of ${results.length} applications. ${ok.map((r) => `${r.name}: ${detail(r)}`).join('; ')}` });
  };
  soft('S1', (r) => r.default.scenarios_changed_in_any_run <= 0.02 * r.default.scenarios && r.default.of_which_carry_a_proposal === r.default.scenarios_changed_in_any_run, (r) => `${r.default.scenarios_changed_in_any_run} of ${r.default.scenarios} changed (${pct(r.default.scenarios_changed_in_any_run, r.default.scenarios)}), ${r.default.of_which_carry_a_proposal} with a proposal`);
  soft('S2', (r) => r.with_rules.runs_reporting_a_change === 0, (r) => `${r.with_rules.runs_reporting_a_change} of ${r.with_rules.runs} runs`);
  soft('S3', (r) => r.default.faults.injected >= 25 && r.default.faults.detected >= 0.9 * r.default.faults.injected, (r) => `${r.default.faults.detected} of ${r.default.faults.injected} detected (${pct(r.default.faults.detected, r.default.faults.injected)})`);
  soft('S4', (r) => !r.onboarding.served_description || r.default.read_operations_reached_on_success >= 0.5 * (r.onboarding.reference_read_operations ?? 0), (r) => (r.onboarding.served_description ? `${r.default.read_operations_reached_on_success} of ${r.onboarding.reference_read_operations} read operations` : 'no description served'));
  soft('S5', (r) => !r.onboarding.served_description || (r.onboarding.commands.length <= 3 && r.onboarding.lines_by_hand <= 4), (r) => `${r.onboarding.commands.length} commands, ${r.onboarding.lines_by_hand} lines`);
  soft('S6', (r) => r.default.seconds_median <= 30 && (r.default.peak_memory_mb ?? 0) <= 150, (r) => `${r.default.seconds_median} s, ${r.default.peak_memory_mb} MB`);
  return criteria;
}
