// The amendment of 29 November 2026 (ENGINE_QUALITY.md §10) changed how a run is prepared and
// what is reported beside the criteria. It changed nothing of how a run is read or a
// criterion is computed. That is held here against the repository's own history.
//
//   node --test tests/acceptance/rig/
//
// The revision compared with is the last one before the amendment reached the rig. What is
// measured is in three files, which must be what they were then, byte for byte: what is read
// out of a report (observing.mjs), how the criteria are computed from it (scoring.mjs), and
// the proxy, the faults and the running of the engine (harness.mjs). In the acceptance
// program itself the block of identical runs, which is what H4, S1, S2 and S6 are counted
// from, must be the loop it was but for the differences written out below.
//
// That the amended block then hands H4 exactly what the engine reported, run by run, with a
// reset and without one, is in end-to-end.test.mjs, which runs the program.
//
// Nothing here runs Parity or starts an application.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
/** The last revision of the rig before the amendment: "A failure of time to start the engine is the rig's own …". */
const BEFORE = 'd5d8485';
const then = (file) => {
  try {
    return execFileSync('git', ['show', `${BEFORE}:${file}`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 });
  } catch {
    return null;
  }
};
const now = (file) => readFileSync(path.join(ROOT, file), 'utf8');

test('what is read out of a report, how the criteria are computed and how a fault is applied are what they were before the amendment', (t) => {
  if (then('scripts/eval/scoring.mjs') === null) return t.skip(`revision ${BEFORE} is not in this checkout`);
  for (const file of ['scripts/eval/scoring.mjs', 'scripts/eval/observing.mjs', 'scripts/eval/harness.mjs']) assert.equal(now(file), then(file), `${file} differs from what it was at ${BEFORE}`);
});

/** The statements of the block of identical runs in a text of the acceptance program: no comments, no blank lines, no indentation. */
function blockIn(text) {
  const from = text.indexOf('const identical = async (label) => {');
  assert.ok(from > 0, 'the block of identical runs is where it was');
  const body = text.slice(from, text.indexOf('\n      };\n', from));
  return body.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('//'));
}

test('the block of identical runs is the loop it was: a comparison is made through the check that its reset was carried out, and three things are noted for the report', (t) => {
  const before = then('scripts/eval/acceptance.mjs');
  if (before === null) return t.skip(`revision ${BEFORE} is not in this checkout`);
  const was = blockIn(before);
  const is = blockIn(now('scripts/eval/acceptance.mjs'));
  assert.deepEqual(was, [
    'const identical = async (label) => {',
    'const runs = [];',
    'for (let i = 0; i < REPEATS; i++) {',
    'const run = await compare();',
    'const r = reportWritten();',
    'if (!r) throw engineFailed(`${label}: no report (exit ${run.code}): ${run.out.slice(0, 300)}`);',
    'runs.push(runOf(run, r));',
    'if (i === 0) writeFileSync(path.join(dir, `${label}-1.json`), JSON.stringify(r));',
    '}',
    'return blockOf(runs, JSON.parse(readFileSync(path.join(dir, `${label}-1.json`), \'utf8\')));',
  ]);
  // Every difference, and why none of them is a measurement:
  const differences = {
    // The comparison and the reading of its report, made by `comparePrepared`: the same two
    // calls, and again when the report says the state.reset was not carried out (no scenario
    // was sent in that comparison, so it is no run).
    'const { run, r } = await comparePrepared(label);': ['const run = await compare();', 'const r = reportWritten();'],
    // What each report says of the starting state, kept for the report beside H4.
    'const states = [];': [],
    'states.push(String(r.state?.status ?? \'not stated\'));': [],
    'block.stats.state_by_run = countBy(states);': [],
    // How many scenarios of the first run change something: for the report.
    'block.stats.mutating_scenarios = block.first.scenarios.filter((s) => s.mutating === true).length;': [],
    // The block is computed by the same call on the same arguments, and kept with its runs for the state-drift experiment to be read against.
    'const block = blockOf(runs, JSON.parse(readFileSync(path.join(dir, `${label}-1.json`), \'utf8\')));': [],
    'latest = Object.assign(block, { runs });': [],
    'return latest;': ['return blockOf(runs, JSON.parse(readFileSync(path.join(dir, `${label}-1.json`), \'utf8\')));'],
  };
  const undone = is.flatMap((line) => differences[line] ?? [line]);
  assert.deepEqual(undone, was, 'the block differs from what it was by more than the differences written out in this test');
  for (const line of Object.keys(differences)) assert.ok(is.includes(line), `a difference this test explains is no longer there: ${line}`);
});

test('a comparison whose reset was carried out is read at once: the check makes no second comparison and alters no report', () => {
  const text = now('scripts/eval/acceptance.mjs');
  const from = text.indexOf('const comparePrepared = async (what) => {');
  const body = text.slice(from, text.indexOf('\n      };\n', from)).split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('//'));
  // Its first four statements: compare, read the report, and return both unless a reset is
  // configured and the report says it was not carried out.
  assert.deepEqual(body.slice(0, 6), [
    'const comparePrepared = async (what) => {',
    'for (let attempt = 1; ; attempt++) {',
    'const out = await compare();',
    'const r = reportWritten();',
    'const status = r?.state?.status;',
    'if (!reset || !r || ![\'failed\', \'differs\'].includes(status)) return { run: out, r };',
  ]);
});
