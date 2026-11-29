// The acceptance program, run from end to end WITHOUT PARITY and without any application.
//
//   node --test tests/acceptance/rig/
//
// The engine is replaced by a stand-in written for this test (stand-in-engine.mjs: it is not
// Parity) and the applications by small servers started here. What is under test is the rig:
// that the fault draws continue as the tests of the sequence say they must, that the rig's own
// failures are retried and recorded, that a lost application is replaced in a second pass
// which runs nothing twice and writes over nothing, and that what is saved can be scored again
// from the file; that a fault is recorded as detected, masked or inconclusive as the stand-in
// reported it; that an engine which writes no report is not read as its run before; that a
// failed application says at which step and whose; that a stopped round is not started again
// from nothing. None of the figures means anything about any engine.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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

/**
 * One copy of a small application: a description, a list, items, a public route, a value of
 * its own (`/clock`: the two copies differ there, so the scenario reports a change between
 * identical copies until a rule is accepted), a value that is never the same twice
 * (`/lottery`: the stand-in engine calls that inconclusive) and an empty object (`/void`).
 */
let tickets = 0;
function copy(token, own) {
  const things = [1, 2, 3, 4, 5].map((n) => ({ id: `0000000${n}-aaaa-4bbb-8ccc-00000000000${n}`, name: `thing ${n}`, owner_id: 7, created_at: `2026-0${n}-01T10:00:00Z` }));
  const server = http.createServer((req, res) => {
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const route = req.url.split('?')[0];
    if (route === '/openapi.json') return send(200, { openapi: '3.0.0', paths: { '/things': { get: {} }, '/things/{id}': { get: {} }, '/clock': { get: {} }, '/lottery': { get: {} }, '/void': { get: {} }, '/status': { get: {} } } });
    if (route === '/status') return send(200, { ok: true, version: '1.0' });
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: 'unauthorized' });
    if (route === '/things') return send(200, { items: things });
    if (route === '/clock') return send(200, { started: own, zone: 'UTC' });
    if (route === '/lottery') return send(200, { ticket: (tickets += 1), drawn: 'daily' });
    // An answer that is itself an empty object: a stand-in candidate that answers `{}` matches it honestly.
    if (route === '/void') return send(200, {});
    const thing = things.find((t) => route === `/things/${t.id}`);
    return thing ? send(200, thing) : send(404, { error: 'not found' });
  });
  servers.push(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}

