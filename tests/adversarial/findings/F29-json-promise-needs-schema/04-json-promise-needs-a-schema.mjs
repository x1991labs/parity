// 04: with a description, "promises JSON" is true only when the success response carries a JSON *schema*. Operations that declare application/json without a schema, a schema under another media type, no content, or JSON under a 2xx code other than the first one looked at, pass on two web pages; the run exits 0.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-04`;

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
const PAGE = '<!doctype html><html><head><title>Sign in</title></head><body><form method="post" action="/login"></form></body></html>';
const user = { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } } };
const spec = {
  openapi: '3.0.3', info: { title: 't', version: '1' },
  paths: {
    // Caught today: a schema under application/json.
    '/with-schema': { get: { responses: { 200: { description: 'ok', content: { 'application/json': { schema: user } } } } } },
    // Not caught:
    '/json-no-schema': { get: { responses: { 200: { description: 'ok', content: { 'application/json': {} } } } } },
    '/json-example-only': { get: { responses: { 200: { description: 'ok', content: { 'application/json': { example: { id: 1, name: 'Ada' } } } } } } },
    '/schema-under-any-type': { get: { responses: { 200: { description: 'ok', content: { '*/*': { schema: user } } } } } },
    '/no-content-declared': { get: { responses: { 200: { description: 'A JSON object describing the user' } } } },
    '/json-under-200-beside-201': { get: { responses: { 201: { description: 'created' }, 200: { description: 'ok', content: { 'application/json': { schema: user } } } } } },
  },
};
async function runAgainst(name, handler) {
  const b = await serve(handler);
  const c = await serve(handler);
  const dir = project(name, { 'openapi.json': JSON.stringify(spec), 'parity.yaml': config(b, c, ['openapi: ./openapi.json'], 'generation:\n  variations: [valid]\n  random_valid: 0\n') });
  const out = await run(['compare'], dir);
  return { out, r: readReport(dir) };
}
const { out, r } = await runAgainst('pages', () => html(PAGE));
if (!r) { console.log(out.stdout, out.stderr); check('a report was written', false); await finish(); }
console.log(`Both environments answer every request with a sign-in page (200 text/html).`);
console.log(`exit code ${out.code}; headline: ${headline(out)}`);
for (const s of r.scenarios) console.log(`  ${show(s)}`);
for (const w of r.policy.warnings ?? []) console.log(`  warning: ${w}`);
const outcome = (operation) => { const s = r.scenarios.find((x) => x.source.operation === operation); return s ? `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}${s.matched ? `:${s.matched}` : ''}` : 'absent'; };
console.log('');
check('control: the operation with a JSON schema is inconclusive (not_the_operation)', outcome('GET /with-schema') === 'inconclusive:not_the_operation');
for (const operation of ['GET /json-no-schema', 'GET /json-example-only', 'GET /schema-under-any-type', 'GET /no-content-declared', 'GET /json-under-200-beside-201']) {
  check(`${operation}: a sign-in page from both sides is "unchanged on a successful response"`, outcome(operation) === 'unchanged:success');
}
check(`exit code 0 and verdict pass, with the headline "${headline(out)}"`, out.code === 0 && r.policy.verdict === 'pass');
await finish();
