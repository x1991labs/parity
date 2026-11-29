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
// sha256 and `parity --version` recorded; the report beside the criteria.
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
//   --lose a=b            `a` is lost and `b`, of the same set, replaces it
//   --continue <file>     this pass completes that earlier one: it runs only what has no row
//                         in it, on the same engine and settings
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
const { NAMES, NETWORK, TARGETS } = await import(`./eval/targets-${set}.mjs`);

const failing = listOf('--fail-start');
const lost = listOf('--lose').map((entry) => entry.split('='));
const continued = valueOf('--continue');
const named = (name) => {
  const target = TARGETS.find((t) => t.name === name);
  if (!target) throw new Error(`${name} is not in the ${set} set (${TARGETS.map((t) => t.name).join(', ')})`);
  return target;
};
for (const name of failing) named(name).start = async () => { throw new Error(`rehearsal: the rig was told not to start ${name}`); };
let targets = [...TARGETS];
const substitutions = [];
for (const [name, replacement] of lost) {
  if (!replacement) throw new Error(`--lose ${name}: name the application that replaces it, as ${name}=<other>`);
  named(name);
  named(replacement);
  targets = targets.filter((t) => t.name !== name);
  substitutions.push({ lost: name, replaced_by: replacement, reserve_number: null, passed_over: [], rules_broken_after: [], rehearsal: true });
}
const earlier = continued ? { file: path.resolve(continued), results: JSON.parse(readFileSync(path.resolve(continued), 'utf8')) } : null;
if (earlier) {
  const ran = new Set(earlier.results.applications.map((row) => row.name));
  targets = targets.filter((t) => !ran.has(t.name));
}

await accept({ round: 'rehearsal', targets, names: NAMES, network: NETWORK, substitutions, earlier, evidence: workDir('acceptance-rehearsal-kept') });
