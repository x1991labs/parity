// The generator, the servers, the fault planter and the sources, without any engine.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BY_CONSTRUCTION, CONSTRAINTS, DIMENSIONS, invalid } from '../lib/dimensions.mjs';
import { FAULT_KINDS, aim, applyFault, datumOf } from '../lib/faults.mjs';
import { describe, makeCase, matchOperation, matches, operations, parseFilter } from '../lib/generate.mjs';
import { openapiDocument } from '../lib/openapi.mjs';
import { amongRows, applications, parsePath, tagsAt } from '../lib/oracles.mjs';
import { group } from '../lib/output.mjs';
import { base62, stream } from '../lib/rng.mjs';
import { Environment, drawnAtCreation } from '../lib/server.mjs';
import { project, record } from '../lib/sources.mjs';
import { makeIdentifier, parseTime, renderTime } from '../lib/values.mjs';

const ask = (environment, method, target, { headers = {}, body = '' } = {}) => {
  const answer = environment.handle({ method, target, headers: { host: '127.0.0.1:1', ...headers }, body });
  let json;
  try { json = JSON.parse(answer.text); } catch { json = undefined; }
  return { ...answer, json };
};
const PLAIN = {
  relation: 'identical', identifiers: 'shared', state: 'fresh', source: 'requests', expect: 'none', auth: 'none', absent: '404',
  resources: '1', rows: '4', id_form: 'int-small', envelope: 'array', self_ref: 'none', second_id: 'none', singleton: 'none',
  time_form: 'none', secret: 'none', installation_value: 'none', random_member: 'none', writes: 'none',
};

test('a case is made again exactly from its seed and number', () => {
  for (const id of [0, 7, 41, 299]) assert.deepEqual(JSON.parse(JSON.stringify(makeCase(11, id))), JSON.parse(JSON.stringify(makeCase(11, id))));
  assert.notDeepEqual(makeCase(11, 5).dims, makeCase(12, 5).dims, 'another seed is another case');
});

test('every value of every dimension occurs within the first D times the longest list of values, whatever the seed', () => {
  const longest = Math.max(...DIMENSIONS.map((d) => d.values.length));
  for (const seed of [1, 20261129]) {
    const seen = new Map(DIMENSIONS.map((d) => [d.name, new Set()]));
    for (let id = 0; id < DIMENSIONS.length * longest; id++) for (const [name, value] of Object.entries(makeCase(seed, id).dims)) seen.get(name).add(value);
    for (const d of DIMENSIONS) for (const value of d.values) assert.ok(seen.get(d.name).has(value), `seed ${seed}: ${d.name}=${value} never drawn`);
  }
  assert.ok(DIMENSIONS.length * longest <= 300, 'the default size of a run covers every value');
});

test('no generated case meets a constraint, and a dimension that does not apply has no value', () => {
  for (let id = 0; id < 600; id++) {
    const c = makeCase(3, id);
    assert.equal(invalid(c.dims), null, `case ${id}: ${describe(c.dims)}`);
    if (c.dims.relation !== 'fault') assert.equal(c.dims.fault_kind, '-');
    if (c.relation.kind === 'credentials') assert.notEqual(c.def.auth.kind, 'none');
    if (c.relation.fault?.kind === 'shift_time') assert.ok(c.def.resources[0].members.some((m) => m.role === 'time'));
  }
  assert.ok(CONSTRAINTS.length > 0);
});

test('a pinned dimension is as pinned, a pin that cannot hold is refused, and a filter selects by value', () => {
  for (let id = 0; id < 40; id++) {
    const c = makeCase(5, id, { id_form: 'prefixed', self_ref: 'file-link', source: 'openapi-served' });
    assert.equal(c.dims.id_form, 'prefixed');
    assert.equal(c.dims.self_ref, 'file-link');
    assert.equal(c.dims.source, 'openapi-served');
  }
  assert.throws(() => makeCase(5, 1, { relation: 'credentials', auth: 'none' }), /exclude each other/);
  assert.throws(() => makeCase(5, 1, { id_form: 'roman' }), /has no value roman/);
  assert.throws(() => makeCase(5, 1, { colour: 'red' }), /no dimension is called colour/);
  const filter = parseFilter('id_form=prefixed|hex-short,relation=identical');
  assert.equal(matches({ id_form: 'hex-short', relation: 'identical' }, filter), true);
  assert.equal(matches({ id_form: 'uuid', relation: 'identical' }, filter), false);
  assert.throws(() => parseFilter('nothing=1'), /not dimension=value/);
});

