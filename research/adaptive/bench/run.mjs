import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { propose } from './model.mjs';

const { values } = parseArgs({ options: {
  binary: { type: 'string' },
  out: { type: 'string' },
  recorded: { type: 'string' },
  cases: { type: 'string' },
  'authorize-fixture-writes': { type: 'boolean' },
} });
if (!values.binary || !values.out || !values['authorize-fixture-writes']) {
  throw new Error('Supply --binary, --out, and --authorize-fixture-writes for the isolated applications.');
}

const binary = path.resolve(values.binary);
const out = path.resolve(values.out);
const scratch = await mkdtemp(path.join(os.tmpdir(), 'parity-adaptive-model-'));
const candidates = values.cases ? values.cases.split(',') : ['orders:8', 'orders:9', 'projects:8', 'projects:9', 'billing:8', 'billing:9'];
const cases = candidates.map((id) => {
  const [family, seed, ...extra] = id.split(':');
  if (extra.length || !['orders', 'projects', 'billing'].includes(family) || !/^\d{1,8}$/.test(seed ?? '')) {
    throw new Error(`Invalid isolated case ${id}.`);
  }
  return { id, family, seed: Number(seed) };
});
if (new Set(candidates).size !== candidates.length) throw new Error('Case identifiers must be distinct.');

const recorded = values.recorded ? JSON.parse(await readFile(path.resolve(values.recorded), 'utf8')) : null;
const modes = ['deterministic', 'llm-static', 'llm-adaptive', 'structural-feedback'];
const evidence = { version: 'parity.adaptive.benchmark/v1', started: new Date().toISOString(), load_start: os.loadavg(), cases: [] };
await mkdir(path.dirname(out), { recursive: true });

function call(caseInfo, action, extra = {}) {
  const input = JSON.stringify({ family: caseInfo.family, seed: caseInfo.seed, action, authorize_fixture_writes: true, ...extra });
  return new Promise((resolve, reject) => {
    const subprocess = execFile(binary, [], {
      maxBuffer: 1024 * 1024,
      timeout: 8_000,
      cwd: scratch,
      env: { PATH: process.env.PATH ?? '' },
    }, (error, stdout) => {
      if (error) return reject(new Error('The Rust experiment did not return an observation.'));
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error('Invalid observation from the Rust experiment.'));
      }
    });
    subprocess.stdin.on('error', reject);
    subprocess.stdin.end(input);
  });
}

