#!/usr/bin/env node
// What `parity rules show` (and the rules file, where the evidence is stored) tells the person
// deciding. Two statements that are not so:
//  a. Evidence for a `clock` proposal on a mutating request: "The baseline gives the same value
//     every time it is asked, so this is a time each environment recorded once ..., not the time of
//     the request." The baseline was asked once: a scenario that mutates is not replayed
//     (runner.rs:1241-1242). runner.rs:724-729 chooses this sentence whenever the difference is not
//     marked nondeterministic, which is also the case when nothing was checked. Here the value IS
//     the time of the request.
//  b. Semantics of a `clock` rule on an epoch number (recognised since round 2 item 2): "Both sides
//     must have a valid RFC 3339 timestamp here" (rules.rs:60-64, unchanged by 0837760). A number is
//     never an RFC 3339 timestamp; what is enforced is "two numbers readable as seconds since 1970,
//     in the same unit, no more than 60 apart".
// Owner (rule acceptance): "Every rule must identify its scope, comparison semantics and evidence."
// Exit 0: both reproduced. Exit 1: otherwise.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const BIN = parityBinary;
const HERE = scratchRoot;
const DIR0 = join(HERE, 'work-18');
rmSync(DIR0, { recursive: true, force: true });
mkdirSync(DIR0, { recursive: true });
mkdirSync(join(HERE, 'home'), { recursive: true });
const dir = realpathSync(DIR0);
const parity = (args) => new Promise((resolve) => {
  const child = spawn(BIN, args, { cwd: dir, env: { PATH: '/usr/bin:/bin', HOME: join(HERE, 'home'), LANG: 'en_US.UTF-8', TERM: 'dumb', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let all = '';
  child.stdout.on('data', (d) => (all += d));
  child.stderr.on('data', (d) => (all += d));
  child.on('close', (code) => resolve({ code, all }));
});
const api = (aheadSeconds) => new Promise((resolve) => {
  const posts = { count: 0 };
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      let body = null;
      // The time of the request, as a server stamps it (the candidate's clock runs ahead).
      if (req.method === 'POST' && req.url === '/notes') { posts.count += 1; body = { title: 'hello', created_at: new Date(Date.now() + aheadSeconds * 1000).toISOString() }; }
      if (req.method === 'GET' && req.url === '/jobs/7') body = { name: 'nightly', updated_at: 1795912000 + aheadSeconds * 3 };
      res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body ?? { error: 'no such route' }));
    });
  });
  server.listen(0, '127.0.0.1', () => resolve({ server, posts, url: `http://127.0.0.1:${server.address().port}` }));
});
const [a, b] = [await api(0), await api(1)];
writeFileSync(join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n  candidate:\n    url: ${b.url}\nsources:\n  - requests: ./requests.yaml\n`);
writeFileSync(join(dir, 'requests.yaml'), 'requests:\n  - name: create a note\n    method: POST\n    path: /notes\n    body: {title: hello}\n  - name: job\n    path: /jobs/7\n');
await parity(['compare']);
a.server.close(); b.server.close();
const report = JSON.parse(readFileSync(join(dir, '.parity/report.json'), 'utf8'));
const note = report.suggestions.find((s) => s.rule.operation === 'POST /notes');
const job = report.suggestions.find((s) => s.rule.operation === 'GET /jobs/7');
if (!note || !job) { console.log('proposals missing:', JSON.stringify(report.suggestions.map((s) => s.rule))); process.exit(1); }
const showNote = await parity(['rules', 'show', note.rule.id]);
const showJob = await parity(['rules', 'show', job.rule.id]);
const pick = (text, label) => (text.split('\n').find((l) => l.trim().startsWith(label)) ?? '').trim();

console.log(`[a] $ parity rules show ${note.rule.id}     (POST /notes, $.created_at)`);
console.log('    ' + pick(showNote.all, 'evidence'));
console.log(`    times the baseline was sent POST /notes during the run: ${a.posts.count}; the scenario's nondeterminism check: ${report.scenarios.find((s) => s.name === 'create a note').noise_check ?? 'none recorded'}`);
console.log(`\n[b] $ parity rules show ${job.rule.id}     (GET /jobs/7, $.updated_at)`);
console.log('    ' + pick(showJob.all, 'compares'));
console.log('    ' + pick(showJob.all, 'example'));

const okA = /The baseline gives the same value every time it is asked/.test(showNote.all) && /not the time of the request/.test(showNote.all) && a.posts.count === 1;
const okB = /valid RFC 3339 timestamp/.test(pick(showJob.all, 'compares')) && /1795912000/.test(pick(showJob.all, 'example'));
console.log(`\nreproduced: a ${okA}, b ${okB}`);
process.exit(okA && okB ? 0 : 1);
