// End-to-end tests: the real `parity` binary against two in-process instances
// of the Shop API example. Run with `npm run test:e2e` after `cargo build`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, cpSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createShop, CHANGES } from '../../examples/shop-api/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const EXAMPLE = path.join(ROOT, 'examples/shop-api');
const BIN = process.env.PARITY_BIN || path.join(ROOT, 'target/debug/parity');

const servers = [];
async function shop(options) {
  const instance = createShop(options);
  const log = [];
  instance.server.on('request', (req) => log.push(`${req.method} ${req.url}`));
  await new Promise((resolve) => instance.server.listen(0, '127.0.0.1', resolve));
  servers.push(instance.server);
  return { url: `http://127.0.0.1:${instance.server.address().port}`, log };
}

/** Runs the CLI without blocking the event loop (the servers live in this process). */
function parity(args, { cwd, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(BIN, args, { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1', ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/** A scratch copy of the example project. */
function workspace() {
  const dir = mkdtempSync(path.join(tmpdir(), 'parity-e2e-'));
  cpSync(EXAMPLE, dir, { recursive: true, filter: (src) => !src.includes('.parity') });
  return dir;
}

/** The example project without its `state` section, for tests about something else. */
function workspaceWithoutState() {
  const dir = workspace();
  const file = path.join(dir, 'parity.yaml');
  const text = readFileSync(file, 'utf8');
  const start = text.indexOf('state:\n');
  const end = text.indexOf('sources:\n');
  assert.ok(start > 0 && end > start, 'the example configuration has a state section before its sources');
  writeFileSync(file, text.slice(0, start) + text.slice(end));
  return dir;
}

function scratch(files) {
  const dir = mkdtempSync(path.join(tmpdir(), 'parity-e2e-'));
  for (const [name, contents] of Object.entries(files)) writeFileSync(path.join(dir, name), contents);
  return dir;
}

const readReport = (dir) => JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8'));
const byId = (report, id) => {
  const scenario = report.scenarios.find((s) => s.id === id);
  assert.ok(scenario, `scenario ${id} not in report; have ${report.scenarios.map((s) => s.id).slice(0, 200).join(', ')}`);
  return scenario;
};
const diffs = (scenario) => scenario.steps.flatMap((step) => step.differences.map((d) => ({ step: step.id, ...d })));

let baseline;
let candidate;
before(async () => {
  assert.ok(existsSync(BIN), `parity binary not found at ${BIN}; run \`cargo build\` first`);
  baseline = await shop({ variant: 'baseline' });
  candidate = await shop({ variant: 'candidate' });
});
after(() => servers.forEach((s) => s.close()));

test('the example run finds every seeded regression and nothing spurious', async () => {
  const dir = workspace();
  const run = await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url, '--baseline-revision', 'a'.repeat(40), '--candidate-revision', 'b'.repeat(40)], { cwd: dir });
  assert.equal(run.code, 1, run.stdout + run.stderr);
  const report = readReport(dir);
  assert.equal(report.schema, 'parity.report/v1');
  assert.equal(report.policy.verdict, 'fail');
  assert.equal(report.run.baseline.revision, 'a'.repeat(40));
  assert.equal(report.run.candidate.revision, 'b'.repeat(40));
  assert.match(report.run.config_fingerprint, /^sha256:[0-9a-f]{64}$/);

  // price_as_string — changed response field
  const product = diffs(byId(report, 'openapi:GET /products/{sku}#valid'));
  assert.ok(product.some((d) => d.kind === 'type_changed' && d.path === '$.price'));
  // product_currency — the intentional change is reported too; classifying it is a human decision
  assert.ok(product.some((d) => d.kind === 'field_added' && d.path === '$.currency'));

  // cancel_returns_200 — changed status code
  const cancel = diffs(byId(report, 'workflow:order-cancel'));
  assert.ok(cancel.some((d) => d.kind === 'status_changed' && d.baseline === 204 && d.candidate === 200));

  // omit_null_phone — null versus missing
  const profile = diffs(byId(report, 'workflow:customer-profile'));
  const phone = profile.find((d) => d.kind === 'null_vs_missing' && d.path === '$.phone' && d.step === 'read');
  assert.ok(phone);
  assert.equal(phone.baseline, null);
  assert.ok(!('candidate' in phone), 'missing must be absent from the report, not null');

  // accept_zero_quantity — changed validation
  const zero = diffs(byId(report, 'openapi:POST /orders#numeric_boundary:body.items[0].quantity=below_minimum'));
  assert.ok(zero.some((d) => d.kind === 'status_changed' && d.baseline === 422 && d.candidate === 201));

  // float_tax — numeric precision
  const invoice = diffs(byId(report, 'workflow:invoice'));
  assert.deepEqual(invoice.map((d) => d.path), ['$.tax']);
  assert.ok(Math.abs(invoice[0].delta) < 0.01);

  // duplicate_payments — the retry creates a second payment
  const payments = byId(report, 'workflow:payment-idempotency');
  const listed = payments.steps.find((s) => s.id === 'list_payments').differences;
  assert.ok(listed.some((d) => d.kind === 'element_added' && d.path === '$.items[1]'));
  assert.ok(listed.some((d) => d.path === '$.total_captured' && d.delta === 129));
  assert.ok(listed.some((d) => d.kind === 'assertion_diverged'));

  // discount_not_persisted — identical responses, divergent state
  const lifecycle = byId(report, 'workflow:order-lifecycle');
  assert.equal(lifecycle.steps.find((s) => s.id === 'apply_discount').differences.length, 0, 'the discount responses themselves are identical');
  const readBack = lifecycle.steps.find((s) => s.id === 'read_order').differences;
  assert.ok(readBack.some((d) => d.path === '$.total' && d.kind === 'value_changed'));
  assert.ok(readBack.some((d) => d.path === '$.discount'));
  assert.equal(lifecycle.state_verified, true);

  // random_ids — generated identifiers differ in every response, and must never be reported
  for (const scenario of report.scenarios.filter((s) => s.source.kind === 'workflow')) {
    const idNoise = diffs(scenario).filter((d) => /(^|\.)(id|customer_id|order_id)$/.test(d.path) && d.step !== 'retry');
    assert.deepEqual(idNoise, [], `${scenario.id} reported generated identifiers as differences`);
  }
  assert.notEqual(lifecycle.steps[0].extracted.baseline.customer_id, lifecycle.steps[0].extracted.candidate.customer_id);

  // Nondeterministic endpoints are inconclusive, never "changed"
  for (const id of ['openapi:GET /health#valid', 'openapi:GET /recommendations#valid']) {
    const scenario = byId(report, id);
    assert.equal(scenario.outcome, 'inconclusive', id);
    assert.equal(scenario.reason_code, 'nondeterministic');
    assert.ok(diffs(scenario).every((d) => d.nondeterministic));
  }

  // Counters add up, and unchanged scenarios really are the majority.
  const s = report.summary;
  assert.equal(s.total, s.unchanged + s.changed + s.errors + s.inconclusive + s.skipped);
  assert.equal(s.errors, 0);
  assert.ok(s.unchanged > s.changed);
  assert.match(run.stdout, /Behaviour changed in \d+ of \d+ scenarios/);
});

test('each environment keeps its own variables: candidate identifiers never reach the baseline', async () => {
  const b = await shop({ variant: 'baseline' });
  const c = await shop({ variant: 'candidate' });
  const dir = workspace();
  await parity(['compare', '--baseline', b.url, '--candidate', c.url], { cwd: dir });
  const randomId = /_(?=[0-9a-f]*[a-f])[0-9a-f]{10}\b/; // candidate ids are 10 hex chars; baseline ids are sequential numbers
  assert.ok(c.log.some((line) => randomId.test(line)), 'sanity: the candidate did receive its own identifiers');
  assert.deepEqual(b.log.filter((line) => randomId.test(line)), []);
  assert.ok(b.log.some((line) => /\/orders\/ord_\d+$/.test(line)));
  assert.deepEqual(c.log.filter((line) => /_(1\d{3})\b/.test(line)), [], 'baseline identifiers leaked into the candidate');
});

test('two identical versions produce no changes and exit 0', async () => {
  const [one, other] = [await shop({ variant: 'baseline' }), await shop({ variant: 'baseline' })];
  const dir = workspace();
  const run = await parity(['compare', '--baseline', one.url, '--candidate', other.url], { cwd: dir });
  assert.equal(run.code, 0, run.stdout + run.stderr);
  const report = readReport(dir);
  assert.equal(report.summary.changed, 0);
  assert.equal(report.policy.verdict, 'pass');
});

test('every seeded difference is detected on its own', async (t) => {
  const expectations = {
    price_as_string: 'openapi:GET /products/{sku}#valid',
    cancel_returns_200: 'workflow:order-cancel',
    omit_null_phone: 'workflow:customer-profile',
    accept_zero_quantity: 'openapi:POST /orders#numeric_boundary:body.items[0].quantity=below_minimum',
    float_tax: 'workflow:invoice',
    duplicate_payments: 'workflow:payment-idempotency',
    discount_not_persisted: 'workflow:order-lifecycle',
    product_currency: 'openapi:GET /products#valid',
  };
  assert.deepEqual(Object.keys(expectations).sort(), Object.keys(CHANGES).filter((k) => k !== 'random_ids').sort());
  for (const [flag, scenarioId] of Object.entries(expectations)) {
    await t.test(flag, async () => {
      const [reference, variant] = [await shop({ variant: 'baseline' }), await shop({ variant: 'baseline', flags: [flag] })];
      const dir = workspace();
      const run = await parity(['compare', '--baseline', reference.url, '--candidate', variant.url], { cwd: dir });
      assert.equal(run.code, 1, `${flag} was not detected\n${run.stdout}`);
      const report = readReport(dir);
      assert.equal(byId(report, scenarioId).outcome, 'changed');
      // Precision: one seeded difference must not light up unrelated scenarios.
      assert.ok(report.summary.changed <= 8, `${flag} changed ${report.summary.changed} scenarios`);
    });
  }
  await t.test('random_ids alone is not a behavioural change', async () => {
    const [reference, variant] = [await shop({ variant: 'baseline' }), await shop({ variant: 'baseline', flags: ['random_ids'] })];
    const dir = workspace();
    const run = await parity(['compare', '--baseline', reference.url, '--candidate', variant.url, '--filter', 'workflow:*'], { cwd: dir });
    assert.equal(run.code, 0, run.stdout);
  });
});

test('numeric tolerances absorb precision differences when configured', async () => {
  const variant = await shop({ variant: 'baseline', flags: ['float_tax'] });
  const baseline = await shop({ variant: 'baseline' });
  const dir = workspace();
  const config = readFileSync(path.join(dir, 'parity.yaml'), 'utf8').replace('comparison:\n', 'comparison:\n  tolerances:\n    - path: $.tax\n      absolute: 0.01\n');
  writeFileSync(path.join(dir, 'parity.yaml'), config);
  const run = await parity(['compare', '--baseline', baseline.url, '--candidate', variant.url, '--filter', 'workflow:invoice'], { cwd: dir });
  assert.equal(run.code, 0, run.stdout);
});

test('an unreachable environment is an environment error, not a behavioural change', async () => {
  const dir = workspaceWithoutState();
  const dead = 'http://127.0.0.1:9'; // discard port: nothing listens
  const run = await parity(['compare', '--baseline', baseline.url, '--candidate', dead, '--filter', 'openapi:GET *'], { cwd: dir });
  assert.equal(run.code, 2, run.stdout + run.stderr);
  const report = readReport(dir);
  assert.equal(report.summary.changed, 0);
  assert.ok(report.summary.errors > 0);
  for (const scenario of report.scenarios) {
    assert.equal(scenario.outcome, 'error');
    assert.equal(scenario.reason_code, 'candidate_unreachable');
    assert.equal(diffs(scenario).length, 0);
  }
  assert.match(run.stdout, /infrastructure failure, not a\s+behavioural result/);

  // Policy decides whether that fails the build — but a run that compared nothing never passes silently.
  const warned = await parity(['compare', '--baseline', baseline.url, '--candidate', dead, '--filter', 'openapi:GET *', '--policy', 'environment_errors=warn'], { cwd: dir });
  assert.equal(warned.code, 4);
  const ignored = await parity(['compare', '--baseline', baseline.url, '--candidate', dead, '--filter', 'openapi:GET *', '--policy', 'environment_errors=ignore', '--policy', 'inconclusive=ignore'], { cwd: dir });
  assert.equal(ignored.code, 0);
});

test('timeouts are environment errors', async () => {
  const dir = scratch({
    'parity.yaml': `version: 1\nsources:\n  - requests:\n      - name: Slow endpoint\n        path: /slow\n        query: { ms: 3000 }\nexecution:\n  timeout_ms: 300\n`,
  });
  const run = await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url], { cwd: dir });
  assert.equal(run.code, 2, run.stdout + run.stderr);
  const [scenario] = readReport(dir).scenarios;
  assert.equal(scenario.outcome, 'error');
  assert.equal(scenario.reason_code, 'timeout');
});

