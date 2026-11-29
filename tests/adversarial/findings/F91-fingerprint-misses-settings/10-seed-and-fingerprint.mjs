#!/usr/bin/env node
// Two checks on what identifies a run.
//
// A. (found nothing) The same seed gives the same generated scenarios in separate processes:
//    ids, order and every planned request (method, address, query, body) of the bundled
//    example's OpenAPI description, six processes; and with `--nonce` pinned, the requests
//    actually sent to two freshly started servers are the same in three runs. A different seed
//    gives a different plan (so the check can fail).
//
// B. (a defect, outside H4 proper) The configuration fingerprint is stable, but it does not
//    cover every setting that decides an outcome. runner.rs:93-107 hashes comparison, identity,
//    rules, generation, sources, state and `replay_mutating` only. `execution.nondeterminism_check`
//    and `experimental_rules` are not in it. agents/RULES.md: "Review decisions are scoped to
//    scenario + difference + baseline revision + candidate revision + configuration fingerprint."
//    Shown here: the same scenario is `inconclusive:nondeterministic` with the check on and
//    `changed` with it off, under one and the same fingerprint.
//
// Exit 0 when B reproduces (and A holds). Exit 1 when B does not reproduce. Exit 3 when A fails.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, repositoryRoot, scratchRoot } from '../../lib/local.mjs';

const ROOT = repositoryRoot;
const PARITY = parityBinary;
const WORK = `${scratchRoot}/work-10`;
const sha = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16);

function parity(argv, cwd) {
  const env = { ...process.env, NO_COLOR: '1', SHOP_ADMIN_TOKEN: 'demo-admin-token' };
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
console.log(`binary: ${PARITY}`);

// ───────────── A. seed ─────────────
const project = path.join(realpathSync(WORK), 'shop-api');
mkdirSync(project, { recursive: true });
for (const f of ['openapi.yaml', 'server.mjs']) cpSync(`${ROOT}/examples/shop-api/${f}`, path.join(project, f));
const children = new Set();
process.on('exit', () => { for (const c of children) c.kill('SIGKILL'); });
function startShop(variant) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(project, 'server.mjs'), '--variant', variant, '--port', '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
    children.add(child);
    let out = '';
    child.stdout.on('data', (d) => { out += d; const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out); if (m) resolve({ url: m[1], stop: () => new Promise((done) => { child.once('exit', () => { children.delete(child); done(); }); child.kill('SIGTERM'); }) }); });
  });
}
const pathOf = (url) => { try { const u = new URL(url); return u.pathname + u.search; } catch { return url.replace(/^https?:\/\/[^/]+/, ''); } };
const plan = (report) => report.scenarios.map((s) => [s.id, s.name, s.steps.map((t) => [t.id, t.phase, t.baseline?.request?.method, pathOf(t.baseline?.request?.url ?? ''), t.baseline?.request?.body ?? null, pathOf(t.candidate?.request?.url ?? ''), t.candidate?.request?.body ?? null])]);
writeFileSync(path.join(project, 'parity.yaml'), 'version: 1\nenvironments:\n  baseline: { url: "http://127.0.0.1:1" }\n  candidate: { url: "http://127.0.0.1:2" }\nsources:\n  - openapi: ./openapi.yaml\ngeneration: { seed: 42, max_scenarios: 500 }\n');
const dry = new Set();
const fingerprints = new Set();
let scenarios = 0;
for (let i = 0; i < 6; i++) {
  await parity(['compare', '--quiet', '--dry-run', '-o', 'dry.json'], project);
  const report = JSON.parse(readFileSync(path.join(project, 'dry.json'), 'utf8'));
  dry.add(sha(plan(report)));
  fingerprints.add(report.run.config_fingerprint);
  scenarios = report.scenarios.length;
}
await parity(['compare', '--quiet', '--dry-run', '--seed', '43', '-o', 'dry43.json'], project);
const other = sha(plan(JSON.parse(readFileSync(path.join(project, 'dry43.json'), 'utf8'))));
console.log(`A. plan of ${scenarios} generated scenarios, seed 42, six processes: ${dry.size} distinct plan(s), ${fingerprints.size} distinct fingerprint(s); seed 43 gives ${dry.has(other) ? 'THE SAME plan (the check cannot fail)' : 'a different plan'}`);
const sent = new Set();
const unpinned = new Set();
for (let i = 0; i < 6; i++) {
  const [b, c] = [await startShop('baseline'), await startShop('candidate')];
  const pinned = i < 3;
  await parity(['compare', '--quiet', '--baseline', b.url, '--candidate', c.url, ...(pinned ? ['--nonce', '0badc0de'] : []), '-o', 'sent.json'], project);
  await b.stop();
  await c.stop();
  const report = JSON.parse(readFileSync(path.join(project, 'sent.json'), 'utf8'));
  // Requests of the compared step only, baseline side: what the scenario itself decided to send.
  const requests = report.scenarios.map((s) => [s.id, s.steps.filter((t) => t.id === 'request').map((t) => [t.baseline?.request?.method, t.baseline?.request?.body ?? null, s.mutating ? null : pathOf(t.baseline?.request?.url ?? '')])]);
  (pinned ? sent : unpinned).add(sha(requests));
}
console.log(`   requests sent, nonce pinned, three runs against fresh servers: ${sent.size} distinct set(s); nonce not pinned, three runs: ${unpinned.size} distinct set(s) (unique values are meant to differ per run)`);
const aHolds = dry.size === 1 && fingerprints.size === 1 && !dry.has(other) && sent.size === 1;

