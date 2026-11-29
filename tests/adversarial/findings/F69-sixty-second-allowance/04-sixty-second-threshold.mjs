#!/usr/bin/env node
// H4, isolated: the fixed 60-second allowance decides between "a clock" and "a change".
//
// Two timestamps that differ are unsettled (inconclusive:rule_needed, a `clock` rule is proposed)
// when they are at most 60 s apart, and a plain change when they are further apart
// (crates/parity-engine/src/diff.rs:773 for strings, :862 for numbers; an accepted `clock` rule
// applies the same limit at :712). Whether two environments are 59 s or 61 s apart at the moment
// of a run is a fact about when the run was made, whenever the value is one each environment
// refreshes on its own schedule: a cached report's `generated_at`, a job's `last_run_at`,
// a health check's `last_checked_at`.
//
// Both servers here run the same code: a statistics document recomputed every 80 s. The only
// thing that differs is the phase of the schedule (the candidate was started 15 s later).
// So the two `generated_at` values are 15 s apart for 65 s of every 80 s, and 65 s apart for
// the other 15 s. Nothing is restarted between runs because nothing is stored: every answer is
// a function of the wall clock alone.
//
// Two project directories are compared at the same instants: one in the default configuration,
// one after `parity rules accept` of the proposed clock rule.
//
// Exit 0: outcomes differed between identical runs in either directory. Exit 1: they did not.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-04`;
const RUNS = Number(process.argv[2] ?? 32);
const PERIOD = 80_000;
const PHASE = 15_000;
const EVERY = Number(process.argv[3] ?? 2600);
// `rfc3339` (recognised since before round 2) or `epoch` (whole seconds, recognised by round 2 item 2).
const FORMAT = process.argv[4] ?? 'epoch';

function serve(phase) {
  const server = createServer((req, res) => {
    const now = Date.now();
    const refreshed = Math.floor((now - phase) / PERIOD) * PERIOD + phase;
    const body = req.url.split('?')[0] === '/stats'
      ? { visits: 1280, signups: 37, generated_at: FORMAT === 'epoch' ? Math.floor(refreshed / 1000) : new Date(refreshed).toISOString() }
      : { error: 'not found' };
    res.writeHead(body.error ? 404 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections?.(); server.close(); } })));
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

rmSync(WORK, { recursive: true, force: true });
const b = await serve(0);
const c = await serve(PHASE);
const dirs = { default: path.join(WORK, 'default'), 'rule accepted': path.join(WORK, 'with-rule') };
for (const dir of Object.values(dirs)) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'calls.yaml'), 'requests:\n  - { name: statistics, path: /stats }\n');
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - requests: ./calls.yaml\n`);
}
const read = (dir) => JSON.parse(readFileSync(path.join(dir, 'report.json'), 'utf8'));
const outcomeOf = (report) => { const s = report.scenarios[0]; return `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`; };

// Accept the proposed rule in the second directory: wait until the two values are 15 s apart.
while ((Date.now() % PERIOD) < PHASE + 500 || (Date.now() % PERIOD) > PERIOD - 3000) await sleep(250);
await parity(['compare', '--quiet', '-o', 'report.json'], dirs['rule accepted']);
const proposed = read(dirs['rule accepted']).suggestions ?? [];
console.log(`binary: ${PARITY}; format: ${FORMAT}`);
console.log(`proposed while the values are 15 s apart: ${JSON.stringify(proposed.map((s) => [s.rule.id, s.rule.kind, s.rule.operation, s.rule.path, `${s.rule.seconds} s`]))}`);
if (proposed.length !== 1) { console.log('expected exactly one proposal'); b.close(); c.close(); process.exit(1); }
const accepted = await parity(['rules', 'accept', '--report', 'report.json', proposed[0].rule.id], dirs['rule accepted']);
console.log(`parity rules accept ${proposed[0].rule.id}: exit ${accepted.code}`);

const seen = { default: {}, 'rule accepted': {} };
const lines = [];
for (let i = 0; i < RUNS; i++) {
  const started = Date.now();
  const row = [`run ${String(i + 1).padStart(2)}  ${String(Math.floor((started % PERIOD) / 1000)).padStart(2)} s into the baseline's 80 s cycle`];
  await Promise.all(Object.entries(dirs).map(async ([label, dir]) => {
    await parity(['compare', '--quiet', '-o', 'report.json'], dir);
    const report = read(dir);
    const outcome = outcomeOf(report);
    seen[label][outcome] = (seen[label][outcome] ?? 0) + 1;
    const d = report.scenarios[0].steps[0].differences[0];
    const step = report.scenarios[0].steps[0];
    const values = d ? `${JSON.stringify(d.baseline)} / ${JSON.stringify(d.candidate)}` : 'no difference reported';
    row[label === 'default' ? 1 : 2] = `${label}: ${outcome.padEnd(26)} ${label === 'default' ? values : ''}`;
    void step;
  }));
  lines.push(row.join('   '));
  await sleep(Math.max(0, EVERY - (Date.now() - started)));
}
b.close();
c.close();
console.log(lines.join('\n'));
let flipped = false;
for (const [label, counts] of Object.entries(seen)) {
  const set = Object.keys(counts);
  const others = set.filter((o) => o !== 'inconclusive:nondeterministic');
  console.log(`\n${label}: ${Object.entries(counts).map(([o, n]) => `${n}x ${o}`).join(', ')}`);
  console.log(`  as the rig counts: ${set.length > 1 && others.length > 1 ? 'UNSTABLE (H4)' : set.length > 1 ? 'alternates only with inconclusive:nondeterministic' : 'stable'}${set.some((o) => o.startsWith('changed')) ? '; a change is reported between two copies of the same code' : ''}`);
  if (set.length > 1) flipped = true;
}
process.exit(flipped ? 0 : 1);
