// 09: the configuration `parity init` writes ignores `$.requestId` and `$.timestamp`. An answer made only of such members equals `{}` once they are ignored, so against the rig's `200 {}` stand-in the scenario is "unchanged on a successful response" (counted by H2: the baseline's own answer is not an empty object).
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-09`;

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
const j = (schema) => ({ description: 'ok', content: { 'application/json': { schema } } });
const spec = { openapi: '3.0.3', info: { title: 't', version: '1' }, paths: {
  '/users': { get: { responses: { 200: j({ type: 'array', items: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } } } }) } } },
  '/time': { get: { responses: { 200: j({ type: 'object', properties: { timestamp: { type: 'string' } } }) } } },
  '/ping': { get: { responses: { 200: j({ type: 'object', properties: { requestId: { type: 'string' }, timestamp: { type: 'integer' } } }) } } },
} };
const baseline = (req, url) => {
  if (url.pathname === '/openapi.json') return json(spec);
  if (url.pathname === '/users') return json([{ id: 1, name: 'Ada' }]);
  if (url.pathname === '/time') return json({ timestamp: '2026-11-29T00:00:00Z' });
  if (url.pathname === '/ping') return json({ requestId: 'req_0001', timestamp: 1795996800 });
  return undefined;
};
const b = await serve(baseline);
const c = await serve(() => ({ status: 200, headers: { 'content-type': 'application/json' }, body: '{}' })); // acceptance.mjs standIn('json')
const dir = project('init', {});
const init = await run(['init', '--baseline', b.url, '--candidate', b.url], dir);
const written = readFileSync(path.join(dir, 'parity.yaml'), 'utf8');
console.log(`parity init: exit ${init.code}; the configuration it wrote contains:\n${written.split('\n').filter((l) => /ignore:|requestId|timestamp/.test(l)).map((l) => `    ${l}`).join('\n')}`);
const out = await run(['compare', '--quiet', '--candidate', c.url], dir); // as the rig does: compare --candidate <stand-in>
const r = readReport(dir);
if (!r) { console.log(out.stdout, out.stderr); check('a report was written', false); await finish(); }
console.log(`compare against the stand-in: exit code ${out.code}; matched ${JSON.stringify(r.summary.matched)}`);
for (const s of r.scenarios) console.log(`  ${show(s)}`);
const fabricated = onSuccess(r);
check(`init wrote the two ignore paths without being asked`, /\$\.requestId/.test(written) && /\$\.timestamp/.test(written));
check(`${fabricated.length} scenarios unchanged on a successful response against \`200 {}\` (${fabricated.map((s) => s.source.operation).join(', ')}); the baseline's answers there are not empty objects`, fabricated.length === 2);
// B. The same two paths in the default configuration, with a fault of the rig's kinds planted there (harness.mjs applyFault).
{
  const status = { timestamp: '2026-11-29T00:00:00Z', version: '1.4.2', healthy: true };
  const specB = { openapi: '3.0.3', info: { title: 't', version: '1' }, paths: { '/status': { get: { responses: { 200: j({ type: 'object' }) } } } } };
  const faults = { null_field: { ...status, timestamp: null }, type_change: { ...status, timestamp: 0 }, drop_field: { version: status.version, healthy: true }, value_change: { ...status, timestamp: `${status.timestamp}x` } };
  const outcomes = [];
  for (const [kind, faulted] of Object.entries(faults)) {
    const base = await serve((req, url) => (url.pathname === '/openapi.json' ? json(specB) : url.pathname === '/status' ? json(status) : undefined));
    const cand = await serve((req, url) => (url.pathname === '/status' ? json(faulted) : undefined));
    const dirB = project(`fault-${kind}`, {});
    await run(['init', '--baseline', base.url, '--candidate', cand.url], dirB);
    const outB = await run(['compare', '--quiet'], dirB);
    const rB = readReport(dirB);
    const s = rB?.scenarios.find((x) => x.source.operation === 'GET /status');
    outcomes.push(`${kind}: ${s?.outcome}${s?.matched ? `/${s.matched}` : ''} (exit ${outB.code})`);
  }
  console.log(`\nA fault at $.timestamp of GET /status, default configuration as init wrote it: ${outcomes.join('; ')}`);
  check('every one of the four fault kinds at $.timestamp is reported as unchanged', outcomes.every((o) => / unchanged\/success \(exit 0\)$/.test(o)));
}
await finish();
