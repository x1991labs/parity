// End-to-end tests of how the command line holds up when it is used as a command line is: piped
// into `head`, given an output it cannot write, a filter that selects nothing, a flag that is
// mistyped, a configuration that is somewhere else. The real binary, against small servers
// started here on loopback. Run with `npm run test:e2e` after `cargo build`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, realpathSync, rmSync, readdirSync, symlinkSync, lstatSync } from 'node:fs';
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
/** The names in a directory, in order. */
const readdirNames = (dir) => readdirSync(dir).sort();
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
  // A comparison says what it found; its report is in the file.
  const run = await full(['compare', '--json']);
  assert.equal(run.code, 3, run.all);
  assert.match(run.stderr, /error: cannot write to standard output: /);
  assert.match(run.stderr, /hint: the comparison itself ended with exit code 4 /);
  assert.equal(readReport(dir).summary.inconclusive, 1);
});

// ───────────────────────────── outputs are checked before anything is sent ─────────────────────────────

// cli-output-unwritable-exit-and-late-check
test('outputs: every file a comparison is asked to write is checked before the first request, and one that cannot be written is exit 3', async () => {
  const { dir, a, b } = await orders();
  mkdirSync(path.join(dir, 'a-directory'));
  const sent = () => a.log.length + b.log.length;
  const refused = async (args, message) => {
    const run = await parity(['compare', ...args], { cwd: dir });
    assert.equal(run.code, 3, `${args.join(' ')}: ${run.all}`);
    assert.match(run.stderr, message, `${args.join(' ')}: ${run.stderr}`);
    assert.match(run.stderr, /hint: .*nothing was sent/, run.stderr);
    assert.equal(run.stdout, '', 'nothing of a run is printed');
    assert.equal(sent(), 0, `${args.join(' ')}: no request was sent`);
    assert.ok(!existsSync(path.join(dir, '.parity')), 'and no report was written');
  };
  // Under something that is not a directory: the directory cannot be made.
  await refused(['-o', 'requests.yaml/r.json'], /^error: --output requests\.yaml\/r\.json cannot be written: cannot create the directory requests\.yaml: /);
  await refused(['--html', 'requests.yaml/deep/r.html'], /^error: --html requests\.yaml\/deep\/r\.html cannot be written: cannot create the directory requests\.yaml\/deep: /);
  // A directory where a file is named. The name it is given as an example is one for that output.
  for (const [flag, example] of [['--output', 'report.json'], ['--html', 'report.html'], ['--junit', 'junit.xml'], ['--summary', 'summary.md'], ['--outputs', 'outputs.txt']]) {
    await refused([flag, 'a-directory'], new RegExp(`^error: ${flag} a-directory is a directory, not a file\\n {2}hint: name a file, for example a-directory/${example.replace('.', '\\.')}; nothing was sent`));
  }
  // Two outputs on one file, however the file is spelled.
  await refused(['-o', 'same.json', '--html', 'same.json'], /^error: --output and --html would both write same\.json/);
  await refused(['--junit', 'out/x.xml', '--summary', './out/../out/x.xml'], /^error: --junit and --summary would both write /);
  await refused(['--html', '.parity/report.json'], /^error: `report\.output` \(\.parity\/report\.json\) and --html would both write /);
  assert.ok(!existsSync(path.join(dir, 'same.json')), 'the check leaves no file behind');
  // The report path the configuration names is checked the same way.
  writeFileSync(path.join(dir, 'parity.yaml'), `${read(dir, 'parity.yaml')}report:\n  output: a-directory\n`);
  await refused([], /^error: `report\.output` \(a-directory\) is a directory, not a file/);
  // Told another place, the run goes ahead: every output is written, each to its own file.
  const run = await parity(['compare', '-o', 'out/deep/r.json', '--html', 'out/deep/r.html', '--junit', 'j.xml', '--summary', 's.md', '--outputs', 'o.txt'], { cwd: dir });
  assert.equal(run.code, 4, run.all);
  assert.ok(sent() > 0);
  assert.equal(readReport(dir, 'out/deep/r.json').summary.total, 1);
  assert.match(read(dir, 'out/deep/r.html'), /^<!doctype html>/i);
  assert.match(read(dir, 'j.xml'), /<testsuite/);
  assert.ok(read(dir, 's.md').length > 0);
  assert.match(read(dir, 'o.txt'), /^exit_code=4$/m);
  // A summary and an outputs file are added to, as before: checking them does not empty them.
  const again = await parity(['compare', '-o', 'out/deep/r.json', '--summary', 's.md', '--outputs', 'o.txt'], { cwd: dir });
  assert.equal(again.code, 4, again.all);
  assert.equal(read(dir, 'o.txt').match(/^exit_code=4$/gm).length, 2);
});

test('outputs: a directory that cannot be written in is found before the first request', { skip: !POSIX || process.getuid?.() === 0 }, async () => {
  const { dir, a, b } = await orders();
  mkdirSync(path.join(dir, 'locked'), { mode: 0o555 });
  const run = await parity(['compare', '-o', 'locked/r.json'], { cwd: dir });
  assert.equal(run.code, 3, run.all);
  assert.match(run.stderr, /^error: --output locked\/r\.json cannot be written: /);
  assert.equal(a.log.length + b.log.length, 0);
});

// review: output-fifo-hangs, output-dangling-symlink-refused
test('outputs: a named pipe is written to once, when the run is over, and the reader gets the report', { skip: !POSIX || spawnSync('mkfifo', ['--version']).error }, async () => {
  const { dir } = await orders();
  assert.equal(spawnSync('mkfifo', [path.join(dir, 'pipe')]).status, 0);
  // A reader that waits for the report, as `cat pipe | jq` does.
  const reader = spawn('sh', ['-c', 'cat pipe > got.json'], { cwd: dir });
  const read = new Promise((resolve) => reader.on('close', resolve));
  // Checking the pipe before the run used to open and close it: the reader left with nothing,
  // and the report then waited for a reader for ever.
  const run = await new Promise((resolve, reject) => collect(spawn(BIN, ['compare', '-q', '-o', 'pipe'], { cwd: dir, env: ENV(), timeout: 20000, killSignal: 'SIGKILL' }), resolve, reject));
  if (run.code === null) spawnSync('sh', ['-c', ': < pipe & : > pipe'], { cwd: dir, timeout: 2000 });
  assert.equal(run.code, 4, `the run did not end: ${run.all}`);
  await read;
  assert.equal(readReport(dir, 'got.json').summary.total, 1);
  assert.ok(lstatSync(path.join(dir, 'pipe')).isFIFO(), 'the pipe is still a pipe');
});

test('outputs: a link to a file that is not there yet is written through, and the check leaves nothing where the link points', { skip: !POSIX }, async () => {
  const { dir, a, b } = await orders();
  mkdirSync(path.join(dir, 'out'));
  symlinkSync('out/target.json', path.join(dir, 'link.json'));
  // Refused for another output: the check made nothing at the end of the link.
  const refused = await parity(['compare', '-o', 'link.json', '--html', 'out'], { cwd: dir });
  assert.equal(refused.code, 3, refused.all);
  assert.equal(a.log.length + b.log.length, 0);
  assert.ok(!existsSync(path.join(dir, 'out/target.json')), 'the check leaves no file behind');
  assert.ok(lstatSync(path.join(dir, 'link.json')).isSymbolicLink());
  // Written through, as before the check existed.
  const run = await parity(['compare', '-q', '-o', 'link.json'], { cwd: dir });
  assert.equal(run.code, 4, run.all);
  assert.equal(readReport(dir, 'out/target.json').summary.total, 1);
  assert.ok(lstatSync(path.join(dir, 'link.json')).isSymbolicLink(), 'the link is still a link');
  // And once more, now that the file is there; and through a link to a link.
  symlinkSync('link.json', path.join(dir, 'again.json'));
  assert.equal((await parity(['compare', '-q', '-o', 'again.json'], { cwd: dir })).code, 4);
  // A link into a directory that does not exist cannot be written: said before anything is sent.
  symlinkSync('nowhere/target.json', path.join(dir, 'lost.json'));
  const before = a.log.length + b.log.length;
  const lost = await parity(['compare', '-o', 'lost.json'], { cwd: dir });
  assert.equal(lost.code, 3, lost.all);
  assert.match(lost.stderr, /^error: --output lost\.json cannot be written: /);
  assert.equal(a.log.length + b.log.length, before);
  // A link that leads back to itself is refused too, and nothing waits on it.
  symlinkSync('loop.json', path.join(dir, 'loop.json'));
  assert.equal((await parity(['compare', '-o', 'loop.json'], { cwd: dir })).code, 3);
});

