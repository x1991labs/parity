// Finding (outside the secrets lens, found on the way; H1-adjacent / detection): where a declared
// natural key pairs the items of a list, the baseline's own replay is compared with its first
// answer THROUGH the baseline→candidate identifier map. A steady baseline therefore "differs
// from itself" at `$`, and (1) an identical list read is reported `inconclusive: nondeterministic`
// ("the baseline answers this request differently from one moment to the next"), (2) every real
// fault planted in such a list is marked `nondeterministic` and the scenario is inconclusive, not
// changed. With `execution.nondeterminism_check: off` the same runs are unchanged / changed.
// Exit 0 when reproduced, 1 when not.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-09`;

const users = (side) => [
  { id: side === 'b' ? 'usr_b_0001' : 'usr_c_9001', email: 'ada@corp.example', name: 'Ada', age: 36 },
  { id: side === 'b' ? 'usr_b_0002' : 'usr_c_9002', email: 'bob@corp.example', name: 'Bob', age: 41 },
  { id: side === 'b' ? 'usr_b_0003' : 'usr_c_9003', email: 'cyd@corp.example', name: 'Cyd', age: 29 },
];
// The rig's fault kinds, applied to the candidate's answer (scripts/eval/harness.mjs:54).
const faults = {
  none: (u) => u,
  value_change: (u) => u.map((x, i) => (i === 1 ? { ...x, name: `${x.name}x` } : x)),
  'value_change (number + 1)': (u) => u.map((x, i) => (i === 1 ? { ...x, age: x.age + 1 } : x)),
  null_field: (u) => u.map((x, i) => (i === 0 ? { ...x, name: null } : x)),
  drop_field: (u) => u.map((x, i) => (i === 0 ? { id: x.id, email: x.email, age: x.age } : x)),
  array_truncate: (u) => u.slice(0, 2),
  array_reorder: (u) => [u[2], u[0], u[1]],
};

function serve(body) {
  const sent = new Set();
  const server = createServer((req, res) => {
    const text = JSON.stringify(req.url.split('?')[0] === '/users' ? body : { error: 'not found' });
    sent.add(text);
    res.writeHead(req.url.split('?')[0] === '/users' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(text);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, sent, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}
function parity(args, cwd) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1' }; // CI is not passed on
  return new Promise((resolve) => {
    const child = spawn(PARITY, args, { cwd, env });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function once(fault, check) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const b = await serve(users('b'));
    const c = await serve(faults[fault](users('c')));
    const dir = path.join(WORK, `${fault.replace(/[^a-z_]+/g, '-')}-${check}`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - requests:\n      - { name: list, path: /users }\nidentity:\n  resources:\n    - { name: users, request: GET /users, key: [email] }\n${check === 'off' ? 'execution: { nondeterminism_check: off }\n' : ''}`);
    const run = await parity(['compare'], dir);
    const steady = b.sent.size === 1;
    await b.close();
    await c.close();
    // Other processes share this machine's loopback ports; a run that could not connect says nothing.
    if (/os error 49|could not connect|connection refused/.test(run.out)) { await sleep(10000); continue; }
    const scenario = JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8')).scenarios[0];
    return { steady, outcome: `${scenario.outcome}${scenario.reason_code ? `:${scenario.reason_code}` : ''}`, reason: scenario.reason ?? '', marks: scenario.steps.flatMap((s) => s.differences.map((d) => `${d.path} ${d.kind}${d.nondeterministic ? ' [nondeterministic]' : ''}`)) };
  }
  throw new Error('could not get a run through (no free local ports)');
}

let wrong = 0;
let steadyAlways = true;
console.log('fault planted in the candidate | default configuration | nondeterminism_check: off');
for (const fault of Object.keys(faults)) {
  const byDefault = await once(fault, 'auto');
  const off = await once(fault, 'off');
  steadyAlways &&= byDefault.steady;
  const expected = fault === 'none' ? 'unchanged' : 'changed';
  if (!byDefault.outcome.startsWith(expected) && off.outcome.startsWith(expected)) wrong += 1;
  console.log(`  ${fault.padEnd(26)} | ${byDefault.outcome.padEnd(30)} ${JSON.stringify(byDefault.marks)} | ${off.outcome}`);
  if (fault === 'none') console.log(`      reason given: ${byDefault.reason.slice(0, 140)}…`);
}
console.log(`\nthe baseline server sent one and the same body on every request of every run: ${steadyAlways}`);
console.log(`cases where the default configuration loses the right outcome and switching the check off restores it: ${wrong} of ${Object.keys(faults).length}`);
const reproduced = steadyAlways && wrong >= 2;
console.log(reproduced ? 'REPRODUCED: a steady baseline is called nondeterministic wherever a declared key pairs a list, and faults there become inconclusive' : 'not reproduced');
process.exit(reproduced ? 0 : 1);
