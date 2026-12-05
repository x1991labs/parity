// End-to-end tests of the bundled example's server (examples/shop-api/server.mjs): that it
// starts however it is run, and that it says why when it cannot. No `parity` binary is needed.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, cpSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createShop } from '../../examples/shop-api/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const EXAMPLE = path.join(ROOT, 'examples/shop-api');

const servers = [];
after(() => servers.forEach((server) => server.close()));

/** Starts `node <script> …` and reports what it did: as soon as it listens or exits, after five seconds at the latest. */
function start(script, cwd, extra = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, '--variant', 'baseline', ...extra], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let exited = null;
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => { exited = code; });
    const finish = () => {
      if (exited === null) child.kill('SIGTERM');
      setTimeout(() => resolve({ listening: /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(out)?.[1] ?? null, exited, out: out.trim() }), 100);
    };
    const poll = setInterval(() => {
      if (exited !== null || /listening on/.test(out)) { clearInterval(poll); clearTimeout(limit); finish(); }
    }, 25);
    const limit = setTimeout(() => { clearInterval(poll); finish(); }, 5000);
  });
}

// F94, E12
test('F94: the example server starts whatever path it is run by, and says why when it cannot start', { skip: process.platform === 'win32' }, async () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'parity-example-')));
  mkdirSync(path.join(dir, 'with space'));
  cpSync(path.join(EXAMPLE, 'server.mjs'), path.join(dir, 'with space', 'server.mjs'));
  symlinkSync(path.join(dir, 'with space'), path.join(dir, 'linked'));
  const cases = [
    ['a directory with a space in its name, relative path', 'server.mjs', path.join(dir, 'with space')],
    ['a directory with a space in its name, absolute path', path.join(dir, 'with space', 'server.mjs'), dir],
    ['through a symbolic link', path.join(dir, 'linked', 'server.mjs'), dir],
    ['the repository copy', path.join(EXAMPLE, 'server.mjs'), ROOT],
  ];
  for (const [title, script, cwd] of cases) {
    const run = await start(script, cwd, ['--port', '0']);
    assert.ok(run.listening, `${title}: ${run.exited === null ? 'no output' : `exited ${run.exited}`} ${run.out}`);
  }
  // A port that is taken: a message and a failure, not a stack trace and not silence.
  const taken = createServer(() => {});
  await new Promise((resolve) => taken.listen(0, '127.0.0.1', resolve));
  servers.push(taken);
  const busy = await start(path.join(EXAMPLE, 'server.mjs'), ROOT, ['--port', String(taken.address().port)]);
  assert.equal(busy.exited, 1, busy.out);
  assert.match(busy.out, /^shop-api: port \d+ is already in use; choose another with --port$/);
  // Arguments it cannot use.
  const wrong = await start(path.join(EXAMPLE, 'server.mjs'), ROOT, ['--port', 'eighty']);
  assert.equal(wrong.exited, 1, wrong.out);
  assert.match(wrong.out, /^shop-api: invalid --port \(usage: node server\.mjs/);
  // Imported, as it is by this file, it starts nothing.
  assert.equal(typeof createShop, 'function');
});

/** Runs `node server.mjs …` to its end. A server that starts instead of ending is stopped after three seconds, and that is said. */
function once(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(EXAMPLE, 'server.mjs'), ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const limit = setTimeout(() => child.kill('SIGTERM'), 3000);
    child.on('close', (code, signal) => {
      clearTimeout(limit);
      resolve({ code, stopped: signal !== null || /listening on/.test(stdout), stdout, stderr });
    });
  });
}

// example-server-help-starts-a-server
test('the example server prints its usage for --help and -h, and starts nothing; an argument it does not know is an error, not a baseline', async () => {
  for (const args of [['--help'], ['-h'], ['--variant', 'candidate', '--port', '0', '--help']]) {
    const help = await once(args);
    assert.ok(!help.stopped, `${args.join(' ')} started a server: ${help.stdout}`);
    assert.equal(help.code, 0, help.stderr);
    assert.equal(help.stderr, '');
    assert.match(help.stdout, /^usage: node server\.mjs \[--variant baseline\|candidate\] \[--port N\] \[--flags a,b\] \[--quiet\]$/m);
    for (const option of ['--variant', '--port', '--flags', '--quiet', '--help']) assert.match(help.stdout, new RegExp(`^ {2}(-h, )?${option}\\b`, 'm'), option);
    // The differences --flags takes are listed by name.
    assert.match(help.stdout, /^ {2}price_as_string +GET \/products\/\{sku\} returns `price` as a string/m);
  }
  // A mistyped option used to be passed over: `--varient candidate` served a second baseline, and
  // two baselines compare as "No behavioural changes".
  for (const [args, named] of [[['--varient', 'candidate'], '--varient'], [['candidate'], 'candidate'], [['--variant', 'candidate', '--verbose'], '--verbose']]) {
    const wrong = await once(args);
    assert.ok(!wrong.stopped, `${args.join(' ')} started a server: ${wrong.stdout}`);
    assert.equal(wrong.code, 1, wrong.stdout);
    assert.equal(wrong.stdout, '');
    assert.match(wrong.stderr, new RegExp(`^shop-api: unknown argument: ${named} \\(usage: node server\\.mjs \\[--variant baseline\\|candidate\\] \\[--port N\\] \\[--flags a,b\\] \\[--quiet\\]; --help says more\\)\\n$`));
  }
  // An option that needs a value and has none.
  const missing = await once(['--variant']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /^shop-api: --variant needs a value \(usage: /);
});
