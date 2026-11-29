// H6, first half. A browser recording (HAR): the browser sends its token and cookie with every
// request, the public ones included, so `parity import` marks every request `credentials: true`.
// The check then orders candidates by address length. The two shortest addresses answer anyone;
// with wrong credentials in both environments (or in the candidate only) the run is NOT stopped.
// Exit 0 = defect reproduced.
import { serve, fresh, write, parity, report, facts, show } from '../../lib/preflight.mjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const GOOD = 'tok-good-0123456789abcdef0123';
const BAD = 'tok-expired-fedcba9876543210';
const PUBLIC = ['/api/config', '/api/health'];
const PROTECTED = ['/api/devices', '/api/drivers', '/api/positions', '/api/geofences'];
const app = () => serve((q) => {
  if (PUBLIC.includes(q.path)) return { status: 200, body: { path: q.path, version: '1.4.2' } };
  if (!PROTECTED.includes(q.path)) return { status: 404, body: { error: 'not found' } };
  if (q.headers.authorization !== `Bearer ${GOOD}`) return { status: 401, body: { error: 'unauthorized' }, headers: { 'www-authenticate': 'Bearer' } };
  return { status: 200, body: { items: [{ name: 'first', enabled: true }] } };
});
const [a, b] = [await app(), await app()];
const dir = fresh('work-01');

// The recording, as a browser's network panel exports it: every request carries the session.
const entry = (p) => ({
  request: { method: 'GET', url: `${a.url}${p}`, headers: [{ name: 'Authorization', value: `Bearer ${GOOD}` }, { name: 'Cookie', value: 'sid=4f1c2d3e4f5a6b7c' }, { name: 'Accept', value: 'application/json' }] },
  response: { status: 200, content: { mimeType: 'application/json', text: '{}' } },
});
write(dir, 'session.har', JSON.stringify({ log: { version: '1.2', entries: [...PUBLIC, ...PROTECTED].map(entry) } }));

let out = await parity(['init', '--no-discover', '--baseline', a.url, '--candidate', b.url], dir);
out = await parity(['import', 'session.har'], dir);
console.log(out.out.trim());
const imported = readFileSync(path.join(dir, 'tests/parity/requests/session.yaml'), 'utf8');
const flagged = (imported.match(/credentials: true/g) ?? []).length;
console.log(`imported requests: ${(imported.match(/^- name:/gm) ?? []).length}, marked \`credentials: true\`: ${flagged} (the two public ones included)`);
const config = path.join(dir, 'parity.yaml');
write(dir, 'parity.yaml', readFileSync(config, 'utf8').replace(`url: ${a.url}\n`, `url: ${a.url}\n    auth: { bearer: "\${TOKEN_BASELINE}" }\n`).replace(`url: ${b.url}\n`, `url: ${b.url}\n    auth: { bearer: "\${TOKEN_CANDIDATE}" }\n`));

const results = {};
for (const [label, env] of [['wrong credentials in both environments', { TOKEN_BASELINE: BAD, TOKEN_CANDIDATE: BAD }], ['wrong credentials in the candidate only', { TOKEN_BASELINE: GOOD, TOKEN_CANDIDATE: BAD }], ['working credentials', { TOKEN_BASELINE: GOOD, TOKEN_CANDIDATE: GOOD }]]) {
  a.seen.length = 0; b.seen.length = 0;
  const run = await parity(['compare', '--quiet'], dir, env);
  const r = report(dir);
  const f = facts(r);
  show(label, { 'exit code': run.code, stopped: f.stopped, credentials: f.credentials, probes: f.probes, 'check requests (reported)': f.check_requests, 'requests the servers saw in the whole run': a.seen.length + b.seen.length, outcomes: f.outcomes, verdict: f.verdict, message: f.message });
  results[label] = { f, code: run.code };
}
await a.close(); await b.close();

const both = results['wrong credentials in both environments'];
const one = results['wrong credentials in the candidate only'];
const reproduced = flagged === 6 && !both.f.stopped && !one.f.stopped;
console.log(`\n${reproduced ? 'REPRODUCED' : 'NOT REPRODUCED'}: H6 requires every run with rejected credentials to stop; stopped (both wrong) = ${both.f.stopped}, stopped (candidate wrong) = ${one.f.stopped}, exit codes ${both.code} and ${one.code}`);
process.exit(reproduced ? 0 : 1);