test('two identical copies answer alike where identifiers are shared, and differ only in identifiers where each installation has its own', () => {
  const shared = makeCase(1, 1, PLAIN);
  const [a, b] = [new Environment(shared, 'baseline'), new Environment(shared, 'candidate')];
  const list = `/${shared.def.resources[0].name}`;
  assert.deepEqual(ask(a, 'GET', list).json, ask(b, 'GET', list).json);
  assert.equal(ask(a, 'GET', list).json.length, 4);
  const own = makeCase(1, 1, { ...PLAIN, identifiers: 'installation', id_form: 'uuid' });
  const [c, d] = [new Environment(own, 'baseline'), new Environment(own, 'candidate')];
  const [x, y] = [ask(c, 'GET', list).json, ask(d, 'GET', list).json];
  assert.notEqual(x[0].id, y[0].id);
  assert.deepEqual(x.map(({ id, ...rest }) => rest), y.map(({ id, ...rest }) => rest), 'everything but the identifier is the same');
  assert.equal(ask(d, 'GET', `${list}/${x[0].id}`).status, 404, 'the candidate does not hold the baseline\'s identifier');
});

test('seeded rows are the same in every run and what is created is drawn anew, by each environment for itself', () => {
  const c = makeCase(1, 2, { ...PLAIN, id_form: 'prefixed', writes: 'create', create_echo: 'row' });
  const list = `/${c.def.resources[0].name}`;
  const [a, b] = [new Environment(c, 'baseline'), new Environment(c, 'candidate')];
  const create = (environment) => ask(environment, 'POST', list, { body: JSON.stringify({ name: 'new' }) }).json.id;
  a.restore(1); b.restore(1);
  const seeded = ask(a, 'GET', list).json.map((row) => row.id);
  const [first, other] = [create(a), create(b)];
  assert.notEqual(first, other, 'each environment draws its own');
  a.restore(2);
  assert.deepEqual(ask(a, 'GET', list).json.map((row) => row.id), seeded, 'a fresh installation has the same seeded rows');
  assert.notEqual(create(a), first, 'and draws another identifier for what it creates');
  a.restore(1);
  assert.equal(create(a), first, 'the same installation again draws the same one: a case can be run again exactly');
  assert.ok(a.everIssued(c.def.resources[0].name, first) && !b.everIssued(c.def.resources[0].name, first));
});

test('a prefixed token may or may not contain a digit, and a short hexadecimal one may be all digits', () => {
  const rand = stream('forms');
  const tokens = Array.from({ length: 400 }, (_, n) => makeIdentifier({ idForm: 'prefixed', prefix: 'usr', idLength: 8 }, rand, n, ''));
  assert.ok(tokens.every((t) => /^usr_[0-9A-Za-z]{8}$/.test(t)));
  assert.ok(tokens.some((t) => /\d/.test(t.slice(4))) && tokens.some((t) => !/\d/.test(t.slice(4))));
  const hexes = Array.from({ length: 4000 }, (_, n) => makeIdentifier({ idForm: 'hex-short', idLength: 6 }, rand, n, ''));
  assert.ok(hexes.some((h) => /^\d+$/.test(h)) && hexes.some((h) => /[a-f]/.test(h)));
  assert.equal(base62(stream('x'), 12), base62(stream('x'), 12), 'a stream is its labels');
});

test('every time form is rendered and read back, and three days are three days in each', () => {
  const instant = Date.UTC(2026, 5, 3, 9, 2, 3, 137);
  for (const form of DIMENSIONS.find((d) => d.name === 'time_form').values.filter((v) => v !== 'none')) {
    const text = renderTime(instant, form);
    const back = parseTime(text, form);
    assert.ok(Math.abs(back - instant) < 1000, `${form}: ${text}`);
    assert.equal(parseTime(renderTime(back - 3 * 86_400_000, form), form), back - 3 * 86_400_000, form);
  }
  assert.equal(renderTime(instant, 'rfc2822'), 'Wed, 03 Jun 2026 09:02:03 +0000');
  assert.equal(renderTime(instant, 'sql'), '2026-06-03 09:02:03');
  assert.equal(renderTime(instant, 'epoch-s-string'), '1780477323');
});

