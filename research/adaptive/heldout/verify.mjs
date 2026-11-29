import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import etcd from './etcd.mjs';
import memos from './memos.mjs';
import pocketbase from './pocketbase.mjs';
import { compile, digest, execute } from './native.mjs';
import { summarize } from './proof.mjs';

const { values } = parseArgs({ options: {
  binary: { type: 'string' }, evidence: { type: 'string' },
  'authorize-fixture-writes': { type: 'boolean' },
} });
if (!values.binary || !values.evidence || !values['authorize-fixture-writes']) {
  throw new Error('Set the pinned CLI, evidence file, and explicit fixture mutation authorization.');
}
const binary = path.resolve(values.binary);
const sha256 = createHash('sha256').update(await readFile(binary)).digest('hex');
assert.equal(sha256, '75b993342d766c24554cb18d084d244b48c61e0d503d66d74c60cf9e0e3e3fe2');
const evidence = JSON.parse(await readFile(values.evidence, 'utf8'));
assert.equal(evidence.schema, 'parity.real-world.v1');
assert.ok(evidence.ended, 'Expected completed evaluation evidence.');
assert.equal(evidence.engine.sha256, sha256);
const apps = { memos, pocketbase, etcd };
const substitutions = {
  memos: { step: 2, input: 'memo', reference: { step: 0, output: 'memoId' } },
  pocketbase: { step: 1, input: 'equipment_id', reference: { step: 0, output: 'archived_equipment_id' } },
  etcd: { step: 2, input: 'observedRevision', reference: { step: 1, output: 'creation' } },
};
const work = await mkdtemp('/private/tmp/parity-heldout-verification-');
const controls = {};
const recipes = {};

async function run(application, proposal, planted = false) {
  const { trial } = application;
  const phase = await execute({ binary, work, application, trial, proposal, planted, authorize: true });
  return summarize(phase, trial, proposal);
}

try {
  for (const [id, application] of Object.entries(apps)) {
    const { trial } = application;
    const { step, input, reference } = substitutions[id];
    const plan = structuredClone(trial.reference);
    plan.steps[step].bindings[input] = reference;
    const wrong = await run(application, plan);
    assert.deepEqual(wrong.covered, trial.requiredOps);
    assert.equal(wrong.businessVerified, false);
    controls[id] = { pairedOperations: wrong.covered.length, businessVerified: wrong.businessVerified,
      exit: wrong.exit, compared: wrong.compared };
  }

  for (const row of evidence.cases) {
    const application = apps[row.app];
    assert.ok(application);
    for (const [mode, arm] of Object.entries(row.arms)) {
      const recipe = arm.compiledRecipe ?? arm.businessDiagnosticRecipe;
      if (!recipe) continue;
      const { plan, sha256: recorded } = recipe;
      assert.equal(recorded, digest({ app: row.app, variant: row.variant, plan }));
      const key = digest({ app: row.app, plan });
      if (!recipes[key]) {
        const clean = await run(application, plan);
        const fault = await run(application, plan, true);
        assert.equal(clean.businessVerified, true);
        assert.equal(fault.exactFaultDiff, true);
        recipes[key] = { app: row.app, plan, workflow: compile(application.trial, plan, true),
          replays: { cleanExit: clean.exit, faultExit: fault.exit, exactFaultDiff: fault.exactFaultDiff },
          recoveredFrom: [] };
      }
      assert.equal(recipes[key].replays.cleanExit === 0, Boolean(arm.compiledRecipe));
      recipes[key].recoveredFrom.push({ mode, variant: row.variant, sha256: recorded });
    }
  }
  process.stdout.write(`${JSON.stringify({ controls, recipes }, null, 2)}\n`);
} finally {
  await rm(work, { recursive: true, force: true });
}
