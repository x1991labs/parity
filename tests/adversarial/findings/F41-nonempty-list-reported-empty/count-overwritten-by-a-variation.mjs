// F41 alone: "`GET /x` lists nothing in either environment" is said of a list that holds items.
// The number of items is kept per request name, and every variation of the list read overwrites
// it: after the plain read comes the variation with every optional parameter filled with a
// made-up value, whose filter matches nothing. The item read is then withheld.
//
// Written for this record from case A, and its control, of the review's
// 03-nonempty-list-reported-as-empty.mjs, whose exit code also needs F42 (the wrong array of an
// envelope is counted) and F72 (a parameter that is not an identifier) and stops when either is
// fixed.
//
// `GET /countries` lists two countries. `GET /countries/{code}` has `example: US`, which exists.
// Default generation settings.
//   control: with the list described without optional parameters, the item read is sent and
//   succeeds.
//   The part: with two ordinary optional parameters on the list (`search`, `limit`), the item
//   read is withheld as `prerequisite_missing` (the reason printed says the list lists
//   nothing), although the plain read of the list returned both countries.
// Exit 0 while that holds and the control does; exit 1 when it does not; exit 3 when the
// control does not hold.
//
// Printed, and deciding nothing: the review's case D, a list that needs a required query
// parameter. There the only read of the list carries the generator's made-up value and really
// returns nothing; whether the item read should then be sent is for the fix to settle.
import { serve, project, environments, compare, verdict, sent, controls, parts, finish } from '../../lib/isolated.mjs';

const ok = { 200: { description: 'ok', content: { 'application/json': { schema: {} } } } };
const op = (parameters = []) => ({ get: { parameters, responses: ok } });
const Q = (name, schema = { type: 'string' }, extra = {}) => ({ name, in: 'query', schema, ...extra });
const P = (name, example) => ({ name, in: 'path', required: true, schema: { type: 'string' }, example });
const filtered = (list, r) => {
  let out = list;
  const search = r.query.get('search');
  if (search) out = out.filter((x) => JSON.stringify(x).includes(search));
  const limit = r.query.get('limit');
  if (limit !== null && /^\d+$/.test(limit)) out = out.slice(0, Number(limit));
  return out;
};
const countries = [{ code: 'US', name: 'United States' }, { code: 'FR', name: 'France' }];
const countriesApi = (r) => (r.path === '/countries' ? filtered(countries, r) : r.path.startsWith('/countries/') ? countries.find((x) => x.code === r.path.slice('/countries/'.length)) : undefined);
async function countriesRun(name, listParameters) {
  const [b, c] = [await serve(countriesApi), await serve(countriesApi)];
  const dir = project(name, {
    'openapi.json': JSON.stringify({ openapi: '3.0.3', info: { title: name, version: '1' }, paths: { '/countries': op(listParameters), '/countries/{code}': op([P('code', 'US')]) } }),
    'parity.yaml': environments(b, c, 'sources:\n  - openapi: ./openapi.json\n'),
  });
  const run = await compare(dir, { logs: [b.log, c.log] });
  const read = run.report.scenarios.find((s) => s.id === 'openapi:GET /countries/{code}#valid');
  const listReads = [...new Set(b.log.filter((line) => line.startsWith('GET /countries') && !line.startsWith('GET /countries/')))];
  console.log(`${name}: reads of the list the baseline received: ${listReads.join(', ')}`);
  console.log(`    GET /countries/{code} valid: ${verdict(read)}; sent: ${sent(read, 'baseline')}`);
  if (read?.reason) console.log(`    reason: ${read.reason}`);
  return { read, plainReadMade: b.log.includes('GET /countries'), itemAsked: b.log.includes('GET /countries/US') };
}
const plain = await countriesRun('list-without-optional-parameters', []);
const optional = await countriesRun('list-with-optional-search-and-limit', [Q('search'), Q('limit', { type: 'integer', minimum: 0, maximum: 100 })]);

// Printed only: the list needs a required query parameter.
{
  const users = [{ id: 'u-ada', org: 'acme' }, { id: 'u-bob', org: 'acme' }];
  const api = (r) => (r.path === '/users' ? users.filter((u) => u.org === r.query.get('org')) : r.path.startsWith('/users/') ? users.find((u) => u.id === r.path.slice('/users/'.length)) : undefined);
  const [b, c] = [await serve(api), await serve(api)];
  const dir = project('list-with-a-required-parameter', {
    'openapi.json': JSON.stringify({ openapi: '3.0.3', info: { title: 'required', version: '1' }, paths: { '/users': op([{ name: 'org', in: 'query', required: true, schema: { type: 'string' } }]), '/users/{id}': op([P('id', 'u-ada')]) } }),
    'parity.yaml': environments(b, c, 'sources:\n  - openapi: ./openapi.json\ngeneration: { variations: [valid], random_valid: 0 }\n'),
  });
  const run = await compare(dir, { logs: [b.log, c.log] });
  const read = run.report.scenarios.find((s) => s.id === 'openapi:GET /users/{id}#valid');
  console.log(`printed only, a list with a required parameter: the baseline received ${[...new Set(b.log)].join(', ')}; GET /users/{id} valid: ${verdict(read)}`);
}
console.log('');
const control = controls([
  ['with no optional parameter on the list, the item read is sent and succeeds', plain.read?.outcome === 'unchanged' && plain.read?.matched === 'success' && plain.itemAsked],
  ['the plain read of the list was made and returns both countries', optional.plainReadMade],
]);
const any = parts([['with optional `search` and `limit` on the list, the item read is withheld as `prerequisite_missing` although the list holds two items', optional.read?.reason_code === 'prerequisite_missing' && !optional.itemAsked]]);
finish(control && any, control);
