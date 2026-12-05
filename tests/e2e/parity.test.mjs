// End-to-end tests: the real `parity` binary against two in-process instances
// of the Shop API example. Run with `npm run test:e2e` after `cargo build`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync, existsSync, rmSync } from 'node:fs';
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
  // Said once, as the outcome of the run, and not under each of its scenarios.
  assert.match(run.stdout, /✗ http:\/\/127\.0\.0\.1:9 \(candidate\) did not answer: connection refused\. Is it running\?/);

  // Policy decides whether that fails the build — but a run that compared nothing never passes,
  // whatever the policies are set to (F87): `inconclusive=ignore` is about scenarios, not about a
  // run with nothing in it.
  const warned = await parity(['compare', '--baseline', baseline.url, '--candidate', dead, '--filter', 'openapi:GET *', '--policy', 'environment_errors=warn'], { cwd: dir });
  assert.equal(warned.code, 4);
  const ignored = await parity(['compare', '--baseline', baseline.url, '--candidate', dead, '--filter', 'openapi:GET *', '--policy', 'environment_errors=ignore', '--policy', 'inconclusive=ignore'], { cwd: dir });
  assert.equal(ignored.code, 4);
  assert.equal(readReport(dir).policy.verdict, 'fail');
  assert.match(ignored.stdout, /✗ http:\/\/127\.0\.0\.1:9 \(candidate\) did not answer/);
  assert.match(ignored.stdout, /no scenario produced a comparison/);
});

