// End-to-end tests of what a person reads when a comparison ends: the lines under each
// scenario, how many of them there are, the summary, the policy lines and what to do next.
// The real binary against the Shop API example and against small servers started here.
// Run with `npm run test:e2e` after `cargo build`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync } from 'node:fs';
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

/** A copy of the example API. */
async function shop(variant = 'baseline') {
  const instance = createShop({ variant });
  return { url: await listen(instance.server), server: instance.server };
}

/** A JSON server: `answer(method, pathname, body)` gives `[status, value]`, or nothing for a JSON 404. */
function serve(answer, { delay = 0 } = {}) {
  return listen(createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => (text += chunk));
    req.on('end', () => {
      let body;
      try { body = text ? JSON.parse(text) : undefined; } catch { body = undefined; }
      const [status, value] = answer(req.method, new URL(req.url, 'http://x').pathname, body) ?? [404, { error: 'not found' }];
      setTimeout(() => {
        res.writeHead(status, value === undefined ? {} : { 'content-type': 'application/json' });
        res.end(value === undefined ? undefined : JSON.stringify(value));
      }, delay);
    });
  }));
}

/** Runs the CLI without blocking the event loop (the servers live in this process). */
function parity(args, { cwd, env = {}, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(BIN, args, { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1', ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr, all: stdout + stderr }));
    if (signal) setTimeout(() => child.kill(signal.name), signal.after);
  });
}

/** A copy of the example project. */
function example() {
  const dir = mkdtempSync(path.join(tmpdir(), 'parity-out-'));
  cpSync(EXAMPLE, dir, { recursive: true, filter: (src) => !src.includes('.parity') });
  return dir;
}

/** A scratch project. Names may hold directories. */
function scratch(files = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'parity-out-'));
  for (const [name, contents] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), contents);
  }
  return dir;
}

const readReport = (dir, name = '.parity/report.json') => JSON.parse(readFileSync(path.join(dir, name), 'utf8'));
const lines = (text) => text.split('\n');
/** The lines from the outcome (the last line with a mark) to the next empty one, trimmed. */
function ending(stdout) {
  const all = lines(stdout);
  const at = all.findLastIndex((line) => /^ {2}[✓✗!] /.test(line));
  assert.ok(at >= 0, stdout);
  const rest = all.slice(at);
  return rest.slice(0, rest.indexOf('')).map((line) => line.trim());
}

// ───────────────────────────── the policy lines and the exit code ─────────────────────────────

test('a run that broke two rules: each policy line has its own exit code, the code of the run is said once, and the headline says what could not run', async () => {
  const baseline = await shop();
  const candidate = await shop('candidate');
  // The candidate goes away after its sixtieth request: changes were found, and most scenarios did not run.
  let asked = 0;
  candidate.server.on('request', (req, res) => {
    asked += 1;
    if (asked === 60) res.on('finish', () => { candidate.server.close(); candidate.server.closeAllConnections(); });
  });
  const dir = example();
  const run = await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url, '--concurrency', '1'], { cwd: dir });
  assert.equal(run.code, 1, run.all);
  const { summary } = readReport(dir);
  assert.ok(summary.changed > 0 && summary.errors > 20, JSON.stringify(summary));
  const end = ending(run.stdout);
  assert.equal(end[0], `✗ Behaviour changed in ${summary.changed} of 89 scenarios; ${summary.errors} could not be executed`);
  assert.equal(end[1], `policy: ${summary.changed} scenarios with behavioural changes → exit 1`);
  assert.equal(end[2], `policy: ${summary.errors} scenarios could not be executed (environment errors) → exit 2`);
  assert.ok(end.includes('exit code of this run: 1 (behavioural changes)'), end.join('\n'));
  assert.equal(end.filter((line) => /exit code of this run/.test(line)).length, 1);

  // The report read back says the same of the run, and that reading it is not a failure.
  const shown = await parity(['report'], { cwd: dir });
  assert.equal(shown.code, 0);
  const again = ending(shown.stdout);
  assert.deepEqual(again.slice(0, 3), end.slice(0, 3));
  assert.ok(again.includes('exit code of that run: 1 (behavioural changes); this command exits 0 unless --exit-code is given'), again.join('\n'));
  const repeated = await parity(['report', '--exit-code'], { cwd: dir });
  assert.equal(repeated.code, 1);
  assert.ok(ending(repeated.stdout).includes('exit code of that run: 1 (behavioural changes)'), repeated.stdout);

  // One line was asked for: the outcome, as above.
  const quiet = await parity(['report', '-q'], { cwd: dir });
  assert.equal(quiet.stdout, `  ${end[0]}\n`);
});

