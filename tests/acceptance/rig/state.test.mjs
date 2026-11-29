// Equivalent state before each identical run, and the state-drift experiment
// (ENGINE_QUALITY.md §10): the parts of it that need no engine.
//
//   node --test tests/acceptance/rig/
//
// Held here: that every line of an application's state.reset configuration is counted, the
// lines of a script it runs included, and every command the user runs once for it; that the
// configuration is written into a project and taken out of it again without touching
// anything else; which reads of the application a scenario depends on; what the rig takes
// for the application's state when it reads it itself; that the experiment calls a scenario
// drift only when the state was seen to change, between the very runs whose outcomes differ,
// at something the scenario depends on, and lists every other one as unexplained; and that
// what was not measured is said. The whole of it, run through the acceptance program with
// the stand-in engine, is in end-to-end.test.mjs.
//
// Nothing here runs Parity or starts an application.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { rng } from '../../../scripts/eval/harness.mjs';
import { blockOf } from '../../../scripts/eval/observing.mjs';
import { besideTheRound, besideTheRoundLines, driftLines, metCell, notMeasured, notMeasuredLines, ownerItems, ownerLines, stateItems } from '../../../scripts/eval/reporting.mjs';
import { criteriaOf } from '../../../scripts/eval/scoring.mjs';
import { DRIFT, UNEXPLAINED, calibrate, canonical, dependencies, driftOf, inOrder, resetOf, stateChange, unstableIn, volatileIn, watch, whereOf, withResetCommands, withoutReset, writeReset } from '../../../scripts/eval/state.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const saved = JSON.parse(readFileSync(path.join(ROOT, 'tests/acceptance/round-1/results-303d750.json'), 'utf8'));
const clone = (value) => JSON.parse(JSON.stringify(value));

const CONFIG = ['state:', '  reset:', '    - request: POST /__test/reset', '    - command: ./restore.sh', '  seed:', '    - request: { method: POST, path: /customers, body: { name: Ada } }'];
const SCRIPT = '#!/bin/sh\n# put the data back\n\ncurl -fsS -X POST "$PARITY_URL/__test/restore"\n';

test('every line of the reset configuration is counted, and every line of a script it runs', () => {
  const reset = resetOf({ config: CONFIG, files: { 'restore.sh': SCRIPT }, notes: ['the data is put back by the application\'s own script'] });
  // Six lines of `state:` in parity.yaml and three of the script (the blank one is not a line written).
  assert.deepEqual({ lines: reset.lines, configuration: reset.lines_of_configuration, files: reset.lines_by_file }, { lines: 9, configuration: 6, files: { 'restore.sh': 3 } });
  assert.deepEqual(reset.notes, ['the data is put back by the application\'s own script']);
  // The whole section counts: what is seeded again after a reset is part of restoring the state.
  assert.equal(resetOf({ config: ['state:', '  reset:', '    - request: POST /reset'] }).lines, 3);
  // An application that declares nothing has nothing counted.
  assert.equal(resetOf(undefined), null);
  assert.equal(resetOf(null), null);
});

test('what the user runs once by hand for the reset is a command, and is counted where it is run', () => {
  const reset = resetOf({ config: ['state:', '  reset:', '    - command: ./restore-state.sh'], files: { 'restore-state.sh': '#!/bin/sh\nrestore\n', 'save-state.sh': '#!/bin/sh\n# once\nsave\n' }, commands: ['./save-state.sh'] });
  // The script that is run once is written by hand like the other: its lines count too.
  assert.deepEqual({ lines: reset.lines, files: reset.lines_by_file, commands: reset.commands }, { lines: 8, files: { 'restore-state.sh': 2, 'save-state.sh': 3 }, commands: ['./save-state.sh'] });
  // It is run after everything else and before the comparison.
  assert.deepEqual(withResetCommands(['parity init', 'parity compare'], reset), ['parity init', './save-state.sh', 'parity compare']);
  assert.deepEqual(withResetCommands(['parity init --no-discover', 'parity import calls.sh', 'parity compare'], reset), ['parity init --no-discover', 'parity import calls.sh', './save-state.sh', 'parity compare']);
  assert.deepEqual(withResetCommands(['parity init'], reset), ['parity init', './save-state.sh']);
  // A reset that needs none adds none, and no reset adds nothing.
  assert.deepEqual(resetOf({ config: CONFIG }).commands, []);
  assert.deepEqual(withResetCommands(['parity init', 'parity compare'], resetOf({ config: CONFIG })), ['parity init', 'parity compare']);
  assert.deepEqual(withResetCommands(['parity init', 'parity compare'], null), ['parity init', 'parity compare']);
  assert.throws(() => resetOf({ config: CONFIG, commands: ['./save.sh\n./other.sh'] }), /one command per entry/);
  assert.throws(() => resetOf({ config: CONFIG, commands: [' '] }), /one command per entry/);
});

test('a declaration that is not a state section with a reset is refused', () => {
  assert.throws(() => resetOf({ config: ['  reset:', '    - request: POST /reset'] }), /its first line is `state:`/);
  assert.throws(() => resetOf({ config: ['state:', '  seed:', '    - request: POST /seed'] }), /has no `reset:`/);
  assert.throws(() => resetOf({ config: ['state:', '  reset:\n    - request: POST /reset'] }), /one line of configuration per entry/);
  assert.throws(() => resetOf({ config: CONFIG, files: { '../outside.sh': 'x' } }), /is not a file of the project/);
  assert.throws(() => resetOf({ config: CONFIG, files: { '/etc/reset.sh': 'x' } }), /is not a file of the project/);
});

