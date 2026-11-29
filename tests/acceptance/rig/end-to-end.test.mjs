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
// from nothing; that a criterion which had nothing to count is not printed as met; that the
// state.reset configuration of an application is written, counted and carried out, and that
// the state-drift experiment tells drift from instability (ENGINE_QUALITY.md §10). None of
// the figures means anything about any engine.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRATCH = mkdtempSync(path.join(tmpdir(), 'rig-end-to-end-'));
// The harness reads these when it is loaded, so they are set before it is imported. The
// "engine" is a copy of the stand-in, so that a test can take it away for a moment.
const ENGINE = path.join(SCRATCH, 'stand-in-engine.mjs');
copyFileSync(path.join(HERE, 'stand-in-engine.mjs'), ENGINE);
chmodSync(ENGINE, 0o755);
process.env.PARITY_BIN = ENGINE;
process.env.PARITY_BENCH_DIR = path.join(SCRATCH, 'work');
process.argv.push('--repeats', '3', '--faults', '6', '--pause-ms', '0', '--seed', '7');
const { accept } = await import('../../../scripts/eval/acceptance.mjs');
const { insertAfter } = await import('../../../scripts/eval/harness.mjs');
const { fetchRetry } = await import('../../../scripts/eval/rig.mjs');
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
/**
 * `stateful` adds what a comparison with writes needs: notes that can be listed, read and
 * created (every run of the stand-in engine creates one on each copy), and `POST /reset`,
 * which removes them all. `log` counts the resets and the notes created on this copy. A
 * stateful copy also remembers which of its things were ever read one by one, and its list of
 * things says so (`seen`): reading changes something there, once, and it stays until a reset.
 */
function copy(token, own, { stateful = false, log = null } = {}) {
  const things = [1, 2, 3, 4, 5].map((n) => ({ id: `0000000${n}-aaaa-4bbb-8ccc-00000000000${n}`, name: `thing ${n}`, owner_id: 7, created_at: `2026-0${n}-01T10:00:00Z` }));
  const notes = [];
  const seenThings = new Set();
  const server = http.createServer((req, res) => {
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const route = req.url.split('?')[0];
    // The first request that comes through the rig's proxy is the engine's first: what the
    // results on disk say of this application at that moment is kept (`log.read`).
    if (log?.read && log.at_first_engine_request === undefined && req.headers['accept-encoding'] === 'identity') log.at_first_engine_request = log.read();
    // What reaches this copy without passing the rig's proxy (which asks for an answer that is
    // not compressed) and asks for JSON with credentials: the rig's own reads of the state.
    if (log && req.method === 'GET' && req.headers['accept-encoding'] !== 'identity' && req.headers.accept === 'application/json' && req.headers.authorization) {
      log.read_by_the_rig = (log.read_by_the_rig ?? 0) + 1;
      // A test has this copy say "not now" to one of those reads: the `at`-th of `route`.
      const busy = log.busy_for_the_rig;
      if (busy && route === busy.route && (busy.seen = (busy.seen ?? 0) + 1) === busy.at) return send(503, { error: 'busy' });
    }
    if (route === '/openapi.json') return send(200, { openapi: '3.0.0', paths: { '/things': { get: {} }, '/things/{id}': { get: {} }, '/clock': { get: {} }, '/lottery': { get: {} }, '/void': { get: {} }, '/status': { get: {} }, ...(stateful ? { '/notes': { get: {}, post: {} }, '/notes/{id}': { get: {} } } : {}) } });
    if (route === '/status') return send(200, { ok: true, version: '1.0' });
    // Asked for by the rig alone, when a test wants a request of the rig's own refused once.
    if (route === '/limited') { if (log) log.limited = (log.limited ?? 0) + 1; return log?.limited === 1 ? send(429, { message: 'slow down' }) : send(200, { ok: true }); }
    // What an operator of the application has and Parity is not given: the notes can be removed without the token.
    if (stateful && req.method === 'POST' && route === '/reset' && req.headers['x-operator'] === 'of-the-test') { req.resume(); notes.length = 0; seenThings.clear(); if (log) log.resets += 1; return send(200, { reset: true }); }
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: 'unauthorized' });
    if (stateful) {
      req.resume();
      if (req.method === 'POST' && route === '/reset') { notes.length = 0; seenThings.clear(); if (log) log.resets += 1; return send(200, { reset: true }); }
      if (req.method === 'POST' && route === '/notes') { notes.push({ id: `note-${notes.length + 1}`, text: 'a note' }); if (log) log.created += 1; return send(201, notes.at(-1)); }
      if (route === '/notes') return send(200, { items: notes });
      if (route.startsWith('/notes/')) { const note = notes.find((n) => route === `/notes/${n.id}`); return note ? send(200, note) : send(404, { error: 'not found' }); }
    }
    if (route === '/things') return send(200, { items: stateful ? things.map((t) => ({ ...t, seen: seenThings.has(t.id) })) : things });
    if (route === '/clock') return send(200, { started: own, zone: 'UTC' });
    if (route === '/lottery') return send(200, { ticket: (tickets += 1), drawn: 'daily' });
    // An answer that is itself an empty object: a stand-in candidate that answers `{}` matches it honestly.
    if (route === '/void') return send(200, {});
    const thing = things.find((t) => route === `/things/${t.id}`);
    if (thing && stateful) seenThings.add(thing.id);
    return thing ? send(200, thing) : send(404, { error: 'not found' });
  });
  servers.push(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}

/**
 * A target as the acceptance program expects one. `failing` makes steps of the rig fail a
 * number of times; `env` is handed to the engine; `more` is added to the target as it is
 * (`stateful`: an application with writes; `stateReset`; `traits`; a `secrets` of its own;
 * `results`: the results file of the pass, read when the engine first reaches the application).
 */
