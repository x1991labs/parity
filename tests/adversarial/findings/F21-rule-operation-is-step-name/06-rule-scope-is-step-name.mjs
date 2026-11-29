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
// 06: for a workflow step, a rule's "operation" is the step's NAME. A clock rule proposed on evidence from one
// workflow's step applies to every step of that name in every workflow, on whatever endpoint, and the proposal
// names no method and no address. The rig's "planted at and beside rules" cannot find a route for such a rule.
const at = (s) => new Date(Date.UTC(2026, 0, 28, 23, 22, 0) + s * 1000).toISOString();
let invoiceFault = 0;
const answer = (side) => (p) => {
  if (p === '/ping') return { ok: true };
  if (p === '/orders/1') return { id: 1, total: 10, updated_at: at(side === 'c' ? 3 : 0) }; // differs between the copies: a clock
  if (p === '/invoices/1') return { id: 1, amount: 99, updated_at: at(-5000 + (side === 'c' ? invoiceFault : 0)) }; // identical in both copies
  return undefined;
};
const b = await serve(answer('b'));
const c = await serve(answer('c'));
const dir = project('work-06', b.url, c.url, { sources: '  - workflows: ./wf' });
mkdirSync(path.join(dir, 'wf'));
const workflow = (name, address) => `name: ${name}\nsteps:\n  - id: ping\n    name: Ping\n    request: GET /ping\n  - id: read\n    name: Read it back\n    request: GET ${address}\n`;
writeFileSync(path.join(dir, 'wf/orders.yaml'), workflow('Orders', '/orders/1'));
writeFileSync(path.join(dir, 'wf/invoices.yaml'), workflow('Invoices', '/invoices/1'));
const first = await compare(dir);
console.log(`identical copies, default: ${first.report.scenarios.map((s) => `${s.name}: ${verdict(s)}`).join(' | ')}`);
const suggestion = first.report.suggestions[0];
console.log(`proposal: ${JSON.stringify({ id: suggestion.rule.id, kind: suggestion.rule.kind, operation: suggestion.rule.operation, path: suggestion.rule.path, scenarios: suggestion.scenarios })}`);
check('the proposal\'s "operation" is a step name, with no method and no address', suggestion.rule.operation === 'Read it back');
const show = await parity(['rules', 'show', suggestion.rule.id], dir);
console.log(show.out.split('\n').filter((l) => /scope|evidence|changes/.test(l)).join('\n'));
await acceptAll(dir);
const withRule = await compare(dir);
console.log(`rule accepted: ${withRule.report.scenarios.map((s) => `${s.name}: ${verdict(s)}`).join(' | ')}`);
invoiceFault = 30; // a regression on another endpoint, in another workflow, that the evidence never covered
const faulted = await compare(dir);
const invoices = faulted.report.scenarios.find((s) => s.name === 'Invoices');
console.log(`candidate GET /invoices/1 updated_at moved by 30 s: exit ${faulted.exit}; Invoices: ${verdict(invoices)} ${JSON.stringify(differences(invoices))}; rules ${JSON.stringify(faulted.report.rules.map((r) => [r.operation, r.path, r.applied]))}`);
check('a rule proposed for the Orders workflow hides a change in the Invoices workflow (same step name, different endpoint)', invoices.outcome === 'unchanged' && invoices.equivalence === 'approved');
// What the rig would do with this rule (scripts/eval/acceptance.mjs:55-64, :320-329).
const [method, template] = suggestion.rule.operation.split(/\s+/, 2);
const routes = ['GET /ping', 'GET /orders/1', 'GET /invoices/1'];
const plain = template.split('?')[0];
const pattern = new RegExp(`^${plain.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\\{[^/]+?\\\}|\{\{[^/]+?\}\}|\{[^/]+?\}/g, '[^/]+')}$`);
const found = routes.filter((route) => { const [m, p] = route.split(' '); return m === method && (pattern.test(p) || p.endsWith(plain)); });
console.log(`acceptance.mjs routesOf(${JSON.stringify(suggestion.rule.operation)}) -> ${JSON.stringify(found)}: ${found.length} faults would be planted at or beside this rule`);
check('the rig plants nothing at or beside a rule whose operation is a step name', found.length === 0);
finish();
