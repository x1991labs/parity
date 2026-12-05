// F01 alone, as its statement stands: in scenarios generated from a description, a write pairs
// one member of its answer as "the identifier this request created", and the pair is then equal
// whatever its JSON types, wherever it is met, with nothing confirming it.
//
// Written for this record beside the review's 04-created-pair-conceals.mjs. That script exits 0
// while any one of its six cases is concealed, and one of them (C) is a workflow written by
// hand, where a pair captured with `extract` is equal by value by the documented meaning of
// `extract`. The statement of this finding calls that case an over-statement, and the fix kept
// that meaning. So the review's script still exits 0, through C alone, against an engine that
// reports every generated case. This script asserts the generated cases, which are what the
// statement holds to be true, and prints the hand-written one without letting it decide.
//
// Default configuration, nothing accepted. Each part plants one difference in the candidate:
//   (1) type: the candidate's create answers its identifier as a string ("100" for 100), on a
//       collection whose items can be read back;
//   (2) unread: a create no later request can read back (no item route) answers the
//       identifier 0 where the baseline answers the new one;
//   (3) nothing created: `PUT` on a fixed address answers with another row's identifier;
//   (4) the caller's key: the candidate answers the key it was given in upper case, and is
//       then read and deleted under that key;
//   (5) by value: the two environments number their rows 3 and 4, and the candidate stores the
//       quantity it was sent (3) as 4, which is exactly the created pair.
//   controls: identical copies are unchanged in every scenario and answer the create with 201;
//             environments that only number their rows apart (3 and 4) are unchanged; and for
//             each part, a compared step was answered with success by both environments and
//             the two answers hold what the part plants.
//   A part reproduces when a scenario that compared such a step is `unchanged`.
//   Printed, not deciding: the hand-written workflow of the review's case C.
// Exit 0 while any part holds; exit 1 when none does; exit 3 when a control does not hold.
import { serve, answer, project, environments, compare, verdict, controls, parts, finish } from '../../lib/isolated.mjs';

const THINGS = `openapi: 3.0.3
info: { title: Things, version: "1" }
paths:
  /things:
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { type: array, items: { $ref: "#/components/schemas/Thing" } } } } } }
    post:
      requestBody: { required: true, content: { application/json: { schema: { $ref: "#/components/schemas/NewThing" } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { $ref: "#/components/schemas/Thing" } } } } }
  /things/{id}:
    parameters: [ { name: id, in: path, required: true, schema: { type: integer } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/Thing" } } } } }
    delete:
      responses: { "204": { description: gone } }
  /events:
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [kind], properties: { kind: { type: string, example: deploy } } } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { $ref: "#/components/schemas/Event" } } } } }
components:
  schemas:
    NewThing: { type: object, required: [name], properties: { name: { type: string, example: widget }, quantity: { type: integer, example: 3 } } }
    Thing: { type: object, properties: { id: { type: integer }, name: { type: string }, quantity: { type: integer } } }
    Event: { type: object, properties: { id: { type: integer }, kind: { type: string }, accepted: { type: boolean } } }
`;
const FLAGS = `openapi: 3.0.3
info: { title: Flags, version: "1" }
paths:
  /flags:
    post:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [key], properties: { key: { type: string, example: new-checkout }, description: { type: string, example: the new checkout } } } } } }
      responses: { "201": { description: created, content: { application/json: { schema: { $ref: "#/components/schemas/Flag" } } } } }
  /flags/{key}:
    parameters: [ { name: key, in: path, required: true, schema: { type: string } } ]
    get:
      responses: { "200": { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/Flag" } } } } }
    delete:
      responses: { "204": { description: gone } }
components:
  schemas:
    Flag: { type: object, properties: { key: { type: string }, description: { type: string }, enabled: { type: boolean } } }
`;
const SETTINGS = `openapi: 3.0.3
info: { title: Settings, version: "1" }
paths:
  /settings:
    put:
      requestBody: { required: true, content: { application/json: { schema: { type: object, required: [theme], properties: { theme: { type: string, example: dark } } } } } }
      responses: { "200": { description: ok, content: { application/json: { schema: { type: object, properties: { id: { type: integer }, theme: { type: string }, owner: { type: string } } } } } } }
`;

const parsed = (text) => { try { return JSON.parse(text); } catch { return null; } };

