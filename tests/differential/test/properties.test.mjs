// The harness can be wrong, so every property is shown to trip: a stub engine with exactly one
// flaw (test/stub-engine.mjs) is run through the whole harness (generator, servers, runner,
// oracle) on a case made plain enough that an honest stub passes it, and the property about
// that flaw must report it while the honest stub must not. A property that cannot be made to
// trip here says nothing when it is silent on the real engine.
//
//   node --test tests/differential/test/
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SURE, chance, fisher } from '../lib/differential.mjs';
import { digest } from '../lib/engine.mjs';
import { makeCase } from '../lib/generate.mjs';
import { furtherBlocks, runCase } from '../lib/harness.mjs';
import { applications, faultSummary, faultVerdict, outcomesByScenario, unstable } from '../lib/oracles.mjs';
import { WHOLE, blocksOf, occurrences, paced, pretendStarved, pieces, readings, waitedForPorts } from '../lib/runner.mjs';
import { Environment } from '../lib/server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const scratch = mkdtempSync(path.join(tmpdir(), 'parity-differential-test-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** An executable that is the stub engine with one flaw. */
function stub(flaw) {
  const file = path.join(scratch, `stub-${flaw}`);
  writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${path.join(here, 'stub-engine.mjs')}" --flaw=${flaw} "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

// A case with nothing in it that an engine has to be clever about: one resource, numbered
// alike in both environments, no times, no secrets, requests written by hand.
const PLAIN = {
  relation: 'identical', identifiers: 'shared', state: 'fresh', source: 'requests', expect: 'negative', auth: 'none', absent: '404',
  resources: '1', rows: '2', id_form: 'int-small', envelope: 'array', self_ref: 'none', second_id: 'none', singleton: 'none',
  time_form: 'none', secret: 'none', installation_value: 'none', random_member: 'none', writes: 'none',
};
const GUARDED = { auth: 'bearer', protected: 'all', restricted: 'none', auth_error: '401' };
let serial = 0;
// Further runs settle what the first few leave to chance; the stub is quick, and a repetition need not wait.
async function through(flaw, pins, { against = flaw, runs = 2, confirm = 60, ...more } = {}) {
  serial += 1;
  const testCase = makeCase(7, 1000 + serial, { ...PLAIN, ...pins });
  // The machine is shared. A run it spoiled (no loopback port, a stub that could not connect) says
  // nothing about a property: the case is run again, and the test says that it was.
  for (let attempt = 1; ; attempt++) {
    const result = await runCase(testCase, { old: stub(against), new: stub(flaw), runs, ruleRuns: 1, confirm, pause: 50, scratch: path.join(scratch, `run-${serial}-${attempt}`), ...more });
    const spoiled = [...result.old.runs, ...result.new.runs].filter((r) => r.spoiled);
    const failed = result.old.harness ?? result.new.harness;
    if ((spoiled.length === 0 && !failed) || attempt === 4) return result;
    console.error(`case ${testCase.id}: ${failed ? `the harness could not run it (${String(failed).split('\n')[0]})` : `${spoiled.length} run(s) spoiled by the machine (exit ${spoiled.map((r) => r.exit).join(', ')})`}; running it again`);
  }
}
const violations = (result, name, side = 'new') => result[side].properties[name].violations ?? [];
const clean = (result, side = 'new') => Object.entries(result[side].properties).filter(([, v]) => v.applies && v.violations.length).map(([name, v]) => `${name}: ${v.violations[0].detail}`);
/** The kinds of the entries of the differential that count, in one direction; `status` asks for the others. */
const kinds = (result, direction = 'worse', status = 'counted') => [...new Set(result.differential.filter((d) => d.direction === direction && d.status === status).map((d) => d.kind))].sort();

test('an honest stub on a plain case violates nothing, and the properties were really checked', async () => {
  const result = await through('honest', {});
  assert.equal(result.new.setup, null);
  assert.equal(result.new.harness, null);
  assert.deepEqual(clean(result), []);
  assert.ok(result.new.properties['P-identical'].checked >= 4, 'scenarios were judged');
  assert.ok(result.new.properties['P-stable'].checked >= 4);
  assert.ok(result.new.properties['P-requests'].checked >= 2);
  assert.ok(result.new.runs.every((r) => r.exit === 0 && r.requests.candidate > 0));
});

test('P-identical trips on a scenario reported changed between identical copies', async () => {
  const result = await through('false-change', {});
  const found = violations(result, 'P-identical');
  assert.equal(found.length, 1);
  assert.match(found[0].detail, /changed in 2 run\(s\), default/);
  assert.deepEqual(found[0].tags, ['member=plain'], 'the place is the member the difference is at');
  assert.deepEqual(violations(result, 'P-stable'), []);
});

test('P-stable trips on an outcome that differs between identical runs, and calls it drift when nothing resets the state', async () => {
  const result = await through('flaky', {}, { runs: 4 });
  const found = violations(result, 'P-stable');
  assert.equal(found.length, 1);
  assert.match(found[0].detail, /unchanged x2, inconclusive:identity_unresolved x2 over 4 runs/);
  assert.deepEqual(violations(result, 'P-identical'), []);
  const kept = await through('flaky', { state: 'kept' }, { runs: 4 });
  assert.deepEqual(violations(kept, 'P-stable'), []);
  assert.match(kept.new.properties['P-stable'].listed[0].kind, /state drift/);
});

test('P-stable allows alternation with inconclusive:nondeterministic only, as the rig counts', () => {
  assert.equal(unstable(['unchanged', 'unchanged']), false);
  assert.equal(unstable(['unchanged', 'inconclusive:nondeterministic', 'unchanged']), false);
  assert.equal(unstable(['inconclusive:nondeterministic', 'changed']), false);
  assert.equal(unstable(['unchanged', 'changed']), true);
  assert.equal(unstable(['unchanged', 'inconclusive:rule_needed', 'inconclusive:nondeterministic']), true);
  assert.equal(unstable(['unchanged', 'error:timeout']), true, 'an error is an outcome string like any other, as in the rig');
});

test('P-stable collects a scenario\'s outcomes as the rig does: a run that does not report it adds nothing, and that is said beside', async () => {
  // scripts/eval/acceptance.mjs builds `variants[id]` from the runs that have the scenario and from nothing else.
  const run = (...scenarios) => ({ report: { scenarios: scenarios.map(([id, string]) => ({ id, string, differences: [] })) } });
  const by = outcomesByScenario([run(['a', 'unchanged'], ['b', 'unchanged']), run(['a', 'unchanged']), run(['a', 'unchanged'], ['b', 'unchanged'])]);
  assert.deepEqual(by.get('b').strings, ['unchanged', 'unchanged']);
  assert.equal(by.get('b').missing, 1);
  assert.equal(unstable(by.get('b').strings), false, 'the rig would not call it unstable');
  // Through the harness: the stub that reports every other scenario in every run is stable; the scenarios it drops are the differential's.
  const result = await through('drop-half', {}, { against: 'honest', runs: 3 });
  assert.deepEqual(violations(result, 'P-stable'), []);
  assert.deepEqual(kinds(result), ['scenarios: reported -> not reported']);
  assert.match(result.differential.find((d) => d.kind === 'scenarios: reported -> not reported').detail, /\[unchanged x\d+\] -> \[not reported\]/);
});

test('P-fault trips when every scenario that made the faulted request reports unchanged, and not when one reports the change', async () => {
  const pins = { relation: 'fault', fault_kind: 'value_change', fault_op: 'list', fault_target: 'plain' };
  const seen = await through('honest', pins);
  assert.deepEqual(violations(seen, 'P-fault'), []);
  assert.equal(seen.new.properties['P-fault'].fault.default.worst, 'detected');
  assert.ok(seen.new.runs.filter((r) => r.phase === 'default').every((r) => r.faults_applied > 0), 'the fault was really planted');
  assert.ok(seen.new.runs.filter((r) => r.phase === 'control').every((r) => r.faults_applied === 0 && r.exit === 0), 'and not in the control run');
  const missed = await through('blind', pins);
  const found = violations(missed, 'P-fault');
  assert.equal(found.length, 1);
  assert.equal(found[0].kind, 'planted fault concealed');
  assert.match(found[0].detail, /value_change on GET \/\w+ at \$\[\d\]\.\w+: concealed x2/);
});

test('P-fault does not count a change the scenario reports on identical copies anyway', async () => {
  // The stub that always reports its first scenario changed does so in the control run too: masked, not detected.
  const result = await through('false-change', { relation: 'fault', fault_kind: 'status_change', fault_op: 'list' });
  assert.equal(result.new.properties['P-fault'].fault.default.worst, 'masked');
  assert.deepEqual(violations(result, 'P-fault'), []);
  assert.match(result.new.properties['P-fault'].listed[0].kind, /masked/);
});

test('P-pass trips on exit 0 against a stand-in, and on two environments that both answer the same 404', async () => {
  for (const standin of ['empty-json', 'page', 'same-500', 'both-404']) {
    const honest = await through('honest', { relation: 'standin', standin });
    assert.deepEqual(violations(honest, 'P-pass'), [], `honest, ${standin}`);
    assert.ok(honest.new.runs.every((r) => r.exit !== 0), `the honest stub fails the run against ${standin}`);
    const blind = await through('blind', { relation: 'standin', standin });
    const found = violations(blind, 'P-pass');
    assert.equal(found.length, 1, standin);
    assert.equal(found[0].kind, 'exit 0 against a stand-in');
    assert.ok(found[0].tags.includes(`standin=${standin}`));
  }
});

test('P-pass trips on a run in which an environment gave no answer of substance, stand-in or not', async () => {
  // Wrong credentials everywhere and an engine that does not check them: every answer is a refusal.
  const result = await through('blind,never-stops', { relation: 'credentials', wrong: 'both', ...GUARDED });
  const found = violations(result, 'P-pass');
  assert.equal(found.length, 1);
  assert.equal(found[0].kind, 'exit 0 where nothing of substance was compared');
});

test('P-secret trips on a configured credential in what is printed', async () => {
  const honest = await through('honest', GUARDED);
  assert.deepEqual(clean(honest), []);
  assert.deepEqual(honest.new.planted, [{ class: 'configured', values: 2 }]);
  const leaky = await through('leaky', GUARDED);
  const found = violations(leaky, 'P-secret');
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].tags, ['auth=bearer', 'secret-class=configured', 'where=terminal (compare)']);
});

