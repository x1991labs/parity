// What each kind of fault does to an answer, held to round 1.
//
//   node --test tests/acceptance/rig/
//
// The tests of the draws (faults.test.mjs) hold which kinds there are, their order and the
// sequence they are drawn in. This file holds what a kind DOES once it is drawn: which value of
// an answer it picks and what it puts there, and when it finds nothing to act on. A fault that
// did nothing and was still counted as applied would be counted as concealed or inconclusive
// although nothing was injected; a time moved by a second instead of three days, or an
// identifier recognised only when it is called `id`, would make the faults easier or harder
// to see than round 1's were.
//
// Two things are required: each kind does what is written out here, once, on a small answer;
// and `applyFault` gives, for every kind and on several thousand answers, exactly what the
// function of the round 1 program gives, taken from the repository's history.
//
// Nothing here runs Parity or starts an application.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { FAULT_KINDS, IDENTITY_KINDS, applyFault, leaves, rng } from '../../../scripts/eval/harness.mjs';
import { plantedFaults } from '../../../scripts/eval/observing.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const ROUND_1_REVISION = '303d750';
const clone = (value) => JSON.parse(JSON.stringify(value));
/** The fault applied to a copy of `body` answered with `status`: what Parity is then handed, or null. */
const apply = (fault, body, status = 200) => applyFault(fault, status, clone(body));

const A = '11111111-aaaa-4bbb-8ccc-000000000001';
const B = '22222222-aaaa-4bbb-8ccc-000000000002';
const THREE_DAYS = 3 * 24 * 60 * 60 * 1000;

test('the kinds of fault are round 1\'s nine, three of them aimed at identifiers, references and times', () => {
  assert.deepEqual(FAULT_KINDS, ['drop_field', 'type_change', 'value_change', 'null_field', 'array_truncate', 'status_change', 'swap_reference', 'fresh_identifier', 'shift_time']);
  assert.deepEqual(IDENTITY_KINDS, ['swap_reference', 'fresh_identifier', 'shift_time']);
});

test('the scalar a plain fault acts on: the leaf its number picks, lists entered at their first element only', () => {
  const body = { id: 4, tags: ['a', 'b'], owner: { name: 'ada', active: true }, items: [{ n: 1 }, { n: 2 }], none: null, empty: [] };
  assert.deepEqual(leaves(body), [['id'], ['tags', 0], ['owner', 'name'], ['owner', 'active'], ['items', 0, 'n'], ['none']]);
  // The number is taken modulo the number of leaves: 6 leaves, so 7 is the second.
  assert.equal(apply({ kind: 'value_change', leaf: 7 }, body).path, '$.tags[0]');
  assert.equal(apply({ kind: 'value_change', leaf: 4 }, body).path, '$.items[0].n');
  // An answer without a scalar gives a plain fault nothing to act on.
  for (const kind of ['drop_field', 'type_change', 'value_change', 'null_field']) assert.equal(apply({ kind, leaf: 3 }, { list: [], nested: {} }), null, kind);
});

test('drop_field removes the member, or the element of a list, and nothing else', () => {
  const body = { id: 4, name: 'north', tags: ['a', 'b'] };
  assert.deepEqual(apply({ kind: 'drop_field', leaf: 1 }, body), { status: 200, body: { id: 4, tags: ['a', 'b'] }, path: '$.name' });
  assert.deepEqual(apply({ kind: 'drop_field', leaf: 2 }, body), { status: 200, body: { id: 4, name: 'north', tags: ['b'] }, path: '$.tags[0]' });
});

test('null_field puts null where a value was, and a value that is null already is nothing to act on', () => {
  const body = { id: 4, name: 'north', gone: null };
  assert.deepEqual(apply({ kind: 'null_field', leaf: 1 }, body), { status: 200, body: { id: 4, name: null, gone: null }, path: '$.name' });
  // Nothing would change: the draw is counted as one with nothing to act on, never as applied.
  assert.equal(apply({ kind: 'null_field', leaf: 2 }, body), null);
});

