// F77 alone: the two commands a rule is accepted with, `parity rules` and `parity rules accept`,
// print the kind, the scope and one line of semantics. The evidence, what the rule sets aside
// and what it could hide are printed only by `rules show` and the interactive review.
//
// Written for this record from part (d) of the review's 09-proposal-statements-false.mjs, which
// also needs F23, F24, F31 and F47 and stops when any of them is fixed.
//
// What is looked for is the rule's own text, taken from the report of the run that proposed it
// (`suggestions[].rule.evidence`, `.disregards`, `.caution`), so nothing here depends on the
// wording of those sentences.
//   control: a clock rule is proposed, with evidence, and `parity rules show` prints all three texts.
//   The part: `parity rules accept <id>` accepts the rule and leaves out its evidence, what it
//   sets aside, or what it could hide. What the listing `parity rules` prints is shown and
//   decides nothing: the finding is what is on the screen at acceptance.
// Exit 0 while any of the three is missing at acceptance; exit 1 when all three are printed;
// exit 3 when the control does not hold.
import { serve, project, environments, parity, compare, controls, parts, finish } from '../../lib/isolated.mjs';

const b = await serve((r) => (r.path === '/thing' ? { name: 'x', updated_at: '2026-01-28T23:22:26Z' } : undefined));
const c = await serve((r) => (r.path === '/thing' ? { name: 'x', updated_at: '2026-01-28T23:22:29Z' } : undefined));
const dir = project('work', { 'calls.yaml': 'requests:\n  - { name: thing, path: /thing }\n', 'parity.yaml': environments(b, c, 'sources:\n  - requests: ./calls.yaml\n') });
const { report } = await compare(dir);
const proposal = (report.suggestions ?? [])[0];
if (!proposal) {
  console.log('DOES NOT HOLD: control, no rule was proposed for two timestamps 3 s apart');
  finish(false, false);
}
const texts = { evidence: proposal.rule.evidence, 'what it sets aside': proposal.disregards, 'what it could hide': proposal.caution };
console.log(`proposed: ${proposal.rule.id} ${proposal.rule.kind} at ${proposal.rule.operation} ${proposal.rule.path}`);
for (const [what, text] of Object.entries(texts)) console.log(`  ${what}: ${text ?? '(the report has no such text)'}`);

// A sentence is "printed" when its words are there in order, however the terminal wrapped them.
const words = (text) => text.replace(/\s+/g, ' ').trim();
const prints = (out, text) => Boolean(text) && words(out).includes(words(text));
const show = await parity(['rules', 'show', proposal.rule.id], dir);
const list = await parity(['rules'], dir);
const accept = await parity(['rules', 'accept', proposal.rule.id], dir);
const shown = (out) => Object.fromEntries(Object.entries(texts).map(([what, text]) => [what, prints(out, text)]));
console.log(`\n\`parity rules show\` prints: ${JSON.stringify(shown(show.out))}`);
console.log(`\`parity rules\` (exit ${list.code}) prints: ${JSON.stringify(shown(list.out))}`);
console.log(`    ${list.out.split('\n').find((l) => l.includes(proposal.rule.id))?.trim() ?? '(the proposal is not listed)'}`);
console.log(`\`parity rules accept ${proposal.rule.id}\` (exit ${accept.code}) prints: ${JSON.stringify(shown(accept.out))}`);
for (const line of accept.out.trim().split('\n')) console.log(`    ${line.trim()}`);
console.log('');
const control = controls([
  ['the proposal carries its evidence in the report', Boolean(proposal.rule.evidence)],
  ['`parity rules show` prints all three, so each text can be found when it is printed', Object.values(shown(show.out)).every(Boolean)],
]);
const missing = Object.entries(shown(accept.out)).filter(([, printed]) => !printed).map(([what]) => what);
const any = parts([[`\`parity rules accept\` accepts the rule without printing: ${missing.join(', ') || 'nothing is missing'}`, accept.code === 0 && missing.length > 0]]);
finish(control && any, control);
