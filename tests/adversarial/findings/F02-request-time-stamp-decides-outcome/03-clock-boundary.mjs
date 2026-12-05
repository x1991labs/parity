#!/usr/bin/env node
// H4, isolated: a value that each environment derives from its own clock at the moment it
// handles the request. The two requests of a step are sent together, so the two values are
// usually EQUAL (same second, or same millisecond) and differ only when a tick of the clock
// falls between the two servers handling them. What the scenario is then called depends on
// which side of that tick each request fell, i.e. on timing, not on behaviour:
//
//   write (no replay is made for a mutating scenario):  unchanged  <->  inconclusive:rule_needed
//   write, a time the engine does not recognise as one:  unchanged  <->  changed
//   read, value recognised as a time:                    unchanged  <->  inconclusive:rule_needed
//                                                                   <->  inconclusive:nondeterministic
//   read, clock-derived number that is not a time:       unchanged  <->  changed
//                                                                   <->  inconclusive:nondeterministic
//
// Both servers run the same code and are created anew for every run, so every run is identical.
// `lag` is a fixed delay before one server handles a request (a slower host, a longer route):
// it only makes the tick fall between the two more often; the cases with no lag show the
// mechanism needs none.
//
// Exit 0: at least one case shows scenarios that the rig would count as unstable
// (scripts/eval/acceptance.mjs:147-156). Exit 1: none.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-03`;
const RUNS = Number(process.argv[2] ?? 30);
const SCENARIOS = Number(process.argv[3] ?? 20);
const ONLY = process.argv[4];

