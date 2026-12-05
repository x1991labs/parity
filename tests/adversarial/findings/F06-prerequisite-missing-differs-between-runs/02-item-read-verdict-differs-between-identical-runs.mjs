// Self-contained reproduction. Two HTTP servers on 127.0.0.1 (ephemeral ports), a scratch
// project, and the `parity` binary built from HEAD. Nothing leaves loopback. Exit 0: the
// defect reproduced. Exit 1: it did not.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const BIN = parityBinary;
const HERE = scratchRoot;
const servers = [];

/** A server whose handler returns a JSON value (200), `{ status, body }`, or null (404). Every request is logged. */
function serve(handler) {
  const log = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      log.push(`${req.method} ${req.url}`);
      const url = new URL(req.url, 'http://x');
      let out;
      try {
        out = handler({ method: req.method, path: url.pathname, query: url.searchParams, body: Buffer.concat(chunks).toString('utf8'), headers: req.headers });
      } catch (e) {
        out = { status: 500, body: { error: String(e) } };
      }
      if (out === undefined || out === null) out = { status: 404, body: { error: 'not found' } };
      if (!(typeof out === 'object' && !Array.isArray(out) && 'status' in out && 'body' in out)) out = { status: 200, body: out };
      res.writeHead(out.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.body));
    });
  });
  servers.push(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, log })));
}
const closeAll = () => Promise.all(servers.map((s) => new Promise((r) => s.close(r))));

