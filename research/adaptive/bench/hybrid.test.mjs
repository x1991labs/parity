import assert from 'node:assert/strict';
import test from 'node:test';
import { chooseBindingWithModel, runHybrid } from './hybrid.mjs';

const slot = (title) => ({ title });
const root = { id: 'discover', method: 'GET', title: 'List storage bins', inputs: {}, outputs: { id: slot('Bin reference') } };
const write = {
  id: 'reserve', method: 'POST', title: 'Reserve capacity', inputs: { bin: slot('Bin reference') },
  outputs: { reference: slot('Reservation reference') },
};
const goal = { id: 'read', method: 'GET', title: 'Read the reservation', inputs: { id: slot('Reservation reference') }, outputs: {} };
const modelFailure = () => assert.fail('The model should not be invoked.');

function response(steps, issued, { frozen = null, failedAt = steps.length } = {}) {
  return { result: {
    observations: steps.map(({ operation }, step) => ({
      step, operation, status: step < failedAt ? 200 : null, outputs: issued[operation] ?? [],
    })),
    operations: steps.slice(0, failedAt).map(({ operation }) => operation),
    frozen,
  } };
}

test('reorders the catalog structurally and returns the verifier result without a model call', async () => {
  const verified = { sha256: 'engine-proof' };
  const result = await runHybrid({
    catalog: [goal, write, root], target: 'read', chooseBinding: modelFailure,
    probe: ({ steps }) => {
      assert.deepEqual(steps, [
        { operation: 'discover', bindings: {} },
        { operation: 'reserve', bindings: { bin: { step: 0, output: 'id' } } },
        { operation: 'read', bindings: { id: { step: 1, output: 'reference' } } },
      ]);
      return response(steps, { discover: ['id'], reserve: ['reference'] }, { frozen: verified });
    },
  });
  assert.equal(result.selected, verified);
  assert.equal(result.probes.length, 1);
  assert.equal(result.inference_calls, 0);
  assert.equal(result.escalation.reason, 'verified_structural_goal');
  assert.deepEqual(result.coverage, ['discover', 'read', 'reserve']);
});

test('repairs a missing optional output with observed structural evidence before using AI', async () => {
  const catalog = [{ ...root, outputs: { dormant: slot('Bin reference'), active: slot('Bin reference') } }, write, goal];
  const result = await runHybrid({
    catalog, chooseBinding: modelFailure,
    probe: ({ steps }) => {
      const repaired = steps[1]?.bindings.bin?.output === 'active';
      return response(steps, { discover: ['active'], reserve: ['reference'] },
        repaired ? { frozen: { sha256: 'repaired-proof' } } : { failedAt: 1 });
    },
  });
  assert.equal(result.selected.sha256, 'repaired-proof');
  assert.equal(result.inference_calls, 0);
  assert.equal(result.probes.length, 2);
  assert.deepEqual(result.attempts.map(({ proposal }) => proposal.steps[1].bindings.bin.output), ['dormant', 'active']);
});

test('escalates only the observed unmapped binding and executes the bounded selection once', async () => {
  const catalog = [{
    ...root, path: '/raw-fixture-path', outputs: { id: { title: 'Shelf identifier', path: '$.private_pointer' } },
  }, write, goal];
  const result = await runHybrid({
    catalog,
    chooseBinding: (request) => {
      assert.deepEqual(request, {
        operation: 'Reserve capacity', input: 'Bin reference',
        candidates: [{ index: 0, producer: 'List storage bins', title: 'Shelf identifier' }],
      });
      return { candidate: 0, usage: { input_tokens: 15, output_tokens: 3 }, elapsed_ms: 20, model: 'fake-model' };
    },
    probe: ({ steps }) => {
      const frozen = steps.length === 3 ? { sha256: 'verified-selection' } : null;
      return response(steps, { discover: ['id', 'unlisted_raw_value'], reserve: ['reference'] }, { frozen });
    },
  });
  assert.equal(result.selected.sha256, 'verified-selection');
  assert.deepEqual(result.attempts.map(({ source }) => source), ['structural', 'model_binding']);
  assert.equal(result.inference_calls, 1);
  assert.deepEqual(result.escalation.usage, { input_tokens: 15, output_tokens: 3 });
  assert.deepEqual(result.attempts[1].proposal.steps[1].bindings, { bin: { step: 0, output: 'id' } });
});

