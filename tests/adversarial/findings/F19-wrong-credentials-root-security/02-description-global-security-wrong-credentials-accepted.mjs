// H6, first half, and the owner's requirement "Do not count an unestablished credential check
// as a successful authentication verification".
// An OpenAPI description that declares `security` once at the root (the common hand-written
// form): /health and /version inherit the declaration although they answer anyone. With a
// description the check takes ANY answer under 400 on a "declared" operation as proof that the
// credentials were accepted, with no control. Wrong credentials in both environments (and in
// the candidate only) are reported `accepted`, the run goes ahead, exit 0, and no warning
// mentions credentials. The same holds while a probed operation answers 401 in the same check.
// Second description: security declared per operation, two of them optional
// (`security: [{}, { bearerAuth: [] }]`, "signed in or not"); openapi.rs:1706-1713 counts any
// non-empty entry as "needs credentials", so the same happens.
// Exit 0 = defect reproduced (both descriptions).
import { serve, fresh, write, parity, report, facts, show } from '../../lib/preflight.mjs';

const GOOD = 'tok-good-0123456789abcdef0123';
const BAD = 'tok-expired-fedcba9876543210';
const PUBLIC = ['/health', '/version'];
const PROTECTED = ['/orders', '/customers', '/invoices', '/shipments'];
const app = () => serve((q) => {
  if (PUBLIC.includes(q.path)) return { status: 200, body: { status: 'ok', version: '2.7.1' } };
  if (!PROTECTED.includes(q.path)) return { status: 404, body: { error: 'not found' } };
  if (q.headers.authorization !== `Bearer ${GOOD}`) return { status: 401, body: { error: 'unauthorized' }, headers: { 'www-authenticate': 'Bearer' } };
  return { status: 200, body: { items: [{ name: 'first', total: 12 }] } };
});
const descriptions = {
  'A. `security` declared once at the root': `openapi: 3.0.3
info: { title: Shop, version: "1" }
components: { securitySchemes: { bearerAuth: { type: http, scheme: bearer } } }
security: [{ bearerAuth: [] }]
paths:
${[...PUBLIC, ...PROTECTED].map((p) => `  ${p}:\n    get:\n      responses:\n        '200': { description: ok, content: { application/json: { schema: { type: object } } } }`).join('\n')}
`,
  'B. security per operation; the two open operations declare it as optional': `openapi: 3.0.3
info: { title: Shop, version: "1" }
components: { securitySchemes: { bearerAuth: { type: http, scheme: bearer } } }
paths:
${PUBLIC.map((p) => `  ${p}:\n    get:\n      security: [{}, { bearerAuth: [] }]\n      responses:\n        '200': { description: ok, content: { application/json: { schema: { type: object } } } }`).join('\n')}
${PROTECTED.map((p) => `  ${p}:\n    get:\n      security: [{ bearerAuth: [] }]\n      responses:\n        '200': { description: ok, content: { application/json: { schema: { type: object } } } }`).join('\n')}
`,
};
let reproducedAll = true;
let n = 0;
for (const [title, description] of Object.entries(descriptions)) {
  const [a, b] = [await app(), await app()];
  const dir = fresh(`work-02/${++n}`);
  write(dir, 'openapi.yaml', description);
  write(dir, 'parity.yaml', `version: 1
environments:
  baseline:
    url: ${a.url}
    auth: { bearer: "\${TOKEN_BASELINE}" }
  candidate:
    url: ${b.url}
    auth: { bearer: "\${TOKEN_CANDIDATE}" }
sources:
  - openapi: ./openapi.yaml
`);
  const results = {};
  for (const [label, env] of [['wrong credentials in both environments', { TOKEN_BASELINE: BAD, TOKEN_CANDIDATE: BAD }], ['wrong credentials in the candidate only', { TOKEN_BASELINE: GOOD, TOKEN_CANDIDATE: BAD }]]) {
    a.seen.length = 0; b.seen.length = 0;
    const run = await parity(['compare', '--quiet'], dir, env);
    const f = facts(report(dir));
    show(`${title}; ${label}`, { 'exit code': run.code, stopped: f.stopped, credentials: f.credentials, probes: f.probes, 'check requests (reported)': f.check_requests, outcomes: f.outcomes, verdict: f.verdict, message: f.message, 'warnings that mention credentials': f.warnings.filter((w) => /credential/i.test(w)) });
    results[label] = { f, code: run.code };
  }
  await a.close(); await b.close();
  const both = results['wrong credentials in both environments'];
  const one = results['wrong credentials in the candidate only'];
  const reproduced = !both.f.stopped && both.f.credentials === 'accepted/accepted' && !one.f.stopped && one.f.credentials === 'accepted/accepted';
  console.log(`\n${reproduced ? 'REPRODUCED' : 'NOT REPRODUCED'} (${title[0]}): rejected credentials reported as ${both.f.credentials} (both wrong) and ${one.f.credentials} (candidate wrong); neither run stopped`);
  reproducedAll &&= reproduced;
}
process.exit(reproducedAll ? 0 : 1);
