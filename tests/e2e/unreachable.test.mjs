// End-to-end tests of the most common first-run mistake: an environment that is not there.
// A server that was not started, a wrong port, a server that accepts a connection and never
// answers. The real binary against the Shop API example, with one or both addresses dead.
// Run with `npm run test:e2e` after `cargo build`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer as createTcpServer } from 'node:net';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createShop } from '../../examples/shop-api/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const EXAMPLE = path.join(ROOT, 'examples/shop-api');
const BIN = process.env.PARITY_BIN || path.join(ROOT, 'target/debug/parity');

const servers = [];
after(() => servers.forEach((server) => { server.closeAllConnections?.(); server.close(); }));

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}

/** A copy of the example API, with a log of what it was asked. */
async function shop(variant = 'baseline') {
  const instance = createShop({ variant });
  const log = [];
  instance.server.on('request', (req) => log.push(`${req.method} ${req.url}`));
  return { url: await listen(instance.server), log, server: instance.server };
}

/** An address nothing listens at: a port that was free a moment ago. */
async function dead() {
  const server = createTcpServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  await new Promise((resolve) => server.close(resolve));
  return url;
}

/** A server that accepts connections and never answers. */
async function hanging() {
  const sockets = [];
  const server = createTcpServer((socket) => { sockets.push(socket); socket.on('error', () => {}); });
  const url = await listen(server);
  after(() => sockets.forEach((socket) => socket.destroy()));
  return { url, connections: () => sockets.length };
}

/**
 * A copy of the example API behind a door: `through(n, req, res)` is asked for each request
 * (n counts from 1) and returns true when it has dealt with it itself; any other request is
 * passed on to the API.
 */
async function behind(variant, through) {
  const upstream = await shop(variant);
  const target = new URL(upstream.url);
  let n = 0;
  const server = createServer((req, res) => {
    n += 1;
    if (through(n, req, res)) return;
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const out = httpRequest({ host: target.hostname, port: target.port, method: req.method, path: req.url, headers: { ...req.headers, host: target.host } }, (answer) => {
        const body = [];
        answer.on('data', (chunk) => body.push(chunk));
        answer.on('end', () => {
          const headers = { ...answer.headers };
          delete headers['transfer-encoding'];
          res.writeHead(answer.statusCode, headers);
          res.end(Buffer.concat(body));
        });
      });
      out.on('error', () => { res.writeHead(502); res.end(); });
      out.end(Buffer.concat(chunks));
    });
  });
  return { url: await listen(server), asked: () => n, upstream };
}

/** Runs the CLI without blocking the event loop (the servers live in this process). */
function parity(args, { cwd, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(BIN, args, { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1', ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr, all: stdout + stderr, ms: Date.now() - started }));
  });
}

/** The example project as it is shipped (it resets both environments first), or as `parity init` writes one (no `state`). */
function project({ state = false } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'parity-down-'));
  cpSync(EXAMPLE, dir, { recursive: true, filter: (src) => !src.includes('.parity') });
  if (!state) {
    const file = path.join(dir, 'parity.yaml');
    const text = readFileSync(file, 'utf8');
    writeFileSync(file, text.slice(0, text.indexOf('state:\n')) + text.slice(text.indexOf('sources:\n')));
  }
  return dir;
}
const readReport = (dir) => JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8'));
/** The line the output ends its result on. */
const outcome = (stdout) => stdout.split('\n').filter((line) => /^\s*[✓✗!] /.test(line)).pop()?.trim();
const count = (text, pattern) => (text.match(pattern) ?? []).length;

