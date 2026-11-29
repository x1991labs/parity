#!/usr/bin/env node
// H4 on the bundled example as a NEW USER meets it, measured the way the acceptance rig
// measures an application (scripts/eval/acceptance.mjs:131-156 and :298-313):
//
//   1. `parity init` in a directory that holds the example's openapi.yaml (no hand-written rule);
//   2. a block of N identical `parity compare` runs in the default configuration;
//   3. up to five passes of "compare, then `parity rules accept` every proposal by name";
//   4. a second block of N identical runs with those rules in force.
//
// Both servers are restarted before every run, so their state is identical each time.
// For each block: every scenario whose outcome string (`outcome:reason_code`) is not the same
// in every run, the strings seen and how often, the differences behind each, the proposals per
// run, and whether the flip counts against H4 as the rig counts it (anything but
// "X <-> inconclusive:nondeterministic").
//
// Exit 0: outcomes differed between identical runs. Exit 1: they did not.
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, repositoryRoot, scratchRoot } from '../../lib/local.mjs';

const ROOT = repositoryRoot;
const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-02`;
const RUNS = Number(process.argv[2] ?? 30);

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
// server.mjs starts only when run under its real path (it compares import.meta.url with argv[1]).
const project = path.join(realpathSync(WORK), 'shop-api');
mkdirSync(project, { recursive: true });
for (const f of ['openapi.yaml', 'server.mjs']) cpSync(`${ROOT}/examples/shop-api/${f}`, path.join(project, f));

const children = new Set();
function startServer(variant) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(project, 'server.mjs'), '--variant', variant, '--port', '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
    children.add(child);
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
      const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
      if (m) resolve({ url: m[1], stop: () => new Promise((done) => { child.once('exit', () => { children.delete(child); done(); }); child.kill('SIGTERM'); }) });
    });
    child.once('error', reject);
  });
}
function parity(argv) {
  const env = { ...process.env, NO_COLOR: '1', SHOP_ADMIN_TOKEN: 'demo-admin-token' };
  delete env.CI;
  return new Promise((resolve) => {
    const child = spawn(PARITY, argv, { cwd: project, env });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}
process.on('exit', () => { for (const c of children) c.kill('SIGKILL'); });

/** One comparison against two freshly started servers. */
async function compareOnce(file) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const [b, c] = [await startServer('baseline'), await startServer('candidate')];
    const run = await parity(['compare', '--quiet', '--baseline', b.url, '--candidate', c.url, '-o', file]);
    await b.stop();
    await c.stop();
    let report;
    try { report = JSON.parse(readFileSync(file, 'utf8')); } catch { console.log(`no report (exit ${run.code}): ${run.out.slice(0, 400)}`); process.exit(2); }
    // A run in which this machine could not open a connection says nothing about the engine.
    if (report.summary.errors > 0) { await new Promise((r) => setTimeout(r, 1500)); continue; }
    return { run, report };
  }
  console.log('the machine cannot open connections; giving up');
  process.exit(2);
}

async function block(label) {
  const runs = [];
  for (let i = 0; i < RUNS; i++) {
    const { run, report } = await compareOnce(path.join(WORK, `${label}-${String(i + 1).padStart(2, '0')}.json`));
    runs.push({
      code: run.code,
      summary: report.summary,
      outcomes: Object.fromEntries(report.scenarios.map((s) => [s.id, `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`])),
      names: Object.fromEntries(report.scenarios.map((s) => [s.id, s.name])),
      mutating: Object.fromEntries(report.scenarios.map((s) => [s.id, s.mutating])),
      noise: Object.fromEntries(report.scenarios.map((s) => [s.id, s.noise_check ?? 'none'])),
      differences: Object.fromEntries(report.scenarios.map((s) => [s.id, s.steps.flatMap((t) => t.differences.map((d) => `${d.path} ${JSON.stringify(d.baseline)} / ${JSON.stringify(d.candidate)}${d.unsettled ? ` [${d.unsettled}]` : ''}${d.nondeterministic ? ' [varies]' : ''}`))])),
      proposals: (report.suggestions ?? []).map((s) => `${s.rule.kind} ${s.rule.operation} ${s.rule.path ?? s.rule.key ?? ''}`),
      rules: (report.rules ?? []).map((r) => `${r.kind} ${r.operation} ${r.path} applied ${r.applied}`),
      fingerprint: report.run.config_fingerprint,
      order: report.scenarios.map((s) => s.id).join(','),
    });
  }
  console.log(`\n================ ${label}: ${RUNS} identical runs, ${[...new Set(runs.map((r) => r.summary.total))].join('/')} scenarios each ================`);
  console.log(`exit codes:           ${runs.map((r) => r.code).join(' ')}`);
  console.log(`inconclusive per run: ${runs.map((r) => r.summary.inconclusive).join(' ')}`);
  console.log(`unchanged per run:    ${runs.map((r) => r.summary.unchanged).join(' ')}`);
  console.log(`changed per run:      ${runs.map((r) => r.summary.changed).join(' ')}`);
  console.log(`proposals per run:    ${runs.map((r) => r.proposals.length).join(' ')}`);
  console.log(`distinct configuration fingerprints: ${new Set(runs.map((r) => r.fingerprint)).size}; distinct scenario id orders: ${new Set(runs.map((r) => r.order)).size}`);
  const seen = {};
  for (const r of runs) for (const p of r.proposals) seen[p] = (seen[p] ?? 0) + 1;
  console.log('proposals, and in how many runs each appeared:');
  for (const [p, n] of Object.entries(seen)) console.log(`  ${String(n).padStart(2)}/${RUNS}  ${p}`);
  if (runs[0].rules.length) console.log(`rules in force (first run): ${runs[0].rules.join('; ')}`);
  let unstable = 0;
  let stochastic = 0;
  console.log('scenarios whose outcome is not the same in every run:');
  for (const id of Object.keys(runs[0].outcomes)) {
    const counts = {};
    for (const r of runs) counts[r.outcomes[id]] = (counts[r.outcomes[id]] ?? 0) + 1;
    const set = Object.keys(counts);
    if (set.length < 2) continue;
    const h4 = set.filter((o) => o !== 'inconclusive:nondeterministic').length > 1;
    if (h4) unstable++; else stochastic++;
    console.log(`  ${h4 ? 'H4-UNSTABLE' : 'stochastic '}  ${runs[0].names[id]}${runs[0].mutating[id] ? '  (makes writes)' : ''}`);
    for (const [o, n] of Object.entries(counts)) {
      const sample = runs.find((r) => r.outcomes[id] === o);
      console.log(`      ${String(n).padStart(2)}x ${o.padEnd(28)} noise check: ${sample.noise[id]}; ${sample.differences[id].slice(0, 2).join('; ') || 'no difference'}`);
    }
  }
  console.log(`as the rig counts (acceptance.mjs:147-156): ${unstable} unstable (H4), ${stochastic} alternating only with "inconclusive:nondeterministic"`);
  return unstable + stochastic;
}

console.log(`binary: ${PARITY}`);
{
  const [b, c] = [await startServer('baseline'), await startServer('candidate')];
  const init = await parity(['init', '--baseline', b.url, '--candidate', c.url, '--bearer-env', 'SHOP_ADMIN_TOKEN']);
  console.log(`parity init: exit ${init.code}`);
  await b.stop();
  await c.stop();
}
let flips = await block('default');

// Accept what is proposed, each rule by name, as the rig does: at most five passes.
const accepted = [];
for (let pass = 0; pass < 5; pass++) {
  const file = path.join(WORK, `accept-pass-${pass + 1}.json`);
  const { report } = await compareOnce(file);
  const ids = (report.suggestions ?? []).map((s) => s.rule.id).filter((id) => !accepted.includes(id));
  console.log(`\naccept pass ${pass + 1}: proposed ${JSON.stringify((report.suggestions ?? []).map((s) => `${s.rule.id} ${s.rule.kind} ${s.rule.operation} ${s.rule.path ?? ''}`))}`);
  if (ids.length === 0) break;
  const out = await parity(['rules', 'accept', '--report', file, ...ids]);
  console.log(`  parity rules accept ${ids.join(' ')}: exit ${out.code}`);
  if (out.code !== 0) { console.log(out.out.slice(0, 400)); break; }
  accepted.push(...ids);
}
console.log(`rules accepted: ${accepted.length}`);
flips += await block('with-rules');
process.exit(flips > 0 ? 0 : 1);
