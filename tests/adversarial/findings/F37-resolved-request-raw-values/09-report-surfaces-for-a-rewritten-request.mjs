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
// 09. What the outputs say about a request that was rewritten for the candidate.
// Owner, section 4: "Show the original and resolved requests in the report."
//
// Users are paired by a declared key (email); the baseline's 17 is the candidate's 23.
// Three requests are rewritten: an address, a string query value, and a query parameter that
// the engine's own redactor treats as a credential (`key`).
const users = (ids) => [{ id: ids[0], email: 'ada@example.test', name: 'Ada' }, { id: ids[1], email: 'bob@example.test', name: 'Bob' }];
const api = (ids) => (m, p, url) => {
  if (p === '/users') return users(ids);
  const u = /^\/users\/(\d+)$/.exec(p);
  if (u) return users(ids).find((x) => String(x.id) === u[1]);
  if (p === '/audit') return { for: 'ada@example.test', entries: 3 };
  if (p === '/lookup') return { found: true };
  return undefined;
};
const b = await serve(api([17, 18]));
const c = await serve(api([23, 24]));
let uploaded = null;
const hosted = await serve((m, p, url, req) => { return m === 'POST' && p === '/api/v1/ingest' ? { run: { url: 'http://127.0.0.1/none' } } : undefined; });
const dir = project('work-09', {
  'calls.yaml': `requests:
  - { name: user 17, path: /users/17 }
  - { name: audit of user 17, path: /audit, query: { user: "17" } }
  - { name: lookup by key, path: /lookup, query: { key: "17" } }
`,
  'parity.yaml': `version: 1
environments:
  baseline: { url: "${b.url}" }
  candidate: { url: "${c.url}" }
sources:
  - requests: ./calls.yaml
identity:
  resources:
    - { name: users, request: GET /users, key: [email] }
`,
});
const run = await parity(dir, ['compare', '--verbose', '--html', 'report.html', '--summary', 'summary.md', '--junit', 'junit.xml']);
const r = run.report;
say('exit code:', run.status);
for (const s of r.scenarios) {
  const q = s.steps[0].candidate.request;
  say(`   ${s.name} => ${s.outcome}`);
  say(`       candidate url (JSON): ${q.url.replace(c.url, '')}`);
  say(`       written       (JSON): ${q.written?.replace(c.url, '') ?? '(absent)'}`);
  say(`       resolved      (JSON): ${JSON.stringify(q.resolved ?? [])}`);
}
const terminal = run.stdout + run.stderr;
const rendered = await parity(dir, ['report', '.parity/report.json']);
const files = { 'terminal output of `parity compare --verbose`': terminal, 'terminal output of `parity report`': rendered.stdout + rendered.stderr, 'Markdown summary': readFileSync(path.join(dir, 'summary.md'), 'utf8'), 'HTML report': readFileSync(path.join(dir, 'report.html'), 'utf8'), 'JUnit': readFileSync(path.join(dir, 'junit.xml'), 'utf8') };
say('\nDoes each output show that a request was rewritten?');
const silent = [];
for (const [name, text] of Object.entries(files)) {
  // The HTML file embeds the JSON report as data. What counts is whether its viewer renders the
  // two members: any mention of them other than as JSON keys of that embedded data.
  const visible = name === 'HTML report'
    ? (text.match(/written|resolved/g) ?? []).length - (text.match(/"written":|"resolved":|unresolved|rewritten/g) ?? []).length > 0
    : /→ `23`|resolved|as written|rewritten|\/users\/17/.test(text);
  if (!visible) silent.push(name);
  say(`   ${name}: ${visible ? 'yes' : 'NO'} (${text.length} bytes)`);
}
say(`   result class of the two scenarios whose query was rewritten through the pair: ${JSON.stringify(r.scenarios.filter((s) => s.name !== 'user 17').map((s) => s.equivalence))} ("observed" is defined as: the two answers are the same, value for value, nobody decided)`);
const audit = r.scenarios.find((s) => s.name === 'audit of user 17').steps[0].candidate.request;
const writtenLacksQuery = audit.written !== undefined && !audit.written.includes('user=17');
say(`\n"written" for the query rewrite shows the original query value: ${!writtenLacksQuery} (written = ${audit.written?.replace(c.url, '')})`);
const key = r.scenarios.find((s) => s.name === 'lookup by key').steps[0].candidate.request;
const keyRewritten = c.log.some((q) => q.url === '/lookup?key=23');
const redactionMismatch = /key=(%5B|\[)REDACTED/.test(key.url) && (key.resolved ?? []).some((x) => x.includes('`17`') && x.includes('`23`'));
say(`query parameter \`key\` (redacted as a credential in the URL: ${key.url.replace(c.url, '')}) was rewritten for the candidate: ${keyRewritten}; its old and new values are printed in "resolved": ${redactionMismatch}`);
// The copy that would leave the machine at the default disclosure level, sent to a local server.
const up = await parity(dir, ['upload', '.parity/report.json', '--api-url', hosted.url], { PARITY_TOKEN: 'local-test-token' });
const body = hosted.log.find((q) => q.method === 'POST')?.body ?? '';
const sentCopy = body ? JSON.parse(body) : null;
const leakedKeyValue = body.includes('ada@example.test');
say(`\nupload (default level "${sentCopy?.run?.shared}") to a local capture server: exit ${up.status}, ${body.length} bytes`);
say(`   identity.mappings in the uploaded copy: ${JSON.stringify((sentCopy?.identity?.mappings ?? []).map((m) => [m.label, m.baseline, m.candidate]))}`);
say(`   the natural key value (an email address) is in the uploaded copy: ${leakedKeyValue}`);
if (leakedKeyValue) say(`   where: ${JSON.stringify(sentCopy.scenarios.flatMap((s) => s.steps.flatMap((st) => st.candidate?.request?.resolved ?? [])).slice(0, 2))}`);
say(`\noutputs that do not show the rewrite at all: ${JSON.stringify(silent)}`);
finish(silent.length === 5 && writtenLacksQuery && leakedKeyValue, 'only the JSON report shows a rewrite; the written query is not shown; the uploaded copy carries the key value');
