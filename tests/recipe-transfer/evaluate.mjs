import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execute, readReport } from '../differential/lib/engine.mjs';
import { applications, start } from './native.mjs';

const [arm, executable, outDir, selected = applications.join(','), context] = process.argv.slice(2);
assert(
  ['incumbent', 'prior-recipe', 'replacement'].includes(arm) && executable && outDir,
  'usage: node tests/recipe-transfer/evaluate.mjs incumbent|prior-recipe|replacement BINARY OUTPUT_DIRECTORY [comma-separated apps] [native-schema]',
);
const bin = path.resolve(executable);
const dest = path.resolve(outDir);
const study = fileURLToPath(new URL('./', import.meta.url));
const sha = (v) => createHash('sha256').update(v).digest('hex');
const binary = sha(await readFile(bin));

await mkdir(dest, { recursive: true });

function verdict(outcome) {
  if (outcome.code === 0) return 'quiet';
  if (outcome.code === 1) return 'alert';
  if (outcome.code === 4) return 'inconclusive';
  return 'error';
}
function incumbentSignals(report, field, oracle) {
  const key = '$.' + field;
  const messages = [];
  for (const s of report?.scenarios ?? [])
    for (const step of s.steps ?? []) {
      if (step.phase === 'setup' || step.compared === false || step.baseline?.request?.method !== 'GET') continue;
      if (step.baseline.response?.status !== 200 || step.candidate?.response?.status !== 200) continue;
      const targetIds = ['baseline', 'candidate'].every((side) => {
        const id = oracle[side].id;
        if (id === undefined) return false;
        const address = new URL(step[side].request.url).pathname;
        return address.split('/').at(-1) === String(id);
      });
      if (!targetIds) continue;
      for (const d of step.differences ?? [])
        if (d.kind === 'value_changed' && d.path === key && !d.unsettled) messages.push(d.path);
    }
  return messages;
}
function replacementSignals(report, field, stage) {
  const normalize = (v) =>
    String(v)
      .replace(/^\$\.?/, '')
      .replace(/^\//, '')
      .replaceAll('/', '.')
      .replace(/\.(\d+)/g, '[$1]');
  return (report?.differences ?? [])
    .filter((d) => {
      const p = normalize(d.field ?? d.path ?? d.pointer);
      return d.step === stage && p === field;
    })
    .map((d) => d.field ?? d.path ?? d.pointer);
}
function compactTrace(app) {
  return app.log.map((r) => [r.method, r.path, r.status]);
}
async function runApp(name) {
  const work = await mkdtemp(path.join(tmpdir(), 'parity-recording-run-'));
  const native = [];
  const caseStart = performance.now();
  const recording = await readFile(path.join(study, 'recordings', name + '.har'));
  const protocol = sha(await readFile(path.join(study, name === 'graph' ? 'GRAPH-PROTOCOL.md' : 'PROTOCOL.md')));
  const doc = { name, arm, binary, protocol, har: sha(recording), cleanPairs: 20, eligibleFaults: 1, runs: [] };
  try {
    const base = await start(name);
    native.push(base);
    const candidate = await start(name);
    native.push(candidate);
    doc.eligibleFaults = base.faults.length;
    const config = {
      version: 1,
      environments: {
        baseline: { url: base.url, allow_mutations: true, headers: base.headers },
        candidate: { url: candidate.url, allow_mutations: true, headers: candidate.headers },
      },
      execution: { preflight: false, concurrency: 1, mutating_concurrency: 1, nondeterminism_check: 'off' },
      ...(arm === 'incumbent' ? { sources: [{ har: 'recording.har' }] } : {}),
    };
    await writeFile(path.join(work, 'parity.yaml'), JSON.stringify(config), { mode: 0o600 });
    await writeFile(path.join(work, 'recording.har'), recording);
    const recipe = path.join(work, 'workflow.recipe.json');
    if (arm !== 'incumbent') {
      await base.reset('baseline');
      const learnArgs = ['recipe', 'learn', '--recording', 'recording.har', '--recipe', recipe];
      if (context) {
        assert(context === 'native-schema' && name === 'graph');
        const schema = await readFile(path.join(study, 'recordings', 'graph.collections.json'));
        await writeFile(path.join(work, 'collections.json'), schema);
        doc.context = sha(schema);
        learnArgs.push('--context', 'collections.json');
      }
      const result = await execute(bin, learnArgs, work);
      doc.learning = {
        code: result.code,
        ms: result.ms,
        stdout: result.stdout.trim(),
        stderr: result.stderr.trim(),
        trace: compactTrace(base),
        candidateCalls: candidate.log.length,
        oracle: await base.oracle(),
      };
      assert.equal(candidate.log.length, 0, 'learning contacted candidate');
      if (result.code !== 0) return doc;
      doc.learning.fabricatedProof = !doc.learning.oracle.workflow;
      doc.recipe = sha(await readFile(recipe));
    }
    for (let trial = 0; trial < 20 + base.faults.length; trial++) {
      const fault = base.faults[trial - 20];
      await base.reset('baseline');
      await candidate.reset('candidate', fault);
      const result = await execute(
        bin,
        arm === 'incumbent' ? ['compare', '-q'] : ['recipe', 'compare', '--recipe', recipe, '--json'],
        work,
      );
      const oracle = { baseline: await base.oracle(), candidate: await candidate.oracle() };
      const report =
        arm === 'incumbent'
          ? readReport(work).report
          : (() => {
              try {
                return JSON.parse(result.stdout);
              } catch {
                return null;
              }
            })();
      const signals =
        arm === 'incumbent'
          ? incumbentSignals(report, fault ?? base.field, oracle)
          : replacementSignals(report, fault ?? base.field, base.stageCount);
      const evidence = {
        trial,
        mode: fault ? 'fault' : 'clean',
        ...(fault ? { fault } : {}),
        exit: result.code,
        verdict: verdict(result),
        ms: result.ms,
        oracle,
        signals,
        engineOutcome: report?.outcome ?? report?.scenarios?.map((s) => s.outcome) ?? null,
        traces: { baseline: compactTrace(base), candidate: compactTrace(candidate) },
      };
      if (arm === 'replacement' || !report) {
        if (trial === 0 || fault) evidence.output = report || (result.stdout + result.stderr).slice(0, 2000);
      }
      doc.runs.push(evidence);
    }
    const clean = doc.runs.filter((r) => r.mode === 'clean');
    const faults = doc.runs.filter((r) => r.mode === 'fault');
    const verified = (r) => r.oracle.baseline.workflow && r.oracle.candidate.workflow;
    const allocationMatches = (r) => r.oracle.baseline.recordedAllocation && r.oracle.candidate.recordedAllocation;
    const qualifies = (f) =>
      clean.every((r) => r.exit === 0 && verified(r)) &&
      f.exit === 1 &&
      f.oracle.baseline.workflow &&
      f.oracle.candidate.damaged &&
      f.signals.length > 0;
    doc.summary = {
      cleanPairs: clean.length,
      verifiedClean: clean.filter(verified).length,
      eligibleStagesPerClean: base.stageCount,
      pairedStagesOnFirstClean: Math.min(
        clean[0].oracle.baseline.successfulStages,
        clean[0].oracle.candidate.successfulStages,
      ),
      verifiedPairedStages: clean.reduce(
        (n, r) => n + Math.min(r.oracle.baseline.successfulStages, r.oracle.candidate.successfulStages),
        0,
      ),
      eligiblePairedStages: clean.length * base.stageCount,
      verifiedCleanWithRecordedAllocation: clean.filter((r) => verified(r) && allocationMatches(r)).length,
      qualifiedDetectionsWithRecordedAllocation: faults.filter(
        (f) => qualifies(f) && allocationMatches(f) && clean.every(allocationMatches),
      ).length,
      cleanAlerts: clean.filter((r) => r.exit === 1).length,
      cleanInconclusive: clean.filter((r) => r.exit === 4).length,
      greenWithoutWorkflow: clean.filter((r) => r.exit === 0 && !verified(r)).length,
      cleanErrors: clean.filter((r) => r.verdict === 'error').length,
      faultGreenDespiteDamage: faults.filter((r) => r.exit === 0 && r.oracle.candidate.damaged).length,
      cleanVerdictPatterns: new Set(clean.map((r) => JSON.stringify([r.exit, r.engineOutcome]))).size,
      incorrectWriteBindings: clean.reduce(
        (n, r) => n + r.oracle.baseline.bindingErrors + r.oracle.candidate.bindingErrors,
        0,
      ),
      faultApplied: faults.reduce((n, r) => n + r.oracle.candidate.applied, 0),
      qualifiedDetections: faults.filter(qualifies).length,
    };
    doc.summary.qualified = doc.summary.qualifiedDetections === faults.length;
    return doc;
  } finally {
    doc.wallMs = Math.round(performance.now() - caseStart);
    await Promise.all(native.map((s) => s.close()));
    await rm(work, { recursive: true, force: true });
  }
}
for (const name of selected.split(',')) {
  assert([...applications, 'graph'].includes(name), name);
  const result = await runApp(name);
  assert.equal(sha(await readFile(bin)), binary);
  await writeFile(path.join(dest, arm + '-' + name + '.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(name, JSON.stringify(result.summary ?? result.learning));
}
