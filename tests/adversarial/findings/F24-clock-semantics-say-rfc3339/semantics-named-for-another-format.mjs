// F24 alone: what a `clock` proposal says stays enforced is the fixed sentence "Both sides must
// have a valid RFC 3339 timestamp here", also for values in the other formats the engine reads
// as a time, none of which is an RFC 3339 timestamp.
//
// Written for this record from the probe made when the finding was verified (one format class
// per project). The review's two scripts for this finding each also need F23 (the evidence of
// the proposal claims a replay that was not made), and one of them F31, F47 and F77 as well.
//
// For each of five formats that are not RFC 3339 (a date-time without a zone, RFC 2822, epoch
// seconds and epoch milliseconds as numbers, epoch seconds as digits in a string) the two
// environments answer times 3 s apart.
//   control, per format: a `clock` rule is proposed for the member.
//   The part, per format: the proposal's `semantics` in the report, or the "compares" line of
//   `parity rules show`, says the values must be "RFC 3339".
// Exit 0 while that is said of any format for which a rule was proposed; exit 1 when it is said
// of none of them; exit 3 when no rule is proposed for any of the five, so that there is no
// sentence to judge.
import { serve, project, environments, parity, compare, verdict, parts, finish } from '../../lib/isolated.mjs';

const T = 1795951736;
const iso = (t) => new Date(t * 1000).toISOString().replace('.000Z', 'Z');
const FORMATS = [
  ['a date-time without a zone', (t) => iso(t).replace('T', ' ').replace('Z', '')],
  ['RFC 2822', (t) => new Date(t * 1000).toUTCString().replace('GMT', '+0000')],
  ['epoch seconds, a number', (t) => t],
  ['epoch milliseconds, a number', (t) => t * 1000],
  ['epoch seconds, digits in a string', (t) => String(t)],
];
const said = [];
let n = 0;
for (const [label, write] of FORMATS) {
  const b = await serve((r) => (r.path === '/thing' ? { name: 'x', updated_at: write(T) } : undefined));
  const c = await serve((r) => (r.path === '/thing' ? { name: 'x', updated_at: write(T + 3) } : undefined));
  const dir = project(`format-${++n}`, { 'calls.yaml': 'requests:\n  - { name: thing, path: /thing }\n', 'parity.yaml': environments(b, c, 'sources:\n  - requests: ./calls.yaml\n') });
  const { report } = await compare(dir);
  const proposal = (report.suggestions ?? []).find((s) => s.rule.kind === 'clock' && s.rule.path === '$.updated_at');
  console.log(`${label}: ${JSON.stringify(write(T))} / ${JSON.stringify(write(T + 3))}: ${verdict(report.scenarios[0])}; clock rule proposed: ${Boolean(proposal)}`);
  if (!proposal) continue;
  const show = await parity(['rules', 'show', proposal.rule.id], dir);
  const compares = (show.out.split('\n').find((l) => l.trim().startsWith('compares')) ?? '').trim();
  console.log(`    report, semantics: ${proposal.semantics}`);
  console.log(`    rules show: ${compares}`);
  said.push([`${label}: the rule is said to require "RFC 3339"`, /RFC 3339/.test(proposal.semantics ?? '') || /RFC 3339/.test(compares)]);
}
console.log('');
console.log(`${said.length ? 'holds        ' : 'DOES NOT HOLD'}: control, a clock rule is proposed for at least one of the five formats (${said.length} of ${FORMATS.length})`);
finish(parts(said), said.length > 0);
