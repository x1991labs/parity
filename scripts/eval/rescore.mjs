#!/usr/bin/env node
// Scores a saved results file again, from the file alone. Nothing is run: no Parity, no
// application, no container.
//
//   node scripts/eval/rescore.mjs tests/acceptance/round-2/results-<revision>.json [--round-1 tests/acceptance/round-1/results-303d750.json]
//
// It recomputes the criteria from the rows of the applications (./scoring.mjs) and, where the
// trials of a block of faults were kept, tallies them again; it says whether each agrees with
// what the file holds; and it prints the criteria and what the owner asked to see beside them
// (./reporting.mjs). Exit status 1 when the file does not agree with its own observations.
//
// Use it to read a round again, to check that a results file was not altered after the run,
// and to print the report beside the criteria if it could not be made during the run.
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { metCell, notMeasured, ownerItems, ownerLines } from './reporting.mjs';
import { criteriaOf, faultDraws, faultTally } from './scoring.mjs';

/** The criteria and tallies of `saved`, computed again, and where they differ from what it holds. */
export function rescore(saved) {
  const plain = (value) => JSON.parse(JSON.stringify(value));
  const criteria = criteriaOf(plain(saved.applications));
  const disagreements = [];
  if (!isDeepStrictEqual(plain(criteria), saved.criteria)) {
    for (const c of criteria) {
      const held = (saved.criteria ?? []).find((x) => x.id === c.id);
      if (!held || held.met !== c.met || held.detail !== c.detail) disagreements.push(`${c.id}: the file says ${held ? `${held.met ? 'met' : 'not met'} (${held.detail})` : 'nothing'}; its observations give ${c.met ? 'met' : 'not met'} (${c.detail})`);
    }
  }
  let blocks = 0;
  for (const a of saved.applications.filter((x) => !x.error)) {
    for (const [label, faults] of [['default', a.default?.faults], ['rules accepted', a.with_rules?.faults], ['planted', a.with_rules?.planted]]) {
      if (!faults?.trials) continue;
      blocks += 1;
      const again = plain(faultTally(faults.trials));
      const { trials, draws, not_detected: kept, ...figures } = faults;
      const { not_detected: recomputed, ...figuresAgain } = again;
      if (!isDeepStrictEqual(figuresAgain, plain(figures)) || !isDeepStrictEqual(recomputed, plain(kept.map(({ seen_as, no_report, ...miss }) => miss)))) disagreements.push(`${a.name}, faults (${label}): the figures in the file are not the tally of its trials`);
    }
  }
  // The draws of the default block are the seeded sequence, in order, from its first draw.
  let sequences = 0;
  for (const a of saved.applications.filter((x) => !x.error)) {
    const trials = a.default?.faults?.trials;
    if (!trials || !a.routes_drawn_from) continue;
    sequences += 1;
    const next = faultDraws(saved.seed, a.name, a.routes_drawn_from);
    const expected = trials.map(() => next());
    if (!isDeepStrictEqual(trials.map(({ route, kind, leaf }) => ({ route, kind, leaf })), expected)) disagreements.push(`${a.name}: the faults in the file are not the draws of seed ${saved.seed} over its routes`);
  }
  return { criteria, disagreements, blocks_tallied_again: blocks, draw_sequences_checked: sequences };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const file = args.find((arg) => !arg.startsWith('--') && args[args.indexOf(arg) - 1] !== '--round-1');
  if (!file) throw new Error('usage: node scripts/eval/rescore.mjs <results.json> [--round-1 <results of round 1>]');
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  const round1 = args.includes('--round-1') ? JSON.parse(readFileSync(args[args.indexOf('--round-1') + 1], 'utf8')) : null;
  const { criteria, disagreements, blocks_tallied_again: blocks, draw_sequences_checked: sequences } = rescore(saved);
  console.log(`Round ${saved.round}, scored again from ${file}`);
  console.log(`Engine: ${saved.engine?.version}; last engine commit ${saved.engine?.last_engine_commit}; binary sha256 ${saved.engine?.binary_sha256 ?? 'not recorded'}\n`);
  console.log('| Criterion | Met | Result |');
  console.log('|---|---|---|');
  // A criterion that had nothing to count is printed as not measured, as when the round ran.
  const unmeasured = notMeasured(saved.applications);
  for (const c of criteria) console.log(`| ${c.id} | ${metCell(c, unmeasured)} | ${c.detail} |`);
  for (const line of ownerLines(ownerItems({ ...saved, criteria }, round1), saved)) console.log(line);
  console.log('');
  if (disagreements.length === 0) console.log(`The file agrees with its own observations: ${criteria.length} criteria recomputed, ${blocks} blocks of faults tallied again from their trials, ${sequences} sequences of draws made again from the seed.`);
  else for (const line of disagreements) console.log(`DISAGREEMENT: ${line}`);
  process.exit(disagreements.length === 0 ? 0 : 1);
}
