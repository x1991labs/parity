#!/usr/bin/env node
// Acceptance round 2 (ENGINE_QUALITY.md §4 and §5): the last formal round. Six applications
// nobody working on the engine has run through Parity, and four reserves, selected and written
// down in tests/acceptance/round-2/SELECTION.md before any of them was started.
//
//   PARITY_TEST_DOCKER_DNS=1.1.1.1 node scripts/eval-acceptance-2.mjs > tests/acceptance/round-2/output-<revision>.txt
//
// THIS IS THE RUN THAT DECIDES, AND IT IS MADE ONCE, on a frozen engine revision. Running it
// exposes the applications: an application's first run is the measurement. Do not run it to
// try something out. To check that the applications start and are seeded, without Parity:
// scripts/eval/verify-targets.mjs --round 2. To try the rig itself, on applications that are
// already exposed: scripts/eval-acceptance-rehearsal.mjs.
//
// Before it starts anything it refuses to run when: the binary does not exist; the engine
// (crates/, Cargo.toml, Cargo.lock) or the rig (scripts/) has uncommitted changes; the binary
// says it was built from a commit whose engine sources are not this checkout's, or from
// modified sources; the binary names no commit and is older than the last engine commit; or
// results of round 2 already exist and `--continue` was not given.
//
// Options (the protocol's values are the defaults; do not change them for the round):
//
//   --repeats 20        identical comparisons per block
//   --faults 30         faults that must be APPLIED per application, 10 of them aimed at
//                       identifiers, references and times. The first 30 draws are the ones
//                       round 1's procedure makes; drawing goes on in the same seeded sequence
//                       until both numbers are reached, and stops at 120 draws whatever happened
//                       (scripts/eval/scoring.mjs; the cap is recorded in SELECTION.md)
//   --seed 7            the seed of the draws
//   --pause-ms 3000     the pause between the blocks of an application
//   --json out.json     a further copy of the results
//
// If an application is lost (ENGINE_QUALITY.md §4: "an application the rig could not set up is
// replaced by the next on a reserve list fixed in advance, and the replacement is recorded"):
//
//   --reserve umami                 umami is lost; it is replaced by the reserve that keeps
//                                   the most selection rules, the earliest such in the list
//                                   (scripts/eval/targets-acceptance-2.mjs, `substitute`). May
//                                   be given several times. A rule that no reserve can keep is
//                                   recorded in the results and printed as a PROTOCOL DEVIATION.
//   --reserve umami=flipt           the same, naming the reserve (recorded as the operator's choice)
//   --continue <results.json>       this pass completes an earlier one: it runs ONLY the
//                                   applications that have no row in that file (the reserves
//                                   just named), on the same engine and settings, and writes
//                                   one set of results with the earlier rows carried over as
//                                   they were and the lost application's row kept apart.
//                                   Nothing that already ran is run again.
//
//   An application found unable to run BEFORE the round (recorded in SELECTION.md):
//     node scripts/eval-acceptance-2.mjs --reserve <name> > output.txt
//   An application lost DURING the round, after the other five completed:
//     node scripts/eval-acceptance-2.mjs --reserve <name> --continue tests/acceptance/round-2/results-<revision>.json > output-2.txt
//
//   The rig itself stopped during the round (the machine went down, the process was killed):
//   the working directory holds what was finished and names the application that was being
//   run. That application was exposed and is not run again; it stays as a failure unless it is
//   replaced with --reserve. The pass below runs what was never started.
//     node scripts/eval-acceptance-2.mjs --continue ~/.cache/parity-bench/acceptance-2/results.json > output-2.txt
//
// `--only` exists in the harness and is refused here: a round is the six, in one pass.
//
// The results go to tests/acceptance/round-2/results-<revision>.json (never written over: a
// second pass gets `-2`), the first report of each block to tests/acceptance/round-2/reports/,
// and the tables to standard output: redirect it to a file and commit all three unmodified.
// They record the last engine commit, the sha256 of the binary and what `parity --version`
// prints. Beside the criteria they report what the owner asked for: rules proposed,
// regressions left masked or inconclusive, successful-path coverage, manual configuration, and
// for every criterion that is not met the capability that produced the failures.
// `node scripts/eval/rescore.mjs <results.json>` prints all of it again from the file alone.
//
// What is measured and how is in scripts/eval/acceptance.mjs and scripts/eval/scoring.mjs,
// which follow ENGINE_QUALITY.md; tests/acceptance/rig/ holds them to round 1's recorded figures.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
for (const [flag, value] of [['--repeats', '20'], ['--faults', '30']]) if (!args.includes(flag)) process.argv.push(flag, value);
if (args.includes('--only')) throw new Error('--only: a round is the six applications in one pass. To run the replacement of a lost application, use --reserve with --continue');
const valuesOf = (flag) => args.flatMap((arg, i) => (arg === flag ? String(args[i + 1] ?? '').split(',').filter(Boolean) : []));
const lost = valuesOf('--reserve');
const continued = valuesOf('--continue')[0] ?? null;

// Imported after the defaults are in place: the harness reads its options when it loads.
const { accept } = await import('./eval/acceptance.mjs');
const { planPass } = await import('./eval/round.mjs');
const { NAMES, NETWORK, rulesBroken, substitute } = await import('./eval/targets-acceptance-2.mjs');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const evidence = path.join(ROOT, 'tests/acceptance/round-2');
const earlier = continued ? { file: path.resolve(continued), results: JSON.parse(readFileSync(path.resolve(continued), 'utf8')) } : null;
const existing = existsSync(evidence) ? readdirSync(evidence).filter((name) => /^results-.*\.json$/.test(name)) : [];
// Which applications this pass runs, what was replaced and which selection rules that broke
// (scripts/eval/round.mjs). Decided, and refused if it must be, before anything is started.
const { targets, substitutions, deviations } = planPass({ lost, earlier: earlier?.results ?? null, existing, substitute, rulesBroken });
for (const entry of substitutions) console.error(`replaced: ${entry.lost} by ${entry.replaced_by} (reserve ${entry.reserve_number})`);
for (const deviation of deviations) console.error(`PROTOCOL DEVIATION: selection rule not kept: ${deviation.rule} (${deviation.because})`);

await accept({ round: 2, targets, names: NAMES, network: NETWORK, substitutions, deviations, earlier, evidence });
