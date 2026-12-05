#!/usr/bin/env node
// A rules file that holds a rule of a kind round 2 switched off (`secret`, `volatile`,
// `recorded_time`: every project that accepted one before this revision) stops every command,
// including the one the error message tells the user to run.
//   crates/parity-engine/src/config.rs:1113-1129: loading the configuration loads the rules file
//   and refuses a switched-off kind, with the hint "Remove the rule (`parity rules remove <id>`)".
//   crates/parity-cli/src/rules.rs:63-72: every `parity rules` action, `remove` included, starts by
//   loading the configuration, so it fails with the same error before it can remove anything.
// The only ways out are to edit parity.rules.yaml by hand or to add `experimental_rules`.
// Exit 0: reproduced. Exit 1: not reproduced.
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';

const BIN = parityBinary;
const HERE = scratchRoot;
const DIR0 = join(HERE, 'work-13');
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
// No server is needed: nothing gets as far as sending a request. The URLs are never contacted.
writeFileSync(join(dir, 'parity.yaml'), 'version: 1\nenvironments:\n  baseline:\n    url: http://127.0.0.1:9\n  candidate:\n    url: http://127.0.0.1:9\nsources:\n  - requests: ./requests.yaml\n');
writeFileSync(join(dir, 'requests.yaml'), 'requests:\n  - name: account\n    path: /account\n');
// As `parity rules accept` wrote it at the previous revision (the kind was proposed by default then).
const RULES = 'version: 1\nrules:\n- id: r-0a0a0a0a\n  kind: secret\n  operation: GET /account\n  path: $.api_key\n  evidence: The member is named as a secret and both environments hold a value of the same type.\n  decided: 2026-11-28\n';
writeFileSync(join(dir, 'parity.rules.yaml'), RULES);

const commands = [['validate'], ['compare', '--dry-run'], ['rules'], ['rules', 'show', 'r-0a0a0a0a'], ['rules', 'reject', 'r-0a0a0a0a'], ['rules', 'remove', 'r-0a0a0a0a']];
const results = [];
for (const args of commands) {
  const run = await parity(args);
  results.push({ args, run });
  console.log(`$ parity ${args.join(' ')}   -> exit ${run.code}`);
  if (args[0] === 'validate') console.log(run.all.trimEnd().split('\n').map((l) => '    ' + l).join('\n'));
  else console.log('    ' + run.all.trim().split('\n')[0]);
}
const remove = results.at(-1).run;
const unchanged = readFileSync(join(dir, 'parity.rules.yaml'), 'utf8') === RULES;
console.log(`\nthe hint says: Remove the rule (\`parity rules remove r-0a0a0a0a\`) -> that command exits ${remove.code}; rules file unchanged: ${unchanged}`);
const ok = results.every(({ run }) => run.code === 3 && /is a `secret` rule, which is switched off/.test(run.all)) && /parity rules remove r-0a0a0a0a/.test(results[0].run.all) && unchanged;
process.exit(ok ? 0 : 1);
