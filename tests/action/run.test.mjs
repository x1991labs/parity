// The GitHub Action's `run.sh`, run the way a runner runs it: every input arrives in the
// environment, and `parity` is replaced by a stand-in that records exactly how it was called.
// No network, no engine, no GitHub:
//
//   node --test tests/action/*.test.mjs
//
// What is pinned here: extra arguments are split like a shell would split them and are never
// evaluated; no input can smuggle in a command; an empty token means no upload and no token in
// the environment; an all-zero SHA is not a revision; and the result always reaches the outputs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUN_SH = path.resolve(HERE, '../../action/run.sh');
const BASE_PATH = [path.dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].join(path.delimiter);

// Stands in for `parity`: writes its arguments and what it can see of the token to a file,
// writes outputs the way `--outputs` does (unless told to die first), and exits as told.
const STAND_IN = `#!/usr/bin/env node
const { appendFileSync, writeFileSync } = require('node:fs');
const argv = process.argv.slice(2);
writeFileSync(process.env.STAND_IN_RECORD, JSON.stringify({ argv, token: process.env.PARITY_TOKEN ?? null, apiUrl: process.env.PARITY_API_URL ?? null }));
const code = Number(process.env.STAND_IN_EXIT || 0);
const outputs = argv[argv.indexOf('--outputs') + 1];
if (process.env.STAND_IN_DIES_EARLY !== '1') appendFileSync(outputs, \`verdict=\${code === 0 ? 'pass' : 'fail'}\\nexit_code=\${code}\\nchanged=\${code === 1 ? 2 : 0}\\n\`);
process.exit(code);
`;

// GNU and busybox `xargs` run their command once when there is no input; BSD `xargs` (macOS)
// does not. This gives every machine the GNU behaviour, so that the test for it means the same
// thing on a laptop as on the Linux runners the action is used on.
const GNU_LIKE_XARGS = `#!/usr/bin/env bash
input="$(cat)"
if [[ -z "\${input//[[:space:]]/}" ]]; then exec "$@"; fi
printf '%s' "$input" | "$REAL_XARGS" "$@"
`;

const scratch = [];
after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/** Runs `run.sh` with the given inputs. Returns what happened and how the stand-in was called. */
function action(inputs = {}, options = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'parity-action-'));
  scratch.push(dir);
  const at = (name) => path.join(dir, name);
  for (const name of ['work', 'runner-temp', 'home', 'bin']) mkdirSync(at(name));
  for (const [name, content] of Object.entries(options.files ?? {})) writeFileSync(path.join(at('work'), name), content);
  writeFileSync(at('bin/parity'), STAND_IN);
  chmodSync(at('bin/parity'), 0o755);
  writeFileSync(at('github-output'), '');
  let PATH = BASE_PATH;
  const extra = {};
  if (options.gnuXargs) {
    mkdirSync(at('shim'));
    writeFileSync(at('shim/xargs'), GNU_LIKE_XARGS);
    chmodSync(at('shim/xargs'), 0o755);
    extra.REAL_XARGS = spawnSync('bash', ['-c', 'command -v xargs'], { env: { PATH: BASE_PATH }, encoding: 'utf8' }).stdout.trim();
    PATH = `${at('shim')}${path.delimiter}${BASE_PATH}`;
  }
  const before = new Set(readdirSync(at('work')));
  const result = spawnSync('bash', [RUN_SH], {
    cwd: at('work'),
    encoding: 'utf8',
    // Nothing is inherited: only what a runner would set, and the inputs under test.
    env: {
      PATH,
      HOME: at('home'),
      RUNNER_TEMP: at('runner-temp'),
      GITHUB_OUTPUT: at('github-output'),
      GITHUB_STEP_SUMMARY: at('summary.md'),
      GITHUB_RUN_ID: '4242',
      GITHUB_RUN_ATTEMPT: '2',
      GITHUB_JOB: 'check',
      PARITY_BIN: at('bin/parity'),
      STAND_IN_RECORD: at('record.json'),
      STAND_IN_EXIT: String(options.exit ?? 0),
      STAND_IN_DIES_EARLY: options.diesEarly ? '1' : '',
      ...extra,
      ...inputs,
    },
  });
  const outputs = {};
  for (const line of readFileSync(at('github-output'), 'utf8').split('\n').filter(Boolean)) {
    const [name, ...rest] = line.split('=');
    (outputs[name] ??= []).push(rest.join('='));
  }
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    outputs,
    called: existsSync(at('record.json')) ? JSON.parse(readFileSync(at('record.json'), 'utf8')) : null,
    reportDir: path.join(at('runner-temp'), 'parity-report-4242-2-check'),
    summary: at('summary.md'),
    /** Files that appeared in the working directory or the home directory during the run. */
    created: [...readdirSync(at('work')).filter((name) => !before.has(name)), ...readdirSync(at('home'))],
  };
}

