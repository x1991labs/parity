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
// 12. The candidate's identifier is spliced into the address as raw text and the result is then
// rendered as a template (runner.rs: resolve_identifiers returns the address with the
// counterpart inserted; build_request passes that string to render_text). So:
//   a. an identifier containing `?`, `#` or `/` changes the shape of the request instead of
//      naming the resource (query injection, a fragment, an extra segment);
//   b. an identifier containing `{{name}}` is evaluated: a value taken from the candidate's own
//      response decides which variable of the run is written into the request.
// Both end as a false "changed" here. Path values that come from variables are percent-encoded
// (`/things/{{id}}`), so the two ways of naming the same resource do not send the same request.
//
// Truth: the same three things exist in both environments, paired by name (declared key).
const list = (rows) => (m, p, url) => {
  if (p === '/things') return rows;
  const one = /^\/things\/(.+)$/.exec(url.pathname + url.search + url.hash);
  return one ? rows.find((r) => r.id === decodeURIComponent(one[1])) : undefined;
};
const B = [{ id: 'alpha', name: 'One' }, { id: 'beta', name: 'Two' }, { id: 'gamma', name: 'Three' }];
const C = [{ id: 'report?draft=1#top', name: 'One' }, { id: 'x{{region}}y', name: 'Two' }, { id: 'folder/item', name: 'Three' }];
const b = await serve(list(B));
const c = await serve(list(C));
const dir = project('work-12', {
  'calls.yaml': `requests:
  - { name: one (literal), path: /things/alpha }
  - { name: two (literal), path: /things/beta }
  - { name: three (literal), path: /things/gamma }
`,
  'parity.yaml': `version: 1
environments:
  baseline: { url: "${b.url}", variables: { region: eu } }
  candidate: { url: "${c.url}", variables: { region: eu } }
sources:
  - requests: ./calls.yaml
execution: { nondeterminism_check: off }
identity:
  resources:
    - { name: things, request: GET /things, key: [name] }
`,
});
const run = await parity(dir, ['compare', '--quiet']);
const r = run.report;
say('exit code:', run.status);
const facts = {};
for (const s of r.scenarios) {
  const st = s.steps[0];
  const received = c.log.map((q) => q.url).filter((u) => u !== '/things' && !B.some((x) => u === `/things/${x.id}`));
  facts[s.name] = { outcome: s.outcome, status: st.candidate.response?.status };
  say(`   ${s.name} => ${s.outcome}; candidate status ${st.candidate.response?.status}; resolved ${JSON.stringify(st.candidate.request.resolved ?? [])}`);
}
const raw = c.log.map((q) => q.url).filter((u) => u !== '/things' && !B.some((x) => u === `/things/${x.id}`));
say('what the candidate server actually received for the three rewritten requests:', JSON.stringify(raw));
say('what it would have to receive to name those resources:', JSON.stringify(C.map((x) => `/things/${encodeURIComponent(x.id)}`)));
const injected = raw.includes('/things/report?draft=1');
const evaluated = raw.includes('/things/xeuy');
const split = raw.includes('/things/folder/item');
say(`\nquery injected and fragment dropped: ${injected}; template in an identifier evaluated: ${evaluated}; slash sent as a path separator: ${split}`);
say(`false changes: ${JSON.stringify(Object.entries(facts).filter(([, f]) => f.outcome === 'changed').map(([n]) => n))}`);
finish(injected && evaluated && split, 'the counterpart is inserted into the address unescaped and then rendered as a template');
