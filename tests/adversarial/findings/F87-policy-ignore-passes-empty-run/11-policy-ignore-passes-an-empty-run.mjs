// 11: with `policy.inconclusive: ignore`, a run that compared nothing prints a green check mark, has verdict "pass" and exits 0.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-11`;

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
const calls = { 'calls.yaml': 'requests:\n  - { name: "GET /users", path: /users }\n  - { name: "GET /orders", path: /orders }\n' };
const policy = 'policy:\n  inconclusive: ignore\n';
async function attempt(name, handler, files, extra) {
  const b = await serve(handler);
  const c = await serve(handler);
  const dir = project(name, { ...files, 'parity.yaml': config(b, c, ['requests: ./calls.yaml'], extra) });
  const out = await run(['compare'], dir);
  const r = readReport(dir);
  console.log(`${name}: exit code ${out.code}; headline: ${headline(out)}; verdict ${r?.policy.verdict}; summary ${JSON.stringify({ total: r?.summary.total, unchanged: r?.summary.unchanged, inconclusive: r?.summary.inconclusive, matched: r?.summary.matched })}`);
  return { out, r };
}
const forbidden = await attempt('every-request-403', () => json({ error: 'forbidden' }, 403), calls, policy);
check('every scenario inconclusive (403/403), nothing compared: verdict pass, exit 0, headline "✓ Nothing was compared"', forbidden.out.code === 0 && forbidden.r.policy.verdict === 'pass' && forbidden.r.summary.unchanged === 0 && /✓ Nothing was compared/.test(headline(forbidden.out)));
const missing = await attempt('every-request-404', () => json({ error: 'not found' }, 404), calls, policy);
check('every scenario matched on 404/404: verdict pass, exit 0, headline "✓ Nothing was verified…"', missing.out.code === 0 && missing.r.policy.verdict === 'pass' && /✓ Nothing was verified/.test(headline(missing.out)));
const none = await attempt('no-scenarios', () => json({}), { 'calls.yaml': 'requests: []\n' }, policy);
check('no scenario at all: verdict pass, exit 0', none.out.code === 0 && none.r.policy.verdict === 'pass' && none.r.summary.total === 0);
await finish();
