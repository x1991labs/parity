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
  const at = all.findIndex((line) => /^ {2}\S /.test(line) && (line.slice(4) === name || line.slice(4).startsWith(`${name}  `)));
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

// F93 (the notes that were repeated under 13 and 5 scenarios), cli-step-labels-inconsistent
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

// ───────────────────────────── how a run ends ─────────────────────────────

/** The lines from the counts line to the end, without the empty ones at the very end. */
function fromCounts(stdout) {
  const all = lines(stdout);
  const at = all.findLastIndex((line) => /^ {2}\d+ scenarios? {2}· /.test(line) || /^ {2}\d+ scenarios?$/.test(line));
  assert.ok(at >= 0, stdout);
  return all.slice(at).join('\n').trimEnd().split('\n');
}
const LABELLED = /^ {2}(unchanged|equivalence|verified correspondence|starting state|credentials|identity|approved rules): /;

test('ending: counts, verdict, policy, the report and what to do next, and nothing that asks nothing of the reader', async () => {
  const { run, verbose, report } = await comparedExample();
  const unchecked = report.scenarios.filter((s) => s.outcome === 'changed' && s.noise_check === 'not_run_mutating').length;
  assert.deepEqual(fromCounts(run.stdout), [
    '  89 scenarios  ·  67 unchanged  ·  20 changed  ·  2 inconclusive',
    `  ${unchecked} of the 20 changed scenarios were not checked for nondeterminism: they make mutating requests (set`,
    '  `execution.replay_mutating` to check them)',
    '  2 of the 20 changed scenarios never read state back after their last mutation',
    '',
    '  ✗ Behaviour changed in 20 of 89 scenarios',
    '    policy: 20 scenarios with behavioural changes → exit 1',
    '    warning: 2 scenarios were inconclusive',
    '',
    '  report   .parity/report.json',
    '  view     parity report --open',
    '  next     view shows each difference with both answers. A change that is intended is reported until',
    '           the baseline has it too, or its path is ignored (`compare.ignore` on its source or step in',
    '           parity.yaml).',
  ]);
  assert.ok(!lines(run.stdout).some((line) => LABELLED.test(line)), run.stdout);
  // The bundled example, start to finish: 82 lines, little more than half of the 154 it took.
  assert.ok(run.stdout.trimEnd().split('\n').length <= 82, `${run.stdout.trimEnd().split('\n').length} lines`);

  // All of it is still there for whoever asks.
  const full = flat(verbose.stdout);
  for (const line of [
    'unchanged: 19 on a successful response · 31 on an expected error · 17 on an edge-case error (validity not settled)',
    'equivalence: 58 observed equal · 9 on verified correspondence · 0 under approved rules',
    'verified correspondence: 36 identifiers issued to each environment by the same request of a scenario',
    'starting state: the same on the configured probes (state they do not read was not compared)',
    'credentials: accepted by both environments (6 requests before the run)',
  ]) assert.ok(full.includes(line), `${line}\n${verbose.stdout}`);
  // The differences counted are the ones of the scenarios that changed, as the blocks above show them.
  const differences = report.scenarios.filter((s) => s.outcome === 'changed').flatMap((s) => s.steps.flatMap((step) => step.differences)).length;
  assert.match(verbose.stdout, new RegExp(`^ {2}${differences} differences in the changed scenarios · ${report.summary.requests} requests · [\\d.]+s · seed 42$`, 'm'));
  assert.equal(report.summary.equivalence.verified, 9, 'the report holds what the lines said');
});

