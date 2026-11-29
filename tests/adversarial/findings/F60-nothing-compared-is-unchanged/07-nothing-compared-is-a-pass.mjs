// 07: a scenario in which no step is compared ends "unchanged", is counted as matched "on a successful response", and the run exits 0, whatever the two environments answered. Against the rig's stand-in candidates it is counted as unchanged on success (H2).
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-07`;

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
const flows = `workflows:
  - name: warm the cache
    steps:
      - request: { method: GET, path: /users }
        compare: false
      - request: { method: GET, path: /users/1 }
        compare: false
`;
const baseline = (req, url) => (url.pathname === '/users' ? json([{ id: 1, name: 'Ada' }]) : url.pathname === '/users/1' ? json({ id: 1, name: 'Ada' }) : undefined);
// The two stand-ins of scripts/eval/acceptance.mjs (standIn): `200 {}` and a web page, for every request.
const standIns = {
  json: () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: '{}' }),
  html: () => ({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<!doctype html><title>App</title><div id="app"></div>' }),
};
for (const [kind, standIn] of Object.entries(standIns)) {
  const b = await serve(baseline);
  const c = await serve(standIn);
  const dir = project(`stand-in-${kind}`, { 'flows.yaml': flows, 'parity.yaml': config(b, c, ['workflows: ./flows.yaml']) });
  const out = await run(['compare'], dir);
  const r = readReport(dir);
  if (!r) { console.log(out.stdout, out.stderr); check('a report was written', false); continue; }
  console.log(`candidate = ${kind} stand-in: exit code ${out.code}; headline: ${headline(out)}; matched ${JSON.stringify(r.summary.matched)}`);
  for (const s of r.scenarios) console.log(`  ${show(s)}; steps compared: ${s.steps.filter((st) => st.compared).length} of ${s.steps.length}`);
  const fabricated = onSuccess(r); // the rig's count: outcome unchanged and matched success
  check(`${fabricated.length} scenario counted "unchanged on a successful response" with 0 compared steps; exit 0, verdict ${r.policy.verdict}`, fabricated.length === 1 && fabricated[0].steps.every((st) => !st.compared) && out.code === 0 && r.policy.verdict === 'pass');
}
await finish();
