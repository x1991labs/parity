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
// 08: a value settled by an approved rule (or a configured normalisation, or the environment's address, or a
// pair the scenario created) is not attributed when it sits in a list of two or more elements, or is a number.
// The scenario is then classed OBSERVED equivalence, the rule shows `applied: 0`, and the run advises removing it.
const t = (s) => new Date(Date.UTC(2026, 0, 28, 23, 22, s)).toISOString();
const clock = (p) => `version: 1\nrules:\n  - { id: r-clock, kind: clock, operation: "GET /thing", path: "${p}", seconds: 60 }\n`;
const rows = [];
async function probe(label, baseline, candidate, options, expectClass) {
  const b = await serve((p) => (p === '/thing' ? (typeof baseline === 'function' ? baseline(b) : baseline) : undefined));
  const c = await serve((p) => (p === '/thing' ? (typeof candidate === 'function' ? candidate(c) : candidate) : undefined));
  const run = await compare(project(`work-08/${rows.length + 1}`, b.url, c.url, { requests: ['/thing'], ...options }));
  const s = run.report.scenarios[0];
  const applied = (run.report.rules ?? []).map((r) => `${r.kind} ${r.path} applied ${r.applied}`).join('; ');
  const warning = (run.report.policy?.warnings ?? []).find((w) => /decided nothing/.test(w));
  console.log(`${label}\n   ${verdict(s)}; summary.equivalence ${JSON.stringify(run.report.summary.equivalence)}; step.normalized ${JSON.stringify(s.steps[0].normalized ?? null)}${applied ? `; rules: ${applied}` : ''}${warning ? `\n   warning: ${warning}` : ''}`);
  rows.push({ label, outcome: s.outcome, equivalence: s.equivalence, expectClass, warning });
}
await probe('control: clock rule, the time on one object', { item: { n: 'a', at: t(1) } }, { item: { n: 'a', at: t(4) } }, { rules: clock('$.item.at') }, 'approved');
await probe('control: clock rule, a list of ONE', { items: [{ n: 'a', at: t(1) }] }, { items: [{ n: 'a', at: t(4) }] }, { rules: clock('$.items[*].at') }, 'approved');
await probe('clock rule, a list of TWO', { items: [{ n: 'a', at: t(1) }, { n: 'b', at: t(2) }] }, { items: [{ n: 'a', at: t(4) }, { n: 'b', at: t(5) }] }, { rules: clock('$.items[*].at') }, 'approved');
await probe('normalize: [clock], a list of two', { items: [{ n: 'a', at: t(1) }, { n: 'b', at: t(2) }] }, { items: [{ n: 'a', at: t(4) }, { n: 'b', at: t(5) }] }, { extra: 'comparison:\n  normalize: [address, clock]\n' }, 'approved');
await probe('normalize: [secrets], a list of two', { items: [{ n: 'a', api_key: 'sk_aaaaaaaaaaaaaaaa' }, { n: 'b', api_key: 'sk_bbbbbbbbbbbbbbbb' }] }, { items: [{ n: 'a', api_key: 'sk_cccccccccccccccc' }, { n: 'b', api_key: 'sk_dddddddddddddddd' }] }, { extra: 'comparison:\n  normalize: [address, secrets]\n' }, 'approved');
await probe('control: the environment\'s own address on one object', (self) => ({ item: { n: 'a', href: `${self.url}/a` } }), (self) => ({ item: { n: 'a', href: `${self.url}/a` } }), {}, 'verified');
await probe('the environment\'s own address, a list of two', (self) => ({ items: [{ n: 'a', href: `${self.url}/a` }, { n: 'b', href: `${self.url}/b` }] }), (self) => ({ items: [{ n: 'a', href: `${self.url}/a` }, { n: 'b', href: `${self.url}/b` }] }), {}, 'verified');
const wrong = rows.filter((r) => !r.label.startsWith('control'));
check('controls are attributed (approved / verified)', rows.filter((r) => r.label.startsWith('control')).every((r) => r.equivalence === r.expectClass));
check('in a list of two or more the same matches are classed "observed"', wrong.every((r) => r.outcome === 'unchanged' && r.equivalence === 'observed'));
check('and the run advises removing the rule that settled them ("decided nothing in this run ... parity rules remove")', Boolean(rows[2].warning));
// An identifier the scenario itself created on each side: a string is attributed ("created", verified), a number is not.
const created = {};
for (const [label, idb, idc] of [['string identifiers created by the scenario', 'ord_17', 'ord_42x'], ['numeric identifiers created by the scenario (17 / 42)', 17, 42]]) {
  const mk = (id) => serve((p, req) => (p === '/things' && req.method === 'POST' ? { id, name: 'x' } : p === `/things/${id}` ? { id, name: 'x' } : undefined));
  const [b, c] = [await mk(idb), await mk(idc)];
  const dir = project(`work-08/created-${typeof idb}`, b.url, c.url, { sources: '  - workflows: ./wf' });
  mkdirSync(path.join(dir, 'wf'));
  writeFileSync(path.join(dir, 'wf/a.yaml'), 'name: Create and read\nsteps:\n  - id: create\n    name: Create\n    request:\n      method: POST\n      path: /things\n      body: { name: x }\n    extract:\n      thing: $.id\n  - id: read\n    name: Read\n    request: GET /things/{{thing}}\n');
  const run = await compare(dir);
  const s = run.report.scenarios[0];
  console.log(`${label}\n   ${verdict(s)}; summary.equivalence ${JSON.stringify(run.report.summary.equivalence)}`);
  created[typeof idb] = s.equivalence;
}
check('a created pair of numbers is classed "observed" where a created pair of strings is "verified"', created.string === 'verified' && created.number === 'observed');
finish();
