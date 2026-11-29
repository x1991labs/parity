// One case through both binaries, and many cases at a time.
//
// A case is run in two stages. First both binaries run it K times, the properties are judged
// and the two observations are compared. A difference that chance could have made between two
// equal binaries is then only a suspicion (see differential.mjs). Where a suspicion says the
// new binary is worse, the case is run further: both binaries, the blocks those suspicions are
// in, against installations neither has met, up to `confirm` more runs in three looks (a sixth
// of them, then a third, then the rest: 5, 10 and 15 of 30). A suspicion counts when the
// further runs so far, taken alone, show the same thing beyond chance. The first look is
// small, and what it cannot tell gets a second; after that a suspicion gets the third look
// while the runs still point its way, and is listed as not established when they stop doing so
// or when the third look still cannot tell. Where the new binary looked better within chance,
// that is listed and not run further.
import { about, compare, entriesOf } from './differential.mjs';
import { describe, makeCase } from './generate.mjs';
import { judge } from './oracles.mjs';
import { observe } from './runner.mjs';

/** The looks a suspected case is run further in, as parts of `confirm`: 5, 10 and 15 runs of 30. */
export const LOOKS = [1 / 6, 1 / 3, 1 / 2];
// A suspicion is given up when the further runs make it this likely or likelier that two equal binaries differ as much.
export const FUTILE = 0.25;

/** What is kept of an observation once it has been judged: no logs, no bodies. */
function reduce(observation, judged) {
  return {
    setup: observation.setup.error,
    setup_spoiled: Boolean(observation.setup.machine),
    setup_repeated: Boolean(observation.setup.retried),
    harness: observation.harnessError,
    accepted: observation.accepted.length,
    rules_error: observation.rulesError,
    planted: observation.planted ?? [],
    runs: observation.runs.map((r) => ({
      phase: r.phase, index: r.index, exit: r.exit, ms: r.ms, retried: r.retried, ...(r.first ? { repeated_for: r.first.why, sign_of_the_machine: r.first.machine } : {}),
      spoiled: r.spoiled, ...(r.spoiledBy ? { spoiled_by: r.spoiledBy } : {}), ...(r.trouble ? { trouble: r.trouble } : {}), noReport: r.noReport, stopped: Boolean(r.report?.stopped),
      requests: { baseline: r.log.baseline.length, candidate: r.log.candidate.length }, faults_applied: r.applied.length,
      outcomes: (r.report?.scenarios ?? []).reduce((tally, s) => { const key = `${s.string}${s.matched ? ` (${s.matched})` : ''}`; return { ...tally, [key]: (tally[key] ?? 0) + 1 }; }, {}),
    })),
    properties: judged ? Object.fromEntries(Object.entries(judged).map(([name, v]) => [name, v.applies ? { applies: true, checked: v.checked, violations: v.violations, listed: v.listed, ...(v.summary ? { fault: Object.fromEntries(Object.entries(v.summary).map(([phase, s]) => [phase, { verdicts: s.verdicts, worst: s.worst, at: s.applied ? `${s.applied.op} ${s.applied.path}` : null }])) } : {}) } : { applies: false }])) : undefined,
  };
}

function incomplete(observation, judged) {
  const faults = Object.values(judged?.['P-fault']?.summary ?? {});
  return Boolean(observation.harnessError || observation.setup.machine || observation.runs.some((run) => run.spoiled)
    || faults.some((block) => block.verdicts.includes('ambiguous request attribution')));
}

/** The blocks a suspected case is run further in: those its suspicions are about, and what those need beside them. */
export function furtherBlocks(testCase, suspicions, runs) {
  const { kind } = testCase.relation;
  const sizes = { control: 0, default: 0, rules: 0, 'rules-control': 0 };
  const want = (block, n) => { sizes[block] = Math.max(sizes[block], n); };
  // The block on identical copies that the rules are proposed from, and that a fault is judged against.
  const base = kind === 'fault' ? 'control' : 'default';
  for (const f of suspicions) {
    const block = f.block ?? 'default';
    if (block === 'rules' || block === 'rules-control') {
      want(base, 1);
      // The last run after an acceptance is the first of the block on identical copies under the rules.
      if (kind === 'fault' && (block === 'rules-control' || f.ordering === 'fault')) want('rules-control', runs - 1);
      if (block === 'rules') want('rules', runs);
    } else {
      want(block, runs);
      // What a run made of the fault is judged against the runs without it; a scenario's own outcome in the runs with it is not.
      if (kind === 'fault' && f.ordering === 'fault') want('control', runs);
    }
  }
  return sizes;
}

/** Two observations of one binary on one case as one: the runs of both, what either issued, what either disclosed. */
function pool(earlier, later) {
  if (!earlier) return later;
  const issued = {};
  for (const env of ['baseline', 'candidate']) {
    issued[env] = {};
    for (const name of unique([...Object.keys(earlier.issued?.[env] ?? {}), ...Object.keys(later.issued?.[env] ?? {})])) issued[env][name] = unique([...(earlier.issued?.[env]?.[name] ?? []), ...(later.issued?.[env]?.[name] ?? [])]);
  }
  // A secret found in both: in so many searches of the place, of so many, together.
  const secrets = new Map();
  for (const found of [...earlier.secrets, ...later.secrets]) {
    const key = `${found.class}\u0001${found.where}\u0001${found.variant}`;
    const kept = secrets.get(key);
    secrets.set(key, kept ? { ...kept, occurrences: Math.max(kept.occurrences, found.occurrences), seen: kept.seen + found.seen } : { ...found });
  }
  const searched = { ...(earlier.searched ?? {}) };
  for (const [where, times] of Object.entries(later.searched ?? {})) searched[where] = (searched[where] ?? 0) + times;
  for (const found of secrets.values()) found.of = searched[found.where] ?? found.of;
  return { ...later, harnessError: earlier.harnessError ?? later.harnessError, setup: earlier.setup.error ? earlier.setup : later.setup, runs: [...earlier.runs, ...later.runs], accepted: unique([...earlier.accepted, ...later.accepted]), secrets: [...secrets.values()], searched, issued };
}
const unique = (list) => [...new Set(list)];

