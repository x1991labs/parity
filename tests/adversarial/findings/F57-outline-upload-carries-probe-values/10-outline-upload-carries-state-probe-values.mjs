// Finding: an upload at `outline` ("no returned values at all") still carries the values the
// `state.verify` probes returned: `disclose()` reduces `scenarios[].steps[].differences` and never
// looks at `report.state.differences`. Both differing values and the message that quotes them go up.
// Exit 0 when reproduced, 1 when not.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-10`;
const VALUE_B = 'owner-ada.lovelace@corp.example';
const VALUE_C = 'owner-eve.moneypenny@corp.example';

function listen(handler) {
  const bodies = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => { bodies.push(body); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(handler(req))); });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, bodies, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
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
const api = (value) => (req) => (req.url.startsWith('/admin/account') ? { plan: 'team', owner: value } : { ok: true });

let done = null;
for (let attempt = 0; attempt < 8 && !done; attempt++) {
  const [b, c, sink] = [await listen(api(VALUE_B)), await listen(api(VALUE_C)), await listen(() => ({}))];
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  writeFileSync(path.join(WORK, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - requests:\n      - { name: health, path: /health }\nstate:\n  verify:\n    - request: GET /admin/account\n`);
  const run = await parity(['compare'], WORK);
  const up = await parity(['upload', '--api-url', sink.url, '--upload-data', 'outline'], WORK, { PARITY_TOKEN: 'local-upload-token-000000' });
  const sent = sink.bodies.join('');
  await Promise.all([b.close(), c.close(), sink.close()]);
  if (/os error 49|could not connect|connection refused/.test(run.out) || !sent) { await sleep(10000); continue; }
  done = { run, up, sent };
}
if (!done) { console.log('could not get a run through (no free local ports)'); process.exit(2); }
const sent = JSON.parse(done.sent);
console.log(`compare exit ${done.run.code}; state: ${sent.state.status}; run.shared: ${sent.run.shared}`);
console.log(`the CLI said: ${done.up.out.trim().split('\n').map((l) => l.trim()).join(' | ')}`);
console.log(`uploaded state.differences: ${JSON.stringify(sent.state.differences.map((d) => ({ path: d.path, baseline: d.baseline, candidate: d.candidate, message: d.message })))}`);
const reproduced = done.sent.includes(VALUE_B) && done.sent.includes(VALUE_C);
console.log(reproduced ? 'REPRODUCED: returned values leave the machine at `outline`' : 'not reproduced');
process.exit(reproduced ? 0 : 1);
