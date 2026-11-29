// Item 5 ("the importer records, per request, that it carried a credential: an Authorization
// header, a cookie, a key in a header or the query, without keeping the value") and
// docs/importing.md "Credentials are never imported ... Scenario files are meant to be
// committed".
//   1. A credential in the query string of a curl command (or a recording) is written verbatim
//      into the scenario file, under a header that says credentials were left out; the request
//      is NOT marked `credentials: true`; and the baseline's key is then sent to the candidate
//      as well. The credential check concludes nothing (every request "answers").
//   2. A Postman collection: requests that carry `auth` or an Authorization header are imported
//      with no mark at all (postman.rs:170 `secured: false`), so the check orders them by
//      address length; with a wrong credential and two short public addresses the run goes ahead.
// Exit 0 = both reproduced.
import { serve, fresh, write, parity, report, facts, show } from '../../lib/preflight.mjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const KEY = 'sk_live_4f9d2c7a1b8e6f3d5a0c9e7b';
const WRONG = 'sk_live_00000000000000000000dead';

// ── 1. a key in the query ──
const keyed = () => serve((q) => {
  if (q.path === '/api/ping') return { status: 200, body: { pong: true } };
  if (q.query.api_key !== KEY) return { status: 401, body: { error: 'unauthorized' } };
  return { status: 200, body: { items: [{ name: 'first' }] } };
});
const [a, b] = [await keyed(), await keyed()];
const dir = fresh('work-09/query');
await parity(['init', '--no-discover', '--baseline', a.url, '--candidate', b.url], dir);
write(dir, 'calls.sh', [`curl "${a.url}/api/ping"`, `curl "${a.url}/api/orders?api_key=${KEY}"`, `curl "${a.url}/api/customers?api_key=${KEY}&limit=5"`].join('\n') + '\n');
const imp = await parity(['import', 'calls.sh'], dir);
const file = path.join(dir, 'tests/parity/requests/calls.yaml');
const yaml = readFileSync(file, 'utf8');
const run = await parity(['compare', '--quiet'], dir);
const f = facts(report(dir));
const candidateGotBaselineKey = b.seen.filter((s) => s.url.includes(KEY)).length;
show('1. curl commands with the key in the query string', {
  'import said': imp.out.trim().split('\n').map((l) => l.trim()).join(' / '),
  'second line of the imported file': yaml.split('\n')[1],
  'the key is in the imported file': yaml.includes(KEY),
  'requests marked `credentials: true`': (yaml.match(/credentials: true/g) ?? []).length,
  'requests to the CANDIDATE that carried the baseline\'s key': candidateGotBaselineKey,
  'credential check': `${f.credentials}; ${f.probes.join('; ')}`,
  'the key is in the JSON report': readFileSync(path.join(dir, '.parity/report.json'), 'utf8').includes(KEY),
});
await a.close(); await b.close();
const one = yaml.includes(KEY) && !/credentials: true/.test(yaml) && candidateGotBaselineKey > 0;

// ── 2. a Postman collection ──
const tokened = () => serve((q) => {
  if (['/v1', '/v1/ping'].includes(q.path)) return { status: 200, body: { ok: true } };
  if (q.headers.authorization !== `Bearer ${KEY}`) return { status: 401, body: { error: 'unauthorized' } };
  return { status: 200, body: { items: [{ name: 'first' }] } };
});
const [c, d] = [await tokened(), await tokened()];
const dir2 = fresh('work-09/postman');
const item = (name, p, secured) => ({ name, request: { method: 'GET', url: `{{base}}${p}`, ...(secured ? { auth: { type: 'bearer', bearer: [{ key: 'token', value: KEY, type: 'string' }] }, header: [{ key: 'Authorization', value: `Bearer ${KEY}` }] } : { auth: { type: 'noauth' } }) } });
write(dir2, 'shop.postman.json', JSON.stringify({ info: { name: 'Shop', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, variable: [{ key: 'base', value: '' }], item: [item('root', '/v1', false), item('ping', '/v1/ping', false), item('orders', '/v1/accounts/orders', true), item('customers', '/v1/accounts/customers', true), item('invoices', '/v1/accounts/invoices', true)] }));
write(dir2, 'parity.yaml', `version: 1\nenvironments:\n  baseline:\n    url: ${c.url}\n    auth: { bearer: "${WRONG}" }\n  candidate:\n    url: ${d.url}\n    auth: { bearer: "${WRONG}" }\nsources:\n  - postman: ./shop.postman.json\n`);
const run2 = await parity(['compare', '--quiet'], dir2);
const r2 = report(dir2);
const f2 = facts(r2);
show('2. Postman collection (three requests carry a bearer token, two are marked "noauth"); wrong token in both environments', { 'exit code': run2.code, stopped: f2.stopped, credentials: f2.credentials, probes: f2.probes, 'probes the report calls secured': (r2?.credentials?.probes ?? []).filter((p) => p.secured).length, outcomes: f2.outcomes, 'the token is in the JSON report': JSON.stringify(r2).includes(KEY) });
if (!r2) console.log(run2.out, run2.err);
await c.close(); await d.close();
const two = Boolean(r2) && !f2.stopped && (r2.credentials?.probes ?? []).every((p) => !p.secured);

console.log(`\n${one ? 'REPRODUCED' : 'NOT REPRODUCED'} (1): the credential was written to the scenario file, unmarked, and sent to the other environment`);
console.log(`${two ? 'REPRODUCED' : 'NOT REPRODUCED'} (2): no Postman request is marked, and the wrong-credential run was not stopped`);
process.exit(one && two ? 0 : 1);
