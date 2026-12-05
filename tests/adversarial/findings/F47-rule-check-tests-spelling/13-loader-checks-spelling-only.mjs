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
// 13: the loader's check is on the spelling of the path only, and only on `rules:`.
//  (a) an entry under `rejected:` is not checked, and `parity rules accept` promotes it into `rules:` unchecked;
//      the file then fails to load and `parity rules remove` cannot repair it.
//  (b) a value rule naming a member that holds an object or a list loads (and settles nothing);
//      one with wildcards in the middle loads and applies to every member it matches.
const B = { data: { when: '2026-01-28T23:22:26Z', inner: { when: '2026-01-28T23:22:26Z' } }, meta: { when: '2026-01-28T23:22:26Z' }, items: [{ v: 1 }] };
const C = { data: { when: '2026-01-28T23:22:30Z', inner: { when: '2026-01-28T23:22:31Z' } }, meta: { when: '2026-01-28T23:22:32Z' }, items: [{ v: 1 }] };
const b = await serve((p) => (p === '/thing' ? B : undefined));
const c = await serve((p) => (p === '/thing' ? C : undefined));
// (a)
const dir = project('work-13/a', b.url, c.url, { requests: ['/thing'], rules: 'version: 1\nrules: []\nrejected:\n  - { id: r-broad, kind: clock, operation: "GET /thing", path: "$", seconds: 60 }\n' });
const v0 = await parity(['validate'], dir);
const accept = await parity(['rules', 'accept', 'r-broad'], dir);
const v1 = await parity(['validate'], dir);
const remove = await parity(['rules', 'remove', 'r-broad'], dir);
const list = await parity(['rules'], dir);
console.log(`(a) a clock rule at \`$\` under \`rejected:\`: validate exit ${v0.status}`);
console.log(`    parity rules accept r-broad: exit ${accept.status}: ${accept.out.trim().split('\n')[0].trim()}`);
console.log(`    parity.rules.yaml now: ${readFileSync(path.join(dir, 'parity.rules.yaml'), 'utf8').split('\n').filter((l) => /^rules|^- id|path:/.test(l)).join(' ')}`);
console.log(`    parity validate: exit ${v1.status}: ${v1.out.trim().split('\n')[0].slice(0, 150)}`);
console.log(`    parity rules remove r-broad: exit ${remove.status}; parity rules: exit ${list.status}`);
check('(a) `rules accept` writes a whole-answer rule taken from `rejected:` without checking it', v0.status === 0 && accept.status === 0 && v1.status === 3);
check('(a) after that no command can repair the file: `rules remove` and `rules` fail on it', remove.status === 3 && list.status === 3);
// (b)
const tried = {};
for (const p of ['$.data', '$.items', '$.*.when', '$[*].when', '$.*.*.when', "$.data['when']"]) {
  const d = project(`work-13/b${Object.keys(tried).length}`, b.url, c.url, { requests: ['/thing'], rules: `version: 1\nrules:\n  - { id: r-x, kind: clock, operation: "GET /thing", path: ${JSON.stringify(p)}, seconds: 60 }\n` });
  const v = await parity(['validate'], d);
  let line = `(b) clock at ${p}: validate exit ${v.status}`;
  if (v.status === 0) {
    const run = await compare(d);
    const left = differences(run.report.scenarios[0]).map((x) => x.split(' ')[1]);
    line += `; applied ${run.report.rules[0].applied}; still reported: ${left.join(', ')}`;
    tried[p] = { loaded: true, applied: run.report.rules[0].applied };
  } else {
    line += `: ${v.out.split('\n').find((l) => /error/.test(l))?.trim().slice(0, 170)}`;
    tried[p] = { loaded: false };
  }
  console.log(line);
}
check('(b) rules naming a member that holds an object (`$.data`) or a list (`$.items`) are not refused at load', tried['$.data'].loaded && tried['$.items'].loaded);
check('(b) `$.*.when` / `$[*].when` load and settle the time of every top-level object (2 values from one rule)', tried['$.*.when'].applied === 2 && tried['$[*].when'].applied === 2);
check("(b) the single member `$.data['when']` is refused as \"a whole answer, an object or every element of a list\"", tried["$.data['when']"].loaded === false);
finish();
