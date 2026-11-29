// 05: where the description promises JSON, two identical answers that are not JSON at all (a cut-off document, an error message, a plain-text notice, a page sent without a content type) are "unchanged on a successful response".
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-05`;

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
const user = { type: 'object', required: ['id'], properties: { id: { type: 'integer' }, name: { type: 'string' } } };
const list = { get: { responses: { 200: { description: 'ok', content: { 'application/json': { schema: { type: 'array', items: user } } } } } } };
const spec = { openapi: '3.0.3', info: { title: 't', version: '1' }, paths: { '/users': list, '/orders': list, '/invoices': list } };
const answers = {
  'a JSON document cut off half way, typed application/json': { status: 200, headers: { 'content-type': 'application/json' }, body: '[{"id":1,"name":"Ada"},{"id":2,"na' },
  'an error message with status 200, typed application/json': { status: 200, headers: { 'content-type': 'application/json' }, body: 'Fatal error: Uncaught PDOException: SQLSTATE[HY000] [2002] Connection refused in /var/www/app/db.php:12' },
  'a plain-text notice (text/plain)': { status: 200, headers: { 'content-type': 'text/plain' }, body: 'Please sign in to continue.' },
  'a web page sent without a content type': { status: 200, headers: {}, body: '<!doctype html><title>Sign in</title><form action="/login"></form>' },
};
for (const [what, answer] of Object.entries(answers)) {
  const b = await serve(() => answer);
  const c = await serve(() => answer);
  const dir = project(what.replace(/\W+/g, '-').slice(0, 40), { 'openapi.json': JSON.stringify(spec), 'parity.yaml': config(b, c, ['openapi: ./openapi.json'], 'generation:\n  variations: [valid]\n  random_valid: 0\n') });
  const out = await run(['compare'], dir);
  const r = readReport(dir);
  if (!r) { console.log(out.stdout, out.stderr); check(`${what}: a report was written`, false); continue; }
  console.log(`Both sides answer every request with ${what}:`);
  console.log(`  exit code ${out.code}; headline: ${headline(out)}; matched ${JSON.stringify(r.summary.matched)}; warnings ${JSON.stringify(r.policy.warnings ?? [])}`);
  check(`${onSuccess(r).length} of ${r.summary.total} scenarios unchanged on a successful response, exit 0`, out.code === 0 && onSuccess(r).length === r.summary.total && r.summary.total > 0);
}
await finish();
