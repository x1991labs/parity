import { propose } from './model.mjs';

const MAX_CATALOG_OPERATIONS = 64;
const MAX_SLOTS = 16;
const MAX_STRUCTURAL_PROBES = 2;
const MAX_EXPANSIONS = 256;
const MAX_ESCALATION_CANDIDATES = 8;
const token = /^[a-zA-Z0-9_-]{1,64}$/;

const isToken = (value) => typeof value === 'string' && token.test(value);
const isTitle = (value) => typeof value === 'string' && value.length > 0 && value.length <= 160 && !/[\p{Cc}\p{Cf}]/u.test(value);
const titleKey = (title) => title.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(' ');
const prefixKey = (steps, index) => JSON.stringify(steps.slice(0, index + 1));
const success = (status) => Number.isInteger(status) && status >= 200 && status < 300;

function inferenceMeasurement(result) {
  return {
    usage: Object.fromEntries(['input_tokens', 'cached_input_tokens', 'output_tokens']
      .filter((field) => Number.isSafeInteger(result?.usage?.[field]) && result.usage[field] >= 0)
      .map((field) => [field, result.usage[field]])),
    elapsed_ms: Number.isFinite(result?.elapsed_ms) && result.elapsed_ms >= 0 ? result.elapsed_ms : 0,
    model: isToken(result?.model) ? result.model : null,
  };
}

/** Encode one binding choice using the frozen planner's synthetic catalog interface. */
export async function chooseBindingWithModel(options, cwd, proposer = propose) {
  const { operation, input, candidates } = options ?? {};
  if (!isTitle(operation) || !isTitle(input) || !Array.isArray(candidates)
    || !candidates.length || candidates.length > MAX_ESCALATION_CANDIDATES
    || candidates.some((choice, index) => choice?.index !== index || !isTitle(choice.producer) || !isTitle(choice.title))) {
    throw new Error('Invalid targeted binding options.');
  }

  // The two operations are labels for the decision and are never sent to the probe.
  const source = 'list_binding_options';
  const goal = 'read_binding_choice';
  const slot = 'required_reference';
  const aliases = new Map(candidates.map(({ index }) => [`option_${index}`, index]));
  const catalog = [{
    id: source,
    title: 'List observed binding options. Stop here if no option fits the required reference.',
    method: 'GET',
    inputs: {},
    outputs: Object.fromEntries(candidates.map(({ index, producer, title }) => [
      `option_${index}`, { title: `${title.slice(0, 86)} from ${producer.slice(0, 68)}` },
    ])),
  }, {
    id: goal,
    title: `Read the matching reference for ${operation}`.slice(0, 160),
    method: 'GET',
    inputs: { [slot]: { title: input, location: 'path' } },
    outputs: {},
  }];
  const result = await proposer({ catalog, previous: null, observations: null, cwd });
  const steps = result?.proposal?.steps;
  const first = steps?.[0];
  const second = steps?.[1];
  const binding = second?.bindings?.[slot];
  const selected = Array.isArray(steps) && steps.length === 2
    && first?.operation === source && first.bindings && Object.keys(first.bindings).length === 0
    && second?.operation === goal && binding?.step === 0 && Object.keys(second.bindings).length === 1
    ? aliases.get(binding.output) : undefined;
  return { candidate: selected ?? null, ...inferenceMeasurement(result) };
}

function catalogOf(catalog) {
  if (!Array.isArray(catalog) || catalog.length < 1 || catalog.length > MAX_CATALOG_OPERATIONS) {
    throw new Error('Invalid structural catalog size.');
  }
  const operations = new Map();
  for (const op of catalog) {
    if (!isToken(op?.id) || operations.has(op.id) || !['GET', 'POST'].includes(op.method)
      || !isTitle(op.title)) throw new Error('Invalid structural catalog operation.');
    for (const fields of [op.inputs, op.outputs]) {
      if (!fields || typeof fields !== 'object' || Array.isArray(fields) || Object.keys(fields).length > MAX_SLOTS
        || Object.entries(fields).some(([id, field]) => !isToken(id) || !isTitle(field?.title))) {
        throw new Error('Invalid structural catalog slot.');
      }
    }
    operations.set(op.id, op);
  }
  return operations;
}