/** Runs the binary. `CI` is not passed on: it changes what the CLI does. */
function parity(args, cwd, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(BIN, args, { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1', ...extraEnv } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/** A scratch project: an OpenAPI description (or other files) and parity.yaml. */
function project(name, { paths, baseline, candidate, config = '', generation = 'generation: { variations: [valid], random_valid: 0 }', files = {} }) {
  const dir = path.join(HERE, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if (paths) writeFileSync(path.join(dir, 'openapi.json'), JSON.stringify({ openapi: '3.0.3', info: { title: name, version: '1' }, paths }, null, 1));
  for (const [file, text] of Object.entries(files)) writeFileSync(path.join(dir, file), text);
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${baseline.url}" }\n  candidate: { url: "${candidate.url}" }\nsources:\n  - openapi: ./openapi.json\n${generation}\n${config}\n`);
  return dir;
}

/** `parity compare`, repeated while this shared machine has no free loopback port (os error 49). */
async function compare(dir, logs = [], args = []) {
  for (let attempt = 0; ; attempt++) {
    for (const log of logs) log.length = 0;
    const out = await parity(['compare', '--quiet', ...args], dir);
    let report = null;
    let text = '';
    try {
      text = readFileSync(path.join(dir, '.parity/report.json'), 'utf8');
      report = JSON.parse(text);
    } catch {}
    const starved = /os error 49|Can't assign requested address/.test(text + out.stdout + out.stderr);
    if (!starved || attempt >= 40) return { ...out, report, text };
    await new Promise((r) => setTimeout(r, 4000));
  }
}
const scenario = (report, id) => report.scenarios.find((s) => s.id === id);
const verdict = (s) => (s ? `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}${s.matched ? ` (matched: ${s.matched})` : ''}` : 'no such scenario');
const sent = (s, env) => (s?.steps ?? []).map((st) => (st[env]?.request ? `${st[env].request.method} ${new URL(st[env].request.url).pathname}${new URL(st[env].request.url).search} -> ${st[env].response?.status ?? 'no answer'}` : 'not sent')).join('; ') || 'not sent';
const uniq = (log) => [...new Set(log)].join(', ');
const op = (parameters = [], extra = {}) => ({ parameters, responses: { 200: { description: 'ok', content: { 'application/json': { schema: {} } } } }, ...extra });
const P = (name, schema = { type: 'string' }, extra = {}) => ({ name, in: 'path', required: true, schema, ...extra });
const Q = (name, schema = { type: 'string' }, extra = {}) => ({ name, in: 'query', schema, ...extra });
/** `GET <prefix>/<value>`: the item of `list` whose `key` is that value, or 404. */
const itemOf = (list, key, prefix) => (r) => {
  if (!r.path.startsWith(`${prefix}/`)) return null;
  const value = decodeURIComponent(r.path.slice(prefix.length + 1));
  return list.find((x) => String(x[key]) === value) ?? { status: 404, body: { error: 'no such item' } };
};
let reproduced = true;
const check = (label, ok) => {
  console.log(`${ok ? 'REPRODUCED' : 'NOT REPRODUCED'}: ${label}`);
  if (!ok) reproduced = false;
};
const finish = async () => {
  await closeAll();
  console.log(reproduced ? '\nRESULT: defect reproduced (exit 0)' : '\nRESULT: defect did NOT reproduce (exit 1)');
  process.exit(reproduced ? 0 : 1);
};

// FINDING 02 (H4). A list that is empty when the first run starts and that the run's own writes
// fill (here: every POST /notes records an event; nothing in the description deletes events).
// Run 1 withholds the item read as `inconclusive:prerequisite_missing`; run 2, the same command
// against the same two servers, sends it and reports `unchanged`. The acceptance rig compares
// `outcome:reason_code` per scenario across its 20 identical runs (acceptance.mjs:143-156) and
// counts any scenario with two values other than `inconclusive:nondeterministic` as unstable.
// Before item 6 both runs reported `unchanged` (a 404 on both sides, then a 200 on both sides).
function app() {
  const events = [];
  return (r) => {
    if (r.method === 'POST' && r.path === '/notes') {
      let body = {};
      try { body = JSON.parse(r.body || '{}'); } catch {}
      if (typeof body.text !== 'string' || body.text === '') return { status: 400, body: { error: 'text is required' } };
      events.push({ id: events.length + 1, kind: 'note.created' });
      return { status: 201, body: { text: body.text } };
    }
    if (r.method === 'GET' && r.path === '/events') return events;
    if (r.method === 'GET') return itemOf(events, 'id', '/events')(r);
    return null;
  };
}
const baseline = await serve(app());
const candidate = await serve(app());
const dir = project('work-02', {
  baseline,
  candidate,
  generation: '', // the default generation: every variation
  paths: {
    '/notes': { post: { requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } } } } } }, responses: { 201: { description: 'created', content: { 'application/json': { schema: {} } } } } } },
    '/events': { get: op() },
    '/events/{id}': { get: op([P('id', { type: 'integer' })]) },
  },
});
const outcomes = [];
for (let i = 1; i <= 3; i++) {
  const run = await compare(dir, [baseline.log, candidate.log]);
  // What the rig records per scenario: acceptance.mjs:138.
  outcomes.push(Object.fromEntries(run.report.scenarios.map((s) => [s.id, `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`])));
  const item = scenario(run.report, 'openapi:GET /events/{id}#valid');
  console.log(`run ${i}: GET /events/{id} valid -> ${verdict(item)}; sent: ${sent(item, 'baseline')} | ${sent(item, 'candidate')}`);
  if (item?.reason) console.log(`        reason: ${item.reason}`);
}
// The rig's own rule for H4 (acceptance.mjs:147-156).
const variants = {};
for (const run of outcomes) for (const [id, outcome] of Object.entries(run)) (variants[id] ??= new Set()).add(outcome);
const unstable = Object.entries(variants).filter(([, set]) => set.size >= 2 && [...set].filter((o) => o !== 'inconclusive:nondeterministic').length > 1);
console.log(`\nscenarios the rig's H4 rule counts as unstable over these identical runs: ${unstable.length}`);
for (const [id, set] of unstable) console.log(`  ${id}: ${[...set].join(' / ')}`);
check('an item read is withheld in run 1 and compared in run 2', outcomes[0]['openapi:GET /events/{id}#valid'] === 'inconclusive:prerequisite_missing' && outcomes[1]['openapi:GET /events/{id}#valid'] === 'unchanged');
check('the rig would count at least one unstable scenario (H4 threshold: 0)', unstable.length > 0);
await finish();
