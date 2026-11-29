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
// 03. A list whose resources are paired by a declared (or accepted) natural key is never
// "unchanged" and never "changed" in the default configuration: it is always
// `inconclusive: nondeterministic`, and a real difference in the candidate's list is attributed
// to the baseline "answering differently from one moment to the next", which it does not.
//
// Both servers are fully deterministic. Identifiers differ between them (independent
// installations); `email` identifies a user in both.
const mk = (ids, fault) => [
  { id: ids[0], email: 'ada@example.test', name: fault ? 'Ada CHANGED' : 'Ada', role: 'admin' },
  { id: ids[1], email: 'bob@example.test', name: 'Bob', role: 'member' },
  { id: ids[2], email: 'cy@example.test', name: 'Cy', role: 'member' },
];
const results = [];
for (const [label, idsB, idsC] of [
  ['numeric identifiers', [17, 18, 19], [23, 24, 25]],
  ['uuid identifiers', ['0b0e7c1f-1111-4a6b-9c1d-000000000001', '0b0e7c1f-1111-4a6b-9c1d-000000000002', '0b0e7c1f-1111-4a6b-9c1d-000000000003'], ['9f8e7d6c-2222-4a6b-9c1d-00000000000a', '9f8e7d6c-2222-4a6b-9c1d-00000000000b', '9f8e7d6c-2222-4a6b-9c1d-00000000000c']],
]) {
  for (const fault of [false, true]) {
    for (const check of ['auto (the default)', 'off']) {
      const b = await serve((m, p) => (p === '/users' ? mk(idsB, false) : undefined));
      const c = await serve((m, p) => (p === '/users' ? mk(idsC, fault) : undefined));
      const dir = project('work-03', {
        'calls.yaml': `requests:\n  - { name: users, path: /users }\n`,
        'parity.yaml': `version: 1
environments:
  baseline: { url: "${b.url}" }
  candidate: { url: "${c.url}" }
sources:
  - requests: ./calls.yaml
${check === 'off' ? 'execution: { nondeterminism_check: off }\n' : ''}identity:
  resources:
    - { name: users, request: GET /users, key: [email] }
`,
      });
      const run = await parity(dir, ['compare', '--quiet']);
      const s = run.report.scenarios[0];
      say(`${label}; candidate ${fault ? 'returns a changed name for one user' : 'identical in behaviour'}; nondeterminism_check ${check}`);
      say(`   outcome: ${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}${s.equivalence ? ` (${s.equivalence})` : ''}   exit ${run.status}`);
      if (s.reason) say(`   reason : ${s.reason.slice(0, 210)}`);
      say(`   baseline was asked ${b.log.length} times; it returns one constant body by construction`);
      results.push({ fault, check, outcome: `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}` });
      b.close(); c.close();
    }
  }
}
const def = results.filter((r) => r.check.startsWith('auto'));
const off = results.filter((r) => r.check === 'off');
const defect = def.every((r) => r.outcome === 'inconclusive:nondeterministic');
const control = off.every((r) => r.outcome === (r.fault ? 'changed' : 'unchanged'));
say(`\ndefault configuration: every keyed list inconclusive:nondeterministic, fault or not: ${defect}`);
say(`control (check off, as the engine's own identity tests run): unchanged without the fault, changed with it: ${control}`);
finish(defect && control, 'a keyed list is always nondeterministic in the default configuration');
