#!/usr/bin/env node
// A rehearsal of the acceptance protocol on applications that are ALREADY exposed (the
// development set). It exists to find faults in the rig before the round that counts, so that
// a rig failure does not burn a fresh application. Its results are not acceptance results.
//
//   node scripts/eval-acceptance-rehearsal.mjs --only postgrest,vikunja [--repeats 3] [--faults 9]
const { accept } = await import('./eval/acceptance.mjs');
const { NAMES, NETWORK, TARGETS } = await import('./eval/targets-development.mjs');

await accept({ round: 'rehearsal', targets: TARGETS, names: NAMES, network: NETWORK });
