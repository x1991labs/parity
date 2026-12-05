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
// 13. Two pieces of evidence disagree about one identifier (a per-environment variable says the
// baseline's thing 1 is the candidate's 6; the declared key says it is 5). The conflict is
// detected and reported, and thing 1 is paired with neither, as the owner requires. But:
//   a. the candidate's 6 is blocked too, so thing 2 (which the declared key pairs with 6, and
//      nothing contradicts) is declared "only in the baseline", its request is sent as written
//      and the candidate's 404 is reported as a CHANGE;
//   b. the block is by bare value: a request about something else entirely whose address has
//      the segment `1` (`/pages/1`) is not sent to either environment, with the reason "the
//      identifier `1`, which the baseline generated for itself".
// Truth: thing 1 <-> 5 and thing 2 <-> 6 (by name). Pages are the same in both environments.
const list = (rows) => (m, p) => {
  if (p === '/things') return rows;
  const one = /^\/things\/(\d+)$/.exec(p);
  if (one) return rows.find((r) => String(r.id) === one[1]);
  if (p === '/pages/1') return { title: 'Welcome', body: 'Hello' };
  return undefined;
};
const b = await serve(list([{ id: 1, name: 'One' }, { id: 2, name: 'Two' }]));
const c = await serve(list([{ id: 5, name: 'One' }, { id: 6, name: 'Two' }]));
const dir = project('work-13', {
  'calls.yaml': `requests:\n  - { name: thing 1, path: /things/1 }\n  - { name: thing 2, path: /things/2 }\n  - { name: page 1, path: /pages/1 }\n`,
  'parity.yaml': `version: 1
environments:
  baseline: { url: "${b.url}", variables: { featured: 1 } }
  candidate: { url: "${c.url}", variables: { featured: 6 } }
sources:
  - requests: ./calls.yaml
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
  facts[s.name] = `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`;
  say(`   ${s.name} => ${facts[s.name]}; baseline ${st.baseline?.response?.status ?? '(not sent)'}, candidate asked ${st.candidate?.request?.url?.replace(c.url, '')} -> ${st.candidate?.response?.status ?? '(not sent)'}`);
  if (s.reason) say(`       reason: ${s.reason.slice(0, 190)}`);
}
say('   conflicts reported:', JSON.stringify((r.identity?.conflicts ?? []).map((x) => x.explanation)));
say(`   only_in_baseline: ${r.identity?.only_in_baseline} (truth: 0)`);
for (const m of r.identity?.mappings ?? []) say(`   mapping ${m.baseline} -> ${m.candidate} [${m.evidence}] basis "${m.basis}"`);
const reported = (r.identity?.conflicts ?? []).length > 0 && facts['thing 1'] === 'inconclusive:identity_unresolved';
say(`\nconflict detected, reported, thing 1 not sent (sound): ${reported}`);
say(`a. thing 2, which nothing contradicts, reported as changed: ${facts['thing 2'] === 'changed'}`);
say(`b. the unrelated page 1 not sent and inconclusive: ${facts['page 1'] === 'inconclusive:identity_unresolved'}`);

// c. The declared key member does not exist on the candidate's resources at all (`name` there
// is called `label`). Nothing can be said about which resource is which. The engine instead
// concludes that every baseline resource "by its declared key has no counterpart", sends the
// baseline's identifier and reports the 404 as a change, and reports no problem with the key.
const byId = (rows) => (m, p) => {
  if (p === '/things') return rows;
  const one = /^\/things\/([^/]+)$/.exec(p);
  return one ? rows.find((r) => r.id === one[1]) : undefined;
};
const b3 = await serve(byId([{ id: 'thg_a1b2c3d4e5f6', name: 'One' }, { id: 'thg_b1b2c3d4e5f6', name: 'Two' }]));
const c3 = await serve(byId([{ id: 'thg_x9y8z7w6v5u4', label: 'One' }, { id: 'thg_y9y8z7w6v5u4', label: 'Two' }]));
const dir3 = project('work-13/key-absent-on-one-side', {
  'calls.yaml': `requests:\n  - { name: thing one, path: /things/thg_a1b2c3d4e5f6 }\n`,
  'parity.yaml': `version: 1
environments:
  baseline: { url: "${b3.url}" }
  candidate: { url: "${c3.url}" }
sources:
  - requests: ./calls.yaml
identity:
  resources:
    - { name: things, request: GET /things, key: [name] }
`,
});
const run3 = await parity(dir3, ['compare', '--quiet']);
const s3 = run3.report.scenarios[0];
const id3 = run3.report.identity ?? {};
say(`\nc. key member absent on the candidate: thing one => ${s3.outcome}${s3.reason_code ? `:${s3.reason_code}` : ''}; candidate asked ${s3.steps[0].candidate?.request?.url?.replace(c3.url, '')} -> ${s3.steps[0].candidate?.response?.status ?? '(not sent)'}`);
say(`   only_in_baseline ${id3.only_in_baseline}, only_in_candidate ${id3.only_in_candidate}; problems ${JSON.stringify(id3.problems ?? [])}; ambiguous ${JSON.stringify((id3.ambiguous ?? []).map((a) => a.shared))}`);
const absent = s3.outcome === 'changed' && id3.only_in_baseline === 2 && (id3.problems ?? []).length === 0;
say(`   reported as a change, both baseline resources counted as existing in the baseline only, no problem reported: ${absent}`);
finish(reported && facts['thing 2'] === 'changed' && facts['page 1'] === 'inconclusive:identity_unresolved' && absent, 'a conflict blocks by bare value; an uncontradicted or unjudgeable resource is declared missing and its 404 a change');
