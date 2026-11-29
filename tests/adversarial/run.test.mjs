// Tests of the runner itself, on made-up findings: no engine, no server. A stand-in "binary"
// only answers --version. Each test builds a small copy of this directory's layout in a scratch
// directory, with run.mjs and lib/local.mjs copied in, and scripts whose exit code is read from a
// file beside them so that a test can make a defect "go away" or "come back".
//
//   node --test tests/adversarial/run.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const made = [];
after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

/** A script that exits with the number in the file `<name>.exit` beside it, and counts its runs in `<name>.runs`. */
const SWITCHED = (name) => `import { appendFileSync, readFileSync } from 'node:fs';
appendFileSync(new URL('./${name}.runs', import.meta.url), 'x');
console.log('REPRODUCED or not: see the exit code');
process.exit(Number(readFileSync(new URL('./${name}.exit', import.meta.url), 'utf8')));
`;

/**
 * findings: { F01: { area, status, scripts: { 'a.mjs': 0 | 1 | source text }, list: [{ path, decides }] } }
 * `scripts` are written into the finding's directory; `list` is what finding.json names (default: its own scripts).
 */
function record(findings) {
  const root = mkdtempSync(path.join(tmpdir(), 'parity-adversarial-test-'));
  made.push(root);
  const suite = path.join(root, 'tests', 'adversarial');
  mkdirSync(path.join(suite, 'lib'), { recursive: true });
  cpSync(path.join(HERE, 'run.mjs'), path.join(suite, 'run.mjs'));
  cpSync(path.join(HERE, 'lib', 'local.mjs'), path.join(suite, 'lib', 'local.mjs'));
  const binary = path.join(root, 'parity');
  writeFileSync(binary, '#!/bin/sh\necho "parity 0.0.0-test"\n');
  chmodSync(binary, 0o755);
  for (const [id, f] of Object.entries(findings)) {
    const dir = path.join(suite, 'findings', `${id}-made-up`);
    mkdirSync(dir, { recursive: true });
    for (const [name, what] of Object.entries(f.scripts ?? {})) {
      if (typeof what === 'number') {
        writeFileSync(path.join(dir, name), SWITCHED(name));
        writeFileSync(path.join(dir, `${name}.exit`), String(what));
      } else writeFileSync(path.join(dir, name), what);
    }
    writeFileSync(path.join(dir, 'finding.json'), JSON.stringify({
      id, title: `made-up finding ${id}`, severity: 'low', criterion: 'none', area: f.area ?? 'made-up', status: f.status ?? 'open',
      scripts: f.list ?? Object.keys(f.scripts ?? {}).map((name) => ({ path: name })),
    }));
  }
  const dirOf = (id) => path.join(suite, 'findings', `${id}-made-up`);
  return {
    suite,
    run(args = [], env = {}) {
      const out = spawnSync(process.execPath, [path.join(suite, 'run.mjs'), ...args], { encoding: 'utf8', env: { ...process.env, PARITY_BIN: binary, ...env } });
      return { code: out.status, text: out.stdout + out.stderr };
    },
    set(id, name, code) { writeFileSync(path.join(dirOf(id), `${name}.exit`), String(code)); },
    runs(id, name) { const file = path.join(dirOf(id), `${name}.runs`); return existsSync(file) ? readFileSync(file, 'utf8').length : 0; },
    read(id) { return JSON.parse(readFileSync(path.join(dirOf(id), 'finding.json'), 'utf8')); },
    finding(id, change) { const file = path.join(dirOf(id), 'finding.json'); writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...change })); },
    expected() { return JSON.parse(readFileSync(path.join(suite, 'expected.json'), 'utf8')); },
    writeExpected(value) { writeFileSync(path.join(suite, 'expected.json'), JSON.stringify(value)); },
  };
}
const line = (text, id) => text.split('\n').find((l) => l.startsWith(`${id} `)) ?? '';

