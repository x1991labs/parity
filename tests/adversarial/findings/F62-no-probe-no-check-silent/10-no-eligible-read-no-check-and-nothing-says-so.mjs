// H6, first half, and "communicate the uncertainty". The check only uses a scenario whose first
// step is a GET with no declared status, no setup and no bindings, in a scenario that changes
// nothing (runner.rs:436-451). When there is none, check_credentials returns None: no request,
// no `credentials` block in the report, no warning. Wrong credentials are then not stopped,
// and the report does not say that no check was made.
//   A. A requests file whose author declared the expected status of each request.
//   B. A suite of workflows that write (create, then read back).
// Exit 0 = defect reproduced.
import { serve, fresh, write, parity, report, facts, show } from '../../lib/preflight.mjs';

const GOOD = 'tok-good-0123456789abcdef0123';
const BAD = 'tok-expired-fedcba9876543210';
const app = () => { let n = 0; return serve((q) => {
  if (q.headers.authorization !== `Bearer ${GOOD}`) return { status: 401, body: { error: 'unauthorized' } };
  if (q.method === 'POST') return { status: 201, body: { id: ++n, name: 'x' } };
  return { status: 200, body: { id: 1, name: 'x' } };
}); };
const cases = [
  ['A. requests that declare their expected status', { 'calls.yaml': 'requests:\n  - { name: orders, path: /orders, credentials: true, expect: { status: 200 } }\n  - { name: customers, path: /customers, credentials: true, expect: { status: 200 } }\n  - { name: invoices, path: /invoices, credentials: true, expect: { status: 200 } }\n' }, 'requests: ./calls.yaml'],
  ['B. workflows that write', { 'flows.yaml': 'workflows:\n  - name: Order\n    credentials: true\n    steps:\n      - request: { method: POST, path: /orders, body: { name: x } }\n        extract: { id: $.id }\n      - request: GET /orders/{{id}}\n  - name: Customer\n    credentials: true\n    steps:\n      - request: { method: POST, path: /customers, body: { name: y } }\n        extract: { id: $.id }\n      - request: GET /customers/{{id}}\n' }, 'workflows: ./flows.yaml'],
];
let reproduced = 0;
for (const [label, files, source] of cases) {
  const [a, b] = [await app(), await app()];
  const dir = fresh(`work-10/${label[0]}`);
  for (const [name, text] of Object.entries(files)) write(dir, name, text);
  write(dir, 'parity.yaml', `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n    auth: { bearer: "${BAD}" }\n  candidate:\n    url: ${b.url}\n    auth: { bearer: "${BAD}" }\nsources:\n  - ${source}\n`);
  const run = await parity(['compare', '--quiet'], dir);
  const r = report(dir);
  const f = facts(r);
  show(`${label}; wrong credentials in both environments`, { 'exit code': run.code, stopped: f.stopped, '`credentials` block in the report': r?.credentials ? 'present' : 'absent', 'requests the servers saw': a.seen.length + b.seen.length, outcomes: f.outcomes, 'warnings that mention credentials or the check': f.warnings.filter((w) => /credential|check/i.test(w)) });
  if (!r) console.log(run.out, run.err);
  if (r && !f.stopped && !r.credentials && !f.warnings.some((w) => /credential/i.test(w))) reproduced += 1;
  await a.close(); await b.close();
}
console.log(`\n${reproduced === 2 ? 'REPRODUCED' : 'NOT REPRODUCED'}: ${reproduced} of 2 wrong-credential runs went ahead with no check made and nothing in the report saying so`);
process.exit(reproduced === 2 ? 0 : 1);
