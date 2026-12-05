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
// 10. The fix for "a request written with the baseline's identifier" (item 4) looks only at a
// whole literal path segment and a whole literal string query value. The same identifier
// written anywhere else is still sent to the candidate exactly as the baseline knows it, and
// the candidate's "not found" is still reported as a change:
//   a. through a scenario variable            GET /boards/{{board}}        (variables: { board: <baseline id> })
//   b. inside a longer segment                GET /boards/<baseline id>.json
//   c. in a JSON body                         POST /cards { board_id: <baseline id> }
//   d. in a request header                    GET /cards  X-Board: <baseline id>
// This holds without a key (owner: "treat ambiguous or missing correspondence as inconclusive")
// and with the key declared (each environment should get its own identifier). In (c) with the
// key, a request whose address IS rewritten carries a body that still names the baseline's board.
//
// Truth: the same two boards exist in both environments under generated identifiers. The two
// environments behave identically.
const B = ['brd_a1b2c3d4e5f6', 'brd_b1b2c3d4e5f6'];
const C = ['brd_x9y8z7w6v5u4', 'brd_y9y8z7w6v5u4'];
const mk = (ids) => [{ id: ids[0], name: 'Roadmap' }, { id: ids[1], name: 'Backlog' }];
const api = (ids) => (m, p, url, req) => {
  const rows = mk(ids);
  const has = (id) => rows.some((r) => r.id === id);
  if (p === '/boards') return rows;
  const json = /^\/boards\/([^/]+)\.json$/.exec(p);
  if (json) return rows.find((r) => r.id === json[1]);
  const one = /^\/boards\/([^/]+)$/.exec(p);
  if (one) return rows.find((r) => r.id === one[1]);
  const cards = /^\/boards\/([^/]+)\/cards$/.exec(p);
  if (cards && m === 'POST') return has(cards[1]) ? [201, { created: true }] : [404, { error: 'no such board' }];
  if (p === '/cards' && m === 'GET') return has(req.headers['x-board']) ? { cards: [] } : [404, { error: 'no such board' }];
  return undefined;
};
const bodySeen = [];
const withBody = (ids) => {
  const inner = api(ids);
  return (m, p, url, req) => inner(m, p, url, req);
};
const calls = `requests:
  - { name: boards, path: /boards }
  - { name: b. longer segment, path: /boards/${B[0]}.json }
  - { name: d. header, path: /cards, headers: { X-Board: ${B[0]} } }
`;
const flows = `workflows:
  - name: a. scenario variable
    variables: { board: ${B[0]} }
    steps:
      - request: GET /boards/{{board}}
  - name: c. body
    steps:
      - request:
          method: POST
          path: /boards/${B[0]}/cards
          body: { board_id: ${B[0]}, title: Hello }
`;
const trial = async (label, identity) => {
  const b = await serve(withBody(B));
  const c = await serve(withBody(C));
  const dir = project(`work-10/${label}`, {
    'calls.yaml': calls,
    'flows.yaml': flows,
    'parity.yaml': `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - requests: ./calls.yaml\n  - workflows: ./flows.yaml\n${identity}`,
  });
  const run = await parity(dir, ['compare', '--quiet']);
  say(`\n== ${label}: exit ${run.status}`);
  const out = {};
  for (const s of run.report.scenarios) {
    const st = s.steps[s.steps.length - 1];
    const q = st.candidate?.request;
    out[s.name[0]] = { outcome: `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`, url: q?.url?.replace(c.url, ''), status: st.candidate?.response?.status, body: q?.body };
    say(`    ${s.name} => ${out[s.name[0]].outcome}; candidate asked ${q?.method} ${out[s.name[0]].url} -> ${st.candidate?.response?.status ?? '(not sent)'}${q?.body ? `, body ${JSON.stringify(q.body)}` : ''}${q?.headers?.['x-board'] ? `, x-board ${q.headers['x-board']}` : ''}`);
  }
  const posted = c.log.filter((q) => q.method === 'POST').map((q) => `${q.url} ${q.body}`);
  if (posted.length) say(`    candidate server received: POST ${posted[0]}`);
  b.close(); c.close();
  return { out, posted };
};
const none = await trial('no key declared', '');
const keyed = await trial('key declared', 'identity:\n  resources:\n    - { name: boards, request: GET /boards, key: [name] }\n');
const stillChanged = (t) => ['a', 'b', 'c', 'd'].filter((k) => t.out[k]?.outcome === 'changed');
say(`\nwithout a key, reported as changed (the candidate was sent the baseline's identifier): ${JSON.stringify(stillChanged(none))}`);
say(`with the key,  reported as changed (the identifier was not resolved there):            ${JSON.stringify(stillChanged(keyed))}`);
const mixed = keyed.posted.some((x) => x.includes(`/boards/${C[0]}/cards`) && x.includes(B[0]));
say(`with the key, the candidate received a write whose address names its own board and whose body names the baseline's: ${mixed}`);
finish(stillChanged(none).length >= 3 && stillChanged(keyed).length >= 2, 'the baseline\'s identifier still reaches the candidate outside a whole literal segment');