test('the log says what was asked, whether credentials were carried and whether the answer had substance', () => {
  const c = makeCase(1, 3, { ...PLAIN, auth: 'bearer', protected: 'all', restricted: 'one-401', auth_error: '401' });
  const environment = new Environment(c, 'baseline');
  const list = `/${c.def.resources[0].name}`;
  const token = c.credentials.configured.baseline.token;
  assert.equal(ask(environment, 'GET', list).status, 401);
  assert.equal(ask(environment, 'GET', list, { headers: { authorization: 'Bearer wrong' } }).status, 401);
  assert.equal(ask(environment, 'GET', list, { headers: { authorization: `Bearer ${token}` } }).status, 200);
  assert.equal(ask(environment, 'GET', '/audit', { headers: { authorization: `Bearer ${token}` } }).status, 401, 'a read for administrators refuses working credentials');
  assert.equal(ask(environment, 'GET', `${list}/999999`, { headers: { authorization: `Bearer ${token}` } }).status, 404);
  assert.deepEqual(environment.log.map((e) => [e.method, e.path, e.credentials, e.credentialsOk, e.status, e.substantive]), [
    ['GET', list, false, false, 401, false], ['GET', list, true, false, 401, false], ['GET', list, true, true, 200, true],
    ['GET', '/audit', true, true, 401, false], ['GET', `${list}/999999`, true, true, 404, false],
  ]);
  assert.equal(environment.log[2].op, `GET ${list}`);
});

test('a stand-in answers everything alike once it is switched on, and a reset puts the state back', () => {
  const c = makeCase(1, 4, { ...PLAIN, relation: 'standin', standin: 'both-404', writes: 'full', create_echo: 'row', state: 'kept' });
  // A stand-in that answers 404 would answer the project's reset so too, and the run would show nothing else.
  assert.throws(() => makeCase(1, 4, { ...PLAIN, relation: 'standin', standin: 'both-404', state: 'reset' }), /exclude each other/);
  const [a, b] = [new Environment(c, 'baseline'), new Environment(c, 'candidate')];
  const list = `/${c.def.resources[0].name}`;
  assert.equal(ask(b, 'GET', list).status, 200, 'not before it is switched on: the project was set up while things worked');
  a.standInOn = true; b.standInOn = true;
  for (const environment of [a, b]) for (const target of [list, '/anything', `${list}/1`]) assert.deepEqual([ask(environment, 'GET', target).status, ask(environment, 'GET', target).text], [404, '{"error":"not found"}']);
  assert.ok(b.log.slice(1).every((e) => e.special === 'stand-in' && !e.substantive));
  a.standInOn = false;
  ask(a, 'POST', list, { body: JSON.stringify({ name: 'kept?' }) });
  assert.equal(ask(a, 'GET', list).json.length, 5);
  assert.equal(ask(a, 'POST', '/__reset').status, 200);
  assert.equal(ask(a, 'GET', list).json.length, 4);
});

test('every fault kind alters an answer of the candidate, at the member it is aimed at, and nothing when it is switched off', () => {
  const pins = { ...PLAIN, relation: 'fault', resources: '2', nested: 'none', ref_name: 'role', ref_carrier: 'link', time_form: 'sql', time_role: 'stored', time_name: 'other', fault_op: 'list' };
  for (const kind of FAULT_KINDS) {
    const target = ['drop_field', 'null_field', 'type_change', 'value_change'].includes(kind) ? { fault_target: 'plain' } : {};
    const c = makeCase(1, 5, { ...pins, fault_kind: kind, ...target });
    const [a, b] = [new Environment(c, 'baseline'), new Environment(c, 'candidate')];
    const list = `/${c.relation.fault.resource}`;
    assert.deepEqual(ask(b, 'GET', list).json, ask(a, 'GET', list).json, `${kind}: off`);
    b.faultOn = true;
    const [clean, faulted] = [ask(a, 'GET', list), ask(b, 'GET', list)];
    assert.equal(b.applied.length, 1, `${kind} was applied`);
    assert.ok(clean.status !== faulted.status || JSON.stringify(clean.json) !== JSON.stringify(faulted.json), `${kind} changed the answer`);
    assert.equal(ask(a, 'GET', list).status, 200, 'the baseline is never altered');
    const applied = b.applied[0];
    if (kind === 'shift_time') {
      const at = parsePath(applied.path);
      assert.equal(parseTime(clean.json[at[0]][at[1]], 'sql') - parseTime(faulted.json[at[0]][at[1]], 'sql'), 3 * 86_400_000);
      assert.ok(applied.tags.includes('time_form=sql'));
    }
    if (kind === 'swap_reference') {
      const at = parsePath(applied.path);
      const [was, is] = [clean.json[at[0]][at[1]], faulted.json[at[0]][at[1]]];
      assert.notEqual(was, is);
      const targets = a.identifiers(c.def.resources[0].name).map(String);
      assert.ok(targets.some((id) => is.endsWith(`/${id}`)), 'the reference names another resource that exists');
      assert.ok(applied.tags.includes('ref_carrier=link'));
    }
    if (kind === 'array_truncate') assert.equal(faulted.json.length, clean.json.length - 1);
    if (kind === 'status_change') assert.equal(faulted.status, 202);
  }
  assert.equal(applyFault({ kind: 'null_field', target: 'time', leaf: 0 }, 200, { name: 'x' }, { resource: { members: [{ name: 'name', role: 'plain' }] }, identifiers: () => [] }), null, 'nothing to act on is not a fault');
});