/** The arguments after the fixed ones every run has. */
function extraArguments(run) {
  const fixed = ['compare', '--ci', '--config', run.called.argv[3], '--output', path.join(run.reportDir, 'report.json'), '--html', path.join(run.reportDir, 'report.html'), '--junit', path.join(run.reportDir, 'junit.xml')];
  assert.deepEqual(run.called.argv.slice(0, fixed.length), fixed);
  assert.equal(run.called.argv[fixed.length], '--outputs');
  const rest = run.called.argv.slice(fixed.length + 2);
  assert.deepEqual(rest.slice(0, 2), ['--summary', run.summary]);
  return rest.slice(2);
}

test('with nothing but defaults: the fixed arguments, the default configuration, the report directory in the outputs', () => {
  const run = action();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.called.argv[3], 'parity.yaml');
  assert.deepEqual(extraArguments(run), []);
  assert.deepEqual(run.outputs, { report_dir: [run.reportDir], verdict: ['pass'], exit_code: ['0'], changed: ['0'] });
  assert.ok(existsSync(run.reportDir));
});

test('inputs become single arguments, whatever they contain', () => {
  const run = action({
    PARITY_INPUT_CONFIG: 'configs/my parity.yaml',
    PARITY_INPUT_BASELINE: 'http://localhost:8080/a path?x=1&y=$HOME',
    PARITY_INPUT_CANDIDATE: 'http://localhost:8081/*',
    PARITY_INPUT_PULL_REQUEST: '17',
    PARITY_INPUT_BASELINE_REVISION: '1111111111111111111111111111111111111111',
    PARITY_INPUT_CANDIDATE_REVISION: '2222222222222222222222222222222222222222',
  });
  assert.equal(run.called.argv[3], 'configs/my parity.yaml');
  assert.deepEqual(extraArguments(run), [
    '--baseline', 'http://localhost:8080/a path?x=1&y=$HOME',
    '--candidate', 'http://localhost:8081/*',
    '--pull-request', '17',
    '--baseline-revision', '1111111111111111111111111111111111111111',
    '--candidate-revision', '2222222222222222222222222222222222222222',
  ]);
});

