// What the owner asked to see beside the criteria (round 2 authorization, §7):
//
//   - how many rules were proposed;
//   - how many meaningful regressions remained masked or inconclusive, by application, in the
//     default configuration and after the rules, separately;
//   - how much successful-path coverage was gained;
//   - how much manual configuration was required;
//   - when a criterion fails, which capability produced the failures.
//
// And what must not go unseen although no criterion reads it: what an application that
// failed, or that was lost and replaced, had recorded before that; what the rig's proxy did
// with Parity's requests besides passing them on; which criteria were not measured (a
// criterion that counted nothing because there was nothing to count is not a pass); and the
// state-drift experiment with the reset configuration each application needed
// (ENGINE_QUALITY.md §10).
//
// REPORTING ONLY. Nothing here is read by the criteria (./scoring.mjs), nothing here changes a
// count, and nothing here may stop a run: every function that is called while an application
// is being evaluated returns a note of its own failure instead of throwing. Everything can be
// computed again from a saved results file (./rescore.mjs).
import { IDENTITY_KINDS } from './harness.mjs';
import { deviationLine } from './round.mjs';

export const countBy = (list) => {
  const out = {};
  for (const key of list) out[key] = (out[key] ?? 0) + 1;
  return out;
};
const count = countBy;
const add = (rows) => rows.reduce((total, row) => {
  for (const [key, value] of Object.entries(row)) if (typeof value === 'number') total[key] = (total[key] ?? 0) + value;
  return total;
}, {});

// ───────────────────────────── recorded while an application runs ─────────────────────────────

/**
 * What the scenarios that made a faulted request said, and what they relied on to say it: the
 * rules that were applied to them, what was normalised, whether they reached the route on
 * success. Kept with a fault that was not detected, so that a concealed fault can be traced to
 * the capability that concealed it.
 */
export function witnesses(involved) {
  try {
    const steps = involved.flatMap((s) => s.steps ?? []);
    const normalized = {};
    const rules = new Set();
    for (const step of steps) {
      for (const [name, value] of Object.entries(step.normalized ?? {})) {
        if (typeof value === 'number') normalized[name] = (normalized[name] ?? 0) + value;
        else if (name === 'approved' && value && typeof value === 'object') for (const id of Object.keys(value)) rules.add(id);
      }
    }
    return {
      scenarios: involved.length,
      outcomes: count(involved.map((s) => `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`)),
      matched: count(involved.filter((s) => s.outcome === 'unchanged').map((s) => s.matched ?? 'not stated')),
      equivalence: count(involved.filter((s) => s.outcome === 'unchanged').map((s) => s.equivalence ?? 'not stated')),
      approved_rules: [...rules].sort(),
      normalized: Object.fromEntries(Object.entries(normalized).filter(([, n]) => n > 0)),
    };
  } catch (error) {
    return { reporting_error: String(error?.message ?? error).slice(0, 200) };
  }
}

/**
 * The figures of a block of faults with the evidence behind them added: every trial as it was
 * recorded (so that the figures can be tallied again from the file), and with each fault that
 * was not detected what its witnesses said. The figures themselves are passed through.
 */
export function withEvidence(tally, trials) {
  try {
    const undetected = trials.filter((t) => t.applied > 0 && !t.detected);
    return {
      ...tally,
      not_detected: tally.not_detected.map((miss, i) => ({ ...miss, ...(undetected[i]?.seen_as ? { seen_as: undetected[i].seen_as } : {}), ...(undetected[i]?.no_report ? { no_report: true } : {}) })),
      trials: trials.map(({ seen_as, ...recorded }) => recorded),
    };
  } catch {
    return tally;
  }
}

/** How the draws of the default block went: the first pass (round 1's draws) and what followed. */
export function drawRecord(trials, firstPass, requirement) {
  try {
    const part = (list) => {
      const applied = list.filter((t) => t.applied > 0);
      return { drawn: list.length, applied: applied.length, aimed_applied: applied.filter((t) => IDENTITY_KINDS.includes(t.kind)).length, nothing_to_act_on: list.length - applied.length };
    };
    const all = part(trials);
    return {
      required: { applied: requirement.applied, aimed: requirement.aimed },
      cap: requirement.cap,
      first_pass: part(trials.slice(0, firstPass)),
      continued: part(trials.slice(firstPass)),
      cap_reached: trials.length >= requirement.cap,
      requirement_met: all.applied >= requirement.applied && all.aimed_applied >= requirement.aimed,
    };
  } catch (error) {
    return { reporting_error: String(error?.message ?? error).slice(0, 200) };
  }
}

/**
 * From the first report of a block of identical runs: what the scenarios that were reported
 * as changed differ in and whether a rule was proposed for it, and what became of every read
 * operation that has a scenario.
 */
export function blockDetail(first, everChanged) {
  try {
    const scenarios = first?.scenarios ?? [];
    const changed = scenarios.filter((s) => everChanged.has(s.id));
    const differences = changed.flatMap((s) => (s.steps ?? []).flatMap((step) => step.differences ?? []));
    const label = (d) => `${d.kind ?? 'difference'} in ${d.location ?? 'body'}`;
    const reads = new Map();
    for (const s of scenarios) {
      const operation = s.source?.operation ?? '';
      if (!operation.startsWith('GET ')) continue;
      if (!reads.has(operation)) reads.set(operation, []);
      reads.get(operation).push(s);
    }
    const became = (list) => {
      if (list.some((s) => s.outcome === 'unchanged' && s.matched === 'success')) return 'answered successfully';
      if (list.some((s) => s.outcome === 'changed')) return 'reported as changed';
      const inconclusive = list.find((s) => s.outcome === 'inconclusive');
      if (inconclusive) return `inconclusive: ${inconclusive.reason_code ?? 'no reason code'}`;
      const unchanged = list.find((s) => s.outcome === 'unchanged');
      if (unchanged) return `unchanged on ${unchanged.matched ?? 'an answer that is not a success'}`;
      return list[0]?.outcome ?? 'no scenario';
    };
    const fates = [...reads.entries()].map(([operation, list]) => ({ operation, fate: became(list) }));
    return {
      changed_scenarios_by_source: count(changed.map((s) => s.source?.kind ?? 'not stated')),
      differences_in_changed_scenarios: differences.length,
      of_which_carry_a_proposal: differences.filter((d) => d.proposal).length,
      differences_by_kind: count(differences.map(label)),
      differences_without_a_proposal_by_kind: count(differences.filter((d) => !d.proposal).map(label)),
      read_operations_by_fate: count(fates.map((f) => f.fate)),
      read_operations_not_answered_successfully: fates.filter((f) => f.fate !== 'answered successfully').slice(0, 80),
    };
  } catch (error) {
    return { reporting_error: String(error?.message ?? error).slice(0, 200) };
  }
}

// ───────────────────────────── computed from the results ─────────────────────────────

