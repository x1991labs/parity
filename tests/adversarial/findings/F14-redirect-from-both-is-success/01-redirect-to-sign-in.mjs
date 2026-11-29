// 01: both environments redirect every request to a sign-in page (302). Reported as unchanged on a successful response, credentials "accepted", exit 0.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-01`;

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
const spec = {
  openapi: '3.0.3', info: { title: 't', version: '1' },
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } }, security: [{ bearer: [] }],
  paths: {
    '/users': { get: { responses: { 200: j({ type: 'array', items: item }) } } },
    '/users/{id}': { get: { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }], responses: { 200: j(item) } } },
    '/orders': { get: { responses: { 200: j({ type: 'array', items: item }) } } },
  },
};
// What a session-based application does with a request it does not recognise as signed in.
const wall = (relative) => {
  const self = {};
  return [self, (req, url) => ({ status: 302, headers: { location: relative ? '/login' : `${self.url}/login?next=${encodeURIComponent(url.pathname)}` }, body: '' })];
};
async function pair(relative) {
  const [sb, hb] = wall(relative);
  const [sc, hc] = wall(relative);
  const b = await serve(hb); sb.url = b.url;
  const c = await serve(hc); sc.url = c.url;
  return [b, c];
}

console.log('A. OpenAPI description (every operation declares security and a JSON schema); a bearer token neither environment knows');
{
  const [b, c] = await pair(false);
  const dir = project('openapi', { 'openapi.json': JSON.stringify(spec), 'parity.yaml': config(b, c, ['openapi: ./openapi.json'], '', [', auth: { bearer: "token-neither-side-knows-0001" }', ', auth: { bearer: "token-neither-side-knows-0001" }']) });
  const out = await run(['compare'], dir);
  const r = readReport(dir);
  console.log(`  exit code ${out.code}; headline: ${headline(out)}`);
  console.log(`  summary: ${JSON.stringify(r.summary.matched)}; equivalence ${JSON.stringify(r.summary.equivalence)}`);
  console.log(`  credentials: baseline ${r.credentials?.baseline}, candidate ${r.credentials?.candidate}; "${r.credentials?.message}"`);
  console.log(`  probes: ${JSON.stringify((r.credentials?.probes ?? []).map((p) => [p.request, p.baseline, p.candidate]))}; stopped by preflight: ${Boolean(r.preflight)}`);
  for (const s of r.scenarios.slice(0, 4)) console.log(`    ${show(s)}`);
  check(`all ${r.summary.total} scenarios are "unchanged on a successful response" although every answer was a 302 to /login`, onSuccess(r).length === r.summary.total && r.summary.total > 0);
  check('exit code 0 and verdict pass', out.code === 0 && r.policy.verdict === 'pass');
  check('the credential check reports "accepted" on 302 answers, and the run is not stopped', r.credentials?.baseline === 'accepted' && r.credentials?.candidate === 'accepted' && !r.preflight);
  check('the scenarios are classed as "verified correspondence" (the Location header differs only by the environment address)', r.summary.equivalence.verified === r.summary.total);
}

console.log('\nB. The same wall, scenarios from a recording, cURL commands and a request file (no credentials configured)');
const paths = ['/users', '/users/1', '/orders'];
const sources = {
  har: [{ 'session.har': JSON.stringify({ log: { version: '1.2', entries: paths.map((p) => ({ request: { method: 'GET', url: `http://api.example.test${p}`, headers: [] }, response: { status: 200, content: { mimeType: 'application/json', text: '{"ok":true}' } } })) } }) }, 'har: ./session.har'],
  curl: [{ 'calls.sh': paths.map((p) => `curl -s http://api.example.test${p}`).join('\n') + '\n' }, 'curl: ./calls.sh'],
  requests: [{ 'calls.yaml': `requests:\n${paths.map((p) => `  - { name: "GET ${p}", path: ${p} }`).join('\n')}\n` }, 'requests: ./calls.yaml'],
};
for (const [name, [files, source]] of Object.entries(sources)) {
  const [b, c] = await pair(true);
  const dir = project(name, { ...files, 'parity.yaml': config(b, c, [source]) });
  const out = await run(['compare'], dir);
  const r = readReport(dir);
  console.log(`  ${name}: exit code ${out.code}; headline: ${headline(out)}; matched ${JSON.stringify(r.summary.matched)}`);
  check(`${name}: ${onSuccess(r).length} of ${r.summary.total} scenarios unchanged on success on 302/302, exit 0`, out.code === 0 && onSuccess(r).length === r.summary.total && r.summary.total > 0);
}
await finish();
