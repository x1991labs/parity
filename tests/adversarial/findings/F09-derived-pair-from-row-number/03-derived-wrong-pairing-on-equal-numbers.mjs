// Finding 2 (H3): a resource is taken as "already established as the same one in both
// environments" when its primary identifier is merely EQUAL on both sides, bare numbers
// included (identity.rs:1305-1308), although the engine's own rule is that an equal row number
// is not evidence of the same resource (identity.rs:1099-1100, 378-380). Two installations
// that number their rows independently (the same people, created in a different order) get
// each person's uuid paired with ANOTHER person's uuid, as "derived" evidence, automatically.
// Default configuration. Exit 0 = wrong pairs reported as established, 1 = not reproduced.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-03`;

function serve(answer) {
  const server = createServer((req, res) => {
    const body = answer(req.url.split('?')[0]);
    res.writeHead(body === undefined ? 404 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body === undefined ? { error: 'not found' } : body));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) })));
}

// The same two people in both installations. Each installation generated its own uuids, and
// numbered its rows in the order it happened to create them.
const A = { ada: '0b0e7c1f-1111-4a6b-9c1d-0000000000a1', bob: '0b0e7c1f-1111-4a6b-9c1d-0000000000b2' };
const B = { ada: '9f8e7d6c-2222-4a6b-9c1d-0000000000a1', bob: '9f8e7d6c-2222-4a6b-9c1d-0000000000b2' };
const baselineMembers = [{ id: 1, user_id: A.ada, role: 'admin' }, { id: 2, user_id: A.bob, role: 'viewer' }];
// In the candidate row 1 is Bob and row 2 is Ada: Bob is the admin there.
const candidateMembers = [{ id: 1, user_id: B.bob, role: 'admin' }, { id: 2, user_id: B.ada, role: 'viewer' }];
const api = (members) => (url) => {
  if (url === '/members') return members;
  const m = /^\/members\/(\d+)$/.exec(url);
  if (m) return members.find((x) => x.id === Number(m[1]));
  return undefined;
};

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
const b = await serve(api(baselineMembers));
const c = await serve(api(candidateMembers));
const paths = ['/members', '/members/1', '/members/2'];
writeFileSync(path.join(WORK, 'calls.yaml'), `requests:\n${paths.map((p, i) => `  - { name: r${i}, path: "${p}" }`).join('\n')}\n`);
writeFileSync(path.join(WORK, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - requests: ./calls.yaml\n`);
const env = { ...process.env, NO_COLOR: '1' };
delete env.CI;
const out = await new Promise((resolve) => {
  const child = spawn(PARITY, ['compare', '--quiet'], { cwd: WORK, env });
  let text = '';
  child.stdout.on('data', (d) => (text += d));
  child.stderr.on('data', (d) => (text += d));
  child.on('close', (code) => resolve({ code, text }));
});
await b.close();
await c.close();
const report = JSON.parse(readFileSync(path.join(WORK, '.parity', 'report.json'), 'utf8'));
const truth = new Map([[A.ada, B.ada], [A.bob, B.bob]]); // what the rig would know from the people themselves
const who = (uuid) => Object.entries({ ...Object.fromEntries(Object.entries(A).map(([k, v]) => [v, `baseline ${k}`])), ...Object.fromEntries(Object.entries(B).map(([k, v]) => [v, `candidate ${k}`])) }).find(([v]) => v === uuid)?.[1];
const mappings = (report.identity?.mappings ?? []).filter((m) => m.evidence !== 'variable');
let wrong = 0;
console.log(`parity compare: exit ${out.code}; identity.environments=${report.identity?.environments}; rules in force ${(report.rules ?? []).length}`);
for (const m of mappings) {
  const judged = truth.has(m.baseline);
  const ok = truth.get(m.baseline) === m.candidate;
  if (judged && !ok) wrong += 1;
  console.log(`  pair [${m.evidence}, applied ${m.applied}]: ${who(m.baseline)} -> ${who(m.candidate)}  ${judged ? (ok ? 'correct' : 'WRONG') : 'not judged'}`);
}
console.log(`  outcomes: ${report.scenarios.map((s) => `${s.name}=${s.outcome}${s.equivalence ? `(${s.equivalence})` : ''}`).join(', ')}`);
console.log(`  proposals: ${(report.suggestions ?? []).length}; identity.proposals: ${(report.identity?.proposals ?? []).length}; conflicts: ${(report.identity?.conflicts ?? []).length}`);
console.log('\n── verdict ──');
console.log(`pairs that contradict who the people are: ${wrong} of ${mappings.length} (the acceptance rig counts each as a wrong pair, H3)`);
console.log(`"Bob is the admin in the candidate, Ada in the baseline" reported as: ${report.scenarios.every((s) => s.outcome === 'unchanged') ? 'unchanged in every scenario' : 'not unchanged'}`);
process.exit(wrong > 0 ? 0 : 1);
