// Preserve inspectable measurements and the complete native run records together.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { arch, platform, release } from 'node:os';
import { study } from './native.mjs';

const [source, dest] = process.argv.slice(2);
assert(source && dest, 'usage: node tests/recipe-slice/evidence.mjs RUN_DIRECTORY EVIDENCE_DIRECTORY');
await mkdir(dest, { recursive: true });
const load = async (name) => JSON.parse(await readFile(path.join(source, name + '.json')));
const save = (file, data) => writeFile(path.join(dest, file), JSON.stringify(data, null, 2) + '\n');
const runs = {};
for (const name of ['generated', 'authored', 'recipe', 'transfer']) runs[name] = await load(name);
const compatibility = await load('compat');
const old = runs.generated.binary;
const replacement = runs.recipe.binary;
assert.equal(runs.authored.binary, old);
assert.equal(runs.transfer.binary, replacement);
assert.equal(compatibility.meta.old.sha256, old);
assert.equal(compatibility.meta.new.sha256, replacement);

const arms = Object.fromEntries(
  ['generated', 'authored', 'recipe'].map((name) => {
    const arm = runs[name];
    const clean = arm.runs.filter((r) => r.mode === 'clean');
    const durations = clean.map((r) => r.ms).sort((a, b) => a - b);
    const median =
      (durations[Math.floor((durations.length - 1) / 2)] + durations[Math.floor(durations.length / 2)]) / 2;
    const patterns = new Set(clean.map((r) => JSON.stringify([r.exit, r.outcomes, r.signals, r.reached])));
    return [
      name,
      {
        ...arm.summary,
        medianReplayMs: median,
        cleanVerdictPatterns: patterns.size,
        firstVerifiedResultMsIncludingFixture: arm.summary.verifiedClean
          ? arm.summary.firstResultMsIncludingFixture
          : null,
        nonClean: arm.runs
          .filter((r) => r.mode !== 'clean')
          .map((r) => ({
            mode: r.mode,
            exit: r.exit,
            signals: r.signals,
            applied: r.applied,
            targeted: r.targeted,
            verdict: r.report?.outcome,
          })),
      },
    ];
  }),
);
const measured = {
  incumbentSource: '0c7f6f4389ce50e8c4a664180943e916b7253509',
  fixtureSource: study,
  platform: [platform(), arch(), release()],
  node: process.version,
  binaries: {
    incumbent: old,
    recipe: replacement,
    pocketbase: '45299ddf90af5a52dbca4ea62c5020c9de6606f16dded91e6849d2d4b4c01de7',
  },
  enrolledObjectives: 1,
  eligibleBusinessOperations: 4,
  plantedFaults: 3,
  inferenceCalls: 0,
  learningMs: runs.recipe.learning.ms,
  arms,
  schemaTransfer: runs.transfer.runs.map((r) => ({ mode: r.mode, exit: r.exit, terminal: r.terminal })),
  legacyCompatibility: {
    cases: compatibility.meta.cases,
    comparisons: compatibility.meta.compare_runs,
    incomplete: compatibility.meta.incomplete,
    worse: compatibility['D-worse'].worse.cases,
    uncertain: compatibility['D-worse'].not_established.cases,
    existingFailuresByProperty: Object.fromEntries(
      Object.entries(compatibility.properties).map(([key, v]) => [key, v.both_cases]),
    ),
  },
};
await save('measurements.json', measured);
await save('relationship.report.json', runs.recipe.runs.find((r) => r.mode === 'equipment').report);
await save('checkout.recipe.json', runs.recipe.learning.recipe);
await writeFile(path.join(dest, 'native-runs.json.gz'), gzipSync(JSON.stringify(runs)));
