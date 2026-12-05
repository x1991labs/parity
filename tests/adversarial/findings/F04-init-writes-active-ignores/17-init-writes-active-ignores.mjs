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
// 17: the configuration `parity init` writes (the rig's own first command, scripts/eval/acceptance.mjs:112)
// carries two ACTIVE whole-subtree ignores for every operation: `$.requestId` and `$.timestamp`. Any fault
// at those locations is concealed in the "default configuration", with nothing proposed, nothing counted,
// and the scenario classed as observed equivalence.
const body = () => ({ timestamp: '2026-01-28T23:22:26Z', requestId: 'req-000001', status: 'ok', data: { id: 7, name: 'x' } });
const ub = await serve((p) => (p === '/status' ? body() : undefined));
const uc = await serve((p) => (p === '/status' ? body() : undefined));
const { proxy, leaves } = await import('../../../../scripts/eval/harness.mjs');
const state = { seen: new Map() };
const [pa, pb] = [await proxy(ub.url, {}), await proxy(uc.url, state)];
const dir = path.join(BASE, 'work-17');
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const init = await parity(['init', '--baseline', pa.url, '--candidate', pb.url], dir);
console.log(`parity init: exit ${init.status}`);
const written = readFileSync(path.join(dir, 'parity.yaml'), 'utf8');
console.log(`parity.yaml as generated, comparison.ignore:\n${written.split('\n').filter((l, i, all) => /^\s+ignore:/.test(l) || /^\s+- \$\./.test(l)).join('\n')}`);
check('the generated configuration ignores `$.requestId` and `$.timestamp` in every operation', /^\s+- \$\.requestId$/m.test(written) && /^\s+- \$\.timestamp$/m.test(written));
writeFileSync(path.join(dir, 'calls.yaml'), 'requests:\n  - { name: status, path: /status }\n');
const run = async () => { const out = await parity(['compare', '--quiet', '--requests', './calls.yaml'], dir); return { exit: out.status, report: reportOf(dir) }; };
const identical = await run();
console.log(`identical copies: ${verdict(identical.report.scenarios[0])}`);
const concealed = [];
const all = leaves(body());
for (const kind of ['drop_field', 'type_change', 'value_change', 'null_field']) {
  for (let leaf = 0; leaf < all.length; leaf++) {
    state.fault = { route: 'GET /status', kind, leaf };
    state.applied = 0;
    const { report } = await run();
    state.fault = null;
    const s = report.scenarios[0];
    const cls = s.outcome === 'changed' ? 'detected' : s.outcome === 'inconclusive' ? 'inconclusive' : 'CONCEALED';
    if (cls === 'CONCEALED') concealed.push(`${kind} ${state.appliedPath}`);
    if (leaf < 2 || cls !== 'detected') console.log(`  rig ${kind} at ${state.appliedPath}: ${cls} (${verdict(s)}); proposals ${proposals(report).length}; summary.normalized ${JSON.stringify(report.summary.normalized ?? {})}`);
  }
}
console.log(`concealed in the generated default configuration: ${concealed.length} of ${4 * all.length} faults: ${concealed.join(', ')}`);
check('all four leaf faults at `$.timestamp` and at `$.requestId` are concealed (8 of 8)', concealed.length === 8 && concealed.every((c) => /\$\.(timestamp|requestId)$/.test(c)));
// H2: a route whose whole answer is such a member, against the rig's stand-in candidate that answers `{}` (acceptance.mjs:26-40).
{
  const tb = await serve((p) => (p === '/time' ? { timestamp: 1795951736 } : undefined));
  const stand = await serve(() => ({}));
  const d2 = path.join(BASE, 'work-17/stand-in');
  mkdirSync(d2, { recursive: true });
  await parity(['init', '--baseline', tb.url, '--candidate', stand.url], d2);
  writeFileSync(path.join(d2, 'calls.yaml'), 'requests:\n  - { name: time, path: /time }\n');
  await parity(['compare', '--quiet', '--requests', './calls.yaml'], d2);
  const s = reportOf(d2).scenarios[0];
  console.log(`\nGET /time answers {"timestamp": 1795951736}; the candidate is a stand-in answering {} to everything: ${verdict(s)}, matched: ${s.matched}`);
  check('against a stand-in `{}` that route is "unchanged", matched on success (what H2 counts as fabricated)', s.outcome === 'unchanged' && s.matched === 'success');
}
pa.close(); pb.close();
finish();