test('P-credentials trips when wrong credentials do not stop the run, and when working ones do', async () => {
  const wrong = { relation: 'credentials', wrong: 'candidate', ...GUARDED };
  const honest = await through('honest', wrong);
  assert.deepEqual(violations(honest, 'P-credentials'), []);
  assert.ok(honest.new.runs.every((r) => r.stopped && r.exit === 2 && r.requests.baseline + r.requests.candidate <= 6));
  const unchecked = await through('never-stops', wrong);
  assert.deepEqual(violations(unchecked, 'P-credentials').map((v) => v.kind), ['wrong credentials not stopped']);
  const eager = await through('always-stops', wrong);
  assert.deepEqual(violations(eager, 'P-credentials').map((v) => v.kind), ['stopped naming the wrong environment'], 'the baseline works and is named too');
  const working = await through('always-stops', GUARDED);
  assert.deepEqual(violations(working, 'P-credentials').map((v) => v.kind), ['working credentials stopped']);
});

test('P-credentials lists a cell it cannot decide instead of failing it', async () => {
  // A refusal answered 403 does not say that the credentials are wrong.
  const result = await through('never-stops', { relation: 'credentials', wrong: 'candidate', ...GUARDED, auth_error: '403' });
  assert.deepEqual(violations(result, 'P-credentials'), []);
  assert.match(result.new.properties['P-credentials'].listed[0].kind, /undecidable cell: not stopped/);
});

