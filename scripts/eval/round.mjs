// The conduct of a round that is not measurement: keeping every file that was written, and
// carrying an earlier, incomplete pass over into the pass that runs its replacement.
//
// ENGINE_QUALITY.md §4: one pass; an application the rig could not set up is replaced by the
// next on the reserve list and the replacement is recorded; everything is kept. Nothing here
// touches a figure: rows are carried as they were written.
import { existsSync } from 'node:fs';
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
 * - replacing an application the earlier pass never started.
 *
 * A row that was started and never finished (the rig was stopped) is marked as such: the
 * application was exposed to the engine and is not run again.
 */
export function carryOver(earlier, substitutions, running) {
  const rows = earlier?.applications ?? [];
  const named = new Set(rows.map((row) => row.name));
  const again = running.filter((name) => named.has(name));
  if (again.length > 0) throw new Error(`${again.join(', ')} already ran in the earlier pass: an application is run once, and its first run is the measurement`);
  const replaced = new Map(substitutions.map((entry) => [entry.lost, entry.replaced_by]));
  const kept = [];
  const lost = [];
  for (const row of rows) {
    const complete = !row.error && Boolean(row.secrets);
    const marked = complete || row.error ? row : { ...row, error: 'interrupted: the rig stopped while this application was being run; it was exposed to the engine and is not run again' };
    if (!replaced.has(row.name)) { kept.push(marked); continue; }
    if (complete) throw new Error(`${row.name} completed in the earlier pass: a completed application is not replaced`);
    lost.push({ ...marked, replaced_by: replaced.get(row.name) });
  }
  // A reserve taken before the round started has no row to carry; one taken after it must have.
  const earlierLost = new Set((earlier?.substitutions ?? []).map((entry) => entry.lost));
  for (const name of replaced.keys()) {
    if (!named.has(name) && !earlierLost.has(name)) throw new Error(`${name} is not in the earlier pass and was not replaced before it: there is nothing to continue for it`);
  }
  return { kept, lost: [...(earlier?.lost_applications ?? []), ...lost] };
}

/**
 * What a pass of round 2 runs, decided before anything is started.
 *
 * `lost` are the `--reserve` values of this invocation, `earlier` the results of the pass it
 * continues (or null), `existing` the results files the round already has, and `substitute`
 * and `rulesBroken` the functions of the targets file. Returns the targets to run, the
 * record of every replacement (those of the earlier pass as they were written, then the new
 * ones) and the selection rules the six no longer keep, each as a deviation to report.
 *
 * Refused: a second pass over a round that has results, unless it continues them; a
 * continuation with nothing left to run.
 */
export function planPass({ lost, earlier, existing, substitute, rulesBroken }) {
  if (earlier && earlier.round !== 2) throw new Error('the file to continue is not a results file of round 2');
  if (existing.length > 0 && !earlier) throw new Error(`round 2 already has results (${existing.join(', ')}). A round is one pass and an application's first run is the measurement. To run the replacement of a lost application: --reserve <name> --continue tests/acceptance/round-2/${existing.at(-1)}`);
  // A reserve taken in the earlier pass stays taken: the six of this pass start from there.
  const before = (earlier?.substitutions ?? []).map((entry) => `${entry.lost}=${entry.replaced_by}`);
  const { six, record } = substitute([...before, ...lost]);
  const substitutions = [...(earlier?.substitutions ?? []), ...record.slice(before.length)];
  const deviations = rulesBroken(six).map((rule) => ({ rule, because: substitutions.map((entry) => `${entry.lost} was replaced by ${entry.replaced_by}`).join('; ') || 'the selection itself' }));
  const ran = new Set((earlier?.applications ?? []).map((row) => row.name));
  const targets = six.filter((target) => !ran.has(target.name));
  if (earlier && targets.length === 0) throw new Error('the earlier pass already has a row for each of the six: there is nothing to continue');
  return { six, targets, substitutions, deviations };
}
