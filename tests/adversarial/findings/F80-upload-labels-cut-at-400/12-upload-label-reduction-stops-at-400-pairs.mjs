// Finding: the upload reduces a pair's label (`users[email=…]` → `users[…]`) by string replacement,
// taking the labels from `identity.mappings` of the report. That list is cut at 400 entries
// (identity.rs REPORTED_MAPPINGS). With more pairs than that, a difference message naming a pair
// past the cut is uploaded at the default level with the e-mail it was paired on.
// Exit 0 when reproduced, 1 when not.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-12`;
const N = 450;

function listen(handler) {
  const bodies = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      bodies.push(body);
      const out = handler(req);
      res.writeHead(out ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out ?? { error: 'not found' }));
    });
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
const pad = (i) => String(i).padStart(4, '0');
// 450 people, the same in both environments, each environment with its own identifiers.
const api = (side) => (req) => {
  const p = req.url.split('?')[0];
  if (p === '/users') return Array.from({ length: N }, (_, i) => ({ id: `usr_${side}_${pad(i)}`, email: `person${pad(i)}@corp.example` }));
  // The candidate gives the task to the wrong person: a real regression.
  if (p === '/task') return { id: 7, title: 'review', owner_id: side === 'b' ? 'usr_b_0430' : 'usr_c_0431' };
  return null;
};

let done = null;
for (let attempt = 0; attempt < 8 && !done; attempt++) {
  const [b, c, sink] = [await listen(api('b')), await listen(api('c')), await listen(() => ({}))];
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  writeFileSync(path.join(WORK, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - requests:\n      - { name: task, path: /task }\nidentity:\n  resources:\n    - { name: users, request: GET /users, key: [email] }\n`);
  const run = await parity(['compare'], WORK);
  await parity(['upload', '--api-url', sink.url], WORK, { PARITY_TOKEN: 'local-upload-token-000000' });
  const sent = sink.bodies.join('');
  await Promise.all([b.close(), c.close(), sink.close()]);
  if (/os error 49|could not connect|connection refused/.test(run.out) || !sent) { await sleep(10000); continue; }
  done = { run, sent };
}
if (!done) { console.log('could not get a run through (no free local ports)'); process.exit(2); }
const local = JSON.parse(readFileSync(path.join(WORK, '.parity/report.json'), 'utf8'));
const sent = JSON.parse(done.sent);
console.log(`compare exit ${done.run.code}; task: ${local.scenarios[0].outcome}; pairs listed in the report: ${local.identity.mappings.length} of ${local.identity.mappings_total}`);
console.log(`uploaded at the default level (run.shared = ${sent.run.shared}); labels in the uploaded mappings: ${[...new Set(sent.identity.mappings.map((m) => m.label))].join(', ')}`);
console.log(`uploaded difference message: ${sent.scenarios[0].steps[0].differences[0].message}`);
const emails = done.sent.match(/person\d{4}@corp\.example/g) ?? [];
console.log(`e-mail addresses in the uploaded body: ${emails.length} (${[...new Set(emails)].join(', ')})`);
console.log(emails.length ? 'REPRODUCED: past 400 pairs the label is not reduced and the e-mail is uploaded' : 'not reproduced');
process.exit(emails.length ? 0 : 1);