/**
 * Runs one case with the old and the new binary and judges it. With one binary for both, it is
 * run once. `confirm` is how many further runs a suspicion gets at a time (0: none, and what
 * is suspected stays that).
 */
export async function runCase(testCase, { old, new: newer, runs, ruleRuns, confirm = 0, scratch, portBudget, probe, pause }) {
  const started = Date.now();
  const same = old === newer;
  const options = { runs, ruleRuns, scratch, portBudget, probe, pause };
  // The two binaries run the case at the same time, each against servers of its own.
  const [first, second] = same ? Array(2).fill(await observe(testCase, old, 'old', options)) : await Promise.all([observe(testCase, old, 'old', options), observe(testCase, newer, 'new', options)]);
  const [judgedOld, judgedNew] = [judge(testCase, first), same ? null : judge(testCase, second)];
  let findings = same ? [] : compare(testCase, first, second, judgedOld, judgedNew);
  let further = null;

  const suspicions = new Map(findings.filter((f) => f.status === 'suspected' && f.direction === 'worse').map((f) => [about(f), f]));
  if (suspicions.size > 0 && confirm > 0) {
    const settled = new Map();
    const ran = { control: 0, default: 0, rules: 0, 'rules-control': 0 };
    let confirmationIncomplete = false;
    let [pooledOld, pooledNew] = [null, null];
    let made = 0;
    for (const [look, share] of LOOKS.entries()) {
      if (suspicions.size === 0) break;
      const n = Math.max(1, Math.round(confirm * share));
      // Each look runs the blocks of the suspicions that are still open.
      const blocks = furtherBlocks(testCase, [...suspicions.values()], n);
      for (const name of Object.keys(ran)) ran[name] += blocks[name];
      const more = { ...options, blocks, from: runs + made };
      const [furtherOld, furtherNew] = await Promise.all([observe(testCase, old, `old-further-${look + 1}`, more), observe(testCase, newer, `new-further-${look + 1}`, more)]);
      pooledOld = pool(pooledOld, furtherOld);
      pooledNew = pool(pooledNew, furtherNew);
      made += n;
      // Confirmation with missing observations cannot establish or clear a suspicion.
      const oldJudgment = judge(testCase, pooledOld);
      const newJudgment = judge(testCase, pooledNew);
      confirmationIncomplete = Boolean(incomplete(pooledOld, oldJudgment) || incomplete(pooledNew, newJudgment)
        || pooledOld.setup.error || pooledNew.setup.error);
      if (confirmationIncomplete) break;
      const fresh = new Map(compare(testCase, pooledOld, pooledNew, oldJudgment, newJudgment).map((f) => [about(f), f]));
      const said = (f) => (f ? `in ${made} further runs: ${f.detail}` : `${made} further runs show no such difference`);
      const last = look === LOOKS.length - 1;
      for (const [key, suspicion] of [...suspicions]) {
        const f = fresh.get(key);
        if (f?.status === 'counted') settled.set(key, { ...f, detail: `${f.detail} (established by ${made} further runs)` });
        // The first look is small: what it does not show may still be there. From the second on, a suspicion the runs no longer point to is given up.
        else if (last || (look > 0 && (!f || f.p > FUTILE))) settled.set(key, { ...suspicion, status: 'unconfirmed', detail: `${suspicion.detail}. Not established: ${said(f)}` });
        else continue;
        suspicions.delete(key);
      }
      // Only what was suspected is looked for in the further runs: every further comparison is one more for chance to win.
    }
    findings = [...findings.filter((f) => !settled.has(about(f))), ...settled.values()];
    further = {
      runs_each: made, blocks: ran,
      old: reduce(pooledOld, null).runs, new: reduce(pooledNew, null).runs,
      old_error: pooledOld.harnessError ?? pooledOld.setup.error,
      new_error: pooledNew.harnessError ?? pooledNew.setup.error,
      incomplete: confirmationIncomplete,
    };
  }

  const reducedOld = reduce(first, judgedOld);
  return {
    id: testCase.id, seed: testCase.seed, focus: testCase.focus, pins: testCase.pins, dims: testCase.dims, described: describe(testCase.dims), same,
    incomplete: first.runs.length + second.runs.length === 0 || incomplete(first, judgedOld)
      || incomplete(second, judgedNew) || Boolean(further?.incomplete),
    seconds: Number(((Date.now() - started) / 1000).toFixed(1)),
    old: reducedOld, new: same ? reducedOld : reduce(second, judgedNew), differential: entriesOf(findings), ...(further ? { further } : {}),
  };
}

/** Runs the cases `ids` of `seed`, `jobs` at a time. `progress(result, done, total)` is called as each finishes. */
export async function runAll({ seed, ids, pins = {}, jobs = 4, progress = () => {}, ...options }) {
  const results = [];
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < ids.length) {
      const id = ids[next++];
      const result = await runCase(makeCase(seed, id, pins), options);
      results.push(result);
      done += 1;
      progress(result, done, ids.length);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(jobs, ids.length)) }, worker));
  return results.sort((a, b) => a.id - b.id);
}
