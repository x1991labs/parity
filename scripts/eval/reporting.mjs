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
// failed, or that was lost and replaced, had recorded before that; and what the rig's proxy
// did with Parity's requests besides passing them on.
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
  const configuration = done.map((a) => ({ application: a.name, commands: a.onboarding.commands.length, lines_by_hand: a.onboarding.lines_by_hand, rules_reviewed: a.rules.accepted, accept_commands: a.rules.accept_commands, notes: a.onboarding.notes ?? [] }));
  return {
    rules_proposed: { in_the_first_run: rules.reduce((n, r) => n + r.proposed_in_the_first_run, 0), proposed_and_accepted_over_all_passes: rules.reduce((n, r) => n + r.proposed_and_accepted_over_all_passes, 0), by_application: rules },
    regressions_masked_or_inconclusive: { default: add(regressions.map((r) => r.default)), after_rules: add(regressions.map((r) => r.after_rules)), planted_at_and_beside_rules: add(regressions.map((r) => r.planted_at_and_beside_rules)), by_application: regressions },
    successful_path_coverage: {
      ...overall(coverage),
      by_application: coverage,
      round_1: round1 ? { ...overall(coverageOf(round1.applications)), by_application: coverageOf(round1.applications).filter((row) => row.description_served), note: 'Round 1 measured another set of applications. Its figure is given for reference and is not comparable: a difference between the two is not a gain or a loss.' } : null,
    },
    manual_configuration: { ...add(configuration.map(({ commands, lines_by_hand, rules_reviewed, accept_commands }) => ({ commands, lines_by_hand, rules_reviewed, accept_commands }))), by_application: configuration },
    failures_by_capability: failuresByCapability(out),
    not_scored: notScored(out),
    proxy: proxyItems(out),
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
  lines.push(`- Manual configuration: ${g.commands ?? 0} commands and ${g.lines_by_hand ?? 0} hand-written lines over ${g.by_application.length} applications; ${g.rules_reviewed ?? 0} rules to review, accepted in ${g.accept_commands ?? 0} commands. ${g.by_application.map((r) => `${r.application}: ${r.commands} commands, ${r.lines_by_hand} lines, ${r.rules_reviewed} rules`).join('; ')}`);
  if (items.failures_by_capability.length === 0) lines.push('- Every criterion is met: no capability is named for disabling.');
  for (const failure of items.failures_by_capability) {
    lines.push(`- ${failure.criterion} is not met. What produced the failures:`);
    if (failure.causes.length === 0) lines.push('  - nothing could be attributed from what was recorded');
    for (const cause of failure.causes) lines.push(`  - ${cause.failures} × ${cause.capability} (${Object.entries(cause.by_application).map(([name, n]) => `${name} ${n}`).join(', ')})${cause.examples.length ? `. E.g. ${cause.examples.slice(0, 3).join(' | ')}` : ''}`);
  }
  return lines;
}
