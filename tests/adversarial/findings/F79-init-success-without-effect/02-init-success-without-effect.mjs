#!/usr/bin/env node
// `parity init` reporting success, or a next step, that does not hold (E8 and siblings).
//  a. `init --openapi FILE` prints "Found FILE" for a file that does not exist (init.rs:209, :348).
//  b. With no description, "Next: 2. parity compare" leads to "Nothing was compared", exit 4 (init.rs:366-371).
//  c. An import made before init is ignored: init looks only for *.yaml directly in tests/parity
//     (init.rs:195-201) and the importer writes tests/parity/requests/<name>.yaml (import.rs:217).
//  d. The hint init prints itself ("parity init --bearer-env NAME --force") rewrites parity.yaml from
//     the template and drops every source and edit made since, without a word (init.rs:322-325).
// Exit 0: all four reproduced. Exit 1: otherwise.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const BIN = parityBinary;
const HERE = scratchRoot;
const ROOT = join(HERE, 'work-02');
rmSync(ROOT, { recursive: true, force: true });
mkdirSync(join(HERE, 'home'), { recursive: true });
const fresh = (name) => { const d = join(ROOT, name); mkdirSync(d, { recursive: true }); return realpathSync(d); };
const parity = (cwd, args, env = {}) => new Promise((resolve) => {
  const child = spawn(BIN, args, { cwd, env: { PATH: '/usr/bin:/bin', HOME: join(HERE, 'home'), LANG: 'en_US.UTF-8', TERM: 'dumb', NO_COLOR: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let all = '';
  child.stdout.on('data', (d) => (all += d));
  child.stderr.on('data', (d) => (all += d));
  child.on('close', (code) => resolve({ code, all }));
});
const SPEC = `openapi: 3.0.0
info: {title: t, version: '1'}
components:
  securitySchemes:
    bearer: {type: http, scheme: bearer}
security:
  - bearer: []
paths:
  /items:
    get:
      security: []
      responses:
        '200': {description: ok}
`;
let serveSpec = false;
const server = createServer((req, res) => {
  if (serveSpec && req.url === '/openapi.yaml') { res.writeHead(200, { 'content-type': 'application/yaml' }); return res.end(SPEC); }
  const ok = req.url === '/items';
  res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json' });
  res.end(ok ? '{"items":[{"sku":"a","price":1}]}' : '{"error":"no such route"}');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}`;
const line = (text, re) => text.split('\n').find((l) => re.test(l))?.trim() ?? '(none)';
const sources = (dir) => readFileSync(join(dir, 'parity.yaml'), 'utf8').split('\n').filter((l) => /^\s+- (openapi|requests|workflows|postman|har|curl):/.test(l)).map((l) => l.trim());
const results = {};

// a. A description that is not there is "Found".
{
  const dir = fresh('a');
  const init = await parity(dir, ['init', '--no-discover', '--openapi', './api-description.yaml', '--baseline', url, '--candidate', url]);
  const compare = await parity(dir, ['compare']);
  console.log('[a] $ parity init --openapi ./api-description.yaml   (no such file)');
  console.log(`      exit ${init.code}: ${line(init.all, /Found/)}`);
  console.log(`    $ parity compare -> exit ${compare.code}: ${line(compare.all, /error:/)}`);
  results.a = init.code === 0 && /Found \.\/api-description\.yaml/.test(init.all) && compare.code === 3;
}

// b. The next step init names cannot work.
{
  const dir = fresh('b');
  const init = await parity(dir, ['init', '--baseline', url, '--candidate', url]);
  const next = init.all.split('\n').filter((l) => /^\s+(Next:|\d\. )/.test(l)).map((l) => l.trim());
  const compare = await parity(dir, ['compare']);
  console.log('\n[b] $ parity init   (the baseline serves no description)');
  for (const l of next) console.log(`      ${l}`);
  console.log(`    $ parity compare -> exit ${compare.code}: ${line(compare.all, /✗|✓/)}`);
  results.b = next.some((l) => /2\. parity compare/.test(l)) && compare.code === 4 && /Nothing was compared/.test(compare.all);
}

// c. Import first (as import's own message directs), then init.
{
  const dir = fresh('c');
  writeFileSync(join(dir, 'calls.sh'), `curl ${url}/items\n`);
  const imported = await parity(dir, ['import', 'calls.sh']);
  const init = await parity(dir, ['init', '--baseline', url, '--candidate', url]);
  const compare = await parity(dir, ['compare']);
  console.log('\n[c] $ parity import calls.sh   (no parity.yaml yet)');
  console.log(`      ${line(imported.all, /No parity.yaml/)}`);
  console.log(`    $ parity init -> ${line(init.all, /No API description|Found/)}`);
  console.log(`      active sources in parity.yaml: ${JSON.stringify(sources(dir))}`);
  console.log(`    $ parity compare -> exit ${compare.code}: ${line(compare.all, /✗|✓/)}`);
  results.c = sources(dir).length === 0 && /No API description/.test(init.all) && compare.code === 4;
}

// d. Following init's own hint discards the configuration.
{
  const dir = fresh('d');
  serveSpec = true;
  const init = await parity(dir, ['init', '--baseline', url, '--candidate', url]);
  const hint = line(init.all, /To find out: parity init/);
  writeFileSync(join(dir, 'calls.sh'), `curl ${url}/items\n`);
  await parity(dir, ['import', 'calls.sh']);
  // one hand edit, as the output of a first run tells the user to make
  writeFileSync(join(dir, 'parity.yaml'), readFileSync(join(dir, 'parity.yaml'), 'utf8').replace('    - $.timestamp\n', '    - $.timestamp\n    - $.uptime_ms\n'));
  const before = sources(dir);
  const again = await parity(dir, ['init', '--bearer-env', 'API_TOKEN', '--force', '--baseline', url, '--candidate', url], { API_TOKEN: 'tok-1234567890abcdef' });
  const after = sources(dir);
  const text = readFileSync(join(dir, 'parity.yaml'), 'utf8');
  console.log('\n[d] init printed: ' + hint.slice(hint.indexOf('To find out')));
  console.log(`    sources before following it: ${JSON.stringify(before)}; hand-written ignore present: true`);
  console.log(`    $ parity init --bearer-env API_TOKEN --force -> exit ${again.code}; mentions what was replaced: ${/overwr|replac|kept|previous|backup/i.test(again.all)}`);
  console.log(`    sources after: ${JSON.stringify(after)}; hand-written ignore present: ${text.includes('$.uptime_ms')}`);
  results.d = /To find out: parity init --bearer-env NAME --force/.test(hint) && before.length === 2 && after.length === 1 && !text.includes('$.uptime_ms') && again.code === 0 && !/overwr|replac|kept|previous|backup/i.test(again.all);
}
server.close();
console.log('\nreproduced:', JSON.stringify(results));
process.exit(Object.values(results).every(Boolean) ? 0 : 1);
