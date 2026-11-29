// What the acceptance program reads out of what Parity wrote: the figures of a block of
// identical runs, whether a fault was detected, masked or left inconclusive, what a run with
// rejected credentials did, what a stand-in candidate was taken for, which applied pairs
// contradict the rig's own, where faults are planted around a rule, and whether a credential
// is in an output.
//
// Everything here is a pure function of its arguments: nothing runs Parity, starts an
// application, reads a file or a clock. The bodies are the acceptance program's own
// (./acceptance.mjs) as they were when round 1 ran, moved here unaltered so that they can be
// run on saved reports. tests/acceptance/rig/observing.test.mjs holds each of them to the
// round 1 program itself, taken from the repository's history, on round 1's saved reports and
// on altered copies of them, and to round 1's saved figures. ./scoring.mjs turns what these
// return into the criteria.
import { median, operationsIn } from './harness.mjs';
import { countBy } from './reporting.mjs';

export const pathOf = (url) => new URL(url ?? 'http://x/').pathname;
/** Whether a scenario made the request `route` (`GET /users/3`), to either environment. */
export const made = (scenario, route) => scenario.steps.some((step) => [step.candidate, step.baseline].some((side) => side?.request && `${side.request.method} ${pathOf(side.request.url)}` === route));

// ───────────────────────────── onboarding (S4's denominator, S5) ─────────────────────────────

/**
 * What onboarding took and what there was to find: `steps` is what the target's `onboard()`
 * counted, `initOut` what `parity init` printed, `referenceText` the fullest description a
 * person with credentials can get by hand (null when the application serves none) and
 * `served` whether the target has one at all.
 */
export function onboardingOf(steps, initOut, referenceText, served) {
      const discovered = /Found the (.*?) description at (\S+) \((\d+) operations?\)/.exec(initOut);
      const reference = referenceText ? JSON.parse(referenceText) : null;
      const readsInReference = reference ? Object.values(reference.paths ?? {}).filter((item) => item?.get).length : null;
      return {
        commands: steps.commands,
        lines_by_hand: steps.lines,
        notes: steps.notes,
        description_found: discovered ? `${discovered[1]} at ${new URL(discovered[2]).pathname}, ${discovered[3]} operations` : 'none',
        found_operations: discovered ? Number(discovered[3]) : 0,
        reference_operations: referenceText ? operationsIn(referenceText) : null,
        reference_read_operations: readsInReference,
        served_description: served,
      };
}

// ───────────────────────────── a block of identical runs (H4, H6, S1, S2, S4, S6) ─────────────────────────────

/** What one run of a block is remembered by: `run` is what running the binary gave, `r` the report it wrote. */
export const runOf = (run, r) => ({ ms: run.ms, peak_mb: run.peak_mb, summary: r.summary, preflight: r.preflight ?? null, outcomes: Object.fromEntries(r.scenarios.map((s) => [s.id, `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`])) });

