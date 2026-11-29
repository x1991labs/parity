import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { execute } from '../../differential/lib/engine.mjs';
import { cases, service } from './service.mjs';

const [guarded, unsafe, latest, out] = process.argv.slice(2);
assert(out, 'usage: node compatibility.mjs GUARDED_V1 UNSAFE_V1 CURRENT OUTPUT.json');
const dir = await mkdtemp(path.join(tmpdir(), 'synthetic-recipe-migration-'));
const apps = await Promise.all([service(cases[0]), service(cases[0])]);
const [base, candidate] = apps;
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const results = [];
try {
  await writeFile(
    path.join(dir, 'parity.yaml'),
    JSON.stringify({
      version: 1,
      environments: {
        baseline: { url: base.url, allow_mutations: true },
        candidate: { url: candidate.url, allow_mutations: true },
      },
    }),
  );
  await writeFile(path.join(dir, 'A.har'), JSON.stringify(await base.record()));
  for (const [source, exe] of [
    ['guarded', guarded],
    ['unsafe', unsafe],
  ]) {
    base.reset(21);
    candidate.reset(42);
    const file = source + '.recipe.json';
    const learned = await execute(
      path.resolve(exe),
      ['recipe', 'learn', '--recording', 'A.har', '--recipe', file],
      dir,
    );
    assert.equal(learned.code, 0, learned.stderr);
    assert(base.observe().complete);
    const bytes = await readFile(path.join(dir, file));
    const tampered = JSON.parse(bytes);
    // Alter an actual creation payload and preserve the original review digest.
    tampered.plan.steps[0].body.label = 'Changed after review';
    const corrupt = 'tampered-' + file;
    await writeFile(path.join(dir, corrupt), JSON.stringify(tampered));
    for (const scenario of source === 'guarded' ? [file, corrupt] : [file]) {
      base.reset(34);
      candidate.reset(47);
      const replay = await execute(path.resolve(latest), ['recipe', 'compare', '--recipe', scenario, '--json'], dir);
      results.push({
        source,
        sourceBinary: sha(await readFile(exe)),
        recipe: sha(bytes),
        tampered: scenario === corrupt,
        exit: replay.code,
        error: replay.stderr.trim(),
        baselineCalls: base.log.length,
        candidateCalls: candidate.log.length,
        baselineComplete: base.observe().complete,
        candidateComplete: candidate.observe().complete,
      });
    }
  }
  await writeFile(out, JSON.stringify({ current: sha(await readFile(latest)), results }, null, 2) + '\n');
  for (const r of results) {
    if (r.source === 'guarded' && !r.tampered)
      assert(r.exit === 0 && r.baselineComplete && r.candidateComplete, JSON.stringify(r));
    else assert(r.exit === 3 && r.baselineCalls === 0 && r.candidateCalls === 0, JSON.stringify(r));
  }
  console.log('Guarded v1 replayed. Altered and unsafe v1 files stopped before HTTP.');
} finally {
  await Promise.all(apps.map((a) => a.close()));
  await rm(dir, { recursive: true, force: true });
}
