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

// FINDING 10. A description that writes its collection with a trailing slash (`/users/` and
// `/users/{id}/`: the form Django REST Framework and several other frameworks publish) gets no
// list-to-item relationship. openapi.rs collection_of trims the slash from the item's prefix
// and then looks for a GET at exactly `/users`; the description has `/users/`. The item read
// goes out with the generator's `1` and both sides answer 404.
const users = [{ id: 7, name: 'ada' }, { id: 8, name: 'bob' }];
const api = (r) => (r.path === '/users/' || r.path === '/users' ? users : r.path === '/users/7/' ? users[0] : r.path === '/users/8/' ? users[1] : { status: 404, body: { error: 'no such user' } });
{
  const [b, c] = [await serve(api), await serve(api)];
  const dir = project('work-10/trailing', { baseline: b, candidate: c, paths: { '/users/': { get: op() }, '/users/{id}/': { get: op([P('id', { type: 'integer' })]) } } });
  const run = await compare(dir, [b.log, c.log]);
  const read = scenario(run.report, 'openapi:GET /users/{id}/#valid');
  console.log('description: GET /users/ and GET /users/{id}/ ; the list holds users 7 and 8');
  console.log(`   GET /users/{id}/ valid: ${verdict(read)}; baseline received: ${uniq(b.log)}`);
  check('with `/users/` as the collection, the item read is sent for a made-up identifier', b.log.includes('GET /users/1/') && !b.log.includes('GET /users/7/') && read?.matched === 'unexpected_error');
}
{
  const [b, c] = [await serve(api), await serve(api)];
  const dir = project('work-10/control', { baseline: b, candidate: c, paths: { '/users': { get: op() }, '/users/{id}/': { get: op([P('id', { type: 'integer' })]) } } });
  const run = await compare(dir, [b.log, c.log]);
  const read = scenario(run.report, 'openapi:GET /users/{id}/#valid');
  console.log('control: the same API, the collection written `/users`');
  console.log(`   GET /users/{id}/ valid: ${verdict(read)}; baseline received: ${uniq(b.log)}`);
  check('control: written without the slash, the same item read is found and succeeds', read?.matched === 'success' && b.log.includes('GET /users/7/'));
}
// Other ordinary shapes with the same result (an existing item is listed, a made-up one is asked for):
const more = [
  ['a list of bare identifiers ["a", "b"]', { '/tags': { get: op() }, '/tags/{id}': { get: op([P('id')]) } }, (r) => (r.path === '/tags' ? ['a', 'b'] : ['/tags/a', '/tags/b'].includes(r.path) ? { id: r.path.slice(6) } : null), 'GET /tags/{id}', 'GET /tags/string'],
  ['items identified by `code`, with no id/_id/uuid member', { '/countries': { get: op() }, '/countries/{code}': { get: op([P('code')]) } }, (r) => (r.path === '/countries' ? [{ code: 'US' }, { code: 'FR' }] : ['/countries/US', '/countries/FR'].includes(r.path) ? { code: r.path.slice(11) } : null), 'GET /countries/{code}', 'GET /countries/string'],
  ['`/people` beside `/person/{id}`', { '/people': { get: op() }, '/person/{id}': { get: op([P('id', { type: 'integer' })]) } }, (r) => (r.path === '/people' ? users : r.path === '/person/7' ? users[0] : null), 'GET /person/{id}', 'GET /person/1'],
  ['the first listed item has `slug: null`, the second has one', { '/users': { get: op() }, '/users/{slug}': { get: op([P('slug')]) } }, (r) => (r.path === '/users' ? [{ id: 7, slug: null }, { id: 8, slug: 'bob' }] : r.path === '/users/bob' ? { id: 8, slug: 'bob' } : null), 'GET /users/{slug}', 'GET /users/string'],
];
for (const [label, paths, handler, operation, expected] of more) {
  const [b, c] = [await serve(handler), await serve(handler)];
  const dir = project(`work-10/${label.replace(/[^a-z]+/gi, '-').slice(0, 30)}`, { baseline: b, candidate: c, paths });
  const run = await compare(dir, [b.log, c.log]);
  const read = scenario(run.report, `openapi:${operation}#valid`);
  console.log(`${label}\n   ${operation} valid: ${verdict(read)}; baseline received: ${uniq(b.log)}`);
  check(`${label}: a made-up identifier is sent (${expected})`, b.log.includes(expected) && read?.matched === 'unexpected_error');
}
await finish();
