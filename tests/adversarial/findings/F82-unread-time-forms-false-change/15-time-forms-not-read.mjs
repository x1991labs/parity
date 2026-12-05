// Review probe, lens "concealment through rules and proposals". Self-contained: starts its own servers on
// 127.0.0.1 (ephemeral ports), writes a scratch project in a directory of its own, runs the
// parity binary built from HEAD, prints the decisive facts, exits 0 if the defect reproduced and 1 if not.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const BASE = scratchRoot;
const servers = [];
/** answer(pathname, req) -> JSON value | { __raw: { status, type, body } } | undefined (404) */
function serve(answer) {
  const server = createServer((req, res) => {
    const out = answer(req.url.split('?')[0], req);
    if (out && out.__raw) {
      res.writeHead(out.__raw.status ?? 200, { 'content-type': out.__raw.type ?? 'text/plain' });
      return res.end(out.__raw.body);
    }
    res.writeHead(out === undefined ? 404 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out === undefined ? { error: 'not found' } : out));
  });
  servers.push(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() })));
}
function parity(args, cwd) {
  // CI is not passed on: rules cannot be accepted on a CI runner.
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1' };
  return new Promise((resolve) => {
    const child = spawn(PARITY, args, { cwd, env });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (status) => resolve({ status, out }));
  });
}
function project(name, baselineUrl, candidateUrl, { requests, sources, extra = '', rules } = {}) {
  const dir = path.join(BASE, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if (requests) writeFileSync(path.join(dir, 'calls.yaml'), `requests:\n${requests.map((r, i) => `  - { name: r${i}, path: "${r}" }`).join('\n')}\n`);
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${baselineUrl}" }\n  candidate: { url: "${candidateUrl}" }\nsources:\n${sources ?? '  - requests: ./calls.yaml'}\n${extra}`);
  if (rules) writeFileSync(path.join(dir, 'parity.rules.yaml'), rules);
  return dir;
}
const reportOf = (dir) => JSON.parse(readFileSync(path.join(dir, '.parity', 'report.json'), 'utf8'));
async function compare(dir) {
  const run = await parity(['compare', '--quiet'], dir);
  let report = null;
  try { report = reportOf(dir); } catch {}
  return { exit: run.status, out: run.out, report };
}
const verdict = (s) => `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}${s.equivalence ? ` (equivalence: ${s.equivalence})` : ''}`;
const differences = (s) => s.steps.flatMap((st) => st.differences.map((d) => `${d.kind} ${d.path}${d.unsettled ? ` [unsettled: ${d.unsettled}]` : ''}${d.nondeterministic ? ' [varies]' : ''}`));
const proposals = (report) => (report.suggestions ?? []).map((s) => `${s.rule.id} ${s.rule.kind} at \`${s.rule.operation}\` ${s.rule.path ?? ''}${s.rule.key?.length ? ` key ${s.rule.key.join('+')}` : ''}`);
async function acceptAll(dir) {
  const ids = [];
  for (let pass = 0; pass < 5; pass++) {
    const { report } = await compare(dir);
    const fresh = (report?.suggestions ?? []).map((s) => s.rule.id).filter((id) => !ids.includes(id));
    if (fresh.length === 0) break;
    const out = await parity(['rules', 'accept', ...fresh], dir);
    if (out.status !== 0) throw new Error(`rules accept failed: ${out.out}`);
    ids.push(...fresh);
  }
  return ids;
}
const clone = (v) => JSON.parse(JSON.stringify(v));
let reproduced = true;
const check = (label, ok) => { console.log(`${ok ? 'REPRODUCED' : 'not reproduced'}: ${label}`); if (!ok) reproduced = false; };
function finish() {
  for (const s of servers) { s.close(); s.closeAllConnections?.(); }
  console.log(reproduced ? '\nRESULT: defect reproduced (exit 0)' : '\nRESULT: defect NOT reproduced (exit 1)');
  setTimeout(() => process.exit(reproduced ? 0 : 1), 50);
}
// ───────────────────────────────────────────────────────────────────────────────────────────────
// 15: time forms item 2 does not read. Between identical copies, a moment apart, each is still a plain
// "changed" with no proposal (the round 1 mechanism M1, for these forms).
const forms = [
  ['seconds with a fraction (Python time.time())', 1795951736.123, 1795951739.456],
  ['microseconds', 1795951736123456, 1795951739123456],
  ['nanoseconds', 1795951736123456789n, 1795951739123456789n],
  ['`YYYY-MM-DD HH:MM:SS UTC`', '2026-01-28 23:22:26 UTC', '2026-01-28 23:22:29 UTC'],
  ['`YYYY-MM-DD HH:MM:SS +0000`', '2026-01-28 23:22:26 +0000', '2026-01-28 23:22:29 +0000'],
  ['ISO 8601 basic', '20260128T232226Z', '20260128T232229Z'],
  ['a time-named member whose name is not a simple identifier is read, but see 09', null, null],
];
let changed = 0;
let n = 0;
const json = (v) => ({ __raw: { status: 200, type: 'application/json', body: `{"name":"x","updated_at":${typeof v === 'bigint' ? v.toString() : JSON.stringify(v)}}` } });
for (const [label, was, now] of forms) {
  if (was === null) continue;
  const b = await serve((p) => (p === '/thing' ? json(was) : undefined));
  const c = await serve((p) => (p === '/thing' ? json(now) : undefined));
  const run = await compare(project(`work-15/${++n}`, b.url, c.url, { requests: ['/thing'] }));
  const s = run.report.scenarios[0];
  console.log(`${label}: ${verdict(s)} ${JSON.stringify(differences(s))}; proposals: ${proposals(run.report).join('; ') || 'none'}`);
  if (s.outcome === 'changed' && proposals(run.report).length === 0) changed += 1;
  b.close(); c.close();
}
{
  const b = await serve((p) => (p === '/thing' ? { name: 'x', updated_at: 1795951736 } : undefined));
  const c = await serve((p) => (p === '/thing' ? { name: 'x', updated_at: 1795951739 } : undefined));
  const run = await compare(project('work-15/control', b.url, c.url, { requests: ['/thing'] }));
  console.log(`control, whole seconds: ${verdict(run.report.scenarios[0])}; proposals: ${proposals(run.report).join('; ')}`);
}
check(`${n} common ways of writing a time are still a false "changed" with no proposal`, changed === n);
finish();
