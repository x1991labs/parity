// Equivalent state before each identical run, and the state-drift experiment
// (ENGINE_QUALITY.md §10): the parts of it that need no engine.
//
//   node --test tests/acceptance/rig/
//
// Held here: that every line of an application's state.reset configuration is counted, the
// lines of a script it runs included; that the configuration is written into a project and
// taken out of it again without touching anything else; that the experiment calls a scenario
// drifted only when it is steady with state restored, by the very rule H4 is computed with;
// and that what was not measured is said. The whole of it, run through the acceptance
// program with the stand-in engine, is in end-to-end.test.mjs.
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
import { driftLines, metCell, notMeasured, notMeasuredLines, ownerItems, ownerLines, stateItems } from '../../../scripts/eval/reporting.mjs';
import { criteriaOf } from '../../../scripts/eval/scoring.mjs';
import { driftOf, inOrder, resetOf, unstableIn, whereOf, withoutReset, writeReset } from '../../../scripts/eval/state.mjs';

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

test('drift is what differs with nothing restored and is steady with state restored; what differs either way is what H4 counts', () => {
  const ids = ['item', 'flaky', 'varies', 'steady', 'list'];
  // The block H4 counts: state restored before each run.
  const restored = block({ item: [MISSING, MISSING, MISSING, MISSING], flaky: ['unchanged', 'changed', 'unchanged', 'changed'], varies: ['unchanged', VARIES, 'unchanged', 'unchanged'], steady: ['unchanged', 'unchanged', 'unchanged', 'unchanged'], list: ['unchanged', 'unchanged', 'unchanged', 'unchanged'] });
  // The experiment: the first run from the restored state, then nothing restored.
  const runs = block({ item: [MISSING, 'unchanged', 'unchanged', 'unchanged'], flaky: ['changed', 'unchanged', 'changed', 'unchanged'], varies: ['unchanged', 'unchanged', VARIES, 'unchanged'], steady: ['unchanged', 'unchanged', 'unchanged', 'unchanged'], list: ['unchanged', 'changed', 'changed', 'changed'] });
  const places = runs.map((run) => Object.fromEntries(ids.map((id) => [id, { operation: `GET /${id}`, name: id, differences: run.outcomes[id] === 'changed' ? [`value_changed at body $.${id}`] : [] }])));
  const drift = driftOf({ runs, first: firstOf(ids), places, restored, reset: true });
  assert.deepEqual({ runs: drift.runs, taken_out: drift.state_reset_taken_out, nothing_restored: drift.runs_with_nothing_restored, scenarios: drift.scenarios }, { runs: 4, taken_out: true, nothing_restored: 3, scenarios: 5 });
  // Three scenarios gave another outcome from run to run: two drifted, one differs with state restored too.
  assert.deepEqual([drift.scenarios_whose_outcome_differed_between_runs, drift.drifted, drift.differed_in_the_block_h4_counts_as_well, drift.alternated_only_with_inconclusive_varies, drift.by_the_rule_of_h4], [3, 2, 1, 1, 3]);
  assert.deepEqual(drift.by_scenario, [
    { id: 'item', operation: 'GET /item', outcomes_in_order: [MISSING, 'unchanged ×3'], differences_at: [], steady_in_the_block_h4_counts: true },
    { id: 'flaky', operation: 'GET /flaky', outcomes_in_order: ['changed', 'unchanged', 'changed', 'unchanged'], differences_at: ['value_changed at body $.flaky'], steady_in_the_block_h4_counts: false },
    { id: 'list', operation: 'GET /list', outcomes_in_order: ['unchanged', 'changed ×3'], differences_at: ['value_changed at body $.list'], steady_in_the_block_h4_counts: true },
  ]);
  // The same runs on an application that has no reset: nothing was restored in either block,
  // so nothing is called drift, and what differed is listed as it is.
  const bare = driftOf({ runs, first: firstOf(ids), places, restored, reset: false });
  assert.deepEqual([bare.state_reset_taken_out, bare.runs_with_nothing_restored, bare.scenarios_whose_outcome_differed_between_runs, bare.drifted, bare.differed_in_the_block_h4_counts_as_well], [false, 4, 3, null, 1]);
  assert.equal(bare.by_scenario.length, 3);
});

// ───────────────────────────── what is said of it, and of what was not measured ─────────────────────────────

const completed = () => clone(saved.applications).filter((a) => !a.error);

