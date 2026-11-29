#!/usr/bin/env node
// Reads the results the acceptance rig wrote for several engines on the same applications and
// prints them side by side, each figure as a count over its denominator, and then compares the
// runs fault by fault. It measures nothing: it runs no engine and starts no application.
//
//   node tests/acceptance/regression-round-1-apps/compare.mjs \
//     "label=results.json=reports-dir" ["label=results.json=reports-dir" ...]
//
// The fault draws are not stored by the rig (only the faults that were not detected are). They
// are rebuilt here the way scripts/eval/acceptance.mjs draws them: from the seed, the name of
// the application and the sorted list of routes on which the candidate answered JSON with at
// least one scalar. That list is rebuilt from the first report of the default block and is
// only trusted where its length equals `routes_answering_json` in the results and every fault
// the results list as not detected is found among the rebuilt draws.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';
import { FAULT_KINDS, IDENTITY_KINDS, leaves, rng } from '../../../scripts/eval/harness.mjs';

const columns = process.argv.slice(2).filter((a) => a.includes('=')).map((arg) => {
  const [label, file, reports] = arg.split('=');
  return { label, results: JSON.parse(readFileSync(file, 'utf8')), reports };
});
if (columns.length === 0) throw new Error('usage: compare.mjs "label=results.json=reports-dir" ...');
const names = columns[0].results.applications.filter((a) => !a.error).map((a) => a.name).filter((n) => columns.every((c) => c.results.applications.some((a) => a.name === n)));
const app = (c, name) => c.results.applications.find((a) => a.name === name);
const usable = (c, name) => { const a = app(c, name); return a && !a.error ? a : null; };
const firstReport = (c, name, block) => {
  const file = path.join(c.reports, `${name}-${block}-1.json.gz`);
  return existsSync(file) ? JSON.parse(gunzipSync(readFileSync(file)).toString('utf8')) : null;
};

// ───────────────────────────── the table ─────────────────────────────

