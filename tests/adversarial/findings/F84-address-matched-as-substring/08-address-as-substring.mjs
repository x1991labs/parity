// Finding 7 (low, not round 2 code): the one equivalence that is automatic by default, the
// environment's own address, is applied to any occurrence of the host[:port] TEXT, with no
// boundary on either side (config.rs:663-668; `points_at_baseline` just above it does check a
// boundary). A value that is not the environment's address but contains its host and port as
// part of something else is equated and counted as "address".
// What IS sound (also shown): a wrong host, a wrong path, an extra query, a different scheme.
// Exit 0 = the substring case is equated, 1 = it is reported.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-08`;
let B; let C;
const hostOf = (url) => url.replace('http://', '');
const cases = {
  // Another machine's address that merely ends in / contains the same characters.
  'other-host-ending-in-the-authority': (own) => ({ replica: `db-${hostOf(own)}` }),
  'authority-inside-a-longer-number': (own) => ({ upstream: `10.${hostOf(own)}7` }),
  // Controls.
  'control-own-address': (own) => ({ self: `${own}/items/1` }),
  'control-wrong-host': (own) => ({ self: own === B ? `${B}/items/1` : 'http://203.0.113.9/items/1' }),
  'control-wrong-path': (own) => ({ self: own === B ? `${B}/items/1` : `${C}/items/2` }),
  'control-extra-query': (own) => ({ self: own === B ? `${B}/items/1` : `${C}/items/1?admin=1` }),
};
function serve(which) {
  const server = createServer((req, res) => {
    const make = cases[req.url.split('?')[0].replace('/case/', '')];
    res.writeHead(make ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(make ? make(which() ) : {}));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
const b = await serve(() => B);
const c = await serve(() => C);
B = b.url; C = c.url;
const names = Object.keys(cases);
writeFileSync(path.join(WORK, 'calls.yaml'), `requests:\n${names.map((n, i) => `  - { name: r${i}, path: "/case/${n}" }`).join('\n')}\n`);
writeFileSync(path.join(WORK, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${B}" }\n  candidate: { url: "${C}" }\nsources:\n  - requests: ./calls.yaml\n`);
const env = { ...process.env, NO_COLOR: '1' };
delete env.CI;
const code = await new Promise((resolve) => spawn(PARITY, ['compare', '--quiet'], { cwd: WORK, env, stdio: 'ignore' }).on('close', resolve));
await b.close(); await c.close();
const report = JSON.parse(readFileSync(path.join(WORK, '.parity', 'report.json'), 'utf8'));
console.log(`baseline ${B}, candidate ${C}; exit ${code}`);
const by = {};
for (const s of report.scenarios) {
  const n = names[Number(s.name.slice(1))];
  by[n] = s.outcome;
  console.log(`${n.padEnd(38)} ${JSON.stringify(cases[n](B)).padEnd(44)} / ${JSON.stringify(cases[n](C)).padEnd(44)} → ${s.outcome}${s.equivalence ? ` (${s.equivalence}; address ${s.steps[0].normalized?.address ?? 0})` : ''}`);
}
process.exit(by['other-host-ending-in-the-authority'] === 'unchanged' && by['authority-inside-a-longer-number'] === 'unchanged' ? 0 : 1);
