// F21, verification probe 2. Hand-written workflows whose steps carry a `name`.
//  (a) an `unordered` rule accepted on the evidence of GET /tags (step "List") is applied to
//      GET /ranking (step "List" in another workflow): a reorder there goes from `changed` to `unchanged`.
//  (b) counterfactual for the clock case: what does a 45 s shift on POST /refunds report with NO rule?
//  (c) renaming the step the rule was accepted for detaches the rule.
//  (d) a step with no `name:` — what is the rule's operation then?
import { serve, closeAll, fresh, put, compare, parity, rows, proposals, diffs, verdict } from '../../lib/rule-scope.mjs';

const state = { rankingReordered: false, refundLate: 0 };
const T0 = Date.parse('2026-11-01T10:00:00.000Z');
const api = (candidate) => (method, p) => {
  if (method === 'GET' && p === '/tags') return { json: { items: candidate ? ['c', 'a', 'b'] : ['a', 'b', 'c'] } }; // a set: order is the environment's
  if (method === 'GET' && p === '/ranking') return { json: { items: candidate && state.rankingReordered ? ['bronze', 'gold', 'silver'] : ['gold', 'silver', 'bronze'] } }; // order IS the behaviour
  if (method === 'POST' && p === '/invoices') return { status: 201, json: { number: 'INV-1', created_at: new Date(T0 + (candidate ? 1000 : 0)).toISOString() } };
  if (method === 'POST' && p === '/refunds') return { status: 201, json: { number: 'REF-1', created_at: new Date(T0 + (candidate ? state.refundLate * 1000 : 0)).toISOString() } };
  return undefined;
};
const b = await serve(api(false));
const c = await serve(api(true));
const config = (dir) => put(dir, 'parity.yaml', `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - workflows: ./flows/\n`);
const flow = (name, stepName, request) => `name: ${name}\nsteps:\n  - id: s1\n${stepName ? `    name: ${stepName}\n` : ''}    request: ${request}\n`;
let ok = true;
const check = (label, pass) => { console.log(`${pass ? 'HOLDS' : 'DOES NOT HOLD'}: ${label}`); ok &&= pass; };

// ── (a) unordered ──
{
  const dir = fresh('work-v2a');
  config(dir);
  put(dir, 'flows/tags.yaml', flow('Tags', 'List', 'GET /tags'));
  put(dir, 'flows/ranking.yaml', flow('Ranking', 'List', 'GET /ranking'));
  // Counterfactual first: the ranking regression with no rule at all.
  state.rankingReordered = true;
  const bare = await compare(dir);
  const bareRanking = bare.report.scenarios.find((s) => s.name === 'Ranking');
  console.log(`(a) no rule, ranking reordered by the candidate: ${rows(bare.report).join(' | ')}; exit ${bare.exit}`);
  state.rankingReordered = false;
  const r1 = await compare(dir);
  console.log(`(a) run 1 (ranking identical, tags in another order): ${rows(r1.report).join(' | ')}`);
  for (const p of proposals(r1.report)) console.log('    proposed: ' + p);
  const rule = r1.report.suggestions.find((s) => s.rule.kind === 'unordered')?.rule;
  const show = await parity(['rules', 'show', rule.id], dir);
  console.log('    ' + show.out.split('\n').filter((l) => /scope|changes/.test(l)).map((l) => l.trim()).join('\n    '));
  await parity(['rules', 'accept', rule.id], dir);
  state.rankingReordered = true;
  const r2 = await compare(dir);
  const ranking = r2.report.scenarios.find((s) => s.name === 'Ranking');
  console.log(`(a) run 2 (rule accepted on the evidence of workflow:tags; candidate now reorders GET /ranking): ${rows(r2.report).join(' | ')}; exit ${r2.exit}`);
  console.log(`    Ranking step settled by: ${JSON.stringify(ranking.steps[0].normalized?.approved)}; differences: ${ranking.steps[0].differences.length}`);
  check('without the rule the reorder of GET /ranking is reported as changed', bareRanking.outcome === 'changed');
  check('the proposal names only workflow:tags as evidence and scope `List`', JSON.stringify(r1.report.suggestions.find((s) => s.rule.id === rule.id).scenarios) === '["workflow:tags"]' && rule.operation === 'List');
  check('with the rule accepted for Tags, the reorder of GET /ranking is reported unchanged (approved)', ranking.outcome === 'unchanged' && ranking.equivalence === 'approved');
  state.rankingReordered = false;
}

// ── (b) clock counterfactual ──
{
  const dir = fresh('work-v2b');
  config(dir);
  put(dir, 'flows/refund.yaml', flow('Refund', 'Create', 'POST /refunds'));
  state.refundLate = 45;
  const bare = await compare(dir);
  const refund = bare.report.scenarios[0];
  console.log(`\n(b) no rule, POST /refunds stamped 45 s late: ${verdict(refund)}; ${diffs(refund).join('; ')}; exit ${bare.exit}`);
  check('without any rule the 45 s shift is inconclusive:rule_needed (not changed, not unchanged)', refund.outcome === 'inconclusive' && refund.reason_code === 'rule_needed');
  state.refundLate = 0;
}

// ── (c) rename detaches ──
{
  const dir = fresh('work-v2c');
  config(dir);
  put(dir, 'flows/invoice.yaml', flow('Invoice', 'Create', 'POST /invoices'));
  const r1 = await compare(dir);
  const rule = r1.report.suggestions[0].rule;
  await parity(['rules', 'accept', rule.id], dir);
  const r2 = await compare(dir);
  console.log(`\n(c) rule ${rule.id} (\`${rule.operation}\` ${rule.path}) accepted: ${rows(r2.report).join(' | ')}; applied ${r2.report.rules[0].applied}`);
  put(dir, 'flows/invoice.yaml', flow('Invoice', 'Create the invoice', 'POST /invoices')); // only the label changes
  const r3 = await compare(dir);
  console.log(`(c) step renamed "Create" -> "Create the invoice", same request: ${rows(r3.report).join(' | ')}; rule applied ${r3.report.rules[0].applied}`);
  for (const p of proposals(r3.report)) console.log('    proposed again as: ' + p);
  console.log('    warnings: ' + JSON.stringify((r3.report.policy?.warnings ?? []).filter((w) => /decided nothing/.test(w)).map((w) => w.slice(0, 160))));
  check('after a rename the accepted rule decides nothing and the scenario is inconclusive again under a new rule id', r3.report.rules[0].applied === 0 && r3.report.scenarios[0].outcome === 'inconclusive' && r3.report.suggestions[0].rule.id !== rule.id);
}

// ── (d) a step without a name ──
{
  const dir = fresh('work-v2d');
  config(dir);
  put(dir, 'flows/invoice.yaml', flow('Invoice', null, 'POST /invoices'));
  const r1 = await compare(dir);
  const rule = r1.report.suggestions[0].rule;
  console.log(`\n(d) the same step with no \`name:\`: proposal operation is ${JSON.stringify(rule.operation)}`);
  check('an unnamed workflow step is keyed by method and address as written', rule.operation === 'POST /invoices');
}
closeAll();
console.log(`\nall statements hold: ${ok}`);
setTimeout(() => process.exit(ok ? 0 : 1), 50);
