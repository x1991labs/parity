#!/usr/bin/env node
// What a user gets after accepting the natural-key rule the run proposes (the remedy the new
// round-2 messages point to: "a key is proposed where one is evident: `parity rules`").
// With a key in force and identifiers that differ per environment, every read of the list is
// reported as answered "differently from one moment to the next" by the baseline, although the
// baseline answers the same bytes every time; and a real difference inside the list is reported
// as "also appears between two runs of the baseline": inconclusive, exit 0, not a change.
//   crates/parity-engine/src/runner.rs:2859-2861 (baseline_stability) and :2999-3013 (replay):
//   the baseline's second answer is compared with its first under `compiled_for(...)`, the rules
//   of the step, which carry the cross-environment identity map. That map says the baseline's
//   identifier X corresponds to the candidate's Y; comparing baseline with baseline it meets X
//   against X, cannot pair the resources, and reports the list (diff.rs:1181). `explains()` then
//   marks every difference under that list as nondeterministic (runner.rs:3005-3013).
// Deterministic servers; a control without the key shows the same fault reported as a change.
// Exit 0: reproduced. Exit 1: not reproduced.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const BIN = parityBinary;
const HERE = scratchRoot;
const ROOT = join(HERE, 'work-08');
rmSync(ROOT, { recursive: true, force: true });
mkdirSync(join(HERE, 'home'), { recursive: true });
const fresh = (name) => { const d = join(ROOT, name); mkdirSync(d, { recursive: true }); return realpathSync(d); };
const parity = (cwd, args) => new Promise((resolve) => {
  const child = spawn(BIN, args, { cwd, env: { PATH: '/usr/bin:/bin', HOME: join(HERE, 'home'), LANG: 'en_US.UTF-8', TERM: 'dumb', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let all = '';
  child.stdout.on('data', (d) => (all += d));
  child.stderr.on('data', (d) => (all += d));
  child.on('close', (code) => resolve({ code, all }));
});
const fault = { on: false };
const api = (ids, candidate) => new Promise((resolve) => {
  const served = new Set();
  const server = createServer((req, res) => {
    const boards = [
      { id: ids[0], name: 'Launch', owner: candidate && fault.on ? 'mallory' : 'ada' },
      { id: ids[1], name: 'Backlog', owner: 'grace' },
    ];
    const ok = req.url === '/api/boards' || req.url === '/api/version';
    const text = JSON.stringify(req.url === '/api/boards' ? { items: boards } : ok ? { version: '1.4.2' } : { error: 'no such route' });
    if (req.url === '/api/boards') served.add(text);
    res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json' });
    res.end(text);
  });
  server.listen(0, '127.0.0.1', () => resolve({ server, served, url: `http://127.0.0.1:${server.address().port}` }));
});
const report = (dir) => JSON.parse(readFileSync(join(dir, '.parity/report.json'), 'utf8'));
const row = (r) => { const s = r.scenarios.find((x) => x.name === 'boards'); return `${s.outcome}${s.reason_code ? ':' + s.reason_code : ''}`; };
const setup = (dir, a, b) => {
  writeFileSync(join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n  candidate:\n    url: ${b.url}\nsources:\n  - requests: ./requests.yaml\n`);
  writeFileSync(join(dir, 'requests.yaml'), 'requests:\n  - name: boards\n    path: /api/boards\n  - name: version\n    path: /api/version\n');
};

// ── Each environment generated its own identifiers ──
const [a, b] = [await api(['1918620227105457158', '1918620227382281224'], false), await api(['2044731338216568269', '2044731338493392335'], true)];
const dir = fresh('own-identifiers');
setup(dir, a, b);
await parity(dir, ['compare']);
const r1 = report(dir);
console.log(`run 1, nothing accepted: boards ${row(r1)}`);
const rule = r1.suggestions.find((s) => s.rule.kind === 'natural_key')?.rule;
if (!rule) { console.log('no natural key proposed'); a.server.close(); b.server.close(); process.exit(1); }
const accepted = await parity(dir, ['rules', 'accept', rule.id]);
console.log(`$ parity rules accept ${rule.id}   (${rule.resource} identified by ${rule.key.join(', ')}) -> exit ${accepted.code}`);

a.served.clear();
const c2 = await parity(dir, ['compare']);
const r2 = report(dir);
console.log(`\nrun 2, key accepted, identical behaviour: boards ${row(r2)}; exit ${c2.code}`);
console.log(`  reason: ${r2.scenarios.find((x) => x.name === 'boards').reason}`);
console.log(`  distinct answers the baseline actually gave to GET /api/boards during this run: ${a.served.size}`);

fault.on = true; // the candidate now reports a different owner for the board "Launch"
a.served.clear();
const c3 = await parity(dir, ['compare']);
const r3 = report(dir);
const differences = r3.scenarios.find((x) => x.name === 'boards').steps.flatMap((s) => s.differences);
console.log(`\nrun 3, key accepted, candidate returns owner "mallory" for Launch: boards ${row(r3)}; exit ${c3.code}`);
console.log(`  ${(c3.all.split('\n').find((l) => /✓|✗/.test(l)) ?? '').trim()}`);
console.log(`  reason: ${r3.scenarios.find((x) => x.name === 'boards').reason}`);
for (const d of differences) console.log(`  difference: ${d.message}`);
console.log(`  distinct answers the baseline actually gave during this run: ${a.served.size}`);
a.server.close(); b.server.close();

// ── Control: the same fault where both environments share identifiers (no key needed) ──
fault.on = true;
const same = ['1918620227105457158', '1918620227382281224'];
const [ca, cb] = [await api(same, false), await api(same, true)];
const control = fresh('control-shared-identifiers');
setup(control, ca, cb);
const cc = await parity(control, ['compare']);
console.log(`\ncontrol, shared identifiers, same fault: boards ${row(report(control))}; exit ${cc.code}`);
ca.server.close(); cb.server.close();

const ok = row(r2) === 'inconclusive:nondeterministic' && /differently from one moment to the next/.test(r2.scenarios.find((x) => x.name === 'boards').reason)
  && row(r3) === 'inconclusive:nondeterministic' && /also appears between two runs of the baseline/.test(r3.scenarios.find((x) => x.name === 'boards').reason) && c3.code === 0
  && differences.some((d) => /mallory/.test(d.message) && d.nondeterministic)
  && a.served.size === 1 && row(report(control)) === 'changed' && cc.code === 1;
console.log(`\nreproduced: ${ok}`);
process.exit(ok ? 0 : 1);
