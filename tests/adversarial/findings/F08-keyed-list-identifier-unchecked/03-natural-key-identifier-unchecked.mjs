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
// 03: with an accepted natural key, the candidate's own identifier of a keyed resource is taken from the very
// answer that is being judged. A fresh or altered identifier in that list is reported unchanged ("verified");
// the inconsistency shows, if at all, on another route. By the rig's counting (a fault is concealed when every
// scenario that made the faulted request says unchanged) this is a concealed fault.
const SHARED = ['11111111-0000-4000-8000-000000000001', '11111111-0000-4000-8000-000000000002'];
const OWN = { b: '0b0e7c1f-1111-4a6b-9c1d-000000000003', c: '9a1d2e3f-1111-4a6b-9c1d-000000000003' };
const users = (side) => [
  { id: SHARED[0], email: 'system@example.test', role: 'system' },
  { id: SHARED[1], email: 'guest@example.test', role: 'guest' },
  { id: OWN[side], email: 'cy@example.test', role: 'admin' },
];
const tasks = (side) => [{ id: '22222222-0000-4000-8000-000000000001', title: 'write report', owner_id: OWN[side] }];
const ub = await serve((p) => (p === '/users' ? users('b') : p === '/tasks' ? tasks('b') : undefined));
const uc = await serve((p) => (p === '/users' ? users('c') : p === '/tasks' ? tasks('c') : undefined));
// The rig's own fault-injecting proxy in front of both, as in the round.
const { proxy } = await import('../../../../scripts/eval/harness.mjs');
const state = { seen: new Map() };
const [pa, pb] = [await proxy(ub.url, {}), await proxy(uc.url, state)];
const dir = project('work-03', pa.url, pb.url, { requests: ['/users', '/tasks'] });
const first = await compare(dir);
console.log(`identical copies, default: ${first.report.scenarios.map((s) => `${s.name} ${verdict(s)}`).join(' | ')}`);
console.log(`proposals: ${proposals(first.report).join('; ')}`);
const ids = await acceptAll(dir);
const withKey = await compare(dir);
console.log(`key accepted (${ids.join(', ')}): ${withKey.report.scenarios.map((s) => `${s.name} ${verdict(s)}`).join(' | ')}`);
const made = (s, route) => s.steps.some((step) => [step.candidate, step.baseline].some((side) => side?.request && `${side.request.method} ${new URL(side.request.url).pathname}` === route));
const outcomes = [];
for (const fault of [{ route: 'GET /users', kind: 'fresh_identifier', leaf: 2 }, { route: 'GET /users', kind: 'value_change', at: ['*', 'id'] }]) {
  if (fault.at) {
    // value_change on the identifier of the keyed resource (the third element): done by a candidate of our own, the rig's `at` only reaches the first element
    state.fault = null;
  } else state.fault = fault;
  state.applied = 0; state.appliedPath = undefined;
  let run;
  if (fault.at) {
    const altered = await serve((p) => (p === '/users' ? users('c').map((u, i) => (i === 2 ? { ...u, id: `${u.id}x` } : u)) : p === '/tasks' ? tasks('c') : undefined));
    const palt = await proxy(altered.url, {});
    const dir2 = project('work-03/value-change', pa.url, palt.url, { requests: ['/users', '/tasks'], rules: readFileSync(path.join(dir, 'parity.rules.yaml'), 'utf8') });
    run = await compare(dir2);
    palt.close();
  } else run = await compare(dir);
  state.fault = null;
  const involved = run.report.scenarios.filter((s) => made(s, 'GET /users'));
  const cls = involved.some((s) => s.outcome === 'changed') ? 'detected' : involved.some((s) => s.outcome === 'inconclusive') ? 'inconclusive' : 'concealed';
  console.log(`\nfault ${fault.kind} on GET /users (identifier of the keyed user${fault.at ? ', appended "x"' : `, applied at ${state.appliedPath}`}): by the rig's counting ${cls.toUpperCase()}`);
  for (const s of run.report.scenarios) console.log(`  ${s.name} (${s.steps[0].baseline.request.method} ${new URL(s.steps[0].baseline.request.url).pathname}): ${verdict(s)} ${JSON.stringify(differences(s))}`);
  console.log(`  pair now applied: ${run.report.identity.mappings.map((m) => `${m.baseline} → ${m.candidate} (${m.evidence})`).join('; ')}`);
  outcomes.push(cls);
}
check('fresh_identifier on the keyed list is concealed by the rig\'s counting (the scenario that made the request is unchanged)', outcomes[0] === 'concealed');
check('value_change on the keyed identifier is concealed in the same way', outcomes[1] === 'concealed');
pa.close(); pb.close();
finish();