test('type_change turns a text into the number 0 and anything else into its text', () => {
  const body = { id: 4, name: 'north', active: true, gone: null };
  assert.deepEqual(apply({ kind: 'type_change', leaf: 0 }, body).body, { id: '4', name: 'north', active: true, gone: null });
  assert.deepEqual(apply({ kind: 'type_change', leaf: 1 }, body).body, { id: 4, name: 0, active: true, gone: null });
  assert.deepEqual(apply({ kind: 'type_change', leaf: 2 }, body).body, { id: 4, name: 'north', active: 'true', gone: null });
  assert.deepEqual(apply({ kind: 'type_change', leaf: 3 }, body).body, { id: 4, name: 'north', active: true, gone: 'null' });
});

test('value_change adds one to a number, negates a boolean and appends a letter to a text', () => {
  const body = { id: 4, name: 'north', active: true, gone: null, ratio: 0.5 };
  assert.deepEqual(apply({ kind: 'value_change', leaf: 0 }, body), { status: 200, body: { ...body, id: 5 }, path: '$.id' });
  assert.deepEqual(apply({ kind: 'value_change', leaf: 1 }, body).body, { ...body, name: 'northx' });
  assert.deepEqual(apply({ kind: 'value_change', leaf: 2 }, body).body, { ...body, active: false });
  assert.deepEqual(apply({ kind: 'value_change', leaf: 3 }, body).body, { ...body, gone: 'x' });
  assert.deepEqual(apply({ kind: 'value_change', leaf: 4 }, body).body, { ...body, ratio: 1.5 });
});

test('array_truncate removes the last element of the first list that has one', () => {
  const body = { total: 3, page: { empty: [], items: [{ id: 1 }, { id: 2 }, { id: 3 }] }, later: ['x', 'y'] };
  const altered = apply({ kind: 'array_truncate', leaf: 5 }, body);
  assert.deepEqual(altered, { status: 200, body: { total: 3, page: { empty: [], items: [{ id: 1 }, { id: 2 }] }, later: ['x', 'y'] } });
  // An answer that is itself a list.
  assert.deepEqual(apply({ kind: 'array_truncate', leaf: 0 }, [1, 2, 3]).body, [1, 2]);
  // A list of one element becomes an empty list: the fault was applied.
  assert.deepEqual(apply({ kind: 'array_truncate', leaf: 0 }, { items: [{ id: 1 }] }).body, { items: [] });
  // No list with an element: nothing to act on.
  assert.equal(apply({ kind: 'array_truncate', leaf: 0 }, { items: [], name: 'north' }), null);
});

test('status_change answers 202 for 200 and 200 for anything else, and leaves the body alone', () => {
  const body = { id: 4 };
  assert.deepEqual(apply({ kind: 'status_change', leaf: 9 }, body, 200), { status: 202, body });
  assert.deepEqual(apply({ kind: 'status_change', leaf: 9 }, body, 201), { status: 200, body });
  assert.deepEqual(apply({ kind: 'status_change', leaf: 9 }, body, 204), { status: 200, body });
});

test('shift_time moves a time of the past back by three days, and only such a time', () => {
  const body = { id: 4, created_at: '2026-03-10T08:30:00Z', label: '2026-03-10', due: '2999-01-01T00:00:00Z', items: [{ seen: '2026-01-01T00:00:00.000Z' }, { seen: '2026-02-01T12:00:00+02:00' }] };
  const first = apply({ kind: 'shift_time', leaf: 0 }, body);
  assert.equal(first.path, '$.created_at');
  assert.equal(first.body.created_at, '2026-03-07T08:30:00.000Z');
  assert.equal(Date.parse(body.created_at) - Date.parse(first.body.created_at), THREE_DAYS);
  assert.deepEqual({ ...first.body, created_at: body.created_at }, body, 'nothing else was touched');
  // Every element of every list is looked at, in order; the number picks among the past times.
  assert.equal(apply({ kind: 'shift_time', leaf: 1 }, body).path, '$.items[0].seen');
  const third = apply({ kind: 'shift_time', leaf: 2 }, body);
  assert.equal(third.path, '$.items[1].seen');
  assert.equal(Date.parse(body.items[1].seen) - Date.parse(third.body.items[1].seen), THREE_DAYS);
  assert.equal(apply({ kind: 'shift_time', leaf: 3 }, body).path, '$.created_at', 'three past times: the fourth is the first again');
  // A date without a time, a time still to come, a number: none is a time of the past.
  assert.equal(apply({ kind: 'shift_time', leaf: 0 }, { label: '2026-03-10', due: '2999-01-01T00:00:00Z', at: 1764374400, text: 'T10:00:00' }), null);
});