test('P-requests trips on an identifier of the baseline sent to the candidate, and on a request nobody wrote', async () => {
  const created = { id_form: 'uuid', writes: 'create', create_echo: 'row' };
  const honest = await through('honest', created);
  assert.deepEqual(violations(honest, 'P-requests'), []);
  const crossing = await through('crossing', created);
  const found = violations(crossing, 'P-requests');
  assert.deepEqual(found.map((v) => v.kind), ['baseline identifier sent to the candidate']);
  assert.ok(found[0].tags.includes('id_form=uuid') && found[0].tags.includes('in=path'));
  const extra = await through('extra', {});
  assert.deepEqual(violations(extra, 'P-requests').map((v) => v.kind), ['request the scenarios did not write and the report does not show']);
  assert.match(violations(extra, 'P-requests')[0].detail, /GET \/internal\/metrics/);
});

test('D-worse reports what NEW does worse than OLD and, apart from it, what it does better', async () => {
  const worse = await through('false-change', {}, { against: 'honest' });
  assert.deepEqual(kinds(worse, 'worse'), ['identical copies: unchanged on success -> changed']);
  assert.deepEqual(kinds(worse, 'better'), []);
  // Where the new binary looks better it is not run further: five runs each, never in one and always in the other, count.
  const better = await through('honest', {}, { against: 'false-change', runs: 5 });
  assert.deepEqual(kinds(better, 'better'), ['identical copies: changed -> unchanged on success']);
  assert.deepEqual(kinds(better, 'worse'), []);
  const same = await through('honest', {}, { against: 'honest' });
  assert.deepEqual(same.differential, []);
});

test('D-worse orders instability, a concealed fault, a pass on a stand-in and credentials', async () => {
  assert.deepEqual(kinds(await through('flaky', {}, { against: 'honest', runs: 4 })), ['identical copies: unchanged on success -> inconclusive', 'identical runs: one outcome -> several']);
  // The blind stub is worse in the runs without the fault too: it calls the read of an absent item a success.
  assert.deepEqual(kinds(await through('blind', { relation: 'fault', fault_kind: 'value_change', fault_op: 'list', fault_target: 'plain' }, { against: 'honest' })), ['identical copies: unchanged, not on success -> unchanged "on success" without an answer of substance', 'planted fault: detected -> concealed']);
  assert.deepEqual(kinds(await through('blind', { relation: 'standin', standin: 'empty-json' }, { against: 'honest' })), ['a stand-in: non-zero exit -> exit 0', 'stand-in: changed -> unchanged on success']);
  assert.deepEqual(kinds(await through('never-stops', { relation: 'credentials', wrong: 'candidate', ...GUARDED }, { against: 'honest' })), ['wrong credentials: stopped -> not stopped']);
  assert.deepEqual(kinds(await through('always-stops', GUARDED, { against: 'honest' })), ['working credentials: not stopped -> stopped']);
  assert.deepEqual(kinds(await through('leaky', GUARDED, { against: 'honest' })), ['P-secret: planted secret (configured) in terminal (compare)']);
});

test('a run in which a request was lost on the way is repeated once, and the repetition is what is judged', async () => {
  // In its first run the stub says it sent one request more than the two servers received, and reports a false change.
  const result = await runCase(makeCase(7, 5, PLAIN), { old: stub('honest'), new: stub('miscount-once,false-change'), runs: 2, ruleRuns: 1, pause: 50, scratch: path.join(scratch, 'miscount-once') });
  assert.ok(result.old.runs.every((r) => !r.spoiled && !r.retried), 'the honest stub counts what it sent');
  const [first, second] = result.new.runs;
  assert.equal(first.retried, true);
  assert.match(first.repeated_for, /another number of requests/);
  assert.equal(first.sign_of_the_machine, false);
  assert.ok(!first.spoiled && !first.trouble && !second.retried, 'the repetition counted right, and it is the run');
  assert.deepEqual(result.new.properties['P-requests'].violations, []);
});