for (const state of [false, true]) {
  test(`neither environment is running (${state ? 'the example as shipped, which resets them first' : 'a project without `state`'}): one sentence, within seconds, exit 2`, async () => {
    const [b, c] = [await dead(), await dead()];
    const dir = project({ state });
    const run = await parity(['compare', '--baseline', b, '--candidate', c], { cwd: dir });
    assert.equal(run.code, 2, run.all);
    assert.ok(run.ms < 5000, `took ${run.ms} ms`);
    assert.equal(outcome(run.stdout), `✗ ${b} (baseline) and ${c} (candidate) did not answer: connection refused. Are they running?`, run.stdout);
    // Said once, and not once per scenario.
    assert.equal(count(run.all, /did not answer/g), 1, run.all);
    assert.ok(!/Both environments failed|more environment errors/.test(run.all), run.all);
    // Nothing answered, so nothing is said about credentials or about state.
    assert.ok(!/credentials|starting state|Starting state/.test(run.all), run.all);
    assert.match(run.stdout, /policy: 89 scenarios could not be executed \(environment errors\) → exit 2/);

    const report = readReport(dir);
    assert.equal(report.policy.exit_code, 2);
    assert.equal(report.summary.errors, 89);
    // The run stopped asking: a handful of requests, where it used to send 199.
    assert.ok(report.summary.requests <= 12, `${report.summary.requests} requests`);
    for (const scenario of report.scenarios) {
      assert.equal(scenario.outcome, 'error');
      assert.equal(scenario.reason_code, 'both_unreachable');
      assert.equal(scenario.reason, `${b} (baseline) and ${c} (candidate) did not answer: connection refused. Are they running?`);
    }

    // One line is what a CI log shows: it names the cause too.
    const quiet = await parity(['compare', '-q', '--baseline', b, '--candidate', c], { cwd: dir });
    assert.equal(quiet.code, 2);
    assert.match(quiet.stdout, /^ {2}✗ http:\/\/127\.0\.0\.1:\d+ \(baseline\) and http:\/\/127\.0\.0\.1:\d+ \(candidate\) did not answer: connection refused\. Are they running\?\n/);
  });

  test(`the candidate is not running (${state ? 'with' : 'without'} \`state\`): the sentence names it, and the baseline is not asked the rest`, async () => {
    const baseline = await shop();
    const c = await dead();
    const dir = project({ state });
    const run = await parity(['compare', '--baseline', baseline.url, '--candidate', c], { cwd: dir });
    assert.equal(run.code, 2, run.all);
    assert.ok(run.ms < 5000, `took ${run.ms} ms`);
    assert.equal(outcome(run.stdout), `✗ ${c} (candidate) did not answer: connection refused. Is it running?`, run.stdout);
    assert.equal(count(run.all, /did not answer/g), 1, run.all);
    assert.ok(!/credentials/.test(run.all), run.all);
    const report = readReport(dir);
    assert.equal(report.summary.errors, 89);
    assert.ok(report.scenarios.every((s) => s.outcome === 'error' && s.reason_code === 'candidate_unreachable'), 'every scenario is an environment error of the candidate');
    // 437 requests go to a pair that answers. The baseline was asked a few, and then no more.
    assert.ok(baseline.log.length <= 20, `the baseline was asked ${baseline.log.length} requests`);
    // What to do is the last thing said.
    assert.match(run.stdout.replace(/\s+/g, ' '), /next start the candidate, or correct its address \(--candidate, or `environments\.candidate\.url` in parity\.yaml\), and run again $/);
  });
}

test('the baseline is not running: the sentence names the baseline', async () => {
  const candidate = await shop('candidate');
  const b = await dead();
  const dir = project();
  const run = await parity(['compare', '--baseline', b, '--candidate', candidate.url], { cwd: dir });
  assert.equal(run.code, 2, run.all);
  assert.equal(outcome(run.stdout), `✗ ${b} (baseline) did not answer: connection refused. Is it running?`, run.stdout);
  assert.ok(readReport(dir).scenarios.every((s) => s.reason_code === 'baseline_unreachable'));
});

test('a candidate that accepts connections and never answers ends the run after three timeouts, not after one per request', async () => {
  const baseline = await shop();
  const stuck = await hanging();
  const dir = project();
  const run = await parity(['compare', '--baseline', baseline.url, '--candidate', stuck.url, '--timeout-ms', '300'], { cwd: dir });
  assert.equal(run.code, 2, run.all);
  // 200 requests at 300 ms each took 22 s. Three requests in a row without an answer end it.
  assert.ok(run.ms < 6000, `took ${run.ms} ms`);
  assert.equal(outcome(run.stdout), `✗ ${stuck.url} (candidate) did not answer: no complete response within 300 ms. Is it running at this address, or does it need longer (--timeout-ms)?`, run.stdout);
  assert.equal(count(run.all, /did not answer/g), 1, run.all);
  const report = readReport(dir);
  assert.equal(report.summary.errors, 89);
  assert.ok(stuck.connections() <= 12, `${stuck.connections()} connections were opened to the server that does not answer`);
  // Every failure was a timeout, and the report records it as that, as it does for one scenario.
  assert.ok(report.scenarios.every((s) => s.reason_code === 'timeout'), 'every scenario is recorded as a timeout');
  assert.match(run.stdout.replace(/\s+/g, ' '), /next start the candidate, or correct its address \(--candidate, or `environments\.candidate\.url` in parity\.yaml\), and run again $/);
});

