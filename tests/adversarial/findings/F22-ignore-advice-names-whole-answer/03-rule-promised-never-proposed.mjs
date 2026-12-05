#!/usr/bin/env node
// E2 (iv): the scenario's reason ends "A rule is proposed for each: `parity rules`." for a secret
// that differs, but `secret` (and `volatile`, `recorded_time`) rules are switched off unless
// `experimental_rules` names them, so none is ever proposed and `parity rules` lists nothing.
//   text:     crates/parity-engine/src/runner.rs:1385 (inconclusive) and :1344 (inside a changed scenario)
//   switch:   crates/parity-engine/src/runner.rs:685 (kind.experimental() -> no proposal)
// The same for a value that varies per request: "Add ignore rules for: $.uptime_ms." (runner.rs:1394)
// names no command, no file and no rule; the `volatile` proposal that used to carry it is off.
// The server is deterministic: each environment has its own fixed api_key.
// Exit 0: reproduced. Exit 1: not reproduced.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const BIN = parityBinary;
const HERE = scratchRoot;
const DIR0 = join(HERE, 'work-03');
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
const api = (key) => new Promise((resolve) => {
  let hits = 0;
  const server = createServer((req, res) => {
    const send = (body) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url === '/account') return send({ name: 'Demo', plan: 'team', api_key: key });
    if (req.url === '/health') return send({ status: 'ok', uptime_ms: 1000 + 37 * ++hits });
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"no such route"}');
  });
  server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
});
const a = await api('sk_live_baseline_3f9a1c2e7b');
const b = await api('sk_live_candidate_8d4e6f0a1c');
writeFileSync(join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n  candidate:\n    url: ${b.url}\nsources:\n  - requests: ./requests.yaml\n`);
writeFileSync(join(dir, 'requests.yaml'), 'requests:\n  - name: account\n    path: /account\n  - name: health\n    path: /health\n');

const runs = [];
for (let i = 1; i <= 3; i++) {
  const compare = await parity(['compare']);
  const report = JSON.parse(readFileSync(join(dir, '.parity/report.json'), 'utf8'));
  const rules = await parity(['rules']);
  runs.push({ compare, report, rules });
  if (i === 1) {
    console.log('$ parity compare');
    console.log(compare.all.split('\n').filter((l) => l.trim()).slice(3).join('\n'));
    console.log(`[exit ${compare.code}]\n\n$ parity rules`);
    console.log(rules.all.trimEnd());
  }
}
a.server.close(); b.server.close();

const facts = runs.map(({ report, rules }) => {
  const account = report.scenarios.find((s) => s.name === 'account');
  const health = report.scenarios.find((s) => s.name === 'health');
  return {
    account: `${account.outcome}:${account.reason_code}`,
    promises_a_rule: /A rule is proposed for each: `parity rules`/.test(account.reason ?? ''),
    health: `${health.outcome}:${health.reason_code}`,
    says_add_ignore_rules: /Add ignore rules for/.test(health.reason ?? ""),
    proposals_in_report: report.suggestions?.length ?? 0,
    rules_lists: /not applied \((\d+)\)/.exec(rules.all)?.[1],
  };
});
console.log('\nthree identical runs:');
for (const [i, f] of facts.entries()) console.log(`  run ${i + 1}: ${JSON.stringify(f)}`);
const text = runs[0].compare.all + runs[0].rules.all;
console.log(`\nthe output names a way out (comparison.ignore, normalize, experimental_rules): ${/comparison\.ignore|normalize|experimental_rules/.test(text)}`);
const ok = facts.every((f) => f.account === 'inconclusive:rule_needed' && f.promises_a_rule && f.proposals_in_report === 0 && f.rules_lists === '0' && f.health === 'inconclusive:nondeterministic' && f.says_add_ignore_rules) && !/comparison\.ignore|normalize|experimental_rules/.test(text);
process.exit(ok ? 0 : 1);
