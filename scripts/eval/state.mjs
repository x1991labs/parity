// Equivalent state before each identical run, and the state-drift experiment
// (ENGINE_QUALITY.md §10, the owner's amendment of 29 November 2026, 04:48 UTC).
//
// The 20 runs of a block that H4 counts are made with both environments returned to an
// equivalent starting state before each of them, through the product's own `state.reset`:
// it is configuration in `parity.yaml`, written as a user would write it, and Parity carries
// it out at the start of every comparison. The rig restores nothing itself. What this file
// does:
//
//   - takes the `state` section an application needs from its target (`stateReset`), writes it
//     into the project and counts every line of it, with every line of a script it runs, as
//     configuration written by hand (S5);
//   - for the state-drift experiment, takes exactly those lines out again after its first
//     run (which starts, like the runs H4 counts, from the restored state) and puts them back
//     when it is over;
//   - reads the runs of that experiment: which scenarios gave another outcome from run to run
//     with nothing restored, which of those are steady when state is restored (drift) and
//     which are not (what H4 counts already), and what a user would see of each.
//
// Nothing here is read by a criterion (./scoring.mjs). The comparison of outcomes between runs
// is the one H4 uses (`blockOf` in ./observing.mjs): outcome and reason code, and amendment 5
// of §7 for what alternates only with "inconclusive: varies".
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { blockOf } from './observing.mjs';

const linesOf = (text) => String(text).split('\n').filter((line) => line.trim() !== '');

/**
 * What a target declares under `stateReset`, checked and counted. A target returns
 * `{ config, files, notes }`: `config` is the `state:` section of `parity.yaml` as lines,
 * beginning with the line `state:`; `files` are the scripts a `command` step runs, by name,
 * each as its text; `notes` say what it does. Every line that is not blank counts.
 */
export function resetOf(declared) {
  if (declared === null || declared === undefined) return null;
  const config = [...(declared.config ?? [])];
  if (config[0] !== 'state:') throw new Error('stateReset: the configuration is the `state:` section of parity.yaml, and its first line is `state:`');
  if (!config.some((line) => /^ {2}reset:/.test(line))) throw new Error('stateReset: the `state:` section has no `reset:`');
  if (config.some((line) => line.includes('\n'))) throw new Error('stateReset: one line of configuration per entry');
  const files = Object.fromEntries(Object.entries(declared.files ?? {}).map(([name, text]) => [name, String(text)]));
  for (const name of Object.keys(files)) if (path.isAbsolute(name) || name.split(/[\\/]/).includes('..')) throw new Error(`stateReset: ${name} is not a file of the project`);
  const byFile = Object.fromEntries(Object.entries(files).map(([name, text]) => [name, linesOf(text).length]));
  const configLines = linesOf(config.join('\n')).length;
  return { config, files, notes: [...(declared.notes ?? [])], lines: configLines + Object.values(byFile).reduce((n, count) => n + count, 0), lines_of_configuration: configLines, lines_by_file: byFile };
}

/** The text that is added to `parity.yaml`: the section, after a blank line. */
const sectionOf = (reset) => `\n${reset.config.join('\n')}\n`;

/**
 * Writes the reset configuration into the project in `dir`, as a user would: the `state:`
 * section at the end of `parity.yaml` and the scripts beside it. Refuses a `parity.yaml` that
 * has a `state:` section already: two would not be what either says.
 */
export function writeReset(dir, reset) {
  const file = path.join(dir, 'parity.yaml');
  const text = readFileSync(file, 'utf8');
  if (/^state:/m.test(text)) throw new Error(`${file} already has a state section: the target's own is not added to it`);
  writeFileSync(file, `${text.endsWith('\n') ? text : `${text}\n`}${sectionOf(reset)}`);
  for (const [name, body] of Object.entries(reset.files)) {
    writeFileSync(path.join(dir, name), body);
    chmodSync(path.join(dir, name), 0o755);
  }
}

/**
 * Takes the reset configuration out of `parity.yaml` again, exactly the lines `writeReset`
 * added and nothing else, and returns the function that puts them back. Throws, changing
 * nothing, when they are not there as they were written.
 */
export function withoutReset(dir, reset) {
  const file = path.join(dir, 'parity.yaml');
  const text = readFileSync(file, 'utf8');
  const section = sectionOf(reset);
  if (text.split(section).length !== 2) throw new Error(`${file} does not hold the state section as it was written: it is left as it is`);
  writeFileSync(file, text.replace(section, ''));
  return () => writeFileSync(file, text);
}

