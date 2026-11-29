// The two parts of the GitHub Action that `run.test.mjs` does not reach: the definition a
// runner reads (`action.yml`) and the script that finds the binary (`install.sh`). The
// definition is read as text; the script is run the way a runner runs it, with every input in
// the environment and a stand-in for the installer it calls. No network, no engine, no GitHub:
//
//   node --test tests/action/*.test.mjs
//
// What is pinned here: nothing is interpolated into shell source, so no input and nothing from
// the event (a branch name, a pull request title) can become a command; `parity-path` and
// `version` are data to `install.sh` and never evaluated; and only an exact version is installed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ACTION_YML = path.resolve(HERE, '../../action/action.yml');
const INSTALL_SH = path.resolve(HERE, '../../action/install.sh');
const BASE_PATH = [path.dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].join(path.delimiter);

// ---- action.yml ---------------------------------------------------------------------------

/**
 * The steps of the composite action, as text: for each, the keys it has and the shell source of
 * its `run:`, whether written on one line or as a block.
 */
function steps(text) {
  const lines = text.split('\n');
  const at = lines.findIndex((line) => /^ {2}steps:\s*$/.test(line));
  assert.notEqual(at, -1, 'action.yml has no `runs.steps`');
  const found = [];
  let current = null;
  for (let i = at + 1; i < lines.length; i += 1) {
    const line = lines[i];
    const blank = /^\s*$/.test(line);
    const indent = line.length - line.trimStart().length;
    if (current?.block) {
      // A block runs for as long as its lines are indented further than its key; a `#` line in
      // it is a line of the script, and an expression in it is replaced like any other.
      if (blank || indent > current.block) {
        current.run += `${line}\n`;
        continue;
      }
      current.block = 0;
    }
    if (blank || /^\s*#/.test(line)) continue;
    if (/^ {4}- /.test(line)) {
      current = { line: i + 1, keys: [], run: null, block: 0 };
      found.push(current);
    }
    const key = /^ {4}(?:- | {2})([A-Za-z-]+):\s*(.*)$/.exec(line);
    if (!key || !current) continue;
    current.keys.push(key[1]);
    if (key[1] !== 'run') continue;
    if (/^[|>][+-]?$/.test(key[2])) {
      current.run = '';
      // The column of the key itself: after `- ` when it is the first key of its step.
      current.block = line.indexOf('run');
    } else {
      current.run = key[2];
    }
  }
  return found;
}

const definition = readFileSync(ACTION_YML, 'utf8');
const all = steps(definition);
const scripts = all.filter((step) => step.run !== null);

test('the definition is read: its steps and the shell source of each `run:` are found', () => {
  // As many `run:` and `uses:` as the file has, so nothing is written in a form this does not see.
  assert.equal(scripts.length, definition.split('\n').filter((line) => /^\s*(?:-\s+)?run\s*:/.test(line)).length);
  assert.equal(all.filter((step) => step.keys.includes('uses')).length, definition.split('\n').filter((line) => /^\s*(?:-\s+)?uses\s*:/.test(line)).length);
  assert.equal(scripts.length + all.filter((step) => step.keys.includes('uses')).length, all.length);
  assert.ok(scripts.length >= 3);
  // The two scripts are the ones in this repository, called by path and with nothing after it.
  assert.deepEqual(scripts.slice(0, 2).map((step) => step.run), ['bash "$PARITY_ACTION_PATH/install.sh"', 'bash "$PARITY_ACTION_PATH/run.sh"']);
  // A block is read to its end.
  assert.match(scripts.at(-1).run, /case "\$\{PARITY_EXIT_CODE:-3\}" in[\s\S]*esac\s*$/);
});

test('no expression is interpolated into shell source: what a script needs reaches it through `env`', () => {
  for (const step of scripts) {
    assert.doesNotMatch(step.run, /\$\{\{/, `action.yml:${step.line}: an expression inside \`run:\` is replaced before the shell reads the line, so its value becomes shell source`);
    // The shell is named, not left to an expression or to the runner's default.
    assert.ok(step.keys.includes('shell'), `action.yml:${step.line}: no shell is named`);
  }
  assert.doesNotMatch(definition, /^\s*shell:\s*.*\$\{\{/m);
});

test('every input is used, and only where a value cannot be read as a command', () => {
  const declared = [...definition.slice(definition.indexOf('\ninputs:'), definition.indexOf('\noutputs:')).matchAll(/^ {2}([a-z-]+):\s*$/gm)].map((match) => match[1]);
  assert.ok(declared.includes('args') && declared.includes('parity-path') && declared.includes('token'));
  const lines = definition.split('\n');
  for (const name of declared) {
    const uses = lines.map((line, index) => ({ line, index })).filter(({ line }) => new RegExp(`inputs\\.${name}(?![A-Za-z-])`).test(line));
    assert.ok(uses.length > 0, `the input \`${name}\` is declared and never used`);
    for (const { line, index } of uses) {
      // A value of `env`, of `with`, the working directory, or a condition: never a line of a script.
      assert.match(line, /^\s+(?:PARITY_[A-Z_]+|name|path|retention-days|working-directory|if):\s/, `action.yml:${index + 1}: \`inputs.${name}\` is used in a place this test does not know to be safe`);
    }
  }
});

// ---- install.sh ---------------------------------------------------------------------------

// Stands in for `parity`: records that it ran and with what.
const STAND_IN = `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$STAND_IN_RECORD"
echo "parity 0.0.0-test"
`;

// Stands in for the installer a release of the action carries: records what it was asked for,
// and installs a file or fails as told.
const INSTALLER = `echo "version=$PARITY_VERSION dir=$PARITY_INSTALL_DIR" > "$INSTALLER_RECORD"
[ "$INSTALLER_FAILS" = "1" ] && exit 1
mkdir -p "$PARITY_INSTALL_DIR" && : > "$PARITY_INSTALL_DIR/parity"
`;

const scratch = [];
after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/** Runs `install.sh` with the given inputs, in a copy of the action's directory made as `release` says. */
function install(inputs = {}, release = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'parity-install-'));
  scratch.push(dir);
  const at = (name) => path.join(dir, name);
  for (const name of ['work', 'runner-temp', 'action', 'action/scripts']) mkdirSync(at(name));
  if (release.version !== undefined) writeFileSync(at('action/VERSION'), release.version);
  if (release.installer !== false) writeFileSync(at('action/scripts/install.sh'), INSTALLER);
  writeFileSync(at('github-output'), '');
  const before = new Set(readdirSync(at('work')));
  const result = spawnSync('bash', [INSTALL_SH], {
    cwd: at('work'),
    encoding: 'utf8',
    // Nothing is inherited: only what a runner would set, and the inputs under test.
    env: {
      PATH: BASE_PATH,
      HOME: at('work'),
      RUNNER_TEMP: at('runner-temp'),
      GITHUB_OUTPUT: at('github-output'),
      PARITY_ACTION_PATH: at('action'),
      STAND_IN_RECORD: at('stand-in.txt'),
      INSTALLER_RECORD: at('installer.txt'),
      INSTALLER_FAILS: release.fails ? '1' : '',
      ...inputs,
    },
  });
  return {
    dir,
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    outputs: readFileSync(at('github-output'), 'utf8').split('\n').filter(Boolean),
    ran: existsSync(at('stand-in.txt')) ? readFileSync(at('stand-in.txt'), 'utf8').trim().split('\n') : null,
    installer: existsSync(at('installer.txt')) ? readFileSync(at('installer.txt'), 'utf8').trim() : null,
    /** Files that appeared in the working directory during the run. */
    created: readdirSync(at('work')).filter((name) => !before.has(name)),
  };
}

/** An executable stand-in for `parity` at `file`. */
function standIn(file) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, STAND_IN);
  chmodSync(file, 0o755);
  return file;
}

test('parity-path: an existing binary is used as it is, by its absolute path, and nothing is downloaded', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'parity-bin-'));
  scratch.push(dir);
  const bin = standIn(path.join(dir, 'parity'));
  const run = install({ PARITY_INPUT_PATH: bin, PARITY_INPUT_VERSION: 'pinned' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.outputs.map((line) => line.replace(/^bin=.*\/parity-bin-[^/]+\//, 'bin=<dir>/')), ['bin=<dir>/parity']);
  assert.deepEqual(run.ran, ['--version']);
  assert.equal(run.installer, null);
});

test('parity-path: a relative path is resolved against the working directory', () => {
  const first = install({ PARITY_INPUT_PATH: 'tools/parity' });
  assert.equal(first.status, 3, 'nothing is there yet');
  // The same, with the file in place: made inside the working directory of a fresh run.
  const dir = mkdtempSync(path.join(tmpdir(), 'parity-rel-'));
  scratch.push(dir);
  standIn(path.join(dir, 'tools/parity'));
  writeFileSync(path.join(dir, 'github-output'), '');
  const result = spawnSync('bash', [INSTALL_SH], { cwd: dir, encoding: 'utf8', env: { PATH: BASE_PATH, GITHUB_OUTPUT: path.join(dir, 'github-output'), STAND_IN_RECORD: path.join(dir, 'stand-in.txt'), PARITY_INPUT_PATH: 'tools/parity' } });
  assert.equal(result.status, 0, result.stderr);
  const [output] = readFileSync(path.join(dir, 'github-output'), 'utf8').split('\n');
  assert.match(output, /^bin=\/.*\/tools\/parity$/);
});

test('parity-path: a path that is missing or not executable stops the check with exit 3, and no binary is named', () => {
  const missing = install({ PARITY_INPUT_PATH: '/nonexistent/parity' });
  assert.equal(missing.status, 3);
  assert.match(missing.stdout, /::error title=Parity::parity-path '\/nonexistent\/parity' is not an executable file\./);
  assert.deepEqual(missing.outputs, []);
  assert.equal(missing.installer, null);

  const dir = mkdtempSync(path.join(tmpdir(), 'parity-bin-'));
  scratch.push(dir);
  const file = path.join(dir, 'parity');
  writeFileSync(file, STAND_IN);
  const plain = install({ PARITY_INPUT_PATH: file });
  assert.equal(plain.status, 3);
  assert.deepEqual(plain.outputs, []);
  assert.equal(plain.ran, null);
});

test('parity-path is never evaluated: a path made of shell syntax is a path, and runs nothing', () => {
  for (const hostile of ['$(touch pwned-path)', '`touch pwned-path`', '; touch pwned-path', 'x" ; touch pwned-path ; "', "x' ; touch pwned-path ; '", '$PARITY_ACTION_PATH/scripts/install.sh', '-x', '*']) {
    const run = install({ PARITY_INPUT_PATH: hostile });
    assert.equal(run.status, 3, `${hostile}: ${run.stdout}${run.stderr}`);
    assert.deepEqual(run.created, [], hostile);
    assert.deepEqual(run.outputs, [], hostile);
    assert.equal(run.installer, null, hostile);
  }
  // The same characters in the name of a binary that does exist: it is the one that runs.
  const dir = mkdtempSync(path.join(tmpdir(), 'parity-bin-'));
  scratch.push(dir);
  const bin = standIn(path.join(dir, 'a dir; $(touch pwned-path) `x`', "par'ity \"bin\""));
  const run = install({ PARITY_INPUT_PATH: bin });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.outputs.length, 1);
  assert.ok(run.outputs[0].startsWith('bin=/') && run.outputs[0].endsWith(bin.slice(dir.length)), run.outputs[0]);
  assert.deepEqual(run.ran, ['--version']);
  assert.deepEqual(run.created, []);
});

test('version: the pinned one is the VERSION file of the release; a copy with none says so and installs nothing', () => {
  for (const asked of ['pinned', '']) {
    const run = install({ PARITY_INPUT_VERSION: asked }, { version: ' 1.4.2\n' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.installer, `version=1.4.2 dir=${path.join(run.dir, 'runner-temp', 'parity-bin')}`);
    assert.deepEqual(run.outputs, [`bin=${path.join(run.dir, 'runner-temp', 'parity-bin', 'parity')}`]);
  }
  const none = install({ PARITY_INPUT_VERSION: 'pinned' });
  assert.equal(none.status, 3);
  assert.match(none.stdout, /::error title=Parity::This copy of the action is not a release \(no VERSION file\)\. Pass parity-path\./);
  assert.equal(none.installer, null);
  assert.deepEqual(none.outputs, []);
});

test('version: an exact version is installed, with or without a leading v; the pinned one is not consulted', () => {
  for (const [asked, installed] of [['0.1.0', '0.1.0'], ['v1.2.3', '1.2.3'], ['1.2.3-rc.1', '1.2.3-rc.1'], ['10.20.30', '10.20.30']]) {
    const run = install({ PARITY_INPUT_VERSION: asked }, { version: '9.9.9' });
    assert.equal(run.status, 0, `${asked}: ${run.stdout}${run.stderr}`);
    assert.equal(run.installer, `version=${installed} dir=${path.join(run.dir, 'runner-temp', 'parity-bin')}`, asked);
  }
});

test('version: anything but an exact version is refused before the installer is called, and is never evaluated', () => {
  const refused = ['latest', '1', '1.2', '1.x', '^1.2.3', '1.2.3 ', '1.2.3\n4.5.6', '1.2.3; touch pwned-version', '$(touch pwned-version)', '`touch pwned-version`', '1.2.3 --prefix /tmp', '1.2.3/../../x', '-1.2.3', '1.2.3-$(touch pwned-version)', "1.2.3'", '*'];
  for (const asked of refused) {
    const run = install({ PARITY_INPUT_VERSION: asked }, { version: '9.9.9' });
    assert.equal(run.status, 3, `${JSON.stringify(asked)}: ${run.stdout}${run.stderr}`);
    assert.match(run.stdout, /::error title=Parity::version must be an exact version/, asked);
    assert.equal(run.installer, null, asked);
    assert.deepEqual(run.created, [], asked);
    assert.deepEqual(run.outputs, [], asked);
  }
  // The same holds for what the release itself carries.
  const run = install({ PARITY_INPUT_VERSION: 'pinned' }, { version: 'latest' });
  assert.equal(run.status, 3);
  assert.equal(run.installer, null);
});

test('an installer that fails, or is not there, stops the check with exit 3: no binary is named', () => {
  for (const release of [{ version: '1.4.2', fails: true }, { version: '1.4.2', installer: false }]) {
    const run = install({ PARITY_INPUT_VERSION: 'pinned' }, release);
    assert.equal(run.status, 3, run.stderr);
    assert.match(run.stdout, /::error title=Parity::Parity 1\.4\.2 could not be installed and verified\. Nothing was run\./);
    assert.deepEqual(run.outputs, []);
  }
});
