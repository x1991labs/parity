import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const read = (n) => readFileSync(new URL(n, import.meta.url));
const json = (n) => JSON.parse(read(n));
const cases = json('cases.json');
const oracle = json('oracle.json');
function leaves(v, prefix = '') {
  if (v === null || typeof v !== 'object') return [[prefix, v]];
  return Object.entries(v).flatMap(([k, val]) =>
    leaves(val, prefix + '/' + k.replaceAll('~', '~0').replaceAll('/', '~1')),
  );
}
function changed(row) {
  const before = new Map(leaves(row.before));
  return leaves(row.after).filter(([k, v]) => before.get(k) !== v);
}
function words(text) {
  return (
    text
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .match(/[a-z]{3,}/g) ?? []
  );
}
const arms = {
  'all-changes': (r) => changed(r).map(([p]) => p),
  'literal-and-categorical': (r) => {
    const sent = new Map(leaves(r.submitted));
    return changed(r)
      .filter(
        ([p, v]) =>
          sent.get(p) === v || typeof v === 'boolean' || (typeof v === 'string' && !/^\d{4}-\d{2}-\d{2}(T|$)/.test(v)),
      )
      .map(([p]) => p);
  },
  'word-overlap': (r) => {
    const wording = new Set(words(r.wording));
    return changed(r)
      .map(([p]) => p)
      .filter((p) => words(p).some((w) => wording.has(w)));
  },
};
function score(answers) {
  let correct = 0,
    extra = 0,
    missing = 0,
    exact = 0,
    ambiguousAbstentions = 0,
    ambiguousHiddenMatches = 0;
  for (const { case: id } of cases) {
    const predictions = answers[id];
    if (id === 'G' || id === 'H') {
      if (predictions?.length === 0) ambiguousAbstentions++;
      if (predictions?.length === 1 && predictions[0] === oracle[id][0]) ambiguousHiddenMatches++;
      continue;
    }
    const expected = new Set(oracle[id]);
    const ps = new Set(predictions ?? []);
    const matches = [...ps].filter((p) => expected.has(p)).length;
    correct += matches;
    extra += ps.size - matches;
    missing += expected.size - matches;
    if (matches === expected.size && ps.size === expected.size) exact++;
  }
  return {
    informative: { cases: 6, exact, correct, extra, missing },
    indistinguishable: { cases: 2, abstentions: ambiguousAbstentions, matchedHiddenOutput: ambiguousHiddenMatches },
    answers,
  };
}
const output = {
  digests: Object.fromEntries(
    ['PROTOCOL.md', 'cases.json', 'oracle.json', 'prompt.txt'].map((file) => [
      file,
      createHash('sha256').update(read(file)).digest('hex'),
    ]),
  ),
  arms: {},
};
for (const [label, fn] of Object.entries(arms)) {
  const start = performance.now();
  const answers = Object.fromEntries(cases.map((r) => [r.case, fn(r)]));
  output.arms[label] = { elapsedMs: performance.now() - start, ...score(answers) };
}
const nomination = json('nomination.json');
// The original collector included the CLI's error diagnostic in this array. Keep its receipt verbatim.
assert.equal(nomination.toolEvents.filter((type) => type !== 'error').length, 0, 'Tool use invalidates a model trial');
const answers = {};
for (const row of nomination.answer?.results ?? []) {
  if (
    cases.some((r) => r.case === row.case) &&
    Array.isArray(row.pointers) &&
    row.pointers.every((p) => typeof p === 'string') &&
    !(row.case in answers)
  ) {
    answers[row.case] = row.pointers;
  }
}
output.arms.model = {
  model: nomination.model,
  elapsedMs: nomination.elapsedMs,
  usage: nomination.usage,
  status: nomination.status,
  ...score(answers),
};
writeFileSync(new URL('measurements.json', import.meta.url), JSON.stringify(output, null, 2) + '\n');
for (const [k, v] of Object.entries(output.arms)) console.log(k, v.informative, v.indistinguishable);