test('what counts as an identifier: a UUID wherever it stands, and a text or number in a member named as one', () => {
  // Each of these members alone is an identifier for the two faults aimed at identifiers.
  for (const [key, value] of [['id', 7], ['ID', 7], ['_id', 'a1'], ['uuid', 'x'], ['uid', 3], ['owner_id', 7], ['tag_ids', 5], ['ownerId', 'u-1'], ['tagIds', 9], ['clientID', 'c'], ['anything', A]]) {
    const altered = apply({ kind: 'fresh_identifier', leaf: 0 }, { name: 'north', [key]: value });
    assert.ok(altered, `${key}: ${JSON.stringify(value)} is an identifier`);
    assert.equal(altered.path, `$.${key}`);
    assert.equal(altered.body.name, 'north');
    assert.notDeepEqual(altered.body[key], value);
  }
  // The elements of a list of identifiers are named by the list.
  assert.equal(apply({ kind: 'fresh_identifier', leaf: 1 }, { owner_ids: [3, 4] }).path, '$.owner_ids[1]');
  // And these are not: other names, an empty text, a boolean, null.
  for (const body of [{ name: 'north' }, { identity: 7 }, { video: 'v' }, { id: '' }, { id: true }, { id: null }, { hidden: 5 }]) {
    assert.equal(apply({ kind: 'fresh_identifier', leaf: 0 }, body), null, JSON.stringify(body));
    assert.equal(apply({ kind: 'swap_reference', leaf: 0 }, body), null, JSON.stringify(body));
  }
});

test('fresh_identifier puts an identifier that exists nowhere: far from a number, another end of a UUID, a longer text', () => {
  const body = { id: 41, key: A, slug_id: 'north' };
  assert.deepEqual(apply({ kind: 'fresh_identifier', leaf: 0 }, body), { status: 200, body: { ...body, id: 1000044 }, path: '$.id' });
  assert.deepEqual(apply({ kind: 'fresh_identifier', leaf: 1 }, body).body, { ...body, key: '11111111-aaaa-4bbb-8ccc-facade00beef' });
  assert.deepEqual(apply({ kind: 'fresh_identifier', leaf: 2 }, body).body, { ...body, slug_id: 'north9z' });
});

test('swap_reference puts another identifier of the same type from the same answer, and needs one', () => {
  const body = { id: 1, owner_id: 2, key: A, items: [{ id: 2, ref: B }] };
  // The first other identifier of the same type, in the order of the answer.
  assert.deepEqual(apply({ kind: 'swap_reference', leaf: 0 }, body), { status: 200, body: { ...body, id: 2 }, path: '$.id' });
  assert.deepEqual(apply({ kind: 'swap_reference', leaf: 1 }, body).body, { ...body, owner_id: 1 });
  assert.deepEqual(apply({ kind: 'swap_reference', leaf: 2 }, body).body, { ...body, key: B });
  assert.deepEqual(apply({ kind: 'swap_reference', leaf: 4 }, body).body.items[0].ref, A);
  // No other value of that type among the identifiers: nothing to act on.
  assert.equal(apply({ kind: 'swap_reference', leaf: 0 }, { id: 1, owner_id: 1, key: A }), null);
  assert.equal(apply({ kind: 'swap_reference', leaf: 0 }, { id: 1 }), null);
});

