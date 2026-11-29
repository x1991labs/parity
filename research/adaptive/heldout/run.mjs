import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadavg } from 'node:os';
import { propose } from '../bench/model.mjs';
import { chooseBindingWithModel, runHybrid } from '../bench/hybrid.mjs';
import { digest, execute, openapi } from './native.mjs';
import { summarize } from './proof.mjs';
import { projectedSpec, publicCatalog, structural, variants } from './catalog.mjs';
import etcd from './etcd.mjs';
import memos from './memos.mjs';
import pocketbase from './pocketbase.mjs';

const apps = [memos, pocketbase, etcd];
const modes = ['deterministic', 'llm-static', 'llm-adaptive', 'structural-feedback', 'hybrid'];
const { values } = parseArgs({ options: {
  binary: { type: 'string' }, out: { type: 'string' }, only: { type: 'string' },
  'authorize-fixture-writes': { type: 'boolean' }, 'qualify-only': { type: 'boolean' },
} });
if (!values.binary || !values.out || !values['authorize-fixture-writes']) {
  throw new Error('Set the pinned CLI, output, and explicit fixture mutation authorization.');
}
const binary = path.resolve(values.binary);
const out = path.resolve(values.out);
const chosen = values.only ? values.only.split(',') : apps.map((app) => app.id);
if (chosen.some((id) => !apps.some((app) => app.id === id)) || chosen.length !== new Set(chosen).size) {
  throw new Error('Invalid application selection.');
}
const sha256 = createHash('sha256').update(await readFile(binary)).digest('hex');
if (sha256 !== '75b993342d766c24554cb18d084d244b48c61e0d503d66d74c60cf9e0e3e3fe2') {
  throw new Error('This study uses the frozen b0c329e native engine binary.');
}
const workspace = await mkdtemp('/private/tmp/parity-heldout-run-');
const raw = { schema: 'parity.real-world.v1', started: new Date().toISOString(), load_start: loadavg(),
  engine: { name: 'Parity', revision: 'b0c329e', sha256 }, cases: [], qualifications: {} };

async function save() {
  const temp = `${out}.${process.pid}.partial`;
  await writeFile(temp, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, out);
}

async function physical(application, options) {
  const trial = application.trial;
  const phase = await execute({ binary, work: workspace, application, trial, authorize: true, ...options });
  return summarize(phase, trial, options.proposal);
}

