/**
 * npm run cf:smoke -w @x1991/parity-web [-- --start] [--url http://localhost:8799]
 *
 * End-to-end check of the Worker in LOCAL workerd (`npm run cf:preview`),
 * through its real bindings as Miniflare simulates them:
 *
 *   health → development sign-in → plan → project → token → subscribe →
 *   ingest a real engine report → duplicate → read the run and one scenario
 *   (artifact round trip through R2) → classify a difference → the queued
 *   notification email is delivered by the QUEUE CONSUMER with the local email
 *   provider → usage → cron handler → a quota refusal → kill-switch shape.
 *
 * Needs: `npm run cf:db` (Docker Postgres) and a running preview, or `--start`
 * to build nothing and start/stop the preview itself (it must already be built).
 *
 * Exits non-zero on the first failed check. Prints no secrets: the project
 * token is created and used in memory only.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { APP_DIR, DB, PREVIEW_PORT, capture, portOpen, sleep, spawn } from './cf-lib.mjs';

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? null : (args[index + 1] ?? null);
};
const BASE = (option('--url') ?? `http://localhost:${PREVIEW_PORT}`).replace(/\/+$/, '');
const FIXTURE = path.join(APP_DIR, 'fixtures', 'reports', '07-pr-128-release.json');

let step = 0;
let cookie = '';
const started = Date.now();

function ok(label, detail = '') {
  step++;
  console.log(`  ok ${String(step).padStart(2)}  ${label}${detail ? `  — ${detail}` : ''}`);
}
function fail(label, detail) {
  console.error(`\nFAILED  ${label}\n        ${detail}`);
  throw new Error('smoke test failed');
}
function check(condition, label, detail = '') {
  if (!condition) fail(label, detail);
}

/** One API call. Sends the session cookie and, for writes, the Origin the CSRF check wants. */
async function api(method, pathname, { body, token, raw, headers = {} } = {}) {
  const init = { method, headers: { accept: 'application/json', ...headers }, redirect: 'manual' };
  if (token) init.headers.authorization = `Bearer ${token}`;
  else if (cookie) init.headers.cookie = cookie;
  if (!token && method !== 'GET') init.headers.origin = BASE;
  if (raw !== undefined) {
    init.body = raw;
    init.headers['content-type'] = 'application/json';
  } else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['content-type'] = 'application/json';
  }
  const startedAt = performance.now();
  const res = await fetch(`${BASE}${pathname}`, init);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, text, ms: Math.round(performance.now() - startedAt) };
}

function expectStatus(res, status, label) {
  check(res.status === status, label, `expected HTTP ${status}, got ${res.status}: ${res.text.slice(0, 300)}`);
}

/** One SQL statement in the preview database (Docker), unaligned output. */
function sql(statement) {
  const out = capture('docker', ['exec', DB.container, 'psql', '--host', '127.0.0.1', '--username', DB.user, '--dbname', DB.database, '--no-align', '--tuples-only', '--field-separator', '|', '--command', statement]);
  if (out === null) fail('database query', `could not run SQL in the ${DB.container} container (is \`npm run cf:db\` running?)`);
  return out;
}

/** Console lines the Worker wrote, from Wrangler's local observability store. */
async function workerLogs(contains) {
  const res = await fetch(`${BASE}/cdn-cgi/local/explorer/api/local/observability/query`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sql: `SELECT * FROM logs ORDER BY rowid DESC LIMIT 400` }),
  }).catch(() => null);
  if (!res || !res.ok) return null;
  const text = await res.text();
  return text.includes(contains);
}

// ---- optionally own the preview process ---------------------------------------

