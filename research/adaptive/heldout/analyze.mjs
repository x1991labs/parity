import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const [evidencePath, ...extra] = process.argv.slice(2);
if (!evidencePath || extra.length) throw new Error('Usage: node analyze.mjs /absolute/path/to/live.json');
const evidence = await readFile(evidencePath, 'utf8');
const study = JSON.parse(evidence);

const modes = ['deterministic', 'llm-static', 'llm-adaptive', 'structural-feedback', 'hybrid'];
const variants = ['supplied', 'sparse', 'misleading'];
const applications = { memos: 3, pocketbase: 4, etcd: 4 };
const knownWrongBindings = {
  memos: { stage: 'getMemo', slot: 'memo', producer: 'createMemo' },
  pocketbase: { stage: 'checkout_create', slot: 'equipment_id', producer: 'equipment_list', output: 'archived_equipment_id' },
  etcd: { stage: 'conditionalFulfillment', slot: 'observedRevision', producer: 'readOrderRevision', output: 'creation' },
};
const hasResult = (arm) => !arm.error && !arm.unmeasured;
const count = (items, predicate) => items.filter(predicate).length;
const sum = (items, measure) => items.reduce((total, item) => total + (measure(item) ?? 0), 0);
const group = (items) => Object.fromEntries([...new Set(items)].sort().map((value) =>
  [value, count(items, (item) => item === value)]));
const unique = (items) => [...new Set(items)];
const asPercent = (value) => value === null ? null : Math.round(value * 10_000) / 100;
const reduction = (hybrid, adaptive) => adaptive ? (adaptive - hybrid) / adaptive : null;

if (study.schema !== 'parity.real-world.v1' || !study.ended || !Array.isArray(study.cases) ||
    study.cases.length !== Object.keys(applications).length * variants.length) {
  throw new Error('Expected the completed nine-cell held-out evidence.');
}
for (const [app, eligible] of Object.entries(applications)) {
  for (const variant of variants) {
    const [row, duplicate] = study.cases.filter((item) => item.app === app && item.variant === variant);
    if (!row || duplicate || row.eligibleOperations !== eligible ||
        modes.some((mode) => !Object.hasOwn(row.arms ?? {}, mode))) {
      throw new Error(`Incomplete fixed evidence cell for ${app}/${variant}.`);
    }
  }
}

function tokenUse(inference) {
  const input = sum(inference, (item) => item.usage?.input_tokens);
  const cachedInput = sum(inference, (item) => item.usage?.cached_input_tokens);
  const output = sum(inference, (item) => item.usage?.output_tokens);
  return { input, cachedInput, uncachedInput: input - cachedInput, output, meteredTotal: input + output };
}

function compareReady(app) {
  const q = study.qualifications[app];
  return Boolean(q?.qualified && q.clean?.businessVerified && q.repeat?.businessVerified &&
    q.clean.exit === 0 && q.repeat.exit === 0 && q.fault?.faultReached && q.fault?.exactFaultDiff);
}