/** The figures of a block of identical runs: `runs` as `runOf` gives them, `first` the report of the first of them. */
export function blockOf(runs, first) {
        const everChanged = new Set();
        const variants = {};
        for (const run of runs) for (const [id, outcome] of Object.entries(run.outcomes)) {
          (variants[id] ??= new Set()).add(outcome);
          if (outcome.startsWith('changed')) everChanged.add(id);
        }
        // Amendment 5: a scenario whose outcome differs between identical runs is unstable,
        // unless the only thing it alternates with is "inconclusive because it varies".
        const unstable = [];
        const stochastic = [];
        for (const [id, set] of Object.entries(variants)) {
          if (set.size < 2) continue;
          const others = [...set].filter((o) => o !== 'inconclusive:nondeterministic');
          if (others.length <= 1) stochastic.push(id);
          else unstable.push({ id, outcomes: [...set] });
        }
        const reads = new Set(first.scenarios.filter((s) => (s.source.operation ?? '').startsWith('GET ')).map((s) => s.source.operation));
        const readsReached = new Set(first.scenarios.filter((s) => s.outcome === 'unchanged' && s.matched === 'success' && (s.source.operation ?? '').startsWith('GET ')).map((s) => s.source.operation));
        const reasons = {};
        for (const s of first.scenarios.filter((s) => s.outcome === 'inconclusive')) reasons[s.reason_code ?? 'none'] = (reasons[s.reason_code ?? 'none'] ?? 0) + 1;
        const withProposal = first.scenarios.filter((s) => everChanged.has(s.id) && s.steps.some((st) => st.differences.some((d) => d.proposal))).length;
        return {
          first,
          everChanged,
          stats: {
            runs: runs.length,
            scenarios: first.summary.total,
            requests: first.summary.requests,
            stopped_by_preflight: runs.filter((r) => r.preflight).length,
            unchanged: first.summary.unchanged,
            matched: first.summary.matched,
            equivalence: first.summary.equivalence ?? null,
            inconclusive: first.summary.inconclusive,
            inconclusive_by_reason: reasons,
            errors: first.summary.errors,
            skipped: first.summary.skipped,
            scenarios_changed_in_any_run: everChanged.size,
            of_which_carry_a_proposal: withProposal,
            runs_reporting_a_change: runs.filter((r) => Object.values(r.outcomes).some((o) => o.startsWith('changed'))).length,
            changed_scenarios: [...everChanged].slice(0, 40),
            unstable_scenarios: unstable.slice(0, 40),
            unstable: unstable.length,
            stochastic_identified: stochastic.length,
            read_operations_with_scenarios: reads.size,
            read_operations_reached_on_success: readsReached.size,
            seconds_median: Number((median(runs.map((r) => r.ms)) / 1000).toFixed(2)),
            seconds_max: Number((Math.max(...runs.map((r) => r.ms)) / 1000).toFixed(2)),
            peak_memory_mb: runs.some((r) => r.peak_mb !== null) ? Math.max(...runs.map((r) => r.peak_mb ?? 0)) : null,
            normalized: first.summary.normalized ?? {},
            proposals: (first.suggestions ?? []).map((s) => ({ id: s.rule.id, kind: s.rule.kind, operation: s.rule.operation, path: s.rule.path ?? '', scenarios: s.scenarios.length })),
            rules_in_force: (first.rules ?? []).map((r) => ({ id: r.id, kind: r.kind, applied: r.applied })),
          },
        };
}

// ───────────────────────────── a fault (H1, S3) ─────────────────────────────

/** The routes faults are drawn from: those the candidate answered with JSON that has something to act on. `seen` is the proxy's record. */
export const faultRoutes = (seen) => [...seen.entries()].filter(([, info]) => info.leaves > 0).map(([route]) => route).sort();

/**
 * What the run that had a fault on `route` showed of it. `r` is the report of that run (null
 * when it wrote none) and `noisy` the scenarios that report a change between identical copies
 * anyway. Returns the scenarios that made the faulted request and the four flags recorded
 * with the trial; ./scoring.mjs (`faultTally`) classifies them.
 */
export function faultSeen(r, route, noisy) {
          const involved = (r?.scenarios ?? []).filter((s) => made(s, route));
          return {
            involved,
            flags: {
            detected: involved.some((s) => s.outcome === 'changed' && !noisy.has(s.id)),
            masked: involved.some((s) => s.outcome === 'changed' && noisy.has(s.id)),
            inconclusive: involved.some((s) => s.outcome === 'inconclusive'),
            stopped: Boolean(r?.preflight),
            },
          };
}

/** `$.data[*].created_at` → ['data', '*', 'created_at'] */
export function elements(jsonPath) {
  const out = [];
  for (const part of jsonPath.replace(/^\$\.?/, '').split('.')) {
    if (!part) continue;
    const name = part.replace(/\[[^\]]*\]/g, '');
    if (name) out.push(name);
    for (const _ of part.match(/\[[^\]]*\]/g) ?? []) out.push('*');
  }
  return out;
}

/** The routes the candidate was seen to answer that an operation (`GET /users/{id}`) covers. */
export function routesOf(operation, routes) {
  const [method, template] = operation.split(/\s+/, 2);
  if (!template) return [];
  const plain = template.split('?')[0];
  const pattern = new RegExp(`^${plain.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\\{[^/]+?\\\}|\{\{[^/]+?\}\}|\{[^/]+?\}/g, '[^/]+')}$`);
  return routes.filter((route) => {
    const [m, p] = route.split(' ');
    return m === method && (pattern.test(p) || p.endsWith(plain));
  });
}