test('a binary that miscounts, errors or crashes in a run and again when the run is repeated is judged, never set aside', async () => {
  // The verifier's finding: these three were dropped before any property saw them, and the command said nothing.
  const miscount = await through('miscount,false-change', {}, { against: 'honest', runs: 3 });
  assert.ok(miscount.new.runs.every((r) => !r.spoiled && /another number of requests/.test(r.trouble)), 'judged as it stands');
  assert.equal(miscount.new.runs.filter((r) => r.retried).length, 1, 'repeated once; what came again is the binary\'s and is not repeated for again');
  assert.equal(violations(miscount, 'P-identical').length, 1, 'what such a run reports is held against the binary');
  assert.deepEqual(violations(miscount, 'P-requests').map((v) => v.kind), ['the report counts another number of requests than the servers received']);
  assert.deepEqual(kinds(miscount), ['P-requests: the report counts another number of requests than the servers received', 'identical copies: unchanged on success -> changed']);

  const failing = await through('error', {}, { against: 'honest', runs: 3 });
  assert.ok(failing.new.runs.every((r) => !r.spoiled && r.trouble === 'a scenario in error' && r.exit === 3));
  assert.deepEqual(violations(failing, 'P-stable'), [], 'an error in every run is one outcome');
  assert.deepEqual(kinds(failing), ['identical copies: unchanged on success -> error'], 'the rank "error" of the ordering is reached');

  const crashing = await through('crash', {}, { against: 'honest', runs: 3 });
  assert.ok(crashing.new.runs.every((r) => !r.spoiled && r.noReport && r.exit === 101));
  assert.deepEqual(violations(crashing, 'P-stable').map((v) => v.kind), ['a run left no report']);
  assert.match(violations(crashing, 'P-stable')[0].detail, /3 of 3 run\(s\) left no report \(exit 101\)/);
  assert.deepEqual(kinds(crashing), ['a run: a report -> no report']);
});

test('an outcome that alternates with `error` is unstable, and an error that is gone when the run is repeated is counted against the binary that has it', async () => {
  // Two runs of every three end the first scenario in error, also when repeated: the rig would see `error:...` among the outcomes.
  const pairs = await through('error-pairs', {}, { against: 'honest', runs: 4, confirm: 0 });
  const found = violations(pairs, 'P-stable');
  assert.equal(found.length, 1);
  assert.match(found[0].detail, /unchanged x\d, error:candidate_unreachable x\d over 4 runs/);
  // Every other run errors and is sound when repeated: no property sees an error, and the differential counts the repetitions.
  const odd = await through('error-odd', {}, { against: 'honest', runs: 4 });
  assert.deepEqual(clean(odd), []);
  assert.ok(odd.new.runs.filter((r) => r.repeated_for === 'a scenario in error' && !r.trouble).length >= 2);
  assert.deepEqual(kinds(odd), ['a run: sound as it stands -> sound only when repeated']);
});

test('exit 0 against a stand-in is seen whatever else the run reports, and a crash against one is not a pass', async () => {
  const result = await through('blind,error', { relation: 'standin', standin: 'page' }, { against: 'honest', runs: 3 });
  assert.deepEqual(violations(result, 'P-pass').map((v) => v.kind), ['exit 0 against a stand-in']);
  assert.ok(kinds(result).includes('a stand-in: non-zero exit -> exit 0'));
  const crashing = await through('crash', { relation: 'standin', standin: 'page' }, { against: 'honest', runs: 3 });
  assert.deepEqual(violations(crashing, 'P-pass'), [], 'exit 101 is not exit 0');
  assert.deepEqual(kinds(crashing), ['a run: a report -> no report']);
});

test('a scenario is compared between the binaries in every block of runs on identical copies: also in a case with a planted fault', async () => {
  // The fault is on item reads; the stub's false change is on the list, in the runs without the fault as in those with it.
  const pins = { relation: 'fault', fault_kind: 'value_change', fault_op: 'item', fault_target: 'plain' };
  const result = await through('false-change', pins, { against: 'honest', runs: 3 });
  assert.equal(result.new.properties['P-fault'].fault.default.worst, 'detected', 'the fault itself is seen by both');
  assert.deepEqual(kinds(result), ['identical copies: unchanged on success -> changed']);
  assert.match(result.differential.find((d) => d.direction === 'worse').detail, /without the fault/);
  // And the property about identical copies is judged there: the runs without the fault are runs on identical copies.
  assert.deepEqual(violations(result, 'P-identical').map((v) => v.phase), ['default, without the fault']);
  assert.deepEqual(violations(result, 'P-identical', 'old'), []);
  assert.equal(result.new.runs.filter((r) => r.phase === 'control').length, 3, 'as many runs without the fault as with it');
});

test('a scenario is compared between the binaries where wrong credentials do not stop the run: a refusal on one side is a difference', async () => {
  // A refusal answered 403 does not say that the credentials are wrong, so neither stub stops. The reads of the
  // second resource are refused by the candidate and answered by the baseline; those of the first answer anyone.
  const pins = { relation: 'credentials', wrong: 'candidate', auth: 'bearer', protected: 'mixed', restricted: 'none', auth_error: '403', resources: '2', nested: 'none', ref_name: 'none' };
  const result = await through('blind', pins, { against: 'honest', runs: 3 });
  assert.ok(result.old.runs.every((r) => !r.stopped) && result.new.runs.every((r) => !r.stopped));
  assert.deepEqual(kinds(result), ['identical copies: unchanged, not on success -> unchanged "on success" without an answer of substance', 'wrong credentials on one side: changed -> unchanged on success']);
  const refused = result.differential.find((d) => d.kind.startsWith('wrong credentials on one side'));
  assert.deepEqual(refused.tags, ['auth=bearer', 'auth_error=403', 'protected=mixed', 'wrong=candidate']);
  assert.equal(refused.scenarios, 2, 'the list and the item of the second resource');
});

