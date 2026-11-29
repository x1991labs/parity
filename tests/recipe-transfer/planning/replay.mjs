import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execute } from '../../differential/lib/engine.mjs';
import { cases, service, targets } from './service.mjs';

const [executable, out, policy] = process.argv.slice(2);
assert(executable && out, 'usage: node replay.mjs PARITY_BINARY OUTPUT.json');
const binary = path.resolve(executable);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const load = async (file) => readFile(new URL(file, import.meta.url));
const nominations = JSON.parse(await load('nomination.json')).answer.results;
const output = {
  binary: sha(await readFile(binary)),
  protocol: sha(await load('REPLAY-PROTOCOL.md')),
  nomination: sha(await load('nomination.json')),
  cases: [],
};
const work = await mkdtemp(path.join(tmpdir(), 'synthetic-replay-'));
try {
  for (const row of cases) {
    const [baseline, candidate] = await Promise.all([service(row), service(row)]);
    try {
      const rec = await load('recordings/' + row.case + '.har');
      assert.deepEqual(JSON.parse(rec), await baseline.record());
      await writeFile(path.join(work, 'recording.har'), rec);
      await writeFile(
        path.join(work, 'parity.yaml'),
        JSON.stringify({
          version: 1,
          environments: {
            baseline: { url: baseline.url, allow_mutations: true },
            candidate: { url: candidate.url, allow_mutations: true },
          },
          execution: { preflight: false, concurrency: 1, mutating_concurrency: 1, nondeterminism_check: 'off' },
        }),
      );
      const nominated = nominations.find((n) => n.case === row.case).pointers;
      const arms = [
        ['default', undefined],
        ['model', nominated],
      ];
      if (row.case === 'A') arms.push(['absent', ['/missing']]);
      if (row.case === 'E') arms.push(['unstable', ['/readCount']]);
      for (const [arm, fields] of arms) {
        baseline.reset(30);
        candidate.reset(73);
        const entry = { case: row.case, arm, har: sha(rec), trials: [] };
        output.cases.push(entry);
        const recipe = path.join(work, row.case + '-' + arm + '.recipe');
        const args = ['recipe', 'learn', '--recording', 'recording.har', '--recipe', recipe];
        if (fields) {
          await writeFile(path.join(work, 'input.json'), JSON.stringify({ observations: [{ step: 4, fields }] }));
          args.push('--hypotheses', 'input.json');
        }
        const l = await execute(binary, args, work);
        entry.learning = {
          code: l.code,
          ms: l.ms,
          stdout: l.stdout.trim(),
          stderr: l.stderr.trim(),
          oracle: baseline.observe(),
          calls: baseline.log.slice(),
          candidateCalls: candidate.log.length,
        };
        assert.equal(candidate.log.length, 0);
        if (l.code !== 0) continue;
        const f = JSON.parse(await readFile(recipe));
        entry.frozen = {
          sha256: f.sha256,
          nominations: f.plan.hypotheses_sha256,
          finalFields: Object.keys(f.plan.steps[3].witness.fields),
          proof: f.baseline_observations,
        };
        if (arm === 'unstable' || arm === 'absent') continue;
        for (const [i, mode] of ['stable', 'stable', 'drift', 'drift', ...targets(row.case)].entries()) {
          baseline.reset(110 + i);
          candidate.reset(200 + i, mode);
          const r = await execute(
            binary,
            [
              'recipe',
              'compare',
              '--recipe',
              recipe,
              '--json',
              ...(policy === 'strict' ? ['--strict-observations'] : []),
            ],
            work,
          );
          let report;
          try {
            report = JSON.parse(r.stdout);
          } catch {}
          const hit = report?.differences?.some((d) => d.step === 4 && d.field === mode) ?? false;
          entry.trials.push({
            mode,
            exit: r.code,
            ms: r.ms,
            outcome: report?.outcome,
            baseline: baseline.observe(),
            candidate: candidate.observe(),
            matchedFinalField: hit,
            differences: report?.differences ?? [],
            unverifiedObservations: report?.unverified_observations??null,
            trace: { baseline: baseline.log.slice(), candidate: candidate.log.slice() },
          });
        }
      }
    } finally {
      await Promise.all([baseline.close(), candidate.close()]);
    }
  }
  output.summary = {};
  for (const arm of ['default', 'model']) {
    const rows = output.cases.filter((c) => c.arm === arm);
    const t = rows.flatMap((r) => r.trials);
    const controls = t.filter((r) => !r.mode.startsWith('/'));
    const faults = t.filter((r) => r.mode.startsWith('/'));
    let qualified = 0;
    for (const row of rows) {
      if (!row.trials.length) continue;
      const clean = row.trials.filter((t) => !t.mode.startsWith('/'));
      if (clean.length === 4 && clean.every((t) => t.exit === 0 && t.baseline.complete && t.candidate.complete)) {
        qualified += row.trials.filter(
          (t) => t.exit === 1 && t.baseline.complete && t.candidate.damaged && t.matchedFinalField,
        ).length;
      }
    }
    output.summary[arm] = {
      cases: 6,
      compiled: rows.filter((r) => r.learning.code === 0).length,
      eligibleControls: 24,
      exercisedControls: controls.length,
      verifiedQuietControls: controls.filter((r) => r.exit === 0 && r.baseline.complete && r.candidate.complete).length,
      cleanAlerts: controls.filter((r) => r.exit === 1).length,
      cleanInconclusives: controls.filter((r) => r.exit === 4).length,
      inconclusiveFaults: faults.filter((r) => r.exit === 4 && r.candidate.damaged).length,
      quietIncompleteControls: controls.filter((r) => r.exit === 0 && (!r.baseline.complete || !r.candidate.complete))
        .length,
      eligibleFaults: 8,
      planted: faults.filter((r) => r.candidate.applied === 1).length,
      greenDespiteDamage: faults.filter((r) => r.exit === 0 && r.candidate.damaged).length,
      qualified,
    };
  }
  await writeFile(out, JSON.stringify(output, null, 2) + '\n');
  console.log(output.summary);
} finally {
  await rm(work, { recursive: true, force: true });
}