// An output that passes the check and still cannot be written when the run is over (a disk that
// filled up meanwhile): the run exits 3, as the documentation says, and says what the comparison found.
test('outputs: an output that fails after the run is exit 3, with the code the comparison itself ended on', { skip: !existsSync('/dev/full') }, async () => {
  const { dir } = await orders();
  const run = await parity(['compare', '-o', 'r.json', '--html', '/dev/full'], { cwd: dir });
  assert.equal(run.code, 3, run.all);
  assert.match(run.stderr, /error: cannot write \/dev\/full: /);
  assert.match(run.stderr, /hint: the comparison itself ended with exit code 4 .*; this run exits 3 because an output that was asked for was not written/);
  assert.equal(readReport(dir, 'r.json').summary.inconclusive, 1, 'the outputs that could be written were');
});

// ───────────────────────────── a filter that selects nothing ─────────────────────────────

// cli-filter-matches-nothing. Exit 3, not 4: 4 is what a run ends on when it compared nothing, and
// here no run was made: nothing was sent, and what has to change is on the command line. Like a
// mistyped flag, it cannot be read as a statement about the environments.
test('filter: a --filter or --tag that selects none of the scenarios says so by name, sends nothing and leaves the last report alone', async () => {
  const api = () => serve((p) => (p === '/items' ? { items: [] } : p === '/orders' ? { orders: [] } : p === '/admin/reset' ? { ok: true } : undefined));
  const [a, b] = [await api(), await api()];
  const dir = scratch({
    'parity.yaml': `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n  candidate:\n    url: ${b.url}\nstate:\n  reset:\n    - request: POST /admin/reset\nsources:\n  - requests: ./requests.yaml\n`,
    'requests.yaml': 'requests:\n  - name: list items\n    path: /items\n    tags: [smoke, read]\n  - name: list orders\n    path: /orders\n    tags: [read]\n',
  });
  assert.equal((await parity(['compare'], { cwd: dir })).code, 0);
  const report = read(dir, '.parity/report.json');
  const sent = a.log.length + b.log.length;
  assert.ok(sent > 0);
  const refused = async (args, message, hint) => {
    for (const command of [['compare'], ['compare', '--dry-run'], ['compare', '-q'], ['validate'], ['validate', '--json']]) {
      const run = await parity([...command, ...args], { cwd: dir });
      const said = `parity ${[...command, ...args].join(' ')}: ${run.all}`;
      assert.equal(run.code, 3, said);
      assert.equal(run.stdout, '', said);
      assert.ok(run.stderr.startsWith(`error: ${message}\n`), said);
      if (hint) assert.match(run.stderr, hint, said);
      assert.match(run.stderr, /`parity validate --list` shows/, said);
      assert.ok(!/credentials|Nothing was compared|no scenarios were found/.test(run.all), said);
    }
    assert.equal(a.log.length + b.log.length, sent, 'no request was sent: no reset, no check of the credentials');
    assert.equal(read(dir, '.parity/report.json'), report, 'the report of the last run is as it was');
  };
  await refused(['--filter', 'nomatch'], "--filter 'nomatch' matched none of the 2 scenarios", /nothing was sent/);
  await refused(['-f', 'nomatch', '-f', 'zz*'], "--filter 'nomatch' and --filter 'zz*' matched none of the 2 scenarios");
  await refused(['--tag', 'nosuch'], "--tag 'nosuch' is on none of the 2 scenarios", /the tags in use are: read, smoke/);
  // A filter that selects something and a tag that is on none of what it selects.
  await refused(['--filter', 'orders', '--tag', 'smoke'], "--tag 'smoke' is on none of the scenarios that --filter 'orders' selects (1 of 2)");
  // Told where to write, nothing is written either.
  const told = await parity(['compare', '--filter', 'nomatch', '-o', 'out.json'], { cwd: dir });
  assert.equal(told.code, 3, told.all);
  assert.ok(!existsSync(path.join(dir, 'out.json')));
  // A filter that selects something runs it.
  const some = await parity(['compare', '--filter', 'orders'], { cwd: dir });
  assert.equal(some.code, 0, some.all);
  assert.equal(readReport(dir).summary.total, 1);
  assert.equal((await parity(['validate', '--tag', 'SMOKE'], { cwd: dir })).code, 0, 'a tag is matched whatever its case');
  // A project that has one scenario.
  writeFileSync(path.join(dir, 'requests.yaml'), 'requests:\n  - name: list items\n    path: /items\n');
  const one = await parity(['compare', '--filter', 'nomatch'], { cwd: dir });
  assert.equal(one.code, 3);
  assert.match(one.stderr, /^error: --filter 'nomatch' does not match the only scenario\n/);
  const untagged = await parity(['compare', '--tag', 'smoke'], { cwd: dir });
  assert.match(untagged.stderr, /^error: --tag 'smoke' is not on the only scenario\n {2}hint: no scenario has a tag; /);
});

// ───────────────────────────── mistakes on the command line are exit 3 ─────────────────────────────

// cli-propose-usage-error-exit-2. Exit 2 says the environments could not be reached; a flag that
// is missing, or a file that is named and is not what the flag takes, says nothing about them.
test('usage: what `propose` cannot do for what is on its command line is exit 3, before anything else is done', async () => {
  const dir = scratch({
    'parity.yaml': 'version: 1\nenvironments:\n  baseline:\n    url: http://127.0.0.1:9\n  candidate:\n    url: http://127.0.0.1:9\nsources:\n  - requests: ./requests.yaml\n',
    'requests.yaml': 'requests:\n  - name: list items\n    path: /items\n',
    'not-a-proposal.json': '{"workflows": "none"}',
  });
  const cases = [
    [['--provider', 'recorded'], /^error: --provider recorded needs --from FILE\n {2}hint: FILE is an answer saved earlier with --save-response/],
    [['--provider', 'recorded', '--from', 'missing.json'], /^error: cannot read missing\.json: /],
    [['--provider', 'recorded', '--from', 'not-a-proposal.json'], /^error: not-a-proposal\.json is not a proposal: /],
    [['--provider', 'anthropic', '--allow-external'], /^error: ANTHROPIC_API_KEY is not set/],
  ];
  for (const [args, message] of cases) {
    const run = await parity(['propose', ...args], { cwd: dir });
    assert.equal(run.code, 3, `parity propose ${args.join(' ')}: ${run.all}`);
    assert.match(run.stderr, message);
    assert.ok(!existsSync(path.join(dir, '.parity')), 'nothing was written');
  }
  // The flag that was missing is noticed before the configuration is read.
  const nowhere = await parity(['propose', '--provider', 'recorded'], { cwd: scratch() });
  assert.equal(nowhere.code, 3);
  assert.match(nowhere.stderr, /^error: --provider recorded needs --from FILE/);
});

// cli-nonce-unvalidated
test('usage: --nonce takes the nonce a report records and nothing else', async () => {
  const api = () => serve((p) => (p === '/items' ? { items: [] } : undefined));
  const [a, b] = [await api(), await api()];
  const dir = scratch({
    'parity.yaml': `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n  candidate:\n    url: ${b.url}\nsources:\n  - requests: ./requests.yaml\n`,
    'requests.yaml': 'requests:\n  - name: list items\n    path: /items\n',
  });
  for (const nonce of ['x y/../z', 'abc', 'C3565316', '0123456789', 'c356531g', '']) {
    const run = await parity(['compare', '--nonce', nonce], { cwd: dir });
    assert.equal(run.code, 3, `--nonce '${nonce}': ${run.all}`);
    assert.match(run.stderr, /^error: invalid value '.*' for '--nonce <NONCE>': a nonce is the 8 characters, 0-9 and a-f, that a report records as `run\.nonce` \(for example c3565316\)/, run.stderr);
    assert.equal(a.log.length + b.log.length, 0, 'nothing was sent');
  }
  assert.equal((await parity(['compare'], { cwd: dir })).code, 0);
  const nonce = readReport(dir).run.nonce;
  assert.match(nonce, /^[0-9a-f]{8}$/, 'what the engine generates is what the flag takes');
  const again = await parity(['compare', '--nonce', nonce, '-o', 'again.json'], { cwd: dir });
  assert.equal(again.code, 0, again.all);
  assert.equal(readReport(dir, 'again.json').run.nonce, nonce);
});

// ───────────────────────────── -q, on every command ─────────────────────────────

