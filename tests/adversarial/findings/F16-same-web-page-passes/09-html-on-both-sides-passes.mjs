#!/usr/bin/env node
// E3: both environments answer every request with the same web page and 200 (a sign-in page, a
// single-page application's index.html, a proxy's landing page). The run passes.
//   crates/parity-engine/src/runner.rs:2490: the "answered with a web page" check applies only when
//   `step.promises_json`, which only OpenAPI-generated steps whose description declares JSON carry
//   (scenario.rs:672 sets it false for a requests file; the importers and Postman never set it).
//   crates/parity-engine/src/runner.rs:1485: any status under 400 is counted `matched: success`.
//   crates/parity-engine/src/report.rs:579, :589-590: the "never a pass" guards look only at error
//   statuses and at "nothing compared", so identical pages are a pass.
// Part A: a requests file (the same holds for HAR, curl and Postman sources): every scenario
//         "unchanged on a successful response", exit 0.
// Part B: the bundled Shop API description: the headline is still a green tick and the exit code 0.
// Exit 0: reproduced. Exit 1: not reproduced.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, realpathSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { parityBinary, repositoryRoot, scratchRoot } from '../../lib/local.mjs';

const BIN = parityBinary;
const REPO = repositoryRoot;
const HERE = scratchRoot;
const ROOT = join(HERE, 'work-09');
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
const page = () => new Promise((resolve) => {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<!doctype html><title>Sign in</title><form action="/login"><input name="email"></form>'); });
  });
  server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
});
const [a, b] = [await page(), await page()];
const report = (dir) => JSON.parse(readFileSync(join(dir, '.parity/report.json'), 'utf8'));
const tail = (text) => text.split('\n').filter((l) => /scenarios? {2}·|unchanged:|✓|✗|warning:|policy:/.test(l)).map((l) => '    ' + l.trim()).join('\n');

// ── Part A: requests written by hand ──
const dirA = fresh('requests');
writeFileSync(join(dirA, 'parity.yaml'), `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n  candidate:\n    url: ${b.url}\nsources:\n  - requests: ./requests.yaml\n`);
writeFileSync(join(dirA, 'requests.yaml'), 'requests:\n  - name: list products\n    path: /products\n  - name: one product\n    path: /products/BOOK-001\n  - name: create an order\n    method: POST\n    path: /orders\n    body: {sku: BOOK-001, quantity: 1}\n');
const ca = await parity(dirA, ['compare']);
const ra = report(dirA);
console.log('Part A: three hand-written requests, both environments answer a sign-in page');
console.log(tail(ca.all));
console.log(`    exit ${ca.code}; summary.matched ${JSON.stringify(ra.summary.matched)}`);
console.log(`    the word "html" or "page" anywhere in the output: ${/html|page/i.test(ca.all)}`);

// ── Part B: the bundled description ──
const dirB = fresh('openapi');
copyFileSync(`${REPO}/examples/shop-api/openapi.yaml`, join(dirB, 'openapi.yaml'));
await parity(dirB, ['init', '--no-discover', '--baseline', a.url, '--candidate', b.url]);
const cb = await parity(dirB, ['compare']);
const rb = report(dirB);
console.log('\nPart B: scenarios generated from examples/shop-api/openapi.yaml, same two servers');
console.log(tail(cb.all));
console.log(`    exit ${cb.code}; summary.matched ${JSON.stringify(rb.summary.matched)}; inconclusive by reason ${JSON.stringify(rb.scenarios.filter((s) => s.outcome === 'inconclusive').reduce((m, s) => ({ ...m, [s.reason_code]: (m[s.reason_code] ?? 0) + 1 }), {}))}`);
a.server.close(); b.server.close();

const okA = ca.code === 0 && ra.summary.unchanged === 3 && ra.summary.matched.success === 3 && /✓ No behavioural changes across 3 scenarios/.test(ca.all);
const okB = cb.code === 0 && /✓/.test(cb.all) && rb.summary.changed === 0;
console.log(`\nreproduced: part A ${okA}, part B ${okB}`);
process.exit(okA && okB ? 0 : 1);
