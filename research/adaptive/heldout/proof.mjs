const sides = ['baseline', 'candidate'];
const header = 'x-parity-eval-receipt';

function responseReceipt(phase, step, side) {
  const index = step[side]?.response?.headers?.[header];
  return /^\d+$/.test(index ?? '') ? phase.records[side][Number(index)] : null;
}

export function summarize(phase, trial, proposal) {
  const { records, report, issues, exit, startupMs, engineMs } = phase;
  const catalog = new Map(trial.catalog.map((op) => [op.id, op]));
  const covered = trial.requiredOps.filter((id) => sides.every((side) =>
    records[side].some((row) => row.operation === id && row.status === catalog.get(id).status)));
  const matched = (side) => proposal?.steps.map((step, index) =>
    records[side].find((row) => row.step === String(index) && row.operation === step.operation)) ?? [];
  const proves = (side) => {
    const rows = matched(side);
    return rows.every((row, index) => row && row.status === catalog.get(row.operation).status &&
      Object.entries(proposal.steps[index].bindings).every(([input, reference]) => {
        const value = rows[reference.step]?.outputs[reference.output];
        const location = catalog.get(row.operation).inputs[input].location;
        return value !== undefined && (value === row.request.args[input] ||
          (location !== 'body' && String(value) === row.request.args[input]));
      })) && trial.verify(rows);
  };
  const businessVerified = proposal
    ? proposal.steps.length === trial.requiredOps.length && sides.every(proves)
    : report.scenarios.some((scenario) => sides.every((side) =>
      trial.verify(scenario.steps.map((step) => responseReceipt(phase, step, side)).filter(Boolean))));
  const compared = report.scenarios.flatMap((scenario) => scenario.steps
    .filter((step) => step.compared).map((step) => ({ scenario, step })));
  const witness = compared.filter(({ step }) => responseReceipt(phase, step, 'candidate')?.overlaid &&
    responseReceipt(phase, step, 'baseline')?.operation === trial.target);
  const exactFaultDiff = witness.some(({ scenario, step }) =>
    scenario.outcome === 'changed' && step.differences?.some((diff) => diff.path === `$.${trial.fault.key}`));
  const observations = proposal?.steps.map((step, index) => {
    const row = matched('baseline')[index];
    return { step: index, operation: step.operation, status: row?.status ?? null, outputs: Object.keys(row?.outputs ?? {}) };
  }) ?? [];
  return {
    covered, businessVerified, exactFaultDiff, faultReached: witness.length > 0 && businessVerified,
    exit, startupMs, engineMs, observations, infra: issues.some((entry) => entry.broken),
    requests: issues.reduce((sum, entry) => sum + entry.attempted, 0),
    compared: compared.map(({ step }) => ({ name: step.name, outcome: step.outcome, paths: step.differences?.map((diff) => diff.path) ?? [] })),
  };
}