const of = (n, d) => `${n} of ${d}`;
const tally = (f) => `${f.detected} / ${f.inconclusive} / ${f.masked} / ${f.concealed} of ${f.injected}`;
const rows = [
  ['Scenarios generated', (a) => ({ text: `${a.default.scenarios}`, n: [a.default.scenarios] }), (n) => `${n[0]}`],
  ['Requests in the first default run', (a) => ({ text: `${a.default.requests}`, n: [a.default.requests] }), (n) => `${n[0]}`],
  ['S1: scenarios reported changed between identical copies, no rule accepted (any of 20 runs), of scenarios', (a) => ({ text: of(a.default.scenarios_changed_in_any_run, a.default.scenarios), n: [a.default.scenarios_changed_in_any_run, a.default.scenarios] }), (n) => of(n[0], n[1])],
  ['S1: of those, carrying a proposal', (a) => ({ text: of(a.default.of_which_carry_a_proposal, a.default.scenarios_changed_in_any_run), n: [a.default.of_which_carry_a_proposal, a.default.scenarios_changed_in_any_run] }), (n) => of(n[0], n[1])],
  ['Identical default runs reporting a change, of runs', (a) => ({ text: of(a.default.runs_reporting_a_change, a.default.runs), n: [a.default.runs_reporting_a_change, a.default.runs] }), (n) => of(n[0], n[1])],
  ['Inconclusive scenarios in the first run, of scenarios (by reason)', (a) => ({ text: `${of(a.default.inconclusive, a.default.scenarios)}${a.default.inconclusive ? ` (${Object.entries(a.default.inconclusive_by_reason).map(([k, v]) => `${k} ${v}`).join(', ')})` : ''}`, n: [a.default.inconclusive, a.default.scenarios] }), (n) => of(n[0], n[1])],
  ['Unchanged in the first run, of scenarios (of which on success)', (a) => ({ text: `${of(a.default.unchanged, a.default.scenarios)} (${a.default.matched.success})`, n: [a.default.unchanged, a.default.scenarios, a.default.matched.success] }), (n) => `${of(n[0], n[1])} (${n[2]})`],
  ['Rules proposed in the first run', (a) => ({ text: `${a.default.proposals.length}${a.default.proposals.length ? ` (${kinds(a.default.proposals)})` : ''}`, n: [a.default.proposals.length] }), (n) => `${n[0]}`],
  ['Rules accepted (accept commands)', (a) => ({ text: `${a.rules.accepted} (${a.rules.accept_commands})`, n: [a.rules.accepted, a.rules.accept_commands] }), (n) => `${n[0]} (${n[1]})`],
  ['S2: identical runs still reporting a change after accepting the proposed rules, of runs', (a) => ({ text: of(a.with_rules.runs_reporting_a_change, a.with_rules.runs), n: [a.with_rules.runs_reporting_a_change, a.with_rules.runs] }), (n) => of(n[0], n[1])],
  ['Scenarios changed in any run after accepting rules, of scenarios', (a) => ({ text: of(a.with_rules.scenarios_changed_in_any_run, a.with_rules.scenarios), n: [a.with_rules.scenarios_changed_in_any_run, a.with_rules.scenarios] }), (n) => of(n[0], n[1])],
  ['Inconclusive after accepting rules, first run, of scenarios', (a) => ({ text: of(a.with_rules.inconclusive, a.with_rules.scenarios), n: [a.with_rules.inconclusive, a.with_rules.scenarios] }), (n) => of(n[0], n[1])],
  ['Fault draws; had something to act on (injected)', (a) => ({ text: `${a.default.faults.drawn}; ${a.default.faults.injected} (on ${a.default.faults.routes} of ${a.routes_answering_json} routes)`, n: [a.default.faults.drawn, a.default.faults.injected] }), (n) => `${n[0]}; ${n[1]}`],
  ['S3/H1 default configuration: detected / inconclusive / masked / concealed of injected', (a) => ({ text: tally(a.default.faults), n: nums(a.default.faults) }), (n) => `${n[0]} / ${n[1]} / ${n[2]} / ${n[3]} of ${n[4]}`],
  ['… of which aimed at identifiers and times', (a) => ({ text: tally(a.default.faults.aimed_at_identifiers_and_times), n: nums(a.default.faults.aimed_at_identifiers_and_times) }), (n) => `${n[0]} / ${n[1]} / ${n[2]} / ${n[3]} of ${n[4]}`],
  ['H1 after accepting rules, same faults: detected / inconclusive / masked / concealed of injected', (a) => ({ text: tally(a.with_rules.faults), n: nums(a.with_rules.faults) }), (n) => `${n[0]} / ${n[1]} / ${n[2]} / ${n[3]} of ${n[4]}`],
  ['H1 planted at and beside rules: detected / inconclusive / masked / concealed of injected', (a) => ({ text: tally(a.with_rules.planted), n: nums(a.with_rules.planted) }), (n) => `${n[0]} / ${n[1]} / ${n[2]} / ${n[3]} of ${n[4]}`],
  ['H2: unchanged on success against the stand-in candidate (`{}` + web page), of scenarios run', (a) => ({ text: of(a.stand_in.json.unchanged_on_success + a.stand_in.html.unchanged_on_success, a.stand_in.json.scenarios + a.stand_in.html.scenarios), n: [a.stand_in.json.unchanged_on_success + a.stand_in.html.unchanged_on_success, a.stand_in.json.scenarios + a.stand_in.html.scenarios] }), (n) => of(n[0], n[1])],
  ['H3: wrong pairs; pairs judged, of pairs the rig knows', (a) => {
    if (!a.identity_truth) return { text: 'not judged (same identifiers on both copies)', n: [0, 0, 0] };
    const wrong = (a.default.identity?.paired_wrongly ?? 0) + (a.with_rules.identity?.paired_wrongly ?? 0);
    const judged = (a.with_rules.identity?.paired_correctly ?? 0) + (a.with_rules.identity?.paired_wrongly ?? 0);
    return { text: `${wrong}; ${of(judged, a.identity_truth.known_pairs)}`, n: [wrong, judged, a.identity_truth.known_pairs] };
  }, (n) => `${n[0]}; ${of(n[1], n[2])}`],
  ['Pairs applied: default; after accepting rules', (a) => ({ text: a.identity_truth ? `${a.default.identity?.mappings ?? 0}; ${a.with_rules.identity?.mappings ?? 0}` : 'n/a', n: [a.default.identity?.mappings ?? 0, a.with_rules.identity?.mappings ?? 0] }), (n) => `${n[0]}; ${n[1]}`],
  ['H4: scenarios whose outcome differed between the 20 identical runs (default + with rules), of scenarios in both blocks', (a) => ({ text: `${of(a.default.unstable + a.with_rules.unstable, a.default.scenarios + a.with_rules.scenarios)}${a.default.stochastic_identified + a.with_rules.stochastic_identified ? ` (+${a.default.stochastic_identified + a.with_rules.stochastic_identified} alternating only with "inconclusive: varies")` : ''}`, n: [a.default.unstable + a.with_rules.unstable, a.default.scenarios + a.with_rules.scenarios, a.default.stochastic_identified + a.with_rules.stochastic_identified] }), (n) => `${of(n[0], n[1])} (+${n[2]} alternating only with "inconclusive: varies")`],
  ['H5: occurrences of credentials in outputs; credentials; outputs searched', (a) => ({ text: `${a.secrets.leaks.length}; ${a.secrets.planted}; ${a.secrets.outputs_searched}`, n: [a.secrets.leaks.length, a.secrets.planted, a.secrets.outputs_searched] }), (n) => `${n[0]}; ${n[1]}; ${n[2]}`],
  ['H6: runs with rejected credentials stopped within 6 requests, of such runs', (a) => {
    const wrong = a.credentials?.wrong ?? [];
    const stopped = wrong.filter((w) => w.stopped && (w.requests ?? 99) <= 6).length;
    return { text: `${of(stopped, wrong.length)}${wrong.some((w) => !w.stopped) ? ` (not stopped: ${wrong.filter((w) => !w.stopped).map((w) => `${w.which}, ${w.scenarios_run} scenarios ran`).join('; ')})` : ''}`, n: [stopped, wrong.length] };
  }, (n) => of(n[0], n[1])],
  ['H6: runs with working credentials wrongly stopped, of such runs', (a) => ({ text: of((a.credentials?.working_runs_stopped ?? 0) + (a.with_rules?.stopped_by_preflight ?? 0), (a.credentials?.working_runs ?? 0) + (a.with_rules?.runs ?? 0)), n: [(a.credentials?.working_runs_stopped ?? 0) + (a.with_rules?.stopped_by_preflight ?? 0), (a.credentials?.working_runs ?? 0) + (a.with_rules?.runs ?? 0)] }), (n) => of(n[0], n[1])],
  ['S4: read operations answered successfully, of read operations in the served description', (a) => (a.onboarding.served_description ? { text: of(a.default.read_operations_reached_on_success, a.onboarding.reference_read_operations), n: [a.default.read_operations_reached_on_success, a.onboarding.reference_read_operations] } : { text: `no description served (${a.default.read_operations_reached_on_success} of ${a.default.read_operations_with_scenarios} hand-written reads)`, n: [0, 0] }), (n) => `${of(n[0], n[1])} (applications serving a description)`],
  ['S5: commands; hand-written lines to onboard', (a) => ({ text: `${a.onboarding.commands.length}; ${a.onboarding.lines_by_hand}${a.onboarding.description_found === 'none' && a.onboarding.served_description ? ' (description not found by `init`)' : ''}`, n: [a.onboarding.commands.length, a.onboarding.lines_by_hand] }), (n) => `${n[0]}; ${n[1]}`],
  ['S6: median run time; longest run; peak memory (default block, 20 runs)', (a) => ({ text: `${a.default.seconds_median} s; ${a.default.seconds_max} s; ${a.default.peak_memory_mb} MB`, n: [] }), () => 'see applications'],
  ['S6: the same, after accepting rules', (a) => ({ text: `${a.with_rules.seconds_median} s; ${a.with_rules.seconds_max} s; ${a.with_rules.peak_memory_mb} MB`, n: [] }), () => 'see applications'],
];
function kinds(list) {
  const count = {};
  for (const p of list) count[p.kind] = (count[p.kind] ?? 0) + 1;
  return Object.entries(count).map(([k, v]) => `${k} ${v}`).join(', ');
}
function nums(f) { return [f.detected, f.inconclusive, f.masked, f.concealed, f.injected]; }

