// Every action this repository runs, in its own workflows and inside the action it ships, is
// named by a commit and not by a tag or a branch: a tag can be moved to other code by whoever
// controls that repository. Reads files only:
//
//   node --test tests/action/*.test.mjs
//
// examples/shop-api/.github/workflows is not covered: it is a file for customers to copy.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WORKFLOWS = path.join(ROOT, '.github/workflows');
const FILES = [...readdirSync(WORKFLOWS).filter((name) => /\.ya?ml$/.test(name)).map((name) => path.join('.github/workflows', name)), 'action/action.yml'];

/** Every `uses:` of a file, with its line number and the comment that follows it. */
function references(file) {
  const found = [];
  readFileSync(path.join(ROOT, file), 'utf8')
    .split('\n')
    .forEach((line, index) => {
      const match = /^\s*(?:-\s+)?uses:\s*(\S+)\s*(?:#\s*(.*))?$/.exec(line);
      if (match) found.push({ file, line: index + 1, target: match[1].replace(/^["']|["']$/g, ''), comment: match[2] ?? '' });
    });
  return found;
}

const all = FILES.flatMap(references);

test('the files are read and the references found', () => {
  assert.ok(FILES.includes('.github/workflows/ci.yml') && FILES.includes('.github/workflows/release.yml'));
  for (const file of FILES) assert.ok(all.some((reference) => reference.file === file), `${file} has no \`uses:\` at all: the pattern no longer matches it`);
  // Nothing is written as `uses:` in a form the pattern above does not see.
  for (const file of FILES) {
    const written = readFileSync(path.join(ROOT, file), 'utf8').split('\n').filter((line) => /^\s*(?:-\s+)?uses\s*:/.test(line)).length;
    assert.equal(all.filter((reference) => reference.file === file).length, written, file);
  }
});

test('every action is pinned to a full commit hash, with the version it stands for beside it', () => {
  const loose = [];
  for (const reference of all) {
    // An action in this repository is this commit already.
    if (reference.target.startsWith('./')) continue;
    const [, hash] = reference.target.split('@');
    if (!/^[0-9a-f]{40}$/.test(hash ?? '')) loose.push(`${reference.file}:${reference.line} ${reference.target} is not pinned to a commit`);
    else if (!reference.comment.trim()) loose.push(`${reference.file}:${reference.line} ${reference.target} does not say which version that commit is`);
  }
  assert.deepEqual(loose, []);
});

test('one action is one commit everywhere: no workflow runs a different revision of it from the others', () => {
  const byAction = new Map();
  for (const reference of all) {
    if (reference.target.startsWith('./')) continue;
    const [name, hash] = reference.target.split('@');
    byAction.set(name, (byAction.get(name) ?? new Set()).add(hash));
  }
  const split = [...byAction].filter(([, hashes]) => hashes.size > 1).map(([name, hashes]) => `${name}: ${[...hashes].join(', ')}`);
  assert.deepEqual(split, []);
});
