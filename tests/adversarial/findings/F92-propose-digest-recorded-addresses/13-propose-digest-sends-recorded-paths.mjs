// Finding (not round 2; found while sweeping every place data leaves the machine): the digest that
// `parity propose --provider anthropic --allow-external` sends to an external model provider holds
// the address of every recorded or hand-written request verbatim: a secret that is a path segment
// (`/api/reset/<token>`) and a query string written in the path. The module says "never the
// values of recorded requests". Nothing is sent here: `--show-request` prints the digest and stops.
// No server is needed. Exit 0 when reproduced, 1 when not.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-13`;
const S = { path_segment: 'PATHTOK-u1u1v2v2w3w3x4x4', query_in_path: 'INPATHQ-0a0a1b1b2c2c3d3d', query_map: 'QTOKEN-c3c3d4d4e5e5f6f6', header: 'XAUTH-e1e1f2f2a3a3b4b4', body: 'BODYPASS-c5c5d6d6e7e7f8f8' };

function parity(args, cwd) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1' }; // CI is not passed on; no provider key either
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
writeFileSync(path.join(WORK, 'parity.yaml'), 'version: 1\nenvironments:\n  baseline: { url: "http://127.0.0.1:9" }\n  candidate: { url: "http://127.0.0.1:9" }\nsources:\n  - openapi: ./openapi.yaml\n  - requests: ./calls.yaml\n');
writeFileSync(path.join(WORK, 'openapi.yaml'), 'openapi: 3.0.3\ninfo: { title: t, version: "1" }\npaths:\n  /users:\n    get:\n      responses: { "200": { description: ok } }\n');
// What `parity import` writes for a recording (reproduction 03), plus one request written by hand.
writeFileSync(path.join(WORK, 'calls.yaml'), `requests:
  - { name: reset, path: /api/reset/${S.path_segment} }
  - { name: groups, path: "/api/groups?auth=${S.query_in_path}", headers: { X-Auth: ${S.header} } }
  - { name: positions, path: /api/positions, query: { access_token: ${S.query_map} } }
  - { name: login, method: POST, path: /api/session, body: { email: admin@example.com, password: ${S.body} } }
`);
const run = await parity(['propose', '--provider', 'anthropic', '--show-request'], WORK);
console.log(`parity propose --provider anthropic --show-request → exit ${run.code}`);
const start = run.out.indexOf('"observed_requests"');
console.log(run.out.slice(start, start + 620).split('\n').map((l) => `   ${l}`).join('\n'));
const found = Object.fromEntries(Object.entries(S).map(([name, secret]) => [name, run.out.includes(secret)]));
console.log(`\nin what would be sent: ${JSON.stringify(found)}`);
const reproduced = found.path_segment && found.query_in_path;
console.log(reproduced ? 'REPRODUCED: recorded addresses, with the secrets in them, are part of the digest' : 'not reproduced');
process.exit(reproduced ? 0 : 1);
