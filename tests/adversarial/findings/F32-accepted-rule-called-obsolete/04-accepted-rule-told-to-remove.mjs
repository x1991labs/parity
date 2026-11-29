#!/usr/bin/env node
// E2 (iii): an accepted rule is reported as dead, with the command to remove it, in every run in
// which the two values simply happened to be equal.
//   crates/parity-engine/src/runner.rs:298-307: `applied == 0` -> "decided nothing in this run; the
//   operation or the location it names may no longer exist (`parity rules remove <id>`)".
// `applied` counts only values that DIFFERED and were settled (diff.rs:718-721: `if b != c`). A clock
// rule exists for a timestamp that differs in some runs and not in others, so the warning fires on
// the runs where the rule was not needed, although the operation and the location are still there.
// The server is deterministic; the script decides whether the two clocks agree in a given run.
// Exit 0: reproduced (accept -> told to remove -> remove -> proposed again). Exit 1: not reproduced.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const BIN = parityBinary;
const HERE = scratchRoot;
const DIR0 = join(HERE, 'work-04');
rmSync(DIR0, { recursive: true, force: true });
mkdirSync(DIR0, { recursive: true });
mkdirSync(join(HERE, 'home'), { recursive: true });
const dir = realpathSync(DIR0);
const parity = (args) => new Promise((resolve) => {
  const child = spawn(BIN, args, { cwd: dir, env: { PATH: '/usr/bin:/bin', HOME: join(HERE, 'home'), LANG: 'en_US.UTF-8', TERM: 'dumb', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let all = '';
  child.stdout.on('data', (d) => (all += d));
  child.stderr.on('data', (d) => (all += d));
  child.on('close', (code) => resolve({ code, all }));
});
const T0 = Date.parse('2026-11-01T10:00:00.000Z');
const clocks = { candidateAheadMs: 1 }; // one millisecond: a request that straddled a tick
const api = (candidate) => new Promise((resolve) => {
  const server = createServer((req, res) => {
    const ok = req.url === '/orders/42';
    res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(ok ? { number: 42, status: 'pending', created_at: new Date(T0 + (candidate ? clocks.candidateAheadMs : 0)).toISOString() } : { error: 'no such route' }));
  });
  server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
});
const a = await api(false);
const b = await api(true);
writeFileSync(join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n  candidate:\n    url: ${b.url}\nsources:\n  - requests: ./requests.yaml\n`);
writeFileSync(join(dir, 'requests.yaml'), 'requests:\n  - name: order\n    path: /orders/42\n');
const report = () => JSON.parse(readFileSync(join(dir, '.parity/report.json'), 'utf8'));
const brief = (r) => ({ outcome: `${r.scenarios[0].outcome}${r.scenarios[0].reason_code ? ':' + r.scenarios[0].reason_code : ''}`, proposals: (r.suggestions ?? []).map((s) => `${s.rule.id} ${s.rule.kind} ${s.rule.operation} ${s.rule.path}`), in_force: (r.rules ?? []).map((x) => `${x.id} applied ${x.applied}`) });

// Run 1: the clocks are a millisecond apart.
await parity(['compare']);
const r1 = report();
console.log('run 1 (clocks 1 ms apart):', JSON.stringify(brief(r1)));
const id = r1.suggestions?.[0]?.rule.id;
if (!id) { console.log('no proposal in run 1'); a.server.close(); b.server.close(); process.exit(1); }
const accepted = await parity(['rules', 'accept', id]);
console.log(`$ parity rules accept ${id} -> exit ${accepted.code}`);

// Run 2: same operation, same member, and this time both environments stamped the same millisecond.
clocks.candidateAheadMs = 0;
const c2 = await parity(['compare']);
const r2 = report();
const warning = c2.all.split('\n').find((l) => l.includes('decided nothing')) ?? '';
console.log('\nrun 2 (clocks agree):', JSON.stringify(brief(r2)));
console.log('  ' + warning.trim());
const listed = await parity(['rules']);
console.log('  $ parity rules: ' + (listed.all.split('\n').find((l) => l.includes(id)) ?? '').trim());

// The user does what the warning says.
const removed = await parity(['rules', 'remove', id]);
console.log(`\n$ parity rules remove ${id} -> exit ${removed.code}`);

// Run 3: a millisecond apart again.
clocks.candidateAheadMs = 1;
await parity(['compare']);
const r3 = report();
console.log('run 3 (clocks 1 ms apart):', JSON.stringify(brief(r3)));
a.server.close(); b.server.close();

const ok = brief(r1).outcome === 'inconclusive:rule_needed'
  && r2.scenarios[0].outcome === 'unchanged'
  && /decided nothing in this run; the operation or the location it names may no longer exist \(`parity rules remove /.test(warning)
  && removed.code === 0
  && brief(r3).outcome === 'inconclusive:rule_needed'
  && r3.suggestions?.[0]?.rule.id === id;
console.log(`\nthe rule accepted after run 1 was reported as possibly obsolete in run 2, removed as advised, and proposed again in run 3: ${ok}`);
process.exit(ok ? 0 : 1);