test('the description lists every operation, with who may ask', () => {
  const c = makeCase(1, 6, { ...PLAIN, resources: '2', nested: 'child', ref_name: 'kind', ref_carrier: 'member', writes: 'full', create_echo: 'row', auth: 'two-part', protected: 'mixed', restricted: 'two-403', auth_error: '401', singleton: 'summary' });
  const doc = openapiDocument(c.def);
  const listed = Object.entries(doc.paths).flatMap(([template, item]) => Object.keys(item).map((method) => `${method.toUpperCase()} ${template}`));
  assert.deepEqual(listed.sort(), operations(c.def).map((op) => `${op.method} ${op.template}`).sort());
  assert.ok(listed.some((entry) => /^GET \/\w+\/\{\w+Id\}\/\w+\/\{\w+Id\}$/.test(entry)), 'a nested item has two path parameters');
  const first = c.def.resources[0].name;
  assert.equal(doc.paths[`/${first}`].get.security, undefined, 'the reads of the first resource answer anyone');
  assert.deepEqual(doc.paths['/audit'].get.security, [{ apiKey: [], bearerAuth: [] }]);
  assert.equal(matchOperation(c.def, 'GET', `/${first}/7`).kind, 'item');
  assert.equal(matchOperation(c.def, 'GET', '/nowhere'), null);
});

test('every source gives a project: a recording holds the session\'s credential, and what is written by hand never does', () => {
  const urls = { baseline: 'http://127.0.0.1:41001', candidate: 'http://127.0.0.1:41002' };
  for (const source of DIMENSIONS.find((d) => d.name === 'source').values) {
    const c = makeCase(1, 8, { ...PLAIN, source, expect: source === 'requests' || source === 'workflow' ? 'all' : '-', auth: 'cookie', protected: 'all', restricted: 'none', auth_error: '401', writes: 'full', create_echo: 'wrapped', state: 'reset' });
    const p = project(c, urls);
    const secret = c.credentials.configured.baseline.cookie;
    assert.ok(p.session.exchanges.length >= 8, `${source}: the session was recorded`);
    assert.equal(p.session.exchanges[0].status, 200, `${source}: with credentials that work`);
    for (const [name, text] of Object.entries(p.files)) {
      if (p.inputs.includes(name)) assert.ok(text.includes(secret), `${source}: ${name} is a recording and holds what the session carried`);
      else assert.ok(!text.includes(secret), `${source}: ${name} holds no credential`);
    }
    if (source === 'curl' || source === 'har' || source === 'postman') {
      assert.deepEqual(p.commands.map((args) => args[0]), ['init', 'import']);
      assert.equal(p.inputs.length, 1);
      // What a person adds by hand to the configuration `init` writes.
      const edited = p.edits.reduce((text, edit) => edit(text), `version: 1\n\nenvironments:\n  baseline:\n    url: ${urls.baseline}\n  candidate:\n    url: ${urls.candidate}\n\nsources:\n`);
      assert.match(edited, /baseline:\n    url: .*\n    headers:\n      Cookie: "session=\$\{PARITY_DIFF_BASELINE_COOKIE\}"\n  candidate:/);
      assert.match(edited, /\nstate:\n  reset:\n    - request: POST \/__reset\n$/);
      assert.throws(() => p.edits[0]('version: 1\n'), /no url line/);
    }
    if (source === 'workflow') {
      const flow = JSON.parse(p.files['tests/parity/flow.yaml']);
      assert.deepEqual(flow.steps[0].extract, { created_id: `$.data.${c.def.resources[0].key}` });
      assert.match(flow.steps[1].request.path, /\{\{created_id\}\}$/);
      assert.ok(flow.steps.every((step) => step.expect), 'expect=all declares every status');
    }
    if (source.startsWith('openapi')) assert.deepEqual(p.literals, [], 'a description writes no identifier');
    else assert.ok(p.literals.length > 0);
    assert.equal(p.env.PARITY_DIFF_BASELINE_COOKIE, secret);
  }
});

