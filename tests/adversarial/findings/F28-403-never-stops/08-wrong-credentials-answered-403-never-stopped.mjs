// H6, first half. An application that answers a credential it does not recognise with 403
// (API gateways that check a key, Spring Security without an entry point, and others). Only
// 401 counts as "unrecognised" (runner.rs:550), so with wrong credentials in BOTH environments
// nothing ever stops the run, whatever the source says about which operations are protected.
// The warning then says the operations "answered, and nothing shows that they need
// credentials" although each answered 403 and the description declares them protected.
// With requests imported from a recording, a wrong credential in the CANDIDATE ONLY is missed
// too, because one probed operation answers anyone.
// Exit 0 = defect reproduced.
import { serve, fresh, write, parity, report, facts, show } from '../../lib/preflight.mjs';

const GOOD = 'key-good-0123456789abcdef0123';
const BAD = 'key-revoked-fedcba9876543210';
const PUBLIC = ['/api/ping'];
const PROTECTED = ['/api/orders', '/api/customers', '/api/invoices', '/api/shipments'];
const app = () => serve((q) => {
  if (PUBLIC.includes(q.path)) return { status: 200, body: { pong: true } };
  if (!PROTECTED.includes(q.path)) return { status: 404, body: { error: 'not found' } };
  if (q.headers['x-api-key'] !== GOOD) return { status: 403, body: { message: 'Forbidden' } };
  return { status: 200, body: { items: [{ name: 'first', total: 12 }] } };
});
const sources = {
  'description, security declared per operation': ['openapi: ./openapi.yaml', { 'openapi.yaml': `openapi: 3.0.3\ninfo: { title: Shop, version: "1" }\ncomponents: { securitySchemes: { key: { type: apiKey, in: header, name: X-Api-Key } } }\npaths:\n${PUBLIC.map((p) => `  ${p}:\n    get:\n      security: []\n      responses:\n        '200': { description: ok }`).join('\n')}\n${PROTECTED.map((p) => `  ${p}:\n    get:\n      security: [{ key: [] }]\n      responses:\n        '200': { description: ok }`).join('\n')}\n` }],
  'curl commands by hand (protected requests marked)': ['requests: ./calls.yaml', { 'calls.yaml': `requests:\n${PUBLIC.map((p) => `  - { name: "GET ${p}", path: ${p} }`).join('\n')}\n${PROTECTED.map((p) => `  - { name: "GET ${p}", path: ${p}, credentials: true }`).join('\n')}\n` }],
  'recording (every request marked)': ['requests: ./calls.yaml', { 'calls.yaml': `requests:\n${[...PUBLIC, ...PROTECTED].map((p) => `  - { name: "GET ${p}", path: ${p}, credentials: true }`).join('\n')}\n` }],
};
const rows = [];
let n = 0;
for (const [label, [source, files]] of Object.entries(sources)) {
  const [a, b] = [await app(), await app()];
  const dir = fresh(`work-08/${++n}`);
  for (const [name, text] of Object.entries(files)) write(dir, name, text);
  write(dir, 'parity.yaml', `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n    auth: { header: { name: X-Api-Key, value: "\${KEY_BASELINE}" } }\n  candidate:\n    url: ${b.url}\n    auth: { header: { name: X-Api-Key, value: "\${KEY_CANDIDATE}" } }\nsources:\n  - ${source}\n`);
  for (const [which, env] of [['both', { KEY_BASELINE: BAD, KEY_CANDIDATE: BAD }], ['candidate', { KEY_BASELINE: GOOD, KEY_CANDIDATE: BAD }]]) {
    const run = await parity(['compare', '--quiet'], dir, env);
    const f = facts(report(dir));
    show(`${label}; wrong key in ${which}`, { 'exit code': run.code, stopped: f.stopped, rejected: f.rejected, credentials: f.credentials, probes: f.probes, outcomes: f.outcomes, message: f.message });
    rows.push({ label, which, stopped: f.stopped });
  }
  await a.close(); await b.close();
}
const both = rows.filter((r) => r.which === 'both');
const reproduced = both.every((r) => !r.stopped) && rows.some((r) => r.which === 'candidate' && !r.stopped);
console.log(`\n${reproduced ? 'REPRODUCED' : 'NOT REPRODUCED'}: wrong key in both environments stopped ${both.filter((r) => r.stopped).length} of ${both.length} runs; wrong key in the candidate only stopped ${rows.filter((r) => r.which === 'candidate' && r.stopped).length} of ${rows.filter((r) => r.which === 'candidate').length}`);
process.exit(reproduced ? 0 : 1);