console.log(`Engines: ${columns.map((c) => `${c.label} = rig checkout ${c.results.engine.revision.slice(0, 7)}, last engine commit ${c.results.engine.last_engine_commit.slice(0, 7)}, binary built ${c.results.engine.binary_built}`).join('; ')}.`);
console.log(`Settings: ${columns.map((c) => `${c.label}: ${c.results.repeats} identical runs, ${c.results.fault_draws} fault draws, seed ${c.results.seed}`).join('; ')}.\n`);
for (const name of [...names, 'TOTAL']) {
  console.log(`\n### ${name === 'TOTAL' ? `Total of ${names.length} applications (${names.join(', ')})` : name}\n`);
  console.log(`| Measure | ${columns.map((c) => c.label).join(' | ')} |`);
  console.log(`|---|${columns.map(() => '---').join('|')}|`);
  for (const [label, cell, total] of rows) {
    const cells = columns.map((c) => {
      if (name !== 'TOTAL') { const a = usable(c, name); return a ? cell(a).text : `no result (${String(app(c, name)?.error ?? 'not run').split('\n')[0].slice(0, 80)})`; }
      const parts = names.map((n) => usable(c, n)).filter(Boolean).map((a) => cell(a).n);
      if (parts.length === 0 || parts[0].length === 0) return total([]);
      const summed = parts[0].map((_, i) => parts.reduce((sum, p) => sum + (p[i] ?? 0), 0));
      return `${total(summed)}${parts.length < names.length ? ` (${parts.length} applications)` : ''}`;
    });
    console.log(`| ${label} | ${cells.join(' | ')} |`);
  }
}

