// The command itself, with the stub engine as both binaries.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const scratch = mkdtempSync(path.join(tmpdir(), 'parity-differential-cli-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
function stub(flaw) {
  const file = path.join(scratch, `stub-${flaw}`);
  writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${path.join(here, 'stub-engine.mjs')}" --flaw=${flaw} "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}
const run = (args, env = {}) => new Promise((resolve) => {
  execFile(process.execPath, [path.join(here, '..', 'run.mjs'), ...args], { env: { ...process.env, ...env }, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
});
const PLAIN = ['relation=identical', 'identifiers=shared', 'state=fresh', 'source=requests', 'expect=negative', 'auth=none', 'absent=404', 'resources=1', 'rows=2', 'id_form=int-small', 'envelope=array', 'self_ref=none', 'second_id=none', 'singleton=none', 'time_form=none', 'secret=none', 'installation_value=none', 'random_member=none', 'writes=none'].flatMap((p) => ['--pin', p]);

test('NEW worse than OLD is exit 1, with the group, the place and the command that runs the case again', async () => {
  const json = path.join(scratch, 'result.json');
  // CI is set for the harness and must not reach the binaries: the stub refuses to run with it.
  const out = await run(['--seed', '7', '--case', '3,4', '--runs', '2', '--old', stub('honest'), '--new', stub('false-change'), '--json', json, ...PLAIN], { CI: 'true' });
  assert.equal(out.code, 1, out.stderr + out.stdout);
  assert.match(out.stdout, /P-identical\s+2 old, 2 new\s+0 cases \(0\)\s+2 cases \(2\)\s+0 cases/);
  assert.match(out.stdout, /D-worse\s+2\s+NEW worse in 2 cases \(2 entries\), better in 0 cases/);
  assert.match(out.stdout, /NEW IS WORSE THAN OLD \(D-worse\), by where\n {2}\[2 case\(s\), 2 entries\] identical copies: unchanged on success -> changed\n {6}at: member=plain/);
  assert.match(out.stdout, /again: node tests\/differential\/run\.mjs --seed 7 --case 3 --runs 2 --rule-runs 2 --confirm 30 --jobs \d+ --ports 6000 --pin relation=identical .* --old \S+stub-honest --new \S+stub-false-change/);
  const result = JSON.parse(readFileSync(json, 'utf8'));
  assert.equal(result.meta.seed, 7);
  for (const side of ['old', 'new']) {
    assert.equal(result.meta[side].sha256, createHash('sha256').update(readFileSync(result.meta[side].path)).digest('hex'));
  }
  assert.deepEqual(result.cases.map((c) => c.id), [3, 4]);
  assert.equal(result.properties['P-identical'].groups.only_new[0].cases.length, 2);
  assert.equal(result['D-worse'].worse.groups[0].kind, 'identical copies: unchanged on success -> changed');
  const scratchOfRun = /scratch (\S+)/.exec(out.stderr)[1];
  assert.equal(existsSync(scratchOfRun), false, 'the scratch directory is removed at exit');

  // The cases of that result again, and only those in which something was found.
  const again = await run(['--again', json, '--runs', '2', '--old', stub('honest'), '--new', stub('honest')]);
  assert.equal(again.code, 0, again.stderr + again.stdout);
  assert.match(again.stdout, /seed 7, 2 cases, 2 runs each/);
});

test('one binary for both is run once, and nothing is worse than itself', async () => {
  const out = await run(['--seed', '7', '--case', '5', '--runs', '2', '--old', stub('honest'), '--new', stub('honest'), ...PLAIN]);
  assert.equal(out.code, 0, out.stderr + out.stdout);
  assert.match(out.stdout, /the same binary as new, run once/);
  assert.match(out.stdout, /\(2 compare runs\)/);
});

test('--list, --dimensions and --dims say what would run without running anything', async () => {
  const listed = await run(['--seed', '7', '--cases', '40', '--dims', 'relation=standin', '--list']);
  assert.equal(listed.code, 0);
  const lines = listed.stdout.trim().split('\n');
  assert.ok(lines.length > 2 && lines.slice(0, -1).every((line) => line.includes('relation=standin')));
  const dimensions = await run(['--dimensions']);
  assert.match(dimensions.stdout, /id_form\s+int-small \| int-large \| uuid \| ulid \| prefixed \| hex-short \| slug \| email/);
});

test('a wrong argument or a missing binary is exit 2, and nothing runs', async () => {
  for (const args of [['--runs', 'many'], ['--only', 'P-nothing'], ['--dims', 'colour=red'], ['--frobnicate'], ['--case', '1', '--new', path.join(scratch, 'absent')], ['--case', '1', '--new', scratch], ['--case', '1,1'], ['--case', '1,'], ['--pin', 'relation=credentials', '--pin', 'auth=none', '--case', '1']]) {
    const out = await run(args);
    assert.equal(out.code, 2, `${args.join(' ')}: ${out.stderr}`);
    assert.match(out.stderr, /usage: node tests\/differential\/run\.mjs/);
  }
});

test('losing an observation to the host makes the comparison incomplete', async () => {
  const json = path.join(scratch, 'incomplete.json');
  const out = await run(['--seed', '7', '--case', '3', '--runs', '1', '--confirm', '0', '--old', stub('honest'), '--new', stub('port-unavailable'), '--json', json, ...PLAIN]);
  assert.equal(out.code, 2, out.stderr + out.stdout);
  const result = JSON.parse(readFileSync(json, 'utf8'));
  assert.equal(result.meta.compare_runs, 2);
  assert.equal(result.meta.spoiled_by_the_machine, 1);
  assert.equal(result.meta.incomplete, true);
  assert.equal(result.cases[0].new.runs[0].spoiled_by, 'no loopback port');
  assert.match(out.stdout, /incomplete/i);
  const again = await run(['--again', json, '--runs', '1', '--old', stub('honest'), '--new', stub('honest')]);
  assert.equal(again.code, 0, again.stderr + again.stdout);
  assert.match(again.stdout, /seed 7, 1 cases, 1 runs each/);
});

test('the same binary failing both setups cannot pass strict evaluation', async () => {
  const json = path.join(scratch, 'no-comparison.json');
  const binary = stub('crash-init');
  const out = await run(['--seed', '7', '--case', '3', '--runs', '1', '--confirm', '0', '--strict',
    '--old', binary, '--new', binary, '--json', json, '--pin', 'relation=identical', '--pin', 'source=openapi-file']);
  assert.equal(out.code, 2, out.stderr + out.stdout);
  const result = JSON.parse(readFileSync(json, 'utf8'));
  assert.equal(result.meta.compare_runs, 0);
  assert.deepEqual(result.meta.incomplete_cases, [3]);
});

test('a missing receipt on a faulted exchange makes strict evaluation incomplete', async () => {
  const json = path.join(scratch, 'missing-receipt.json');
  const out = await run(['--seed', '7', '--case', '3', '--runs', '1', '--confirm', '0', '--strict',
    '--old', stub('honest'), '--new', stub('omit-provenance'), '--json', json, ...PLAIN,
    '--pin', 'relation=fault', '--pin', 'fault_kind=value_change', '--pin', 'fault_op=list', '--pin', 'fault_target=plain']);
  assert.equal(out.code, 2, out.stderr + out.stdout);
  const result = JSON.parse(readFileSync(json, 'utf8'));
  assert.deepEqual(result.meta.incomplete_cases, [3]);
  assert.deepEqual(result.cases[0].old.properties['P-fault'].fault.default.verdicts, ['detected']);
  assert.deepEqual(result.cases[0].new.properties['P-fault'].fault.default.verdicts, ['ambiguous request attribution']);
});

test('a NEW binary that crashes, errors, miscounts or reports half the scenarios is exit 1, with an entry that says what it does', async () => {
  // The verifier's finding: each of these printed "NEW worse in 0 cases" and exited 0, also with --strict.
  const expected = {
    crash: /a run: a report -> no report/,
    error: /identical copies: unchanged on success -> error/,
    'miscount,false-change': /P-requests: the report counts another number of requests than the servers received/,
    'drop-half': /scenarios: reported -> not reported/,
  };
  const outs = await Promise.all(Object.keys(expected).map((flaw) => run(['--seed', '7', '--case', '3', '--runs', '3', '--old', stub('honest'), '--new', stub(flaw), ...PLAIN])));
  for (const [i, flaw] of Object.keys(expected).entries()) {
    assert.equal(outs[i].code, 1, `${flaw}: ${outs[i].stderr}${outs[i].stdout}`);
    assert.match(outs[i].stdout, /NEW worse in 1 cases/, flaw);
    assert.match(outs[i].stdout, expected[flaw], flaw);
  }
  assert.match(outs[0].stdout, /P-stable\s+1 old, 1 new\s+0 cases \(0\)\s+1 cases \(1\)/, 'a run without a report is a violation of its own');
  assert.match(outs[0].stdout, /There again, and judged as the binary's: OLD none; NEW no report: 3/);
});

test('one binary at two paths is not worse than itself for what chance does to it, and the command says what it saw', async () => {
  // The same stub under two names. Its first scenario is inconclusive in one run out of many: in the fourth of a
  // project for one name, in the eighth for the other. The first five runs show it in NEW only.
  const out = await run(['--seed', '7', '--case', '3', '--runs', '5', '--old', stub('flicker@7'), '--new', stub('flicker@3'), ...PLAIN]);
  assert.equal(out.code, 0, out.stderr + out.stdout);
  assert.match(out.stdout, /NEW worse in 0 cases \(0 entries\), better in 0 cases \(0 entries\)/);
  assert.match(out.stdout, /seen and not established \(within what chance does between two equal binaries\): worse in 1 cases \(2 entries\)/);
  assert.match(out.stdout, /SEEN AND NOT ESTABLISHED[^\n]*\n {2}\[1 case\(s\), 1 entry\] identical /);
  assert.match(out.stdout, /1 case\(s\) were run further for a suspicion \(30 of the compare runs\)/);
  // P-stable is absolute and is judged on the first five runs of each binary as they were.
  assert.match(out.stdout, /P-stable\s+1 old, 1 new\s+0 cases \(0\)\s+1 cases \(1\)/);
});

test('what other programs hold of the machine\'s ports does not slow the harness: it never counts them', async () => {
  // A `netstat` that reports twenty thousand sockets waiting, and leaves a mark when it is asked.
  const bin = path.join(scratch, 'bin');
  const mark = path.join(scratch, 'netstat-was-asked');
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, 'netstat'), `#!/bin/sh\ntouch "${mark}"\ni=0\nwhile [ $i -lt 20000 ]; do echo "tcp4 0 0 127.0.0.1.50000 127.0.0.1.50001 TIME_WAIT"; i=$((i+1)); done\n`);
  chmodSync(path.join(bin, 'netstat'), 0o755);
  const started = Date.now();
  const out = await run(['--seed', '7', '--case', '3,4', '--runs', '2', '--confirm', '0', '--old', stub('honest'), '--new', stub('honest'), ...PLAIN], { PATH: `${bin}:${process.env.PATH}` });
  assert.equal(out.code, 0, out.stderr + out.stdout);
  assert.equal(existsSync(mark), false, 'the harness asked how many sockets the machine holds');
  assert.ok(Date.now() - started < 20_000, `it took ${Date.now() - started} ms`);
  assert.match(out.stdout, /waited 0 s/);
});