test('a run with one rule broken says its exit code once, on the policy line', async () => {
  const baseline = await shop();
  const candidate = await shop('candidate');
  const dir = example();
  const run = await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url], { cwd: dir });
  assert.equal(run.code, 1, run.all);
  const end = ending(run.stdout);
  assert.deepEqual(end.slice(0, 2), ['✗ Behaviour changed in 20 of 89 scenarios', 'policy: 20 scenarios with behavioural changes → exit 1']);
  assert.equal((run.stdout.match(/exit 1|exits 1|exit code/g) ?? []).length, 1, run.stdout);
  // Shown again, the line is about the run that wrote the report.
  const shown = await parity(['report'], { cwd: dir });
  assert.ok(ending(shown.stdout).includes('exit code of that run: 1 (behavioural changes); this command exits 0 unless --exit-code is given'), shown.stdout);
});

test('a cancelled run: "nothing was verified" is exit 4 on its own, cancelled is 130, and the run says 130', { skip: process.platform === 'win32' }, async () => {
  const [b, c] = [await serve(() => [200, { ok: true }], { delay: 3000 }), await serve(() => [200, { ok: true }], { delay: 3000 })];
  const dir = scratch({
    'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${b}" }\n  candidate: { url: "${c}" }\nsources:\n  - requests:\n      - { name: Slow, path: /slow }\n`,
  });
  const run = await parity(['compare'], { cwd: dir, signal: { name: 'SIGINT', after: 500 } });
  assert.equal(run.code, 130, run.all);
  assert.deepEqual(ending(run.stdout), [
    '✗ Run cancelled',
    'policy: no scenario produced a comparison — nothing was verified → exit 4',
    'policy: the run was cancelled before it finished → exit 130',
    'exit code of this run: 130 (cancelled)',
  ]);
});

test('a run stopped by its credentials: the policy line -q prints is the one that decided the exit code', async () => {
  const guarded = () => serve((method, pathname) => (pathname === '/orders' ? [401, { error: 'unauthorized' }] : undefined));
  const [b, c] = [await guarded(), await guarded()];
  const dir = scratch({
    'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${b}", auth: { bearer: wrong-token-0001 } }\n  candidate: { url: "${c}", auth: { bearer: wrong-token-0001 } }\nsources:\n  - requests:\n      - { name: Orders, path: /orders, credentials: true }\n`,
  });
  const run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 2, run.all);
  const end = ending(run.stdout);
  assert.match(end[1], /^policy: no scenario produced a comparison — nothing was verified → exit 4$/);
  assert.match(end[2], /^policy: .*credentials.* → exit 2$/);
  assert.ok(end.includes('exit code of this run: 2 (environment errors)'), end.join('\n'));
  const quiet = await parity(['compare', '-q'], { cwd: dir });
  assert.equal(quiet.code, 2);
  const said = lines(quiet.stdout).filter(Boolean);
  assert.equal(said.length, 2, quiet.stdout);
  assert.match(said[1], /^ {4}policy: .*credentials.* → exit 2$/);
});

// ───────────────────────────── the lines under a changed scenario ─────────────────────────────