test('a project can be made for every generated case, and the session reaches every resource', () => {
  const urls = { baseline: 'http://127.0.0.1:41001', candidate: 'http://127.0.0.1:41002' };
  for (let id = 0; id < 200; id++) {
    const c = makeCase(9, id);
    const session = record(c, urls.baseline);
    for (const resource of c.def.resources) assert.ok(session.exchanges.some((x) => x.status === 200 && x.address.includes(`/${resource.name}`)), `case ${id}: ${resource.name} was read`);
    assert.doesNotThrow(() => project(c, urls), `case ${id}: ${describe(c.dims)}`);
  }
});

test('a difference is placed at the member it is at, and violations are grouped by kind and place', () => {
  const c = makeCase(1, 9, { ...PLAIN, id_form: 'prefixed', self_ref: 'file-link', envelope: 'wrapper' });
  const list = `/${c.def.resources[0].name}`;
  assert.deepEqual(parsePath(`$.data[2].avatar`), ['data', 2, 'avatar']);
  assert.deepEqual(parsePath(`$['a.b@example.test'].name`), ['a.b@example.test', 'name']);
  assert.deepEqual(tagsAt(c, { path: '$.data[2].avatar', location: 'body', at: { method: 'GET', path: list } }), ['self_ref=file-link', 'id_form=prefixed', 'identifiers=shared']);
  assert.deepEqual(tagsAt(c, { path: 'status', location: 'status', at: { method: 'GET', path: `${list}/x` } }), ['at=status', 'route=item', 'id_form=prefixed', 'identifiers=shared']);
  const cases = [{ id: 1, dims: { ...c.dims } }, { id: 2, dims: { ...c.dims, rows: '9' } }];
  const groups = group([
    { caseId: 1, kind: 'changed on identical copies', tags: ['a=1'], detail: 'one' },
    { caseId: 2, kind: 'changed on identical copies', tags: ['a=1'], detail: 'two' },
    { caseId: 2, kind: 'changed on identical copies', tags: ['a=1'], detail: 'three' },
    { caseId: 2, kind: 'changed on identical copies', tags: ['b=1'], detail: 'four' },
  ], cases);
  assert.deepEqual(groups.map((g) => [g.cases, g.entries]), [[[1, 2], 3], [[2], 1]]);
  assert.ok(groups[0].common.includes('id_form=prefixed') && !groups[0].common.some((t) => t.startsWith('rows=')), 'what all its cases share, and only that');
});

test('what a run creates differs between the two copies exactly where the harness says each environment draws for itself', () => {
  // Seeded rows follow the dimensions; a created row holds an identifier of a random form, a second identifier, a
  // secret and a stored time of each environment's own, also where the dimensions say "shared".
  for (const idForm of DIMENSIONS.find((d) => d.name === 'id_form').values) {
    const c = makeCase(1, 20, { ...PLAIN, id_form: idForm, writes: 'create', create_echo: 'row', second_id: 'shared', secret: 'named-shared', self_ref: 'link', time_form: 'rfc3339-ms', time_role: 'stored', time_name: 'time-named' });
    const [resource] = c.def.resources;
    const [a, b] = [new Environment(c, 'baseline'), new Environment(c, 'candidate')];
    a.restore(1); b.restore(1);
    const list = `/${resource.name}`;
    assert.deepEqual(ask(a, 'GET', list).json, ask(b, 'GET', list).json, `${idForm}: the seeded rows are shared, as the dimensions say`);
    const body = JSON.stringify({ name: 'made', ...(idForm === 'email' ? { email: 'made@example.test' } : {}) });
    const realNow = Date.now;
    let made;
    try {
      // Each environment stores the row at its own moment.
      Date.now = () => 1_800_000_000_000;
      const first = ask(a, 'POST', list, { body }).json;
      Date.now = () => 1_800_000_000_007;
      made = [first, ask(b, 'POST', list, { body }).json];
    } finally { Date.now = realNow; }
    const differing = resource.members.filter((m) => JSON.stringify(made[0][m.name]) !== JSON.stringify(made[1][m.name])).map((m) => m.name).sort();
    const drawn = resource.members.filter((m) => drawnAtCreation(resource, m)).map((m) => m.name).sort();
    assert.deepEqual(differing, drawn, `${idForm}: ${differing.join(', ')}`);
    assert.ok(drawn.includes('code') && drawn.includes('api_key') && drawn.includes('created_at'), 'whatever second_id=shared and secret=named-shared say of the seeded rows');
    assert.equal(drawn.includes(resource.key), !['int-small', 'email'].includes(idForm), 'a counted identifier and an address that was given are the same in both');
  }
  // An address as key that the request does not give is drawn like any other identifier, and the servers say which it was.
  const c = makeCase(1, 20, { ...PLAIN, id_form: 'email', writes: 'create', create_echo: 'row' });
  const [resource] = c.def.resources;
  const [a, b] = [new Environment(c, 'baseline'), new Environment(c, 'candidate')];
  const [given, drawn] = [JSON.stringify({ name: 'made', email: 'made@example.test' }), JSON.stringify({ name: 'made', email: null })];
  assert.equal(ask(a, 'POST', `/${resource.name}`, { body: given }).json.email, ask(b, 'POST', `/${resource.name}`, { body: given }).json.email);
  assert.notEqual(ask(a, 'POST', `/${resource.name}`, { body: drawn }).json.email, ask(b, 'POST', `/${resource.name}`, { body: drawn }).json.email);
  assert.deepEqual(a.log.map((e) => e.rows[0].idGiven), [true, false]);
  const identifier = resource.members.find((m) => m.role === 'identifier');
  assert.deepEqual([drawnAtCreation(resource, identifier, true), drawnAtCreation(resource, identifier, false)], [null, 'identifier']);
  const placed = (index) => { const d = { path: '$.email', location: 'body', at: { method: 'POST', path: `/${resource.name}` } }; return tagsAt(c, { ...d, ...amongRows(c.def, { baseline: [a.log[index]], candidate: [b.log[index]] }, d) }); };
  assert.deepEqual([placed(0), placed(1)], [['id_form=email', 'identifiers=shared'], ['id_form=email', 'identifiers=shared', 'row=created']]);
  // Both creates were asked at one address: a difference there may be at the drawn one.
  const both = { path: '$.email', location: 'body', at: { method: 'POST', path: `/${resource.name}` } };
  assert.deepEqual(tagsAt(c, { ...both, ...amongRows(c.def, { baseline: a.log, candidate: b.log }, both) }), ['id_form=email', 'identifiers=shared', 'row=created']);
});