// cli-quiet-flag-inconsistent
test('quiet: -q leaves one line from a command that has an outcome and none from one that writes files, and a run that could not conclude says why', async () => {
  const { dir, a, b } = await orders();
  // A comparison that ends 4: the outcome line, and under it the line that says why, as the full output has them.
  const full = await parity(['compare'], { cwd: dir });
  assert.equal(full.code, 4, full.all);
  const lines = full.stdout.split('\n');
  const at = lines.findIndex((line) => /^\s*✗ /.test(line));
  assert.match(lines[at + 1], /^\s+policy: .+ → exit 4$/);
  const expected = `${lines[at]}\n${lines[at + 1]}\n`;
  const quiet = await parity(['compare', '-q'], { cwd: dir });
  assert.equal(quiet.code, 4);
  assert.equal(quiet.stdout, expected);
  assert.equal(quiet.stderr, '');
  assert.equal((await parity(['report', '-q'], { cwd: dir })).stdout, expected, 'a saved report says the same');
  // An environment that cannot be prepared (exit 2): the one line a CI log shows names what failed, and where.
  writeFileSync(path.join(dir, 'parity.yaml'), `${read(dir, 'parity.yaml')}state:\n  reset:\n    - request: POST /admin/reset\n`);
  const down = await parity(['compare', '-q'], { cwd: dir });
  assert.equal(down.code, 2, down.all);
  const [outcome, cause, ...rest] = down.stdout.split('\n');
  assert.match(outcome, /^\s+✗ The environments could not be prepared; nothing was compared$/);
  assert.match(cause, /^\s+policy: the environments could not be prepared: `POST \/admin\/reset` did not succeed on .+ → exit 2$/);
  assert.deepEqual(rest, ['']);
  assert.equal(down.stderr, '');

  // validate: one line, which counts what it does not print.
  const plain = scratch({
    'parity.yaml': `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n  candidate:\n    url: ${b.url}\nsources:\n  - requests: ./requests.yaml\n`,
    'requests.yaml': 'requests:\n  - name: order\n    path: /orders/42\n',
  });
  const valid = await parity(['validate', '-q'], { cwd: plain });
  assert.equal(valid.code, 0);
  assert.match(valid.stdout, /^\s+✓ configuration is valid · 1 scenario \(0 mutating\)\n$/);
  assert.equal(valid.stderr, '');
  writeFileSync(path.join(plain, 'requests.yaml'), 'requests:\n  - name: order\n    path: /orders/42\n  - name: make one\n    method: POST\n    path: /orders\n');
  const warned = await parity(['validate', '-q'], { cwd: plain });
  assert.match(warned.stdout, /^\s+✓ configuration is valid · 2 scenarios \(1 mutating\) · 1 warning \(not shown with -q\)\n$/);
  assert.equal(warned.stderr, '');
  assert.match((await parity(['validate'], { cwd: plain })).stderr, /^warning: /, 'without -q the warning is printed');
  // What was asked for is still listed.
  const listed = await parity(['validate', '-q', '--list'], { cwd: plain });
  assert.equal(listed.stdout.trim().split('\n').length, 3);
  // An error is not quietened.
  const wrong = await parity(['validate', '-q', '-c', 'nowhere.yaml'], { cwd: plain });
  assert.equal(wrong.code, 3);
  assert.match(wrong.stderr, /^error: /);

  // Commands that write files say nothing when they did.
  const fresh = scratch({ 'calls.sh': `curl ${a.url}/orders/42\n` });
  const init = await parity(['-q', 'init', '--no-discover'], { cwd: fresh });
  assert.deepEqual([init.code, init.stdout, init.stderr], [0, '', '']);
  assert.ok(existsSync(path.join(fresh, 'parity.yaml')));
  const imported = await parity(['import', 'calls.sh', '--quiet'], { cwd: fresh });
  assert.deepEqual([imported.code, imported.stdout, imported.stderr], [0, '', ''], imported.all);
  assert.match(read(fresh, 'parity.yaml'), /^ {2}- requests: /m);
  // And say what went wrong when they did not.
  const twice = await parity(['-q', 'init', '--no-discover'], { cwd: fresh });
  assert.equal(twice.code, 3);
  assert.match(twice.stderr, /^error: .*parity\.yaml already exists/);
});

test('quiet: the options every command takes are under a heading of their own, at the end of each --help', async () => {
  for (const command of [[], ['compare'], ['validate'], ['init'], ['import'], ['report'], ['rules'], ['rules', 'accept'], ['propose'], ['upload']]) {
    for (const flag of ['--help', '-h']) {
      const help = await parity([...command, flag]);
      assert.equal(help.code, 0);
      const headings = help.stdout.split('\n').filter((line) => /^[A-Z][A-Za-z ]+:$/.test(line));
      assert.equal(headings.filter((heading) => heading !== 'Exit codes:').pop(), 'Global options:', `parity ${[...command, flag].join(' ')}: ${headings.join(' ')}`);
      const [before, after] = help.stdout.split('\nGlobal options:\n');
      assert.ok(!/^\s+(-q, --quiet|--color|--no-color)/m.test(before), `parity ${[...command, flag].join(' ')}: a global option is among the command's own`);
      for (const option of ['--color <COLOR>', '--no-color', '-q, --quiet']) assert.ok(after.includes(option), `parity ${[...command, flag].join(' ')}: ${option}`);
    }
  }
  // And -q says what it does on the commands that have no outcome line.
  const help = await parity(['compare', '--help']);
  assert.match(help.stdout.replace(/\s+/g, ' '), /-q, --quiet Print only the outcome: one line from `compare`, `report` and `validate`, each decision from `rules`, nothing from a command that only writes files\. Errors are still printed, and so is what a command was asked for and did not do/);
});

// ───────────────────────────── the next step, as it has to be typed here ─────────────────────────────

