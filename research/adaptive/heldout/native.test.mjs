import assert from 'node:assert/strict';
import test from 'node:test';
import { compile } from './native.mjs';

const trial = { target: 'read', catalog: [
  { id: 'list', read: true, method: 'GET', status: 200, path: '/items',
    inputs: {}, outputs: { item: { path: '$.item' } } },
  { id: 'write', read: false, method: 'POST', status: 201, path: '/orders',
    body: { label: 'fixture' }, inputs: { item: { location: 'body' } }, outputs: { order: { path: '$.order' } } },
  { id: 'read', read: true, method: 'GET', status: 200, path: '/orders/{order}',
    inputs: { order: { location: 'path' } }, outputs: {} },
] };
const plan = { steps: [
  { operation: 'list', bindings: {} },
  { operation: 'write', bindings: { item: { step: 0, output: 'item' } } },
  { operation: 'read', bindings: { order: { step: 1, output: 'order' } } },
] };

function altered(change) {
  const proposal = structuredClone(plan);
  change(proposal.steps);
  return proposal;
}

test('requires explicit authorization for fixture writes', () => {
  assert.throws(() => compile(trial, plan, false), /outside the fixture scope/);
});

test('only accepts declared earlier outputs as binding values', () => {
  const bodyLiteral = altered((steps) => { steps[1].bindings.item = 'raw-fixture-value'; });
  const pathLiteral = altered((steps) => { steps[2].bindings.order.output = 'raw-fixture-value'; });
  const future = altered((steps) => { steps[1].bindings.item.step = 2; });
  const self = altered((steps) => { steps[2].bindings.order.step = 2; });
  for (const invalid of [bodyLiteral, pathLiteral, future, self]) {
    assert.throws(() => compile(trial, invalid, true), /declared earlier output/);
  }
});

test('only emits trusted methods, paths and payload templates', () => {
  const unknown = altered((steps) => { steps[0].operation = 'raw-fixture-path'; });
  assert.throws(() => compile(trial, unknown, true), /outside the fixture scope/);
  const extraPath = altered((steps) => { steps[2].path = 'raw-fixture-path'; });
  const workflow = compile(trial, extraPath, true);
  assert.doesNotMatch(JSON.stringify(workflow), /raw-fixture-path/);
  assert.equal(workflow.steps[2].request.path, '/fixture/read/orders/{{receipt_1_order}}');
  assert.deepEqual(workflow.steps[1].request.body, { label: 'fixture', item: '{{receipt_0_item}}' });
});