/** The bundled example compared with its candidate, once: the default output, the verbose output and the report. */
let exampleRun;
async function comparedExample() {
  exampleRun ??= (async () => {
    const baseline = await shop();
    const candidate = await shop('candidate');
    const dir = example();
    const run = await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url], { cwd: dir });
    assert.equal(run.code, 1, run.all);
    const verbose = await parity(['report', '--verbose'], { cwd: dir });
    assert.equal(verbose.code, 0, verbose.all);
    return { dir, run, verbose, report: readReport(dir) };
  })();
  return exampleRun;
}
/** The header of the scenario's block and the lines under it. */
function block(stdout, name) {
  const all = lines(stdout);
  const at = all.findIndex((line) => /^ {2}\S /.test(line) && line.slice(4).startsWith(`${name}  `));
  assert.ok(at >= 0, `no block for ${name} in\n${stdout}`);
  const rest = all.slice(at + 1);
  const end = rest.findIndex((line) => !line.startsWith('      '));
  return [all[at].trim(), ...rest.slice(0, end < 0 ? rest.length : end).map((line) => line.trim())];
}

test('steps: the number in a scenario\'s header and the numbers under it count the steps the report holds', async () => {
  const { run, verbose, report } = await comparedExample();
  const scenario = (name) => report.scenarios.find((s) => s.name === name);
  for (const out of [run.stdout, verbose.stdout]) {
    // One step differs: it is named on the scenario's own line, with how many there are.
    const discount = block(out, 'POST /orders/{id}/discount · valid request');
    assert.match(discount[0], /openapi · step 4 of 5 · GET \/orders\/ord_\w+( · \d+ms)?$/);
    assert.equal(scenario('POST /orders/{id}/discount · valid request').steps.length, 5);
    assert.ok(scenario('POST /orders/{id}/discount · valid request').steps[3].differences.length > 0);
    const cancelled = block(out, 'DELETE /orders/{id} · valid request');
    assert.match(cancelled[0], /openapi · step 3 of 3 · DELETE \/orders\/ord_\w+( · \d+ms)?$/);
    // Several differ: the header says how many steps there are, and each is numbered among them.
    const payment = block(out, 'Payment retried with the same idempotency key');
    assert.match(payment[0], /workflow · 5 steps( · \d+ms)?$/);
    assert.equal(scenario('Payment retried with the same idempotency key').steps.length, 5);
    assert.deepEqual(
      payment.filter((line) => line.startsWith('step ')).map((line) => line.replace(/ord_\w+/, 'ord_N')),
      ['step 1 · Create a customer · POST /customers', 'step 4 · Retry with the same key · POST /payments', "step 5 · List the order's payments · GET /orders/ord_N/payments"],
    );
    // Every "step N of M" there is: M steps in the report, and the Nth holds the differences.
    for (const line of lines(out).filter((l) => /^ {2}✗ /.test(l) && / · step \d+ of \d+ · /.test(l))) {
      const [, name, at, of] = /^ {2}✗ (.+?) {2}\w+ · step (\d+) of (\d+) · /.exec(line);
      assert.equal(scenario(name).steps.length, Number(of), line);
      assert.ok(scenario(name).steps[Number(at) - 1].differences.length > 0, line);
    }
  }
});

test('steps: a step that is named after its request is printed once, with the address that was sent', async () => {
  const { run, verbose } = await comparedExample();
  for (const out of [run.stdout, verbose.stdout]) {
    assert.ok(!out.includes('{{'), 'no variable is printed as it was written');
    assert.ok(!/POST \/customers · POST \/customers/.test(out), out);
    const created = block(out, 'POST /customers · valid request, seeded sample 1');
    assert.match(created[0], /openapi · 2 steps( · \d+ms)?$/);
    // What was created is read back, and shows the same: both steps are named, and the difference is printed once.
    assert.deepEqual(created.slice(1, 3).map((line) => line.replace(/cus_\w+/, 'cus_N')), ['step 1 · POST /customers, and the same in step 2 · GET /customers/cus_N', '- `$.phone` is null in the baseline but absent from the candidate.']);
  }
});

