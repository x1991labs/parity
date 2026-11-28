#!/usr/bin/env node
// Held-out evaluation: third-party APIs that are NOT used to develop the engine.
//
//   node scripts/eval-heldout.mjs [--repeats 10] [--faults 24] [--seed 7] [--only mealie,vikunja,gotify,meilisearch] [--json out.json]
//
// The rule that makes this worth anything: these applications are run, measured and
// reported. The engine is not changed because of what they show in the same piece of work.
// When a finding here is fixed later, that application has become a development example
// and must be replaced here by one nobody has tuned against. The list of what has been
// retired is at the bottom of this file.
//
// For each application, two identical copies run in local containers. A small proxy stands in
// front of each (the candidate's can alter responses). Then, as a new user would:
//
//   1. `parity init` against the two addresses; whatever it does not find is done by hand and
//      counted (commands, lines written).
//   2. Identical versions are compared `--repeats` times: how often is a change reported that
//      is not there, how much is actually exercised, how long does it take.
//   3. Faults are injected one at a time into the candidate's answers, on endpoints and
//      fields chosen by a seeded random draw from what the identical run touched, and each
//      is either reported by Parity or missed.
//
// Faults are generic and know nothing about the engine: a dropped member, a changed type, a
// value changed, a member set to null, a list shortened, a status changed. Every third fault is
// aimed at what identity resolution and time normalisation could conceal: an identifier
// swapped for another from the same answer, an identifier replaced by one that exists nowhere,
// a past time moved by three days. Each fault ends as detected (reported as a change),
// inconclusive (not reported as a change, and a scenario said it could not tell) or concealed
// (every scenario that made the request called it unchanged).
//
// Also measured: how much of the fullest description `init` found; what identity resolution
// paired, against pairs the rig establishes itself from keys it knows; wall-clock time and
// peak memory of a run; and why scenarios were inconclusive.
//
// What this does not measure: faults in endpoints Parity never reached (reported separately,
// as coverage), behaviour that only a stateful sequence shows, and anything about a real
// customer's API. Four applications are four data points.
import { evaluate } from './eval/harness.mjs';
import { NAMES, NETWORK, TARGETS } from './eval/targets-heldout.mjs';

await evaluate({ set: 'heldout', targets: TARGETS, names: NAMES, network: NETWORK });