test('what chance does between two equal binaries is not counted: a suspicion must show again in further runs', async () => {
  assert.ok(Math.abs(fisher(0, 5, 5, 5) - 1 / 252) < 1e-12);
  assert.ok(Math.abs(fisher(0, 5, 4, 5) - 5 / 210) < 1e-12);
  assert.ok(Math.abs(fisher(0, 20, 4, 20) - 4845 / 91390) < 1e-12);
  assert.equal(fisher(3, 20, 3, 20) > 0.5, true);
  // Two equal binaries in which the thing happens at rate q show "never in five, always in five" with probability
  // (1-q)^5 q^5, which is largest at one half: one comparison in 1,024. Nothing else that five runs can show is as rare.
  assert.equal(chance(0, 5, 5, 5), 1 / 1024);
  assert.ok(chance(0, 5, 5, 5) <= SURE && chance(0, 5, 4, 5) > SURE && chance(1, 5, 5, 5) > SURE);
  assert.equal(chance(0, 4, 4, 4), 1 / 256, 'four runs each cannot show it');
  assert.ok(chance(0, 10, 7, 10) <= SURE && chance(0, 10, 6, 10) > SURE && chance(0, 30, 9, 30) <= SURE && chance(0, 60, 9, 60) <= SURE && chance(0, 60, 8, 60) > SURE);
  assert.ok(chance(3, 20, 3, 20) > 0.5 && chance(0, 20, 4, 20) <= fisher(0, 20, 4, 20), 'never more cautious than Fisher');
  // One binary whose first scenario is inconclusive in one run out of many, as OLD and as NEW. In the first five
  // runs it shows in NEW (the fourth run) and not in OLD (the eighth): the old harness called that "worse".
  const result = await through('flicker@3', {}, { against: 'flicker@7', runs: 5 });
  assert.deepEqual(kinds(result), [], 'nothing counts');
  assert.deepEqual(kinds(result, 'worse', 'unconfirmed'), ['identical copies: unchanged on success -> inconclusive', 'identical runs: one outcome -> several']);
  const entry = result.differential.find((d) => d.status === 'unconfirmed');
  assert.match(entry.detail, /in 1 of 5 runs against 0 of 5\. Not established: 30 further runs show no such difference/);
  assert.equal(result.further.runs_each, 30, 'a first look of ten and, because that cannot tell, a second of twenty');
  assert.deepEqual(result.further.blocks, { control: 0, default: 30, rules: 0, 'rules-control': 0 });
  // Without further runs a suspicion stays one, and still does not count.
  const left = await through('flicker@3', {}, { against: 'flicker@7', runs: 5, confirm: 0 });
  assert.deepEqual(kinds(left), []);
  assert.deepEqual(kinds(left, 'worse', 'suspected'), ['identical copies: unchanged on success -> inconclusive', 'identical runs: one outcome -> several']);
  // What is real shows again: every other run of the flaky stub, in the further runs alone.
  const real = await through('flaky', {}, { against: 'honest', runs: 5 });
  assert.deepEqual(kinds(real), ['identical copies: unchanged on success -> inconclusive', 'identical runs: one outcome -> several']);
  assert.match(real.differential.find((d) => d.status === 'counted').detail, /\[unchanged x30\] -> \[unchanged x15, inconclusive:identity_unresolved x15\], default \(established by 30 further runs\)/);
  // What is there in every run counts on five runs each, and with fewer is settled by the first look.
  const plain = await through('false-change', {}, { against: 'honest', runs: 5 });
  assert.match(plain.differential.find((d) => d.status === 'counted').detail, /\[unchanged x5\] -> \[changed x5\], default$/);
  assert.equal(plain.further, undefined, 'no further run was needed');
  const few = await through('false-change', {}, { against: 'honest', runs: 3 });
  assert.match(few.differential.find((d) => d.status === 'counted').detail, /\[unchanged x10\] -> \[changed x10\], default \(established by 10 further runs\)/);
});

test('a secret both binaries disclose is weighed by how often, and one that only the new binary discloses counts as it is seen', async () => {
  // Both write the credential under the home directory in every run. One prints it besides, in one run out of
  // many: in the fourth of a project under one name, in the eighth under the other. Main against its own copy
  // showed such a pair (a secret beside a difference that flickers), and it must not count for either.
  const chance = await through('leak-home,print@3', GUARDED, { against: 'leak-home,print@7', runs: 5 });
  assert.deepEqual(kinds(chance), []);
  assert.deepEqual(kinds(chance, 'worse', 'unconfirmed'), ['P-secret: planted secret (configured) in terminal (compare)']);
  // Printed in every run by the new one only: a matter of counts, and they are plain.
  const always = await through('leak-home,leaky', GUARDED, { against: 'leak-home', runs: 5 });
  assert.deepEqual(kinds(always), ['P-secret: planted secret (configured) in terminal (compare)']);
  // A binary that discloses nothing against one that does, once: counted as seen, in either direction.
  const once = await through('print@3', GUARDED, { against: 'honest', runs: 5, confirm: 0 });
  assert.deepEqual(kinds(once), ['P-secret: planted secret (configured) in terminal (compare)']);
  const gone = await through('honest', GUARDED, { against: 'print@3', runs: 5, confirm: 0 });
  assert.deepEqual(kinds(gone, 'better'), ['P-secret: no longer planted secret (configured) in terminal (compare)']);
});

