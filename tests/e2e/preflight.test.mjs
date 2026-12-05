// End-to-end tests of the credential check made before a run: the real `parity` binary
// against small servers started here, on loopback. Requests are counted at the servers.
// Run with `node --test tests/e2e/` after `cargo build`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, cpSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createShop } from '../../examples/shop-api/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const EXAMPLE = path.join(ROOT, 'examples/shop-api');
const BIN = process.env.PARITY_BIN || path.join(ROOT, 'target/debug/parity');
assert.ok(existsSync(BIN), `parity binary not found at ${BIN}; run \`cargo build\` first`);

const GOOD = 'tok-good-0123456789abcdef0123';
const BAD = 'tok-expired-fedcba9876543210';

const servers = [];
after(() => servers.forEach((s) => { s.closeAllConnections?.(); s.close(); }));

/** A server whose every answer comes from `answer({ method, path, query, headers })`. Every request is recorded. */
function serve(answer) {
  const seen = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const out = answer({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers }) ?? { status: 404, body: { message: 'no such route' } };
      seen.push({ method: req.method, url: req.url, path: url.pathname, authorization: req.headers.authorization ?? null, cookie: req.headers.cookie ?? null, status: out.status });
      res.writeHead(out.status, { 'content-type': out.text !== undefined ? 'text/html; charset=utf-8' : 'application/json', ...(out.headers ?? {}) });
      res.end(out.text !== undefined ? out.text : JSON.stringify(out.body ?? {}));
    });
  });
  servers.push(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, seen })));
}

/** An API with operations that answer anyone and operations that need the bearer token. */
const api = ({ open, guarded }) => serve((q) => {
  if (open.includes(q.path)) return { status: 200, body: { path: q.path, version: '1.4.2' } };
  if (!guarded.includes(q.path)) return undefined;
  if (q.headers.authorization !== `Bearer ${GOOD}`) return { status: 401, body: { message: 'who are you?' }, headers: { 'www-authenticate': 'Bearer' } };
  return { status: 200, body: { items: [{ name: 'first', enabled: true }] } };
});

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

function scratch(files = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'parity-e2e-preflight-'));
  for (const [name, contents] of Object.entries(files)) writeFileSync(path.join(dir, name), contents);
  return dir;
}
const readReport = (dir) => JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8'));
const everything = (run, dir) => [run.stdout, run.stderr, readFileSync(path.join(dir, '.parity/report.json'), 'utf8')].join('\n');
const environments = (a, b) => `environments:\n  baseline:\n    url: ${a.url}\n    auth: { bearer: "\${TOKEN_BASELINE}" }\n  candidate:\n    url: ${b.url}\n    auth: { bearer: "\${TOKEN_CANDIDATE}" }\n`;

// F27
test('the bundled example, as shipped, ends with its credentials accepted and no warning about them', async () => {
  const shop = async (variant) => {
    const instance = createShop({ variant });
    await new Promise((resolve) => instance.server.listen(0, '127.0.0.1', resolve));
    servers.push(instance.server);
    return `http://127.0.0.1:${instance.server.address().port}`;
  };
  const [baseline, candidate] = [await shop('baseline'), await shop('candidate')];
  const dir = mkdtempSync(path.join(tmpdir(), 'parity-e2e-preflight-'));
  cpSync(EXAMPLE, dir, { recursive: true, filter: (src) => !src.includes('.parity') });
  const run = await parity(['compare', '--baseline', baseline, '--candidate', candidate], { cwd: dir });
  const report = readReport(dir);
  assert.equal(report.credentials.baseline, 'accepted', run.stdout);
  assert.equal(report.credentials.candidate, 'accepted');
  assert.ok(report.credentials.requests <= 6);
  assert.ok(report.credentials.probes.some((p) => p.request === 'GET /admin/stats' && p.with_credentials === false && p.baseline === 401 && p.candidate === 401), 'accepted because the same request is refused without the token');
  assert.ok(!/credentials work was not established/.test(run.stdout), run.stdout);
  assert.ok((report.policy.warnings ?? []).every((w) => !/credential/i.test(w)), JSON.stringify(report.policy.warnings));
  // Credentials that work ask nothing of the reader: the line about them is printed where
  // everything is (--verbose), and the report holds it either way.
  assert.ok(!/credentials: /.test(run.stdout), run.stdout);
  const full = await parity(['report', '--verbose'], { cwd: dir });
  assert.match(full.stdout, /credentials: accepted by both environments \(\d requests before the run\)/);
});

