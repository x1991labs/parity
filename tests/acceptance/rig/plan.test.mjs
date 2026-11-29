// What a pass of round 2 runs: the six, a reserve for an application lost before the round, or
// only the replacement of one lost during it.
//
//   node --test tests/acceptance/rig/
//
// scripts/eval-acceptance-2.mjs decides this with `planPass` before it starts anything. The
// script itself is never run by a test: running it is the round. Importing the targets starts
// nothing.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { carryOver, planPass } from '../../../scripts/eval/round.mjs';
import { rulesBroken, substitute } from '../../../scripts/eval/targets-acceptance-2.mjs';

const plan = (options) => planPass({ lost: [], earlier: null, existing: [], substitute, rulesBroken, ...options });
const names = (targets) => targets.map((t) => t.name);
const row = (name, error) => (error ? { name, error } : { name, default: {}, with_rules: {}, secrets: { leaks: [] } });

test('the round as selected: the six, nothing replaced, no deviation', () => {
  const { targets, substitutions, deviations } = plan({});
  assert.deepEqual(names(targets), ['jellyfin', 'komga', 'weaviate', 'influxdb', 'umami', 'linkding']);
  assert.deepEqual([substitutions, deviations], [[], []]);
});

test('an application found unable to run before the round: the six with its reserve', () => {
  const { targets, substitutions, deviations } = plan({ lost: ['umami'] });
  assert.deepEqual(names(targets), ['jellyfin', 'komga', 'weaviate', 'influxdb', 'shlink', 'linkding']);
  assert.deepEqual(substitutions.map((s) => [s.lost, s.replaced_by, s.reserve_number]), [['umami', 'shlink', 1]]);
  assert.deepEqual(deviations, []);
});

test('losing the application compared with writes is a deviation that is reported, not hidden', () => {
  const { deviations, substitutions } = plan({ lost: ['weaviate'] });
  assert.deepEqual(deviations, [{ rule: 'at least one compared with writes', because: 'weaviate was replaced by shlink' }]);
  assert.deepEqual(substitutions[0].rules_broken_after, ['at least one compared with writes']);
});

test('a round that has results is not run again', () => {
  assert.throws(() => plan({ existing: ['results-abc1234.json'] }), /round 2 already has results \(results-abc1234\.json\)\. A round is one pass/);
  assert.throws(() => plan({ lost: ['umami'], existing: ['results-abc1234.json'] }), /--reserve <name> --continue tests\/acceptance\/round-2\/results-abc1234\.json/);
});

test('an application lost during the round: the second pass runs its reserve and nothing else', () => {
  const earlier = { round: 2, substitutions: [], applications: [row('jellyfin'), row('komga'), row('weaviate'), row('influxdb'), row('umami', 'Error: acc2-umami-a did not start'), row('linkding')] };
  const { targets, substitutions } = plan({ lost: ['umami'], earlier, existing: ['results-abc1234.json'] });
  assert.deepEqual(names(targets), ['shlink']);
  assert.deepEqual(substitutions.map((s) => [s.lost, s.replaced_by]), [['umami', 'shlink']]);
  // And what the acceptance program then carries over: five rows kept, one lost.
  const carried = carryOver(earlier, substitutions, names(targets));
  assert.deepEqual(carried.kept.map((r) => r.name), ['jellyfin', 'komga', 'weaviate', 'influxdb', 'linkding']);
  assert.deepEqual(carried.lost.map((r) => [r.name, r.replaced_by]), [['umami', 'shlink']]);
});

test('a second loss after a first: the reserve already taken stays taken and its record stays as written', () => {
  const first = { lost: 'umami', replaced_by: 'shlink', reserve_number: 1, passed_over: [], rules_broken_after: [], rules_no_reserve_could_keep: [] };
  const earlier = { round: 2, substitutions: [first], applications: [row('jellyfin'), row('komga'), row('weaviate'), row('influxdb', 'Error: 429'), row('shlink'), row('linkding')], lost_applications: [{ ...row('umami', 'did not start'), replaced_by: 'shlink' }] };
  const { targets, substitutions } = plan({ lost: ['influxdb'], earlier, existing: ['results-abc1234.json', 'results-abc1234-2.json'] });
  assert.equal(substitutions[0], first);
  assert.equal(substitutions.length, 2);
  // Healthchecks is Django, like Linkding: passed over for Flipt.
  assert.deepEqual([substitutions[1].lost, substitutions[1].replaced_by], ['influxdb', 'flipt']);
  assert.deepEqual(substitutions[1].passed_over, [{ name: 'healthchecks', because: 'it would also break: six different web frameworks' }]);
  assert.deepEqual(names(targets), ['flipt']);
});

test('a continuation with nothing to run, or of another round, is refused', () => {
  const complete = { round: 2, substitutions: [], applications: ['jellyfin', 'komga', 'weaviate', 'influxdb', 'umami', 'linkding'].map((name) => row(name)) };
  assert.throws(() => plan({ earlier: complete, existing: ['results-abc1234.json'] }), /nothing to continue/);
  assert.throws(() => plan({ earlier: { ...complete, round: 1 } }), /not a results file of round 2/);
  // Naming a reserve for an application that completed is refused when the rows are carried.
  const { substitutions, targets } = plan({ lost: ['komga'], earlier: complete, existing: ['results-abc1234.json'] });
  assert.throws(() => carryOver(complete, substitutions, names(targets)), /komga completed in the earlier pass/);
});
