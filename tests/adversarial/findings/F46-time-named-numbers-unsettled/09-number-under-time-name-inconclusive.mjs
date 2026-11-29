// Finding 8 (S3, new in round 2 item 2): in the default configuration a NUMBER under a member
// whose name ends like a time (…_at, …time, …date, updated, created, expires, …; diff.rs:1484-1492)
// and whose value lies between 946684800 and 4102444800 (or a thousand times that) is read as
// seconds since 1970. If the candidate's value is up to 60 away it is "two clocks a moment
// apart": unsettled, the scenario is inconclusive (rule_needed), exit 0 (diff.rs:862-868).
// At engine-freeze-1 a bare number was never a time, so each of these was a change.
// The rig's `value_change` on a number is value + 1.
// Exit 0 = not reported as changed, 1 = reported as changed.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-09`;
const cases = {
  '/token':    [{ token_type: 'bearer', expires_at: 1795951736 }, { token_type: 'bearer', expires_at: 1795951737 }], // an expiry one second off
  '/invoice':  [{ number: 'INV-7', due_date: 1795910400 }, { number: 'INV-7', due_date: 1795910460 }],            // a due date a minute off
  '/node':     [{ name: 'worker-1', uptime: 1000000000 }, { name: 'worker-1', uptime: 1000000030 }],             // a counter, not a time at all
  '/job':      [{ name: 'sync', last_update: '1795951736' }, { name: 'sync', last_update: '1795951737' }],        // digits in a string
  '/control':  [{ name: 'sync', retries: 1795951736 }, { name: 'sync', retries: 1795951737 }],                    // the same numbers under a neutral name
};
function serve(side) {
  const server = createServer((req, res) => {
    const found = cases[req.url.split('?')[0]];
    res.writeHead(found ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(found ? found[side] : {}));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
const b = await serve(0);
const c = await serve(1);
const paths = Object.keys(cases);
writeFileSync(path.join(WORK, 'calls.yaml'), `requests:\n${paths.map((p, i) => `  - { name: r${i}, path: "${p}" }`).join('\n')}\n`);
writeFileSync(path.join(WORK, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - requests: ./calls.yaml\n`);
const env = { ...process.env, NO_COLOR: '1' };
delete env.CI;
const code = await new Promise((resolve) => spawn(PARITY, ['compare', '--quiet'], { cwd: WORK, env, stdio: 'ignore' }).on('close', resolve));
await b.close(); await c.close();
const report = JSON.parse(readFileSync(path.join(WORK, '.parity', 'report.json'), 'utf8'));
const by = {};
for (const s of report.scenarios) {
  const p = paths[Number(s.name.slice(1))];
  by[p] = s.outcome;
  const d = s.steps[0].differences[0];
  console.log(`${p.padEnd(10)} ${JSON.stringify(cases[p][0]).padEnd(52)} / ${JSON.stringify(cases[p][1]).padEnd(52)} → ${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}${d?.unsettled ? ` (unsettled: ${d.unsettled}; proposal ${d.proposal ?? 'none'})` : ''}`);
}
console.log(`exit code ${code}; proposals: ${(report.suggestions ?? []).map((x) => `${x.rule.kind} ${x.rule.operation} ${x.rule.path}`).join('; ')}`);
const lost = ['/token', '/invoice', '/node', '/job'].filter((p) => by[p] !== 'changed').length;
console.log(`\nnot reported as a change: ${lost} of 4; control (neutral member name): ${by['/control']}`);
process.exit(lost > 0 && by['/control'] === 'changed' ? 0 : 1);
