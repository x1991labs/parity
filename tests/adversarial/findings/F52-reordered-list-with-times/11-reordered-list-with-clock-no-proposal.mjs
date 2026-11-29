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
// 11: identical data, listed in a different order by each environment, with each element carrying a time a
// moment apart: reported as CHANGED (a value change per member) with no proposal at all. Neither the `unordered`
// nor the `clock` rule is ever proposed, because each is only recognised once the other is in force.
const t = (s) => new Date(Date.UTC(2026, 0, 28, 23, 0, 0) + s * 1000).toISOString();
const B = { items: [{ n: 'a', at: t(0) }, { n: 'b', at: t(600) }, { n: 'c', at: t(1200) }] };
const C = { items: [{ n: 'c', at: t(1203) }, { n: 'a', at: t(3) }, { n: 'b', at: t(603) }] };
const b = await serve((p) => (p === '/thing' ? B : undefined));
const c = await serve((p) => (p === '/thing' ? C : undefined));
const unordered = '  - { id: r-u, kind: unordered, operation: "GET /thing", path: "$.items" }\n';
const clock = '  - { id: r-c, kind: clock, operation: "GET /thing", path: "$.items[*].at", seconds: 60 }\n';
const seen = {};
for (const [label, rules] of [['no rule', null], ['unordered accepted by hand', unordered], ['clock accepted by hand', clock], ['both', unordered + clock]]) {
  const run = await compare(project(`work-11/${Object.keys(seen).length + 1}`, b.url, c.url, { requests: ['/thing'], rules: rules && `version: 1\nrules:\n${rules}` }));
  const s = run.report.scenarios[0];
  console.log(`${label}: exit ${run.exit}; ${verdict(s)}; ${differences(s).length} differences ${JSON.stringify(differences(s).slice(0, 3))}${differences(s).length > 3 ? '…' : ''}; proposals: ${proposals(run.report).join('; ') || 'none'}; carries a proposal: ${s.steps[0].differences.some((d) => d.proposal)}`);
  seen[label] = { s, proposals: proposals(run.report) };
}
check('between identical copies the scenario is "changed" and nothing is proposed (S1: a changed scenario must carry a proposal)', seen['no rule'].s.outcome === 'changed' && seen['no rule'].proposals.length === 0);
check('accepting `unordered` alone changes nothing and proposes nothing; only with BOTH rules, written by hand, is it unchanged', seen['unordered accepted by hand'].s.outcome === 'changed' && seen['unordered accepted by hand'].proposals.length === 0 && seen.both.s.outcome === 'unchanged');
finish();
