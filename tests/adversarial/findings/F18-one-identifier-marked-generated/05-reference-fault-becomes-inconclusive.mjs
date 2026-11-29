// Finding 4: in environments that SHARE identifiers, a wrong value in a string member named as
// an identifier (owner_id, team_id, uuid, …) on a resource whose primary identifier is the same
// on both sides is no longer a change. Seen in one request source it is filed under "generated
// per environment" (identity.rs:1357-1361) and every comparison that involves the value becomes
// "unresolved" (identity.rs:596-599, :619-621): the scenario is inconclusive and the exit code is 0.
// A request that names the baseline value in its address is then not sent at all (identity.rs:677).
// These are the rig's swap_reference / fresh_identifier / value_change faults on one route.
// Exit 0 = reproduced (not reported as changed), 1 = not reproduced.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { proxy } from '../../../../scripts/eval/harness.mjs';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-05`;

function serve(answer) {
  const server = createServer((req, res) => {
    const body = answer(req.url.split('?')[0]);
    res.writeHead(body === undefined ? 404 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body === undefined ? { error: 'not found' } : body));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}
function compare(dir) {
  const env = { ...process.env, NO_COLOR: '1' };
  delete env.CI;
  return new Promise((resolve) => {
    const child = spawn(PARITY, ['compare', '--quiet'], { cwd: dir, env });
    let text = '';
    child.stdout.on('data', (d) => (text += d));
    child.stderr.on('data', (d) => (text += d));
    child.on('close', (code) => resolve({ code, text, report: JSON.parse(readFileSync(path.join(dir, '.parity', 'report.json'), 'utf8')) }));
  });
}
// Identical data in both environments: a restored copy.
const tasks = [
  { id: 1, owner_id: 'usr_ada_0001', team_id: 'team_alpha', title: 'Write the report', done: false, updated: 1795951736 },
  { id: 2, owner_id: 'usr_bob_0002', team_id: 'team_beta', title: 'Review the report', done: true, updated: 1795951999 },
];
const api = (url) => {
  if (url === '/tasks') return tasks;
  let m = /^\/tasks\/(\d+)$/.exec(url);
  if (m) return tasks.find((t) => t.id === Number(m[1]));
  m = /^\/users\/([a-z0-9_]+)\/tasks$/.exec(url);
  if (m) return tasks.filter((t) => t.owner_id === m[1]).map((t) => ({ title: t.title, done: t.done }));
  return undefined;
};
const PATHS = ['/tasks', '/tasks/1', '/tasks/2', '/users/usr_ada_0001/tasks'];
const pathOf = (url) => new URL(url ?? 'http://x/').pathname;
const made = (scenario, route) => scenario.steps.some((step) => [step.candidate, step.baseline].some((side) => side?.request && `${side.request.method} ${pathOf(side.request.url)}` === route));

const b = await serve(api);
const c = await serve(api);
const state = { seen: new Map() };
const pb = await proxy(b.url, {});
const pc = await proxy(c.url, state);
const results = [];
for (const [label, extra] of [['default configuration', ''], ['control: identity.mode off', 'identity:\n  mode: off\n']]) {
  const dir = path.join(WORK, label.startsWith('default') ? 'default' : 'identity-off');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'calls.yaml'), `requests:\n${PATHS.map((p, i) => `  - { name: r${i}, path: "${p}" }`).join('\n')}\n`);
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${pb.url}" }\n  candidate: { url: "${pc.url}" }\nsources:\n  - requests: ./calls.yaml\n${extra}`);
  state.fault = null;
  const identical = await compare(dir);
  console.log(`\n== ${label}`);
  console.log(`   identical copies: exit ${identical.code}; ${identical.report.scenarios.map((s) => `${s.name}=${s.outcome}`).join(' ')}; identity.environments=${identical.report.identity?.environments}`);
  // The rig's three kinds that act on an identifier's value, on the one route GET /tasks.
  for (const fault of [
    { route: 'GET /tasks', kind: 'swap_reference', leaf: 1 },   // $[0].owner_id := another identifier of the same answer
    { route: 'GET /tasks', kind: 'fresh_identifier', leaf: 1 }, // $[0].owner_id := an identifier that exists nowhere
    { route: 'GET /tasks', kind: 'fresh_identifier', leaf: 2 }, // $[0].team_id
  ]) {
    state.fault = fault; state.applied = 0; state.appliedPath = undefined;
    const { code, report } = await compare(dir);
    const involved = report.scenarios.filter((s) => made(s, fault.route));
    const verdict = involved.some((s) => s.outcome === 'changed') ? 'detected' : involved.some((s) => s.outcome === 'inconclusive') ? 'inconclusive' : 'concealed';
    const d = involved.flatMap((s) => s.steps.flatMap((t) => t.differences.map((x) => `${x.path} ${JSON.stringify(x.baseline)}/${JSON.stringify(x.candidate)}${x.unsettled ? ` unsettled:${x.unsettled}` : ''}`)));
    const others = report.scenarios.filter((s) => !made(s, fault.route) && s.outcome !== 'unchanged').map((s) => `${PATHS[Number(s.name.slice(1))]}=${s.outcome}:${s.reason_code}${s.steps[0]?.candidate?.response ? '' : ' (not sent)'}`);
    console.log(`   ${fault.kind} at ${state.appliedPath}: exit ${code}; rig verdict ${verdict.toUpperCase()}; ${d.join(' | ')}${others.length ? `; also ${others.join(', ')}` : ''}`);
    results.push({ label, verdict, code });
  }
}
// Also new since engine-freeze-1 (item 2): the rig's value_change on a number under a member
// named as a time (value + 1) is "two clocks a moment apart": inconclusive, in the default configuration.
{
  const dir = path.join(WORK, 'default');
  state.fault = { route: 'GET /tasks/1', kind: 'value_change', leaf: 5 }; state.applied = 0; state.appliedPath = undefined;
  const { code, report } = await compare(dir);
  const s = report.scenarios.find((x) => made(x, 'GET /tasks/1'));
  console.log(`\n== default configuration, value_change at ${state.appliedPath} (1795951736 → 1795951737): exit ${code}; ${s.outcome}${s.reason_code ? ':' + s.reason_code : ''}`);
}
state.fault = null;
await pb.close(); await pc.close(); await b.close(); await c.close();
const lost = results.filter((r) => r.label.startsWith('default') && r.verdict !== 'detected').length;
const control = results.filter((r) => !r.label.startsWith('default') && r.verdict === 'detected').length;
console.log('\n── verdict ──');
console.log(`default configuration: ${lost} of 3 reference faults NOT reported as a change (exit codes ${results.filter((r) => r.label.startsWith('default')).map((r) => r.code).join(', ')})`);
console.log(`with identity off:     ${control} of 3 reported as a change`);
process.exit(lost > 0 && control === 3 ? 0 : 1);