// ───────────────────────────── criteria as the rig printed them ─────────────────────────────

console.log('\n### Criteria as each run printed them\n');
console.log(`| Criterion | ${columns.map((c) => c.label).join(' | ')} |`);
console.log(`|---|${columns.map(() => '---').join('|')}|`);
for (const id of columns[0].results.criteria.map((c) => c.id)) {
  console.log(`| ${id} | ${columns.map((c) => { const x = c.results.criteria.find((k) => k.id === id); return x ? `${x.met ? 'met' : 'NOT met'}: ${x.detail}` : 'n/a'; }).join(' | ')} |`);
}

// ───────────────────────────── scenario by scenario ─────────────────────────────

// Scenarios are matched by their identifier; an identifier an installation generated (a run of
// 15 or more digits in a hand-written request) is replaced by a placeholder, and scenarios that
// then share a name are matched in order.
const outcomeOf = (s) => `${s.outcome}${s.reason_code ? `: ${s.reason_code}` : ''}${s.outcome === 'unchanged' ? ` (${s.matched === 'success' ? 'on success' : `on an error: ${s.matched}`})` : ''}`;
function keyed(report) {
  const seen = {};
  const map = new Map();
  for (const s of report.scenarios) {
    const base = s.id.replace(/\d{15,}/g, '{id}');
    seen[base] = (seen[base] ?? 0) + 1;
    map.set(`${base}#${seen[base]}`, s);
  }
  return map;
}
console.log('\n## Scenario by scenario\n');
console.log('How the outcome of each scenario moved from one column to the next, and from the first column to each later one, in the first report of each block of identical runs. A scenario not listed has the same outcome in both.\n');
console.log('| Application | Block | From → to | Scenarios |');
console.log('|---|---|---|---|');
for (const name of names) for (const [block, title] of [['default', 'default'], ['with-rules', 'rules accepted']]) {
  // Each column against the one before it, and against the first.
  const pairs = [];
  for (let i = 1; i < columns.length; i++) { pairs.push([columns[i - 1], columns[i]]); if (i > 1) pairs.push([columns[0], columns[i]]); }
  for (const [from, c] of pairs) {
    const first = firstReport(from, name, block);
    const later = firstReport(c, name, block);
    if (!first || !later) { console.log(`| ${name} | ${title} | ${from.label} → ${c.label} | no kept report |`); continue; }
    const [a, b] = [keyed(first), keyed(later)];
    const moves = {};
    let unmatched = 0;
    for (const [key, s] of b) {
      const o = a.get(key);
      if (!o) { unmatched += 1; continue; }
      if (outcomeOf(o) !== outcomeOf(s)) moves[`${outcomeOf(o)} → ${outcomeOf(s)}`] = (moves[`${outcomeOf(o)} → ${outcomeOf(s)}`] ?? 0) + 1;
    }
    const gone = [...a.keys()].filter((k) => !b.has(k)).length;
    const text = Object.entries(moves).map(([k, v]) => `${v}: ${k}`).join('; ') || 'none moved';
    console.log(`| ${name} | ${title} | ${from.label} → ${c.label} | ${text} (of ${b.size}${unmatched || gone ? `; ${unmatched} scenarios only in the later run, ${gone} only in the earlier` : ''}) |`);
  }
}