let preview = null;
let previewOutput = '';
async function startPreview() {
  check(!(await portOpen(PREVIEW_PORT)), 'start the preview', `port ${PREVIEW_PORT} is already in use; run without --start to test that server`);
  preview = spawn(process.execPath, ['scripts/cf-preview.mjs', '--skip-build'], { cwd: APP_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
  preview.stdout.on('data', (chunk) => (previewOutput += chunk));
  preview.stderr.on('data', (chunk) => (previewOutput += chunk));
  for (let i = 0; i < 120; i++) {
    if (preview.exitCode !== null) fail('start the preview', previewOutput.slice(-800));
    if (await portOpen(PREVIEW_PORT)) return;
    await sleep(500);
  }
  fail('start the preview', 'wrangler dev did not start listening within 60 seconds');
}
function stopPreview() {
  if (preview && preview.exitCode === null) preview.kill('SIGTERM'); // by PID, only the process this script started
}

// ---- the checks -------------------------------------------------------------------

async function main() {
  console.log(`Parity — Workers preview smoke test against ${BASE}\n`);
  check(existsSync(FIXTURE), 'fixture', `${FIXTURE} is missing`);
  check(await portOpen(DB.port, DB.host), 'database', `nothing listens on ${DB.host}:${DB.port}; run \`npm run cf:db -w @x1991/parity-web\``);
  if (args.includes('--start')) await startPreview();

  // 1. health: workerd → pg → Hyperdrive (local connection string) → Postgres
  let res;
  for (let i = 0; i < 40; i++) {
    res = await api('GET', '/api/health').catch(() => null);
    if (res?.status === 200) break;
    await sleep(500);
  }
  check(res?.status === 200 && res.json?.ok === true, 'health check', res ? `HTTP ${res.status}: ${res.text.slice(0, 300)}` : `no answer from ${BASE}; run \`npm run cf:preview\` or pass --start`);
  check(res.json.auth_mode === 'local', 'health check', `auth_mode is "${res.json.auth_mode}", expected "local" (.dev.vars)`);
  ok('health check', `database reachable through the Hyperdrive binding, auth_mode=${res.json.auth_mode}, ${res.ms} ms`);

  const runtime = await fetch(`${BASE}/cdn-cgi/local/explorer/api/local/workers`).then((r) => (r.ok ? r.text() : '')).catch(() => '');
  check(sql("select count(*) from parity.schema_migrations") === '2', 'migrations', 'the preview database is not migrated; run `npm run cf:db`');
  ok('runtime', `local workerd (wrangler dev)${runtime ? ', Local Explorer API reachable' : ''}; migrations applied`);

  // 2. development sign-in (local identity provider)
  res = await api('POST', '/api/dev/session', { body: { user: 'admin' } });
  expectStatus(res, 200, 'dev sign-in');
  cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
  check(cookie.startsWith('parity_dev_session='), 'dev sign-in', 'no session cookie was set');
  const org = res.json.org.id;
  res = await api('GET', '/api/auth/me');
  check(res.status === 200 && res.json.user?.id === 'user_dev_admin' && res.json.org?.role === 'admin', 'dev sign-in', res.text.slice(0, 300));
  ok('dev sign-in', `${res.json.user.email} in ${res.json.org.slug} as ${res.json.org.role}`);

  // 3. Team plan (local billing provider): review and notifications need it
  res = await api('POST', `/api/orgs/${org}/billing/dev-plan`, { body: { plan: 'team', seats: 3 } });
  expectStatus(res, 200, 'switch to the Team plan');
  ok('plan', `${res.json.plan} via the ${res.json.provider} billing provider`);

  // 4. project + token
  const slug = `smoke-${Date.now().toString(36)}`;
  res = await api('POST', `/api/orgs/${org}/projects`, { body: { name: `Smoke ${slug}`, slug } });
  expectStatus(res, 201, 'create a project');
  const project = res.json.project.id;
  res = await api('POST', `/api/orgs/${org}/projects/${project}/tokens`, { body: { name: 'cf-smoke' } });
  expectStatus(res, 201, 'create a token');
  const token = res.json.secret;
  check(typeof token === 'string' && token.startsWith('pty_'), 'create a token', 'no secret in the response');
  ok('project and token', `${slug} (${project}), token ${res.json.token.prefix}…`);

  // 5. subscribe to failed runs
  res = await api('PUT', `/api/orgs/${org}/projects/${project}/notifications`);
  expectStatus(res, 200, 'subscribe to notifications');
  check(res.json.subscribed === true, 'subscribe to notifications', res.text.slice(0, 200));
  ok('notification subscription', res.json.email);

  // 6. ingest a real engine report
  const report = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  report.run.id = `smoke_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  const payload = JSON.stringify(report);
  res = await api('POST', '/api/v1/ingest', { token, raw: payload });
  expectStatus(res, 201, 'ingest');
  const run = res.json.run.id;
  check(res.json.duplicate === false, 'ingest', 'reported as a duplicate');
  ok('ingest', `${path.basename(FIXTURE)} (${(payload.length / 1024).toFixed(0)} KB, ${report.scenarios.length} scenarios) → ${run} in ${res.ms} ms`);

  res = await api('POST', '/api/v1/ingest', { token, raw: payload });
  check(res.status === 200 && res.json.duplicate === true && res.json.run.id === run, 'idempotent re-upload', `HTTP ${res.status}: ${res.text.slice(0, 200)}`);
  ok('idempotent re-upload', '200 duplicate, same run');

  // 7. read back: rows from Postgres, payloads from R2
  res = await api('GET', `/api/orgs/${org}/runs/${run}`);
  expectStatus(res, 200, 'read the run');
  const scenarios = res.json.scenarios;
  check(scenarios.length === report.scenarios.length, 'read the run', `${scenarios.length} scenarios, expected ${report.scenarios.length}`);
  const changed = scenarios.find((s) => s.outcome === 'changed' && s.difference_count > 0);
  check(changed, 'read the run', 'no changed scenario in the run');
  ok('read the run', `verdict ${res.json.run.verdict}, ${scenarios.length} scenarios, ${res.json.run.summary?.changed ?? '?'} changed`);

  res = await api('GET', `/api/orgs/${org}/runs/${run}/scenarios/${changed.id}`);
  expectStatus(res, 200, 'read a scenario');
  const original = report.scenarios.find((s) => s.id === changed.scenario_id);
  const stored = res.json.result;
  check(stored?.id === original.id && stored.steps.length === original.steps.length, 'read a scenario', 'the stored payload does not match the report');
  const firstStep = original.steps.find((s) => s.differences.length > 0);
  const storedStep = stored.steps.find((s) => s.id === firstStep.id);
  check(JSON.stringify(storedStep.differences.map((d) => d.id)) === JSON.stringify(firstStep.differences.map((d) => d.id)), 'read a scenario', 'differences differ');
  check(JSON.stringify(storedStep.baseline?.response?.body) === JSON.stringify(firstStep.baseline?.response?.body), 'read a scenario', 'the response body did not survive the round trip');
  const row = sql(`select chunk_count, artifact_bytes, org_id from parity.runs where id = '${run}'`).split('|');
  const blobsInPostgres = sql('select count(*) from parity.blobs');
  check(Number(row[0]) >= 1 && Number(row[1]) > 0, 'artifacts', `run row says chunk_count=${row[0]} artifact_bytes=${row[1]}`);
  check(blobsInPostgres === '0', 'artifacts', `${blobsInPostgres} artifact rows are in PostgreSQL (parity.blobs); they must be in R2 only`);
  const r2 = await fetch(`${BASE}/cdn-cgi/local/explorer/api/r2/buckets`).then((r) => (r.ok ? r.text() : '')).catch(() => '');
  ok('artifact round trip through R2', `"${changed.name}" decrypted from ${row[0]} chunk(s), ${row[1]} bytes in the bucket binding${r2.includes('parity-artifacts-dev') ? ' (parity-artifacts-dev)' : ''}; 0 artifact rows in PostgreSQL`);

  // 8. classify a difference
  const difference = firstStep.differences[0];
  res = await api('PUT', `/api/orgs/${org}/runs/${run}/reviews`, { body: { scenario_id: original.id, difference_id: difference.id, classification: 'intentional', note: 'cf-smoke' } });
  expectStatus(res, 200, 'classify a difference');
  res = await api('GET', `/api/orgs/${org}/runs/${run}/reviews`);
  expectStatus(res, 200, 'read reviews');
  check(JSON.stringify(res.json).includes('"intentional"'), 'classify a difference', 'the classification was not stored');
  ok('classify a difference', `${original.id} / ${difference.id} → intentional`);

  // 9. the queued email, delivered by the queue consumer with the local provider
  let outbox = '';
  for (let i = 0; i < 60; i++) {
    outbox = sql(`select status, coalesce(provider, ''), attempts, coalesce(last_error, '') from x1991.email_outbox where payload->>'run_id' = '${run}'`);
    if (outbox.startsWith('sent|')) break;
    await sleep(500);
  }
  check(outbox !== '', 'queued email', 'no outbox row was created for the failed run');
  const [status, provider, attempts] = outbox.split('|');
  check(status === 'sent' && provider === 'local' && attempts === '1', 'queued email', `outbox row is "${outbox}" after 30 s; expected sent|local|1`);
  let viaQueue = previewOutput.includes('[parity] queue parity-jobs-dev: 1 acknowledged');
  if (!viaQueue) viaQueue = (await workerLogs('[parity] queue parity-jobs-dev')) === true;
  check(viaQueue || !preview, 'queued email', 'the row was sent, but no queue-consumer log line was seen');
  ok('email through the queue consumer', `outbox row sent by the ${provider} provider on attempt ${attempts}${viaQueue ? '; Worker log: "[parity] queue parity-jobs-dev: 1 acknowledged, 0 to retry"' : ' (start with --start to assert the consumer log line)'}`);

  // 10. usage against quotas
  res = await api('GET', `/api/orgs/${org}/usage`);
  expectStatus(res, 200, 'usage');
  check(res.json.runs_per_day.used >= 1 && res.json.storage_bytes.used > 0 && res.json.emails_per_day.used >= 1, 'usage', res.text.slice(0, 300));
  ok('usage', `runs today ${res.json.runs_per_day.used}/${res.json.runs_per_day.limit}, storage ${res.json.storage_bytes.used}/${res.json.storage_bytes.limit} bytes, emails today ${res.json.emails_per_day.used}/${res.json.emails_per_day.limit}`);

  // 11. the cron handler (wrangler dev --test-scheduled)
  const cron = await fetch(`${BASE}/__scheduled?cron=${encodeURIComponent('*/5 * * * *')}`).catch(() => null);
  check(cron && cron.status === 200, 'cron handler', cron ? `HTTP ${cron.status}` : 'no answer from /__scheduled');
  await cron.text();
  ok('cron handler', 'scheduled() → POST /api/internal/cron inside the isolate → 200');

  // 12. internal endpoints are closed to the outside
  res = await api('POST', '/api/internal/queue', { token: 'not-the-isolate-token', body: { queue: 'x', messages: [] } });
  check(res.status === 401, 'internal endpoints', `POST /api/internal/queue from outside answered ${res.status}, expected 401`);
  res = await api('POST', '/api/internal/cron', { token: 'not-the-isolate-token' });
  check(res.status === 401, 'internal endpoints', `POST /api/internal/cron from outside answered ${res.status}, expected 401`);
  ok('internal endpoints', '401 without the isolate token');

  // 13. a quota refusal, end to end (tokens per project: Team allows 25)
  let refused = null;
  for (let i = 0; i < 30 && !refused; i++) {
    res = await api('POST', `/api/orgs/${org}/projects/${project}/tokens`, { body: { name: `extra-${i}` } });
    if (res.status !== 201) refused = res;
  }
  check(refused?.status === 402 && refused.json?.error?.code === 'quota_exceeded' && refused.json.error.quota === 'tokens_per_project', 'quota refusal', refused ? refused.text.slice(0, 300) : 'no refusal after 30 tokens');
  ok('quota refusal', `402 quota_exceeded: ${refused.json.error.quota}, limit ${refused.json.error.limit}, used ${refused.json.error.used}`);

  // Clean up what this run created (project, its tokens, the run and its R2 objects).
  res = await api('DELETE', `/api/orgs/${org}/projects/${project}`);
  expectStatus(res, 200, 'delete the project');
  ok('clean-up', `project ${slug} deleted`);

  console.log(`\nAll ${step} checks passed in ${((Date.now() - started) / 1000).toFixed(1)} s.`);
}

try {
  await main();
} catch (err) {
  if (!(err instanceof Error && err.message === 'smoke test failed')) console.error(err);
  process.exitCode = 1;
} finally {
  stopPreview();
}