async function save() {
  const pending = `${out}.pending-${process.pid}`;
  await writeFile(pending, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
  await rename(pending, out);
}

function structuralPlan(catalog, observations) {
  const steps = [];
  const planned = [];
  for (const op of catalog) {
    const bindings = {};
    for (const [input, { title }] of Object.entries(op.inputs)) {
      const known = [];
      const uncertain = [];
      for (const [step, producer] of planned.entries()) {
        for (const [output, descriptor] of Object.entries(producer.outputs)) {
          if (descriptor.title !== title) continue;
          if (observations?.[step]?.outputs.includes(output)) known.push({ step, output });
          else uncertain.push({ step, output });
        }
      }
      const reference = known[0] ?? uncertain[0];
      if (reference) bindings[input] = reference;
    }
    steps.push({ operation: op.id, bindings });
    planned.push(op);
  }
  return { steps };
}

function totalUsage(entries) {
  const totals = {};
  for (const entry of entries) {
    for (const [key, amount] of Object.entries(entry.usage ?? {})) {
      if (typeof amount === 'number') totals[key] = (totals[key] ?? 0) + amount;
    }
  }
  return totals;
}

async function runCase(caseInfo, mode, catalog, row) {
  if (mode === 'deterministic') {
    const measured = await call(caseInfo, 'deterministic');
    return { ...measured, coverage: measured.result?.clean.operations ?? [], inference_calls: 0, inference_usage: {}, manual_configuration_steps: 0 };
  }

  const attempts = [];
  const probes = [];
  const model = mode !== 'structural-feedback';
  const adaptive = mode !== 'llm-static';
  const makeProposal = async (previous, observations) => {
    const index = attempts.length;
    const input = { catalog, previous, observations, cwd: scratch };
    const replay = recorded?.cases.find(({ id }) => id === caseInfo.id)?.arms?.[mode]?.attempts?.[index];
    if (recorded && model && !replay) throw new Error('A recorded model response is missing.');
    const result = model ? (replay ?? await propose(input)) : { proposal: structuralPlan(catalog, observations), elapsed_ms: 0, usage: {} };
    attempts.push(result);
    row.arms[mode] = { attempts: [...attempts], probes: [...probes], status: 'in_progress' };
    await save();
    return result.proposal;
  };

  const probe = async (proposal) => {
    const observed = await call(caseInfo, 'probe', { proposal });
    probes.push(observed);
    return observed.result;
  };

  const first = await makeProposal(null, null);
  if (adaptive) {
    const firstProbe = await probe(first);
    // Both LLM arms allocate two inference turns. The augmented input is the only
    // difference between their second prompts.
    const second = await makeProposal(first, firstProbe?.observations ?? []);
    await probe(second);
  } else {
    const second = await makeProposal(first, null);
    await probe(first);
    await probe(second);
  }

  const accepted = probes.flatMap(({ result }) => result?.frozen ? [result.frozen] : []);
  const best = accepted.sort((a, b) => b.recipe.proposal.steps.length - a.recipe.proposal.steps.length || a.sha256.localeCompare(b.sha256))[0];
  const replay = best ? await call(caseInfo, 'replay', { frozen: best }) : null;
  const covered = new Set(probes.flatMap(({ result }) => result?.operations ?? []));
  return {
    status: 'complete',
    attempts,
    probes,
    selected: best?.sha256 ?? null,
    replay,
    coverage: [...covered].sort(),
    wrong_bindings_during_exploration: probes.reduce((total, { result }) => total + (result?.wrong_bindings ?? 0), 0),
    rejected_references_during_exploration: probes.reduce((total, { result }) => total + (result?.rejected_references ?? 0), 0),
    exploration_requests: probes.reduce((total, { result }) => total + (result?.requests ?? 0), 0),
    inference_calls: model ? attempts.length : 0,
    inference_usage: totalUsage(attempts),
    inference_elapsed_ms: attempts.reduce((total, item) => total + item.elapsed_ms, 0),
    manual_configuration_steps: 0,
  };
}

for (const caseInfo of cases) {
  const catalog = (await call(caseInfo, 'catalog')).result;
  if (!Array.isArray(catalog)) throw new Error('Could not load the isolated fixture catalog.');
  const row = { ...caseInfo, eligible_operations: catalog.length, arms: {} };
  evidence.cases.push(row);
  // Alternate the order of the model arms. Each gets its own fixture and cold conversation.
  const order = caseInfo.seed % 2 === 0 ? modes : [modes[0], modes[2], modes[1], modes[3]];
  for (const mode of order) {
    if (values.recorded && !recorded.cases.find(({ id }) => id === caseInfo.id)?.arms?.[mode]) {
      throw new Error('The replay input is missing an arm.');
    }
    const started = performance.now();
    try {
      row.arms[mode] = {
        ...(await runCase(caseInfo, mode, catalog, row)),
        elapsed_ms: Math.round(performance.now() - started),
      };
    } catch (error) {
      row.arms[mode] = { ...row.arms[mode], error: error.message, status: 'failed' };
    }
    await save();
    const result = row.arms[mode];
    process.stderr.write(`${caseInfo.id} ${mode} ${result.error ? 'error' : `${result.coverage.length}/${catalog.length} covered`}\n`);
  }
}

evidence.ended = new Date().toISOString();
evidence.load_end = os.loadavg();
evidence.replayed_model_responses = Boolean(recorded);
evidence.totals = Object.fromEntries(modes.map((mode) => {
  const arms = evidence.cases.map((row) => row.arms[mode]);
  const measurements = arms.map((arm) => arm.replay?.result ?? arm.result);
  const scored = measurements.filter(Boolean);
  return [mode, {
    operation_coverage: arms.reduce((total, arm) => total + (arm.coverage?.length ?? 0), 0),
    eligible_operations: evidence.cases.reduce((total, row) => total + row.eligible_operations, 0),
    replay_operation_coverage: scored.reduce((total, result) => total + result.clean.operations.length, 0),
    valid_workflows: scored.filter((result) => result.valid_workflow).length,
    detected_regressions: scored.filter((result) => result.regression_detected).length,
    faults_reached: scored.filter((result) => result.fault.fault_reached).length,
    concealed_regressions: scored.filter((result) => result.fault.fault_reached && result.fault.exit_code === 0 && !result.regression_detected).length,
    wrong_bindings: arms.reduce((total, arm) => total + (arm.wrong_bindings_during_exploration ?? arm.result?.clean.wrong_bindings ?? 0), 0),
    rejected_references: arms.reduce((total, arm) => total + (arm.rejected_references_during_exploration ?? arm.result?.clean.rejected_references ?? 0), 0),
    clean_false_positive_cases: scored.filter((result) => result.clean.changed > 0).length,
    reproducible_replays: scored.filter((result) => result.replay_reproducible).length,
    cases: evidence.cases.length,
    evidence_errors: arms.filter((arm) => arm.status === 'failed' || arm.error || arm.replay?.error || arm.probes?.some((probe) => probe.error)).length,
    inference_calls: arms.reduce((total, arm) => total + (arm.inference_calls ?? 0), 0),
    inference_usage: totalUsage(arms.map((arm) => ({ usage: arm.inference_usage }))),
    inference_elapsed_ms: arms.reduce((total, arm) => total + (arm.inference_elapsed_ms ?? 0), 0),
    execution_us: arms.reduce((total, arm) => total + (arm.elapsed_us ?? 0) + (arm.replay?.elapsed_us ?? 0) +
      (arm.probes ?? []).reduce((sum, probe) => sum + (probe.elapsed_us ?? 0), 0), 0),
    elapsed_ms: arms.reduce((total, arm) => total + (arm.elapsed_ms ?? 0), 0),
    manual_configuration_steps: 0,
  }];
}));
await save();
console.log(JSON.stringify(evidence.totals, null, 2));
if (Object.values(evidence.totals).some((row) => row.evidence_errors)) process.exitCode = 2;
