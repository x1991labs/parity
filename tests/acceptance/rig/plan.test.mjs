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
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { REPLACEMENT_RULE, RESERVE_RULE, carryOver, deviationLine, planPass } from '../../../scripts/eval/round.mjs';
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

test('a reserve the operator names in place of the one the list gives is a protocol deviation, printed and on the record', () => {
  // SELECTION.md: "No application is swapped except by the reserve rule above", and the rule
  // gives the first entry of the list that keeps the selection rules. For umami that is shlink.
  const { targets, substitutions, deviations } = plan({ lost: ['umami=rabbitmq'] });
  assert.ok(names(targets).includes('rabbitmq') && !names(targets).includes('shlink'));
  assert.deepEqual([substitutions[0].replaced_by, substitutions[0].reserve_number, substitutions[0].named_by_the_operator, substitutions[0].the_rule_gives], ['rabbitmq', 4, true, 'shlink']);
  const departure = deviations.find((d) => d.rule === RESERVE_RULE);
  assert.deepEqual(departure, { rule: RESERVE_RULE, because: 'umami was replaced by rabbitmq, which the operator named; the list gives shlink' });
  assert.equal(deviationLine(departure), 'PROTOCOL DEVIATION: reserve rule not kept: a lost application is replaced by the first entry of the reserve list that keeps the selection rules (SELECTION.md, "The reserve list, in order") (umami was replaced by rabbitmq, which the operator named; the list gives shlink)');
  // Named, and the one the rule gives: no deviation.
  assert.deepEqual(plan({ lost: ['umami=shlink'] }).deviations, []);
  // Carried into the pass that continues: the deviation of the earlier pass is still reported.
  const earlier = { round: 2, substitutions, applications: ['jellyfin', 'komga', 'weaviate', 'influxdb', 'linkding'].map((name) => row(name)) };
  const second = plan({ earlier, existing: ['results-abc1234.json'] });
  assert.deepEqual(names(second.targets), ['rabbitmq']);
  assert.deepEqual(second.deviations.filter((d) => d.rule === RESERVE_RULE).length, 1);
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

test('a round that was stopped part-way is not started again from nothing: the plain command is refused', () => {
  // The results file of a round is written when a pass completes. A pass that was stopped
  // (the process killed, the machine down, the disk full) leaves none, only its working
  // directory; the command an operator would retype must not run the six again.
  const dir = mkdtempSync(path.join(tmpdir(), 'rig-plan-'));
  try {
    const working = path.join(dir, 'results.json');
    assert.deepEqual(names(plan({ working }).targets), ['jellyfin', 'komga', 'weaviate', 'influxdb', 'umami', 'linkding'], 'nothing was ever started: the round runs');
    const stopped = { round: 2, substitutions: [], applications: [{ ...row('jellyfin'), started_at: '2026-12-01T10:00:00.000Z', finished_at: '2026-12-01T10:30:00.000Z' }, { name: 'komga', started_at: '2026-12-01T10:30:05.000Z', reached: { step: 'faults, default configuration', engine_runs: 37 } }] };
    writeFileSync(working, JSON.stringify(stopped));
    assert.throws(() => plan({ working }), /the working directory of round 2 holds a pass that this one does not continue: jellyfin \(completed\), komga \(started, not finished\)\. An application is run once.*To run only what that pass never started: --continue .*results\.json/);
    assert.throws(() => plan({ working, lost: ['umami'] }), /holds a pass that this one does not continue/);
    // Continued, it runs the four that were never started; Komga is not run again.
    const { targets } = plan({ working, earlier: stopped });
    assert.deepEqual(names(targets), ['weaviate', 'influxdb', 'umami', 'linkding']);
    const carried = carryOver(stopped, [], names(targets));
    assert.match(carried.kept[1].error, /^interrupted: .*at "faults, default configuration", after 37 runs of the engine/);
    // Komga was stopped with the engine at work on it: replacing it is not the rig's to decide.
    assert.throws(() => plan({ working, earlier: stopped, lost: ['komga'] }), /komga is not replaced: the engine had been run on it 37 times, and it was stopped at "faults, default configuration".*--although-the-engine-ran komga/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an application the engine failed on is not replaced; if the operator insists, it is a protocol deviation on the record', () => {
  const failed = { name: 'komga', started_at: '2026-12-01T10:30:05.000Z', finished_at: '2026-12-01T11:00:00.000Z', onboarding: {}, default: { unstable: 3, faults: { injected: 30, concealed: 2 } }, error: "Error: with-rules: no report (exit 101): thread 'main' panicked at crates/…", failed: { step: 'identical runs, rules accepted', whose: 'engine', engine_runs: 143 } };
  const earlier = { round: 2, substitutions: [], applications: [row('jellyfin'), failed, row('weaviate'), row('influxdb'), row('umami'), row('linkding')] };
  const existing = ['results-abc1234.json'];
  assert.throws(() => plan({ lost: ['komga'], earlier, existing }), /komga is not replaced: the engine had been run on it 143 times, and it failed at "identical runs, rules accepted" \(the engine's own step\): Error: with-rules: no report \(exit 101\).*stays among the six as a failure\. To replace it all the same, recorded and printed as a protocol deviation: --although-the-engine-ran komga/);
  // With the operator's word for it, by name.
  const { targets, substitutions, deviations } = plan({ lost: ['komga'], earlier, existing, allowed: ['komga'] });
  assert.deepEqual(names(targets), ['shlink']);
  assert.deepEqual(substitutions[0].after_the_engine_ran, { step: 'identical runs, rules accepted', engine_runs: 143, engine_ran: true, whose: 'engine', allowed_by_the_operator: true, because: "the engine had been run on it 143 times, and it failed at \"identical runs, rules accepted\" (the engine's own step): Error: with-rules: no report (exit 101): thread 'main' panicked at crates/…" });
  assert.deepEqual(deviations, [{ rule: REPLACEMENT_RULE, because: `komga was replaced by shlink although ${substitutions[0].after_the_engine_ran.because}` }]);
  assert.equal(REPLACEMENT_RULE, 'an application is replaced only when the rig could not set it up (ENGINE_QUALITY.md §4)');
  assert.match(deviationLine(deviations[0]), /^PROTOCOL DEVIATION: replacement rule not kept: an application is replaced only when the rig could not set it up \(ENGINE_QUALITY\.md §4\) \(komga was replaced by shlink although the engine had been run on it 143 times/);
  assert.equal(deviationLine({ rule: 'at least one compared with writes', because: 'weaviate was replaced by shlink' }), 'PROTOCOL DEVIATION: selection rule not kept: at least one compared with writes (weaviate was replaced by shlink)');
  const carried = carryOver(earlier, substitutions, names(targets));
  assert.deepEqual(carried.lost.map((r) => [r.name, r.replaced_by]), [['komga', 'shlink']]);
  // The word covers the application it names and nothing else.
  assert.throws(() => plan({ lost: ['komga'], earlier, existing, allowed: ['umami'] }), /komga is not replaced/);
  assert.throws(() => plan({ lost: ['komga'], earlier, existing, allowed: ['komga', 'umami'] }), /--although-the-engine-ran umami: not an application this pass replaces after the engine ran on it/);
  assert.throws(() => plan({ allowed: ['komga'] }), /--although-the-engine-ran komga: not an application/);
  // A later pass still reports the deviation: it is part of the round.
  const second = { round: 2, substitutions, applications: [row('jellyfin'), row('weaviate'), row('influxdb', 'Error: acc2-influxdb-a did not start'), row('umami'), row('linkding'), row('shlink')], lost_applications: carried.lost };
  const later = plan({ lost: ['influxdb'], earlier: second, existing: ['results-abc1234.json', 'results-abc1234-2.json'] });
  assert.deepEqual(later.deviations.filter((d) => d.rule === REPLACEMENT_RULE).length, 1);
  assert.match(later.deviations.find((d) => d.rule === REPLACEMENT_RULE).because, /^komga was replaced by shlink although the engine had been run on it 143 times/);
  // An application the rig could not start is replaced without any of this.
  const lostAtStart = { round: 2, substitutions: [], applications: [row('jellyfin'), { name: 'komga', error: 'Error: start(): gave up waiting', failed: { step: 'start()', whose: 'rig', engine_runs: 0 } }, row('weaviate'), row('influxdb'), row('umami'), row('linkding')] };
  assert.deepEqual(plan({ lost: ['komga'], earlier: lostAtStart, existing }).deviations, []);
});
