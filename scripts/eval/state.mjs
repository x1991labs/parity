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
//     configuration written by hand, and every command the user runs once to make it possible
//     (keeping a copy of the data, say) as a command (S5);
//   - for the state-drift experiment, takes exactly those lines out again and puts them back
//     when it is over;
//   - says which reads of the application a scenario depends on, as far as a report shows it
//     (`dependencies`), and what the rig saw of the application's state at those reads when it
//     read them itself, without Parity, before and after each run of the experiment
//     (`calibrate`, `stateChange`, `watch`);
//   - reads the runs of that experiment (`driftOf`): which scenarios gave another outcome from
//     run to run with nothing restored; which of those DRIFTED, the rig having seen the state
//     change between those very runs at something the scenario depends on; and which are
//     UNEXPLAINED WITHOUT RESET, each of them listed.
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
 * `{ config, files, commands, notes }`: `config` is the `state:` section of `parity.yaml` as
 * lines, beginning with the line `state:`; `files` are the scripts the user writes for it, by
 * name, each as its text (what a `command` step runs, and what the user runs once by hand);
 * `commands` are the commands the user runs once, by hand, before the first comparison, for
 * the reset to have something to restore (`./save-state.sh`); `notes` say what it does. Every
 * line that is not blank counts as written by hand, and every command as a command.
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
  const commands = [...(declared.commands ?? [])].map(String);
  if (commands.some((command) => command.trim() === '' || command.includes('\n'))) throw new Error('stateReset: one command per entry');
  return { config, files, commands, notes: [...(declared.notes ?? [])], lines: configLines + Object.values(byFile).reduce((n, count) => n + count, 0), lines_of_configuration: configLines, lines_by_file: byFile };
}

/**
 * The commands the user runs once by hand, placed where they are run: after everything else
 * and before the comparison (`parity compare`, the last command of every target's list).
 */