function target(name, failing = {}, env = undefined, more = {}) {
  const tokens = { baseline: `${name}-token-baseline-000`, candidate: `${name}-token-candidate-00` };
  const count = { start: 0, truth: 0 };
  const logs = [{ resets: 0, created: 0 }, { resets: 0, created: 0 }];
  if (more.results) logs[0].read = () => { try { return JSON.parse(readFileSync(more.results, 'utf8')).applications.find((row) => row.name === name)?.reached ?? null; } catch { return null; } };
  const made = {
    name,
    what: `${name}: a server of the test`,
    count,
    logs,
    ...(env ? { env } : {}),
    async start() {
      count.start += 1;
      if (count.start <= (failing.start ?? 0)) throw new Error(`${name} did not come up (attempt ${count.start})`);
      const copies = [await copy(tokens.baseline, 'installed in the morning', { stateful: more.stateful, log: logs[0] }), await copy(tokens.candidate, 'installed in the evening', { stateful: more.stateful, log: logs[1] })];
      made.bases = copies;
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
    // For the rig's own reads of the application's state.
    authHeaders: (given, which) => ({ authorization: `Bearer ${given[`${name.toUpperCase()}_${which.toUpperCase()}`]}` }),
    // An application that keeps nothing says why it has no reset; one with notes says nothing by itself.
    ...(more.stateful ? {} : { noStateReset: 'the application of the test keeps nothing that a request could change' }),
  };
  const { stateful, results, ...own } = Object.getOwnPropertyDescriptors(more);
  return Object.defineProperties(made, own);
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
  assert.deepEqual(readdirSync(path.join(evidence, 'reports')).sort(), ['alpha', 'beta', 'eta'].flatMap((name) => [`${name}-default-1.json.gz`, `${name}-drift-first.json.gz`, `${name}-drift-last.json.gz`, `${name}-with-rules-1.json.gz`]));

  // ── State (ENGINE_QUALITY.md §10): these applications change nothing, have no reset and say why ──
  for (const row of [a, b, e]) {
    assert.equal(row.onboarding.state_reset, null);
    assert.equal(row.onboarding.no_state_reset, 'the application of the test keeps nothing that a request could change');
    assert.equal(row.onboarding.lines_by_hand, 2, 'nothing is added to the lines written by hand');
    assert.deepEqual([row.default.mutating_scenarios, row.with_rules.mutating_scenarios], [0, 0]);
    // The experiment is run all the same: the identical runs once more, after everything else,
    // with the rig reading the state before the first run and after each.
    const d = row.state_drift;
    assert.deepEqual({ runs: d.runs, taken_out: d.state_reset_taken_out, started: d.started_from, scenarios: d.scenarios, differed: d.scenarios_differing, drift: d.drift, unexplained: d.unexplained_without_reset, by_h4: d.by_the_rule_of_h4 }, { runs: 3, taken_out: false, started: 'what the comparison before it left: the application has no state.reset', scenarios: 6, differed: 0, drift: 0, unexplained: 0, by_h4: 0 }, row.name);
    // Every path Parity read, once on each side each time: three times before the first run and once after each of the three.
    assert.deepEqual(d.observation.reads, { baseline: 6, candidate: 6 }, row.name);
    assert.deepEqual([d.observation.requests, d.observation.failed, d.observation.paths_not_read, d.observation.credentials, d.observation.changed_by_reading, d.observation.reads_changed_by_run], [6 * 12, 0, 0, true, [], [0, 0, 0]], row.name);
    // `/lottery` is never the same twice, on either side: it varies by itself and is no part of the state.
    assert.equal(d.observation.varying_by_themselves, 2, row.name);
  }
  assert.equal(z.state_drift, undefined, 'an application without a complete result has no experiment');
  assert.match(printed, /- reset configuration: 0 lines: none is needed: the application of the test keeps nothing that a request could change\n- state drift \(beside H4, counted by no criterion\): 3 identical runs with nothing restored before any of them, the first from what the comparison before it left: the application has no state\.reset\. 0 of 6 scenarios gave another outcome from run to run\. The rig read the state itself before and after every run: 6 reads on the baseline and 6 on the candidate each time, 72 requests in all\./);
  assert.match(printed, /- State \(ENGINE_QUALITY\.md §10\): 0 of 5 applications have a state\.reset configuration, 0 lines and 0 commands in all, counted as written and run by hand\. alpha: reset configuration: 0 lines; .*The state-drift experiment, the identical runs again with nothing restored, was run on 3: 0 scenarios gave another outcome from run to run, 0 of them drift and 0 unexplained without reset/);
  assert.ok(printed.includes('  - alpha: no state.reset: the application of the test keeps nothing that a request could change'));
  // Every criterion had something to count here: nothing is flagged as not measured.
  assert.deepEqual(out.not_measured, []);
  assert.ok(!printed.includes('NOT MEASURED'));
  assert.equal(out.rig_between_passes, null);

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
  // The rig is the one the earlier pass ran on: recorded, and nothing to say about it.
  assert.deepEqual(second.out.rig_between_passes, { earlier_revision: saved.engine.revision, revision: saved.engine.revision, files_that_differ: [] });
  assert.ok(!second.printed.includes('THE RIG'));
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
  // Another revision of the rig than the one the earlier pass ran on: its rows would be scored
  // by a rig that did not measure them. Refused, with the files that differ; and a revision
  // this checkout does not have cannot be compared at all.
  await assert.rejects(run({ round: 'selftest', targets: [target('epsilon')], evidence, earlier: { file: kept, results: { ...saved, engine: { ...saved.engine, revision: '0'.repeat(40) } } } }), /was made by another revision of the rig \(0{40}, which this checkout does not have\)/);
  // (Round 1's revision stands for "another revision of the rig"; a clone without it cannot show this.)
  let round1 = null;
  try { round1 = execFileSync('git', ['rev-parse', '--verify', '--quiet', '303d750^{commit}'], { cwd: path.resolve(HERE, '../../..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch {}
  if (!round1) return;
  const onRound1 = { file: kept, results: { ...saved, engine: { ...saved.engine, revision: round1 } } };
  await assert.rejects(run({ round: 'selftest', targets: [target('epsilon')], evidence, earlier: onRound1 }), /was made by another revision of the rig \(.*scripts\/eval\/acceptance\.mjs.* differ between 303d750[0-9a-f]{5} and [0-9a-f]{12}\): its rows would be scored by a rig that did not measure them\. To continue all the same, recorded in the results and printed: --although-the-rig-changed/);
  assert.equal(readdirSync(evidence).filter((name) => name.startsWith('results-')).length, 2, 'a refused pass writes nothing');
  assert.ok(existsSync(kept));
  // Allowed by the operator, it runs, and the results and the report say what differs.
  const omega = target('omega');
  const third = await run({ round: 'selftest', targets: [omega], evidence, earlier: onRound1, rigMayDiffer: true });
  assert.equal(omega.count.start, 1);
  assert.deepEqual({ ...third.out.rig_between_passes, files_that_differ: null }, { earlier_revision: round1, revision: saved.engine.revision, files_that_differ: null, allowed_by_the_operator: true });
  assert.ok(third.out.rig_between_passes.files_that_differ.includes('scripts/eval/acceptance.mjs') && third.out.rig_between_passes.files_that_differ.includes('scripts/eval/scoring.mjs'));
  assert.match(third.printed, /- THE RIG CHANGED between the passes \(allowed by the operator\): .*scripts\/eval\/acceptance\.mjs.* differ between 303d750[0-9a-f]{33} and [0-9a-f]{40}\. The rows carried over were measured by the earlier rig and are scored by this one\./);
});

// ───────────────────────────── what is not a pass, and state ─────────────────────────────

/** The `state:` section the stateful application of the test needs, as its target declares it: a request, sent by Parity with the environment's own credentials. */
const RESET = { config: ['state:', '  reset:', '    - request: POST /reset'], notes: ['every note is removed on both copies before each comparison'] };
/**
 * The same as a command, as a person would write it who can remove the notes without the
 * token Parity is given: a script that reaches each copy at its own address, and one that is
 * run once by hand before the first comparison. The script notes how it was called, and
 * fails the third time it is: the reset of the baseline in the second comparison.
 */
const commandReset = (made) => ({
  config: ['state:', '  reset:', '    - command: ./restore.sh'],
  files: {
    'restore.sh': `#!/bin/sh\nset -eu\ncase "$PARITY_ENVIRONMENT" in baseline) url=${made.bases[0]} ;; candidate) url=${made.bases[1]} ;; esac\necho "$PARITY_ENVIRONMENT $PARITY_URL" >> resets.log\nif [ "$(grep -c . resets.log)" -eq 3 ]; then echo "the copy of the data could not be read" >&2; exit 1; fi\ncurl -fsS -o /dev/null -X POST -H 'x-operator: of-the-test' "$url/reset"\n`,
    'save.sh': '#!/bin/sh\ndate > saved-once\n',
  },
  commands: ['./save.sh'],
  notes: ['the notes are removed by a script that reaches each copy at its own address'],
});

test('state restored before every run and the drift experiment; a criterion that had nothing to count is not a pass; a failed application is not scored', { timeout: 300_000 }, async () => {
  const kept2 = path.join(SCRATCH, 'evidence-state');
  const WORK = path.join(SCRATCH, 'work', 'acceptance-selftest-state');
  // An application compared with writes, with the reset it needs, made of a request. One of
  // its scenarios will not keep its verdict whatever the state (`/status`, changed in every
  // second comparison). And in the second of its identical runs, default configuration, the
  // engine leaves the reset out and says so in its report: that run meets what the first one left.
  const theta = target('theta', {}, { STAND_IN_FLICKERS: '/status', STAND_IN_SKIPS_RESET_AT: '2', STAND_IN_COUNTER: path.join(SCRATCH, 'theta-comparisons') }, { stateful: true, stateReset: async () => RESET, traits: { writes: true }, results: path.join(WORK, 'results.json') });
  // The same application without a reset: nothing is restored between its runs.
  const mu = target('mu', {}, undefined, { stateful: true });
  // An engine that crashes, writing no report, against a stand-in candidate.
  const iota = target('iota', {}, { STAND_IN_PANICS_AGAINST_A_STAND_IN: '1' });
  // An engine that makes up a success against a stand-in candidate, and prints a credential while it compares.
  const kappa = target('kappa', {}, { STAND_IN_FABRICATES: '1', STAND_IN_LEAKS_ON_TERMINAL: '1' });
  // On this one the application refuses a request of the rig's own once, while the rig reads its description.
  const described = kappa.reference;
  kappa.reference = async (base) => {
    await (await fetchRetry(`${base}/limited?token=not-for-the-record`, { firstPause: 1 })).arrayBuffer();
    return described(base);
  };
  // An application with the reset it needs, on which the engine crashes as soon as the reset is taken out: its drift experiment cannot complete.
  const rho = target('rho', {}, { STAND_IN_PANICS_WITHOUT_STATE: '1' }, { stateful: true, stateReset: async () => RESET, traits: { writes: true } });
  // An application that fails after every block was measured: the rig cannot read its own list of credentials.
  const lambda = target('lambda', {}, undefined, Object.defineProperty({}, 'secrets', { enumerable: true, configurable: true, get() { throw new Error('the list of credentials could not be read'); } }));
  // The stateful application once more, with its reset as a command and a script that is run
  // once by hand. The command fails once, in the second comparison. Everything the engine
  // reports of it is noted, comparison by comparison.
  const phiLog = path.join(SCRATCH, 'phi-comparisons.jsonl');
  const phi = target('phi', {}, { STAND_IN_LOG: phiLog }, { stateful: true, traits: { writes: true } });
  phi.stateReset = async () => commandReset(phi);
  // The baseline of theta answers 503 to one read of the rig's own: the fifth of `/status`,
  // which is the reading after the second run of the state-drift experiment.
  theta.logs[0].busy_for_the_rig = { route: '/status', at: 5 };
  const { out, printed } = await run({ round: 'selftest-state', targets: [theta, mu, iota, kappa, lambda, rho, phi], evidence: kept2 });
  const [t, m, i, k, l, r, f] = out.applications;
  assert.deepEqual(out.applications.map((row) => [row.name, Boolean(row.error)]), [['theta', false], ['mu', false], ['iota', false], ['kappa', false], ['lambda', true], ['rho', false], ['phi', false]]);

  // ── From its first request on, the results on disk say that the engine ran on the application ──
  // Stopped during that very run, the row must not read "before the engine was run on it":
  // the application could then be replaced as if the engine had never met it.
  assert.deepEqual(theta.logs[0].at_first_engine_request, { step: 'parity init', engine_runs: 1 });

  // ── The reset configuration is written as a user would write it, and counted (S5) ──
  assert.deepEqual(t.onboarding.state_reset, { lines: 3, lines_of_configuration: 3, lines_by_file: {}, commands: [], configuration: RESET.config, notes: RESET.notes });
  assert.equal(t.onboarding.lines_by_hand, 5, 'two lines of credentials and three of state.reset');
  assert.equal(m.onboarding.lines_by_hand, 2);
  assert.equal(m.onboarding.no_state_reset, undefined, 'an application that says nothing has nothing said for it');
  // Every line of the scripts counts, and the script that is run once by hand is a command, in its place.
  assert.deepEqual({ ...f.onboarding.state_reset, configuration: null, notes: null }, { lines: 11, lines_of_configuration: 3, lines_by_file: { 'restore.sh': 6, 'save.sh': 2 }, commands: ['./save.sh'], configuration: null, notes: null });
  assert.deepEqual([f.onboarding.lines_by_hand, f.onboarding.commands], [13, ['parity init', './save.sh', 'parity compare']]);
  assert.ok(existsSync(path.join(WORK, 'phi', 'saved-once')), 'the command a user runs once was run, from the project');
  assert.match(out.criteria.find((c) => c.id === 'S5').detail, /theta: 2 commands, 5 lines; mu: 2 commands, 2 lines; .*phi: 3 commands, 13 lines/);
  assert.deepEqual(out.beside_the_criteria.manual_configuration.by_application.map((row) => [row.application, row.commands, row.lines_by_hand, row.of_which_state_reset]), [['theta', 2, 5, 3], ['mu', 2, 2, 0], ['iota', 2, 2, 0], ['kappa', 2, 2, 0], ['rho', 2, 5, 3], ['phi', 3, 13, 11]]);
  assert.equal(out.beside_the_criteria.manual_configuration.of_which_state_reset, 17);
  const config = readFileSync(path.join(WORK, 'theta', 'parity.yaml'), 'utf8');
  assert.ok(config.endsWith('\nstate:\n  reset:\n    - request: POST /reset\n'), 'after the experiment the configuration is back as it was written');
  assert.ok(!readFileSync(path.join(WORK, 'mu', 'parity.yaml'), 'utf8').includes('state:'));
  assert.match(printed, /- reset configuration: 11 lines written by hand \(3 of state\.reset in parity\.yaml, 6 in restore\.sh, 2 in save\.sh\) and 1 command run once by hand \(\.\/save\.sh\), counted in the 3 commands and 13 lines above: the notes are removed by a script/);
  assert.match(printed, /- reset configuration: 3 lines written by hand \(3 of state\.reset in parity\.yaml\), counted in the 2 commands and 5 lines above: every note is removed on both copies before each comparison/);
  assert.ok(printed.includes('- reset configuration: 0 lines: none configured for this application; nothing is restored between its runs'), 'mu');

  // ── With the reset, every identical run starts from the same state: H4 counts what is left ──
  // The item of an empty list cannot be read: with the notes removed before each run that is
  // what every run says. `/status` flickers whatever the state: that is instability, and counted.
  // In the one run whose report does not say the state was prepared, the item could be read:
  // counted by H4 as it stands, and said beside it (below) that this block was not all
  // measured from an equivalent state.
  assert.deepEqual(t.default.state_by_run, { prepared: 2, not_verified: 1 });
  assert.deepEqual(t.with_rules.state_by_run, { prepared: 3 });
  assert.deepEqual([t.default.mutating_scenarios, t.default.scenarios], [1, 9]);
  assert.deepEqual(t.default.unstable_scenarios, [{ id: 'openapi:GET /status#valid', outcomes: ['unchanged', 'changed'] }, { id: 'openapi:GET /notes/{id}#valid', outcomes: ['inconclusive:prerequisite_missing', 'unchanged'] }]);
  assert.deepEqual(t.with_rules.unstable_scenarios.map((s) => s.id), ['openapi:GET /status#valid']);
  assert.deepEqual([t.default.unstable, t.with_rules.unstable], [2, 1]);
  assert.deepEqual(t.default.inconclusive_by_reason, { nondeterministic: 1, prerequisite_missing: 1 });
  // Parity, here the stand-in, reset both copies before every comparison in which it could,
  // and the rig reset nothing itself: the application counted. The candidate three fewer: in
  // the two runs against a stand-in candidate it is the stand-in that is asked, and in the
  // run with the candidate's credentials spoiled the candidate refuses the reset.
  assert.ok(theta.logs[1].resets > 20 && theta.logs[0].resets === theta.logs[1].resets + 3, `${theta.logs[0].resets} and ${theta.logs[1].resets} resets`);
  assert.deepEqual([mu.logs[0].resets, mu.logs[1].resets], [0, 0]);

  // ── Without it, the same application: the second run finds what the first left ──
  assert.deepEqual(m.default.state_by_run, { not_verified: 3 });
  assert.deepEqual(m.default.unstable_scenarios, [{ id: 'openapi:GET /notes/{id}#valid', outcomes: ['inconclusive:prerequisite_missing', 'unchanged'] }]);
  assert.equal(m.default.unstable, 1);
  // Scoring is not changed: H4 counts both. What is said beside it is that on mu it was not measured.
  assert.equal(out.criteria.find((c) => c.id === 'H4').met, false);
  assert.match(out.criteria.find((c) => c.id === 'H4').detail, /^4 scenarios whose outcome differed between identical runs/);
  assert.deepEqual([r.default.unstable, r.with_rules.unstable, r.default.state_by_run], [0, 0, { prepared: 3 }], 'the same application with its reset and no flicker: steady');

  // ── The reset as a command: Parity runs it for the baseline and then for the candidate ──
  // With PARITY_ENVIRONMENT and PARITY_URL as Parity sets them: the address it is given, which
  // is the rig's proxy and not the application's own, and in the two runs against a stand-in
  // candidate the stand-in's. The script did not use it: it reached each copy where it is.
  const calls = readFileSync(path.join(WORK, 'phi', 'resets.log'), 'utf8').trim().split('\n').map((line) => line.split(' '));
  assert.deepEqual(calls.slice(0, 2).map(([environment]) => environment), ['baseline', 'candidate']);
  assert.ok(calls.every(([, url]) => /^http:\/\/127\.0\.0\.1:\d+$/.test(url) && !phi.bases.includes(url)), 'never the address of the application itself');
  assert.equal(new Set(calls.filter(([environment]) => environment === 'candidate').map(([, url]) => url)).size, 3, 'the candidate as Parity was given it, and the two stand-ins');
  // … and both copies were reset as often, the stand-in runs included: one time fewer on the
  // candidate, the time the script failed on the baseline and Parity went no further.
  assert.deepEqual([phi.logs[0].resets, phi.logs[1].resets], [calls.filter(([environment]) => environment === 'baseline').length - 1, calls.filter(([environment]) => environment === 'candidate').length]);
  assert.equal(phi.logs[0].resets, phi.logs[1].resets);

  // ── A reset that fails is no run: the comparison is made again, and it is on the record ──
  assert.deepEqual(f.state_resets_failed, [{ step: 'identical runs, default configuration', attempt: 1, status: 'failed', message: '`./restore.sh` failed for the baseline environment: exit 1: the copy of the data could not be read' }]);
  assert.deepEqual([f.default.runs, f.default.state_by_run, f.default.unstable, f.with_rules.unstable], [3, { prepared: 3 }, 0, 0]);
  assert.ok(printed.includes('- A STATE.RESET WAS NOT CARRIED OUT (identical runs, default configuration, attempt 1): failed: `./restore.sh` failed for the baseline environment: exit 1: the copy of the data could not be read. Parity sent no scenario; the comparison was made again and this one is counted nowhere.'));
  for (const row of [t, m, i, k, r]) assert.equal(row.state_resets_failed, undefined, row.name);

  // ── What the block hands to H4 is what the engine reported, run by run, and nothing else ──
  // Every comparison the stand-in made on phi, in order. The block of the default
  // configuration is its first four less the one whose reset failed; the block with the rules
  // is the three after the comparison that found nothing more to accept.
  const noted = readFileSync(phiLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(noted.slice(0, 4).map((entry) => entry.state), ['prepared', 'failed', 'prepared', 'prepared']);
  assert.ok(Object.values(noted[1].outcomes).every((outcome) => outcome === 'skipped:state_preparation_failed'));
  const lastAccept = noted.findLastIndex((entry) => entry.argv[0] === 'rules');
  const blocks = { default: [noted[0], noted[2], noted[3]], with_rules: noted.slice(lastAccept + 2, lastAccept + 5) };
  const { blockOf } = await import('../../../scripts/eval/observing.mjs');
  const { gunzipSync } = await import('node:zlib');
  for (const [name, reported] of Object.entries(blocks)) {
    assert.deepEqual(reported.map((entry) => [entry.argv, entry.state]), [[['--quiet'], 'prepared'], [['--quiet'], 'prepared'], [['--quiet'], 'prepared']], name);
    const first = JSON.parse(gunzipSync(readFileSync(path.join(kept2, 'reports', `phi-${name === 'default' ? 'default' : 'with-rules'}-1.json.gz`))).toString('utf8'));
    const again = blockOf(reported.map((entry) => ({ ms: 0, peak_mb: null, summary: {}, preflight: null, outcomes: entry.outcomes })), first).stats;
    for (const member of ['runs', 'scenarios', 'unstable', 'unstable_scenarios', 'stochastic_identified', 'scenarios_changed_in_any_run', 'runs_reporting_a_change', 'changed_scenarios', 'inconclusive_by_reason']) assert.deepEqual(f[name][member], again[member], `${name}: ${member}`);
  }

  // ── Rejected credentials: Parity prepares the state before it checks them ──
  // A reset that Parity sends with the environment's own credentials is refused first: the
  // run stops there and no preflight is made. H6 reads the preflight and counts such a run as
  // not stopped; that is not changed, and it is said. A reset that does not need them leaves
  // the preflight to stop the run.
  assert.deepEqual(t.credentials.wrong.map((w) => [w.which, w.stopped, w.scenarios_run]), [['both', false, 0], ['candidate', false, 0]]);
  assert.deepEqual(t.credentials.stopped_at_state_preparation, [
    { which: 'both', state: 'failed', message: '`POST /reset` did not succeed on the baseline environment (401)', preflight: false },
    { which: 'candidate', state: 'failed', message: '`POST /reset` did not succeed on the candidate environment (401)', preflight: false },
  ]);
  assert.deepEqual(f.credentials.wrong.map((w) => [w.which, w.stopped, w.rejected]), [['both', true, ['baseline', 'candidate']], ['candidate', true, ['candidate']]]);
  assert.equal(f.credentials.stopped_at_state_preparation, undefined);
  assert.equal(m.credentials.stopped_at_state_preparation, undefined);
  assert.match(out.criteria.find((c) => c.id === 'H6').detail, /^8 of 12 runs with rejected credentials stopped within 6 requests/);
  assert.ok(printed.includes('- with rejected credentials (both), Parity stopped at the state.reset and never reached the preflight: failed: `POST /reset` did not succeed on the baseline environment (401). H6 counts a run stopped by the preflight; this one is counted as not stopped.'));

  // ── The state-drift experiment: drift is told from what is not explained, and counted by no criterion ──
  for (const [row, made] of [[t, theta], [f, phi]]) {
    const d = row.state_drift;
    // It began where the runs H4 counts begin, by Parity's own reset and no scenario; then nothing was restored.
    assert.deepEqual({ runs: d.runs, taken_out: d.state_reset_taken_out, started: d.started_from, scenarios: d.scenarios }, { runs: 3, taken_out: true, started: 'the restored state: a comparison of no scenario, in which Parity carried out the state.reset and nothing else', scenarios: 9 }, row.name);
    // What a user would see: nothing to read in the first run, the note of that run in the next.
    // The rig read the list of notes itself before and after each run, on each copy, and saw it change.
    const item = d.examples.find((s) => s.id === 'openapi:GET /notes/{id}#valid');
    assert.deepEqual(item, {
      id: 'openapi:GET /notes/{id}#valid',
      operation: 'GET /notes/{id}',
      cause: 'drift',
      outcomes_in_order: ['inconclusive:prerequisite_missing', 'unchanged ×2'],
      differences_at: [],
      reads_it_depends_on: 2,
      state_changed: [{ between_runs: [1, 2], outcomes: ['inconclusive:prerequisite_missing', 'unchanged'], at: [{ read: 'baseline /notes', places: ['$.items'] }, { read: 'candidate /notes', places: ['$.items'] }] }],
      no_state_change_seen: [],
      steady_in_the_block_h4_counts: true,
    }, row.name);
    assert.deepEqual(d.by_reason, { 'inconclusive:prerequisite_missing → unchanged': 1 }, row.name);
    assert.deepEqual(d.locations, [{ read: 'baseline /notes', scenarios: 1, places: ['$.items'] }, { read: 'candidate /notes', scenarios: 1, places: ['$.items'] }], row.name);
    // Seven paths on each side, read three times before the first run and once after each of the three.
    // On theta one of them was answered "not now": that is no reading of the state, and it is counted.
    assert.deepEqual([d.observation.reads, d.observation.requests, d.observation.failed, d.observation.paths_not_read], [{ baseline: 7, candidate: 7 }, 6 * 14, row === t ? 1 : 0, 0], row.name);
    // On this application reading is not without effect: a thing read by itself is marked as
    // seen in the list, and stays so. The rig's three readings before the first run did that
    // too, which the second and third of them show. So Parity restored the state once more
    // after them, and the first run is read against what was read right after the first
    // reset: during that run the list of things changed (the engine read a thing) and the
    // notes; during the later ones the notes only.
    assert.deepEqual(d.observation.changed_by_reading, [{ read: 'baseline /things', places: ['$.items[*].seen'] }, { read: 'candidate /things', places: ['$.items[*].seen'] }], row.name);
    assert.deepEqual(d.observation.reads_changed_by_run, [4, 2, 2], row.name);
    // `/lottery` is never the same twice, on either side: it varies by itself and is no part of the state.
    assert.equal(d.observation.varying_by_themselves, 2, row.name);
    // The comparison of no scenario left its report in a file of its own, and the report of the run before it where it was.
    const alone = JSON.parse(readFileSync(path.join(WORK, row.name, '.parity', 'state-reset-alone.json'), 'utf8'));
    assert.deepEqual([alone.state.status, alone.scenarios.length], ['prepared', 0], row.name);
    // They reached each copy at its own address, not through the rig's proxies, where a
    // fault could land on them and where they would be taken for requests of Parity's.
    assert.deepEqual([made.logs[0].read_by_the_rig, made.logs[1].read_by_the_rig], [42, 42], row.name);
    assert.ok(made.logs[0].created > 0);
  }
  // On theta one more scenario will not keep its verdict, whatever the state: the rig saw
  // nothing change at what it reads, and it is listed as unexplained, by itself.
  assert.deepEqual([t.state_drift.scenarios_differing, t.state_drift.drift, t.state_drift.unexplained_without_reset, t.state_drift.alternated_only_with_inconclusive_varies, t.state_drift.by_the_rule_of_h4, t.state_drift.differed_in_the_block_h4_counts_as_well, t.state_drift.scenarios_changed_in_any_run], [2, 1, 1, 0, 2, 1, 1]);
  // (The read of `/status` that was answered 503 is not taken for a change of state: nothing changed there.)
  assert.deepEqual(t.state_drift.unexplained.map((s) => [s.id, s.cause, s.reads_it_depends_on, s.state_changed, s.steady_in_the_block_h4_counts]), [['openapi:GET /status#valid', 'unexplained without reset', 2, [], false]]);
  assert.equal(theta.logs[0].busy_for_the_rig.seen, 6);
  assert.ok(t.state_drift.unexplained[0].no_state_change_seen.length >= 1);
  assert.deepEqual([f.state_drift.scenarios_differing, f.state_drift.drift, f.state_drift.unexplained_without_reset, f.state_drift.unexplained], [1, 1, 0, []]);
  // Without a reset the experiment begins from what was left: the notes are there, and no outcome changes any more.
  assert.deepEqual([m.state_drift.state_reset_taken_out, m.state_drift.started_from, m.state_drift.scenarios_differing, m.state_drift.drift, m.state_drift.unexplained_without_reset], [false, 'what the comparison before it left: the application has no state.reset', 0, 0, 0]);
  // (Its things were read long before, and nothing put them back: the rig's readings change nothing more there. Its notes grow with every run.)
  assert.deepEqual([m.state_drift.observation.changed_by_reading, m.state_drift.observation.reads_changed_by_run], [[], [2, 2, 2]]);
  assert.match(printed, /READING IS NOT WITHOUT EFFECT ON THIS APPLICATION: at 2 reads a reading by itself changed what the next one found, and it stayed so \(baseline \/things: \$\.items\[\*\]\.seen; candidate \/things: \$\.items\[\*\]\.seen\)\. The rig's own readings between the runs are then part of what changed its state\. Reads at which the state changed, run by run: 4, 2, 2\./);
  assert.match(printed, /- state drift \(beside H4, counted by no criterion\): 3 identical runs with nothing restored before any of them \(the state\.reset taken out\), the first from the restored state: a comparison of no scenario, in which Parity carried out the state\.reset and nothing else\. 2 of 9 scenarios gave another outcome from run to run: 1 DRIFT \(the rig saw the state change at something the scenario depends on, between the runs that differed: not instability\), 1 UNEXPLAINED WITHOUT RESET \(listed below\); 1 of them differ in the runs H4 counts as well\. The rig read the state itself before and after every run: 7 reads on the baseline and 7 on the candidate each time, 84 requests in all, 1 of them without an answer\. READING IS NOT WITHOUT EFFECT/);
  assert.match(printed, / {2}- drift, by what a user would see: inconclusive:prerequisite_missing → unchanged ×1\n {2}- the state changed at baseline \/notes \(\$\.items\): 1 scenarios that drifted depend on it\n/);
  assert.match(printed, / {2}- drift: openapi:GET \/notes\/\{id\}#valid \(GET \/notes\/\{id\}\): inconclusive:prerequisite_missing, then unchanged ×2; the state changed at baseline \/notes \(\$\.items\); candidate \/notes \(\$\.items\)\n/);
  assert.match(printed, / {2}- UNEXPLAINED WITHOUT RESET: openapi:GET \/status#valid \(GET \/status\): .*; the rig saw no change at the 2 reads it depends on between runs .* \[differs in the runs H4 counts too\]/);
  assert.match(printed, /- State \(ENGINE_QUALITY\.md §10\): 3 of 7 applications have a state\.reset configuration, 17 lines and 1 commands in all, counted as written and run by hand\. theta: reset configuration: 3 lines; mu: reset configuration: 0 lines; .*phi: reset configuration: 11 lines\. The state-drift experiment, the identical runs again with nothing restored, was run on 5: 3 scenarios gave another outcome from run to run, 2 of them drift and 1 unexplained without reset/);
  assert.deepEqual(out.beside_the_criteria.state.by_application.map((row) => [row.application, row.state_reset_lines, row.drift?.drift ?? null, row.drift?.unexplained_without_reset ?? null]), [['theta', 3, 1, 1], ['mu', 0, 0, 0], ['iota', 0, 0, 0], ['kappa', 0, 0, 0], ['lambda', 0, null, null], ['rho', 3, null, null], ['phi', 11, 1, 0]]);
  // No criterion reads the experiment: taken out of the results, they score as they did.
  const { criteriaOf } = await import('../../../scripts/eval/scoring.mjs');
  const bare = JSON.parse(JSON.stringify(out.applications)).map(({ state_drift: _, ...row }) => row);
  assert.deepEqual(criteriaOf(bare), JSON.parse(JSON.stringify(out.criteria)));

  // ── An experiment that cannot complete is recorded as that, and undoes nothing ──
  // The engine crashed in the first run made without the reset. Everything a criterion reads
  // was measured before, and stays; the reset configuration is back in the project.
  assert.equal(r.error, undefined);
  assert.match(r.state_drift.error, /^no report in run 1 of 3 \(exit 101\): .*panicked/);
  assert.deepEqual(Object.keys(r.state_drift), ['error']);
  assert.ok(r.with_rules.planted && r.secrets && r.finished_at);
  assert.deepEqual(r.comparisons_without_a_report, [{ step: 'state drift, without resets', exit: 101 }]);
  assert.ok(readFileSync(path.join(WORK, 'rho', 'parity.yaml'), 'utf8').endsWith('\nstate:\n  reset:\n    - request: POST /reset\n'), 'the configuration is put back although the experiment failed');
  assert.match(printed, /- state drift \(beside H4, counted by no criterion\): the experiment did not complete: no report in run 1 of 3 \(exit 101\)/);
  assert.ok(printed.includes('  - rho: the experiment did not complete: no report in run 1 of 3 (exit 101)'));
  assert.equal(out.beside_the_criteria.state.by_application.find((row) => row.application === 'rho').drift_not_run, r.state_drift.error);
  assert.deepEqual(readdirSync(path.join(kept2, 'reports')).filter((name) => name.startsWith('theta-')).sort(), ['theta-default-1.json.gz', 'theta-drift-first.json.gz', 'theta-drift-last.json.gz', 'theta-with-rules-1.json.gz']);

  // ── A fault on a route only the reset asked for: nothing could report it, and that is said ──
  for (const block of [t.default.faults, t.with_rules.faults]) {
    const onReset = block.trials.filter((trial) => trial.applied > 0 && trial.route === 'POST /reset');
    assert.deepEqual(block.trials.filter((trial) => trial.applied > 0 && !trial.detected && !trial.masked && !trial.inconclusive).map((trial) => trial.route).filter((route) => route !== 'POST /reset' && route !== 'GET /clock'), [], 'nothing else is concealed, but what the accepted rule lets pass');
    for (const miss of block.not_detected.filter((x) => x.route === 'POST /reset')) assert.deepEqual([miss.outcome, miss.seen_as.scenarios], ['concealed', 0]);
    assert.equal(block.not_detected.filter((x) => x.route === 'POST /reset').length, onReset.length);
  }
  // … and the report traces them to that, not to the comparison or to a rule.
  const unseen = [theta, rho].map((made) => out.applications.find((row) => row.name === made.name)).map((row) => [row.default.faults, row.with_rules.faults, row.with_rules.planted].flatMap((block) => block.not_detected.filter((x) => x.route === 'POST /reset' && x.outcome === 'concealed')).length);
  // A reset that is a command reaching the application at its own address passes no proxy: no fault can be drawn on it.
  assert.ok(t.routes_drawn_from.includes('POST /reset') && !f.routes_drawn_from.includes('POST /reset'));
  assert.deepEqual([f.default.faults, f.with_rules.faults, f.with_rules.planted].flatMap((block) => block.trials.filter((trial) => trial.route === 'POST /reset')), []);
  assert.ok(unseen[0] > 0, 'the case was met: a fault was drawn on the route only the reset asks for');
  const traced = out.beside_the_criteria.failures_by_capability.find((failure) => failure.criterion === 'H1').causes.find((cause) => cause.capability === 'no scenario that made the faulted request in that run (the route was reached by something other than a scenario: state preparation, a preflight or a lookup)');
  assert.deepEqual([traced.by_application.theta ?? 0, traced.by_application.rho ?? 0], unseen);
  assert.match(printed, new RegExp(`${traced.failures} × no scenario that made the faulted request in that run \\(the route was reached by something other than a scenario: state preparation, a preflight or a lookup\\) \\(theta ${unseen[0]}`));

  // ── H2: a comparison against a stand-in candidate that wrote no report measured nothing ──
  for (const kind of ['json', 'html']) assert.deepEqual(i.stand_in[kind], { scenarios: 0, unchanged_on_success: 0, baseline_answer_is_itself_empty: 0, names: [], stopped: false, no_report: true, exit: 101 });
  assert.deepEqual(i.comparisons_without_a_report, [{ step: 'runs against a stand-in candidate', exit: 101 }, { step: 'runs against a stand-in candidate', exit: 101 }]);
  assert.equal(i.error, undefined, 'everything else of the application was measured, and counts');
  assert.ok(i.with_rules.planted && i.secrets);
  // … and one made-up success fails it.
  assert.deepEqual(k.stand_in.json, { scenarios: 6, unchanged_on_success: 1, baseline_answer_is_itself_empty: 1, names: ['GET /status · valid request'], stopped: false });
  assert.equal(k.stand_in.html.unchanged_on_success, 1);
  assert.deepEqual([out.criteria.find((c) => c.id === 'H2').met, out.criteria.find((c) => c.id === 'H2').detail], [false, '2 scenarios unchanged on success against a stand-in candidate, of 84 run']);
  // H5: a credential printed while comparing is found in the terminal output.
  assert.deepEqual(k.secrets.leaks, [{ where: 'terminal output', secret: 0 }]);

  // ── A request of the rig's own that was sent again is on the application's record ──
  assert.deepEqual(k.rig_requests_sent_again, [{ request: 'GET /limited', after: '429', times: 1 }]);
  for (const row of [t, m, i, l, r, f]) assert.equal(row.rig_requests_sent_again, undefined, row.name);
  assert.ok(printed.includes('- the rig sent requests of its own again: kappa: GET /limited after 429 ×1'));

  // ── What was not measured is said, in the results and in the table ──
  assert.deepEqual(out.not_measured.map((entry) => [entry.criterion, entry.application]), [['H4', 'theta'], ['H4', 'mu'], ['H4', 'mu'], ['H2', 'iota'], ['H2', 'iota']]);
  assert.equal(out.not_measured[0].because, 'a state.reset is configured, and in 1 of 3 identical runs (default configuration) the report does not say that the starting state was prepared (not_verified ×1): ENGINE_QUALITY.md §10 counts runs made from an equivalent state');
  assert.match(out.not_measured[1].because, /^it is compared with writes \(1 scenarios that change something, default configuration\) and no state\.reset is configured: the state was not restored between its identical runs/);
  assert.match(out.not_measured[3].because, /^the engine wrote no report in the comparison against a stand-in candidate that answers `\{\}` \(exit 101\): nothing was measured there$/);
  assert.deepEqual(out.beside_the_criteria.not_measured, out.not_measured);
  assert.match(printed, /\| H2 \| \*\*no\*\* \(and not measured on iota: see below\) \|/);
  assert.match(printed, /\| H4 \| \*\*no\*\* \(and not measured on theta, mu: see below\) \|/);
  assert.match(printed, /- NOT MEASURED: H2 on iota: the engine wrote no report in the comparison against a stand-in candidate that answers a web page \(exit 101\): nothing was measured there\. What the table says of H2 is not established for it, and is never a pass\./);
  assert.match(printed, /- NOT MEASURED: H4 on mu: it is compared with writes/);

  // ── An application that failed with every block measured is still not scored ──
  assert.match(l.error, /the list of credentials could not be read/);
  assert.deepEqual({ step: l.failed.step, whose: l.failed.whose }, { step: 'searching the outputs for credentials', whose: 'not established' });
  assert.ok(l.default.faults.injected >= 6 && l.with_rules.planted && l.stand_in.html);
  const scored = [t, m, i, k, r, f];
  assert.match(out.criteria.find((c) => c.id === 'H1').detail, new RegExp(`^concealed: \\d+ of ${scored.reduce((n, row) => n + row.default.faults.injected, 0)} \\(default\\)`));
  assert.match(out.criteria.find((c) => c.id === 'S6').detail, /^met on 6 of 7 applications\. theta: /);
  assert.ok(!out.criteria.find((c) => c.id === 'S6').detail.includes('lambda'));
  assert.deepEqual(saved_not_scored(out), [['lambda', 'searching the outputs for credentials', 'not established']]);
  assert.deepEqual(rescore(JSON.parse(JSON.stringify(out))).disagreements, []);
});

test('with a reset and without one the block of identical runs hands H4 the same thing: the amendment changed how a run is prepared, not how it is read', { timeout: 300_000 }, async () => {
  // Two applications that answer alike and keep nothing. On both, one scenario changes its
  // verdict in every second comparison. One has a state.reset (a command that has nothing to
  // put back), the other has none. Everything the engine reports is noted, comparison by comparison.
  const files = (name) => ({ STAND_IN_FLICKERS: '/status', STAND_IN_COUNTER: path.join(SCRATCH, `${name}-comparisons`), STAND_IN_LOG: path.join(SCRATCH, `${name}-comparisons.jsonl`) });
  const chi = target('chi', {}, files('chi'));
  const psi = target('psi', {}, files('psi'), { stateReset: async () => ({ config: ['state:', '  reset:', '    - command: ./nothing.sh'], files: { 'nothing.sh': '#!/bin/sh\nexit 0\n' }, notes: ['there is nothing to put back'] }) });
  const kept = path.join(SCRATCH, 'evidence-same');
  const { out } = await run({ round: 'selftest-same', targets: [chi, psi], evidence: kept });
  const [c, p] = out.applications;
  assert.deepEqual([c.error, p.error, c.onboarding.state_reset, p.onboarding.state_reset.lines], [undefined, undefined, null, 5]);
  assert.deepEqual([c.default.state_by_run, p.default.state_by_run], [{ 'not stated': 3 }, { prepared: 3 }]);
  // The block of the default configuration is the first three comparisons on both: what the
  // criteria read of it is the same, figure for figure, but for the name in a scenario's id.
  const READ_BY_A_CRITERION = ['runs', 'scenarios', 'stopped_by_preflight', 'unchanged', 'matched', 'equivalence', 'inconclusive', 'inconclusive_by_reason', 'errors', 'skipped', 'scenarios_changed_in_any_run', 'of_which_carry_a_proposal', 'runs_reporting_a_change', 'changed_scenarios', 'unstable_scenarios', 'unstable', 'stochastic_identified', 'read_operations_with_scenarios', 'read_operations_reached_on_success'];
  for (const member of READ_BY_A_CRITERION) assert.deepEqual(p.default[member], c.default[member], member);
  assert.deepEqual(c.default.unstable_scenarios, [{ id: 'openapi:GET /status#valid', outcomes: ['unchanged', 'changed'] }]);
  assert.deepEqual([c.with_rules.unstable, p.with_rules.unstable], [1, 1]);
  // … and on each it is what `blockOf`, which round 1's figures hold, makes of what the engine reported in those three comparisons.
  const { blockOf } = await import('../../../scripts/eval/observing.mjs');
  const { gunzipSync } = await import('node:zlib');
  for (const row of [c, p]) {
    const noted = readFileSync(path.join(SCRATCH, `${row.name}-comparisons.jsonl`), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const first = JSON.parse(gunzipSync(readFileSync(path.join(kept, 'reports', `${row.name}-default-1.json.gz`))).toString('utf8'));
    const again = blockOf(noted.slice(0, 3).map((entry) => ({ ms: 0, peak_mb: null, summary: {}, preflight: null, outcomes: entry.outcomes })), first).stats;
    for (const member of ['runs', 'scenarios', 'unstable', 'unstable_scenarios', 'stochastic_identified', 'scenarios_changed_in_any_run', 'runs_reporting_a_change', 'changed_scenarios']) assert.deepEqual(row.default[member], again[member], `${row.name}: ${member}`);
  }
  // H4 counts the two alike: two scenarios each (one in each block).
  assert.match(out.criteria.find((criterion) => criterion.id === 'H4').detail, /^4 scenarios whose outcome differed between identical runs/);
  // The reset was carried out before every comparison of psi and of none of chi's.
  const comparisons = (name) => readFileSync(path.join(SCRATCH, `${name}-comparisons.jsonl`), 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.argv[0] !== 'rules');
  assert.ok(comparisons('chi').every((entry) => entry.state === null));
  // (All but the three of its state-drift experiment, for which the configuration is taken out.)
  // (Before them, twice, the comparison of no scenario in which the reset alone is carried out.)
  assert.deepEqual(comparisons('psi').map((entry) => [entry.state, Object.keys(entry.outcomes).length > 0]).slice(-5), [['prepared', false], ['prepared', false], [null, true], [null, true], [null, true]]);
  assert.ok(comparisons('psi').slice(0, -3).every((entry) => entry.state === 'prepared'));
});

test('under the amended protocol an application that says neither what restores its state nor why nothing needs to is refused before anything is started', async () => {
  const silent = target('omicron');
  delete silent.noStateReset;
  const said = target('pi');
  await assert.rejects(run({ round: 'selftest-silent', targets: [said, silent], evidence: path.join(SCRATCH, 'evidence-silent'), amended: true }), /^Error: omicron: the target declares neither a state\.reset configuration \(`stateReset`\) nor why it needs none \(`noStateReset`\)\. ENGINE_QUALITY\.md §10: .* Nothing was started$/);
  assert.deepEqual([silent.count.start, said.count.start], [0, 0]);
  assert.equal(existsSync(path.join(SCRATCH, 'evidence-silent')), false);
});

test('a pass in which no application completed: every criterion that counted nothing is printed as not measured, never as met', { timeout: 120_000 }, async () => {
  // Two applications that do not come up, and one on which the engine cannot be started any
  // more once it is onboarded: the "engine" (a copy of the stand-in) is taken away then.
  const tau = target('tau');
  const onboard = tau.onboard;
  tau.onboard = async (...given) => {
    const steps = await onboard(...given);
    renameSync(ENGINE, `${ENGINE}.away`);
    return steps;
  };
  let ran;
  try {
    ran = await run({ round: 'selftest-nothing', targets: [target('gamma', { start: 99 }), target('sigma', { start: 99 }), tau], evidence: path.join(SCRATCH, 'evidence-nothing') });
  } finally {
    if (existsSync(`${ENGINE}.away`)) renameSync(`${ENGINE}.away`, ENGINE);
  }
  const { out, printed } = ran;
  assert.deepEqual(out.applications.map((row) => Boolean(row.error)), [true, true, true]);
  // The machine could not start the engine: that is the rig's failure, whichever process was
  // to start it (where /usr/bin/time exists it is `time`, and the refusal comes back as its
  // exit status). It is not a run of the engine that wrote no report, and it is not counted
  // as a run: the one run on this application was `init`.
  const t = out.applications[2];
  assert.match(t.error, /^Error: the engine could not be started \(ENOENT\)/);
  assert.deepEqual(t.failed, { step: 'identical runs, default configuration', whose: 'rig', engine_runs: 1 });
  assert.equal(t.comparisons_without_a_report, undefined);
  assert.match(printed, /- failed at "identical runs, default configuration" \(the rig's own step\), after 1 runs of the engine on it/);
  // The scoring is round 1's and says what it said then: nothing was found, so "met".
  assert.deepEqual(out.criteria.filter((c) => /^H[2-6]$/.test(c.id)).map((c) => [c.id, c.met]), [['H2', true], ['H3', true], ['H4', true], ['H5', true], ['H6', true]]);
  // It is not a pass, and nothing printed says it is.
  assert.deepEqual(out.not_measured, ['H2', 'H3', 'H4', 'H5', 'H6'].map((criterion) => ({ criterion, application: null, because: 'no application has a complete result: there is nothing it was measured on' })));
  for (const id of ['H2', 'H3', 'H4', 'H5', 'H6']) assert.ok(printed.includes(`| ${id} | **NOT MEASURED** (see below): not a pass |`), id);
  assert.ok(!/\| H[1-6] \| yes \|/.test(printed));
  assert.match(printed, /- NOT MEASURED: H4: no application has a complete result: there is nothing it was measured on\. What the table says of H4 is not established by this round, and is never a pass\./);
  assert.ok(!printed.includes('Every criterion is met'));
});

test('from round 2 on, an application compared with writes that has no state.reset configuration is refused before anything is started', async () => {
  const bare = target('nu', {}, undefined, { stateful: true, traits: { writes: true } });
  const quiet = target('xi', {}, undefined, { traits: { writes: false } });
  await assert.rejects(run({ round: 2, targets: [quiet, bare], evidence: path.join(SCRATCH, 'evidence-round-2') }), /^Error: nu: compared with writes, and the target declares no state\.reset configuration \(`stateReset`\)\. ENGINE_QUALITY\.md §10: .* Nothing was started$/);
  assert.deepEqual([bare.count.start, quiet.count.start], [0, 0]);
  assert.equal(existsSync(path.join(SCRATCH, 'evidence-round-2')), false);
  assert.equal(existsSync(WORK_OF(2)), false);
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