test('timeouts are environment errors', async () => {
  const dir = scratch({
    // The one operation there is takes longer than the timeout on servers that are running.
    'parity.yaml': `version: 1\nsources:\n  - requests:\n      - name: Slow endpoint\n        path: /slow\n        query: { ms: 3000 }\nexecution:\n  timeout_ms: 300\n`,
  });
  const run = await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url], { cwd: dir });
  assert.equal(run.code, 2, run.stdout + run.stderr);
  const [scenario] = readReport(dir).scenarios;
  assert.equal(scenario.outcome, 'error');
  assert.equal(scenario.reason_code, 'timeout');
  // The servers answer (their own address, if nothing else): the operation is what failed.
  assert.match(scenario.reason, /^Both environments failed — baseline: no complete response within 300 ms; candidate: no complete response within 300 ms\.$/);
  assert.ok(!/did not answer/.test(run.stdout + run.stderr), run.stdout);

  // Beside a request that is answered it is the same error, and the other is compared.
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nsources:\n  - requests:\n      - name: Health\n        path: /health\n        compare: { body: ignore }\n      - name: Slow endpoint\n        path: /slow\n        query: { ms: 3000 }\nexecution:\n  timeout_ms: 300\n`);
  const beside = await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url], { cwd: dir });
  assert.equal(beside.code, 2, beside.stdout + beside.stderr);
  const slow = readReport(dir).scenarios.find((s) => s.name === 'Slow endpoint');
  assert.equal(slow.reason_code, 'timeout');
  assert.match(slow.reason, /^Both environments failed — /);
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
  // F95: a variable is needed where a request is about to carry it. Checking the configuration
  // sends nothing: it names the variable and goes on. The comparison stops before it sends.
  run = await parity(['validate'], { cwd: dir });
  assert.equal(run.code, 0);
  assert.match(run.stderr, /warning: .*MISSING_TOKEN/);
  run = await parity(['compare', '--candidate', 'http://localhost:1'], { cwd: dir });
  assert.equal(run.code, 3);
  assert.match(run.stderr, /error: .*MISSING_TOKEN.*the baseline environment needs/);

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
  // The nondeterministic endpoint beside a read that matches: inconclusive warns by default, is
  // ignored on request, fails on request.
  const mixed = [...args, '--filter', 'openapi:GET /health#valid', '--filter', 'request:admin-statistics'];
  assert.equal((await parity([...mixed, '--policy', 'inconclusive=ignore'], { cwd: dir })).code, 0);
  // (A run without warnings has no `warnings` in its report.)
  assert.deepEqual((readReport(dir).policy.warnings ?? []).filter((w) => /inconclusive/.test(w)), []);
  assert.equal((await parity(mixed, { cwd: dir })).code, 0);
  assert.ok(readReport(dir).policy.warnings.some((w) => /1 scenario was inconclusive/.test(w)));
  assert.equal((await parity([...mixed, '--policy', 'inconclusive=fail'], { cwd: dir })).code, 4);
  // The nondeterministic endpoint alone is a run that compared nothing. No policy makes that a
  // pass (F87): it exited 0 under `inconclusive=ignore`, with a pass mark beside "Nothing was compared".
  const only = [...args, '--filter', 'openapi:GET /health#valid'];
  const empty = await parity([...only, '--policy', 'inconclusive=ignore'], { cwd: dir });
  assert.equal(empty.code, 4);
  assert.match(empty.stdout, /✗ Nothing was compared/);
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
  assert.match(shown.stdout, /sets aside\s+Two timestamps in the same format at this location that are no more than 60 seconds apart/);
  assert.match(shown.stdout, /compares\s+Both sides must have a valid/);
  assert.match(shown.stdout, /evidence\s+Both values are timestamps no more than a minute apart\. The baseline gives the same value every time/);
  assert.match(shown.stdout, /could hide\s+A timestamp that is wrong by less than the allowance/);
  assert.match(shown.stdout, /changes\s+1 difference in 1 scenario/);

  // Nothing is accepted without being named or shown (`accept --all` prints each rule with what it
  // could hide: cli-robustness.test.mjs), and nothing is decided on a CI runner, by name or all at once.
  assert.equal((await run(['rules', 'accept'])).code, 3);
  for (const which of [[clock], ['--all']]) {
    const ci = await run(['rules', 'accept', ...which], { CI: 'true' });
    assert.equal(ci.code, 3);
    assert.match(ci.stderr, /not accepted, refused or removed on a CI runner/);
  }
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

// F71: a single request that creates a resource, whatever file it came from. Each environment
// issues its own identifier and no later request confirms either one.
test('F71: a lone create whose identifier differs is explained as that, from curl as from a description, and pairs nothing', async () => {
  const api = (start, status = 'pending') => new Promise((resolve) => {
    let next = start;
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        const [code, body] = req.method === 'POST' && req.url === '/orders' ? [201, { id: `ord_${++next}`, status, quantity: 1 }]
          : req.method === 'GET' && req.url === '/health' ? [200, { ok: true }]
          : [404, { error: 'no such route' }];
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
  const calls = "curl https://shop.example.test/health\ncurl -X POST https://shop.example.test/orders -H 'content-type: application/json' -d '{\"sku\":\"BOOK-001\",\"quantity\":1}'\n";
  const created = (report) => report.scenarios.find((s) => s.steps.some((step) => step.baseline?.request?.method === 'POST'));

  // The same code on both sides, each numbering its orders from its own start.
  let dir = scratch({ 'calls.sh': calls });
  let run = await parity(['compare', '--baseline', await api(1000), '--candidate', await api(7300), '--curl', 'calls.sh'], { cwd: dir });
  let order = created(readReport(dir));
  assert.equal(run.code, 0, run.stdout + run.stderr);
  assert.equal(order.outcome, 'inconclusive', 'not a change in behaviour, and not a match');
  assert.equal(order.reason_code, 'identity_unresolved');
  assert.match(order.reason, /created a resource in each environment/);
  assert.match(order.reason, /nothing confirms/);
  assert.deepEqual(diffs(order).map((d) => [d.path, d.unsettled]), [['$.id', 'identity']]);
  assert.match(run.stdout, /created a resource in each environment/, 'and the terminal says why');

  // Generated from a description, the same request gets the same answer.
  dir = scratch({
    'openapi.yaml': "openapi: 3.0.0\ninfo: { title: t, version: '1' }\npaths:\n  /orders:\n    post:\n      requestBody:\n        required: true\n        content:\n          application/json:\n            schema: { type: object, required: [sku, quantity], properties: { sku: { type: string, example: BOOK-001 }, quantity: { type: integer, example: 1 } } }\n      responses:\n        '201':\n          description: created\n          content:\n            application/json:\n              schema: { type: object, properties: { id: { type: string }, status: { type: string } } }\n",
  });
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${await api(1000)}" }\n  candidate: { url: "${await api(7300)}" }\nsources:\n  - openapi: ./openapi.yaml\n`);
  await parity(['compare'], { cwd: dir });
  order = byId(readReport(dir), 'openapi:POST /orders#valid');
  assert.equal(`${order.outcome}:${order.reason_code}`, 'inconclusive:identity_unresolved');

  // Nothing was paired: a difference beside the identifier is still a change,
  dir = scratch({ 'calls.sh': calls });
  run = await parity(['compare', '--baseline', await api(1000), '--candidate', await api(7300, 'queued'), '--curl', 'calls.sh'], { cwd: dir });
  order = created(readReport(dir));
  assert.equal(run.code, 1, run.stdout + run.stderr);
  assert.equal(order.outcome, 'changed');
  assert.deepEqual(diffs(order).filter((d) => !d.unsettled).map((d) => d.path), ['$.status']);

  // and the same identifier from both is simply equal.
  dir = scratch({ 'calls.sh': calls });
  run = await parity(['compare', '--baseline', await api(1000), '--candidate', await api(1000), '--curl', 'calls.sh'], { cwd: dir });
  order = created(readReport(dir));
  assert.equal(run.code, 0, run.stdout + run.stderr);
  assert.equal(`${order.outcome} (${order.equivalence})`, 'unchanged (observed)');
});

