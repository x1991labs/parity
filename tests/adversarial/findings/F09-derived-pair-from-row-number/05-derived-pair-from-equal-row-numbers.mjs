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
// 05. Default configuration, no rule, no declared key. Two independently initialised
// installations hold the same two products, but numbered their rows in a different order.
// The scenarios are the ordinary ones: the list, each item by its number, one item by uuid.
// The engine treats "row 1 here" and "row 1 there" as an established correspondence because
// the number is equal, derives a pair between their `uuid`s from that, lists it as a mapping,
// applies it in comparisons, and redirects a request that names the baseline's uuid to the
// candidate's uuid of a DIFFERENT product.
//
// Truth (what the acceptance rig's own pairing would say, by name):
//   milk: M_B in the baseline  <->  M_C in the candidate
//   eggs: E_B in the baseline  <->  E_C in the candidate
const M_B = '0b0e7c1f-1111-4a6b-9c1d-0000000000aa', E_B = '0b0e7c1f-1111-4a6b-9c1d-0000000000bb';
const M_C = '9f8e7d6c-2222-4a6b-9c1d-0000000000cc', E_C = '9f8e7d6c-2222-4a6b-9c1d-0000000000dd';
const truth = new Map([[M_B, M_C], [E_B, E_C]]);
const baseline = [{ id: 1, uuid: M_B, name: 'milk', stock: 3 }, { id: 2, uuid: E_B, name: 'eggs', stock: 12 }];
const candidate = [{ id: 1, uuid: E_C, name: 'eggs', stock: 12 }, { id: 2, uuid: M_C, name: 'milk', stock: 3 }];
const api = (rows) => (m, p) => {
  if (p === '/products') return rows;
  const byNumber = /^\/products\/(\d+)$/.exec(p);
  if (byNumber) return rows.find((r) => String(r.id) === byNumber[1]);
  const one = /^\/products\/by-uuid\/([^/]+)$/.exec(p);
  return one ? rows.find((r) => r.uuid === one[1]) : undefined;
};
const b = await serve(api(baseline));
const c = await serve(api(candidate));
const dir = project('work-05', {
  'calls.yaml': `requests:
  - { name: products, path: /products }
  - { name: product 1, path: /products/1 }
  - { name: product 2, path: /products/2 }
  - { name: milk by uuid, path: /products/by-uuid/${M_B} }
`,
  'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - requests: ./calls.yaml\n`,
});
const run = await parity(dir, ['compare', '--quiet']);
const r = run.report;
say('exit code:', run.status, '  rules in force:', JSON.stringify(r.rules ?? []), '  identity.resources declared: none');
for (const o of outcomes(r)) say('   ', o);
say('mappings the engine established:');
let wrong = 0;
for (const m of r.identity?.mappings ?? []) {
  const verdict = truth.has(m.baseline) ? (truth.get(m.baseline) === m.candidate ? 'correct' : 'WRONG (contradicts the truth)') : 'unknown to the truth';
  if (verdict.startsWith('WRONG')) wrong += 1;
  say(`    ${m.baseline} -> ${m.candidate}  evidence=${m.evidence} applied=${m.applied}  => ${verdict}`);
  say(`       basis: ${m.basis}`);
}
const st = r.scenarios.find((s) => s.name === 'milk by uuid').steps[0];
say('milk by uuid:');
say(`    baseline asked : ${st.baseline.request.url.replace(b.url, '')}  -> name ${JSON.stringify(st.baseline.response?.body?.name)}`);
say(`    candidate asked: ${st.candidate.request.url.replace(c.url, '')}  -> name ${JSON.stringify(st.candidate.response?.body?.name)}`);
say(`    resolved: ${JSON.stringify(st.candidate.request.resolved ?? [])}`);
const redirected = st.candidate.request.url.endsWith(E_C);
say(`\nwrong pairs in the report (the H3 count as scripts/eval/acceptance.mjs judges it): ${wrong}`);
say(`request for the baseline's milk sent to the candidate's eggs: ${redirected}`);
finish(wrong > 0 && redirected, 'a pair derived from equal row numbers contradicts the truth and redirects a request');