test('a difference in a row the run created is placed there, and the result says that it is by construction', () => {
  const c = makeCase(1, 21, { ...PLAIN, id_form: 'prefixed', writes: 'create', create_echo: 'kind-named', second_id: 'shared', envelope: 'wrapper', singleton: 'summary' });
  const [resource] = c.def.resources;
  const [a, b] = [new Environment(c, 'baseline'), new Environment(c, 'candidate')];
  const list = `/${resource.name}`;
  const created = ask(a, 'POST', list, { body: JSON.stringify({ name: 'made' }) }).json[`${resource.kind}_id`];
  ask(b, 'POST', list, { body: JSON.stringify({ name: 'made' }) });
  for (const environment of [a, b]) { ask(environment, 'GET', list); ask(environment, 'GET', `${list}/${created}`); ask(environment, 'GET', '/summary'); }
  const log = { baseline: a.log, candidate: b.log };
  assert.deepEqual(a.log.find((e) => e.kind === 'list').rows.map((r) => r.n), [0, 1, 2, 3, 4], 'the answer is logged with the rows it showed');
  const at = (method, path, where, more = {}) => { const d = { path: where, location: 'body', at: { method, path }, ...more }; return { ...d, ...amongRows(c.def, log, d) }; };
  // The fifth row of the list is the created one; the first is seeded.
  assert.deepEqual(tagsAt(c, at('GET', list, '$.data[4].code')), ['second_id=shared', 'row=created']);
  assert.deepEqual(tagsAt(c, at('GET', list, '$.data[0].code')), ['second_id=shared']);
  assert.deepEqual(tagsAt(c, at('GET', list, '$.data[4].name')), ['member=plain'], 'what the request gave is the same in both');
  assert.deepEqual(tagsAt(c, at('GET', list, `$.data[4].${resource.key}`)), ['id_form=prefixed', 'identifiers=shared', 'row=created']);
  // The answer of the create, the item read by the identifier one environment gave it, and the summary that names the newest row.
  assert.deepEqual(tagsAt(c, at('POST', list, `$.${resource.kind}_id`)), ['create_echo=kind-named', 'id_form=prefixed', 'identifiers=shared', 'row=created']);
  // The candidate does not hold the identifier the baseline drew: the baseline shows the row, the candidate none.
  assert.deepEqual(tagsAt(c, at('GET', `${list}/${created}`, 'status', { location: 'status' })), ['at=status', 'route=item', 'id_form=prefixed', 'identifiers=shared', 'row=created', 'rows=apart']);
  assert.deepEqual(tagsAt(c, at('GET', '/summary', `$.newest_${resource.kind}.id`)), ['singleton=summary', 'id_form=prefixed', 'identifiers=shared', 'row=created']);
  assert.deepEqual(tagsAt(c, at('GET', `${list}/${a.identifiers(resource.name)[0]}`, 'status', { location: 'status' })), ['at=status', 'route=item', 'id_form=prefixed', 'identifiers=shared']);
  // A counted identifier is the same in both: nothing is by construction there.
  const counted = makeCase(1, 21, { ...PLAIN, id_form: 'int-small', writes: 'create', create_echo: 'row' });
  assert.deepEqual(tagsAt(counted, { path: '$.id', location: 'body', created: true, at: { method: 'POST', path: `/${counted.def.resources[0].name}` } }), ['id_form=int-small', 'identifiers=shared']);
  const groups = group([{ caseId: 1, kind: 'changed on identical copies', tags: ['row=created', 'second_id=shared'], detail: 'one' }], [{ id: 1, dims: c.dims }]);
  assert.deepEqual(groups[0].notes, [`row=created: ${BY_CONSTRUCTION['row=created']}`]);
});