// ───────────────────────────── what a run may call a pass ─────────────────────────────
// Review findings F14, F16, F61, F78, F87, F89: the exit code and the headline of runs in which
// nothing of substance was compared. Each server here answers on loopback only.

/** A server that answers every request through `answer(req) -> [status, headers, body]`. */
function answering(answer) {
  return createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const [status, headers, body] = answer(req);
      res.writeHead(status, headers);
      res.end(body);
    });
  });
}
const SIGN_IN = '<!doctype html><title>Sign in</title><form method="post" action="/login"></form>';
const things = (req) => {
  const known = { '/things': [{ id: 1 }], '/things/1': { id: 1 }, '/health': { status: 'ok' } }[req.url];
  return known ? [200, { 'content-type': 'application/json' }, JSON.stringify(known)] : [404, { 'content-type': 'application/json' }, '{"error":"no such route"}'];
};
const THINGS = 'requests:\n  - { name: things, path: /things }\n  - { name: one thing, path: /things/1 }\n  - { name: health, path: /health }\n';
const project = (b, c, sources, files) => scratch({ ...files, 'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${b}" }\n  candidate: { url: "${c}" }\nsources:\n${sources}` });
const lastMarked = (stdout) => stdout.split('\n').filter((line) => /^\s*[✓✗] /.test(line)).pop()?.trim();

// F14, F16
test('a redirect or a sign-in page from both environments is not a pass, whatever the scenarios came from', async () => {
  const wall = await serve(answering(() => [302, { location: '/login' }, '']));
  const wall2 = await serve(answering(() => [302, { location: '/login' }, '']));
  let dir = project(wall, wall2, '  - requests: ./calls.yaml\n', { 'calls.yaml': THINGS });
  let run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 4, run.stdout);
  assert.equal(lastMarked(run.stdout), '✗ Nothing was verified: 3 scenarios matched only on a redirect');
  assert.match(run.stdout, /3 scenarios matched only on a redirect — not exercised/);
  assert.match(run.stdout, /unchanged: 0 on a successful response · 3 on a redirect nothing declares \(not exercised\)/);
  let report = readReport(dir);
  assert.deepEqual(report.summary.matched, { success: 0, expected_error: 0, unsettled_error: 0, unexpected_error: 0, redirect: 3 });
  assert.ok(report.scenarios.every((s) => s.outcome === 'unchanged' && s.matched === 'redirect'));

  // The same wall as a page with status 200, for a recording, cURL commands and a workflow.
  const page = await serve(answering(() => [200, { 'content-type': 'text/html; charset=utf-8' }, SIGN_IN]));
  const page2 = await serve(answering(() => [200, { 'content-type': 'text/html; charset=utf-8' }, SIGN_IN]));
  const har = JSON.stringify({ log: { version: '1.2', entries: ['/things', '/things/1'].map((p) => ({ request: { method: 'GET', url: `http://api.example.test${p}`, headers: [] }, response: { status: 200, content: { mimeType: 'application/json', text: '{"ok":true}' } } })) } });
  const sources = {
    har: [{ 'session.har': har }, '  - har: ./session.har\n', /where the recording this request was imported from saw JSON/],
    curl: [{ 'calls.sh': 'curl http://api.example.test/things\ncurl http://api.example.test/things/1\n' }, '  - curl: ./calls.sh\n', /it was sent asking for JSON/],
    workflows: [{ 'flows/read.yaml': 'name: read\nsteps:\n  - request: GET /things\n  - request: GET /things/1\n' }, '  - workflows: ./flows\n', /it was sent asking for JSON/],
  };
  for (const [name, [files, source, said]] of Object.entries(sources)) {
    dir = project(page, page2, source, {});
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), text);
    }
    run = await parity(['compare'], { cwd: dir });
    assert.equal(run.code, 4, `${name}: ${run.stdout}`);
    assert.equal(lastMarked(run.stdout), '✗ Nothing was compared', name);
    report = readReport(dir);
    assert.ok(report.scenarios.every((s) => s.outcome === 'inconclusive' && s.reason_code === 'not_the_operation'), name);
    assert.match(report.scenarios[0].reason, said, name);
    assert.ok(report.policy.warnings.some((w) => /web page/.test(w)), name);
  }

  // `parity import` writes what the recording saw as the kind of answer to expect, and nothing else of it.
  dir = scratch({ 'session.har': har });
  const imported = await parity(['import', 'session.har', '--stdout'], { cwd: dir });
  assert.equal(imported.code, 0, imported.stdout + imported.stderr);
  assert.match(imported.stdout, /recorded:\n\s+status: 200\n\s+type: application\/json/);
  assert.doesNotMatch(imported.stdout, /expect:/);
});

