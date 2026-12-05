#!/usr/bin/env node
// E5: a stand-alone POST (requests file, cURL import, HAR, Postman) whose answer carries the
// identifier each environment just generated is reported as changed behaviour, with no proposal
// and no hint. The same operation generated from an OpenAPI description is not.
//   crates/parity-engine/src/runner.rs:2513-2522: an identifier created by a step is paired across
//   the environments only if the step has an `extract` naming it (`corr.add`).
//   OpenAPI-generated steps get one (sources/openapi.rs:868, :903, :1150, `correlate: true`).
//   A manual or imported request gets none (scenario.rs:664 `extract: IndexMap::new()`,
//   sources/postman.rs:158), so `$.id` falls through to a plain value change (diff.rs:801-804).
//   No rule is proposed for it (runner.rs:678: a deterministic difference of no recognised kind),
//   and the scenario is not replayed because it mutates (runner.rs:1241-1242).
// Decision D1 lists "identifiers created by equivalent requests in the same scenario on each side"
// as automatic; here that depends on which source the request came from.
// Both servers run the same code; each numbers its orders from its own random start.
// Exit 0: reproduced. Exit 1: not reproduced.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const BIN = parityBinary;
const HERE = scratchRoot;
const ROOT = join(HERE, 'work-11');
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
const api = (start) => new Promise((resolve) => {
  let seq = start;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const ok = req.method === 'POST' && req.url === '/orders';
      res.writeHead(ok ? 201 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(ok ? { id: `ord_${++seq}`, status: 'pending', quantity: 1 } : { error: 'no such route' }));
    });
  });
  server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
});
const [a, b] = [await api(1000), await api(7300)];
const config = (source) => `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n  candidate:\n    url: ${b.url}\nsources:\n  - ${source}\n`;
const report = (dir) => JSON.parse(readFileSync(join(dir, '.parity/report.json'), 'utf8'));

// The request as a first user has it: one curl command, imported.
const dirCurl = fresh('curl');
writeFileSync(join(dirCurl, 'calls.sh'), `curl -X POST ${a.url}/orders -H 'content-type: application/json' -d '{"sku":"BOOK-001","quantity":1}'\n`);
writeFileSync(join(dirCurl, 'parity.yaml'), `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n  candidate:\n    url: ${b.url}\nsources:\n`);
const imported = await parity(dirCurl, ['import', 'calls.sh']);
const curl = await parity(dirCurl, ['compare']);
const rc = report(dirCurl);
console.log('$ parity import calls.sh && parity compare      (identical code on both sides)');
console.log(curl.all.split('\n').filter((l) => l.trim()).slice(3).join('\n'));
console.log(`[exit ${curl.code}]  proposals: ${rc.suggestions?.length ?? 0}`);

// The same operation from a description.
const dirSpec = fresh('openapi');
writeFileSync(join(dirSpec, 'openapi.yaml'), `openapi: 3.0.0\ninfo: {title: t, version: '1'}\npaths:\n  /orders:\n    post:\n      requestBody:\n        required: true\n        content:\n          application/json:\n            schema: {type: object, required: [sku, quantity], properties: {sku: {type: string, example: BOOK-001}, quantity: {type: integer, example: 1}}}\n      responses:\n        '201':\n          description: created\n          content:\n            application/json:\n              schema: {type: object, properties: {id: {type: string}, status: {type: string}}}\n`);
writeFileSync(join(dirSpec, 'parity.yaml'), config('openapi: ./openapi.yaml'));
const spec = await parity(dirSpec, ['compare']);
const rs = report(dirSpec);
const valid = rs.scenarios.find((s) => /valid request$/.test(s.name));
console.log(`\nthe same POST /orders generated from an OpenAPI description: "${valid?.name}" -> ${valid?.outcome}${valid?.equivalence ? ' (' + valid.equivalence + ')' : ''}`);
a.server.close(); b.server.close();

const s = rc.scenarios[0];
const ok = imported.code === 0 && curl.code === 1 && s.outcome === 'changed' && s.steps[0].differences.length === 1 && s.steps[0].differences[0].path === '$.id'
  && (rc.suggestions?.length ?? 0) === 0 && valid?.outcome === 'unchanged';
console.log(`\nreproduced: ${ok}`);
process.exit(ok ? 0 : 1);