test('a 2xx trace without provenance evidence does not trigger a binding recommendation or select a recipe', async () => {
  const result = await runHybrid({
    catalog: [root, write, goal], chooseBinding: modelFailure,
    probe: ({ steps }) => response(steps, { discover: ['id'], reserve: ['reference'] }),
  });
  assert.equal(result.selected, null);
  assert.equal(result.inference_calls, 0);
  assert.equal(result.probes.length, 1);
  assert.equal(result.escalation.reason, 'no_binding_evidence');
});

test('preserves the total probe budget before considering an escalation', async () => {
  const result = await runHybrid({
    catalog: [root, { ...write, inputs: { bin: slot('Shelf key') } }, goal], maxProbes: 1, chooseBinding: modelFailure,
    probe: ({ steps }) => response(steps, { discover: ['id'] }),
  });
  assert.equal(result.probes.length, 1);
  assert.equal(result.selected, null);
  assert.equal(result.escalation.reason, 'probe_budget_exhausted');
});

test('rejects an invalid model selection without persisting the raw answer', async () => {
  const result = await runHybrid({
    catalog: [root, { ...write, inputs: { bin: slot('Shelf key') } }, goal],
    chooseBinding: () => ({ candidate: 'raw-model-answer', usage: { input_tokens: 4, private: 'raw-model-answer' } }),
    probe: ({ steps }) => response(steps, { discover: ['id'] }),
  });
  assert.equal(result.probes.length, 1);
  assert.equal(result.inference_calls, 1);
  assert.equal(result.escalation.reason, 'invalid_selection');
  assert.equal(result.escalation.candidate, null);
  assert.equal(JSON.stringify(result).includes('raw-model-answer'), false);
});

test('the targeted adapter makes one request using only planning labels and keeps token usage', async () => {
  let calls = 0;
  const result = await chooseBindingWithModel({
    operation: 'Reserve capacity', input: 'Bin reference',
    candidates: [
      { index: 0, producer: 'List storage bins', title: 'Shelf identifier', value: 'raw-value-canary' },
      { index: 1, producer: 'List reservations', title: 'Reservation identifier' },
    ],
    token: 'credential-canary',
  }, '/private/tmp', (request) => {
    calls++;
    assert.equal(request.catalog.length, 2);
    assert.equal(request.catalog[0].outputs.option_0.title, 'Shelf identifier from List storage bins');
    assert.equal(request.catalog[1].inputs.required_reference.title, 'Bin reference');
    assert.equal(JSON.stringify(request).includes('raw-value-canary'), false);
    assert.equal(JSON.stringify(request).includes('credential-canary'), false);
    return {
      proposal: { steps: [
        { operation: 'list_binding_options', bindings: {} },
        { operation: 'read_binding_choice', bindings: { required_reference: { step: 0, output: 'option_0' } } },
      ] },
      usage: { input_tokens: 41, cached_input_tokens: 11, output_tokens: 7 }, elapsed_ms: 30, model: 'mock-model',
    };
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, {
    candidate: 0, usage: { input_tokens: 41, cached_input_tokens: 11, output_tokens: 7 }, elapsed_ms: 30, model: 'mock-model',
  });
});

test('the targeted adapter accepts abstention and discards plans outside the numbered choices', async () => {
  const decision = {
    operation: 'Reserve capacity', input: 'Bin reference',
    candidates: [{ index: 0, producer: 'List storage bins', title: 'Shelf identifier' }],
  };
  const first = { operation: 'list_binding_options', bindings: {} };
  const unlistedChoice = { operation: 'read_binding_choice', bindings: { required_reference: { step: 0, output: 'option_1' } } };
  for (const steps of [[first], [first, unlistedChoice]]) {
    const result = await chooseBindingWithModel(decision, undefined, () => ({
      proposal: { steps }, usage: { input_tokens: 9, output_tokens: 4 },
    }));
    assert.equal(result.candidate, null);
    assert.deepEqual(result.usage, { input_tokens: 9, output_tokens: 4 });
  }
});
