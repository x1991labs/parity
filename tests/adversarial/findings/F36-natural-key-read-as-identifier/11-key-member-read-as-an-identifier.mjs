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
// 11. A declared natural key whose value happens to equal the identifier of an already paired
// resource is "translated" into the candidate's identifier before the keys are compared
// (identity.rs, the `tuple` closure in Builder::finish). The second pass then pairs two
// resources whose keys are NOT equal.
//
// Issues are identified by their `number` in both environments (declared: key: [number]).
//   baseline:  id 1 = issue #10 "Login fails"      id 2 = issue #1 "Typo in footer"
//   candidate: id 7 = issue #10 "Login fails"      id 9 = issue #7 "Crash on export"
// Truth: only issue #10 exists in both (1 <-> 7). Issue #1 exists only in the baseline and
// issue #7 only in the candidate.
const baseline = [{ id: 1, number: 10, title: 'Login fails' }, { id: 2, number: 1, title: 'Typo in footer' }];
const candidate = [{ id: 7, number: 10, title: 'Login fails' }, { id: 9, number: 7, title: 'Crash on export' }];
const api = (rows) => (m, p) => {
  if (p === '/issues') return rows;
  const one = /^\/issues\/(\d+)$/.exec(p);
  return one ? rows.find((r) => String(r.id) === one[1]) : undefined;
};
const b = await serve(api(baseline));
const c = await serve(api(candidate));
const dir = project('work-11', {
  'calls.yaml': `requests:\n  - { name: issues, path: /issues }\n  - { name: the typo issue, path: /issues/2 }\n`,
  'parity.yaml': `version: 1
environments:
  baseline: { url: "${b.url}" }
  candidate: { url: "${c.url}" }
sources:
  - requests: ./calls.yaml
execution: { nondeterminism_check: off }
identity:
  resources:
    - { name: issues, request: GET /issues, key: [number] }
`,
});
const run = await parity(dir, ['compare', '--quiet']);
const r = run.report;
say('exit code:', run.status);
for (const o of outcomes(r)) say('   ', o);
const number = (rows, id) => rows.find((x) => x.id === id)?.number;
let wrong = 0;
for (const m of r.identity?.mappings ?? []) {
  const nb = number(baseline, m.baseline), nc = number(candidate, m.candidate);
  const ok = nb === nc;
  if (!ok && !m.basis.startsWith('withdrawn')) wrong += 1;
  say(`    mapping baseline id ${m.baseline} (issue #${nb}) -> candidate id ${m.candidate} (issue #${nc}); label ${m.label}; basis "${m.basis}" => ${ok ? 'correct' : 'WRONG: the declared key differs'}`);
}
say('    conflicts:', JSON.stringify(r.identity?.conflicts ?? []));
say(`    only_in_baseline ${r.identity?.only_in_baseline}, only_in_candidate ${r.identity?.only_in_candidate} (truth: 1 and 1)`);
const st = r.scenarios.find((s) => s.name === 'the typo issue').steps[0];
say(`the typo issue: baseline asked ${st.baseline.request.url.replace(b.url, '')} -> "${st.baseline.response?.body?.title}"; candidate asked ${st.candidate.request.url.replace(c.url, '')} -> ${st.candidate.response?.status} "${st.candidate.response?.body?.title ?? ''}"; resolved ${JSON.stringify(st.candidate.request.resolved ?? [])}`);
finish(wrong > 0, 'a key value equal to a paired identifier pairs two resources with different keys');