test('extra arguments are split like a shell splits them: quotes, escapes, runs of space, new lines', () => {
  const run = action(
    { PARITY_INPUT_ARGS: `--filter "workflow:* and more"   --policy inconclusive=fail\n--tag 'two words' plain\\ escaped --tag _ --filter "" -v\t--seed 7` },
    // Files a glob would match, if anything were expanded.
    { files: { 'workflow:x and more': '', 'plain': '', '_': '' } },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(extraArguments(run), ['--filter', 'workflow:* and more', '--policy', 'inconclusive=fail', '--tag', 'two words', 'plain escaped', '--tag', '_', '--filter', '', '-v', '--seed', '7']);
});

test('extra arguments are never evaluated: an injection attempt arrives as text and runs nothing', () => {
  const attempt = '--filter x; touch INJECTED-1; echo $(touch INJECTED-2) `touch INJECTED-3` && touch INJECTED-4 | tee INJECTED-5 > INJECTED-6 $HOME ${PATH} ~ * $(cat /etc/passwd)';
  const run = action({ PARITY_INPUT_ARGS: attempt }, { files: { 'a-file-a-glob-would-match': '' } });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(extraArguments(run), [
    '--filter', 'x;', 'touch', 'INJECTED-1;', 'echo', '$(touch', 'INJECTED-2)', '`touch', 'INJECTED-3`', '&&', 'touch', 'INJECTED-4', '|', 'tee', 'INJECTED-5', '>', 'INJECTED-6',
    '$HOME', '${PATH}', '~', '*', '$(cat', '/etc/passwd)',
  ]);
  assert.deepEqual(run.created, []);
  assert.doesNotMatch(run.stdout + run.stderr, /root:/);
});

test('no other input is evaluated either', () => {
  const run = action({
    PARITY_INPUT_CONFIG: '$(touch INJECTED-A).yaml',
    PARITY_INPUT_BASELINE: 'http://localhost:8080"; touch INJECTED-B; "',
    PARITY_INPUT_CANDIDATE: '`touch INJECTED-C`',
    PARITY_INPUT_PULL_REQUEST: '1; touch INJECTED-D',
    PARITY_INPUT_BASELINE_REVISION: 'main$(touch INJECTED-E)',
    PARITY_INPUT_CANDIDATE_REVISION: "feature'; touch INJECTED-F; '",
    PARITY_TOKEN: 'pty_$(touch INJECTED-G)`touch INJECTED-H`',
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.called.argv[3], '$(touch INJECTED-A).yaml');
  assert.deepEqual(extraArguments(run), [
    '--baseline', 'http://localhost:8080"; touch INJECTED-B; "',
    '--candidate', '`touch INJECTED-C`',
    '--pull-request', '1; touch INJECTED-D',
    '--baseline-revision', 'main$(touch INJECTED-E)',
    '--candidate-revision', "feature'; touch INJECTED-F; '",
    '--upload',
  ]);
  assert.equal(run.called.token, 'pty_$(touch INJECTED-G)`touch INJECTED-H`');
  assert.deepEqual(run.created, []);
});

test('extra arguments that are only white space add nothing, also where xargs runs its command on empty input', () => {
  for (const blank of [' ', '   \t ', '\n', ' \n \n']) {
    const run = action({ PARITY_INPUT_ARGS: blank }, { gnuXargs: true });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(extraArguments(run), [], JSON.stringify(blank));
  }
  // The same stand-in for xargs does not disturb real arguments.
  assert.deepEqual(extraArguments(action({ PARITY_INPUT_ARGS: ' --seed 7 ' }, { gnuXargs: true })), ['--seed', '7']);
});

test('extra arguments that cannot be split stop the check: the comparison is not run without them', () => {
  for (const broken of [`--filter "it's broken`, `--policy inconclusive=fail --filter 'never closed`]) {
    const run = action({ PARITY_INPUT_ARGS: broken });
    // The step itself succeeds, as always: the verdict is applied by a later step, from the outputs.
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.called, null, 'the comparison ran although its arguments were dropped');
    assert.deepEqual(run.outputs.exit_code, ['3']);
    assert.deepEqual(run.outputs.verdict, ['fail']);
    assert.match(run.stdout, /^::error title=Parity::The `args` input could not be split into arguments/m);
  }
});

test('an empty token: no upload, no token in the environment, nothing to mask', () => {
  for (const inputs of [{}, { PARITY_TOKEN: '' }]) {
    const run = action({ ...inputs, PARITY_API_URL: 'https://parity.example.test' });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(!run.called.argv.includes('--upload'));
    assert.equal(run.called.token, null);
    assert.doesNotMatch(run.stdout, /::add-mask::/);
  }
});

test('a token: masked in the log before anything else can print it, then the upload is requested', () => {
  const run = action({ PARITY_TOKEN: 'pty_0123456789abcdef', PARITY_API_URL: 'https://parity.example.test' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(extraArguments(run), ['--upload']);
  assert.deepEqual(run.called, { argv: run.called.argv, token: 'pty_0123456789abcdef', apiUrl: 'https://parity.example.test' });
  assert.ok(run.stdout.startsWith('::add-mask::pty_0123456789abcdef\n'));
  // The token is never an argument: arguments are visible to every process on the runner.
  assert.ok(!run.called.argv.some((argument) => argument.includes('pty_0123456789abcdef')));
});

test('an all-zero SHA is "no previous commit", not a revision; any other value is passed on', () => {
  const candidate = '2222222222222222222222222222222222222222';
  for (const zero of ['0000000000000000000000000000000000000000', '0'.repeat(64), '0']) {
    const run = action({ PARITY_INPUT_BASELINE_REVISION: zero, PARITY_INPUT_CANDIDATE_REVISION: candidate });
    assert.deepEqual(extraArguments(run), ['--candidate-revision', candidate], zero);
  }
  for (const real of ['0000000000000000000000000000000000000001', '00000000a', 'v1.0.0']) {
    const run = action({ PARITY_INPUT_BASELINE_REVISION: real, PARITY_INPUT_CANDIDATE_REVISION: candidate });
    assert.deepEqual(extraArguments(run), ['--baseline-revision', real, '--candidate-revision', candidate], real);
  }
  assert.deepEqual(extraArguments(action({ PARITY_INPUT_BASELINE_REVISION: '', PARITY_INPUT_CANDIDATE_REVISION: '' })), []);
});

test('the result reaches the outputs once, whatever the comparison found; the step itself does not fail', () => {
  for (const code of [0, 1, 2, 4]) {
    const run = action({}, { exit: code });
    assert.equal(run.status, 0, `the step must leave failing to the policy step (exit ${code})`);
    assert.deepEqual(run.outputs.exit_code, [String(code)]);
    assert.deepEqual(run.outputs.verdict, [code === 0 ? 'pass' : 'fail']);
  }
});

test('a comparison that dies before writing its outputs is a failure, never a missing result', () => {
  const run = action({}, { exit: 3, diesEarly: true });
  assert.equal(run.status, 0);
  assert.deepEqual(run.outputs, { report_dir: [run.reportDir], exit_code: ['3'], verdict: ['fail'] });
  const missing = action({ PARITY_BIN: '/nonexistent/parity' });
  assert.equal(missing.status, 0);
  assert.equal(missing.called, null);
  assert.deepEqual(missing.outputs.exit_code, ['127']);
  assert.deepEqual(missing.outputs.verdict, ['fail']);
});
