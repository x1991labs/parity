// 06: a run in which only negative-path (or "validity not settled") scenarios were compared passes with exit 0 against two environments that answer 404 Not Found to everything. A 404 for an address that does not exist is counted as the "expected error" of a validation scenario.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-06`;

// ── helpers: local servers on 127.0.0.1 ephemeral ports, a scratch project, the binary ──
const servers = [];
/** handler(req, url) -> { status, headers, body }; undefined means a JSON 404. */
function serve(handler) {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const out = handler(req, url) ?? { status: 404, headers: { 'content-type': 'application/json' }, body: '{"error":"not found"}' };
      res.writeHead(out.status ?? 200, out.headers ?? { 'content-type': 'application/json' });
      res.end(out.body ?? '');
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const handle = { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(done); }) };
      servers.push(handle);
      resolve(handle);
    }),
  );
}
const json = (value, status = 200) => ({ status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) });
const html = (text, status = 200) => ({ status, headers: { 'content-type': 'text/html; charset=utf-8' }, body: text });
function run(args, cwd) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1' }; // CI is deliberately not passed on
  return new Promise((resolve) => {
    const child = spawn(PARITY, args, { cwd, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}
function project(name, files) {
  const dir = path.join(WORK, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const [file, text] of Object.entries(files)) writeFileSync(path.join(dir, file), text);
  return dir;
}
const config = (b, c, sources, extra = '', envExtra = ['', '']) =>
  `version: 1\nenvironments:\n  baseline: { url: "${b.url}"${envExtra[0]} }\n  candidate: { url: "${c.url}"${envExtra[1]} }\nsources:\n${sources.map((s) => `  - ${s}`).join('\n')}\n${extra}`;
const readReport = (dir) => { try { return JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8')); } catch { return null; } };
const headline = (out) => (out.stdout.split('\n').filter((l) => /^\s*[✓✗] /.test(l)).pop() ?? '(no headline)').trim(); // the verdict line is the last marked line
const show = (s) => `${s.name} => ${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}${s.matched ? ` (matched: ${s.matched})` : ''}${s.equivalence ? ` [${s.equivalence}]` : ''} ${s.steps.map((st) => `${st.baseline?.request?.method ?? ''} ${(st.baseline?.request?.url ?? '').replace(/^https?:\/\/[^/]+/, '')} ${st.baseline?.response?.status ?? '-'}/${st.candidate?.response?.status ?? '-'}`).join(', ')}`;
const onSuccess = (r) => (r?.scenarios ?? []).filter((s) => s.outcome === 'unchanged' && s.matched === 'success');
const verdicts = [];
const check = (label, ok) => { console.log(`  ${ok ? 'REPRODUCED' : 'NOT REPRODUCED'}: ${label}`); verdicts.push(Boolean(ok)); };
async function finish() {
  for (const s of servers) await s.close();
  const ok = verdicts.length > 0 && verdicts.every(Boolean);
  console.log(ok ? '\nRESULT: defect reproduced (exit 0)' : '\nRESULT: defect NOT reproduced (exit 1)');
  process.exit(ok ? 0 : 1);
}
// ── the reproduction ──
const item = { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } } };
const j = (schema) => ({ description: 'ok', content: { 'application/json': { schema } } });
const spec = { openapi: '3.0.3', info: { title: 't', version: '1' }, paths: {
  '/users': { get: { parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100 } }], responses: { 200: j({ type: 'array', items: item }) } } },
  '/orders': { get: { parameters: [{ name: 'status', in: 'query', schema: { type: 'string', enum: ['open', 'closed'] } }], responses: { 200: j({ type: 'array', items: item }) } } },
} };
// Neither environment serves the API at all (a wrong base path, a server that is not the API).
const dead = () => ({ status: 404, headers: { 'content-type': 'text/html' }, body: '<html><body><h1>404 Not Found</h1><hr>nginx</body></html>' });
async function attempt(name, extraYaml, args) {
  const b = await serve(dead);
  const c = await serve(dead);
  const dir = project(name, { 'openapi.json': JSON.stringify(spec), 'parity.yaml': config(b, c, ['openapi: ./openapi.json'], extraYaml) });
  const out = await run(['compare', ...args], dir);
  const r = readReport(dir);
  console.log(`${name}: exit code ${out.code}; headline: ${headline(out)}`);
  console.log(`  summary: total ${r.summary.total}, unchanged ${r.summary.unchanged}, matched ${JSON.stringify(r.summary.matched)}; verdict ${r.policy.verdict}; violations ${JSON.stringify(r.policy.violations)}`);
  for (const s of r.scenarios.slice(0, 3)) console.log(`    ${show(s)}`);
  return { out, r };
}
console.log('Control: the default variations, same two dead environments');
const control = await attempt('control-default', '', []);
check('control: with valid requests in the run it exits 4 ("nothing about working behaviour was verified")', control.out.code === 4);
console.log('');
const a = await attempt('only-negative-variations', 'generation:\n  variations: [invalid_enum, invalid_type]\n', []);
check('generation.variations without `valid`: every scenario matched on 404/404, counted as "expected error", exit 0, verdict pass', a.out.code === 0 && a.r.policy.verdict === 'pass' && a.r.summary.matched.success === 0 && a.r.summary.matched.expected_error === a.r.summary.total && a.r.summary.total > 0);
const t = await attempt('tag-invalid-type', '', ['--tag', 'invalid_type']);
check('--tag invalid_type: the same, exit 0', t.out.code === 0 && t.r.summary.matched.success === 0 && t.r.summary.unchanged === t.r.summary.total && t.r.summary.total > 0);
const f = await attempt('filter-seeded-samples', '', ['--filter', '*seeded sample*']);
check('--filter "*seeded sample*": matched on 404/404 as "edge-case error (validity not settled)", exit 0', f.out.code === 0 && f.r.summary.matched.success === 0 && f.r.summary.matched.unsettled_error === f.r.summary.total && f.r.summary.total > 0);
await finish();