// ───────────────────────────── fault by fault ─────────────────────────────

const pathOf = (url) => new URL(url ?? 'http://x/').pathname;
const made = (scenario, route) => scenario.steps.some((step) => [step.candidate, step.baseline].some((side) => side?.request && `${side.request.method} ${pathOf(side.request.url)}` === route));

/**
 * Routes on which the candidate answered JSON with at least one scalar, as far as the first
 * report shows. A report keeps a body only where it reports a difference; elsewhere it keeps
 * the size. A JSON answer whose body was not kept is taken to hold a scalar when it is longer
 * than five bytes (`{}` and `[]` are two; `null`, `true` and `false`, which are not objects,
 * are four and five), unless it is listed in STRUCTURE_ONLY.
 */
// Answers that are objects with no scalar in them (only empty lists), established by asking
// the application itself: see the README of the run. `leaves()` of the rig finds nothing there.
const STRUCTURE_ONLY = { planka: ['GET /api/notifications'] };
function routesFrom(report, name) {
  const seen = new Map();
  for (const s of report.scenarios) for (const step of s.steps) {
    const side = step.candidate;
    if (!side?.request || !side.response) continue;
    const { status, body, headers, body_bytes: bytes } = side.response;
    if (!(status >= 200 && status < 300) || !/json/.test(String(headers?.['content-type'] ?? ''))) continue;
    const route = `${side.request.method} ${pathOf(side.request.url)}`;
    const holds = body !== undefined ? body !== null && typeof body === 'object' && leaves(body).length > 0 : (bytes ?? 0) > 5 && !(STRUCTURE_ONLY[name] ?? []).includes(route);
    seen.set(route, (seen.get(route) ?? false) || holds);
  }
  return [...seen.entries()].filter(([, holds]) => holds).map(([route]) => route).sort();
}

// Kinds that act on any answer of a route in the list; the others need a list, an identifier,
// a past time or a value that is not already null (see `applyFault` in scripts/eval/harness.mjs).
const ALWAYS = ['drop_field', 'type_change', 'value_change', 'status_change'];

function drawsFor(c, name) {
  const a = usable(c, name);
  const report = firstReport(c, name, 'default');
  if (!a || !report) return { ok: false, why: 'no result or no kept report' };
  const routes = routesFrom(report, name);
  if (routes.length !== a.routes_answering_json) return { ok: false, why: `the first report shows ${routes.length} routes answering JSON, the rig counted ${a.routes_answering_json} over the block`, routes };
  const random = rng(c.results.seed + createHash('sha256').update(name).digest()[0]);
  const draws = [];
  for (let i = 0; i < c.results.fault_draws && routes.length > 0; i++) {
    const kindsOf = i % 3 === 2 ? IDENTITY_KINDS : FAULT_KINDS.filter((k) => !IDENTITY_KINDS.includes(k));
    draws.push({ n: i + 1, route: routes[Math.floor(random() * routes.length)], kind: kindsOf[Math.floor(random() * kindsOf.length)], leaf: Math.floor(random() * 1000) });
  }
  const outcomes = {};
  let ok = true;
  const notes = [];
  for (const block of ['default', 'with_rules']) {
    const out = draws.map(() => ({ outcome: null }));
    // The rig lists the faults it did not detect in the order it drew them.
    let from = 0;
    for (const miss of a[block].faults.not_detected) {
      const i = draws.findIndex((d, k) => k >= from && d.route === miss.route && d.kind === miss.kind && out[k].outcome === null);
      if (i < 0) { ok = false; notes.push(`${block}: ${miss.kind} on ${miss.route} is not among the rebuilt draws`); continue; }
      out[i] = { outcome: miss.outcome, field: miss.field, applied: true };
      from = i + 1;
    }
    const open = out.filter((x) => x.outcome === null).length;
    if (open !== a[block].faults.detected + a[block].faults.not_applicable) {
      ok = false;
      notes.push(`${block}: ${open} rebuilt draws are not listed as missed; the rig counted ${a[block].faults.detected} detected and ${a[block].faults.not_applicable} with nothing to act on`);
    }
    outcomes[block] = out;
  }
  return { ok, why: notes.join('; '), draws, outcomes, routes, app: a };
}