test('a fault planted at a stated location acts there, or on the scalar beside it, and nowhere when the location is not in the answer', () => {
  const body = { data: [{ id: 3, created_at: '2026-03-10T08:30:00Z', key: A, name: 'north', gone: null, more: { x: 1 } }, { id: 4, created_at: '2026-03-11T08:30:00Z', key: B, name: 'south', gone: null, more: { x: 2 } }] };
  const at = ['data', '*', 'created_at'];
  const first = (altered) => altered.body.data[0];
  // `*` is the first element of the list.
  assert.deepEqual(apply({ kind: 'null_field', at }, body), { status: 200, body: { data: [{ ...body.data[0], created_at: null }, body.data[1]] }, path: '$.data[0].created_at' });
  assert.equal('created_at' in first(apply({ kind: 'drop_field', at }, body)), false);
  assert.equal(first(apply({ kind: 'type_change', at }, body)).created_at, 0);
  assert.equal(first(apply({ kind: 'value_change', at }, body)).created_at, '2026-03-10T08:30:00Zx');
  assert.equal(first(apply({ kind: 'type_change', at: ['data', '*', 'id'] }, body)).id, '3');
  assert.equal(first(apply({ kind: 'type_change', at: ['data', '*', 'more'] }, body)).more, 'x');
  // A whole element of a list dropped: what a rule on the order of a list is tested with.
  assert.deepEqual(apply({ kind: 'drop_field', at: ['data', '*'] }, body), { status: 200, body: { data: [body.data[1]] }, path: '$.data[0]' });
  // Beside it: the first scalar next to the location that is neither it, nor null, nor a UUID.
  const beside = apply({ kind: 'value_change', at, beside: true }, body);
  assert.equal(beside.path, '$.data[0].id');
  assert.deepEqual(first(beside), { ...body.data[0], id: 4 });
  assert.equal(apply({ kind: 'value_change', at: ['data', '*', 'id'], beside: true }, body).path, '$.data[0].created_at');
  // Nothing to act on: the location is not there, the value is null already, a value_change of an object, nothing beside it.
  assert.equal(apply({ kind: 'null_field', at: ['data', '*', 'missing'] }, body), null);
  assert.equal(apply({ kind: 'null_field', at: ['rows', '*', 'id'] }, body), null);
  assert.equal(apply({ kind: 'null_field', at: ['data', '*', 'gone'] }, body), null);
  assert.equal(apply({ kind: 'value_change', at: ['data', '*', 'more'] }, body), null);
  assert.equal(apply({ kind: 'value_change', at: ['only'], beside: true }, { only: 1, key: A, gone: null, more: {} }), null);
});

// ───────────────────────────── the function of the round 1 program ─────────────────────────────

