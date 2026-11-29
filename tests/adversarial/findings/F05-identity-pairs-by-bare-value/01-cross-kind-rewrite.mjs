// Helper text shared by the reproductions of this lens, inlined so that each is self-contained.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const HERE = scratchRoot;
const servers = [];

/** A JSON server on an ephemeral loopback port. `routes(method, pathname, url, req)` returns
 *  a body (200), `[status, body]`, or undefined (404). Every request is logged. */
function serve(routes) {
  const log = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      log.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      let out = routes(req.method, url.pathname, url, req);
      let status = 200;
      if (Array.isArray(out) && typeof out[0] === 'number' && out.length === 2) [status, out] = out;
      if (out === undefined) { status = 404; out = { error: 'not found' }; }
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  servers.push(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, port: server.address().port, log, close: () => server.close() })));
}

/** Writes a scratch project. `files` maps relative names to contents. */
function project(name, files) {
  const dir = path.join(HERE, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  }
  return dir;
}

/** Runs the binary in `dir`. CI is unset: under CI rules cannot be accepted. A run in which
 *  the machine was too busy for the loopback servers to answer (every scenario an
 *  infrastructure error) is repeated. Exit code 2 from a script means that never cleared. */
async function parity(dir, argv, extraEnv = {}) {
  const env = { ...process.env, NO_COLOR: '1', ...extraEnv };
  delete env.CI;
  delete env.GITHUB_ACTIONS;
  const once = () => new Promise((resolve) => {
    if (argv[0] === 'compare') { try { rmSync(path.join(dir, '.parity', 'report.json'), { force: true }); } catch {} }
    const child = spawn(PARITY, argv, { cwd: dir, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (status) => {
      let report = null;
      try { report = JSON.parse(readFileSync(path.join(dir, '.parity', 'report.json'), 'utf8')); } catch {}
      resolve({ status, stdout, stderr, report });
    });
  });
  // Other processes on this machine can exhaust the loopback ephemeral ports for a while
  // ("Can't assign requested address"); such a run says nothing and is repeated.
  const starved = (run) => argv[0] === 'compare' && run.report && run.report.scenarios.length > 0 && run.report.scenarios.some((s) => s.outcome === 'error' || /could not connect|assign requested address/.test(JSON.stringify(s.steps ?? [])));
  let run = await once();
  if (argv[0] === 'compare' && !run.report) { console.log(`INFRASTRUCTURE: no report was written (exit ${run.status}): ${(run.stdout + run.stderr).slice(0, 600)}`); for (const s of servers) s.close(); process.exit(2); }
  for (let i = 0; i < 15 && starved(run); i++) {
    await new Promise((r) => setTimeout(r, 4000));
    run = await once();
  }
  if (starved(run)) { console.log('INFRASTRUCTURE: the loopback servers could not be reached after repeated attempts; this run proves nothing.'); for (const s of servers) s.close(); process.exit(2); }
  return run;
}

const outcomes = (report) => (report?.scenarios ?? []).map((s) => `${s.name} => ${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}${s.equivalence ? ` (${s.equivalence})` : ''}`);
const mappings = (report) => (report?.identity?.mappings ?? []).map((m) => `${JSON.stringify(m.baseline)} -> ${JSON.stringify(m.candidate)} [${m.evidence}; ${m.label}; applied ${m.applied}]`);
const sent = (server, filter = () => true) => server.log.filter(filter).map((r) => `${r.method} ${r.url}`);
const say = (...a) => console.log(...a);
function finish(reproduced, what) {
  for (const s of servers) s.close();
  say(`\nRESULT: ${reproduced ? 'DEFECT REPRODUCED' : 'not reproduced'} - ${what}`);
  process.exit(reproduced ? 0 : 1);
}
// ─────────────────────────────────────────────────────────────────────────────
// 01. A pair established for one kind of resource (users, by a declared natural key) rewrites
// every literal path segment and string query value that equals the baseline's identifier,
// whatever resource the request is about: boards, a page size, and a write.
//
// Truth in this synthetic API: users are the only resource whose identifiers differ between
// the environments (17 <-> 23, 18 <-> 24, by email). Boards have the SAME identifiers and the
// SAME contents in both environments. The two environments behave identically.
const users = (ids) => [
  { id: ids[0], email: 'ada@example.test', name: 'Ada' },
  { id: ids[1], email: 'bob@example.test', name: 'Bob' },
];
const boards = { 17: { id: 17, title: 'Roadmap', owner: 'ada@example.test' }, 23: { id: 23, title: 'Archive', owner: 'bob@example.test' } };
const api = (ids) => (method, p, url) => {
  if (p === '/users') return users(ids);
  const user = /^\/users\/(\d+)$/.exec(p);
  if (user) return users(ids).find((u) => String(u.id) === user[1]);
  if (p === '/boards') return { limit: url.searchParams.get('limit'), items: Object.values(boards).slice(0, 2) };
  const board = /^\/boards\/(\d+)$/.exec(p);
  if (board && method === 'GET') return boards[board[1]];
  if (board && method === 'PUT') return { ok: true, updated: Number(board[1]) };
  return undefined;
};
const b = await serve(api([17, 18]));
const c = await serve(api([23, 24]));
const calls = `requests:
  - { name: user 17, path: /users/17 }
  - { name: board 17, path: /boards/17 }
  - { name: boards page size 17, path: /boards, query: { limit: "17" } }
  - { name: rename board 17, method: PUT, path: /boards/17, body: { title: Roadmap } }
`;
const dir = project('work-01', {
  'calls.yaml': calls,
  'parity.yaml': `version: 1
environments:
  baseline: { url: "${b.url}" }
  candidate: { url: "${c.url}" }
sources:
  - requests: ./calls.yaml
identity:
  resources:
    - { name: users, request: GET /users, key: [email] }
`,
});
const run = await parity(dir, ['compare', '--quiet']);
const r = run.report;
say('exit code:', run.status);
say('outcomes:'); for (const o of outcomes(r)) say('  ', o);
say('mappings:'); for (const m of mappings(r)) say('  ', m);
say('what each environment was actually asked (comparison steps):');
for (const s of r?.scenarios ?? []) for (const st of s.steps) {
  say(`   ${s.name}:`);
  say(`      baseline : ${st.baseline?.request?.method} ${st.baseline?.request?.url?.replace(b.url, '')}`);
  say(`      candidate: ${st.candidate?.request?.method} ${st.candidate?.request?.url?.replace(c.url, '')}`);
  say(`      written  : ${st.candidate?.request?.written?.replace(c.url, '') ?? '(absent)'}   resolved: ${JSON.stringify(st.candidate?.request?.resolved ?? [])}`);
}
const step = (name) => r?.scenarios?.find((s) => s.name === name)?.steps?.[0];
const asked = (name) => `${step(name)?.candidate?.request?.method} ${step(name)?.candidate?.request?.url?.replace(c.url, '')}`;
say('candidate server log, writes:', JSON.stringify(sent(c, (q) => q.method !== 'GET')));
say('calls.yaml on disk unchanged:', readFileSync(path.join(dir, 'calls.yaml'), 'utf8') === calls);
const rightUser = asked('user 17') === 'GET /users/23';
const wrongRead = asked('board 17') === 'GET /boards/23';
const wrongQuery = asked('boards page size 17') === 'GET /boards?limit=23';
const wrongWrite = sent(c, (q) => q.method === 'PUT').includes('PUT /boards/23') && !sent(c, (q) => q.method === 'PUT').includes('PUT /boards/17');
const falseChanges = (r?.scenarios ?? []).filter((s) => s.outcome === 'changed').length;
say(`users request resolved correctly: ${rightUser}`);
say(`board read sent to another board: ${wrongRead}; page size rewritten: ${wrongQuery}; write sent to a board the scenario never named: ${wrongWrite}`);
say(`scenarios reported changed between two environments that behave identically: ${falseChanges}`);

// Part B. The same lookup runs for requests generated from an API description: literal path
// values (examples, boundary values) and string query values are looked up by bare value too.
const b2 = await serve((m, p, url) => {
  if (p === '/users') return [{ id: 1, email: 'ada@example.test' }, { id: 2, email: 'bob@example.test' }];
  return { echo: p, query: Object.fromEntries(url.searchParams) };
});
const c2 = await serve((m, p, url) => {
  if (p === '/users') return [{ id: 2, email: 'ada@example.test' }, { id: 1, email: 'bob@example.test' }];
  return { echo: p, query: Object.fromEntries(url.searchParams) };
});
const openapi = {
  openapi: '3.0.3', info: { title: 'synthetic', version: '1' },
  paths: {
    '/users': { get: { responses: { 200: { description: 'ok' } } } },
    '/teams/{teamId}/members/{memberId}': { get: { parameters: [{ name: 'teamId', in: 'path', required: true, schema: { type: 'integer' }, example: 1 }, { name: 'memberId', in: 'path', required: true, schema: { type: 'integer' }, example: 1 }], responses: { 200: { description: 'ok' } } } },
    '/reports/{period}': { get: { parameters: [{ name: 'period', in: 'path', required: true, schema: { type: 'string' }, example: '1' }], responses: { 200: { description: 'ok' } } } },
    '/orders': { get: { parameters: [{ name: 'status', in: 'query', schema: { type: 'string', enum: ['1', '2'] } }], responses: { 200: { description: 'ok' } } } },
  },
};
const dir2 = project('work-01/generated', {
  'openapi.json': JSON.stringify(openapi, null, 1),
  'parity.yaml': `version: 1
environments:
  baseline: { url: "${b2.url}" }
  candidate: { url: "${c2.url}" }
sources:
  - openapi: ./openapi.json
identity:
  resources:
    - { name: users, request: GET /users, key: [email] }
`,
});
const run2 = await parity(dir2, ['compare', '--quiet']);
const differing = (run2.report?.scenarios ?? []).filter((s) => s.steps[0].baseline?.request?.url?.replace(b2.url, '') !== s.steps[0].candidate?.request?.url?.replace(c2.url, ''));
say(`\nPart B, generated from an OpenAPI description: ${run2.report?.scenarios?.length} scenarios, ${differing.length} of them sent the candidate a different request through the users pair:`);
for (const s of differing.slice(0, 6)) say(`   ${s.name} => ${s.outcome}: baseline ${s.steps[0].baseline.request.url.replace(b2.url, '')}  candidate ${s.steps[0].candidate.request.url.replace(c2.url, '')}`);
const generatedRewritten = differing.some((s) => s.source?.operation !== 'GET /users');
finish(wrongRead && wrongQuery && wrongWrite && generatedRewritten, 'a users pair rewrote requests that are not about users, hand-written and generated');