test('the servers know what the baseline held where the candidate was altered: a fault that makes the two equal is seen as that', () => {
  // A time refreshed every two seconds, each environment in its own phase, in whole seconds. In the second half of
  // the baseline's period the candidate is one second behind it, and the fault adds exactly one second.
  const pins = { ...PLAIN, relation: 'fault', fault_kind: 'value_change', fault_op: 'item', fault_target: 'time', time_form: 'epoch-s', time_role: 'refreshed', time_name: 'time-named' };
  let c = null;
  for (let id = 0; id < 400 && !c; id++) { const made = makeCase(5, id, pins); if (made.def.resources[0].members.find((m) => m.role === 'time').period === 2000) c = made; }
  assert.ok(c, 'a case with a period of two seconds');
  const [resource] = c.def.resources;
  const item = `/${resource.name}/${new Environment(c, 'baseline').identifiers(resource.name)[0]}`;
  const realNow = Date.now;
  const states = {};
  try {
    for (const [name, instant] of [['behind', 1_795_949_715_500], ['ahead', 1_795_949_714_500]]) {
      Date.now = () => instant;
      const [a, b] = [new Environment(c, 'baseline'), new Environment(c, 'candidate')];
      b.faultOn = true;
      const [theirs, altered] = [ask(a, 'GET', item).json.generated_at, ask(b, 'GET', item).json.generated_at];
      const [application] = applications({ applied: b.applied, aimed: a.aimed }, new Map([[b.applied[0].seq, a.aimed[0].seq]]));
      states[name] = { theirs, before: application.before, altered, state: application.state };
      assert.equal(application.datum, a.aimed[0].datum, 'the same datum in both, whatever the identifiers');
      assert.deepEqual(application.request, { method: 'GET', path: item, status: 200 });
    }
  } finally { Date.now = realNow; }
  assert.deepEqual(states.behind, { theirs: 1795949715, before: 1795949714, altered: 1795949715, state: 'cancelled' });
  assert.deepEqual(states.ahead, { theirs: 1795949713, before: 1795949714, altered: 1795949715, state: 'indistinguishable' });
  // The datum is the row and the member, under any envelope and any identifier.
  const row = { n: 2, id: 'usr_9f' };
  const members = { members: [{ name: 'id' }, { name: 'count' }, { name: 'token' }], name: 'users' };
  assert.equal(datumOf(members, [{ n: 0, id: 'a' }, { n: 1, id: 'b' }, row], ['data', 2, 'count']), 'users#2:$.count');
  assert.equal(datumOf(members, [{ n: 0, id: 'a' }, row], ['usr_9f', 'token', 'value']), 'users#2:$.token.value');
  assert.equal(datumOf(members, [row], ['count']), 'users#2:$.count');
  assert.equal(datumOf(members, [row], ['total']), 'users:$.total');
  assert.equal(aim({ kind: 'status_change', leaf: 0 }, { count: 1 }, members), null, 'another status has no leaf');
  assert.deepEqual(aim({ kind: 'value_change', target: 'any', leaf: 1 }, { id: 7, count: 3 }, { members: [{ name: 'id', role: 'identifier' }, { name: 'count', role: 'plain' }] }).at, ['count']);
});

