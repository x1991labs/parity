// Keeping what a round wrote, and continuing a round that lost an application.
//
//   node --test tests/acceptance/rig/
//
// Nothing here runs Parity or starts an application.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { rescore } from '../../../scripts/eval/rescore.mjs';
import { carryOver, failureOf, fresh, leftBehind, refusal, replaceable } from '../../../scripts/eval/round.mjs';
import { criteriaOf } from '../../../scripts/eval/scoring.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const saved = JSON.parse(readFileSync(path.join(ROOT, 'tests/acceptance/round-1/results-303d750.json'), 'utf8'));
const clone = (value) => JSON.parse(JSON.stringify(value));
/**
 * Round 1 as the rig would save it now. Unleash was lost when its rate limit answered 429 to
 * the rig's own `truth()`, after the default runs and faults: the rig of round 1 did not
 * record the step, the rig of round 2 does.
 */
const round1 = () => {
  const copy = clone(saved);
  copy.applications.find((row) => row.name === 'unleash').failed = { step: 'truth()', whose: 'rig', engine_runs: 52 };
  return copy;
};

test('a file that exists is never written over', () => {
  const taken = new Set(['/r/results-abc1234.json', '/r/results-abc1234-2.json', '/r/reports/umami-default-1.json.gz']);
  const exists = (file) => taken.has(file);
  assert.equal(fresh('/r/results-0000000.json', exists), '/r/results-0000000.json');
  assert.equal(fresh('/r/results-abc1234.json', exists), '/r/results-abc1234-3.json');
  assert.equal(fresh('/r/reports/umami-default-1.json.gz', exists), '/r/reports/umami-default-1-2.json.gz');
  assert.equal(fresh('/r/reports/umami-with-rules-1.json.gz', exists), '/r/reports/umami-with-rules-1.json.gz');
});

test('round 1, had its lost application been replaced: five rows carried, the lost one kept apart', () => {
  // Unleash was lost to a 429 answered to the rig. Its reserve would have run in a second pass.
  const substitutions = [{ lost: 'unleash', replaced_by: 'linkding', reserve_number: 1 }];
  const { kept, lost } = carryOver(round1(), substitutions, ['linkding']);
  assert.deepEqual(kept.map((row) => row.name), ['mailpit', 'grocy', 'ctfd', 'traccar', 'planka']);
  assert.deepEqual(kept, saved.applications.filter((row) => row.name !== 'unleash'), 'carried as they were written');
  assert.equal(lost.length, 1);
  assert.equal(lost[0].name, 'unleash');
  assert.equal(lost[0].replaced_by, 'linkding');
  assert.match(lost[0].error, /answered 429/);
  // The five carried rows are scored exactly as they were: the lost application no longer
  // stands among the applications, and the criteria that sum over them do not move.
  const before = criteriaOf(clone(saved.applications));
  const after = criteriaOf(clone(kept));
  for (const id of ['H1', 'H2', 'H3', 'H4', 'H5', 'H6']) assert.deepEqual(after.find((c) => c.id === id), before.find((c) => c.id === id), id);
  assert.match(after.find((c) => c.id === 'S1').detail, /^met on 1 of 5 applications\./);
});

test('an application that already ran is not run again, whatever became of it', () => {
  assert.throws(() => carryOver(saved, [], ['mailpit']), /mailpit already ran in the earlier pass/);
  assert.throws(() => carryOver(round1(), [{ lost: 'unleash', replaced_by: 'linkding' }], ['unleash']), /unleash already ran/);
});

test('an application that completed is not replaced', () => {
  assert.throws(() => carryOver(saved, [{ lost: 'grocy', replaced_by: 'linkding' }], ['linkding']), /grocy completed in the earlier pass: a completed application is not replaced/);
});

test('an application that failed and is not replaced stays, as a failure', () => {
  const { kept, lost } = carryOver(saved, [], ['linkding']);
  assert.equal(kept.length, 6);
  assert.match(kept.find((row) => row.name === 'unleash').error, /429/);
  assert.deepEqual(lost, []);
});

test('an application the rig was stopped on is marked: it was exposed and is not run again', () => {
  const interrupted = clone(saved);
  interrupted.applications = [...interrupted.applications.slice(0, 2), { name: 'ctfd', what: 'CTFd', started_at: '2026-11-29T03:00:00.000Z' }];
  delete interrupted.criteria;
  const { kept } = carryOver(interrupted, [], ['traccar', 'planka']);
  assert.match(kept.find((row) => row.name === 'ctfd').error, /^interrupted: the rig stopped while this application was being run/);
  assert.throws(() => carryOver(interrupted, [], ['ctfd']), /ctfd already ran/);
  // It can be replaced from the reserve list like any lost application.
  const replaced = carryOver(interrupted, [{ lost: 'ctfd', replaced_by: 'shlink' }], ['shlink', 'traccar', 'planka']);
  assert.deepEqual(replaced.kept.map((row) => row.name), ['mailpit', 'grocy']);
  assert.equal(replaced.lost[0].name, 'ctfd');
  assert.match(replaced.lost[0].error, /^interrupted/);
});