test('round 1 measured every criterion it scored, and its results read as they did', () => {
  assert.deepEqual(notMeasured(clone(saved.applications)), []);
  for (const c of saved.criteria) assert.equal(metCell(c, []), c.met ? 'yes' : '**no**');
  // Round 1 recorded no reset and no experiment: said as that, and nothing is made up.
  const state = stateItems(saved);
  assert.deepEqual([state.applications_with_a_reset, state.state_reset_lines, state.drift_experiments_run, state.scenarios_drifted], [0, 0, 0, 0]);
  assert.deepEqual(driftLines(saved.applications[0]), ['- state.reset: none configured for this application; nothing is restored between its runs']);
  const lines = ownerLines(ownerItems(saved), saved).join('\n');
  assert.ok(!lines.includes('NOT MEASURED'));
  assert.match(lines, /- State \(ENGINE_QUALITY\.md §10\): 0 of 6 applications have a state\.reset configuration, 0 lines in all/);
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
  const weaviate = out.applications.find((a) => a.name === 'grocy');
  weaviate.onboarding.lines_by_hand += 9;
  weaviate.onboarding.state_reset = { lines: 9, lines_of_configuration: 6, lines_by_file: { 'restore.sh': 3 }, notes: ['the data is put back by a script'] };
  weaviate.state_drift = { runs: 20, state_reset_taken_out: true, runs_with_nothing_restored: 19, scenarios: 282, scenarios_whose_outcome_differed_between_runs: 3, alternated_only_with_inconclusive_varies: 1, drifted: 2, differed_in_the_block_h4_counts_as_well: 1, by_scenario: [
    { id: 'openapi:GET /objects/{id}#valid', operation: 'GET /objects/{id}', outcomes_in_order: [MISSING, 'unchanged ×19'], differences_at: [], steady_in_the_block_h4_counts: true },
    { id: 'openapi:GET /stock#valid', operation: 'GET /stock', outcomes_in_order: ['unchanged', 'changed ×19'], differences_at: ['value_changed at body $[0].amount'], steady_in_the_block_h4_counts: true },
    { id: 'openapi:GET /flaky#valid', operation: 'GET /flaky', outcomes_in_order: ['unchanged ×10', 'changed ×10'], differences_at: [], steady_in_the_block_h4_counts: false },
  ] };
  out.applications.find((a) => a.name === 'ctfd').state_drift = { error: 'no report in run 4 of 20 (exit 101): panicked' };
  const items = ownerItems(out);
  assert.deepEqual([items.state.applications_with_a_reset, items.state.state_reset_lines, items.state.drift_experiments_run, items.state.scenarios_drifted], [1, 9, 1, 2]);
  assert.deepEqual(items.manual_configuration.by_application.find((row) => row.application === 'grocy'), { application: 'grocy', commands: 3, lines_by_hand: 13, of_which_state_reset: 9, rules_reviewed: items.manual_configuration.by_application.find((row) => row.application === 'grocy').rules_reviewed, accept_commands: items.manual_configuration.by_application.find((row) => row.application === 'grocy').accept_commands, notes: weaviate.onboarding.notes ?? [] });
  assert.equal(items.manual_configuration.of_which_state_reset, 9);
  // No criterion reads any of it: the criteria of the altered file are those of round 1 but for S5, which counts the lines.
  const criteria = criteriaOf(clone(out.applications));
  assert.deepEqual(criteria.filter((c) => c.id !== 'S5'), saved.criteria.filter((c) => c.id !== 'S5'));
  assert.match(criteria.find((c) => c.id === 'S5').detail, /grocy: 3 commands, 13 lines/);
  assert.deepEqual(driftLines(weaviate), [
    '- state.reset: 9 lines written by hand (6 of configuration, 3 in restore.sh), counted in the 13 lines above: the data is put back by a script',
    '- state drift (beside H4, counted by no criterion): 20 identical runs, the first from the restored state and the other 19 with the state.reset taken out and nothing restored. 3 of 282 scenarios gave another outcome from run to run: 2 DRIFTED (steady when state is restored: not instability), 1 differed with state restored as well (H4 counts those); 1 more alternated only with "inconclusive: varies"',
    '  - openapi:GET /objects/{id}#valid (GET /objects/{id}): inconclusive:prerequisite_missing, then unchanged ×19',
    '  - openapi:GET /stock#valid (GET /stock): unchanged, then changed ×19; differences reported at: value_changed at body $[0].amount',
    '  - openapi:GET /flaky#valid (GET /flaky): unchanged ×10, then changed ×10 [differs in the runs H4 counts too]',
  ]);
  const lines = ownerLines(items, out).join('\n');
  assert.match(lines, /- State \(ENGINE_QUALITY\.md §10\): 1 of 6 applications have a state\.reset configuration, 9 lines in all, counted as written by hand\. The state-drift experiment, the identical runs again with nothing restored, was run on 1: 2 scenarios drifted \(reported here, beside H4, and counted by no criterion\)\./);
  assert.match(lines, / {2}- grocy: 20 identical runs, the first from the restored state/);
  // An experiment that did not complete is said once, as that; one that was never run, as that.
  assert.deepEqual(lines.split('\n').filter((line) => line.startsWith('  - ctfd: ')), ['  - ctfd: the experiment did not complete: no report in run 4 of 20 (exit 101): panicked']);
  assert.ok(lines.includes('  - planka: the experiment was not run: not recorded (results written before the experiment existed, or the rig was stopped before it)'));
  assert.ok(!lines.includes('- unleash: the experiment'), 'an application without a complete result has none to speak of');
  assert.match(lines, /- Manual configuration: \d+ commands and \d+ hand-written lines \(9 of them state\.reset configuration\) over 5 applications; .*grocy: 3 commands, 13 lines \(9 for state\.reset\)/);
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
