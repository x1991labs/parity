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
// 16: a natural key is proposed for a list wherever it is in the answer (`$.included.users`), but the proposal
// and the rule record no path. Once accepted, the key is applied to the FIRST list of the answer only. For any
// other list the accepted rule pairs nothing, the scenario stays unresolved, and where two keys were accepted
// for one request the inert one is credited with the other's pairs.
const U = (n, side) => `${side === 'b' ? '0b0e7c1f' : '9a1d2e3f'}-1111-4a6b-9c1d-00000000000${n}`;
const P = (n, side, own) => (own ? `${side === 'b' ? 'aaaa0000' : 'bbbb0000'}-2222-4a6b-9c1d-00000000000${n}` : `33333333-2222-4a6b-9c1d-00000000000${n}`);
const body = (side, own) => ({
  items: [1, 2].map((n) => ({ id: P(n, side, own), name: `project ${n}` })),
  included: { users: [1, 2, 3].map((n) => ({ id: U(n, side), email: `${['ada', 'bob', 'cy'][n - 1]}@example.test` })) },
});
for (const own of [false, true]) {
  const b = await serve((p) => (p === '/projects' ? body('b', own) : undefined));
  const c = await serve((p) => (p === '/projects' ? body('c', own) : undefined));
  const dir = project(`work-16/${own ? 'two-lists' : 'nested-only'}`, b.url, c.url, { requests: ['/projects'] });
  const first = await compare(dir);
  console.log(`\n== ${own ? 'both lists hold identifiers of their own' : 'only the nested list `$.included.users` holds identifiers of its own'}`);
  console.log(`default: ${verdict(first.report.scenarios[0])} ${JSON.stringify(differences(first.report.scenarios[0]))}`);
  for (const s of first.report.suggestions ?? []) console.log(`proposal ${s.rule.id}: kind ${s.rule.kind}, operation ${JSON.stringify(s.rule.operation)}, path ${JSON.stringify(s.rule.path ?? '')}, resource ${s.rule.resource}, key ${s.rule.key}; evidence: ${s.rule.evidence}`);
  const emailRule = (first.report.suggestions ?? []).find((s) => s.rule.key.includes('email'));
  await acceptAll(dir);
  const after = await compare(dir);
  const s = after.report.scenarios[0];
  console.log(`accepted: ${verdict(s)} ${JSON.stringify(differences(s))}`);
  console.log(`pairs made: ${(after.report.identity?.mappings ?? []).map((m) => m.label).join(', ') || 'none'}`);
  console.log(`report.rules: ${JSON.stringify(after.report.rules.map((r) => ({ id: r.id, applied: r.applied })))}; warnings: ${JSON.stringify((after.report.policy?.warnings ?? []).filter((w) => /decided nothing/.test(w)))}`);
  const usersStillUnresolved = differences(s).some((d) => d.includes('$.included.users') && d.includes('identity'));
  const pairedUsers = (after.report.identity?.mappings ?? []).filter((m) => /email/.test(m.label)).length;
  check(`the accepted \`email\` key pairs no user and \`$.included.users\` stays unresolved (${own ? 'two lists' : 'nested list only'})`, Boolean(emailRule) && !emailRule.rule.path && pairedUsers === 0 && usersStillUnresolved);
  if (own) check('the inert rule is reported as having decided values (credited with the other rule\'s pairs)', after.report.rules.find((r) => r.id === emailRule.rule.id).applied > 0);
  b.close(); c.close();
}
finish();
