#!/usr/bin/env node
// H4 as the rig measures it: 20 comparisons in a row against the same two installations
// (scripts/eval/acceptance.mjs:131-139: `compare()` in a loop, nothing reset in between),
// outcome strings `outcome:reason_code` collected per scenario, and any scenario with two
// different strings other than "inconclusive:nondeterministic" counted as unstable (:147-156).
//
// Round 2 item 6 gave a read of one item a new outcome when its list is empty in both
// environments: inconclusive:prerequisite_missing (runner.rs:1156-1173). A list that is empty
// on a fresh installation and is filled by what the run itself does (an activity log written
// by the run's own POSTs here; equally a job list, a history, an audit trail) is empty in
// run 1 and not in run 2. The item read then has one outcome string in run 1 and another in
// every later run. Before item 6 the same scenario was `unchanged` in both cases (a made-up
// identifier answered 404 by both, then an existing item answered 200 by both), which the
// rig's comparison of strings cannot tell apart.
//
// Two servers, same code, started once, compared N times without a restart.
//   variant "same-ids": both number their events 1, 2, 3 ...
//   variant "own-ids":  each generates its own event identifiers.
//
// Exit 0: an item-read scenario has more than one outcome string across the runs.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-06`;
const RUNS = Number(process.argv[2] ?? 30);

const OPENAPI = `openapi: 3.0.3
info: { title: Notes, version: 1.0.0 }
paths:
  /notes:
    get:
      responses: { "200": { description: Notes } }
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [text]
              properties: { text: { type: string, example: hello } }
      responses: { "201": { description: Created } }
  /events:
    get:
      responses: { "200": { description: What happened, newest last } }
  /events/{id}:
    get:
      parameters:
        - { name: id, in: path, required: true, schema: { type: string } }
      responses: { "200": { description: One event }, "404": { description: Unknown } }
`;

function serve(ownIds) {
  const notes = [];
  const events = [];
  const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const server = createServer((req, res) => {
    const url = req.url.split('?')[0];
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      if (req.method === 'GET' && url === '/notes') return send(res, 200, notes);
      if (req.method === 'POST' && url === '/notes') {
        const note = { id: notes.length + 1, text: 'note' };
        notes.push(note);
        events.push({ id: ownIds ? `evt_${randomBytes(8).toString('hex')}` : String(events.length + 1), kind: 'note.created', note: note.id });
        return send(res, 201, note);
      }
      if (req.method === 'GET' && url === '/events') return send(res, 200, events);
      const one = /^\/events\/([^/]+)$/.exec(url);
      if (req.method === 'GET' && one) {
        const event = events.find((e) => e.id === decodeURIComponent(one[1]));
        return event ? send(res, 200, event) : send(res, 404, { error: 'no such event' });
      }
      return send(res, 404, { error: 'not found' });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections?.(); server.close(); } })));
}
function parity(argv, cwd) {
  const env = { ...process.env, NO_COLOR: '1' };
  delete env.CI;
  return new Promise((resolve) => {
    const child = spawn(PARITY, argv, { cwd, env });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}

rmSync(WORK, { recursive: true, force: true });
console.log(`binary: ${PARITY}; ${RUNS} comparisons in a row per variant, nothing restarted in between`);
let reproduced = false;
for (const [variant, ownIds] of [['same-ids', false], ['own-ids', true]]) {
  const dir = path.join(WORK, variant);
  mkdirSync(dir, { recursive: true });
  const b = await serve(ownIds);
  const c = await serve(ownIds);
  writeFileSync(path.join(dir, 'openapi.yaml'), OPENAPI);
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - openapi: ./openapi.yaml\n`);
  const variants = {};
  const names = {};
  const sequence = {};
  for (let i = 0; i < RUNS; i++) {
    const run = await parity(['compare', '--quiet', '-o', 'report.json'], dir);
    let report;
    try { report = JSON.parse(readFileSync(path.join(dir, 'report.json'), 'utf8')); } catch { console.log(`no report (exit ${run.code}): ${run.out.slice(0, 400)}`); process.exit(2); }
    for (const s of report.scenarios) {
      const outcome = `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`;
      (variants[s.id] ??= new Set()).add(outcome);
      (sequence[s.id] ??= []).push(outcome);
      names[s.id] = s.name;
    }
  }
  b.close();
  c.close();
  console.log(`\n== ${variant}: ${Object.keys(variants).length} scenarios`);
  let unstable = 0;
  for (const [id, set] of Object.entries(variants)) {
    if (set.size < 2) continue;
    const h4 = [...set].filter((o) => o !== 'inconclusive:nondeterministic').length > 1;
    if (h4) unstable++;
    const runsOf = (o) => sequence[id].map((x, i) => (x === o ? i + 1 : null)).filter(Boolean);
    console.log(`   ${h4 ? 'H4-UNSTABLE' : 'stochastic '} ${names[id]}`);
    for (const o of set) { const at = runsOf(o); console.log(`       ${o}: ${at.length} of ${RUNS} runs (${at.length <= 3 ? `run ${at.join(', ')}` : `runs ${at[0]} to ${at[at.length - 1]}`})`); }
    if (h4 && id.includes('/events/{id}')) reproduced = true;
  }
  console.log(`   as the rig counts: ${unstable} of ${Object.keys(variants).length} scenarios unstable (H4)`);
}
process.exit(reproduced ? 0 : 1);