export function withResetCommands(commands, reset) {
  if (!reset || reset.commands.length === 0) return [...commands];
  const at = commands.at(-1) === 'parity compare' ? commands.length - 1 : commands.length;
  return [...commands.slice(0, at), ...reset.commands, ...commands.slice(at)];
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

/** For each scenario, the outcomes it reported and the zero-based indexes of those runs. */
function outcomesByScenario(runs) {
  const by = new Map();
  for (const [index, run] of runs.entries()) for (const [id, outcome] of Object.entries(run.outcomes)) {
    if (!by.has(id)) by.set(id, []);
    by.get(id).push({ index, outcome });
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
    const set = new Set(outcomes.map(({ outcome }) => outcome));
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

// ───────────────────────────── what the rig sees of the application's state ─────────────────────────────

const SIDES = ['baseline', 'candidate'];
const pathAndQuery = (url) => {
  try {
    const at = new URL(url);
    return `${at.pathname}${at.search}`;
  } catch {
    return null;
  }
};
const pathOnly = (route) => String(route).split('?')[0];
/** The collections above a path: `/a/b/c` → `/a/b`, `/a`. */
const above = (path) => {
  const parts = path.split('/').filter(Boolean);
  return parts.slice(0, -1).map((_, i) => `/${parts.slice(0, parts.length - 1 - i).join('/')}`);
};

/**
 * The reads a scenario's outcome depends on, as far as a report shows them. On each side:
 * the path of every request the scenario itself made there (an item read asks each side for
 * its own identifier) and every collection above one; or, when it sent nothing (`GET
 * /events/{id}`, not sent because `/events` was empty), the collection its operation names
 * and those above it. Of these, the ones some scenario of the report read with a GET: the
 * rig, reading them itself, sends the application nothing Parity did not send it.
 *
 * One read stands for a path: the address a scenario labelled `valid` used for it, or else
 * the shortest; the same path under another query string depends on that read. Returns
 * `{ reads: { baseline: [{ path, route }…], candidate: […] }, by_scenario: { id: ['baseline
 * /notes', …] }, not_read }`: at most `cap` reads a side, those most scenarios depend on
 * first, and how many paths were left out because of it.
 */
export function dependencies(report, cap = 300) {
  const scenarios = report?.scenarios ?? [];
  const requestsOf = (s, side) => (s.steps ?? []).map((step) => step?.[side]?.request).filter((request) => request?.url && request?.method);
  const chosen = { baseline: new Map(), candidate: new Map() };
  for (const s of scenarios) for (const side of SIDES) for (const request of requestsOf(s, side)) {
    if (String(request.method).toUpperCase() !== 'GET') continue;
    const route = pathAndQuery(request.url);
    if (!route) continue;
    const valid = s.source?.variation === 'valid' || /#valid$/.test(String(s.id));
    const known = chosen[side].get(pathOnly(route));
    if (!known || (valid && !known.valid) || (valid === known.valid && route.length < known.route.length)) chosen[side].set(pathOnly(route), { route, valid });
  }
  const wanted = {};
  const times = { baseline: new Map(), candidate: new Map() };
  for (const s of scenarios) {
    const mine = [];
    for (const side of SIDES) {
      const paths = new Set();
      const requests = requestsOf(s, side);
      for (const request of requests) {
        const path = pathOnly(pathAndQuery(request.url) ?? '');
        if (!path) continue;
        paths.add(path);
        for (const parent of above(path)) paths.add(parent);
      }
      if (requests.length === 0) {
        const template = String(s.source?.operation ?? '').split(/\s+/)[1] ?? '';
        const fixed = template.split('{')[0].replace(/\/$/, '');
        if (template.includes('{') && fixed) {
          paths.add(fixed);
          for (const parent of above(fixed)) paths.add(parent);
        }
      }
      for (const path of paths) if (chosen[side].has(path)) {
        mine.push([side, path]);
        times[side].set(path, (times[side].get(path) ?? 0) + 1);
      }
    }
    wanted[s.id] = mine;
  }
  const reads = {};
  let notRead = 0;
  for (const side of SIDES) {
    const paths = [...times[side].keys()].sort((x, y) => times[side].get(y) - times[side].get(x) || (x < y ? -1 : 1));
    notRead += Math.max(0, paths.length - cap);
    reads[side] = paths.slice(0, cap).map((path) => ({ path, route: chosen[side].get(path).route }));
  }
  const kept = new Set(SIDES.flatMap((side) => reads[side].map((read) => `${side} ${read.path}`)));
  const by = Object.fromEntries(Object.entries(wanted).map(([id, mine]) => [id, mine.map(([side, path]) => `${side} ${path}`).filter((key) => kept.has(key))]));
  return { reads, by_scenario: by, not_read: notRead };
}

/** The members that name an item of a list, in the order they are looked for. */
const NAMING = ['id', 'Id', 'ID', 'uuid', 'key', 'name', 'Name', 'class', 'slug', 'username', 'email'];
/**
 * A JSON value with the members of every object in one order and the items of every list in
 * one order: by what names an item (`id`, `name`, …) where something does, and by its text.
 * The state is what is there, not the order an application happens to list it in.
 */
export function canonical(value) {
  if (Array.isArray(value)) {
    const keyed = value.map(canonical).map((item) => {
      let name = '';
      if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
        const member = NAMING.find((candidate) => item[candidate] !== undefined && (item[candidate] === null || typeof item[candidate] !== 'object'));
        if (member) name = `${member}=${JSON.stringify(item[member])}`;
      }
      return [name, JSON.stringify(item), item];
    });
    return keyed.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0)).map(([, , item]) => item);
  }
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  return value;
}

/** Where two canonical values differ, as places with the items of a list not told apart: `$.items[*].seen`. A list of another length, or a value of another kind, is one place. */
function differing(a, b, at, out) {
  if (a === b) return out;
  const kind = (v) => (Array.isArray(v) ? 'list' : v === null ? 'null' : typeof v);
  if (kind(a) !== kind(b) || (kind(a) !== 'list' && kind(a) !== 'object')) return out.add(at);
  if (kind(a) === 'list') {
    if (a.length !== b.length) return out.add(at);
    for (let i = 0; i < a.length; i++) differing(a[i], b[i], `${at}[*]`, out);
    return out;
  }
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!(key in a) || !(key in b)) out.add(`${at}.${key}`);
    else differing(a[key], b[key], `${at}.${key}`, out);
  }
  return out;
}
/** `value` without the members at the given places (as `differing` names them). */
function without(value, places, at = '$') {
  if (places.size === 0) return value;
  if (Array.isArray(value)) return places.has(at) ? '(varies by itself)' : value.map((item) => without(item, places, `${at}[*]`));
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) => !places.has(`${at}.${key}`)).map(([key, member]) => [key, without(member, places, `${at}.${key}`)]));
  return places.has(at) ? '(varies by itself)' : value;
}

/**
 * The places of an answer that are not the same in two reads made one after the other with
 * nothing in between: a clock, a counter of requests, a list that grows by itself. What the
 * rig takes for the application's state leaves them out, so that they are never what makes
 * the state "changed between two runs". `first` and `second` are what `read` gave
 * (`{ status, body }`).
 */
export function volatileIn(first, second) {
  if (!first || !second || first.status !== second.status) return new Set();
  return differing(canonical(first.body), canonical(second.body), '$', new Set());
}