// F27, F28: a browser recording marks every request, the open ones included.
test('a recording imported with `parity import`: wrong credentials stop the run within six requests, working ones are accepted', async () => {
  const open = ['/api/config', '/api/health'];
  const guarded = ['/api/devices', '/api/drivers', '/api/positions', '/api/geofences'];
  const [a, b] = [await api({ open, guarded }), await api({ open, guarded })];
  const dir = scratch();
  const entry = (p) => ({
    request: { method: 'GET', url: `${a.url}${p}`, headers: [{ name: 'Authorization', value: `Bearer ${GOOD}` }, { name: 'Cookie', value: 'sid=4f1c2d3e4f5a6b7c' }, { name: 'Accept', value: 'application/json' }] },
    response: { status: 200, content: { mimeType: 'application/json', text: '{}' } },
  });
  writeFileSync(path.join(dir, 'session.har'), JSON.stringify({ log: { version: '1.2', entries: [...open, ...guarded].map(entry) } }));
  await parity(['init', '--no-discover', '--baseline', a.url, '--candidate', b.url], { cwd: dir });
  const imported = await parity(['import', 'session.har'], { cwd: dir });
  assert.equal(imported.code, 0, imported.stdout + imported.stderr);
  const requests = readFileSync(path.join(dir, 'tests/parity/requests/session.yaml'), 'utf8');
  assert.equal((requests.match(/credentials: true/g) ?? []).length, 6, 'every recorded request carried the session');
  assert.ok(!requests.includes(GOOD));
  const config = path.join(dir, 'parity.yaml');
  writeFileSync(config, readFileSync(config, 'utf8').replace(`url: ${a.url}\n`, `url: ${a.url}\n    auth: { bearer: "\${TOKEN_BASELINE}" }\n`).replace(`url: ${b.url}\n`, `url: ${b.url}\n    auth: { bearer: "\${TOKEN_CANDIDATE}" }\n`));

  const compare = async (baseline, candidate) => {
    a.seen.length = 0;
    b.seen.length = 0;
    const run = await parity(['compare'], { cwd: dir, env: { TOKEN_BASELINE: baseline, TOKEN_CANDIDATE: candidate } });
    return { run, report: readReport(dir), requests: a.seen.length + b.seen.length };
  };
  // Wrong in both: stopped; the two open operations cost one request each.
  let out = await compare(BAD, BAD);
  assert.equal(out.run.code, 2, out.run.stdout);
  assert.ok(out.report.preflight.rejected.length >= 1);
  assert.ok(out.requests <= 6, `${out.requests} requests reached the servers`);
  assert.equal(out.report.summary.requests, out.requests);
  assert.ok(out.report.scenarios.every((s) => s.outcome === 'skipped' && s.reason_code === 'preflight_rejected'));
  assert.match(out.run.stdout, /rejects? the credentials/);
  assert.ok(!everything(out.run, dir).includes(BAD), 'the credential is in the output');
  assert.ok(a.seen.filter((r) => !r.authorization).every((r) => !r.cookie), 'a request without credentials carries none');
  // Wrong in one: that one is named.
  out = await compare(GOOD, BAD);
  assert.equal(out.run.code, 2);
  assert.deepEqual(out.report.preflight.rejected, ['candidate']);
  assert.equal(out.report.credentials.baseline, 'accepted');
  assert.ok(out.requests <= 6);
  out = await compare(BAD, GOOD);
  assert.equal(out.run.code, 2);
  assert.deepEqual(out.report.preflight.rejected, ['baseline']);
  assert.ok(out.requests <= 6);
  // Working: accepted by both, on an operation that refuses a caller without them, and said so.
  out = await compare(GOOD, GOOD);
  assert.equal(out.run.code, 0, out.run.stdout);
  assert.equal(out.report.preflight, undefined);
  assert.deepEqual([out.report.credentials.baseline, out.report.credentials.candidate], ['accepted', 'accepted']);
  assert.equal(out.report.credentials.baseline_reason, 'answered_with_refused_without');
  assert.ok(out.report.credentials.requests <= 6);
  assert.ok(!/credentials: /.test(out.run.stdout), 'accepted credentials are not a line of the default output');
  assert.match((await parity(['report', '--verbose'], { cwd: dir })).stdout, /credentials: accepted by both environments/);
  assert.ok(!everything(out.run, dir).includes(GOOD));
});

