#!/usr/bin/env node
// H4 and "an infrastructure failure is never a behavioural result": what the run learns about
// identity before comparing comes from one read of each list (runner.rs:954-967). When that
// one read fails (a 503, a timeout, a 429), `fetch_pair` returns nothing (runner.rs:973-991),
// the list is simply not observed, nothing is retried and nothing is said: `problems` is
// written only for lists declared under `identity.resources` (runner.rs:916-919).
//
// Everything that rests on that observation then comes out differently:
//   * round 2 item 4: a request written with the baseline's identifier is no longer recognised
//     as such (identity.rs:677), so it is sent to the candidate as written and the candidate's
//     404 is reported as a CHANGE (the exact false change item 4 was written to remove);
//   * the list itself is compared by position, so every identifier and every member of two
//     different resources is a CHANGE, where the undisturbed run says "identity unresolved".
//
// Two static servers, each with its own identifiers for the same three users. In every third
// run the baseline answers 503 to exactly one request: its second `GET /users` of the run
// (the first is the credential check, the second is the identity read). Every other request
// of every run is answered normally.
//
// Exit 0: the same scenario is `changed` in the disturbed runs and something else otherwise,
// and the disturbed report carries no warning or problem naming the failed read.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-11`;
const RUNS = Number(process.argv[2] ?? 30);

const users = (p) => [
  { id: `${p}1c2d3e4-0000-4000-8000-00000000000a`, email: 'ada@example.test', name: 'Ada' },
  { id: `${p}1c2d3e4-0000-4000-8000-00000000000b`, email: 'bob@example.test', name: 'Bob' },
  { id: `${p}1c2d3e4-0000-4000-8000-00000000000c`, email: 'cy@example.test', name: 'Cy' },
];
function serve(list, state) {
  const server = createServer((req, res) => {
    const url = req.url.split('?')[0];
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url === '/users') {
      state.listReads = (state.listReads ?? 0) + 1;
      if (state.failOn === state.listReads) { state.failed = (state.failed ?? 0) + 1; return send(503, { error: 'try again' }); }
      return send(200, list);
    }
    const one = list.find((u) => url === `/users/${u.id}`);
    return one ? send(200, one) : send(404, { error: 'no such user' });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections?.(); server.close(); } })));
}
function parity(argv, cwd) {
  const env = { ...process.env, NO_COLOR: '1' };
  delete env.CI;
  return new Promise((resolve) => {
    const child = spawn(PARITY, argv, { cwd, env });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
const stateB = {};
const b = await serve(users('b'), stateB);
const c = await serve(users('c'), {});
writeFileSync(path.join(WORK, 'calls.yaml'), `requests:\n  - { name: all users, path: /users }\n  - { name: Ada by the baseline's identifier, path: /users/${users('b')[0].id} }\n`);
writeFileSync(path.join(WORK, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - requests: ./calls.yaml\n`);

const variants = {};
const names = {};
const rows = [];
let silent = 0;
let disturbedRuns = 0;
for (let i = 0; i < RUNS; i++) {
  const disturbed = i % 3 === 2;
  stateB.listReads = 0;
  stateB.failed = 0;
  stateB.failOn = disturbed ? 2 : -1;
  const run = await parity(['compare', '--quiet', '-o', 'report.json'], WORK);
  const report = JSON.parse(readFileSync(path.join(WORK, 'report.json'), 'utf8'));
  const outcomes = report.scenarios.map((s) => { const o = `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`; (variants[s.id] ??= {})[o] = (variants[s.id][o] ?? 0) + 1; names[s.id] = s.name; return o; });
  const said = [...(report.policy?.warnings ?? []), ...(report.identity?.problems ?? [])].filter((w) => /users|503|could not|not answered|failed/i.test(w));
  if (disturbed) { disturbedRuns++; if (stateB.failed === 1 && said.length === 0) silent++; }
  if (i < 6) rows.push(`run ${i + 1}${disturbed ? ' (one 503)' : '          '}: exit ${run.code}; ${outcomes.join(' | ')}; errors ${report.summary.errors}; identity: ${report.identity ? `${report.identity.environments} (${report.identity.basis.slice(0, 70)})` : 'none'}; said about the failed read: ${said.length ? JSON.stringify(said) : 'nothing'}`);
}
b.close();
c.close();
console.log(`binary: ${PARITY}; ${RUNS} runs, every third with one 503 on the identity read of GET /users`);
console.log(rows.join('\n'));
let flipped = false;
for (const [id, counts] of Object.entries(variants)) {
  const set = Object.keys(counts);
  const h4 = set.filter((o) => o !== 'inconclusive:nondeterministic').length > 1;
  console.log(`${names[id]}: ${Object.entries(counts).map(([o, n]) => `${n}x ${o}`).join(', ')}${h4 ? '   <- UNSTABLE as the rig counts' : ''}`);
  if (h4 && set.some((o) => o.startsWith('changed'))) flipped = true;
}
console.log(`disturbed runs whose report says nothing about the failed read: ${silent} of ${disturbedRuns}`);
process.exit(flipped && silent === disturbedRuns ? 0 : 1);
