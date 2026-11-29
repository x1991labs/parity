// Usability / "communicate the uncertainty" accurately. The not-established message is one
// fixed sentence: "<operations> answered, and nothing shows that they need credentials. An
// operation that answers anyone proves nothing about them." (runner.rs:629-634). It is printed
// when the operations did NOT answer:
//   A. every probe was refused with 403 (and the description declares the operations protected);
//   B. both environments answer 503 to everything;
//   C. the candidate is not reachable at all (no status).
// Exit 0 = defect reproduced.
import { createServer } from 'node:http';
import { serve, fresh, write, parity, report, facts, show } from '../../lib/preflight.mjs';

const TOKEN = 'tok-good-0123456789abcdef0123';
const PATHS = ['/orders', '/customers', '/invoices'];
const fixed = (status) => serve(() => ({ status, body: { error: 'x' } }));
const closedPort = await new Promise((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const openapi = `openapi: 3.0.3\ninfo: { title: Shop, version: "1" }\ncomponents: { securitySchemes: { bearerAuth: { type: http, scheme: bearer } } }\npaths:\n${PATHS.map((p) => `  ${p}:\n    get:\n      security: [{ bearerAuth: [] }]\n      responses:\n        '200': { description: ok }`).join('\n')}\n`;
const calls = `requests:\n${PATHS.map((p) => `  - { name: "GET ${p}", path: ${p}, credentials: true }`).join('\n')}\n`;
let wrong = 0;
const cases = [
  ['A. 403 from both environments, operations declared protected', 403, 403, 'openapi: ./openapi.yaml'],
  ['B. 503 from both environments', 503, 503, 'requests: ./calls.yaml'],
  ['C. the candidate does not answer at all', 200, null, 'requests: ./calls.yaml'],
];
for (const [label, sa, sb, source] of cases) {
  const a = await fixed(sa);
  const b = sb === null ? null : await fixed(sb);
  const dir = fresh(`work-12/${label[0]}`);
  write(dir, 'openapi.yaml', openapi);
  write(dir, 'calls.yaml', calls);
  write(dir, 'parity.yaml', `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n    auth: { bearer: "${TOKEN}" }\n  candidate:\n    url: ${b ? b.url : `http://127.0.0.1:${closedPort}`}\n    auth: { bearer: "${TOKEN}" }\nsources:\n  - ${source}\nexecution: { timeout_ms: 2000 }\n`);
  const run = await parity(['compare', '--quiet'], dir);
  const f = facts(report(dir));
  show(label, { 'exit code': run.code, credentials: f.credentials, probes: f.probes, message: f.message });
  if (/answered, and nothing shows that (it needs|they need) credentials/.test(f.message ?? '')) wrong += 1;
  await a.close();
  if (b) await b.close();
}
console.log(`\n${wrong === 3 ? 'REPRODUCED' : 'NOT REPRODUCED'}: ${wrong} of 3 reports say the operations "answered" and may "answer anyone" when none of them answered`);
process.exit(wrong === 3 ? 0 : 1);
