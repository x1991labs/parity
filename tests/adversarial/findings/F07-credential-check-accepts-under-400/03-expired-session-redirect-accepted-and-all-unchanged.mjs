// H6 first half, the owner's "do not count an unestablished check as a successful
// verification", and a fabricated success a customer can hit.
// An application that sends callers it does not recognise to its sign-in page (302), as
// session-cookie applications do. The description declares security precisely (per operation).
// The session cookie configured for both environments has expired.
//   - The check counts 302 as "answered" (status < 400) and reports accepted/accepted.
//   - Every protected scenario then compares one redirect to the sign-in page with the other:
//     unchanged, matched on success, exit 0, "No behavioural changes", no warning at all.
// Second part: the same application with imported requests: not_established (a warning), and
// still every scenario unchanged on success.
// Exit 0 = defect reproduced.
import { serve, fresh, write, parity, report, facts, show } from '../../lib/preflight.mjs';

const GOOD = 'session=9c1f0e7a5b3d4c2e8f6a';
const EXPIRED = 'session=00000000000000000000';
const PUBLIC = ['/api/ping'];
const PROTECTED = ['/api/orders', '/api/customers', '/api/invoices', '/api/shipments'];
const app = () => serve((q) => {
  if (q.path === '/login') return { status: 200, text: '<!doctype html><title>Sign in</title>' };
  if (PUBLIC.includes(q.path)) return { status: 200, body: { pong: true } };
  if (!PROTECTED.includes(q.path)) return { status: 404, body: { error: 'not found' } };
  if (q.headers.cookie !== GOOD) return { status: 302, text: '', headers: { location: '/login?next=' + encodeURIComponent(q.path) } };
  return { status: 200, body: { items: [{ name: 'first', total: 12 }] } };
});
const run = async (label, dirName, source, files) => {
  const [a, b] = [await app(), await app()];
  const dir = fresh(dirName);
  for (const [name, text] of Object.entries(files)) write(dir, name, text);
  write(dir, 'parity.yaml', `version: 1
environments:
  baseline:
    url: ${a.url}
    auth: { header: { name: Cookie, value: "\${SESSION}" } }
  candidate:
    url: ${b.url}
    auth: { header: { name: Cookie, value: "\${SESSION}" } }
sources:
  - ${source}
`);
  const out = {};
  for (const [which, session] of [['expired', EXPIRED], ['valid', GOOD]]) {
    a.seen.length = 0; b.seen.length = 0;
    const res = await parity(['compare', '--quiet'], dir, { SESSION: session });
    const r = report(dir);
    const f = facts(r);
    const protectedScenarios = (r?.scenarios ?? []).filter((s) => PROTECTED.some((p) => s.name.includes(p)));
    show(`${label}, ${which} session in both environments`, {
      'exit code': res.code, stopped: f.stopped, credentials: f.credentials, probes: f.probes, 'check requests (reported)': f.check_requests,
      'protected scenarios': protectedScenarios.map((s) => `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''} matched=${s.matched} ${s.steps.map((st) => `${st.baseline?.response?.status}/${st.candidate?.response?.status}`).join(',')}`),
      'summary.matched': JSON.stringify(r?.summary?.matched), verdict: f.verdict, 'last line': res.out.trim().split('\n').filter((l) => /behavioural|scenarios/.test(l)).pop()?.trim(), warnings: f.warnings,
    });
    out[which] = { f, r, code: res.code, protectedScenarios };
  }
  await a.close(); await b.close();
  return out;
};

const described = await run('description (security declared per operation)', 'work-03/described', 'openapi: ./openapi.yaml', {
  'openapi.yaml': `openapi: 3.0.3
info: { title: Shop, version: "1" }
components: { securitySchemes: { session: { type: apiKey, in: cookie, name: session } } }
paths:
${PUBLIC.map((p) => `  ${p}:\n    get:\n      security: []\n      responses:\n        '200': { description: ok }`).join('\n')}
${PROTECTED.map((p) => `  ${p}:\n    get:\n      security: [{ session: [] }]\n      responses:\n        '200': { description: ok }`).join('\n')}
`,
});
const imported = await run('imported requests (protected ones marked)', 'work-03/imported', 'requests: ./calls.yaml', {
  'calls.yaml': `requests:\n${PUBLIC.map((p) => `  - { name: "GET ${p}", path: ${p} }`).join('\n')}\n${PROTECTED.map((p) => `  - { name: "GET ${p}", path: ${p}, credentials: true }`).join('\n')}\n`,
});

const fabricated = (x) => x.expired.protectedScenarios.length === 4 && x.expired.protectedScenarios.every((s) => s.outcome === 'unchanged' && s.matched === 'success');
const one = !described.expired.f.stopped && described.expired.f.credentials === 'accepted/accepted' && fabricated(described) && described.expired.code === 0;
const two = !imported.expired.f.stopped && fabricated(imported) && imported.expired.code === 0;
console.log(`\n${one ? 'REPRODUCED' : 'NOT REPRODUCED'} (description): expired session reported ${described.expired.f.credentials}; ${described.expired.protectedScenarios.filter((s) => s.outcome === 'unchanged' && s.matched === 'success').length} of 4 protected scenarios "unchanged on success"; exit ${described.expired.code}; warnings ${described.expired.f.warnings.length}`);
console.log(`${two ? 'REPRODUCED' : 'NOT REPRODUCED'} (imported): expired session reported ${imported.expired.f.credentials}; ${imported.expired.protectedScenarios.filter((s) => s.outcome === 'unchanged' && s.matched === 'success').length} of 4 protected scenarios "unchanged on success"; exit ${imported.expired.code}`);
process.exit(one && two ? 0 : 1);