function metrics(rows, mode) {
  const arms = rows.map((row) => row.arms[mode]);
  const recorded = arms.filter(hasResult);
  const probes = arms.flatMap((arm) => arm.probes ?? []);
  const inference = arms.flatMap((arm) => arm.inference ?? []);
  const escalations = arms.flatMap((arm) => arm.escalation ? [arm.escalation] : []);
  const successfulWorkflows = count(recorded, (arm) => arm.businessVerified);
  const qualifiedWorkflows = count(recorded, (arm) => arm.comparisonQualified);
  const declaredCoverage = sum(recorded, (arm) => arm.coverage.length);
  return {
    cases: {
      planned: rows.length, measured: arms.length - count(arms, (arm) => arm.unmeasured),
      results: recorded.length, unmeasured: count(arms, (arm) => arm.unmeasured),
      errorCases: count(arms, (arm) => arm.error),
      errors: group(arms.flatMap((arm) => arm.error ? [arm.error] : [])),
      recordedInfrastructureIssue: count(arms, (arm) =>
        arm.infra || arm.probes?.some((probe) => probe.infra)),
    },
    coverage: {
      successfulOperationStages: declaredCoverage, eligibleOperationStages: sum(rows, (row) => row.eligibleOperations),
      partialStagesFromErroredCases: sum(arms.filter((arm) => arm.error), (arm) =>
        unique((arm.probes ?? []).flatMap((probe) => probe.covered)).length),
      fullStatusCasesWithoutWorkflowProof: count(rows, ({ arms: entries, eligibleOperations }) =>
        hasResult(entries[mode]) && entries[mode].coverage.length === eligibleOperations && !entries[mode].businessVerified),
      successfulWorkflows, qualifiedWorkflows, businessOnlyWorkflows: successfulWorkflows - qualifiedWorkflows,
    },
    controls: {
      planned: rows.length, cleanComparatorEligible: count(rows, (row) => compareReady(row.app)),
      replayRecorded: count(recorded, (arm) => arm.fault),
      reachedVerifiedReadback: count(recorded, (arm) => arm.faultReached),
      notReachedInResults: count(recorded, (arm) => !arm.faultReached),
      rawExactPathDiff: count(recorded, (arm) => arm.rawFaultDetected),
      qualifiedDetection: count(recorded, (arm) => arm.detected),
      reachedButComparisonUnqualified: count(recorded, (arm) => arm.faultReached && !arm.comparisonQualified),
      reachedWithoutExactDiff: count(recorded, (arm) => arm.faultReached && !arm.rawFaultDetected),
      concealedAfterCleanQualification: count(recorded, (arm) => arm.comparisonQualified && arm.faultReached && !arm.detected),
      cleanDifferenceCases: count(recorded, (arm) => arm.cleanFalsePositive),
      cleanDifferenceCasesWithWorkflowProof: count(recorded, (arm) => arm.cleanFalsePositive && arm.businessVerified),
    },
    probes: {
      recorded: probes.length, businessVerified: count(probes, (phase) => phase.businessVerified),
      firstProbeBusinessVerified: count(arms, (arm) => arm.probes?.[0]?.businessVerified),
      completeStatusWithoutProof: sum(rows, ({ arms: entries, eligibleOperations }) => count(entries[mode].probes ?? [],
        (phase) => phase.covered.length === eligibleOperations && !phase.businessVerified)),
      physicalPhasesRecorded: probes.length + sum(recorded, (arm) =>
        Number(Boolean(arm.clean)) + Number(Boolean(arm.repeat)) + Number(Boolean(arm.fault))),
      fixtureGatewayRequestAttempts: sum(arms, (arm) => arm.requests ?? sum(arm.probes ?? [], (probe) => probe.requests)),
    },
    escalation: {
      outcomes: group(escalations.map((escalation) => escalation.reason)),
      invoked: count(escalations, (escalation) => escalation.invoked),
      selected: count(escalations, (escalation) => Number.isInteger(escalation.candidate)),
      invokedWithoutReturnedMetering: count(escalations, (escalation) =>
        escalation.invoked && !Number.isInteger(escalation.usage?.input_tokens)),
    },
    inference: {
      recordedCalls: inference.length,
      callsWithMetering: count(inference, (call) => Number.isInteger(call.usage?.input_tokens) &&
        Number.isInteger(call.usage?.output_tokens)),
      failedModelArmsWithoutFullMetering: count(arms, (arm) =>
        /^(?:Codex |Cannot (?:start|send) (?:the )?Codex)/.test(arm.error ?? '') ||
        arm.escalation?.reason === 'model_error'),
      ...tokenUse(inference), billedAmount: null,
    },
    timingMs: {
      wall: sum(arms, (arm) => arm.wallMs),
      model: sum(inference, (call) => call.elapsed_ms),
      boot: sum(arms, (arm) => arm.startupMs ?? sum(arm.probes ?? [], (probe) => probe.startupMs)),
      rust: sum(arms, (arm) => arm.engineMs ?? sum(arm.probes ?? [], (probe) => probe.engineMs)),
    },
  };
}

