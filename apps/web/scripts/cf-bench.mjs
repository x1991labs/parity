/**
 * npm run cf:bench -w @x1991/parity-web [-- megabytes …]      (default: 1 10)
 *
 * Wall time of report ingestion in LOCAL workerd, end to end: the real route,
 * Postgres through the Hyperdrive binding, artifacts into the simulated R2
 * bucket. Synthetic reports of the given sizes, several uploads each.
 *
 * Start the preview with phase timing and a body limit large enough for the
 * sizes you ask for:
 *
 *   PARITY_INGEST_TIMING=1 PARITY_INGEST_MAX_BODY_BYTES=20971520 npm run cf:preview -- --skip-build
 *
 * What this can and cannot tell you: local workerd runs on your machine, not
 * on Cloudflare's, and it does not report CPU time. The `Server-Timing` phases
 * are wall-clock; `hash`, `parse` and `pack` do no I/O, so their wall time is
 * CPU time (plus scheduling noise). For CPU numbers under a profiler-grade
 * clock see `npm run bench:ingest` (Node).
 */
import { APP_DIR, PREVIEW_PORT } from './cf-lib.mjs';
import { MB, median, syntheticReport } from './bench-lib.mjs';

void APP_DIR;
const BASE = `http://localhost:${PREVIEW_PORT}`;
const sizes = process.argv.slice(2).map(Number).filter((n) => n > 0);
const RUNS = 5;

let cookie = '';
async function api(method, pathname, { body, token, raw } = {}) {
  const headers = { accept: 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  else if (cookie) headers.cookie = cookie;
  if (!token && method !== 'GET') headers.origin = BASE;
  if (raw !== undefined || body !== undefined) headers['content-type'] = 'application/json';
  const startedAt = performance.now();
  const res = await fetch(`${BASE}${pathname}`, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const text = await res.text();
  const ms = performance.now() - startedAt;
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, headers: res.headers, json, text, ms };
}
const must = (res, status, what) => {
  if (res.status !== status) throw new Error(`${what}: HTTP ${res.status} ${res.text.slice(0, 300)}`);
  return res;
};

const phases = (header) => Object.fromEntries((header ?? '').split(',').map((part) => part.trim().split(';dur=')).filter((p) => p.length === 2).map(([name, ms]) => [name, Number(ms)]));

must(await api('GET', '/api/health'), 200, `health (is the preview running on ${BASE}?)`);
let res = must(await api('POST', '/api/dev/session', { body: { user: 'admin' } }), 200, 'sign-in');
cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
const org = res.json.org.id;
must(await api('POST', `/api/orgs/${org}/billing/dev-plan`, { body: { plan: 'team' } }), 200, 'plan');
const slug = `bench-${Date.now().toString(36)}`;
const project = must(await api('POST', `/api/orgs/${org}/projects`, { body: { name: slug, slug } }), 201, 'project').json.project.id;
const token = must(await api('POST', `/api/orgs/${org}/projects/${project}/tokens`, { body: { name: 'bench' } }), 201, 'token').json.secret;

const rows = [];
let timed = true;
try {
  for (const megabytes of sizes.length > 0 ? sizes : [1, 10]) {
    const samples = [];
    let scenarios = 0;
    let bytes = 0;
    for (let i = 0; i <= RUNS; i++) {
      const report = syntheticReport(Math.floor(megabytes * MB), `bench_${Date.now().toString(36)}_${i}_${Math.random().toString(36).slice(2, 8)}`);
      const payload = JSON.stringify(report);
      scenarios = report.scenarios.length;
      bytes = Buffer.byteLength(payload);
      res = await api('POST', '/api/v1/ingest', { token, raw: payload });
      if (res.status === 413) throw new Error(`${megabytes} MB is over the body limit of this preview. Restart it with PARITY_INGEST_MAX_BODY_BYTES=20971520.`);
      must(res, 201, `ingest ${megabytes} MB`);
      if (i === 0) continue; // warm-up
      const timing = phases(res.headers.get('server-timing'));
      if (Object.keys(timing).length === 0) timed = false;
      samples.push({ wall: res.ms, ...timing });
    }
    const col = (name) => (samples.every((s) => typeof s[name] === 'number') ? Math.round(median(samples.map((s) => s[name]))) : '—');
    rows.push({
      report: `${(bytes / MB).toFixed(2)} MB, ${scenarios} scenarios`,
      'wall ms (client, median)': col('wall'),
      'read (upload)': col('read'),
      parse: col('parse'),
      hash: col('hash'),
      'validate+pack': col('pack'),
      'R2 put': col('store'),
      'Postgres tx': col('db'),
      'cpu-only phases ms': timed ? col('parse') + col('hash') + col('pack') : '—',
    });
  }
} finally {
  await api('DELETE', `/api/orgs/${org}/projects/${project}`);
}
console.log(`Local workerd (wrangler dev) at ${BASE}; ${RUNS} uploads per size after one warm-up; medians.`);
console.table(rows);
if (!timed) console.log('No Server-Timing header: start the preview with PARITY_INGEST_TIMING=1 to see the phases.');
