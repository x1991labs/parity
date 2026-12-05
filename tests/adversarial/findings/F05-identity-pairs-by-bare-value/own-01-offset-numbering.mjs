// Independent check of F05, written during verification. Loopback only.
//
// Shape: an application with auto-increment integer identifiers. The two installations hold
// the same users, but the candidate numbered them one higher (its first row went to a bootstrap
// account that was deleted). Boards and cards carry the SAME identifiers and contents on both
// sides, and the boards differ from one another (as real boards do).
//
// Flow, as scripts/eval/acceptance.mjs does it: default run, accept what was proposed and
// nothing else, run again; then one fault at a time in the candidate's answers.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-01`;

const people = ['ada', 'bob', 'cy'];
const boards = [
  { id: 1, title: 'Roadmap', columns: ['now', 'next', 'later'], archived: false },
  { id: 2, title: 'Archive', columns: ['done'], archived: true },
  { id: 3, title: 'Hiring', columns: ['applied', 'interview', 'offer'], archived: false },
];
function serve(offset, state) {
  const log = [];
  const users = people.map((name, i) => ({ id: i + 1 + offset, email: `${name}@example.test`, name }));
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    req.resume();
    req.on('end', () => {
      log.push(`${req.method} ${req.url}`);
      const p = url.pathname;
      let out;
      let m;
      if (p === '/users') out = users;
      else if ((m = /^\/users\/(\d+)$/.exec(p))) out = users.find((u) => String(u.id) === m[1]);
      else if (p === '/boards') out = boards;
      else if ((m = /^\/boards\/(\d+)$/.exec(p))) {
        const board = boards.find((b) => String(b.id) === m[1]);
        if (board && req.method === 'DELETE') out = { deleted: board.id };
        else if (board) out = state.fault === 'board-1-title' && board.id === 1 ? { ...board, title: 'Roadmapx' } : board;
      } else if (p === '/cards/10') {
        // The card sits on board 1 and belongs to ada. `board_id + 1` is the rig's `value_change`.
        out = { id: 10, title: 'Ship it', board_id: state.fault === 'card-board-plus-one' ? 2 : 1, owner_id: users[0].id };
      }
      res.writeHead(out === undefined ? 404 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out === undefined ? { error: 'not found' } : out));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, log, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}
function parity(argv) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1' }; // CI is not passed on
  return new Promise((resolve) => {
    const child = spawn(PARITY, argv, { cwd: WORK, env });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function compare() {
  for (let attempt = 0; ; attempt++) {
    rmSync(path.join(WORK, '.parity', 'report.json'), { force: true });
    const run = await parity(['compare', '--quiet']);
    let report = null;
    try { report = JSON.parse(readFileSync(path.join(WORK, '.parity', 'report.json'), 'utf8')); } catch {}
    const starved = !report || /os error 49|assign requested address|could not connect/.test(run.out + JSON.stringify(report));
    if (!starved || attempt > 20) return { ...run, report };
    await sleep(4000);
  }
}

const stateB = { fault: null };
const [b, c] = [await serve(0, { fault: null }), await serve(1, stateB)];
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
writeFileSync(path.join(WORK, 'calls.yaml'), `requests:
  - { name: users, path: /users }
  - { name: user 1, path: /users/1 }
  - { name: boards, path: /boards }
  - { name: board 1, path: /boards/1 }
  - { name: card 10, path: /cards/10 }
  - { name: delete board 2, method: DELETE, path: /boards/2 }
`);
writeFileSync(path.join(WORK, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - requests: ./calls.yaml\n`);

const line = (s) => {
  const st = s.steps[0];
  const asked = (side) => (st[side]?.request ? `${st[side].request.method} ${new URL(st[side].request.url).pathname}` : 'not sent');
  return `${s.name.padEnd(15)} ${`${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}${s.equivalence ? ` (${s.equivalence})` : ''}`.padEnd(34)} baseline ${asked('baseline').padEnd(18)} candidate ${asked('candidate').padEnd(18)} diffs ${JSON.stringify((st.differences ?? []).map((d) => d.path))}`;
};
const show = (label, run) => {
  console.log(`\n== ${label} (exit ${run.code})`);
  for (const s of run.report.scenarios) console.log('  ', line(s));
  console.log('   pairs:', JSON.stringify((run.report.identity?.mappings ?? []).map((m) => [m.baseline, m.candidate, m.evidence, m.label, m.applied])));
};
const of = (run, name) => run.report.scenarios.find((s) => s.name === name);

const d0 = await compare();
show('default, identical behaviour', d0);
stateB.fault = 'card-board-plus-one';
const d1 = await compare();
show('default, FAULT: the candidate answers board_id 2 for card 10 (rig value_change, +1)', d1);
stateB.fault = null;

const ids = (d0.report.suggestions ?? []).map((s) => s.rule.id);
console.log('\nproposed:', JSON.stringify((d0.report.suggestions ?? []).map((s) => [s.rule.id, s.rule.kind, s.rule.operation, s.rule.key])));
const accept = await parity(['rules', 'accept', ...ids]);
console.log(`$ parity rules accept ${ids.join(' ')} -> exit ${accept.code}`);

c.log.length = 0;
const r0 = await compare();
show('rules accepted, identical behaviour', r0);
const deletes = c.log.filter((l) => l.startsWith('DELETE'));
console.log('   candidate received (DELETE):', JSON.stringify(deletes));
console.log('   candidate request.resolved for `board 1`:', JSON.stringify(of(r0, 'board 1').steps[0].candidate.request.resolved ?? []));

stateB.fault = 'card-board-plus-one';
c.log.length = 0;
const r1 = await compare();
show('rules accepted, FAULT: board_id 2 for card 10 in the candidate', r1);
const cardFaultServed = c.log.filter((l) => l === 'GET /cards/10').length;

stateB.fault = 'board-1-title';
c.log.length = 0;
const r2 = await compare();
show('rules accepted, FAULT: the candidate\'s board 1 has another title', r2);
const boardFaultServed = c.log.filter((l) => l === 'GET /boards/1').length;
stateB.fault = null;
await Promise.all([b.close(), c.close()]);

const checks = [
  ['a natural key for users, and nothing else, was proposed', (d0.report.suggestions ?? []).length === 1 && d0.report.suggestions[0].rule.kind === 'natural_key' && d0.report.suggestions[0].rule.operation === 'GET /users'],
  ['control: /users/1 is sent to the candidate as /users/2 and is unchanged', of(r0, 'user 1').outcome === 'unchanged' && new URL(of(r0, 'user 1').steps[0].candidate.request.url).pathname === '/users/2'],
  ['GET /boards/1 is sent to the candidate as /boards/2 (boards are numbered alike on both sides)', new URL(of(r0, 'board 1').steps[0].candidate.request.url).pathname === '/boards/2'],
  ['identical boards are therefore reported changed after accepting the proposal (S2)', of(d0, 'board 1').outcome === 'unchanged' && of(r0, 'board 1').outcome === 'changed'],
  ['DELETE /boards/2 reached the candidate as DELETE /boards/3: a write on a resource the scenario never named', deletes.includes('DELETE /boards/3') && !deletes.includes('DELETE /boards/2')],
  ['the +1 fault on card 10\'s board_id is reported in the default configuration', of(d1, 'card 10').outcome === 'changed' && of(d1, 'card 10').steps[0].differences.some((x) => x.path === '$.board_id')],
  ['the same fault is unchanged (verified) once the users key is accepted (H1, with rules); the candidate served it', of(r1, 'card 10').outcome === 'unchanged' && of(r1, 'card 10').equivalence === 'verified' && cardFaultServed > 0],
  ['a fault in the candidate\'s board 1 changes nothing in the report once the key is accepted (masked): same outcome, same differences', boardFaultServed > 0 && JSON.stringify(of(r2, 'board 1').steps[0].differences.map((x) => [x.path, x.baseline, x.candidate])) === JSON.stringify(of(r0, 'board 1').steps[0].differences.map((x) => [x.path, x.baseline, x.candidate]))],
];
console.log('');
for (const [label, ok] of checks) console.log(`${ok ? 'OBSERVED    ' : 'NOT OBSERVED'} ${label}`);
process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
