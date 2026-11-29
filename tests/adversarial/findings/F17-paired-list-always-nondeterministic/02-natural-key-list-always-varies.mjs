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
// 02: once a natural key is accepted, a list of two or more resources paired through it is always
// "inconclusive: nondeterministic" between identical, static environments, and a fault in it is never detected.
const U = (n, side) => `${side === 'b' ? '0b0e7c1f' : '9a1d2e3f'}-1111-4a6b-9c1d-00000000000${n}`;
const users = (side) => [1, 2, 3].map((n) => ({ id: U(n, side), email: `${['ada', 'bob', 'cy'][n - 1]}@example.test`, role: 'user', age: 30 + n }));
let hits = { b: 0, c: 0 };
let candidate = users('c');
const b = await serve((p) => (p === '/users' ? (hits.b++, users('b')) : undefined));
const c = await serve((p) => (p === '/users' ? (hits.c++, candidate) : undefined));
const dir = project('work-02', b.url, c.url, { requests: ['/users'] });
const first = await compare(dir);
console.log(`identical copies, default: ${verdict(first.report.scenarios[0])}; proposals: ${proposals(first.report).join('; ')}`);
const ids = await acceptAll(dir);
console.log(`accepted: ${ids.join(', ')}`);
hits = { b: 0, c: 0 };
const withKey = await compare(dir);
const s = withKey.report.scenarios[0];
console.log(`identical copies, key accepted: exit ${withKey.exit}; ${verdict(s)}; differences ${JSON.stringify(differences(s))}`);
console.log(`  reason: ${s.reason}`);
console.log(`  the baseline answered ${hits.b} requests with byte-identical bodies; pairs applied: ${withKey.report.identity.mappings.map((m) => `${m.baseline.slice(0, 8)}→${m.candidate.slice(0, 8)} (${m.evidence})`).join(', ')}`);
check('a static list paired by an accepted key is reported as "the baseline answers this request differently from one moment to the next"', s.outcome === 'inconclusive' && s.reason_code === 'nondeterministic');
// Faults in that list.
const results = [];
for (const [label, mutate] of [
  ['role of the first user changed', (list) => { list[0].role = 'userx'; }],
  ['age of the first user + 1', (list) => { list[0].age += 1; }],
  ['role removed', (list) => { delete list[0].role; }],
  ['last user dropped from the list', (list) => { list.pop(); }],
]) {
  candidate = users('c');
  mutate(candidate);
  const run = await compare(dir);
  const x = run.report.scenarios[0];
  console.log(`fault: ${label}: exit ${run.exit}; ${verdict(x)}; differences ${JSON.stringify(differences(x))}`);
  results.push(x.outcome);
}
check('no fault inside the keyed list is reported as a change (all inconclusive: every difference is blamed on a baseline that "varies")', results.every((o) => o === 'inconclusive'));
// Control: the same key and the same fault with the stability check switched off is detected, so the key itself works.
const dir2 = project('work-02/control', b.url, c.url, { requests: ['/users'], extra: 'execution:\n  nondeterminism_check: off\n', rules: readFileSync(path.join(dir, 'parity.rules.yaml'), 'utf8') });
candidate = users('c');
const ok = await compare(dir2);
candidate[0].role = 'userx';
const seen = await compare(dir2);
console.log(`control (execution.nondeterminism_check: off): identical ${verdict(ok.report.scenarios[0])}; role changed ${verdict(seen.report.scenarios[0])} ${JSON.stringify(differences(seen.report.scenarios[0]))}`);
check('control: with the replay check off the same list is unchanged (verified) and the same fault is a change', ok.report.scenarios[0].outcome === 'unchanged' && seen.report.scenarios[0].outcome === 'changed');
finish();
