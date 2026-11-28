#!/usr/bin/env node
// Third-party applications that are development examples: the engine has been changed in
// response to them, so they measure regressions, not general accuracy.
//
//   node scripts/eval-development.mjs [--repeats 8] [--faults 20] [--only directus-full,postgrest] [--json out.json]
//
// See scripts/eval-heldout.mjs for what is measured.
import { evaluate } from './eval/harness.mjs';
import { NAMES, NETWORK, TARGETS } from './eval/targets-development.mjs';

await evaluate({ set: 'development', targets: TARGETS, names: NAMES, network: NETWORK });
