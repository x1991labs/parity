// Finding: when a password supplied through `${ENV}` makes the environment URL unparsable (it
// holds `/`, `#` or `?` and was not percent-encoded, the usual mistake), the configuration error
// prints the interpolated URL, password included, on the terminal. `validate` and `compare` both.
// No server is needed: the configuration is refused before any request. Exit 0 when reproduced.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-06`;
const PASSWORD = 'Up/w#rd-SECRET-0123456789';

function parity(args, cwd, extra = {}) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1', ...extra }; // CI is not passed on
  return new Promise((resolve) => {
    const child = spawn(PARITY, args, { cwd, env });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
writeFileSync(path.join(WORK, 'parity.yaml'), 'version: 1\nenvironments:\n  baseline: { url: "https://ci:${STAGING_PASSWORD}@staging.example.test" }\n  candidate: { url: "https://ci:${STAGING_PASSWORD}@preview.example.test" }\nsources:\n  - requests:\n      - { name: health, path: /health }\n');
let leaked = 0;
for (const command of [['validate'], ['compare'], ['compare', '--ci'], ['compare', '--dry-run']]) {
  const run = await parity(command, WORK, { STAGING_PASSWORD: PASSWORD });
  const has = run.out.includes(PASSWORD);
  leaked += has ? 1 : 0;
  console.log(`parity ${command.join(' ')} → exit ${run.code}; password printed: ${has}`);
  console.log(`   ${run.out.trim().split('\n').join('\n   ')}`);
}
// The same root cause on another command: `parity init` prints the environment URLs as given.
// (Discovery asks a closed loopback port; nothing listens there.)
const INIT_PASSWORD = 'InitPw-SECRET-9876543210';
const initDir = path.join(WORK, 'init');
mkdirSync(initDir, { recursive: true });
const init = await parity(['init', '--baseline', `http://ci:${INIT_PASSWORD}@127.0.0.1:9`, '--candidate', `http://ci:${INIT_PASSWORD}@127.0.0.1:9`], initDir);
const times = init.out.split(INIT_PASSWORD).length - 1;
leaked += times ? 1 : 0;
console.log(`parity init --baseline http://ci:<password>@127.0.0.1:9 … → exit ${init.code}; password printed ${times} times`);
for (const line of init.out.split('\n').filter((l) => l.includes(INIT_PASSWORD))) console.log(`   ${line.trim()}`);
console.log(leaked ? 'REPRODUCED: a credential in an environment URL is printed outside the redactor' : 'not reproduced');
process.exit(leaked ? 0 : 1);
