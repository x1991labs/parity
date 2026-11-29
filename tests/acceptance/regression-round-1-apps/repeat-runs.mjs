#!/usr/bin/env node
// A diagnostic, not a measurement of the protocol: onboards one already-exposed application as
// the acceptance rig does and then runs `parity compare --quiet` many times in a row, with one
// binary after another on the same two copies, recording for every run how long it took, what
// the report counts, the first error the report gives, and how many sockets of this machine
// were waiting to be released (TIME_WAIT) when the run ended. It answers one question: when
// whole runs are reported as errors, does that follow the engine or the machine?
//
//   PARITY_TEST_DOCKER_DNS=1.1.1.1 node tests/acceptance/regression-round-1-apps/repeat-runs.mjs \
//     --only planka --runs 60 --bins label=/path/to/parity,label=/path/to/parity --out file.json
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { docker, proxy } from '../../../scripts/eval/harness.mjs';
import { NAMES, NETWORK, TARGETS } from '../../../scripts/eval/targets-acceptance-1.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const target = TARGETS.find((t) => t.name === option('--only', 'planka'));
const RUNS = Number(option('--runs', '60'));
const BINS = option('--bins', '').split(',').filter(Boolean).map((b) => b.split('='));
const WORK = path.join(homedir(), '.cache/parity-measure/repeat-runs');

function cleanup() {
  try { docker('rm', '-f', '-v', ...NAMES); } catch {}
  try { docker('network', 'rm', NETWORK); } catch {}
}
process.on('exit', cleanup);
process.on('SIGINT', () => process.exit(130));

const run = (bin, argv, cwd, env) => new Promise((resolve) => {
  const started = performance.now();
  const child = spawn(bin, argv, { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1', ...env } });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  child.on('close', (code) => resolve({ code, out, ms: Math.round(performance.now() - started) }));
});
const waiting = () => spawnSync('sh', ['-c', 'netstat -an -p tcp | grep -c TIME_WAIT'], { encoding: 'utf8' }).stdout.trim();
const load = () => String(spawnSync('sysctl', ['-n', 'vm.loadavg'], { encoding: 'utf8' }).stdout ?? '').trim();

const [upstreamA, upstreamB] = await target.start();
const env = { ...(target.env ?? {}), ...((await target.credentials?.(upstreamA, upstreamB)) ?? {}) };
const [a, b] = [await proxy(upstreamA, {}), await proxy(upstreamB, {})];
const urls = { baseline: a.url, candidate: b.url };
const result = { application: target.name, runs_each: RUNS, started_at: new Date().toISOString(), load_at_start: load(), binaries: [] };
for (const [label, bin] of BINS) {
  const dir = path.join(WORK, `${target.name}-${label}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const init = await run(bin, ['init', ...(target.initArgs ?? []), '--baseline', urls.baseline, '--candidate', urls.candidate], dir, env);
  const steps = await target.onboard(dir, urls, init, env);
  if (steps.after) await run(bin, steps.after, dir, env);
  const rows = [];
  for (let i = 0; i < RUNS; i++) {
    const res = await run(bin, ['compare', '--quiet'], dir, env);
    let report = null;
    try { report = JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8')); } catch {}
    const failed = (report?.scenarios ?? []).filter((s) => s.outcome === 'error');
    rows.push({ run: i + 1, ms: res.ms, exit: res.code, requests: report?.summary?.requests ?? null, errors: report?.summary?.errors ?? null, scenarios: report?.summary?.total ?? null, first_error: failed[0] ? `${failed[0].reason_code}: ${String(failed[0].reason ?? '').slice(0, 300)}` : null, preflight: report?.preflight ? String(report.preflight.message ?? '').slice(0, 200) : null, sockets_in_time_wait: Number(waiting()) });
  }
  const bad = rows.filter((r) => r.errors > 0);
  result.binaries.push({ label, binary: bin, version: (await run(bin, ['--version'], dir, env)).out.trim(), runs: rows.length, runs_with_errors: bad.length, runs_where_every_scenario_is_an_error: rows.filter((r) => r.errors === r.scenarios && r.scenarios > 0).length, median_ms: [...rows.map((r) => r.ms)].sort((x, y) => x - y)[Math.floor((rows.length - 1) / 2)], requests_per_run: rows[0]?.requests ?? null, most_sockets_in_time_wait: Math.max(...rows.map((r) => r.sockets_in_time_wait)), first_error: bad[0]?.first_error ?? null, load_after: load(), rows });
  console.error(`${label}: ${bad.length} of ${rows.length} runs with errors; median ${result.binaries.at(-1).median_ms} ms; most sockets in TIME_WAIT ${result.binaries.at(-1).most_sockets_in_time_wait}${bad[0] ? `; first error: ${bad[0].first_error}` : ''}`);
}
a.close();
b.close();
if (option('--out')) writeFileSync(option('--out'), `${JSON.stringify(result, null, 2)}\n`);
cleanup();