// F61, F87
test('a run in which nothing matched on a successful response is not a pass under any policy', async () => {
  const dead = () => answering(() => [404, { 'content-type': 'text/html' }, '<html><body><h1>404 Not Found</h1><hr>nginx</body></html>']);
  const [b, c] = [await serve(dead()), await serve(dead())];
  const spec = JSON.stringify({
    openapi: '3.0.3',
    info: { title: 't', version: '1' },
    paths: { '/users': { get: { parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100 } }], responses: { 200: { description: 'ok', content: { 'application/json': { schema: { type: 'array', items: { type: 'object' } } } } } } } } },
  });
  const dir = project(b, c, '  - openapi: ./openapi.json\n', { 'openapi.json': spec });
  // Only requests built to be rejected: equal 404s are "the expected error" for each of them.
  let run = await parity(['compare', '--tag', 'invalid_type'], { cwd: dir });
  assert.equal(run.code, 4, run.stdout);
  assert.match(lastMarked(run.stdout), /^✗ Nothing was verified: \d+ scenarios? matched only on the errors they were built to provoke$/);
  let report = readReport(dir);
  assert.equal(report.summary.matched.success, 0);
  assert.equal(report.summary.matched.expected_error, report.summary.total);
  assert.ok(report.policy.violations.some((v) => /no scenario matched on a successful response/.test(v)));

  // `inconclusive=ignore` does not make it a pass, with every scenario or with none. (A project
  // whose sources hold no scenario; a filter that leaves every scenario out is a usage error.)
  const without = project(b, c, '  - requests: ./calls.yaml\n', { 'calls.yaml': 'requests: []\n' });
  for (const [where, extra] of [[dir, []], [dir, ['--tag', 'invalid_type']], [without, []]]) {
    run = await parity(['compare', ...extra, '--policy', 'inconclusive=ignore', '--policy', 'environment_errors=ignore'], { cwd: where });
    assert.equal(run.code, 4, `${where === without ? 'no scenario' : extra.join(' ')}: ${run.stdout}`);
    assert.equal(readReport(where).policy.verdict, 'fail');
    assert.doesNotMatch(run.stdout, /✓/, 'no pass mark on a run that verified nothing');
  }

  // What its author declared as the behaviour under test is what lets such a run pass, and the report records it.
  const declared = project(b, c, '  - requests: ./calls.yaml\n', { 'calls.yaml': 'requests:\n  - { name: gone, path: /users, expect: { status: 404 } }\n' });
  run = await parity(['compare'], { cwd: declared });
  assert.equal(run.code, 0, run.stdout);
  report = readReport(declared);
  assert.equal(report.summary.declared, 1);
  assert.deepEqual(report.scenarios[0].steps[0].expected_status, [404]);
});

// F78
test('an environment that answers every request with the same "not found" is named, and every difference is reported as the change it is', async () => {
  const [b, c] = [await serve(answering(things)), await serve(answering(things))];
  const dir = project(b, `${c}/v2`, '  - requests: ./calls.yaml\n', { 'calls.yaml': THINGS });
  let run = await parity(['compare'], { cwd: dir });
  // One environment answers and the other does not: a difference between them, whatever its cause.
  assert.equal(run.code, 1, run.stdout);
  assert.equal(lastMarked(run.stdout), '✗ Behaviour changed in 3 of 3 scenarios');
  // What was missing is said, before anything else the run warns about: which environment, what it answered
  // every request with, and what to check.
  const said = /the candidate environment answered all 3 requests, to 3 different addresses, with one and the same response \(404 Not Found, `application\/json`, \d+ bytes\), while the baseline answered them differently: its URL or base path looks wrong, or it serves none of what this run asks for\. The differences are reported as they compared\. Check `environments\.candidate\.url` \(and `base_path` on the source\) before reading them as a change in behaviour/;
  assert.match(run.stdout, said);
  let report = readReport(dir);
  assert.equal(report.summary.changed, 3);
  assert.ok(report.scenarios.every((s) => s.outcome === 'changed' && !s.reason_code));
  assert.deepEqual(report.policy.violations, ['3 scenarios with behavioural changes']);
  assert.match(report.policy.warnings[0], said);
  assert.equal(report.policy.verdict, 'fail');

  // A project that lets changes through exits as its policy says, with the same statement.
  run = await parity(['compare', '--policy', 'unexpected_changes=warn'], { cwd: dir });
  assert.equal(run.code, 0, run.stdout);
  assert.match(run.stdout, said);
  assert.equal(readReport(dir).summary.changed, 3);

  // The right address again: a clean pass.
  const right = project(b, c, '  - requests: ./calls.yaml\n', { 'calls.yaml': THINGS });
  const clean = await parity(['compare'], { cwd: right });
  assert.equal(clean.code, 0, clean.stdout);
  assert.equal(lastMarked(clean.stdout), '✓ No behavioural changes across 3 scenarios');
  assert.doesNotMatch(clean.stdout, /answered all/);
});

