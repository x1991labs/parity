// End-to-end tests of how the command line holds up when it is used as a command line is: piped
// into `head`, given an output it cannot write, a filter that selects nothing, a flag that is
// mistyped, a configuration that is somewhere else. The real binary, against small servers
// started here on loopback. Run with `npm run test:e2e` after `cargo build`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createShop } from '../../examples/shop-api/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const EXAMPLE = path.join(ROOT, 'examples/shop-api');
const BIN = process.env.PARITY_BIN || path.join(ROOT, 'target/debug/parity');
const POSIX = process.platform !== 'win32';

const servers = [];
after(() => servers.forEach((server) => { server.closeAllConnections?.(); server.close(); }));

/** A JSON server. `answer(pathname, req)` gives a value (200), `{ raw: [status, type, body] }`, or nothing (a JSON 404). */
async function serve(answer) {
  const log = [];
  const server = createServer((req, res) => {
    log.push(`${req.method} ${req.url}`);
    const out = answer(new URL(req.url, 'http://x').pathname, req);
    if (out?.raw) {
      res.writeHead(out.raw[0], { 'content-type': out.raw[1] });
      return res.end(out.raw[2]);
    }
    res.writeHead(out === undefined ? 404 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out === undefined ? { error: 'not found' } : out));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${server.address().port}`, log };
}

const ENV = () => ({ PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1' });

function collect(child, resolve, reject) {
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  child.on('error', reject);
  child.on('close', (code) => resolve({ code, stdout, stderr, all: stdout + stderr }));
}

/** Runs the CLI without blocking the event loop (the servers live in this process). */
function parity(args, { cwd, env = {} } = {}) {
  return new Promise((resolve, reject) => collect(spawn(BIN, args, { cwd, env: { ...ENV(), ...env } }), resolve, reject));
}

/**
 * Runs the CLI in a shell pipeline and gives the CLI's own exit code.
 * `head`: standard output goes to `head -n 1`, which reads one line and leaves.
 * `gone`: standard output goes to a reader that has left before the first line is written.
 * `both`: the same, with standard error going there too.
 * What comes back as `stderr` is what the CLI wrote to standard error (nothing, with `both`).
 */
function piped(how, args, { cwd, env = {} } = {}) {
  const script = {
    head: '"$0" "$@" | head -n 1 >/dev/null; exit ${PIPESTATUS[0]}',
    gone: '{ sleep 0.1; exec "$0" "$@"; } | true; exit ${PIPESTATUS[0]}',
    both: '{ sleep 0.1; exec "$0" "$@"; } 2>&1 | true; exit ${PIPESTATUS[0]}',
  }[how];
  return new Promise((resolve, reject) => collect(spawn('bash', ['-c', script, BIN, ...args], { cwd, env: { ...ENV(), ...env } }), resolve, reject));
}

/** A scratch project. Names may hold directories. */
function scratch(files = {}) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'parity-cli-')));
  for (const [name, contents] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), contents);
  }
  return dir;
}

const read = (dir, name) => readFileSync(path.join(dir, name), 'utf8');
const readReport = (dir, name = '.parity/report.json') => JSON.parse(read(dir, name));

/** The bundled example, copied to a scratch directory, with both of its versions running. */
async function example() {
  const start = async (variant) => {
    const shop = createShop({ variant });
    await new Promise((resolve) => shop.server.listen(0, '127.0.0.1', resolve));
    servers.push(shop.server);
    return `http://127.0.0.1:${shop.server.address().port}`;
  };
  const dir = scratch();
  cpSync(EXAMPLE, dir, { recursive: true, filter: (src) => !src.includes('.parity') });
  return { dir, addresses: ['--baseline', await start('baseline'), '--candidate', await start('candidate')] };
}

/** Two versions of an order whose clock differs by a second: one scenario, inconclusive (exit 4), and one proposed rule. */
async function orders() {
  const T0 = Date.parse('2026-11-01T10:00:00.000Z');
  const order = (ahead) => serve((p) => (p === '/orders/42' ? { number: 42, created_at: new Date(T0 + ahead).toISOString() } : undefined));
  const [a, b] = [await order(0), await order(1000)];
  const dir = scratch({
    'parity.yaml': `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n  candidate:\n    url: ${b.url}\nsources:\n  - requests: ./requests.yaml\n`,
    'requests.yaml': 'requests:\n  - name: order\n    path: /orders/42\n',
  });
  return { dir, a, b };
}

// ───────────────────────────── a reader that leaves ─────────────────────────────

