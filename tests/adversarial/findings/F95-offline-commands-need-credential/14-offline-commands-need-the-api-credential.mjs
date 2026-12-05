#!/usr/bin/env node
// E11: once parity.yaml refers to `${API_TOKEN}` (which is what `parity init --bearer-env` writes),
// every command that reads the configuration needs that variable in the environment, including
// the ones that send nothing and never use it: validate, compare --dry-run, propose, and every
// `parity rules` action (list, show, accept, reject, remove).
//   crates/parity-engine/src/config.rs: `Config::load` expands `${NAME}` eagerly and fails on an
//   unset variable; crates/parity-cli/src/rules.rs:63-72 and main.rs:334-344 call it for commands
//   that only need the rules path, the sources or the report.
// A reviewer who wants to look at the proposed rules of a colleague's run, or a pre-commit hook
// running `parity validate`, has to export a (dummy) API credential first.
// Exit 0: reproduced. Exit 1: not reproduced.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const BIN = parityBinary;
const HERE = scratchRoot;
const DIR0 = join(HERE, 'work-14');
rmSync(DIR0, { recursive: true, force: true });
mkdirSync(DIR0, { recursive: true });
mkdirSync(join(HERE, 'home'), { recursive: true });
const dir = realpathSync(DIR0);
const parity = (args, env = {}) => new Promise((resolve) => {
  const child = spawn(BIN, args, { cwd: dir, env: { PATH: '/usr/bin:/bin', HOME: join(HERE, 'home'), LANG: 'en_US.UTF-8', TERM: 'dumb', NO_COLOR: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let all = '';
  child.stdout.on('data', (d) => (all += d));
  child.stderr.on('data', (d) => (all += d));
  child.on('close', (code) => resolve({ code, all }));
});
const T0 = Date.parse('2026-11-01T10:00:00.000Z');
const api = (aheadMs) => new Promise((resolve) => {
  const server = createServer((req, res) => {
    const ok = req.url === '/orders/42';
    res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(ok ? { number: 42, created_at: new Date(T0 + aheadMs).toISOString() } : { error: 'no such route' }));
  });
  server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
});
const [a, b] = [await api(0), await api(1000)];
// The configuration as `parity init --bearer-env API_TOKEN` writes its credentials.
writeFileSync(join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n    auth:\n      bearer: \${API_TOKEN}\n  candidate:\n    url: ${b.url}\n    auth:\n      bearer: \${API_TOKEN}\nsources:\n  - requests: ./requests.yaml\n`);
writeFileSync(join(dir, 'requests.yaml'), 'requests:\n  - name: order\n    path: /orders/42\n');
const first = await parity(['compare'], { API_TOKEN: 'tok-1234567890abcdef' });
a.server.close(); b.server.close();
const id = /r-[0-9a-f]{8}/.exec(first.all)?.[0];
console.log(`$ API_TOKEN=… parity compare -> exit ${first.code}; proposed rule ${id}`);
console.log('\nNow without API_TOKEN in the environment (nothing below sends a request):');
const commands = [['validate'], ['compare', '--dry-run'], ['rules'], ['rules', 'show', id], ['rules', 'accept', id], ['rules', 'reject', id], ['rules', 'remove', id], ['propose'], ['report']];
const results = [];
for (const args of commands) {
  const run = await parity(args);
  results.push({ args, run });
  console.log(`$ parity ${args.join(' ')}   -> exit ${run.code}: ${run.all.trim().split('\n')[0].trim()}`);
}
const needs = results.filter(({ run }) => run.code === 3 && /environment variable not set: API_TOKEN/.test(run.all)).map(({ args }) => args.join(' '));
console.log(`\n${needs.length} of ${commands.length} offline commands stop on the missing API credential.`);
const ok = Boolean(id) && needs.length === 8 && results.at(-1).run.code === 0;
process.exit(ok ? 0 : 1);
