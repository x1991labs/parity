// H6, first half. The check decides "are credentials configured?" by `auth:` alone
// (runner.rs:469). Credentials given in the environment URL (documented: "Credentials embedded
// in a URL are used as Basic authentication"), in `environments.*.headers`, or in
// `environments.*.query` (the only place a query-string API key can go) are sent with every
// request but count as "none configured": the weaker rule applies (only a wall of 401 stops
// the run), no control request is sent, and the message says "no credentials are configured,
// so there was nothing to check" with no warning.
// Same application, same wrong credential, four ways of configuring it. Exit 0 = reproduced.
import { serve, fresh, write, parity, report, facts, show } from '../../lib/preflight.mjs';

const PASSWORD = 'correct-horse-0123456789';
const WRONG = 'wrong-horse-9876543210';
const basic = (p) => `Basic ${Buffer.from(`ada:${p}`).toString('base64')}`;
const PUBLIC = ['/api/v1/catalogue/products', '/api/v1/catalogue/categories', '/api/v1/catalogue/brands', '/api/v1/catalogue/offers'];
const PROTECTED = ['/api/orders', '/api/customers'];
const app = () => serve((q) => {
  if (PUBLIC.includes(q.path)) return { status: 200, body: { items: [{ name: 'first' }] } };
  if (!PROTECTED.includes(q.path)) return { status: 404, body: { error: 'not found' } };
  const ok = q.headers.authorization === basic(PASSWORD) || q.query.api_key === PASSWORD;
  return ok ? { status: 200, body: { items: [{ name: 'first', total: 3 }] } } : { status: 401, body: { error: 'unauthorized' }, headers: { 'www-authenticate': 'Basic realm="api"' } };
});
const forms = {
  '`auth: { basic }` (the reference)': (url) => `    url: ${url}\n    auth: { basic: { username: ada, password: "${WRONG}" } }\n`,
  'credentials in the URL (documented form)': (url) => `    url: ${url.replace('http://', `http://ada:${WRONG}@`)}\n`,
  '`headers: { Authorization }`': (url) => `    url: ${url}\n    headers: { Authorization: "${basic(WRONG)}" }\n`,
  '`query: { api_key }`': (url) => `    url: ${url}\n    query: { api_key: "${WRONG}" }\n`,
};
const results = {};
let n = 0;
for (const [label, env] of Object.entries(forms)) {
  const [a, b] = [await app(), await app()];
  const dir = fresh(`work-07/${++n}`);
  // As `parity import` writes hand-written curl commands: only the requests that carried a credential are marked.
  write(dir, 'calls.yaml', `requests:\n${PUBLIC.map((p) => `  - { name: "GET ${p}", path: ${p} }`).join('\n')}\n${PROTECTED.map((p) => `  - { name: "GET ${p}", path: ${p}, credentials: true }`).join('\n')}\n`);
  write(dir, 'parity.yaml', `version: 1\nenvironments:\n  baseline:\n${env(a.url)}  candidate:\n${env(b.url)}sources:\n  - requests: ./calls.yaml\n`);
  const run = await parity(['compare', '--quiet'], dir);
  const r = report(dir);
  const f = facts(r);
  const sentWith = a.seen.filter((s) => s.authorization || /api_key=/.test(s.url)).length;
  show(label, { 'exit code': run.code, stopped: f.stopped, credentials: f.credentials, probes: f.probes, 'baseline requests that carried the credential': `${sentWith} of ${a.seen.length}`, outcomes: f.outcomes, message: f.message, 'warnings that mention credentials': f.warnings.filter((w) => /credential/i.test(w)), 'wrong credential in the report': JSON.stringify(r).includes(WRONG) || JSON.stringify(r).includes(Buffer.from(`ada:${WRONG}`).toString('base64')) });
  results[label] = { f, run };
  await a.close(); await b.close();
}
const [reference, ...others] = Object.values(results);
const missed = others.filter((x) => !x.f.stopped && /no credentials are configured/.test(x.f.message ?? ''));
const reproduced = reference.f.stopped && missed.length === 3;
console.log(`\n${reproduced ? 'REPRODUCED' : 'NOT REPRODUCED'}: with \`auth:\` the run is stopped (${reference.f.stopped}); with the same wrong credential in the URL, in \`headers\` or in \`query\`, ${missed.length} of 3 runs went ahead saying "no credentials are configured"`);
process.exit(reproduced ? 0 : 1);
