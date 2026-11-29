// Which binary a round may be run with.
//
//   node --test tests/acceptance/rig/
//
// Nothing here runs Parity: the decision is a function of what `parity --version` printed, the
// binary's date and the checkout's history, all given by the test. The last test runs
// `describeEngine` on a stand-in executable written by the test, in a repository made by the test.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkBinary, commitCandidates, describeEngine, sameEngine } from '../../../scripts/eval/engine.mjs';

const ENGINE = '781b38c0a1b2c3d4e5f60718293a4b5c6d7e8f90';
const LATER = '1af6ad4000000000000000000000000000000001'; // a later commit that did not touch the engine
const OTHER = '7e6d6e9000000000000000000000000000000002'; // a commit with other engine sources
const history = {
  resolve: (text) => [ENGINE, LATER, OTHER].find((commit) => commit.startsWith(text)) ?? null,
  sameSources: (commit) => commit === LATER || commit === ENGINE,
};
const committed = '2026-11-29T00:29:12+00:00';
const check = (version, builtMs = Date.parse(committed) + 60_000) => checkBinary({ version, builtMs, engineCommit: ENGINE, engineCommitDate: committed, ...history });

test('what could be a commit in a version text', () => {
  assert.deepEqual(commitCandidates('parity 0.1.0'), []);
  assert.deepEqual(commitCandidates('parity 0.1.0 (781b38c 2026-11-29)'), ['781b38c']);
  assert.deepEqual(commitCandidates('parity 0.1.0+781b38c0a1b2'), ['781b38c0a1b2']);
  assert.deepEqual(commitCandidates('parity 0.1.0 (aarch64-apple-darwin, built 20261129)'), ['20261129']);
});

test('no commit printed: the date check of round 1 stays', () => {
  assert.deepEqual(check('parity 0.1.0'), { verified_by: 'date', binary_commit: null });
  assert.throws(() => check('parity 0.1.0', Date.parse(committed) - 5000), /built before the last engine commit/);
  // One second of slack, as before.
  assert.deepEqual(check('parity 0.1.0', Date.parse(committed) - 900), { verified_by: 'date', binary_commit: null });
  // A build date in digits is not a commit.
  assert.deepEqual(check('parity 0.1.0 (built 20261129)'), { verified_by: 'date', binary_commit: null });
});

test('the commit printed is the last engine commit: accepted, whatever the dates say', () => {
  assert.deepEqual(check('parity 0.1.0 (781b38c)'), { verified_by: 'commit', binary_commit: ENGINE });
  assert.deepEqual(check(`parity 0.1.0 (${ENGINE})`), { verified_by: 'commit', binary_commit: ENGINE });
  assert.deepEqual(check('parity 0.1.0 (781b38c 2026-11-29)', 0), { verified_by: 'commit', binary_commit: ENGINE });
});

test('the commit printed is a later one with the same engine sources: accepted', () => {
  assert.deepEqual(check('parity 0.1.0 (1af6ad4)'), { verified_by: 'commit', binary_commit: LATER });
});

test('the commit printed has other engine sources: refused, even if the binary is newer', () => {
  assert.throws(() => check('parity 0.1.0 (7e6d6e9)'), /built from 7e6d6e9, whose engine sources are not this checkout's/);
});

test('something that looks like a commit and is not one of this checkout: refused', () => {
  assert.throws(() => check('parity 0.1.0 (abc1234)'), /abc1234, which is not a commit of this checkout/);
});

test('built from modified sources: refused', () => {
  assert.throws(() => check('parity 0.1.0 (781b38c-dirty)'), /modified sources/);
  assert.throws(() => check('parity 0.1.0 (781b38c, modified)'), /modified sources/);
});

test('a replacement must run on the same engine, to the byte', () => {
  const earlier = { last_engine_commit: ENGINE, version: 'parity 0.1.0 (781b38c)', binary_sha256: 'aa' };
  assert.deepEqual(sameEngine(earlier, { ...earlier, binary_built: 'later' }), []);
  assert.deepEqual(sameEngine(earlier, { ...earlier, binary_sha256: 'bb' }), ['binary_sha256']);
  assert.deepEqual(sameEngine(earlier, { ...earlier, last_engine_commit: OTHER, version: 'parity 0.1.1' }), ['last_engine_commit', 'version']);
  // Round 1 recorded no checksum: what it did record is compared.
  assert.deepEqual(sameEngine({ last_engine_commit: ENGINE, version: 'parity 0.1.0' }, { last_engine_commit: ENGINE, version: 'parity 0.1.0', binary_sha256: 'cc' }), []);
});

test('the record: last engine commit, checksum of the binary, what it prints', () => {
  // A repository of the test's own with an engine commit and a later commit elsewhere, and a
  // stand-in executable that prints a version. Not Parity.
  const root = mkdtempSync(path.join(tmpdir(), 'rig-engine-'));
  const git = (...argv) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...argv], { cwd: root, encoding: 'utf8' }).trim();
  const standIn = (text) => {
    const file = path.join(root, 'stand-in');
    writeFileSync(file, `#!/bin/sh\necho "${text}"\n`);
    chmodSync(file, 0o755);
    return file;
  };
  try {
    git('init', '-q');
    mkdirSync(path.join(root, 'crates'));
    writeFileSync(path.join(root, 'crates/lib.rs'), '// one\n');
    writeFileSync(path.join(root, 'Cargo.toml'), '[workspace]\n');
    writeFileSync(path.join(root, 'Cargo.lock'), '# lock\n');
    writeFileSync(path.join(root, '.gitignore'), 'stand-in\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'engine one');
    const first = git('rev-parse', 'HEAD');
    writeFileSync(path.join(root, 'crates/lib.rs'), '// two\n');
    git('commit', '-q', '-am', 'engine two');
    const engine = git('rev-parse', 'HEAD');
    writeFileSync(path.join(root, 'README.md'), 'not the engine\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'rig');
    const head = git('rev-parse', 'HEAD');

    // No commit printed: the date decides, and the record says so.
    let binary = standIn('parity 0.1.0');
    let record = describeEngine(binary, root);
    assert.equal(record.revision, head);
    assert.equal(record.last_engine_commit, engine);
    assert.equal(record.version, 'parity 0.1.0');
    assert.equal(record.binary_sha256, createHash('sha256').update(readFileSync(binary)).digest('hex'));
    assert.equal(record.binary_checked_by, 'date');
    assert.equal(record.binary_commit, null);
    assert.ok(!Number.isNaN(Date.parse(record.binary_built)));

    // The last engine commit, or the later commit that left the engine alone: accepted.
    for (const printed of [engine, head]) {
      record = describeEngine(standIn(`parity 0.1.0 (${printed.slice(0, 9)})`), root);
      assert.equal(record.binary_checked_by, 'commit');
      assert.equal(record.binary_commit, printed);
    }
    // An earlier engine: refused.
    assert.throws(() => describeEngine(standIn(`parity 0.1.0 (${first.slice(0, 9)})`), root), /whose engine sources are not this checkout's/);
    // Uncommitted changes to the engine, or to the lock file: refused.
    binary = standIn('parity 0.1.0');
    writeFileSync(path.join(root, 'Cargo.lock'), '# changed\n');
    assert.throws(() => describeEngine(binary, root), /uncommitted changes/);
    git('checkout', '-q', '--', 'Cargo.lock');
    writeFileSync(path.join(root, 'crates/lib.rs'), '// three\n');
    assert.throws(() => describeEngine(binary, root), /uncommitted changes/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
