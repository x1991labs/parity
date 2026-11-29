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
// modified sources; the binary names no commit and is older than the last engine commit;
// results of round 2 already exist, or the working directory of round 2
// (~/.cache/parity-bench/acceptance-2/) holds a pass that was stopped, and `--continue` does
// not name them; an application is to be replaced that the engine failed on; or an
// application compared with writes has no state.reset configuration (ENGINE_QUALITY.md §10:
// the identical runs are made from an equivalent state, restored by Parity itself).
//
// IF THE ROUND WAS STOPPED PART-WAY (the process killed, the machine down, the disk full): do
// not type the command above again. It is refused, because it would run again applications
// that have already been run. Continue the pass that was stopped, as shown further down.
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
//   --reserve umami=flipt           the same, naming the reserve (recorded as the operator's
//                                   choice, and printed as a PROTOCOL DEVIATION when it is
//                                   not the reserve the rule above gives)
//   --continue <results.json>       this pass completes an earlier one: it runs ONLY the
//                                   applications that have no row in that file (the reserves
//                                   just named), on the same engine and settings, and writes
//                                   one set of results with the earlier rows carried over as
//                                   they were and the lost application's row kept apart.
//                                   Nothing that already ran is run again.
//   --although-the-rig-changed      A pass that continues an earlier one is refused when the
//                                   rig (scripts/eval/, this file) is not the revision that
//                                   earlier pass ran on: its rows would be scored by a rig
//                                   that did not measure them. With this option it runs all
//                                   the same; the two revisions and the files that differ are
//                                   recorded in the results and printed.
//   --although-the-engine-ran umami  A reserve replaces an application THE RIG COULD NOT SET
//                                   UP: one that never started, or on which a step of the
//                                   rig's own failed (its row says which step failed and
//                                   whose it was). An application the engine failed on (no
//                                   report, a crash, a run the operator had to stop) is a
//                                   result: it stays among the six as a failure, what it had
//                                   recorded is printed, and `--reserve` for it is refused.
//                                   This option, naming it, replaces it all the same; the
//                                   replacement is then recorded in the results and printed
//                                   as a PROTOCOL DEVIATION. It is the owner's decision.
//
//   An application found unable to run BEFORE the round (recorded in SELECTION.md):
//     node scripts/eval-acceptance-2.mjs --reserve <name> > output.txt
//   An application lost DURING the round, after the other five completed:
//     node scripts/eval-acceptance-2.mjs --reserve <name> --continue tests/acceptance/round-2/results-<revision>.json > output-2.txt
//
//   The rig itself stopped during the round (the machine went down, the process was killed):
//   the working directory holds what was finished and names the application that was being
//   run, with the step it had reached and how often the engine had been run on it. That
//   application is not run again; it stays as a failure unless it is replaced with --reserve
//   (which needs --although-the-engine-ran if the engine had run on it). The pass below runs
//   what was never started; the working directory of the stopped pass is set aside beside it,
//   never deleted, and the new results name the file they continue and its checksum.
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
// for every criterion that is not met the capability that produced the failures. They also
// report what no criterion counts and must not go unseen: what an application that failed or
// was replaced had recorded before that; every comparison in which the engine wrote no report;
// for each application and side, what the rig's proxy did with Parity's requests besides
// passing them on (requests sent again, requests the application did not answer, by route);
// every criterion that was NOT MEASURED, wholly or on one application (it is printed as that
// in the table, never as met); the state.reset configuration of each application, counted in
// its hand-written lines; and the state-drift experiment (ENGINE_QUALITY.md §10): the
// identical runs once more with nothing restored, reported beside H4 and counted by none.
// `node scripts/eval/rescore.mjs <results.json>` prints all of it again from the file alone.
//
// What is measured and how is in scripts/eval/acceptance.mjs and scripts/eval/scoring.mjs,
// which follow ENGINE_QUALITY.md; tests/acceptance/rig/ holds them to round 1's recorded figures.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
for (const [flag, value] of [['--repeats', '20'], ['--faults', '30']]) if (!args.includes(flag)) process.argv.push(flag, value);
if (args.includes('--only')) throw new Error('--only: a round is the six applications in one pass. To run the replacement of a lost application, use --reserve with --continue');
const valuesOf = (flag) => args.flatMap((arg, i) => (arg === flag ? String(args[i + 1] ?? '').split(',').filter(Boolean) : []));
const lost = valuesOf('--reserve');
const allowed = valuesOf('--although-the-engine-ran');
const continued = valuesOf('--continue')[0] ?? null;

// Imported after the defaults are in place: the harness reads its options when it loads.
const { accept } = await import('./eval/acceptance.mjs');
const { deviationLine, planPass } = await import('./eval/round.mjs');
const { NAMES, NETWORK, rulesBroken, substitute } = await import('./eval/targets-acceptance-2.mjs');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const evidence = path.join(ROOT, 'tests/acceptance/round-2');
const earlier = continued ? { file: path.resolve(continued), results: JSON.parse(readFileSync(path.resolve(continued), 'utf8')) } : null;
const existing = existsSync(evidence) ? readdirSync(evidence).filter((name) => /^results-.*\.json$/.test(name)) : [];
// Where the acceptance program keeps its working files for round 2 (scripts/eval/harness.mjs, `workDir`).
const working = path.join(process.env.PARITY_BENCH_DIR || path.join(homedir(), '.cache/parity-bench'), 'acceptance-2', 'results.json');
// Which applications this pass runs, what was replaced and which rules that broke
// (scripts/eval/round.mjs). Decided, and refused if it must be, before anything is started.
const { targets, substitutions, deviations } = planPass({ lost, earlier: earlier?.results ?? null, existing, substitute, rulesBroken, working, allowed });
for (const entry of substitutions) console.error(`replaced: ${entry.lost} by ${entry.replaced_by} (reserve ${entry.reserve_number})`);
for (const deviation of deviations) console.error(deviationLine(deviation));

await accept({ round: 2, targets, names: NAMES, network: NETWORK, substitutions, deviations, earlier, evidence, rigMayDiffer: args.includes('--although-the-rig-changed') });