// F25, F28: cURL commands, the token on the protected ones only; an API that says 403.
test('curl commands imported with `parity import`, on an API that answers 403: judged by difference', async () => {
  const forbidding = () => serve((q) => {
    if (q.path === '/api/ping') return { status: 200, body: { pong: true } };
    if (!['/api/orders', '/api/customers', '/api/invoices'].includes(q.path)) return undefined;
    if (q.headers.authorization !== `Bearer ${GOOD}`) return { status: 403, body: { message: 'Forbidden' } };
    return { status: 200, body: { items: [{ name: 'first', total: 12 }] } };
  });
  const [a, b] = [await forbidding(), await forbidding()];
  const dir = scratch({
    'calls.sh': [`curl ${a.url}/api/ping`, ...['/api/orders', '/api/customers', '/api/invoices'].map((p) => `curl -H 'Authorization: Bearer ${GOOD}' ${a.url}${p}`)].join('\n') + '\n',
  });
  await parity(['init', '--no-discover', '--baseline', a.url, '--candidate', b.url], { cwd: dir });
  const imported = await parity(['import', 'calls.sh'], { cwd: dir });
  assert.equal(imported.code, 0, imported.stdout + imported.stderr);
  const config = path.join(dir, 'parity.yaml');
  writeFileSync(config, readFileSync(config, 'utf8').replace(`url: ${a.url}\n`, `url: ${a.url}\n    auth: { bearer: "\${TOKEN_BASELINE}" }\n`).replace(`url: ${b.url}\n`, `url: ${b.url}\n    auth: { bearer: "\${TOKEN_CANDIDATE}" }\n`));
  const compare = async (baseline, candidate) => {
    a.seen.length = 0;
    b.seen.length = 0;
    const run = await parity(['compare'], { cwd: dir, env: { TOKEN_BASELINE: baseline, TOKEN_CANDIDATE: candidate } });
    return { run, report: readReport(dir), requests: a.seen.length + b.seen.length };
  };
  let out = await compare(BAD, BAD);
  assert.equal(out.run.code, 2, out.run.stdout);
  assert.deepEqual(out.report.preflight.rejected, ['baseline', 'candidate']);
  assert.ok(out.requests <= 6, `${out.requests} requests`);
  assert.match(out.report.preflight.message, /\(403\)/);
  out = await compare(GOOD, BAD);
  assert.deepEqual(out.report.preflight.rejected, ['candidate']);
  assert.ok(out.requests <= 6);
  out = await compare(GOOD, GOOD);
  assert.equal(out.run.code, 0, out.run.stdout);
  assert.deepEqual([out.report.credentials.baseline, out.report.credentials.candidate], ['accepted', 'accepted']);
});