test('a finding reproduces when one deciding script exits 0, and the findings come out in order', () => {
  const r = record({
    F03: { scripts: { 'a.mjs': 1, 'b.mjs': 0 } },
    F01: { scripts: { 'a.mjs': 0 } },
    F02: { scripts: { 'a.mjs': 1 } },
    F04: { scripts: {} },
    F05: { scripts: { 'a.mjs': 0 }, list: [{ path: 'a.mjs', decides: false }] },
  });
  const out = r.run();
  assert.equal(out.code, 0, out.text);
  assert.match(line(out.text, 'F01'), /\breproduces\b/);
  assert.match(line(out.text, 'F02'), /does not reproduce/);
  assert.match(line(out.text, 'F03'), /\breproduces\b/);
  assert.match(line(out.text, 'F04'), /no script/);
  assert.match(line(out.text, 'F05'), /evidence only/);
  const order = out.text.split('\n').filter((l) => /^F\d\d /.test(l)).map((l) => l.slice(0, 3));
  assert.deepEqual(order, ['F01', 'F02', 'F03', 'F04', 'F05']);
  assert.match(out.text, /5 findings: 2 reproduce, 1 do not reproduce, 0 in error, 0 quarantined, 1 with evidence only, 1 without a script/);
});

test('a crash, an exit code other than 0 and 1, and a timeout are errors, never a verdict', () => {
  const r = record({
    F01: { scripts: { 'crash.mjs': "import '../../lib/local.mjs';\nconst nothing = null;\nnothing.member;\n" } },
    F02: { scripts: { 'machine.mjs': 2 } },
    F03: { scripts: { 'hang.mjs': 'setInterval(() => {}, 1000);\n' } },
    F04: { scripts: { 'rejects.mjs': "import '../../lib/local.mjs';\nawait Promise.reject(new Error('no'));\n" } },
  });
  const out = r.run(['--timeout', '2']);
  assert.equal(out.code, 2, out.text);
  for (const id of ['F01', 'F02', 'F03', 'F04']) assert.match(line(out.text, id), /\berror\b/, id);
  assert.match(out.text, /crash\.mjs  \(exit code 70\)/);
  assert.match(out.text, /machine\.mjs  \(exit code 2\)/);
  assert.match(out.text, /hang\.mjs  \(no result after 2 s\)/);
  assert.match(out.text, /rejects\.mjs  \(exit code 70\)/);
  const recorded = r.run(['--record', '--timeout', '2']);
  assert.equal(recorded.code, 1);
  assert.match(recorded.text, /Nothing was recorded/);
  assert.equal(existsSync(path.join(r.suite, 'expected.json')), false);
});

test('--record then --expect is clean; an open finding that stops reproducing is fixed but not recorded', () => {
  const r = record({ F01: { scripts: { 'a.mjs': 0 } }, F02: { scripts: { 'a.mjs': 0 } } });
  assert.equal(r.run(['--record']).code, 0);
  assert.deepEqual(r.expected().findings, { F01: 'reproduces', F02: 'reproduces' });
  const clean = r.run(['--expect']);
  assert.equal(clean.code, 0, clean.text);
  assert.match(clean.text, /expected\.json: no difference/);
  r.set('F02', 'a.mjs', 1);
  const out = r.run(['--expect']);
  assert.equal(out.code, 1);
  assert.match(out.text, /FIXED BUT NOT RECORDED {2}F02/);
  assert.match(out.text, /NO LONGER REPRODUCES {2}F02-made-up\/a\.mjs/);
  assert.doesNotMatch(out.text, /F01 is recorded/);
});

test('a finding recorded as fixed that reproduces again fails the run and cannot be recorded away', () => {
  const r = record({ F01: { scripts: { 'a.mjs': 0 } } });
  r.run(['--record']);
  r.set('F01', 'a.mjs', 1);
  r.finding('F01', { status: 'fixed', fixed_by: { commit: 'abc', test: 'a_test' } });
  assert.equal(r.run(['--only', 'F01', '--record']).code, 0);
  assert.deepEqual(r.expected().findings, { F01: 'fixed' });
  assert.deepEqual(r.expected().scripts, { 'F01-made-up/a.mjs': 'does not reproduce' });
  assert.equal(r.run(['--expect']).code, 0);
  r.set('F01', 'a.mjs', 0);
  const out = r.run(['--expect']);
  assert.equal(out.code, 1);
  assert.match(out.text, /REGRESSION {2}F01 is recorded as fixed and reproduces again/);
  const refused = r.run(['--record']);
  assert.equal(refused.code, 1);
  assert.match(refused.text, /F01 is marked fixed in its finding\.json and reproduces/);
  assert.deepEqual(r.expected().findings, { F01: 'fixed' });
});