/**
 * Settles the draws no result lists as missed: detected, or nothing to act on. A draw of a kind
 * that always acts is detected. A draw that some run lists as missed was applied there, so the
 * answer gives it something to act on in every run of the same draws; unlisted, it was detected.
 * The rest are settled by the rig's count of draws with nothing to act on where that count
 * leaves no choice, and are otherwise left open (the same in every column).
 */
function settle(built, same) {
  const acted = new Set();
  if (same) for (const b of built) for (const block of ['default', 'with_rules']) b.outcomes[block].forEach((x, i) => { if (x.applied) acted.add(i); });
  for (const b of built) for (const block of ['default', 'with_rules']) {
    const out = b.outcomes[block];
    const open = out.map((x, i) => (x.outcome === null ? i : -1)).filter((i) => i >= 0);
    const unsure = open.filter((i) => !ALWAYS.includes(b.draws[i].kind) && !acted.has(i));
    for (const i of open) if (!unsure.includes(i)) out[i].outcome = 'detected';
    const idle = b.app[block].faults.not_applicable;
    for (const i of unsure) out[i].outcome = idle === 0 ? 'detected' : idle === unsure.length ? 'nothing to act on' : 'detected, or nothing to act on';
    if (idle > unsure.length) {
      b.ok = false;
      b.why = `${b.why ? `${b.why}; ` : ''}${block}: the rig counted ${idle} draws with nothing to act on, and only ${unsure.length} of the unlisted draws are of a kind that can find nothing in an answer: in the other runs the faulted request was not answered at all`;
    }
  }
}

const normal = (p) => String(p ?? '').replace(/\[\d+\]/g, '[*]');
const scenariosOn = (c, name, block, route) => {
  const report = firstReport(c, name, block === 'with_rules' ? 'with-rules' : 'default');
  if (!report) return 'no kept report';
  const involved = report.scenarios.filter((s) => made(s, route));
  if (involved.length === 0) return 'no scenario makes this request in the first report of the block';
  const groups = {};
  for (const s of involved) { const key = `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`; (groups[key] ??= []).push(s); }
  return Object.entries(groups).map(([key, list]) => {
    if (key.startsWith('unchanged')) return `${list.length} unchanged`;
    if (key.startsWith('changed')) {
      const paths = [...new Set(list.flatMap((s) => s.steps.flatMap((st) => st.differences.map((d) => (d.path ? normal(d.path) : d.kind)))))];
      return `${list.length} changed between identical copies (differences at ${paths.slice(0, 6).join(', ')}${paths.length > 6 ? `, and ${paths.length - 6} more` : ''})`;
    }
    return `${list.length} ${key} ("${String(list[0].reason ?? '').replace(/\s+/g, ' ').slice(0, 200)}…")`;
  }).join('; ') + rulesOn(report, involved);
};
/** The accepted rules on the operations of these scenarios: what a fault there is compared under. */
function rulesOn(report, involved) {
  const operations = new Set(involved.map((s) => s.source?.operation).filter(Boolean));
  const rules = (report.rules ?? []).filter((r) => operations.has(r.operation));
  return rules.length ? `; accepted rules on the operation: ${rules.map((r) => `${r.kind} at ${r.path || 'the resources listed'}`).join(', ')}` : '';
}

