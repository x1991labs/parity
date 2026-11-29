// The acceptance program, run from end to end WITHOUT PARITY and without any application.
//
//   node --test tests/acceptance/rig/
//
// The engine is replaced by a stand-in written for this test (stand-in-engine.mjs: it is not
// Parity) and the applications by small servers started here. What is under test is the rig:
// that the fault draws continue as the tests of the sequence say they must, that the rig's own
// failures are retried and recorded, that a lost application is replaced in a second pass
// which runs nothing twice and writes over nothing, and that what is saved can be scored again
// from the file. None of the figures means anything about any engine.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRATCH = mkdtempSync(path.join(tmpdir(), 'rig-end-to-end-'));
// The harness reads these when it is loaded, so they are set before it is imported.
process.env.PARITY_BIN = path.join(HERE, 'stand-in-engine.mjs');
process.env.PARITY_BENCH_DIR = path.join(SCRATCH, 'work');
process.argv.push('--repeats', '3', '--faults', '6', '--pause-ms', '0', '--seed', '7');
const { accept } = await import('../../../scripts/eval/acceptance.mjs');
const { insertAfter } = await import('../../../scripts/eval/harness.mjs');
const { rescore } = await import('../../../scripts/eval/rescore.mjs');
const { faultDraws, faultRequirement } = await import('../../../scripts/eval/scoring.mjs');

const servers = [];
after(() => {
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  rmSync(SCRATCH, { recursive: true, force: true });
});

/** One copy of a small application: a description, a list, items, a value of its own, a public route. */
function copy(token, own) {
  const things = [1, 2, 3, 4, 5].map((n) => ({ id: `0000000${n}-aaaa-4bbb-8ccc-00000000000${n}`, name: `thing ${n}`, owner_id: 7, created_at: `2026-0${n}-01T10:00:00Z` }));
  const server = http.createServer((req, res) => {
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const route = req.url.split('?')[0];
    if (route === '/openapi.json') return send(200, { openapi: '3.0.0', paths: { '/things': { get: {} }, '/things/{id}': { get: {} }, '/clock': { get: {} }, '/status': { get: {} } } });
    if (route === '/status') return send(200, { ok: true, version: '1.0' });
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: 'unauthorized' });
    if (route === '/things') return send(200, { items: things });
    if (route === '/clock') return send(200, { started: own, zone: 'UTC' });
    const thing = things.find((t) => route === `/things/${t.id}`);
    return thing ? send(200, thing) : send(404, { error: 'not found' });
  });
  servers.push(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}

/** A target as the acceptance program expects one. `failing` makes steps of the rig fail a number of times. */
function target(name, failing = {}) {
  const tokens = { baseline: `${name}-token-baseline-000`, candidate: `${name}-token-candidate-00` };
  const count = { start: 0, truth: 0 };
  return {
    name,
    what: `${name}: a server of the test`,
    count,
    async start() {
      count.start += 1;
      if (count.start <= (failing.start ?? 0)) throw new Error(`${name} did not come up (attempt ${count.start})`);
      return [await copy(tokens.baseline, 'installed in the morning'), await copy(tokens.candidate, 'installed in the evening')];
    },
    credentials: () => ({ [`${name.toUpperCase()}_BASELINE`]: tokens.baseline, [`${name.toUpperCase()}_CANDIDATE`]: tokens.candidate }),
    reference: async (base) => (await fetch(`${base}/openapi.json`)).text(),
    async onboard(dir, urls) {
      insertAfter(path.join(dir, 'parity.yaml'), `    url: ${urls.baseline}\n`, `    auth: { bearer: "\${${name.toUpperCase()}_BASELINE}" }\n`);
      insertAfter(path.join(dir, 'parity.yaml'), `    url: ${urls.candidate}\n`, `    auth: { bearer: "\${${name.toUpperCase()}_CANDIDATE}" }\n`);
      return { commands: ['parity init', 'parity compare'], lines: 2, notes: ['a token per installation'] };
    },
    async truth() {
      count.truth += 1;
      if (count.truth <= (failing.truth ?? 0)) throw new Error('GET /things answered 429: Too many requests, please try again later.');
      return [['a', 'b'], ['same', 'same']];
    },
    wrongCredentials: (which = 'both') => ({
      [`${name.toUpperCase()}_BASELINE`]: which === 'both' ? 'x'.repeat(tokens.baseline.length) : tokens.baseline,
      [`${name.toUpperCase()}_CANDIDATE`]: 'y'.repeat(tokens.candidate.length),
    }),
    publicRoutes: ['/status'],
    get secrets() { return Object.values(tokens); },
  };
}

