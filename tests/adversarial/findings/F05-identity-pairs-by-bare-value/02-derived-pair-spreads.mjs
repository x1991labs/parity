// Finding 1, continued: once a wrong pair is derived from one resource, it is applied to the
// whole run. It equates the two values wherever they face each other (members that are not
// named as identifiers, and inside longer strings), and it REWRITES the candidate's request
// for a hand-written address that names the baseline value, so the one route that would have
// shown the regression on its own is asked about a different resource in the candidate.
// Default configuration: no rule, no declared key, no mapping.
// Exit 0 = defect reproduced, 1 = not reproduced.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-02`;

function serve(answer, log) {
  const server = createServer((req, res) => {
    const url = req.url.split('?')[0];
    log.push(url);
    const body = answer(url);
    res.writeHead(body === undefined ? 404 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body === undefined ? { error: 'not found' } : body));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) })));
}

// One code base, one data set; `owners` is who owns task 1 and task 2.
const api = (owners) => (url) => {
  const tasks = [
    { id: 1, owner_id: owners[0], title: 'Write the report', done: false },
    { id: 2, owner_id: owners[1], title: 'Review the report', done: true },
  ];
  if (url === '/tasks') return tasks;
  let m = /^\/tasks\/(\d+)$/.exec(url);
  if (m) return tasks.find((t) => t.id === Number(m[1]));
  m = /^\/users\/([a-z0-9_]+)\/tasks$/.exec(url);
  if (m) return tasks.filter((t) => t.owner_id === m[1]).map((t) => ({ id: t.id, owner_id: t.owner_id, title: t.title }));
  // No member here is named as an identifier.
  if (url === '/audit/latest') return { actor: owners[0], note: `task 1 is assigned to ${owners[0]}`, entries: 14 };
  return undefined;
};

const dir = WORK;
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const [seenB, seenC] = [[], []];
const b = await serve(api(['usr_ada_0001', 'usr_bob_0002']), seenB);
// The regression: in the candidate task 1 belongs to another user.
const c = await serve(api(['usr_eve_0666', 'usr_bob_0002']), seenC);
const paths = ['/tasks', '/tasks/1', '/tasks/2', '/audit/latest', '/users/usr_ada_0001/tasks'];
writeFileSync(path.join(dir, 'calls.yaml'), `requests:\n${paths.map((p, i) => `  - { name: r${i}, path: "${p}" }`).join('\n')}\n`);
writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - requests: ./calls.yaml\n`);
const env = { ...process.env, NO_COLOR: '1' };
delete env.CI;
const out = await new Promise((resolve) => {
  const child = spawn(PARITY, ['compare', '--quiet'], { cwd: dir, env });
  let text = '';
  child.stdout.on('data', (d) => (text += d));
  child.stderr.on('data', (d) => (text += d));
  child.on('close', (code) => resolve({ code, text }));
});
await b.close();
await c.close();
const report = JSON.parse(readFileSync(path.join(dir, '.parity', 'report.json'), 'utf8'));
console.log('what the two environments answer (straight from the servers):');
for (const p of ['/audit/latest', '/users/usr_ada_0001/tasks']) {
  console.log(`  ${p}\n    baseline:  ${JSON.stringify(api(['usr_ada_0001', 'usr_bob_0002'])(p))}\n    candidate: ${JSON.stringify(api(['usr_eve_0666', 'usr_bob_0002'])(p))}`);
}
console.log(`\nparity compare: exit ${out.code}; rules in force ${(report.rules ?? []).length}; proposals ${(report.suggestions ?? []).length}`);
for (const s of report.scenarios) {
  const step = s.steps[0];
  console.log(`  ${s.name} ${paths[Number(s.name.slice(1))]}: ${s.outcome}${s.equivalence ? ` (${s.equivalence})` : ''}; differences ${step.differences.length}; candidate was sent ${new URL(step.candidate.request.url).pathname}${step.candidate.request.resolved?.length ? `  [rewritten: ${step.candidate.request.resolved.join(', ')}]` : ''}`);
}
console.log(`  mappings: ${(report.identity?.mappings ?? []).map((m) => `${m.baseline} -> ${m.candidate} [${m.evidence}; ${m.basis}]`).join('; ')}`);
console.log(`  candidate server saw /users/usr_ada_0001/tasks: ${seenC.includes('/users/usr_ada_0001/tasks')}; saw /users/usr_eve_0666/tasks: ${seenC.includes('/users/usr_eve_0666/tasks')}`);
const by = Object.fromEntries(report.scenarios.map((s) => [s.name, s.outcome]));
const auditConcealed = by.r3 === 'unchanged';
const rewrittenAndConcealed = by.r4 === 'unchanged' && seenC.includes('/users/usr_eve_0666/tasks');
console.log('\n── verdict ──');
console.log(`a value under a member NOT named as an identifier, and inside a sentence, on another route: ${auditConcealed ? 'CONCEALED' : 'reported'}`);
console.log(`the hand-written request for Ada's tasks was sent to the candidate for Eve, and matched:   ${rewrittenAndConcealed ? 'CONCEALED' : 'reported'}`);
console.log(`whole run: ${report.summary.unchanged} of ${report.summary.total} unchanged, exit code ${out.code}`);
process.exit(auditConcealed && rewrittenAndConcealed && out.code === 0 ? 0 : 1);
