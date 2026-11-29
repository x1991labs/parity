// What the acceptance program reads out of Parity's reports, held to round 1.
//
//   node --test tests/acceptance/rig/
//
// Nothing here runs Parity or starts an application. scoring.test.mjs holds the step from the
// recorded figures to the criteria; this file holds the step before it, from a report to the
// figures: what counts as detected, masked and inconclusive, what a block of identical runs
// is said to have shown, what a stand-in candidate was taken for, what a run with rejected
// credentials did, which pairs contradict the rig's, where faults are planted, whether a
// credential leaked (scripts/eval/observing.mjs). Three ways:
//
//   - round 1's saved first reports (tests/acceptance/round-1/reports/) are read again and
//     must give the figures saved with them;
//   - every function is compared with the acceptance program as it was when round 1 ran
//     (revision 303d750, taken from the repository's history) on those reports and on
//     several thousand altered copies of them;
//   - each rule is written out once more on a small case made by hand, so that a change to
//     any of them fails here by name.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { median, operationsIn } from '../../../scripts/eval/harness.mjs';
import { blockOf, elements, faultRoutes, faultSeen, identityJudge, made, onboardingOf, plantedFaults, routesOf, runOf, secretsIn, standInFigures, wrongRun } from '../../../scripts/eval/observing.mjs';
import { criteriaOf, faultTally } from '../../../scripts/eval/scoring.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const ROUND_1_REVISION = '303d750';
const ROUND_1 = path.join(ROOT, 'tests/acceptance/round-1');
const saved = JSON.parse(readFileSync(path.join(ROUND_1, 'results-303d750.json'), 'utf8'));
const clone = (value) => JSON.parse(JSON.stringify(value));
/** Round 1's first reports: { 'ctfd default': report, 'ctfd with-rules': report, … } */
const REPORTS = Object.fromEntries(readdirSync(path.join(ROUND_1, 'reports')).sort().map((name) => {
  const [, application, block] = /^(.+?)-(default|with-rules)-1\.json\.gz$/.exec(name);
  return [`${application} ${block}`, JSON.parse(gunzipSync(readFileSync(path.join(ROUND_1, 'reports', name))).toString('utf8'))];
}));
const rowOf = (key) => {
  const [application, block] = key.split(' ');
  return saved.applications.find((a) => a.name === application)[block === 'default' ? 'default' : 'with_rules'];
};
const requestsOf = (report) => [...new Set(report.scenarios.flatMap((s) => s.steps.flatMap((step) => [step.baseline, step.candidate].filter((side) => side?.request).map((side) => `${side.request.method} ${new URL(side.request.url).pathname}`))))];

/** Deterministic pseudo-random numbers. */
function seeded(seed) {
  let state = seed >>> 0;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  random.pick = (list) => list[Math.floor(random() * list.length)];
  random.some = (list, share) => list.filter(() => random() < share);
  return random;
}
const OUTCOMES = [['unchanged', undefined], ['changed', undefined], ['inconclusive', 'nondeterministic'], ['inconclusive', 'rule_needed'], ['inconclusive', undefined], ['error', 'timeout'], ['skipped', undefined]];
const MATCHED = ['success', 'expected_error', 'unsettled_error', 'unexpected_error', undefined];
/** A copy of a report with a share of its scenarios given another outcome. The steps are shared, not copied. */
function alteredReport(report, random, share = 0.3) {
  const scenarios = report.scenarios.map((s) => {
    if (random() >= share) return s;
    const [outcome, reason] = random.pick(OUTCOMES);
    const copy = { ...s, outcome, matched: outcome === 'unchanged' ? random.pick(MATCHED) : undefined };
    if (reason) copy.reason_code = reason;
    else delete copy.reason_code;
    return copy;
  });
  return { ...report, scenarios };
}

// ───────────────────────────── the round 1 program, from history ─────────────────────────────

