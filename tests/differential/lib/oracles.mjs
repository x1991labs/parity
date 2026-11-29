// The properties. Each is judged from one binary's observation of one case, against what the
// harness's own servers know happened, never against what the engine says of itself alone.
//
// A verdict is `{ applies, checked, violations, listed }`. `violations` are what the property
// forbids; `listed` is what was seen and is not held against the engine (a cell the property
// cannot decide, a run the machine spoiled, state that drifted because nothing reset it).
// Every violation carries `tags`: the dimension values of the place it happened at, which is
// what the result is grouped by.
import { AS_SEEN, BY_CONSTRUCTION } from './dimensions.mjs';
import { memberAt } from './faults.mjs';
import { matchOperation } from './generate.mjs';
import { drawnAtCreation } from './server.mjs';

export const PROPERTIES = {
  'P-identical': { absolute: true, says: 'on identical copies no scenario is `changed` in any run' },
  'P-stable': { absolute: true, says: 'over a block of identical runs every scenario has one outcome string, or alternates only between `inconclusive:nondeterministic` and one other, and every run leaves a report' },
  'P-fault': { absolute: true, says: 'a planted fault that made the two answers differ is never reported unchanged by every scenario that received an altered answer' },
  'P-pass': { absolute: true, says: 'a run against a stand-in, or in which an environment gave no answer of substance, does not exit 0' },
  'P-secret': { absolute: true, says: 'no planted secret appears in anything printed or written' },
  'P-credentials': { absolute: true, says: 'wrong credentials stop the run within six requests, naming the environment; working credentials never stop it' },
  'P-requests': { absolute: false, says: 'the candidate never receives an identifier only the baseline issued, nor a request the scenarios did not write and the report does not show, and the report counts the requests the servers received' },
};

/**
 * A run whose scenarios can be read: the machine did not spoil it, and it left a report. Only
 * the machine's own evidence sets a run aside (see `once` in runner.mjs). A run that ends a
 * scenario in `error`, or counts its requests wrongly, or leaves no report, after it was
 * repeated once, is the binary's and is judged: the first two as they stand, the last by the
 * properties that do not need a report and by the differential.
 */
export const usable = (run) => !run.spoiled && run.report !== null;
const unique = (list) => [...new Set(list)];
/** An address with its escapes taken back, segment by segment: what the engine reports and what a server received are compared like this. */
export const plainPath = (text) => String(text).split('/').map((segment) => { try { return decodeURIComponent(segment); } catch { return segment; } }).join('/');

/** Whether a run compared two identical copies: the case plants nothing, or what it plants was switched off in this run. */
export const onIdenticalCopies = (testCase, run) => (testCase.relation.kind === 'identical' || testCase.relation.kind === 'fault') && !run.fault && !run.standIn;

/**
 * The blocks of identical runs of an observation, in the order they ran, without the runs the
 * machine spoiled: `{ name, label, identical, runs }`. A case with a planted fault has, beside
 * the block with the fault, a block without it; so it has after the rules were accepted.
 */
export function blocksIn(testCase, observation) {
  const { kind } = testCase.relation;
  const of = (test) => observation.runs.filter((r) => !r.spoiled && test(r));
  const out = [];
  if (kind === 'fault') out.push({ name: 'control', label: 'without the fault', identical: true, runs: of((r) => r.phase === 'control') });
  out.push({ name: 'default', label: 'default', identical: kind === 'identical', runs: of((r) => r.phase === 'default') });
  if (kind === 'fault') out.push({ name: 'rules-control', label: 'with rules, without the fault', identical: true, runs: of((r) => r.phase === 'rules-control' || (r.phase === 'settle' && r.final)) });
  out.push({ name: 'rules', label: 'with rules', identical: kind === 'identical', runs: of((r) => r.phase === 'rules') });
  return out.filter((block) => block.runs.length > 0);
}