/**
 * Where what the rig read at one address differs between two moments, outside what varies
 * by itself there (`volatile`): an empty list when it is the same state. A read that could
 * not be made at either moment is no observation, and says nothing.
 */
export function stateChange(before, after, volatile = new Set()) {
  if (!before || !after || before.failed || after.failed) return [];
  if (before.status !== after.status) return [`the status (${before.status}, then ${after.status})`];
  const [x, y] = [canonical(without(before.body, volatile)), canonical(without(after.body, volatile))];
  return [...differing(x, y, '$', new Set())].slice(0, 6);
}

/** A reset can be verified only when each planned state read succeeded in both snapshots. */
export function compareStateReadings(before, after, volatile = new Map()) {
  const reads = new Set([...before.keys(), ...after.keys()]);
  const changed = [];
  const unobserved = [];
  for (const read of reads) {
    const initial = before.get(read);
    const current = after.get(read);
    if (!initial || !current || initial.failed || current.failed) {
      unobserved.push({ read, before: initial?.failed ?? (initial ? null : 'missing'), after: current?.failed ?? (current ? null : 'missing') });
      continue;
    }
    const places = stateChange(initial, current, volatile.get(read));
    if (places.length > 0) changed.push({ read, places });
  }
  const complete = reads.size > 0 && unobserved.length === 0;
  return { reads: reads.size, changed, unobserved, complete, equivalent: complete && changed.length === 0 };
}

/**
 * What three readings of everything, made one after the other with nothing between them,
 * show of each read (the readings are Maps from a read to what `read` gave):
 *
 *   - `varying`: the places that were not the same from the first to the second AND from the
 *     second to the third. They vary by themselves (a clock, a count of requests, a list
 *     every request adds to) and are left out of what is taken for the state.
 *   - `changed_by_reading`: the places that were not the same from the first to the second
 *     and then stayed as they were. Nothing happened in between but the reading itself: on
 *     this application reading changes something, once, and it stays changed (a message
 *     marked as read). These are part of the state and are NOT left out; a reader of the
 *     results has to know that the rig's own readings do this too.
 *
 * A place that moved once in three readings by chance (a figure of memory in use) is taken
 * for the second kind: it then shows as a change of state, which errs on the side of saying
 * more, not less.
 */
export function calibrate(first, second, third) {
  const varying = new Map();
  const once = new Map();
  for (const key of third.keys()) {
    const [early, late] = [volatileIn(first.get(key), second.get(key)), volatileIn(second.get(key), third.get(key))];
    varying.set(key, new Set([...early].filter((place) => late.has(place))));
    const stayed = [...early].filter((place) => !late.has(place));
    if (stayed.length > 0) once.set(key, stayed);
  }
  return { varying, changed_by_reading: once };
}

/**
 * Follows the state from one reading to the next. `first` is the reading made before the
 * first run and `volatile` what varies by itself (`calibrate`). The function returned
 * is given the reading made after each run, in order, and says what changed since the
 * reading before it: a Map from each read that changed to the places where. It is the state
 * at the start of a run against the state at the start of the next, never against an
 * earlier one.
 */
export function watch(first, volatile = new Map()) {
  let before = first;
  return (after) => {
    const changed = new Map();
    for (const key of after.keys()) {
      const where = stateChange(before.get(key), after.get(key), volatile.get(key));
      if (where.length > 0) changed.set(key, where);
    }
    before = after;
    return changed;
  };
}

// ───────────────────────────── the experiment, read ─────────────────────────────

export const DRIFT = 'drift';
export const UNEXPLAINED = 'unexplained without reset';

/**
 * The state-drift experiment of one application, read.
 *
 * `runs` are the runs of the experiment (as `runOf` gives them), none of them with anything
 * restored before it; `first` is the report of the first of them, `places` what `whereOf` gave
 * for each run, `restored` the runs of the block H4 counts in the same configuration, `reset`
 * whether a reset configuration was taken out for the experiment and `started` how its first
 * run was made to begin where the runs H4 counts begin.
 *
 * `depends` (`dependencies(...).by_scenario`) says which reads each scenario depends on, and
 * `changes[n]` (a Map from `side path` to the places that changed) what the rig itself saw
 * change at those reads between the start of run n + 1 and the start of the run after it.
 *
 * A scenario whose outcome differs between the runs, by H4's own rule, is DRIFT when at every
 * pair of consecutive runs between which its outcome changed the rig saw the state change at
 * something it depends on, in either environment. Otherwise it is UNEXPLAINED WITHOUT RESET:
 * the rig saw nothing it depends on change between two runs that gave it different outcomes,
 * or could observe nothing it depends on. Those are listed one by one, all of them. Neither
 * is counted by any criterion; whether a scenario is steady in the block H4 counts is said
 * with each.
 */