// F89
test('baseline and candidate at one address are never a pass, and the report says why', async () => {
  const one = await serve(answering(things));
  const dir = project(one, one, '  - requests: ./calls.yaml\n', { 'calls.yaml': THINGS });
  const run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 4, run.stdout);
  assert.match(run.stderr, /baseline and candidate are the same environment/);
  assert.equal(lastMarked(run.stdout), '✗ Nothing was compared');
  const report = readReport(dir);
  assert.equal(report.policy.verdict, 'fail');
  assert.match(report.policy.violations[0], /baseline and candidate are one environment: the same address/);
  assert.equal(report.summary.unchanged, 0);
  assert.ok(report.scenarios.every((s) => s.outcome === 'inconclusive' && s.reason_code === 'same_environment'));
  const markdown = (await parity(['report', '--format', 'markdown'], { cwd: dir })).stdout;
  assert.match(markdown, /the same address/);
  // Asked for the outcome alone (-q), the notice before the run is not printed: it is a warning
  // about the run, and what it says is in the report, in the exit code and in the line under the outcome.
  const quiet = await parity(['compare', '-q'], { cwd: dir });
  assert.equal(quiet.code, 4);
  const [outcome, why, ...more] = quiet.stdout.trim().split('\n');
  assert.equal(outcome, '✗ Nothing was compared');
  assert.match(why, /^\s+policy: baseline and candidate are one environment: .+ → exit 4$/);
  assert.deepEqual(more, []);
  assert.equal(quiet.stderr, '');

  // One address reached as two environments (a header selects the version) is compared as two.
  const two = scratch({ 'calls.yaml': THINGS, 'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${one}" }\n  candidate: { url: "${one}", headers: { X-Version: next } }\nsources:\n  - requests: ./calls.yaml\n` });
  const compared = await parity(['compare'], { cwd: two });
  assert.equal(compared.code, 0, compared.stdout + compared.stderr);
  assert.doesNotMatch(compared.stderr, /same environment/);
});

// ───────────────────────────── the same, as it was found again ─────────────────────────────
// What an independent check of the fixes above found (F16, F29, F78): the forms the first tests
// did not use. Loopback only.

// F16
test('a sign-in page is not a pass for commands copied from a browser, for a status named with expect, or for a collection that accepts anything', async () => {
  const page = () => answering(() => [200, { 'content-type': 'text/html; charset=utf-8' }, SIGN_IN]);
  const [b, c] = [await serve(page()), await serve(page())];
  const copied = (accept) => ['/things', '/things/1', '/health'].map((p) => `curl 'http://api.example.test${p}' -H 'accept: ${accept}' -H 'user-agent: Mozilla/5.0' --compressed`).join('\n') + '\n';
  const item = (p) => ({ name: `GET ${p}`, request: { method: 'GET', header: [{ key: 'Accept', value: '*/*' }], url: { raw: `{{baseUrl}}${p}`, host: ['{{baseUrl}}'], path: p.split('/').filter(Boolean) } } });
  const collection = JSON.stringify({ info: { name: 'c', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: ['/things', '/things/1'].map(item) });
  const cases = {
    'a browser\'s script (accept: */*)': [{ 'calls.sh': copied('*/*') }, '  - curl: ./calls.sh\n'],
    'an HTTP library (application/json, text/plain, */*)': [{ 'calls.sh': copied('application/json, text/plain, */*') }, '  - curl: ./calls.sh\n'],
    'a collection whose requests accept anything': [{ 'c.json': collection }, '  - postman: ./c.json\n'],
    'a request whose expect names the status': [{ 'calls.yaml': 'requests:\n  - { name: things, path: /things, expect: { status: 200 } }\n  - { name: one thing, path: /things/1, expect: { status: [200, 201] } }\n' }, '  - requests: ./calls.yaml\n'],
  };
  for (const [name, [files, source]] of Object.entries(cases)) {
    const dir = project(b, c, source, files);
    const run = await parity(['compare'], { cwd: dir });
    assert.equal(run.code, 4, `${name}: ${run.stdout}`);
    assert.equal(lastMarked(run.stdout), '✗ Nothing was compared', name);
    const report = readReport(dir);
    assert.ok(report.scenarios.every((s) => s.outcome === 'inconclusive' && s.reason_code === 'not_the_operation'), name);
    assert.equal(report.summary.matched.success, 0, name);
    assert.equal(report.summary.declared, undefined, name);
  }

  // A cURL command's own Accept header is not imported: the request file carries none, and the
  // request goes out asking for JSON as every imported request does.
  const dir = scratch({ 'calls.sh': copied('*/*') });
  const imported = await parity(['import', 'calls.sh', '--stdout'], { cwd: dir });
  assert.equal(imported.code, 0, imported.stdout + imported.stderr);
  assert.doesNotMatch(imported.stdout, /accept/i);
});

// F16, H6
test('commands copied from a browser are still asked as JSON, so the credential check sees a refusal', async () => {
  const GOOD = 'good-token-1234567890';
  // Answers by the Accept header: a JSON 401 to a client that puts JSON first, a redirect to the
  // sign-in page to everyone else.
  const application = () => answering((req) => {
    const jsonFirst = /json/.test(String(req.headers.accept ?? '').split(',')[0]);
    if (req.headers.authorization !== `Bearer ${GOOD}`) return jsonFirst ? [401, { 'content-type': 'application/json' }, '{"message":"Unauthenticated."}'] : [302, { location: '/login' }, ''];
    return [200, { 'content-type': 'application/json' }, JSON.stringify({ path: req.url })];
  });
  const [b, c] = [await serve(application()), await serve(application())];
  const calls = ['/things', '/things/1', '/health'].map((p) => `curl 'http://api.example.test${p}' -H 'accept: */*' -H 'authorization: Bearer ${GOOD}' --compressed`).join('\n') + '\n';
  const configured = (candidateToken) => scratch({ 'calls.sh': calls, 'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${b}", auth: { bearer: "${GOOD}" } }\n  candidate: { url: "${c}", auth: { bearer: "${candidateToken}" } }\nsources:\n  - curl: ./calls.sh\n` });

  let dir = configured('wrong-token-000000000');
  let run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 2, run.stdout);
  let report = readReport(dir);
  assert.equal(report.credentials.baseline, 'accepted');
  assert.equal(report.credentials.candidate, 'rejected');
  assert.ok(report.preflight, 'stopped by the credential check');
  assert.match(run.stdout, /the candidate environment rejects the credentials/);
  assert.doesNotMatch(run.stdout, /Behaviour changed/);
  assert.doesNotMatch(run.stdout + run.stderr + JSON.stringify(report), /good-token-1234567890|wrong-token-000000000/);

  dir = configured(GOOD);
  run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 0, run.stdout);
  report = readReport(dir);
  assert.equal(report.credentials.candidate, 'accepted');
  assert.equal(report.summary.matched.success, 3);
});

// F16
test('two different pages where a recording saw JSON are a change, as they were', async () => {
  const pages = (version) => answering((req) => (req.url === '/api/ok' ? [200, { 'content-type': 'application/json' }, '{"ok":true}'] : [200, { 'content-type': 'text/html' }, `<!doctype html><title>App ${version}</title><div id="app"></div>`]));
  const [b, c] = [await serve(pages(1)), await serve(pages(2))];
  const har = JSON.stringify({ log: { version: '1.2', entries: ['/api/ok', '/api/a', '/api/b'].map((p) => ({ request: { method: 'GET', url: `http://api.example.test${p}`, headers: [] }, response: { status: 200, content: { mimeType: 'application/json', text: '{"ok":true}' } } })) } });
  const dir = project(b, c, '  - har: ./session.har\n', { 'session.har': har });
  const run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 1, run.stdout);
  assert.equal(lastMarked(run.stdout), '✗ Behaviour changed in 2 of 3 scenarios');
  const report = readReport(dir);
  assert.deepEqual(report.scenarios.map((s) => s.outcome).sort(), ['changed', 'changed', 'unchanged']);
});

// F29
test('a description whose response key is not a status is read, not crashed on', async () => {
  const [b, c] = [await serve(answering(things)), await serve(answering(things))];
  for (const key of ['✓', 'éx', '默', 'x-note']) {
    const spec = JSON.stringify({ openapi: '3.0.3', info: { title: 't', version: '1' }, paths: { '/things': { get: { responses: { 200: { description: 'ok', content: { 'application/json': { schema: { type: 'array', items: { type: 'object' } } } } }, [key]: { description: 'something else' } } } } } });
    const dir = project(b, c, '  - openapi: ./openapi.json\n', { 'openapi.json': spec });
    const validated = await parity(['validate'], { cwd: dir });
    assert.equal(validated.code, 0, `${key}: ${validated.stdout}${validated.stderr}`);
    const run = await parity(['compare', '--tag', 'valid'], { cwd: dir });
    assert.equal(run.code, 0, `${key}: ${run.stdout}${run.stderr}`);
    assert.doesNotMatch(run.stderr, /panicked/, key);
  }
});

// F78
test('a wrong base path is named whatever its "not found" looks like: as one and the same response, or as nothing but "not found" where it repeats the path', async () => {
  const api = (echo) => answering((req) => {
    const known = { '/a': { id: 'a' }, '/b': { id: 'b' }, '/c': [1, 2, 3] }[req.url];
    if (known) return [200, { 'content-type': 'application/json' }, req.method === 'HEAD' ? '' : JSON.stringify(known)];
    // As a framework's own "not found": the path it was asked for is in the body. Or one document for everything.
    return echo
      ? [404, { 'content-type': 'text/html; charset=utf-8' }, `<pre>Cannot ${req.method} ${req.url}</pre>`]
      : [404, { 'content-type': 'application/json' }, req.method === 'HEAD' ? '' : '{"error":"no such route"}'];
  });
  const json = { 200: { description: 'ok', content: { 'application/json': { schema: { type: 'object' } } } } };
  const spec = JSON.stringify({ openapi: '3.0.3', info: { title: 't', version: '1' }, paths: { '/a': { get: { responses: json }, head: { responses: { 200: { description: 'exists' } } } }, '/b': { get: { responses: json } }, '/c': { get: { responses: json } } } });

  // One document for every address, and nothing to HEAD: one and the same response. Every difference is
  // reported as it compared, and the run names the environment first.
  let [b, c] = [await serve(api(false)), await serve(api(false))];
  let dir = project(b, `${c}/v2`, '  - openapi: ./openapi.json\n', { 'openapi.json': spec });
  let run = await parity(['compare', '--tag', 'valid'], { cwd: dir });
  assert.equal(run.code, 1, run.stdout);
  assert.equal(lastMarked(run.stdout), '✗ Behaviour changed in 4 of 4 scenarios');
  assert.match(run.stdout, /the candidate environment answered all 4 requests, to 4 different addresses, with one and the same response \(404 Not Found, `application\/json`, \d+ bytes\), while the baseline answered them differently: its URL or base path looks wrong/);
  let report = readReport(dir);
  assert.equal(report.summary.changed, 4);
  assert.ok(report.scenarios.every((s) => s.outcome === 'changed'));
  assert.deepEqual(report.policy.violations, ['4 scenarios with behavioural changes']);

  // The path repeated in each answer: the candidate told the requests apart, as an API that lost its records
  // does. Every difference is reported, and the run says what it saw and where to look.
  [b, c] = [await serve(api(true)), await serve(api(true))];
  dir = project(b, `${c}/v2`, '  - openapi: ./openapi.json\n', { 'openapi.json': spec });
  run = await parity(['compare', '--tag', 'valid'], { cwd: dir });
  assert.equal(run.code, 1, run.stdout);
  assert.equal(lastMarked(run.stdout), '✗ Behaviour changed in 4 of 4 scenarios');
  assert.match(run.stdout, /warning: the candidate environment answered all 4 requests, to 4 different addresses, with 404 Not Found and nothing else, while the baseline answered them differently\. The differences are reported as they compared\. If they are not the change under test, check `environments\.candidate\.url` \(and `base_path` on the source\): this is also what a wrong address looks like/);
  report = readReport(dir);
  assert.equal(report.summary.changed, 4);
  assert.deepEqual(report.policy.violations, ['4 scenarios with behavioural changes']);
});

// F78
test('an answer that is asked for is not held against an environment: two copies of a site pass, a changed page and a regression behind an expected 404 are changes', async () => {
  const html = { 'content-type': 'text/html; charset=utf-8' };
  const site = (price) => answering((req) => ({
    '/': [200, html, '<!doctype html><title>Home</title><h1>Welcome</h1>'],
    '/about': [200, html, '<!doctype html><title>About</title><p>About us</p>'],
    '/pricing': [200, html, `<!doctype html><title>Pricing</title><p>Plan: ${price}</p>`],
  }[req.url] ?? [404, html, '<!doctype html><title>Not found</title>']));
  const PAGES = 'requests:\n  - { name: home, path: /, headers: { Accept: text/html } }\n  - { name: about, path: /about, headers: { Accept: text/html } }\n  - { name: pricing, path: /pricing, headers: { Accept: text/html } }\n';
  const [b, same, changed] = [await serve(site('9.99')), await serve(site('9.99')), await serve(site('19.99'))];
  const said = /URL or base path|wrong address|environment answered all/;

  // Identical copies, every page asked for: a pass, under the default policy.
  let dir = project(b, same, '  - requests: ./calls.yaml\n', { 'calls.yaml': PAGES });
  let run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 0, run.stdout);
  assert.equal(lastMarked(run.stdout), '✓ No behavioural changes across 3 scenarios');
  assert.doesNotMatch(run.stdout, said);
  let report = readReport(dir);
  assert.ok(report.scenarios.every((s) => s.outcome === 'unchanged' && s.matched === 'success'));
  assert.deepEqual(report.policy.violations, []);
  assert.equal(report.policy.verdict, 'pass');
  const markdown = (await parity(['report', '--format', 'markdown'], { cwd: dir })).stdout;
  assert.match(markdown, /✓ Parity — No behavioural changes across 3 scenarios/);
  assert.doesNotMatch(markdown, /Policy violated/);

  // The same with the header on the environments instead of the requests.
  dir = scratch({
    'calls.yaml': 'requests:\n  - { name: home, path: / }\n  - { name: about, path: /about }\n',
    'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${b}", headers: { Accept: text/html } }\n  candidate: { url: "${same}", headers: { Accept: text/html } }\nsources:\n  - requests: ./calls.yaml\n`,
  });
  run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 0, run.stdout);
  assert.equal(lastMarked(run.stdout), '✓ No behavioural changes across 2 scenarios');

  // One page changed in the candidate: a change, and nobody's address is questioned.
  dir = project(b, changed, '  - requests: ./calls.yaml\n', { 'calls.yaml': PAGES });
  run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 1, run.stdout);
  assert.equal(lastMarked(run.stdout), '✗ Behaviour changed in 1 of 3 scenarios');
  assert.doesNotMatch(run.stdout, said);
  report = readReport(dir);
  assert.deepEqual(report.scenarios.map((s) => s.outcome), ['unchanged', 'unchanged', 'changed']);

  // Requests that expect "not found": the baseline answers it, the candidate now answers 200.
  const json = { 'content-type': 'application/json' };
  const [rejects, leaks] = [
    await serve(answering((req) => [404, json, JSON.stringify({ error: 'not found', path: req.url })])),
    await serve(answering((req) => [200, json, JSON.stringify({ id: 999999, kind: req.url.split('/')[1] })])),
  ];
  const NEGATIVE = 'requests:\n  - { name: missing order, path: /orders/999999, expect: { status: 404 } }\n  - { name: missing user, path: /users/999999, expect: { status: 404 } }\n  - { name: missing item, path: /items/999999, expect: { status: 404 } }\n';
  dir = project(rejects, leaks, '  - requests: ./calls.yaml\n', { 'calls.yaml': NEGATIVE });
  run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 1, run.stdout);
  assert.equal(lastMarked(run.stdout), '✗ Behaviour changed in 3 of 3 scenarios');
  assert.doesNotMatch(run.stdout, said);
  assert.equal(readReport(dir).summary.changed, 3);
});

