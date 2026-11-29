// The conduct of a round that is not measurement: keeping every file that was written, and
// carrying an earlier, incomplete pass over into the pass that runs its replacement.
//
// ENGINE_QUALITY.md §4: one pass; an application the rig could not set up is replaced by the
// next on the reserve list and the replacement is recorded; everything is kept. Nothing here
// touches a figure: rows are carried as they were written. What is refused here is what could
// not be undone afterwards: a second run of an application, whether asked for or by starting
// a stopped round again from nothing, and the replacement of an application the engine
// failed on.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** `file`, or the same name with `-2`, `-3`, … before its extensions when that is taken. Nothing is overwritten. */
export function fresh(file, exists = existsSync) {
  if (!exists(file)) return file;
  const dir = path.dirname(file);
  const base = path.basename(file);
  const dot = base.indexOf('.');
  const [stem, rest] = dot < 0 ? [base, ''] : [base.slice(0, dot), base.slice(dot)];
  for (let n = 2; ; n++) {
    const candidate = path.join(dir, `${stem}-${n}${rest}`);
    if (!exists(candidate)) return candidate;
  }
}

/** The step of the rig's own a row can fail at: the rig's requests to the application, and its own files. */
export const RIG_STEPS = ['start()', 'credentials()', "the rig's proxies", 'reference()', 'state.reset configuration', 'truth()', 'keeping the first reports'];

/**
 * How far the run of an application got, from what its row records: the step it failed or was
 * stopped at, how often the engine had been run on it, and whose the failure was (`rig`,
 * `engine`, or `not established`). A row written before steps were recorded says only what it
 * holds: the engine had run if there is anything of a block or of onboarding in it.
 */
export function failureOf(row) {
  const reached = row.failed ?? row.reached ?? null;
  return {
    step: reached?.step ?? 'not recorded',
    engine_runs: reached?.engine_runs ?? null,
    engine_ran: reached ? reached.engine_runs > 0 : Boolean(row.onboarding || row.default || row.with_rules),
    whose: row.failed?.whose ?? 'not established',
  };
}

/**
 * Whether an application that did not complete may be replaced from the reserve list without
 * departing from the protocol. ENGINE_QUALITY.md §4: "Rig failures are not results. An
 * application the rig could not set up is replaced by the next on a reserve list". So: when the
 * engine was never run on it, or when the step that failed was the rig's own. An application
 * the engine failed on, or one that was stopped while the engine was at work on it, is a
 * result: replacing it and scoring the six without it would drop a difficult case.
 */
export function replaceable(row) {
  const failure = failureOf(row);
  return !failure.engine_ran || failure.whose === 'rig';
}
const firstLine = (error) => String(error ?? '').split('\n')[0].slice(0, 200);
/** Why a replacement is a departure from the protocol, in one sentence. */
export const afterTheEngineRan = (row) => {
  const failure = failureOf(row);
  return `the engine had been run on it${failure.engine_runs === null ? '' : ` ${failure.engine_runs} times`}, and it ${row.error ? 'failed' : 'was stopped'} at "${failure.step}" (${failure.whose === 'engine' ? "the engine's own step" : "not established to be the rig's failure"})${row.error ? `: ${firstLine(row.error)}` : ''}`;
};

/**
 * The applications a pass left in the working directory of a round (`file`: its
 * `results.json`) that the pass about to run does not account for: every row of that file,
 * lost applications included, must be a row of the pass being continued (`earlier`, its
 * results, or null). An application that was started is on the record there from before its
 * start; one that is not accounted for would be run a second time.
 *
 * Returns the rows not accounted for. Throws when the file is there and cannot be read: a
 * pass was stopped in a way that needs a person to look.
 */
export function leftBehind(file, earlier, { exists = existsSync, read = (name) => readFileSync(name, 'utf8') } = {}) {
  if (!exists(file)) return [];
  let left;
  try {
    left = JSON.parse(read(file));
  } catch (error) {
    throw new Error(`${file} is there and cannot be read (${error?.message ?? error}): a pass of this round was stopped. Look at the working directory by hand before anything is run; nothing was started`);
  }
  const key = (row) => `${row.name} ${row.started_at ?? ''}`;
  const known = new Set([...(earlier?.applications ?? []), ...(earlier?.lost_applications ?? [])].map(key));
  return [...(left.applications ?? []), ...(left.lost_applications ?? [])].filter((row) => !known.has(key(row)));
}
/** The refusal for `leftBehind`'s rows, saying what to run instead. */
export const refusal = (rows, file, round) => new Error(`the working directory of round ${round} holds a pass that this one does not continue: ${rows.map((row) => `${row.name} (${row.finished_at ? (row.error ? 'failed' : 'completed') : 'started, not finished'})`).join(', ')}. An application is run once, and its first run is the measurement. To run only what that pass never started: --continue ${file}`);