/** Runs `accept` with its tables captured instead of printed. */
async function run(options) {
  const printed = [];
  const [log, error] = [console.log, console.error];
  console.log = (...parts) => printed.push(parts.join(' '));
  console.error = (...parts) => printed.push(parts.join(' '));
  try {
    return { out: await accept({ names: [], network: null, ...options }), printed: printed.join('\n') };
  } finally {
    console.log = log;
    console.error = error;
    // RIG_SHOW=1 prints what a run prints, to read it.
    if (process.env.RIG_SHOW) console.log(printed.join('\n'));
  }
}
const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const evidence = path.join(SCRATCH, 'evidence');

test('a round with one application lost, and the pass that replaces it', { timeout: 300_000 }, async () => {
  const alpha = target('alpha', { truth: 1 });
  const beta = target('beta', { start: 1 });
  const gamma = target('gamma', { start: 99 });
  const { out, printed } = await run({ round: 'selftest', targets: [alpha, beta, gamma], evidence });

  // ── The record of the engine: here, of the stand-in ──
  assert.match(out.engine.version, /^parity-stand-in 0\.0\.0/);
  assert.equal(out.engine.binary_sha256, sha(process.env.PARITY_BIN));
  assert.equal(out.engine.binary_checked_by, 'date');
  assert.match(out.engine.last_engine_commit, /^[0-9a-f]{40}$/);
  assert.deepEqual(out.fault_requirement, faultRequirement(6));
  assert.deepEqual([out.repeats, out.fault_draws, out.seed, out.pause_ms], [3, 6, 7, 0]);
  assert.deepEqual([out.substitutions, out.protocol_deviations, out.lost_applications, out.continues], [[], [], [], null]);

  // ── What became of the three ──
  assert.deepEqual(out.applications.map((a) => [a.name, Boolean(a.error)]), [['alpha', false], ['beta', false], ['gamma', true]]);
  const [a, b, g] = out.applications;
  for (const row of out.applications) assert.ok(row.started_at <= row.finished_at);
  // The rig's own failures were retried and are on the record; the lost application says why.
  assert.deepEqual(a.rig_retries.map((r) => [r.step, r.attempt]), [['truth()', 1]]);
  assert.match(a.rig_retries[0].error, /answered 429/);
  assert.equal(alpha.count.truth, 2);
  assert.deepEqual(b.rig_retries.map((r) => [r.step, r.attempt]), [['start()', 1]]);
  assert.equal(beta.count.start, 2);
  assert.equal(gamma.count.start, 2, 'a start is tried twice, then the application is given up');
  assert.match(g.error, /gamma did not come up \(attempt 2\)/);

  // ── The blocks ──
  for (const row of [a, b]) {
    assert.equal(row.default.runs, 3);
    assert.equal(row.with_rules.runs, 3);
    assert.equal(row.default.scenarios, 4);
    // `/clock` differs between the copies until the rule proposed for it is accepted.
    assert.equal(row.default.scenarios_changed_in_any_run, 1);
    assert.equal(row.rules.accepted, 1);
    assert.equal(row.with_rules.scenarios_changed_in_any_run, 0);
    assert.equal(row.default.read_operations_reached_on_success, 3);
    assert.equal(row.with_rules.read_operations_reached_on_success, 4);
    assert.deepEqual(row.default.detail.read_operations_by_fate, { 'answered successfully': 3, 'reported as changed': 1 });
    assert.deepEqual(row.credentials.wrong.map((w) => [w.which, w.stopped]), [['both', true], ['candidate', true]]);
    assert.deepEqual(row.identity_truth, { known_pairs: 1 });
    assert.equal(row.secrets.leaks.length, 0);
    assert.equal(row.routes_answering_json, row.routes_drawn_from.length);

    // ── The draws: round 1's sequence, from its first draw, continued and never re-rolled ──
    const faults = row.default.faults;
    const next = faultDraws(7, row.name, row.routes_drawn_from);
    assert.deepEqual(faults.trials.map(({ route, kind, leaf }) => ({ route, kind, leaf })), faults.trials.map(() => next()));
    assert.equal(faults.drawn, faults.trials.length);
    assert.equal(faults.injected + faults.not_applicable, faults.drawn, 'a draw that had nothing to act on is reported as one');
    assert.equal(faults.draws.first_pass.drawn, 6);
    assert.equal(faults.draws.first_pass.drawn + faults.draws.continued.drawn, faults.drawn);
    assert.deepEqual(faults.draws.required, { applied: 6, aimed: 2 });
    assert.equal(faults.draws.cap, 24);
    assert.ok(faults.drawn >= 6 && faults.drawn <= 24);
    if (faults.draws.requirement_met) {
      assert.ok(faults.injected >= 6 && faults.aimed_at_identifiers_and_times.injected >= 2);
      // It stopped at the draw that met the requirement: without the last one it is not met.
      const before = faults.trials.slice(0, -1).filter((t) => t.applied > 0);
      assert.ok(before.length < 6 || before.filter((t) => ['swap_reference', 'fresh_identifier', 'shift_time'].includes(t.kind)).length < 2);
    } else {
      assert.equal(faults.drawn, 24);
    }
    // After the rules: the same faults again, and no others.
    assert.deepEqual(row.with_rules.faults.trials.map(({ route, kind, leaf }) => ({ route, kind, leaf })), faults.trials.map(({ route, kind, leaf }) => ({ route, kind, leaf })));
    assert.equal(row.with_rules.faults.draws, undefined);
    // Planted at and beside the one rule, on the one route it covers.
    assert.equal(row.with_rules.planted.drawn, 4);
    assert.ok(row.with_rules.planted.trials.every((t) => t.planted && t.route === 'GET /clock'));
  }
  // Both applications had the same routes and different names: different draws.
  assert.notDeepEqual(a.default.faults.trials.map((t) => [t.route, t.kind, t.leaf]), b.default.faults.trials.map((t) => [t.route, t.kind, t.leaf]));

  // ── The criteria are the scoring of the rows, and the file can be scored again ──
  assert.equal(out.criteria.length, 12);
  const kept = path.join(evidence, readdirSync(evidence).find((name) => /^results-[0-9a-f]{7}\.json$/.test(name)));
  const saved = JSON.parse(readFileSync(kept, 'utf8'));
  assert.deepEqual(saved, JSON.parse(JSON.stringify(out)));
  const again = rescore(saved);
  assert.deepEqual(again.disagreements, []);
  assert.equal(again.blocks_tallied_again, 6);
  assert.equal(again.draw_sequences_checked, 2);
  assert.deepEqual(readdirSync(path.join(evidence, 'reports')).sort(), ['alpha-default-1.json.gz', 'alpha-with-rules-1.json.gz', 'beta-default-1.json.gz', 'beta-with-rules-1.json.gz']);

  // ── What is printed ──
  assert.match(printed, /Acceptance round selftest/);
  assert.match(printed, /faults drawn until 6 applied and 2 aimed, at most 24 draws per application/);
  assert.match(printed, /- fault draws: \d+ drawn, \d+ of them with nothing to act on\. First 6 \(round 1's draws\)/);
  assert.match(printed, /### gamma\n.*\nFAILED: Error: gamma did not come up/);
  assert.match(printed, /## Beside the criteria/);
  assert.match(printed, /the rig ran a step again: alpha, truth\(\), attempt 1/);
  assert.match(printed, /Rules proposed: 2 in the first default runs/);
  assert.ok(saved.beside_the_criteria.failures_by_capability.length > 0);

  // ── The second pass: gamma is replaced by delta, and only delta runs ──
  const delta = target('delta');
  const substitutions = [{ lost: 'gamma', replaced_by: 'delta', reserve_number: 1, passed_over: [], rules_broken_after: ['at least one compared with writes'], rules_no_reserve_could_keep: ['at least one compared with writes'] }];
  const deviations = [{ rule: 'at least one compared with writes', because: 'gamma was replaced by delta' }];
  const before = sha(kept);
  const second = await run({ round: 'selftest', targets: [delta], evidence, substitutions, deviations, earlier: { file: kept, results: saved } });
  assert.deepEqual(second.out.applications.map((row) => row.name), ['alpha', 'beta', 'delta']);
  assert.deepEqual(JSON.parse(JSON.stringify(second.out.applications.slice(0, 2))), saved.applications.slice(0, 2), 'the rows that already ran are carried as they were written');
  assert.equal(alpha.count.start, 1, 'alpha was not started again');
  assert.equal(beta.count.start, 2, 'nor beta');
  assert.equal(delta.count.start, 1);
  assert.deepEqual(second.out.lost_applications.map((row) => [row.name, row.replaced_by]), [['gamma', 'delta']]);
  assert.match(second.out.lost_applications[0].error, /gamma did not come up/);
  assert.deepEqual(second.out.substitutions, substitutions);
  assert.deepEqual(second.out.protocol_deviations, deviations);
  assert.deepEqual(second.out.continues, { file: path.relative(path.resolve(HERE, '../../..'), kept), sha256: before });
  // Nothing was written over: the first file is as it was and the second has a name of its own.
  assert.equal(sha(kept), before);
  const files = readdirSync(evidence).filter((name) => name.startsWith('results-'));
  assert.equal(files.length, 2);
  const secondFile = files.find((name) => /^results-[0-9a-f]{7}-2\.json$/.test(name));
  assert.ok(secondFile, files.join(', '));
  const merged = JSON.parse(readFileSync(path.join(evidence, secondFile), 'utf8'));
  assert.deepEqual(rescore(merged).disagreements, []);
  assert.match(merged.criteria.find((c) => c.id === 'S6').detail, /^met on 3 of 3 applications\./);
  assert.match(second.printed, /REPLACED: gamma by delta \(reserve 1\)/);
  assert.match(second.printed, /PROTOCOL DEVIATION: selection rule not kept: at least one compared with writes \(gamma was replaced by delta\)/);
  assert.match(second.printed, /LOST: gamma, replaced by delta/);

  // ── What a continuation refuses ──
  await assert.rejects(run({ round: 'selftest', targets: [alpha], evidence, earlier: { file: kept, results: saved } }), /alpha already ran in the earlier pass/);
  await assert.rejects(run({ round: 'selftest', targets: [target('epsilon')], evidence, earlier: { file: kept, results: { ...saved, seed: 8 } } }), /was made with another seed/);
  await assert.rejects(run({ round: 'selftest', targets: [target('epsilon')], evidence, earlier: { file: kept, results: { ...saved, engine: { ...saved.engine, binary_sha256: 'another' } } } }), /was made with another binary_sha256/);
  assert.equal(readdirSync(evidence).filter((name) => name.startsWith('results-')).length, 2, 'a refused pass writes nothing');
  assert.ok(existsSync(kept));
});