function evidenceOf(reply, proposal, operations, evidence) {
  const observations = reply?.result?.observations;
  if (!Array.isArray(observations)) return;
  for (const observation of observations) {
    const { step, operation, status, outputs } = observation ?? {};
    if (!Number.isInteger(step) || proposal.steps[step]?.operation !== operation
      || !Number.isInteger(status) || !Array.isArray(outputs) || outputs.length > MAX_SLOTS) continue;
    const declared = operations.get(operation).outputs;
    evidence.set(prefixKey(proposal.steps, step), {
      status,
      outputs: new Set(outputs.filter((slot) => typeof slot === 'string' && Object.hasOwn(declared, slot))),
    });
  }
}

function plan(operations, target, evidence, prefix, maxSteps, override) {
  let expanded = 0;
  function expand(operation, steps, visiting) {
    if (steps.some((step) => step.operation === operation.id)) return { steps };
    if (visiting.has(operation.id) || steps.length >= maxSteps || ++expanded > MAX_EXPANSIONS) return null;
    const ancestors = new Set([...visiting, operation.id]);
    const bindings = [];
    for (const [input, descriptor] of Object.entries(operation.inputs).sort(([a], [b]) => a.localeCompare(b))) {
      if (override?.operation === operation.id && override.input === input) {
        if (prefixKey(steps, steps.length - 1) !== override.prefix) return null;
        bindings.push([input, override.reference]);
        continue;
      }
      const title = titleKey(descriptor.title);
      const options = [];
      let deferred = null;
      for (const producer of operations.values()) {
        const matching = Object.entries(producer.outputs).filter(([, output]) => title && titleKey(output.title) === title);
        if (!matching.length || ancestors.has(producer.id)) continue;
        const upstream = expand(producer, steps, ancestors);
        if (!upstream || upstream.steps.length >= maxSteps) continue;
        if (upstream.blocked) { deferred ??= upstream; continue; }
        const index = upstream.steps.findIndex((step) => step.operation === producer.id);
        const observed = evidence.get(prefixKey(upstream.steps, index));
        for (const [output] of matching) {
          if (observed && (!success(observed.status) || !observed.outputs.has(output))) continue;
          options.push({ steps: upstream.steps, observed: Boolean(observed), reference: { step: index, output } });
        }
      }
      const preferred = options.find((option) => option.observed) ?? options[0];
      if (!preferred) return deferred ?? { steps, blocked: { operation: operation.id, input } };
      steps = preferred.steps;
      bindings.push([input, preferred.reference]);
    }
    return { steps: [...steps, { operation: operation.id, bindings: Object.fromEntries(bindings) }] };
  }
  return expand(target, prefix, new Set());
}

function failedBinding(proposal, evidence) {
  for (const [index, step] of proposal.steps.entries()) {
    const observed = evidence.get(prefixKey(proposal.steps, index));
    if ((!observed || !success(observed.status)) && Object.keys(step.bindings).length === 1) {
      const [input, excluded] = Object.entries(step.bindings)[0];
      return { steps: proposal.steps.slice(0, index), blocked: { operation: step.operation, input, excluded } };
    }
    if (!observed || !success(observed.status)) return null;
  }
  // A successful status cannot localize a failed provenance check to a binding.
  return null;
}

function observedAlternatives(planAtStall, operations, target, evidence, maxSteps) {
  const { steps, blocked } = planAtStall;
  const candidates = [];
  for (const [index, step] of steps.entries()) {
    const observed = evidence.get(prefixKey(steps, index));
    if (!success(observed?.status)) continue;
    const producer = operations.get(step.operation);
    for (const output of [...observed.outputs].sort()) {
      if (blocked.excluded?.step === index && blocked.excluded.output === output) continue;
      const reference = { step: index, output };
      const complete = plan(operations, target, evidence, steps, maxSteps, {
        ...blocked, prefix: prefixKey(steps, steps.length - 1), reference,
      });
      if (!complete || complete.blocked) continue;
      candidates.push({ reference, producer: producer.title, title: producer.outputs[output].title, proposal: { steps: complete.steps } });
      if (candidates.length > MAX_ESCALATION_CANDIDATES) return null;
    }
  }
  return candidates;
}

/** Run at most two structural probes and one targeted binding probe on an isolated catalog.
 * The callbacks are trusted to enforce the fixture boundary and verify provenance.
 * chooseBinding receives only labels for locally declared slots and selects a numbered option.
 */