/** Splits a command as a shell would: words, and words in single quotes. */
const words = (command) => [...command.matchAll(/'((?:[^']|'\\'')*)'|(\S+)/g)].map((m) => (m[1] !== undefined ? m[1].replaceAll("'\\''", "'") : m[2]));
/** The `parity …` commands a piece of output names: in backquotes, or after `view`, `rules` or `Review:`. */
const named = (out) => [...out.matchAll(/`(parity [^`]+)`|(?:^\s+(?:view|rules)\s+|Review: )(parity .+)$/gm)].map((m) => (m[1] ?? m[2]).trim());

// cli-next-step-fails-with-config-elsewhere
test('next step: with the configuration somewhere else, every command a comparison names works as it is printed', async () => {
  const { dir: project } = await orders();
  const parent = scratch();
  cpSync(project, path.join(parent, 'shop'), { recursive: true });
  const run = await parity(['compare', '-c', 'shop/parity.yaml'], { cwd: parent });
  assert.equal(run.code, 4, run.all);
  const id = /r-[0-9a-f]{8}/.exec(run.stdout)?.[0];
  const footer = (out) => out.split('\n').filter((line) => /^\s+(report|view|rules)\s/.test(line)).map((line) => line.trim().replace(/\s+/g, ' '));
  assert.deepEqual(footer(run.stdout), ['report shop/.parity/report.json', 'view parity report shop/.parity/report.json --open', 'rules parity rules --config shop/parity.yaml']);
  // Every mention of `parity rules`, whoever wrote the sentence, is the command for this project.
  const commands = named(run.stdout);
  assert.ok(commands.length >= 3, run.stdout);
  for (const command of commands.filter((c) => c.startsWith('parity rules'))) assert.ok(command.startsWith('parity rules --config shop/parity.yaml'), command);
  assert.match(run.stdout, /Review: parity rules --config shop\/parity\.yaml$/m);
  // Each works when pasted where the comparison was run. (`--open` starts a browser; the same command without it reads the same file.)
  for (const command of new Set(commands)) {
    const pasted = await parity(words(command).slice(1).filter((word) => word !== '--open'), { cwd: parent });
    assert.equal(pasted.code, 0, `${command}: ${pasted.all}`);
    if (command.startsWith('parity rules')) assert.ok(pasted.stdout.includes(id), `${command}: ${pasted.stdout}`);
  }
  // And so does what those commands name in turn: the rule is accepted where the project is.
  const listed = await parity(['rules', '--config', 'shop/parity.yaml'], { cwd: parent });
  const accept = /^\s+(parity rules .*accept r-[0-9a-f]{8}) {3}/m.exec(listed.stdout)?.[1];
  assert.equal(accept, `parity rules --config shop/parity.yaml accept ${id}`, listed.stdout);
  const accepted = await parity(words(accept).slice(1), { cwd: parent });
  assert.equal(accepted.code, 0, accepted.all);
  assert.ok(read(parent, 'shop/parity.rules.yaml').includes(id));
  assert.ok(!existsSync(path.join(parent, 'parity.rules.yaml')), 'no rules file where there is no project');
  const again = named(accepted.stdout).find((command) => command.startsWith('parity compare'));
  assert.equal(again, 'parity compare --config shop/parity.yaml', accepted.stdout);
  assert.equal((await parity(words(again).slice(1), { cwd: parent })).code, 0);

  // Without the flag, in a directory that has no project, the two commands say what they looked for.
  const bare = await parity(['rules'], { cwd: parent });
  assert.match(bare.stdout, /No report at \.parity\/report\.json, and no parity\.yaml in this directory\. If the project is somewhere else, name its configuration: parity rules --config DIR\/parity\.yaml/);
  const report = await parity(['report'], { cwd: parent });
  assert.equal(report.code, 3);
  assert.match(report.stderr, /hint: run `parity compare` first, or name the report: parity report FILE/);

  // A saved report says the same, read from wherever it is read.
  writeFileSync(path.join(parent, 'shop/parity.rules.yaml'), '');
  assert.equal((await parity(['compare', '-c', 'shop/parity.yaml'], { cwd: parent })).code, 4);
  const saved = await parity(['report', 'shop/.parity/report.json'], { cwd: parent });
  assert.match(saved.stdout, /Review: parity rules --config shop\/parity\.yaml$/m);
  const inside = await parity(['report'], { cwd: path.join(parent, 'shop') });
  assert.match(inside.stdout, /Review: parity rules$/m);
});

test('next step: with --output, or a report path of its own in the configuration, the commands named read the report that was written', async () => {
  const { dir } = await orders();
  const parent = scratch();
  cpSync(dir, path.join(parent, 'shop'), { recursive: true });
  const footer = (out) => out.split('\n').filter((line) => /^\s+(report|view|rules)\s/.test(line)).map((line) => line.trim().replace(/\s+/g, ' '));
  // Both: the configuration elsewhere, and the report somewhere of its own.
  const both = await parity(['compare', '-c', 'shop/parity.yaml', '-o', 'out/r.json'], { cwd: parent });
  assert.deepEqual(footer(both.stdout), ['report out/r.json', 'view parity report out/r.json --open', 'rules parity rules --config shop/parity.yaml --report out/r.json']);
  const id = /r-[0-9a-f]{8}/.exec(both.stdout)?.[0];
  const listed = await parity(['rules', '--config', 'shop/parity.yaml', '--report', 'out/r.json'], { cwd: parent });
  assert.ok(listed.stdout.includes(`parity rules --config shop/parity.yaml --report out/r.json accept ${id}`), listed.stdout);
  const saved = await parity(['report', 'out/r.json'], { cwd: parent });
  assert.match(saved.stdout, /Review: parity rules --report out\/r\.json$/m);
  // The configuration names where its report goes.
  writeFileSync(path.join(dir, 'parity.yaml'), `${read(dir, 'parity.yaml')}report:\n  output: reports/last.json\n`);
  const own = await parity(['compare'], { cwd: dir });
  assert.deepEqual(footer(own.stdout), ['report reports/last.json', 'view parity report reports/last.json --open']);
  assert.match(own.stdout, /Review: parity rules$/m);
  assert.equal((await parity(['report', 'reports/last.json'], { cwd: dir })).code, 0);
  assert.ok((await parity(['rules'], { cwd: dir })).stdout.includes(id), '`parity rules` reads the report the configuration names');
  // A filter that selects nothing names the listing for this project.
  const none = await parity(['compare', '-c', 'shop/parity.yaml', '--filter', 'nomatch'], { cwd: parent });
  assert.match(none.stderr, /`parity validate --list --config shop\/parity\.yaml` shows/);
  assert.equal((await parity(['validate', '--list', '--config', 'shop/parity.yaml'], { cwd: parent })).code, 0);
});

// ───────────────────────────── deciding rules ─────────────────────────────

/** Three records whose clocks differ by a second between the versions: three scenarios, three proposed rules. */
async function clocks() {
  const T0 = Date.parse('2026-11-01T10:00:00.000Z');
  const api = (ahead) => serve((p) => (/^\/(orders|invoices|shipments)\/1$/.test(p) ? { number: 1, created_at: new Date(T0 + ahead).toISOString() } : undefined));
  const [a, b] = [await api(0), await api(1000)];
  const dir = scratch({
    'parity.yaml': `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n  candidate:\n    url: ${b.url}\nsources:\n  - requests: ./requests.yaml\n`,
    'requests.yaml': 'requests:\n  - name: order\n    path: /orders/1\n  - name: invoice\n    path: /invoices/1\n  - name: shipment\n    path: /shipments/1\n',
  });
  const run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 4, run.all);
  const ids = readReport(dir).suggestions.map((suggestion) => suggestion.rule.id);
  assert.equal(ids.length, 3, run.all);
  return { dir, ids };
}
const rulesFile = (dir) => (existsSync(path.join(dir, 'parity.rules.yaml')) ? read(dir, 'parity.rules.yaml') : null);
/** The identifiers under `rules:` and under `rejected:` in the rules file, each list in order. */
function decided(dir) {
  const out = { rules: [], rejected: [] };
  let section = null;
  for (const line of (rulesFile(dir) ?? '').split('\n')) {
    if (/^(rules|rejected):/.test(line)) section = line.split(':')[0];
    const id = /^\s*-? *id: (r-[0-9a-f]{8})/.exec(line)?.[1];
    if (id && section) out[section].push(id);
  }
  out.rules.sort();
  out.rejected.sort();
  return out;
}

// cli-rules-command-rough-edges
test('rules: accept, reject and remove check every identifier before saying or writing anything, and say "written" only when something was', async () => {
  const { dir, ids } = await clocks();
  const [one, two, three] = ids;
  // One identifier that is not a proposal among two that are: nothing is accepted, nothing is said to be.
  const mixed = await parity(['rules', 'accept', one, 'r-nope', two, 'r-00000000'], { cwd: dir });
  assert.equal(mixed.code, 3, mixed.all);
  assert.equal(mixed.stdout, '', 'no rule is reported as accepted');
  assert.match(mixed.stderr, /^error: `r-nope` and `r-00000000` are not rules the last run proposed\n {2}hint: nothing was accepted and nothing was written; /);
  assert.equal(rulesFile(dir), null, 'and no rules file was written');

  // Accepted: each rule with what it still compares and what it could hide, then the file, then the next step.
  const accepted = await parity(['rules', 'accept', one], { cwd: dir });
  assert.equal(accepted.code, 0, accepted.all);
  assert.match(accepted.stdout, new RegExp(`^ {2}accepted ${one} .*\\n {4}compares: .+\\n {4}could hide: A timestamp that is wrong by less than the allowance will not be reported\\.\\n {2}written parity\\.rules\\.yaml\\n {2}Run \`parity compare\` again: `, 'm'));
  assert.deepEqual(decided(dir), { rules: [one], rejected: [] });
  // In force, and the last run did not have it yet: the list says which of the two it is.
  const listed = await parity(['rules'], { cwd: dir });
  assert.match(listed.stdout, new RegExp(`${one} .* accepted since the last run: it applies from the next \`parity compare\``));
  assert.ok(!/not in the last run/.test(listed.stdout));

  // Again: nothing changed, so nothing is written and nothing says it was.
  const before = rulesFile(dir);
  const again = await parity(['rules', 'accept', one], { cwd: dir });
  assert.equal(again.code, 0, again.all);
  assert.match(again.stdout, new RegExp(`${one} is already in force`));
  assert.match(again.stdout, /Nothing changed: parity\.rules\.yaml is as it was\./);
  assert.ok(!/written|parity compare/.test(again.stdout), again.stdout);
  assert.equal(rulesFile(dir), before);
  // An identifier is the same with or without its `r-`.
  assert.match((await parity(['rules', 'show', one.slice(2)], { cwd: dir })).stdout, new RegExp(`${one} +in force since`));

  // Refusing a rule that is in force takes it out of force, and says so.
  const refused = await parity(['rules', 'reject', one, two.slice(2)], { cwd: dir });
  assert.equal(refused.code, 0, refused.all);
  assert.match(refused.stdout, new RegExp(`refused ${one} .*\\n {4}it was in force: it no longer applies, and it will not be proposed again`));
  assert.match(refused.stdout, new RegExp(`refused ${two} .*\\n {4}it will not be proposed again`));
  assert.match(refused.stdout, /written parity\.rules\.yaml/);
  assert.deepEqual(decided(dir), { rules: [], rejected: [one, two].sort() });
  const refusedAgain = await parity(['rules', 'reject', one], { cwd: dir });
  assert.match(refusedAgain.stdout, new RegExp(`${one} is already refused`));
  assert.ok(!/written/.test(refusedAgain.stdout));
  // Refusing or removing with one identifier that is wrong changes nothing.
  for (const action of ['reject', 'remove']) {
    const state = rulesFile(dir);
    const wrong = await parity(['rules', action, three, 'r-nope'], { cwd: dir });
    assert.equal(wrong.code, 3, wrong.all);
    assert.equal(wrong.stdout, '');
    assert.match(wrong.stderr, /^error: `r-nope` is not /);
    assert.equal(rulesFile(dir), state);
  }
  // Removing says what was removed: a rule in force, or a refusal.
  const removed = await parity(['rules', 'remove', one], { cwd: dir });
  assert.equal(removed.code, 0, removed.all);
  assert.match(removed.stdout, new RegExp(`removed ${one} +the refusal is forgotten: the rule can be proposed again`));
  assert.deepEqual(decided(dir), { rules: [], rejected: [two] });
  // With -q a decision is still shown to whoever makes it: the rule, what it still compares and
  // what it could hide, and that the file was written. Only what to do next is left out.
  const quiet = await parity(['rules', 'accept', one, three, '-q'], { cwd: dir });
  assert.equal(quiet.code, 0, quiet.all);
  for (const id of [one, three]) {
    assert.match(quiet.stdout, new RegExp(`^ {2}accepted ${id} .*\\n {4}compares: .+\\n {4}could hide: A timestamp that is wrong by less than the allowance will not be reported\\.$`, 'm'));
  }
  assert.match(quiet.stdout, /^ {2}written parity\.rules\.yaml\n$/m);
  assert.ok(!/Run `parity compare` again/.test(quiet.stdout), quiet.stdout);
  assert.deepEqual(decided(dir).rules, [one, three].sort());
  // So is a refusal, and so is a removal.
  const quietRefusal = await parity(['rules', 'reject', three, '-q'], { cwd: dir });
  assert.match(quietRefusal.stdout, new RegExp(`^ {2}refused ${three} .*\\n {4}it was in force: it no longer applies, and it will not be proposed again\\n {2}written parity\\.rules\\.yaml\\n$`));
  const quietRemoval = await parity(['rules', 'remove', three, '-q'], { cwd: dir });
  assert.match(quietRemoval.stdout, new RegExp(`^ {2}removed ${three} +the refusal is forgotten: the rule can be proposed again\\n {2}written parity\\.rules\\.yaml\\n$`));
  // A decision that changes nothing says so in one line, and one that could not be made is an error.
  const quietAgain = await parity(['rules', 'accept', one, '-q'], { cwd: dir });
  assert.match(quietAgain.stdout, new RegExp(`^ {2}${one} is already in force\\n$`));
  assert.equal((await parity(['rules', 'accept', 'r-nope', '-q'], { cwd: dir })).code, 3);
  // What a rule would change, in words that say it.
  const shown = await parity(['rules', 'show', three], { cwd: dir });
  assert.match(shown.stdout, /changes {4}1 difference in 1 scenario of the last run would no longer be reported; that scenario has no other difference/);
});