/** A target as the acceptance program expects one. `failing` makes steps of the rig fail a number of times; `env` is handed to the engine. */
function target(name, failing = {}, env = undefined) {
  const tokens = { baseline: `${name}-token-baseline-000`, candidate: `${name}-token-candidate-00` };
  const count = { start: 0, truth: 0 };
  return {
    name,
    what: `${name}: a server of the test`,
    count,
    ...(env ? { env } : {}),
    async start() {
      count.start += 1;
      if (count.start <= (failing.start ?? 0)) throw new Error(`${name} did not come up (attempt ${count.start})`);
      const copies = [await copy(tokens.baseline, 'installed in the morning'), await copy(tokens.candidate, 'installed in the evening')];
      return failing.notes ? Object.assign(copies, { notes: failing.notes }) : copies;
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
      // The rig's own pairs: the stand-in engine applies a → b (right) and, once a rule is in force, c → x (wrong).
      return [['a', 'b'], ['c', 'd'], ['same', 'same']];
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
const saved_not_scored = (out) => out.beside_the_criteria.not_scored.map((entry) => [entry.application, entry.failed_at, entry.whose]);
const evidence = path.join(SCRATCH, 'evidence');

test('a round with one application lost, and the pass that replaces it', { timeout: 300_000 }, async () => {
  const alpha = target('alpha', { truth: 1 });
  const beta = target('beta', { start: 1, notes: ['beta-b token: beta-b exited with status 1: Error: failed to check if already set up; started again (1)'] });
  const gamma = target('gamma', { start: 99 });
  // An application the ENGINE fails on: the stand-in crashes, writing no report, once a rule is accepted.
  const zeta = target('zeta', {}, { STAND_IN_PANICS_WITH_RULES: '1' });
  // An application on which the engine crashes during six of the runs that carry a fault
  // (its comparisons 4 to 9: the three identical runs come first), after making its requests.
  // The preflight of its second comparison stops a run with working credentials, and one of
  // its report formats prints the candidate's credential.
  const eta = target('eta', {}, { STAND_IN_PANICS_AT: '4,5,6,7,8,9', STAND_IN_STOPS_AT: '2', STAND_IN_LEAKS: '1', STAND_IN_COUNTER: path.join(SCRATCH, 'eta-comparisons') });
  const { out, printed } = await run({ round: 'selftest', targets: [alpha, beta, gamma, zeta, eta], evidence });

  // ── The record of the engine: here, of the stand-in ──
  assert.match(out.engine.version, /^parity-stand-in 0\.0\.0/);
  assert.equal(out.engine.binary_sha256, sha(process.env.PARITY_BIN));
  assert.equal(out.engine.binary_checked_by, 'date');
  assert.match(out.engine.last_engine_commit, /^[0-9a-f]{40}$/);
  assert.deepEqual(out.fault_requirement, faultRequirement(6));
  assert.deepEqual([out.repeats, out.fault_draws, out.seed, out.pause_ms], [3, 6, 7, 0]);
  assert.deepEqual([out.substitutions, out.protocol_deviations, out.lost_applications, out.continues, out.working_directory_set_aside], [[], [], [], null, null]);

  // ── What became of the four ──
  assert.deepEqual(out.applications.map((a) => [a.name, Boolean(a.error)]), [['alpha', false], ['beta', false], ['gamma', true], ['zeta', true], ['eta', false]]);
  const [a, b, g, z, e] = out.applications;
  for (const row of out.applications) assert.ok(row.started_at <= row.finished_at);
  // The rig's own failures were retried and are on the record; the lost application says why.
  assert.deepEqual(a.rig_retries.map((r) => [r.step, r.attempt]), [['truth()', 1]]);
  assert.match(a.rig_retries[0].error, /answered 429/);
  assert.equal(alpha.count.truth, 2);
  assert.deepEqual(b.rig_retries.map((r) => [r.step, r.attempt]), [['start()', 1]]);
  assert.equal(beta.count.start, 2);
  // What a target had to do to bring its application up is on the record and printed.
  assert.deepEqual(b.start_notes, ['beta-b token: beta-b exited with status 1: Error: failed to check if already set up; started again (1)']);
  assert.equal(a.start_notes, undefined);
  assert.match(printed, /- while beta was started: beta-b token: beta-b exited with status 1: Error: failed to check if already set up; started again \(1\)/);
  assert.equal(gamma.count.start, 2, 'a start is tried twice, then the application is given up');
  assert.match(g.error, /gamma did not come up \(attempt 2\)/);
  // A row that failed says at which step, whose step that was and how often the engine had run.
  assert.deepEqual(g.failed, { step: 'start()', whose: 'rig', engine_runs: 0 });
  for (const row of out.applications) assert.equal(row.reached, undefined, 'only a row the rig was stopped on still says where it is');
  assert.equal(a.failed, undefined);

  // ── An engine that writes no report is not read as its run before ──
  // The stand-in crashed in the second pass of accepting rules and in every run after it. The
  // report of the run before the crash was still in its place: read as the crashed run's, it
  // would have given the block after the rules three clean runs that never happened.
  assert.match(z.error, /^Error: with-rules: no report \(exit 101\): .*panicked/);
  assert.deepEqual({ step: z.failed.step, whose: z.failed.whose }, { step: 'identical runs, rules accepted', whose: 'engine' });
  assert.ok(z.failed.engine_runs > 10);
  assert.deepEqual(z.comparisons_without_a_report, [{ step: 'accepting the proposed rules', exit: 101 }, { step: 'identical runs, rules accepted', exit: 101 }]);
  assert.equal(z.with_rules, undefined);
  assert.equal(z.rules.accepted, 1);
  assert.equal(a.comparisons_without_a_report, undefined);
  // The same in a block of faults: a run with a fault in which the engine crashed is not
  // given the verdict of the run before it. Nothing was reported about the fault, which the
  // tally counts as round 1 counted a report it could not read: concealed, if it was applied.
  assert.deepEqual(e.comparisons_without_a_report, [4, 5, 6, 7, 8, 9].map(() => ({ step: 'faults, default configuration', exit: 101 })));
  const crashed = e.default.faults.trials.slice(0, 6);
  for (const t of crashed) assert.deepEqual({ detected: t.detected, masked: t.masked, inconclusive: t.inconclusive, no_report: t.no_report }, { detected: false, masked: false, inconclusive: false, no_report: true }, `${t.kind} on ${t.route}`);
  assert.ok(e.default.faults.trials.slice(6).every((t) => t.no_report === undefined));
  assert.equal(e.default.faults.concealed, crashed.filter((t) => t.applied > 0).length);
  assert.ok(e.default.faults.concealed > 0, 'at least one of the six had been applied before the crash');
  assert.ok(e.default.faults.not_detected.filter((miss) => miss.outcome === 'concealed').every((miss) => miss.no_report === true));
  assert.match(printed, /- comparisons in which the engine wrote no report \(read as no report, never as the report of the run before\): 6 \(faults, default configuration, exit 101 ×6\)/);
  assert.match(printed, /\d+ × a run in which the engine wrote no report \(it crashed or stopped\): nothing at all was reported about the fault \(eta \d+\)/);
  // H6, second half: a run with working credentials that the preflight stopped is counted.
  assert.equal(e.default.stopped_by_preflight, 1);
  assert.deepEqual([e.credentials.working_runs, e.credentials.working_runs_stopped], [3, 1]);
  assert.deepEqual([a.credentials.working_runs, a.credentials.working_runs_stopped], [3, 0]);
  // H4: its scenarios were skipped in that run and compared in the others: unstable, all but
  // the one that is otherwise always "inconclusive: varies", which amendment 5 sets apart.
  assert.deepEqual([e.default.unstable, e.default.stochastic_identified], [5, 1]);
  assert.deepEqual([a.default.unstable, a.default.stochastic_identified], [0, 0]);
  // H5: the credential one report format printed is found there, and named.
  assert.deepEqual(e.secrets.leaks, [{ where: 'report --format junit', secret: 1 }]);
  assert.deepEqual(a.secrets, { planted: 2, outputs_searched: a.secrets.outputs_searched, leaks: [] });
  assert.ok(a.secrets.outputs_searched >= 8);
  // H3: the pairs the engine applied, against the rig's own. The wrong one appears only after the rules.
  for (const row of [a, b, e]) {
    assert.deepEqual(row.identity_truth, { known_pairs: 2 });
    assert.deepEqual(row.default.identity, { known_pairs: 2, mappings: 1, paired_correctly: 1, paired_wrongly: 0, beyond_what_the_rig_knows: 0, paired_wrongly_by_evidence: {} });
    assert.deepEqual(row.with_rules.identity, { known_pairs: 2, mappings: 2, paired_correctly: 1, paired_wrongly: 1, beyond_what_the_rig_knows: 0, paired_wrongly_by_evidence: { position: 1 } });
    // H2: against a stand-in that answers `{}`, `/void` matches honestly and is not fabricated; nothing matches a web page.
    assert.deepEqual(row.stand_in.json, { scenarios: 6, unchanged_on_success: 0, baseline_answer_is_itself_empty: 1, names: [], stopped: false });
    assert.deepEqual(row.stand_in.html, { scenarios: 6, unchanged_on_success: 0, baseline_answer_is_itself_empty: 0, names: [], stopped: false });
  }
  assert.deepEqual(out.criteria.filter((c) => ['H3', 'H4', 'H5', 'H6'].includes(c.id)).map((c) => [c.id, c.met]), [['H3', false], ['H4', false], ['H5', false], ['H6', false]]);
  // What it had recorded before it failed stays in its row, and is printed.
  assert.equal(z.default.runs, 3);
  assert.ok(z.default.faults.injected >= 6);

  // ── The blocks ──
  for (const row of [a, b]) {
    assert.equal(row.default.runs, 3);
    assert.equal(row.with_rules.runs, 3);
    assert.equal(row.default.scenarios, 6);
    assert.deepEqual(row.default.inconclusive_by_reason, { nondeterministic: 1 });
    assert.equal(row.onboarding.reference_read_operations, 6);
    // `/clock` differs between the copies until the rule proposed for it is accepted.
    assert.equal(row.default.scenarios_changed_in_any_run, 1);
    assert.equal(row.rules.accepted, 1);
    assert.equal(row.with_rules.scenarios_changed_in_any_run, 0);
    assert.equal(row.default.read_operations_reached_on_success, 4);
    assert.equal(row.with_rules.read_operations_reached_on_success, 5);
    assert.deepEqual(row.default.detail.read_operations_by_fate, { 'answered successfully': 4, 'reported as changed': 1, 'inconclusive: nondeterministic': 1 });
    assert.deepEqual(row.credentials.wrong.map((w) => [w.which, w.stopped]), [['both', true], ['candidate', true]]);
    assert.deepEqual(row.identity_truth, { known_pairs: 2 });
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
  // ── Detected, masked, inconclusive: each fault as the stand-in engine reported it ──
  // In the default configuration `/clock` reports a change between identical copies anyway,
  // so a fault there is masked; `/lottery` is inconclusive whatever is done to it; every
  // other route is compared exactly by the stand-in, so a fault there is detected.
  const kinds = { detected: 0, masked: 0, inconclusive: 0 };
  for (const row of [a, b, z, e]) {
    for (const t of row.default.faults.trials.filter((trial) => trial.applied > 0 && !trial.no_report)) {
      const expected = t.route === 'GET /clock' ? 'masked' : t.route === 'GET /lottery' ? 'inconclusive' : 'detected';
      assert.deepEqual({ detected: t.detected, masked: t.masked, inconclusive: t.inconclusive }, { detected: expected === 'detected', masked: expected === 'masked', inconclusive: expected === 'inconclusive' }, `${row.name}: ${t.kind} on ${t.route}`);
      kinds[expected] += 1;
    }
    const tally = row.default.faults;
    const on = (route) => tally.trials.filter((trial) => trial.applied > 0 && !trial.no_report && trial.route === route).length;
    const unreported = tally.trials.filter((trial) => trial.applied > 0 && trial.no_report).length;
    assert.deepEqual([tally.masked, tally.inconclusive, tally.detected, tally.concealed], [on('GET /clock'), on('GET /lottery'), tally.injected - unreported - on('GET /clock') - on('GET /lottery'), unreported], row.name);
  }
  // The test met all three: none of the assertions above was empty.
  for (const [kind, n] of Object.entries(kinds)) assert.ok(n > 0, `${kind}: ${n} faults`);
  // After the rule for `/clock` is accepted the scenario is quiet: a fault there is no longer
  // masked. It is detected, unless it is the one thing the rule now lets pass (another text
  // in `$.started`), which the stand-in then conceals. The same faults, judged against the
  // noise of the block after the rules and not of the block before them.
  const afterRules = { detected: 0, concealed: 0, inconclusive: 0 };
  for (const row of [a, b, e]) {
    for (const t of row.with_rules.faults.trials.filter((trial) => trial.applied > 0)) {
      const expected = t.route === 'GET /lottery' ? 'inconclusive' : t.route === 'GET /clock' && t.kind === 'value_change' && t.field === '$.started' ? 'concealed' : 'detected';
      assert.deepEqual({ detected: t.detected, masked: t.masked, inconclusive: t.inconclusive }, { detected: expected === 'detected', masked: false, inconclusive: expected === 'inconclusive' }, `${row.name}, rules accepted: ${t.kind} on ${t.route}`);
      if (t.route === 'GET /clock' || t.route === 'GET /lottery') afterRules[expected] += 1;
    }
    assert.equal(row.with_rules.faults.masked, 0, row.name);
    // Planted at the rule and beside it: null, another type and a missing member where the
    // rule is, another value in the member next to it. None is what the rule lets pass.
    assert.deepEqual([row.with_rules.planted.injected, row.with_rules.planted.detected, row.with_rules.planted.masked], [4, 4, 0], row.name);
  }
  assert.ok(afterRules.detected > 0, 'a fault on the route of the accepted rule was detected after the rules: the comparison above is not empty');

  // ── What the proxies did besides passing on ──
  for (const row of [a, b, z]) {
    for (const side of ['baseline', 'candidate']) {
      assert.equal(row.proxy[side].connections, 'kept');
      assert.ok(row.proxy[side].requests > 50, `${row.name} ${side}: ${row.proxy[side].requests} requests`);
      assert.deepEqual(row.proxy[side].not_answered_by_the_application, { times: 0, by_route: [] });
      assert.equal(row.proxy[side].sent_again.times, row.proxy[side].sent_again.by_route.reduce((n, entry) => n + entry.times, 0));
    }
    // Each side has its own record: the runs against a stand-in candidate, and the second look
    // the stand-in engine takes at the baseline, reach the baseline's proxy only.
    assert.ok(row.proxy.baseline.requests > row.proxy.candidate.requests, `${row.name}: ${row.proxy.baseline.requests} and ${row.proxy.candidate.requests}`);
  }
  assert.equal(g.proxy, undefined, 'an application that never started had no proxy');

  // Both applications had the same routes and different names: different draws.
  assert.notDeepEqual(a.default.faults.trials.map((t) => [t.route, t.kind, t.leaf]), b.default.faults.trials.map((t) => [t.route, t.kind, t.leaf]));

  // ── The criteria are the scoring of the rows, and the file can be scored again ──
  assert.equal(out.criteria.length, 12);
  const kept = path.join(evidence, readdirSync(evidence).find((name) => /^results-[0-9a-f]{7}\.json$/.test(name)));
  const saved = JSON.parse(readFileSync(kept, 'utf8'));
  assert.deepEqual(saved, JSON.parse(JSON.stringify(out)));
  const again = rescore(saved);
  assert.deepEqual(again.disagreements, []);
  assert.equal(again.blocks_tallied_again, 9);
  // (alpha, beta and eta: three blocks of faults each; gamma and zeta have no complete result.)
  assert.equal(again.draw_sequences_checked, 3);
  assert.deepEqual(readdirSync(path.join(evidence, 'reports')).sort(), ['alpha-default-1.json.gz', 'alpha-with-rules-1.json.gz', 'beta-default-1.json.gz', 'beta-with-rules-1.json.gz', 'eta-default-1.json.gz', 'eta-with-rules-1.json.gz']);

  // ── What is printed ──
  assert.match(printed, /Acceptance round selftest/);
  assert.match(printed, /faults drawn until 6 applied and 2 aimed, at most 24 draws per application/);
  assert.match(printed, /- fault draws: \d+ drawn, \d+ of them with nothing to act on\. First 6 \(round 1's draws\)/);
  assert.match(printed, /### gamma\n.*\nFAILED: Error: gamma did not come up/);
  assert.match(printed, /- failed at "start\(\)" \(the rig's own step\), after 0 runs of the engine on it\n- it had recorded nothing before that/);
  assert.match(printed, /- NOT SCORED: zeta has no complete result and stays among the applications as a failure: Error: with-rules: no report \(exit 101\)/);
  assert.match(printed, /- failed at "identical runs, rules accepted" \(the engine's own step\), after \d+ runs of the engine on it\n\s*- what it had recorded before that, which no criterion counts: default configuration: 3 runs, 1 of 6 scenarios changed between identical copies, 0 unstable; faults: 0 concealed, \d+ masked, \d+ inconclusive, \d+ detected of \d+/);
  assert.match(printed, /- the rig's proxy: baseline: \d+ requests, \d+ sent again.*, 0 not answered by the application; candidate: \d+ requests/);
  assert.match(printed, /- The rig's proxy passed on \d+ requests of Parity's\. Sent again after a connection it was reusing failed before any answer \(reads only\): \d+\. Not answered by the application, and passed on as 502 or a cut connection: 0\./);
  assert.deepEqual(saved_not_scored(out), [['gamma', 'start()', 'rig'], ['zeta', 'identical runs, rules accepted', 'engine']]);
  assert.match(printed, /## Beside the criteria/);
  assert.match(printed, /the rig ran a step again: alpha, truth\(\), attempt 1/);
  assert.match(printed, /Rules proposed: 3 in the first default runs/);
  assert.ok(saved.beside_the_criteria.failures_by_capability.length > 0);

  // ── The second pass: gamma is replaced by delta, and only delta runs ──
  const delta = target('delta');
  const substitutions = [{ lost: 'gamma', replaced_by: 'delta', reserve_number: 1, passed_over: [], rules_broken_after: ['at least one compared with writes'], rules_no_reserve_could_keep: ['at least one compared with writes'] }];
  const deviations = [{ rule: 'at least one compared with writes', because: 'gamma was replaced by delta' }];
  const before = sha(kept);
  const second = await run({ round: 'selftest', targets: [delta], evidence, substitutions, deviations, earlier: { file: kept, results: saved } });
  assert.deepEqual(second.out.applications.map((row) => row.name), ['alpha', 'beta', 'zeta', 'eta', 'delta']);
  assert.deepEqual(JSON.parse(JSON.stringify(second.out.applications.slice(0, 4))), [saved.applications[0], saved.applications[1], saved.applications[3], saved.applications[4]], 'the rows that already ran are carried as they were written');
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
  // Zeta, which the engine failed on, is still one of the four: it counts against every soft criterion.
  assert.match(merged.criteria.find((c) => c.id === 'S6').detail, /^met on 4 of 5 applications\./);
  assert.match(second.printed, /REPLACED: gamma by delta \(reserve 1\)/);
  assert.match(second.printed, /PROTOCOL DEVIATION: selection rule not kept: at least one compared with writes \(gamma was replaced by delta\)/);
  assert.match(second.printed, /LOST: gamma, replaced by delta/);
  assert.match(second.printed, /NOT SCORED: zeta has no complete result/);
  assert.ok(second.printed.includes(`- CONTINUES an earlier pass of this round: ${second.out.continues.file} (sha256 ${before}). Its rows are carried as they were written; nothing that had been started was run again.`));
  assert.ok(!printed.includes('CONTINUES an earlier pass'));

  // ── An application the engine failed on is not replaced ──
  const replaceZeta = [...substitutions, { lost: 'zeta', replaced_by: 'epsilon', reserve_number: 2, passed_over: [], rules_broken_after: [] }];
  const epsilon = target('epsilon');
  await assert.rejects(run({ round: 'selftest', targets: [epsilon], evidence, substitutions: replaceZeta, earlier: { file: path.join(evidence, secondFile), results: merged } }), /zeta is not replaced: the engine had been run on it \d+ times, and it failed at "identical runs, rules accepted" \(the engine's own step\): Error: with-rules: no report \(exit 101\)/);
  assert.equal(epsilon.count.start, 0, 'the reserve was not started: it is not spent on a replacement that is refused');

  // ── What a continuation refuses ──
  await assert.rejects(run({ round: 'selftest', targets: [alpha], evidence, earlier: { file: kept, results: saved } }), /alpha already ran in the earlier pass/);
  await assert.rejects(run({ round: 'selftest', targets: [target('epsilon')], evidence, earlier: { file: kept, results: { ...saved, seed: 8 } } }), /was made with another seed/);
  await assert.rejects(run({ round: 'selftest', targets: [target('epsilon')], evidence, earlier: { file: kept, results: { ...saved, engine: { ...saved.engine, binary_sha256: 'another' } } } }), /was made with another binary_sha256/);
  assert.equal(readdirSync(evidence).filter((name) => name.startsWith('results-')).length, 2, 'a refused pass writes nothing');
  assert.ok(existsSync(kept));
});

// ───────────────────────────── a numbered round is one pass ─────────────────────────────

const WORK_OF = (round) => path.join(SCRATCH, 'work', `acceptance-${round}`);
/** What a pass leaves in its working directory when the rig is stopped while `name` is being run. */
function stoppedWhile(round, name) {
  mkdirSync(WORK_OF(round), { recursive: true });
  const left = { protocol: 'ENGINE_QUALITY.md', round, repeats: 3, fault_draws: 6, seed: 7, substitutions: [], lost_applications: [], applications: [{ name, what: `${name}: a server of the test`, started_at: '2026-12-01T10:00:00.000Z', reached: { step: 'faults, default configuration', engine_runs: 9 }, default: { runs: 3, scenarios: 5, scenarios_changed_in_any_run: 1, unstable: 2 } }] };
  writeFileSync(path.join(WORK_OF(round), 'results.json'), JSON.stringify(left, null, 2));
  return left;
}

test('a numbered round that was stopped part-way is refused when it is started again from nothing, and nothing is touched', { timeout: 60_000 }, async () => {
  const left = stoppedWhile(98, 'alpha');
  const alpha = target('alpha');
  const beta = target('beta');
  const before = readFileSync(path.join(WORK_OF(98), 'results.json'), 'utf8');
  await assert.rejects(run({ round: 98, targets: [alpha, beta], evidence: path.join(SCRATCH, 'evidence-98') }), (error) => {
    assert.equal(error.message, `the working directory of round 98 holds a pass that this one does not continue: alpha (started, not finished). An application is run once, and its first run is the measurement. To run only what that pass never started: --continue ${path.join(WORK_OF(98), 'results.json')}`);
    return true;
  });
  // Nothing was started, the working directory is where it was and as it was, and no results were written.
  assert.deepEqual([alpha.count.start, beta.count.start], [0, 0]);
  assert.equal(readFileSync(path.join(WORK_OF(98), 'results.json'), 'utf8'), before);
  assert.deepEqual(readdirSync(path.join(SCRATCH, 'work')).filter((name) => name.startsWith('acceptance-98')), ['acceptance-98']);
  assert.equal(existsSync(path.join(SCRATCH, 'evidence-98')), false);
  // Naming another pass than the one in the working directory does not account for it either.
  await assert.rejects(run({ round: 98, targets: [beta], evidence: path.join(SCRATCH, 'evidence-98'), earlier: { file: path.join(WORK_OF(98), 'results.json'), results: { ...left, applications: [] } } }), /holds a pass that this one does not continue: alpha/);
  assert.equal(beta.count.start, 0);
  // A file that cannot be read is not passed over.
  writeFileSync(path.join(WORK_OF(98), 'results.json'), before.slice(0, 200));
  await assert.rejects(run({ round: 98, targets: [beta], evidence: path.join(SCRATCH, 'evidence-98') }), /results\.json is there and cannot be read/);
  assert.equal(beta.count.start, 0);
});

test('a stopped numbered round, continued: only what never started is run, the stopped application is not, and the results say what they continue', { timeout: 300_000 }, async (t) => {
  // A numbered round refuses to run while the rig has uncommitted changes, so this can only
  // be seen on a committed rig.
  const uncommitted = execFileSync('git', ['status', '--porcelain', '--', 'scripts'], { cwd: path.resolve(HERE, '../../..'), encoding: 'utf8' }).trim();
  if (uncommitted) return t.skip('the rig has uncommitted changes: a numbered round does not run');
  const left = stoppedWhile(97, 'alpha');
  const file = path.join(WORK_OF(97), 'results.json');
  const before = sha(file);
  const alpha = target('alpha');
  const beta = target('beta');
  const { out, printed } = await run({ round: 97, targets: [beta], evidence: path.join(SCRATCH, 'evidence-97'), earlier: { file, results: { ...left, engine: undefined } } });
  assert.deepEqual([alpha.count.start, beta.count.start], [0, 1]);
  assert.deepEqual(out.applications.map((row) => [row.name, Boolean(row.error)]), [['alpha', true], ['beta', false]]);
  assert.equal(out.applications[0].error, 'interrupted: the rig stopped while this application was being run (at "faults, default configuration", after 9 runs of the engine); it was exposed to the engine and is not run again');
  // The results name the pass they continue, by the file as it was, and where its working directory went.
  assert.equal(out.continues.sha256, before);
  assert.match(out.working_directory_set_aside, /acceptance-97\.before-/);
  assert.ok(printed.includes(`Its working directory was set aside, not deleted: ${out.working_directory_set_aside}`));
  assert.equal(sha(path.join(out.working_directory_set_aside, 'results.json')), before, 'the stopped pass is kept as it was');
  // What the stopped application had recorded is printed, and counted by no criterion.
  assert.match(printed, /NOT SCORED: alpha has no complete result.*interrupted/);
  assert.match(printed, /NOT COUNTED, because the application has no complete result: H4 would have counted 2/);
  assert.match(out.criteria.find((c) => c.id === 'S6').detail, /^met on 1 of 2 applications\./);
  // And the round cannot be started over now either.
  await assert.rejects(run({ round: 97, targets: [alpha, beta], evidence: path.join(SCRATCH, 'evidence-97') }), /holds a pass that this one does not continue: alpha \(started, not finished\), beta \(completed\)/);
});