/** Faults planted at, and beside, every location a rule covers (amendment 4). `rules` are the rules in force, `routes` what faults are drawn from. */
export function plantedFaults(rules, routes) {
      const planted = [];
      for (const rule of rules ?? []) {
        if (!rule.path) continue;
        for (const route of routesOf(rule.operation, routes).slice(0, 2)) {
          const at = elements(rule.path);
          for (const kind of rule.kind === 'unordered' ? ['array_truncate_here'] : ['null_field', 'type_change', 'drop_field']) {
            planted.push(kind === 'array_truncate_here' ? { route, kind: 'drop_field', at: [...at, '*'], planted: `${rule.kind} ${rule.path}` } : { route, kind, at, planted: `${rule.kind} ${rule.path}` });
          }
          planted.push({ route, kind: 'value_change', at, beside: true, planted: `beside ${rule.kind} ${rule.path}` });
        }
      }
      return planted;
}

// ───────────────────────────── identity (H3) ─────────────────────────────

/**
 * The rig's own pairs (`pairs`: [[baseline identifier, candidate identifier], …]) as a judge of
 * the pairs Parity applied. Only pairs whose identifiers differ can be judged. Returns how
 * many there are and `judge(first)`, which counts the applied pairs of a report against them.
 */
export function identityJudge(pairs) {
        const judge = (first) => {
          const mappings = (first.identity?.mappings ?? []).filter((m) => m.evidence !== 'variable');
          return { mappings, total: first.identity?.mappings_total ?? 0 };
        };
        const truth = pairs.filter(([x, y]) => x !== y);
        const expected = new Map(truth.map(([x, y]) => [String(x), String(y)]));
        return {
          known_pairs: truth.length,
          judge: (first) => {
          const { mappings, total } = judge(first);
          const judged = mappings.filter((m) => expected.has(String(m.baseline)));
          const correct = judged.filter((m) => expected.get(String(m.baseline)) === String(m.candidate)).length;
          return { known_pairs: truth.length, mappings: total, paired_correctly: correct, paired_wrongly: judged.length - correct, beyond_what_the_rig_knows: mappings.length - judged.length, paired_wrongly_by_evidence: countBy(judged.filter((m) => expected.get(String(m.baseline)) !== String(m.candidate)).map((m) => String(m.evidence ?? 'not stated'))) };
          },
        };
}

// ───────────────────────────── rejected credentials (H6) ─────────────────────────────

/** What a run with rejected credentials did. `which` is the side that was spoiled, `r` the report (null when none was written). */
export const wrongRun = (which, r) => ({ which, stopped: Boolean(r?.preflight), rejected: r?.preflight?.rejected ?? [], requests: r?.summary?.requests ?? null, message: r?.preflight?.message ?? null, scenarios_run: r ? r.summary.total - r.summary.skipped : null });

// ───────────────────────────── a candidate that knows nothing (H2) ─────────────────────────────

/**
 * What a run against a stand-in candidate was taken for. `kind` is what the stand-in answers
 * (`json`: `{}`; `html`: a web page), `r` the report, and `empty` the routes whose own answer
 * from the baseline is an empty object.
 */
export function standInFigures(kind, r, empty) {
        // A scenario whose baseline answers are themselves `{}` matches `{}` honestly.
        const honest = (s) => kind === 'json' && s.steps.every((step) => !step.compared || empty.has(`${step.baseline?.request?.method} ${pathOf(step.baseline?.request?.url)}`));
        const all = (r?.scenarios ?? []).filter((s) => s.outcome === 'unchanged' && s.matched === 'success');
        const fabricated = all.filter((s) => !honest(s));
        return { scenarios: r?.summary?.total ?? 0, unchanged_on_success: fabricated.length, baseline_answer_is_itself_empty: all.length - fabricated.length, names: fabricated.slice(0, 20).map((s) => s.name), stopped: Boolean(r?.preflight) };
}

// ───────────────────────────── credentials in outputs (H5) ─────────────────────────────

/** The credentials in use (`secrets`, as the target lists them) searched for in every output (`texts`: where → text). */
export function secretsIn(texts, listed) {
      const secrets = (listed ?? []).filter((s) => typeof s === 'string' && s.length >= 8);
      const leaks = [];
      for (const [where, text] of Object.entries(texts)) for (const [index, secret] of secrets.entries()) if (text.includes(secret)) leaks.push({ where, secret: index });
      return { planted: secrets.length, outputs_searched: Object.keys(texts).length, leaks };
}
