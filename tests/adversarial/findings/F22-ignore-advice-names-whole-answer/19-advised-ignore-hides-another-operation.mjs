#!/usr/bin/env node
// E2, the other remedy the terminal names: "Add ignore rules for: $.items[*].score, $.items[*].sku."
//   crates/parity-engine/src/runner.rs:1394 and :1403: the sentence lists paths, with no operation,
//   no file and no command. `parity rules` has nothing for it: the `volatile` proposal that used to
//   carry this case is switched off (runner.rs:685).
// The one place a first user knows for "ignore rules" is the list `parity init` writes for it,
// `comparison.ignore` ("JSONPaths that are allowed to differ", init.rs:142-144), which applies to
// every operation. Followed literally, the advice given for GET /recommendations stops comparing
// `$.items[*].sku` in the answer of GET /products as well: a wrong SKU there is reported unchanged.
// (A rule of the kind that was switched off for being too permissive was at least scoped to one
// operation and kept type and presence; the remedy that replaces it is neither.)
// Exit 0: reproduced. Exit 1: not reproduced.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const BIN = parityBinary;
const HERE = scratchRoot;
const DIR0 = join(HERE, 'work-19');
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
const fault = { on: false };
const CATALOG = ['BOOK-001', 'BOOK-002', 'GAME-001', 'GAME-002', 'TOOL-001'];
const api = (candidate) => new Promise((resolve) => {
  let calls = candidate ? 2 : 0;
  const server = createServer((req, res) => {
    let body = null;
    // As in the bundled example, order and scores change on every call, in both versions
    // (here by a counter, so that this script behaves the same every time).
    if (req.url === '/recommendations') { const n = calls++; body = { items: [0, 1, 2].map((i) => ({ sku: CATALOG[(n + i) % CATALOG.length], score: ((n * 37 + i * 11) % 100) / 100 })) }; }
    if (req.url === '/products') body = { items: CATALOG.map((sku, i) => ({ sku: candidate && fault.on && i === 0 ? 'BOOK-999' : sku, price: 10 + i })) };
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body ?? { error: 'no such route' }));
  });
  server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
});
const [a, b] = [await api(false), await api(true)];
const config = (ignore) => `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n  candidate:\n    url: ${b.url}\nsources:\n  - requests: ./requests.yaml\ncomparison:\n  ignore:${ignore.length ? '\n' + ignore.map((p) => `    - ${p}`).join('\n') : ' []'}\n`;
writeFileSync(join(dir, 'requests.yaml'), 'requests:\n  - name: recommendations\n    path: /recommendations\n  - name: products\n    path: /products\n');
const report = () => JSON.parse(readFileSync(join(dir, '.parity/report.json'), 'utf8'));
const rows = (r) => r.scenarios.map((s) => `${s.name}: ${s.outcome}${s.reason_code ? ':' + s.reason_code : ''}`);

writeFileSync(join(dir, 'parity.yaml'), config([]));
const first = await parity(['compare']);
const r1 = report();
const advice = r1.scenarios.find((s) => s.name === 'recommendations').reason;
console.log('run 1:', JSON.stringify(rows(r1)));
console.log('  recommendations: ' + advice);
const rules = await parity(['rules']);
console.log('  $ parity rules -> ' + (rules.all.split('\n').find((l) => /Proposed by the last run/.test(l)) ?? '').trim());
const paths = [...advice.matchAll(/\$\.[A-Za-z0-9_.\[\]*]+/g)].map((m) => m[0].replace(/\.$/, ''));

// The user adds the paths the message names to the list init wrote for the purpose.
writeFileSync(join(dir, 'parity.yaml'), config(paths));
console.log(`\ncomparison.ignore: ${JSON.stringify(paths)}   (the paths named, in the list init provides)`);
await parity(['compare']);
console.log('run 2:', JSON.stringify(rows(report())));

fault.on = true; // the candidate now returns a wrong SKU for the first product
const third = await parity(['compare']);
const r3 = report();
console.log('\nrun 3, the candidate returns sku "BOOK-999" for the first item of GET /products:', JSON.stringify(rows(r3)), `exit ${third.code}`);

writeFileSync(join(dir, 'parity.yaml'), config([]));
const control = await parity(['compare']);
console.log('control, same fault without the ignore lines:', JSON.stringify(rows(report())), `exit ${control.code}`);
a.server.close(); b.server.close();

const products3 = r3.scenarios.find((s) => s.name === 'products');
const ok = /Add ignore rules for/.test(advice) && paths.includes('$.items[*].sku') && /not applied \(0\)/.test(rules.all)
  && products3.outcome === 'unchanged' && third.code === 0 && report().scenarios.find((s) => s.name === 'products').outcome === 'changed';
console.log(`\nreproduced: ${ok}`);
process.exit(ok ? 0 : 1);
