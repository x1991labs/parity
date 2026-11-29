// Prints the decision table of the credential check as the binary behaved (matrix.json).
//   MATRIX_JSON=<file> node table.mjs [refusal=401] [scheme=bearer] [--extra]
// Cell: what the check concluded for baseline/candidate (A accepted, R rejected, n not
// established), `!` when the run was stopped, and the requests the servers counted.
// Marks: MISS = wrong credentials, a protected operation in the run, not stopped.
//        FALSE = working credentials, stopped.   FAB = "accepted" for a credential that is wrong.
import { readFileSync } from 'node:fs';
import { SOURCES, CREDS, BASE_APIS, EXTRA_APIS, operations, credentialOf } from '../../lib/preflight-cell.mjs';
if (!process.env.MATRIX_JSON) { console.error('MATRIX_JSON=<file> names the table matrix.mjs wrote'); process.exit(2); }
const rows = JSON.parse(readFileSync(process.env.MATRIX_JSON, 'utf8'));
const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const refusal = args[0] ?? '401';
const scheme = args[1] ?? 'bearer';
const apis = process.argv.includes('--extra') ? EXTRA_APIS : BASE_APIS;
const short = { accepted: 'A', rejected: 'R', not_established: 'n' };
const pad = (s, n) => String(s).padEnd(n);
console.log(`refusal style ${refusal}, credential kind ${scheme}`);
console.log(`${pad('source', 21)}${pad('credentials', 27)}${apis.map((a) => pad(a.replace('mostly-', 'm-').replace('protected', 'prot').replace('public', 'pub'), 21)).join('')}`);
for (const source of SOURCES) for (const creds of CREDS) {
  const cells = apis.map((api) => {
    const r = rows.find((x) => x.source === source && x.creds === creds && x.api === api && x.refusal === refusal && x.scheme === scheme);
    if (!r) return pad('-', 21);
    const [b, c] = r.credentials === 'no check' ? ['-', '-'] : r.credentials.split('/').map((o) => short[o]);
    const anyProtected = operations(api).some(([, kind]) => kind !== 'public');
    const wrong = ['baseline', 'candidate'].filter((s) => credentialOf(creds, s) === 'bad');
    const marks = [];
    if (wrong.length && anyProtected && !r.stopped) marks.push('MISS');
    if (creds.startsWith('right') && r.stopped) marks.push('FALSE');
    if ((b === 'A' && credentialOf(creds, 'baseline') !== 'good') || (c === 'A' && (credentialOf(creds, 'candidate') !== 'good' || creds.endsWith('stand-in')))) marks.push('FAB');
    return pad(`${b}/${c}${r.stopped ? '!' : ' '} ${r.server_preflight_requests} ${marks.join('+')}`, 21);
  });
  if (cells.every((c) => c.trim() === '-')) continue;
  console.log(`${pad(source, 21)}${pad(creds, 27)}${cells.join('')}`);
}
