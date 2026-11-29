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
// 02. After the natural key the engine itself proposes for `users` is accepted (exactly what the
// acceptance rig does: `parity rules accept <id>`, nothing else), a fault in the candidate's
// answer for a *board* is reported as unchanged: the board request is redirected to another
// board through the users pair, and the two identifiers in the answers are then judged "the same
// resource" through the same users pair.
//
// Truth: users 17/18 in the baseline are users 23/24 in the candidate (independent numbering).
// Boards carry the same identifiers in both environments. The candidate's board 17 is broken
// (`columns` is null); the baseline's is not.
const users = (ids) => [
  { id: ids[0], email: 'ada@example.test', name: 'Ada' },
  { id: ids[1], email: 'bob@example.test', name: 'Bob' },
];
const board = (id) => ({ id, title: 'Untitled', columns: [], archived: false });
const api = (ids, broken) => (method, p) => {
  if (p === '/users') return users(ids);
  const user = /^\/users\/(\d+)$/.exec(p);
  if (user) return users(ids).find((u) => String(u.id) === user[1]);
  const m = /^\/boards\/(\d+)$/.exec(p);
  if (m && ['17', '23'].includes(m[1])) return broken && m[1] === '17' ? { ...board(17), columns: null } : board(Number(m[1]));
  return undefined;
};
const b = await serve(api([17, 18], false));
const c = await serve(api([23, 24], true)); // the candidate's board 17 is faulty
const calls = `requests:
  - { name: users, path: /users }
  - { name: board 17, path: /boards/17 }
`;
const dir = project('work-02', {
  'calls.yaml': calls,
  'parity.yaml': `version: 1
environments:
  baseline: { url: "${b.url}" }
  candidate: { url: "${c.url}" }
sources:
  - requests: ./calls.yaml
`,
});
const show = (label, run) => {
  say(`\n== ${label} (exit ${run.status})`);
  for (const o of outcomes(run.report)) say('   ', o);
  const st = run.report?.scenarios?.find((s) => s.name === 'board 17')?.steps?.[0];
  say(`    board 17: baseline asked ${st?.baseline?.request?.url?.replace(b.url, '')}, candidate asked ${st?.candidate?.request?.url?.replace(c.url, '')}; resolved ${JSON.stringify(st?.candidate?.request?.resolved ?? [])}`);
  say(`    board 17 differences: ${JSON.stringify((st?.differences ?? []).map((d) => [d.path, d.kind]))}`);
  for (const m of mappings(run.report)) say('    mapping', m);
};
const before = await parity(dir, ['compare', '--quiet']);
show('default configuration: the fault at $.columns of the candidate\'s board 17', before);
const proposals = (before.report?.suggestions ?? []).map((s) => ({ id: s.rule.id, kind: s.rule.kind, operation: s.rule.operation, key: s.rule.key }));
say('    proposals:', JSON.stringify(proposals));
const accept = await parity(dir, ['rules', 'accept', ...proposals.map((p) => p.id)]);
say(`\n$ parity rules accept ${proposals.map((p) => p.id).join(' ')}  (exit ${accept.status})`);
say('   ', (accept.stdout + accept.stderr).trim().split('\n').slice(0, 4).join('\n    '));
const mark = c.log.length;
const after = await parity(dir, ['compare', '--quiet']);
const faultedRouteHits = c.log.slice(mark).filter((q) => q.method === 'GET' && q.url === '/boards/17').length;
show('after accepting the proposed rule and nothing else: the same fault', after);
const outcome = (run) => run.report?.scenarios?.find((s) => s.name === 'board 17')?.outcome;
const candidateStillFaulty = (await (await fetch(`${c.url}/boards/17`)).json()).columns === null;
say(`\ncandidate's /boards/17 still answers columns: null: ${candidateStillFaulty}`);
say(`board 17 before the rule: ${outcome(before)}; after the rule: ${outcome(after)}`);
// How scripts/eval/acceptance.mjs would count it: the faulted route answered during the run
// (the discovery reads still ask the candidate for /boards/17, so the proxy's fault is "applied"),
// the scenario "made" the request (its baseline address is the route), and it is unchanged.
const st = after.report.scenarios.find((s) => s.name === 'board 17').steps[0];
const madeRoute = [st.baseline, st.candidate].some((side) => `${side.request.method} ${new URL(side.request.url).pathname}` === 'GET /boards/17');
say(`rig view: faulted route GET /boards/17 answered ${faultedRouteHits} time(s) by the candidate in that run (fault applied); scenario made the route: ${madeRoute}; outcome ${outcome(after)} => classified ${madeRoute && faultedRouteHits > 0 && outcome(after) === 'unchanged' ? 'CONCEALED' : 'not concealed'}`);
finish(outcome(before) === 'changed' && outcome(after) === 'unchanged' && candidateStillFaulty && proposals.every((p) => p.kind === 'natural_key' && p.operation === 'GET /users'),
  'an accepted users key hides a fault in a board');
