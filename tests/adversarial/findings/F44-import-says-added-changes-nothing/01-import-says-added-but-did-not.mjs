#!/usr/bin/env node
// E1 and its siblings: `parity import` prints "~ parity.yaml  - <source>" (the line it prints when
// it has added the source) while parity.yaml is unchanged, because add_source() returns true when
// the line is a SUBSTRING of the file, and `parity init` writes every source as a commented
// template line (crates/parity-cli/src/import.rs:71; template at init.rs:107,114,133-136).
// Exit 0: reproduced. Exit 1: not reproduced.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const BIN = parityBinary;
const HERE = scratchRoot;
const ROOT = join(HERE, 'work-01');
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
const server = createServer((req, res) => {
  const ok = req.url === '/items';
  res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json' });
  res.end(ok ? '{"items":[{"sku":"a","price":1}]}' : '{"error":"no such route"}');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}`;

const OPENAPI = "openapi: 3.0.0\ninfo: {title: t, version: '1'}\npaths:\n  /items:\n    get:\n      responses:\n        '200': {description: ok}\n";
const POSTMAN = JSON.stringify({ info: { name: 'c', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: [{ name: 'list', request: { method: 'GET', url: { raw: '{{base}}/items', host: ['{{base}}'], path: ['items'] } } }] });
const REQUESTS = 'requests:\n  - name: list\n    path: /items\n';
const WORKFLOW = 'name: Read items\nsteps:\n  - id: list\n    name: List\n    request: GET /items\n';

// [case, file as the user has it, content]
const cases = [
  ['openapi.yaml in the project (the name init itself looks for)', 'openapi.yaml', OPENAPI],
  ['collection.postman.json (the name init prints as its example)', 'collection.postman.json', POSTMAN],
  ['a hand-written requests file named requests.yaml, outside the project', 'elsewhere/requests.yaml', REQUESTS],
  ['ANY workflow file, whatever its name', 'elsewhere/checkout-flow.yaml', WORKFLOW],
  ['control: the same collection under another name', 'shop.postman_collection.json', POSTMAN],
];

let reproduced = 0;
let controlOk = false;
for (const [index, [title, file, content]] of cases.entries()) {
  const dir = fresh(`case-${index + 1}`);
  await parity(dir, ['init', '--no-discover', '--baseline', url, '--candidate', url]);
  mkdirSync(join(dir, 'elsewhere'), { recursive: true });
  writeFileSync(join(dir, file), content);
  const before = readFileSync(join(dir, 'parity.yaml'), 'utf8');
  const imported = await parity(dir, ['import', file]);
  const after = readFileSync(join(dir, 'parity.yaml'), 'utf8');
  const said = imported.all.split('\n').find((l) => l.includes('~ parity.yaml')) ?? '(no "~ parity.yaml" line)';
  const validate = await parity(dir, ['validate']);
  // `validate` once wrote "1 scenarios selected" and now writes "1 scenario selected": the count
  // is read in either spelling, or the control below could never hold again.
  const selected = /(\d+) scenarios? selected/.exec(validate.all)?.[1];
  const compare = await parity(dir, ['compare']);
  const headline = compare.all.split('\n').find((l) => /✗|✓/.test(l))?.trim();
  console.log(`\n[${index + 1}] ${title}`);
  console.log(`    $ parity import ${file}   -> exit ${imported.code}`);
  console.log(`      ${said.trim()}`);
  console.log(`    parity.yaml changed: ${before !== after}`);
  console.log(`    parity validate: ${selected} scenarios selected; parity compare: exit ${compare.code}  ${headline}`);
  const claimed = said.includes('~ parity.yaml');
  if (title.startsWith('control')) controlOk = claimed && before !== after && Number(selected) > 0;
  else if (claimed && before === after && imported.code === 0 && selected === '0' && compare.code === 4) reproduced += 1;
}
server.close();
console.log(`\n${reproduced} of 4 imports reported the source as added, exited 0, and changed nothing (control behaved: ${controlOk}).`);
process.exit(reproduced === 4 && controlOk ? 0 : 1);
