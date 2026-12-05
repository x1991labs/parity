// Finding 5: a scenario whose answers DIFFER and were made equal by a pair is reported with
// the equivalence class "observed" ("the two answers are the same, value for value",
// ENGINE_QUALITY.md section 1), with the pair shown as applied 0 times.
//   - a pair honoured inside a list of two or more elements: the equal-length path compares
//     with a probe that never counts and returns (diff.rs:1222-1233);
//   - a created pair of numbers: scalars_paired returns without counting (diff.rs:811, :853).
// Default configuration. Exit 0 = misreported, 1 = not reproduced.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-06`;
function serve(handler) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const out = handler(req.method, req.url.split('?')[0]) ?? { status: 404, body: { error: 'not found' } };
      res.writeHead(out.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.body));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}
// Each environment generated its own stock_id for the same two rows; a create answers with each environment's own number.
const api = (sids, firstId) => {
  let next = firstId;
  return (method, p) => {
    const rows = [{ id: 1, stock_id: sids[0], name: 'milk' }, { id: 2, stock_id: sids[1], name: 'eggs' }];
    if (method === 'GET' && (p === '/stock' || p === '/stock/entries')) return { status: 200, body: rows };
    if (method === 'POST' && p === '/orders') { const id = next++; return { status: 201, body: { id, state: 'new' } }; }
    const m = /^\/orders\/(\d+)$/.exec(p);
    if (method === 'GET' && m) return { status: 200, body: { id: Number(m[1]), state: 'new' } };
    return null;
  };
};
rmSync(WORK, { recursive: true, force: true });
mkdirSync(path.join(WORK, 'flows'), { recursive: true });
const b = await serve(api(['6b0b623b77adf', '6b0b623b77ae0'], 17));
const c = await serve(api(['6b0b623c64d41', '6b0b623c64d42'], 23));
writeFileSync(path.join(WORK, 'calls.yaml'), 'requests:\n  - { name: stock, path: /stock }\n  - { name: entries, path: /stock/entries }\n');
writeFileSync(path.join(WORK, 'flows', 'order.yaml'), 'name: order\nsteps:\n  - id: create\n    request: POST /orders\n    extract:\n      order_id: $.id\n  - id: read\n    request: GET /orders/{{order_id}}\n');
writeFileSync(path.join(WORK, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - requests: ./calls.yaml\n  - workflows: ./flows/\n`);
const env = { ...process.env, NO_COLOR: '1' };
delete env.CI;
const out = await new Promise((resolve) => {
  const child = spawn(PARITY, ['compare', '--quiet'], { cwd: WORK, env });
  let text = '';
  child.stdout.on('data', (d) => (text += d));
  child.stderr.on('data', (d) => (text += d));
  child.on('close', (code) => resolve({ code, text }));
});
await b.close(); await c.close();
const report = JSON.parse(readFileSync(path.join(WORK, '.parity', 'report.json'), 'utf8'));
console.log(`exit ${out.code}; summary.equivalence = ${JSON.stringify(report.summary.equivalence ?? null)}; summary.normalized = ${JSON.stringify(report.summary.normalized ?? null)}`);
let misreported = 0;
for (const s of report.scenarios) {
  console.log(`  ${s.name}: ${s.outcome}, equivalence "${s.equivalence}"; per step counted: ${s.steps.map((t) => JSON.stringify(t.normalized ?? null)).join(' ')}`);
  if (s.outcome === 'unchanged' && s.equivalence === 'observed') misreported += 1;
}
console.log(`  pairs: ${(report.identity?.mappings ?? []).map((m) => `${m.baseline} -> ${m.candidate} [${m.evidence}, applied ${m.applied}]`).join('; ')}`);
console.log(`\nEvery one of these answers differs between the environments (stock_id; order id 17 / 23).`);
console.log(`scenarios reported as "observed" (identical value for value): ${misreported} of ${report.scenarios.length}`);
process.exit(misreported > 0 ? 0 : 1);