/**
 * What an earlier pass leaves to the pass that continues it.
 *
 * `earlier` is the results of the earlier pass, `substitutions` the record of the reserves
 * taken (`[{ lost, replaced_by, … }]`) and `running` the names about to be run. Returns the
 * rows that still count (`kept`, in their order) and the rows of the applications that were
 * replaced (`lost`, kept in the results under their own heading, never deleted).
 *
 * Refused, because each would be a second run of an exposed application or the silent removal
 * of a result:
 * - running an application that already has a row, whatever became of it;
 * - replacing an application that completed;
 * - replacing an application the earlier pass never started;
 * - replacing an application after the engine had run on it, unless the step that failed was
 *   the rig's own (`replaceable`) or the record of the replacement says that the operator
 *   allowed it as a deviation (`after_the_engine_ran`, written by `planPass`).
 *
 * A row that was started and never finished (the rig was stopped) is marked as such, with the
 * step it had reached: it is not run again.
 */
export function carryOver(earlier, substitutions, running) {
  const rows = earlier?.applications ?? [];
  const named = new Set(rows.map((row) => row.name));
  const again = running.filter((name) => named.has(name));
  if (again.length > 0) throw new Error(`${again.join(', ')} already ran in the earlier pass: an application is run once, and its first run is the measurement`);
  const replaced = new Map(substitutions.map((entry) => [entry.lost, entry]));
  const kept = [];
  const lost = [];
  for (const row of rows) {
    const complete = !row.error && Boolean(row.secrets);
    const marked = complete || row.error ? row : { ...row, error: interrupted(row) };
    if (!replaced.has(row.name)) { kept.push(marked); continue; }
    if (complete) throw new Error(`${row.name} completed in the earlier pass: a completed application is not replaced`);
    const entry = replaced.get(row.name);
    if (!replaceable(row) && !entry.after_the_engine_ran) throw new Error(`${row.name} is not replaced: ${afterTheEngineRan(row)}. ENGINE_QUALITY.md §4 replaces an application the rig could not set up; one the engine failed on is a result, and stays among the six as a failure`);
    lost.push({ ...marked, replaced_by: entry.replaced_by });
  }
  // A reserve taken before the round started has no row to carry; one taken after it must have.
  const earlierLost = new Set((earlier?.substitutions ?? []).map((entry) => entry.lost));
  for (const name of replaced.keys()) {
    if (!named.has(name) && !earlierLost.has(name)) throw new Error(`${name} is not in the earlier pass and was not replaced before it: there is nothing to continue for it`);
  }
  return { kept, lost: [...(earlier?.lost_applications ?? []), ...lost] };
}
/** What is written into the row of an application the rig was stopped on. */
function interrupted(row) {
  const failure = failureOf(row);
  if (!row.reached) return 'interrupted: the rig stopped while this application was being run; it was exposed to the engine and is not run again';
  return `interrupted: the rig stopped while this application was being run (at "${failure.step}", ${failure.engine_ran ? `after ${failure.engine_runs} runs of the engine); it was exposed to the engine and is not run again` : 'before the engine was run on it); it is not run again in this round'}`;
}

/** The rule a replacement after the engine ran departs from. */
export const REPLACEMENT_RULE = 'an application is replaced only when the rig could not set it up (ENGINE_QUALITY.md §4)';
/** The rule a reserve named by the operator departs from when it is not the one the list gives. */
export const RESERVE_RULE = 'a lost application is replaced by the first entry of the reserve list that keeps the selection rules (SELECTION.md, "The reserve list, in order")';
/** A departure from the protocol as it is printed, by the runner before it starts and in the report after. */
export const deviationLine = (deviation) => `PROTOCOL DEVIATION: ${deviation.rule === REPLACEMENT_RULE ? 'replacement rule' : deviation.rule === RESERVE_RULE ? 'reserve rule' : 'selection rule'} not kept: ${deviation.rule} (${deviation.because})`;