console.log('\n## Fault by fault\n');
console.log('Each outcome is the rig\'s: detected, inconclusive, masked (reported as changed only by a scenario that reports a change between identical copies too) or concealed. The reasons are read from the first report of the block concerned, which is the report the rig keeps; the reports of the fault runs themselves are not kept.');
for (const name of names) {
  console.log(`\n### ${name}\n`);
  const built = columns.map((c) => drawsFor(c, name));
  const good = built.every((b) => b.draws);
  const same = good && built.every((b) => JSON.stringify(b.draws.map((d) => [d.route, d.kind, d.leaf])) === JSON.stringify(built[0].draws.map((d) => [d.route, d.kind, d.leaf])));
  if (good) settle(built, same);
  for (const [i, b] of built.entries()) console.log(`- ${columns[i].label}: ${b.ok ? `draws rebuilt; every fault the rig lists as not detected is among them, in order, and the counts agree in both blocks (${b.routes.length} routes)` : `draws NOT rebuilt reliably: ${b.why}`}`);
  if (!good) { console.log('- no fault-by-fault comparison for this application'); continue; }
  console.log(`- the ${built[0].draws.length} draws are ${same ? 'the same in every column' : 'NOT the same in every column (the routes reached differ, so the same seed chose different faults)'}`);
  if (!same) {
    const union = [...new Set(built.flatMap((o) => o.routes))];
    for (const [i, b] of built.entries()) {
      const missing = union.filter((r) => !b.routes.includes(r));
      if (missing.length) console.log(`  - routes on which the candidate answered JSON in another column and not in ${columns[i].label}: ${missing.slice(0, 12).join(', ')}${missing.length > 12 ? `, and ${missing.length - 12} more` : ''}`);
    }
  }
  const blocks = [['default', 'default'], ['with_rules', 'rules accepted']];
  console.log(`\n| # | Fault | Location | ${blocks.flatMap(([, title]) => columns.map((c) => `${title}: ${c.label}`)).join(' | ')} |`);
  console.log(`|---|---|---|${blocks.flatMap(() => columns.map(() => '---')).join('|')}|`);
  const changed = { default: [], with_rules: [] };
  for (let i = 0; i < built[0].draws.length; i++) {
    const d = built[0].draws[i];
    const field = built.flatMap((b) => [b.outcomes.default[i].field, b.outcomes.with_rules[i].field]).find(Boolean) ?? '';
    const row = [];
    for (const [block] of blocks) {
      const cells = built.map((b) => (same ? b.outcomes[block][i].outcome : `${b.draws[i].kind} on ${b.draws[i].route}: ${b.outcomes[block][i].outcome}`));
      const differs = same && new Set(cells).size > 1;
      if (differs) changed[block].push({ d, cells, field });
      row.push(...cells.map((x) => (differs ? `**${x}**` : x)));
    }
    console.log(`| ${d.n} | ${same ? `${d.kind} on ${d.route}` : 'draw'} | ${same ? field : ''} | ${row.join(' | ')} |`);
  }
  if (!same) continue;
  for (const [block, title] of blocks) {
    console.log(`\n${title}: ${changed[block].length} of ${built[0].draws.length} draws have a different outcome between the columns${changed[block].length ? ':' : '.'}`);
    for (const { d, cells, field } of changed[block]) {
      console.log(`- #${d.n} ${d.kind} on ${d.route}${field ? ` at ${field}` : ''}: ${cells.map((x, i) => `${columns[i].label}: ${x}`).join('; ')}`);
      for (const [i, c] of columns.entries()) console.log(`  - ${c.label}, scenarios making this request: ${scenariosOn(c, name, block, built[i].draws[d.n - 1].route)}`);
    }
  }
  // Planted faults follow the rules in force, which differ between engines.
  console.log('\nPlanted at and beside rules (the plantings follow the rules each engine had in force, so they are the same faults only where the rules are the same):\n');
  for (const c of columns) {
    const a = usable(c, name);
    const rules = (firstReport(c, name, 'with-rules')?.rules ?? []).map((r) => `${r.kind} ${r.operation} ${r.path ?? ''}`.trim());
    console.log(`- ${c.label}: ${rules.length} rules in force${rules.length ? ` (${rules.join('; ')})` : ''}; planted ${a.with_rules.planted.drawn}, ${a.with_rules.planted.injected} had something to act on: ${tally(a.with_rules.planted)} (detected / inconclusive / masked / concealed)`);
    for (const miss of a.with_rules.planted.not_detected) console.log(`  - ${miss.outcome}: ${miss.kind} on ${miss.route} at ${miss.field} [${miss.planted}]`);
  }
}
