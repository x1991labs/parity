#!/usr/bin/env node
// The evidence written into a proposed `clock` rule claims a repeated observation that was
// never made.
//
// runner.rs:724-729 chooses between two evidence texts on `difference.nondeterministic`:
//   true  -> "... the value also differs between two requests to the baseline alone: it is the
//             time of the request."
//   false -> "... The baseline gives the same value every time it is asked, so this is a time
//             each environment recorded once, a moment apart, not the time of the request."
// `nondeterministic` is false when the baseline was asked again and agreed with itself, and
// equally when it was never asked again: a scenario that writes is not replayed
// (runner.rs:1241-1242, noise_check `not_run_mutating`).
//
// A server whose POST stamps `created_at` with the time of the request, to the millisecond.
// The candidate answers 3 ms later, so the two stamps always differ. The script counts how
// often the baseline was asked for each scenario.
//
// Exit 0: the proposal's evidence says the baseline "gives the same value every time it is
// asked" although the baseline served that request exactly once, and the value is in fact the
// time of the request. Exit 1: not.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-12`;

function serve(lag, counts) {
  let seq = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => setTimeout(() => {
      const found = req.method === 'POST' && req.url === '/notes';
      if (found) counts.posts += 1;
      res.writeHead(found ? 201 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(found ? { id: ++seq, text: 'note', created_at: new Date().toISOString() } : { error: 'not found' }));
    }, lag));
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
const counts = { posts: 0 };
const b = await serve(0, counts);
const c = await serve(3, { posts: 0 });
writeFileSync(path.join(WORK, 'calls.yaml'), 'requests:\n  - { name: add a note, method: POST, path: /notes, body: { text: note } }\n');
writeFileSync(path.join(WORK, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\nsources:\n  - requests: ./calls.yaml\n`);
const run = await parity(['compare', '--quiet', '-o', 'report.json'], WORK);
b.close();
c.close();
const report = JSON.parse(readFileSync(path.join(WORK, 'report.json'), 'utf8'));
const s = report.scenarios[0];
const proposal = (report.suggestions ?? [])[0];
const d = s.steps[0].differences[0];
console.log(`binary: ${PARITY}`);
console.log(`exit ${run.code}; outcome ${s.outcome}:${s.reason_code ?? ''}; noise_check: ${s.noise_check}`);
console.log(`difference: ${d?.path} ${JSON.stringify(d?.baseline)} / ${JSON.stringify(d?.candidate)}; nondeterministic: ${d?.nondeterministic}`);
console.log(`times the baseline was asked for POST /notes in the whole run: ${counts.posts}`);
console.log(`proposal: ${proposal ? `${proposal.rule.id} ${proposal.rule.kind} ${proposal.rule.operation} ${proposal.rule.path}` : 'none'}`);
console.log(`evidence: ${proposal?.rule.evidence ?? 'none'}`);
const shown = await parity(['rules', 'show', '--report', 'report.json', proposal?.rule.id ?? 'none'], WORK);
console.log(`\n$ parity rules show ${proposal?.rule.id}\n${shown.out.trim().split('\n').map((l) => `  ${l}`).join('\n')}`);
const reproduced = Boolean(proposal) && /same value every time it is asked/.test(proposal.rule.evidence) && counts.posts === 1 && s.noise_check === 'not_run_mutating';
console.log(reproduced ? '\nREPRODUCED: the evidence asserts a repeated observation; the baseline was asked once, and the value is the time of the request' : '\nnot reproduced');
process.exit(reproduced ? 0 : 1);