/**
 * What a pass of round 2 runs, decided before anything is started.
 *
 * `lost` are the `--reserve` values of this invocation, `earlier` the results of the pass it
 * continues (or null), `existing` the results files the round already has, `working` the
 * `results.json` of the round's working directory, `allowed` the applications the operator
 * said may be replaced although the engine ran on them (`--although-the-engine-ran`), and
 * `substitute` and `rulesBroken` the functions of the targets file. Returns the targets to
 * run, the record of every replacement (those of the earlier pass as they were written, then
 * the new ones) and every departure from the protocol to report: the selection rules the six
 * no longer keep, each application replaced after the engine had run on it, and each reserve
 * the operator named in place of the one the reserve list gives.
 *
 * Refused: a second pass over a round that has results, or whose working directory holds a
 * pass that was stopped, unless it continues them; a continuation with nothing left to run;
 * the replacement of an application the engine failed on, unless the operator allows it by
 * name, and then it is a deviation on the record.
 */
export function planPass({ lost, earlier, existing, substitute, rulesBroken, working = null, allowed = [], leftBehindIn = leftBehind }) {
  if (earlier && earlier.round !== 2) throw new Error('the file to continue is not a results file of round 2');
  if (existing.length > 0 && !earlier) throw new Error(`round 2 already has results (${existing.join(', ')}). A round is one pass and an application's first run is the measurement. To run the replacement of a lost application: --reserve <name> --continue tests/acceptance/round-2/${existing.at(-1)}`);
  if (working) {
    const unaccounted = leftBehindIn(working, earlier);
    if (unaccounted.length > 0) throw refusal(unaccounted, working, 2);
  }
  // A reserve taken in the earlier pass stays taken: the six of this pass start from there.
  const before = (earlier?.substitutions ?? []).map((entry) => `${entry.lost}=${entry.replaced_by}`);
  const { six, record } = substitute([...before, ...lost]);
  const rows = new Map((earlier?.applications ?? []).map((row) => [row.name, row]));
  const permitted = new Set(allowed);
  const fresh = record.slice(before.length).map((entry) => {
    const row = rows.get(entry.lost);
    const complete = row && !row.error && Boolean(row.secrets);
    if (!row || complete || replaceable(row)) return entry;
    if (!permitted.has(entry.lost)) throw new Error(`${entry.lost} is not replaced: ${afterTheEngineRan(row)}. ENGINE_QUALITY.md §4 replaces an application the rig could not set up; one the engine failed on is a result, and stays among the six as a failure. To replace it all the same, recorded and printed as a protocol deviation: --although-the-engine-ran ${entry.lost}`);
    permitted.delete(entry.lost);
    return { ...entry, after_the_engine_ran: { ...failureOf(row), allowed_by_the_operator: true, because: afterTheEngineRan(row) } };
  });
  const unused = [...permitted].filter((name) => !fresh.some((entry) => entry.lost === name && entry.after_the_engine_ran));
  if (unused.length > 0) throw new Error(`--although-the-engine-ran ${unused.join(', ')}: not an application this pass replaces after the engine ran on it`);
  const substitutions = [...(earlier?.substitutions ?? []), ...fresh];
  const deviations = [
    ...rulesBroken(six).map((rule) => ({ rule, because: substitutions.map((entry) => `${entry.lost} was replaced by ${entry.replaced_by}`).join('; ') || 'the selection itself' })),
    ...substitutions.filter((entry) => entry.after_the_engine_ran).map((entry) => ({ rule: REPLACEMENT_RULE, because: `${entry.lost} was replaced by ${entry.replaced_by} although ${entry.after_the_engine_ran.because}` })),
    ...substitutions.filter((entry) => entry.named_by_the_operator && entry.the_rule_gives && entry.the_rule_gives !== entry.replaced_by).map((entry) => ({ rule: RESERVE_RULE, because: `${entry.lost} was replaced by ${entry.replaced_by}, which the operator named; the list gives ${entry.the_rule_gives}` })),
  ];
  const ran = new Set((earlier?.applications ?? []).map((row) => row.name));
  const targets = six.filter((target) => !ran.has(target.name));
  if (earlier && targets.length === 0) throw new Error('the earlier pass already has a row for each of the six: there is nothing to continue');
  return { six, targets, substitutions, deviations };
}
