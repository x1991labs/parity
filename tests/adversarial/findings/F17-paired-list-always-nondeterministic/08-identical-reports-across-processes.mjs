#!/usr/bin/env node
// A check that found nothing, kept as evidence: does any HashMap/HashSet iteration order, any
// completion order under concurrency, or any per-process randomness reach the report?
//
// Rust's HashMap is seeded per process, so anything that iterated one on the way to a decision
// or to the report would differ between processes. Two static servers (no clock, no counters,
// no randomness) exercise the identity code that uses those collections: a natural key proposal,
// declared natural keys, identifiers shared by both sides, a further identifier seen in two
// requests (a derived pair), the same seen in one request only, one with two counterparts
// (a conflict of evidence), an ambiguous key, requests written with the baseline's identifiers
// (resolved, and unresolved), item reads bound to lists, and an OpenAPI description from which
// scenarios are generated with a seed.
//
// For each of five configurations the comparison is run N times in separate processes, at
// concurrency 1, 8 and 32 in turn, and the whole report is hashed after removing only: the
// run id, the nonce, start and finish times, durations, and the `date` response header.
//
// Exit 1 when every report of a configuration is identical (nothing found).
// Exit 0 when reports differ (a defect reproduced), with the first differing paths printed.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-08`;
const RUNS = Number(process.argv[2] ?? 30);

