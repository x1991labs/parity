// F30 alone: the "valid request" of an operation gives a path parameter the empty string when
// the first value the description offers is empty, or when the first listed item has an empty
// string in the member named like the parameter. The request goes to the address with a
// trailing slash, which no operation describes, and the item's handler never runs.
//
// Written for this record after the scripts made when the finding was verified. The review's
// two scripts for this finding each assert another finding with it: one needs an empty answer
// with status 200 to be counted as a success (F15), the other the generator's handling of 26
// other schema features (F73). Here the address with a trailing slash is served as the
// collection, with a real JSON body, as routers that ignore a trailing slash do: F15 is not
// involved.
//
//   control: `GET /ctl/{v}`, whose first enum value is "a", reaches its item handler.
//   Parts, one per source of the empty value (first enum value, `default`, the parameter's
//   `example`, the member of the first listed item): the baseline received the address with the
//   empty segment for that operation, and no item address.
// Exit 0 while that holds for any of the four and the control holds; exit 1 when for none;
// exit 3 when the control does not hold.
// How each is reported is printed and decides nothing.
import { serve, answer, project, environments, compare, verdict, controls, parts, finish } from '../../lib/isolated.mjs';

const P = (name, schema, extra = {}) => ({ name, in: 'path', required: true, schema, ...extra });
const ok = { 200: { description: 'ok', content: { 'application/json': { schema: {} } } } };
const read = (parameters = []) => ({ get: { parameters, responses: ok } });
const SOURCES = {
  kinds: ['first enum value ""', P('kind', { type: 'string', enum: ['', 'csv', 'json'] })],
  modes: ['default ""', P('mode', { type: 'string', default: '' })],
  shapes: ['parameter example ""', P('shape', { type: 'string' }, { example: '' })],
  codes: ['member `code` of the first listed item is ""', P('code', { type: 'string' })],
  ctl: ['control', P('v', { type: 'string', enum: ['a', 'b'] })],
};
const paths = { '/codes': read() };
for (const [name, [, parameter]] of Object.entries(SOURCES)) paths[`/${name}/{${parameter.name}}`] = read([parameter]);
const listed = [{ id: 1, code: '', name: 'first' }, { id: 2, code: 'B2', name: 'second' }];
const api = (r) => {
  const [, name, ...rest] = r.path.split('/');
  if (!(name in SOURCES)) return undefined;
  // The collection, at `/name` and at `/name/`: real JSON, never empty.
  if (rest.length === 0 || (rest.length === 1 && rest[0] === '')) return name === 'codes' ? listed : { kind: 'collection', of: name, items: ['a', 'b'] };
  if (rest.some((segment) => segment === '')) return answer(404, { error: 'no such route' });
  return { kind: 'item', of: name, value: decodeURIComponent(rest[rest.length - 1]) };
};
const [b, c] = [await serve(api), await serve(api)];
const dir = project('work', {
  'openapi.json': JSON.stringify({ openapi: '3.0.3', info: { title: 'empty', version: '1' }, paths }),
  'parity.yaml': environments(b, c, 'sources:\n  - openapi: ./openapi.json\ngeneration: { variations: [valid], random_valid: 0 }\n'),
});
const run = await compare(dir, { logs: [b.log, c.log] });
const seen = {};
for (const [name, [label, parameter]] of Object.entries(SOURCES)) {
  const operation = `GET /${name}/{${parameter.name}}`;
  const s = run.report.scenarios.find((x) => x.id === `openapi:${operation}#valid`);
  const received = [...new Set(b.log.filter((line) => line.startsWith(`GET /${name}/`)))];
  seen[name] = { empty: received.includes(`GET /${name}/`), items: received.filter((line) => line !== `GET /${name}/`) };
  console.log(`${label}: ${operation}: the baseline received ${received.join(', ') || 'nothing under it'}; reported ${verdict(s)}`);
}
console.log('');
const control = controls([['the control operation reached its item handler', seen.ctl.items.includes('GET /ctl/a')]]);
const any = parts(Object.entries(SOURCES).filter(([name]) => name !== 'ctl').map(([name, [label]]) => [`${label}: the request went to /${name}/ and no item was asked for`, seen[name].empty && seen[name].items.length === 0]));
finish(control && any, control);
