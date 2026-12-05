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
// 08. Default configuration (no rule, no declared key, `identity.variables` at its default).
// Each environment is given its own value for one variable, which D1 keeps automatic:
//   baseline  variables: { org: 1 }      candidate  variables: { org: 2 }
// The scenarios use it where it belongs (`/orgs/{{org}}`), and also read product 1 and page 1
// of the catalogue, written as literals. Products and pages have nothing to do with
// organisations and are identical in both environments.
//
// The pair "variable org: 1 -> 2" is then applied by bare value to every literal path segment
// and string query value in every request sent to the candidate.
const products = { 1: { sku: 'A-100', title: 'Anvil' }, 2: { sku: 'B-200', title: 'Bellows' } };
const api = (org) => (m, p, url) => {
  if (p === `/orgs/${org}`) return { name: 'Acme', plan: 'team' };
  const one = /^\/products\/(\d+)$/.exec(p);
  if (one) return products[one[1]];
  if (p === '/catalogue') return { page: url.searchParams.get('page'), items: url.searchParams.get('page') === '1' ? ['A-100', 'B-200'] : [] };
  if (p === '/v/1/status') return { api: 'v1', ok: true };
  return undefined;
};
const b = await serve(api(1));
const c = await serve(api(2));
const calls = `requests:
  - { name: my organisation, path: "/orgs/{{org}}" }
  - { name: product 1, path: /products/1 }
  - { name: catalogue page 1, path: /catalogue, query: { page: "1" } }
  - { name: version 1 status, path: /v/1/status }
`;
const dir = project('work-08', {
  'calls.yaml': calls,
  'parity.yaml': `version: 1
environments:
  baseline: { url: "${b.url}", variables: { org: 1 } }
  candidate: { url: "${c.url}", variables: { org: 2 } }
sources:
  - requests: ./calls.yaml
`,
});
const run = await parity(dir, ['compare', '--quiet']);
const r = run.report;
say('exit code:', run.status, ' rules in force:', JSON.stringify(r.rules ?? []));
for (const m of mappings(r)) say('   mapping', m);
const asked = {};
for (const s of r.scenarios) {
  const st = s.steps[0];
  asked[s.name] = st.candidate.request.url.replace(c.url, '');
  say(`   ${s.name} => ${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`);
  say(`       baseline asked ${st.baseline.request.url.replace(b.url, '')} (${st.baseline.response?.status}); candidate asked ${asked[s.name]} (${st.candidate.response?.status}); resolved ${JSON.stringify(st.candidate.request.resolved ?? [])}`);
}
const wrong = asked['product 1'] === '/products/2' && asked['catalogue page 1'] === '/catalogue?page=2' && asked['version 1 status'] === '/v/2/status';
const falseChanges = r.scenarios.filter((s) => s.outcome === 'changed').map((s) => s.name);
say(`\nliterals that are not the organisation were rewritten for the candidate: ${wrong}`);
say(`reported as changed although both environments behave identically: ${JSON.stringify(falseChanges)}`);
finish(wrong && falseChanges.length === 3, 'a per-environment variable rewrites unrelated literals in the default configuration');
