#!/usr/bin/env node
// E12: the bundled example's server starts nothing and says nothing when the path it is run by
// differs from its real path (a symlink in it, as with /tmp on macOS, or a space).
//   examples/shop-api/server.mjs:320: `if (import.meta.url === `file://${process.argv[1]}`)`.
//   `import.meta.url` is the resolved, percent-encoded URL; `process.argv[1]` is the path as typed.
// A first user who copies the example somewhere under /tmp, or into "My Projects", runs the two
// `node server.mjs` commands from the README, sees no error, and then gets "connection refused"
// from `parity compare` for every scenario.
// The copy is made under this script's scratch directory; the repository is not touched.
// Exit 0: reproduced. Exit 1: not reproduced (for example on a system where /tmp is not a symlink).
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, realpathSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { repositoryRoot, scratchRoot } from '../../lib/local.mjs';

const REPO = repositoryRoot;
const HERE = scratchRoot;
const ROOT = join(HERE, 'work-20');
rmSync(ROOT, { recursive: true, force: true });
mkdirSync(join(ROOT, 'with space'), { recursive: true });
cpSync(`${REPO}/examples/shop-api/server.mjs`, join(ROOT, 'server.mjs'));
cpSync(`${REPO}/examples/shop-api/server.mjs`, join(ROOT, 'with space', 'server.mjs'));

// Runs `node <path> --variant baseline --port 0` for up to 1.5 s and reports what it did.
const start = (path, cwd) => new Promise((resolve) => {
  const child = spawn('node', [path, '--variant', 'baseline', '--port', '0'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let exited = null;
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  child.on('close', (code) => { exited = code; });
  setTimeout(() => {
    const running = exited === null;
    if (running) child.kill('SIGTERM');
    setTimeout(() => resolve({ running, exited, out: out.trim() }), 200);
  }, 1500);
});
const real = realpathSync(ROOT);
const cases = [
  ['the path as typed, through the /tmp symlink', join(ROOT, 'server.mjs'), ROOT],
  ['a directory with a space in its name, relative path', 'server.mjs', join(real, 'with space')],
  ['control: the resolved path, no space', join(real, 'server.mjs'), real],
];
const results = [];
for (const [title, path, cwd] of cases) {
  const r = await start(path, cwd);
  results.push(r);
  console.log(`${title}\n  $ node ${path} --variant baseline --port 0\n  ${r.running ? 'listening' : `exited ${r.exited}`}; output: ${r.out ? JSON.stringify(r.out.split('\n')[0]) : '(none)'}`);
}
const silent = (r) => !r.running && r.exited === 0 && r.out === '';
const ok = (ROOT !== real ? silent(results[0]) : true) && silent(results[1]) && results[2].running && /listening/.test(results[2].out);
console.log(`\nreproduced: ${ok}${ROOT === real ? ' (this system has no symlink in /tmp; only the space case applies)' : ''}`);
process.exit(ok ? 0 : 1);
