#!/usr/bin/env node
// The nondeterminism replay compares the baseline's first answer with the baseline's second
// answer under rules that carry the identity map (runner.rs:2861 and :3014). The map says
// "baseline identifier X is candidate identifier Y", and a list of paired resources is aligned
// by looking each baseline identifier up under its CANDIDATE counterpart (diff.rs:1125-1134).
// In a baseline-against-baseline comparison nothing is found under the candidate's
// identifiers, so two or more paired resources end as "identifiers differ and could not be
// paired" at the list itself (diff.rs:1171-1182). That self-difference sits above every member
// of the list, so `explains` (runner.rs:2930-2944) marks every real difference below it as
// "also varies between two baseline runs".
//
// Consequences, with a natural key declared (by hand, or by accepting the proposed rule):
//   A. two identical lists of paired resources: inconclusive:nondeterministic, not unchanged;
//   B. a real change inside a paired resource:  inconclusive:nondeterministic, not changed;
//   C. the same with `execution.nondeterminism_check: off` (how the engine's own identity
//      tests run, tests/identity.rs:224): unchanged and changed, as they should be.
// Each server serves one fixed document, and the script counts the distinct answers it gave.
//
// Exit 0: A or B is reported as varying although the baseline served one answer. Exit 1: not.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-07`;

const users = (prefix, role) => [
  { id: `usr_${prefix}91c20de44a1`, email: 'ada@example.test', name: 'Ada', role: 'admin' },
  { id: `usr_${prefix}91c20de44a2`, email: 'bob@example.test', name: 'Bob', role },
  { id: `usr_${prefix}91c20de44a3`, email: 'cy@example.test', name: 'Cy', role: 'viewer' },
];
function serve(document, answers) {
  const server = createServer((req, res) => {
    const found = req.url.split('?')[0] === '/users';
    const text = JSON.stringify(found ? document : { error: 'not found' });
    if (found) answers.add(createHash('sha256').update(text).digest('hex').slice(0, 12));
    res.writeHead(found ? 200 : 404, { 'content-type': 'application/json' });
    res.end(text);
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
console.log(`binary: ${PARITY}`);
const results = {};
async function scenario(name, candidateRole, { declare, replay }) {
  const dir = path.join(WORK, name);
  mkdirSync(dir, { recursive: true });
  const answers = { b: new Set(), c: new Set() };
  const b = await serve(users('b7f3a', 'editor'), answers.b);
  const c = await serve(users('c05d7', candidateRole), answers.c);
  writeFileSync(path.join(dir, 'calls.yaml'), 'requests:\n  - { name: users, path: /users }\n');
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1
environments:
  baseline: { url: "${b.url}" }
  candidate: { url: "${c.url}" }
${declare ? 'identity:\n  resources:\n    - { name: users, request: /users, key: [email] }\n' : ''}${replay ? '' : 'execution: { nondeterminism_check: off }\n'}sources:
  - requests: ./calls.yaml
`);
  let run = await parity(['compare', '--quiet', '-o', 'report.json'], dir);
  let report = JSON.parse(readFileSync(path.join(dir, 'report.json'), 'utf8'));
  let accepted = '';
  if (!declare) {
    // The path a new user takes: run, accept the natural key that is proposed, run again.
    const key = (report.suggestions ?? []).find((s) => s.rule.kind === 'natural_key');
    console.log(`== ${name}: first run ${report.scenarios[0].outcome}:${report.scenarios[0].reason_code ?? ''}; proposed ${JSON.stringify((report.suggestions ?? []).map((s) => [s.rule.id, s.rule.kind, s.rule.key ?? s.rule.path]))}`);
    if (!key) { b.close(); c.close(); return; }
    const out = await parity(['rules', 'accept', '--report', 'report.json', key.rule.id], dir);
    accepted = ` (after \`parity rules accept ${key.rule.id}\`: exit ${out.code})`;
    run = await parity(['compare', '--quiet', '-o', 'report.json'], dir);
    report = JSON.parse(readFileSync(path.join(dir, 'report.json'), 'utf8'));
  }
  b.close();
  c.close();
  const s = report.scenarios[0];
  const outcome = `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`;
  results[name] = { outcome, distinct: answers.b.size };
  console.log(`== ${name}${accepted}`);
  console.log(`   exit ${run.code}; outcome ${outcome}; noise_check ${s.noise_check ?? 'none'}; pairs applied: ${(report.identity?.mappings ?? []).filter((m) => m.applied > 0).length} of ${(report.identity?.mappings ?? []).length}`);
  console.log(`   reason: ${(s.reason ?? 'none').slice(0, 260)}`);
  for (const d of s.steps[0].differences) console.log(`   difference: ${d.path} ${JSON.stringify(d.baseline)} / ${JSON.stringify(d.candidate)}; nondeterministic=${d.nondeterministic}; "${d.message.slice(0, 140)}"`);
  console.log(`   distinct answers the baseline served for GET /users in this case: ${answers.b.size}`);
}
await scenario('A-identical-lists-key-declared', 'editor', { declare: true, replay: true });
await scenario('B-real-change-key-declared', 'viewer', { declare: true, replay: true });
await scenario('B2-real-change-key-accepted-from-proposal', 'viewer', { declare: false, replay: true });
await scenario('C1-identical-lists-replay-off', 'editor', { declare: true, replay: false });
await scenario('C2-real-change-replay-off', 'viewer', { declare: true, replay: false });

const wrong = ['A-identical-lists-key-declared', 'B-real-change-key-declared', 'B2-real-change-key-accepted-from-proposal'].filter((n) => results[n]?.outcome === 'inconclusive:nondeterministic' && results[n].distinct === 1);
console.log(`\nreported as varying although the baseline served a single answer: ${wrong.join(', ') || 'none'}`);
console.log(`with the replay off: identical lists -> ${results['C1-identical-lists-replay-off']?.outcome}; real change -> ${results['C2-real-change-replay-off']?.outcome}`);
process.exit(wrong.length > 0 ? 0 : 1);