// F63
test('a Postman collection: requests that carried a credential are asked first, and wrong credentials stop the run', async () => {
  const open = ['/v1', '/v1/ping'];
  const guarded = ['/v1/accounts/orders', '/v1/accounts/customers', '/v1/accounts/invoices'];
  const [a, b] = [await api({ open, guarded }), await api({ open, guarded })];
  const stored = 'tok-left-in-the-collection-000';
  const item = (name, p, secured) => ({ name, request: { method: 'GET', url: `{{base}}${p}`, ...(secured ? { auth: { type: 'bearer', bearer: [{ key: 'token', value: stored, type: 'string' }] } } : { auth: { type: 'noauth' } }) } });
  const dir = scratch({
    'shop.postman.json': JSON.stringify({
      info: { name: 'Shop', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
      variable: [{ key: 'base', value: '' }],
      item: [item('root', '/v1', false), item('ping', '/v1/ping', false), item('orders', '/v1/accounts/orders', true), item('customers', '/v1/accounts/customers', true), item('invoices', '/v1/accounts/invoices', true)],
    }),
  });
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\n${environments(a, b)}sources:\n  - postman: ./shop.postman.json\n`);
  let run = await parity(['compare'], { cwd: dir, env: { TOKEN_BASELINE: BAD, TOKEN_CANDIDATE: BAD } });
  let report = readReport(dir);
  assert.equal(run.code, 2, run.stdout);
  assert.deepEqual(report.preflight.rejected, ['baseline', 'candidate']);
  assert.deepEqual(report.preflight.probes.filter((p) => p.with_credentials).map((p) => [p.request, p.secured]), [['GET /v1/accounts/orders', true], ['GET /v1/accounts/invoices', true], ['GET /v1/accounts/customers', true]], 'the requests that carried a credential are the ones asked with credentials');
  assert.ok(a.seen.length + b.seen.length <= 6);
  assert.ok(!everything(run, dir).includes(stored));
  run = await parity(['compare'], { cwd: dir, env: { TOKEN_BASELINE: GOOD, TOKEN_CANDIDATE: GOOD } });
  report = readReport(dir);
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual([report.credentials.baseline, report.credentials.candidate], ['accepted', 'accepted']);
});

// F07, F88
test('an expired session answered with a redirect to the sign-in page is never "accepted", and the terminal says what was seen', async () => {
  const redirecting = () => serve((q) => {
    if (q.path === '/login') return { status: 200, text: '<!doctype html><title>Sign in</title>' };
    if (q.path === '/api/ping') return { status: 200, body: { pong: true } };
    if (!['/api/orders', '/api/customers', '/api/invoices'].includes(q.path)) return undefined;
    if (q.headers.cookie !== `session=${GOOD}`) return { status: 302, text: '', headers: { location: `/login?next=${encodeURIComponent(q.path)}` } };
    return { status: 200, body: { items: [{ name: 'first', total: 12 }] } };
  });
  const [a, b] = [await redirecting(), await redirecting()];
  const dir = scratch({
    'calls.yaml': `requests:\n  - { name: ping, path: /api/ping }\n${['/api/orders', '/api/customers', '/api/invoices'].map((p) => `  - { name: "GET ${p}", path: ${p}, credentials: true }`).join('\n')}\n`,
  });
  // The session travels as a cookie under `headers`: credentials all the same.
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n    headers: { Cookie: "session=\${SESSION_BASELINE}" }\n  candidate:\n    url: ${b.url}\n    headers: { Cookie: "session=\${SESSION_CANDIDATE}" }\nsources:\n  - requests: ./calls.yaml\n`);
  // Expired in both: neither accepted nor called rejected, and not silent about it.
  let run = await parity(['compare'], { cwd: dir, env: { SESSION_BASELINE: BAD, SESSION_CANDIDATE: BAD } });
  let report = readReport(dir);
  assert.deepEqual([report.credentials.baseline, report.credentials.candidate], ['not_established', 'not_established']);
  assert.equal(report.credentials.baseline_reason, 'no_difference');
  assert.match(run.stdout, /warning: whether the credentials work was not established/);
  assert.match(run.stdout, /GET \/api\/orders \(302\)/);
  assert.match(run.stdout, /credentials: not established, for either environment/);
  assert.ok(!/accepted/.test(run.stdout), run.stdout);
  assert.ok(report.credentials.requests <= 6);
  // Expired in the candidate only: the baseline's makes the difference, the candidate's does not.
  run = await parity(['compare'], { cwd: dir, env: { SESSION_BASELINE: GOOD, SESSION_CANDIDATE: BAD } });
  report = readReport(dir);
  assert.equal(run.code, 2, run.stdout);
  assert.deepEqual(report.preflight.rejected, ['candidate']);
  assert.equal(report.credentials.candidate_reason, 'refused_where_the_other_accepts');
  assert.match(run.stdout, /the candidate environment rejects the credentials/);
  // Valid in both.
  run = await parity(['compare'], { cwd: dir, env: { SESSION_BASELINE: GOOD, SESSION_CANDIDATE: GOOD } });
  report = readReport(dir);
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual([report.credentials.baseline, report.credentials.candidate], ['accepted', 'accepted']);
  assert.ok(!everything(run, dir).includes(GOOD));
});

// F62
test('a run with nothing the check can ask says that no check was made', async () => {
  const [a, b] = [await api({ open: [], guarded: ['/orders', '/customers'] }), await api({ open: [], guarded: ['/orders', '/customers'] })];
  const dir = scratch({
    'flows.yaml': 'workflows:\n  - name: Order\n    credentials: true\n    steps:\n      - request: { method: POST, path: /orders, body: { name: x } }\n        extract: { id: $.id }\n      - request: GET /orders/{{id}}\n',
  });
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\n${environments(a, b)}sources:\n  - workflows: ./flows.yaml\n`);
  const run = await parity(['compare', '--allow-mutations'], { cwd: dir, env: { TOKEN_BASELINE: BAD, TOKEN_CANDIDATE: BAD } });
  const report = readReport(dir);
  assert.equal(report.credentials.baseline_reason, 'no_operation_to_ask');
  assert.equal(report.credentials.requests, 0);
  assert.match(run.stdout, /warning: whether the credentials work was not established\. The check was not made/);
  assert.match(run.stdout, /credentials: not checked, for either environment \(no request sent\)/);
});

test('with no credentials configured, an open API is compared without a word about credentials', async () => {
  const [a, b] = [await api({ open: ['/health', '/version', '/products'], guarded: [] }), await api({ open: ['/health', '/version', '/products'], guarded: [] })];
  const dir = scratch({ 'calls.yaml': 'requests:\n  - { name: health, path: /health }\n  - { name: version, path: /version }\n  - { name: products, path: /products }\n' });
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: ${a.url} }\n  candidate: { url: ${b.url} }\nsources:\n  - requests: ./calls.yaml\n`);
  const run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 0, run.stdout);
  assert.ok(!/credential/i.test(run.stdout), run.stdout);
  assert.ok((readReport(dir).policy.warnings ?? []).every((w) => !/credential/i.test(w)));
});

