import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { applications } from './native.mjs';

const [source, out, arms = 'prior-recipe,incumbent,replacement', selected = applications.join(',')] =
  process.argv.slice(2);
assert(
  source && out,
  'usage: node evidence.mjs RUN_DIRECTORY EVIDENCE_DIRECTORY [comma-separated arms] [comma-separated apps]',
);
await mkdir(out, { recursive: true });
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
function median(sorted) {
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
const output = {};
for (const arm of arms.split(',')) {
  const populations = [];
  for (const name of selected.split(',')) {
    assert([...applications, 'graph'].includes(name));
    const run = JSON.parse(await readFile(path.join(source, arm + '-' + name + '.json')));
    assert.equal(run.har, sha(await readFile(new URL('./recordings/' + name + '.har', import.meta.url))));
    assert.equal(
      run.protocol,
      sha(await readFile(new URL(name === 'graph' ? './GRAPH-PROTOCOL.md' : './PROTOCOL.md', import.meta.url))),
    );
    if (run.context)
      assert.equal(run.context, sha(await readFile(new URL('./recordings/graph.collections.json', import.meta.url))));
    populations.push(run);
    const times = run.runs
      .filter((r) => r.mode === 'clean')
      .map((r) => r.ms)
      .sort((a, b) => a - b);
    (output[name] ??= {})[arm] = {
      binary: run.binary,
      recording: run.har,
      ...(run.context ? { schema: run.context } : {}),
      ...(run.learning
        ? {
            learnExit: run.learning.code,
            learnMs: run.learning.ms,
            learnedWorkflow: run.learning.oracle.workflow,
            candidateLearningCalls: run.learning.candidateCalls,
            fabricatedProof: run.learning.code === 0 && !run.learning.oracle.workflow,
          }
        : {}),
      replayPairs: times.length,
      medianReplayMs: median(times),
      eligibleFaults: run.eligibleFaults,
      ...(run.summary ?? { verifiedClean: 0, qualifiedDetections: 0, faultApplied: 0, qualified: false }),
    };
  }
  await writeFile(path.join(out, arm + '.json.gz'), gzipSync(JSON.stringify(populations)));
}
await writeFile(path.join(out, 'measurements.json'), JSON.stringify(output, null, 2) + '\n');
