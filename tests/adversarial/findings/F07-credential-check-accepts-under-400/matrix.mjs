// Maps the decision table of the credential check with the real binary.
// MATRIX_JSON=<file> node matrix.mjs   -> writes the table to <file>, prints a summary (8,736 runs of the binary)
import { runCell, application, SOURCES, CREDS, APIS, BASE_APIS, REFUSALS, SCHEMES } from '../../lib/preflight-cell.mjs';
import { writeFileSync } from 'node:fs';

const MATRIX_JSON = process.env.MATRIX_JSON;
if (!MATRIX_JSON) { console.error('MATRIX_JSON=<file> names where the table is written'); process.exit(2); }
const cells = [];
for (const source of SOURCES) for (const creds of CREDS) for (const api of APIS) for (const refusal of REFUSALS) cells.push({ source, creds, api, refusal, scheme: 'bearer' });
// The other credential kinds, on the 401 style only.
for (const scheme of SCHEMES.filter((s) => s !== 'bearer')) for (const source of SOURCES) for (const creds of CREDS.slice(0, 5)) for (const api of BASE_APIS) cells.push({ source, creds, api, refusal: '401', scheme });

const rows = [];
let n = 0;
const worker = async (id) => {
  const servers = [await application({ ops: [], refusal: '401', scheme: 'bearer' }), await application({ ops: [], refusal: '401', scheme: 'bearer' })];
  await new Promise((r) => setTimeout(r, 50));
  while (cells.length) {
    const cell = cells.shift();
    // One scenario at a time: one connection per environment per run, so that 4,200 runs do
    // not exhaust the machine's ephemeral ports. The check itself is sequential either way.
    const extraConfig = 'execution: { concurrency: 1 }\n';
    let on, off;
    for (let attempt = 0; attempt < 5; attempt++) {
      on = await runCell({ ...cell, dir: `work-matrix/w${id}`, servers, extraConfig });
      off = await runCell({ ...cell, dir: `work-matrix/w${id}`, preflight: false, servers, extraConfig: 'execution: { preflight: false, concurrency: 1 }\n' });
      const broken = (o) => !o.report || /unreachable|-\/-/.test(JSON.stringify([o.facts.outcomes, o.facts.probes]));
      if (!broken(on) && !broken(off)) break;
      await new Promise((r) => setTimeout(r, 3000));
      if (attempt === 4) throw new Error(`cell kept failing: ${JSON.stringify(cell)}`);
    }
    const total = (o) => o.seen.baseline.length + o.seen.candidate.length;
    const f = on.facts;
    rows.push({
      ...cell,
      stopped: f.stopped,
      rejected: f.rejected,
      credentials: f.credentials,
      probes: f.probes,
      reported_requests: f.check_requests,
      // What the servers saw of the check: everything, when the run stopped; otherwise the
      // difference to the same run with the check switched off.
      server_preflight_requests: f.stopped ? total(on) : total(on) - total(off),
      outcomes: f.outcomes,
      exit_code: on.code,
      verdict: f.verdict,
      warned: (f.warnings ?? []).some((w) => /not established/.test(w)),
      message: f.message,
    });
    if (++n % 200 === 0) console.error(`${n} cells`);
  }
  for (const s of servers) await s.close();
};
await Promise.all([0, 1].map(worker));
const order = (r) => [SOURCES.indexOf(r.source), SCHEMES.indexOf(r.scheme), CREDS.indexOf(r.creds), APIS.indexOf(r.api), REFUSALS.indexOf(r.refusal)];
rows.sort((x, y) => { const [a, b] = [order(x), order(y)]; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; });
writeFileSync(MATRIX_JSON, JSON.stringify(rows, null, 1));
console.log(`${rows.length} cells written`);
