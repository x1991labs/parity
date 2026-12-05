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
// 04. Round-1 mechanism M3 ("a request written with one environment's identifier") is fixed
// for string identifiers only. With numeric identifiers the baseline's number is still sent
// to the candidate and the candidate's 404 is reported as a change, in the default
// configuration, although the engine itself sees that the two lists have no identifier in
// common and proposes the key that would pair them.
//
// Truth: the same three boards exist in both environments under different identifiers. The
// environments behave identically.
const mk = (ids) => [
  { id: ids[0], name: 'Roadmap', position: 1 },
  { id: ids[1], name: 'Backlog', position: 2 },
  { id: ids[2], name: 'Archive', position: 3 },
];
const api = (ids) => (m, p) => {
  if (p === '/boards') return mk(ids);
  const one = /^\/boards\/([^/]+)$/.exec(p);
  return one ? mk(ids).find((x) => String(x.id) === one[1]) : undefined;
};
const facts = {};
for (const [label, idsB, idsC] of [
  ['numeric', [101, 102, 103], [201, 202, 203]],
  ['string', ['brd_a1b2c3d4e5f6', 'brd_b1b2c3d4e5f6', 'brd_c1b2c3d4e5f6'], ['brd_x9y8z7w6v5u4', 'brd_y9y8z7w6v5u4', 'brd_z9y8z7w6v5u4']],
]) {
  const b = await serve(api(idsB));
  const c = await serve(api(idsC));
  const dir = project(`work-04/${label}`, {
    'calls.yaml': `requests:\n  - { name: boards, path: /boards }\n  - { name: one board, path: /boards/${idsB[0]} }\n`,
    'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - requests: ./calls.yaml\n`,
  });
  const run = await parity(dir, ['compare', '--quiet']);
  const s = run.report.scenarios.find((x) => x.name === 'one board');
  const st = s.steps[0];
  say(`${label} identifiers: exit ${run.status}`);
  for (const o of outcomes(run.report)) say('   ', o);
  say(`    environments judged: ${run.report.identity?.environments} (${run.report.identity?.basis})`);
  say(`    one board: baseline status ${st.baseline?.response?.status ?? '(not sent)'}, candidate status ${st.candidate?.response?.status ?? '(not sent)'}; differences ${JSON.stringify(st.differences.map((d) => [d.location ?? d.path, d.kind]))}`);
  say(`    proposals: ${JSON.stringify((run.report.suggestions ?? []).map((x) => [x.rule.kind, x.rule.operation, x.rule.key]))}`);
  say(`    candidate was asked for the baseline's identifier in the comparison: ${c.log.filter((q) => q.url === `/boards/${idsB[0]}`).length} time(s)`);
  facts[label] = `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`;
  b.close(); c.close();
}
say(`\nstring identifiers: ${facts.string}; numeric identifiers: ${facts.numeric}`);
finish(facts.numeric === 'changed' && facts.string === 'inconclusive:identity_unresolved', 'with numeric identifiers the 404 for the baseline\'s identifier is still a change');