test('a candidate that drops its first connections and answers every other request late is there: every scenario is tried and the change is found', async () => {
  // The baseline answers at once. The candidate destroys the first three connections it is
  // given and answers everything else after 300 ms; it answers /item/12 with something else.
  const answering = (variant, { drop = 0, delay = 0 } = {}) => {
    let connections = 0;
    let answered = 0;
    const server = createServer((req, res) => setTimeout(() => {
      answered += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ path: req.url, version: variant === 'b' && req.url.startsWith('/item/12') ? 2 : 1 }));
    }, delay));
    server.on('connection', (socket) => { connections += 1; if (connections <= drop) socket.destroy(); });
    return listen(server).then((url) => ({ url, answered: () => answered }));
  };
  const items = Array.from({ length: 16 }, (_, i) => `      - { name: item ${i + 1}, path: /item/${i + 1} }`).join('\n');
  for (const identity of ['identity:\n  mode: off\n', '']) {
    const [b, c] = [await answering('a'), await answering('b', { drop: 3, delay: 300 })];
    const dir = mkdtempSync(path.join(tmpdir(), 'parity-down-'));
    writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - requests:\n${items}\nexecution:\n  concurrency: 8\n  preflight: false\n${identity}`);
    const run = await parity(['compare', '--policy', 'environment_errors=ignore'], { cwd: dir });
    // Environment errors are ignored by this policy. A change is not, and it is there.
    assert.equal(run.code, 1, run.all);
    assert.ok(!/did not answer|stopped answering|Not sent/.test(run.all), run.all);
    const report = readReport(dir);
    const { summary } = report;
    assert.equal(summary.changed, 1, run.stdout);
    assert.equal(report.scenarios.find((s) => s.name === 'item 12').outcome, 'changed');
    // The three connections it dropped are at most three environment errors, each said as one.
    assert.ok(summary.errors <= 3, run.stdout);
    assert.equal(summary.unchanged + summary.changed + summary.errors, 16, run.stdout);
    for (const scenario of report.scenarios.filter((s) => s.outcome === 'error')) {
      assert.match(scenario.reason, /^The candidate environment failed: /);
    }
    assert.ok(c.answered() >= 13, `the candidate answered ${c.answered()} requests`);
  }
});

test('a candidate that is still starting (its first three requests are dropped) loses those and no more', async () => {
  const baseline = await shop();
  const candidate = await behind('candidate', (n, req) => n <= 3 && (req.socket.destroy(), true));
  const dir = project();
  const run = await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url], { cwd: dir });
  assert.equal(run.code, 1, run.all);
  assert.ok(!/did not answer/.test(run.all), run.all);
  const { summary } = readReport(dir);
  assert.ok(summary.changed >= 15, `${summary.changed} changed`);
  assert.ok(summary.errors <= 3, `${summary.errors} errors`);
});

test('three operations that time out on servers that answer are three errors, and the rest of the suite is compared', async () => {
  const [baseline, candidate] = [await shop(), await shop('candidate')];
  const dir = mkdtempSync(path.join(tmpdir(), 'parity-down-'));
  // Nothing is asked before the scenarios, one at a time: the first three requests each
  // environment gets are the three that take longer than the timeout.
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1
environments:
  baseline: { url: "${baseline.url}" }
  candidate: { url: "${candidate.url}" }
sources:
  - requests:
      - { name: Export A, path: /slow, query: { ms: 3000, n: 1 } }
      - { name: Export B, path: /slow, query: { ms: 3000, n: 2 } }
      - { name: Export C, path: /slow, query: { ms: 3000, n: 3 } }
      - { name: Health, path: /health, compare: { body: ignore } }
      - { name: Products, path: /products }
      - { name: Product, path: /products/SKU-1001 }
execution:
  timeout_ms: 300
  concurrency: 1
  preflight: false
identity:
  mode: off
`);
  const run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 1, run.all);
  assert.ok(!/did not answer/.test(run.all), run.all);
  const report = readReport(dir);
  assert.equal(report.summary.errors, 3, run.stdout);
  assert.ok(report.summary.changed >= 1, run.stdout);
  for (const scenario of report.scenarios.filter((s) => s.outcome === 'error')) {
    assert.equal(scenario.reason_code, 'timeout');
    assert.equal(scenario.reason, 'Both environments failed — baseline: no complete response within 300 ms; candidate: no complete response within 300 ms.');
  }
});