test('notes: what holds for many changed scenarios is said once, with their number; --verbose says it under each', async () => {
  const { run, verbose, report } = await comparedExample();
  const changed = report.scenarios.filter((s) => s.outcome === 'changed');
  const unchecked = changed.filter((s) => s.noise_check === 'not_run_mutating').length;
  const unread = changed.filter((s) => s.state_verified === false).length;
  assert.ok(unchecked >= 10 && unread >= 2, `${unchecked} ${unread}`);
  const count = (text, pattern) => (text.match(pattern) ?? []).length;
  assert.equal(count(run.stdout, /nondeterminism/g), 1, run.stdout);
  const said = run.stdout.replace(/\s+/g, ' ');
  assert.ok(said.includes(` ${unchecked} of the 20 changed scenarios were not checked for nondeterminism: they make mutating requests (set \`execution.replay_mutating\` to check them) `), run.stdout);
  assert.equal(count(run.stdout, /state back/g), 1, run.stdout);
  assert.ok(said.includes(` ${unread} of the 20 changed scenarios never read state back after their last mutation `), run.stdout);
  // In full: under each scenario it holds for.
  assert.equal(count(verbose.stdout, /Not checked for nondeterminism: the scenario makes mutating requests/g), unchecked);
  assert.equal(count(verbose.stdout, /note: this scenario never reads state back after its last mutation/g), unread);
});

// ───────────────────────────── one regression, said once ─────────────────────────────

/** `[3]` → `[*]`: a difference in every element of a list is one difference. */
const general = (text) => text.replace(/\[\d+\]/g, '[*]');
/** What is printed with its line breaks and indentation taken out. */
const flat = (text) => text.replace(/\s+/g, ' ');
/** Whether the default output names the scenario: on a line of its own, or among the others that show the same. */
function named(stdout, scenario) {
  if (lines(stdout).some((line) => /^ {2}\S /.test(line) && line.slice(4).startsWith(`${scenario.name}  `))) return true;
  const operation = scenario.source.operation;
  if (!operation) return false;
  const short = scenario.name.startsWith(`${operation} · `) ? scenario.name.slice(operation.length + 3) : scenario.name;
  return [...flat(stdout).matchAll(/…and \d+ more scenarios? of (.+?) with the same differences?: (.*?)(?= [✗?!–] | \d+ scenarios? · )/g)]
    .some(([, of, names]) => of === operation && names.split('; ').includes(short));
}

