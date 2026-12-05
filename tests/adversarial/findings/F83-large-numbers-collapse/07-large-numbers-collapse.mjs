// Finding 6 (low, not round 2 code): numbers that JSON carries exactly but f64 does not are
// compared after being read into f64, so two different values are equal with no difference
// pushed: integers beyond 64 bits, and decimals beyond 17 significant digits (diff.rs:841-843;
// serde_json is built without `arbitrary_precision`, crates/parity-engine/Cargo.toml:22).
// Default configuration. Exit 0 = concealed, 1 = reported.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-07`;
const cases = {
  '/integer-beyond-64-bits': ['{"ledger_sequence": 12345678901234567890123}', '{"ledger_sequence": 12345678901234567890124}'],
  '/decimal-beyond-17-digits': ['{"balance": 1000000000000000.12}', '{"balance": 1000000000000000.13}'],
  '/control-u64': ['{"n": 18446744073709551615}', '{"n": 18446744073709551614}'],
  '/control-as-strings': ['{"balance": "1000000000000000.12"}', '{"balance": "1000000000000000.13"}'],
};
function serve(side) {
  const server = createServer((req, res) => {
    const found = cases[req.url.split('?')[0]];
    res.writeHead(found ? 200 : 404, { 'content-type': 'application/json' });
    res.end(found ? found[side] : '{}');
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
  console.log(`${p.padEnd(28)} baseline ${cases[p][0].padEnd(44)} candidate ${cases[p][1].padEnd(44)} → ${s.outcome}${s.equivalence ? ` (${s.equivalence})` : ''}`);
}
console.log(`exit ${code}`);
const concealed = by['/integer-beyond-64-bits'] === 'unchanged' || by['/decimal-beyond-17-digits'] === 'unchanged';
process.exit(concealed ? 0 : 1);