// F53 (the repair): only credentials are taken off the request without credentials.
test('an open read that needs a parameter called `key` never makes wrong or absent credentials "accepted"', async () => {
  const settings = () => serve((q) => {
    if (q.path === '/cfg') return q.query.key ? { status: 200, body: { key: q.query.key, value: 'dark', updated: '2026-01-01' } } : { status: 400, body: { message: 'key is required' } };
    if (!['/orders', '/invoices'].includes(q.path)) return undefined;
    if (q.headers.authorization !== `Bearer ${GOOD}`) return { status: 401, body: { message: 'who are you?' } };
    return { status: 200, body: { items: [{ name: 'first', total: 4 }] } };
  });
  const [a, b] = [await settings(), await settings()];
  const operation = (extra = '') => `    get:\n${extra}      responses: { '200': { description: ok, content: { application/json: { schema: { type: object } } } } }\n`;
  const description = `openapi: 3.0.3\ninfo: { title: t, version: "1" }\ncomponents: { securitySchemes: { token: { type: http, scheme: bearer } } }\nsecurity: [{ token: [] }]\npaths:\n  /cfg:\n${operation('      security: []\n      parameters: [{ name: key, in: query, required: true, schema: { type: string }, example: theme }]\n')}  /orders:\n${operation()}  /invoices:\n${operation()}`;
  const dir = scratch({ 'openapi.yaml': description });
  const config = (auth) => `version: 1\n${auth ? environments(a, b) : `environments:\n  baseline: { url: ${a.url} }\n  candidate: { url: ${b.url} }\n`}sources:\n  - openapi: ./openapi.yaml\ngeneration: { variations: [valid], random_valid: 0 }\n`;
  const compare = async (auth, baseline, candidate) => {
    a.seen.length = 0;
    b.seen.length = 0;
    writeFileSync(path.join(dir, 'parity.yaml'), config(auth));
    const run = await parity(['compare'], { cwd: dir, env: { TOKEN_BASELINE: baseline, TOKEN_CANDIDATE: candidate } });
    return { run, report: readReport(dir), seen: [...a.seen, ...b.seen] };
  };
  // Wrong in both: stopped, and nothing says "accepted".
  let out = await compare(true, BAD, BAD);
  assert.equal(out.run.code, 2, out.run.stdout);
  assert.deepEqual(out.report.preflight.rejected, ['baseline', 'candidate']);
  assert.ok(out.seen.length <= 6, `${out.seen.length} requests`);
  assert.ok(!/credentials: accepted|accepted the credentials/.test(out.run.stdout), out.run.stdout);
  // Wrong in the candidate: named.
  out = await compare(true, GOOD, BAD);
  assert.equal(out.run.code, 2, out.run.stdout);
  assert.deepEqual(out.report.preflight.rejected, ['candidate']);
  // None configured: the run is stopped for want of them, as it always was, not "accepted".
  out = await compare(false, '', '');
  assert.equal(out.run.code, 2, out.run.stdout);
  assert.equal(out.report.credentials.baseline_reason, 'none_configured_and_refused');
  assert.match(out.run.stdout, /ask for credentials and none are configured/);
  // Working: accepted, and every request to the open read carried its own parameter.
  out = await compare(true, GOOD, GOOD);
  assert.equal(out.run.code, 0, out.run.stdout);
  assert.deepEqual([out.report.credentials.baseline, out.report.credentials.candidate], ['accepted', 'accepted']);
  assert.ok(out.seen.filter((r) => r.path === '/cfg').every((r) => /key=theme/.test(r.url)), 'the operation\'s own parameter was taken off');
});