test('economy: scenarios of one operation that show the same differences are printed once, and every one of them is still named', async () => {
  const { run, verbose, report } = await comparedExample();
  const changed = report.scenarios.filter((s) => s.outcome === 'changed');
  assert.equal(changed.length, 20);
  for (const scenario of changed) assert.ok(named(run.stdout, scenario), `${scenario.name} is not named in\n${run.stdout}`);
  // Five generated scenarios of GET /products and one written by hand show the one added field.
  const products = block(run.stdout, 'GET /products · valid request');
  assert.equal(products[1], '+ `$.items[*].currency` was added ("EUR"). ×5');
  assert.equal(
    products.slice(2).join(' '),
    '…and 5 more scenarios of GET /products with the same difference: valid request with every optional parameter; valid request, seeded sample 1; query parameter `limit` at its maximum (100); query parameter `limit` at its minimum (1); Books, first two',
  );
  assert.equal((run.stdout.match(/currency` was added \("EUR"\)/g) ?? []).length, 2, 'once for the list, once for the one product');
  const deleted = block(run.stdout, 'DELETE /orders/{id} · valid request');
  assert.ok(deleted.join(' ').endsWith('…and 1 more scenario of DELETE /orders/{id} with the same differences: valid request, seeded sample 1'), deleted.join('\n'));
  // Nothing distinct is lost: every difference of every changed scenario is in what is printed.
  const said = flat(run.stdout);
  for (const scenario of changed) {
    for (const difference of scenario.steps.flatMap((step) => step.differences)) {
      const message = flat(difference.message);
      assert.ok(said.includes(message) || said.includes(general(message)), `${scenario.name}: ${message}`);
    }
  }
  // Scenarios that only resemble each other are not put together: another operation, another value.
  assert.ok(lines(run.stdout).some((line) => line.startsWith('  ✗ Customer without a phone number  ')));
  assert.ok(lines(run.stdout).some((line) => line.startsWith('  ✗ Invoice totals  ')));
  // Little more than half of what it was (154 lines), with nothing left out.
  assert.ok(lines(run.stdout).length <= 90, `${lines(run.stdout).length} lines`);

  // In full: every scenario has its own block.
  assert.equal(lines(verbose.stdout).filter((line) => line.startsWith('  ✗ ') && !line.startsWith('  ✗ Behaviour')).length, 20);
  assert.ok(!/more scenarios? of/.test(verbose.stdout));
});

test('economy: twenty scenarios that show one regression show it once', async () => {
  // An API that validates what it is given: the baseline refuses with 422, the candidate with 400.
  const valid = (body) => body && typeof body.title === 'string' && body.title.length >= 1 && body.title.length <= 40
    && ['low', 'normal', 'high'].includes(body.priority)
    && typeof body.estimate === 'number' && body.estimate >= 0 && body.estimate <= 100
    && Number.isInteger(body.points) && body.points >= 1 && body.points <= 13
    && typeof body.done === 'boolean'
    && (body.assignee === undefined || (typeof body.assignee === 'string' && body.assignee.length >= 2));
  const api = (refusal) => serve((method, pathname, body) => {
    if (method !== 'POST' || pathname !== '/tasks') return undefined;
    return valid(body) ? [201, { title: body.title, accepted: true }] : [refusal, { error: 'invalid task' }];
  });
  const [b, c] = [await api(422), await api(400)];
  const string = (extra = {}) => ({ type: 'string', ...extra });
  const description = {
    openapi: '3.0.3',
    info: { title: 'tasks', version: '1' },
    paths: {
      '/tasks': {
        post: {
          requestBody: { required: true, content: { 'application/json': { schema: {
            type: 'object',
            required: ['title', 'priority', 'estimate', 'points', 'done'],
            properties: {
              title: string({ minLength: 1, maxLength: 40 }),
              priority: string({ enum: ['low', 'normal', 'high'] }),
              estimate: { type: 'number', minimum: 0, maximum: 100 },
              points: { type: 'integer', minimum: 1, maximum: 13 },
              done: { type: 'boolean' },
              assignee: string({ minLength: 2 }),
            },
          } } } },
          responses: {
            201: { description: 'created', content: { 'application/json': { schema: { type: 'object', properties: { title: string(), accepted: { type: 'boolean' } } } } } },
            422: { description: 'invalid', content: { 'application/json': { schema: { type: 'object' } } } },
          },
        },
      },
    },
  };
  const dir = scratch({
    'openapi.json': JSON.stringify(description),
    'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${b}" }\n  candidate: { url: "${c}" }\nsources:\n  - openapi: ./openapi.json\n`,
  });
  const run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 1, run.all);
  const report = readReport(dir);
  const changed = report.scenarios.filter((s) => s.outcome === 'changed');
  assert.ok(changed.length >= 12, `${changed.length} scenarios changed: ${run.stdout}`);
  for (const scenario of changed) {
    assert.deepEqual(scenario.steps.flatMap((step) => step.differences.map((d) => d.message)), ['Status changed from 422 Unprocessable Content to 400 Bad Request.'], scenario.name);
    assert.ok(named(run.stdout, scenario), `${scenario.name} is not named in\n${run.stdout}`);
  }
  assert.equal((run.stdout.match(/Status changed from 422/g) ?? []).length, 1, run.stdout);
  assert.ok(flat(run.stdout).includes(`…and ${changed.length - 1} more scenarios of POST /tasks with the same difference: `), run.stdout);
  assert.equal(lines(run.stdout).filter((line) => line.startsWith('  ✗ ') && !line.startsWith('  ✗ Behaviour')).length, 1);
  // What is said of all of them is said once as well.
  assert.equal((run.stdout.match(/nondeterminism/g) ?? []).length, 1, run.stdout);
  // In full, each has its block.
  const verbose = await parity(['report', '--verbose'], { cwd: dir });
  assert.equal((verbose.stdout.match(/Status changed from 422/g) ?? []).length, changed.length);
});
