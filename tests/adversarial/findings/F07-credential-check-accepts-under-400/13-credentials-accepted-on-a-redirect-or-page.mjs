// 13: the credential check counts any answer under 400 as "answered". An application that meets an unrecognised credential with a redirect to its sign-in page, or with the sign-in page itself (200), is reported as having ACCEPTED the credentials, and the run is not stopped.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-13`;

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
const user = { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } } };
const j = (schema) => ({ description: 'ok', content: { 'application/json': { schema } } });
const spec = { openapi: '3.0.3', info: { title: 't', version: '1' },
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } }, security: [{ bearer: [] }],
  paths: { '/users': { get: { responses: { 200: j({ type: 'array', items: user }) } } }, '/orders': { get: { responses: { 200: j({ type: 'array', items: user }) } } } } };
const GOOD = 'the-right-token-0001';
const PAGE = '<!doctype html><html><head><title>Sign in</title></head><body><form method="post" action="/login"></form></body></html>';
// An application that knows GOOD. Anything else: `how` = 'redirect' (302 to /login) or 'page' (the sign-in page, 200).
const app = (how) => (req, url) => {
  if (req.headers.authorization === `Bearer ${GOOD}`) return json([{ id: 1, name: 'Ada' }]);
  return how === 'redirect' ? { status: 302, headers: { location: '/login' }, body: '' } : html(PAGE);
};
async function attempt(name, how, tokens) {
  const b = await serve(app(how));
  const c = await serve(app(how));
  const dir = project(name, { 'openapi.json': JSON.stringify(spec), 'parity.yaml': config(b, c, ['openapi: ./openapi.json'], '', [`, auth: { bearer: "${tokens[0]}" }`, `, auth: { bearer: "${tokens[1]}" }`]) });
  const out = await run(['compare'], dir);
  const r = readReport(dir);
  console.log(`${name}: exit code ${out.code}; headline: ${headline(out)}`);
  console.log(`  credentials: baseline ${r.credentials?.baseline}, candidate ${r.credentials?.candidate}; requests in the check ${r.credentials?.requests}; "${r.credentials?.message}"`);
  console.log(`  probes (baseline/candidate status): ${JSON.stringify((r.credentials?.probes ?? []).map((p) => [p.request, p.baseline, p.candidate]))}`);
  console.log(`  stopped by the check (report.preflight): ${Boolean(r.preflight)}; scenarios run: ${r.summary.total - r.summary.skipped} of ${r.summary.total}; changed ${r.summary.changed}, unchanged ${r.summary.unchanged}, inconclusive ${r.summary.inconclusive}`);
  return { out, r };
}
const WRONG = 'a-token-nobody-knows-9';
const both302 = await attempt('wrong-in-both-redirect', 'redirect', [WRONG, WRONG]);
check('wrong credentials in both environments, answered 302: reported "accepted" for both, run not stopped, exit 0', both302.r.credentials?.baseline === 'accepted' && both302.r.credentials?.candidate === 'accepted' && !both302.r.preflight && both302.out.code === 0);
const bothPage = await attempt('wrong-in-both-sign-in-page', 'page', [WRONG, WRONG]);
check('wrong credentials in both environments, answered with the sign-in page (200): reported "accepted" for both, run not stopped', bothPage.r.credentials?.baseline === 'accepted' && bothPage.r.credentials?.candidate === 'accepted' && !bothPage.r.preflight);
const oneSided = await attempt('wrong-in-candidate-redirect', 'redirect', [GOOD, WRONG]);
check(`wrong credentials in the candidate only, answered 302: candidate reported "accepted", run not stopped, and ${oneSided.r.summary.changed} scenarios reported as behavioural changes (exit ${oneSided.out.code})`, oneSided.r.credentials?.candidate === 'accepted' && !oneSided.r.preflight && oneSided.r.summary.changed > 0 && oneSided.out.code === 1);
await finish();
