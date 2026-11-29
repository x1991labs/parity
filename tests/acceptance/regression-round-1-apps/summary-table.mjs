#!/usr/bin/env node
// Prints every measure of the kept results in one compact table: the total in bold, then the
// applications in the order Mailpit, Grocy, CTFd, Traccar, Planka. Run from the root of the
// checkout: node tests/acceptance/regression-round-1-apps/summary-table.mjs. It measures nothing.
import { readFileSync } from 'node:fs';
const D = 'tests/acceptance/regression-round-1-apps';
const cols = [['Round 1 (95de69f)', 'tests/acceptance/round-1/results-303d750.json'], ['Phase A (781b38c)', `${D}/781b38c/results-8f123f0.json`], ['Intermediate (d6f55f4, 4 packages)', `${D}/d6f55f4/results-d6f55f4.json`], ['Phase B (36d52d6, 6 packages), as the rig counted', `${D}/36d52d6/results-36d52d6.json`]].map(([label, f]) => ({ label, r: JSON.parse(readFileSync(f, 'utf8')) }));
const names = ['mailpit', 'grocy', 'ctfd', 'traccar', 'planka'];
const app = (c, n) => c.r.applications.find((a) => a.name === n);
const frac = (pairs) => `**${pairs.reduce((s, p) => s + p[0], 0)} of ${pairs.reduce((s, p) => s + p[1], 0)}** (${pairs.map((p) => `${p[0]}/${p[1]}`).join(', ')})`;
const plain = (vals, total = true) => `${total ? `**${vals.reduce((s, v) => s + v, 0)}** ` : ''}(${vals.join(', ')})`;
const quad = (get) => (c) => { const xs = names.map((n) => get(app(c, n))); const t = (k) => xs.reduce((s, x) => s + x[k], 0); return `**${t('detected')} / ${t('inconclusive')} / ${t('masked')} / ${t('concealed')} of ${t('injected')}** (${xs.map((x) => `${x.detected}/${x.inconclusive}/${x.masked}/${x.concealed} of ${x.injected}`).join('; ')})`; };
const rows = [
  ['Scenarios generated', (c) => plain(names.map((n) => app(c, n).default.scenarios))],
  ['S1 changed between identical copies, no rule (any of 20 runs), of scenarios', (c) => frac(names.map((n) => [app(c, n).default.scenarios_changed_in_any_run, app(c, n).default.scenarios]))],
  ['… of those, carrying a proposal', (c) => frac(names.map((n) => [app(c, n).default.of_which_carry_a_proposal, app(c, n).default.scenarios_changed_in_any_run]))],
  ['Inconclusive in the first run, of scenarios', (c) => frac(names.map((n) => [app(c, n).default.inconclusive, app(c, n).default.scenarios]))],
  ['Rules proposed in the first run', (c) => plain(names.map((n) => app(c, n).default.proposals.length))],
  ['S2 identical runs still reporting a change after accepting the proposed rules, of runs', (c) => frac(names.map((n) => [app(c, n).with_rules.runs_reporting_a_change, app(c, n).with_rules.runs]))],
  ['S3/H1 faults, default: detected / inconclusive / masked / concealed of injected', quad((a) => a.default.faults)],
  ['H1 same faults after accepting rules', quad((a) => a.with_rules.faults)],
  ['H1 planted at and beside rules', quad((a) => a.with_rules.planted)],
  ['H2 unchanged on success against the stand-in candidate, of scenarios run', (c) => frac(names.map((n) => [app(c, n).stand_in.json.unchanged_on_success + app(c, n).stand_in.html.unchanged_on_success, app(c, n).stand_in.json.scenarios + app(c, n).stand_in.html.scenarios]))],
  ['H3 wrong pairs; pairs judged of pairs the rig knows (Mailpit, Grocy, Planka)', (c) => { const xs = ['mailpit', 'grocy', 'planka'].map((n) => app(c, n)); return `**${xs.reduce((s, a) => s + (a.default.identity?.paired_wrongly ?? 0) + (a.with_rules.identity?.paired_wrongly ?? 0), 0)} wrong; ${xs.reduce((s, a) => s + a.with_rules.identity.paired_correctly + a.with_rules.identity.paired_wrongly, 0)} of ${xs.reduce((s, a) => s + a.identity_truth.known_pairs, 0)} judged** (${xs.map((a) => `${a.with_rules.identity.paired_correctly + a.with_rules.identity.paired_wrongly}/${a.identity_truth.known_pairs}`).join(', ')})`; }],
  ['H4 scenarios whose outcome differed between the 20 identical runs, both blocks, of scenarios in both', (c) => `${frac(names.map((n) => [app(c, n).default.unstable + app(c, n).with_rules.unstable, app(c, n).default.scenarios + app(c, n).with_rules.scenarios]))}; alternating only with "inconclusive: varies": ${plain(names.map((n) => app(c, n).default.stochastic_identified + app(c, n).with_rules.stochastic_identified))}`],
  ['H6 runs with rejected credentials stopped within 6 requests, of such runs', (c) => frac(names.map((n) => [app(c, n).credentials.wrong.filter((w) => w.stopped && (w.requests ?? 99) <= 6).length, app(c, n).credentials.wrong.length]))],
  ['H6 runs with working credentials wrongly stopped, of such runs', (c) => frac(names.map((n) => [app(c, n).credentials.working_runs_stopped + app(c, n).with_rules.stopped_by_preflight, app(c, n).credentials.working_runs + app(c, n).with_rules.runs]))],
  ['S4 read operations answered successfully, of reads in the served description (Mailpit, Grocy, CTFd)', (c) => frac(['mailpit', 'grocy', 'ctfd'].map((n) => [app(c, n).default.read_operations_reached_on_success, app(c, n).onboarding.reference_read_operations]))],
  ['S5 commands; hand-written lines', (c) => `${plain(names.map((n) => app(c, n).onboarding.commands.length))}; ${plain(names.map((n) => app(c, n).onboarding.lines_by_hand))}`],
  ['S6 median run time, default block, s', (c) => plain(names.map((n) => app(c, n).default.seconds_median), false)],
  ['S6 peak memory, default block, MB', (c) => plain(names.map((n) => app(c, n).default.peak_memory_mb), false)],
];
console.log(`| Measure | ${cols.map((c) => c.label).join(' | ')} |`);
console.log(`|---|${cols.map(() => '---').join('|')}|`);
for (const [label, f] of rows) console.log(`| ${label} | ${cols.map((c) => f(c)).join(' | ')} |`);