// review: accept-all-against-documented-rule
test('rules: there is no way to accept everything at once, and a pipeline decides nothing', async () => {
  const { dir, ids } = await clocks();
  // `--all` is not an option: a rule is accepted by naming it, by whoever was shown what it could hide.
  for (const args of [['--all'], ['--all', ids[0]], ['-a'], []]) {
    const all = await parity(['rules', 'accept', ...args], { cwd: dir });
    assert.equal(all.code, 3, all.all);
    assert.equal(all.stdout, '');
    assert.equal(rulesFile(dir), null, 'nothing was written');
  }
  const help = (await parity(['rules', 'accept', '--help'], { cwd: dir })).stdout;
  assert.ok(!/--all/.test(help), help);
  // Nothing that is printed names it either.
  const listed = await parity(['rules'], { cwd: dir });
  assert.ok(!/--all/.test(listed.all), listed.all);
  assert.match(listed.stdout, new RegExp(`parity rules accept ${ids[0]} +accept the ones you name`));
  const unknown = await parity(['rules', 'accept', 'r-nope'], { cwd: dir });
  assert.ok(!/--all/.test(unknown.all), unknown.all);
  // Several can be named in one command.
  const named = await parity(['rules', 'accept', ...ids], { cwd: dir });
  assert.equal(named.code, 0, named.all);
  assert.equal(named.stdout.match(/^ {4}could hide: /gm).length, ids.length, 'each with its caution');
  assert.deepEqual(decided(dir).rules, [...ids].sort());
  // A pipeline does not weaken its own comparison.
  const ci = await parity(['rules', 'remove', ids[0]], { cwd: dir, env: { CI: 'true' } });
  assert.equal(ci.code, 3);
  assert.match(ci.stderr, /^error: rules are not accepted, refused or removed on a CI runner/);
  // The help of each deciding command says what its arguments are.
  for (const action of ['show', 'accept', 'reject', 'remove']) {
    const help = (await parity(['rules', action, '--help'], { cwd: dir })).stdout;
    assert.match(help, /^ {2}(<ID>|\[ID\]\.\.\.|<ID>\.\.\.) {2}\S/m, `parity rules ${action} --help does not describe ID:\n${help}`);
  }
});

// `review` asks at a terminal; `script` gives it one.
const SCRIPT = POSIX && process.platform === 'linux' && existsSync('/usr/bin/script');
function reviewing(dir, answers) {
  return new Promise((resolve, reject) => {
    const child = spawn('script', ['-qec', `'${BIN}' --no-color rules review`, '/dev/null'], { cwd: dir, env: ENV() });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out: out.replaceAll('\r\n', '\n') }));
    child.stdin.end(answers);
  });
}

test('rules: `review` asks again when it does not know the answer, and says what it did with each rule', { skip: !SCRIPT }, async () => {
  const { dir, ids } = await clocks();
  const run = await reviewing(dir, '?\nx\na\nr\nlater\ns\n');
  assert.equal(run.code, 0, run.out);
  const prompts = run.out.match(/\[a\]ccept {2}\[r\]efuse {2}\[s\]kip {2}\[q\]uit > /g) ?? [];
  assert.equal(prompts.length, 6, `three rules, and three answers that were asked again: ${run.out}`);
  assert.match(run.out, /a accepts the rule, r refuses it \(it is not proposed again\), s leaves it undecided, q stops/);
  assert.match(run.out, /`x` is not an answer: a, r, s or q/);
  assert.match(run.out, /`later` is not an answer: a, r, s or q/);
  assert.match(run.out, new RegExp(`accepted ${ids[0]}`));
  assert.match(run.out, new RegExp(`refused ${ids[1]}`));
  assert.match(run.out, new RegExp(`skipped ${ids[2]}`));
  assert.match(run.out, /1 accepted, 1 refused, 1 left undecided\.\n {2}written parity\.rules\.yaml\n {2}Run `parity compare` again: /);
  assert.deepEqual(decided(dir), { rules: [ids[0]], rejected: [ids[1]] });
  // Stopping before deciding anything writes nothing, and does not say it did.
  const before = rulesFile(dir);
  const stopped = await reviewing(dir, 'q\n');
  assert.equal(stopped.code, 0, stopped.out);
  assert.match(stopped.out, /Stopped: 1 proposal left undecided\. Nothing changed\./);
  assert.ok(!/written/.test(stopped.out));
  assert.equal(rulesFile(dir), before);
});

// ───────────────────────────── init, run again with addresses ─────────────────────────────

const json200 = () => ({ description: 'ok', content: { 'application/json': { schema: { type: 'object' } } } });
const describing = (paths) => ({ openapi: '3.0.3', info: { title: 't', version: '1' }, paths: Object.fromEntries(paths.map((p) => [p, { get: { responses: { 200: json200() } } }])) });
/** An API that lists items and publishes its description. */
const published = () => serve((p) => (p === '/openapi.json' ? describing(['/items']) : p === '/items' ? { items: [{ sku: 'a' }] } : undefined));
/** The address each environment has in the configuration, as written. */
const urls = (dir) => [...read(dir, 'parity.yaml').matchAll(/^ {4}url: (.+)$/gm)].map((m) => m[1]);

// own-api-openapi-init-rerun-keeps-default-addresses
test('init: run again with addresses over a configuration that still has the ones it started with, it writes them, says so, and the next step works', async () => {
  const [b, c] = [await published(), await published()];
  const dir = scratch();
  // What the quick start says to do first: `parity init`, before anything is running.
  assert.equal((await parity(['init', '--no-discover'], { cwd: dir })).code, 0);
  assert.deepEqual(urls(dir), ['http://localhost:8080', 'http://localhost:8081']);
  const again = await parity(['init', '--baseline', b.url, '--candidate', c.url], { cwd: dir });
  assert.equal(again.code, 0, again.all);
  assert.deepEqual(urls(dir), [b.url, c.url], 'the addresses that were given are in the file');
  assert.match(again.stdout, new RegExp(`~ \\S*parity\\.yaml {2}baseline: url: ${b.url} {2}\\(was http://localhost:8080, the address a new configuration starts with\\)`));
  assert.match(again.stdout, new RegExp(`~ \\S*parity\\.yaml {2}candidate: url: ${c.url} {2}\\(was http://localhost:8081, `));
  assert.match(again.stdout, /Found the OpenAPI description/);
  assert.ok(!/keeps its|localhost:808/.test(again.stdout.split('Next:')[1]), again.stdout);
  // The baseline has just answered; the candidate is the one that may still have to be started.
  assert.match(again.stdout, new RegExp(`1\\. Start the candidate too, if it is not running \\(${c.url}\\)\\.`));
  assert.ok(!/Start both/.test(again.stdout), again.stdout);
  // The step it names next works: no editing in between.
  const run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 0, run.all);
  assert.ok(b.log.includes('GET /items') && c.log.includes('GET /items'));

  // A configuration that lists its description already: there was "nothing to ask the baseline for", and the addresses were dropped.
  const listed = scratch({ 'openapi.json': JSON.stringify(describing(['/items'])) });
  assert.equal((await parity(['init', '--no-discover'], { cwd: listed })).code, 0);
  const given = await parity(['init', '--baseline', b.url, '--candidate', c.url], { cwd: listed });
  assert.equal(given.code, 0, given.all);
  assert.deepEqual(urls(listed), [b.url, c.url]);
  assert.match(given.stdout, /Nothing else in \S*parity\.yaml was changed\./);
  assert.equal((await parity(['compare'], { cwd: listed })).code, 0);
  // One address, and without asking the baseline anything.
  const single = scratch();
  assert.equal((await parity(['init', '--no-discover'], { cwd: single })).code, 0);
  const one = await parity(['init', '--no-discover', '--candidate', c.url], { cwd: single });
  assert.equal(one.code, 0, one.all);
  assert.deepEqual(urls(single), ['http://localhost:8080', c.url]);
  // Given what the file already has, there is nothing to write and nothing is said about addresses.
  const same = await parity(['init', '--baseline', b.url, '--candidate', c.url], { cwd: listed });
  assert.equal(same.code, 3, same.all);
  assert.match(same.stderr, /already exists/);
  assert.ok(!/keeps its|was http/.test(same.all));
});

