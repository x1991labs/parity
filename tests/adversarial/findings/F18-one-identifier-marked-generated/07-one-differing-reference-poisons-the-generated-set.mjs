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
// 07. Default configuration. Both environments hold the same data under the same identifiers.
// The candidate returns a wrong reference for ONE project on ONE route (`team_id` is
// `platform` where the baseline says `core`): the shape of the rig's value_change,
// swap_reference and fresh_identifier faults on an identifier-named string.
//
// Because the differing value sits in a member named like an identifier, on a resource whose
// own identifier is equal on both sides, and was seen in one request only, the engine marks
// the baseline's value `core` as "generated by the baseline for itself", for the whole run
// and by bare value. Consequences:
//   (1) the regression itself is not reported as a change: inconclusive, identity_unresolved;
//   (2) every other request whose address contains the segment `core` is not sent to either
//       environment and is inconclusive too, with a reason that is not true;
//   (3) a second, unrelated regression elsewhere (a plain setting that the baseline answers
//       with `core`) is no longer reported as a change either.
const projects = (team) => [{ id: 1, name: 'Apollo', team_id: team }, { id: 2, name: 'Zeus', team_id: 'infra' }];
const api = (team, layer) => (m, p) => {
  if (p === '/projects') return projects(team);
  if (p === '/teams/core/members') return { count: 2, members: ['ada', 'bob'] };
  if (p === '/core/health') return { ok: true };
  if (p === '/settings') return { default_layer: layer, retries: 3 };
  return undefined;
};
const calls = `requests:
  - { name: projects, path: /projects }
  - { name: members of team core, path: /teams/core/members }
  - { name: core health, path: /core/health }
  - { name: settings, path: /settings }
`;
const trial = async (label, candidateTeam, candidateLayer) => {
  const b = await serve(api('core', 'core'));
  const c = await serve(api(candidateTeam, candidateLayer));
  const dir = project(`work-07/${label}`, {
    'calls.yaml': calls,
    'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - requests: ./calls.yaml\n`,
  });
  const run = await parity(dir, ['compare', '--quiet']);
  say(`\n== ${label}: exit ${run.status}; environments judged ${run.report.identity?.environments}; mappings ${run.report.identity?.mappings_total ?? 0}`);
  for (const s of run.report.scenarios) {
    const st = s.steps[0];
    say(`    ${s.name} => ${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}; sent to baseline: ${Boolean(st.baseline?.response)}, to candidate: ${Boolean(st.candidate?.response)}`);
    if (s.outcome === 'inconclusive') say(`       reason: ${(s.reason ?? '').slice(0, 200)}`);
  }
  b.close(); c.close();
  return Object.fromEntries(run.report.scenarios.map((s) => [s.name, `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`]));
};
const clean = await trial('no fault', 'core', 'core');
const second = await trial('control: only the setting differs', 'core', 'edge');
const faulty = await trial('one wrong reference, and the setting differs', 'platform', 'edge');
const control = Object.values(clean).every((o) => o === 'unchanged') && second.settings === 'changed';
const lost = faulty.projects === 'inconclusive:identity_unresolved';
const collateral = faulty['members of team core'] === 'inconclusive:identity_unresolved' && faulty['core health'] === 'inconclusive:identity_unresolved';
const masked = faulty.settings === 'inconclusive:identity_unresolved';
say(`\ncontrols: without a fault all four unchanged, and the setting alone is reported as changed: ${control}`);
say(`(1) the wrong reference is inconclusive instead of changed: ${lost}`);
say(`(2) two requests that have nothing to do with it were not sent and are inconclusive: ${collateral}`);
say(`(3) the unrelated setting regression is now inconclusive instead of changed: ${masked}`);
finish(control && lost && collateral && masked, 'one differing identifier-named string turns detections into inconclusive and stops unrelated requests');
