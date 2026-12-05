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
// 12: `secret` and `recorded_time` rules are refused ("a regression at that location cannot be seen") unless
// `experimental_rules` names them. `comparison.normalize: [secrets]` does the same thing at EVERY secret-named
// member of EVERY operation, is not behind that switch, and hides the rig's `value_change` there.
const body = { name: 'x', api_key: 'sk_live_same_in_both_01', token: 'tok_same_in_both_0001', session: { secret: 'same' }, n: 3 };
const b = await serve((p) => (p === '/thing' ? body : undefined));
const uc = await serve((p) => (p === '/thing' ? clone(body) : undefined));
const { proxy, leaves } = await import('../../../../scripts/eval/harness.mjs');
const state = { seen: new Map() };
const c = await proxy(uc.url, state);
const narrow = project('work-12/narrow', b.url, c.url, { requests: ['/thing'], rules: 'version: 1\nrules:\n  - { id: r-1, kind: secret, operation: "GET /thing", path: "$.api_key" }\n' });
const refused = await parity(['validate'], narrow);
console.log(`a \`secret\` rule for one location: validate exit ${refused.status}: ${refused.out.split('\n').find((l) => /error/.test(l))?.trim()}`);
const broad = project('work-12/broad', b.url, c.url, { requests: ['/thing'], extra: 'comparison:\n  normalize: [address, secrets]\n' });
const accepted = await parity(['validate'], broad);
console.log(`comparison.normalize: [address, secrets] (every location, every operation): validate exit ${accepted.status}`);
const concealed = [];
for (let leaf = 0; leaf < leaves(body).length; leaf++) {
  state.fault = { route: 'GET /thing', kind: 'value_change', leaf };
  state.applied = 0;
  const run = await compare(broad);
  state.fault = null;
  const s = run.report.scenarios[0];
  const cls = s.outcome === 'changed' ? 'detected' : s.outcome === 'inconclusive' ? 'inconclusive' : 'CONCEALED';
  console.log(`  rig value_change at ${state.appliedPath}: ${cls} (${verdict(s)})`);
  if (cls === 'CONCEALED') concealed.push(state.appliedPath);
}
check('the per-location kind is refused by the loader', refused.status === 3);
check('the configuration-wide switch loads, and a changed value under every secret-named member is concealed', accepted.status === 0 && ['$.api_key', '$.token', '$.session.secret'].every((p) => concealed.includes(p)));
c.close();
finish();