test('init: an address someone put in the configuration is not written over, and both ways to change it are named', async () => {
  const [b, c] = [await published(), await published()];
  const dir = scratch();
  assert.equal((await parity(['init', '--no-discover'], { cwd: dir })).code, 0);
  // The baseline was edited by hand; the candidate is still the one the file started with.
  writeFileSync(path.join(dir, 'parity.yaml'), read(dir, 'parity.yaml').replace('url: http://localhost:8080', 'url: http://127.0.0.1:1   # staging'));
  const before = read(dir, 'parity.yaml');
  const run = await parity(['init', '--no-discover', '--baseline', b.url, '--candidate', c.url], { cwd: dir });
  assert.equal(run.code, 0, run.all);
  assert.deepEqual(urls(dir), ['http://127.0.0.1:1   # staging', c.url]);
  assert.match(run.stdout, /parity\.yaml keeps its baseline address \(http:\/\/127\.0\.0\.1:1\): it is not the address a new configuration starts with, so --baseline was not written over it\./);
  assert.match(run.stdout, new RegExp(`To change it: edit \`environments\\.baseline\\.url\` in \\S*parity\\.yaml, or run \`parity init --force --baseline ${b.url} --candidate ${c.url}\``));
  assert.match(run.stdout, new RegExp(`~ \\S*parity\\.yaml {2}candidate: url: ${c.url}`));
  // Nothing but the candidate's address changed.
  assert.equal(read(dir, 'parity.yaml'), before.replace('url: http://localhost:8081', `url: ${c.url}`));
  // Asked for its description as well, the baseline that is asked is the one that was given, and the address in the file stays.
  const asked = await parity(['init', '--baseline', b.url], { cwd: dir });
  assert.equal(asked.code, 0, asked.all);
  assert.match(asked.stdout, new RegExp(`Found the OpenAPI description at ${b.url}/openapi\\.json`));
  assert.match(asked.stdout, /keeps its baseline address \(http:\/\/127\.0\.0\.1:1\)/);
  assert.deepEqual(urls(dir), ['http://127.0.0.1:1   # staging', c.url]);
  // The second way it names does what it says.
  const forced = await parity(['init', '--force', '--baseline', b.url, '--candidate', c.url], { cwd: dir });
  assert.equal(forced.code, 0, forced.all);
  assert.deepEqual(urls(dir), [b.url, c.url]);
  assert.ok(existsSync(path.join(dir, 'parity.yaml.bak')));
  // A configuration written in a way that cannot be edited in place: the line to write is given.
  const flow = scratch({ 'parity.yaml': 'version: 1\nenvironments:\n  baseline: { url: "http://localhost:8080" }\n  candidate: { url: "http://localhost:8081" }\nsources: []\n' });
  const manual = await parity(['init', '--baseline', b.url, '--candidate', c.url], { cwd: flow });
  assert.equal(manual.code, 0, manual.all);
  assert.match(manual.stdout, new RegExp(`was not given the baseline address: .+\\. Set \`environments\\.baseline\\.url\` to ${b.url} by hand\\.`));
  assert.match(read(flow, 'parity.yaml'), /baseline: \{ url: "http:\/\/localhost:8080" \}/);
});

