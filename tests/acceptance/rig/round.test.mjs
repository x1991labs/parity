// Keeping what a round wrote, and continuing a round that lost an application.
//
//   node --test tests/acceptance/rig/
//
// Nothing here runs Parity or starts an application.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { rescore } from '../../../scripts/eval/rescore.mjs';
import { carryOver, fresh } from '../../../scripts/eval/round.mjs';
import { criteriaOf } from '../../../scripts/eval/scoring.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const saved = JSON.parse(readFileSync(path.join(ROOT, 'tests/acceptance/round-1/results-303d750.json'), 'utf8'));
const clone = (value) => JSON.parse(JSON.stringify(value));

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
  const { kept, lost } = carryOver(saved, substitutions, ['linkding']);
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
  assert.throws(() => carryOver(saved, [{ lost: 'unleash', replaced_by: 'linkding' }], ['unleash']), /unleash already ran/);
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
  assert.doesNotThrow(() => carryOver(earlier, [{ lost: 'weaviate', replaced_by: 'shlink' }, { lost: 'unleash', replaced_by: 'flipt' }], ['flipt']));
});

test('the lost applications of an earlier continuation stay on the record', () => {
  const earlier = { ...clone(saved), lost_applications: [{ name: 'umami', replaced_by: 'shlink', error: 'did not start' }] };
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
