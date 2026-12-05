// F55: `parity import` does not know every curl option that takes a value. For one it does not
// know, the option's value is read as the address: `--proxy-user user:password` is echoed in the
// note "command N: `...` is not a URL and was skipped", and the value of `--oauth2-bearer` is
// listed as a host the commands address, while the request the command really made is lost.
//
// Written for this suite from the input the review left behind: the script the review lists for
// this finding (03-import-keeps-query-credentials.mjs, under F11) uses neither option.
// Nothing is sent anywhere: only `parity import` runs, on a file of commands. No server is needed.
// Exit 0 when a planted value is printed or a command's own request is lost, 1 when neither.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const WORK = `${scratchRoot}/work`;
const S = { proxy_password: 'PROXYPASS-efef5656ghgh7878', bearer: 'OAUTHB-wwww3333xxxx4444' };

function parity(args, cwd) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1' }; // CI is not passed on
  return new Promise((resolve) => {
    const child = spawn(parityBinary, args, { cwd, env });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}
const walk = (dir) => readdirSync(dir).flatMap((name) => { const p = path.join(dir, name); return statSync(p).isDirectory() ? walk(p) : [p]; });

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
writeFileSync(path.join(WORK, 'calls.sh'), [
  "curl 'http://127.0.0.1:9/api/devices'",
  `curl --oauth2-bearer ${S.bearer} 'http://127.0.0.1:9/api/me'`,
  `curl --proxy-user 'puser:${S.proxy_password}' 'http://127.0.0.1:9/api/statistics'`,
  '',
].join('\n'));

const imported = await parity(['import', 'calls.sh'], WORK);
console.log(`$ parity import calls.sh -> exit ${imported.code}`);
console.log(imported.out.trimEnd().split('\n').map((l) => `   ${l}`).join('\n'));
const written = walk(WORK).filter((f) => /\.ya?ml$/.test(f)).map((f) => readFileSync(f, 'utf8')).join('\n');

let reproduced = false;
const check = (label, ok) => { console.log(`${ok ? 'REPRODUCED' : 'not reproduced'}: ${label}`); if (ok) reproduced = true; };
console.log('');
check('the value of --proxy-user, password included, is printed by the import', imported.out.includes(S.proxy_password));
check('the value of --oauth2-bearer is printed by the import (as a host the commands address)', imported.out.toLowerCase().includes(S.bearer.toLowerCase()));
check('the request the --proxy-user command made (/api/statistics) is not among the imported requests', imported.code === 0 && written.includes('/api/devices') && !written.includes('/api/statistics'));
check('the request the --oauth2-bearer command made (/api/me) is not among the imported requests', imported.code === 0 && written.includes('/api/devices') && !written.includes('/api/me'));
process.exit(reproduced ? 0 : 1);
