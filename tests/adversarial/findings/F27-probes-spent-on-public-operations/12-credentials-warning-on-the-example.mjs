#!/usr/bin/env node
// E7: the bundled example, run exactly as shipped, ends with "whether the credentials work was not
// established" although the same run used those credentials successfully on the two operations
// that require them (state reset `POST /admin/reset`, and the scenario "Admin statistics").
//   crates/parity-engine/src/runner.rs:455-466: without a description that declares security, probes
//   are ordered by `credentials: true` and then by the LENGTH of the address; :516-531 spends the
//   budget of six on two operations and one request without credentials, on the first that answers.
//   On the example that is GET /health and GET /products; GET /admin/stats is never asked.
//   runner.rs:318-324, :629-634: the warning is added to every run, and names no remedy.
// Part B: the remedy the message does not mention, `credentials: true` on a request that needs
//   them, has no effect on the example, because that request declares `expect: { status: 200 }` and
//   runner.rs:441 never uses a request with a declared status as a probe. With the expectation
//   removed as well, the outcome is "accepted" and the warning goes.
// Part C: the same sentence says the probes "answered" when both environments returned 500 to them.
// Exit 0: A, B and C reproduced. Exit 1: otherwise.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, realpathSync, readFileSync, writeFileSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { parityBinary, repositoryRoot, scratchRoot } from '../../lib/local.mjs';

const BIN = parityBinary;
const REPO = repositoryRoot;
const HERE = scratchRoot;
const ROOT = join(HERE, 'work-12');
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
const { createShop } = await import(`${REPO}/examples/shop-api/server.mjs`);
const shop = (variant) => { const s = createShop({ variant }); return listen((req, res) => s.server.emit('request', req, res)); };
const copyExample = (name) => {
  const dir = fresh(name);
  for (const item of ['parity.yaml', 'openapi.yaml', 'tests']) cpSync(`${REPO}/examples/shop-api/${item}`, join(dir, item), { recursive: true });
  return dir;
};
const report = (dir) => JSON.parse(readFileSync(join(dir, '.parity/report.json'), 'utf8'));
const warning = (text) => text.split('\n').find((l) => /whether the credentials work was not established/.test(l))?.trim();

// ── Part A: as shipped ──
const [a, b] = [await shop('baseline'), await shop('candidate')];
const dirA = copyExample('as-shipped');
const runA = await parity(dirA, ['compare', '--baseline', a.url, '--candidate', b.url]);
const ra = report(dirA);
const admin = ra.scenarios.find((s) => s.id === 'request:admin-statistics');
console.log('Part A: examples/shop-api as shipped');
console.log(`  ${warning(runA.all)}`);
console.log(`  credentials: baseline ${ra.credentials.baseline}, candidate ${ra.credentials.candidate}; asked: ${ra.credentials.probes.map((p) => `${p.request}${p.with_credentials ? '' : ' (without)'}`).join(', ')}`);
console.log(`  in the same run: state reset ${ra.state.steps.map((s) => `${s.name} ${s.baseline}/${s.candidate}`).join(', ')}; scenario "${admin.name}" (GET /admin/stats, expect 200): ${admin.outcome}`);
const without = await fetch(`${a.url}/admin/stats`);
console.log(`  GET /admin/stats without the token answers ${without.status}; the output names a remedy (credentials: true): ${/credentials: true/.test(runA.all)}`);

// ── Part B: marking the request that needs the token ──
const mark = async (name, edit) => {
  const dir = copyExample(name);
  const requests = join(dir, 'tests/requests.yaml');
  writeFileSync(requests, edit(readFileSync(requests, 'utf8')));
  const run = await parity(dir, ['compare', '--baseline', a.url, '--candidate', b.url]);
  const r = report(dir);
  console.log(`  credentials: baseline ${r.credentials.baseline}, candidate ${r.credentials.candidate}; asked: ${r.credentials.probes.map((p) => `${p.request}${p.with_credentials ? '' : ' (without)'}`).join(', ')}; warning printed: ${Boolean(warning(run.all))}`);
  return { run, r };
};
console.log('\nPart B1: `credentials: true` added to the "Admin statistics" request (which declares `expect: { status: 200 }`)');
const b1 = await mark('marked', (t) => t.replace('    path: /admin/stats\n', '    path: /admin/stats\n    credentials: true\n'));
console.log('Part B2: the same, and its `expect: { status: 200 }` line removed (runner.rs:441 never probes a request with a declared status)');
const b2 = await mark('marked-without-expect', (t) => t.replace('    path: /admin/stats\n', '    path: /admin/stats\n    credentials: true\n').replace('    expect: { status: 200 }\n', ''));
a.server.close(); b.server.close();

// ── Part C: "answered" ──
const broken = () => listen((req, res) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":"boom"}'); });
const [x, y] = [await broken(), await broken()];
const dirC = fresh('answered');
writeFileSync(join(dirC, 'parity.yaml'), `version: 1\nenvironments:\n  baseline:\n    url: ${x.url}\n    auth: {bearer: tok-1234567890abcdef}\n  candidate:\n    url: ${y.url}\n    auth: {bearer: tok-1234567890abcdef}\nsources:\n  - requests: ./requests.yaml\n`);
writeFileSync(join(dirC, 'requests.yaml'), 'requests:\n  - name: a\n    path: /a\n  - name: b\n    path: /b\n');
const runC = await parity(dirC, ['compare']);
const rc = report(dirC);
console.log('\nPart C: both environments answer 500 to everything');
console.log(`  probes: ${rc.credentials.probes.map((p) => `${p.request} ${p.baseline}/${p.candidate}`).join(', ')}`);
console.log(`  ${warning(runC.all)}`);
x.server.close(); y.server.close();

const okA = Boolean(warning(runA.all)) && ra.credentials.baseline === 'not_established' && admin.outcome === 'unchanged' && ra.state.steps.every((s) => s.ok) && without.status === 401 && !ra.credentials.probes.some((p) => p.request.includes('/admin')) && !/credentials: true/.test(runA.all);
const okB = Boolean(warning(b1.run.all)) && b1.r.credentials.baseline === 'not_established' && !warning(b2.run.all) && b2.r.credentials.baseline === 'accepted' && b2.r.credentials.candidate === 'accepted';
const okC = /GET \/a, GET \/b answered/.test(warning(runC.all) ?? '') && rc.credentials.probes.every((p) => p.baseline === 500 && p.candidate === 500);
console.log(`\nreproduced: A ${okA}, B ${okB}, C ${okC}`);
process.exit(okA && okB && okC ? 0 : 1);
