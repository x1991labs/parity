#!/usr/bin/env node
// H4 / "results are a pure function of configuration, scenarios and observed responses":
// the comparison reads the wall clock.
//
// crates/parity-engine/src/diff.rs:1561-1564 (`both_past`) asks whether two timestamps are
// before `OffsetDateTime::now_utc()`. It decides, for two times more than 60 s apart inside a
// resource that is paired under a different identifier in each environment (:781), between
// "a recorded time, unsettled" (inconclusive:rule_needed) and a plain change.
//
// Two servers with fixed, stored data. Jobs are paired by a declared natural key (`name`).
// The baseline's `next_run_at` is ten minutes ago; the candidate's is a fixed instant a few
// seconds after this script starts. The same two answers, byte for byte, are compared before
// and after that instant.
//
// Exit 0: the outcome of the identical comparison changed with the time of day. Exit 1: it did not.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-05`;
const AHEAD = 12_000;

const start = Date.now();
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
// One job on each side: with two or more paired resources in a list the outcome is
// "inconclusive: varies" whatever the answers hold (see 07-paired-list-called-varying.mjs),
// which would hide the mechanism shown here.
const data = {
  baseline: [{ id: 'job_b7f3a91c20de44', name: 'nightly-export', schedule: '0 3 * * *', next_run_at: iso(start - 600_000) }],
  candidate: [{ id: 'job_c05d7712ab9e01', name: 'nightly-export', schedule: '0 3 * * *', next_run_at: iso(start + AHEAD) }],
};
const served = { baseline: new Set(), candidate: new Set() };
function serve(which) {
  const server = createServer((req, res) => {
    const found = req.url.split('?')[0] === '/jobs';
    const text = JSON.stringify(found ? data[which] : { error: 'not found' });
    if (found) served[which].add(createHash('sha256').update(text).digest('hex').slice(0, 16));
    res.writeHead(found ? 200 : 404, { 'content-type': 'application/json' });
    res.end(text);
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

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
const b = await serve('baseline');
const c = await serve('candidate');
writeFileSync(path.join(WORK, 'calls.yaml'), 'requests:\n  - { name: jobs, path: /jobs }\n');
writeFileSync(path.join(WORK, 'parity.yaml'), `version: 1
environments:
  baseline: { url: "${b.url}" }
  candidate: { url: "${c.url}" }
identity:
  resources:
    - { name: jobs, request: /jobs, key: [name] }
sources:
  - requests: ./calls.yaml
`);

const runs = [];
async function run(label) {
  const out = await parity(['compare', '--quiet', '-o', 'report.json'], WORK);
  const report = JSON.parse(readFileSync(path.join(WORK, 'report.json'), 'utf8'));
  const s = report.scenarios[0];
  const outcome = `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`;
  const d = s.steps[0].differences.find((x) => x.path.endsWith('next_run_at'));
  runs.push(outcome);
  console.log(`${label}: exit ${out.code}; outcome ${outcome}; ${d ? `${d.path} ${JSON.stringify(d.baseline)} / ${JSON.stringify(d.candidate)} unsettled=${d.unsettled ?? 'no'}; "${d.message.slice(0, 150)}"` : 'no difference at next_run_at'}`);
  console.log(`   proposals: ${JSON.stringify((report.suggestions ?? []).map((x) => [x.rule.kind, x.rule.path || x.rule.key]))}; pairs: ${JSON.stringify((report.identity?.mappings ?? []).map((m) => [m.baseline, m.candidate, m.evidence]))}`);
}
console.log(`binary: ${PARITY}`);
console.log(`candidate's next_run_at is ${data.candidate[0].next_run_at}; now ${iso(Date.now())}`);
await run(`before that instant (${iso(Date.now())})`);
await new Promise((r) => setTimeout(r, Math.max(0, start + AHEAD + 1500 - Date.now())));
await run(`after that instant  (${iso(Date.now())})`);
b.close();
c.close();
console.log(`distinct answers served for GET /jobs: baseline ${served.baseline.size}, candidate ${served.candidate.size} (1 and 1: every run compared the same bytes)`);
const flipped = runs[0] !== runs[1] && served.baseline.size === 1 && served.candidate.size === 1;
console.log(flipped ? `REPRODUCED: identical answers, ${runs[0]} before and ${runs[1]} after` : 'not reproduced');
process.exit(flipped ? 0 : 1);