// cli-broken-pipe-panic, own-api-openapi-broken-pipe-panic
test('pipe: a comparison piped into a reader that leaves finishes, writes its report and exits with the code of the run', { skip: !POSIX }, async () => {
  const { dir, addresses } = await example();
  for (const how of ['head', 'gone', 'both']) {
    rmSync(path.join(dir, '.parity'), { recursive: true, force: true });
    const run = await piped(how, ['compare', ...addresses], { cwd: dir });
    assert.equal(run.code, 1, `${how}: ${run.all}`);
    assert.ok(!/panicked/.test(run.stderr), `${how}: ${run.stderr}`);
    assert.ok(readReport(dir).summary.changed > 0, `${how}: the report of the run is written`);
  }
  // The report on standard output, to a reader that left: the file is written all the same.
  rmSync(path.join(dir, '.parity'), { recursive: true, force: true });
  const json = await piped('gone', ['compare', '--json', ...addresses], { cwd: dir });
  assert.equal(json.code, 1, json.all);
  assert.ok(readReport(dir).summary.changed > 0);
  // A plan of what would be sent.
  const dry = await piped('gone', ['compare', '--dry-run', ...addresses], { cwd: dir });
  assert.equal(dry.code, 0, dry.all);
  assert.equal(dry.stderr, '');
});

test('pipe: every command that prints ends with its own exit code when nobody reads what it prints', { skip: !POSIX }, async () => {
  const { dir } = await orders();
  const real = await parity(['compare'], { cwd: dir });
  assert.equal(real.code, 4, real.all);
  const id = /r-[0-9a-f]{8}/.exec(real.stdout)?.[0];
  assert.ok(id, real.all);
  const cases = [
    [['rules'], 0],
    [['rules', 'show', id], 0],
    [['validate'], 0],
    [['validate', '--list'], 0],
    [['validate', '--json'], 0],
    [['report'], 0],
    [['report', '--verbose', '--exit-code'], 4],
    [['report', '--format', 'json'], 0],
    [['report', '--format', 'markdown'], 0],
    [['import', 'requests.yaml', '--stdout'], 0],
    [['compare', '-q'], 4],
    [['--help'], 0],
    [['compare', '--help'], 0],
    // An error, with nobody to read it, is still that error.
    [['report', 'no-such-report.json'], 3],
    [['compare', '--no-such-flag'], 3],
    [['rules', 'show', 'r-00000000'], 3],
  ];
  for (const [args, code] of cases) {
    for (const how of ['head', 'gone', 'both']) {
      const run = await piped(how, args, { cwd: dir });
      assert.equal(run.code, code, `parity ${args.join(' ')} (${how}): ${run.all}`);
      assert.ok(!/panicked/.test(run.stderr), `parity ${args.join(' ')} (${how}): ${run.stderr}`);
    }
  }
  // A command that writes a file writes it, whoever reads what it says about that.
  const accepted = await piped('both', ['rules', 'accept', id], { cwd: dir });
  assert.equal(accepted.code, 0, accepted.all);
  assert.ok(read(dir, 'parity.rules.yaml').includes(id), 'the rule is in the rules file');
  const fresh = scratch();
  const init = await piped('both', ['init', '--no-discover'], { cwd: fresh });
  assert.equal(init.code, 0, init.all);
  assert.ok(existsSync(path.join(fresh, 'parity.yaml')));
});

// What is asked for on standard output and cannot be written there is an output that could not be
// written: said, and exit 3. (A reader that left is not that: it has what it wanted.)
test('pipe: a report that cannot be written to standard output is an error, not a crash', { skip: !existsSync('/dev/full') }, async () => {
  const { dir } = await orders();
  assert.equal((await parity(['compare'], { cwd: dir })).code, 4);
  const full = (args) => new Promise((resolve, reject) => collect(spawn('bash', ['-c', '"$0" "$@" >/dev/full', BIN, ...args], { cwd: dir, env: ENV() }), resolve, reject));
  for (const args of [['report', '--format', 'json'], ['validate', '--json'], ['import', 'requests.yaml', '--stdout']]) {
    const run = await full(args);
    assert.equal(run.code, 3, `parity ${args.join(' ')}: ${run.all}`);
    assert.match(run.stderr, /^error: cannot write to standard output: /, run.stderr);
    assert.ok(!/panicked/.test(run.stderr));
  }
  // A comparison keeps the code of what it found; its report is in the file.
  const run = await full(['compare', '--json']);
  assert.equal(run.code, 4, run.all);
  assert.match(run.stderr, /error: cannot write to standard output: /);
  assert.equal(readReport(dir).summary.inconclusive, 1);
});
