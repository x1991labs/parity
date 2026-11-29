#!/usr/bin/env node
// E2 (i): values an approved rule settles inside a list are not counted.
//   crates/parity-engine/src/diff.rs:1224-1233: for two lists of equal length > 1 every pair of
//   elements is first compared with `self.equal()` (diff.rs:668-680), a probe; the tally at
//   diff.rs:718-721 is skipped in a probe (`!self.probe`); when every pair is equal under the rules
//   the function returns at :1232 without the counting pass. (The same probe decides the matched
//   pairs of lists of different length, diff.rs:1275-1280.)
// Result: the rule that makes the scenario pass shows `applied: 0`; the scenario is classed
// "observed equal" although its values differ; the run warns that the rule "decided nothing" and
// prints the command to remove it. Removing it, as advised, makes the scenario inconclusive again.
// The server is deterministic: the candidate's clock is one second ahead, always.
// Exit 0: reproduced. Exit 1: not reproduced.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const BIN = parityBinary;
const HERE = scratchRoot;
const DIR0 = join(HERE, 'work-06');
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
const api = (aheadMs) => new Promise((resolve) => {
  const at = new Date(T0 + aheadMs).toISOString();
  const server = createServer((req, res) => {
    const body = req.url === '/events' ? { items: [{ name: 'deploy', seen_at: at }, { name: 'restart', seen_at: at }] } : req.url === '/events/last' ? { name: 'restart', seen_at: at } : null;
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body ?? { error: 'no such route' }));
  });
  server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
});
const [a, b] = [await api(0), await api(1000)];
writeFileSync(join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n  candidate:\n    url: ${b.url}\nsources:\n  - requests: ./requests.yaml\n`);
writeFileSync(join(dir, 'requests.yaml'), 'requests:\n  - name: events (a list of two)\n    path: /events\n  - name: last event (one object)\n    path: /events/last\n');
const report = () => JSON.parse(readFileSync(join(dir, '.parity/report.json'), 'utf8'));
const rows = (r) => r.scenarios.map((s) => `${s.name}: ${s.outcome}${s.reason_code ? ':' + s.reason_code : ''}${s.equivalence ? ' (' + s.equivalence + ')' : ''}`);

await parity(['compare']);
const r1 = report();
console.log('run 1:', JSON.stringify(rows(r1)));
const proposals = r1.suggestions.map((s) => s.rule);
for (const p of proposals) console.log(`  proposed ${p.id}: ${p.kind} at ${p.path} of ${p.operation}`);
const accepted = await parity(['rules', 'accept', ...proposals.map((p) => p.id)]);
console.log(`$ parity rules accept ${proposals.map((p) => p.id).join(' ')} -> exit ${accepted.code}`);

const c2 = await parity(['compare']);
const r2 = report();
console.log('\nrun 2:', JSON.stringify(rows(r2)));
for (const x of r2.rules) console.log(`  in force ${x.id} (${x.path}): applied ${x.applied}`);
console.log('  ' + (c2.all.split('\n').find((l) => /equivalence:/.test(l)) ?? '').trim());
console.log('  ' + (c2.all.split('\n').find((l) => /approved rules:/.test(l)) ?? '').trim());
const warning = c2.all.split('\n').find((l) => l.includes('decided nothing')) ?? '';
console.log('  ' + warning.trim());

const listRule = proposals.find((p) => p.path.includes('[*]'));
const removed = await parity(['rules', 'remove', listRule.id]);
console.log(`\n$ parity rules remove ${listRule.id}   (as the warning advises) -> exit ${removed.code}`);
await parity(['compare']);
const r3 = report();
console.log('run 3:', JSON.stringify(rows(r3)));
a.server.close(); b.server.close();

const list2 = r2.scenarios.find((s) => s.name.startsWith('events'));
const list3 = r3.scenarios.find((s) => s.name.startsWith('events'));
const ok = listRule
  && list2.outcome === 'unchanged' && list2.equivalence === 'observed'
  && r2.rules.find((x) => x.id === listRule.id).applied === 0
  && warning.includes(listRule.id) && warning.includes('parity rules remove')
  && list3.outcome === 'inconclusive';
console.log(`\nthe list scenario passes only because of ${listRule?.id}, which is counted as having decided 0 values, classed "observed", and advised for removal: ${Boolean(ok)}`);
process.exit(ok ? 0 : 1);