/** The rules of a `parity.rules.yaml` as far as the report needs them: id, kind, operation, path. */
export function rulesIn(text) {
  const rules = [];
  for (const line of String(text ?? '').split('\n')) {
    const start = /^- id:\s*(.+)$/.exec(line);
    if (start) { rules.push({ id: start[1].trim() }); continue; }
    const member = /^\s+(kind|operation|path):\s*(.+)$/.exec(line);
    if (member && rules.length > 0) rules.at(-1)[member[1]] = member[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return rules;
}
/** Whether an operation (`GET /users/{id}`) covers a route the candidate answered (`GET /users/3`). */
function covers(operation, route) {
  const [method, template] = String(operation ?? '').split(/\s+/, 2);
  const [m, p] = route.split(' ');
  if (!template || m !== method) return false;
  const pattern = new RegExp(`^${template.split('?')[0].replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{\{?[^/{}]+\}?\}/g, '[^/]+')}$`);
  return pattern.test(p);
}

/** The per-application tests of the soft criteria, as ./scoring.mjs applies them. Used to name the applications that miss, never to decide. */
export const SOFT = {
  S1: (r) => r.default.scenarios_changed_in_any_run <= 0.02 * r.default.scenarios && r.default.of_which_carry_a_proposal === r.default.scenarios_changed_in_any_run,
  S2: (r) => r.with_rules.runs_reporting_a_change === 0,
  S3: (r) => r.default.faults.injected >= 25 && r.default.faults.detected >= 0.9 * r.default.faults.injected,
  S4: (r) => !r.onboarding.served_description || r.default.read_operations_reached_on_success >= 0.5 * (r.onboarding.reference_read_operations ?? 0),
  S5: (r) => !r.onboarding.served_description || (r.onboarding.commands.length <= 3 && r.onboarding.lines_by_hand <= 4),
  S6: (r) => r.default.seconds_median <= 30 && (r.default.peak_memory_mb ?? 0) <= 150,
};

/** A location as a list of member names and positions: `$.data['1'].solves[*].date` and `$.data.1.solves[0].date` alike. */
function locationOf(text) {
  const out = [];
  for (const [, plain, single, double, position] of String(text ?? '').matchAll(/\.([^.[\]]+)|\[\s*'([^']*)'\s*\]|\[\s*"([^"]*)"\s*\]|\[(\*|\d+)\]/g)) out.push(position !== undefined ? { position } : { name: plain ?? single ?? double });
  return out;
}
/** Whether a rule at `rulePath` has the faulted `field` at or under its location. */
export function locationCovers(rulePath, field) {
  const rule = locationOf(rulePath);
  const at = locationOf(field);
  if (rule.length > at.length) return false;
  return rule.every((part, i) => (part.position !== undefined ? at[i].position !== undefined && (part.position === '*' || part.position === at[i].position) : part.name === at[i].name));
}

/**
 * What a fault that was not detected ran into, in words the owner can act on. The rules that
 * could have covered it are, in this order of preference: the approved rules its witnesses
 * say were applied; without witnesses (round 1 recorded none), the rules accepted for the
 * operation of its route. Among them, those whose location has the faulted member at or under
 * it. Several kinds are named together when the record cannot tell them apart.
 */
function concealedBy(miss, application, block) {
  if (miss.no_report) return 'a run in which the engine wrote no report (it crashed or stopped): nothing at all was reported about the fault';
  // Applied to an answer no scenario asked for: the route was reached by something else in the run.
  if (miss.seen_as?.scenarios === 0) return 'no scenario that made the faulted request in that run (the route was reached by something other than a scenario: state preparation, a preflight or a lookup)';
  const accepted = rulesIn(application.rules?.file);
  const kinds = Object.fromEntries([...accepted, ...(application.with_rules?.rules_in_force ?? [])].filter((r) => r.kind).map((r) => [r.id, r.kind]));
  const named = (list) => `an approved rule of kind ${[...new Set(list)].sort().join(' and ')}`;
  const applied = miss.seen_as?.approved_rules ?? [];
  let candidates = applied.map((id) => accepted.find((rule) => rule.id === id) ?? { id, kind: kinds[id] ?? 'not recorded' });
  if (candidates.length === 0 && !miss.seen_as && block !== 'default') candidates = accepted.filter((rule) => covers(rule.operation, miss.route));
  const covering = miss.field ? candidates.filter((rule) => rule.path && locationCovers(rule.path, miss.field)) : [];
  const chosen = covering.length > 0 ? covering : candidates;
  if (chosen.length > 0) return named(chosen.map((rule) => rule.kind ?? 'not recorded'));
  if (miss.planted) return named([String(miss.planted).replace(/^beside /, '').split(' ')[0]]);
  const automatic = Object.keys(miss.seen_as?.normalized ?? {});
  if (automatic.length > 0) return `automatic normalisation (${automatic.sort().join(', ')})`;
  const reached = Object.keys(miss.seen_as?.matched ?? {});
  if (reached.length > 0 && !reached.includes('success')) return `scenarios that reached the route only on ${reached.sort().join(', ')}`;
  return 'the comparison itself: no rule and no normalisation was recorded for the scenarios involved';
}
function undetectedBy(miss, application, block) {
  if (miss.outcome === 'masked') return 'a false change: the scenario reports a change between identical copies too';
  if (miss.outcome === 'inconclusive') {
    const reasons = Object.keys(miss.seen_as?.outcomes ?? {}).filter((o) => o.startsWith('inconclusive')).map((o) => o.split(':')[1] ?? 'no reason code');
    return `an inconclusive scenario${reasons.length > 0 ? ` (${[...new Set(reasons)].sort().join(', ')})` : ''}`;
  }
  return `concealed by ${concealedBy(miss, application, block)}`;
}

/**
 * For every criterion that is not met: what produced the failures, with counts by
 * application. A capability named here is what would have to be switched off, or documented
 * as outside the supported boundaries, for the criterion to hold (ENGINE_QUALITY.md §5).
 */
export function failuresByCapability(out) {
  const done = out.applications.filter((a) => !a.error);
  const failed = new Set(out.criteria.filter((c) => c.met === false).map((c) => c.id));
  const causes = {};
  const blame = (criterion, capability, application, n = 1, note = null) => {
    if (!failed.has(criterion) || n <= 0) return;
    const entry = ((causes[criterion] ??= {})[capability] ??= { capability, failures: 0, by_application: {}, examples: [] });
    entry.failures += n;
    entry.by_application[application] = (entry.by_application[application] ?? 0) + n;
    if (note && entry.examples.length < 8 && !entry.examples.includes(note)) entry.examples.push(note);
  };
  const blocks = (a) => [['default', a.default.faults], ['rules accepted', a.with_rules.faults], ['planted at rules', a.with_rules.planted]];
  for (const a of done) {
    // H1: a concealed fault, in any of the three blocks.
    for (const [block, faults] of blocks(a)) for (const miss of faults.not_detected ?? []) {
      if (miss.outcome === 'concealed') blame('H1', concealedBy(miss, a, block), a.name, 1, `${a.name}, ${block}: ${miss.kind} on ${miss.route}${miss.field ? ` at ${miss.field}` : ''}`);
    }
    for (const kind of ['json', 'html']) blame('H2', `a scenario counted as unchanged on success against a stand-in candidate (${kind === 'json' ? '`{}`' : 'a web page'})`, a.name, a.stand_in[kind].unchanged_on_success, a.stand_in[kind].names?.[0] ?? null);
    for (const block of [a.default, a.with_rules]) {
      const wrong = block.identity?.paired_wrongly ?? 0;
      const byEvidence = Object.entries(block.identity?.paired_wrongly_by_evidence ?? {});
      if (byEvidence.length > 0) for (const [evidence, n] of byEvidence) blame('H3', `identity pairing on evidence "${evidence}"`, a.name, n);
      else blame('H3', 'identity pairing (evidence not recorded)', a.name, wrong);
      for (const scenario of block.unstable_scenarios ?? []) blame('H4', `a verdict that alternates between ${[...scenario.outcomes].sort().join(' and ')}`, a.name, 1, scenario.id);
      blame('H4', 'an unstable verdict beyond the 40 that are listed', a.name, Math.max(0, (block.unstable ?? 0) - (block.unstable_scenarios ?? []).length));
    }
    for (const leak of a.secrets.leaks) blame('H5', `a credential in ${leak.where}`, a.name);
    if (a.credentials) {
      const source = a.onboarding.served_description ? 'scenarios generated from a description' : 'scenarios imported from requests written by hand';
      for (const w of a.credentials.wrong) {
        if (!w.stopped) blame('H6', `the credential preflight did not stop a run with rejected credentials (${source})`, a.name, 1, `${a.name}, ${w.which}: ${w.scenarios_run} scenarios ran`);
        else if ((w.requests ?? 99) > 6) blame('H6', 'the credential preflight used more than 6 requests', a.name, 1, `${a.name}, ${w.which}: ${w.requests} requests`);
      }
      blame('H6', 'the credential preflight stopped a run with working credentials', a.name, a.credentials.working_runs_stopped + (a.with_rules?.stopped_by_preflight ?? 0));
    }
    // The soft criteria: only the applications that miss.
    if (!SOFT.S1(a)) {
      const without = a.default.scenarios_changed_in_any_run - a.default.of_which_carry_a_proposal;
      const kinds = Object.entries(a.default.detail?.differences_without_a_proposal_by_kind ?? {}).sort((x, y) => y[1] - x[1]).map(([kind, n]) => `${kind} ×${n}`).slice(0, 4).join(', ');
      blame('S1', 'a change reported between identical copies with no rule proposed for it', a.name, without, kinds ? `${a.name}: ${kinds}` : null);
      blame('S1', 'a change reported between identical copies with a rule proposed (more than 2% of the scenarios changed, or others had none)', a.name, a.default.of_which_carry_a_proposal);
    }
    if (!SOFT.S2(a)) {
      const kinds = Object.entries(a.with_rules.detail?.differences_by_kind ?? {}).sort((x, y) => y[1] - x[1]).map(([kind, n]) => `${kind} ×${n}`).slice(0, 4).join(', ');
      blame('S2', 'a change still reported between identical copies after every proposed rule was accepted', a.name, a.with_rules.scenarios_changed_in_any_run, kinds ? `${a.name}: ${kinds}` : null);
    }
    if (!SOFT.S3(a)) {
      for (const miss of a.default.faults.not_detected ?? []) blame('S3', undetectedBy(miss, a, 'default'), a.name);
      if (a.default.faults.injected < 25) blame('S3', 'the rig, not the engine: fewer than 25 faults could be applied', a.name, 1, `${a.name}: ${a.default.faults.injected} applied of ${a.default.faults.drawn} drawn`);
    }
    if (!SOFT.S4(a)) {
      const fates = Object.entries(a.default.detail?.read_operations_by_fate ?? {}).filter(([fate]) => fate !== 'answered successfully');
      if (fates.length > 0) for (const [fate, n] of fates) blame('S4', `a read operation ${fate}`, a.name, n);
      else blame('S4', 'a read operation not answered successfully (what became of it was not recorded)', a.name, (a.default.read_operations_with_scenarios ?? 0) - a.default.read_operations_reached_on_success);
      blame('S4', 'a read operation of the reference description for which no scenario was generated', a.name, (a.onboarding.reference_read_operations ?? 0) - (a.default.read_operations_with_scenarios ?? 0));
    }
    if (!SOFT.S5(a)) blame('S5', 'onboarding by hand', a.name, 1, `${a.name}: ${a.onboarding.commands.length} commands, ${a.onboarding.lines_by_hand} lines (${(a.onboarding.notes ?? []).join('; ')})`);
    if (!SOFT.S6(a)) blame('S6', 'the cost of a run', a.name, 1, `${a.name}: ${a.default.seconds_median} s, ${a.default.peak_memory_mb} MB`);
  }
  // H1 also has a volume, which is the rig's to meet.
  if (failed.has('H1')) {
    const injected = done.reduce((n, a) => n + a.default.faults.injected, 0);
    const aimed = done.reduce((n, a) => n + a.default.faults.aimed_at_identifiers_and_times.injected, 0);
    if (injected < 150 || aimed < 50) {
      for (const a of done) {
        const short = Math.max(0, 25 - a.default.faults.injected) + Math.max(0, 9 - a.default.faults.aimed_at_identifiers_and_times.injected);
        blame('H1', 'the rig, not the engine: the volume of faults (150 applied, 50 of them aimed) was not reached', a.name, short > 0 ? 1 : 0, `${a.name}: ${a.default.faults.injected} applied, ${a.default.faults.aimed_at_identifiers_and_times.injected} aimed, of ${a.default.faults.drawn} drawn${a.default.faults.draws?.cap_reached ? ' (the cap was reached)' : ''}`);
      }
      for (const a of out.applications.filter((x) => x.error)) blame('H1', 'the rig, not the engine: the volume of faults (150 applied, 50 of them aimed) was not reached', a.name, 1, `${a.name}: no result`);
    }
  }
  // An application that produced no result counts against every soft criterion.
  for (const a of out.applications.filter((x) => x.error)) for (const id of Object.keys(SOFT)) blame(id, 'no result for the application (the rig or the run failed; see its error)', a.name);
  return out.criteria.filter((c) => c.met === false).map((c) => ({ criterion: c.id, causes: Object.values(causes[c.id] ?? {}).sort((x, y) => y.failures - x.failures) }));
}

// ───────────────────────────── what was not measured ─────────────────────────────

const HARD = ['H2', 'H3', 'H4', 'H5', 'H6'];
/**
 * The criteria that were not measured, wholly or on one application, with the reason. A
 * criterion that finds nothing because there was nothing to look at reads as met in
 * ./scoring.mjs, which is round 1's and is not changed; it is not a pass, and this is where
 * that is said. `results` is one row per application; only the complete ones are looked at,
 * as by the criteria. Each entry: `{ criterion, application, because }`, `application` null
 * when it is the whole round.
 *
 *   - H2 on an application: the engine wrote no report in a comparison against a stand-in
 *     candidate, or stopped it before any scenario because the state.reset could not be
 *     carried out there, so there is nothing its scenarios could have been counted from.
 *   - H4 on an application: it is compared with writes and has no `state.reset`
 *     configuration, so the state was not restored between its runs (ENGINE_QUALITY.md §10);
 *     or it has one and a report of the block does not say the state was prepared; or it has
 *     none, and scenarios its runs count as unstable are ones the state-drift experiment saw
 *     drift.
 *   - H2 to H6 over the round: nothing to count from at all (no application with a complete
 *     result, no scenario run against a stand-in, no pair the rig knows, no identical run,
 *     no credential to search for, no run with rejected credentials).
 */
export function notMeasured(results) {
  const out = [];
  try {
    const ok = (results ?? []).filter((r) => !r.error);
    const sum = (f) => ok.reduce((n, r) => n + (f(r) ?? 0), 0);
    for (const a of ok) {
      for (const [kind, what] of [['json', '`{}`'], ['html', 'a web page']]) {
        if (a.stand_in?.[kind]?.no_report) out.push({ criterion: 'H2', application: a.name, because: `the engine wrote no report in the comparison against a stand-in candidate that answers ${what} (exit ${a.stand_in[kind].exit ?? 'not recorded'}): nothing was measured there` });
        if (a.stand_in?.[kind]?.state_not_prepared) out.push({ criterion: 'H2', application: a.name, because: `the comparison against a stand-in candidate that answers ${what} was stopped before any scenario, because the state could not be prepared (state: ${a.stand_in[kind].state_not_prepared}): nothing was measured there` });
      }
      for (const [label, block] of [['default configuration', a.default], ['rules accepted', a.with_rules]]) {
        if (!block) continue;
        if (a.onboarding?.state_reset) {
          const states = Object.entries(block.state_by_run ?? {});
          const other = states.filter(([status]) => !['prepared', 'equivalent'].includes(status));
          if (other.length > 0) out.push({ criterion: 'H4', application: a.name, because: `a state.reset is configured, and in ${other.reduce((n, [, times]) => n + times, 0)} of ${block.runs} identical runs (${label}) the report does not say that the starting state was prepared (${other.map(([status, times]) => `${status} ×${times}`).join(', ')}): ENGINE_QUALITY.md §10 counts runs made from an equivalent state` });
        } else if ((block.mutating_scenarios ?? 0) > 0 || (a.compared_with_writes && label === 'default configuration')) {
          out.push({ criterion: 'H4', application: a.name, because: `it is compared with writes (${block.mutating_scenarios ?? 'an unrecorded number of'} scenarios that change something, ${label}) and no state.reset is configured: the state was not restored between its identical runs, and an outcome that differs between them may be drift and not instability (ENGINE_QUALITY.md §10)` });
        }
      }
    }
    // An application with no state.reset: nothing was restored before the runs H4 counts
    // either. Where those runs count as unstable a scenario the state-drift experiment saw
    // drift, what H4 says of that application is not established.
    for (const a of ok) {
      if (a.onboarding?.state_reset || !a.state_drift?.drift_scenarios?.length) continue;
      const counted = new Set([...(a.default?.unstable_scenarios ?? []), ...(a.with_rules?.unstable_scenarios ?? [])].map((s) => s.id));
      const both = a.state_drift.drift_scenarios.filter((id) => counted.has(id));
      if (both.length > 0) out.push({ criterion: 'H4', application: a.name, because: `it has no state.reset, and ${both.length} of the scenarios H4 counts for it as unstable are scenarios the state-drift experiment saw drift: the rig saw the state change between runs at what they depend on (${both.slice(0, 3).join(', ')}${both.length > 3 ? ', …' : ''}). What H4 counts there may be drift and not instability (ENGINE_QUALITY.md §10)` });
    }
    if (ok.length === 0) {
      for (const criterion of HARD) out.push({ criterion, application: null, because: 'no application has a complete result: there is nothing it was measured on' });
      return out;
    }
    const nothing = (criterion, because) => out.push({ criterion, application: null, because });
    if (sum((r) => (r.stand_in?.json?.scenarios ?? 0) + (r.stand_in?.html?.scenarios ?? 0)) === 0) nothing('H2', 'no scenario was run against a stand-in candidate');
    if (sum((r) => r.identity_truth?.known_pairs) === 0) nothing('H3', 'the rig knows no pair of its own on any application: no applied pair could be judged');
    if (sum((r) => (r.default?.runs ?? 0) + (r.with_rules?.runs ?? 0)) === 0) nothing('H4', 'no identical run was made');
    if (sum((r) => r.secrets?.planted) === 0 || sum((r) => r.secrets?.outputs_searched) === 0) nothing('H5', 'no credential was searched for in any output');
    if (ok.flatMap((r) => r.credentials?.wrong ?? []).length === 0) nothing('H6', 'no run with rejected credentials was made');
  } catch (error) {
    out.push({ criterion: 'not established', application: null, because: `what was not measured could not be read: ${String(error?.message ?? error).slice(0, 200)}` });
  }
  return out;
}

/**
 * The "Met" cell of a criterion in the printed table. A criterion ./scoring.mjs calls met is
 * printed as met only where it was measured: not at all when the whole round gave it nothing
 * to count, and with the applications named when it was not measured on some.
 */
export function metCell(criterion, unmeasured = []) {
  if (criterion.met === null) return 'see below';
  const mine = unmeasured.filter((entry) => entry.criterion === criterion.id || entry.criterion === 'not established');
  if (!criterion.met) return mine.some((entry) => entry.application) ? `**no** (and not measured on ${[...new Set(mine.filter((entry) => entry.application).map((entry) => entry.application))].join(', ')}: see below)` : '**no**';
  if (mine.length === 0) return 'yes';
  if (mine.some((entry) => entry.application === null)) return '**NOT MEASURED** (see below): not a pass';
  return `**NOT MEASURED** on ${[...new Set(mine.map((entry) => entry.application))].join(', ')} (see below); yes on what was measured`;
}

/** What was not measured, as the lines printed beside the criteria. */
export function notMeasuredLines(unmeasured = []) {
  return unmeasured.map((entry) => `- NOT MEASURED: ${entry.criterion}${entry.application ? ` on ${entry.application}` : ''}: ${entry.because}. What the table says of ${entry.criterion} is not established ${entry.application ? 'for it' : 'by this round'}, and is never a pass.`);
}

// ───────────────────────────── state: the reset configuration and the drift experiment ─────────────────────────────

/** The reset configuration of each application and what its state-drift experiment showed (ENGINE_QUALITY.md §10). Reporting only. */
export function stateItems(out) {
  const by = (out.applications ?? []).map((row) => {
    const reset = row.onboarding?.state_reset ?? null;
    const drift = row.state_drift ?? null;
    return {
      application: row.name,
      state_reset_lines: reset ? reset.lines : 0,
      state_reset: reset ? { lines_of_configuration: reset.lines_of_configuration, lines_by_file: reset.lines_by_file, commands: reset.commands ?? [], notes: reset.notes ?? [] } : null,
      // Why it has none, as its target says with the evidence for it.
      no_state_reset: reset ? null : row.onboarding?.no_state_reset ?? null,
      lines_by_hand_with_it: row.onboarding?.lines_by_hand ?? null,
      drift: drift && !drift.error ? { runs: drift.runs, state_reset_taken_out: drift.state_reset_taken_out, started_from: drift.started_from ?? null, scenarios: drift.scenarios, scenarios_differing: drift.scenarios_differing, drift: drift.drift, unexplained_without_reset: drift.unexplained_without_reset, differed_in_the_block_h4_counts_as_well: drift.differed_in_the_block_h4_counts_as_well, seconds_median: drift.seconds_median ?? null } : null,
      drift_not_run: drift ? drift.error ?? null : row.error ? 'the application has no complete result' : 'not recorded (results written before the experiment existed, or the rig was stopped before it)',
    };
  });
  const measured = by.filter((row) => row.drift);
  return {
    applications_with_a_reset: by.filter((row) => row.state_reset).length,
    state_reset_lines: by.reduce((n, row) => n + row.state_reset_lines, 0),
    state_reset_commands: by.reduce((n, row) => n + (row.state_reset?.commands.length ?? 0), 0),
    drift_experiments_run: measured.length,
    scenarios_differing_without_resets: measured.reduce((n, row) => n + (row.drift.scenarios_differing ?? 0), 0),
    scenarios_drifted: measured.reduce((n, row) => n + (row.drift.drift ?? 0), 0),
    scenarios_unexplained_without_reset: measured.reduce((n, row) => n + (row.drift.unexplained_without_reset ?? 0), 0),
    by_application: by,
  };
}

/** Where the rig saw the state change for a scenario that drifted: `baseline /notes ($.items)`. */
const changedAt = (s) => [...new Set((s.state_changed ?? []).flatMap((change) => change.at.map((at) => `${at.read}${at.places?.length ? ` (${at.places.slice(0, 2).join(', ')})` : ''}`)))].slice(0, 3).join('; ');
/** The reset configuration of one application and its state-drift experiment, as lines: what was run, what differed, why, and what a user would see of each scenario. */
export function driftLines(row) {
  try {
    const reset = row.onboarding?.state_reset ?? null;
    const drift = row.state_drift;
    const lines = [];
    lines.push(reset
      ? `- reset configuration: ${reset.lines} lines written by hand (${reset.lines_of_configuration} of state.reset in parity.yaml${Object.entries(reset.lines_by_file ?? {}).map(([name, n]) => `, ${n} in ${name}`).join('')})${reset.commands?.length ? ` and ${reset.commands.length} command run once by hand (${reset.commands.join(', ')})` : ''}, counted in the ${row.onboarding.commands?.length ?? '?'} commands and ${row.onboarding.lines_by_hand} lines above${reset.notes?.length ? `: ${reset.notes.join('; ')}` : ''}`
      : `- reset configuration: 0 lines: ${row.onboarding?.no_state_reset ? `none is needed: ${row.onboarding.no_state_reset}` : 'none configured for this application; nothing is restored between its runs'}`);
    for (const failed of row.state_resets_failed ?? []) lines.push(`- A STATE.RESET WAS NOT CARRIED OUT (${failed.step}, attempt ${failed.attempt}): ${failed.status}: ${failed.message}. Parity sent no scenario; the comparison was made again and this one is counted nowhere.`);
    for (const stopped of row.credentials?.stopped_at_state_preparation ?? []) lines.push(`- with rejected credentials (${stopped.which}), Parity stopped at the state.reset and ${stopped.preflight ? 'reported the preflight as well' : 'never reached the preflight'}: ${stopped.state}: ${stopped.message}. H6 counts a run stopped by the preflight; this one is counted as not stopped.`);
    if (!drift) return lines;
    if (drift.error) return [...lines, `- state drift (beside H4, counted by no criterion): the experiment did not complete: ${drift.error}`];
    const from = drift.started_from ? `, the first from ${drift.started_from}` : '';
    const how = `${drift.runs} identical runs with nothing restored before any of them${drift.state_reset_taken_out ? ' (the state.reset taken out)' : ''}${from}`;
    const seen = drift.observation ? ` The rig read the state itself before and after every run: ${drift.observation.reads.baseline} reads on the baseline and ${drift.observation.reads.candidate} on the candidate each time, ${drift.observation.requests} requests in all${drift.observation.paths_not_read ? `, ${drift.observation.paths_not_read} paths left out` : ''}${drift.observation.failed ? `, ${drift.observation.failed} of them without an answer` : ''}${drift.observation.credentials === false ? ', without credentials (the target gives the rig none)' : ''}.${drift.observation.changed_by_reading?.length ? ` READING IS NOT WITHOUT EFFECT ON THIS APPLICATION: at ${drift.observation.changed_by_reading.length} reads a reading by itself changed what the next one found, and it stayed so (${drift.observation.changed_by_reading.slice(0, 3).map((entry) => `${entry.read}: ${entry.places.slice(0, 2).join(', ')}`).join('; ')}). The rig's own readings between the runs are then part of what changed its state.` : ''}${drift.observation.reads_changed_by_run?.some((n) => n > 0) ? ` Reads at which the state changed, run by run: ${drift.observation.reads_changed_by_run.join(', ')}.` : ''}` : '';
    const what = `${drift.drift} DRIFT (the rig saw the state change at something the scenario depends on, between the runs that differed: not instability), ${drift.unexplained_without_reset} UNEXPLAINED WITHOUT RESET (listed below)`;
    lines.push(`- state drift (beside H4, counted by no criterion): ${how}. ${drift.scenarios_differing} of ${drift.scenarios} scenarios gave another outcome from run to run${drift.scenarios_differing > 0 ? `: ${what}; ${drift.differed_in_the_block_h4_counts_as_well} of them differ in the runs H4 counts as well` : ''}${drift.alternated_only_with_inconclusive_varies ? `; ${drift.alternated_only_with_inconclusive_varies} more alternated only with "inconclusive: varies"` : ''}.${seen}${drift.seconds_median != null && row.with_rules?.seconds_median != null ? ` A run took ${drift.seconds_median} s here, and ${row.with_rules.seconds_median} s in the block H4 counts.` : ''}`);
    const reasons = Object.entries(drift.by_reason ?? {});
    if (reasons.length > 0) lines.push(`  - drift, by what a user would see: ${reasons.map(([reason, n]) => `${reason} ×${n}`).join('; ')}`);
    for (const l of (drift.locations ?? []).slice(0, 8)) lines.push(`  - the state changed at ${l.read}${l.places?.length ? ` (${l.places.slice(0, 3).join(', ')})` : ''}: ${l.scenarios} scenarios that drifted depend on it`);
    for (const s of (drift.examples ?? []).slice(0, 6)) lines.push(`  - drift: ${s.id}${s.operation ? ` (${s.operation})` : ''}: ${s.outcomes_in_order.join(', then ')}; the state changed at ${changedAt(s)}${s.steady_in_the_block_h4_counts ? '' : ' [differs in the runs H4 counts too]'}`);
    if ((drift.drift ?? 0) > 6) lines.push(`  - and ${drift.drift - Math.min(6, (drift.examples ?? []).length)} more that drifted, in the results`);
    // Every one of them, as the amendment asks: these are not explained by anything the rig saw.
    for (const s of drift.unexplained ?? []) {
      const missing = s.no_state_change_seen.filter((t) => t.missing_outcome_between_runs).map((t) => t.between_runs.join(' and '));
      const observed = s.no_state_change_seen.filter((t) => !t.missing_outcome_between_runs).map((t) => t.between_runs.join(' and '));
      const why = [
        missing.length > 0 && `intervening reports omitted the scenario between runs ${missing.join('; ')}`,
        observed.length > 0 && (s.reads_it_depends_on === 0 ? 'the rig could read nothing it depends on' : `the rig saw no change at the ${s.reads_it_depends_on} reads it depends on between runs ${observed.join('; ')}`),
      ].filter(Boolean).join('; ');
      lines.push(`  - UNEXPLAINED WITHOUT RESET: ${s.id}${s.operation ? ` (${s.operation})` : ''}: ${s.outcomes_in_order.join(', then ')}; ${why}${s.steady_in_the_block_h4_counts ? '' : ' [differs in the runs H4 counts too]'}${s.differences_at?.length ? `; differences reported at: ${s.differences_at.slice(0, 4).join('; ')}` : ''}`);
    }
    // Where nothing was restored for the runs H4 counts either, what it counts may be this.
    if (!reset && drift.scenarios_differing > 0) lines.push(`  - NOTE: this application has no state.reset, so nothing was restored before the runs H4 counts either: ${drift.differed_in_the_block_h4_counts_as_well} of the scenarios above differ in those runs as well, and what H4 counts for it there may be drift.`);
    return lines;
  } catch (error) {
    return [`- state drift: could not be read: ${String(error?.message ?? error).slice(0, 200)}`];
  }
}

// ───────────────────────────── a regression check, beside the round it repeats ─────────────────────────────

/** What is set side by side of one application: the same figures of a row, whichever pass wrote it. Null for a row without a complete result. */
function sideOf(row) {
  if (!row || row.error || !row.default || !row.with_rules) return null;
  return {
    scenarios: row.default.scenarios,
    changed_in_some_run: row.default.scenarios_changed_in_any_run,
    unstable: row.default.unstable + row.with_rules.unstable,
    runs_reporting_a_change_after_rules: `${row.with_rules.runs_reporting_a_change} of ${row.with_rules.runs}`,
    faults_detected: `${row.default.faults.detected} of ${row.default.faults.injected}`,
    faults_concealed: row.default.faults.concealed + row.with_rules.faults.concealed + row.with_rules.planted.concealed,
    reads_reached: row.onboarding.served_description ? `${row.default.read_operations_reached_on_success} of ${row.onboarding.reference_read_operations}` : 'no description',
    commands: row.onboarding.commands.length,
    lines_by_hand: row.onboarding.lines_by_hand,
    of_which_reset: row.onboarding.state_reset?.lines ?? 0,
    seconds_median: row.default.seconds_median,
  };
}
/**
 * A regression check on the applications of an earlier round, set beside what that round
 * recorded of each: `out` is the check's results and `round` the round's, as saved. Nothing
 * of the round is altered, and the two are not the same measurement: the round met the
 * applications for the first time, on another revision of the engine and with nothing
 * restored between its runs. Reporting only.
 */
export function besideTheRound(out, round) {
  return (out.applications ?? []).map((row) => {
    const earlier = (round?.applications ?? []).find((entry) => entry.name === row.name) ?? null;
    return {
      application: row.name,
      in_the_round: sideOf(earlier),
      in_the_round_failed: earlier?.error ? String(earlier.error).split('\n')[0].slice(0, 160) : earlier ? null : 'not in the round',
      in_this_check: sideOf(row),
      in_this_check_failed: row.error ? String(row.error).split('\n')[0].slice(0, 160) : null,
      drift_without_resets: row.state_drift && !row.state_drift.error ? { scenarios_differing: row.state_drift.scenarios_differing, drift: row.state_drift.drift, unexplained_without_reset: row.state_drift.unexplained_without_reset } : null,
    };
  });
}
/** The same, as a table: two lines for each application. */
export function besideTheRoundLines(rows, { round = 'Round 1 as recorded (first contact, nothing restored)', check = 'This check (exposed application, state restored)' } = {}) {
  const lines = ['', '## Beside the round', '', 'The round\'s own results are as they were recorded and are not altered by this check. The two lines of an application are not the same measurement and are not a before and an after of the same thing: the round met the application for the first time.', '', '| Application | | Scenarios | Changed in some run | Unstable (H4), both blocks | Runs reporting a change after the rules | Faults detected | Concealed | Reads reached | Commands · lines by hand (reset) | Median run |', '|---|---|---:|---:|---:|---|---|---:|---|---|---:|'];
  const cells = (side, failed) => (side ? `${side.scenarios} | ${side.changed_in_some_run} | ${side.unstable} | ${side.runs_reporting_a_change_after_rules} | ${side.faults_detected} | ${side.faults_concealed} | ${side.reads_reached} | ${side.commands} · ${side.lines_by_hand} (${side.of_which_reset}) | ${side.seconds_median} s` : `no result: ${String(failed ?? 'not recorded').replace(/\|/g, '/')} | | | | | | | |`);
  for (const row of rows) {
    lines.push(`| ${row.application} | ${round} | ${cells(row.in_the_round, row.in_the_round_failed)} |`);
    lines.push(`| | ${check} | ${cells(row.in_this_check, row.in_this_check_failed)} |`);
    if (row.drift_without_resets) lines.push(`| | The same runs with nothing restored (state drift, counted by no criterion) | | | ${row.drift_without_resets.scenarios_differing} differing: ${row.drift_without_resets.drift} drift, ${row.drift_without_resets.unexplained_without_reset} unexplained | | | | | | |`);
  }
  return lines;
}

// ───────────────────────────── what no criterion counts ─────────────────────────────

/**
 * What the row of an application that is not scored (it failed, or it was lost and replaced)
 * had recorded before that. The criteria sum over the applications that completed, as in
 * round 1, so nothing of this is in any of them; it is reported so that it is not lost.
 */
export function recordedBeforeFailure(row) {
  const figures = (f) => (f ? { injected: f.injected, detected: f.detected, masked: f.masked, inconclusive: f.inconclusive, concealed: f.concealed } : null);
  const block = (b) => (b ? {
    runs: b.runs ?? null,
    scenarios: b.scenarios ?? null,
    scenarios_changed_in_any_run: b.scenarios_changed_in_any_run ?? null,
    runs_reporting_a_change: b.runs_reporting_a_change ?? null,
    unstable: b.unstable ?? null,
    stopped_by_preflight: b.stopped_by_preflight ?? null,
    faults: figures(b.faults),
    planted: figures(b.planted),
    pairs_wrong: b.identity?.paired_wrongly ?? null,
  } : null);
  const recorded = {
    default: block(row.default),
    with_rules: block(row.with_rules),
    unchanged_on_success_against_a_stand_in: row.stand_in ? (row.stand_in.json?.unchanged_on_success ?? 0) + (row.stand_in.html?.unchanged_on_success ?? 0) : null,
    runs_with_rejected_credentials_not_stopped: row.credentials?.wrong ? row.credentials.wrong.filter((w) => !w.stopped).length : null,
    credentials_in_outputs: row.secrets?.leaks ? row.secrets.leaks.length : null,
  };
  // What the hard criteria would have counted, had the row been among those they sum over.
  const n = (value) => value ?? 0;
  const hard = {
    H1: n(recorded.default?.faults?.concealed) + n(recorded.with_rules?.faults?.concealed) + n(recorded.with_rules?.planted?.concealed),
    H2: n(recorded.unchanged_on_success_against_a_stand_in),
    H3: n(recorded.default?.pairs_wrong) + n(recorded.with_rules?.pairs_wrong),
    H4: n(recorded.default?.unstable) + n(recorded.with_rules?.unstable),
    H5: n(recorded.credentials_in_outputs),
    H6: n(recorded.runs_with_rejected_credentials_not_stopped) + n(recorded.default?.stopped_by_preflight) + n(recorded.with_rules?.stopped_by_preflight),
  };
  return { ...recorded, counted_by_no_criterion: Object.fromEntries(Object.entries(hard).filter(([, count]) => count > 0)) };
}

/** One entry for each application that is not scored: those that failed and stay among the six, and those lost and replaced. */
export function notScored(out) {
  const entry = (row, lost) => ({
    application: row.name,
    replaced_by: lost ? row.replaced_by ?? null : null,
    error: String(row.error ?? '').split('\n')[0].slice(0, 300),
    failed_at: row.failed?.step ?? row.reached?.step ?? 'not recorded',
    whose: row.failed?.whose ?? 'not established',
    engine_runs: row.failed?.engine_runs ?? row.reached?.engine_runs ?? null,
    recorded_before: recordedBeforeFailure(row),
  });
  return [...(out.applications ?? []).filter((row) => row.error).map((row) => entry(row, false)), ...(out.lost_applications ?? []).map((row) => entry(row, true))];
}

const WHOSE = { rig: "the rig's own step", engine: "the engine's own step", 'not established': 'whose failure is not established' };
/** The lines that say where a row failed and what it had recorded. `row` is a row of the results, failed or lost. */
export function notScoredLines(row) {
  try {
    const lines = [];
    const failed = row.failed ?? row.reached;
    if (failed) lines.push(`- failed at "${failed.step}" (${WHOSE[row.failed?.whose ?? 'not established']}), after ${failed.engine_runs} runs of the engine on it`);
    const recorded = recordedBeforeFailure(row);
    const f = (x) => `${x.concealed} concealed, ${x.masked} masked, ${x.inconclusive} inconclusive, ${x.detected} detected of ${x.injected}`;
    const block = (label, b) => (b ? [`${label}: ${b.runs} runs, ${b.scenarios_changed_in_any_run} of ${b.scenarios} scenarios changed between identical copies, ${b.unstable} unstable${b.faults ? `; faults: ${f(b.faults)}` : ''}${b.planted ? `; planted: ${f(b.planted)}` : ''}${b.pairs_wrong === null ? '' : `; ${b.pairs_wrong} pairs wrong`}`] : []);
    const parts = [
      ...block('default configuration', recorded.default),
      ...block('rules accepted', recorded.with_rules),
      ...(recorded.unchanged_on_success_against_a_stand_in === null ? [] : [`${recorded.unchanged_on_success_against_a_stand_in} unchanged on success against a stand-in`]),
      ...(recorded.runs_with_rejected_credentials_not_stopped === null ? [] : [`${recorded.runs_with_rejected_credentials_not_stopped} runs with rejected credentials not stopped`]),
      ...(recorded.credentials_in_outputs === null ? [] : [`${recorded.credentials_in_outputs} credentials in outputs`]),
    ];
    lines.push(parts.length > 0 ? `- what it had recorded before that, which no criterion counts: ${parts.join('. ')}` : '- it had recorded nothing before that');
    lines.push(...withoutReportLines(row));
    const hard = Object.entries(recorded.counted_by_no_criterion);
    if (hard.length > 0) lines.push(`- NOT COUNTED, because the application has no complete result: ${hard.map(([id, count]) => `${id} would have counted ${count}`).join('; ')}`);
    return lines;
  } catch (error) {
    return [`- what it had recorded could not be read: ${String(error?.message ?? error).slice(0, 200)}`];
  }
}

/** The comparisons of an application in which the engine wrote no report, by step. Empty when there was none. */
export function withoutReportLines(row) {
  const list = row.comparisons_without_a_report ?? [];
  if (list.length === 0) return [];
  const by = {};
  for (const entry of list) by[`${entry.step}, exit ${entry.exit}`] = (by[`${entry.step}, exit ${entry.exit}`] ?? 0) + 1;
  return [`- comparisons in which the engine wrote no report (read as no report, never as the report of the run before): ${list.length} (${Object.entries(by).map(([what, n]) => `${what} ×${n}`).join('; ')})`];
}

/** What the rig's proxies did with Parity's requests on one application, in one line. */
export function proxyLine(row) {
  const side = (name) => {
    const p = row.proxy?.[name];
    if (!p) return `${name}: not recorded`;
    const routes = (part) => (part.times > 0 ? ` (${part.by_route.slice(0, 4).map((entry) => `${entry.route} ×${entry.times}`).join(', ')}${part.by_route.length > 4 ? ', …' : ''})` : '');
    return `${name}: ${p.requests} requests${p.connections === 'own' ? ', a connection for each' : ''}, ${p.sent_again.times} sent again${routes(p.sent_again)}, ${p.not_answered_by_the_application.times} not answered by the application${routes(p.not_answered_by_the_application)}`;
  };
  return `- the rig's proxy: ${side('baseline')}; ${side('candidate')}`;
}

/** What the proxies did over the whole round: totals, and every application where anything was sent again or went unanswered. */
export function proxyItems(out) {
  const rows = [...(out.applications ?? []), ...(out.lost_applications ?? [])].filter((row) => row.proxy);
  const by = rows.map((row) => ({
    application: row.name,
    connections: row.proxy.candidate?.connections ?? row.proxy.baseline?.connections ?? null,
    ...Object.fromEntries(['baseline', 'candidate'].map((name) => [name, row.proxy[name] ? { requests: row.proxy[name].requests, sent_again: row.proxy[name].sent_again.times, not_answered_by_the_application: row.proxy[name].not_answered_by_the_application.times } : null])),
  }));
  const total = (member) => by.reduce((n, row) => n + (row.baseline?.[member] ?? 0) + (row.candidate?.[member] ?? 0), 0);
  return { applications_recorded: rows.length, requests: total('requests'), sent_again: total('sent_again'), not_answered_by_the_application: total('not_answered_by_the_application'), by_application: by };
}

/** The five things the owner asked for beside the criteria. `round1` is round 1's results, when they are at hand. */
export function ownerItems(out, round1 = null) {
  const done = out.applications.filter((a) => !a.error);
  const figures = (f) => ({ injected: f.injected, detected: f.detected, masked: f.masked, inconclusive: f.inconclusive, concealed: f.concealed });
  const rules = done.map((a) => ({
    application: a.name,
    proposed_in_the_first_run: a.default.proposals.length,
    by_kind: count(a.default.proposals.map((p) => p.kind)),
    proposed_and_accepted_over_all_passes: a.rules.accepted,
    accept_commands: a.rules.accept_commands,
    still_proposed_after_accepting: a.with_rules.proposals.length,
  }));
  const regressions = done.map((a) => ({ application: a.name, default: figures(a.default.faults), after_rules: figures(a.with_rules.faults), planted_at_and_beside_rules: figures(a.with_rules.planted) }));
  const coverageOf = (applications) => applications.filter((a) => !a.error).map((a) => ({
    application: a.name,
    description_served: a.onboarding.served_description,
    reads_in_the_reference: a.onboarding.reference_read_operations,
    reads_answered_successfully: a.default.read_operations_reached_on_success,
    reads_answered_successfully_after_rules: a.with_rules.read_operations_reached_on_success,
  }));
  const overall = (rows) => {
    const described = rows.filter((row) => row.description_served && row.reads_in_the_reference);
    return { applications_with_a_description: described.length, reads_answered_successfully: described.reduce((n, row) => n + row.reads_answered_successfully, 0), reads_in_the_reference: described.reduce((n, row) => n + row.reads_in_the_reference, 0) };
  };
  const coverage = coverageOf(out.applications);
  const configuration = done.map((a) => ({ application: a.name, commands: a.onboarding.commands.length, lines_by_hand: a.onboarding.lines_by_hand, of_which_state_reset: a.onboarding.state_reset?.lines ?? 0, rules_reviewed: a.rules.accepted, accept_commands: a.rules.accept_commands, notes: a.onboarding.notes ?? [] }));
  return {
    rules_proposed: { in_the_first_run: rules.reduce((n, r) => n + r.proposed_in_the_first_run, 0), proposed_and_accepted_over_all_passes: rules.reduce((n, r) => n + r.proposed_and_accepted_over_all_passes, 0), by_application: rules },
    regressions_masked_or_inconclusive: { default: add(regressions.map((r) => r.default)), after_rules: add(regressions.map((r) => r.after_rules)), planted_at_and_beside_rules: add(regressions.map((r) => r.planted_at_and_beside_rules)), by_application: regressions },
    successful_path_coverage: {
      ...overall(coverage),
      by_application: coverage,
      round_1: round1 ? { ...overall(coverageOf(round1.applications)), by_application: coverageOf(round1.applications).filter((row) => row.description_served), note: 'Round 1 measured another set of applications. Its figure is given for reference and is not comparable: a difference between the two is not a gain or a loss.' } : null,
    },
    manual_configuration: { ...add(configuration.map(({ commands, lines_by_hand, of_which_state_reset, rules_reviewed, accept_commands }) => ({ commands, lines_by_hand, of_which_state_reset, rules_reviewed, accept_commands }))), by_application: configuration },
    failures_by_capability: failuresByCapability(out),
    not_scored: notScored(out),
    not_measured: notMeasured(out.applications),
    state: stateItems(out),
    proxy: proxyItems(out),
    rig_requests_sent_again: [...(out.applications ?? []), ...(out.lost_applications ?? [])].filter((row) => row.rig_requests_sent_again?.length).map((row) => ({ application: row.name, requests: row.rig_requests_sent_again })),
  };
}

/** The same, as the lines printed after the criteria. */
export function ownerLines(items, out) {
  const lines = [];
  const pct = (n, d) => (d ? `${((100 * n) / d).toFixed(1)}%` : 'n/a');
  const f = (x) => `${x.masked} masked, ${x.inconclusive} inconclusive, ${x.concealed} concealed, ${x.detected} detected, of ${x.injected}`;
  lines.push('', '## Beside the criteria', '');
  if (out.continues) lines.push(`- CONTINUES an earlier pass of this round: ${out.continues.file} (sha256 ${out.continues.sha256}). Its rows are carried as they were written; nothing that had been started was run again.${out.working_directory_set_aside ? ` Its working directory was set aside, not deleted: ${out.working_directory_set_aside}` : ''}`);
  for (const s of out.substitutions ?? []) lines.push(`- REPLACED: ${s.lost} by ${s.replaced_by} (reserve ${s.reserve_number})${s.passed_over?.length ? `; passed over: ${s.passed_over.map((p) => `${p.name} (${p.because})`).join('; ')}` : ''}`);
  for (const d of out.protocol_deviations ?? []) lines.push(`- ${deviationLine(d)}`);
  for (const a of out.lost_applications ?? []) {
    lines.push(`- LOST: ${a.name}, replaced by ${a.replaced_by}: ${String(a.error).split('\n')[0].slice(0, 200)}`);
    for (const line of notScoredLines(a)) lines.push(`  ${line}`);
  }
  for (const a of (out.applications ?? []).filter((row) => row.error)) {
    lines.push(`- NOT SCORED: ${a.name} has no complete result and stays among the applications as a failure: ${String(a.error).split('\n')[0].slice(0, 200)}`);
    for (const line of notScoredLines(a)) lines.push(`  ${line}`);
  }
  if (items.proxy?.applications_recorded > 0) {
    const p = items.proxy;
    lines.push(`- The rig's proxy passed on ${p.requests} requests of Parity's. Sent again after a connection it was reusing failed before any answer (reads only): ${p.sent_again}. Not answered by the application, and passed on as 502 or a cut connection: ${p.not_answered_by_the_application}.${p.sent_again + p.not_answered_by_the_application === 0 ? ' Nothing but passing on.' : ''}`);
    for (const a of [...(out.applications ?? []), ...(out.lost_applications ?? [])].filter((row) => row.proxy && ['baseline', 'candidate'].some((name) => (row.proxy[name]?.sent_again.times ?? 0) + (row.proxy[name]?.not_answered_by_the_application.times ?? 0) > 0))) lines.push(`  ${proxyLine(a).replace(/^- the rig's proxy: /, `- ${a.name}: `)}`);
  }
  for (const line of notMeasuredLines(items.not_measured)) lines.push(line);
  const between = out.rig_between_passes;
  if (between && (between.files_that_differ === null || between.files_that_differ.length > 0)) {
    lines.push(between.files_that_differ === null
      ? `- THE RIG of the pass this one continues ${between.earlier_revision ? `(revision ${between.earlier_revision}) cannot be compared with this one (${between.revision}): that revision is not in this checkout` : 'is not on record: the earlier pass recorded no revision'}. The rows carried over are scored by the rig as it is now.`
      : `- THE RIG CHANGED between the passes${between.allowed_by_the_operator ? ' (allowed by the operator)' : ''}: ${between.files_that_differ.join(', ')} differ between ${between.earlier_revision} and ${between.revision}. The rows carried over were measured by the earlier rig and are scored by this one.`);
  }
  if (items.state) {
    const st = items.state;
    lines.push(`- State (ENGINE_QUALITY.md §10): ${st.applications_with_a_reset} of ${st.by_application.length} applications have a state.reset configuration, ${st.state_reset_lines} lines and ${st.state_reset_commands} commands in all, counted as written and run by hand. ${st.by_application.map((row) => `${row.application}: reset configuration: ${row.state_reset_lines} lines`).join('; ')}. The state-drift experiment, the identical runs again with nothing restored, was run on ${st.drift_experiments_run}: ${st.scenarios_differing_without_resets} scenarios gave another outcome from run to run, ${st.scenarios_drifted} of them drift and ${st.scenarios_unexplained_without_reset} unexplained without reset (reported here, beside H4, and counted by no criterion).`);
    for (const row of st.by_application.filter((entry) => !entry.state_reset)) lines.push(`  - ${row.application}: no state.reset: ${row.no_state_reset ?? 'no reason on record'}`);
    const HEAD = '- state drift (beside H4, counted by no criterion): ';
    for (const a of out.applications ?? []) if (a.state_drift) for (const line of driftLines(a).filter((entry) => !entry.startsWith('- reset configuration:'))) lines.push(`  ${line.startsWith(HEAD) ? `- ${a.name}: ${line.slice(HEAD.length)}` : line.startsWith('- ') ? `- ${a.name}: ${line.slice(2)}` : line}`);
    // An application that completed and has no experiment on record at all.
    for (const a of (out.applications ?? []).filter((row) => !row.error && !row.state_drift)) lines.push(`  - ${a.name}: the experiment was not run: ${st.by_application.find((row) => row.application === a.name)?.drift_not_run}`);
  }
  for (const entry of items.rig_requests_sent_again ?? []) lines.push(`- the rig sent requests of its own again: ${entry.application}: ${entry.requests.slice(0, 8).map((r) => `${r.request} after ${r.after} ×${r.times}`).join('; ')}${entry.requests.length > 8 ? `; and ${entry.requests.length - 8} more` : ''}`);
  for (const a of out.applications) for (const r of a.rig_retries ?? []) lines.push(`- the rig ran a step again: ${a.name}, ${r.step}, attempt ${r.attempt}: ${r.error}`);
  for (const a of out.applications) for (const note of a.start_notes ?? []) lines.push(`- while ${a.name} was started: ${note}`);
  lines.push(`- Rules proposed: ${items.rules_proposed.in_the_first_run} in the first default runs, ${items.rules_proposed.proposed_and_accepted_over_all_passes} proposed and accepted over all passes. ${items.rules_proposed.by_application.map((r) => `${r.application}: ${r.proposed_in_the_first_run} (${Object.entries(r.by_kind).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}), ${r.proposed_and_accepted_over_all_passes} accepted in ${r.accept_commands} commands, ${r.still_proposed_after_accepting} still proposed afterwards`).join('; ')}`);
  const m = items.regressions_masked_or_inconclusive;
  lines.push(`- Injected regressions that remained masked or inconclusive, default configuration: ${f(m.default)}. ${m.by_application.map((r) => `${r.application}: ${f(r.default)}`).join('; ')}`);
  lines.push(`- The same faults after the proposed rules were accepted: ${f(m.after_rules)}. ${m.by_application.map((r) => `${r.application}: ${f(r.after_rules)}`).join('; ')}`);
  lines.push(`- Faults planted at and beside the rules: ${f(m.planted_at_and_beside_rules)}. ${m.by_application.map((r) => `${r.application}: ${f(r.planted_at_and_beside_rules)}`).join('; ')}`);
  const c = items.successful_path_coverage;
  lines.push(`- Successful-path coverage: ${c.reads_answered_successfully} of ${c.reads_in_the_reference} read operations of the reference descriptions answered successfully (${pct(c.reads_answered_successfully, c.reads_in_the_reference)}), over ${c.applications_with_a_description} applications that serve one. ${c.by_application.map((r) => (r.description_served ? `${r.application}: ${r.reads_answered_successfully} of ${r.reads_in_the_reference} (${r.reads_answered_successfully_after_rules} after the rules)` : `${r.application}: no description served`)).join('; ')}`);
  if (c.round_1) lines.push(`  Round 1: ${c.round_1.reads_answered_successfully} of ${c.round_1.reads_in_the_reference} (${pct(c.round_1.reads_answered_successfully, c.round_1.reads_in_the_reference)}) over ${c.round_1.applications_with_a_description} applications (${c.round_1.by_application.map((r) => `${r.application} ${r.reads_answered_successfully} of ${r.reads_in_the_reference}`).join(', ')}). ${c.round_1.note}`);
  const g = items.manual_configuration;
  lines.push(`- Manual configuration: ${g.commands ?? 0} commands and ${g.lines_by_hand ?? 0} hand-written lines (${g.of_which_state_reset ?? 0} of the lines reset configuration) over ${g.by_application.length} applications; ${g.rules_reviewed ?? 0} rules to review, accepted in ${g.accept_commands ?? 0} commands. ${g.by_application.map((r) => `${r.application}: ${r.commands} commands, ${r.lines_by_hand} lines${r.of_which_state_reset ? ` (reset configuration: ${r.of_which_state_reset} lines)` : ''}, ${r.rules_reviewed} rules`).join('; ')}`);
  if (items.failures_by_capability.length === 0) lines.push((items.not_measured ?? []).length === 0 ? '- Every criterion is met: no capability is named for disabling.' : `- No criterion is counted as missed, and ${[...new Set(items.not_measured.map((entry) => entry.criterion))].join(', ')} ${new Set(items.not_measured.map((entry) => entry.criterion)).size === 1 ? 'was' : 'were'} not measured (above): that is not every criterion met.`);
  for (const failure of items.failures_by_capability) {
    lines.push(`- ${failure.criterion} is not met. What produced the failures:`);
    if (failure.causes.length === 0) lines.push('  - nothing could be attributed from what was recorded');
    for (const cause of failure.causes) lines.push(`  - ${cause.failures} × ${cause.capability} (${Object.entries(cause.by_application).map(([name, n]) => `${name} ${n}`).join(', ')})${cause.examples.length ? `. E.g. ${cause.examples.slice(0, 3).join(' | ')}` : ''}`);
  }
  return lines;
}
