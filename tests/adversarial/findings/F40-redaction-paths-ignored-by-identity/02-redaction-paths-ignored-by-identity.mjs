// Finding: a member the project lists under `redaction.paths` is withheld from every body in the
// report, and written in clear by the identity code: the natural-key label and basis, the
// terminal summary, the Markdown summary, `request.resolved` (item 4), and, for a further
// identifier paired automatically (item 3, evidence `derived`), the label and both values.
// `redaction.fields` is honoured there; `redaction.paths` is not.
// Exit 0 when reproduced, 1 when not.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-02`;
const EMAIL = 'ada.lovelace@corp.example';
const BADGE_B = 'BADGEb-4f9a1c7e2d';
const BADGE_C = 'BADGEc-8b3e6d0a5f';

function listen(handler) {
  const server = createServer((req, res) => {
    const out = handler(req) ?? { status: 404, json: { error: 'not found' } };
    res.writeHead(out.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out.json));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}
function parity(args, cwd) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1' }; // CI is not passed on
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

// The same people in both environments; each environment has its own user identifiers and its
// own door-badge identifiers. Two routes list them.
const api = (side) => (req) => {
  const users = [
    { id: side === 'b' ? 'usr_b_0001' : 'usr_c_9001', email: EMAIL, name: 'Ada', badge_id: side === 'b' ? BADGE_B : BADGE_C },
    { id: side === 'b' ? 'usr_b_0002' : 'usr_c_9002', email: 'bob.builder@corp.example', name: 'Bob', badge_id: side === 'b' ? 'BADGEb-0000000001' : 'BADGEc-0000000002' },
  ];
  const p = req.url.split('?')[0];
  if (p === '/users' || p === '/staff') return { json: users };
  const one = /^\/users\/([^/]+)$/.exec(p);
  const found = one && users.find((u) => u.id === one[1]);
  return found ? { json: found } : null;
};

async function attempt(label, redaction) {
  for (let i = 0; i < 8; i++) {
    const [b, c] = [await listen(api('b')), await listen(api('c'))];
    const dir = path.join(WORK, label);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'parity.yaml'), `version: 1
environments:
  baseline: { url: "${b.url}" }
  candidate: { url: "${c.url}" }
sources:
  - requests: ./calls.yaml
identity:
  resources:
    - { name: users, request: GET /users, key: [email] }
report:
  include_unchanged_bodies: true
${redaction}`);
    writeFileSync(path.join(dir, 'calls.yaml'), 'requests:\n  - { name: users, path: /users }\n  - { name: staff, path: /staff }\n  - { name: one user, path: /users/usr_b_0001 }\n');
    const run = await parity(['compare', '--summary', 'summary.md'], dir);
    await Promise.all([b.close(), c.close()]);
    if (/os error 49|could not connect|connection refused/.test(run.out)) { await sleep(10000); continue; }
    return { dir, run, json: readFileSync(path.join(dir, '.parity/report.json'), 'utf8'), md: readFileSync(path.join(dir, 'summary.md'), 'utf8') };
  }
  throw new Error('could not get a run through (no free local ports)');
}

const show = (label, r) => {
  const report = JSON.parse(r.json);
  const body = report.scenarios.find((s) => s.name === 'one user')?.steps[0]?.baseline?.response?.body;
  console.log(`== ${label}`);
  console.log(`   a response body as the report records it: ${JSON.stringify(body)}`);
  for (const m of report.identity?.mappings ?? []) console.log(`   mapping: label ${JSON.stringify(m.label)} baseline ${JSON.stringify(m.baseline)} candidate ${JSON.stringify(m.candidate)} evidence ${m.evidence} basis ${JSON.stringify(m.basis)}`);
  console.log(`   request.resolved: ${JSON.stringify(report.scenarios.find((s) => s.name === 'one user')?.steps[0]?.candidate?.request?.resolved)}`);
  const line = r.run.out.split('\n').find((l) => l.includes('such as'));
  console.log(`   terminal: ${line ? line.trim() : '(no "such as" line)'}`);
  const hits = { 'report.json': r.json, terminal: r.run.out, 'summary.md': r.md.replaceAll('&#8203;', '') };
  const out = {};
  for (const [where, text] of Object.entries(hits)) out[where] = { email: count(text, EMAIL), badge_baseline: count(text, BADGE_B), badge_candidate: count(text, BADGE_C) };
  console.log(`   occurrences: ${JSON.stringify(out)}`);
  return out;
};

const byPath = show('redaction.paths: [$[*].email, $.email, $[*].badge_id, $.badge_id]', await attempt('paths', 'redaction:\n  paths: ["$[*].email", "$.email", "$[*].badge_id", "$.badge_id"]\n'));
const byField = show('redaction.fields: [email, badge_id]  (for comparison)', await attempt('fields', 'redaction:\n  fields: [email, badge_id]\n'));
const leaked = byPath['report.json'].email + byPath.terminal.email + byPath['summary.md'].email + byPath['report.json'].badge_baseline;
const clean = Object.values(byField).every((n) => n.email + n.badge_baseline + n.badge_candidate === 0);
console.log(`\nredacted by path: ${leaked} occurrences written; redacted by field name: ${clean ? 'none' : 'some'}`);
console.log(leaked > 0 ? 'REPRODUCED: values at a path listed for redaction are written by the identity code' : 'not reproduced');
process.exit(leaked > 0 ? 0 : 1);
