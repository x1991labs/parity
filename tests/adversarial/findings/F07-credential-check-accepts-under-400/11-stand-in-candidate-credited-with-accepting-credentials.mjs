// "Do not count an unestablished credential check as a successful authentication verification."
// The candidate is a stand-in that answers every request, signed in or not, with 200 {} (the
// H2 stand-in of scripts/eval/acceptance.mjs), or with a web page. With a description, any
// answer under 400 on a declared operation is "accepted" (runner.rs:553), so the report says
// "both environments accepted the credentials on an operation that needs them" about a server
// that has no notion of credentials. No request is ever sent to the candidate without them.
// Exit 0 = defect reproduced.
import { createServer } from 'node:http';
import { serve, fresh, write, parity, report, facts, show } from '../../lib/preflight.mjs';

const GOOD = 'tok-good-0123456789abcdef0123';
const PATHS = ['/orders', '/customers', '/invoices'];
const real = await serve((q) => {
  if (!PATHS.includes(q.path)) return { status: 404, body: { error: 'not found' } };
  if (q.headers.authorization !== `Bearer ${GOOD}`) return { status: 401, body: { error: 'unauthorized' } };
  return { status: 200, body: { items: [{ name: 'first', total: 12 }] } };
});
const standIn = (kind) => new Promise((resolve) => {
  const seen = [];
  const server = createServer((req, res) => { seen.push(req.headers.authorization ? 'with' : 'without'); res.writeHead(200, { 'content-type': kind === 'json' ? 'application/json' : 'text/html; charset=utf-8' }); res.end(kind === 'json' ? '{}' : '<!doctype html><title>App</title><div id="app"></div>'); });
  server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, seen, close: () => { server.closeAllConnections(); server.close(); } }));
});
const dir = fresh('work-11');
write(dir, 'openapi.yaml', `openapi: 3.0.3\ninfo: { title: Shop, version: "1" }\ncomponents: { securitySchemes: { bearerAuth: { type: http, scheme: bearer } } }\npaths:\n${PATHS.map((p) => `  ${p}:\n    get:\n      security: [{ bearerAuth: [] }]\n      responses:\n        '200': { description: ok, content: { application/json: { schema: { type: object } } } }`).join('\n')}\n`);
write(dir, 'parity.yaml', `version: 1\nenvironments:\n  baseline:\n    url: ${real.url}\n    auth: { bearer: "${GOOD}" }\n  candidate:\n    url: ${real.url}\n    auth: { bearer: "${GOOD}" }\nsources:\n  - openapi: ./openapi.yaml\n`);
let credited = 0;
for (const kind of ['json', 'html']) {
  const stand = await standIn(kind);
  const run = await parity(['compare', '--quiet', '--candidate', stand.url], dir);
  const r = report(dir);
  const f = facts(r);
  show(`candidate replaced by a stand-in that answers 200 ${kind === 'json' ? '{}' : 'with a web page'} to anyone`, { 'exit code': run.code, credentials: f.credentials, probes: f.probes, 'requests the stand-in received without credentials': stand.seen.filter((s) => s === 'without').length, message: f.message, outcomes: f.outcomes });
  if (r?.credentials?.candidate === 'accepted') credited += 1;
  stand.close();
}
await real.close();
console.log(`\n${credited === 2 ? 'REPRODUCED' : 'NOT REPRODUCED'}: the stand-in was reported as having accepted the credentials in ${credited} of 2 runs`);
process.exit(credited === 2 ? 0 : 1);