function hybridComparison(rows) {
  const pairs = rows.map(({ app, variant, arms }) => ({ app, variant, hybrid: arms.hybrid, adaptive: arms['llm-adaptive'] }));
  const comparablePairs = pairs.filter(({ hybrid, adaptive }) => hasResult(hybrid) && hasResult(adaptive));
  function cost(paired) {
    const values = (mode) => ({
      tokens: tokenUse(paired.flatMap((pair) => pair[mode].inference)).meteredTotal,
      wallMs: sum(paired, (pair) => pair[mode].wallMs),
      modelMs: sum(paired.flatMap((pair) => pair[mode].inference), (call) => call.elapsed_ms),
      bootMs: sum(paired, (pair) => pair[mode].startupMs),
      rustMs: sum(paired, (pair) => pair[mode].engineMs),
    });
    const hybrid = values('hybrid');
    const adaptive = values('adaptive');
    return {
      cells: paired.map(({ app, variant }) => `${app}/${variant}`),
      hybrid, adaptive,
      reductionPercent: Object.fromEntries(Object.keys(hybrid).map((key) =>
        [key, asPercent(reduction(hybrid[key], adaptive[key]))])),
    };
  }
  const all = cost(comparablePairs);
  const coverageRate = (mode) => count(pairs, (pair) => pair[mode].businessVerified) / pairs.length;
  const hybridCoverage = coverageRate('hybrid');
  const adaptiveCoverage = coverageRate('adaptive');
  const concealed = (mode) => count(comparablePairs, (pair) =>
    pair[mode].comparisonQualified && pair[mode].faultReached && !pair[mode].detected);
  const checks = {
    allPairsHaveResults: comparablePairs.length === pairs.length,
    workflowWithinFivePointsOrBetter: adaptiveCoverage - hybridCoverage <= 0.05,
    meteredTokenReductionAtLeastHalf: all.adaptive.tokens ? reduction(all.hybrid.tokens, all.adaptive.tokens) >= 0.5 : null,
    wallReductionAtLeastQuarter: all.adaptive.wallMs ? reduction(all.hybrid.wallMs, all.adaptive.wallMs) >= 0.25 : null,
    noIncreaseInConcealedQualifiedControls: concealed('hybrid') <= concealed('adaptive'),
    acceptedWrongSubjectComparisonIndependentlyCounted: null,
  };
  return {
    workflowCoveragePercent: { hybrid: asPercent(hybridCoverage), adaptive: asPercent(adaptiveCoverage),
      differencePoints: asPercent(hybridCoverage - adaptiveCoverage) },
    allPairedResults: all,
    bothBusinessVerified: cost(comparablePairs.filter(({ hybrid, adaptive }) => hybrid.businessVerified && adaptive.businessVerified)),
    bothComparisonQualified: cost(comparablePairs.filter(({ hybrid, adaptive }) => hybrid.comparisonQualified && adaptive.comparisonQualified)),
    checks, preregisteredJointClaim: Object.values(checks).includes(false) ? false : null,
  };
}

function wrongBindingDiagnostics(rows, mode) {
  if (mode === 'deterministic') return { available: false, reason: 'No recorded proposal bindings.' };
  const selected = rows.flatMap(({ app, variant, eligibleOperations, arms }) => {
    const { stage, slot, producer, output } = knownWrongBindings[app];
    return (arms[mode].probes ?? []).flatMap((probe) => {
      const consumer = probe.plan.steps.find((step) => step.operation === stage);
      const reference = consumer?.bindings[slot];
      if (!reference || probe.plan.steps[reference.step]?.operation !== producer ||
          (output && reference.output !== output) || !probe.covered.includes(stage)) return [];
      return [{ app, variant, completeStatus: probe.covered.length === eligibleOperations,
        businessAccepted: probe.businessVerified }];
    });
  });
  const complete = count(selected, (probe) => probe.completeStatus);
  return {
    available: true,
    probesWithKnownWrongBindingAndPairedStageSuccess: selected.length,
    withPairedSuccessOnAllStages: complete,
    withoutPairedSuccessOnAllStages: selected.length - complete,
    acceptedByBusinessProof: count(selected, (probe) => probe.businessAccepted),
    affectedCases: unique(selected.map(({ app, variant }) => `${app}/${variant}`)),
  };
}

