#!/usr/bin/env node
// Acceptance round 1 (ENGINE_QUALITY.md §4): six applications nobody working on the engine has
// run through Parity, selected and written down in tests/acceptance/round-1/SELECTION.md before
// any of them was started.
//
//   PARITY_TEST_DOCKER_DNS=1.1.1.1 node scripts/eval-acceptance.mjs [--repeats 20] [--faults 30] [--seed 7] [--only mailpit,grocy,unleash,ctfd,traccar,planka] [--json out.json]
//
// This is the run that decides, and it is made once, on a frozen engine revision. Running it
// exposes the applications: do not run it to try something out. To check that the applications
// still start and are seeded, without Parity, use scripts/eval/verify-targets.mjs.
//
// The protocol asks for 20 identical comparisons and at least 30 faults per application, so
// those are the defaults here (the harness's own are 10 and 24).
//
// What is measured and how is described in scripts/eval-heldout.mjs and scripts/eval/harness.mjs.
// The targets also carry what the criteria of ENGINE_QUALITY.md §3 and §7 need beyond that
// (wrong credentials, public routes, the secrets in use); see the head of
// scripts/eval/targets-acceptance-1.mjs.
for (const [flag, value] of [['--repeats', '20'], ['--faults', '30']]) if (!process.argv.includes(flag)) process.argv.push(flag, value);
// Imported after the defaults are in place: the harness reads its options when it loads.
const { evaluate } = await import('./eval/harness.mjs');
const { NAMES, NETWORK, TARGETS } = await import('./eval/targets-acceptance-1.mjs');

await evaluate({ set: 'acceptance-1', targets: TARGETS, names: NAMES, network: NETWORK });