test('--close marks one finding fixed with its regression test, and only when it no longer reproduces', () => {
  const r = record({ F01: { scripts: { 'a.mjs': 0, 'b.mjs': 1 } }, F02: { scripts: { 'a.mjs': 0 } } });
  r.finding('F01', { explorations: [{ path: 'sweep.mjs' }] });
  r.run(['--record']);
  const early = r.run(['--only', 'F01', '--close', 'the_regression_test']);
  assert.equal(early.code, 1);
  assert.match(early.text, /F01 was not closed: it is "reproduces"/);
  assert.equal(r.read('F01').status, 'open');
  assert.deepEqual(r.expected().findings, { F01: 'reproduces', F02: 'reproduces' });
  r.set('F01', 'a.mjs', 1);
  const closed = r.run(['--only', 'F01', '--close', 'the_regression_test', '--commit', 'abc1234']);
  assert.equal(closed.code, 0, closed.text);
  assert.equal(r.read('F01').status, 'fixed');
  assert.deepEqual(r.read('F01').fixed_by, { commit: 'abc1234', test: 'the_regression_test' });
  assert.deepEqual(Object.keys(r.read('F01')).slice(0, 8), ['id', 'title', 'severity', 'criterion', 'area', 'status', 'fixed_by', 'scripts']);
  assert.deepEqual(Object.keys(r.read('F01')).slice(8), ['explorations']);
  assert.deepEqual(r.read('F01').scripts, [{ path: 'a.mjs' }, { path: 'b.mjs' }]);
  assert.deepEqual(r.expected().findings, { F01: 'fixed', F02: 'reproduces' });
  assert.equal(r.run(['--expect']).code, 0);
  const broken = record({ F01: { scripts: { 'a.mjs': 1, 'shown.mjs': 2 }, list: [{ path: 'a.mjs' }, { path: 'shown.mjs', decides: false }] } });
  const refused = broken.run(['--only', 'F01', '--close', 'x']);
  assert.equal(refused.code, 1);
  assert.match(refused.text, /F01 was not closed: F01-made-up\/shown\.mjs ended in error/);
  assert.equal(broken.read('F01').status, 'open');
  assert.equal(r.run(['--close', 'x']).code, 2);
  assert.equal(r.run(['--only', 'F01,F02', '--close', 'x']).code, 2);
  assert.equal(r.run(['--only', 'F01', '--commit', 'abc']).code, 2);
});

test('finding.json and expected.json must agree on what is fixed', () => {
  const r = record({ F01: { scripts: { 'a.mjs': 1 } } });
  r.run(['--record']);
  assert.deepEqual(r.expected().findings, { F01: 'does not reproduce' });
  r.finding('F01', { status: 'fixed' });
  const out = r.run(['--expect']);
  assert.equal(out.code, 1);
  assert.match(out.text, /BOOKKEEPING {2}F01: finding\.json says "fixed" and expected\.json says "does not reproduce"/);
});

test('a script that two findings list is run once, counts for the one it decides, and is named as shared', () => {
  const r = record({
    F01: { scripts: { 'both.mjs': 0 } },
    F02: { scripts: {}, list: [{ path: '../F01-made-up/both.mjs' }] },
    F03: { scripts: {}, list: [{ path: '../F01-made-up/both.mjs', decides: false }] },
  });
  assert.equal(r.run(['--record']).code, 0);
  assert.equal(r.runs('F01', 'both.mjs'), 1);
  assert.deepEqual(r.expected().findings, { F01: 'reproduces', F02: 'reproduces', F03: 'evidence only' });
  assert.deepEqual(Object.keys(r.expected().scripts), ['F01-made-up/both.mjs']);
  r.set('F01', 'both.mjs', 1);
  const out = r.run(['--expect', '--only', 'F02']);
  assert.equal(out.code, 1);
  assert.match(out.text, /FIXED BUT NOT RECORDED {2}F02/);
  assert.match(out.text, /F01-made-up\/both\.mjs \(also listed by F01, F03\)/);
});