// Things that can be read back and events that cannot. `bug` is the regression a candidate carries.
const things = ({ bug = null, first = 100 } = {}) => {
  let next = first;
  let nextEvent = 50;
  const rows = new Map();
  return ({ method, path, body }) => {
    const sent = parsed(body);
    if (path === '/things' && method === 'GET') return [...rows.values()];
    if (path === '/things' && method === 'POST') {
      if (!sent || typeof sent.name !== 'string' || sent.name === '') return answer(422, { error: 'name is required' });
      const quantity = Number.isInteger(sent.quantity) ? sent.quantity : 0;
      const thing = { id: next++, name: sent.name, quantity: bug === 'quantity-off-by-one' ? quantity + 1 : quantity };
      rows.set(thing.id, thing);
      return answer(201, bug === 'id-as-string' ? { ...thing, id: String(thing.id) } : thing);
    }
    const item = /^\/things\/(\d+)$/.exec(path);
    if (item) {
      const thing = rows.get(Number(item[1]));
      if (!thing) return answer(404, { error: 'no such thing' });
      if (method === 'GET') return thing;
      if (method === 'DELETE') { rows.delete(thing.id); return answer(204, ''); }
    }
    if (path === '/events' && method === 'POST') {
      if (!sent || typeof sent.kind !== 'string' || sent.kind === '') return answer(422, { error: 'kind is required' });
      const id = nextEvent++;
      return answer(201, { id: bug === 'create-answers-id-0' ? 0 : id, kind: sent.kind, accepted: true });
    }
    return undefined;
  };
};
// Flags under a key the caller chooses. `upper`: the key is stored in upper case.
const flags = (upper) => {
  const store = new Map();
  return ({ method, path, body }) => {
    const sent = parsed(body);
    if (path === '/flags' && method === 'POST') {
      if (!sent || typeof sent.key !== 'string' || sent.key === '') return answer(422, { error: 'key is required' });
      const key = upper ? sent.key.toUpperCase() : sent.key;
      if (store.has(key)) return answer(409, { error: 'exists' });
      const flag = { key, description: typeof sent.description === 'string' ? sent.description : '', enabled: false };
      store.set(key, flag);
      return answer(201, flag);
    }
    const item = /^\/flags\/([^/]+)$/.exec(path);
    if (item) {
      const flag = store.get(decodeURIComponent(item[1]));
      if (!flag) return answer(404, { error: 'no such flag' });
      if (method === 'GET') return flag;
      if (method === 'DELETE') { store.delete(flag.key); return answer(204, ''); }
    }
    return undefined;
  };
};
// One row of settings. `row` is the identifier it answers with.
const settings = (row) => ({ method, path, body }) => {
  const sent = parsed(body);
  if (path !== '/settings' || method !== 'PUT') return undefined;
  return typeof sent?.theme === 'string' ? { id: row, theme: sent.theme, owner: 'ada' } : answer(422, { error: 'theme is required' });
};

// The answers are kept in the report so that each part can show that its difference was there.
const CONFIGURATION = 'sources:\n  - openapi: ./openapi.yaml\nexecution:\n  concurrency: 1\nreport:\n  include_unchanged_bodies: true\n';
async function generated(name, description, baseline, candidate, args = []) {
  const [b, c] = [await serve(baseline), await serve(candidate)];
  const dir = project(name, { 'openapi.yaml': description, 'parity.yaml': environments(b, c, CONFIGURATION) });
  return compare(dir, { args });
}
const route = (step) => (step.baseline?.request ? `${step.baseline.request.method} ${new URL(step.baseline.request.url).pathname}` : '');
// The scenarios of a run with a compared step that sent `wanted`, was answered `status` by both
// environments, and whose two answers `planted` holds for.
function reached(report, wanted, status, planted) {
  const hit = (step) => step.compared && route(step) === wanted
    && [step.baseline, step.candidate].every((side) => side?.response?.status === status)
    && planted(step.baseline.response.body ?? {}, step.candidate.response.body ?? {});
  return report.scenarios.filter((s) => s.steps.some(hit));
}
const tally = (report) => { const out = {}; for (const s of report.scenarios) out[s.outcome] = (out[s.outcome] ?? 0) + 1; return JSON.stringify(out); };

const held = [];
const found = [];
function part(label, what, run, scenarios) {
  const concealed = scenarios.filter((s) => s.outcome === 'unchanged');
  console.log(`${label}: exit code ${run.code}, all scenarios ${tally(run.report)}; ${scenarios.length} compared ${what}`);
  for (const s of scenarios.slice(0, 3)) console.log(`    ${s.name}: ${verdict(s)}`);
  held.push([`${label}: ${scenarios.length} scenario(s) compared ${what}`, scenarios.length > 0]);
  found.push([`${label}: ${concealed.length} of ${scenarios.length} scenarios that compared ${what} are "unchanged"`, concealed.length > 0]);
}

