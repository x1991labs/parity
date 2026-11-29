#!/usr/bin/env node
// H4, isolated: the nondeterminism check is a small sample, and what it samples decides the
// outcome class. A member that takes one of a FEW values at random on every request (which of
// two nodes answered, a cache HIT or MISS, an A/B bucket) is identical behaviour in both
// environments. Per run, a read of it ends as:
//
//   unchanged                       the two environments drew the same value, and so did the
//                                   single replay of the baseline (runner.rs:2835-2873);
//   inconclusive:nondeterministic   a replay of the baseline drew another value;
//   changed                         the environments drew different values and the baseline's
//                                   replays (at most two when none differs, runner.rs:2805-2829)
//                                   drew the first value again. When the one replay of the
//                                   candidate then differs, the report adds "the candidate gave
//                                   different answers ...; the baseline did not. That is a
//                                   change in itself" (runner.rs:1354-1358).
//
// Both servers run the same code; they are created anew for every run.
// Usage: node 09-few-valued-random.mjs [runs=30] [scenarios=20] [values=2]
// Exit 0: scenarios are unstable as the rig counts (acceptance.mjs:147-156). Exit 1: none.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-09`;
const RUNS = Number(process.argv[2] ?? 30);
const SCENARIOS = Number(process.argv[3] ?? 20);
const VALUES = Number(process.argv[4] ?? 2);

function serve() {
  const server = createServer((req, res) => {
    const found = req.url.split('?')[0] === '/whoami';
    res.writeHead(found ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(found ? { service: 'catalog', version: '2.4.1', served_by: `node-${1 + Math.floor(Math.random() * VALUES)}` } : { error: 'not found' }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(done); }) })));
}
function parity(argv, cwd) {
  const env = { ...process.env, NO_COLOR: '1' };
  delete env.CI;
  return new Promise((resolve) => {
    const child = spawn(PARITY, argv, { cwd, env });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
writeFileSync(path.join(WORK, 'calls.yaml'), `requests:\n${Array.from({ length: SCENARIOS }, (_, i) => `  - { name: whoami ${i + 1}, path: /whoami, query: { n: ${i + 1} } }`).join('\n')}\n`);
const variants = {};
const totals = {};
const sample = {};
let discarded = 0;
for (let i = 0; i < RUNS; i++) {
  const b = await serve();
  const c = await serve();
  writeFileSync(path.join(WORK, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - requests: ./calls.yaml\n`);
  const run = await parity(['compare', '--quiet', '-o', 'report.json'], WORK);
  await b.close();
  await c.close();
  let report;
  try { report = JSON.parse(readFileSync(path.join(WORK, 'report.json'), 'utf8')); } catch { console.log(`no report (exit ${run.code}): ${run.out.slice(0, 400)}`); process.exit(2); }
  // A run in which this machine could not open a connection says nothing about the engine.
  if (report.summary.errors > 0) { if (++discarded > 200) process.exit(2); await new Promise((r) => setTimeout(r, 1500)); i--; continue; }
  for (const s of report.scenarios) {
    const outcome = `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`;
    (variants[s.id] ??= new Set()).add(outcome);
    totals[outcome] = (totals[outcome] ?? 0) + 1;
    sample[outcome] ??= (s.reason ?? s.steps[0].differences[0]?.message ?? 'no difference').slice(0, 230);
  }
}
let unstable = 0;
let stochastic = 0;
for (const set of Object.values(variants)) {
  if (set.size < 2) continue;
  if ([...set].filter((o) => o !== 'inconclusive:nondeterministic').length > 1) unstable++; else stochastic++;
}
const n = RUNS * SCENARIOS;
console.log(`binary: ${PARITY}; ${RUNS} identical runs, ${SCENARIOS} scenarios each; \`served_by\` is one of ${VALUES} values at random, in both environments`);
for (const [outcome, count] of Object.entries(totals).sort((x, y) => y[1] - x[1])) console.log(`  ${String(count).padStart(5)} of ${n} scenario runs (${((100 * count) / n).toFixed(1)}%)  ${outcome}\n        "${sample[outcome]}"`);
if (discarded) console.log(`  (${discarded} runs made again: the machine could not open a connection)`);
console.log(`as the rig counts: ${unstable} of ${SCENARIOS} scenarios UNSTABLE (H4), ${stochastic} alternating only with inconclusive:nondeterministic`);
process.exit(unstable > 0 ? 0 : 1);
