// Finding: a secret an environment issues during a workflow is recognised as one where it is
// returned (the member is `reset_token`: its body value, its difference and the extracted
// variable are all `[REDACTED]`), and is then written in clear wherever a later step USES it:
// the request URL (path or a query parameter with an ordinary name), a request header with an
// ordinary name, the request body. The URL is part of an upload at every level, `outline` included.
// Exit 0 when reproduced, 1 when not.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-04`;
const TOKEN_B = 'RESETTOKb-7a7a8b8b9c9c0d0d';
const TOKEN_C = 'RESETTOKc-1e1e2f2f3a3a4b4b';

function listen(handler) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      seen.push(body);
      const out = handler(req, body) ?? { status: 404, json: { error: 'not found' } };
      res.writeHead(out.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.json));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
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

const api = (token) => (req, body) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/password-resets') return { status: 201, json: { reset_token: token, expires_in: 600 } };
  if (u.pathname === `/reset/${token}`) return { json: { ok: true } };
  if (u.pathname === '/confirm') return { json: { ok: req.headers['x-reset'] === token } };
  if (u.pathname === '/verify') return { json: { ok: u.searchParams.get('code') === token } };
  if (u.pathname === '/finish') return { json: { ok: body.includes(token) } };
  return null;
};

let done = null;
for (let attempt = 0; attempt < 8 && !done; attempt++) {
  const [b, c, sink] = [await listen(api(TOKEN_B)), await listen(api(TOKEN_C)), await listen(() => ({ json: {} }))];
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  writeFileSync(path.join(WORK, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - workflows: ./flow.yaml\n`);
  writeFileSync(path.join(WORK, 'flow.yaml'), `name: reset a password
steps:
  - id: ask
    request: { method: POST, path: /password-resets, body: { email: ada@corp.example } }
    extract:
      reset_token: $.reset_token
  - id: open
    request: GET /reset/{{reset_token}}
  - id: confirm
    request: { method: GET, path: /confirm, headers: { X-Reset: "{{reset_token}}" } }
  - id: verify
    request: GET /verify?code={{reset_token}}
  - id: finish
    request: { method: POST, path: /finish, body: { code: "{{reset_token}}" } }
`);
  const run = await parity(['compare', '--summary', 'summary.md', '--junit', 'junit.xml'], WORK);
  const payloads = {};
  for (const level of ['differences', 'outline']) {
    const before = sink.seen.length;
    await parity(['upload', '--api-url', sink.url, '--upload-data', level], WORK, { PARITY_TOKEN: 'local-upload-token-000000' });
    payloads[level] = sink.seen.slice(before).join('');
  }
  await Promise.all([b.close(), c.close(), sink.close()]);
  if (/os error 49|could not connect|connection refused/.test(run.out) || !payloads.differences) { await sleep(10000); continue; }
  done = { run, payloads };
}
if (!done) { console.log('could not get a run through (no free local ports)'); process.exit(2); }

const json = readFileSync(path.join(WORK, '.parity/report.json'), 'utf8');
const report = JSON.parse(json);
const steps = report.scenarios[0].steps;
console.log(`compare exit ${done.run.code}; ${report.scenarios[0].name}: ${report.scenarios[0].outcome}${report.scenarios[0].reason_code ? `:${report.scenarios[0].reason_code}` : ''}`);
console.log('\n-- where the token is RETURNED, the report withholds it:');
console.log(`   response body:      ${JSON.stringify(steps[0].baseline.response.body)}`);
console.log(`   difference:         ${JSON.stringify(steps[0].differences.map((d) => [d.path, d.baseline, d.candidate, d.unsettled]))}`);
console.log(`   extracted variable: ${JSON.stringify(steps[0].extracted)}`);
console.log('\n-- where the token is USED, the same report writes it:');
for (const step of steps.slice(1)) {
  const r = step.baseline.request;
  console.log(`   ${step.id}: url ${r.url}${r.headers['x-reset'] ? `  header x-reset: ${r.headers['x-reset']}` : ''}${r.body ? `  body ${JSON.stringify(r.body)}` : ''}`);
}
const n = { 'report.json': count(json, TOKEN_B) + count(json, TOKEN_C), 'upload (differences, the default)': count(done.payloads.differences, TOKEN_B) + count(done.payloads.differences, TOKEN_C), 'upload (outline)': count(done.payloads.outline, TOKEN_B) + count(done.payloads.outline, TOKEN_C) };
console.log(`\n-- occurrences of the two issued tokens: ${JSON.stringify(n)}`);
const reproduced = n['report.json'] > 0 && n['upload (outline)'] > 0 && steps[0].extracted.baseline.reset_token === '[REDACTED]';
console.log(reproduced ? 'REPRODUCED: a value the run itself redacts as a secret is written, and uploaded, where it is used' : 'not reproduced');
process.exit(reproduced ? 0 : 1);