test('a quarantined script is run and shown, decides nothing and is never a difference', () => {
  const r = record({ F01: { scripts: { 'steady.mjs': 0, 'flaky.mjs': 0 } }, F02: { scripts: { 'flaky.mjs': 0 } } });
  r.run(['--record']);
  r.writeExpected({ ...r.expected(), findings: { F01: 'reproduces', F02: 'quarantined' }, flaky: [{ script: 'F01-made-up/flaky.mjs', reason: 'made up' }, { script: 'F02-made-up/flaky.mjs', reason: 'made up' }] });
  r.set('F01', 'flaky.mjs', 1);
  r.set('F02', 'flaky.mjs', 1);
  const out = r.run(['--expect']);
  assert.equal(out.code, 0, out.text);
  assert.match(out.text, /does not reproduce {2}F01-made-up\/flaky\.mjs {2}\(quarantined as flaky\)/);
  assert.match(line(out.text, 'F01'), /\breproduces\b/);
  assert.match(line(out.text, 'F02'), /quarantined/);
  assert.equal(r.run(['--record']).code, 0);
  assert.equal(r.expected().flaky.length, 2);
});

test('a script gets a clean environment and a scratch directory that is gone afterwards', () => {
  const probe = `import { existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { parityBinary, scratchRoot } from '../../lib/local.mjs';
const facts = { names: Object.keys(process.env).sort(), binary: parityBinary, home: process.env.HOME, scratch: scratchRoot, scratchExists: existsSync(scratchRoot), under: scratchRoot.startsWith(tmpdir()) };
writeFileSync(new URL('./facts.json', import.meta.url), JSON.stringify(facts));
process.exit(0);
`;
  const r = record({ F01: { scripts: { 'probe.mjs': probe } } });
  const out = r.run([], { CI: 'true', PARITY_TOKEN: 'secret-token', SOME_API_KEY: 'secret-key', GITHUB_ACTIONS: 'true', HTTP_PROXY: 'http://127.0.0.1:9', TZ: 'UTC' });
  assert.equal(out.code, 0, out.text);
  const facts = JSON.parse(readFileSync(path.join(r.suite, 'findings', 'F01-made-up', 'facts.json'), 'utf8'));
  const allowed = ['HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'NO_COLOR', 'PARITY_BIN', 'PATH', 'TMPDIR', 'TZ'];
  assert.deepEqual(facts.names.filter((name) => !allowed.includes(name) && !name.startsWith('__')), []);
  for (const name of ['HOME', 'NO_COLOR', 'PARITY_BIN', 'PATH', 'TMPDIR', 'TZ']) assert.ok(facts.names.includes(name), name);
  assert.match(facts.binary, /\/parity$/);
  assert.notEqual(facts.home, process.env.HOME);
  assert.equal(facts.scratchExists, true);
  assert.equal(facts.under, true);
  assert.equal(existsSync(facts.scratch), false);
  assert.equal(existsSync(facts.home), false);
});

test('--only and --area select, and a selection leaves the rest of expected.json alone', () => {
  const r = record({ F01: { area: 'one', scripts: { 'a.mjs': 0 } }, F02: { area: 'two', scripts: { 'a.mjs': 0 } } });
  r.run(['--record']);
  const only = r.run(['--only', 'F02']);
  assert.equal(line(only.text, 'F01'), '');
  assert.match(line(only.text, 'F02'), /\breproduces\b/);
  const area = r.run(['--area', 'one']);
  assert.match(line(area.text, 'F01'), /\breproduces\b/);
  assert.equal(line(area.text, 'F02'), '');
  r.set('F02', 'a.mjs', 1);
  assert.equal(r.run(['--area', 'two', '--record']).code, 0);
  assert.deepEqual(r.expected().findings, { F01: 'reproduces', F02: 'does not reproduce' });
  assert.equal(r.run(['--only', 'F09']).code, 2);
  assert.equal(r.run(['--area', 'three']).code, 2);
  assert.equal(r.run(['--expect', '--record']).code, 2);
});

test('a script that is on disk and not in expected.json, or the reverse, is a difference', () => {
  const r = record({ F01: { scripts: { 'a.mjs': 0 } } });
  r.run(['--record']);
  r.writeExpected({ ...r.expected(), scripts: { 'F01-made-up/gone.mjs': 'reproduces' } });
  const out = r.run(['--expect']);
  assert.equal(out.code, 1);
  assert.match(out.text, /NOT RECORDED {2}F01-made-up\/a\.mjs/);
  assert.match(out.text, /MISSING {2}F01-made-up\/gone\.mjs/);
});

test('without a binary nothing runs', () => {
  const r = record({ F01: { scripts: { 'a.mjs': 0 } } });
  const out = r.run([], { PARITY_BIN: path.join(r.suite, 'no-such-binary') });
  assert.equal(out.code, 2);
  assert.match(out.text, /no binary at/);
  assert.equal(r.runs('F01', 'a.mjs'), 0);
});
