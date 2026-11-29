// Finding: request resolution (round 2, item 4) looks at every whole query value of a scenario,
// credentials included. When an API key travelling in the query is also an identifier with an
// established pair (a list of keys, paired by name), (1) the candidate is sent ANOTHER key than
// the scenario wrote ("rewriting must not modify credentials"), (2) `request.resolved` prints
// both keys in clear beside a URL whose `api_key` is `[REDACTED]`, and the upload carries that
// at every level, (3) `request.written` is the address without its query, so the report does
// not show what was replaced. Exit 0 when reproduced, 1 when not.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-11`;
const KEY_B = 'apikey_b_3f9a1c7e2d5b4a68';
const KEY_C = 'apikey_c_8b3e6d0a5f1c9e7d';

function listen(handler) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      seen.push({ url: req.url, body });
      const out = handler(req) ?? { status: 404, json: { error: 'not found' } };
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

// An API whose key-management list shows the keys by their own value, and whose reads take the key in the query.
const api = (mine, other) => (req) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/keys') return { json: [{ id: mine, name: 'ci' }, { id: other, name: 'ops' }] };
  if (u.pathname === '/devices') return { json: [{ serial: 'A-1' }] };
  return null;
};

let done = null;
for (let attempt = 0; attempt < 8 && !done; attempt++) {
  const [b, c, sink] = [await listen(api(KEY_B, 'apikey_b_other00000000')), await listen(api(KEY_C, 'apikey_c_other11111111')), await listen(() => ({ json: {} }))];
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  writeFileSync(path.join(WORK, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - requests: ./calls.yaml\nidentity:\n  resources:\n    - { name: keys, request: GET /keys, key: [name] }\n`);
  // As `parity import` writes a recorded request whose key was in the query (see reproduction 03).
  writeFileSync(path.join(WORK, 'calls.yaml'), `requests:\n  - name: devices\n    path: /devices\n    query: { api_key: ${KEY_B} }\n`);
  const run = await parity(['compare'], WORK);
  await parity(['upload', '--api-url', sink.url, '--upload-data', 'outline'], WORK, { PARITY_TOKEN: 'local-upload-token-000000' });
  const sent = sink.seen.map((r) => r.body).join('');
  const candidateSaw = [...new Set(c.seen.filter((r) => r.url.startsWith('/devices')).map((r) => r.url))];
  await Promise.all([b.close(), c.close(), sink.close()]);
  if (/os error 49|could not connect|connection refused/.test(run.out) || !sent) { await sleep(10000); continue; }
  done = { run, sent, candidateSaw };
}
if (!done) { console.log('could not get a run through (no free local ports)'); process.exit(2); }

const report = JSON.parse(readFileSync(path.join(WORK, '.parity/report.json'), 'utf8'));
const scenario = report.scenarios[0];
const request = scenario.steps[0].candidate.request;
console.log(`compare exit ${done.run.code}; ${scenario.name}: ${scenario.outcome}`);
console.log(`the scenario wrote:            GET /devices?api_key=${KEY_B}`);
console.log(`the candidate received:        ${JSON.stringify(done.candidateSaw)}`);
console.log(`report, candidate request.url:      ${request.url}`);
console.log(`report, candidate request.written:  ${request.written}`);
console.log(`report, candidate request.resolved: ${JSON.stringify(request.resolved)}`);
console.log(`upload at \`outline\` holds the baseline's key: ${done.sent.includes(KEY_B)}; the candidate's key: ${done.sent.includes(KEY_C)}`);
const rewritten = done.candidateSaw.some((u) => u.includes(KEY_C));
const printed = (request.resolved ?? []).some((line) => line.includes(KEY_B) && line.includes(KEY_C)) && request.url.includes('REDACTED');
console.log(rewritten && printed ? 'REPRODUCED: a credential in the query was rewritten for the candidate, and both values are printed by `resolved` and uploaded' : 'not reproduced');
process.exit(rewritten && printed ? 0 : 1);
