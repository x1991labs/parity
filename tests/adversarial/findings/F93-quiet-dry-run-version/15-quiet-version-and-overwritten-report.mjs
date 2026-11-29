#!/usr/bin/env node
// E9 / E13 and the version lead, four small things with one cause each:
//  a. `parity --version` prints the crate version only (main.rs:27-29: clap `version`), so a binary
//     built before a fix cannot be told from one built after it.
//  b. `-q` ("Only print the result") removes 9 of ~150 lines on the bundled example: every line of
//     the report is written with `Style::line`, which ignores `quiet` (ui.rs:69-75, :298-498);
//     only the header and footer use `say` (ui.rs:165-172, main.rs:716-725).
//  c. `parity compare --dry-run` (and a `--filter` that matches nothing) overwrites
//     .parity/report.json (main.rs:659-670, unconditional), so the proposals of the last real run
//     are gone: `parity rules` lists none and `parity rules accept <id>` no longer knows the rule.
//  d. After `-o FILE` the footer still says `view     parity report --open`, which renders the
//     default report path, not the file just written (main.rs:721-723).
// Exit 0: all four reproduced. Exit 1: otherwise.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, realpathSync, readFileSync, writeFileSync, cpSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parityBinary, repositoryRoot, scratchRoot } from '../../lib/local.mjs';

const BIN = parityBinary;
const REPO = repositoryRoot;
const HERE = scratchRoot;
const ROOT = join(HERE, 'work-15');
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
const results = {};

// a.
const version = await parity(fresh('a'), ['--version']);
console.log(`[a] $ parity --version -> "${version.all.trim()}"`);
results.a = version.all.trim() === 'parity 0.1.0';

// b. The bundled example, as shipped.
const { createShop } = await import(`${REPO}/examples/shop-api/server.mjs`);
const shop = (variant) => { const s = createShop({ variant }); return listen((req, res) => s.server.emit('request', req, res)); };
const [sa, sb] = [await shop('baseline'), await shop('candidate')];
const dirB = fresh('b');
for (const item of ['parity.yaml', 'openapi.yaml', 'tests']) cpSync(`${REPO}/examples/shop-api/${item}`, join(dirB, item), { recursive: true });
const flags = ['--baseline', sa.url, '--candidate', sb.url];
const normal = await parity(dirB, ['compare', ...flags]);
const quiet = await parity(dirB, ['compare', '-q', ...flags]);
sa.server.close(); sb.server.close();
const count = (t) => t.trimEnd().split('\n').length;
const repeated = (t, re) => t.split('\n').filter((l) => re.test(l)).length;
console.log(`\n[b] bundled example: ${count(normal.all)} lines; with -q: ${count(quiet.all)} lines; longest line ${Math.max(...normal.all.split('\n').map((l) => l.length))} characters`);
console.log(`    "Not checked for nondeterminism: the scenario makes mutating requests" appears ${repeated(normal.all, /Not checked for nondeterminism/)} times; "never reads state back" ${repeated(normal.all, /never reads state back/)} times`);
writeFileSync(join(dirB, 'transcript.txt'), normal.all);
writeFileSync(join(dirB, 'transcript-quiet.txt'), quiet.all);
const lines = normal.all.split('\n');
const from = lines.findIndex((l) => /POST \/customers · valid request, seeded sample 1/.test(l));
const worst = lines.slice(from, from + 30);
const boilerplate = worst.filter((l) => /Not checked for nondeterminism|`execution.replay_mutating` to check it|never reads state back/.test(l)).length;
console.log(`    30 consecutive lines of it (full transcript: ${join(dirB, 'transcript.txt')}); ${boilerplate} of the 30 are the same two notes repeated:`);
for (const l of worst) console.log('    | ' + l);
results.b = count(quiet.all) > 0.9 * count(normal.all) && count(normal.all) > 120;

// c. and d. A small project with one proposal.
const T0 = Date.parse('2026-11-01T10:00:00.000Z');
const api = (aheadMs) => listen((req, res) => {
  const ok = req.url === '/orders/42';
  res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json' });
  res.end(JSON.stringify(ok ? { number: 42, created_at: new Date(T0 + aheadMs).toISOString() } : { error: 'no such route' }));
});
const [a, b] = [await api(0), await api(1000)];
const dir = fresh('c');
writeFileSync(join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n  candidate:\n    url: ${b.url}\nsources:\n  - requests: ./requests.yaml\n`);
writeFileSync(join(dir, 'requests.yaml'), 'requests:\n  - name: order\n    path: /orders/42\n');
const real = await parity(dir, ['compare']);
const id = /r-[0-9a-f]{8}/.exec(real.all)?.[0];
const before = JSON.parse(readFileSync(join(dir, '.parity/report.json'), 'utf8')).suggestions.length;
const dry = await parity(dir, ['compare', '--dry-run']);
const after = JSON.parse(readFileSync(join(dir, '.parity/report.json'), 'utf8')).suggestions?.length ?? 0;
const accept = await parity(dir, ['rules', 'accept', id]);
console.log(`\n[c] $ parity compare -> proposes ${id}; proposals in .parity/report.json: ${before}`);
console.log(`    $ parity compare --dry-run -> exit ${dry.code}; proposals in .parity/report.json: ${after}`);
console.log(`    $ parity rules accept ${id} -> exit ${accept.code}: ${accept.all.trim().split('\n')[0]}`);
results.c = before === 1 && after === 0 && accept.code === 3;

const dirD = fresh('d');
writeFileSync(join(dirD, 'parity.yaml'), readFileSync(join(dir, 'parity.yaml'), 'utf8'));
writeFileSync(join(dirD, 'requests.yaml'), readFileSync(join(dir, 'requests.yaml'), 'utf8'));
const out = await parity(dirD, ['compare', '-o', 'out/run-1.json']);
const footer = out.all.split('\n').filter((l) => /^\s+(report|view)\s/.test(l)).map((l) => l.trim());
const open = await parity(dirD, ['report']);
console.log(`\n[d] $ parity compare -o out/run-1.json -> footer: ${JSON.stringify(footer)}`);
console.log(`    default report exists: ${existsSync(join(dirD, '.parity/report.json'))}; $ parity report -> exit ${open.code}: ${open.all.trim().split('\n')[0]}`);
results.d = footer.some((l) => /view\s+parity report --open/.test(l)) && !existsSync(join(dirD, '.parity/report.json')) && open.code === 3;
a.server.close(); b.server.close();

console.log('\nreproduced:', JSON.stringify(results));
process.exit(Object.values(results).every(Boolean) ? 0 : 1);