function memosContractRejections(rows, mode) {
  if (mode === 'deterministic') return { available: false, reason: 'No recorded proposal bindings.' };
  const rejections = rows.filter((row) => row.app === 'memos').flatMap(({ variant, arms }) =>
    (arms[mode].probes ?? []).flatMap((probe) => {
      const comment = probe.plan.steps.find((step) => step.operation === 'createComment');
      const parent = comment?.bindings.parent;
      if (parent?.output !== 'memoId' || probe.plan.steps[parent.step]?.operation !== 'createMemo' ||
          !probe.observations.some((item) => item.operation === 'createComment' && item.status === 400)) return [];
      return [{ variant, observedDownstream: probe.observations.some((item) =>
        item.operation === 'getMemo' && item.status !== null) }];
    }));
  return {
    available: true,
    probesWithBareParentIdAndBaselineHttp400: rejections.length,
    withNoObservedDownstreamReadOnBaseline: count(rejections, (probe) => !probe.observedDownstream),
    affectedVariants: unique(rejections.map((probe) => probe.variant)),
  };
}

const summaries = (rows) => Object.fromEntries(modes.map((mode) => [mode, metrics(rows, mode)]));
const diagnostics = (rows) => Object.fromEntries(modes.map((mode) => [mode, wrongBindingDiagnostics(rows, mode)]));
const qualifications = Object.fromEntries(Object.keys(applications).map((app) => {
  const q = study.qualifications[app];
  return [app, { qualified: q.qualified, cleanComparatorEligible: compareReady(app),
    cleanExit: q.clean?.exit ?? null, repeatExit: q.repeat?.exit ?? null, overlayExit: q.fault?.exit ?? null,
    rawExactPathDiff: q.fault?.exactFaultDiff ?? false }];
}));
console.log(JSON.stringify({
  schema: 'parity.real-world.analysis.v1', engine: study.engine, finish: study.ended, qualifications,
  sourceEvidenceSha256: createHash('sha256').update(evidence).digest('hex'),
  totals: summaries(study.cases),
  byApplication: Object.fromEntries(Object.keys(applications).map((app) => {
    const rows = study.cases.filter((row) => row.app === app);
    return [app, { modes: summaries(rows), hybridVsAdaptive: hybridComparison(rows) }];
  })),
  hybridVsAdaptive: hybridComparison(study.cases),
  postHocKnownWrongBindingDiagnostics: {
    description: 'Selected known wrong references whose consumer stage returned the expected HTTP status on both copies. These counts are not exhaustive and do not change preregistered scores.',
    definitions: knownWrongBindings,
    totals: diagnostics(study.cases),
    byApplication: Object.fromEntries(Object.keys(applications).map((app) =>
      [app, diagnostics(study.cases.filter((row) => row.app === app))])),
    memosBareParentIdContractRejections: Object.fromEntries(modes.map((mode) =>
      [mode, memosContractRejections(study.cases, mode)])),
  },
  measurementNotes: [
    'Operation stages require successful receipts on both copies. Full status coverage can fail workflow proof.',
    'Raw overlay differences can coexist with clean differences. Qualified detection requires two clean comparisons.',
    'Timing totals cover documented phases. A failed process can leave phase timings or inference usage unrecorded.',
    'Gateway attempts include requests rejected before forwarding to the application.',
    'Metered input includes cached input. Evidence contains token usage, without invoice amounts or prices.',
  ],
}, null, 2));
