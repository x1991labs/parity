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
// 01: an accepted `clock` rule on a number (seconds or milliseconds since 1970) hides "value + 1",
// which is the rig's `value_change` fault (scripts/eval/harness.mjs:108 and :167), at the rule's own
// location and at the scalar beside it when that is another such time.
const T = 1795951736;
const shapes = {
  'epoch seconds': { b: { id: '0b0e7c1f-1111-4a6b-9c1d-000000000001', created_at: T - 10, updated_at: T, name: 'x' }, c: { id: '0b0e7c1f-1111-4a6b-9c1d-000000000001', created_at: T - 8, updated_at: T + 3, name: 'x' }, at: ['updated_at'] },
  'epoch milliseconds': { b: { name: 'x', updated_at: T * 1000 }, c: { name: 'x', updated_at: T * 1000 + 2500 }, at: ['updated_at'] },
  'epoch seconds in a list': { b: { items: [{ name: 'a', updated_at: T }, { name: 'b', updated_at: T + 100 }] }, c: { items: [{ name: 'a', updated_at: T + 3 }, { name: 'b', updated_at: T + 103 }] }, at: ['items', 0, 'updated_at'] },
};
let n = 0;
for (const [label, shape] of Object.entries(shapes)) {
  let candidate = clone(shape.c);
  const b = await serve((p) => (p === '/thing' ? shape.b : undefined));
  const c = await serve((p) => (p === '/thing' ? candidate : undefined));
  const dir = project(`work-01/${++n}`, b.url, c.url, { requests: ['/thing'] });
  const first = await compare(dir);
  console.log(`\n== ${label}`);
  console.log(`identical copies, default: ${verdict(first.report.scenarios[0])}; proposals: ${proposals(first.report).join('; ')}`);
  await acceptAll(dir);
  const withRules = await compare(dir);
  console.log(`rules accepted: ${verdict(withRules.report.scenarios[0])}`);
  // the fault: value + 1 at the rule's location
  candidate = clone(shape.c);
  let node = candidate;
  for (const key of shape.at.slice(0, -1)) node = node[key];
  node[shape.at.at(-1)] += 1;
  const faulted = await compare(dir);
  const s = faulted.report.scenarios[0];
  console.log(`candidate value + 1 at $.${shape.at.join('.')}: exit ${faulted.exit}; ${verdict(s)}; differences ${JSON.stringify(differences(s))}`);
  check(`${label}: value + 1 under the accepted clock rule is reported unchanged`, s.outcome === 'unchanged');
}

// The same through the rig's own proxy and its own plant "beside a rule" (scripts/eval/acceptance.mjs:327).
try {
  const { proxy } = await import('../../../../scripts/eval/harness.mjs');
  const shape = shapes['epoch seconds'];
  const ub = await serve((p) => (p === '/thing' ? shape.b : undefined));
  const uc = await serve((p) => (p === '/thing' ? clone(shape.c) : undefined));
  const state = { seen: new Map() };
  const [pa, pb] = [await proxy(ub.url, {}), await proxy(uc.url, state)];
  const dir = project('work-01/rig', pa.url, pb.url, { requests: ['/thing'] });
  await acceptAll(dir);
  console.log('\n== through the rig\'s proxy (harness.mjs), faults as acceptance.mjs plants them');
  const classify = async (fault) => {
    state.fault = fault; state.applied = 0; state.appliedPath = undefined;
    const { report } = await compare(dir);
    state.fault = null;
    const involved = report.scenarios;
    const cls = involved.some((s) => s.outcome === 'changed') ? 'detected' : involved.some((s) => s.outcome === 'inconclusive') ? 'inconclusive' : 'concealed';
    console.log(`  ${JSON.stringify(fault)} -> applied at ${state.appliedPath}: ${cls.toUpperCase()}`);
    return cls;
  };
  const beside = await classify({ route: 'GET /thing', kind: 'value_change', at: ['updated_at'], beside: true, planted: 'beside clock $.updated_at' });
  const drawn = await classify({ route: 'GET /thing', kind: 'value_change', leaf: 2 });
  for (const kind of ['null_field', 'type_change', 'drop_field']) await classify({ route: 'GET /thing', kind, at: ['updated_at'] });
  check('the rig\'s plant beside a clock rule (first scalar sibling that is not a UUID: another clock-ruled time) is CONCEALED', beside === 'concealed');
  check('the rig\'s drawn value_change on the ruled leaf is CONCEALED', drawn === 'concealed');
  pa.close(); pb.close();
} catch (error) {
  console.log(`(rig proxy part skipped: ${error.message})`);
}
finish();
