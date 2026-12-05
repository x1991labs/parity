// F58 alone: what `comparison.ignore` skips leaves no count and no class. The ignore here is one
// the user wrote (not the one `parity init` writes: that is F04) and names one member (not the
// whole answer: that is F49), so nothing but the missing tally is asserted.
//
// Written for this record. The review's scripts for this finding assert other findings with it
// (05-advised-whole-answer-ignore.mjs needs F22 and F49 too) or do not assert the class at all.
//
//   control: without the ignore, the candidate's different `data` is a change.
//   A. `ignore: ["$.data"]`: the same difference is skipped and the scenario is classed
//      `observed` ("the two answers are the same, value for value").
//   B. `ignore: ["$.status", "$.data"]`: every member the answer has is skipped, nothing was
//      compared, and the scenario is still `observed`.
// Exit 0 while A or B is classed `observed` and the control holds; exit 1 when neither is;
// exit 3 when the control does not hold.
import { serve, project, environments, compare, verdict, controls, parts, finish } from '../../lib/isolated.mjs';

const product = (price, owner) => ({ status: 'ok', data: { name: 'Widget', price, owner: { id: owner } } });
const b = await serve((r) => (r.path === '/product' ? product(10, 7) : undefined));
const c = await serve((r) => (r.path === '/product' ? product(9999, 8) : undefined));
const files = (rest) => ({ 'calls.yaml': 'requests:\n  - { name: product, path: /product }\n', 'parity.yaml': environments(b, c, `sources:\n  - requests: ./calls.yaml\n${rest}`) });

const plain = (await compare(project('control', files('')))).report.scenarios[0];
console.log(`no ignore: ${verdict(plain)}; differences at ${plain.steps.flatMap((step) => step.differences.map((d) => d.path)).join(', ') || 'none'}`);

const observed = {};
for (const [label, ignore] of [['A', ['$.data']], ['B', ['$.status', '$.data']]]) {
  const run = await compare(project(`ignore-${label}`, files(`comparison:\n  ignore: ${JSON.stringify(ignore)}\n`)));
  const s = run.report.scenarios[0];
  observed[label] = s.outcome === 'unchanged' && s.equivalence === 'observed';
  console.log(`${label}. ignore ${JSON.stringify(ignore)}: exit ${run.code}; ${verdict(s)}; summary.equivalence ${JSON.stringify(run.report.summary.equivalence)}; summary.normalized ${JSON.stringify(run.report.summary.normalized ?? {})}`);
}
console.log('');
const control = controls([['the difference under `$.data` is a change when nothing is ignored', plain.outcome === 'changed']]);
const any = parts([
  ['A, a scenario whose differing member was skipped is classed `observed`', observed.A],
  ['B, a scenario of which nothing was compared is classed `observed`', observed.B],
]);
finish(control && any, control);
