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
// 06. Default configuration, no rule, no declared key. Both environments hold the same data
// under the same identifiers (a restored copy). The candidate has a regression: every task is
// attributed to the wrong user. Because two different requests (the list and the item) show the
// same wrong reference,
// the engine records "baseline's Ada = candidate's Eve" as a pair (evidence `derived`), reports
// every scenario unchanged, exits 0, and redirects a later request for Ada to Eve.
//
// Truth: usr_ada_0001 is the same user in both environments, and so is usr_eve_0666.
const tasks = (owners) => [{ id: 1, owner_id: owners[0], title: 'Ship it' }, { id: 2, owner_id: owners[1], title: 'Review it' }];
const usersById = { usr_ada_0001: { id: 'usr_ada_0001', name: 'Ada' }, usr_eve_0666: { id: 'usr_eve_0666', name: 'Eve' }, usr_bob_0002: { id: 'usr_bob_0002', name: 'Bob' }, usr_mal_0777: { id: 'usr_mal_0777', name: 'Mal' } };
const api = (owners) => (m, p) => {
  if (p === '/tasks') return tasks(owners);
  if (p === '/tasks/recent') return tasks(right); // this route is correct in both environments
  const t = /^\/tasks\/(\d+)$/.exec(p);
  if (t) return tasks(owners).find((x) => String(x.id) === t[1]);
  if (p === '/users') return Object.values(usersById);
  const u = /^\/users\/([^/]+)$/.exec(p);
  return u ? usersById[u[1]] : undefined;
};
const LIST_AND_ITEMS = `requests:\n  - { name: tasks, path: /tasks }\n  - { name: task 1, path: /tasks/1 }\n  - { name: task 2, path: /tasks/2 }\n`;
const right = ['usr_ada_0001', 'usr_bob_0002'];
const wrong = ['usr_eve_0666', 'usr_mal_0777'];
const trial = async (label, calls, extraFiles = {}) => {
  const b = await serve(api(right));
  const c = await serve(api(wrong));
  const dir = project(`work-06/${label}`, {
    'calls.yaml': calls,
    ...extraFiles,
    'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - requests: ./calls.yaml\n${extraFiles['flow.yaml'] ? '  - workflows: ./flow.yaml\n' : ''}`,
  });
  const run = await parity(dir, ['compare', '--quiet']);
  say(`\n== ${label}: exit ${run.status}; rules in force ${JSON.stringify(run.report.rules ?? [])}; proposals ${JSON.stringify((run.report.suggestions ?? []).map((s) => s.rule.kind))}`);
  for (const o of outcomes(run.report)) say('   ', o);
  for (const m of mappings(run.report)) say('    mapping', m);
  for (const s of run.report.scenarios) for (const st of s.steps) if ((st.candidate?.request?.resolved ?? []).length) say(`    ${s.name} / ${st.name}: baseline asked ${st.baseline.request.url.replace(b.url, '')}, candidate asked ${st.candidate.request.url.replace(c.url, '')}`);
  b.close(); c.close();
  return run;
};
// A. The ordinary reads: the list of tasks and each task. Nothing reads users.
const a = await trial('list-and-items', LIST_AND_ITEMS);
// B. The same, plus a workflow whose second step reads the owner the baseline names.
const bb = await trial('list-items-and-a-read-of-the-owner', LIST_AND_ITEMS, {
  'flow.yaml': `name: owner of the first task\nsteps:\n  - request: GET /tasks\n  - request: GET /users/usr_ada_0001\n`,
});
// C. Control: the users list is among the reads, so the identifiers are known to be shared.
const cc = await trial('control-users-list-is-read', LIST_AND_ITEMS + `  - { name: users, path: /users }\n`);
// D. A third route on which the candidate shows the RIGHT owner for the same tasks: the
// candidate itself uses usr_ada_0001, which contradicts "Ada is Eve there". The pair is still made.
const dd = await trial('a-third-route-contradicts-the-pair', LIST_AND_ITEMS + `  - { name: recent tasks, path: /tasks/recent }\n`);
const allUnchanged = (run, names) => names.every((n) => run.report.scenarios.find((s) => s.name === n)?.outcome === 'unchanged');
const wrongPair = (run) => (run.report.identity?.mappings ?? []).some((m) => m.baseline === 'usr_ada_0001' && m.candidate === 'usr_eve_0666' && m.evidence === 'derived');
const redirected = bb.report.scenarios.some((s) => s.steps.some((st) => st.candidate?.request?.url?.endsWith('/users/usr_eve_0666') && st.baseline?.request?.url?.endsWith('/users/usr_ada_0001')));
const concealed = allUnchanged(a, ['tasks', 'task 1', 'task 2']) && a.status === 0 && wrongPair(a);
const control = cc.report.scenarios.filter((s) => s.name !== 'users').every((s) => s.outcome === 'changed');
say(`\nA: wrong owner on every task reported unchanged with exit 0 and a derived pair Ada->Eve: ${concealed}`);
say(`B: a request for the baseline's Ada was sent to the candidate as a request for Eve: ${redirected}`);
say(`C: control, with the users list read, the same regression is reported as changed: ${control}`);
const contradicted = wrongPair(dd) && allUnchanged(dd, ['tasks', 'task 1', 'task 2', 'recent tasks']);
say(`D: with a route on which the candidate uses Ada's own identifier, the pair Ada->Eve is still made and everything is unchanged: ${contradicted}`);
finish(concealed && redirected && contradicted, 'a consistently wrong reference is paired, concealed and used to redirect requests');