test('a replacement needs something to replace', () => {
  assert.throws(() => carryOver(saved, [{ lost: 'weaviate', replaced_by: 'shlink' }], ['shlink']), /weaviate is not in the earlier pass and was not replaced before it/);
  // Unless it was replaced before that pass started, and the pass says so.
  const earlier = { ...clone(saved), substitutions: [{ lost: 'weaviate', replaced_by: 'shlink' }] };
  assert.doesNotThrow(() => carryOver({ ...round1(), substitutions: earlier.substitutions }, [{ lost: 'weaviate', replaced_by: 'shlink' }, { lost: 'unleash', replaced_by: 'flipt' }], ['flipt']));
});

test('the lost applications of an earlier continuation stay on the record', () => {
  const earlier = { ...round1(), lost_applications: [{ name: 'umami', replaced_by: 'shlink', error: 'did not start' }] };
  const { lost } = carryOver(earlier, [{ lost: 'unleash', replaced_by: 'flipt' }], ['flipt']);
  assert.deepEqual(lost.map((row) => row.name), ['umami', 'unleash']);
});

test('a saved results file can be scored again and agrees with itself; an altered one does not', () => {
  const round1 = rescore(saved);
  assert.deepEqual(round1.disagreements, []);
  assert.deepEqual(JSON.parse(JSON.stringify(round1.criteria)), saved.criteria);
  const altered = clone(saved);
  altered.criteria.find((c) => c.id === 'H1').met = true;
  assert.match(rescore(altered).disagreements[0], /^H1: the file says met .*; its observations give not met/);
  const tampered = clone(saved);
  tampered.applications.find((a) => a.name === 'ctfd').with_rules.faults.concealed = 0;
  assert.ok(rescore(tampered).disagreements.some((line) => line.startsWith('H1:')), 'a changed observation no longer gives the saved criteria');
});

// ───────────────────────────── which applications may be replaced ─────────────────────────────

/** A row as a pass leaves it: `blocks` says how much of the protocol it holds. */
const row = (name, { error, failed, reached, blocks = [] } = {}) => ({
  name,
  started_at: '2026-12-01T10:00:00.000Z',
  ...(blocks.includes('onboarding') ? { onboarding: { commands: [], lines_by_hand: 0 } } : {}),
  ...(blocks.includes('default') ? { default: { runs: 20, scenarios: 100, unstable: 3, faults: { injected: 30, concealed: 2 } } } : {}),
  ...(error ? { error, finished_at: '2026-12-01T10:20:00.000Z' } : {}),
  ...(failed ? { failed } : {}),
  ...(reached ? { reached } : {}),
});
const replacing = (lost, extra = {}) => [{ lost, replaced_by: 'shlink', reserve_number: 1, ...extra }];

test('an application the rig could not set up may be replaced; one the engine failed on is a result and may not', () => {
  // ENGINE_QUALITY.md §4: "Rig failures are not results. An application the rig could not set
  // up is replaced by the next on a reserve list fixed in advance".
  const cases = [
    // The application never came up: the engine was never run on it.
    [row('komga', { error: 'Error: start(): gave up waiting', failed: { step: 'start()', whose: 'rig', engine_runs: 0 } }), true],
    // The rig's own request was refused after the engine had run (round 1's Unleash).
    [row('komga', { error: 'Error: GET /x answered 429', failed: { step: 'truth()', whose: 'rig', engine_runs: 52 }, blocks: ['onboarding', 'default'] }), true],
    // The engine wrote no report in the block after the rules.
    [row('komga', { error: "Error: with-rules: no report (exit 101): thread 'main' panicked", failed: { step: 'identical runs, rules accepted', whose: 'engine', engine_runs: 143 }, blocks: ['onboarding', 'default'] }), false],
    [row('komga', { error: 'Error: rules accept failed: unknown rule', failed: { step: 'accepting the proposed rules', whose: 'engine', engine_runs: 60 }, blocks: ['onboarding', 'default'] }), false],
    // Something broke while the rig was reading what the engine wrote: nobody's established failure.
    [row('komga', { error: "TypeError: Cannot read properties of undefined (reading 'map')", failed: { step: 'faults, default configuration', whose: 'not established', engine_runs: 31 }, blocks: ['onboarding', 'default'] }), false],
    // The rig was stopped (the operator killed a run the engine hung in) with the engine at work.
    [row('komga', { reached: { step: 'faults, default configuration', engine_runs: 37 }, blocks: ['onboarding', 'default'] }), false],
    // The rig was stopped while the application was starting.
    [row('komga', { reached: { step: 'start()', engine_runs: 0 } }), true],
  ];
  for (const [komga, may] of cases) {
    assert.equal(replaceable(komga), may, komga.error ?? komga.reached.step);
    const earlier = { applications: [row('jellyfin', { blocks: ['onboarding', 'default'] }), komga], substitutions: [] };
    if (may) {
      const { kept, lost } = carryOver(earlier, replacing('komga'), ['shlink']);
      assert.deepEqual([kept.map((r) => r.name), lost.map((r) => [r.name, r.replaced_by])], [['jellyfin'], [['komga', 'shlink']]]);
    } else {
      assert.throws(() => carryOver(earlier, replacing('komga'), ['shlink']), /komga is not replaced: the engine had been run on it \d+ times, and it (failed|was stopped) at ".+" \((the engine's own step|not established to be the rig's failure)\).*one the engine failed on is a result, and stays among the six as a failure/);
      // Unless the operator said so by name, which `planPass` writes into the record of the replacement.
      const { lost } = carryOver(earlier, replacing('komga', { after_the_engine_ran: { allowed_by_the_operator: true } }), ['shlink']);
      assert.deepEqual(lost.map((r) => r.name), ['komga']);
      // Not replaced, it stays among the applications, as the failure it is.
      const stays = carryOver(earlier, [], ['shlink']);
      assert.deepEqual(stays.kept.map((r) => r.name), ['jellyfin', 'komga']);
      assert.ok(stays.kept[1].error);
    }
  }
  assert.deepEqual(failureOf(cases[2][0]), { step: 'identical runs, rules accepted', engine_runs: 143, engine_ran: true, whose: 'engine' });
});

