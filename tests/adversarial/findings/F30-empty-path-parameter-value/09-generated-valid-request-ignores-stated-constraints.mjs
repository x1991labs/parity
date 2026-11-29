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

// FINDING 09 (evidence on the generator's "valid request"; openapi.rs Sampler::sample_resolved
// and sample_string, Spec::schema, the parameter loop in generate()). One operation per schema
// feature. The server checks each request against what the description states and answers 400
// with the reason when it is violated. Printed per feature: the request the engine calls
// "valid", and whether the stated constraint is honoured.
const RQ = (name, schema) => ({ name, in: 'query', required: true, schema });
const HD = (name, schema) => ({ name, in: 'header', required: true, schema });
const body = (schema) => ({ requestBody: { required: true, content: { 'application/json': { schema } } } });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const email = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
// feature id -> [path or operation, parameter/body description, validator of the received request]
const seg = (r) => decodeURIComponent(r.path.split('/')[2] ?? '');
const features = {
  'path enum ["", "a", "b"]': ['/f01/{v}', [P('v', { type: 'string', enum: ['', 'a', 'b'] })], (r) => (['a', 'b'].includes(seg(r)) || (r.path.split('/').length === 3 && seg(r) === '' ? false : false) ? null : `address ${r.path} has no value for {v}`)],
  'path enum ["only"]': ['/f02/{v}', [P('v', { type: 'string', enum: ['only'] })], (r) => (seg(r) === 'only' ? null : 'not in enum')],
  'path pattern ^[A-Z]{3}-[0-9]{4}$': ['/f03/{v}', [P('v', { type: 'string', pattern: '^[A-Z]{3}-[0-9]{4}$' })], (r) => (/^[A-Z]{3}-[0-9]{4}$/.test(seg(r)) ? null : 'does not match pattern')],
  'path format uuid': ['/f04/{v}', [P('v', { type: 'string', format: 'uuid' })], (r) => (uuid.test(seg(r)) ? null : 'not a uuid')],
  'path format date': ['/f05/{v}', [P('v', { type: 'string', format: 'date' })], (r) => (/^\d{4}-\d{2}-\d{2}$/.test(seg(r)) ? null : 'not a date')],
  'path format date-time': ['/f06/{v}', [P('v', { type: 'string', format: 'date-time' })], (r) => (!Number.isNaN(Date.parse(seg(r))) && /T/.test(seg(r)) ? null : 'not a date-time')],
  'path format email': ['/f07/{v}', [P('v', { type: 'string', format: 'email' })], (r) => (email.test(seg(r)) ? null : 'not an email')],
  'path format uri': ['/f08/{v}', [P('v', { type: 'string', format: 'uri' })], (r) => { try { new URL(seg(r)); return null; } catch { return 'not a uri'; } }],
  'path integer minimum 10 maximum 20': ['/f09/{v}', [P('v', { type: 'integer', minimum: 10, maximum: 20 })], (r) => (/^\d+$/.test(seg(r)) && +seg(r) >= 10 && +seg(r) <= 20 ? null : 'out of range')],
  'path integer minimum 1000 only': ['/f10/{v}', [P('v', { type: 'integer', minimum: 1000 })], (r) => (/^\d+$/.test(seg(r)) && +seg(r) >= 1000 ? null : 'below minimum')],
  'path integer maximum 0 only': ['/f11/{v}', [P('v', { type: 'integer', maximum: 0 })], (r) => (/^-?\d+$/.test(seg(r)) && +seg(r) <= 0 ? null : 'above maximum')],
  'path type integer': ['/f12/{v}', [P('v', { type: 'integer' })], (r) => (/^-?\d+$/.test(seg(r)) ? null : 'not an integer')],
  'path format int64, no type': ['/f13/{v}', [P('v', { format: 'int64' })], (r) => (/^-?\d+$/.test(seg(r)) ? null : 'not an integer')],
  'path integer described under `content`': ['/f14/{v}', [{ name: 'v', in: 'path', required: true, content: { 'application/json': { schema: { type: 'integer' } } } }], (r) => (/^-?\d+$/.test(seg(r)) ? null : 'not an integer')],
  'path parameter `examples` (the 3.0 map)': ['/f15/{v}', [{ name: 'v', in: 'path', required: true, schema: { type: 'string' }, examples: { known: { value: 'known-item' } } }], (r) => (seg(r) === 'known-item' ? null : 'no such item (the documented example is known-item)')],
  'path parameter `example`': ['/f16/{v}', [P('v', { type: 'string' }, { example: 'known-item' })], (r) => (seg(r) === 'known-item' ? null : 'no such item')],
  'path format email, maxLength 6': ['/f17/{v}', [P('v', { type: 'string', format: 'email', maxLength: 6 })], (r) => (email.test(seg(r)) && seg(r).length <= 6 ? null : 'not an email of at most 6 characters')],
  'required query: string, integer minimum 5, enum, array minItems 2': ['/f18', [RQ('q', { type: 'string' }), RQ('n', { type: 'integer', minimum: 5 }), RQ('mode', { type: 'string', enum: ['fast', 'slow'] }), RQ('tags', { type: 'array', minItems: 2, items: { type: 'string' } })], (r) => (r.query.get('q') && +r.query.get('n') >= 5 && ['fast', 'slow'].includes(r.query.get('mode')) && r.query.getAll('tags').length >= 2 ? null : 'query does not satisfy the description')],
  'required header: string, integer': ['/f19', [HD('X-Tenant', { type: 'string' }), HD('X-Count', { type: 'integer' })], (r) => (r.headers['x-tenant'] && /^\d+$/.test(r.headers['x-count'] ?? '') ? null : 'required header missing or mistyped')],
  'required header with pattern ^"[a-f0-9]+"$': ['/f20', [HD('If-Match', { type: 'string', pattern: '^"[a-f0-9]+"$' })], (r) => (/^"[a-f0-9]+"$/.test(r.headers['if-match'] ?? '') ? null : 'If-Match does not match pattern')],
  'body: nested required members': ['POST /f21', body({ type: 'object', required: ['name', 'address'], properties: { name: { type: 'string' }, address: { type: 'object', required: ['street', 'geo'], properties: { street: { type: 'string' }, geo: { type: 'object', required: ['lat'], properties: { lat: { type: 'number', minimum: -90, maximum: 90 } } } } } } }), (r, b) => (typeof b?.name === 'string' && typeof b?.address?.street === 'string' && typeof b?.address?.geo?.lat === 'number' && Math.abs(b.address.geo.lat) <= 90 ? null : 'required member missing')],
  'body: array minItems 5': ['POST /f22', body({ type: 'object', required: ['items'], properties: { items: { type: 'array', minItems: 5, items: { type: 'integer' } } } }), (r, b) => (Array.isArray(b?.items) && b.items.length >= 5 ? null : 'fewer than 5 items')],
  'body: member with pattern ^[0-9]{5}$': ['POST /f23', body({ type: 'object', required: ['zip'], properties: { zip: { type: 'string', pattern: '^[0-9]{5}$' } } }), (r, b) => (/^[0-9]{5}$/.test(b?.zip ?? '') ? null : 'zip does not match pattern')],
  'body: oneOf at the top': ['POST /f24', body({ oneOf: [{ type: 'object', required: ['card'], properties: { card: { type: 'string' } } }, { type: 'object', required: ['iban'], properties: { iban: { type: 'string' } } }] }), (r, b) => (typeof b?.card === 'string' || typeof b?.iban === 'string' ? null : 'matches no alternative')],
  'body: oneOf beside `properties`': ['POST /f25', body({ type: 'object', required: ['kind'], properties: { kind: { type: 'string', enum: ['card', 'bank'] } }, oneOf: [{ required: ['card'], properties: { card: { type: 'string' } } }, { required: ['iban'], properties: { iban: { type: 'string' } } }] }), (r, b) => (b?.kind && (typeof b?.card === 'string' || typeof b?.iban === 'string') ? null : 'matches no alternative: neither `card` nor `iban`')],
  'body: oneOf in a member': ['POST /f26', body({ type: 'object', required: ['payment'], properties: { payment: { oneOf: [{ type: 'object', required: ['card'], properties: { card: { type: 'string' } } }, { type: 'string' }] } } }), (r, b) => (typeof b?.payment === 'string' || typeof b?.payment?.card === 'string' ? null : 'matches no alternative')],
  'body: uniqueItems, minItems 2': ['POST /f27', body({ type: 'object', required: ['ids'], properties: { ids: { type: 'array', uniqueItems: true, minItems: 2, items: { type: 'integer' } } } }), (r, b) => (Array.isArray(b?.ids) && b.ids.length >= 2 && new Set(b.ids).size === b.ids.length ? null : 'items are not unique')],
};
const paths = {};
const validators = [];
for (const [feature, [where, described, validate]] of Object.entries(features)) {
  const post = where.startsWith('POST ');
  const template = post ? where.slice(5) : where;
  paths[template] = post ? { post: { ...op(), ...described } } : { get: op(described) };
  validators.push({ feature, prefix: template.split('/{')[0], validate });
}
const received = {};
const api = (r) => {
  const hit = validators.find((v) => r.path === v.prefix || r.path.startsWith(`${v.prefix}/`));
  if (!hit) return null;
  let parsed = null;
  try { parsed = JSON.parse(r.body || 'null'); } catch {}
  const problem = hit.validate(r, parsed);
  received[hit.feature] ??= { line: `${r.method} ${r.path}${[...r.query].length ? `?${r.query}` : ''}${r.body ? ` ${r.body}` : ''}${['x-tenant', 'x-count', 'if-match'].filter((h) => r.headers[h] !== undefined).map((h) => ` ${h}: ${r.headers[h]}`).join('')}`, problem };
  return problem ? { status: 400, body: { error: problem } } : { ok: true };
};
const [b, c] = [await serve(api), await serve(api)];
const dir = project('work-09', { baseline: b, candidate: c, paths, config: 'identity: { mode: off }\nexecution: { nondeterminism_check: off }' });
const run = await compare(dir, [b.log, c.log]);
let honoured = 0;
const violated = [];
for (const feature of Object.keys(features)) {
  const got = received[feature];
  const template = features[feature][0].replace(/^POST /, '');
  const s = run.report.scenarios.find((x) => x.source.operation?.endsWith(` ${template}`) && x.source.variation === 'valid');
  if (got && !got.problem) honoured += 1;
  else violated.push(feature);
  console.log(`${got?.problem ? 'VIOLATED' : 'honoured'}  ${feature}\n            sent: ${got?.line ?? 'nothing'}${got?.problem ? `\n            server: 400 ${got.problem}` : ''}\n            reported: ${verdict(s)}`);
}
console.log(`\n${honoured} of ${Object.keys(features).length} features honoured; ${violated.length} produce a request the server rejects for a reason the description states:`);
for (const feature of violated) console.log(`  - ${feature}`);
const expected = ['path enum ["", "a", "b"]', 'path pattern ^[A-Z]{3}-[0-9]{4}$', 'path integer maximum 0 only', 'path format int64, no type', 'path integer described under `content`', 'path parameter `examples` (the 3.0 map)', 'path format email, maxLength 6', 'required header with pattern ^"[a-f0-9]+"$', 'body: array minItems 5', 'body: member with pattern ^[0-9]{5}$', 'body: oneOf beside `properties`', 'body: uniqueItems, minItems 2'];
check(`the ${expected.length} features expected to be violated are violated, and no other`, JSON.stringify([...violated].sort()) === JSON.stringify([...expected].sort()));