const pad = (n, w = 2) => String(n).padStart(w, '0');
const stamps = {
  // 2026-11-29T01:02:03.456Z, what the bundled example writes.
  rfc3339_ms: () => new Date().toISOString(),
  // 2026-11-29 01:02:03, what SQL databases and many PHP and Python applications write.
  datetime_s: () => { const d = new Date(); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`; },
  // 1795951736: whole seconds since 1970, as a number.
  epoch_s: () => Math.floor(Date.now() / 1000),
  // 1795951736123: milliseconds since 1970, as a number.
  epoch_ms: () => Date.now(),
  // Seconds left in the current rate-limit window of one hour: a number derived from the clock.
  window_s: () => 3600 - (Math.floor(Date.now() / 1000) % 3600),
};

function serve({ lag, member, stamp }) {
  let seq = 0;
  const server = createServer((req, res) => {
    const answer = () => {
      const url = req.url.split('?')[0];
      let status = 404;
      let body = { error: 'not found' };
      if (req.method === 'POST' && url === '/notes') { status = 201; body = { id: ++seq, text: 'note', [member]: stamp() }; }
      if (req.method === 'GET' && url === '/status') { status = 200; body = { status: 'ok', version: '2.4.1', [member]: stamp() }; }
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    req.resume();
    req.on('end', () => (lag > 0 ? setTimeout(answer, lag) : answer()));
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

const CASES = [
  { name: 'write-rfc3339-ms', what: 'POST, created_at in RFC 3339 to the millisecond, no lag', write: true, member: 'created_at', stamp: 'rfc3339_ms', lagB: 0, lagC: 0 },
  { name: 'write-epoch-s', what: 'POST, `created` in whole seconds since 1970, no lag', write: true, member: 'created', stamp: 'epoch_s', lagB: 0, lagC: 0 },
  { name: 'write-epoch-s-lag', what: 'POST, `created` in whole seconds since 1970, candidate 25 ms slower', write: true, member: 'created', stamp: 'epoch_s', lagB: 0, lagC: 25 },
  { name: 'write-datetime-s-lag', what: 'POST, created_at as `YYYY-MM-DD HH:MM:SS`, candidate 25 ms slower', write: true, member: 'created_at', stamp: 'datetime_s', lagB: 0, lagC: 25 },
  { name: 'write-epoch-ms-unnamed', what: 'POST, `created_on` in milliseconds since 1970 (a number under a name the engine does not read as a time), no lag', write: true, member: 'created_on', stamp: 'epoch_ms', lagB: 0, lagC: 0 },
  { name: 'write-epoch-s-unnamed-lag', what: 'POST, `created_on` in whole seconds since 1970 (same), candidate 25 ms slower', write: true, member: 'created_on', stamp: 'epoch_s', lagB: 0, lagC: 25 },
  { name: 'read-rfc3339-ms', what: 'GET, server_time in RFC 3339 to the millisecond, no lag', write: false, member: 'server_time', stamp: 'rfc3339_ms', lagB: 0, lagC: 0 },
  { name: 'read-datetime-s-baseline-lag', what: 'GET, server_time as `YYYY-MM-DD HH:MM:SS`, baseline 25 ms slower', write: false, member: 'server_time', stamp: 'datetime_s', lagB: 25, lagC: 0 },
  { name: 'read-datetime-s-candidate-lag', what: 'GET, server_time as `YYYY-MM-DD HH:MM:SS`, candidate 25 ms slower', write: false, member: 'server_time', stamp: 'datetime_s', lagB: 0, lagC: 25 },
  { name: 'read-counter-baseline-lag', what: 'GET, seconds_until_reset (a number, not a time), baseline 25 ms slower', write: false, member: 'seconds_until_reset', stamp: 'window_s', lagB: 25, lagC: 0 },
  { name: 'read-counter-no-lag', what: 'GET, seconds_until_reset (a number, not a time), no lag', write: false, member: 'seconds_until_reset', stamp: 'window_s', lagB: 0, lagC: 0 },
].filter((c) => !ONLY || c.name === ONLY);

rmSync(WORK, { recursive: true, force: true });
let unstableAnywhere = 0;
console.log(`binary: ${PARITY}; ${RUNS} identical runs per case, ${SCENARIOS} scenarios per run\n`);
for (const c of CASES) {
  const dir = path.join(WORK, c.name);
  mkdirSync(dir, { recursive: true });
  const requests = Array.from({ length: SCENARIOS }, (_, i) => (c.write
    ? `  - { name: note ${i + 1}, method: POST, path: /notes, body: { text: note } }`
    : `  - { name: status ${i + 1}, path: /status, query: { n: ${i + 1} } }`));
  writeFileSync(path.join(dir, 'calls.yaml'), `requests:\n${requests.join('\n')}\n`);
  const variants = {};
  const totals = {};
  const proposalsPerRun = [];
  let runsWithADeviation = 0;
  let discarded = 0;
  let sample = {};
  for (let i = 0; i < RUNS; i++) {
    const b = await serve({ lag: c.lagB, member: c.member, stamp: stamps[c.stamp] });
    const cand = await serve({ lag: c.lagC, member: c.member, stamp: stamps[c.stamp] });
    writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${cand.url}" }\nsources:\n  - requests: ./calls.yaml\n`);
    const run = await parity(['compare', '--quiet', '-o', 'report.json'], dir);
    await b.close();
    await cand.close();
    let report;
    try { report = JSON.parse(readFileSync(path.join(dir, 'report.json'), 'utf8')); } catch { console.log(`${c.name}: no report (exit ${run.code}): ${run.out.slice(0, 400)}`); process.exit(2); }
    // A run in which the machine could not open a connection (this host runs other load and
    // runs out of local ports at times) says nothing about the engine: it is made again.
    if (report.summary.errors > 0) {
      discarded++;
      if (discarded > 200) { console.log(`${c.name}: the machine cannot open connections; giving up`); process.exit(2); }
      await new Promise((r) => setTimeout(r, 1500));
      i--;
      continue;
    }
    const perRun = new Set();
    for (const s of report.scenarios) {
      const outcome = `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`;
      (variants[s.id] ??= new Set()).add(outcome);
      totals[outcome] = (totals[outcome] ?? 0) + 1;
      perRun.add(outcome);
      if (!sample[outcome]) {
        const d = s.steps.flatMap((t) => t.differences)[0];
        sample[outcome] = d ? `${d.path} ${JSON.stringify(d.baseline)} / ${JSON.stringify(d.candidate)}${d.unsettled ? ` [unsettled: ${d.unsettled}]` : ''}${d.nondeterministic ? ' [baseline varies]' : ''}${d.candidate_varies ? ' [candidate varies]' : ''}` : (s.reason ?? 'no difference').slice(0, 150);
      }
    }
    if (perRun.size > 1) runsWithADeviation++;
    proposalsPerRun.push((report.suggestions ?? []).length);
  }
  let unstable = 0;
  let stochastic = 0;
  for (const set of Object.values(variants)) {
    if (set.size < 2) continue;
    if ([...set].filter((o) => o !== 'inconclusive:nondeterministic').length > 1) unstable++; else stochastic++;
  }
  unstableAnywhere += unstable;
  const samples = RUNS * SCENARIOS;
  console.log(`== ${c.name}: ${c.what}`);
  for (const [outcome, n] of Object.entries(totals).sort((x, y) => y[1] - x[1])) console.log(`   ${String(n).padStart(5)} of ${samples} scenario runs (${((100 * n) / samples).toFixed(2)}%)  ${outcome}   e.g. ${sample[outcome]}`);
  console.log(`   runs in which not every scenario had the same outcome: ${runsWithADeviation} of ${RUNS}`);
  console.log(`   proposals per run: ${proposalsPerRun.join(' ')}`);
  if (discarded) console.log(`   (${discarded} runs made again: the machine could not open a connection)`);
  console.log(`   as the rig counts over these ${RUNS} runs: ${unstable} of ${SCENARIOS} scenarios UNSTABLE (H4), ${stochastic} alternating only with inconclusive:nondeterministic\n`);
}
process.exit(unstableAnywhere > 0 ? 0 : 1);