// Controls: the same code on both sides, numbered alike and numbered apart.
{
  const run = await generated('identical', THINGS, things(), things());
  const creates = reached(run.report, 'POST /things', 201, () => true);
  console.log(`identical copies: exit code ${run.code}, all scenarios ${tally(run.report)}; ${creates.length} compared a create answered 201 by both`);
  held.push([`identical copies are unchanged in all ${run.report.scenarios.length} scenarios, ${creates.length} of which compared a create answered 201 by both`, creates.length > 0 && run.report.scenarios.every((s) => s.outcome === 'unchanged')]);
}
const FIRST = ['--filter', 'POST /things · valid request'];
{
  const run = await generated('numbered-apart', THINGS, things({ first: 3 }), things({ first: 4 }), FIRST);
  const apart = reached(run.report, 'POST /things', 201, (b, c) => b.id === 3 && c.id === 4 && b.quantity === c.quantity);
  console.log(`numbered apart (3 and 4), nothing else differs: exit code ${run.code}, all scenarios ${tally(run.report)}`);
  for (const s of apart) console.log(`    ${s.name}: ${verdict(s)}`);
  held.push(['environments that only number their rows apart (3 and 4) are unchanged', apart.length > 0 && apart.every((s) => s.outcome === 'unchanged')]);
}

// (1) The identifier changes its JSON type.
{
  const run = await generated('type', THINGS, things(), things({ bug: 'id-as-string' }));
  part('(1) type', 'a create answered 201 by both with a number in the baseline and a string in the candidate at `$.id`', run,
    reached(run.report, 'POST /things', 201, (b, c) => typeof b.id === 'number' && typeof c.id === 'string'));
}
// (2) A wrong identifier in a create nothing reads back.
{
  const run = await generated('unread', THINGS, things(), things({ bug: 'create-answers-id-0' }));
  part('(2) unread', 'a create with no item route answered 201 by both, with the new identifier in the baseline and 0 in the candidate', run,
    reached(run.report, 'POST /events', 201, (b, c) => typeof b.id === 'number' && b.id !== 0 && c.id === 0));
}
// (3) A write that creates nothing answers with another row.
{
  const run = await generated('nothing-created', SETTINGS, settings(1), settings(2));
  part('(3) nothing created', '`PUT /settings` answered 200 by both, with `id` 1 in the baseline and 2 in the candidate', run,
    reached(run.report, 'PUT /settings', 200, (b, c) => b.id === 1 && c.id === 2));
}
// (4) A key the caller chose comes back altered.
{
  const run = await generated('callers-key', FLAGS, flags(false), flags(true));
  part('(4) the caller\'s key', 'a create answered 201 by both, with the key as sent in the baseline and in upper case in the candidate', run,
    reached(run.report, 'POST /flags', 201, (b, c) => typeof b.key === 'string' && typeof c.key === 'string' && b.key !== c.key && b.key.toUpperCase() === c.key));
}
// (5) Another member happens to hold the created pair.
{
  const run = await generated('by-value', THINGS, things({ first: 3 }), things({ first: 4, bug: 'quantity-off-by-one' }), FIRST);
  part('(5) by value', 'a create answered 201 by both with identifiers 3 and 4 and quantities 3 and 4', run,
    reached(run.report, 'POST /things', 201, (b, c) => b.id === 3 && c.id === 4 && b.quantity === 3 && c.quantity === 4));
}

// Printed only: the review's case C, a workflow written by hand.
{
  const [b, c] = [await serve(things({ first: 3 })), await serve(things({ first: 4, bug: 'quantity-off-by-one' }))];
  const dir = project('hand-written', {
    'flows/thing.yaml': 'name: Create a thing and read it back\nsteps:\n  - id: create\n    request:\n      method: POST\n      path: /things\n      body: { name: widget, quantity: 3 }\n    extract:\n      thing_id: $.id\n  - id: read\n    request: GET /things/{{thing_id}}\n',
    'parity.yaml': environments(b, c, 'sources:\n  - workflows: ./flows/\n'),
  });
  const run = await compare(dir);
  console.log(`\nnot deciding: a workflow written by hand that captures the identifier with \`extract\`, identifiers 3 and 4, quantity stored as 3 and 4: ${verdict(run.report.scenarios[0])}`);
  console.log('              (a captured pair is equal by value wherever the two values meet: the documented meaning of `extract`, which the statement does not count)');
}

console.log('');
const judged = controls(held);
const reproduced = parts(found);
finish(judged && reproduced, judged);
