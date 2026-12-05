// F65 alone: a scenario that matched only because its request was rewritten for the candidate
// through an identifier pair is classed `observed` ("the two answers are the same, value for
// value; nobody decided"), as if no correspondence had been used.
//
// Written for this record: the review left this finding with no script of its own. The facts
// were printed by two scripts whose exit codes assert other findings
// (09-report-surfaces-for-a-rewritten-request.mjs: F37 and F64; 01-cross-kind-rewrite.mjs: F05).
//
// Users are paired by a declared key (email); the baseline's 17 is the candidate's 23. Two
// requests name that user without being the user's own item read: `GET /users/17/audit` (under
// the user's address) and `GET /audit?user=17` (a query value). Each is rewritten for the
// candidate, and only then do the two answers agree: the candidate has no user 17 and answers
// 404 to either request as written.
//   control, per request: the request compared went to the candidate under the candidate's own
//   identifier, and the report says it was resolved through the pair.
//   Parts, per request: the scenario is `unchanged` and classed `observed`.
// Exit 0 while that holds for either request whose control holds; exit 1 when it holds for
// neither; exit 3 when neither request is rewritten any more, which shows nothing about this
// finding.
//
// Printed, and deciding nothing: the `applied` count of the pair, which the finding says is
// raised by every request built and not only by values compared. What the right number is
// depends on the fix.
import { serve, answer, project, environments, compare, verdict, sent, finish } from '../../lib/isolated.mjs';

const users = (ids) => [{ id: ids[0], email: 'ada@example.test', name: 'Ada' }, { id: ids[1], email: 'bob@example.test', name: 'Bob' }];
const api = (ids) => (r) => {
  const known = (id) => users(ids).some((u) => String(u.id) === id);
  const audit = (id) => (known(id) ? { entries: 3, last: 'signed in' } : answer(404, { error: 'no such user' }));
  if (r.path === '/users') return users(ids);
  const one = /^\/users\/(\d+)$/.exec(r.path);
  if (one) return users(ids).find((u) => String(u.id) === one[1]);
  const under = /^\/users\/(\d+)\/audit$/.exec(r.path);
  if (under) return audit(under[1]);
  if (r.path === '/audit') return audit(r.query.get('user'));
  return undefined;
};
const b = await serve(api([17, 18]));
const c = await serve(api([23, 24]));
const REQUESTS = [['audit under the user', '/users/17/audit', '/users/23/audit'], ['audit by query', '/audit?user=17', '/audit?user=23']];
const dir = project('work', {
  'calls.yaml': 'requests:\n  - { name: user 17, path: /users/17 }\n  - { name: audit under the user, path: /users/17/audit }\n  - { name: audit by query, path: /audit, query: { user: "17" } }\n',
  'parity.yaml': environments(b, c, 'sources:\n  - requests: ./calls.yaml\nidentity:\n  resources:\n    - { name: users, request: GET /users, key: [email] }\n'),
});
const run = await compare(dir);
const of = (name) => run.report.scenarios.find((s) => s.name === name);
console.log(`user 17: ${verdict(of('user 17'))}; candidate ${sent(of('user 17'), 'candidate')}`);
let reproduced = false;
let judged = false;
const lines = [];
for (const [name, written, rewritten] of REQUESTS) {
  const s = of(name);
  const resolved = s?.steps[0]?.candidate?.request?.resolved ?? [];
  const asWritten = (await fetch(`${c.url}${written}`)).status;
  console.log(`${name}: ${verdict(s)}; baseline ${sent(s, 'baseline')}; candidate ${sent(s, 'candidate')}; resolved ${JSON.stringify(resolved)}; the candidate answers ${asWritten} to the request as written`);
  const control = sent(s, 'candidate').startsWith(`GET ${rewritten} `) && resolved.length > 0 && asWritten === 404;
  const observed = s?.outcome === 'unchanged' && s?.equivalence === 'observed';
  lines.push(`${control ? 'holds        ' : 'DOES NOT HOLD'}: control, \`${name}\` was compared under the candidate's own identifier, resolved through the pair`);
  lines.push(`${control && observed ? 'REPRODUCED    ' : 'not reproduced'}: \`${name}\`, which matched only through the rewritten request, is \`unchanged\` and classed \`observed\``);
  if (control) judged = true;
  if (control && observed) reproduced = true;
}
for (const m of run.report.identity?.mappings ?? []) console.log(`pair ${JSON.stringify(m.baseline)} -> ${JSON.stringify(m.candidate)} [${m.evidence}]: applied ${m.applied} (3 scenarios; one identifier compared in an answer)`);
console.log(`\n${lines.join('\n')}`);
finish(reproduced, judged);