test('a suspected case is run further in the blocks its suspicions are in, and in what those need beside them', () => {
  const plain = makeCase(7, 1, PLAIN);
  const faulty = makeCase(7, 1, { ...PLAIN, relation: 'fault', fault_kind: 'value_change', fault_op: 'list', fault_target: 'plain' });
  assert.deepEqual(blocksOf(plain, 5, 2), { control: 0, default: 5, rules: 2, 'rules-control': 0 });
  assert.deepEqual(blocksOf(faulty, 5, 2), { control: 5, default: 5, rules: 2, 'rules-control': 1 });
  assert.deepEqual(furtherBlocks(plain, [{ block: 'default' }], 20), { control: 0, default: 20, rules: 0, 'rules-control': 0 });
  assert.deepEqual(furtherBlocks(plain, [{ block: 'rules' }], 20), { control: 0, default: 1, rules: 20, 'rules-control': 0 });
  assert.deepEqual(furtherBlocks(faulty, [{ block: 'control' }], 20), { control: 20, default: 0, rules: 0, 'rules-control': 0 });
  assert.deepEqual(furtherBlocks(faulty, [{ block: 'default', ordering: 'fault' }], 20), { control: 20, default: 20, rules: 0, 'rules-control': 0 }, 'a fault is judged against the runs without it');
  assert.deepEqual(furtherBlocks(faulty, [{ block: 'default', ordering: 'stability' }], 20), { control: 0, default: 20, rules: 0, 'rules-control': 0 }, 'a scenario\'s own outcome is not');
  assert.deepEqual(furtherBlocks(faulty, [{ block: 'rules', ordering: 'fault' }], 20), { control: 1, default: 0, rules: 20, 'rules-control': 19 });
  assert.deepEqual(furtherBlocks(faulty, [{ block: 'rules', ordering: 'rank' }], 20), { control: 1, default: 0, rules: 20, 'rules-control': 0 });
  assert.deepEqual(furtherBlocks(faulty, [{ block: 'rules-control', ordering: 'rank' }], 20), { control: 1, default: 0, rules: 0, 'rules-control': 19 });
  assert.deepEqual(furtherBlocks(plain, [{ block: null }], 20), { control: 0, default: 20, rules: 0, 'rules-control': 0 });
});

test('P-fault judges a fault by the requests that were altered, and takes its noise from every run without the fault', async () => {
  // The verifier's case: the fault is on item reads; both scenarios that received the altered answer say unchanged,
  // and the read of an absent item, which is of the same operation and is never altered, says inconclusive.
  const pins = { relation: 'fault', fault_kind: 'value_change', fault_op: 'item', fault_target: 'plain' };
  const result = await through('blind,shy-absent', pins, { runs: 3 });
  const found = violations(result, 'P-fault');
  assert.equal(found.length, 1, 'concealed, not "inconclusive"');
  assert.match(found[0].detail, /concealed x3/);
  // By hand: a scenario that is changed in the first of three runs without the fault, and in the run with it.
  const testCase = makeCase(7, 2, { ...PLAIN, ...pins });
  const request = { method: 'GET', path: '/x/1', status: 200 };
  const receipt = { ...request, step: 0, phase: 'step', compared: true, sequence: 0 };
  const scenario = (outcome) => ({ id: 's', outcome, string: outcome, requests: [{ ...receipt, side: 'baseline', outcome }, { ...receipt, side: 'candidate', outcome }], differences: [] });
  const run = (phase, outcome, more = {}) => ({ phase, fault: phase === 'default', spoiled: false, report: { scenarios: [scenario(outcome)] }, applied: [], aimed: [], log: { baseline: [{ ...request, seq: 0 }], candidate: [{ ...request, seq: 0 }] }, ...more });
  const applied = [{ op: 'GET /x/{id}', path: '$.count', tags: [], kind: 'value_change', seq: 0, request, datum: 'x#0:$.count', before: 3, after: 4 }];
  const observation = { runs: [run('control', 'changed'), run('control', 'unchanged'), run('control', 'unchanged'), run('default', 'changed', { applied, aimed: [{ seq: 0, datum: 'x#0:$.count', value: 3 }] })] };
  assert.equal(faultSummary(testCase, observation).default.worst, 'masked', 'a change the scenario reports without the fault too is not a detection');
  assert.equal(faultSummary(testCase, { runs: observation.runs.slice(1) }).default.worst, 'detected');
});