// F53 (the repair): what is not a credential does not make credentials exist.
test('an API with no authentication: a pagination token and an environment-wide sort key are not credentials', async () => {
  const open = () => serve((q) => (['/events', '/venues'].includes(q.path) ? { status: 200, body: { items: [{ name: 'first', at: q.path }], next: null } } : undefined));
  const [a, b] = [await open(), await open()];
  const dir = scratch({ 'calls.yaml': 'requests:\n  - { name: events, path: /events, query: { page_token: "c2Vjb25kLXBhZ2U" } }\n  - { name: venues, path: /venues }\n' });
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n    query: { sort_key: name }\n  candidate:\n    url: ${b.url}\n    query: { sort_key: name }\nsources:\n  - requests: ./calls.yaml\n`);
  const run = await parity(['compare'], { cwd: dir });
  assert.equal(run.code, 0, run.stdout);
  assert.ok(!/credential/i.test(run.stdout), run.stdout);
  assert.ok((readReport(dir).policy.warnings ?? []).every((w) => !/credential/i.test(w)));
  assert.ok([...a.seen, ...b.seen].every((r) => /sort_key=name/.test(r.url)), 'what the environment was told to send is always sent');
  assert.ok(a.seen.filter((r) => r.path === '/events').every((r) => /page_token=/.test(r.url)));
});

// F27 (the repair): an environment is asked for itself.
test('a candidate that guards what the baseline leaves open, and rejects its credentials, is stopped and named', async () => {
  const paths = ['/ping', '/orders', '/invoices', '/customers'];
  const a = await api({ open: paths, guarded: [] });
  const b = await api({ open: ['/ping'], guarded: paths.slice(1) });
  for (const marked of [true, false]) {
    const dir = scratch({ 'calls.yaml': `requests:\n${paths.map((p) => `  - { name: "GET ${p}", path: ${p}${marked && p !== '/ping' ? ', credentials: true' : ''} }`).join('\n')}\n` });
    writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\n${environments(a, b)}sources:\n  - requests: ./calls.yaml\n`);
    a.seen.length = 0;
    b.seen.length = 0;
    const run = await parity(['compare'], { cwd: dir, env: { TOKEN_BASELINE: GOOD, TOKEN_CANDIDATE: BAD } });
    const report = readReport(dir);
    assert.equal(run.code, 2, run.stdout);
    assert.deepEqual(report.preflight.rejected, ['candidate']);
    assert.ok(a.seen.length + b.seen.length <= 6, `${a.seen.length + b.seen.length} requests`);
    assert.ok(b.seen.some((r) => r.authorization), 'the candidate was asked with its credentials');
    assert.notEqual(report.credentials.baseline, 'accepted', 'the baseline answers anyone');
  }
});

// F25 (the repair): a refusal of credentials the check showed accepted is a change.
test('a candidate that has changed on one read is reported as changed, not as "credentials rejected" beside "accepted by both"', async () => {
  const guarded = ['/tags', '/devices', '/drivers'];
  const a = await api({ open: [], guarded });
  const b = await serve((q) => {
    if (!guarded.includes(q.path)) return undefined;
    if (q.path === '/tags' || q.headers.authorization !== `Bearer ${GOOD}`) return { status: 401, body: { message: 'who are you?' } };
    return { status: 200, body: { items: [{ name: 'first', enabled: true }] } };
  });
  const dir = scratch({ 'calls.yaml': `requests:\n${guarded.map((p) => `  - { name: "GET ${p}", path: ${p}, credentials: true }`).join('\n')}\n` });
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\n${environments(a, b)}sources:\n  - requests: ./calls.yaml\n`);
  const run = await parity(['compare'], { cwd: dir, env: { TOKEN_BASELINE: GOOD, TOKEN_CANDIDATE: GOOD } });
  const report = readReport(dir);
  assert.deepEqual([report.credentials.baseline, report.credentials.candidate], ['accepted', 'accepted']);
  assert.ok(report.credentials.requests <= 6);
  assert.equal(run.code, 1, run.stdout);
  const tags = report.scenarios.find((s) => s.name === 'GET /tags');
  assert.equal(tags.outcome, 'changed');
  assert.ok(report.scenarios.every((s) => s.reason_code !== 'credentials_rejected'));
  assert.match((await parity(['report', '--verbose'], { cwd: dir })).stdout, /credentials: accepted by both environments/);
  assert.ok(!/No behavioural changes/.test(run.stdout), run.stdout);
});
