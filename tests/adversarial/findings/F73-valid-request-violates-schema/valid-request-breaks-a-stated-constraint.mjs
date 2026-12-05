// F73 alone: the request the generator calls "valid" breaks constraints the description states
// (a `pattern`, a `maximum` with no `minimum`, a `format` with no `type`, a parameter described
// under `content`, the `examples` map, `maxLength` on a formatted string, `minItems` above 3,
// `uniqueItems`, `oneOf` beside `properties`). The server rejects it, and the operation is
// reported unchanged on an error nobody intended.
//
// Written for this record from the feature table of the review's
// 09-generated-valid-request-ignores-stated-constraints.mjs, without its first row (an empty
// enum value in a path, which is F30) and without its last block (F30 again). That script
// needs exactly its twelve expected violations, so it stops when F30 is fixed, and when any one
// feature is.
//
// One operation per schema feature. The server checks each request against what the
// description states and answers 400 with the reason when it is violated. Only the valid
// request is generated (`variations: [valid]`), so every request received is one the engine
// calls valid.
//   control: at least one feature is honoured, so the server's checks are not what rejects.
//   Parts, one per feature: the server received the valid request and rejected it for a reason
//   the description states.
// Exit 0 while any feature is violated and the control holds; exit 1 when none is; exit 3 when
// the control does not hold.
import { serve, answer, project, environments, compare, verdict, controls, finish } from '../../lib/isolated.mjs';

const ok = { 200: { description: 'ok', content: { 'application/json': { schema: {} } } } };
const op = (parameters = [], extra = {}) => ({ parameters, responses: ok, ...extra });
const P = (name, schema = { type: 'string' }, extra = {}) => ({ name, in: 'path', required: true, schema, ...extra });
const RQ = (name, schema) => ({ name, in: 'query', required: true, schema });
const HD = (name, schema) => ({ name, in: 'header', required: true, schema });
const body = (schema) => ({ requestBody: { required: true, content: { 'application/json': { schema } } } });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const email = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const seg = (r) => decodeURIComponent(r.path.split('/')[2] ?? '');
// feature -> [path or operation, parameter or body description, validator of the received request]
const features = {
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
  if (!hit) return undefined;
  let parsed = null;
  try { parsed = JSON.parse(r.body || 'null'); } catch { /* not JSON: the validator sees null */ }
  const problem = hit.validate(r, parsed);
  received[hit.feature] ??= { line: `${r.method} ${r.path}${[...r.query].length ? `?${r.query}` : ''}${r.body ? ` ${r.body}` : ''}${['x-tenant', 'x-count', 'if-match'].filter((h) => r.headers[h] !== undefined).map((h) => ` ${h}: ${r.headers[h]}`).join('')}`, problem };
  return problem ? answer(400, { error: problem }) : { ok: true };
};
const [b, c] = [await serve(api), await serve(api)];
const dir = project('work', {
  'openapi.json': JSON.stringify({ openapi: '3.0.3', info: { title: 'features', version: '1' }, paths }),
  'parity.yaml': environments(b, c, 'sources:\n  - openapi: ./openapi.json\ngeneration: { variations: [valid], random_valid: 0 }\nidentity: { mode: off }\nexecution: { nondeterminism_check: off }\n'),
});
const run = await compare(dir);
const honoured = [];
const violated = [];
for (const feature of Object.keys(features)) {
  const got = received[feature];
  const template = features[feature][0].replace(/^POST /, '');
  const s = run.report.scenarios.find((x) => x.source.operation?.endsWith(` ${template}`) && x.source.variation === 'valid');
  if (got?.problem) violated.push(feature);
  else if (got) honoured.push(feature);
  console.log(`${got?.problem ? 'VIOLATED' : got ? 'honoured' : 'not sent'}  ${feature}\n            sent: ${got?.line ?? 'nothing'}${got?.problem ? `\n            server: 400 ${got.problem}` : ''}\n            reported: ${verdict(s)}`);
}
console.log(`\n${honoured.length} of ${Object.keys(features).length} features honoured; ${violated.length} produce a "valid" request the server rejects for a reason the description states`);
const control = controls([['at least one feature is honoured', honoured.length > 0]]);
for (const feature of violated) console.log(`REPRODUCED    : ${feature}`);
if (violated.length === 0) console.log('not reproduced: no feature is violated');
finish(control && violated.length > 0, control);
