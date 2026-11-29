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
// 04: a candidate that changes how a timestamp is WRITTEN (precision dropped, `Z` to `+00:00`, `T` to a space,
// padding, another zone) is not a change: by default it is "inconclusive: rule_needed" described as two clocks
// "0 s apart" with a `clock` rule proposed, and under an accepted clock rule it is reported unchanged.
const variants = [
  ['milliseconds dropped', '2026-01-28T23:22:26.123Z', '2026-01-28T23:22:26Z'],
  ['`Z` became `+00:00`', '2026-01-28T23:22:26Z', '2026-01-28T23:22:26+00:00'],
  ['`T` became a space', '2026-01-28T23:22:26Z', '2026-01-28 23:22:26Z'],
  ['written in another zone', '2026-01-28T23:22:26Z', '2026-01-29T01:22:26+02:00'],
  ['padded with spaces', '2026-01-28T23:22:26Z', ' 2026-01-28T23:22:26Z '],
  ['lower-case t and z', '2026-01-28T23:22:26Z', '2026-01-28t23:22:26z'],
  ['no-zone form: space became `T`', '2026-01-28 23:22:26', '2026-01-28T23:22:26'],
  ['no-zone form: fraction dropped', '2026-01-28 23:22:26.500', '2026-01-28 23:22:26'],
  ['RFC 2822: `+0000` became `GMT`', 'Wed, 28 Jan 2026 23:22:26 +0000', 'Wed, 28 Jan 2026 23:22:26 GMT'],
];
const rule = 'version: 1\nrules:\n  - { id: r-clock, kind: clock, operation: "GET /thing", path: "$.updated_at", seconds: 60 }\n';
let n = 0;
let hiddenByRule = 0;
let unsettledByDefault = 0;
for (const [label, was, now] of variants) {
  const b = await serve((p) => (p === '/thing' ? { name: 'x', updated_at: was } : undefined));
  const c = await serve((p) => (p === '/thing' ? { name: 'x', updated_at: now } : undefined));
  const plain = await compare(project(`work-04/${++n}-default`, b.url, c.url, { requests: ['/thing'] }));
  const ruled = await compare(project(`work-04/${n}-rule`, b.url, c.url, { requests: ['/thing'], rules: rule }));
  const [p, r] = [plain.report.scenarios[0], ruled.report.scenarios[0]];
  console.log(`${label}: ${JSON.stringify(was)} -> ${JSON.stringify(now)}`);
  console.log(`   default: exit ${plain.exit}; ${verdict(p)}; proposals: ${proposals(plain.report).join('; ') || 'none'}`);
  if (n === 1) console.log(`   default message: ${p.steps[0].differences[0]?.message}`);
  console.log(`   clock rule accepted: exit ${ruled.exit}; ${verdict(r)}`);
  if (p.outcome === 'inconclusive' && p.reason_code === 'rule_needed') unsettledByDefault += 1;
  if (r.outcome === 'unchanged') hiddenByRule += 1;
  b.close(); c.close();
}
// Control: a change of class is still seen.
{
  const b = await serve((p) => (p === '/thing' ? { name: 'x', updated_at: '2026-01-28T23:22:26Z' } : undefined));
  const c = await serve((p) => (p === '/thing' ? { name: 'x', updated_at: '2026-01-28 23:22:26' } : undefined));
  const ruled = await compare(project('work-04/control', b.url, c.url, { requests: ['/thing'], rules: rule }));
  console.log(`control, zone dropped altogether (another class): clock rule accepted: ${verdict(ruled.report.scenarios[0])}`);
}
console.log(`\n${unsettledByDefault} of ${variants.length} spelling changes are "inconclusive: rule_needed" with a clock proposal by default; ${hiddenByRule} of ${variants.length} are unchanged under an accepted clock rule`);
check('every spelling change is reported unchanged under an accepted clock rule', hiddenByRule === variants.length);
check('every spelling change is, by default, not a change but "rule_needed" with a clock rule proposed', unsettledByDefault === variants.length);
finish();
