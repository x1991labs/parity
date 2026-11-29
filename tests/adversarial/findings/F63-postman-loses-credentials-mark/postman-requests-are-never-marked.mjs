// F63 alone: a request imported from a Postman collection is never marked as carrying a
// credential, whatever `auth` it declares. The credential check then has no request it knows to
// need the credentials, probes the shortest addresses, and a run with a wrong token in both
// environments is not stopped.
//
// Written for this record from the second part of the review's
// 09-importer-keeps-query-credentials-and-postman-loses-the-mark.mjs, whose exit code also
// needs F11 (a key in the query string of a curl command is kept by `parity import`) and stops
// when F11 is fixed.
//
// The collection has two requests marked `noauth` and three that carry a bearer token. Both
// environments are configured with a wrong token; the servers answer 401 to it on the three.
//   control: the three requests are answered 401 with the wrong token: they need the credential.
//   Parts: (1) of the requests the credential check probed, none is one it calls secured;
//          (2) the run is not stopped.
// Exit 0 while either holds; exit 1 when a secured request is probed and the run is stopped;
// exit 3 when the control does not hold.
import { serve, fresh, write, parity, report, facts, show } from '../../lib/preflight.mjs';

const KEY = 'sk_live_4f9d2c7a1b8e6f3d5a0c9e7b';
const WRONG = 'sk_live_00000000000000000000dead';
const tokened = () => serve((q) => {
  if (['/v1', '/v1/ping'].includes(q.path)) return { status: 200, body: { ok: true } };
  if (q.headers.authorization !== `Bearer ${KEY}`) return { status: 401, body: { error: 'unauthorized' } };
  return { status: 200, body: { items: [{ name: 'first' }] } };
});
const [c, d] = [await tokened(), await tokened()];
const dir = fresh('work/postman');
const item = (name, p, secured) => ({ name, request: { method: 'GET', url: `{{base}}${p}`, ...(secured ? { auth: { type: 'bearer', bearer: [{ key: 'token', value: KEY, type: 'string' }] }, header: [{ key: 'Authorization', value: `Bearer ${KEY}` }] } : { auth: { type: 'noauth' } }) } });
write(dir, 'shop.postman.json', JSON.stringify({ info: { name: 'Shop', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, variable: [{ key: 'base', value: '' }], item: [item('root', '/v1', false), item('ping', '/v1/ping', false), item('orders', '/v1/accounts/orders', true), item('customers', '/v1/accounts/customers', true), item('invoices', '/v1/accounts/invoices', true)] }));
write(dir, 'parity.yaml', `version: 1\nenvironments:\n  baseline:\n    url: ${c.url}\n    auth: { bearer: "${WRONG}" }\n  candidate:\n    url: ${d.url}\n    auth: { bearer: "${WRONG}" }\nsources:\n  - postman: ./shop.postman.json\n`);
const run = await parity(['compare', '--quiet'], dir);
const r = report(dir);
await c.close(); await d.close();
if (!r) {
  console.log(run.out, run.err);
  console.log('INFRASTRUCTURE: no report was written.');
  process.exit(2);
}
if ((r.scenarios ?? []).some((s) => s.outcome === 'error')) {
  console.log(run.out, run.err);
  console.log('INFRASTRUCTURE: a scenario ended in error against servers that answer every request.');
  process.exit(2);
}
const f = facts(r);
const probes = r.credentials?.probes ?? r.preflight?.probes ?? [];
show('Postman collection: three requests carry a bearer token, two are marked "noauth"; a wrong token in both environments', { 'exit code': run.code, stopped: f.stopped, credentials: f.credentials, probes: f.probes, 'probes the report calls secured': probes.filter((p) => p.secured).length, outcomes: f.outcomes });
const refused = [...c.seen, ...d.seen].filter((s) => s.path.startsWith('/v1/accounts/') && s.status === 401).length;

console.log('');
const control = refused > 0 || f.stopped;
console.log(`${control ? 'holds        ' : 'DOES NOT HOLD'}: control, the wrong token is answered 401 on the requests that carry one (${refused} such answers), or the run was stopped before they were sent`);
const unmarked = probes.length > 0 && probes.every((p) => !p.secured);
console.log(`${unmarked ? 'REPRODUCED    ' : 'not reproduced'}: (1) none of the ${probes.length} requests the credential check probed is one it calls secured`);
console.log(`${!f.stopped ? 'REPRODUCED    ' : 'not reproduced'}: (2) the run with a wrong token in both environments was not stopped`);
const reproduced = control && (unmarked || !f.stopped);
if (reproduced) console.log('\nRESULT: defect reproduced (exit 0)');
else if (control) console.log('\nRESULT: defect NOT reproduced (exit 1)');
else console.log('\nNO VERDICT: the control does not hold, so this run could not have shown the defect whatever the engine does. Restore the scenario; this is not "does not reproduce" (exit 3)');
process.exit(reproduced ? 0 : control ? 1 : 3);