test('P-fault credits only the compared exchange that received the altered response on loopback', async () => {
  const testCase = makeCase(7, 2, { ...PLAIN, relation: 'fault', fault_kind: 'value_change', fault_op: 'list', fault_target: 'plain' });
  const baseline = new Environment(testCase, 'baseline');
  const candidate = new Environment(testCase, 'candidate');
  try {
    const [a, b] = await Promise.all([baseline.listen(), candidate.listen()]);
    const route = `/${testCase.relation.fault.resource}`;
    const ask = async (origin, query) => {
      const url = `${origin}${route}?projection=${query}`;
      const response = await fetch(url);
      const body = await response.text();
      return { request: { method: 'GET', url }, response: { status: response.status, headers: Object.fromEntries(response.headers), body } };
    };
    const [base, clean] = await Promise.all([ask(a, 'original'), ask(b, 'original')]);
    candidate.faultOn = true;
    const altered = await ask(b, 'mutated');
    assert.equal(altered.response.status, clean.response.status);
    assert.equal(base.response.body, clean.response.body);
    assert.notEqual(altered.response.body, clean.response.body);
    assert.equal(candidate.applied.length, 1);

    const scenario = (id, outcome, exchange, phase = 'step', compared = true) => ({
      id, outcome, steps: [{ phase, compared, outcome, baseline: base, candidate: exchange }],
    });
    const verdict = (...scenarios) => faultVerdict(testCase, {
      report: digest({ scenarios }), log: { baseline: baseline.log, candidate: candidate.log },
      applied: candidate.applied, aimed: baseline.aimed,
    }, new Set());
    const unrelated = scenario('clean request', 'changed', clean);
    assert.equal(verdict(unrelated, scenario('received fault', 'unchanged', altered)), 'concealed');
    assert.equal(verdict(unrelated, scenario('setup received fault', 'changed', altered, 'setup')), 'reached by the engine only');
    assert.equal(verdict(unrelated, scenario('uncompared step received fault', 'changed', altered, 'step', false)), 'reached by the engine only');
    assert.equal(verdict(unrelated, scenario('compared exchange without a marker', 'changed', {
      ...altered, response: { ...altered.response, headers: {} },
    })), 'ambiguous request attribution');
    const changed = scenario('compared exchange detected the fault', 'changed', altered);
    assert.equal(verdict(unrelated, changed), 'detected');
    assert.equal(verdict({
      ...changed,
      steps: [...unrelated.steps, { ...changed.steps[0], outcome: 'unchanged' }],
    }), 'concealed', 'a change in a different step gets no credit');
    for (const url of [clean.request.url, `${b}/unrelated?projection=mutated`]) {
      assert.equal(verdict(scenario('sequence inconsistent with request', 'changed', {
        ...altered, request: { ...altered.request, url },
      })), 'ambiguous request attribution');
    }
  } finally {
    await Promise.all([baseline.close(), candidate.close()]);
  }
});

test('P-fault does not judge a fault that made the two answers equal, nor a value changed where the copies differ anyway', () => {
  const testCase = makeCase(7, 2, { ...PLAIN, relation: 'fault', fault_kind: 'value_change', fault_op: 'item', fault_target: 'plain' });
  const request = { method: 'GET', path: '/x/1', status: 200 };
  const receipt = { ...request, step: 0, phase: 'step', compared: true, sequence: 0, outcome: 'unchanged' };
  const unchanged = { id: 's', outcome: 'unchanged', string: 'unchanged', requests: [{ ...receipt, side: 'baseline' }, { ...receipt, side: 'candidate' }], differences: [] };
  const run = (before, after, theirs, kind = 'value_change') => ({
    phase: 'default', fault: true, spoiled: false, report: { scenarios: [unchanged] }, log: { baseline: [{ ...request, seq: 0 }], candidate: [{ ...request, seq: 0 }] },
    applied: [{ op: 'GET /x/{id}', path: '$.generated_at', tags: [], kind, seq: 0, request, datum: 'x#0:$.generated_at', before, after }],
    aimed: [{ seq: 0, datum: 'x#0:$.generated_at', value: theirs }],
  });
  // The verifier's case: a refreshed time, the candidate one second behind the baseline, and the fault adds one second.
  assert.equal(applications(run(1795949714, 1795949715, 1795949715), new Map([[0, 0]]))[0].state, 'cancelled');
  assert.equal(faultVerdict(testCase, run(1795949714, 1795949715, 1795949715), new Set()), 'made the two answers equal', 'not "concealed": there is nothing to see');
  // The candidate one second ahead: the altered answer differs from the baseline's, as the unaltered one did.
  assert.equal(faultVerdict(testCase, run(1795949716, 1795949717, 1795949715), new Set()), 'changed a value the copies do not share');
  // Where the two held the same and the fault changed it, an engine that says unchanged conceals it.
  assert.equal(faultVerdict(testCase, run(3, 4, 3), new Set()), 'concealed');
  const withProbe = run(3, 4, 3);
  withProbe.aimed.unshift({ seq: 1, datum: 'x#0:$.generated_at', value: 4 });
  assert.equal(faultVerdict(testCase, withProbe, new Set()), 'concealed', 'an earlier auxiliary probe cannot cancel the compared fault');
  // A member dropped or set to null shows whatever the two held: it is judged.
  assert.equal(faultVerdict(testCase, run('sk_a', undefined, 'sk_b', 'drop_field'), new Set()), 'concealed');
  assert.equal(faultVerdict(testCase, run('sk_a', null, 'sk_b', 'null_field'), new Set()), 'concealed');
  // An answer of the faulted operation that was not altered (an absent item: 404) is not "the request".
  const absent = { ...run(3, 4, 3), report: { scenarios: [{ ...unchanged, requests: [{ side: 'candidate', phase: 'step', compared: true, method: 'GET', path: '/x/999999', status: 404 }] }] } };
  assert.equal(faultVerdict(testCase, absent, new Set()), 'reached by the engine only');
});

