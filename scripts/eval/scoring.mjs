// The criteria of ENGINE_QUALITY.md §3 and §7, computed from what the rig observed, and the
// fault draws those observations are made with.
//
// Everything here is a pure function of its arguments: nothing runs Parity, starts an
// application or reads a clock. `criteriaOf`, `faultTally` and the body of `faultDraws` are the
// criteria block, the end of `inject` and the draw loop of the acceptance program
// (./acceptance.mjs) exactly as they were when round 1 ran, moved here unaltered so that they
// can be run on saved observations. tests/acceptance/rig/ holds them to round 1's recorded
// figures and to the round 1 program itself.
import { createHash } from 'node:crypto';
import { FAULT_KINDS, IDENTITY_KINDS, rng } from './harness.mjs';

// ───────────────────────────── the fault draws ─────────────────────────────

/** Every third draw is aimed at identifiers, references and times, as in round 1. */
export const AIMED_EVERY = 3;
/**
 * The cap on draws, as a multiple of the number of faults the protocol asks for: 120 draws for
 * the protocol's 30. Fixed here and in tests/acceptance/round-2/SELECTION.md before any
 * application of round 2 was run. An application that reaches it is reported with the faults
 * it has; nothing is counted that was not applied.
 */
export const DRAW_CAP_FACTOR = 4;

/**
 * What `--faults n` asks of each application (ROUND2_PLAN.md, "Rig, not engine"): `n` faults
 * applied, a third of them aimed, in at most four times `n` draws. For the protocol's 30:
 * 30 applied, 10 aimed, 120 draws.
 */
export const faultRequirement = (faults) => ({ applied: faults, aimed: Math.floor(faults / AIMED_EVERY), cap: DRAW_CAP_FACTOR * faults });

/**
 * The fault draws of one application, one at a time. The sequence is round 1's: its loop drew
 * `--faults` of these and stopped; called 30 times this gives the same 30, and called further
 * it gives what that loop would have given had it been allowed to run longer. It depends on
 * the seed, the application's name and the routes, and on nothing that happens to a draw.
 */
export function faultDraws(seed, name, routes) {
  const random = rng(seed + createHash('sha256').update(name).digest()[0]);
  let i = 0;
  return () => {
    const kinds = i % 3 === 2 ? IDENTITY_KINDS : FAULT_KINDS.filter((k) => !IDENTITY_KINDS.includes(k));
    i += 1;
    return { route: routes[Math.floor(random() * routes.length)], kind: kinds[Math.floor(random() * kinds.length)], leaf: Math.floor(random() * 1000) };
  };
}

/**
 * Whether another fault is drawn: until `required` have been applied and a third of that
 * number were aimed ones, and never beyond `cap` draws. The first `required` draws are always
 * made, since fewer draws cannot have applied that many.
 */
export function drawAgain(trials, required, cap) {
  if (trials.length >= cap) return false;
  const applied = trials.filter((t) => t.applied > 0);
  return applied.length < required || applied.filter((t) => IDENTITY_KINDS.includes(t.kind)).length < Math.floor(required / AIMED_EVERY);
}

/** From the trials of a block of faults to its figures. A draw that had nothing to act on is counted as such. */
export function faultTally(trials) {
        const applied = trials.filter((t) => t.applied > 0);
        const classify = (t) => (t.detected ? 'detected' : t.inconclusive ? 'inconclusive' : t.masked ? 'masked' : 'concealed');
        const tally = (list) => ({
          injected: list.length,
          detected: list.filter((t) => classify(t) === 'detected').length,
          inconclusive: list.filter((t) => classify(t) === 'inconclusive').length,
          masked: list.filter((t) => classify(t) === 'masked').length,
          concealed: list.filter((t) => classify(t) === 'concealed').length,
        });
        return {
          ...tally(applied),
          drawn: trials.length,
          not_applicable: trials.length - applied.length,
          routes: new Set(applied.map((t) => t.route)).size,
          aimed_at_identifiers_and_times: tally(applied.filter((t) => IDENTITY_KINDS.includes(t.kind))),
          planted_at_rules: tally(applied.filter((t) => t.planted)),
          not_detected: applied.filter((t) => !t.detected).map((t) => ({ route: t.route, kind: t.kind, field: t.field, outcome: classify(t), planted: t.planted ?? undefined })),
        };
}

// ───────────────────────────── the criteria ─────────────────────────────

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