test('a row written before steps were recorded: the engine ran if the row holds anything of the protocol, and whose failure it was is not established', () => {
  const unleash = saved.applications.find((a) => a.name === 'unleash');
  assert.deepEqual(failureOf(unleash), { step: 'not recorded', engine_runs: null, engine_ran: true, whose: 'not established' });
  assert.throws(() => carryOver(saved, [{ lost: 'unleash', replaced_by: 'linkding' }], ['linkding']), /unleash is not replaced: the engine had been run on it, and it failed at "not recorded"/);
  assert.equal(failureOf({ name: 'x', error: 'did not start' }).engine_ran, false);
});

test('an application the rig was stopped on says how far it had got', () => {
  const earlier = { applications: [row('jellyfin', { reached: { step: 'faults, default configuration', engine_runs: 37 }, blocks: ['onboarding', 'default'] }), row('komga', { reached: { step: 'start()', engine_runs: 0 } })] };
  const { kept } = carryOver(earlier, [], ['weaviate']);
  assert.equal(kept[0].error, 'interrupted: the rig stopped while this application was being run (at "faults, default configuration", after 37 runs of the engine); it was exposed to the engine and is not run again');
  assert.equal(kept[1].error, 'interrupted: the rig stopped while this application was being run (at "start()", before the engine was run on it); it is not run again in this round');
});

// ───────────────────────────── a round that was stopped is not started again from nothing ─────────────────────────────

test('what a stopped pass left in the working directory must be accounted for by the pass that runs next', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rig-round-'));
  try {
    const file = path.join(dir, 'results.json');
    assert.deepEqual(leftBehind(file, null), [], 'no file: nothing was started');
    // Jellyfin completed, Komga was being run when the rig was stopped; four were never started.
    const jellyfin = { name: 'jellyfin', started_at: '2026-12-01T10:00:00.000Z', finished_at: '2026-12-01T10:30:00.000Z', secrets: { leaks: [] } };
    const komga = { name: 'komga', started_at: '2026-12-01T10:30:05.000Z', reached: { step: 'identical runs, default configuration', engine_runs: 9 } };
    const stopped = { round: 2, applications: [jellyfin, komga], lost_applications: [] };
    writeFileSync(file, JSON.stringify(stopped));
    // Started again from nothing: both would be run a second time.
    assert.deepEqual(leftBehind(file, null).map((r) => r.name), ['jellyfin', 'komga']);
    assert.equal(refusal(leftBehind(file, null), file, 2).message, `the working directory of round 2 holds a pass that this one does not continue: jellyfin (completed), komga (started, not finished). An application is run once, and its first run is the measurement. To run only what that pass never started: --continue ${file}`);
    // Continued: every row is accounted for, whether the file itself is named or a copy of it.
    assert.deepEqual(leftBehind(file, stopped), []);
    assert.deepEqual(leftBehind(file, clone(stopped)), []);
    // Continuing an OLDER file than the one in the working directory leaves a row out.
    assert.deepEqual(leftBehind(file, { applications: [jellyfin] }).map((r) => r.name), ['komga']);
    // The same application started at another time is another run of it.
    assert.deepEqual(leftBehind(file, { applications: [jellyfin, { ...komga, started_at: '2026-12-01T09:00:00.000Z' }] }).map((r) => r.name), ['komga']);
    // A lost application of the stopped pass is a row like any other.
    writeFileSync(file, JSON.stringify({ ...stopped, lost_applications: [{ name: 'umami', started_at: '2026-12-01T09:00:00.000Z', error: 'did not start', replaced_by: 'shlink' }] }));
    assert.deepEqual(leftBehind(file, stopped).map((r) => r.name), ['umami']);
    // A file that cannot be read is not passed over.
    writeFileSync(file, '{"round":2,"applications":[{"name":"jelly');
    assert.throws(() => leftBehind(file, null), /results\.json is there and cannot be read .*a pass of this round was stopped.*nothing was started/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