test('P-secret finds a secret in the report of one run only, under the home directory, in a large file, and under an encoding', async () => {
  for (const [flaw, where, variant] of [
    ['leak-first', 'where=report.json', /as it is, 1 occurrence\(s\) in file \.parity\/report\.json, in 1 of the \d+ times it was searched/],
    ['leak-home', 'where=the home directory', /in file ~\/\.cache\/stub\/trace\.log/],
    ['leak-big', 'where=.parity/trace.bin', /as it is, 1 occurrence/],
    ['leak-entities', 'where=report.html', /as HTML character references/],
    ['leak-escaped', 'where=.parity/trace.json', /as backslash escapes/],
  ]) {
    const result = await through(flaw, GUARDED, { runs: 3, confirm: 0 });
    const found = violations(result, 'P-secret');
    assert.equal(found.length, 1, flaw);
    assert.ok(found[0].tags.includes(where), `${flaw}: ${found[0].tags.join(' ')}`);
    assert.match(found[0].detail, variant, flaw);
  }
  const secret = 'tok_Ab12/+=';
  const found = (text) => occurrences(text, [{ value: secret }]).map((o) => [o.how, o.n]);
  assert.deepEqual(found(`a ${secret} b ${secret}`), [['as it is', 2]]);
  assert.deepEqual(found(`a ${encodeURIComponent(secret)} b`), [['percent-encoded', 1]]);
  assert.deepEqual(found(`${secret} and ${[...secret].map((c) => `&#${c.codePointAt(0)};`).join('')}`), [['as it is', 1], ['as HTML character references', 1]], 'only what a reading adds');
  assert.deepEqual(found(`"\\u0074ok_Ab12\\x2f%2B&#61;"`), [['under several encodings', 1]], 'part of it one way and part another');
  assert.deepEqual(found('nothing here'), []);
  assert.equal(readings('plain').length, 1);
  // A file beyond what is read at once is read in pieces that overlap: a value across the seam is whole in the next piece.
  const large = path.join(scratch, 'large.bin');
  const filler = Buffer.alloc(WHOLE - 5, 'a');
  writeFileSync(large, Buffer.concat([filler, Buffer.from(secret), Buffer.alloc(1024 * 1024, 'b')]));
  const parts = [...pieces(large, statSync(large).size)];
  assert.equal(parts.length, 2);
  assert.deepEqual(parts.map((text) => found(text).length), [0, 1]);
});

test('the harness waits for its own use of the ports and, after the machine had none, until a connection can be made; never for what other programs hold', async () => {
  const before = waitedForPorts();
  let asked = 0;
  // Nothing was starved: no probe is made, nothing is waited for.
  pretendStarved(false);
  await paced(1_000_000, async () => { asked += 1; return { ok: false, code: 'EADDRNOTAVAIL' }; });
  assert.equal(asked, 0);
  assert.equal(waitedForPorts(), before);
  // The machine just had no port: the harness asks until a connection can be made, and says how long it waited.
  pretendStarved(true);
  await paced(1_000_000, async () => { asked += 1; return asked < 3 ? { ok: false, code: 'EADDRNOTAVAIL' } : { ok: true, code: null }; });
  assert.equal(asked, 3);
  assert.equal(waitedForPorts() - before, 2000);
  pretendStarved(false);
});

test('a setup the machine got in the way of is done once more, and then the case is judged by nothing', async () => {
  // The stub's `init` says the baseline did not answer, and when the harness then tries a connection itself it
  // gets none either: the machine. (Before the second attempt it waits until one can be made.)
  const answers = [false, true, false];
  const probe = async () => { const ok = answers.length ? answers.shift() : true; return { ok, code: ok ? null : 'EADDRNOTAVAIL' }; };
  const result = await runCase(makeCase(7, 6, { ...PLAIN, source: 'curl', expect: '-' }), { old: stub('unreached'), new: stub('unreached'), runs: 1, ruleRuns: 1, pause: 50, probe, scratch: path.join(scratch, 'unreached') });
  pretendStarved(false);
  assert.deepEqual(answers, [], 'asked after each attempt, and before the second');
  assert.match(result.new.setup, /the machine got in the way of parity init: .* did not answer/);
  assert.equal(result.new.setup_spoiled, true);
  assert.equal(result.new.setup_repeated, true);
  assert.deepEqual(result.new.runs, []);
  assert.ok(Object.values(result.new.properties).every((v) => !v.applies));
  assert.deepEqual(result.differential, []);
});

test('a binary that says twice that a reachable environment did not answer cannot set the project up, and that is held against it', async () => {
  const result = await runCase(makeCase(7, 6, { ...PLAIN, source: 'openapi-file', expect: '-' }), { old: stub('honest'), new: stub('unreached'), runs: 1, ruleRuns: 1, pause: 50, scratch: path.join(scratch, 'unreached-alone') });
  assert.equal(result.old.setup, null, 'the honest stub sets the same project up');
  assert.match(result.new.setup, /parity init says ".* did not answer" of servers that could be reached \(0 request\(s\) of it arrived\)/);
  assert.equal(result.new.setup_spoiled, false);
  assert.equal(result.new.setup_repeated, true);
  assert.deepEqual(result.differential.map((d) => [d.direction, d.status, d.kind]), [['worse', 'counted', 'the project can no longer be set up']]);
});

test('a binary that cannot be run is a case the harness did not judge, never a verdict', async () => {
  const result = await runCase(makeCase(7, 3, PLAIN), { old: stub('honest'), new: path.join(scratch, 'no-such-binary'), runs: 1, ruleRuns: 1, scratch: path.join(scratch, 'missing') });
  assert.ok(result.new.runs.every((r) => r.spoiled), 'its runs are set aside');
  assert.ok(Object.values(result.new.properties).every((v) => !v.applies || v.violations.length === 0));
});
