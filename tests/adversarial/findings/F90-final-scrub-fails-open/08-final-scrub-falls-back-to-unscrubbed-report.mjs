// Finding: the last pass that removes known secrets from the whole report (runner.rs `scrubbed`)
// serialises the report, rewrites every string, and deserialises it again; when that fails it
// returns the report UNSCRUBBED, silently. It fails whenever a known secret is a substring of a
// value that must deserialise as an enum. A development credential that is literally `secret`
// (six characters, so it is registered) does it as soon as a member named as a secret differs
// (`"unsettled": "secret"`): then nothing the last pass exists for is scrubbed any more, here a
// second, real key in a scenario's address. Exit 0 when reproduced, 1 when not.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-08`;
const TENANT_KEY = 'TENANTKEY-9f8e7d6c5b4a3928';

function listen(side) {
  const server = createServer((req, res) => {
    const p = req.url.split('?')[0];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(p === '/me' ? { id: 1, api_key: side === 'b' ? 'key-of-the-baseline-1111' : 'key-of-the-candidate-2222' } : { ok: true }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const count = (text, needle) => text.split(needle).length - 1;

async function once(label, bearer) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const [b, c] = [await listen('b'), await listen('c')];
    const dir = path.join(WORK, label);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'parity.yaml'), `version: 1
environments:
  baseline: { url: "${b.url}", auth: { bearer: "${bearer}" } }
  candidate: { url: "${c.url}", auth: { bearer: "${bearer}" } }
sources:
  - requests:
      - { name: me, path: /me }
      - { name: tenant items, path: "/tenants/\${TENANT_KEY}/items" }
`);
    const run = await parity(['compare', '--summary', 'summary.md'], dir, { TENANT_KEY });
    await Promise.all([b.close(), c.close()]);
    if (/os error 49|could not connect|connection refused/.test(run.out)) { await sleep(10000); continue; }
    const json = readFileSync(path.join(dir, '.parity/report.json'), 'utf8');
    const n = { 'report.json': count(json, TENANT_KEY), terminal: count(run.out, TENANT_KEY), 'summary.md': count(readFileSync(path.join(dir, 'summary.md'), 'utf8'), TENANT_KEY) };
    console.log(`== bearer token "${bearer}": exit ${run.code}; occurrences of the tenant key (\${TENANT_KEY}, a registered secret): ${JSON.stringify(n)}`);
    const line = run.out.split('\n').find((l) => l.includes(TENANT_KEY));
    if (line) console.log(`   terminal: …${line.trim().slice(0, 170)}…`);
    const report = JSON.parse(json);
    console.log(`   source.operation of the scenario: ${report.scenarios.find((s) => s.name === 'tenant items').source.operation}`);
    return n['report.json'] + n.terminal + n['summary.md'];
  }
  throw new Error('could not get a run through (no free local ports)');
}

const withWord = await once('bearer-is-the-word-secret', 'secret');
const control = await once('another-bearer', 'another-bearer-value');
const reproduced = withWord > 0 && control === 0;
console.log(reproduced ? '\nREPRODUCED: with a credential that is the word `secret`, the final scrub is skipped and another registered secret is written' : '\nnot reproduced');
process.exit(reproduced ? 0 : 1);
