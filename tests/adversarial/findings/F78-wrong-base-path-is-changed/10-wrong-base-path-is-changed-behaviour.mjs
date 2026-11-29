#!/usr/bin/env node
// E4: one environment's URL carries a wrong base path (`/v2` here), so that environment answers
// 404 to every request of the run with one and the same body. The run reports "Behaviour changed
// in N of N scenarios", exit 1, and nothing suggests looking at the URL.
//   Nothing in the run looks across scenarios for this: the only run-level check of the kind is
//   for pages answered by BOTH sides where a description promises JSON (runner.rs:288-297), and
//   the policy treats each status change as a behavioural change (report.rs:523-529).
// Exit 0: reproduced. Exit 1: not reproduced.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const BIN = parityBinary;
const HERE = scratchRoot;
const DIR0 = join(HERE, 'work-10');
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
const api = () => new Promise((resolve) => {
  const routes = { '/products': { items: [{ sku: 'BOOK-001', price: 39.99 }] }, '/products/BOOK-001': { sku: 'BOOK-001', price: 39.99 }, '/health': { status: 'ok' }, '/categories': ['books', 'games'] };
  const server = createServer((req, res) => {
    const body = routes[req.url];
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body ?? { error: { code: 'not_found', message: 'no such route' } }));
  });
  server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
});
const [a, b] = [await api(), await api()];
writeFileSync(join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n  candidate:\n    url: ${b.url}/v2\nsources:\n  - requests: ./requests.yaml\n`);
writeFileSync(join(dir, 'requests.yaml'), 'requests:\n  - name: products\n    path: /products\n  - name: one product\n    path: /products/BOOK-001\n  - name: health\n    path: /health\n  - name: categories\n    path: /categories\n');
const run = await parity(['compare']);
a.server.close(); b.server.close();
const report = JSON.parse(readFileSync(join(dir, '.parity/report.json'), 'utf8'));
console.log(run.all.trimEnd());
console.log(`[exit ${run.code}]`);
const statuses = report.scenarios.map((s) => `${s.steps[0].baseline.response.status}/${s.steps[0].candidate.response.status}`);
const hint = /base path|check .*url|misconfigur|every request|all requests|not the api|wrong address/i.test(run.all);
console.log(`\nbaseline/candidate status per scenario: ${statuses.join(', ')}`);
console.log(`the output suggests the candidate URL may be wrong: ${hint}`);
const ok = run.code === 1 && report.summary.changed === 4 && statuses.every((s) => s === '200/404') && !hint;
process.exit(ok ? 0 : 1);
