// 03: both environments answer every request with a sign-in page (200 text/html). Scenarios from a recording, cURL, Postman, a request file or a workflow all pass with exit 0; the recording's own status and content type are dropped at import.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-03`;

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
const PAGE = '<!doctype html><html><head><title>Sign in</title></head><body><form method="post" action="/login"><input name="user"><input name="password" type="password"></form></body></html>';
const paths = ['/api/users', '/api/users/1', '/api/settings'];
const recorded = { '/api/users': [{ id: 1, name: 'Ada' }], '/api/users/1': { id: 1, name: 'Ada' }, '/api/settings': { theme: 'dark' } };
const har = { log: { version: '1.2', entries: paths.map((p) => ({
  request: { method: 'GET', url: `http://api.example.test${p}`, headers: [{ name: 'Accept', value: 'application/json' }] },
  // The recording knows what a working answer looks like: 200, application/json, and the body.
  response: { status: 200, content: { mimeType: 'application/json', text: JSON.stringify(recorded[p]) } },
})) } };
const postman = { info: { name: 'c', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: paths.map((p) => ({ name: `GET ${p}`, request: { method: 'GET', url: { raw: `{{baseUrl}}${p}`, host: ['{{baseUrl}}'], path: p.slice(1).split('/') } } })) };
const cases = {
  'har (recording)': [{ 'session.har': JSON.stringify(har) }, 'har: ./session.har'],
  'curl': [{ 'calls.sh': paths.map((p) => `curl -s http://api.example.test${p} -H 'Accept: application/json'`).join('\n') + '\n' }, 'curl: ./calls.sh'],
  'postman': [{ 'collection.json': JSON.stringify(postman) }, 'postman: ./collection.json'],
  'request file': [{ 'calls.yaml': `requests:\n${paths.map((p) => `  - { name: "GET ${p}", path: ${p} }`).join('\n')}\n` }, 'requests: ./calls.yaml'],
  'workflow': [{ 'flows.yaml': `workflows:\n  - name: read users\n    steps:\n${paths.map((p) => `      - request: { method: GET, path: ${p} }`).join('\n')}\n` }, 'workflows: ./flows.yaml'],
};
for (const [name, [files, source]] of Object.entries(cases)) {
  const b = await serve(() => html(PAGE));
  const c = await serve(() => html(PAGE));
  const dir = project(name.replace(/\W+/g, '-'), { ...files, 'parity.yaml': config(b, c, [source]) });
  const out = await run(['compare'], dir);
  const r = readReport(dir);
  if (!r) { console.log(out.stdout, out.stderr); check(`${name}: a report was written`, false); continue; }
  console.log(`${name}: exit code ${out.code}; headline: ${headline(out)}; matched ${JSON.stringify(r.summary.matched)}; warnings ${JSON.stringify(r.policy.warnings ?? [])}`);
  check(`${name}: ${onSuccess(r).length} of ${r.summary.total} scenarios "unchanged on a successful response" against two sign-in pages, exit 0, verdict ${r.policy.verdict}`, out.code === 0 && r.policy.verdict === 'pass' && onSuccess(r).length === r.summary.total && r.summary.total > 0);
}
// What `parity import` keeps of the recording.
{
  const dir = project('import', { 'session.har': JSON.stringify(har) });
  const out = await run(['import', 'session.har'], dir);
  let written = '';
  try { written = readFileSync(path.join(dir, 'tests/parity/requests/session.yaml'), 'utf8'); } catch {}
  console.log(`\nparity import session.har (exit ${out.code}) wrote:\n${written.split('\n').map((l) => `    ${l}`).join('\n')}`);
  check('the imported scenarios carry nothing of the recorded response (no status, no content type, no expectation)', written.includes('/api/users') && !/status|expect|json|200/i.test(written.split('\n').filter((l) => !l.startsWith('#')).join('\n')));
}
await finish();
