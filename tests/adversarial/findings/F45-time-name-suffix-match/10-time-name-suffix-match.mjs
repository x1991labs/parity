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
// 10: "a number is a time only under a member named as one" is decided by a SUFFIX test: any name whose last
// word ends in `date`, `time` or `timestamp`. `candidate`, `update`, `validate`, `mandate`, `uptime`, `lifetime`
// and `response_time` qualify. A different integer there is then "two clocks", not a change, and a clock rule
// is proposed; accepted, it hides any other value within 60.
const names = [
  ['candidate', 1000234567, 1000234568, 'two different candidate numbers'],
  ['update', 1500000001, 1500000002, 'an update counter'],
  ['validate', 2000000000, 2000000001, ''],
  ['mandate', 1795951736, 1795951737, ''],
  ['uptime', 1234567890, 1234567930, 'milliseconds of uptime after 14 days'],
  ['lifetime', 3600000000, 3600000030, 'a lifetime in microseconds'],
  ['response_time', 1200000000, 1200000050, 'a duration in nanoseconds'],
];
let proposed = 0;
let hidden = 0;
let n = 0;
for (const [name, was, now, what] of names) {
  let candidateValue = now;
  const b = await serve((p) => (p === '/thing' ? { label: 'x', [name]: was } : undefined));
  const c = await serve((p) => (p === '/thing' ? { label: 'x', [name]: candidateValue } : undefined));
  const dir = project(`work-10/${++n}`, b.url, c.url, { requests: ['/thing'] });
  const first = await compare(dir);
  const s = first.report.scenarios[0];
  const got = proposals(first.report);
  if (s.reason_code === 'rule_needed' && got.some((p) => p.includes(' clock '))) proposed += 1;
  await acceptAll(dir);
  candidateValue = was + 30; // another value altogether
  const after = await compare(dir);
  if (after.report.scenarios[0].outcome === 'unchanged') hidden += 1;
  console.log(`\`${name}\`: ${was} / ${now}${what ? ` (${what})` : ''}: ${verdict(s)}; proposal: ${got.join('; ') || 'none'}; after accepting, ${was} / ${was + 30}: ${verdict(after.report.scenarios[0])}`);
  if (n === 1) console.log(`   message: ${s.steps[0].differences[0].message}`);
  b.close(); c.close();
}
{
  const b = await serve((p) => (p === '/thing' ? { label: 'x', total: 1795951736 } : undefined));
  const c = await serve((p) => (p === '/thing' ? { label: 'x', total: 1795951737 } : undefined));
  const control = await compare(project('work-10/control', b.url, c.url, { requests: ['/thing'] }));
  console.log(`control \`total\`: 1795951736 / 1795951737: ${verdict(control.report.scenarios[0])}`);
}
check(`a different integer under each of ${names.length} names that are not times is "rule_needed" with a clock rule proposed, not a change`, proposed === names.length);
check('once the proposed rule is accepted, a value 30 away is reported unchanged for each', hidden === names.length);
finish();
