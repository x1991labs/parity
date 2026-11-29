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

// FINDING 04. The owner: "Empty collections must be reported as unavailable test prerequisites".
// HEAD does so only when the answer is a bare array or an object with exactly one array member
// (identity.rs `observe`, the `length` closure). For any other ordinary shape of an empty
// collection nothing is recorded, and the item read goes out with an identifier nobody listed:
// the generator's type constant (`1`, `string`). Both sides answer 404 and the scenario is
// reported `unchanged` (matched: unexpected_error): the behaviour of round 1.
const paths = (type) => ({ '/users': { get: op() }, '/users/{id}': { get: op([P('id', { type })]) } });
const cases = [
  ['A. {"users": [], "errors": []}  (two array members)', () => ({ users: [], errors: [] }), 'integer'],
  ['B. {"data": {"users": []}}  (the list one level down)', () => ({ data: { users: [] } }), 'integer'],
  ['C. {"count": 0, "results": [], "facets": []}', () => ({ count: 0, results: [], facets: [] }), 'string'],
];
for (const [label, answer, type] of cases) {
  const api = (r) => (r.path === '/users' ? answer() : { status: 404, body: { error: 'no such user' } });
  const [b, c] = [await serve(api), await serve(api)];
  const dir = project(`work-04/${label.slice(0, 1).toLowerCase()}`, { baseline: b, candidate: c, paths: paths(type) });
  const run = await compare(dir, [b.log, c.log]);
  const read = scenario(run.report, 'openapi:GET /users/{id}#valid');
  console.log(label);
  console.log(`   GET /users/{id} valid: ${verdict(read)}; baseline received: ${uniq(b.log)}; candidate received: ${uniq(c.log)}`);
  check(`${label.slice(0, 2)} an empty collection: an identifier nobody listed was sent to both, and the result is not a missing prerequisite`, read?.reason_code !== 'prerequisite_missing' && read?.outcome === 'unchanged' && b.log.some((l) => /^GET \/users\/(1|string)$/.test(l)));
}
// Control: the shapes HEAD does recognise.
{
  const api = (r) => (r.path === '/users' ? { data: [], meta: { total: 0 } } : { status: 404, body: {} });
  const [b, c] = [await serve(api), await serve(api)];
  const dir = project('work-04/control', { baseline: b, candidate: c, paths: paths('integer') });
  const run = await compare(dir, [b.log, c.log]);
  const read = scenario(run.report, 'openapi:GET /users/{id}#valid');
  console.log('Control. {"data": [], "meta": {...}}');
  console.log(`   GET /users/{id} valid: ${verdict(read)}; baseline received: ${uniq(b.log)}`);
  check('control: one array member is recognised as an empty collection', read?.reason_code === 'prerequisite_missing');
}
// D. Empty in one environment only: the made-up identifier goes to both, and the item read is `unchanged`.
{
  const users = [{ id: 'u-ada', name: 'ada' }, { id: 'u-bob', name: 'bob' }];
  const full = (r) => (r.path === '/users' ? users : itemOf(users, 'id', '/users')(r));
  const empty = (r) => (r.path === '/users' ? [] : { status: 404, body: { error: 'no such item' } });
  const [b, c] = [await serve(full), await serve(empty)];
  const dir = project('work-04/d', { baseline: b, candidate: c, paths: paths('string') });
  const run = await compare(dir, [b.log, c.log]);
  const read = scenario(run.report, 'openapi:GET /users/{id}#valid');
  console.log('D. the baseline lists 2 users, the candidate lists none');
  console.log(`   GET /users/{id} valid: ${verdict(read)}; baseline received: ${uniq(b.log)}; candidate received: ${uniq(c.log)}`);
  check('D: with the candidate empty, `/users/string` (an invented identifier) is sent to both and reported unchanged', read?.outcome === 'unchanged' && b.log.includes('GET /users/string') && c.log.includes('GET /users/string'));
}
await finish();
