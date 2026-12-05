#!/usr/bin/env node
// E2 (iii), seen from the hard criteria: a scenario whose answer carries a time stamped by the
// request is `unchanged` in the runs where both environments stamped the same instant and
// `inconclusive:rule_needed` in the runs where they did not. Nothing was replayed (the scenario
// mutates), so it is not reported as varying.
//   diff.rs:773-780, :862-868  two times up to 60 s apart -> unsettled (clock)
//   runner.rs:1380-1388         unsettled only -> inconclusive, reason code rule_needed
//   runner.rs:1241-1242         mutating scenario -> no replay, so never `nondeterministic`
// Part 1 is deterministic (the script decides whether the clocks agree).
// Part 2 is the bundled Shop API, configured by `parity init` from a served description, compared
// 20 times with nothing changed in between, and judged by the rig's own rule for H4
// (scripts/eval/acceptance.mjs:147-156: unstable unless it alternates only with
// `inconclusive:nondeterministic`).
// Exit 0: part 1 reproduced (and part 2 printed). Exit 1: part 1 not reproduced.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parityBinary, repositoryRoot, scratchRoot } from '../../lib/local.mjs';

const BIN = parityBinary;
const REPO = repositoryRoot;
const HERE = scratchRoot;
const ROOT = join(HERE, 'work-05');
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
const listen = (handler) => new Promise((resolve) => { const server = createServer(handler); server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` })); });
const outcomes = (dir) => Object.fromEntries(JSON.parse(readFileSync(join(dir, '.parity/report.json'), 'utf8')).scenarios.map((s) => [s.name, `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`]));
const unstableByTheRigsRule = (runs) => {
  const variants = {};
  for (const run of runs) for (const [id, outcome] of Object.entries(run)) (variants[id] ??= new Set()).add(outcome);
  return Object.entries(variants).filter(([, set]) => set.size > 1 && [...set].filter((o) => o !== 'inconclusive:nondeterministic').length > 1).map(([id, set]) => ({ id, outcomes: [...set] }));
};

// ── Part 1: deterministic ──
const T0 = Date.parse('2026-11-01T10:00:00.000Z');
const clocks = { candidateAheadMs: 0 };
let seq = 0;
const api = (candidate) => listen((req, res) => {
  req.resume();
  req.on('end', () => {
    const ok = req.method === 'POST' && req.url === '/notes';
    res.writeHead(ok ? 201 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(ok ? { title: 'hello', created_at: new Date(T0 + (candidate ? clocks.candidateAheadMs : 0)).toISOString() } : { error: 'no such route' }));
  });
});
const [a, b] = [await api(false), await api(true)];
const d1 = fresh('part-1');
writeFileSync(join(d1, 'parity.yaml'), `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n  candidate:\n    url: ${b.url}\nsources:\n  - requests: ./requests.yaml\n`);
writeFileSync(join(d1, 'requests.yaml'), 'requests:\n  - name: create a note\n    method: POST\n    path: /notes\n    body: {title: hello}\n');
const part1 = [];
for (const ahead of [0, 1, 0, 1]) {
  clocks.candidateAheadMs = ahead;
  const run = await parity(d1, ['compare']);
  part1.push({ ...outcomes(d1) });
  console.log(`part 1: candidate's clock ${ahead} ms ahead -> ${JSON.stringify(outcomes(d1))}  exit ${run.code}`);
}
a.server.close(); b.server.close();
const u1 = unstableByTheRigsRule(part1);
console.log(`part 1: unstable by the rig's H4 rule: ${JSON.stringify(u1)}`);

// ── Part 2: the bundled example, 20 identical runs ──
const { createShop } = await import(`${REPO}/examples/shop-api/server.mjs`);
const spec = readFileSync(`${REPO}/examples/shop-api/openapi.yaml`);
const shop = (variant) => { const s = createShop({ variant }); return listen((req, res) => { if (req.method === 'GET' && req.url === '/openapi.yaml') { res.writeHead(200, { 'content-type': 'application/yaml' }); return res.end(spec); } s.server.emit('request', req, res); }); };
// Two copies of the same version: identical code on both sides.
const [sa, sb] = [await shop('baseline'), await shop('baseline')];
const d2 = fresh('part-2');
await parity(d2, ['init', '--baseline', sa.url, '--candidate', sb.url]);
const part2 = [];
for (let i = 0; i < 20; i++) { await parity(d2, ['compare']); part2.push(outcomes(d2)); }
sa.server.close(); sb.server.close();
const u2 = unstableByTheRigsRule(part2);
console.log(`\npart 2: Shop API baseline against itself, as \`parity init\` configures it, 20 runs, ${Object.keys(part2[0]).length} scenarios`);
console.log(`part 2: scenarios unstable by the rig's H4 rule: ${u2.length}`);
for (const u of u2.slice(0, 8)) console.log(`   ${u.id}: ${u.outcomes.join(' | ')}`);
console.log('part 2 depends on timing (two in-process servers that usually answer within the same millisecond); part 1 does not.');

process.exit(u1.length === 1 && u1[0].outcomes.includes('unchanged') && u1[0].outcomes.includes('inconclusive:rule_needed') ? 0 : 1);