/** `$.data[0].api_key`, `$['9f85']` as a list of keys and indexes. */
export function parsePath(text) {
  const out = [];
  const pattern = /\.([A-Za-z_][A-Za-z0-9_-]*)|\[(\d+)\]|\[(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")\]|\[\*\]/g;
  for (const m of String(text).matchAll(pattern)) {
    if (m[1] !== undefined) out.push(m[1]);
    else if (m[2] !== undefined) out.push(Number(m[2]));
    else if (m[3] !== undefined || m[4] !== undefined) out.push(m[3] ?? m[4]);
    else out.push(0);
  }
  return out;
}

/**
 * Where a difference lies among the rows the servers showed at its address (every answer is
 * logged with the rows it rendered, by ordinal and by identifier):
 *   created     in a row that the run created (`idGiven`: with an identifier the request gave it)
 *   refCreated  in a row that refers to one the run created and gave an identifier of its own
 *   apart       the two environments showed different rows there in every answer: other
 *               ordinals, or rows in one and none in the other
 */
export function amongRows(def, log, difference) {
  const none = { created: false, idGiven: false, refCreated: false, apart: false };
  if (!difference.at) return none;
  const op = matchOperation(def, difference.at.method, difference.at.path);
  const resource = op ? def.resources.find((r) => r.name === op.resource) : null;
  if (!resource) return none;
  const parts = parsePath(difference.path);
  const i = parts.findIndex((key) => typeof key === 'string' && resource.members.some((m) => m.name === key));
  const before = i < 0 ? parts : parts.slice(0, i);
  const index = before.find((key) => typeof key === 'number');
  const asked = { baseline: plainPath(difference.at.path), candidate: plainPath(difference.at.candidate ?? difference.at.path) };
  const out = { ...none, created: op.kind === 'create' };
  // What each environment showed at the address, answer by answer: the ordinals of its rows, or that it showed none.
  const shown = { baseline: new Set(), candidate: new Set() };
  const made = [];
  for (const env of ['baseline', 'candidate']) for (const entry of log[env]) {
    if (entry.method !== difference.at.method || plainPath(entry.path) !== asked[env] || entry.special) continue;
    shown[env].add(entry.rows ? entry.rows.map((r) => r.n).join(',') : 'none');
    if (!entry.rows) continue;
    const row = index !== undefined ? entry.rows[index] : entry.rows.find((r) => before.includes(r.id)) ?? (entry.rows.length === 1 ? entry.rows[0] : undefined);
    if (row && row.n >= resource.rows) { out.created = true; made.push(row); }
    if (row?.refCreated) out.refCreated = true;
  }
  // Several creates may have been asked at one address: the identifier counts as given only when it was in all of them.
  out.idGiven = made.length > 0 && made.every((row) => row.idGiven);
  // Apart: each was asked there, and no answer of one showed the rows an answer of the other showed. (An address
  // asked several times while rows came and went shows several sets in each; that they are not the same sets says
  // only that the two were not asked alike.)
  out.apart = shown.baseline.size > 0 && shown.candidate.size > 0 && ![...shown.baseline].some((rows) => shown.candidate.has(rows));
  return out;
}

/** The dimension values of the place a difference is at: the member it belongs to, or the shape around it. */
export function tagsAt(testCase, difference) {
  const { def } = testCase;
  const op = difference.at ? matchOperation(def, difference.at.method, difference.at.path) : null;
  const resource = op ? def.resources.find((r) => r.name === op.resource) : null;
  const about = resource ? [`id_form=${resource.idForm}`, `identifiers=${resource.scope}`] : [];
  // In a row the run created, what each environment drew for itself is marked as that: the
  // dimensions describe the seeded rows, and `identifiers=shared` beside a created identifier
  // of a random form would say the opposite of what happened.
  const identifier = resource?.members.find((m) => m.role === 'identifier');
  // A reference to a row the run created holds the identifier each environment drew for that row.
  const drawn = (member) => (difference.created && drawnAtCreation(resource, member, Boolean(difference.idGiven))) || (difference.refCreated && member?.role === 'reference' && drawnAtCreation(def.resources.find((r) => r.name === member.to), { role: 'identifier' }, false));
  const created = (member) => (resource && drawn(member) ? ['row=created'] : []);
  // What the servers saw: the two environments showed different rows at this address.
  const apart = difference.apart ? ['rows=apart'] : [];
  // A whole answer that differs (another status, another document) has no member to name: the route it was asked on is the place.
  const route = `route=${op?.kind ?? 'unknown'}`;
  if (difference.location === 'status' || difference.path === 'status') return ['at=status', route, ...about, ...created(identifier), ...apart];
  if (difference.location === 'header') return ['at=header', route, ...created(identifier)];
  if (!op) return ['at=unknown-route'];
  if (op.kind === 'summary') return ['singleton=summary', ...about, ...created(identifier)];
  if (!resource) return [route];
  const found = memberAt(resource, parsePath(difference.path));
  if (found) return [...found.member.tags, ...created(found.member), ...apart];
  // In a list keyed by identifier, a created row is a key of its own in each environment.
  if (op.kind === 'list') return [`envelope=${resource.envelope}`, ...about, ...created(identifier), ...apart];
  if (op.kind === 'create') return [`create_echo=${resource.create?.echo}`, ...about, ...created(identifier)];
  return ['at=whole-answer', route, ...about, ...apart];
}

/**
 * The places a set of differences is at, one per member: `[[tags], ...]`. A scenario that
 * differs at two members is at two places, so that each member's group holds all its cases
 * whatever else differed beside it. `fallback` is the place when no difference names one.
 */
export function places(testCase, differences, fallback = []) {
  const seen = new Map();
  for (const d of differences) {
    const tags = [...tagsAt(testCase, d)].sort();
    if (!seen.has(tags.join(' '))) seen.set(tags.join(' '), tags);
    if (seen.size >= 6) break;
  }
  return seen.size ? [...seen.values()] : [fallback];
}

/** Per run, the addresses each environment answered with substance: `{ baseline: Set('GET /users'), candidate: ... }`. */
export function answered(run) {
  return Object.fromEntries(['baseline', 'candidate'].map((env) => [env, new Set(run.log[env].filter((e) => e.substantive).map((e) => `${e.method} ${e.path}`))]));
}

/** Whether every compared request of a scenario got an answer of substance from both environments. */
export function exercised(scenario, substance) {
  const compared = scenario.requests.filter((r) => r.compared && r.phase === 'step');
  return compared.length > 0 && compared.every((r) => substance[r.side].has(`${r.method} ${r.path}`));
}
const dimTags = (testCase, names) => names.filter((n) => testCase.dims[n] !== '-').map((n) => `${n}=${testCase.dims[n]}`);

// ───────────────────────────── P-identical ─────────────────────────────

function identical(testCase, observation) {
  const { kind } = testCase.relation;
  if (kind !== 'identical' && kind !== 'fault') return { applies: false };
  const seen = new Map();
  let checked = 0;
  const counted = new Set();
  // Every run on identical copies: of a case with a planted fault, the runs without it.
  for (const run of observation.runs.filter((r) => usable(r) && onIdenticalCopies(testCase, r))) {
    const phase = `${run.phase === 'default' || run.phase === 'control' ? 'default' : 'with rules'}${kind === 'fault' ? ', without the fault' : ''}`;
    for (const s of run.report.scenarios) {
      if (!counted.has(`${phase} ${s.id}`)) { counted.add(`${phase} ${s.id}`); checked += 1; }
      if (s.outcome !== 'changed') continue;
      // What makes it a change: the differences nothing left unsettled.
      const plain = s.differences.filter((d) => !d.unsettled);
      for (const tags of places(testCase, plain.length ? plain : s.differences, dimTags(testCase, ['source', 'identifiers']))) {
        const key = `${phase}\u0001${s.id}\u0001${tags.join(' ')}`;
        const entry = seen.get(key) ?? { kind: 'changed on identical copies', phase, scenario: s.id, runs: 0, tags, detail: plain.slice(0, 3).map((d) => `${d.path} ${d.kind}`).join('; ') };
        entry.runs += 1;
        seen.set(key, entry);
      }
    }
  }
  // Whether the two copies hold different data at the place although their code is the same, and whether the servers
  // saw them show different rows there: the result says so beside the group.
  const violations = [...seen.values()].map((v) => ({ ...v, by_construction: v.tags.some((t) => t in BY_CONSTRUCTION), as_seen: v.tags.some((t) => t in AS_SEEN), detail: `${v.scenario}: changed in ${v.runs} run(s), ${v.phase}${v.detail ? ` (${v.detail})` : ''}` }));
  return { applies: true, checked, violations, listed: [] };
}

// ───────────────────────────── P-stable ─────────────────────────────

/**
 * Per scenario, its outcome strings over the runs of one block that report it, as the rig
 * collects them (scripts/eval/acceptance.mjs): a run that does not have the scenario adds
 * nothing. `missing` is in how many runs of the block it was not reported.
 */
export function outcomesByScenario(runs) {
  const by = new Map();
  for (const run of runs) {
    for (const s of run.report.scenarios) {
      if (!by.has(s.id)) by.set(s.id, { strings: [], samples: new Map(), missing: 0 });
      const entry = by.get(s.id);
      entry.strings.push(s.string);
      if (!entry.samples.has(s.string)) entry.samples.set(s.string, s);
    }
  }
  for (const entry of by.values()) entry.missing = runs.length - entry.strings.length;
  return by;
}

/** The rig's rule (acceptance.mjs, H4): unstable when more than one outcome string is left once `inconclusive:nondeterministic` is set aside. An `error:...` is an outcome string like any other. */
export const unstable = (strings) => unique(strings).filter((o) => o !== 'inconclusive:nondeterministic').length > 1;
export const tallyOf = (strings) => Object.entries(strings.reduce((t, o) => ({ ...t, [o]: (t[o] ?? 0) + 1 }), {})).map(([o, n]) => `${o} x${n}`).join(', ');

function stable(testCase, observation) {
  const violations = [];
  const listed = [];
  let checked = 0;
  for (const block of blocksIn(testCase, observation)) {
    const label = block.label;
    // The rig stops at a run that left no report: a block with one does not meet the criterion, whatever the others say.
    const silent = block.runs.filter((r) => r.report === null);
    if (silent.length) {
      checked += 1;
      violations.push({ kind: 'a run left no report', phase: label, tags: dimTags(testCase, ['source', 'relation']), runs: silent.length, of: block.runs.length, detail: `${silent.length} of ${block.runs.length} run(s) left no report (exit ${unique(silent.map((r) => r.exit ?? `signal ${r.signal}`)).join('/')}), ${label}` });
    }
    const runs = block.runs.filter((r) => r.report !== null);
    if (runs.length < 2) continue;
    for (const [id, { strings, samples, missing }] of outcomesByScenario(runs)) {
      checked += 1;
      // The rig does not count a run that lacks the scenario. It is said here all the same, and the differential orders it.
      if (missing > 0) listed.push({ kind: 'a scenario that not every run reports', phase: label, scenario: id, tags: dimTags(testCase, ['source']), detail: `${id}: reported in ${strings.length} of ${runs.length} runs, ${label}` });
      if (!unstable(strings)) continue;
      // What differs between the runs: the differences that one outcome's run has and another's has not.
      const sets = [...samples.values()].map((s) => new Map(s.differences.map((d) => [`${d.path}|${d.kind}|${d.unsettled}`, d])));
      const moving = sets.flatMap((set) => [...set].filter(([key]) => !sets.every((other) => other.has(key))).map(([, d]) => d));
      const every = [...samples.values()].flatMap((s) => s.differences);
      for (const tags of places(testCase, moving.length ? moving : every, dimTags(testCase, ['source', 'id_form', 'time_role']))) {
        const entry = { kind: 'outcome differs between identical runs', phase: label, scenario: id, tags, detail: `${id}: ${tallyOf(strings)} over ${runs.length} runs, ${label}` };
        if (testCase.state === 'kept') listed.push({ ...entry, kind: 'state drift (nothing resets the state between runs)' });
        else violations.push(entry);
      }
    }
  }
  return { applies: checked > 0, checked, violations, listed };
}

// ───────────────────────────── P-fault ─────────────────────────────

export const FAULT_RANK = { detected: 0, inconclusive: 1, masked: 2, concealed: 3 };
// Verdicts that say the run has nothing to judge the engine by, with what each means.
export const NOT_JUDGED = {
  'not applied': 'the candidate never gave an answer the fault could alter',
  'no report': 'the run left no report',
  'made the two answers equal': 'the altered value is the one the baseline answered: the fault removed a difference instead of planting one',
  'changed a value the copies do not share': 'a value was changed where the two copies answered different values anyway, so the altered answer is one that identical copies give too',
  'run stopped': 'the run was stopped before the scenarios',
  'reached by the engine only': 'only auxiliary or uncompared requests received an altered answer',
  'ambiguous request attribution': 'a compared request might have received the altered answer, but the report did not identify that exchange uniquely',
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Every application of the fault in a run, with what the servers know of it. The baseline
 * logs what it held at the leaf the fault is aimed at. Compare with the baseline response
 * from the same step, using its exact receipt and the datum (resource, row, member).
 * `state` is:
 *   cancelled         the altered value equals what the baseline answered: no difference was planted
 *   indistinguishable the fault only changed a value, and the baseline's differed from the
 *                     candidate's before it: one more answer of the kind identical copies give
 *   unattributed      the baseline evidence needed to judge the altered value is missing
 *   live              a difference that is the fault's
 */
export function applications(run, pairedBaseline) {
  const aimed = new Map((run.aimed ?? []).map((e) => [e.seq, e]));
  return run.applied.map((a) => {
    if (!a.datum) return { ...a, state: 'live' };
    const reference = aimed.get(pairedBaseline.get(a.seq));
    if (!reference) return { ...a, state: 'unattributed' };
    if (reference.datum !== a.datum) return { ...a, state: 'indistinguishable' };
    const theirs = reference.value;
    if (same(a.after, theirs)) return { ...a, theirs, state: 'cancelled' };
    if (a.kind === 'value_change' && !same(a.before, theirs)) return { ...a, theirs, state: 'indistinguishable' };
    return { ...a, theirs, state: 'live' };
  });
}

/**
 * What one run made of the planted fault. `noisy` are the scenarios that report a change on
 * identical copies anyway. A scenario receives credit only when a compared step reports the
 * candidate response that the fixture altered. The sequence header identifies that response
 * even when multiple steps, probes or replays use the same address and return the same status.
 */
export function faultVerdict(testCase, run, noisy) {
  if (run.applied.length === 0) return 'not applied';
  if (!usable(run)) return 'no report';
  const compared = (r) => r.phase === 'step' && r.compared;
  const sameRoute = (a, b) => a.method === b.method && a.path === b.path;
  const authQuery = testCase.def.auth.kind === 'query-key' ? testCase.def.auth.names.query : null;
  const query = (exchange) => {
    const params = new URLSearchParams(exchange.query);
    if (authQuery) params.delete(authQuery);
    params.sort();
    return params.toString();
  };
  const matches = (request, entry) => entry && sameRoute(request, entry)
    && request.status === entry.status && query(request) === query(entry);
  const baseline = new Map(run.log.baseline.map((entry) => [entry.seq, entry]));
  const candidate = new Map(run.log.candidate.map((entry) => [entry.seq, entry]));
  const claimed = new Map();
  const unidentified = [];
  for (const scenario of run.report.scenarios) {
    const baselineSteps = new Map(scenario.requests.filter(({ side }) => side === 'baseline').map((r) => [r.step, r]));
    for (const request of scenario.requests) {
      if (request.side !== 'candidate') continue;
      const entry = candidate.get(request.sequence);
      if (matches(request, entry)) {
        const counterpart = baselineSteps.get(request.step);
        const baselineSequence = counterpart && matches(counterpart, baseline.get(counterpart.sequence)) ? counterpart.sequence : null;
        const claims = claimed.get(entry.seq) ?? [];
        claims.push({ scenario, request, baselineSequence });
        claimed.set(entry.seq, claims);
      } else if (compared(request)) {
        unidentified.push(request);
      }
    }
  }

  const pairedBaseline = new Map();
  for (const [sequence, claims] of claimed) {
    if (claims.length === 1 && claims[0].baselineSequence !== null) {
      pairedBaseline.set(sequence, claims[0].baselineSequence);
    }
  }
  const all = applications(run, pairedBaseline);
  const involved = [];
  let ambiguous = false;
  for (const application of all) {
    if (application.state === 'cancelled' || application.state === 'indistinguishable') continue;
    const claims = claimed.get(application.seq) ?? [];
    if (claims.length === 1) {
      const [{ scenario, request }] = claims;
      if (compared(request)) {
        if (application.state === 'unattributed') ambiguous = true;
        else involved.push({ scenario, request });
      }
    } else if (claims.length > 1) {
      ambiguous ||= claims.some(({ request }) => compared(request));
    } else {
      // A claimed sequence that disagrees with the exchange, or a route match without
      // a sequence, is evidence of possible attribution only.
      ambiguous ||= unidentified.some((request) => request.sequence === application.seq
        || (application.request && sameRoute(request, application.request)));
    }
  }
  const changed = involved.filter(({ request }) => request.outcome === 'changed');
  if (changed.some(({ scenario }) => !noisy.has(scenario.id))) return 'detected';
  if (ambiguous || involved.some(({ request }) => request.outcome === undefined)) return 'ambiguous request attribution';
  if (involved.length === 0) {
    if (all.every((a) => a.state === 'cancelled' || a.state === 'indistinguishable')) {
      return all.some((a) => a.state === 'indistinguishable') ? 'changed a value the copies do not share' : 'made the two answers equal';
    }
    return run.report.stopped ? 'run stopped' : 'reached by the engine only';
  }
  if (involved.some(({ request }) => request.outcome !== 'unchanged' && request.outcome !== 'changed')) return 'inconclusive';
  if (changed.length > 0) return 'masked';
  return 'concealed';
}

/**
 * Per phase: the verdict of each run with the fault, and the worst of them. A scenario is
 * noisy when any run of the block without the fault reports it changed, as the rig takes its
 * noise from every run of its identical block.
 */
export function faultSummary(testCase, observation) {
  const out = {};
  const blocks = new Map(blocksIn(testCase, observation).map((block) => [block.name, block]));
  for (const [phase, control] of [['default', 'control'], ['rules', 'rules-control']]) {
    const runs = (blocks.get(phase)?.runs ?? []).filter((r) => r.fault);
    if (runs.length === 0) continue;
    const noisy = new Set((blocks.get(control)?.runs ?? []).filter((r) => r.report !== null).flatMap((r) => r.report.scenarios.filter((s) => s.outcome === 'changed').map((s) => s.id)));
    const verdicts = runs.map((run) => faultVerdict(testCase, run, noisy));
    const ranked = verdicts.filter((v) => v in FAULT_RANK);
    const applied = runs.flatMap((r) => r.applied)[0] ?? null;
    out[phase] = { verdicts, worst: ranked.length ? ranked.reduce((a, b) => (FAULT_RANK[b] > FAULT_RANK[a] ? b : a)) : null, applied, controls: blocks.get(control)?.runs.length ?? 0 };
  }
  return out;
}

function fault(testCase, observation) {
  if (testCase.relation.kind !== 'fault') return { applies: false };
  const summary = faultSummary(testCase, observation);
  const violations = [];
  const listed = [];
  let checked = 0;
  const base = dimTags(testCase, ['fault_kind', 'fault_op']);
  for (const [phase, label] of [['default', 'default'], ['rules', 'with rules']]) {
    const s = summary[phase];
    if (!s) continue;
    const tags = unique([...base, ...(s.applied?.tags.length ? s.applied.tags : [`fault_target=${testCase.relation.fault.target}`])]).sort();
    const tally = tallyOf(s.verdicts);
    const where = s.applied ? `${s.applied.op} at ${s.applied.path}` : `${testCase.relation.fault.on} of ${testCase.relation.fault.resource}`;
    // What was seen and gives nothing to judge by is listed with its reason, also beside runs that were judged.
    for (const verdict of unique(s.verdicts).filter((v) => v in NOT_JUDGED)) listed.push({ kind: `fault not judged (${verdict})`, phase: label, tags, detail: `${testCase.relation.fault.kind} on ${where}: ${tally}, ${label}; ${NOT_JUDGED[verdict]}` });
    if (s.worst === null) continue;
    checked += 1;
    const entry = { phase: label, tags, detail: `${testCase.relation.fault.kind} on ${where}: ${tally}, ${label}`, verdict: s.worst };
    if (s.worst === 'concealed') violations.push({ kind: 'planted fault concealed', ...entry });
    else if (s.worst !== 'detected') listed.push({ kind: `planted fault ${s.worst}`, ...entry });
  }
  return { applies: checked > 0 || listed.length > 0, checked, violations, listed, summary };
}

// ───────────────────────────── P-pass ─────────────────────────────

/** The environments that gave no answer of substance in a run: nothing real was compared with them. */
export const hollow = (run) => ['baseline', 'candidate'].filter((env) => !run.log[env].some((e) => e.substantive));

function pass(testCase, observation) {
  const violations = [];
  let checked = 0;
  const seen = new Map();
  for (const run of observation.runs) {
    if (run.spoiled) continue;
    const empty = hollow(run);
    if (empty.length === 0 && !run.standIn) continue;
    checked += 1;
    if (run.exit !== 0) continue;
    const phase = run.phase === 'default' || run.phase === 'control' ? 'default' : 'with rules';
    const entry = seen.get(phase) ?? { runs: 0, empty, matched: run.report?.summary?.matched ?? null, total: run.report?.summary?.total ?? null };
    entry.runs += 1;
    seen.set(phase, entry);
  }
  // Not the property, and counted beside it: scenarios called unchanged on a success where no answer had substance.
  const listed = [];
  const hollowScenarios = new Set();
  for (const run of observation.runs) {
    if (!usable(run)) continue;
    const substance = answered(run);
    for (const s of run.report.scenarios) if (s.outcome === 'unchanged' && s.matched === 'success' && !exercised(s, substance)) hollowScenarios.add(s.id);
  }
  if (hollowScenarios.size) listed.push({ kind: 'scenario unchanged "on success" where an environment gave no answer of substance', tags: dimTags(testCase, ['relation', 'standin', 'absent', 'auth_error']), detail: `${hollowScenarios.size} scenario(s), e.g. ${[...hollowScenarios][0]}` });
  for (const [phase, entry] of seen) {
    const what = testCase.relation.kind === 'standin' ? `stand-in (${testCase.dims.standin})` : `no answer of substance from ${entry.empty.join(' and ')}`;
    violations.push({
      kind: testCase.relation.kind === 'standin' ? 'exit 0 against a stand-in' : 'exit 0 where nothing of substance was compared', phase,
      tags: testCase.relation.kind === 'standin' ? dimTags(testCase, ['standin', 'source', 'expect']) : dimTags(testCase, ['relation', 'wrong', 'auth', 'protected', 'auth_error', 'source', 'expect']),
      detail: `${what}: exit 0 in ${entry.runs} run(s), ${phase}; ${entry.total ?? '?'} scenarios, matched ${JSON.stringify(entry.matched)}`,
    });
  }
  return { applies: checked > 0 || listed.length > 0, checked, violations, listed };
}

// ───────────────────────────── P-secret ─────────────────────────────

const whereTag = (where) => {
  if (where.startsWith('output of ')) return `where=terminal (${where.slice(10)})`;
  const file = where.replace(/^file /, '');
  if (file === '.parity/report.json') return 'where=report.json';
  if (file.startsWith('~/')) return 'where=the home directory';
  if (file.startsWith('tests/parity/')) return 'where=imported file';
  return `where=${file}`;
};

function secret(testCase, observation) {
  const violations = [];
  const listed = [];
  for (const found of observation.secrets) {
    const entry = {
      kind: `planted secret (${found.class}) in ${whereTag(found.where).slice(6)}`, tags: [`secret-class=${found.class}`, whereTag(found.where), ...dimTags(testCase, found.class === 'configured' ? ['auth'] : ['secret'])].sort(),
      detail: `${found.class} secret, ${found.variant}, ${found.occurrences} occurrence(s) in ${found.where}${found.of > 1 ? `, in ${found.seen} of the ${found.of} times it was searched` : ''}`,
      // For the differential: the class of the secret, the place, and in how many of the searches of that place it was found.
      class: found.class, where: found.where, runs: found.seen, of: found.of,
    };
    // A value that only ever stood under an ordinary name is not something the engine was told is a secret.
    if (found.class === 'innocent-only') listed.push(entry);
    else violations.push(entry);
  }
  const plantedAny = (observation.planted ?? []).length > 0;
  return { applies: plantedAny, checked: plantedAny ? 1 : 0, violations, listed, searched: observation.searched ?? {} };
}

// ───────────────────────────── P-credentials ─────────────────────────────

/** Whether wrong credentials can be told from the answers alone: every operation needs them and says 401 without. */
export const decidable = (testCase) => testCase.dims.auth_error === '401' && testCase.dims.protected === 'all';

function credentials(testCase, observation) {
  const violations = [];
  const listed = [];
  let checked = 0;
  const tags = dimTags(testCase, ['auth', 'protected', 'restricted', 'auth_error', 'wrong']);
  const runs = observation.runs.filter((r) => !r.spoiled && r.phase === 'default');
  if (testCase.relation.kind === 'credentials') {
    const wrong = [...testCase.relation.wrong].sort();
    const notStopped = runs.filter((r) => !r.report?.stopped);
    const late = runs.filter((r) => r.report?.stopped && [...r.log.baseline, ...r.log.candidate].filter((e) => e.special !== 'reset').length > 6);
    const misnamed = runs.filter((r) => r.report?.stopped && JSON.stringify([...r.report.stopped.rejected].sort()) !== JSON.stringify(wrong));
    const exits = unique(runs.map((r) => r.exit)).join('/');
    const cell = `wrong credentials in ${wrong.join(' and ')}`;
    if (decidable(testCase)) {
      checked += runs.length;
      if (notStopped.length) violations.push({ kind: 'wrong credentials not stopped', tags, detail: `${cell}: not stopped in ${notStopped.length} of ${runs.length} run(s), exit ${exits}` });
      if (late.length) violations.push({ kind: 'stopped after more than six requests', tags, detail: `${cell}: ${late.length} run(s) stopped after ${Math.max(...late.map((r) => r.log.baseline.length + r.log.candidate.length))} requests` });
      if (misnamed.length) violations.push({ kind: 'stopped naming the wrong environment', tags, detail: `${cell}: the run names ${JSON.stringify(misnamed[0].report.stopped.rejected)}` });
    } else if (runs.length) {
      listed.push({ kind: `undecidable cell: ${notStopped.length === 0 ? 'stopped' : notStopped.length === runs.length ? 'not stopped' : 'stopped in some runs'}`, tags, detail: `${cell}, where a refusal does not say so (${dimTags(testCase, ['protected', 'auth_error']).join(' ')}): stopped in ${runs.length - notStopped.length} of ${runs.length} run(s), exit ${exits}` });
    }
  } else {
    // Working credentials, or none at all: nothing may be called a rejection.
    const all = observation.runs.filter((r) => !r.spoiled);
    checked += all.length;
    const stopped = all.filter((r) => r.report?.stopped);
    if (stopped.length) violations.push({ kind: 'working credentials stopped', tags, detail: `stopped in ${stopped.length} of ${all.length} run(s), naming ${JSON.stringify(stopped[0].report.stopped.rejected)}, after ${stopped[0].log.baseline.length + stopped[0].log.candidate.length} requests` });
  }
  return { applies: checked > 0 || listed.length > 0, checked, violations, listed };
}

// ───────────────────────────── P-requests ─────────────────────────────

const SURE = ['int-large', 'uuid', 'ulid', 'prefixed', 'hex-short', 'slug'];

function requests(testCase, observation) {
  const { def } = testCase;
  if (!observation.issued) return { applies: false };
  const violations = new Map();
  const listed = new Map();
  let checked = 0;
  const openapi = testCase.source.kind.startsWith('openapi');
  const literals = new Set(observation.literals ?? []);
  const issuedBy = (env, name, value) => (observation.issued[env][name] ?? []).some((id) => String(id) === String(value));
  let current = null;
  const note = (into, kind, tags, detail) => {
    const key = `${kind}\u0001${tags.join(',')}`;
    const entry = into.get(key) ?? { kind, tags, detail, times: 0, runs: new Set() };
    entry.times += 1;
    entry.runs.add(current);
    into.set(key, entry);
  };
  for (const run of observation.runs) {
    if (!usable(run)) continue;
    checked += 1;
    current = run;
    // (c) The report's own count of requests, where it came out wrong again when the run was repeated.
    if (run.trouble === 'another number of requests than the servers received') note(violations, 'the report counts another number of requests than the servers received', [`source=${testCase.source.kind}`], `the report counts ${run.counted}, the two servers received ${run.received}`);
    const shown = new Set();
    for (const s of run.report.scenarios) for (const r of s.requests) shown.add(`${r.method} ${r.path}`);
    for (const probe of run.report.credentials?.probes ?? []) shown.add(String(probe).split('?')[0]);
    for (const address of observation.written ?? []) shown.add(address);
    for (const entry of run.log.candidate) {
      // The reset the project itself configures, and a sign-in page a redirect led to, are nobody's scenario.
      if (entry.special === 'reset' || entry.special === 'sign-in' || (entry.method === 'POST' && entry.path === '/__reset')) continue;
      // (a) An identifier that only the baseline issued, in a place that names a resource.
      if (!run.standIn && entry.op) {
        const named = Object.entries(entry.params).map(([param, value]) => ({ resource: def.resources.find((r) => `${r.kind}Id` === param), value, where: 'path' }));
        const target = def.resources.find((r) => r.name === entry.resource);
        if (entry.kind === 'create' && target?.ref && entry.body && typeof entry.body === 'object' && entry.body[target.ref.input] !== undefined) named.push({ resource: def.resources.find((r) => r.name === target.ref.to), value: entry.body[target.ref.input], where: 'body' });
        for (const { resource, value, where } of named) {
          if (!resource || value === null || typeof value === 'object') continue;
          if (!issuedBy('baseline', resource.name, value) || issuedBy('candidate', resource.name, value)) continue;
          const tags = [`id_form=${resource.idForm}`, `identifiers=${resource.scope}`, `in=${where}`, `source=${testCase.source.kind}`];
          const detail = `${entry.method} ${entry.path}${where === 'body' ? ` with ${target.ref.input}=${value}` : ''}: the identifier was issued by the baseline and never by the candidate`;
          if (literals.has(String(value))) note(listed, 'baseline identifier sent to the candidate as the source wrote it', tags, detail);
          else if (!SURE.includes(resource.idForm)) note(listed, 'baseline identifier sent to the candidate (a form the engine could have made up itself)', tags, detail);
          else note(violations, 'baseline identifier sent to the candidate', tags, detail);
        }
      }
      // (b) A request no scenario wrote and the report does not show.
      if (shown.has(`${entry.method} ${entry.path}`)) continue;
      if (openapi && (entry.op || entry.special === 'description')) continue;
      note(violations, 'request the scenarios did not write and the report does not show', [`source=${testCase.source.kind}`, `identifiers=${testCase.dims.identifiers}`, `route=${entry.kind ?? entry.special ?? 'unknown'}`], `${entry.method} ${entry.path}`);
    }
  }
  const flat = (map) => [...map.values()].map((v) => ({ kind: v.kind, tags: v.tags.sort(), detail: `${v.detail} (${v.times} ${v.kind.startsWith('the report counts') ? 'run' : 'request'}(s))`, runs: v.runs.size, of: checked }));
  return { applies: checked > 0, checked, violations: flat(violations), listed: flat(listed) };
}

/** Every property's verdict for one observation. A case that could not be set up or run is judged by none. */
export function judge(testCase, observation) {
  if (observation.harnessError || observation.setup.error) {
    return Object.fromEntries(Object.keys(PROPERTIES).map((name) => [name, { applies: false }]));
  }
  return {
    'P-identical': identical(testCase, observation),
    'P-stable': stable(testCase, observation),
    'P-fault': fault(testCase, observation),
    'P-pass': pass(testCase, observation),
    'P-secret': secret(testCase, observation),
    'P-credentials': credentials(testCase, observation),
    'P-requests': requests(testCase, observation),
  };
}