test('ending: a pass ends on two lines and the next step; what weakens a pass is still said', async () => {
  const [b, c] = [await shop(), await shop()];
  const dir = example();
  const run = await parity(['compare', '--baseline', b.url, '--candidate', c.url], { cwd: dir });
  assert.equal(run.code, 0, run.all);
  assert.deepEqual(fromCounts(run.stdout), [
    '  89 scenarios  ·  87 unchanged  ·  2 inconclusive',
    '',
    '  ✓ No behavioural changes; 2 inconclusive',
    '    warning: 2 scenarios were inconclusive',
    '',
    '  report   .parity/report.json',
    '  view     parity report --open',
    '  next     the 2 inconclusive scenarios differ only where the baseline differs from itself between two',
    '           runs: ignore the fields named above where they vary (`compare.ignore` on that source,',
    '           request or step in parity.yaml) and run again.',
  ]);

  // Without a `state` section nothing shows that the two started alike: said, in the line that is about it.
  const file = path.join(dir, 'parity.yaml');
  const text = readFileSync(file, 'utf8');
  writeFileSync(file, text.slice(0, text.indexOf('state:\n')) + text.slice(text.indexOf('sources:\n')));
  const [b2, c2] = [await shop(), await shop()];
  const unverified = await parity(['compare', '--baseline', b2.url, '--candidate', c2.url], { cwd: dir });
  assert.equal(unverified.code, 0, unverified.all);
  assert.deepEqual(fromCounts(unverified.stdout).filter((line) => LABELLED.test(line)), [
    '  starting state: not verified (scenarios change state; nothing resets, seeds or checks it)',
  ]);
});

test('ending: after inconclusive scenarios, the one command that resolves most of them', async () => {
  // Two orders whose recorded time differs by a second between the environments, and one request that matches.
  const T0 = Date.parse('2026-11-01T10:00:00.000Z');
  const api = (ahead) => serve((method, pathname) => {
    if (/^\/orders\/\d+$/.test(pathname)) return [200, { number: Number(pathname.split('/')[2]), created_at: new Date(T0 + ahead).toISOString() }];
    return pathname === '/health' ? [200, { ok: true }] : undefined;
  });
  const [b, c] = [await api(0), await api(1000)];
  const dir = scratch({
    'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${b}" }\n  candidate: { url: "${c}" }\nsources:\n  - requests: ./requests.yaml\n`,
    'requests.yaml': 'requests:\n  - { name: first order, path: /orders/42 }\n  - { name: second order, path: /orders/43 }\n  - { name: health, path: /health }\n',
  });
  const run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 0, run.all);
  const report = readReport(dir);
  assert.equal(report.scenarios.filter((s) => s.reason_code === 'rule_needed').length, 2);
  const end = fromCounts(run.stdout).join('\n');
  assert.match(flat(end), new RegExp(`next the 2 inconclusive scenarios differ in a value that differs between any two environments \\(a clock, a secret, a recorded time\\): \`parity rules\` shows the ${report.suggestions.length === 1 ? 'rule' : `${report.suggestions.length} rules`} proposed for them, each with what it could hide\\.$`));
  // The command it names is one that works here.
  const rules = await parity(['rules'], { cwd: dir });
  assert.equal(rules.code, 0, rules.all);
});

test('ending: one difference is "1 difference", and changes the policy lets through are not under a tick', async () => {
  const api = (price) => serve((method, pathname) => (pathname === '/item' ? [200, { sku: 'a', price }] : pathname === '/ok' ? [200, { ok: true }] : undefined));
  const [b, c] = [await api(1), await api(2)];
  const dir = scratch({
    'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${b}" }\n  candidate: { url: "${c}" }\nsources:\n  - requests:\n      - { name: item, path: /item }\n      - { name: fine, path: /ok }\n`,
  });
  const run = await parity(['compare', '--verbose'], { cwd: dir });
  assert.equal(run.code, 1, run.all);
  assert.match(run.stdout, /^ {2}1 difference in the changed scenario · \d+ requests · [\d.]+s · seed \d+$/m);
  const let_through = await parity(['compare', '--policy', 'unexpected_changes=warn'], { cwd: dir });
  assert.equal(let_through.code, 0, let_through.all);
  assert.deepEqual(ending(let_through.stdout), ['! Behaviour changed in 1 of 2 scenarios', 'warning: 1 scenario with behavioural changes']);
  assert.ok(!/✓/.test(let_through.stdout), let_through.stdout);
  const quiet = await parity(['compare', '-q', '--policy', 'unexpected_changes=warn'], { cwd: dir });
  assert.equal(quiet.stdout, '  ! Behaviour changed in 1 of 2 scenarios\n');
});

// ───────────────────────────── the same mark in both views ─────────────────────────────