async function measure(application, variant, mode) {
  const trial = application.trial;
  const catalog = publicCatalog(trial.catalog, variant);
  const inference = [];
  const phases = [];
  const probes = [];
  let chosenRecipe = null;
  let escalation = null;
  const started = performance.now();

  async function probe(plan) {
    const observed = await physical(application, { proposal: plan });
    phases.push(observed);
    probes.push({ plan, ...observed });
    const recipe = observed.businessVerified ? {
      plan, sha256: digest({ app: application.id, variant, plan }),
    } : null;
    if (recipe && !chosenRecipe) chosenRecipe = recipe;
    return { result: { operations: observed.covered, observations: observed.observations, frozen: recipe } };
  }

  async function ask(previous, observations) {
    const result = await propose({ catalog, previous, observations, cwd: workspace });
    inference.push(result);
    return result.proposal;
  }

  let clean = null;
  let repeat = null;
  let fault = null;
  try {
    if (mode === 'deterministic') {
      const spec = openapi(projectedSpec(trial.catalog, catalog));
      clean = await physical(application, { spec });
      repeat = await physical(application, { spec });
      fault = await physical(application, { spec, planted: true });
      phases.push(clean, repeat, fault);
    } else if (mode === 'hybrid') {
      const result = await runHybrid({ catalog, target: trial.target, probe, chooseBinding: async (options) => {
        const selection = await chooseBindingWithModel(options, workspace);
        inference.push(selection);
        return selection;
      } });
      escalation = result.escalation;
    } else if (mode === 'structural-feedback') {
      const first = structural(catalog);
      if (first.steps.length) {
        const observed = await probe(first);
        const second = structural(catalog, observed.result.observations);
        if (second.steps.length && digest(second) !== digest(first)) await probe(second);
      }
    } else if (mode === 'llm-static') {
      const first = await ask(null, null);
      const second = await ask(first, null);
      await probe(first);
      await probe(second);
    } else {
      const first = await ask(null, null);
      const observed = await probe(first);
      const second = await ask(first, observed.result.observations);
      await probe(second);
    }
    if (chosenRecipe) {
      const proposal = chosenRecipe.plan;
      clean = await physical(application, { proposal });
      repeat = await physical(application, { proposal });
      fault = await physical(application, { proposal, planted: true });
      phases.push(clean, repeat, fault);
    }
  } catch (e) {
    return { error: e.message, inference, probes, wallMs: Math.round(performance.now() - started) };
  }

  const businessVerified = Boolean(clean?.businessVerified && repeat?.businessVerified);
  const comparisonQualified = businessVerified && clean.exit === 0 && repeat.exit === 0;
  return {
    mode, coverage: mode === 'deterministic' ? clean.covered : [...new Set(probes.flatMap((phase) => phase.covered))].sort(),
    businessVerified, comparisonQualified,
    detected: Boolean(comparisonQualified && fault?.faultReached && fault.exactFaultDiff),
    faultReached: Boolean(fault?.faultReached), rawFaultDetected: Boolean(fault?.exactFaultDiff),
    cleanFalsePositive: Boolean(clean?.exit === 1 || repeat?.exit === 1),
    probes, clean, repeat, fault, escalation, inference,
    inferenceCalls: inference.length,
    tokens: inference.reduce((sum, call) => sum + (call.usage?.input_tokens ?? 0) + (call.usage?.output_tokens ?? 0), 0),
    wallMs: Math.round(performance.now() - started),
    startupMs: phases.reduce((sum, phase) => sum + phase.startupMs, 0),
    engineMs: phases.reduce((sum, phase) => sum + phase.engineMs, 0),
    requests: phases.reduce((sum, phase) => sum + phase.requests, 0),
    compiledRecipe: comparisonQualified ? chosenRecipe : null,
    businessDiagnosticRecipe: businessVerified && !comparisonQualified ? chosenRecipe : null,
    infra: phases.some((phase) => phase.infra),
  };
}

try {
  for (const app of apps.filter((item) => chosen.includes(item.id))) {
    try {
      const options = { proposal: app.trial.reference };
      const clean = await physical(app, options);
      const repeat = await physical(app, options);
      const fault = await physical(app, { ...options, planted: true });
      raw.qualifications[app.id] = { version: app.version, source: app.source, sha256: app.sha256,
        clean, repeat, fault, qualified: clean.businessVerified && repeat.businessVerified && fault.faultReached && fault.exactFaultDiff };
    } catch (error) {
      raw.qualifications[app.id] = { qualified: false, error: error.message };
    }
    process.stderr.write(`${app.id} reference ${raw.qualifications[app.id].qualified ? 'qualified' : 'unqualified'}\n`);
    await save();
  }
  if (!values['qualify-only']) {
    for (const variant of variants) for (const app of apps.filter((item) => chosen.includes(item.id))) {
      const row = { app: app.id, variant, eligibleOperations: app.trial.requiredOps.length, arms: {} };
      raw.cases.push(row);
      const rotation = (variants.indexOf(variant) + apps.indexOf(app)) % modes.length;
      const order = [...modes.slice(rotation), ...modes.slice(0, rotation)];
      for (const mode of order) {
        row.arms[mode] = raw.qualifications[app.id].qualified ? await measure(app, variant, mode) : { unmeasured: true };
        const arm = row.arms[mode];
        process.stderr.write(`${app.id} ${variant} ${mode} ${arm.error ?? (arm.businessVerified ? 'proved' : 'unproved')}\n`);
        await save();
      }
    }
  }
  raw.ended = new Date().toISOString();
  raw.load_end = loadavg();
  await save();
} finally {
  await rm(workspace, { recursive: true, force: true });
}