test('authentication failures: rejected by both or by one is inconclusive unless the rejection is declared', async () => {
  let config = (b, c) => `version: 1
environments:
  baseline: { auth: { bearer: ${b} } }
  candidate: { auth: { bearer: ${c} } }
sources:
  - requests:
      - name: Admin statistics
        path: /admin/stats
        compare: { body: ignore }
`;
  // Credentials that both environments reject stop the run before any scenario, after one
  // request to each, and say which environment and what to check.
  let dir = scratch({ 'parity.yaml': config('wrong-token-000', 'wrong-token-000') });
  let run = await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url], { cwd: dir });
  let stopped = readReport(dir);
  assert.equal(run.code, 2, run.stdout);
  assert.deepEqual(stopped.preflight.rejected, ['baseline', 'candidate']);
  assert.match(stopped.preflight.message, /both environments reject the credentials \(asked: GET \/admin\/stats\)/);
  assert.equal(stopped.summary.requests, 2, 'one probe, two requests');
  assert.equal(stopped.scenarios[0].outcome, 'skipped');
  assert.equal(stopped.scenarios[0].reason_code, 'preflight_rejected');
  assert.match(run.stdout, /reject the credentials/);
  dir = scratch({ 'parity.yaml': config('demo-admin-token', 'wrong-token-000') });
  run = await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url], { cwd: dir });
  assert.equal(run.code, 2);
  assert.deepEqual(readReport(dir).preflight.rejected, ['candidate'], 'one environment is named');

  // With the check switched off, the run goes ahead and each scenario says what happened.
  config = ((plain) => (b, c) => `${plain(b, c)}execution: { preflight: false }\n`)(config);
  dir = scratch({ 'parity.yaml': config('wrong-token-000', 'wrong-token-000') });
  run = await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url], { cwd: dir });
  let [scenario] = readReport(dir).scenarios;
  assert.equal(scenario.outcome, 'inconclusive');
  assert.equal(scenario.reason_code, 'auth_rejected');
  assert.equal(run.code, 4, 'nothing was compared, so this must not pass');

  // Rejected by one environment only: almost always a credential that differs, so it is not
  // reported as a change in behaviour unless the rejection is declared as what is being tested.
  dir = scratch({ 'parity.yaml': config('demo-admin-token', 'wrong-token-000') });
  run = await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url], { cwd: dir });
  [scenario] = readReport(dir).scenarios;
  assert.equal(scenario.outcome, 'inconclusive');
  assert.equal(scenario.reason_code, 'credentials_rejected');
  assert.match(scenario.reason, /rejected by the candidate only \(401\)/);
  assert.equal(run.code, 4);

  dir = scratch({ 'parity.yaml': config('demo-admin-token', 'wrong-token-000').replace('compare: { body: ignore }', 'compare: { body: ignore }\n        expect: { status: 200 }') });
  run = await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url], { cwd: dir });
  [scenario] = readReport(dir).scenarios;
  assert.equal(scenario.outcome, 'changed', 'a declared expectation makes the rejection the behaviour under test');
  assert.ok(diffs(scenario).some((d) => d.kind === 'status_changed' && d.candidate === 401));
  assert.equal(run.code, 1);
});

test('secrets never reach reports or terminal output', async () => {
  const secret = 'tok_e2e_5up3r-s3cr3t-value';
  const b = await shop({ variant: 'baseline', adminToken: secret });
  const c = await shop({ variant: 'candidate', adminToken: secret });
  const dir = workspace();
  const outputs = [];
  const run = await parity(
    ['compare', '--baseline', b.url.replace('http://', 'http://user:url-password-1@'), '--candidate', c.url, '--verbose', '--html', 'out/report.html', '--junit', 'out/junit.xml', '--summary', 'out/summary.md', '--json'],
    { cwd: dir, env: { SHOP_ADMIN_TOKEN: secret } },
  );
  outputs.push(run.stdout, run.stderr);
  for (const file of ['.parity/report.json', 'out/report.html', 'out/junit.xml', 'out/summary.md']) outputs.push(readFileSync(path.join(dir, file), 'utf8'));
  const all = outputs.join('\n');
  assert.ok(!all.includes(secret), 'the bearer token leaked');
  assert.ok(!all.includes('url-password-1'), 'URL credentials leaked');
  assert.ok(!/sk_demo_[0-9a-f]{8}/.test(all), 'an api_key from a response body leaked');
  const report = readReport(dir);
  const stats = byId(report, 'request:admin-statistics');
  assert.equal(stats.outcome, 'unchanged', 'the token itself still worked');
  assert.equal(stats.steps[0].baseline.request.headers.authorization, '[REDACTED]');
  const created = byId(report, 'workflow:customer-profile').steps[0].candidate.response.body;
  assert.equal(created.api_key, '[REDACTED]');
  assert.equal(JSON.parse(run.stdout).run.id, report.run.id, '--json prints the same report to stdout');
});

test('malformed configuration fails fast with a location and exit code 3', async () => {
  let dir = scratch({ 'parity.yaml': 'version: 1\ncomparison:\n  ignor:\n    - $.a\n' });
  let run = await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url], { cwd: dir });
  assert.equal(run.code, 3);
  assert.match(run.stderr, /parity\.yaml:3:\d+: .*unknown field `ignor`/);

  dir = scratch({ 'parity.yaml': 'version: 1\nsources: [\n' });
  run = await parity(['validate'], { cwd: dir });
  assert.equal(run.code, 3);
  assert.match(run.stderr, /error:/);

  dir = scratch({});
  run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 3);
  assert.match(run.stderr, /parity init/);

  dir = scratch({ 'parity.yaml': 'version: 1\nenvironments:\n  baseline: { url: http://localhost:1, auth: { bearer: "${MISSING_TOKEN}" } }\n' });
  run = await parity(['validate'], { cwd: dir });
  assert.equal(run.code, 3);
  assert.match(run.stderr, /MISSING_TOKEN/);

  dir = scratch({ 'parity.yaml': 'version: 1\nsources:\n  - workflows: ./flows\n', });
  run = await parity(['validate'], { cwd: dir });
  assert.equal(run.code, 3);

  dir = scratch({ 'parity.yaml': 'version: 1\nsources:\n  - workflows: ./w.yaml\n', 'w.yaml': 'name: Broken\nsteps:\n  - request: GET /orders/{{never_defined}}\n' });
  run = await parity(['validate'], { cwd: dir });
  assert.equal(run.code, 3);
  assert.match(run.stderr, /never_defined/);
});