test('verbose: a scenario that matched only on an error response is not under a tick', async () => {
  const api = () => serve((method, pathname) => {
    if (pathname === '/items') return [200, { items: [{ sku: 'a' }] }];
    if (pathname === '/broken') return [400, { error: 'bad request' }];
    if (pathname === '/moved') return [404, { error: 'not found' }];
    return undefined;
  });
  const [b, c] = [await api(), await api()];
  const dir = scratch({
    'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${b}" }\n  candidate: { url: "${c}" }\nsources:\n  - requests:\n      - { name: list items, path: /items }\n      - { name: broken filter, path: /broken }\n      - { name: moved away, path: /moved }\n      - { name: gone as expected, path: /moved, expect: { status: 404 } }\n`,
  });
  const run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 0, run.all);
  assert.match(run.stdout, /^ {2}! 2 scenarios matched only on an error response — not exercised$/m);
  for (const shown of [await parity(['report', '--verbose'], { cwd: dir }), await parity(['compare', '--verbose'], { cwd: dir })]) {
    const marked = (name) => lines(shown.stdout).filter((line) => /^ {2}\S /.test(line) && line.slice(4).startsWith(name));
    // What matched on what it was meant to check has its tick: an answer, and an error its step expects.
    assert.deepEqual(marked('list items'), ['  ✓ list items']);
    assert.deepEqual(marked('gone as expected'), ['  ✓ gone as expected']);
    // What matched on an error nobody expected is marked as the normal output marks it.
    assert.deepEqual(marked('broken filter'), ['  ! broken filter  400 / 400 · not exercised']);
    assert.deepEqual(marked('moved away'), ['  ! moved away  404 / 404 · not exercised']);
    assert.equal(lines(shown.stdout).filter((line) => line.startsWith('  ✓ ')).length, 3, 'two scenarios and the outcome');
  }
});

// F93 (inconclusive scenarios were not grouped by reason)
test('inconclusive scenarios that give one reason are listed once, with their number and the first of their names', async () => {
  // Four orders whose recorded time differs by a second between the environments, and one request that varies by itself.
  const T0 = Date.parse('2026-11-01T10:00:00.000Z');
  let served = 0;
  const api = (ahead) => serve((method, pathname) => {
    if (/^\/orders\/\d+$/.test(pathname)) return [200, { number: Number(pathname.split('/')[2]), created_at: new Date(T0 + ahead).toISOString() }];
    if (pathname === '/health') return [200, { ok: true, served: (served += 1) }];
    return pathname === '/items' ? [200, { items: [{ sku: 'a' }] }] : undefined;
  });
  const [b, c] = [await api(0), await api(1000)];
  const dir = scratch({
    'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${b}" }\n  candidate: { url: "${c}" }\nsources:\n  - requests: ./requests.yaml\n`,
    'requests.yaml': `requests:\n${[41, 42, 43, 44].map((n) => `  - { name: order ${n}, path: /orders/${n} }`).join('\n')}\n  - { name: health, path: /health }\n  - { name: items, path: /items }\n`,
  });
  const run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 0, run.all);
  const report = readReport(dir);
  const waiting = report.scenarios.filter((s) => s.reason_code === 'rule_needed');
  assert.equal(waiting.length, 4);
  assert.equal(new Set(waiting.map((s) => s.reason)).size, 1, 'the four give one reason');
  const group = block(run.stdout, '4 scenarios inconclusive');
  assert.equal(group[0], '? 4 scenarios inconclusive');
  assert.equal(group.slice(1, -1).join(' '), waiting[0].reason);
  assert.equal(group.at(-1), 'order 41; order 42; order 43; and 1 more (--verbose names them)');
  assert.equal((run.stdout.match(/The two answers differ at/g) ?? []).length, 1, run.stdout);
  // A scenario with a reason of its own is listed by name, as before.
  const alone = block(run.stdout, 'health');
  assert.equal(alone[0], '? health');
  assert.match(alone.slice(1).join(' '), /^Every difference also appears between two runs of the baseline/);
  // In full, every one of them is named.
  const verbose = await parity(['report', '--verbose'], { cwd: dir });
  assert.equal(block(verbose.stdout, '4 scenarios inconclusive').at(-1), 'order 41; order 42; order 43; order 44');
});