// The empty enum value, seen from a server that (as most routers do) serves the collection at
// the address with a trailing slash: the "item" operation is reported unchanged ON SUCCESS,
// and its handler never ran.
{
  const hits = { collection: 0, item: 0 };
  const kinds = (r) => {
    if (r.path === '/export' || r.path === '/export/') { hits.collection += 1; return { formats: ['csv', 'json'] }; }
    if (r.path.startsWith('/export/')) { hits.item += 1; return { rows: 3 }; }
    return null;
  };
  const [b2, c2] = [await serve(kinds), await serve(kinds)];
  const dir2 = project('work-09/empty-enum', { baseline: b2, candidate: c2, paths: { '/export/{format}': { get: op([P('format', { type: 'string', enum: ['', 'csv', 'json'] })]) } } });
  const run2 = await compare(dir2, [b2.log, c2.log]);
  const s = scenario(run2.report, 'openapi:GET /export/{format}#valid');
  console.log(`\nGET /export/{format}, enum ["", "csv", "json"]: baseline received ${uniq(b2.log)}; item handler ran ${hits.item} times, collection handler ${hits.collection} times`);
  console.log(`  reported: ${verdict(s)}`);
  check('the item operation is counted unchanged on success although only the collection address was asked', s?.outcome === 'unchanged' && s?.matched === 'success' && hits.item === 0);
}
await finish();
