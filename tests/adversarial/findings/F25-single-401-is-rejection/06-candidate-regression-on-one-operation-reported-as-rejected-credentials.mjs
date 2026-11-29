// Outcome confusion (changed vs infrastructure error), and H6's second half. The credentials
// work in both environments. The candidate has a regression: ONE operation now answers 401 to
// signed-in callers; every other protected operation still answers. The check asks that
// operation first (shortest address), and one 401 with nothing "shown" accepted on the
// candidate is a rejection: "the candidate environment rejects the credentials", exit 2
// (environment), no scenario run. The message sends the user to their `auth` settings.
// The second operation asked answered 200 on the candidate with the same credentials.
// Exit 0 = defect reproduced.
import { serve, fresh, write, parity, report, facts, show } from '../../lib/preflight.mjs';

const GOOD = 'tok-good-0123456789abcdef0123';
const PATHS = ['/api/tags', '/api/devices', '/api/drivers', '/api/positions'];
const app = (regressed) => serve((q) => {
  if (!PATHS.includes(q.path)) return { status: 404, body: { error: 'not found' } };
  if (q.headers.authorization !== `Bearer ${GOOD}`) return { status: 401, body: { error: 'unauthorized' } };
  if (regressed && q.path === '/api/tags') return { status: 401, body: { error: 'unauthorized' } }; // the regression
  return { status: 200, body: { items: [{ name: 'first', enabled: true }] } };
});
const [a, b] = [await app(false), await app(true)];
const dir = fresh('work-06');
write(dir, 'calls.yaml', `requests:\n${PATHS.map((p) => `  - { name: "GET ${p}", path: ${p}, credentials: true }`).join('\n')}\n`);
write(dir, 'parity.yaml', `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n    auth: { bearer: "${GOOD}" }\n  candidate:\n    url: ${b.url}\n    auth: { bearer: "${GOOD}" }\nsources:\n  - requests: ./calls.yaml\n`);
const run = await parity(['compare', '--quiet'], dir);
const f = facts(report(dir));
const candidateAnswered = b.seen.filter((s) => s.authorization && s.status === 200).map((s) => s.path);
await a.close(); await b.close();
show('working credentials; the candidate answers 401 on one operation only', { 'exit code': run.code, stopped: f.stopped, rejected: f.rejected, credentials: f.credentials, probes: f.probes, 'the candidate answered 200 to these credentials on': candidateAnswered, outcomes: f.outcomes, verdict: f.verdict, message: f.message });
const reproduced = f.stopped && f.rejected.join() === 'candidate' && candidateAnswered.length > 0;
console.log(`\n${reproduced ? 'REPRODUCED' : 'NOT REPRODUCED'}: a behavioural regression on one operation was reported as rejected credentials (exit ${run.code}), although the candidate accepted the same credentials on ${candidateAnswered.join(', ')} during the check`);
process.exit(reproduced ? 0 : 1);
