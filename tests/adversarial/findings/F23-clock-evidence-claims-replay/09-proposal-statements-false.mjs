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
// 09: what a proposal says about itself. The owner requires, for every proposed rule: the exact operation and
// path, the evidence, what is disregarded, what stays enforced, what it could conceal. Three statements are false.
const T = 1795951736;
// (a) "what stays enforced" for a clock rule on a number names a format the values are not in.
{
  const b = await serve((p) => (p === '/thing' ? { name: 'x', updated_at: T } : undefined));
  const c = await serve((p) => (p === '/thing' ? { name: 'x', updated_at: T + 3 } : undefined));
  const dir = project('work-09/a', b.url, c.url, { requests: ['/thing'] });
  const { report } = await compare(dir);
  const s = report.suggestions[0];
  console.log(`(a) proposal for ${JSON.stringify(s.example)} at ${s.rule.path}:`);
  console.log(`    report.suggestions[0].semantics: ${s.semantics}`);
  const show = await parity(['rules', 'show', s.rule.id], dir);
  console.log(show.out.split('\n').filter((l) => /^\s+(scope|sets aside|compares|evidence|could hide)/.test(l)).join('\n'));
  check('(a) the invariant stated for a rule on the number 1795951736 is "a valid RFC 3339 timestamp"', /valid RFC 3339 timestamp/.test(s.semantics) && /valid RFC 3339 timestamp/.test(show.out));
}
// (b) the evidence claims a repeated observation that was never made (default configuration, a POST).
{
  const mk = (skew) => serve((p, req) => (p === '/things' && req.method === 'POST' ? { id: 1, name: 'x', created_at: new Date(Date.now() + skew).toISOString() } : undefined));
  const [b, c] = [await mk(0), await mk(2500)];
  let asked = 0;
  servers[servers.length - 2].on('request', () => { asked += 1; });
  const dir = project('work-09/b', b.url, c.url, {});
  writeFileSync(path.join(dir, 'calls.yaml'), 'requests:\n  - { name: create, method: POST, path: /things, body: { name: x } }\n');
  const { report } = await compare(dir);
  const s = report.scenarios[0];
  console.log(`\n(b) POST /things answers with the time it handled the request. noise_check: ${s.noise_check}; the baseline was asked ${asked} time(s)`);
  console.log(`    evidence written into the proposal (and into parity.rules.yaml on accept): ${report.suggestions[0].rule.evidence}`);
  check('(b) evidence says "The baseline gives the same value every time it is asked ... not the time of the request" after asking once', asked === 1 && /gives the same value every time it is asked/.test(report.suggestions[0].rule.evidence) && s.noise_check === 'not_run_mutating');
}
// (c) "A rule is proposed for each" where none is, and none can be written.
{
  const cases = [
    ['a secret-named member', { name: 'x', api_key: 'sk_aaaaaaaaaaaaaaaa' }, { name: 'x', api_key: 'sk_bbbbbbbbbbbbbbbb' }, null],
    ['a member named `@timestamp`', { '@timestamp': '2026-01-28T23:22:26Z' }, { '@timestamp': '2026-01-28T23:22:29Z' }, "$['@timestamp']"],
    ['MongoDB extended JSON `{"createdAt": {"$date": ...}}`', { createdAt: { $date: '2026-01-28T23:22:26Z' } }, { createdAt: { $date: '2026-01-28T23:22:29Z' } }, "$.createdAt['$date']"],
    ['a list of times', { seen: ['2026-01-28T23:22:26Z', '2026-01-28T23:22:27Z'] }, { seen: ['2026-01-28T23:22:29Z', '2026-01-28T23:22:30Z'] }, '$.seen[*]'],
  ];
  let stuck = 0;
  let n = 0;
  console.log('');
  for (const [label, bb, cc, byHand] of cases) {
    const b = await serve((p) => (p === '/thing' ? bb : undefined));
    const c = await serve((p) => (p === '/thing' ? cc : undefined));
    const dir = project(`work-09/c${++n}`, b.url, c.url, { requests: ['/thing'] });
    const { report } = await compare(dir);
    const s = report.scenarios[0];
    let hand = '';
    if (byHand) {
      writeFileSync(path.join(dir, 'parity.rules.yaml'), `version: 1\nrules:\n  - { id: r-hand, kind: clock, operation: "GET /thing", path: ${JSON.stringify(byHand)}, seconds: 60 }\n`);
      const validate = await parity(['validate'], dir);
      hand = `; the rule written by hand at ${byHand}: validate exit ${validate.status}`;
      if (validate.status === 0) stuck -= 100;
    }
    console.log(`(c) ${label}: ${verdict(s)}; proposals: ${(report.suggestions ?? []).length}; reason ends: "...${(s.reason ?? '').slice(-52)}"${hand}`);
    if (s.reason_code === 'rule_needed' && (report.suggestions ?? []).length === 0 && /A rule is proposed for each/.test(s.reason)) stuck += 1;
  }
  check('(c) four scenarios say "A rule is proposed for each: `parity rules`" with nothing proposed; three of them cannot be given a rule by hand either', stuck === cases.length);
}
// (d) what the two commands a rule is accepted with print (the rig, and a person in a hurry, use only these).
{
  const b = await serve((p) => (p === '/thing' ? { name: 'x', updated_at: '2026-01-28T23:22:26Z' } : undefined));
  const c = await serve((p) => (p === '/thing' ? { name: 'x', updated_at: '2026-01-28T23:22:29Z' } : undefined));
  const dir = project('work-09/d', b.url, c.url, { requests: ['/thing'] });
  const { report } = await compare(dir);
  const list = await parity(['rules'], dir);
  const accept = await parity(['rules', 'accept', report.suggestions[0].rule.id], dir);
  const shown = (text) => ({ evidence: /recorded once|minute apart/.test(text), sets_aside: /sets aside|Two timestamps in the same format/.test(text), could_hide: /wrong by less than the allowance/.test(text), still_enforced: /Anything else is still a difference/.test(text) });
  console.log(`\n(d) \`parity rules\` prints for the proposal: ${list.out.split('\n').find((l) => l.includes(report.suggestions[0].rule.id))?.trim()}`);
  console.log(`    of the five required things it shows: ${JSON.stringify(shown(list.out))}`);
  console.log(`    \`parity rules accept <id>\` prints: ${accept.out.trim().split('\n').slice(0, 2).map((l) => l.trim()).join(' / ')}`);
  console.log(`    of the five required things it shows: ${JSON.stringify(shown(accept.out))}`);
  check('(d) a rule is accepted without the evidence, what it sets aside or what it could hide ever being printed (only `rules show` and the interactive review print them)', !shown(list.out).evidence && !shown(accept.out).evidence && !shown(accept.out).could_hide && !shown(accept.out).sets_aside);
}
finish();