/** `applyFault` as it was when round 1 ran, with the helpers it stands on, from the repository's history. */
function applyFaultAtRound1() {
  let source;
  try {
    source = execFileSync('git', ['show', `${ROUND_1_REVISION}:scripts/eval/harness.mjs`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
  const from = source.indexOf('/** Every scalar leaf of a JSON value, as a path.');
  const to = source.indexOf('/**\n * A reverse proxy to `upstream`.');
  assert.ok(from > 0 && to > from, 'the fault kinds were found in the round 1 harness');
  const text = source.slice(from, to);
  assert.match(text, /\nfunction applyFault\(fault, status, body\) \{/);
  return new Function(`${text.replace(/^export /gm, '')}\nreturn applyFault;`)();
}

/** Every JSON object and list inside the reports round 1 saved: answers of five real applications, and the reports themselves. */
function savedAnswers() {
  const folder = path.join(ROOT, 'tests/acceptance/round-1/reports');
  const out = [];
  for (const name of readdirSync(folder).filter((file) => file.endsWith('.json.gz')).sort()) {
    const report = JSON.parse(gunzipSync(readFileSync(path.join(folder, name))).toString('utf8'));
    for (const [i, scenario] of report.scenarios.entries()) {
      // Every seventh scenario as it stands (identifiers, times, lists, nulls, nested objects)…
      if (i % 7 === 0) out.push(scenario);
      // …and every body an application answered with that the report kept.
      for (const step of scenario.steps ?? []) for (const side of [step.baseline, step.candidate]) {
        const body = side?.response?.body;
        if (body !== null && typeof body === 'object') out.push(body);
      }
    }
    if (report.identity) out.push(report.identity);
    out.push(report.summary);
  }
  return out;
}

/** Answers made for the purpose: every type of value under names that are and are not identifiers, times past and future. */
function madeAnswers(random) {
  const names = ['id', '_id', 'uuid', 'uid', 'owner_id', 'tag_ids', 'ownerId', 'tagIds', 'clientID', 'name', 'title', 'created_at', 'updatedAt', 'count', 'active', 'items', 'data', 'meta', 'identity', 'hidden'];
  const pick = (list) => list[Math.floor(random() * list.length)];
  const scalar = () => pick([
    () => Math.floor(random() * 1000),
    () => random() * 10,
    () => random() < 0.5,
    () => null,
    () => '',
    () => `text ${Math.floor(random() * 50)}`,
    () => `${Math.floor(random() * 4294967296).toString(16).padStart(8, '0')}-aaaa-4bbb-8ccc-${Math.floor(random() * 4294967296).toString(16).padStart(12, '0')}`,
    () => new Date(Date.UTC(2020 + Math.floor(random() * 6), Math.floor(random() * 12), 1 + Math.floor(random() * 28), Math.floor(random() * 24))).toISOString(),
    () => '2999-06-01T00:00:00Z',
    () => '2026-03-10',
  ])();
  const value = (depth) => {
    const how = random();
    if (depth > 3 || how < 0.5) return scalar();
    if (how < 0.75) return Array.from({ length: Math.floor(random() * 4) }, () => value(depth + 1));
    return Object.fromEntries(Array.from({ length: 1 + Math.floor(random() * 5) }, () => [pick(names), value(depth + 1)]));
  };
  return Array.from({ length: 600 }, () => (random() < 0.15 ? Array.from({ length: Math.floor(random() * 4) }, () => value(1)) : Object.fromEntries(Array.from({ length: 1 + Math.floor(random() * 6) }, () => [pick(names), value(1)]))));
}

test('every kind does to an answer exactly what the round 1 program did, on round 1\'s saved reports and on made answers', (t) => {
  const before = applyFaultAtRound1();
  if (!before) return t.skip(`revision ${ROUND_1_REVISION} is not in this clone's history`);
  const random = rng(20261129);
  const answers = [...savedAnswers(), ...madeAnswers(random)];
  assert.ok(answers.length > 1000, `${answers.length} answers`);
  const seen = Object.fromEntries(FAULT_KINDS.map((kind) => [kind, { applied: 0, nothing: 0 }]));
  let compared = 0;
  for (const answer of answers) {
    for (const kind of FAULT_KINDS) for (const leaf of [0, 1, Math.floor(random() * 1000)]) for (const status of [200, 201]) {
      const fault = { route: 'GET /x', kind, leaf };
      const expected = before(clone(fault), status, clone(answer));
      assert.deepEqual(applyFault(clone(fault), status, clone(answer)), expected, `${kind}, leaf ${leaf}, status ${status}, on ${JSON.stringify(answer).slice(0, 200)}`);
      seen[kind][expected ? 'applied' : 'nothing'] += 1;
      compared += 1;
    }
  }
  // Each kind was seen both to act and to find nothing to act on (a change of status always acts).
  for (const kind of FAULT_KINDS) {
    assert.ok(seen[kind].applied > 100, `${kind} was applied ${seen[kind].applied} times`);
    if (kind !== 'status_change') assert.ok(seen[kind].nothing > 20, `${kind} found nothing to act on ${seen[kind].nothing} times`);
  }
  assert.equal(compared, answers.length * FAULT_KINDS.length * 3 * 2);
});

test('the faults planted at and beside a rule do exactly what the round 1 program did', (t) => {
  const before = applyFaultAtRound1();
  if (!before) return t.skip(`revision ${ROUND_1_REVISION} is not in this clone's history`);
  const random = rng(7);
  const answers = [...savedAnswers().filter((_, i) => i % 3 === 0), ...madeAnswers(random)];
  let applied = 0;
  let nothing = 0;
  for (const answer of answers) {
    // Rules at the locations this very answer has, as the acceptance program plants them
    // (`plantedFaults`), and at one it has not.
    const locations = leaves(answer).slice(0, 6).map((at) => `$${at.map((key) => (typeof key === 'number' ? '[*]' : `.${key}`)).join('')}`);
    const rules = [...locations, '$.not.in.the.answer'].flatMap((location, i) => [{ kind: i % 2 ? 'unordered' : 'volatile', operation: 'GET /x', path: location }]);
    for (const fault of plantedFaults(rules, ['GET /x'])) {
      const expected = before(clone(fault), 200, clone(answer));
      assert.deepEqual(applyFault(clone(fault), 200, clone(answer)), expected, `${JSON.stringify(fault)} on ${JSON.stringify(answer).slice(0, 200)}`);
      if (expected) applied += 1; else nothing += 1;
    }
  }
  assert.ok(applied > 1000 && nothing > 500, `${applied} applied, ${nothing} with nothing to act on`);
});