test('the configuration is written at the end of parity.yaml as a user would write it, taken out exactly, and put back', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rig-state-'));
  try {
    const file = path.join(dir, 'parity.yaml');
    const before = 'version: 1\n\nenvironments:\n  baseline:\n    url: http://127.0.0.1:1\n  candidate:\n    url: http://127.0.0.1:2\n\ngeneration:\n  seed: 42\n';
    writeFileSync(file, before);
    const reset = resetOf({ config: CONFIG, files: { 'restore.sh': SCRIPT } });
    writeReset(dir, reset);
    const written = readFileSync(file, 'utf8');
    assert.equal(written, `${before}\n${CONFIG.join('\n')}\n`);
    assert.equal(readFileSync(path.join(dir, 'restore.sh'), 'utf8'), SCRIPT);
    assert.ok(statSync(path.join(dir, 'restore.sh')).mode & 0o100, 'a script a command step runs can be run');
    // A second section would not be what either says.
    assert.throws(() => writeReset(dir, reset), /already has a state section/);
    assert.equal(readFileSync(file, 'utf8'), written);

    // Taken out for the state-drift experiment: the file is what it was before, to the byte.
    const putBack = withoutReset(dir, reset);
    assert.equal(readFileSync(file, 'utf8'), before);
    putBack();
    assert.equal(readFileSync(file, 'utf8'), written);

    // Something else was written to the file meanwhile, after the section: it stays.
    writeFileSync(file, `${written}rules: ./parity.rules.yaml\n`);
    const again = withoutReset(dir, reset);
    assert.equal(readFileSync(file, 'utf8'), `${before}rules: ./parity.rules.yaml\n`);
    again();
    assert.equal(readFileSync(file, 'utf8'), `${written}rules: ./parity.rules.yaml\n`);

    // The section is not there as it was written: nothing is guessed and nothing is changed.
    const altered = written.replace('POST /__test/reset', 'POST /__test/reset?hard=1');
    writeFileSync(file, altered);
    assert.throws(() => withoutReset(dir, reset), /does not hold the state section as it was written: it is left as it is/);
    assert.equal(readFileSync(file, 'utf8'), altered);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a file without a final line break gets one before the section', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rig-state-'));
  try {
    writeFileSync(path.join(dir, 'parity.yaml'), 'version: 1');
    writeReset(dir, resetOf({ config: ['state:', '  reset:', '    - request: POST /reset'] }));
    assert.equal(readFileSync(path.join(dir, 'parity.yaml'), 'utf8'), 'version: 1\n\nstate:\n  reset:\n    - request: POST /reset\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ───────────────────────────── the experiment, read ─────────────────────────────

/** A block of runs as the acceptance program keeps them: for each run, the outcome of every scenario. */
const block = (table) => {
  const ids = Object.keys(table);
  const length = Math.max(...ids.map((id) => table[id].length));
  return Array.from({ length }, (_, i) => ({ ms: 1000, peak_mb: 10, summary: {}, preflight: null, outcomes: Object.fromEntries(ids.map((id) => [id, table[id][i]])) }));
};
const firstOf = (ids) => ({ summary: { total: ids.length, requests: 0, unchanged: 0, inconclusive: 0, errors: 0, skipped: 0, matched: {} }, scenarios: ids.map((id) => ({ id, name: id, outcome: 'unchanged', source: { operation: `GET /${id}` }, steps: [] })) });
const VARIES = 'inconclusive:nondeterministic';
const MISSING = 'inconclusive:prerequisite_missing';

test('which scenarios differ between runs is decided by the rule H4 is computed with, on any block', () => {
  // The experiment names the scenarios; H4's own code only counts them and lists forty. The
  // two are compared here on several hundred blocks of every shape.
  const random = rng(20261129);
  const outcomes = ['unchanged', 'changed', VARIES, MISSING, 'inconclusive', 'error:timeout', 'skipped'];
  let differing = 0;
  for (let n = 0; n < 600; n++) {
    const ids = Array.from({ length: 1 + Math.floor(random() * 60) }, (_, i) => `s${i}`);
    const runs = 2 + Math.floor(random() * 19);
    const table = Object.fromEntries(ids.map((id) => {
      const steady = outcomes[Math.floor(random() * outcomes.length)];
      const other = outcomes[Math.floor(random() * outcomes.length)];
      const third = outcomes[Math.floor(random() * outcomes.length)];
      const how = random();
      return [id, Array.from({ length: runs }, () => (how < 0.6 ? steady : how < 0.85 ? (random() < 0.5 ? steady : other) : [steady, other, third][Math.floor(random() * 3)]))];
    }));
    const made = block(table);
    const byH4 = blockOf(made, firstOf(ids)).stats;
    const named = unstableIn(made);
    assert.equal(named.size, byH4.unstable, `block ${n}`);
    for (const listed of byH4.unstable_scenarios) assert.ok(named.has(listed.id), `block ${n}: ${listed.id}`);
    if (named.size > 0) differing += 1;
  }
  assert.ok(differing > 300, `${differing} of 600 blocks had a scenario that differed`);
  // Amendment 5 of §7, written out: alternating only with "inconclusive: varies" against ONE other outcome is not instability.
  assert.deepEqual([...unstableIn(block({ a: ['unchanged', VARIES, 'unchanged'], b: ['unchanged', VARIES, 'changed'], c: [VARIES, VARIES, VARIES], d: [MISSING, 'unchanged', 'unchanged'], e: ['unchanged', 'unchanged', 'unchanged'] }))].sort(), ['b', 'd']);
});

test('run after run, as a user would see it', () => {
  assert.deepEqual(inOrder([MISSING, 'unchanged', 'unchanged', 'unchanged']), [MISSING, 'unchanged ×3']);
  assert.deepEqual(inOrder(['changed', 'unchanged', 'changed', 'changed']), ['changed', 'unchanged', 'changed ×2']);
  assert.deepEqual(inOrder(['unchanged']), ['unchanged']);
});

test('where a report says a scenario differs', () => {
  const report = { scenarios: [
    { id: 'a', name: 'GET /a · valid request', source: { operation: 'GET /a' }, steps: [{ differences: [{ kind: 'value_changed', location: 'body', path: '$.items[0].id' }, { kind: 'status_changed', location: 'status', path: '' }] }, { differences: [{ kind: 'value_changed', location: 'body', path: '$.items[0].id' }] }] },
    { id: 'b', steps: [] },
  ] };
  assert.deepEqual(whereOf(report), { a: { operation: 'GET /a', name: 'GET /a · valid request', differences: ['value_changed at body $.items[0].id', 'status_changed at status'] }, b: { operation: null, name: 'b', differences: [] } });
  assert.deepEqual(whereOf(null), {});
});

// ── What a scenario depends on, and what the rig takes for the state ──

const step = (method, a, b = a) => ({ baseline: { request: { method, url: `http://127.0.0.1:1111${a}` } }, candidate: { request: { method, url: `http://127.0.0.1:2222${b}` } }, differences: [] });
const scenario = (id, operation, steps, variation = 'valid') => ({ id, name: id, source: { operation, variation }, steps });

test('a scenario depends on what it read, on each side under that side\'s own address, and on the collections above it that were read', () => {
  const report = { scenarios: [
    scenario('list#valid', 'GET /notes', [step('GET', '/notes')]),
    scenario('list#invalid', 'GET /notes', [step('GET', '/notes?limit=abc')], 'invalid_type:query.limit'),
    // An item is asked of each side under the identifier that side gave it.
    scenario('item#valid', 'GET /notes/{id}', [step('GET', '/notes/a1', '/notes/b7')]),
    // Not sent, because the list was empty: its operation names the collection it would have read.
    scenario('event#valid', 'GET /events/{id}', []),
    scenario('events#valid', 'GET /events', [step('GET', '/events?page=1')]),
    // A write: the collection it writes to, when something read it.
    scenario('create#valid', 'POST /notes', [step('POST', '/notes')]),
    // A write to something nobody read: the rig does not read it either (it would be a request Parity never sent).
    scenario('send#valid', 'POST /mail', [step('POST', '/mail')]),
    // A read of something nothing else read, under a path whose parents nobody read.
    scenario('deep#valid', 'GET /admin/stats/today', [step('GET', '/admin/stats/today')]),
    // Nothing to tell by: no request and no collection in its operation.
    scenario('status#valid', 'GET /status', []),
  ] };
  const found = dependencies(report);
  assert.deepEqual(found.by_scenario, {
    'list#valid': ['baseline /notes', 'candidate /notes'],
    'list#invalid': ['baseline /notes', 'candidate /notes'],
    'item#valid': ['baseline /notes/a1', 'baseline /notes', 'candidate /notes/b7', 'candidate /notes'],
    'event#valid': ['baseline /events', 'candidate /events'],
    'events#valid': ['baseline /events', 'candidate /events'],
    'create#valid': ['baseline /notes', 'candidate /notes'],
    'send#valid': [],
    'deep#valid': ['baseline /admin/stats/today', 'candidate /admin/stats/today'],
    'status#valid': [],
  });
  // One read stands for a path: the address of the scenario labelled valid, not of a variation of it.
  assert.deepEqual(found.reads.baseline, [{ path: '/notes', route: '/notes' }, { path: '/events', route: '/events?page=1' }, { path: '/admin/stats/today', route: '/admin/stats/today' }, { path: '/notes/a1', route: '/notes/a1' }]);
  assert.deepEqual(found.reads.candidate.map((read) => read.path), ['/notes', '/events', '/admin/stats/today', '/notes/b7']);
  assert.equal(found.not_read, 0);
  // Nothing is read that Parity did not read: no POST, no parent nobody asked for.
  assert.ok(!found.reads.baseline.some((read) => ['/admin', '/admin/stats', '/mail'].includes(read.path)));
  // Under a cap, the reads most scenarios depend on are kept, and what was left out is counted.
  const capped = dependencies(report, 1);
  assert.deepEqual([capped.reads.baseline, capped.not_read], [[{ path: '/notes', route: '/notes' }], 6]);
  assert.deepEqual(capped.by_scenario['item#valid'], ['baseline /notes', 'candidate /notes']);
  assert.deepEqual(capped.by_scenario['deep#valid'], []);
  assert.deepEqual(dependencies(null), { reads: { baseline: [], candidate: [] }, by_scenario: {}, not_read: 0 });
});

test('the state is what is there, not the order it is listed in, and not what varies by itself', () => {
  const at = (body, status = 200) => ({ status, body });
  // An application that lists the same two things in another order has the same state.
  const listed = { classes: [{ class: 'Author', properties: [{ name: 'name' }, { name: 'email' }] }, { class: 'Article', properties: [{ name: 'title' }] }], total: 2 };
  const shuffled = { total: 2, classes: [{ properties: [{ name: 'title' }], class: 'Article' }, { class: 'Author', properties: [{ name: 'email' }, { name: 'name' }] }] };
  assert.deepEqual(canonical(listed), canonical(shuffled));
  assert.deepEqual(stateChange(at(listed), at(shuffled)), []);
  // Something added, removed or altered is a change, and where it is is said.
  assert.deepEqual(stateChange(at({ items: [] }), at({ items: [{ id: 'note-1', text: 'a note' }] })), ['$.items']);
  assert.deepEqual(stateChange(at({ items: [{ id: 1, name: 'a' }, { id: 2, name: 'b' }] }), at({ items: [{ id: 2, name: 'b' }, { id: 1, name: 'c' }] })), ['$.items[*].name']);
  assert.deepEqual(stateChange(at({ count: 3 }), at({ count: 4 })), ['$.count']);
  assert.deepEqual(stateChange(at({ a: 1 }), at({ a: 1, b: null })), ['$.b']);
  assert.deepEqual(stateChange(at({ error: 'not found' }, 404), at({ id: 'note-1' }, 200)), ['the status (404, then 200)']);
  assert.deepEqual(stateChange(at('a page'), at('another page')), ['$']);
  // What is not the same in two reads made one after the other is no part of the state: a clock, a counter.
  const first = at({ now: '2026-11-29T10:00:00Z', served: 41, items: [{ id: 1, seen: '10:00:00', name: 'a' }, { id: 2, seen: '10:00:00', name: 'b' }] });
  const second = at({ now: '2026-11-29T10:00:01Z', served: 42, items: [{ id: 1, seen: '10:00:01', name: 'a' }, { id: 2, seen: '10:00:00', name: 'b' }] });
  const varies = volatileIn(first, second);
  assert.deepEqual([...varies].sort(), ['$.items[*].seen', '$.now', '$.served']);
  const later = at({ now: '2026-11-29T10:05:00Z', served: 97, items: [{ id: 1, seen: '10:04:59', name: 'a' }, { id: 2, seen: '10:04:58', name: 'b' }] });
  assert.deepEqual(stateChange(first, later, varies), [], 'only what varies by itself differs: the state is the same');
  assert.deepEqual(stateChange(first, at({ ...later.body, items: [...later.body.items, { id: 3, seen: '10:05:00', name: 'c' }] }), varies), ['$.items'], 'an item more is a change whatever its clock says');
  assert.deepEqual(stateChange(first, at({ ...later.body, items: [later.body.items[0], { id: 2, seen: 'x', name: 'renamed' }] }), varies), ['$.items[*].name']);
  // A list that grows by itself is left out whole; what stands beside it is still looked at.
  const log = volatileIn(at({ log: [1, 2], kept: 'x' }), at({ log: [1, 2, 3], kept: 'x' }));
  assert.deepEqual([...log], ['$.log']);
  assert.deepEqual(stateChange(at({ log: [1], kept: 'x' }), at({ log: [1, 2, 3, 4], kept: 'x' }), log), []);
  assert.deepEqual(stateChange(at({ log: [1], kept: 'x' }), at({ log: [1, 2, 3, 4], kept: 'y' }), log), ['$.kept']);
  // Two reads that do not even agree on the status calibrate nothing; a read that could not be made says nothing.
  assert.deepEqual([...volatileIn(at({ a: 1 }), at({ a: 2 }, 503))], []);
  assert.deepEqual(stateChange({ failed: 'ECONNREFUSED' }, at({ a: 1 })), []);
  assert.deepEqual(stateChange(undefined, at({ a: 1 })), []);
});

test('the state is followed from the start of one run to the start of the next, never against an earlier one', () => {
  const reading = (notes, served, queue) => new Map([['baseline /notes', { status: 200, body: { items: notes, served } }], ['candidate /notes', { status: 200, body: { items: notes, served: served + 1 } }], ['baseline /queue', { status: 200, body: queue }]]);
  // Three readings with nothing between them: the count of requests served moves by itself, on both sides.
  const [early, middle, before] = [reading([], 10, { length: 0 }), reading([], 12, { length: 0 }), reading([], 14, { length: 0 })];
  const { varying: volatile, changed_by_reading: byReading } = calibrate(early, middle, before);
  assert.deepEqual([...volatile].map(([key, places]) => [key, [...places]]), [['baseline /notes', ['$.served']], ['candidate /notes', ['$.served']], ['baseline /queue', []]]);
  assert.deepEqual([...byReading], [], 'nothing was changed by the reading itself');
  const changedSince = watch(before, volatile);
  const seen = (map) => [...map].map(([key, places]) => `${key} ${places.join(',')}`);
  // During the first run a note appeared on both sides, and the queue grew.
  assert.deepEqual(seen(changedSince(reading([{ id: 'note-1' }], 40, { length: 3 }))), ['baseline /notes $.items', 'candidate /notes $.items', 'baseline /queue $.length']);
  // During the second nothing changed: what the first run left is not counted a second time.
  assert.deepEqual(seen(changedSince(reading([{ id: 'note-1' }], 77, { length: 3 }))), []);
  // During the third the queue emptied again: a change, although it is now as it was before the first run.
  assert.deepEqual(seen(changedSince(reading([{ id: 'note-1' }], 99, { length: 0 }))), ['baseline /queue $.length']);
  // A read that could not be made says nothing, then or after.
  const lost = reading([{ id: 'note-1' }], 120, { length: 0 });
  lost.set('baseline /queue', { failed: 'no answer in ten seconds' });
  assert.deepEqual(seen(changedSince(lost)), []);
  assert.deepEqual(seen(changedSince(reading([{ id: 'note-1' }], 130, { length: 5 }))), []);
  // Without what varies by itself left out, every reading would look like a change.
  assert.deepEqual(seen(watch(before)(reading([], 15, { length: 0 }))), ['baseline /notes $.served', 'candidate /notes $.served']);
});

test('what a reading by itself changes is told from what varies by itself, and stays part of the state', () => {
  // An application that marks a message as read when it is fetched: the list says so from the
  // second reading on. Its clock is never the same twice. Its figure of memory moved once, by chance.
  const reading = (read, now, memory) => new Map([
    ['baseline /messages', { status: 200, body: { unread: read ? 0 : 2, messages: [{ ID: 'a', Read: read }, { ID: 'b', Read: read }] } }],
    ['baseline /info', { status: 200, body: { now, memory } }],
    ['baseline /tags', { status: 200, body: ['billing', 'support'] }],
  ]);
  const [first, second, third] = [reading(false, '10:00:00', 41), reading(true, '10:00:02', 41), reading(true, '10:00:04', 43)];
  const { varying, changed_by_reading: byReading } = calibrate(first, second, third);
  assert.deepEqual([...varying].map(([key, places]) => [key, [...places]]), [['baseline /messages', []], ['baseline /info', ['$.now']], ['baseline /tags', []]]);
  // The reading changed the messages, once; that is not left out of the state.
  assert.deepEqual([...byReading], [['baseline /messages', ['$.messages[*].Read', '$.unread']]]);
  // So a reset that marks them unread again is seen to have done it, and a run that reads them is seen to have changed them.
  const changedSince = watch(third, varying);
  assert.deepEqual([...changedSince(reading(false, '10:01:00', 43))], [['baseline /messages', ['$.messages[*].Read', '$.unread']]]);
  assert.deepEqual([...changedSince(reading(true, '10:02:00', 43))], [['baseline /messages', ['$.messages[*].Read', '$.unread']]]);
  // A place that moved only between the second and the third reading is neither: it is not left out, and shows as a change if it moves again.
  assert.deepEqual([...changedSince(reading(true, '10:03:00', 47))], [['baseline /info', ['$.memory']]]);
  // Readings that could not be made calibrate nothing.
  assert.deepEqual([...calibrate(new Map([['x', { failed: 'no answer' }]]), new Map([['x', { status: 200, body: 1 }]]), new Map([['x', { status: 200, body: 2 }]])).varying.get('x')], []);
});

// ── The experiment, read ──

const DEPENDS = { item: ['baseline /notes', 'candidate /notes'], list: ['baseline /notes', 'candidate /notes'], flaky: ['baseline /status', 'candidate /status'], varies: ['baseline /lottery'], steady: ['baseline /things'], blind: [], twice: ['baseline /queue', 'candidate /queue'] };
/** What the rig saw change, run by run: `[{ 'baseline /notes': ['$.items'] }, {}, …]`, one entry for each run. */
const seen = (...byRun) => byRun.map((changed) => new Map(Object.entries(changed)));

test('drift is a scenario whose outcome changed between two runs between which the rig saw the state change at something it depends on; every other one is unexplained, and listed', () => {
  const ids = ['item', 'flaky', 'varies', 'steady', 'list', 'blind', 'twice'];
  // The block H4 counts: state restored before each run.
  const restored = block({ item: [MISSING, MISSING, MISSING, MISSING], flaky: ['unchanged', 'changed', 'unchanged', 'changed'], varies: ['unchanged', VARIES, 'unchanged', 'unchanged'], steady: ['unchanged', 'unchanged', 'unchanged', 'unchanged'], list: ['unchanged', 'unchanged', 'unchanged', 'unchanged'], blind: ['unchanged', 'unchanged', 'unchanged', 'unchanged'], twice: ['unchanged', 'unchanged', 'unchanged', 'unchanged'] });
  // The experiment: nothing restored before any run.
  const runs = block({
    item: [MISSING, 'unchanged', 'unchanged', 'unchanged'], // the list was empty, and then it was not
    flaky: ['changed', 'unchanged', 'changed', 'unchanged'], // whatever the state
    varies: ['unchanged', 'unchanged', VARIES, 'unchanged'], // amendment 5: not instability
    steady: ['unchanged', 'unchanged', 'unchanged', 'unchanged'],
    list: ['unchanged', 'changed', 'changed', 'changed'],
    blind: ['unchanged', 'changed', 'changed', 'changed'], // nothing it depends on could be read
    twice: ['unchanged', 'changed', 'unchanged', 'unchanged'], // the state changed once; its outcome, twice
  });
  const places = runs.map((run) => Object.fromEntries(ids.map((id) => [id, { operation: `GET /${id}`, name: id, differences: run.outcomes[id] === 'changed' ? [`value_changed at body $.${id}`] : [] }])));
  // What the rig saw: during the first run the notes and the queue changed on both sides; after that, the notes went on changing.
  const changes = seen({ 'baseline /notes': ['$.items'], 'candidate /notes': ['$.items'], 'baseline /queue': ['$.length'] }, { 'baseline /notes': ['$.items'] }, { 'candidate /notes': ['$.items'] }, {});
  const drift = driftOf({ runs, first: firstOf(ids), places, restored, reset: true, started: 'the restored state', depends: DEPENDS, changes, observation: { reads: { baseline: 5, candidate: 3 }, requests: 48, failed: 0, paths_not_read: 0 } });
  assert.deepEqual({ runs: drift.runs, taken_out: drift.state_reset_taken_out, started: drift.started_from, scenarios: drift.scenarios }, { runs: 4, taken_out: true, started: 'the restored state', scenarios: 7 });
  // Five scenarios gave another outcome from run to run, by H4's own rule: two are drift, three are not explained.
  assert.deepEqual([drift.scenarios_differing, drift.drift, drift.unexplained_without_reset, drift.alternated_only_with_inconclusive_varies, drift.by_the_rule_of_h4, drift.differed_in_the_block_h4_counts_as_well], [5, 2, 3, 1, 5, 1]);
  assert.equal(drift.drift + drift.unexplained_without_reset, drift.scenarios_differing, 'every differing scenario is one or the other');
  assert.deepEqual(drift.drift_scenarios, ['item', 'list']);
  assert.deepEqual(drift.examples.map((s) => [s.id, s.cause, s.outcomes_in_order]), [['item', DRIFT, [MISSING, 'unchanged ×3']], ['list', DRIFT, ['unchanged', 'changed ×3']]]);
  assert.deepEqual(drift.examples[0].state_changed, [{ between_runs: [1, 2], outcomes: [MISSING, 'unchanged'], at: [{ read: 'baseline /notes', places: ['$.items'] }, { read: 'candidate /notes', places: ['$.items'] }] }]);
  assert.deepEqual(drift.examples[0].no_state_change_seen, []);
  // By what a user would see, and by where the state changed.
  assert.deepEqual(drift.by_reason, { [`${MISSING} → unchanged`]: 1, 'unchanged → changed': 1 });
  assert.deepEqual(drift.locations, [{ read: 'baseline /notes', scenarios: 2, places: ['$.items'] }, { read: 'candidate /notes', scenarios: 2, places: ['$.items'] }]);
  // The unexplained, each of them: with what it depends on, and between which runs nothing was seen to change.
  assert.deepEqual(drift.unexplained.map((s) => [s.id, s.cause, s.reads_it_depends_on, s.no_state_change_seen.map((t) => t.between_runs), s.steady_in_the_block_h4_counts]), [
    ['flaky', UNEXPLAINED, 2, [[1, 2], [2, 3], [3, 4]], false],
    ['blind', UNEXPLAINED, 0, [[1, 2]], true],
    // The queue changed during the first run, which explains the first change of outcome and not the second.
    ['twice', UNEXPLAINED, 2, [[2, 3]], true],
  ]);
  assert.deepEqual(drift.unexplained[2].state_changed, [{ between_runs: [1, 2], outcomes: ['unchanged', 'changed'], at: [{ read: 'baseline /queue', places: ['$.length'] }] }]);
  assert.deepEqual(drift.unexplained[0].differences_at, ['value_changed at body $.flaky']);

  // A state that changes somewhere else explains nothing: the same runs, and the rig saw only another list change.
  const elsewhere = driftOf({ runs, first: firstOf(ids), places, restored, reset: true, depends: DEPENDS, changes: seen({ 'baseline /things': ['$.items'] }, {}, {}, {}) });
  assert.deepEqual([elsewhere.scenarios_differing, elsewhere.drift, elsewhere.unexplained_without_reset], [5, 0, 5]);
  // Nor does a change between other runs than the ones whose outcomes differ.
  const late = driftOf({ runs, first: firstOf(ids), places, restored, reset: true, depends: DEPENDS, changes: seen({}, {}, { 'baseline /notes': ['$.items'] }, {}) });
  assert.deepEqual([late.drift, late.unexplained.map((s) => s.id).includes('item')], [0, true]);
  // With nothing observed at all, nothing is called drift.
  const unseen = driftOf({ runs, first: firstOf(ids), places, restored, reset: false });
  assert.deepEqual([unseen.state_reset_taken_out, unseen.scenarios_differing, unseen.drift, unseen.unexplained_without_reset], [false, 5, 0, 5]);
  // An application without a reset is read the same way: what the rig saw decides, not whether there was a reset.
  const bare = driftOf({ runs, first: firstOf(ids), places, restored, reset: false, depends: DEPENDS, changes });
  assert.deepEqual([bare.state_reset_taken_out, bare.drift, bare.unexplained_without_reset], [false, 2, 3]);
});

test('drift uses the actual run numbers and leaves gaps in a scenario’s outcomes unexplained', () => {
  const runs = [
    { outcomes: { gap: 'unchanged' } },
    { outcomes: { late: 'unchanged', aligned: 'unchanged' } },
    { outcomes: { gap: 'changed', late: 'changed', aligned: 'changed' } },
  ].map((run) => ({ seconds: 0, ...run }));
  const ids = ['gap', 'late', 'aligned'];
  const drift = driftOf({
    runs, first: firstOf(ids), places: [{}, {}, {}], restored: runs, reset: true,
    depends: { gap: ['baseline /notes'], late: ['baseline /notes'], aligned: ['candidate /notes'] },
    changes: seen({ 'baseline /notes': ['$.items'] }, { 'candidate /notes': ['$.items'] }, {}),
  });
  assert.deepEqual(drift.drift_scenarios, ['aligned']);
  assert.equal(drift.scenarios_differing, drift.by_the_rule_of_h4);
  assert.deepEqual(drift.examples[0].state_changed[0].between_runs, [2, 3]);
  assert.deepEqual(drift.unexplained.map((entry) => [entry.id, entry.no_state_change_seen[0]]), [
    ['gap', { between_runs: [1, 3], outcomes: ['unchanged', 'changed'], missing_outcome_between_runs: true }],
    ['late', { between_runs: [2, 3], outcomes: ['unchanged', 'changed'] }],
  ]);
  assert.match(driftLines({ state_drift: drift }).join('\n'), /intervening reports omitted the scenario between runs 1 and 3/);
});

// ───────────────────────────── what is said of it, and of what was not measured ─────────────────────────────

const completed = () => clone(saved.applications).filter((a) => !a.error);

test('round 1 measured every criterion it scored, and its results read as they did', () => {
  assert.deepEqual(notMeasured(clone(saved.applications)), []);
  for (const c of saved.criteria) assert.equal(metCell(c, []), c.met ? 'yes' : '**no**');
  // Round 1 recorded no reset and no experiment: said as that, and nothing is made up.
  const state = stateItems(saved);
  assert.deepEqual([state.applications_with_a_reset, state.state_reset_lines, state.state_reset_commands, state.drift_experiments_run, state.scenarios_drifted, state.scenarios_unexplained_without_reset], [0, 0, 0, 0, 0, 0]);
  assert.deepEqual(driftLines(saved.applications[0]), ['- reset configuration: 0 lines: none configured for this application; nothing is restored between its runs']);
  const lines = ownerLines(ownerItems(saved), saved).join('\n');
  assert.ok(!lines.includes('NOT MEASURED'));
  assert.match(lines, /- State \(ENGINE_QUALITY\.md §10\): 0 of 6 applications have a state\.reset configuration, 0 lines and 0 commands in all, counted as written and run by hand\. mailpit: reset configuration: 0 lines; grocy: reset configuration: 0 lines; /);
  assert.ok(lines.includes('  - mailpit: no state.reset: no reason on record'));
  assert.match(lines, /mailpit: the experiment was not run: not recorded \(results written before the experiment existed, or the rig was stopped before it\)/);
});

test('a criterion is printed as met only where it was measured', () => {
  const met = { id: 'H2', met: true, detail: '0 scenarios unchanged on success against a stand-in candidate, of 0 run' };
  assert.equal(metCell(met, []), 'yes');
  assert.equal(metCell(met, [{ criterion: 'H4', application: 'weaviate', because: 'x' }]), 'yes', 'what another criterion lacks is not this one\'s');
  assert.equal(metCell(met, [{ criterion: 'H2', application: 'komga', because: 'x' }, { criterion: 'H2', application: 'komga', because: 'y' }, { criterion: 'H2', application: 'umami', because: 'z' }]), '**NOT MEASURED** on komga, umami (see below); yes on what was measured');
  assert.equal(metCell(met, [{ criterion: 'H2', application: null, because: 'x' }]), '**NOT MEASURED** (see below): not a pass');
  assert.equal(metCell({ ...met, met: false }, []), '**no**');
  assert.equal(metCell({ ...met, met: false }, [{ criterion: 'H2', application: 'komga', because: 'x' }]), '**no** (and not measured on komga: see below)');
  assert.equal(metCell({ ...met, met: null }, []), 'see below');
  assert.deepEqual(notMeasuredLines([{ criterion: 'H2', application: 'komga', because: 'the engine wrote no report' }, { criterion: 'H5', application: null, because: 'no credential was searched for in any output' }]), [
    '- NOT MEASURED: H2 on komga: the engine wrote no report. What the table says of H2 is not established for it, and is never a pass.',
    '- NOT MEASURED: H5: no credential was searched for in any output. What the table says of H5 is not established by this round, and is never a pass.',
  ]);
});

test('what was not measured: a stand-in run without a report, runs whose state was not restored, and a round with nothing to count', () => {
  // The scoring is round 1's and reads "met" over nothing; that is not changed, and it is said here.
  const rows = completed();
  rows[0].stand_in.html = { scenarios: 0, unchanged_on_success: 0, baseline_answer_is_itself_empty: 0, names: [], stopped: false, no_report: true, exit: 101 };
  assert.equal(criteriaOf(clone(rows)).find((c) => c.id === 'H2').met, true);
  assert.deepEqual(notMeasured(rows), [{ criterion: 'H2', application: 'mailpit', because: 'the engine wrote no report in the comparison against a stand-in candidate that answers a web page (exit 101): nothing was measured there' }]);

  // Compared with writes and nothing restored: by what the selection says of it, or by what its first report shows.
  const writes = completed();
  writes[1].compared_with_writes = true;
  writes[2].default.mutating_scenarios = 12;
  writes[2].with_rules.mutating_scenarios = 12;
  assert.deepEqual(notMeasured(writes).map((entry) => [entry.criterion, entry.application]), [['H4', 'grocy'], ['H4', 'ctfd'], ['H4', 'ctfd']]);
  assert.match(notMeasured(writes)[1].because, /^it is compared with writes \(12 scenarios that change something, default configuration\) and no state\.reset is configured/);
  // With a reset that every report says was carried out, H4 is measured…
  const restoredRows = clone(writes);
  for (const row of [restoredRows[1], restoredRows[2]]) {
    row.onboarding.state_reset = { lines: 3 };
    row.default.state_by_run = { prepared: 20 };
    row.with_rules.state_by_run = { prepared: 19, equivalent: 1 };
  }
  assert.deepEqual(notMeasured(restoredRows), []);
  // … and with one whose reports do not all say so, it is not.
  restoredRows[2].default.state_by_run = { prepared: 17, not_verified: 2, 'not stated': 1 };
  assert.deepEqual(notMeasured(restoredRows), [{ criterion: 'H4', application: 'ctfd', because: 'a state.reset is configured, and in 3 of 20 identical runs (default configuration) the report does not say that the starting state was prepared (not_verified ×2, not stated ×1): ENGINE_QUALITY.md §10 counts runs made from an equivalent state' }]);

  // Nothing at all to count.
  const failed = clone(saved.applications).map((a) => ({ name: a.name, error: 'Error: did not come up' }));
  assert.deepEqual(criteriaOf(clone(failed)).filter((c) => /^H[2-6]$/.test(c.id)).map((c) => c.met), [true, true, true, true, true]);
  assert.deepEqual(notMeasured(failed).map((entry) => [entry.criterion, entry.application]), [['H2', null], ['H3', null], ['H4', null], ['H5', null], ['H6', null]]);
  // Applications that completed, and still nothing for some criteria to count.
  const thin = completed().map((a) => ({ ...a, credentials: null, identity_truth: undefined, secrets: { planted: 0, outputs_searched: 12, leaks: [] }, stand_in: { json: { ...a.stand_in.json, scenarios: 0 }, html: { ...a.stand_in.html, scenarios: 0 } } }));
  assert.deepEqual(notMeasured(thin).map((entry) => [entry.criterion, entry.because]), [
    ['H2', 'no scenario was run against a stand-in candidate'],
    ['H3', 'the rig knows no pair of its own on any application: no applied pair could be judged'],
    ['H5', 'no credential was searched for in any output'],
    ['H6', 'no run with rejected credentials was made'],
  ]);
  // Whatever it is handed, it says so and does not throw.
  assert.deepEqual(notMeasured(null).map((entry) => entry.criterion), ['H2', 'H3', 'H4', 'H5', 'H6']);
  assert.equal(notMeasured([{ name: 'x', stand_in: 7, default: { runs: 'n' } }]).length > 0, true);
});

test('the reset lines are reported with the configuration written by hand, and the experiment beside H4', () => {
  const out = clone(saved);
  const grocy = out.applications.find((a) => a.name === 'grocy');
  grocy.onboarding.lines_by_hand += 9;
  grocy.onboarding.commands = [...grocy.onboarding.commands.slice(0, -1), './save.sh', grocy.onboarding.commands.at(-1)];
  grocy.onboarding.state_reset = { lines: 9, lines_of_configuration: 3, lines_by_file: { 'restore.sh': 4, 'save.sh': 2 }, commands: ['./save.sh'], notes: ['the data is put back by a script'] };
  const entry = (id, operation, cause, outcomes, more = {}) => ({ id, operation, cause, outcomes_in_order: outcomes, differences_at: [], reads_it_depends_on: 2, state_changed: [], no_state_change_seen: [], steady_in_the_block_h4_counts: true, ...more });
  const drifted = [
    entry('openapi:GET /objects/{id}#valid', 'GET /objects/{id}', DRIFT, [MISSING, 'unchanged ×19'], { state_changed: [{ between_runs: [1, 2], outcomes: [MISSING, 'unchanged'], at: [{ read: 'baseline /objects', places: ['$'] }, { read: 'candidate /objects', places: ['$'] }] }] }),
    entry('openapi:GET /stock#valid', 'GET /stock', DRIFT, ['unchanged', 'changed ×19'], { differences_at: ['value_changed at body $[0].amount'], state_changed: [{ between_runs: [1, 2], outcomes: ['unchanged', 'changed'], at: [{ read: 'candidate /stock', places: ['$[*].amount'] }] }] }),
  ];
  const unexplained = [
    entry('openapi:GET /flaky#valid', 'GET /flaky', UNEXPLAINED, ['unchanged ×10', 'changed ×10'], { no_state_change_seen: [{ between_runs: [10, 11], outcomes: ['unchanged', 'changed'] }], steady_in_the_block_h4_counts: false, differences_at: ['value_changed at body $.n'] }),
    entry('openapi:POST /search#valid', 'POST /search', UNEXPLAINED, ['unchanged', 'inconclusive:identity_unresolved ×19'], { reads_it_depends_on: 0, no_state_change_seen: [{ between_runs: [1, 2], outcomes: ['unchanged', 'inconclusive:identity_unresolved'] }] }),
  ];
  grocy.state_drift = { runs: 20, state_reset_taken_out: true, started_from: 'the restored state: a comparison of no scenario, in which Parity carried out the state.reset and nothing else', scenarios: 282, scenarios_differing: 4, alternated_only_with_inconclusive_varies: 1, drift: 2, unexplained_without_reset: 2, by_reason: { [`${MISSING} → unchanged`]: 1, 'unchanged → changed': 1 }, locations: [{ read: 'baseline /objects', scenarios: 1, places: ['$'] }, { read: 'candidate /stock', scenarios: 1, places: ['$[*].amount'] }], examples: drifted, drift_scenarios: drifted.map((s) => s.id), unexplained, differed_in_the_block_h4_counts_as_well: 1, seconds_median: 2.1, observation: { reads: { baseline: 120, candidate: 118 }, paths_not_read: 0, requests: 5236, failed: 0, credentials: true, varying_by_themselves: 3 } };
  out.applications.find((a) => a.name === 'ctfd').state_drift = { error: 'no report in run 4 of 20 (exit 101): panicked' };
  const planka = out.applications.find((a) => a.name === 'planka');
  planka.onboarding.no_state_reset = 'eleven reads that change nothing (seen without Parity)';
  const items = ownerItems(out);
  assert.deepEqual([items.state.applications_with_a_reset, items.state.state_reset_lines, items.state.state_reset_commands, items.state.drift_experiments_run, items.state.scenarios_differing_without_resets, items.state.scenarios_drifted, items.state.scenarios_unexplained_without_reset], [1, 9, 1, 1, 4, 2, 2]);
  assert.deepEqual(items.state.by_application.find((row) => row.application === 'planka').no_state_reset, 'eleven reads that change nothing (seen without Parity)');
  const mine = items.manual_configuration.by_application.find((row) => row.application === 'grocy');
  assert.deepEqual(mine, { application: 'grocy', commands: 4, lines_by_hand: 13, of_which_state_reset: 9, rules_reviewed: mine.rules_reviewed, accept_commands: mine.accept_commands, notes: grocy.onboarding.notes ?? [] });
  assert.equal(items.manual_configuration.of_which_state_reset, 9);
  // No criterion reads any of it: the criteria of the altered file are those of round 1 but for S5, which counts the lines and the commands.
  const criteria = criteriaOf(clone(out.applications));
  assert.deepEqual(criteria.filter((c) => c.id !== 'S5'), saved.criteria.filter((c) => c.id !== 'S5'));
  assert.match(criteria.find((c) => c.id === 'S5').detail, /grocy: 4 commands, 13 lines/);
  assert.deepEqual(driftLines(grocy), [
    '- reset configuration: 9 lines written by hand (3 of state.reset in parity.yaml, 4 in restore.sh, 2 in save.sh) and 1 command run once by hand (./save.sh), counted in the 4 commands and 13 lines above: the data is put back by a script',
    '- state drift (beside H4, counted by no criterion): 20 identical runs with nothing restored before any of them (the state.reset taken out), the first from the restored state: a comparison of no scenario, in which Parity carried out the state.reset and nothing else. 4 of 282 scenarios gave another outcome from run to run: 2 DRIFT (the rig saw the state change at something the scenario depends on, between the runs that differed: not instability), 2 UNEXPLAINED WITHOUT RESET (listed below); 1 of them differ in the runs H4 counts as well; 1 more alternated only with "inconclusive: varies". The rig read the state itself before and after every run: 120 reads on the baseline and 118 on the candidate each time, 5236 requests in all. A run took 2.1 s here, and 3.17 s in the block H4 counts.',
    `  - drift, by what a user would see: ${MISSING} → unchanged ×1; unchanged → changed ×1`,
    '  - the state changed at baseline /objects ($): 1 scenarios that drifted depend on it',
    '  - the state changed at candidate /stock ($[*].amount): 1 scenarios that drifted depend on it',
    `  - drift: openapi:GET /objects/{id}#valid (GET /objects/{id}): ${MISSING}, then unchanged ×19; the state changed at baseline /objects ($); candidate /objects ($)`,
    '  - drift: openapi:GET /stock#valid (GET /stock): unchanged, then changed ×19; the state changed at candidate /stock ($[*].amount)',
    '  - UNEXPLAINED WITHOUT RESET: openapi:GET /flaky#valid (GET /flaky): unchanged ×10, then changed ×10; the rig saw no change at the 2 reads it depends on between runs 10 and 11 [differs in the runs H4 counts too]; differences reported at: value_changed at body $.n',
    '  - UNEXPLAINED WITHOUT RESET: openapi:POST /search#valid (POST /search): unchanged, then inconclusive:identity_unresolved ×19; the rig could read nothing it depends on',
  ]);
  // An application without a reset says why, and that what H4 counts for it was not restored either.
  planka.state_drift = { ...clone(grocy.state_drift), state_reset_taken_out: false, started_from: 'what the comparison before it left: the application has no state.reset' };
  const bare = driftLines(planka);
  assert.equal(bare[0], '- reset configuration: 0 lines: none is needed: eleven reads that change nothing (seen without Parity)');
  assert.match(bare[1], /^- state drift \(beside H4, counted by no criterion\): 20 identical runs with nothing restored before any of them, the first from what the comparison before it left: the application has no state\.reset\. 4 of 282 scenarios/);
  assert.equal(bare.at(-1), '  - NOTE: this application has no state.reset, so nothing was restored before the runs H4 counts either: 1 of the scenarios above differ in those runs as well, and what H4 counts for it there may be drift.');
  delete planka.state_drift;
  const lines = ownerLines(ownerItems(out), out).join('\n');
  assert.match(lines, /- State \(ENGINE_QUALITY\.md §10\): 1 of 6 applications have a state\.reset configuration, 9 lines and 1 commands in all, counted as written and run by hand\. mailpit: reset configuration: 0 lines; grocy: reset configuration: 9 lines; .*The state-drift experiment, the identical runs again with nothing restored, was run on 1: 4 scenarios gave another outcome from run to run, 2 of them drift and 2 unexplained without reset \(reported here, beside H4, and counted by no criterion\)\./);
  assert.ok(lines.includes('  - planka: no state.reset: eleven reads that change nothing (seen without Parity)'));
  assert.match(lines, / {2}- grocy: 20 identical runs with nothing restored before any of them/);
  assert.ok(lines.includes('\n    - UNEXPLAINED WITHOUT RESET: openapi:POST /search#valid (POST /search)'), 'every unexplained scenario is printed beside the criteria as well');
  // An experiment that did not complete is said once, as that; one that was never run, as that.
  assert.deepEqual(lines.split('\n').filter((line) => line.includes('ctfd: the experiment')), ['  - ctfd: the experiment did not complete: no report in run 4 of 20 (exit 101): panicked']);
  assert.ok(lines.includes('  - planka: the experiment was not run: not recorded (results written before the experiment existed, or the rig was stopped before it)'));
  assert.ok(!lines.includes('- unleash: the experiment'), 'an application without a complete result has none to speak of');
  assert.match(lines, /- Manual configuration: \d+ commands and \d+ hand-written lines \(9 of the lines reset configuration\) over 5 applications; .*grocy: 4 commands, 13 lines \(reset configuration: 9 lines\)/);
});

test('a reset that failed, a run with rejected credentials that stopped at the reset, and a stand-in run stopped at the state are said', () => {
  const rows = completed();
  rows[0].onboarding.state_reset = { lines: 3, lines_of_configuration: 3, lines_by_file: {}, commands: [], notes: [] };
  rows[0].default.state_by_run = { prepared: 20 };
  rows[0].with_rules.state_by_run = { prepared: 20 };
  rows[0].state_resets_failed = [{ step: 'identical runs, default configuration', attempt: 1, status: 'failed', message: '`./restore.sh` failed for the candidate environment: exit 1: no such container' }];
  rows[0].credentials.stopped_at_state_preparation = [{ which: 'both', state: 'failed', message: '`POST /reset` did not succeed on the baseline environment (401)', preflight: false }];
  rows[0].stand_in.html.state_not_prepared = 'failed';
  const lines = driftLines(rows[0]);
  assert.ok(lines.includes('- A STATE.RESET WAS NOT CARRIED OUT (identical runs, default configuration, attempt 1): failed: `./restore.sh` failed for the candidate environment: exit 1: no such container. Parity sent no scenario; the comparison was made again and this one is counted nowhere.'));
  assert.ok(lines.includes('- with rejected credentials (both), Parity stopped at the state.reset and never reached the preflight: failed: `POST /reset` did not succeed on the baseline environment (401). H6 counts a run stopped by the preflight; this one is counted as not stopped.'));
  // H2: nothing was compared against the stand-in there, and that is not "0 fabricated".
  assert.deepEqual(notMeasured(rows), [{ criterion: 'H2', application: 'mailpit', because: 'the comparison against a stand-in candidate that answers a web page was stopped before any scenario, because the state could not be prepared (state: failed): nothing was measured there' }]);
  // The scoring is not changed by any of it.
  assert.deepEqual(criteriaOf(clone(rows)), criteriaOf(completed()));
});

test('an application without a reset whose runs count as unstable what the experiment saw drift: H4 is not established for it, and that is said', () => {
  const rows = completed();
  const row = rows[1];
  row.onboarding.no_state_reset = 'reads that change nothing';
  row.default.unstable = 2;
  row.default.unstable_scenarios = [{ id: 'openapi:GET /stock#valid', outcomes: ['unchanged', 'changed'] }, { id: 'openapi:GET /flaky#valid', outcomes: ['unchanged', 'changed'] }];
  // The experiment saw one of the two drift: the state changed at what it reads. The other it could not explain.
  row.state_drift = { runs: 20, scenarios_differing: 2, drift: 1, unexplained_without_reset: 1, drift_scenarios: ['openapi:GET /stock#valid'], unexplained: [{ id: 'openapi:GET /flaky#valid' }] };
  assert.deepEqual(notMeasured(rows), [{ criterion: 'H4', application: 'grocy', because: 'it has no state.reset, and 1 of the scenarios H4 counts for it as unstable are scenarios the state-drift experiment saw drift: the rig saw the state change between runs at what they depend on (openapi:GET /stock#valid). What H4 counts there may be drift and not instability (ENGINE_QUALITY.md §10)' }]);
  // The count is not changed, and the table does not print it without saying so.
  const h4 = criteriaOf(clone(rows)).find((c) => c.id === 'H4');
  assert.deepEqual([h4.met, /^2 scenarios whose outcome differed/.test(h4.detail)], [false, true]);
  assert.equal(metCell(h4, notMeasured(rows)), '**no** (and not measured on grocy: see below)');
  // Drift that the runs H4 counts did not show takes nothing from H4; nor does anything on an application with a reset.
  row.default.unstable_scenarios = [{ id: 'openapi:GET /flaky#valid', outcomes: ['unchanged', 'changed'] }];
  assert.deepEqual(notMeasured(rows), []);
  row.default.unstable_scenarios.push({ id: 'openapi:GET /stock#valid', outcomes: ['unchanged', 'changed'] });
  row.onboarding.state_reset = { lines: 3 };
  row.default.state_by_run = { prepared: 20 };
  row.with_rules.state_by_run = { prepared: 20 };
  assert.deepEqual(notMeasured(rows), []);
});

test('a regression check is set beside the round it repeats, and alters nothing of it', () => {
  // The check: round 1's rows as another pass would have written them, one with a reset and its experiment, one lost again.
  const before = JSON.stringify(saved);
  const check = clone(saved);
  const mailpit = check.applications.find((a) => a.name === 'mailpit');
  mailpit.default.scenarios_changed_in_any_run = 2;
  mailpit.onboarding.lines_by_hand += 3;
  mailpit.onboarding.state_reset = { lines: 3, lines_of_configuration: 3, lines_by_file: {}, commands: [], notes: [] };
  mailpit.state_drift = { runs: 20, scenarios_differing: 3, drift: 2, unexplained_without_reset: 1 };
  const rows = besideTheRound(check, saved);
  assert.equal(JSON.stringify(saved), before, 'the round\'s results are read and not written');
  assert.deepEqual(rows.map((row) => row.application), ['mailpit', 'grocy', 'unleash', 'ctfd', 'traccar', 'planka']);
  const row = rows[0];
  const recorded = saved.applications[0];
  assert.deepEqual(row.in_the_round, { scenarios: 68, changed_in_some_run: 11, unstable: 0, runs_reporting_a_change_after_rules: '20 of 20', faults_detected: '12 of 23', faults_concealed: recorded.default.faults.concealed + recorded.with_rules.faults.concealed + recorded.with_rules.planted.concealed, reads_reached: '4 of 17', commands: 3, lines_by_hand: 4, of_which_reset: 0, seconds_median: 0.05 });
  assert.deepEqual([row.in_this_check.changed_in_some_run, row.in_this_check.lines_by_hand, row.in_this_check.of_which_reset, row.drift_without_resets], [2, 7, 3, { scenarios_differing: 3, drift: 2, unexplained_without_reset: 1 }]);
  // An application that has no result says so, on whichever side.
  const unleash = rows.find((entry) => entry.application === 'unleash');
  assert.deepEqual([unleash.in_the_round, unleash.in_this_check], [null, null]);
  assert.match(unleash.in_the_round_failed, /answered 429/);
  const lines = besideTheRoundLines(rows);
  assert.equal(lines[1], '## Beside the round');
  assert.match(lines[3], /^The round's own results are as they were recorded and are not altered by this check\. The two lines of an application are not the same measurement/);
  assert.ok(lines.includes('| mailpit | Round 1 as recorded (first contact, nothing restored) | 68 | 11 | 0 | 20 of 20 | 12 of 23 | 0 | 4 of 17 | 3 · 4 (0) | 0.05 s |'));
  assert.ok(lines.includes('| | This check (exposed application, state restored) | 68 | 2 | 0 | 20 of 20 | 12 of 23 | 0 | 4 of 17 | 3 · 7 (3) | 0.05 s |'));
  assert.ok(lines.includes('| | The same runs with nothing restored (state drift, counted by no criterion) | | | 3 differing: 2 drift, 1 unexplained | | | | | | |'));
  assert.ok(lines.some((line) => line.startsWith('| unleash | Round 1 as recorded (first contact, nothing restored) | no result: Error: GET http://127.0.0.1:19121/api/admin/projects/default/features/new-basket answered 429')));
  // An application the round did not have is said to be that.
  assert.equal(besideTheRound({ applications: [{ name: 'other', error: 'Error: did not come up' }] }, saved)[0].in_the_round_failed, 'not in the round');
});

test('the report says so when the rig of a continued pass is not the rig that ran it, or cannot be compared', () => {
  const items = ownerItems(saved);
  const said = (between) => ownerLines(items, { ...saved, rig_between_passes: between }).filter((line) => line.includes('THE RIG'));
  assert.deepEqual(said(null), []);
  assert.deepEqual(said({ earlier_revision: 'a'.repeat(40), revision: 'a'.repeat(40), files_that_differ: [] }), []);
  assert.deepEqual(said({ earlier_revision: 'a'.repeat(40), revision: 'b'.repeat(40), files_that_differ: ['scripts/eval/scoring.mjs'], allowed_by_the_operator: true }), [`- THE RIG CHANGED between the passes (allowed by the operator): scripts/eval/scoring.mjs differ between ${'a'.repeat(40)} and ${'b'.repeat(40)}. The rows carried over were measured by the earlier rig and are scored by this one.`]);
  assert.deepEqual(said({ earlier_revision: null, revision: 'b'.repeat(40), files_that_differ: null }), ['- THE RIG of the pass this one continues is not on record: the earlier pass recorded no revision. The rows carried over are scored by the rig as it is now.']);
  assert.match(said({ earlier_revision: 'c'.repeat(40), revision: 'b'.repeat(40), files_that_differ: null, allowed_by_the_operator: true })[0], /cannot be compared with this one \(b{40}\): that revision is not in this checkout/);
});

test('the requests of its own the rig sent again are reported by application', () => {
  const out = clone(saved);
  out.applications[2].rig_requests_sent_again = [{ request: 'GET /api/admin/projects', after: '429', times: 5 }, { request: 'POST /api/admin/features', after: '429', times: 1 }];
  const items = ownerItems(out);
  assert.deepEqual(items.rig_requests_sent_again, [{ application: 'unleash', requests: out.applications[2].rig_requests_sent_again }]);
  assert.ok(ownerLines(items, out).includes('- the rig sent requests of its own again: unleash: GET /api/admin/projects after 429 ×5; POST /api/admin/features after 429 ×1'));
  assert.deepEqual(ownerItems(saved).rig_requests_sent_again, []);
});
