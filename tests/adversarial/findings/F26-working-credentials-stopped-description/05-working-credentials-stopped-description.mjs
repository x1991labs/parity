// H6, second half, with an OpenAPI description. The check asks the three declared reads with
// the shortest addresses. Reads of one item are among them, sent with a made-up identifier
// (`/jobs/string`), and answer 404 to anyone who is signed in. One short operation (`/me`)
// only works with a browser session and answers 401 to an API token. Nothing "answered", one
// 401: both environments are declared to reject credentials that work for every other
// operation in the description (runner.rs:559-563). Exit 2, every scenario skipped.
// Exit 0 = defect reproduced.
import { serve, fresh, write, parity, report, facts, show } from '../../lib/preflight.mjs';

const GOOD = 'tok-good-0123456789abcdef0123';
const LISTS = ['/api/v1/accounts/orders', '/api/v1/accounts/customers', '/api/v1/accounts/invoices'];
const app = () => serve((q) => {
  if (q.path === '/me') return { status: 401, body: { error: 'browser session required' } };
  if (q.headers.authorization !== `Bearer ${GOOD}`) return { status: 401, body: { error: 'unauthorized' }, headers: { 'www-authenticate': 'Bearer' } };
  if (LISTS.includes(q.path)) return { status: 200, body: { items: [{ name: 'first', total: 3 }] } };
  return { status: 404, body: { error: 'not found' } };
});
const [a, b] = [await app(), await app()];
const dir = fresh('work-05');
const op = (p, extra = '') => `  ${p}:\n    get:\n${extra}      responses:\n        '200': { description: ok, content: { application/json: { schema: { type: object } } } }`;
const param = `      parameters: [{ name: id, in: path, required: true, schema: { type: string } }]\n`;
write(dir, 'openapi.yaml', `openapi: 3.0.3
info: { title: Accounts, version: "1" }
components: { securitySchemes: { bearerAuth: { type: http, scheme: bearer } } }
security: [{ bearerAuth: [] }]
paths:
${op('/me')}
${op('/tags/{id}', param)}
${op('/jobs/{id}', param)}
${LISTS.map((p) => op(p)).join('\n')}
`);
const config = (extra) => `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n    auth: { bearer: "${GOOD}" }\n  candidate:\n    url: ${b.url}\n    auth: { bearer: "${GOOD}" }\nsources:\n  - openapi: ./openapi.yaml\n${extra}`;
write(dir, 'parity.yaml', config(''));
const run = await parity(['compare', '--quiet'], dir);
const f = facts(report(dir));
const sawInCheck = a.seen.length + b.seen.length;
write(dir, 'parity.yaml', config('execution: { preflight: false }\n'));
await parity(['compare', '--quiet'], dir);
const off = facts(report(dir));
await a.close(); await b.close();
show('working credentials, description with security declared', { 'exit code': run.code, stopped: f.stopped, rejected: f.rejected, credentials: f.credentials, probes: f.probes, 'requests the servers saw': sawInCheck, outcomes: f.outcomes, message: f.message, 'same project with the check switched off': off.outcomes });
console.log(`\n${f.stopped ? 'REPRODUCED' : 'NOT REPRODUCED'}: a run with working credentials was ${f.stopped ? 'stopped' : 'not stopped'} (H6 requires 0 such runs)`);
process.exit(f.stopped ? 0 : 1);
