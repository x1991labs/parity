// Measures what scenario discovery is actually worth on the Shop API example:
//
//     cargo build --release -p parity-cli
//     node scripts/measure-discovery.mjs [--json out.json]
//
// For each way of obtaining scenarios it reports, from real runs of the binary:
//
//   operations reached   operations with at least one scenario matched on a successful response
//   success / error      how the unchanged scenarios break down on two identical versions
//   false positives      scenarios reported as changed although the code is identical, and although
//                        only identifiers differ (the `random_ids` flag, which is not a behaviour change)
//   regressions found    of the seven seeded regressions, how many produce at least one changed scenario
//
// Every number is a measurement of this one example. It says nothing general about coverage of
// other APIs, and "operations reached" is not business-workflow coverage.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createShop, CHANGES } from '../examples/shop-api/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLE = path.join(ROOT, 'examples/shop-api');
const BIN = process.env.PARITY_BIN || path.join(ROOT, 'target/release/parity');
const jsonOut = process.argv.includes('--json') ? process.argv[process.argv.indexOf('--json') + 1] : null;

/** Behavioural regressions seeded into the candidate. The other two flags are an intentional change and noise. */
const REGRESSIONS = Object.keys(CHANGES).filter((flag) => !['product_currency', 'random_ids'].includes(flag));

async function shop(flags) {
  const instance = createShop({ variant: 'baseline', flags });
  await new Promise((resolve) => instance.server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${instance.server.address().port}`, close: () => new Promise((resolve) => instance.server.close(resolve)) };
}

function parity(args, cwd) {
  // The servers live in this process, so the binary must not block the event loop.
  return new Promise((resolve) => {
    import('node:child_process').then(({ spawn }) => {
      const child = spawn(BIN, args, { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1' } });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('close', (code) => resolve({ code, out }));
    });
  });
}

async function compare(dir, flags) {
  const [baseline, candidate] = await Promise.all([shop([]), shop(flags)]);
  const run = await parity(['compare', '--baseline', baseline.url, '--candidate', candidate.url, '--quiet'], dir);
  await Promise.all([baseline.close(), candidate.close()]);
  try {
    return JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8'));
  } catch {
    throw new Error(`no report (exit ${run.code}):\n${run.out}`);
  }
}

/** A project directory for one way of obtaining scenarios. */
function project(kind) {
  const dir = mkdtempSync(path.join(tmpdir(), `parity-measure-${kind}-`));
  if (kind === 'curated') {
    cpSync(EXAMPLE, dir, { recursive: true, filter: (src) => !src.includes('.parity') });
    return dir;
  }
  cpSync(path.join(EXAMPLE, 'openapi.yaml'), path.join(dir, 'openapi.yaml'));
  const init = spawnSync(BIN, ['init'], { cwd: dir, encoding: 'utf8' });
  if (init.status !== 0) throw new Error(init.stdout + init.stderr);
  // `init` cannot know the example's admin token; everything else is exactly what it wrote.
  let config = readFileSync(path.join(dir, 'parity.yaml'), 'utf8');
  if (kind === 'openapi-unchained') {
    config = /^generation:/m.test(config) ? config.replace(/^generation:\n/m, 'generation:\n  chain: false\n') : `${config}\ngeneration:\n  chain: false\n`;
  }
  writeFileSync(path.join(dir, 'parity.yaml'), config);
  return dir;
}

const operationOf = (scenario) => scenario.source.operation ?? scenario.name;

async function measure(kind, description) {
  const dir = project(kind);
  const same = await compare(dir, []);
  const total = new Set(same.scenarios.map(operationOf));
  const reached = new Set(same.scenarios.filter((s) => s.outcome === 'unchanged' && s.matched === 'success').map(operationOf));
  const ids = await compare(dir, ['random_ids']);
  const found = [];
  for (const flag of REGRESSIONS) {
    const report = await compare(dir, [flag]);
    if (report.summary.changed > 0) found.push(flag);
  }
  return {
    kind,
    description,
    scenarios: same.summary.total,
    requests: same.summary.requests,
    operations: total.size,
    operations_reached: reached.size,
    matched: same.summary.matched,
    inconclusive: same.summary.inconclusive,
    skipped: same.summary.skipped,
    false_positives_identical: same.summary.changed,
    false_positives_ids_only: ids.summary.changed,
    regressions_found: found.length,
    regressions_missed: REGRESSIONS.filter((flag) => !found.includes(flag)),
  };
}

const rows = [
  await measure('openapi-unchained', '`parity init` on the OpenAPI document, chaining off (the behaviour before phase 2)'),
  await measure('openapi', '`parity init` on the OpenAPI document, nothing written by hand'),
  await measure('curated', "the example's own configuration: OpenAPI plus five hand-written workflows"),
];

const cell = (row) =>
  `| ${row.description} | ${row.scenarios} | ${row.operations_reached} of ${row.operations} | ${row.matched.success} / ${row.matched.expected_error} / ${row.matched.unexpected_error} | ${row.false_positives_identical} / ${row.false_positives_ids_only} | ${row.regressions_found} of ${REGRESSIONS.length} |`;
console.log('| Scenarios from | Scenarios | Operations reached | Matched: success / expected error / not exercised | False positives: identical code / identifiers only | Seeded regressions found |');
console.log('|---|---:|---:|---:|---:|---:|');
for (const row of rows) console.log(cell(row));
for (const row of rows) if (row.regressions_missed.length) console.log(`\n${row.kind} missed: ${row.regressions_missed.join(', ')}`);
if (jsonOut) writeFileSync(jsonOut, `${JSON.stringify({ measured_at: new Date().toISOString(), regressions: REGRESSIONS, rows }, null, 2)}\n`);
