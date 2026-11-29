#!/usr/bin/env node
// A REGRESSION CHECK. NOT AN ACCEPTANCE ROUND, AND NOT VALIDATION OF ANYTHING.
//
// Round 1's applications run again under the amended protocol of ENGINE_QUALITY.md §10 (the
// owner, 29 November 2026: "Where possible, rerun the exposed Round 1 cases under the amended
// protocol for a fair comparison"): with each application's state.reset in its project, so
// that Parity returns both environments to their starting state before every comparison; its
// configuration counted as written by hand; and the state-drift experiment beside H4.
//
//   PARITY_TEST_DOCKER_DNS=1.1.1.1 node scripts/eval-acceptance-1-regression.mjs > tests/acceptance/round-1-regression/regression-check-output-<revision>.txt
//
// These applications are EXPOSED: the engine was developed with round 1's reports open. What
// this prints says whether something that was seen in round 1 is still seen, and what the
// amended protocol does to the figures. It says nothing about applications the engine has
// not met, and its criteria table decides nothing.
//
// ROUND 1'S RESULTS ARE NOT TOUCHED. Everything this writes goes to a directory of its own,
// tests/acceptance/round-1-regression/, under names that begin with `regression-check-`:
// `regression-check-results-<revision>.json`, the first reports of each block and of the
// state-drift experiment under `reports/regression-check-<application>-….json.gz`, and
// `regression-check-beside-round-1-<revision>.json`, which sets each application beside what
// round 1 recorded of it (tests/acceptance/round-1/results-303d750.json, read and never
// written). Nothing is written over: a second check on the same revision gets `-2`.
//
// It runs the five applications round 1 completed (mailpit, grocy, ctfd, traccar, planka) and
// Unleash, which round 1 lost when the application limited the rig's own requests. Unleash's
// requests of the rig now wait and are asked again (scripts/eval/rig.mjs); if it is lost
// again its row says so, and the other five stand.
//
//   --only mailpit,planka   which of the six (each start pulls its image; on a machine with
//                           little disk, one at a time)
//   --repeats 20 --faults 30 --seed 7 --pause-ms 3000 --json out.json   as in a round
//
// Before the engine is run on them, check the applications and their resets without it:
//
//   PARITY_TEST_DOCKER_DNS=1.1.1.1 node scripts/eval/verify-targets.mjs --round 1-regression --pull-missing --reads --reset
//
// A target that has neither a state.reset nor a recorded reason for needing none is refused
// before anything is started, as in round 2 (scripts/eval/acceptance.mjs).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
for (const [flag, value] of [['--repeats', '20'], ['--faults', '30']]) if (!args.includes(flag)) process.argv.push(flag, value);
const only = args.includes('--only') ? String(args[args.indexOf('--only') + 1] ?? '').split(',').filter(Boolean) : [];

// Imported after the defaults are in place: the harness reads its options when it loads.
const { accept } = await import('./eval/acceptance.mjs');
const { besideTheRound, besideTheRoundLines } = await import('./eval/reporting.mjs');
const { fresh } = await import('./eval/round.mjs');
const { EXPOSED, LOST, NAMES, NETWORK, TARGETS } = await import('./eval/targets-acceptance-1-regression.mjs');

const allowed = [...EXPOSED, ...LOST];
for (const name of only) if (!allowed.includes(name)) throw new Error(`--only ${name}: the regression check runs round 1's applications and no other (${allowed.join(', ')}). Never an application of tests/acceptance/round-2/SELECTION.md`);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const evidence = path.join(ROOT, 'tests/acceptance/round-1-regression');
const PREFIX = 'regression-check-';
const TITLE = 'REGRESSION CHECK on the applications of acceptance round 1, under the amended protocol (ENGINE_QUALITY.md §10). The applications are exposed: this is not an acceptance round and validates nothing. Round 1\'s own results are in tests/acceptance/round-1/ and are not altered.';

const out = await accept({ round: '1-regression', targets: TARGETS.filter((target) => allowed.includes(target.name)), names: NAMES, network: NETWORK, evidence, amended: true, title: TITLE, prefix: PREFIX });

// Each application beside what round 1 recorded of it. Round 1's file is read, never written.
const round1 = JSON.parse(readFileSync(path.join(ROOT, 'tests/acceptance/round-1/results-303d750.json'), 'utf8'));
const beside = besideTheRound(out, round1);
mkdirSync(evidence, { recursive: true });
const kept = fresh(path.join(evidence, `${PREFIX}beside-round-1-${out.engine.revision.slice(0, 7)}.json`));
writeFileSync(kept, `${JSON.stringify({ what: TITLE, round_1: { file: 'tests/acceptance/round-1/results-303d750.json', engine: round1.engine }, this_check: { engine: out.engine, repeats: out.repeats, fault_draws: out.fault_draws, seed: out.seed }, applications: beside }, null, 2)}\n`);
for (const line of besideTheRoundLines(beside)) console.log(line);
console.log(`\n${TITLE}`);
console.error(`Beside round 1: ${kept}`);
