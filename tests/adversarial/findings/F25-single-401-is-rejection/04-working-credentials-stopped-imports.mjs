// H6, second half: "a run with working credentials on a mixed public/protected API is never
// stopped". Three shapes of imported requests, all with a credential that WORKS for what the
// run tests, all stopped with "both environments reject the credentials", exit 2, every
// scenario skipped. The rule responsible: one 401 among the (at most three) operations asked,
// with nothing "shown" accepted, is a rejection (runner.rs:576-583).
//   A. Browser recording (every request marked): the shortest address answers anyone, so the
//      single control request is spent on it; the next operation asked is for administrators
//      and answers 401 to this token.
//   B. The same requests with no marks at all (a Postman collection, hand-written requests).
//   C. Hand-written curl commands (only protected ones marked, as the evaluation rig writes
//      them): the application hides protected operations from anonymous callers with 404, so
//      the control does not "show" acceptance; one operation asked needs another credential.
// Exit 0 = defect reproduced (all three stopped).
import { serve, fresh, write, parity, report, facts, show } from '../../lib/preflight.mjs';

const GOOD = 'tok-good-0123456789abcdef0123';
const app = (anonymous) => serve((q) => {
  const ok = q.headers.authorization === `Bearer ${GOOD}`;
  if (q.path === '/api/info') return { status: 200, body: { version: '3.1.0' } }; // answers anyone
  if (q.path === '/api/admin') return { status: 401, body: { error: 'administrator session required' }, headers: { 'www-authenticate': 'Basic realm="admin"' } }; // needs another credential
  if (['/api/devices', '/api/drivers', '/api/positions', '/api/geofences'].includes(q.path)) return ok ? { status: 200, body: { items: [{ name: 'first', enabled: true }] } } : { status: anonymous, body: { error: anonymous === 404 ? 'not found' : 'unauthorized' } };
  return { status: 404, body: { error: 'not found' } };
});
const PATHS = ['/api/info', '/api/admin', '/api/devices', '/api/drivers', '/api/positions', '/api/geofences'];
const cases = [
  ['A. recording, every request marked', 401, PATHS.map((p) => `  - { name: "GET ${p}", path: ${p}, credentials: true }`)],
  ['B. no request marked', 401, PATHS.map((p) => `  - { name: "GET ${p}", path: ${p} }`)],
  ['C. only protected requests marked; anonymous callers get 404', 404, PATHS.map((p) => `  - { name: "GET ${p}", path: ${p}${p === '/api/info' ? '' : ', credentials: true'} }`)],
];
let stopped = 0;
for (const [label, anonymous, lines] of cases) {
  const [a, b] = [await app(anonymous), await app(anonymous)];
  const dir = fresh(`work-04/${label[0]}`);
  write(dir, 'calls.yaml', `requests:\n${lines.join('\n')}\n`);
  write(dir, 'parity.yaml', `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n    auth: { bearer: "${GOOD}" }\n  candidate:\n    url: ${b.url}\n    auth: { bearer: "${GOOD}" }\nsources:\n  - requests: ./calls.yaml\n`);
  const run = await parity(['compare', '--quiet'], dir);
  const f = facts(report(dir));
  const sawInCheck = a.seen.length + b.seen.length;
  // What the same run does with the check switched off: the credential works.
  write(dir, 'parity.yaml', `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n    auth: { bearer: "${GOOD}" }\n  candidate:\n    url: ${b.url}\n    auth: { bearer: "${GOOD}" }\nsources:\n  - requests: ./calls.yaml\nexecution: { preflight: false }\n`);
  await parity(['compare', '--quiet'], dir);
  const off = facts(report(dir));
  show(label, { 'exit code': run.code, stopped: f.stopped, rejected: f.rejected, credentials: f.credentials, probes: f.probes, 'requests the servers saw in the stopped run': sawInCheck, outcomes: f.outcomes, message: f.message, 'same project with the check switched off': off.outcomes });
  if (f.stopped) stopped += 1;
  await a.close(); await b.close();
}
console.log(`\n${stopped === 3 ? 'REPRODUCED' : 'NOT REPRODUCED'}: ${stopped} of 3 runs with working credentials were stopped by the check`);
process.exit(stopped === 3 ? 0 : 1);