// ───────────── B. what the fingerprint leaves out ─────────────
function serve() {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ name: 'ranking', score: Math.random() }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections?.(); server.close(); } })));
}
const b = await serve();
const c = await serve();
const dir = path.join(WORK, 'fingerprint');
mkdirSync(dir, { recursive: true });
writeFileSync(path.join(dir, 'calls.yaml'), 'requests:\n  - { name: ranking, path: /ranking }\n');
const seen = {};
for (const [label, extra] of [['as generated', ''], ['execution.nondeterminism_check: off', 'execution: { nondeterminism_check: off }\n'], ['experimental_rules: [volatile, secret, recorded_time]', 'experimental_rules: [volatile, secret, recorded_time]\n'], ['comparison.ignore: [$.score] (control: must change it)', 'comparison: { ignore: [$.score] }\n']]) {
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${b.url}" }\n  candidate: { url: "${c.url}" }\n${extra}sources:\n  - requests: ./calls.yaml\n`);
  const run = await parity(['compare', '--quiet', '-o', 'report.json'], dir);
  const report = JSON.parse(readFileSync(path.join(dir, 'report.json'), 'utf8'));
  const s = report.scenarios[0];
  seen[label] = { fingerprint: report.run.config_fingerprint, outcome: `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`, proposals: (report.suggestions ?? []).map((x) => x.rule.kind) };
  console.log(`B. ${label.padEnd(56)} exit ${run.code}  ${seen[label].outcome.padEnd(30)} proposals ${JSON.stringify(seen[label].proposals)}  fingerprint ${seen[label].fingerprint.slice(0, 23)}`);
}
b.close();
c.close();
const base = seen['as generated'];
const off = seen['execution.nondeterminism_check: off'];
const exp = seen['experimental_rules: [volatile, secret, recorded_time]'];
const control = seen['comparison.ignore: [$.score] (control: must change it)'];
const bReproduced = base.fingerprint === off.fingerprint && base.outcome !== off.outcome && control.fingerprint !== base.fingerprint;
console.log(`   same fingerprint, different outcome (nondeterminism_check): ${base.fingerprint === off.fingerprint && base.outcome !== off.outcome}; same fingerprint, different proposals (experimental_rules): ${base.fingerprint === exp.fingerprint && JSON.stringify(base.proposals) !== JSON.stringify(exp.proposals)}; the control changes the fingerprint: ${control.fingerprint !== base.fingerprint}`);
console.log(`A holds: ${aHolds}; B reproduced: ${bReproduced}`);
process.exit(!aHolds ? 3 : bReproduced ? 0 : 1);