/** For each scenario, the outcomes it had over the runs, in the order of the runs. `runs` as `runOf` gives them. */
function outcomesByScenario(runs) {
  const by = new Map();
  for (const run of runs) for (const [id, outcome] of Object.entries(run.outcomes)) {
    if (!by.has(id)) by.set(id, []);
    by.get(id).push(outcome);
  }
  return by;
}
/**
 * The scenarios whose outcome differs between the runs in the way H4 counts: more than one
 * outcome, and not merely "inconclusive: varies" against one other (amendment 5 of §7). The
 * same rule as `blockOf`, kept beside it by a test.
 */
export function unstableIn(runs) {
  const out = new Set();
  for (const [id, outcomes] of outcomesByScenario(runs)) {
    const set = new Set(outcomes);
    if (set.size < 2) continue;
    if ([...set].filter((outcome) => outcome !== 'inconclusive:nondeterministic').length > 1) out.add(id);
  }
  return out;
}
/** `a, a, b, b, b, a` → `['a ×2', 'b ×3', 'a']`: what a user would see, run after run. */
export function inOrder(outcomes) {
  const out = [];
  for (const outcome of outcomes) {
    if (out.at(-1)?.outcome === outcome) out.at(-1).times += 1;
    else out.push({ outcome, times: 1 });
  }
  return out.map(({ outcome, times }) => (times > 1 ? `${outcome} ×${times}` : outcome));
}

/** What a report says about each of its scenarios that a reader of the drift needs: its operation and where it reported differences. */
export function whereOf(report) {
  const by = {};
  for (const s of report?.scenarios ?? []) {
    const places = (s.steps ?? []).flatMap((step) => (step.differences ?? []).map((d) => `${d.kind ?? 'difference'} at ${d.location ?? 'body'}${d.path ? ` ${d.path}` : ''}`));
    by[s.id] = { operation: s.source?.operation ?? null, name: s.name ?? s.id, differences: [...new Set(places)] };
  }
  return by;
}

/**
 * The state-drift experiment of one application, read.
 *
 * `runs` are the runs of the experiment (as `runOf` gives them): the first from the restored
 * state and every later one with nothing restored; `first` is the report of the first of
 * them, `places` what `whereOf` gave for each run, `restored` the runs of the block H4 counts
 * in the same configuration (state restored before each, where the application has a
 * reset), and `reset` whether a reset configuration was taken out for the experiment.
 *
 * A scenario whose outcome differs between the runs of the experiment and is steady in the
 * restored block DRIFTED: the difference follows from state the runs themselves changed. One
 * that differs in both is what H4 counts, and is named as that. Where the application has no
 * reset configuration, nothing was restored in either block, the two differ only in when
 * they were run, and nothing is called drift: what differed is listed as it is, with whether
 * it was steady in the block H4 counts.
 */
export function driftOf({ runs, first, places, restored, reset }) {
  const block = blockOf(runs, first).stats;
  const unstable = unstableIn(runs);
  const unstableRestored = unstableIn(restored);
  const outcomes = outcomesByScenario(runs);
  const entry = (id) => {
    const seen = places.map((by) => by[id]).filter(Boolean);
    return {
      id,
      operation: seen[0]?.operation ?? null,
      // Run after run, as a user who ran the comparison again and again would see it.
      outcomes_in_order: inOrder(outcomes.get(id)),
      // Where the runs that reported differences reported them.
      differences_at: [...new Set(seen.flatMap((s) => s.differences))].slice(0, 12),
      steady_in_the_block_h4_counts: !unstableRestored.has(id),
    };
  };
  const all = [...unstable].map(entry);
  const drifted = reset ? all.filter((s) => s.steady_in_the_block_h4_counts) : [];
  const alsoCounted = all.filter((s) => !s.steady_in_the_block_h4_counts);
  return {
    protocol: 'ENGINE_QUALITY.md §10: the same block of identical runs with nothing restored between them; counted by no criterion',
    runs: runs.length,
    // With a reset: the first run starts from the restored state, as the runs H4 counts do, and nothing is restored after it.
    state_reset_taken_out: Boolean(reset),
    runs_with_nothing_restored: reset ? runs.length - 1 : runs.length,
    scenarios: block.scenarios,
    // By H4's own rule, on this block.
    scenarios_whose_outcome_differed_between_runs: unstable.size,
    alternated_only_with_inconclusive_varies: block.stochastic_identified,
    // Steady with state restored, differing without: drift. Null where the application has no reset to tell by.
    drifted: reset ? drifted.length : null,
    // Differing in the block H4 counts as well (with state restored, where there is a reset): counted there, and not drift.
    differed_in_the_block_h4_counts_as_well: alsoCounted.length,
    runs_reporting_a_change: block.runs_reporting_a_change,
    scenarios_changed_in_any_run: block.scenarios_changed_in_any_run,
    by_scenario: all.slice(0, 60),
    ...(all.length > 60 ? { scenarios_not_listed: all.length - 60 } : {}),
    // The rule used above agrees with the one H4 is computed by; if it ever did not, both are here.
    by_the_rule_of_h4: block.unstable,
  };
}