export function driftOf({ runs, first, places, restored, reset, started = null, depends = {}, changes = [], observation = null }) {
  const block = blockOf(runs, first).stats;
  const unstable = unstableIn(runs);
  const unstableRestored = unstableIn(restored);
  const outcomes = outcomesByScenario(runs);
  const entry = (id) => {
    const seen = places.map((by) => by[id]).filter(Boolean);
    const list = outcomes.get(id);
    const mine = depends[id] ?? [];
    const changed = [];
    const unseen = [];
    for (let j = 1; j < list.length; j++) {
      const [before, after] = [list[j - 1], list[j]];
      if (before.outcome === after.outcome) continue;
      const transition = { between_runs: [before.index + 1, after.index + 1], outcomes: [before.outcome, after.outcome] };
      if (after.index !== before.index + 1) {
        unseen.push({ ...transition, missing_outcome_between_runs: true });
        continue;
      }
      const at = mine.filter((read) => (changes[before.index]?.get(read) ?? []).length > 0).map((read) => ({ read, places: changes[before.index].get(read) }));
      if (at.length > 0) changed.push({ ...transition, at: at.slice(0, 8) });
      else unseen.push(transition);
    }
    return {
      id,
      operation: seen[0]?.operation ?? null,
      cause: unseen.length === 0 && changed.length > 0 ? DRIFT : UNEXPLAINED,
      // Run after run, as a user who ran the comparison again and again would see it.
      outcomes_in_order: inOrder(list.map(({ outcome }) => outcome)),
      // Where the runs that reported differences reported them.
      differences_at: [...new Set(seen.flatMap((s) => s.differences))].slice(0, 12),
      // What the rig read itself, and between which runs it was not the same.
      reads_it_depends_on: mine.length,
      state_changed: changed,
      no_state_change_seen: unseen,
      steady_in_the_block_h4_counts: !unstableRestored.has(id),
    };
  };
  const all = [...unstable].map(entry);
  const drifted = all.filter((s) => s.cause === DRIFT);
  const unexplained = all.filter((s) => s.cause === UNEXPLAINED);
  // What changed, and where: by the two outcomes a scenario went between, and by the read the rig saw change.
  const byReason = {};
  const locations = new Map();
  for (const s of drifted) for (const change of s.state_changed) {
    const reason = `${change.outcomes[0]} → ${change.outcomes[1]}`;
    byReason[reason] = (byReason[reason] ?? 0) + 1;
    for (const at of change.at) {
      const known = locations.get(at.read) ?? locations.set(at.read, { read: at.read, scenarios: new Set(), places: new Set() }).get(at.read);
      known.scenarios.add(s.id);
      for (const place of at.places) known.places.add(place);
    }
  }
  return {
    protocol: 'ENGINE_QUALITY.md §10: the same block of identical runs with nothing restored between them; counted by no criterion',
    runs: runs.length,
    state_reset_taken_out: Boolean(reset),
    // How the first run was made to start where the runs H4 counts start.
    started_from: started,
    scenarios: block.scenarios,
    // By H4's own rule, on this block.
    scenarios_differing: unstable.size,
    alternated_only_with_inconclusive_varies: block.stochastic_identified,
    // The rig saw the state change at something the scenario depends on, between the very runs that differed.
    drift: drifted.length,
    // It did not: each of them is in `unexplained`.
    unexplained_without_reset: unexplained.length,
    by_reason: byReason,
    locations: [...locations.values()].map((l) => ({ read: l.read, scenarios: l.scenarios.size, places: [...l.places].slice(0, 6) })).sort((x, y) => y.scenarios - x.scenarios || (x.read < y.read ? -1 : 1)).slice(0, 40),
    examples: drifted.slice(0, 12),
    drift_scenarios: drifted.map((s) => s.id),
    unexplained,
    // Differing in the block H4 counts as well: counted there, whatever is said of them here.
    differed_in_the_block_h4_counts_as_well: all.filter((s) => !s.steady_in_the_block_h4_counts).length,
    runs_reporting_a_change: block.runs_reporting_a_change,
    scenarios_changed_in_any_run: block.scenarios_changed_in_any_run,
    // What the same runs cost without the reset: beside S6, which times the runs with it.
    seconds_median: block.seconds_median,
    observation,
    // The rule used above agrees with the one H4 is computed by; if it ever did not, both are here.
    by_the_rule_of_h4: block.unstable,
  };
}
