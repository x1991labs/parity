#!/usr/bin/env node
// A rehearsal of the acceptance protocol on applications that are ALREADY exposed. It exists
// to find faults in the rig before the round that counts, so that a rig failure does not burn
// a fresh application. Its results are not acceptance results and are kept outside the
// repository (~/.cache/parity-bench/acceptance-rehearsal-kept/, or under PARITY_BENCH_DIR).
//
// NEVER point it at an application of tests/acceptance/round-2/SELECTION.md: it takes its
// targets from the two sets below and from nowhere else.
//
//   PARITY_TEST_DOCKER_DNS=1.1.1.1 node scripts/eval-acceptance-rehearsal.mjs --only postgrest > rehearsal-postgrest.txt
//
// It runs the same program as scripts/eval-acceptance-2.mjs with the same defaults, so that
// what is rehearsed is what the round does: 20 identical runs per block; fault draws that go
// on past the first 30 until 30 are applied and 10 of them aimed, up to 120; a pause between
// blocks; the rig's own steps run again when they fail; the engine's commit, the binary's
// sha256 and `parity --version` recorded; the report beside the criteria; for every
// application the step it failed at and whose step that was, every comparison in which the
// engine wrote no report, and what the proxy did besides passing requests on.
//
// WHAT TO LOOK AT in a rehearsal before the round is run (each is printed, and in the results):
//
//   - "comparisons in which the engine wrote no report": there must be none on an application
//     the engine does not crash on. The rig takes a report for a comparison's own only when
//     the file was written anew by it; if this line appears for every comparison, the engine
//     and the rig disagree about where the report is, and the round must not be run.
//   - "The rig's proxy passed on N requests … Sent again … Not answered …": on applications
//     that keep their connections both numbers are expected to be 0 or a handful.
//   - `node scripts/eval/rescore.mjs <results.json>` must say that the file agrees with itself.
//   - "NOT MEASURED": a criterion that had nothing to count. On an application compared with
//     writes that has no state.reset configuration, H4 is printed as not measured: the
//     exposed applications have none, and the rehearsal does not refuse them as the round does.
//   - "reset configuration: n lines" and "state drift (beside H4, counted by no criterion)":
//     the identical runs once more with nothing restored, with the rig's own reads of the
//     state before and after each (ENGINE_QUALITY.md §10). The applications of these two
//     sets declare no reset: to run round 1's under the amended protocol, with their resets,
//     use scripts/eval-acceptance-1-regression.mjs, which is a regression check and says so.
//
//   --set development     postgrest, httpbin, vikunja, meilisearch, directus (the default;
//                         scripts/eval/targets-development.mjs)
//   --set acceptance-1    mailpit, grocy, unleash, ctfd, traccar, planka: round 1's six, exposed
//                         since round 1 (scripts/eval/targets-acceptance-1.mjs). Unleash is the
//                         one that rate-limited the rig in round 1.
//   --only a,b            which of them. On a machine with little disk, one at a time: each
//                         start pulls its image.
//   --repeats 20 --faults 30 --seed 7 --pause-ms 3000 --json out.json
//                         as in the round. For a quick look at the rig: --repeats 3 --faults 9.
//
// To rehearse the loss of an application and its replacement in a second pass:
//
//   --fail-start a        the rig pretends it cannot start `a` (nothing of `a` is run)
//   --lose a=b            `a` is lost and `b`, of the same set, replaces it. Refused, as in
//                         the round, when the engine had run on `a` and the step that failed
//                         was not the rig's own, unless:
//   --although-the-engine-ran a
//                         `a` is replaced all the same, and the replacement is recorded and
//                         printed as a PROTOCOL DEVIATION
//   --continue <file>     this pass completes that earlier one: it runs only what has no row
//                         in it, on the same engine and settings, and on the same revision
//                         of the rig unless:
//   --although-the-rig-changed
//                         the continuation runs on the rig as it is now, and the results say
//                         which files differ
//
//   node scripts/eval-acceptance-rehearsal.mjs --only postgrest,httpbin --fail-start httpbin --repeats 3 --faults 9 > pass-1.txt
//   node scripts/eval-acceptance-rehearsal.mjs --only postgrest,meilisearch --lose httpbin=meilisearch --continue <results of pass 1> --repeats 3 --faults 9 > pass-2.txt
//
// The second pass must run meilisearch only, carry postgrest's row unchanged, list httpbin as
// lost, and write a second results file without touching the first.
// `node scripts/eval/rescore.mjs <results.json>` then checks either file against itself.
import { readFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
for (const [flag, value] of [['--repeats', '20'], ['--faults', '30']]) if (!args.includes(flag)) process.argv.push(flag, value);
const valueOf = (flag, fallback = null) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : fallback);
const listOf = (flag) => args.flatMap((arg, i) => (arg === flag ? String(args[i + 1] ?? '').split(',').filter(Boolean) : []));
const set = valueOf('--set', 'development');
if (!['development', 'acceptance-1'].includes(set)) throw new Error(`--set ${set}: the rehearsal runs on exposed applications only: development or acceptance-1`);

// Imported after the defaults are in place: the harness reads its options when it loads.
const { accept } = await import('./eval/acceptance.mjs');
const { workDir } = await import('./eval/harness.mjs');
const { REPLACEMENT_RULE, afterTheEngineRan, failureOf, replaceable } = await import('./eval/round.mjs');
const { NAMES, NETWORK, TARGETS } = await import(`./eval/targets-${set}.mjs`);

const failing = listOf('--fail-start');
const lost = listOf('--lose').map((entry) => entry.split('='));
const continued = valueOf('--continue');
const allowed = listOf('--although-the-engine-ran');
const named = (name) => {
  const target = TARGETS.find((t) => t.name === name);
  if (!target) throw new Error(`${name} is not in the ${set} set (${TARGETS.map((t) => t.name).join(', ')})`);
  return target;
};
for (const name of failing) named(name).start = async () => { throw new Error(`rehearsal: the rig was told not to start ${name}`); };
let targets = [...TARGETS];
const substitutions = [];
const deviations = [];
const earlier = continued ? { file: path.resolve(continued), results: JSON.parse(readFileSync(path.resolve(continued), 'utf8')) } : null;
for (const [name, replacement] of lost) {
  if (!replacement) throw new Error(`--lose ${name}: name the application that replaces it, as ${name}=<other>`);
  named(name);
  named(replacement);
  targets = targets.filter((t) => t.name !== name);
  const entry = { lost: name, replaced_by: replacement, reserve_number: null, passed_over: [], rules_broken_after: [], rehearsal: true };
  // As in the round (scripts/eval/round.mjs, `planPass`): an application the engine failed on
  // is replaced only on the operator's word, and then as a deviation on the record.
  const row = earlier?.results.applications.find((application) => application.name === name);
  if (row && (row.error || !row.secrets) && !replaceable(row) && allowed.includes(name)) {
    entry.after_the_engine_ran = { ...failureOf(row), allowed_by_the_operator: true, because: afterTheEngineRan(row) };
    deviations.push({ rule: REPLACEMENT_RULE, because: `${name} was replaced by ${replacement} although ${entry.after_the_engine_ran.because}` });
  }
  substitutions.push(entry);
}
if (earlier) {
  const ran = new Set(earlier.results.applications.map((row) => row.name));
  targets = targets.filter((t) => !ran.has(t.name));
}

await accept({ round: 'rehearsal', targets, names: NAMES, network: NETWORK, substitutions, deviations, earlier, evidence: workDir('acceptance-rehearsal-kept'), rigMayDiffer: args.includes('--although-the-rig-changed') });