// review: init-rerun-writes-password-without-warning
test('init: run again with an address that carries a password or a key, the file holds it and the warning says so, also with -q', async () => {
  const c = await published();
  const PASSWORD = 'hunter2hunter2';
  const KEY = 'SECRETKEY123';
  const given = `http://deploy:${PASSWORD}@127.0.0.1:1/v1?api_key=${KEY}`;
  for (const quiet of [[], ['-q']]) {
    const dir = scratch();
    assert.equal((await parity(['init', '--no-discover'], { cwd: dir })).code, 0);
    const again = await parity([...quiet, 'init', '--no-discover', '--baseline', given, '--candidate', c.url], { cwd: dir });
    assert.equal(again.code, 0, again.all);
    // The file holds the address as it was given, and what is printed holds neither secret.
    assert.deepEqual(urls(dir), [given, c.url]);
    assert.ok(!again.all.includes(PASSWORD) && !again.all.includes(KEY), again.all);
    // What a first `init` with this address says, a second one says too.
    assert.match(again.stderr, /^warning: parity\.yaml holds the environment URL as you gave it, password and the key in its query included\. Before committing the file, put `\$\{NAME\}` in the place of each and export NAME where Parity runs$/m);
    if (quiet.length) assert.equal(again.stdout, '', 'only the warning is printed when nothing else was asked for');
    else assert.match(again.stdout, /~ \S*parity\.yaml {2}baseline: url: http:\/\/127\.0\.0\.1:1\/v1 {2}\(was http:\/\/localhost:8080/);
  }
  // A password alone, and a key alone: each is named for what it is.
  const one = scratch();
  assert.equal((await parity(['init', '--no-discover'], { cwd: one })).code, 0);
  const password = await parity(['init', '--no-discover', '--candidate', `http://deploy:${PASSWORD}@127.0.0.1:1`], { cwd: one });
  assert.match(password.stderr, /^warning: parity\.yaml holds the environment URL as you gave it, password included\. Before committing the file, put `\$\{NAME\}` in the password's place and export NAME where Parity runs$/m);
  const key = await parity(['init', '--no-discover', '--baseline', `http://127.0.0.1:1/?api_key=${KEY}`], { cwd: one });
  assert.match(key.stderr, /^warning: parity\.yaml holds the environment URL as you gave it, with the key in its query\. Before committing the file, put `\$\{NAME\}` in the key's place and export NAME where Parity runs$/m);
  assert.ok(!key.all.includes(KEY) && !password.all.includes(PASSWORD));
  // An address that was not written is not warned about: the file does not hold it.
  const kept = await parity(['init', '--no-discover', '--baseline', `http://other:${PASSWORD}@127.0.0.1:2`], { cwd: one });
  assert.ok(!/holds the environment URL/.test(kept.all), kept.all);
  // A first `init` says the same of a key as of a password.
  const fresh = await parity(['init', '--no-discover', '--baseline', `http://127.0.0.1:1/?api_key=${KEY}`], { cwd: scratch() });
  assert.match(fresh.stderr, /holds the environment URL as you gave it, with the key in its query\./);
});

// review: init-rerun-next-steps-and-comment
test('init: run again, a comment beside the address it started with is kept, and the next steps are the ones that are left', async () => {
  // An API that says it uses authentication and gives its description to anyone.
  const secured = () => serve((p, req) => {
    if (p === '/openapi.json') return { ...describing(['/items']), components: { securitySchemes: { token: { type: 'http', scheme: 'bearer' } } }, security: [{ token: [] }] };
    if (p !== '/items') return undefined;
    return req.headers.authorization === 'Bearer tok-1234567890abcdef' ? { items: [{ sku: 'a' }] } : { raw: [401, 'application/json', '{"error":"unauthorized"}'] };
  });
  const [b, c] = [await secured(), await secured()];
  const dir = scratch();
  assert.equal((await parity(['init', '--no-discover'], { cwd: dir })).code, 0);
  // Someone wrote beside the addresses, in both ways an address is written.
  writeFileSync(path.join(dir, 'parity.yaml'), read(dir, 'parity.yaml')
    .replace('url: http://localhost:8080', 'url: "http://localhost:8080"   # prod, read only')
    .replace('url: http://localhost:8081', 'url: http://localhost:8081 # the build under test'));
  const again = await parity(['init', '--baseline', b.url, '--candidate', c.url], { cwd: dir });
  assert.equal(again.code, 0, again.all);
  assert.deepEqual(urls(dir), [`${b.url}   # prod, read only`, `${c.url} # the build under test`]);
  // The baseline has just answered: it is not to be started. The API uses authentication and
  // the configuration names no credential: that comes first, or the comparison ends on it.
  const next = again.stdout.split('Next:')[1];
  assert.ok(next, again.stdout);
  assert.ok(!/Start both/.test(next), next);
  assert.match(next, /1\. parity init --bearer-env NAME {4}name the variable that holds a credential \(or --header-env HEADER=NAME\): this API uses authentication, and \S*parity\.yaml names none/);
  assert.match(next, new RegExp(`2\\. Start the candidate too, if it is not running \\(${c.url}\\)\\.`));
  assert.match(next, /3\. parity compare/);
  // The step it puts first does what it says, and the comparison then runs.
  const env = { API_TOKEN: 'tok-1234567890abcdef' };
  const named = await parity(['init', '--bearer-env', 'API_TOKEN'], { cwd: dir, env });
  assert.equal(named.code, 0, named.all);
  assert.ok(!/bearer-env NAME/.test(named.stdout.split('Next:')[1] ?? ''), named.stdout);
  assert.equal((await parity(['compare'], { cwd: dir, env })).code, 0);

  // A first `init` against a baseline that answers says the same.
  const first = await parity(['init', '--baseline', b.url, '--candidate', c.url], { cwd: scratch() });
  const steps = first.stdout.split('Next:')[1];
  assert.ok(!/Start both/.test(steps), first.stdout);
  assert.match(steps, /1\. parity init --bearer-env NAME/);
  // And one that nothing answered still says to start both.
  const cold = await parity(['init', '--no-discover', '--baseline', b.url, '--candidate', c.url], { cwd: scratch() });
  assert.match(cold.stdout.split('Next:')[1], new RegExp(`\\d\\. Start both versions of your API \\(${b.url} and ${c.url}\\)\\.`));
  assert.ok(!/bearer-env/.test(cold.stdout), cold.stdout);
});

// review: quiet-hides-what-was-not-done
test('-q: init and import say what they were asked for and did not do, and init that could do nothing is exit 3', async () => {
  const c = await published();
  const custom = 'version: 1\nenvironments:\n  baseline:\n    url: http://127.0.0.1:1\n  candidate:\n    url: http://staging.internal.test:9000\nsources: [{ requests: ./r.yaml }]\n';
  const dir = scratch({ 'parity.yaml': custom, 'r.yaml': 'requests:\n  - name: list items\n    path: /items\n', 'more.sh': "curl 'http://127.0.0.1:1/items?page=2'\n" });
  // An address that is not written over the one somebody set: said, and nothing was done.
  for (const quiet of [[], ['-q']]) {
    const kept = await parity([...quiet, 'init', '--candidate', c.url, '--no-discover'], { cwd: dir });
    assert.equal(kept.code, 3, kept.all);
    assert.match(kept.stderr, /^error: \S*parity\.yaml already exists$/m);
    assert.match(kept.all, /parity\.yaml keeps its candidate address \(http:\/\/staging\.internal\.test:9000\): it is not the address a new configuration starts with, so --candidate was not written over it\./);
    assert.match(kept.all, /To change it: edit `environments\.candidate\.url` in \S*parity\.yaml, or run `parity init --force --candidate /);
    assert.equal(read(dir, 'parity.yaml'), custom);
  }
  // A source that could not be listed: the file is written, the configuration does not read it, and that is said.
  const imported = await parity(['-q', 'import', 'more.sh'], { cwd: dir });
  assert.equal(imported.code, 0, imported.all);
  assert.equal(read(dir, 'parity.yaml'), custom);
  assert.match(imported.stdout, /parity\.yaml was not changed: .+\. Add under `sources:`\n {2}- requests: \S+more\.yaml/);
  // No configuration to list it in.
  const bare = scratch({ 'more.sh': "curl 'http://127.0.0.1:1/items?page=2'\n" });
  const unlisted = await parity(['-q', 'import', 'more.sh'], { cwd: bare });
  assert.equal(unlisted.code, 0, unlisted.all);
  assert.match(unlisted.stdout, /No parity\.yaml here yet: run `parity init`/);
  // An address that cannot be written in place, with a description that was found and listed.
  const flow = scratch({ 'parity.yaml': 'version: 1\nenvironments:\n  baseline: { url: "http://localhost:8080" }\n  candidate: { url: "http://localhost:8081" }\nsources:\n  - requests: ./r.yaml\n', 'r.yaml': 'requests:\n  - name: list items\n    path: /items\n' });
  const manual = await parity(['-q', 'init', '--baseline', c.url, '--candidate', c.url], { cwd: flow });
  assert.equal(manual.code, 0, manual.all);
  assert.match(manual.stdout, new RegExp(`was not given the baseline address: .+\\. Set \`environments\\.baseline\\.url\` to ${c.url} by hand\\.`));
  // What was done as asked is still done without a word.
  const done = scratch();
  assert.equal((await parity(['-q', 'init', '--no-discover'], { cwd: done })).all, '');
  assert.equal((await parity(['-q', 'init', '--no-discover', '--candidate', c.url], { cwd: done })).all, '');
});

// ───────────────────────────── a description that is at an address ─────────────────────────────

const TOKEN = 'tok-9f8e7d6c5b4a39281706f5e4d3c2b1a0';
/** An API whose description is at an address of its own choosing, for callers with the token only. */
function guarded() {
  const seen = [];
  return serve((p, req) => {
    seen.push([p, req.headers.authorization ?? null]);
    if (p === '/items') return { items: [{ sku: 'a' }] };
    if (p !== '/internal/docs/api.json') return undefined;
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return { raw: [401, 'application/json', '{"error":"unauthorized"}'] };
    return describing(['/items']);
  }).then((api) => ({ ...api, seen }));
}
const configured = (b, c) => `version: 1\nenvironments:\n  baseline:\n    url: ${b}\n    auth:\n      bearer: \${API_TOKEN}\n  candidate:\n    url: ${c}\n    auth:\n      bearer: \${API_TOKEN}\nsources:\n  - requests: ./requests.yaml\n`;

// own-api-openapi-openapi-url-and-small-cli-gaps, part 1
test('description at an address: `parity import URL` downloads it with the baseline\'s credentials, lists it, and prints no credential', async () => {
  const [b, c] = [await guarded(), await guarded()];
  const dir = scratch({ 'parity.yaml': configured(b.url, c.url), 'requests.yaml': 'requests:\n  - name: list items\n    path: /items\n' });
  const address = `${b.url}/internal/docs/api.json`;
  const run = await parity(['import', address], { cwd: dir, env: { API_TOKEN: TOKEN } });
  assert.equal(run.code, 0, run.all);
  assert.deepEqual(b.seen, [['/internal/docs/api.json', `Bearer ${TOKEN}`]], 'one request, to the address given, with the baseline\'s credentials');
  assert.equal(JSON.parse(read(dir, 'api.json')).openapi, '3.0.3');
  assert.match(read(dir, 'parity.yaml'), /^ {2}- openapi: \.\/api\.json$/m);
  assert.match(run.stdout, /\+ api\.json/);
  assert.match(run.stdout, new RegExp(`OpenAPI 3, downloaded from ${address} with the credentials of the baseline environment`));
  assert.ok(!run.all.includes(TOKEN) && !run.all.includes('Bearer'), run.all);
  const valid = await parity(['validate'], { cwd: dir, env: { API_TOKEN: TOKEN } });
  assert.equal(valid.code, 0, valid.all);
  assert.match(valid.stdout, /openapi +api\.json {2}1 scenario/);

  // An address that is not the baseline's is asked without them: a credential goes to the environment it is for.
  const elsewhere = await serve((p, req) => (p === '/openapi.yaml' ? { raw: [req.headers.authorization ? 500 : 200, 'application/yaml', "openapi: 3.0.0\ninfo: {title: t, version: '1'}\npaths:\n  /items:\n    get:\n      responses:\n        '200': {description: ok}\n"] } : undefined));
  const second = scratch({ 'parity.yaml': configured(b.url, c.url), 'requests.yaml': 'requests:\n  - name: list items\n    path: /items\n' });
  const other = await parity(['import', `${elsewhere.url}/openapi.yaml`], { cwd: second, env: { API_TOKEN: TOKEN } });
  assert.equal(other.code, 0, other.all);
  assert.match(read(second, 'openapi.yaml'), /^openapi: 3\.0\.0/);
  assert.match(other.stdout, /downloaded from .+\/openapi\.yaml without credentials \(it is not at the baseline's address\)/);
  // --stdout prints what was downloaded and writes nothing.
  const printed = await parity(['import', address, '--stdout', '--dir', dir], { cwd: scratch(), env: { API_TOKEN: TOKEN } });
  assert.equal(JSON.parse(printed.stdout).openapi, '3.0.3');

  // What cannot be downloaded says why, exit 3, and nothing is written.
  const fresh = scratch({ 'parity.yaml': configured(b.url, c.url), 'requests.yaml': 'requests:\n  - name: list items\n    path: /items\n' });
  const cases = [
    [[address], {}, /^error: .+\/internal\/docs\/api\.json asked for credentials \(401\)\n {2}hint: .*API_TOKEN/],
    [[`${b.url}/items`], { API_TOKEN: TOKEN }, /^error: what .+\/items returned is not an OpenAPI 3 or Swagger 2 document/],
    [[`${b.url}/nowhere.json`], { API_TOKEN: TOKEN }, /^error: .+\/nowhere\.json answered 404, not a document/],
    [['http://127.0.0.1:9/openapi.json'], { API_TOKEN: TOKEN }, /^error: http:\/\/127\.0\.0\.1:9\/openapi\.json did not answer/],
  ];
  for (const [args, env, message] of cases) {
    const failed = await parity(['import', ...args], { cwd: fresh, env });
    assert.equal(failed.code, 3, `${args.join(' ')}: ${failed.all}`);
    assert.match(failed.stderr, message);
    assert.ok(!failed.all.includes(TOKEN));
    assert.deepEqual(readdirNames(fresh), ['parity.yaml', 'requests.yaml']);
  }
});

test('description at an address: `init --openapi URL` downloads it into the project, and the comparison it names next runs', async () => {
  const [b, c] = [await guarded(), await guarded()];
  const address = `${b.url}/internal/docs/api.json`;
  const dir = scratch();
  const init = await parity(['init', '--baseline', b.url, '--candidate', c.url, '--openapi', address, '--bearer-env', 'API_TOKEN'], { cwd: dir, env: { API_TOKEN: TOKEN } });
  assert.equal(init.code, 0, init.all);
  assert.match(init.stdout, new RegExp(`Found the OpenAPI description at ${address} \\(1 operation\\)`));
  assert.equal(JSON.parse(read(dir, 'openapi.json')).openapi, '3.0.3');
  assert.match(read(dir, 'parity.yaml'), /^ {2}- openapi: \.\/openapi\.json$/m);
  assert.deepEqual(b.seen, [['/internal/docs/api.json', `Bearer ${TOKEN}`]], 'the address given was asked, and no other');
  assert.ok(!init.all.includes(TOKEN) && !read(dir, 'parity.yaml').includes(TOKEN));
  const run = await parity(['compare'], { cwd: dir, env: { API_TOKEN: TOKEN } });
  assert.equal(run.code, 0, run.all);
  // What cannot be downloaded writes no configuration.
  const failed = scratch();
  const none = await parity(['init', '--baseline', b.url, '--candidate', c.url, '--openapi', address], { cwd: failed });
  assert.equal(none.code, 3, none.all);
  assert.match(none.stderr, /^error: --openapi .+\/internal\/docs\/api\.json: .+ asked for credentials \(401\)\n {2}hint: .*--bearer-env NAME/);
  assert.deepEqual(readdirNames(failed), []);
  // Over a configuration that exists, the command init names lists it there.
  const over = await parity(['init', '--openapi', address], { cwd: dir, env: { API_TOKEN: TOKEN } });
  assert.equal(over.code, 3);
  assert.match(over.stderr, new RegExp(`To list a description in it: parity import ${address}`));
});

test('description at an address: credentials an address carries are used to ask it and never printed or written', async () => {
  const [b, c] = [await published(), await published()];
  const [password, key] = ['hunter2hunter2', 'k-1234567890abcdef'];
  const address = `${b.url.replace('http://', `http://deploy:${password}@`)}/openapi.json?api_key=${key}`;
  const shown = `${b.url}/openapi.json`;
  const clean = (text, where) => assert.ok(!text.includes(password) && !text.includes(key), `${where}: ${text}`);
  // Where a file is expected.
  const refused = await parity(['compare', '--baseline', b.url, '--candidate', c.url, '--openapi', address], { cwd: scratch() });
  assert.equal(refused.code, 3);
  assert.match(refused.stderr, new RegExp(`^error: --openapi takes a file, and ${shown} is an address`));
  clean(refused.all, 'compare --openapi');
  // Downloaded by init: asked as given, named without what it carries, and the file is what the configuration lists.
  const dir = scratch();
  const init = await parity(['init', '--baseline', b.url, '--candidate', c.url, '--openapi', address], { cwd: dir });
  assert.equal(init.code, 0, init.all);
  assert.ok(b.log.includes(`GET /openapi.json?api_key=${key}`), b.log.join(' '));
  assert.match(init.stdout, new RegExp(`Found the OpenAPI description at ${shown} \\(1 operation\\)`));
  clean(init.all, 'init --openapi');
  clean(read(dir, 'parity.yaml'), 'parity.yaml');
  // Downloaded by import.
  const fresh = scratch({ 'parity.yaml': `version: 1\nenvironments:\n  baseline:\n    url: ${b.url}\n  candidate:\n    url: ${c.url}\nsources: []\n` });
  const imported = await parity(['import', address], { cwd: fresh });
  assert.equal(imported.code, 0, imported.all);
  assert.match(imported.stdout, new RegExp(`downloaded from ${shown} `));
  clean(imported.all, 'import');
  clean(read(fresh, 'parity.yaml'), 'parity.yaml');
  // And when it cannot be downloaded.
  const failed = await parity(['import', address.replace('/openapi.json', '/nothing.json')], { cwd: fresh });
  assert.equal(failed.code, 3);
  clean(failed.all, 'import of an address that has nothing');
});

test('description at an address: where a file is expected, the error names the command that downloads it, and that command works', async () => {
  const [b, c] = [await published(), await published()];
  const address = `${b.url}/openapi.json`;
  // No configuration: `compare --openapi URL` used to look for a file of that name.
  const bare = scratch();
  const run = await parity(['compare', '--baseline', b.url, '--candidate', c.url, '--openapi', address], { cwd: bare });
  assert.equal(run.code, 3, run.all);
  assert.match(run.stderr, new RegExp(`^error: --openapi takes a file, and ${address} is an address\\n {2}hint: `));
  assert.equal(b.log.length + c.log.length, 0, 'nothing was sent');
  const suggested = named(run.stderr);
  assert.deepEqual(suggested, [`parity init --baseline ${b.url} --candidate ${c.url} --openapi ${address}`, 'parity compare'], run.stderr);
  for (const command of suggested) assert.equal((await parity(words(command).slice(1), { cwd: bare })).code, 0, command);
  assert.equal(readReport(bare).summary.unchanged, 1);
  // With a configuration: `parity import URL` lists it, and the command goes on without the flag.
  const dir = scratch({ 'parity.yaml': `version: 1\nenvironments:\n  baseline:\n    url: ${b.url}\n  candidate:\n    url: ${c.url}\nsources: []\n` });
  for (const command of ['validate', 'compare', 'propose']) {
    const refused = await parity([command, '--openapi', address], { cwd: dir });
    assert.equal(refused.code, 3, `${command}: ${refused.all}`);
    assert.deepEqual(named(refused.stderr), [`parity import ${address}`, `parity ${command}`], refused.stderr);
  }
  // The same address as a source in the configuration: the key is named, and the same command downloads it.
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline:\n    url: ${b.url}\n  candidate:\n    url: ${c.url}\nsources:\n  - openapi: ${address}\n`);
  const keyed = await parity(['compare'], { cwd: dir });
  assert.equal(keyed.code, 3, keyed.all);
  assert.match(keyed.stderr, new RegExp(`^error: parity\\.yaml: \`openapi: ${address}\` names an address, and a source is a file\\n {2}hint: `));
  assert.deepEqual(named(keyed.stderr), [`parity import ${address}`], keyed.stderr);
  assert.match(keyed.stderr, /then take the line with the address out of `sources`/);
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline:\n    url: ${b.url}\n  candidate:\n    url: ${c.url}\nsources: []\n`);
  const imported = await parity(words(`parity import ${address}`).slice(1), { cwd: dir });
  assert.equal(imported.code, 0, imported.all);
  assert.equal((await parity(['compare'], { cwd: dir })).code, 0);
  // From another directory, the command named reaches the project.
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline:\n    url: ${b.url}\n  candidate:\n    url: ${c.url}\nsources: []\n`);
  const parent = path.dirname(dir);
  const away = await parity(['validate', '-c', `${path.basename(dir)}/parity.yaml`, '--openapi', address], { cwd: parent });
  assert.deepEqual(named(away.stderr), [`parity import ${address} --dir ${path.basename(dir)}`, `parity validate --config ${path.basename(dir)}/parity.yaml`], away.stderr);
});
