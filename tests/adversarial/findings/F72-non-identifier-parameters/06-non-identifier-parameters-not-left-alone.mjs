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

// FINDING 06. The approved plan (R6): "Parameters that are not identifiers are left alone; they
// need an `enum` or an `example` in the description, and the report says which."
// At HEAD every read with one path parameter under a list is treated as an item read
// (openapi.rs collection_of is "structure only"), and the value the description gives the
// parameter is only a fallback (openapi.rs:806-813, runner.rs initial_vars):
//   A. a member of the same name replaces the description's enum value, even with a value
//      the enum excludes;
//   B. the request is withheld as identity_unresolved when the list's identifiers are
//      per-environment, although the parameter is not an identifier and has an enum;
//   C. the request is withheld as "no item to read" when the list is empty, likewise;
//   D. where the parameter has no enum or example, nothing in any output names the parameter
//      or says that it needs one.
const col = (extra = {}) => ({ get: op([P('column', { type: 'string', ...extra })]) });

// A.
{
  const reports = [{ id: 1, format: 'pdf', title: 'q1' }, { id: 2, format: 'pdf', title: 'q2' }];
  const api = (r) => (r.path === '/reports' ? reports : ['/reports/csv', '/reports/json'].includes(r.path) ? { rows: 2 } : r.path.startsWith('/reports/') ? { status: 400, body: { error: 'format must be csv or json' } } : null);
  const [b, c] = [await serve(api), await serve(api)];
  const dir = project('work-06/a', { baseline: b, candidate: c, paths: { '/reports': { get: op() }, '/reports/{format}': { get: op([P('format', { type: 'string', enum: ['csv', 'json'] })]) } } });
  const run = await compare(dir, [b.log, c.log]);
  const read = scenario(run.report, 'openapi:GET /reports/{format}#valid');
  console.log('A. GET /reports/{format}, format: enum [csv, json]; the listed reports have "format": "pdf"');
  console.log(`   valid: ${verdict(read)}; sent: ${sent(read, 'baseline')}`);
  check('A: the enum value was replaced by a member value outside the enum, and the server rejected it', b.log.includes('GET /reports/pdf') && !b.log.includes('GET /reports/csv'));
}
// B.
{
  const rows = (p) => [{ id: `${p}-aaa`, name: 'ada' }, { id: `${p}-bbb`, name: 'bob' }];
  const api = (p) => (r) => (r.path === '/statistics/users' ? rows(p) : r.path === '/statistics/users/name' ? { ada: 1, bob: 1 } : null);
  const [b, c] = [await serve(api('b')), await serve(api('c'))];
  const dir = project('work-06/b', { baseline: b, candidate: c, paths: { '/statistics/users': { get: op() }, '/statistics/users/{column}': col({ enum: ['name', 'email'] }) } });
  const run = await compare(dir, [b.log, c.log]);
  const read = scenario(run.report, 'openapi:GET /statistics/users/{column}#valid');
  console.log('B. GET /statistics/users/{column}, column: enum [name, email]; the list holds per-environment identifiers');
  console.log(`   valid: ${verdict(read)}; sent: ${sent(read, 'baseline')}`);
  console.log(`   reason: ${read?.reason?.slice(0, 230)}…`);
  check('B: a request that needs no identifier is withheld as identity_unresolved', read?.reason_code === 'identity_unresolved' && !b.log.includes('GET /statistics/users/name'));
}
// C.
{
  const api = (r) => (r.path === '/statistics/users' ? [] : r.path === '/statistics/users/name' ? {} : null);
  const [b, c] = [await serve(api), await serve(api)];
  const dir = project('work-06/c', { baseline: b, candidate: c, paths: { '/statistics/users': { get: op() }, '/statistics/users/{column}': col({ enum: ['name', 'email'] }) } });
  const run = await compare(dir, [b.log, c.log]);
  const read = scenario(run.report, 'openapi:GET /statistics/users/{column}#valid');
  console.log('C. the same, the list empty in both');
  console.log(`   valid: ${verdict(read)}; sent: ${sent(read, 'baseline')}`);
  check('C: the request is withheld as "no item to read" although `column` names no item and has an enum', read?.reason_code === 'prerequisite_missing' && !b.log.includes('GET /statistics/users/name'));
}
// D.
{
  const api = (r) => (r.path === '/statistics/users' ? { registered: 5, confirmed: 3 } : r.path === '/statistics/users/registered' ? { registered: 5 } : null);
  const [b, c] = [await serve(api), await serve(api)];
  const dir = project('work-06/d', { baseline: b, candidate: c, paths: { '/statistics/users': { get: op() }, '/statistics/users/{column}': col() } });
  const run = await compare(dir, [b.log, c.log]);
  const read = scenario(run.report, 'openapi:GET /statistics/users/{column}#valid');
  const outputs = { 'report.json': run.text, 'compare (terminal)': run.stdout + run.stderr };
  for (const format of ['pretty', 'markdown', 'html', 'junit']) outputs[`report --format ${format} --verbose`] = (await parity(['report', '--format', format, '--verbose'], dir)).stdout;
  const verbose = await parity(['compare', '--verbose'], dir);
  outputs['compare --verbose (terminal)'] = verbose.stdout + verbose.stderr;
  console.log('D. GET /statistics/users/{column}, column: a plain string, no enum, no example');
  console.log(`   valid: ${verdict(read)}; sent: ${sent(read, 'baseline')}`);
  const says = Object.entries(outputs).filter(([, text]) => /\benum\b|\bexample\b/i.test(text.replace(/example\.(test|com)/g, '')));
  console.log(`   outputs that mention "enum" or "example": ${says.length} of ${Object.keys(outputs).length} (${Object.keys(outputs).join(', ')})`);
  console.log(`   what the run says about it: ${JSON.stringify(run.report.policy?.warnings ?? [])}`);
  check('D: no output says that `column` needs an enum or an example', says.length === 0 && read?.matched === 'unexpected_error');
}
await finish();