test('large payloads are compared in full but kept out of the report', async () => {
  const requests = `version: 1\nsources:\n  - requests:\n      - name: Large export\n        path: /export\n        query: { rows: 20000 }\n`;
  let dir = scratch({ 'parity.yaml': requests + 'report:\n  include_unchanged_bodies: true\n' });
  let run = await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url], { cwd: dir });
  assert.equal(run.code, 0, run.stdout + run.stderr);
  const raw = readFileSync(path.join(dir, '.parity/report.json'), 'utf8');
  const response = JSON.parse(raw).scenarios[0].steps[0].baseline.response;
  assert.ok(response.body_bytes > 1_000_000);
  assert.equal(response.truncated, true);
  assert.ok(raw.length < 20_000, `report is ${raw.length} bytes`);

  dir = scratch({ 'parity.yaml': requests + 'execution:\n  max_response_bytes: 100000\n' });
  run = await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url], { cwd: dir });
  const [scenario] = readReport(dir).scenarios;
  assert.equal(scenario.outcome, 'inconclusive');
  assert.equal(scenario.reason_code, 'response_too_large');
});

test('CI failure policies map to exit codes', async () => {
  const dir = workspace();
  const args = ['compare', '--baseline', baseline.url, '--candidate', candidate.url];
  assert.equal((await parity([...args, '--policy', 'unexpected_changes=warn'], { cwd: dir })).code, 0);
  assert.equal(readReport(dir).policy.verdict, 'pass');
  assert.ok(readReport(dir).policy.warnings.length > 0);
  // Only the nondeterministic endpoint: inconclusive warns by default, fails on request.
  const only = [...args, '--filter', 'openapi:GET /health#valid'];
  assert.equal((await parity([...only, '--policy', 'inconclusive=ignore'], { cwd: dir })).code, 0);
  assert.equal((await parity([...only, '--policy', 'inconclusive=fail'], { cwd: dir })).code, 4);
  assert.equal((await parity([...args, '--policy', 'nonsense=fail'], { cwd: dir })).code, 3);
});

test('mutating requests are not sent where they are not authorised', async () => {
  const b = await shop({ variant: 'baseline' });
  const c = await shop({ variant: 'candidate' });
  const dir = workspaceWithoutState();
  const config = readFileSync(path.join(dir, 'parity.yaml'), 'utf8').replace('  candidate:\n', '  candidate:\n    allow_mutations: false\n');
  writeFileSync(path.join(dir, 'parity.yaml'), config);
  const run = await parity(['compare', '--baseline', b.url, '--candidate', c.url], { cwd: dir });
  const report = readReport(dir);
  const blocked = report.scenarios.filter((s) => s.reason_code === 'mutation_blocked');
  assert.ok(blocked.length > 10);
  assert.ok(blocked.every((s) => s.mutating && s.outcome === 'skipped'));
  assert.ok(report.scenarios.filter((s) => s.mutating).every((s) => s.outcome === 'skipped'));
  for (const log of [b.log, c.log]) assert.deepEqual(log.filter((line) => !line.startsWith('GET ')), [], 'a mutating request was sent');
  assert.match(run.stdout, /allow_mutations/);
});

test('dry run sends nothing', async () => {
  const b = await shop({ variant: 'baseline' });
  const c = await shop({ variant: 'candidate' });
  const dir = workspace();
  const run = await parity(['compare', '--baseline', b.url, '--candidate', c.url, '--dry-run'], { cwd: dir });
  assert.equal(run.code, 0, run.stdout + run.stderr);
  assert.deepEqual([...b.log, ...c.log], []);
  const report = readReport(dir);
  assert.equal(report.run.dry_run, true);
  assert.ok(report.scenarios.length > 50);
  assert.ok(report.scenarios.every((s) => s.outcome === 'skipped' && s.reason_code === 'dry_run'));
});

test('generation is reproducible for a seed and changes with it', async () => {
  const dir = workspace();
  const plan = async (seed) => {
    await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url, '--dry-run', '--seed', String(seed)], { cwd: dir });
    return readReport(dir).scenarios.filter((s) => s.source.kind === 'openapi').map((s) => [s.id, s.steps[0].baseline.request.url, s.steps[0].baseline.request.body ?? null]);
  };
  const first = await plan(42);
  assert.deepEqual(await plan(42), first);
  const other = await plan(7);
  assert.deepEqual(other.map((x) => x[0]), first.map((x) => x[0]), 'the set of scenarios is the same');
  assert.notDeepEqual(other, first, 'seeded samples differ');
  const bounded = await parity(['validate', '--json', '--max-scenarios', '10'], { cwd: dir });
  assert.equal(JSON.parse(bounded.stdout).sources.find((s) => s.kind === 'openapi').scenarios, 10);
});

test('reports render to Markdown, JUnit and HTML without trusting their content', async () => {
  const hostile = '</script><img src=x onerror=alert(1)> @octocat | `x`';
  const dir = scratch({
    'parity.yaml': `version: 1\nsources:\n  - requests:\n      - name: ${JSON.stringify(hostile)}\n        path: /products/BOOK-001\n`,
  });
  const run = await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url], { cwd: dir });
  assert.equal(run.code, 1);
  const markdown = (await parity(['report', '--format', 'markdown'], { cwd: dir })).stdout;
  assert.match(markdown, /## ✗ Parity — Behaviour changed in 1 of 1 scenario/);
  assert.ok(!markdown.includes('<img'), 'raw HTML in the job summary');
  assert.ok(!/@octocat/.test(markdown.replace(/@&#8203;octocat/g, '')), 'unescaped mention');
  const junit = (await parity(['report', '--format', 'junit'], { cwd: dir })).stdout;
  assert.match(junit, /<testsuites name="parity" tests="1" failures="1" errors="0"/);
  assert.ok(!junit.includes('<img'));
  const html = (await parity(['report', '--format', 'html'], { cwd: dir })).stdout;
  assert.equal(html.match(/<\/script>/g).length, 2, 'report content must not be able to close the data script element');
  assert.match(html, /Content-Security-Policy/);
  assert.equal((await parity(['report', '--exit-code'], { cwd: dir })).code, 1);
  assert.equal((await parity(['report'], { cwd: dir })).code, 0);
  assert.equal((await parity(['report', 'nope.json'], { cwd: dir })).code, 3);
});

test('init writes a configuration that validates', async () => {
  const dir = scratch({ 'openapi.yaml': readFileSync(path.join(EXAMPLE, 'openapi.yaml'), 'utf8') });
  const init = await parity(['init'], { cwd: dir });
  assert.equal(init.code, 0, init.stderr);
  assert.match(init.stdout, /Found .*openapi\.yaml/);
  assert.equal((await parity(['init'], { cwd: dir })).code, 3, 'init must not overwrite without --force');
  const validated = await parity(['validate'], { cwd: dir });
  assert.equal(validated.code, 0, validated.stderr);
  assert.match(validated.stdout, /configuration is valid/);
});

test('config-less use: everything from flags', async () => {
  const dir = scratch({});
  const run = await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url, '--openapi', path.join(EXAMPLE, 'openapi.yaml'), '--filter', 'openapi:GET /products/*'], { cwd: dir });
  assert.equal(run.code, 1, run.stdout + run.stderr);
  assert.ok(readReport(dir).scenarios.length >= 1);
  rmSync(dir, { recursive: true, force: true });
});

// ───────────────────────────── audit findings (REMEDIATION.md, phase 1) ─────────────────────────────

import http from 'node:http';