// H2
test('a body left out of the comparison is matched on the status alone, and a status the step names is still a status alone', async () => {
  // A real baseline, and a candidate that answers every request with `200 {}`.
  const [b, c] = [await serve(answering(things)), await serve(answering(() => [200, { 'content-type': 'application/json' }, '{}']))];
  const calls = (expect) => `requests:\n  - { name: things, path: /things${expect}, compare: { body: ignore } }\n`;
  let dir = project(b, c, '  - requests: ./calls.yaml\n', { 'calls.yaml': calls('') });
  let run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 4, run.stdout);
  assert.equal(lastMarked(run.stdout), '✗ Nothing was verified: 1 scenario matched on a status alone');
  let report = readReport(dir);
  assert.equal(report.scenarios[0].matched, 'status_only');
  assert.match(report.scenarios[0].reason, /leave the body out of the comparison/);
  assert.equal(report.summary.matched.success, 0);

  // Naming the status says that the status is the behaviour under test. The report records that, and the run
  // may pass on it; what matched is still the status, and it is never counted as a success: the stand-in
  // answers with that status as well.
  dir = project(b, c, '  - requests: ./calls.yaml\n', { 'calls.yaml': calls(', expect: { status: 200 }') });
  run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 0, run.stdout);
  report = readReport(dir);
  assert.equal(report.scenarios[0].matched, 'status_only');
  assert.equal(report.summary.matched.success, 0);
  assert.equal(report.summary.declared, 1);
  assert.deepEqual(report.scenarios[0].steps[0].expected_status, [200]);
  assert.match(report.scenarios[0].reason, /The status is the one the step names/);
});