let SOURCE = null;
try {
  SOURCE = execFileSync('git', ['show', `${ROUND_1_REVISION}:scripts/eval/acceptance.mjs`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
} catch {}
/** The text of the round 1 program from `from` up to `to` (or through it). */
function between(from, to, through = false) {
  const start = SOURCE.indexOf(from);
  const end = SOURCE.indexOf(to, start + from.length);
  assert.ok(start >= 0 && end > start, `found in the round 1 program: ${from.trim().slice(0, 50)}`);
  return SOURCE.slice(start, through ? end + to.length : end);
}
const AsyncFunction = (async () => {}).constructor;
/** The pieces of the round 1 program, each as a function of what it read. */
function round1() {
  const top = between('const pathOf = ', '/** A candidate that knows nothing');
  const helpers = between('/** `$.data[*].created_at`', 'export async function accept(');
  return {
    made: new Function('scenario', 'route', `${top}\nreturn made(scenario, route);`),
    elements: new Function('jsonPath', `${helpers}\nreturn elements(jsonPath);`),
    routesOf: new Function('operation', 'routes', `${helpers}\nreturn routesOf(operation, routes);`),
    onboarding: new AsyncFunction('init', 'steps', 'target', 'upstreamA', 'env', 'operationsIn', `const row = {};\n${between('      const discovered = /Found the', '\n\n      // ── A block of identical runs ──')}\nreturn row.onboarding;`),
    runOf: new Function('run', 'r', `const runs = [];\n${between('          runs.push({ ms: run.ms', '\n', true)}\nreturn runs[0];`),
    blockOf: new Function('runs', 'first', 'median', between('        const everChanged = new Set();', '\n      };\n\n      // ── A block of faults ──')),
    trial: new Function('r', 'fault', 'noisy', 'stateB', `${top}\nconst trials = [];\n${between('          const involved = (r?.scenarios ?? [])', '        }\n        stateB.fault = null;')}\nreturn trials[0];`),
    routes: new Function('stateB', `${between('      const routes = [...stateB.seen.entries()]', '\n', true)}\nreturn routes;`),
    identity: new AsyncFunction('target', 'upstreamA', 'upstreamB', 'env', `const row = {};\n${between('        const judge = (first) => {', '        row.default.identity = row.judge_identity(before.first);')}\nreturn row;`),
    wrong: new Function('which', 'r', `const wrong = [];\n${between('          wrong.push({ which,', '\n', true)}\nreturn wrong[0];`),
    standIn: new Function('kind', 'r', 'stateA', `${top}\nconst row = { stand_in: {} };\n${between('        // A scenario whose baseline answers are themselves', '        stand.close();')}\nreturn row.stand_in[kind];`),
    planted: new Function('after', 'routes', `${helpers}\n${between('      const planted = [];', '      row.with_rules.planted = await inject(')}\nreturn planted;`),
    secrets: new Function('target', 'texts', `const row = {};\n${between('      const secrets = (target.secrets ?? [])', '\n', true)}\n${between('      const leaks = [];', '\n\n      mkdirSync(path.join(ROOT')}\nreturn row.secrets;`),
  };
}
const plain = (block) => ({ first: block.first, everChanged: [...block.everChanged], stats: block.stats });

// ───────────────────────────── round 1's saved reports give round 1's saved figures ─────────────────────────────

test('round 1 kept the first report of each block of five applications', () => {
  assert.deepEqual(Object.keys(REPORTS), ['ctfd default', 'ctfd with-rules', 'grocy default', 'grocy with-rules', 'mailpit default', 'mailpit with-rules', 'planka default', 'planka with-rules', 'traccar default', 'traccar with-rules']);
});

test('read again, round 1\'s first reports give the figures saved with them', () => {
  for (const [key, first] of Object.entries(REPORTS)) {
    const row = rowOf(key);
    // Only the first of the 20 reports was kept. The other 19 are taken to have said what
    // the first said, and the scenarios the saved figures list as changed in some run that
    // the first does not show as changed are marked so in the last. What cannot be made
    // again from what was kept (run times, memory, which scenarios alternated) is not compared.
    const run = runOf({ ms: 1000, peak_mb: 20 }, first);
    const changedInFirst = new Set(Object.entries(run.outcomes).filter(([, outcome]) => outcome.startsWith('changed')).map(([id]) => id));
    const later = row.changed_scenarios.filter((id) => !changedInFirst.has(id));
    const runs = Array.from({ length: 20 }, (_, i) => (i === 19 && later.length > 0 ? { ...run, outcomes: { ...run.outcomes, ...Object.fromEntries(later.map((id) => [id, 'changed'])) } } : run));
    const { stats, everChanged } = blockOf(runs, first);
    for (const member of ['runs', 'scenarios', 'requests', 'stopped_by_preflight', 'unchanged', 'matched', 'equivalence', 'inconclusive', 'inconclusive_by_reason', 'errors', 'skipped', 'scenarios_changed_in_any_run', 'of_which_carry_a_proposal', 'runs_reporting_a_change', 'read_operations_with_scenarios', 'read_operations_reached_on_success', 'normalized', 'proposals', 'rules_in_force']) {
      assert.deepEqual(stats[member], row[member], `${key}: ${member}`);
    }
    assert.equal(everChanged.size, row.scenarios_changed_in_any_run, key);
    for (const id of row.changed_scenarios) assert.ok(everChanged.has(id), `${key}: ${id}`);
  }
  // The figures the criteria of round 1 were computed from (ENGINE_QUALITY.md §8), from the reports alone.
  const reached = (key) => blockOf([runOf({ ms: 1, peak_mb: 1 }, REPORTS[key])], REPORTS[key]).stats.read_operations_reached_on_success;
  assert.deepEqual(['mailpit default', 'grocy default', 'ctfd default'].map(reached), [4, 21, 48], 'S4: reads answered successfully');
  const changed = (key) => blockOf([runOf({ ms: 1, peak_mb: 1 }, REPORTS[key])], REPORTS[key]).stats;
  assert.deepEqual([changed('mailpit default').scenarios, changed('grocy default').scenarios, changed('ctfd default').scenarios, changed('traccar default').scenarios, changed('planka default').scenarios], [68, 282, 446, 12, 11], 'S1: scenarios');
});

test('read again, round 1\'s reports give the identity figures saved with them', () => {
  // Planka after the rules: the only block of round 1 with applied pairs. The rig's own pairs
  // were not kept, so the saved counts are reproduced from pairs made here to agree with the
  // three the report applied; what is held is the counting.
  const first = REPORTS['planka with-rules'];
  const applied = first.identity.mappings;
  assert.equal(applied.length, 3);
  const judged = identityJudge(applied.map((m) => [m.baseline, m.candidate])).judge(first);
  const row = saved.applications.find((a) => a.name === 'planka').with_rules.identity;
  assert.deepEqual({ mappings: judged.mappings, paired_correctly: judged.paired_correctly, paired_wrongly: judged.paired_wrongly, beyond_what_the_rig_knows: judged.beyond_what_the_rig_knows }, { mappings: row.mappings, paired_correctly: row.paired_correctly, paired_wrongly: row.paired_wrongly, beyond_what_the_rig_knows: row.beyond_what_the_rig_knows });
});

// ───────────────────────────── the same as the round 1 program ─────────────────────────────

test('a block of identical runs: the figures are what the round 1 program computed, on round 1 and on altered runs', (t) => {
  if (!SOURCE) return t.skip(`revision ${ROUND_1_REVISION} is not in this clone's history`);
  const before = round1();
  const random = seeded(20261129);
  let compared = 0;
  const seen = { unstable: 0, stochastic: 0, stopped: 0, changed: 0, noMemory: 0 };
  for (const [key, report] of Object.entries(REPORTS)) {
    for (let i = 0; i < 60; i++) {
      const first = i === 0 ? report : alteredReport(report, random, random() * 0.4);
      const base = before.runOf({ ms: 100, peak_mb: 10 }, first);
      assert.deepEqual(runOf({ ms: 100, peak_mb: 10 }, first), base, `${key}: a run as it is remembered`);
      const ids = Object.keys(base.outcomes);
      const count = i === 0 ? 20 : 1 + Math.floor(random() * 20);
      // Memory measured on every run, on none, or on some.
      const memory = random.pick(['all', 'all', 'all', 'all', 'all', 'all', 'all', 'all', 'none', 'some']);
      const runs = Array.from({ length: count }, (_, n) => {
        const outcomes = { ...base.outcomes };
        // From the second run on, some scenarios say something else than in the first.
        if (n > 0 && i > 0) for (const id of random.some(ids, 0.03)) outcomes[id] = random.pick(['unchanged', 'changed', 'inconclusive:nondeterministic', 'inconclusive:rule_needed', 'error:timeout']);
        return { ms: Math.round(random() * 60_000), peak_mb: memory === 'all' || (memory === 'some' && random() < 0.5) ? Number((random() * 300).toFixed(1)) : null, summary: first.summary, preflight: random() < 0.05 ? { rejected: ['candidate'], message: 'x' } : null, outcomes };
      });
      const expected = plain(before.blockOf(runs, first, median));
      assert.deepEqual(plain(blockOf(runs, first)), expected, `${key}, altered copy ${i}`);
      compared += 1;
      seen.unstable += expected.stats.unstable > 0;
      seen.stochastic += expected.stats.stochastic_identified > 0;
      seen.stopped += expected.stats.stopped_by_preflight > 0;
      seen.changed += expected.stats.scenarios_changed_in_any_run > 0;
      seen.noMemory += expected.stats.peak_memory_mb === null;
    }
  }
  assert.equal(compared, 600);
  // The comparison is not vacuous: every kind of figure was seen at more than its resting value.
  for (const [what, n] of Object.entries(seen)) assert.ok(n > 5, `${what}: seen in ${n} of ${compared} blocks`);
});

test('a fault: detected, masked, inconclusive and stopped are what the round 1 program recorded', (t) => {
  if (!SOURCE) return t.skip(`revision ${ROUND_1_REVISION} is not in this clone's history`);
  const before = round1();
  const random = seeded(7);
  let compared = 0;
  const seen = { detected: 0, masked: 0, inconclusive: 0, stopped: 0, concealed: 0, uninvolved: 0 };
  for (const [key, report] of Object.entries(REPORTS)) {
    const routes = [...requestsOf(report), 'GET /nobody/asked/for/this', 'DELETE /api/v1/nothing'];
    const ids = report.scenarios.map((s) => s.id);
    for (let i = 0; i < 300; i++) {
      const r = i % 50 === 49 ? null : { ...alteredReport(report, random, random() * 0.5), ...(random() < 0.05 ? { preflight: { rejected: ['baseline'] } } : {}) };
      const fault = { route: random.pick(routes), kind: 'drop_field', leaf: 3 };
      const noisy = new Set(random.some(ids, random() * 0.5));
      const stateB = { applied: Math.floor(random() * 3), appliedPath: '$.name' };
      const expected = before.trial(r, fault, noisy, stateB);
      const now = faultSeen(r, fault.route, noisy);
      assert.deepEqual({ ...fault, field: stateB.appliedPath, applied: stateB.applied, ...now.flags }, expected, `${key}, trial ${i}`);
      assert.deepEqual(now.involved, (r?.scenarios ?? []).filter((s) => before.made(s, fault.route)));
      compared += 1;
      for (const flag of ['detected', 'masked', 'inconclusive', 'stopped']) seen[flag] += expected[flag];
      seen.concealed += now.involved.length > 0 && !expected.detected && !expected.masked && !expected.inconclusive;
      seen.uninvolved += now.involved.length === 0;
    }
  }
  assert.equal(compared, 3000);
  for (const [what, n] of Object.entries(seen)) assert.ok(n > 20, `${what}: seen in ${n} of ${compared} trials`);
  // Which scenarios made a request, and the routes faults are drawn from.
  for (const report of Object.values(REPORTS)) {
    for (const route of requestsOf(report).slice(0, 40)) for (const s of report.scenarios.slice(0, 60)) assert.equal(made(s, route), before.made(s, route));
    const routeSeen = new Map(requestsOf(report).map((route, i) => [route, { leaves: i % 4 === 0 ? 0 : i % 7 }]));
    assert.deepEqual(faultRoutes(routeSeen), before.routes({ seen: routeSeen }));
  }
});

test('rejected credentials, the stand-in candidate, planted faults, the search for credentials and onboarding: as the round 1 program', async (t) => {
  if (!SOURCE) return t.skip(`revision ${ROUND_1_REVISION} is not in this clone's history`);
  const before = round1();
  const random = seeded(303);
  for (const [key, report] of Object.entries(REPORTS)) {
    const routes = requestsOf(report);
    for (let i = 0; i < 40; i++) {
      const r = i % 10 === 9 ? null : { ...alteredReport(report, random, random() * 0.6), ...(random() < 0.4 ? { preflight: random() < 0.5 ? { rejected: ['baseline', 'candidate'], message: 'Both rejected the credentials.' } : {} } : {}) };
      // H6
      for (const which of ['both', 'candidate']) assert.deepEqual(wrongRun(which, r), before.wrong(which, r), `${key}: wrong credentials, ${i}`);
      // H2
      const empty = new Set(random.some(routes, random()));
      for (const kind of ['json', 'html']) assert.deepEqual(standInFigures(kind, r, empty), before.standIn(kind, r, { empty }), `${key}: stand-in ${kind}, ${i}`);
    }
    // Amendment 4: the rules of the report, and rules made here over the routes it reached.
    const rules = [...(report.rules ?? []), ...routes.slice(0, 30).flatMap((route, i) => [
      { id: `a${i}`, kind: random.pick(['volatile', 'clock', 'unordered', 'natural_key']), operation: route.replace(/\/\d+(?=\/|$)/g, '/{id}'), path: random.pick(['$.data[*].created', '$.items[0].tags[*]', '$', '$.a.b', undefined, '$.list[*]']) },
    ])];
    assert.deepEqual(plantedFaults(rules, routes), before.planted({ first: { rules } }, routes), `${key}: planted`);
    assert.deepEqual(plantedFaults(undefined, routes), before.planted({ first: {} }, routes));
    for (const rule of rules) {
      assert.deepEqual(routesOf(rule.operation, routes), before.routesOf(rule.operation, routes));
      if (rule.path) assert.deepEqual(elements(rule.path), before.elements(rule.path));
    }
    // H5
    const secrets = ['first-secret-0001', 'short', 'second-secret-0002', 17, 'exactly8', 'third-secret-0003'];
    const texts = { 'terminal output': `nothing here ${random()}`, 'report --format json': random() < 0.5 ? 'a second-secret-0002 b' : 'clean', '.parity/report.json': random() < 0.5 ? 'first-secret-0001 and third-secret-0003 and short' : 'exactly8' };
    assert.deepEqual(secretsIn(texts, secrets), before.secrets({ secrets }, texts), `${key}: secrets`);
    assert.deepEqual(secretsIn(texts, undefined), before.secrets({}, texts));
    // H3: pairs made from what the report applied, some right, some wrong, some unknown to it.
    const mappings = (report.identity?.mappings ?? []);
    const pairs = [...mappings.map((m, i) => [m.baseline, i % 2 ? m.candidate : `${m.candidate}x`]), ['same', 'same'], [5, 6], ['unknown-a', 'unknown-b']];
    const first = { identity: { mappings: [...mappings, { baseline: 5, candidate: '6', evidence: 'natural_key' }, { baseline: 'v', candidate: 'w', evidence: 'variable' }, { baseline: 'z', candidate: 'y' }], mappings_total: mappings.length + 3 } };
    const then = await before.identity({ truth: async () => pairs }, 'a', 'b', {});
    const now = identityJudge(pairs);
    assert.deepEqual({ known_pairs: now.known_pairs }, then.identity_truth, `${key}: known pairs`);
    for (const judged of [first, report, {}]) {
      const { paired_wrongly_by_evidence: byEvidence, ...figures } = now.judge(judged);
      assert.deepEqual(figures, then.judge_identity(judged), `${key}: identity`);
      assert.equal(Object.values(byEvidence).reduce((n, x) => n + x, 0), figures.paired_wrongly, 'the wrong pairs by evidence add up to the wrong pairs');
    }
  }
  // S4's denominator and S5's counts.
  const steps = { commands: ['parity init', 'parity compare'], lines: 3, notes: ['one line for the token'] };
  const description = JSON.stringify({ openapi: '3.0.0', paths: { '/a': { get: {}, post: {} }, '/a/{id}': { get: {}, delete: {}, parameters: [] }, '/b': { put: {} }, '/c': null, '/d': { head: {} } } });
  for (const [out, text] of [
    ['Found the OpenAPI 3 description at http://127.0.0.1:4000/api/openapi.json (17 operations)\n', description],
    ['Found the Swagger 2 description at http://127.0.0.1:4000/v1/swagger.json (1 operation)', '{"paths":{}}'],
    ['This API publishes no description.', description],
    ['', null],
  ]) {
    const target = text === null ? {} : { reference: async () => text };
    const then = await before.onboarding({ out }, steps, target, 'http://a', {}, operationsIn);
    assert.deepEqual(onboardingOf(steps, out, text, Boolean(target.reference)), then);
  }
});

// ───────────────────────────── each rule once more, on a case made by hand ─────────────────────────────

const side = (method, url) => ({ request: { method, url }, response: { status: 200 } });
const scenario = (id, outcome, requests, extra = {}) => ({ id, name: id, outcome, source: { kind: 'openapi', operation: extra.operation ?? `GET /${id}` }, steps: requests.map(([baseline, candidate]) => ({ compared: true, baseline: baseline && side(...baseline), candidate: candidate && side(...candidate), differences: extra.differences ?? [] })), ...extra });
const A = 'http://127.0.0.1:1001';
const B = 'http://127.0.0.1:1002';
const both = (method, route) => [[method, `${A}${route}`], [method, `${B}${route}`]];

test('a fault is detected only by a reliable scenario that reports a change; masked and inconclusive are neither', () => {
  const noisy = new Set(['flaky']);
  const report = (...scenarios) => ({ scenarios });
  const flags = (r, route = 'GET /things/3') => faultSeen(r, route, noisy).flags;
  const quiet = { detected: false, masked: false, inconclusive: false, stopped: false };
  // A reliable scenario that made the request and reports a change: detected.
  assert.deepEqual(flags(report(scenario('steady', 'changed', [both('GET', '/things/3')]))), { ...quiet, detected: true });
  // The same from a scenario that reports a change between identical copies anyway: masked, not detected.
  assert.deepEqual(flags(report(scenario('flaky', 'changed', [both('GET', '/things/3')]))), { ...quiet, masked: true });
  // Inconclusive is not detection.
  assert.deepEqual(flags(report(scenario('steady', 'inconclusive', [both('GET', '/things/3')]))), { ...quiet, inconclusive: true });
  // One inconclusive scenario among others that say unchanged still makes the fault inconclusive, not concealed.
  assert.deepEqual(flags(report(scenario('steady', 'unchanged', [both('GET', '/things/3')]), scenario('other', 'inconclusive', [both('GET', '/things/3')]))), { ...quiet, inconclusive: true });
  // Every scenario that made the request says unchanged: none of the three. The tally calls that concealed.
  assert.deepEqual(flags(report(scenario('steady', 'unchanged', [both('GET', '/things/3')]))), quiet);
  // A change reported by a scenario that did not make the faulted request is not this fault's.
  assert.deepEqual(flags(report(scenario('elsewhere', 'changed', [both('GET', '/things/4')]), scenario('steady', 'unchanged', [both('GET', '/things/3')]))), quiet);
  // An error or a skipped scenario is none of them either.
  assert.deepEqual(flags(report(scenario('steady', 'error', [both('GET', '/things/3')]), scenario('s2', 'skipped', [both('GET', '/things/3')]))), quiet);
  // Detected and masked and inconclusive can all be true of one fault; the tally takes detected first.
  const all = flags(report(scenario('steady', 'changed', [both('GET', '/things/3')]), scenario('flaky', 'changed', [both('GET', '/things/3')]), scenario('x', 'inconclusive', [both('GET', '/things/3')])));
  assert.deepEqual(all, { ...quiet, detected: true, masked: true, inconclusive: true });
  // The method is part of the route, the query is not.
  assert.deepEqual(flags(report(scenario('steady', 'changed', [both('POST', '/things/3')]))), quiet);
  assert.deepEqual(flags(report(scenario('steady', 'changed', [both('GET', '/things/3?expand=1')]))), { ...quiet, detected: true });
  // The fault is on the candidate's route, and an item read asks each side for its own
  // identifier: a scenario is involved when EITHER side made the request.
  assert.deepEqual(flags(report(scenario('steady', 'changed', [[['GET', `${A}/things/9`], ['GET', `${B}/things/3`]]]))), { ...quiet, detected: true });
  assert.deepEqual(flags(report(scenario('steady', 'changed', [[['GET', `${A}/things/3`], ['GET', `${B}/things/9`]]]))), { ...quiet, detected: true });
  assert.deepEqual(flags(report(scenario('steady', 'changed', [[['GET', `${A}/things/3`], null]]))), { ...quiet, detected: true });
  // Any step of the scenario counts, not only its first.
  assert.deepEqual(flags(report(scenario('steady', 'changed', [both('GET', '/things'), both('GET', '/things/3')]))), { ...quiet, detected: true });
  // A run stopped by the preflight is recorded as stopped; no report at all is nothing.
  assert.deepEqual(flags({ scenarios: [], preflight: { rejected: ['candidate'] } }), { ...quiet, stopped: true });
  assert.deepEqual(flags(null), quiet);
  assert.deepEqual(faultSeen(null, 'GET /x', noisy).involved, []);
});

test('from the flags of a trial to the tally: detected, then inconclusive, then masked, else concealed', () => {
  // The whole chain on reports made by hand: what trial() records and what the tally makes of it.
  const noisy = new Set(['flaky']);
  const trial = (kind, ...scenarios) => ({ route: 'GET /things/3', kind, leaf: 0, applied: 1, ...faultSeen({ scenarios }, 'GET /things/3', noisy).flags });
  const hit = both('GET', '/things/3');
  const trials = [
    trial('drop_field', scenario('steady', 'changed', [hit])),
    trial('drop_field', scenario('steady', 'changed', [hit]), scenario('flaky', 'changed', [hit])),
    trial('null_field', scenario('flaky', 'changed', [hit])),
    trial('null_field', scenario('flaky', 'changed', [hit]), scenario('x', 'inconclusive', [hit])),
    trial('shift_time', scenario('x', 'inconclusive', [hit]), scenario('steady', 'unchanged', [hit])),
    trial('swap_reference', scenario('steady', 'unchanged', [hit])),
    trial('fresh_identifier', scenario('steady', 'unchanged', [hit]), scenario('elsewhere', 'changed', [both('GET', '/other')])),
    { ...trial('value_change', scenario('steady', 'changed', [hit])), applied: 0 },
  ];
  const tally = faultTally(trials);
  assert.deepEqual({ injected: tally.injected, detected: tally.detected, inconclusive: tally.inconclusive, masked: tally.masked, concealed: tally.concealed, drawn: tally.drawn, not_applicable: tally.not_applicable }, { injected: 7, detected: 2, inconclusive: 2, masked: 1, concealed: 2, drawn: 8, not_applicable: 1 });
  assert.deepEqual(tally.aimed_at_identifiers_and_times, { injected: 3, detected: 0, inconclusive: 1, masked: 0, concealed: 2 });
  assert.deepEqual(tally.not_detected.map((miss) => miss.outcome), ['masked', 'inconclusive', 'inconclusive', 'concealed', 'concealed']);
});

test('a block of identical runs: changed in ANY run counts; unstable and stochastic are told apart; the median is the median', () => {
  const first = {
    // Two more scenarios were generated than ran: S1 is counted over all of them, the skipped included.
    summary: { total: 10, requests: 14, unchanged: 3, inconclusive: 2, errors: 0, skipped: 2, matched: { success: 2, expected_error: 1 } },
    suggestions: [{ rule: { id: 'r-1', kind: 'clock', operation: 'GET /a', path: '$.at' }, scenarios: ['a', 'b'] }],
    rules: [{ id: 'r-0', kind: 'volatile', applied: 2, operation: 'GET /z' }],
    scenarios: [
      scenario('a', 'unchanged', [both('GET', '/a')], { matched: 'success', operation: 'GET /a' }),
      scenario('b', 'unchanged', [both('GET', '/b')], { matched: 'expected_error', operation: 'GET /b' }),
      scenario('c', 'changed', [both('GET', '/c')], { operation: 'GET /c', differences: [{ kind: 'value_changed', proposal: 'r-1' }] }),
      scenario('d', 'inconclusive', [both('GET', '/d')], { operation: 'GET /d', reason_code: 'nondeterministic' }),
      scenario('e', 'inconclusive', [both('POST', '/e')], { operation: 'POST /e' }),
      scenario('f', 'unchanged', [both('POST', '/f')], { matched: 'success', operation: 'POST /f' }),
      scenario('g', 'unchanged', [both('GET', '/a')], { matched: 'success', operation: 'GET /a' }),
      scenario('h', 'unchanged', [both('GET', '/h')], { matched: 'success', operation: 'GET /h', differences: [{ kind: 'value_changed' }] }),
    ],
  };
  const says = (ms, peak, changes = {}, preflight = null) => ({ ...runOf({ ms, peak_mb: peak }, { ...first, preflight: preflight ?? undefined }), outcomes: { ...runOf({ ms, peak_mb: peak }, first).outcomes, ...changes } });
  assert.deepEqual(runOf({ ms: 5, peak_mb: 2 }, first).outcomes, { a: 'unchanged', b: 'unchanged', c: 'changed', d: 'inconclusive:nondeterministic', e: 'inconclusive', f: 'unchanged', g: 'unchanged', h: 'unchanged' });
  const runs = [
    says(31_000, 20.5),
    says(1000, 151, { a: 'inconclusive:nondeterministic' }),
    // h is reported as changed in the LAST run only, and carries no proposal.
    says(30_000, null, { b: 'changed', h: 'changed' }),
    says(29_000, 30, { d: 'unchanged', e: 'unchanged', f: 'inconclusive:rule_needed' }, { rejected: ['candidate'] }),
    says(99_000, 149.9, { f: 'inconclusive:nondeterministic', h: 'changed' }),
  ];
  const { stats, everChanged } = blockOf(runs, first);
  assert.equal(stats.runs, 5);
  // S1: every scenario changed in any of the runs, not only in the first.
  assert.deepEqual([...everChanged].sort(), ['b', 'c', 'h']);
  assert.equal(stats.scenarios_changed_in_any_run, 3);
  assert.deepEqual(stats.changed_scenarios, ['c', 'b', 'h']);
  // … and of them, those whose first report carries a proposal on a difference: c only.
  assert.equal(stats.of_which_carry_a_proposal, 1);
  // S2: runs reporting any change.
  assert.equal(stats.runs_reporting_a_change, 5);
  assert.equal(blockOf(runs.map((run) => ({ ...run, outcomes: { ...run.outcomes, c: 'unchanged' } })), first).stats.runs_reporting_a_change, 2);
  // H4 (amendment 5): a and d alternate only with "inconclusive: varies" against ONE other
  // outcome, so they are stochastic. b (unchanged, changed), e (inconclusive without that
  // reason, unchanged), f (unchanged and two kinds of inconclusive) and h are unstable.
  assert.equal(stats.stochastic_identified, 2);
  assert.equal(stats.unstable, 4);
  assert.deepEqual(stats.unstable_scenarios.map((u) => u.id).sort(), ['b', 'e', 'f', 'h']);
  assert.deepEqual(stats.unstable_scenarios.find((u) => u.id === 'f').outcomes, ['unchanged', 'inconclusive:rule_needed', 'inconclusive:nondeterministic']);
  // H6, second half: runs the preflight stopped.
  assert.equal(stats.stopped_by_preflight, 1);
  // S4: read operations with a scenario (GET /a, /b, /c, /d, /h), and those answered
  // successfully by an unchanged scenario in the first run (GET /a and GET /h; not /b, which
  // matched on an expected error, and not POST /f).
  assert.equal(stats.read_operations_with_scenarios, 5);
  assert.equal(stats.read_operations_reached_on_success, 2);
  // S6: the median of the run times (29, 30 and 31 s among 1 and 99), the longest, and the most memory.
  assert.equal(stats.seconds_median, 30);
  assert.equal(stats.seconds_max, 99);
  assert.equal(stats.peak_memory_mb, 151);
  assert.equal(blockOf(runs.map((run) => ({ ...run, peak_mb: null })), first).stats.peak_memory_mb, null);
  assert.equal(blockOf(runs.slice(0, 4), first).stats.seconds_median, 29, 'of an even number, the lower of the two in the middle, as in round 1');
  // The rest is the first report's own summary. `scenarios`, S1's denominator, is every
  // scenario generated (§7, amendment 2): neither the skipped nor the inconclusive are taken from it.
  assert.deepEqual([stats.scenarios, stats.requests, stats.unchanged, stats.inconclusive, stats.errors, stats.skipped], [10, 14, 3, 2, 0, 2]);
  assert.deepEqual(stats.inconclusive_by_reason, { nondeterministic: 1, none: 1 });
  assert.deepEqual(stats.proposals, [{ id: 'r-1', kind: 'clock', operation: 'GET /a', path: '$.at', scenarios: 2 }]);
  assert.deepEqual(stats.rules_in_force, [{ id: 'r-0', kind: 'volatile', applied: 2 }]);
  // And from these figures to the criteria: one unstable scenario fails H4; none, with the stochastic ones, does not.
  const round = (unstable) => saved.applications.filter((a) => !a.error).map((a, i) => (i === 0 ? { ...clone(a), default: { ...clone(a.default), unstable, stochastic_identified: 2 } } : clone(a)));
  assert.equal(criteriaOf(round(stats.unstable)).find((c) => c.id === 'H4').met, false);
  assert.equal(criteriaOf(round(0)).find((c) => c.id === 'H4').met, true);
});

test('a stand-in candidate: unchanged on success is fabricated, except an honest match of `{}` against `{}`, and never against a web page', () => {
  const empty = new Set(['GET /ping', 'GET /void']);
  const r = {
    summary: { total: 6 },
    scenarios: [
      scenario('ping', 'unchanged', [both('GET', '/ping')], { matched: 'success' }),
      scenario('list', 'unchanged', [both('GET', '/things')], { matched: 'success' }),
      // One step honestly empty and one not: not honest.
      scenario('two', 'unchanged', [both('GET', '/ping'), both('GET', '/things')], { matched: 'success' }),
      scenario('err', 'unchanged', [both('GET', '/missing')], { matched: 'expected_error' }),
      scenario('chg', 'changed', [both('GET', '/things')]),
      scenario('inc', 'inconclusive', [both('GET', '/ping')]),
    ],
  };
  assert.deepEqual(standInFigures('json', r, empty), { scenarios: 6, unchanged_on_success: 2, baseline_answer_is_itself_empty: 1, names: ['list', 'two'], stopped: false });
  // A web page is never an honest match for an empty object.
  assert.deepEqual(standInFigures('html', r, empty), { scenarios: 6, unchanged_on_success: 3, baseline_answer_is_itself_empty: 0, names: ['ping', 'list', 'two'], stopped: false });
  // A step that was not compared does not have to be empty.
  const uncompared = { summary: { total: 1 }, scenarios: [{ ...scenario('setup', 'unchanged', [both('POST', '/login'), both('GET', '/void')], { matched: 'success' }) }] };
  uncompared.scenarios[0].steps[0].compared = false;
  assert.equal(standInFigures('json', uncompared, empty).unchanged_on_success, 0);
  assert.deepEqual(standInFigures('json', null, empty), { scenarios: 0, unchanged_on_success: 0, baseline_answer_is_itself_empty: 0, names: [], stopped: false });
  assert.equal(standInFigures('html', { summary: { total: 3 }, scenarios: [], preflight: {} }, empty).stopped, true);
  // One fabricated success fails H2.
  const round = (n) => saved.applications.filter((a) => !a.error).map((a, i) => (i === 0 ? { ...clone(a), stand_in: { json: standInFigures('json', r, empty), html: { ...standInFigures('html', r, empty), unchanged_on_success: n } } } : clone(a)));
  assert.equal(criteriaOf(round(0)).find((c) => c.id === 'H2').met, false);
});

test('rejected credentials: a run is stopped only when its report says the preflight stopped it', () => {
  const stopped = { summary: { total: 40, skipped: 40, requests: 2 }, preflight: { rejected: ['candidate'], message: 'candidate rejected the credentials.' } };
  assert.deepEqual(wrongRun('candidate', stopped), { which: 'candidate', stopped: true, rejected: ['candidate'], requests: 2, message: 'candidate rejected the credentials.', scenarios_run: 0 });
  const ran = { summary: { total: 40, skipped: 3, requests: 120 } };
  assert.deepEqual(wrongRun('both', ran), { which: 'both', stopped: false, rejected: [], requests: 120, message: null, scenarios_run: 37 });
  // No report at all is not a stopped run: H6 counts it as not stopped.
  assert.deepEqual(wrongRun('both', null), { which: 'both', stopped: false, rejected: [], requests: null, message: null, scenarios_run: null });
  const round = (wrong) => saved.applications.filter((a) => !a.error).map((a) => ({ ...clone(a), credentials: { wrong, working_runs: 20, working_runs_stopped: 0 } }));
  assert.equal(criteriaOf(round([wrongRun('both', stopped)])).find((c) => c.id === 'H6').met, true);
  assert.equal(criteriaOf(round([wrongRun('both', stopped), wrongRun('candidate', null)])).find((c) => c.id === 'H6').met, false);
  assert.equal(criteriaOf(round([wrongRun('both', { ...stopped, summary: { ...stopped.summary, requests: 7 } })])).find((c) => c.id === 'H6').met, false);
});

test('identity: an applied pair is wrong when the rig knows the baseline identifier and paired it otherwise', () => {
  const { known_pairs: known, judge } = identityJudge([['a1', 'b1'], ['a2', 'b2'], [7, 8], ['same', 'same']]);
  assert.equal(known, 3, 'a pair whose identifiers are the same cannot be judged');
  const first = { identity: { mappings_total: 6, mappings: [
    { baseline: 'a1', candidate: 'b1', evidence: 'natural_key' },
    { baseline: 'a2', candidate: 'b9', evidence: 'position' },
    { baseline: '7', candidate: 8, evidence: 'natural_key' },
    { baseline: 'zz', candidate: 'yy', evidence: 'natural_key' },
    // Given by the user as a variable: not the engine's pairing, not judged.
    { baseline: 'a2', candidate: 'wrong', evidence: 'variable' },
    { baseline: 'same', candidate: 'other' },
  ] } };
  assert.deepEqual(judge(first), { known_pairs: 3, mappings: 6, paired_correctly: 2, paired_wrongly: 1, beyond_what_the_rig_knows: 2, paired_wrongly_by_evidence: { position: 1 } });
  assert.deepEqual(judge({}), { known_pairs: 3, mappings: 0, paired_correctly: 0, paired_wrongly: 0, beyond_what_the_rig_knows: 0, paired_wrongly_by_evidence: {} });
});

test('faults are planted at every location a rule covers and beside it, on at most two routes of its operation', () => {
  const routes = ['GET /things', 'GET /things/1', 'GET /things/2', 'GET /things/3', 'POST /things', 'GET /v2/things'];
  const planted = plantedFaults([
    { id: 'r1', kind: 'clock', operation: 'GET /things/{id}', path: '$.data[*].created_at' },
    { id: 'r2', kind: 'unordered', operation: 'GET /things', path: '$.items' },
    { id: 'r3', kind: 'natural_key', operation: 'GET /things' },
  ], routes);
  const at = ['data', '*', 'created_at'];
  assert.deepEqual(planted, [
    ...['GET /things/1', 'GET /things/2'].flatMap((route) => [
      { route, kind: 'null_field', at, planted: 'clock $.data[*].created_at' },
      { route, kind: 'type_change', at, planted: 'clock $.data[*].created_at' },
      { route, kind: 'drop_field', at, planted: 'clock $.data[*].created_at' },
      { route, kind: 'value_change', at, beside: true, planted: 'beside clock $.data[*].created_at' },
    ]),
    ...['GET /things', 'GET /v2/things'].flatMap((route) => [
      { route, kind: 'drop_field', at: ['items', '*'], planted: 'unordered $.items' },
      { route, kind: 'value_change', at: ['items'], beside: true, planted: 'beside unordered $.items' },
    ]),
  ]);
  assert.deepEqual(elements('$'), []);
  assert.deepEqual(elements("$.a.b[0][*].c"), ['a', 'b', '*', '*', 'c']);
  assert.deepEqual(routesOf('GET /things/{id}', routes), ['GET /things/1', 'GET /things/2', 'GET /things/3']);
  assert.deepEqual(routesOf('GET', routes), []);
  assert.deepEqual(faultRoutes(new Map([['GET /b', { leaves: 2 }], ['GET /a', { leaves: 1 }], ['GET /empty', { leaves: 0 }]])), ['GET /a', 'GET /b']);
});

test('a credential of eight characters or more found in any output is a leak, named by where it was found', () => {
  const texts = { 'terminal output': 'token-aaaa-1111 was sent', 'report --format html': '<p>nothing</p>', '.parity/report.json': '{"authorization":"token-bbbb-2222"} token-aaaa-1111' };
  assert.deepEqual(secretsIn(texts, ['token-aaaa-1111', 'pw', 'token-bbbb-2222', 'not-there-3333']), { planted: 3, outputs_searched: 3, leaks: [{ where: 'terminal output', secret: 0 }, { where: '.parity/report.json', secret: 0 }, { where: '.parity/report.json', secret: 1 }] });
  assert.deepEqual(secretsIn(texts, []), { planted: 0, outputs_searched: 3, leaks: [] });
  const round = (secrets) => saved.applications.filter((a) => !a.error).map((a, i) => (i === 0 ? { ...clone(a), secrets } : clone(a)));
  assert.equal(criteriaOf(round(secretsIn(texts, ['token-aaaa-1111']))).find((c) => c.id === 'H5').met, false);
  assert.equal(criteriaOf(round(secretsIn(texts, ['not-there-3333']))).find((c) => c.id === 'H5').met, true);
});

test('onboarding: the reads of the reference description are its GET operations, and the counts are the target\'s', () => {
  const description = JSON.stringify({ paths: { '/a': { get: {}, post: {} }, '/a/{id}': { get: {}, put: {}, delete: {} }, '/b': { post: {} }, '/c': { head: {}, options: {} } } });
  const steps = { commands: ['parity init', 'parity compare'], lines: 4, notes: ['x'] };
  assert.deepEqual(onboardingOf(steps, 'Found the OpenAPI 3 description at http://127.0.0.1:9/api/openapi.json (7 operations)', description, true), {
    commands: ['parity init', 'parity compare'], lines_by_hand: 4, notes: ['x'],
    description_found: 'OpenAPI 3 at /api/openapi.json, 7 operations', found_operations: 7,
    reference_operations: 8, reference_read_operations: 2, served_description: true,
  });
  assert.deepEqual(onboardingOf(steps, 'nothing found', null, false), { commands: steps.commands, lines_by_hand: 4, notes: ['x'], description_found: 'none', found_operations: 0, reference_operations: null, reference_read_operations: null, served_description: false });
});