const hex = (side, n) => createHash('sha256').update(`${side}:${n}`).digest('hex');
const uuid = (side, n) => { const h = hex(side, n); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`; };
function world(side) {
  const users = Array.from({ length: 14 }, (_, i) => ({ id: uuid(side, `user${i}`), email: `user${i}@example.test`, name: `User ${i}`, team_id: `team-${i % 3}` }));
  const teams = Array.from({ length: 3 }, (_, i) => ({ id: `team-${i}`, name: `Team ${i}`, lead_id: users[i].id }));
  const stock = Array.from({ length: 9 }, (_, i) => ({ id: i + 1, stock_id: hex(side, `stock${i}`).slice(0, 13), name: `item ${i}`, amount: i * 2 }));
  const tasks = Array.from({ length: 8 }, (_, i) => ({ id: i + 1, owner_id: users[i % 5].id, batch_id: hex(side, `batch${i % 2}`).slice(0, 16), title: `task ${i}` }));
  // The same row carries one reference here and another there: two counterparts for one value.
  const ledgerA = [{ id: 1, ref_id: side === 'b' ? 'ref_aaaaaaaa0001' : 'ref_cccccccc0001' }, { id: 2, ref_id: side === 'b' ? 'ref_aaaaaaaa0002' : 'ref_cccccccc0002' }];
  const ledgerB = [{ id: 1, ref_id: side === 'b' ? 'ref_aaaaaaaa0001' : 'ref_cccccccc0009' }, { id: 2, ref_id: side === 'b' ? 'ref_aaaaaaaa0002' : 'ref_cccccccc0002' }];
  // Two projects with the same name: no member is unique.
  const projects = [{ id: uuid(side, 'p0'), name: 'Apollo' }, { id: uuid(side, 'p1'), name: 'Apollo' }, { id: uuid(side, 'p2'), name: 'Gemini' }];
  const routes = { '/users': users, '/teams': teams, '/stock': stock, '/stock/entries': stock, '/tasks': tasks, '/ledger': ledgerA, '/ledger/open': ledgerB, '/projects': { data: projects, total: 3 }, '/empty': [] };
  for (const u of users) routes[`/users/${u.id}`] = u;
  for (const t of teams) routes[`/teams/${t.id}`] = t;
  for (const s of stock) routes[`/stock/${s.id}`] = s;
  return { routes, users };
}
function serve(side) {
  const { routes } = world(side);
  const server = createServer((req, res) => {
    const body = routes[req.url.split('?')[0]];
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body ?? { error: 'not found' }));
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
const OPENAPI = `openapi: 3.0.3
info: { title: Static, version: 1.0.0 }
paths:
  /users: { get: { parameters: [{ name: limit, in: query, schema: { type: integer, minimum: 1, maximum: 50 } }, { name: q, in: query, schema: { type: string } }], responses: { "200": { description: ok } } } }
  /users/{id}: { get: { parameters: [{ name: id, in: path, required: true, schema: { type: string, format: uuid } }], responses: { "200": { description: ok } } } }
  /teams: { get: { responses: { "200": { description: ok } } } }
  /teams/{id}: { get: { parameters: [{ name: id, in: path, required: true, schema: { type: string } }], responses: { "200": { description: ok } } } }
  /stock: { get: { responses: { "200": { description: ok } } } }
  /stock/{id}: { get: { parameters: [{ name: id, in: path, required: true, schema: { type: integer } }], responses: { "200": { description: ok } } } }
  /stock/entries: { get: { responses: { "200": { description: ok } } } }
  /tasks: { get: { responses: { "200": { description: ok } } } }
  /ledger: { get: { responses: { "200": { description: ok } } } }
  /ledger/open: { get: { responses: { "200": { description: ok } } } }
  /projects: { get: { responses: { "200": { description: ok } } } }
  /empty: { get: { responses: { "200": { description: ok } } } }
  /empty/{id}: { get: { parameters: [{ name: id, in: path, required: true, schema: { type: string } }], responses: { "200": { description: ok } } } }
`;

// Everything that is allowed to differ between two runs is removed; nothing else is.
function normalised(report) {
  const drop = new Set(['duration_ms', 'started_at', 'finished_at', 'nonce', 'date']);
  const walk = (node) => {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node).filter(([k]) => !drop.has(k)).map(([k, v]) => [k, walk(v)]));
    return node;
  };
  const out = walk(report);
  delete out.run.id;
  return out;
}
function firstDifferences(a, b, at = '$', out = []) {
  if (out.length >= 6) return out;
  if (JSON.stringify(a) === JSON.stringify(b)) return out;
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) firstDifferences(a[key], b[key], Array.isArray(a) ? `${at}[${key}]` : `${at}.${key}`, out);
  } else out.push(`${at}: ${JSON.stringify(a)?.slice(0, 90)} | ${JSON.stringify(b)?.slice(0, 90)}`);
  return out;
}

rmSync(WORK, { recursive: true, force: true });
const b = await serve('b');
const c = await serve('c');
const baselineUsers = world('b').users;
const calls = `requests:
  - { name: one user by the baseline's identifier, path: /users/${baselineUsers[3].id} }
  - { name: another user by the baseline's identifier, path: /users/${baselineUsers[7].id} }
  - { name: users of a team, path: /users, query: { team: team-1 } }
  - { name: a stock entry, path: /stock/4 }
`;
const keys = 'identity:\n  resources:\n    - { name: users, request: /users, key: [email] }\n    - { name: projects, request: /projects, key: [name] }\n';
const CONFIGS = {
  'default': { extra: '' },
  'keys-declared': { extra: keys },
  'replay-off-keys-declared': { extra: `execution: { nondeterminism_check: off }\n${keys}` },
  // A stated pair that contradicts the declared key (user 0 of the baseline is NOT user 1 of
  // the candidate): the conflict path, which walks the two hash maps (identity.rs:971-998).
  'stated-pair-contradicts-key': { extra: `execution: { nondeterminism_check: off }\nidentity:\n  map:\n    - { baseline: "${baselineUsers[0].id}", candidate: "${world('c').users[1].id}" }\n  resources:\n    - { name: users, request: /users, key: [email] }\n` },
  // Credentials configured (the servers answer anyone): the credential check's choice of
  // probes and its three-valued answer are in the report too.
  'credentials-configured': { extra: '', auth: true },
};
console.log(`binary: ${PARITY}; ${RUNS} processes per configuration, concurrency 1, 8, 32 in turn`);
let differing = 0;
for (const [name, { extra, auth }] of Object.entries(CONFIGS)) {
  const dir = path.join(WORK, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'openapi.yaml'), OPENAPI);
  writeFileSync(path.join(dir, 'calls.yaml'), calls);
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}"${auth ? ', auth: { bearer: static-review-token-1 }' : ''} }\n  candidate: { url: "${c.url}"${auth ? ', auth: { bearer: static-review-token-1 }' : ''} }\n${extra}generation: { seed: 7 }\nsources:\n  - openapi: ./openapi.yaml\n  - requests: ./calls.yaml\n`);
  const hashes = new Map();
  let first = null;
  let shown = false;
  let facts = '';
  for (let i = 0; i < RUNS; i++) {
    const run = await parity(['compare', '--quiet', '--concurrency', String([1, 8, 32][i % 3]), '-o', 'report.json'], dir);
    let report;
    try { report = JSON.parse(readFileSync(path.join(dir, 'report.json'), 'utf8')); } catch { console.log(`${name}: no report (exit ${run.code}): ${run.out.slice(0, 500)}`); process.exit(2); }
    const norm = normalised(report);
    const hash = createHash('sha256').update(JSON.stringify(norm)).digest('hex').slice(0, 16);
    hashes.set(hash, (hashes.get(hash) ?? 0) + 1);
    if (!first) {
      first = norm;
      const by = {};
      for (const s of report.scenarios) { const o = `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`; by[o] = (by[o] ?? 0) + 1; }
      const ev = {};
      for (const m of report.identity?.mappings ?? []) ev[m.evidence] = (ev[m.evidence] ?? 0) + 1;
      facts = `${report.scenarios.length} scenarios ${JSON.stringify(by)}; mappings ${JSON.stringify(ev)}; key proposals ${(report.identity?.proposals ?? []).length}; ambiguous ${(report.identity?.ambiguous ?? []).length}; conflicts ${(report.identity?.conflicts ?? []).length}; suggestions ${(report.suggestions ?? []).length}; credential check ${report.credentials ? `${report.credentials.baseline}/${report.credentials.candidate}, ${report.credentials.probes.length} probes` : 'none'}; requests resolved ${report.scenarios.filter((s) => s.steps.some((t) => (t.candidate?.request?.resolved ?? []).length > 0)).length}; fingerprint ${report.run.config_fingerprint.slice(0, 20)}`;
    } else if (!shown && JSON.stringify(norm) !== JSON.stringify(first)) {
      shown = true;
      console.log(`   ${name}: run ${i + 1} differs from run 1 at:\n      ${firstDifferences(first, norm).join('\n      ')}`);
    }
  }
  console.log(`== ${name}: ${facts}`);
  console.log(`   distinct normalised reports over ${RUNS} processes: ${hashes.size} ${JSON.stringify([...hashes.values()])}`);
  if (hashes.size > 1) differing++;
}
b.close();
c.close();
console.log(differing ? `\n${differing} configuration(s) gave different reports for identical inputs` : '\nevery report of every configuration was identical: nothing found');
process.exit(differing ? 0 : 1);