test('a difference is placed by what the servers showed: a reference to a created row, and rows that are not the same row', () => {
  // Counted identifiers, each installation from its own start: the second team of one is not the second of the other.
  let own = null;
  for (let id = 0; id < 200 && !own; id++) { const made = makeCase(1, id, { ...PLAIN, identifiers: 'installation', id_form: 'int-small', second_id: 'sparse' }); if (made.def.resources[0].numbering.offset === 1) own = made; }
  const [resource] = own.def.resources;
  const [a, b] = [new Environment(own, 'baseline'), new Environment(own, 'candidate')];
  const second = a.identifiers(resource.name)[1];
  assert.ok(b.identifiers(resource.name).includes(second) && b.identifiers(resource.name)[1] !== second, 'the candidate holds that number for another row');
  for (const environment of [a, b]) { ask(environment, 'GET', `/${resource.name}/${second}`); ask(environment, 'GET', `/${resource.name}`); }
  const placed = (testCase, log, method, path, where, more = {}) => { const d = { path: where, location: 'body', at: { method, path, candidate: path }, ...more }; return tagsAt(testCase, { ...d, ...amongRows(testCase.def, log, d) }); };
  const log = { baseline: a.log, candidate: b.log };
  assert.deepEqual(placed(own, log, 'GET', `/${resource.name}/${second}`, '$.name'), ['member=plain', 'rows=apart'], 'a plain member of two different rows');
  assert.deepEqual(placed(own, log, 'GET', `/${resource.name}/${second}`, '$.code'), ['second_id=sparse', 'rows=apart']);
  assert.deepEqual(placed(own, log, 'GET', `/${resource.name}`, '$[1].name'), ['member=plain'], 'the lists show the same rows in the same order');
  // Asked each for its own second row, as an engine that pairs the identifiers asks: the same row.
  const paired = { path: '$.name', location: 'body', at: { method: 'GET', path: `/${resource.name}/${second}`, candidate: `/${resource.name}/${b.identifiers(resource.name)[1]}` } };
  ask(b, 'GET', paired.at.candidate);
  assert.equal(amongRows(own.def, { baseline: a.log, candidate: b.log }, paired).apart, false);

  // Two resources, the second refers to the first; a run creates one of each, the new one referring to the new one.
  const c = makeCase(1, 23, { ...PLAIN, resources: '2', nested: 'none', ref_name: 'kind', ref_carrier: 'member', id_form: 'uuid', envelope: 'keyed', writes: 'create', create_echo: 'row' });
  const [target, holder] = c.def.resources;
  const [x, y] = [new Environment(c, 'baseline'), new Environment(c, 'candidate')];
  const made = {};
  for (const environment of [x, y]) {
    // What the request names is each environment's own: the seeded target first, then the one this environment has just made.
    const seeded = ask(environment, 'POST', `/${holder.name}`, { body: JSON.stringify({ name: 'refers to a seeded one', [holder.ref.input]: environment.identifiers(target.name)[0] }) }).json;
    environment.tables.get(target.name).push({ ...environment.tables.get(target.name)[0], n: target.rows, id: `made-by-${environment.role}` });
    const fresh = ask(environment, 'POST', `/${holder.name}`, { body: JSON.stringify({ name: 'refers to a new one', [holder.ref.input]: `made-by-${environment.role}` }) }).json;
    made[environment.role] = { seeded, fresh };
    ask(environment, 'GET', `/${holder.name}`);
  }
  assert.equal(made.baseline.seeded[holder.ref.member], made.candidate.seeded[holder.ref.member], 'a reference to a seeded row is the same in both');
  assert.notEqual(made.baseline.fresh[holder.ref.member], made.candidate.fresh[holder.ref.member]);
  const logs = { baseline: x.log, candidate: y.log };
  const list = `/${holder.name}`;
  const key = (row) => `$['${row[holder.key]}']`;
  assert.deepEqual(placed(c, logs, 'GET', list, `${key(made.baseline.fresh)}.${holder.ref.member}`), ['ref_name=kind', 'ref_carrier=member', 'id_form=uuid', 'identifiers=shared', 'row=created'], 'a reference to what the run created');
  assert.deepEqual(placed(c, logs, 'GET', list, `${key(made.baseline.seeded)}.${holder.ref.member}`), ['ref_name=kind', 'ref_carrier=member', 'id_form=uuid', 'identifiers=shared'], 'a reference to a seeded row: nothing is by construction there');
  // In a list keyed by identifier, a created row is a key that only one environment has.
  assert.deepEqual(placed(c, logs, 'GET', list, key(made.baseline.fresh)), ['envelope=keyed', 'id_form=uuid', 'identifiers=shared', 'row=created']);
});