test('a candidate that answered and then stops answering ends the run after three timeouts and its own address: what was compared is kept, the rest says it was not sent', async () => {
  const baseline = await shop();
  // It answers fifty requests, and nothing after: the connection is accepted and left open.
  const candidate = await behind('baseline', (n) => n > 50);
  const dir = project();
  const run = await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url, '--timeout-ms', '400'], { cwd: dir });
  assert.equal(run.code, 2, run.all);
  // One timeout for each of the scenarios that remained took half a minute.
  assert.ok(run.ms < 12000, `took ${run.ms} ms`);
  const report = readReport(dir);
  const { summary } = report;
  assert.equal(summary.unchanged + summary.changed + summary.inconclusive + summary.errors, 89, 'no scenario was left out');
  assert.ok(summary.unchanged > 5, 'the scenarios it answered were compared');
  const unsent = report.scenarios.filter((s) => /^Not sent: /.test(s.reason ?? ''));
  assert.ok(unsent.length > 20, `${unsent.length} scenarios were not sent`);
  for (const scenario of unsent) {
    assert.equal(scenario.outcome, 'error');
    assert.equal(scenario.reason_code, 'timeout');
    assert.match(scenario.reason, /^Not sent: http:\/\/127\.0\.0\.1:\d+ \(candidate\) stopped answering \(no complete response within 400 ms: \d+ requests in a row, then its own address\)\.$/);
  }
  // A scenario whose own request got no answer says that, and is not one that was not sent.
  const failed = report.scenarios.filter((s) => s.outcome === 'error' && !unsent.includes(s));
  assert.ok(failed.length >= 3 && failed.length <= 16, `${failed.length} scenarios failed on a request of their own`);
  failed.forEach((s) => assert.match(s.reason, /^The candidate environment failed: no complete response within 400 ms\./));
  // Said once, with the number of scenarios, and the candidate was asked little after it stopped.
  assert.equal(count(run.stdout, /stopped answering/g), 1, run.stdout);
  assert.ok(candidate.asked() <= 50 + 24, `the candidate was asked ${candidate.asked()} requests`);
  // What was established before it stopped is still said: it is not a run in which nothing answered.
  assert.ok(!/did not answer/.test(run.all), run.all);
});

test('an environment that answered and then died is not taken for one that was never there: every scenario is still tried', async () => {
  const baseline = await shop();
  const candidate = await shop('baseline');
  // The candidate goes away after its fortieth request.
  let asked = 0;
  candidate.server.on('request', (req, res) => {
    asked += 1;
    if (asked === 40) res.on('finish', () => { candidate.server.close(); candidate.server.closeAllConnections(); });
  });
  const dir = project();
  const run = await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url, '--concurrency', '1'], { cwd: dir });
  assert.equal(run.code, 2, run.all);
  assert.ok(!/did not answer/.test(run.all), run.all);
  const report = readReport(dir);
  assert.ok(report.summary.unchanged > 0, 'scenarios that ran while it answered were compared');
  assert.ok(report.summary.errors > 20, `${report.summary.errors} errors`);
  assert.equal(report.summary.unchanged + report.summary.errors + report.summary.inconclusive + report.summary.changed, 89, 'no scenario was left out');
  for (const scenario of report.scenarios.filter((s) => s.outcome === 'error')) {
    assert.equal(scenario.reason_code, 'candidate_unreachable', scenario.name);
    assert.match(scenario.reason, /^The candidate environment failed: /);
  }
  // The baseline was asked for every scenario, as before: the run did not stop.
  assert.ok(baseline.log.length > 100, `the baseline was asked ${baseline.log.length} requests`);
  // The headline says what the run was: something compared, and most of it not.
  assert.match(outcome(run.stdout), /^✗ \d+ scenarios could not be executed$/);
  // The scenarios that failed for one reason are said once, with their number.
  assert.equal(count(run.stdout, /The candidate environment failed: /g), 1, run.stdout);
});

test('a long run that is not on a terminal says how far it is, on standard error, every ten seconds', async () => {
  // Two copies of an API that takes its time: 1.3 s an answer, one request after another.
  const slow = () => listen(createServer((req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ path: req.url, ok: true }));
    }, 1300);
  }));
  const [b, c] = [await slow(), await slow()];
  const dir = mkdtempSync(path.join(tmpdir(), 'parity-down-'));
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b}" }\n  candidate: { url: "${c}" }\nsources:\n  - requests: ./calls.yaml\n`);
  writeFileSync(path.join(dir, 'calls.yaml'), `requests:\n${[1, 2, 3].map((n) => `  - { name: "read ${n}", path: /things/${n} }`).join('\n')}\n`);
  const run = await parity(['compare', '--concurrency', '1'], { cwd: dir });
  assert.equal(run.code, 0, run.all);
  assert.ok(run.ms > 10500, `the run took ${run.ms} ms`);
  // One line for every ten seconds that passed, and none before the first ten.
  const lines = run.stderr.split('\n').filter((line) => /finished after/.test(line));
  assert.equal(lines.length, Math.floor((run.ms - 300) / 10000), `${run.ms} ms: ${run.stderr}`);
  lines.forEach((line, index) => assert.match(line, new RegExp(`^ {2}… [0-3] of 3 scenarios finished after ${(index + 1) * 10}s$`)));
  assert.ok(!/finished after/.test(run.stdout), 'standard output holds the result and nothing else');

  // Only the outcome was asked for: nothing but the outcome is printed.
  const quiet = await parity(['compare', '-q', '--concurrency', '1'], { cwd: dir });
  assert.equal(quiet.stderr, '');
});
