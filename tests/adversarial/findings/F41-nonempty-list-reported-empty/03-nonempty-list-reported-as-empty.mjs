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

// FINDING 03. "`GET /x` lists nothing in either environment" is said of lists that hold items.
// The count is taken in identity.rs `observe` (the `length` closure) and has two defects:
//  (1) it is stored per request NAME (`GET /countries`), and every discovery read of that
//      operation overwrites it: the plain read, then `valid:all_parameters`
//      (`?search=string&limit=1`), whose made-up filter matches nothing. Last write wins.
//  (2) "the one list member" of an object is counted whatever it is: `{"data": {"users":
//      [...]}, "warnings": []}` counts `warnings`.
// The item read is then not sent (runner.rs:1162-1173), although the description gives the
// parameter a value that works, and although the list is not empty.
const countries = [{ code: 'US', name: 'United States' }, { code: 'FR', name: 'France' }];
const filtered = (list, r) => {
  let out = list;
  const search = r.query.get('search');
  if (search) out = out.filter((x) => JSON.stringify(x).includes(search));
  const limit = r.query.get('limit');
  if (limit !== null && /^\d+$/.test(limit)) out = out.slice(0, Number(limit));
  return out;
};
const countriesApi = (r) => (r.path === '/countries' ? filtered(countries, r) : itemOf(countries, 'code', '/countries')(r));
const item = { get: op([P('code', { type: 'string' }, { example: 'US' })]) };

// Case A: the default generation, a list with two ordinary optional parameters.
{
  const [b, c] = [await serve(countriesApi), await serve(countriesApi)];
  const dir = project('work-03/a-optional-filter', { baseline: b, candidate: c, generation: '', paths: { '/countries': { get: op([Q('search'), Q('limit', { type: 'integer', minimum: 0, maximum: 100 })]) }, '/countries/{code}': item } });
  const run = await compare(dir, [b.log, c.log]);
  const read = scenario(run.report, 'openapi:GET /countries/{code}#valid');
  const list = scenario(run.report, 'openapi:GET /countries#valid');
  console.log('A. list with optional `search` and `limit`; item parameter has `example: US`');
  console.log(`   GET /countries valid: ${verdict(list)}; baseline answered ${JSON.stringify(countries).length} bytes, ${countries.length} items`);
  console.log(`   discovery and list reads the baseline received: ${uniq(b.log.filter((l) => l.startsWith('GET /countries') && !l.startsWith('GET /countries/')))}`);
  console.log(`   GET /countries/{code} valid: ${verdict(read)}; sent: ${sent(read, 'baseline')}`);
  console.log(`   reason: ${read?.reason}`);
  check('A: the item read is withheld and the reason says a 2-item list lists nothing', read?.reason_code === 'prerequisite_missing' && /lists nothing in either environment/.test(read?.reason ?? '') && !b.log.includes('GET /countries/US'));
}
// Control: the same API and item description, the list described without optional parameters.
{
  const [b, c] = [await serve(countriesApi), await serve(countriesApi)];
  const dir = project('work-03/a-control', { baseline: b, candidate: c, generation: '', paths: { '/countries': { get: op() }, '/countries/{code}': item } });
  const run = await compare(dir, [b.log, c.log]);
  const read = scenario(run.report, 'openapi:GET /countries/{code}#valid');
  console.log('A control. the same, the list described without optional parameters');
  console.log(`   GET /countries/{code} valid: ${verdict(read)}; sent: ${sent(read, 'baseline')}`);
  check('A control: with no optional parameter on the list the same item read is sent and succeeds', read?.outcome === 'unchanged' && read?.matched === 'success');
}
// Case B: the list is one level further down and the answer has one other, empty, list member.
{
  const users = [{ id: 7, name: 'ada' }, { id: 8, name: 'bob' }];
  const api = (r) => (r.path === '/users' ? { data: { users }, warnings: [] } : itemOf(users, 'id', '/users')(r));
  const [b, c] = [await serve(api), await serve(api)];
  const dir = project('work-03/b-other-array', { baseline: b, candidate: c, paths: { '/users': { get: op() }, '/users/{id}': { get: op([P('id', { type: 'integer' })]) } } });
  const run = await compare(dir, [b.log, c.log]);
  const read = scenario(run.report, 'openapi:GET /users/{id}#valid');
  console.log('B. GET /users answers {"data": {"users": [2 users]}, "warnings": []}');
  console.log(`   GET /users/{id} valid: ${verdict(read)}; sent: ${sent(read, 'baseline')}`);
  console.log(`   reason: ${read?.reason}`);
  check('B: a list of 2 users is reported as listing nothing (the empty `warnings` was counted)', read?.reason_code === 'prerequisite_missing');
}
// Case C: the round 1 shape. A parameter that is not an identifier, with an enum, under a list
// that has an optional filter. The plan: "Parameters that are not identifiers are left alone".
{
  const users = [{ id: 7, name: 'ada' }, { id: 8, name: 'bob' }];
  const api = (r) => (r.path === '/statistics/users' ? filtered(users, r) : r.path === '/statistics/users/name' ? { ada: 1, bob: 1 } : null);
  const [b, c] = [await serve(api), await serve(api)];
  const dir = project('work-03/c-column', { baseline: b, candidate: c, generation: '', paths: { '/statistics/users': { get: op([Q('search')]) }, '/statistics/users/{column}': { get: op([P('column', { type: 'string', enum: ['name', 'id'] })]) } } });
  const run = await compare(dir, [b.log, c.log]);
  const read = scenario(run.report, 'openapi:GET /statistics/users/{column}#valid');
  console.log('C. GET /statistics/users/{column}, column: enum [name, id]; the list has an optional `search`');
  console.log(`   valid: ${verdict(read)}; sent: ${sent(read, 'baseline')}`);
  console.log(`   reason: ${read?.reason}`);
  check('C: a non-identifier parameter with a valid enum value is not sent at all', read?.reason_code === 'prerequisite_missing' && !b.log.includes('GET /statistics/users/name'));
}
// Case D: a list that needs a required query parameter (the plan: "required query parameters
// are out of scope", that is, left as before). The list is asked with the generator's made-up
// value, answers nothing for it, and the item read, whose parameter has a documented example
// that exists, is no longer sent.
{
  const users = [{ id: 'u-ada', org: 'acme' }, { id: 'u-bob', org: 'acme' }];
  const api = (r) => (r.path === '/users' ? (r.query.get('org') ? users.filter((u) => u.org === r.query.get('org')) : { status: 400, body: { error: 'org is required' } }) : itemOf(users, 'id', '/users')(r));
  const [b, c] = [await serve(api), await serve(api)];
  const dir = project('work-03/d-required-query', { baseline: b, candidate: c, paths: { '/users': { get: op([{ name: 'org', in: 'query', required: true, schema: { type: 'string' } }]) }, '/users/{id}': { get: op([P('id', { type: 'string' }, { example: 'u-ada' })]) } } });
  const run = await compare(dir, [b.log, c.log]);
  const read = scenario(run.report, 'openapi:GET /users/{id}#valid');
  console.log('D. GET /users needs `org` (required); the item parameter has `example: u-ada`, which exists');
  console.log(`   baseline received: ${uniq(b.log)}`);
  console.log(`   GET /users/{id} valid: ${verdict(read)}; sent: ${sent(read, 'baseline')}`);
  console.log(`   reason: ${read?.reason}`);
  check('D: the list was asked for `org=string`, and the item read with a working example is withheld as "lists nothing"', b.log.includes('GET /users?org=string') && read?.reason_code === 'prerequisite_missing' && !b.log.includes('GET /users/u-ada'));
}
await finish();
