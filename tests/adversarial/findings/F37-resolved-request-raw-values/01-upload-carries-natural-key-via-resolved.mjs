// Finding: an upload at the default level (`differences`), and at `outline`, carries the value a
// resource was paired on (an e-mail) and both identifiers, through `request.resolved` (round 2,
// item 4). `disclose()` reduces the same label everywhere else in the copy.
// Exit 0 when reproduced, 1 when not.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-01`;
const EMAIL = 'ada.lovelace@corp.example';

function listen(handler) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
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
const count = (text, needle) => text.split(needle).length - 1;

// The same two users in both environments, each environment with its own identifiers.
const api = (side) => (req) => {
  const users = [
    { id: side === 'b' ? 'usr_b_0001' : 'usr_c_9001', email: EMAIL, name: 'Ada', role: 'admin' },
    { id: side === 'b' ? 'usr_b_0002' : 'usr_c_9002', email: 'bob.builder@corp.example', name: 'Bob', role: 'member' },
  ];
  const p = req.url.split('?')[0];
  if (p === '/users') return { json: users };
  const one = /^\/users\/([^/]+)$/.exec(p);
  const found = one && users.find((u) => u.id === one[1]);
  return found ? { json: found } : null;
};

let result = null;
for (let attempt = 0; attempt < 8 && !result; attempt++) {
  const [b, c, sink] = [await listen(api('b')), await listen(api('c')), await listen(() => ({ json: { run: { url: 'http://local/run/1' } } }))];
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  writeFileSync(path.join(WORK, 'parity.yaml'), `version: 1
environments:
  baseline: { url: "${b.url}" }
  candidate: { url: "${c.url}" }
sources:
  - requests: ./calls.yaml
identity:
  resources:
    - { name: users, request: GET /users, key: [email] }
`);
  // A request written with the baseline's identifier, as a recording or a person would write it.
  writeFileSync(path.join(WORK, 'calls.yaml'), 'requests:\n  - { name: one user, path: /users/usr_b_0001 }\n');
  const run = await parity(['compare'], WORK);
  const payloads = {};
  for (const level of ['differences', 'outline']) {
    const before = sink.seen.length;
    const up = await parity(['upload', '--api-url', sink.url, ...(level === 'differences' ? [] : ['--upload-data', level])], WORK, { PARITY_TOKEN: 'local-upload-token-000000' });
    payloads[level] = { text: sink.seen.slice(before).map((r) => r.body).join(''), said: up.out.trim() };
  }
  await Promise.all([b.close(), c.close(), sink.close()]);
  if (/os error 49|could not connect|connection refused/.test(run.out) || !payloads.differences.text) { await sleep(10000); continue; }
  result = { run, payloads };
}
if (!result) { console.log('could not get a run through (no free local ports)'); process.exit(2); }

const local = JSON.parse(readFileSync(path.join(WORK, '.parity/report.json'), 'utf8'));
console.log(`compare exit ${result.run.code}; scenario: ${local.scenarios.map((s) => `${s.name}:${s.outcome}`).join(', ')}`);
console.log(`local report, mapping label: ${local.identity.mappings[0].label}`);
let leaked = 0;
for (const level of ['differences', 'outline']) {
  const sent = JSON.parse(result.payloads[level].text);
  writeFileSync(path.join(WORK, `upload-${level}.json`), result.payloads[level].text);
  const mapping = sent.identity.mappings[0];
  const request = sent.scenarios[0].steps[0].candidate.request;
  const n = count(result.payloads[level].text, EMAIL);
  leaked += n;
  console.log(`\n-- what \`parity upload\` sent at level \`${level}\` (run.shared = ${sent.run.shared}); the CLI said: ${result.payloads[level].said.split('\n').pop().trim()}`);
  console.log(`   identity.mappings[0]: label ${JSON.stringify(mapping.label)}, baseline ${JSON.stringify(mapping.baseline)}, candidate ${JSON.stringify(mapping.candidate)}, basis ${JSON.stringify(mapping.basis)}`);
  console.log(`   candidate request.written:  ${JSON.stringify(request.written)}`);
  console.log(`   candidate request.resolved: ${JSON.stringify(request.resolved)}`);
  console.log(`   occurrences of the e-mail ${EMAIL} in the uploaded body: ${n}`);
}
console.log(leaked > 0 ? '\nREPRODUCED: the value the pair rests on leaves the machine at the default level and at `outline`' : '\nnot reproduced');
process.exit(leaked > 0 ? 0 : 1);
