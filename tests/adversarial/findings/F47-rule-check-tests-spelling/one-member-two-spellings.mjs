// F47 alone: the check a rule's path goes through at load reads how the path is spelled, not
// what it selects. A path that names exactly one member is refused, as "a whole answer, an
// object or every element of a list", when the member's name has to be written in brackets.
//
// Written for this record. The review's two scripts for this finding assert other findings with
// it: 09-proposal-statements-false.mjs also needs F23, F24, F31 and F77, and
// 13-loader-checks-spelling-only.mjs also needs F76 and F81.
//
// The answer has four times, each 3 s apart between the environments. A `clock` rule is written
// by hand for each, and `parity validate` is asked whether the rules file loads.
//   control: the rule at `$.data.when` loads.
//   Parts, one per path: the rule at `$.data['when']` (the same member as the control, spelled
//   with brackets), at `$['@timestamp']`, at `$['created at']` and at `$.createdAt['$date']` is
//   refused, although each names one member that holds one time.
// Exit 0 while any of the four is refused and the control loads; exit 1 when all four load;
// exit 3 when the control does not load.
//
// Printed, and deciding nothing: that rules at `$.data` (an object) and `$.items` (a list) load,
// and that `$.*.when` loads and settles every member it matches. What a rule may select is for
// the fix to decide; that one member has one answer whatever its spelling is not.
import { serve, project, environments, parity, compare, controls, parts, finish } from '../../lib/isolated.mjs';

const answerAt = (t) => ({ '@timestamp': t(0), 'created at': t(1), createdAt: { $date: t(2) }, data: { when: t(3), inner: { when: t(4) } }, meta: { when: t(5) }, items: [{ v: 1 }] });
const at = (skew) => (n) => new Date(Date.UTC(2026, 0, 28, 23, 22, 26 + n * 7 + skew)).toISOString().replace('.000Z', 'Z');
const b = await serve((r) => (r.path === '/thing' ? answerAt(at(0)) : undefined));
const c = await serve((r) => (r.path === '/thing' ? answerAt(at(3)) : undefined));
let n = 0;
async function tried(rulePath) {
  const dir = project(`rule-${++n}`, {
    'calls.yaml': 'requests:\n  - { name: thing, path: /thing }\n',
    'parity.yaml': environments(b, c, 'sources:\n  - requests: ./calls.yaml\n'),
    'parity.rules.yaml': `version: 1\nrules:\n  - { id: r-hand, kind: clock, operation: "GET /thing", path: ${JSON.stringify(rulePath)}, seconds: 60 }\n`,
  });
  const validate = await parity(['validate'], dir);
  const said = validate.code === 0 ? '' : `: ${(validate.out.split('\n').find((l) => /error|refus|whole answer/i.test(l)) ?? validate.out.trim().split('\n')[0] ?? '').trim().slice(0, 200)}`;
  let applied = null;
  if (validate.code === 0) applied = (await compare(dir)).report.rules?.[0]?.applied ?? null;
  console.log(`clock rule at ${rulePath}: parity validate exit ${validate.code}${said}${applied === null ? '' : `; applied to ${applied} value${applied === 1 ? '' : 's'}`}`);
  return { loads: validate.code === 0, applied };
}
const plain = await tried('$.data.when');
const bracketed = {};
for (const rulePath of ["$.data['when']", "$['@timestamp']", "$['created at']", "$.createdAt['$date']"]) bracketed[rulePath] = await tried(rulePath);
console.log('\nPrinted only:');
for (const rulePath of ['$.data', '$.items', '$.*.when']) await tried(rulePath);
console.log('');
const control = controls([['a clock rule at `$.data.when` loads and settles that one time', plain.loads && plain.applied === 1]]);
const any = parts(Object.entries(bracketed).map(([rulePath, got]) => [`the rule at ${rulePath}, which names one member, is refused`, !got.loads]));
finish(control && any, control);
