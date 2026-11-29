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

// FINDING 05. The owner: "Only establish list-to-item relationships where operation structure,
// parameter semantics and identifier evidence support them. Do not ... infer arbitrary
// relationships." HEAD takes, for a request, the FIRST place in its answer that holds an
// identifier, at the top level or one member down, whatever that place is (identity.rs finish(),
// the `existing_items` loop: `collection.path.matches('.').count() > 1 ||
// existing.contains_key(source)`), and fills any parameter NAMED like an identifier
// (`productId`) with that place's own identifier (identity.rs existing_for).
const users = [{ id: 7, name: 'ada' }, { id: 8, name: 'bob' }];
const U = { '/users': { get: op() }, '/users/{id}': { get: op([P('id', { type: 'integer' })]) } };
const cases = [
  // label, answer of GET /users, the wrong identifier that is expected in the address, where it came from
  ['A. the answer carries its own identifier: {"id": 99, "users": [...]}', { id: 99, users }, '99', 'the envelope'],
  ['B. a neighbouring object comes first: {"team": {"id": 55, ...}, "users": [...]}', { team: { id: 55, name: 'core' }, users }, '55', 'the team'],
  ['C. another list comes first: {"roles": [{"id": 3, ...}], "users": [...]}', { roles: [{ id: 3, name: 'admin' }, { id: 4, name: 'member' }], users }, '3', 'a role'],
];
for (const [label, answer, wrong, whose] of cases) {
  const api = (r) => (r.path === '/users' ? answer : itemOf(users, 'id', '/users')(r));
  const [b, c] = [await serve(api), await serve(api)];
  const dir = project(`work-05/${label.slice(0, 1).toLowerCase()}`, { baseline: b, candidate: c, paths: U });
  const run = await compare(dir, [b.log, c.log]);
  const read = scenario(run.report, 'openapi:GET /users/{id}#valid');
  console.log(label);
  console.log(`   GET /users/{id} valid: ${verdict(read)}; sent: ${sent(read, 'baseline')}   (users are 7 and 8; ${wrong} is the identifier of ${whose})`);
  check(`${label.slice(0, 2)} the user parameter was filled with the identifier of ${whose}`, b.log.includes(`GET /users/${wrong}`) && !b.log.includes('GET /users/7'));
}
// D. A parameter that names ANOTHER resource. `GET /reviews/{productId}`: the reviews of a product.
// The reviews carry `product_id` (9); the parameter is `productId`. No member has the
// parameter's name, the parameter is "named as an identifier", so it gets the review's own id.
{
  const reviews = [{ id: 501, product_id: 9, stars: 5 }, { id: 502, product_id: 9, stars: 1 }];
  const api = (r) => (r.path === '/reviews' || r.path === '/reviews/9' ? reviews : r.path.startsWith('/reviews/') ? { status: 404, body: { error: 'no such product' } } : null);
  const [b, c] = [await serve(api), await serve(api)];
  const dir = project('work-05/d', { baseline: b, candidate: c, paths: { '/reviews': { get: op() }, '/reviews/{productId}': { get: op([P('productId', { type: 'integer' })]) } } });
  const run = await compare(dir, [b.log, c.log]);
  const read = scenario(run.report, 'openapi:GET /reviews/{productId}#valid');
  console.log('D. GET /reviews/{productId}; reviews are [{id: 501, product_id: 9}, {id: 502, product_id: 9}]');
  console.log(`   valid: ${verdict(read)}; sent: ${sent(read, 'baseline')}   (501 is a review; the product is 9)`);
  check('D: a product parameter was filled with a review identifier', b.log.includes('GET /reviews/501'));
}
// E. Per-environment user identifiers and no key: the item read must be withheld
// (identity_unresolved). With any other identified list in the same answer it is not: the
// `unpaired` mark is removed by the other list (identity.rs:1451-1455) and a role's identifier
// is sent as a user's, wherever the roles stand in the answer.
for (const [label, shape] of [['users first', (users, roles) => ({ users, roles })], ['roles first', (users, roles) => ({ roles, users })]]) {
  const roles = [{ id: 'admin', label: 'Admin' }, { id: 'member', label: 'Member' }];
  const own = (p) => [{ id: `${p}-aaa`, name: 'ada' }, { id: `${p}-bbb`, name: 'bob' }];
  const api = (p) => (r) => (r.path === '/users' ? shape(own(p), roles) : itemOf(own(p), 'id', '/users')(r));
  const [b, c] = [await serve(api('b')), await serve(api('c'))];
  const dir = project(`work-05/e-${label.replace(' ', '-')}`, { baseline: b, candidate: c, paths: { '/users': { get: op() }, '/users/{id}': { get: op([P('id')]) } } });
  const run = await compare(dir, [b.log, c.log]);
  const read = scenario(run.report, 'openapi:GET /users/{id}#valid');
  console.log(`E (${label}). users have per-environment identifiers (b-aaa.. / c-aaa..), no key; the answer also lists roles admin, member`);
  console.log(`   GET /users/{id} valid: ${verdict(read)}; baseline received: ${uniq(b.log)}; candidate received: ${uniq(c.log)}`);
  check(`E (${label}): not withheld as identity_unresolved; a role identifier was sent as a user identifier`, read?.reason_code !== 'identity_unresolved' && b.log.includes('GET /users/admin') && c.log.includes('GET /users/admin'));
}
await finish();
