#!/usr/bin/env node
// E2, the whole loop on the bundled example: `parity init` against the Shop API serving its own
// description, then `parity compare` and `parity rules accept <everything proposed>`, until
// everything proposed has been accepted three times (or 14 runs have passed).
// What the user ends with: the same nine inconclusive scenarios as before the first rule, a rules
// file of clock rules that most runs say "decided nothing" and suggest removing, and no rule ever
// offered for `$.api_key`, the location six of the nine name while saying "A rule is proposed for
// each: `parity rules`".
// Which rules get proposed in which run depends on which requests straddled a millisecond, so the
// trajectory differs from one execution of this script to the next; the facts asserted do not.
// Exit 0: reproduced. Exit 1: not reproduced.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, realpathSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parityBinary, repositoryRoot, scratchRoot } from '../../lib/local.mjs';

const BIN = parityBinary;
const REPO = repositoryRoot;
const HERE = scratchRoot;
const DIR0 = join(HERE, 'work-17');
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
const { createShop } = await import(`${REPO}/examples/shop-api/server.mjs`);
const spec = readFileSync(`${REPO}/examples/shop-api/openapi.yaml`);
const shop = (variant) => new Promise((resolve) => {
  const s = createShop({ variant });
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/openapi.yaml') { res.writeHead(200, { 'content-type': 'application/yaml' }); return res.end(spec); }
    s.server.emit('request', req, res);
  });
  server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
});
const [a, b] = [await shop('baseline'), await shop('candidate')];
const init = await parity(['init', '--baseline', a.url, '--candidate', b.url]);
console.log('$ parity init -> ' + (init.all.split('\n').find((l) => /Found the/.test(l)) ?? '').trim());

const runs = [];
let acceptRounds = 0;
for (let i = 1; i <= 14 && acceptRounds < 3; i++) {
  const compare = await parity(['compare']);
  const report = JSON.parse(readFileSync(join(dir, '.parity/report.json'), 'utf8'));
  const inconclusive = report.scenarios.filter((s) => s.outcome === 'inconclusive');
  const apiKey = inconclusive.filter((s) => s.reason_code === 'rule_needed' && /\$\.api_key/.test(s.reason) && /A rule is proposed for each: `parity rules`/.test(s.reason));
  const proposals = report.suggestions ?? [];
  const dead = report.policy.warnings.filter((w) => /decided nothing in this run/.test(w));
  const row = {
    run: i,
    inconclusive: inconclusive.length,
    naming_api_key_and_promising_a_rule: apiKey.length,
    proposed: proposals.map((s) => `${s.rule.kind} ${s.rule.operation} ${s.rule.path}`),
    proposals_for_api_key: proposals.filter((s) => /api_key/.test(s.rule.path ?? '')).length,
    in_force: (report.rules ?? []).length,
    told_to_remove: dead.length,
    under_approved_rules: report.summary.equivalence?.approved ?? 0,
  };
  runs.push(row);
  console.log(JSON.stringify(row));
  if (proposals.length > 0) {
    const accept = await parity(['rules', 'accept', ...proposals.map((s) => s.rule.id)]);
    acceptRounds += accept.code === 0 ? 1 : 0;
    console.log(`   $ parity rules accept ${proposals.map((s) => s.rule.id).join(' ')} -> exit ${accept.code}  (accept round ${acceptRounds})`);
  }
}
// One more run to see where the user stands after the last accept.
const last = await parity(['compare']);
const final = JSON.parse(readFileSync(join(dir, '.parity/report.json'), 'utf8'));
a.server.close(); b.server.close();
const reasons = final.scenarios.filter((s) => s.outcome === 'inconclusive').reduce((m, s) => { const k = /\$\.api_key/.test(s.reason ?? '') ? 'rule_needed at $.api_key' : s.reason_code; return { ...m, [k]: (m[k] ?? 0) + 1 }; }, {});
console.log(`\nafter ${acceptRounds} accept rounds: ${final.summary.inconclusive} inconclusive ${JSON.stringify(reasons)}`);
console.log(`rules in force: ${(final.rules ?? []).length}; of them "decided nothing" in this last run: ${(final.rules ?? []).filter((r) => r.applied === 0).length}`);
console.log((last.all.split('\n').find((l) => /equivalence:/.test(l)) ?? '').trim());
if (existsSync(join(dir, 'parity.rules.yaml'))) console.log('rules file: ' + readFileSync(join(dir, 'parity.rules.yaml'), 'utf8').split('\n').filter((l) => /operation:|path:/.test(l)).map((l) => l.trim().replace(/^(operation|path): /, '')).reduce((rows, x, i, all) => (i % 2 ? rows : [...rows, `${x} ${all[i + 1]}`]), []).join(' | '));

const ok = runs.every((r) => r.naming_api_key_and_promising_a_rule >= 6 && r.proposals_for_api_key === 0)
  && final.summary.inconclusive >= 9 && (reasons['rule_needed at $.api_key'] ?? 0) >= 6;
console.log(`\nno run offered a rule for $.api_key; nine or more scenarios are still inconclusive at the end: ${ok}`);
process.exit(ok ? 0 : 1);