/** A one-route JSON server whose answer depends on which copy it is. */
async function tiny(handler) {
  const server = http.createServer((req, res) => {
    const [status, body] = handler(req);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}

test('T1: a sensitive value in a removed member reaches no output format', async () => {
  const secret = 'hunter2hunter2';
  const b = await tiny(() => [200, { user: { name: 'a', password: secret }, cards: [{ card_number: '4242424242424242' }] }]);
  const c = await tiny(() => [200, { cards: [] }]);
  const dir = scratch({ 'parity.yaml': 'version: 1\nsources:\n  - requests:\n      - name: Profile\n        path: /me\n' });
  const run = await parity(['compare', '--baseline', b, '--candidate', c, '--verbose', '--html', 'r.html', '--junit', 'j.xml', '--summary', 's.md'], { cwd: dir });
  assert.equal(run.code, 1, run.stdout + run.stderr);
  const outputs = {
    terminal: run.stdout + run.stderr,
    json: readFileSync(path.join(dir, '.parity/report.json'), 'utf8'),
    html: readFileSync(path.join(dir, 'r.html'), 'utf8'),
    junit: readFileSync(path.join(dir, 'j.xml'), 'utf8'),
    markdown: readFileSync(path.join(dir, 's.md'), 'utf8'),
  };
  for (const [name, text] of Object.entries(outputs)) {
    assert.ok(!text.includes(secret), `the password reached the ${name} output`);
    assert.ok(!text.includes('4242424242424242'), `the card number reached the ${name} output`);
  }
  assert.match(outputs.terminal, /\$\.user` was removed/);
});

test('T6: matching error responses are counted apart and never called a pass', async () => {
  const b = await shop({ variant: 'baseline' });
  const c = await shop({ variant: 'baseline' });
  // With chaining off, generated requests name resources that do not exist (the audit's case).
  const dir = workspace();
  const file = path.join(dir, 'parity.yaml');
  writeFileSync(file, readFileSync(file, 'utf8').replace('generation:\n', 'generation:\n  chain: false\n'));
  const run = await parity(['compare', '--baseline', b.url, '--candidate', c.url], { cwd: dir });
  const report = readReport(dir);
  const m = report.summary.matched;
  assert.equal(m.success + m.expected_error + m.unsettled_error + m.unexpected_error, report.summary.unchanged);
  assert.ok(m.unsettled_error > 0, 'edge cases the description does not settle are counted apart');
  assert.ok(m.unexpected_error > 0, 'requests for resources that do not exist');
  assert.ok(m.expected_error > 0);
  assert.match(run.stdout, /matched only on an error response/);
  assert.match(run.stdout, /unchanged: \d+ on a successful response/);
  assert.ok(report.policy.warnings.some((w) => /not exercised/.test(w)), JSON.stringify(report.policy.warnings));

  // Nothing but equal errors is not a pass at all.
  const only = scratch({ 'parity.yaml': 'version: 1\nsources:\n  - requests:\n      - name: Missing\n        path: /orders/does-not-exist\n' });
  const nothing = await parity(['compare', '--baseline', b.url, '--candidate', c.url], { cwd: only });
  assert.equal(nothing.code, 4, nothing.stdout);
  assert.match(nothing.stdout, /Nothing was verified/);
});

test('T11/T12: state is reset before a run, and unequal state is reported instead of regressions', async () => {
  // The audit's case: identical code, but one copy has been used before.
  const used = await shop({ variant: 'baseline' });
  const fresh = await shop({ variant: 'baseline' });
  const warm = workspaceWithoutState();
  await parity(['compare', '--baseline', used.url, '--candidate', used.url, '--filter', 'openapi:POST /customers*'], { cwd: warm });

  // With the example's own configuration, both are reset first and the run is clean.
  let dir = workspace();
  let run = await parity(['compare', '--baseline', used.url, '--candidate', fresh.url], { cwd: dir });
  let report = readReport(dir);
  assert.equal(report.state.status, 'equivalent', run.stdout);
  assert.equal(report.summary.changed, 0, run.stdout);
  assert.equal(run.code, 0, run.stdout);
  assert.ok(used.log.includes('POST /admin/reset') && fresh.log.includes('POST /admin/reset'));

  // Leave data behind again, then verify without resetting: the mismatch is what gets reported.
  await parity(['compare', '--baseline', used.url, '--candidate', used.url, '--filter', 'openapi:POST /customers*'], { cwd: warm });
  await fetch(`${fresh.url}/admin/reset`, { method: 'POST', headers: { authorization: 'Bearer demo-admin-token' } });
  dir = workspace();
  const file = path.join(dir, 'parity.yaml');
  writeFileSync(file, readFileSync(file, 'utf8').replace('  reset:\n    - request: POST /admin/reset\n', ''));
  const before = used.log.length;
  run = await parity(['compare', '--baseline', used.url, '--candidate', fresh.url], { cwd: dir });
  report = readReport(dir);
  assert.equal(report.state.status, 'differs', run.stdout);
  assert.equal(run.code, 4, run.stdout);
  assert.equal(report.summary.changed, 0, 'no regression may be reported from unequal data');
  assert.ok(report.scenarios.every((s) => s.outcome === 'skipped' && s.reason_code === 'state_differs'));
  assert.match(run.stdout, /did not start from the same state/);
  assert.deepEqual(used.log.slice(before).filter((line) => !line.startsWith('GET /admin/stats')), [], 'no scenario was sent');

  // Without any state configuration the run says equivalence was not established.
  run = await parity(['compare', '--baseline', used.url, '--candidate', fresh.url], { cwd: warm });
  report = readReport(warm);
  assert.equal(report.state.status, 'not_verified');
  assert.match(run.stdout, /starting state: not verified/);
});

test('T11: a reset that needs authorisation sends nothing to either environment', async () => {
  const b = await shop({ variant: 'baseline' });
  const c = await shop({ variant: 'baseline' });
  const dir = workspace();
  const file = path.join(dir, 'parity.yaml');
  writeFileSync(file, readFileSync(file, 'utf8').replace('  candidate:\n', '  candidate:\n    allow_mutations: false\n'));
  const run = await parity(['compare', '--baseline', b.url, '--candidate', c.url], { cwd: dir });
  assert.equal(run.code, 2, run.stdout);
  assert.equal(readReport(dir).state.status, 'failed');
  assert.match(run.stdout, /allow_mutations/);
  assert.deepEqual([...b.log, ...c.log], [], 'one environment must not be reset while the other is left alone');
});

test('T17: SIGTERM ends a run like Ctrl-C: the report is written and the exit code is 130', { skip: process.platform === 'win32' }, async () => {
  const slow = await tiny(() => [200, { ok: true }]);
  const stall = http.createServer(() => {}); // accepts and never answers
  await new Promise((resolve) => stall.listen(0, '127.0.0.1', resolve));
  servers.push(stall);
  const dir = scratch({ 'parity.yaml': 'version: 1\nexecution: { timeout_ms: 30000 }\nsources:\n  - requests:\n      - name: Slow\n        path: /slow\n' });
  const child = spawn(BIN, ['compare', '--baseline', slow, '--candidate', `http://127.0.0.1:${stall.address().port}`], { cwd: dir, env: { PATH: process.env.PATH, NO_COLOR: '1' } });
  await new Promise((resolve) => setTimeout(resolve, 500));
  child.kill('SIGTERM');
  const code = await new Promise((resolve) => child.on('close', resolve));
  stall.closeAllConnections?.();
  assert.equal(code, 130);
  assert.ok(existsSync(path.join(dir, '.parity/report.json')), 'the report is still written');
  assert.equal(readReport(dir).run.cancelled, true);
});

test('D3: generated requests create what they refer to, so the success path is reached without hand-written workflows', async () => {
  const b = await shop({ variant: 'baseline' });
  const c = await shop({ variant: 'baseline' });
  const dir = workspace();
  const run = await parity(['compare', '--baseline', b.url, '--candidate', c.url, '--filter', 'openapi:*'], { cwd: dir });
  const report = readReport(dir);
  assert.equal(run.code, 0, run.stdout);
  assert.equal(report.summary.matched.unexpected_error, 0, run.stdout);
  for (const id of ['openapi:GET /orders/{id}#valid', 'openapi:POST /orders/{id}/discount#valid', 'openapi:GET /orders/{id}/invoice#valid', 'openapi:DELETE /orders/{id}#valid']) {
    const scenario = byId(report, id);
    assert.equal(scenario.matched, 'success', `${id}: ${scenario.reason ?? ''}`);
    assert.ok(scenario.steps.some((step) => step.phase === 'setup'), `${id} has no setup`);
  }
  // The regression that only a read-back reveals is found without the hand-written workflow.
  const flagged = await shop({ variant: 'baseline', flags: ['discount_not_persisted'] });
  const again = await parity(['compare', '--baseline', b.url, '--candidate', flagged.url, '--filter', 'openapi:*'], { cwd: dir });
  assert.equal(again.code, 1, again.stdout);
  const discount = byId(readReport(dir), 'openapi:POST /orders/{id}/discount#valid');
  assert.equal(discount.outcome, 'changed');
  assert.ok(diffs(discount).some((d) => d.step === 'read-back' && d.path === '$.discount'), JSON.stringify(diffs(discount)));
});

// ───────────────────────────── phase 2: starting without writing scenarios ─────────────────────────────

import { createNotes, recordSession } from '../fixtures/apis/notes.mjs';
import { createInventory } from '../fixtures/apis/inventory.mjs';

async function serve(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}

const withAuth = (dir, line) => {
  const file = path.join(dir, 'parity.yaml');
  writeFileSync(file, readFileSync(file, 'utf8').replace(/^(    url: .*)$/gm, `$1\n    ${line}`));
};

test('D2: init finds the description a running API publishes, Swagger 2 included', async () => {
  const b = await serve(createInventory({}).server);
  const c = await serve(createInventory({ flags: ['adjust_not_saved'] }).server);
  const dir = scratch({});
  const init = await parity(['init', '--baseline', b, '--candidate', c], { cwd: dir });
  assert.equal(init.code, 0, init.stdout + init.stderr);
  assert.match(init.stdout, /Found the Swagger 2 description at .*\/swagger\.json \(8 operations\)/);
  assert.ok(existsSync(path.join(dir, 'openapi.json')));
  assert.ok(!existsSync(path.join(dir, 'tests/parity/example.yaml')), 'no scenario is invented for endpoints that do not exist');
  withAuth(dir, 'auth: { basic: { username: stock, password: "${STOCK_PASSWORD}" } }');
  const run = await parity(['compare'], { cwd: dir, env: { STOCK_PASSWORD: 'stock-demo-password' } });
  const report = readReport(dir);
  assert.equal(run.code, 1, run.stdout);
  assert.equal(report.summary.matched.unexpected_error, 0, run.stdout);
  // Found through an inferred create → adjust → read-back chain, with numeric identifiers.
  const adjust = byId(report, 'openapi:POST /api/v1/items/{itemId}/adjust#valid');
  assert.equal(adjust.outcome, 'changed');
  assert.ok(diffs(adjust).some((d) => d.step === 'read-back' && d.path === '$.quantity'), JSON.stringify(diffs(adjust)));
  assert.ok(!(run.stdout + JSON.stringify(report)).includes('stock-demo-password'));
});

test('D1: an API with no description is compared from a recording of it being used', async () => {
  const recorded = await serve(createNotes({}).server);
  const b = await serve(createNotes({}).server);
  const c = await serve(createNotes({ flags: ['pin_not_saved', 'random_ids'] }).server);
  const dir = scratch({ 'session.har': await recordSession(recorded) });
  const init = await parity(['init', '--baseline', b, '--candidate', c], { cwd: dir });
  assert.match(init.stdout, /parity import session\.har/, 'with nothing to generate from, init says how to start');
  const imported = await parity(['import', 'session.har'], { cwd: dir });
  assert.equal(imported.code, 0, imported.stdout + imported.stderr);
  assert.match(imported.stdout, /credentials were not imported \(x-api-key\)/);
  const workflow = readFileSync(path.join(dir, 'tests/parity/session.workflows.yaml'), 'utf8');
  assert.ok(!workflow.includes('notes-demo-key'), 'the recorded API key must not be written to a scenario file');
  assert.ok(!/nb_10\d|note_10\d/.test(workflow), 'recorded identifiers are replaced by the ones each environment issues');
  withAuth(dir, 'auth: { header: { name: X-API-Key, value: "${NOTES_KEY}" } }');
  const run = await parity(['compare'], { cwd: dir, env: { NOTES_KEY: 'notes-demo-key' } });
  const report = readReport(dir);
  assert.equal(run.code, 1, run.stdout);
  const changed = report.scenarios.filter((s) => s.outcome === 'changed');
  assert.equal(changed.length, 1);
  // Differences counted as changes. A timestamp the two servers took a moment apart is listed
  // too, as unsettled with a rule proposed for it, and is not one of them.
  const paths = [...new Set(diffs(changed[0]).filter((d) => !d.unsettled).map((d) => d.path))];
  assert.ok(paths.length > 0 && paths.every((p) => p.endsWith('.pinned')), `only the regression is reported, not the identifiers that differ: ${paths}`);
});

test('D1: curl commands are enough for a first comparison, with no configuration file', async () => {
  const b = await shop({ variant: 'baseline' });
  const c = await shop({ variant: 'baseline', flags: ['price_as_string'] });
  const dir = scratch({
    'calls.sh': "curl -s https://shop.example.test/products/BOOK-001 -H 'Authorization: Bearer some-real-token-123'\ncurl 'https://shop.example.test/products?category=books&limit=2'\n",
  });
  const run = await parity(['compare', '--baseline', b.url, '--candidate', c.url, '--curl', 'calls.sh'], { cwd: dir });
  const report = readReport(dir);
  assert.equal(run.code, 1, run.stdout + run.stderr);
  assert.equal(report.summary.total, 2);
  assert.ok(report.scenarios.some((s) => s.outcome === 'changed' && diffs(s).some((d) => d.path === '$.price')));
  assert.ok(!JSON.stringify(report).includes('some-real-token-123'));
});

/** A stand-in for the hosted workspace that keeps what it was sent. */
async function receiver() {
  const received = [];
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', (d) => (text += d));
    req.on('end', () => {
      received.push(text);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ run: { url: 'http://workspace.test/runs/1' } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${server.address().port}`, received };
}

test('T18: a credential is recognised by its shape, under any name and in a URL path', async () => {
  const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const key = 'ghp_0123456789abcdefghijABCDEFGHIJ012345';
  const b = await tiny(() => [200, { session: jwt, note: `rotate ${key} soon`, plan: 'basic' }]);
  const c = await tiny(() => [200, { session: `${jwt}A`, note: `rotate ${key} soon`, plan: 'pro' }]);
  const dir = scratch({ 'parity.yaml': `version: 1\nsources:\n  - requests:\n      - name: Hook\n        path: /hooks/${key}/status\n` });
  const run = await parity(['compare', '--baseline', b, '--candidate', c, '--verbose', '--html', 'r.html', '--junit', 'j.xml', '--summary', 's.md'], { cwd: dir });
  assert.equal(run.code, 1, run.stdout + run.stderr);
  const outputs = {
    terminal: run.stdout + run.stderr,
    json: readFileSync(path.join(dir, '.parity/report.json'), 'utf8'),
    html: readFileSync(path.join(dir, 'r.html'), 'utf8'),
    junit: readFileSync(path.join(dir, 'j.xml'), 'utf8'),
    markdown: readFileSync(path.join(dir, 's.md'), 'utf8'),
  };
  for (const [name, text] of Object.entries(outputs)) {
    assert.ok(!text.includes('eyJhbGci'), `the token reached the ${name} output`);
    assert.ok(!text.includes(key), `the key reached the ${name} output`);
  }
  // The findings themselves survive: a changed session and a changed plan.
  const paths = diffs(readReport(dir).scenarios[0]).map((d) => d.path);
  assert.deepEqual(paths.sort(), ['$.plan', '$.session']);
});

test('uploads carry the differences and not the bodies, unless asked', async () => {
  const b = await tiny(() => [200, { plan: 'basic', address: { street: '1 Private Road' }, items: [1, 2, 3] }]);
  const c = await tiny(() => [200, { plan: 'pro', address: { street: '1 Private Road' }, items: [1, 2, 3] }]);
  const dir = scratch({ 'parity.yaml': 'version: 1\nsources:\n  - requests:\n      - name: Account\n        path: /account\n' });
  const hosted = await receiver();
  const env = { PARITY_TOKEN: 'pty_test_token_0123456789' };
  const base = ['compare', '--baseline', b, '--candidate', c, '--upload', '--api-url', hosted.url];

  const run = await parity(base, { cwd: dir, env });
  assert.equal(run.code, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /sent: differences only/);
  assert.equal(hosted.received.length, 1, run.stdout + run.stderr);
  const sent = JSON.parse(hosted.received[0]);
  assert.equal(sent.run.shared, 'differences');
  assert.ok(!hosted.received[0].includes('Private Road'), 'an unchanged part of the body was uploaded');
  const step = sent.scenarios[0].steps[0];
  assert.equal(step.baseline.response.body, undefined);
  assert.equal(step.baseline.response.withheld, true);
  assert.deepEqual(step.differences.map((d) => [d.path, d.baseline, d.candidate]), [['$.plan', 'basic', 'pro']]);
  // The report on disk is untouched.
  assert.equal(readReport(dir).scenarios[0].steps[0].baseline.response.body.address.street, '1 Private Road');
  assert.equal(readReport(dir).run.shared, undefined);

  const outline = await parity([...base, '--upload-data', 'outline'], { cwd: dir, env });
  assert.match(outline.stdout, /without any returned value/);
  assert.ok(!hosted.received[1].includes('basic') && !hosted.received[1].includes('"pro"'), hosted.received[1]);
  assert.equal(JSON.parse(hosted.received[1]).scenarios[0].steps[0].differences[0].path, '$.plan');

  const full = await parity([...base, '--upload-data', 'full'], { cwd: dir, env });
  assert.match(full.stdout, /the full report/);
  assert.ok(hosted.received[2].includes('Private Road'));

  // The configuration can make a different level the default; the flag still wins.
  writeFileSync(path.join(dir, 'parity.yaml'), readFileSync(path.join(dir, 'parity.yaml'), 'utf8') + 'report:\n  upload: full\n');
  await parity(base, { cwd: dir, env });
  assert.ok(hosted.received[3].includes('Private Road'));
});

test('propose: proposals are inert files outside the sources, and say what they assume', async () => {
  const dir = workspace();
  const before = await parity(['validate', '--json'], { cwd: dir });
  const run = await parity(['propose'], { cwd: dir });
  assert.equal(run.code, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /built-in rules \(no model was used\)/);
  assert.match(run.stdout, /Nothing has been run and no source includes them/);
  const file = path.join(dir, '.parity/proposed/payments-retried-with-the-same-idempotency-key.yaml');
  const text = readFileSync(file, 'utf8');
  assert.match(text, /^# PROPOSED by built-in rules/);
  assert.match(text, /writing requests?\. Parity will not send them/);
  assert.match(text, /Assumptions beyond the API description/);
  assert.match(text, /`order_id` in the body of POST \/payments refers to a resource created by POST \/orders/);
  // Nothing changed about what a comparison would run.
  const after = await parity(['validate', '--json'], { cwd: dir });
  assert.equal(JSON.parse(after.stdout).scenarios?.length ?? after.stdout, JSON.parse(before.stdout).scenarios?.length ?? before.stdout);
  // A directory a source reads is refused: a proposal must not become a scenario by being written.
  const inside = await parity(['propose', '--dir', 'tests/parity/proposed'], { cwd: dir });
  assert.equal(inside.code, 3);
  assert.match(inside.stderr + inside.stdout, /inside the workflow source/);
  assert.ok(!existsSync(path.join(dir, 'tests/parity/proposed')));
  // An external provider is never contacted without an explicit flag.
  const external = await parity(['propose', '--provider', 'anthropic'], { cwd: dir, env: { ANTHROPIC_API_KEY: 'sk-ant-test-000000000000000000000000' } });
  assert.equal(external.code, 3);
  assert.match(external.stderr + external.stdout, /--allow-external/);
});

test('propose: a model provider is sent a digest without secrets, and its answer is checked before anything is written', async () => {
  const requests = [];
  const answer = {
    workflows: [
      {
        name: 'Order paid twice', purpose: 'A second payment for the same order.', kind: 'negative',
        assumptions: ['An order can be paid only once; the description does not say.'], variables: [],
        steps: [
          { id: 'customer', name: 'Customer', role: 'setup', method: 'POST', path: '/customers', headers: [], body_json: '{"name":"A","email":"parity-{{$unique}}@example.test"}', extract: [{ variable: 'customer_id', json_path: '$.id' }], expect_status: [201] },
          { id: 'order', name: 'Order', role: 'setup', method: 'POST', path: '/orders', headers: [], body_json: '{"customer_id":"{{customer_id}}","items":[{"sku":"BOOK-001","quantity":1}]}', extract: [{ variable: 'order_id', json_path: '$.id' }], expect_status: [201] },
          { id: 'pay', name: 'Pay', role: 'step', method: 'POST', path: '/payments', headers: [], body_json: '{"order_id":"{{order_id}}","amount":10}', extract: [], expect_status: [] },
          { id: 'pay_again', name: 'Pay again', role: 'step', method: 'POST', path: '/payments', headers: [], body_json: '{"order_id":"{{order_id}}","amount":10}', extract: [], expect_status: [] },
        ],
      },
      {
        name: 'Wipe everything', purpose: 'Invented.', kind: 'positive', assumptions: [], variables: [],
        steps: [{ id: 'wipe', name: 'Wipe', role: 'step', method: 'DELETE', path: '/admin/everything', headers: [{ name: 'Authorization', value: 'Bearer made-up' }], body_json: null, extract: [], expect_status: [] }],
      },
    ],
  };
  const model = http.createServer((req, res) => {
    let text = '';
    req.on('data', (d) => (text += d));
    req.on('end', () => {
      requests.push({ url: req.url, headers: req.headers, body: text });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(answer) }], usage: { input_tokens: 5000, output_tokens: 2000 } }));
    });
  });
  await new Promise((resolve) => model.listen(0, '127.0.0.1', resolve));
  servers.push(model);

  const dir = workspace();
  const env = { ANTHROPIC_API_KEY: 'sk-ant-test-000000000000000000000000', ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.address().port}`, SHOP_ADMIN_TOKEN: 'super-secret-admin-token-123' };
  const run = await parity(['propose', '--provider', 'anthropic', '--allow-external', '--save-response', 'answer.json'], { cwd: dir, env });
  assert.equal(run.code, 0, run.stdout + run.stderr);

  // What was sent.
  assert.equal(requests.length, 1);
  const sent = requests[0];
  assert.equal(sent.url, '/v1/messages');
  assert.equal(sent.headers['x-api-key'], env.ANTHROPIC_API_KEY);
  assert.equal(sent.headers['anthropic-version'], '2026-10-21');
  const body = JSON.parse(sent.body);
  assert.equal(body.model, 'claude-opus-5-5');
  assert.equal(body.output_config.format.type, 'json_schema');
  for (const secret of [env.ANTHROPIC_API_KEY, env.SHOP_ADMIN_TOKEN, 'demo-admin-token', 'Bearer ']) assert.ok(!sent.body.includes(secret), `${secret} was sent to the model`);
  const digest = JSON.parse(body.messages[0].content);
  assert.ok(digest.operations.some((o) => o.method === 'POST' && o.path === '/payments'));
  // Hand-written workflows contribute shapes, not values.
  assert.ok(!sent.body.includes('Grace Hopper') && !sent.body.includes('Alan Turing'), 'values from existing workflows were sent');

  // What was done with the answer.
  assert.match(run.stdout, /\+ \.parity\/proposed\/order-paid-twice\.yaml/);
  assert.match(run.stdout, /✗ Wipe everything — not written/);
  assert.match(run.stdout, /DELETE \/admin\/everything, which is not in the description/);
  assert.match(run.stdout, /credential header `Authorization`/);
  assert.match(run.stdout, /5000 tokens in, 2000 out · \$0\.0600 at list price/);
  assert.ok(!existsSync(path.join(dir, '.parity/proposed/wipe-everything.yaml')));
  assert.match(readFileSync(path.join(dir, '.parity/proposed/order-paid-twice.yaml'), 'utf8'), /^# PROPOSED by a language model \(claude-opus-5-5\)/);

  // The saved answer replays without contacting anyone, to the same files.
  const first = readFileSync(path.join(dir, '.parity/proposed/order-paid-twice.yaml'), 'utf8');
  const replay = await parity(['propose', '--provider', 'recorded', '--from', 'answer.json', '--dir', '.parity/replayed'], { cwd: dir });
  assert.equal(replay.code, 0, replay.stdout + replay.stderr);
  assert.equal(requests.length, 1);
  assert.equal(readFileSync(path.join(dir, '.parity/replayed/order-paid-twice.yaml'), 'utf8').split('\n').slice(1).join('\n'), first.split('\n').slice(1).join('\n'));
});

// ───────────────────────────── discovery: the root address, and descriptions behind credentials ─────────────────────────────

import { createServer } from 'node:http';

/** A server whose description depends on who asks, as many products' do. */
function describing({ at = '/openapi.json', anonymous = 2, signedIn = 5, token = 'disc-token-0123456789abcdef', gate = false } = {}) {
  const description = (count) => ({
    openapi: '3.0.3',
    info: { title: 'Described', version: '1' },
    components: { securitySchemes: { token: { type: 'http', scheme: 'bearer' } } },
    paths: Object.fromEntries(Array.from({ length: count }, (_, i) => [`/things${i}`, { get: { responses: { 200: { description: 'ok' } } } }])),
  });
  return createServer((req, res) => {
    const authed = req.headers.authorization === `Bearer ${token}`;
    const send = (status, body, type = 'application/json') => {
      res.writeHead(status, { 'content-type': type });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    if (req.url === at) {
      if (gate && !authed) return send(401, { error: 'sign in' });
      return send(200, description(authed ? signedIn : anonymous));
    }
    if (req.url === '/') return send(200, '<h1>Welcome</h1>', 'text/html');
    return send(404, { error: 'not found' });
  });
}

test('discovery: a description served at the root address is found', async () => {
  const b = await serve(describing({ at: '/', anonymous: 3 }));
  const dir = scratch({});
  const init = await parity(['init', '--baseline', b, '--candidate', b], { cwd: dir });
  assert.equal(init.code, 0, init.stdout + init.stderr);
  assert.match(init.stdout, /Found the OpenAPI description at http:\/\/127\.0\.0\.1:\d+\/ \(3 operations\)/);
});

test('discovery: a description read without credentials is never presented as the whole API', async () => {
  const token = 'disc-token-0123456789abcdef';
  const b = await serve(describing({ token }));
  const dir = scratch({});
  const anonymous = await parity(['init', '--baseline', b, '--candidate', b], { cwd: dir });
  assert.match(anonymous.stdout, /\(2 operations\)/);
  assert.match(anonymous.stdout, /uses authentication, and its description was read without credentials/);
  assert.match(anonymous.stdout, /a signed-in caller may be shown more/);
  assert.match(anonymous.stdout, /cannot tell whether they are the whole API/);

  const signedIn = await parity(['init', '--baseline', b, '--candidate', b, '--bearer-env', 'DISC_TOKEN', '--force'], { cwd: dir, env: { DISC_TOKEN: token } });
  assert.equal(signedIn.code, 0, signedIn.stdout + signedIn.stderr);
  assert.match(signedIn.stdout, /\(5 operations\)/);
  assert.match(signedIn.stdout, /Without credentials the server lists 2 operations; with them, 5 operations/);
  const config = readFileSync(path.join(dir, 'parity.yaml'), 'utf8');
  assert.match(config, /bearer: \$\{DISC_TOKEN\}/, 'the configuration names the variable');
  assert.ok(!(config + signedIn.stdout + signedIn.stderr).includes(token), 'and never holds the value');
  assert.equal(Object.keys(JSON.parse(readFileSync(path.join(dir, 'openapi.json'), 'utf8')).paths).length, 5);
  // The configuration it wrote is the one that runs.
  const validate = await parity(['validate'], { cwd: dir, env: { DISC_TOKEN: token } });
  assert.equal(validate.code, 0, validate.stdout + validate.stderr);

  const unset = await parity(['init', '--baseline', b, '--candidate', b, '--bearer-env', 'NOT_SET_ANYWHERE', '--force'], { cwd: dir });
  assert.equal(unset.code, 3);
  assert.match(unset.stderr, /NOT_SET_ANYWHERE.* is not set/);
});

test('discovery: a server that asks for credentials is reported as such, not as having no description', async () => {
  const token = 'disc-token-0123456789abcdef';
  const b = await serve(describing({ gate: true, token }));
  const dir = scratch({});
  const init = await parity(['init', '--baseline', b, '--candidate', b], { cwd: dir });
  assert.match(init.stdout, /asked for credentials at \/openapi\.json/);
  assert.match(init.stdout, /--bearer-env NAME/);
  const withHeader = await parity(['init', '--baseline', b, '--candidate', b, '--header-env', 'Authorization=DISC_HEADER', '--force'], {
    cwd: dir,
    env: { DISC_HEADER: `Bearer ${token}` },
  });
  assert.match(withHeader.stdout, /gives its description only to a caller with credentials \(5 operations\)/);
  assert.match(readFileSync(path.join(dir, 'parity.yaml'), 'utf8'), /header: \{ name: Authorization, value: "\$\{DISC_HEADER\}" \}/);
});

// ───────────────────────────── rules: proposed by a run, decided by a person ─────────────────────────────

/** Two copies of a service whose answers differ in the ways two environments always do. */
function noisy({ key, deployed, broken = false, started = 0 }) {
  let requests = started;
  return createServer((req, res) => {
    requests += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ name: 'billing', version: broken ? '2.0.1' : '2.0.0', request_id: `${String(requests).padStart(8, '0')}-1111-4a6b-9c1d-000000000001`, api_key: broken ? null : key, deployed_at: deployed }));
  });
}

test('rules: proposed with their evidence, accepted by name, persisted, counted, and narrow', async () => {
  const b = await serve(noisy({ key: 'sk_live_baseline_0123456789abcd', deployed: '2026-11-28T10:00:00Z' }));
  const c = await serve(noisy({ key: 'sk_live_candidate_0123456789abc', deployed: '2026-11-28T10:00:20Z', started: 400 }));
  const dir = scratch({ 'calls.sh': `curl ${b}/status\n` });
  const run = (args, env) => parity(args, { cwd: dir, env });
  const compare = (candidate = c) => run(['compare', '--baseline', b, '--candidate', candidate, '--curl', 'calls.sh']);

  // Nothing is assumed: the first run is neither a pass nor a list of changes.
  let first = await compare();
  let report = readReport(dir);
  assert.equal(report.summary.unchanged, 0, first.stdout);
  assert.equal(report.summary.changed, 0, 'none of the three is called a change');
  assert.equal(report.scenarios[0].outcome, 'inconclusive');
  // One rule is proposed: for the clock, which a fault at its own location would still trip.
  // None for the secret or the request identifier: a rule there would accept any other
  // secret, any other identifier, and those kinds are off unless the project asks for them.
  assert.deepEqual(report.suggestions.map((s) => [s.rule.path, s.rule.kind]), [['$.deployed_at', 'clock']], first.stdout);
  assert.match(first.stdout, /1 rule proposed, none applied\. Review: parity rules/);
  assert.ok(!(first.stdout + JSON.stringify(report)).includes('sk_live_baseline'), 'the secret is redacted whatever is compared');
  const clock = report.suggestions[0].rule.id;

  // Each rule says its scope, what it sets aside, what it still compares, the evidence and what it could hide.
  const shown = await run(['rules', 'show', clock]);
  assert.match(shown.stdout, /scope\s+`\$\.deployed_at` in the answer to `GET \/status`/);
  // F24: the rule names the format it was proposed for, and requires it.
  assert.match(shown.stdout, /sets aside\s+Two times at this location that are no more than 60 seconds apart, when both are an RFC 3339 timestamp/);
  assert.match(shown.stdout, /compares\s+Both sides must have an RFC 3339 timestamp \(`2026-11-28T23:22:26Z`\) here, written the same way on both sides/);
  // F23: the evidence is what was observed. This time was recorded before the run, and the
  // baseline, asked again at once and more than a second later, gave the same value.
  assert.match(shown.stdout, /evidence\s+One pair of times written the same way at this location in this run, no more than a minute apart\. For the pair, at least one value lies outside this run on the clock of the server that gave it/);
  assert.match(shown.stdout, /Asked again, at once and more than a second later, the baseline gave the same value for the pair/);
  assert.doesNotMatch(shown.stdout, /every time it is asked|not the time of the request/);
  assert.match(shown.stdout, /could hide\s+A time that is wrong by less than the allowance/);
  assert.match(shown.stdout, /changes\s+1 difference in 1 scenario/);

  // There is no way to accept everything at once, and nothing is decided on a CI runner.
  assert.notEqual((await run(['rules', 'accept'])).code, 0);
  assert.notEqual((await run(['rules', 'accept', '--all'])).code, 0);
  const ci = await run(['rules', 'accept', clock], { CI: 'true' });
  assert.equal(ci.code, 3);
  assert.match(ci.stderr, /not accepted, refused or removed on a CI runner/);
  assert.ok(!existsSync(path.join(dir, 'parity.rules.yaml')));
  assert.equal((await run(['rules', 'accept', 'r-00000000'])).code, 3, 'only what was proposed can be accepted');

  // Accepted by name. It is applied and counted; what it does not cover stays open.
  const accepted = await run(['rules', 'accept', clock]);
  assert.equal(accepted.code, 0, accepted.stdout + accepted.stderr);
  const rules = readFileSync(path.join(dir, 'parity.rules.yaml'), 'utf8');
  assert.match(rules, /^# Comparison rules approved for this project/);
  assert.match(rules, /kind: clock[\s\S]*operation: GET \/status[\s\S]*path: \$\.deployed_at/);
  await compare();
  report = readReport(dir);
  assert.deepEqual(report.rules.map((r) => [r.kind, r.applied]), [['clock', 1]]);
  assert.equal(report.scenarios[0].outcome, 'inconclusive', 'the secret and the request identifier are still unsettled');
  assert.equal((report.suggestions ?? []).length, 0);
  assert.match((await run(['rules'])).stdout, /In force \(1\)[\s\S]*decided 1 value in the last run/);

  // A rules file that tries to cover a whole answer, or a kind that is switched off, is refused.
  const saved = rules;
  writeFileSync(path.join(dir, 'parity.rules.yaml'), 'version: 1\nrules:\n  - { id: r-1, kind: clock, operation: GET /status, path: "$" }\n');
  const broad = await compare();
  assert.equal(broad.code, 3);
  assert.match(broad.stderr, /must name one value by its member/);
  writeFileSync(path.join(dir, 'parity.rules.yaml'), 'version: 1\nrules:\n  - { id: r-1, kind: secret, operation: GET /status, path: "$.api_key" }\n');
  const off = await compare();
  assert.equal(off.code, 3);
  assert.match(off.stderr, /`secret` rule, which is switched off/);
  writeFileSync(path.join(dir, 'parity.rules.yaml'), saved);

  // With the clock rule in force, regressions at the places it covers and beside them are seen:
  // a deployment time three days out, a key that became null, a changed neighbour.
  const regressed = await serve(noisy({ key: 'sk_live_candidate_0123456789abc', deployed: '2026-11-25T10:00:20Z', broken: true, started: 400 }));
  const bad = await compare(regressed);
  assert.equal(bad.code, 1, bad.stdout);
  const paths = diffs(readReport(dir).scenarios[0]).filter((d) => !d.unsettled && !d.nondeterministic).map((d) => d.path).sort();
  assert.deepEqual(paths, ['$.api_key', '$.deployed_at', '$.version']);

  // A project that accepts the cost can switch the other kinds on. Then they are proposed,
  // with what they would set aside, and a pass under them is labelled as approved, not observed.
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b}" }\n  candidate: { url: "${c}" }\nsources:\n  - curl: ./calls.sh\nexperimental_rules: [secret, volatile]\n`);
  await run(['compare']);
  report = readReport(dir);
  const more = Object.fromEntries(report.suggestions.map((s) => [s.rule.kind, s.rule]));
  assert.deepEqual(Object.keys(more).sort(), ['secret', 'volatile']);
  assert.equal(more.volatile.format, 'uuid', 'a value that varies is only proposed with the format it keeps');
  await run(['rules', 'accept', more.secret.id, more.volatile.id]);
  const settled = await run(['compare']);
  report = readReport(dir);
  assert.equal(settled.code, 0, settled.stdout);
  assert.equal(report.scenarios[0].equivalence, 'approved', 'and it is not called observed equivalence');
  assert.match(settled.stdout, /approved rules: 3 values by 3 rules of the rules file/);

  // A refusal is remembered; a rule can be taken out of force again.
  await run(['rules', 'remove', clock]);
  await run(['compare']);
  assert.equal(readReport(dir).suggestions.length, 1, 'proposed again once it is no longer in force');
  await run(['rules', 'reject', clock]);
  await run(['compare']);
  report = readReport(dir);
  assert.equal((report.suggestions ?? []).length, 0, 'a refused proposal is not made again');
  assert.equal(report.scenarios[0].outcome, 'inconclusive', 'and refusing it settles nothing');
  assert.match((await run(['rules'])).stdout, /Refused \(1\)/);
});

// ───────────────────────────── the review of 29 November: times, and asking again ─────────────────────────────

/** Scenarios whose outcome is not the same in every run, as the evaluation counts them (H4). */
function unstable(runs) {
  const variants = {};
  for (const run of runs) for (const s of run.scenarios) (variants[s.id] ??= new Set()).add(`${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`);
  return Object.entries(variants)
    .filter(([, set]) => [...set].filter((o) => o !== 'inconclusive:nondeterministic').length > 1)
    .map(([id, set]) => `${id}: ${[...set].join(' | ')}`);
}

// F02: the example, configured by `parity init` (so without the hand-written ignores of its own
// parity.yaml), stamps `created_at` from its clock on every write. Whether the two copies stamp
// the same millisecond used to decide the outcome, and which rules were proposed, run by run.
test('F02: identical runs of the example as init configures it have the same outcomes and the same proposals', async () => {
  const dir = scratch({ 'openapi.yaml': readFileSync(path.join(EXAMPLE, 'openapi.yaml'), 'utf8') });
  const env = { SHOP_ADMIN_TOKEN: 'demo-admin-token' };
  const once = async () => {
    // Fresh copies of the same version each time: nothing is left over from the run before.
    const [b, c] = [await shop({ variant: 'baseline' }), await shop({ variant: 'baseline' })];
    const run = await parity(['compare', '--quiet', '--baseline', b.url, '--candidate', c.url], { cwd: dir, env });
    assert.ok([0, 4].includes(run.code), run.stdout + run.stderr);
    return readReport(dir);
  };
  const first = await shop({ variant: 'baseline' });
  const init = await parity(['init', '--baseline', first.url, '--candidate', first.url, '--bearer-env', 'SHOP_ADMIN_TOKEN'], { cwd: dir, env });
  assert.equal(init.code, 0, init.stdout + init.stderr);

  const before = [];
  for (let i = 0; i < 5; i++) before.push(await once());
  assert.deepEqual(unstable(before), []);
  const proposed = before.map((r) => r.suggestions.map((s) => `${s.rule.kind} ${s.rule.operation} ${s.rule.path}`));
  for (const each of proposed) assert.deepEqual(each, proposed[0]);
  assert.ok(proposed[0].length >= 4 && proposed[0].every((p) => p.startsWith('clock ') && p.endsWith('$.created_at')), JSON.stringify(proposed[0]));
  // Every step that shows the time gets its own rule in the same run, so one pass accepts them all.
  const accept = await parity(['rules', 'accept', ...before[0].suggestions.map((s) => s.rule.id)], { cwd: dir, env });
  assert.equal(accept.code, 0, accept.stdout + accept.stderr);

  const after = [];
  for (let i = 0; i < 4; i++) after.push(await once());
  assert.deepEqual(unstable(after), []);
  for (const report of after) {
    assert.deepEqual(report.suggestions ?? [], [], 'nothing is left to propose');
    assert.ok(report.rules.every((r) => r.applied >= 1), JSON.stringify(report.rules));
    assert.equal(report.summary.changed, 0);
  }
});

// F17: with a key declared, a list of paired resources used to be "inconclusive: the baseline
// varies" whatever it held, so a regression in it beside a matching scenario exited 0.
test('F17: a regression in a list of paired resources is a change, and the run exits 1', async () => {
  const users = (candidate, role) => [
    { id: candidate ? '9f8e7d6c-2222-4a6b-9c1d-0000000000a1' : '0b0e7c1f-1111-4a6b-9c1d-000000000001', email: 'ada@example.test', role: 'admin' },
    { id: candidate ? '9f8e7d6c-2222-4a6b-9c1d-0000000000a2' : '0b0e7c1f-1111-4a6b-9c1d-000000000002', email: 'bob@example.test', role },
    { id: candidate ? '9f8e7d6c-2222-4a6b-9c1d-0000000000a3' : '0b0e7c1f-1111-4a6b-9c1d-000000000003', email: 'cy@example.test', role: 'viewer' },
  ];
  const bodies = [];
  // The list, and each user under its own address in the environment that has it under that
  // identifier: a pair the key makes can be checked against what each environment serves.
  const api = (candidate, role) => createServer((req, res) => {
    const one = users(candidate, role).find((user) => req.url === `/users/${user.id}`);
    const found = req.url === '/users' ? users(candidate, role) : req.url === '/health' ? { status: 'ok' } : one;
    const body = JSON.stringify(found ?? { error: 'not found' });
    if (!candidate && req.url === '/users') bodies.push(body);
    res.writeHead(found ? 200 : 404, { 'content-type': 'application/json' });
    res.end(body);
  });
  const b = await serve(api(false, 'editor'));
  const same = await serve(api(true, 'editor'));
  const regressed = await serve(api(true, 'viewer'));
  const dir = scratch({ 'calls.sh': `curl ${b}/users\ncurl ${b}/users/${users(false, 'editor')[0].id}\ncurl ${b}/health\n` });
  const config = (candidate) => `version: 1\nenvironments:\n  baseline: { url: "${b}" }\n  candidate: { url: "${candidate}" }\nsources:\n  - curl: ./calls.sh\nidentity:\n  resources:\n    - { name: users, request: GET /users, key: [email] }\n`;

  writeFileSync(path.join(dir, 'parity.yaml'), config(same));
  const equal = await parity(['compare'], { cwd: dir });
  assert.equal(equal.code, 0, equal.stdout + equal.stderr);
  let report = readReport(dir);
  assert.deepEqual(report.scenarios.map((s) => [s.outcome, s.equivalence]).sort(), [['unchanged', 'observed'], ['unchanged', 'verified'], ['unchanged', 'verified']]);

  writeFileSync(path.join(dir, 'parity.yaml'), config(regressed));
  const bad = await parity(['compare'], { cwd: dir });
  assert.equal(bad.code, 1, bad.stdout + bad.stderr);
  report = readReport(dir);
  const changed = report.scenarios.filter((s) => s.steps.some((step) => step.differences.length > 0));
  assert.equal(changed.length, 1, 'the list holds the regression; the user read by itself is not the one it is in');
  const list = changed[0];
  assert.equal(list.outcome, 'changed');
  assert.deepEqual(diffs(list).map((d) => [d.path, d.baseline, d.candidate, Boolean(d.nondeterministic)]), [['$[1].role', 'editor', 'viewer', false]]);
  assert.doesNotMatch(JSON.stringify(report), /varies between two baseline runs|differently from one moment to the next/);
  assert.equal(new Set(bodies).size, 1, 'the baseline served one body throughout');
});

// F02, H4: the evaluation makes its twenty identical comparisons one after the other against
// environments it does not reset. What one run writes, the next one reads a moment later: a
// time recorded a fraction of a second before that run began. The first version of the F02
// fix took every time within about two seconds of the start of a run for a reading of the
// server's clock, so the reads were `unchanged` in the first run and
// `inconclusive:rule_needed` in every later one. Asked again more than a second later, both
// environments give such a time again: it is a value they hold, and it is compared as one.
test('F02: runs made one after the other against environments that keep their state have the same outcomes', async () => {
  const pad = (n) => String(n).padStart(2, '0');
  const sql = (t) => { const d = new Date(t); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`; };
  const epoch = (t) => Math.floor(t / 1000);
  for (const stamp of [sql, epoch]) {
    // Both copies stamp the same reading of the clock for their n-th write, so that nothing here
    // is left to whether two requests fell in the same second.
    const readings = [];
    const copy = () => {
      const seeded = Date.now() - 86_400_000;
      const state = { settings: { theme: 'light', updated_at: stamp(seeded) }, notes: [{ id: 1, text: 'seed', created_at: stamp(seeded) }], writes: 0 };
      const now = () => (readings[state.writes++] ??= Date.now());
      return createServer((req, res) => {
        const route = `${req.method} ${req.url.split('?')[0]}`;
        let status = 200;
        let body;
        if (route === 'GET /settings') body = state.settings;
        else if (route === 'PUT /settings') body = state.settings = { theme: 'dark', updated_at: stamp(now()) };
        else if (route === 'GET /notes') body = { items: state.notes.slice(-5), total: state.notes.length };
        else if (route === 'GET /notes/latest') body = state.notes[state.notes.length - 1];
        else if (route === 'POST /notes') { status = 201; state.notes.push(body = { id: state.notes.length + 1, text: 'note', created_at: stamp(now()) }); }
        else { status = 404; body = { error: 'not found' }; }
        req.resume();
        req.on('end', () => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); });
      });
    };
    const [b, c] = [await serve(copy()), await serve(copy())];
    const dir = scratch({
      'calls.yaml': 'requests:\n  - { name: read settings, path: /settings }\n  - { name: list notes, path: /notes }\n  - { name: latest note, path: /notes/latest }\n  - { name: update settings, method: PUT, path: /settings, body: { theme: dark } }\n  - { name: add note, method: POST, path: /notes, body: { text: note } }\n',
      'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${b}" }\n  candidate: { url: "${c}" }\nsources:\n  - requests: ./calls.yaml\nidentity:\n  discover: 0\n`,
    });
    const runs = [];
    for (let i = 0; i < 5; i++) {
      const run = await parity(['compare', '--quiet'], { cwd: dir });
      assert.ok([0, 4].includes(run.code), run.stdout + run.stderr);
      runs.push(readReport(dir));
    }
    assert.deepEqual(unstable(runs), []);
    for (const report of runs) {
      assert.deepEqual(
        report.scenarios.map((s) => [s.name, `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`]),
        [['read settings', 'unchanged'], ['list notes', 'unchanged'], ['latest note', 'unchanged'], ['update settings', 'inconclusive:rule_needed'], ['add note', 'inconclusive:rule_needed']],
      );
      assert.doesNotMatch(JSON.stringify(report), /taken from a (server's )?clock (during|while)/);
    }
  }
});

// F02, H4: the evaluation restores state before each of its identical runs through
// `state.reset`, and a reset that makes records stamps them from each environment's own clock,
// inside the run. What a read then shows is a time each environment recorded for itself during
// this run: the same on both sides when the two stamped within the same tick, a tick apart
// otherwise. Asked again, both give it again, so it used to be compared by value: a match in
// the runs where the stamps coincided and `inconclusive:rule_needed` in the others, and a
// change where a number that is not named as a time differed by one. It lies within the time
// of the reset on each environment's clock, so the run made them record it: it is unsettled in
// every run, with the same proposals, and the proposed rules settle it in every run.
test('F02: with a reset that stamps its records, a read has the same outcome whether the two stamps agree or not', async () => {
  const pad = (n) => String(n).padStart(2, '0');
  const sql = (t) => { const d = new Date(t); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`; };
  const epoch = (t) => Math.floor(t / 1000);
  for (const [stamp, text] of [[sql, true], [epoch, false]]) {
    // Both copies stamp the same reading of the clock for their n-th reset, and on every second
    // reset the candidate's falls in the next second: nothing is left to when two requests
    // happened to arrive.
    const readings = [];
    const copy = (candidate) => {
      const state = { resets: 0 };
      const reset = () => {
        const n = state.resets++;
        const at = (readings[n] ??= Date.now()) + (candidate && n % 2 === 1 ? 1000 : 0);
        state.settings = { theme: 'light', updated_at: stamp(at), revision: stamp(at) };
        state.notes = [{ id: 1, text: 'seed', created_at: stamp(at) }];
      };
      reset();
      return createServer((req, res) => {
        const route = `${req.method} ${req.url.split('?')[0]}`;
        let status = 200;
        let body;
        if (route === 'POST /__reset') { reset(); body = { ok: true }; }
        else if (route === 'GET /settings') body = state.settings;
        else if (route === 'GET /notes') body = { items: state.notes, total: state.notes.length };
        else if (route === 'GET /notes/1') body = state.notes[0];
        else { status = 404; body = { error: 'not found' }; }
        req.resume();
        req.on('end', () => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); });
      });
    };
    const [b, c] = [await serve(copy(false)), await serve(copy(true))];
    const dir = scratch({
      'calls.yaml': 'requests:\n  - { name: read settings, path: /settings }\n  - { name: list notes, path: /notes }\n  - { name: first note, path: /notes/1 }\n',
      'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${b}" }\n  candidate: { url: "${c}" }\nsources:\n  - requests: ./calls.yaml\nidentity:\n  discover: 0\nstate:\n  reset:\n    - request: POST /__reset\n`,
    });
    const block = async (count) => {
      const runs = [];
      for (let i = 0; i < count; i++) {
        const run = await parity(['compare', '--quiet'], { cwd: dir });
        assert.ok([0, 4].includes(run.code), run.stdout + run.stderr);
        runs.push(readReport(dir));
      }
      return runs;
    };
    const outcomes = (report) => report.scenarios.map((s) => `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`);
    const proposed = (report) => (report.suggestions ?? []).map((s) => `${s.rule.kind} ${s.rule.operation} ${s.rule.path}`);

    const before = await block(4);
    assert.deepEqual(unstable(before), []);
    for (const report of before) {
      assert.deepEqual(outcomes(report), ['inconclusive:rule_needed', 'inconclusive:rule_needed', 'inconclusive:rule_needed']);
      assert.deepEqual(proposed(report), proposed(before[0]));
      assert.equal(report.summary.changed, 0);
      assert.match(JSON.stringify(report), /each environment recorded its own during this run/);
    }
    // A rule for each time written as text, in every run; none for a number.
    assert.equal(proposed(before[0]).length, text ? 4 : 0, JSON.stringify(proposed(before[0])));
    if (!text) continue;
    const accept = await parity(['rules', 'accept', ...before[0].suggestions.map((s) => s.rule.id)], { cwd: dir });
    assert.equal(accept.code, 0, accept.stdout + accept.stderr);
    const after = await block(4);
    assert.deepEqual(unstable(after), []);
    for (const report of after) {
      assert.deepEqual(outcomes(report), ['unchanged', 'unchanged', 'unchanged']);
      assert.deepEqual(report.suggestions ?? [], []);
    }
  }
});
