// F49 alone: `comparison.ignore: ["$"]`, a path that covers the whole answer, is accepted
// without a word, and from then on no JSON answer of the project is compared.
//
// Written for this record. The review's script for this finding
// (05-advised-whole-answer-ignore.mjs) first needs the engine to advise that ignore (F22) and
// last needs the skipped answers to be classed `observed` (F58): it stops when either is fixed.
// Here the user writes the ignore, whoever advised it, and the class is printed and not asserted.
//
//   control: without the ignore, each of the four replaced answers is a change.
//   The part: `parity validate` exits 0 and says nothing about the ignore, and with it a price
//   of 9999, `{}`, a list and a string in place of the object are each `unchanged`, exit 0,
//   with no warning in the report or on the terminal.
// Exit 0 while that holds; exit 1 when the path is refused, or warned about, or no longer hides
// the answers; exit 3 when the control does not hold.
import { serve, project, environments, parity, compare, verdict, controls, parts, finish } from '../../lib/isolated.mjs';

const product = { name: 'Widget', price: 10, owner: { id: 7 } };
const replaced = [['price 10 -> 9999', { ...product, price: 9999 }], ['the answer is {}', {}], ['the answer is a list', []], ['the answer is "gone"', 'gone']];
let candidate = product;
const b = await serve((r) => (r.path === '/product' ? product : undefined));
const c = await serve((r) => (r.path === '/product' ? candidate : undefined));
const files = (rest) => ({ 'calls.yaml': 'requests:\n  - { name: product, path: /product }\n', 'parity.yaml': environments(b, c, `sources:\n  - requests: ./calls.yaml\n${rest}`) });
const mentions = (text) => /ignor/i.test(text);

const plain = project('control', files(''));
const withIgnore = project('whole-answer', files('comparison:\n  ignore: ["$"]\n'));
const validate = await parity(['validate'], withIgnore);
console.log(`comparison.ignore: ["$"]: parity validate exit ${validate.code}; it mentions the ignore: ${mentions(validate.out)}`);

let changedWithout = 0;
let hidden = 0;
let warned = validate.code !== 0 || mentions(validate.out);
for (const [label, body] of replaced) {
  candidate = body;
  const control = (await compare(plain)).report.scenarios[0];
  if (control.outcome === 'changed') changedWithout += 1;
  const run = await compare(withIgnore, { quiet: false, refusalPossible: true });
  if (!run.report) {
    console.log(`  ${label}: without the ignore ${control.outcome}; with it the run is refused (exit ${run.code})`);
    warned = true;
    continue;
  }
  const s = run.report.scenarios[0];
  const warnings = (run.report.policy?.warnings ?? []).filter(mentions);
  if (warnings.length || mentions(run.out)) warned = true;
  if (s.outcome === 'unchanged' && run.code === 0) hidden += 1;
  console.log(`  ${label}: without the ignore ${control.outcome}; with it exit ${run.code}, ${verdict(s)}; warnings about it ${JSON.stringify(warnings)}; the terminal mentions it: ${mentions(run.out)}`);
}
console.log('');
const control = controls([[`each of the ${replaced.length} replaced answers is a change when nothing is ignored`, changedWithout === replaced.length]]);
const any = parts([[`a whole-answer ignore is accepted without a word and hides ${hidden} of ${replaced.length} replaced answers`, !warned && hidden > 0]]);
finish(control && any, control);