export async function runHybrid({ catalog, target, probe, chooseBinding, maxSteps = 4, maxProbes = 2 }) {
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 4) throw new Error('Invalid hybrid plan step limit.');
  if (!Number.isInteger(maxProbes) || maxProbes < 1 || maxProbes > MAX_STRUCTURAL_PROBES + 1) {
    throw new Error('Invalid hybrid probe limit.');
  }
  const operations = catalogOf(catalog);
  const goal = operations.get(target ?? catalog.at(-1).id);
  if (!goal || goal.method !== 'GET') throw new Error('The structural goal must be a catalog read.');

  const evidence = new Map();
  const attempts = [];
  const probes = [];
  const attempted = new Set();
  const covered = new Set();
  let selected = null;
  let fixedPrefix = [];
  let stalled = null;
  let escalation = { invoked: false, reason: 'no_binding_evidence', usage: {}, elapsed_ms: 0 };

  const observe = async (proposal, source) => {
    attempts.push({ source, proposal });
    attempted.add(JSON.stringify(proposal.steps));
    const reply = await probe(proposal);
    probes.push(reply);
    evidenceOf(reply, proposal, operations, evidence);
    const coveredOperations = reply?.result?.operations;
    if (Array.isArray(coveredOperations)) {
      for (const operation of coveredOperations) if (operations.has(operation)) covered.add(operation);
    }
    // Only the trusted verifier can return a frozen recipe.
    if (proposal.steps.at(-1).operation === goal.id && reply?.result?.frozen) selected = reply.result.frozen;
    return !reply?.result;
  };

  for (let n = 0; n < Math.min(MAX_STRUCTURAL_PROBES, maxProbes); n++) {
    const next = plan(operations, goal, evidence, fixedPrefix, maxSteps);
    if (!next) break;
    stalled = next.blocked ? next : null;
    let steps = next.steps;
    if (next.blocked && steps.length === 0 && maxSteps > 1) {
      // With no producer in the plan, observe one input-free catalog read for aliases.
      const root = [...operations.values()].find((op) => op.method === 'GET' && !Object.keys(op.inputs).length && Object.keys(op.outputs).length);
      if (root) fixedPrefix = steps = [{ operation: root.id, bindings: {} }];
    }
    if (!steps.length || attempted.has(JSON.stringify(steps))) break;
    if (await observe({ steps }, 'structural')) {
      escalation.reason = 'probe_error';
      break;
    }
    if (selected) {
      escalation.reason = 'verified_structural_goal';
      break;
    }
  }

  if (!selected && escalation.reason !== 'probe_error') {
    const next = plan(operations, goal, evidence, fixedPrefix, maxSteps);
    if (probes.length >= maxProbes) {
      escalation.reason = 'probe_budget_exhausted';
    } else if (next && !next.blocked && !attempted.has(JSON.stringify(next.steps))) {
      escalation.reason = 'structural_work_remaining';
    } else {
      stalled = next?.blocked ? next : next ? failedBinding({ steps: next.steps }, evidence) : stalled;
    }
    const alternatives = escalation.reason === 'no_binding_evidence' && stalled
      ? observedAlternatives(stalled, operations, goal, evidence, maxSteps) : [];
    if (alternatives === null) escalation.reason = 'too_many_candidates';
    if (alternatives?.length) {
      const { operation, input } = stalled.blocked;
      const targetOperation = operations.get(operation);
      const decision = {
        operation: targetOperation.title,
        input: targetOperation.inputs[input].title,
        candidates: alternatives.map(({ producer, title }, index) => ({ index, producer, title })),
      };
      escalation = { ...escalation, invoked: true, reason: 'unresolved_observed_binding', decision };
      let result;
      try {
        result = await chooseBinding(decision);
      } catch {
        escalation.reason = 'model_error';
      }
      if (escalation.reason !== 'model_error') {
        const valid = Number.isInteger(result?.candidate) && Boolean(alternatives[result.candidate]);
        escalation.candidate = valid ? result.candidate : null;
        Object.assign(escalation, inferenceMeasurement(result));
        if (valid) {
          const { proposal } = alternatives[result.candidate];
          if (!attempted.has(JSON.stringify(proposal.steps))) await observe(proposal, 'model_binding');
        } else {
          escalation.reason = result?.candidate === null ? 'model_abstained' : 'invalid_selection';
        }
      }
    }
  }

  return { attempts, probes, selected, coverage: [...covered].sort(), escalation, inference_calls: Number(escalation.invoked) };
}
