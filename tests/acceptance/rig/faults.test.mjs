// The fault draws and their tally, held to round 1.
//
//   node --test tests/acceptance/rig/
//
// Round 2 draws on past the first 30 faults until 30 have been applied and 10 of them were
// aimed at identifiers, references and times, up to a fixed cap (ROUND2_PLAN.md, "Rig, not
// engine"). That is an extension of round 1's sequence and not another sequence: the tests
// below take round 1's own loop from the repository's history and require the same draws
// from it, and require the draws to reproduce what round 1 recorded.
//
// Nothing here runs Parity or starts an application.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FAULT_KINDS, IDENTITY_KINDS, rng } from '../../../scripts/eval/harness.mjs';
import { AIMED_EVERY, DRAW_CAP_FACTOR, drawAgain, faultDraws, faultRequirement, faultTally } from '../../../scripts/eval/scoring.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const ROUND_1_REVISION = '303d750';
const saved = JSON.parse(readFileSync(path.join(ROOT, 'tests/acceptance/round-1/results-303d750.json'), 'utf8'));
const completed = saved.applications.filter((a) => !a.error);
const clone = (value) => JSON.parse(JSON.stringify(value));
const take = (next, n) => Array.from({ length: n }, () => next());

function round1Program() {
  try {
    return execFileSync('git', ['show', `${ROUND_1_REVISION}:scripts/eval/acceptance.mjs`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}
/** The text between two markers of the round 1 program, the first included and the second not. */
function between(source, first, second) {
  const from = source.indexOf(first);
  const to = source.indexOf(second, from);
  assert.ok(from > 0 && to > from, `found in the round 1 program: ${first.trim()}`);
  return source.slice(from, to);
}

test('the requirement of the protocol: 30 applied, 10 of them aimed, at most 120 draws', () => {
  assert.equal(AIMED_EVERY, 3);
  assert.equal(DRAW_CAP_FACTOR, 4);
  assert.deepEqual(faultRequirement(30), { applied: 30, aimed: 10, cap: 120 });
  // The rehearsal's smaller numbers keep the proportions.
  assert.deepEqual(faultRequirement(9), { applied: 9, aimed: 3, cap: 36 });
  // Six applications at the requirement meet H1's volume: 150 injected, 50 aimed.
  assert.ok(6 * faultRequirement(30).applied >= 150 && 6 * faultRequirement(30).aimed >= 50);
});

test('the draws are the ones round 1 made, and the ones it would have made had it gone on', (t) => {
  const source = round1Program();
  if (!source) return t.skip(`revision ${ROUND_1_REVISION} is not in this clone's history`);
  // Round 1's loop, as it stands in the program that ran: it fills `draws`.
  const loop = between(source, "      const random = rng(SEED + createHash('sha256').update(target.name).digest()[0]);", '      row.default.faults = await inject(draws, before.everChanged);');
  const round1 = new Function('rng', 'createHash', 'SEED', 'FAULTS', 'IDENTITY_KINDS', 'FAULT_KINDS', 'target', 'routes', `${loop}\nreturn draws;`);
  const routeLists = [
    ['GET /a'],
    ['GET /a', 'GET /b', 'GET /c/1', 'POST /c'],
    Array.from({ length: 27 }, (_, i) => `GET /r/${String(i).padStart(2, '0')}`),
    Array.from({ length: 62 }, (_, i) => `GET /api/v1/things/${i}`).sort(),
  ];
  let compared = 0;
  for (const name of ['mailpit', 'grocy', 'unleash', 'ctfd', 'traccar', 'planka', 'jellyfin', 'komga', 'weaviate', 'influxdb', 'umami', 'linkding', 'shlink', 'healthchecks', 'flipt', 'rabbitmq']) {
    for (const seed of [7, 8, 1234]) for (const routes of routeLists) {
      const next = faultDraws(seed, name, routes);
      const ours = take(next, 120);
      // Exactly what round 1 drew: `--faults 30`.
      assert.deepEqual(ours.slice(0, 30), round1(rng, createHash, seed, 30, IDENTITY_KINDS, FAULT_KINDS, { name }, routes), `${name}, seed ${seed}, ${routes.length} routes: the first 30`);
      // And what its loop gives when it is simply allowed to run longer: an extension, not a re-roll.
      for (const faults of [24, 31, 45, 120]) assert.deepEqual(ours.slice(0, faults), round1(rng, createHash, seed, faults, IDENTITY_KINDS, FAULT_KINDS, { name }, routes), `${name}, seed ${seed}: the first ${faults}`);
      compared += 1;
    }
  }
  assert.equal(compared, 16 * 3 * 4);
  // No routes, no draws: as in round 1.
  assert.deepEqual(round1(rng, createHash, 7, 30, IDENTITY_KINDS, FAULT_KINDS, { name: 'x' }, []), []);
});

test('the draws are seeded: the same every time, and every third one is aimed', () => {
  const routes = ['GET /a', 'GET /b', 'GET /c'];
  const one = take(faultDraws(7, 'weaviate', routes), 120);
  assert.deepEqual(take(faultDraws(7, 'weaviate', routes), 120), one);
  assert.notDeepEqual(take(faultDraws(8, 'weaviate', routes), 120), one);
  for (const [i, draw] of one.entries()) {
    assert.equal(IDENTITY_KINDS.includes(draw.kind), i % 3 === 2, `draw ${i}`);
    assert.ok(FAULT_KINDS.includes(draw.kind) && routes.includes(draw.route) && Number.isInteger(draw.leaf) && draw.leaf >= 0 && draw.leaf < 1000);
  }
});

/** Every way of choosing `k` increasing positions among `n`. */
function* positions(n, k, from = 0, chosen = []) {
  if (chosen.length === k) { yield chosen; return; }
  for (let i = from; i <= n - (k - chosen.length); i++) yield* positions(n, k, i + 1, [...chosen, i]);
}
/**
 * In how many ways the routes round 1 names for an application can sit in its sorted list of
 * routes so that the faults it recorded as not detected come out of the draws, in order. The
 * list itself was not saved, only its length; the names of the routes are not needed, only
 * their places.
 */
function arrangementsThatFit(application, seed) {
  const recorded = application.default.faults.not_detected;
  const known = [...new Set(recorded.map((fault) => fault.route))].sort();
  const count = application.routes_answering_json;
  const places = Array.from({ length: count }, (_, i) => i);
  const draws = take(faultDraws(seed, application.name, places), 30);
  let fitting = 0;
  for (const chosen of positions(count, known.length)) {
    const place = new Map(known.map((route, i) => [route, chosen[i]]));
    let matched = 0;
    for (const draw of draws) if (matched < recorded.length && place.get(recorded[matched].route) === draw.route && recorded[matched].kind === draw.kind) matched += 1;
    if (matched === recorded.length) fitting += 1;
  }
  return fitting;
}

test('the draws reproduce the faults round 1 recorded as not detected, in the order it recorded them', () => {
  // Mailpit (11 recorded on 2 of 5 routes), Grocy (14 on 8 of 27), Planka (14 on 3 of 4). CTFd
  // and Traccar detected everything, so they recorded none to compare with.
  for (const name of ['mailpit', 'grocy', 'planka']) {
    const application = completed.find((a) => a.name === name);
    assert.equal(arrangementsThatFit(application, saved.seed), 1, `${name}: one arrangement of its routes gives the recorded faults`);
    // With another seed nothing fits: the agreement is not an accident.
    for (const other of [saved.seed + 1, saved.seed + 2]) assert.equal(arrangementsThatFit(application, other), 0, `${name}, seed ${other}`);
  }
});

const trial = (kind, applied, flags = {}) => ({ route: 'GET /a', kind, leaf: 1, field: undefined, applied, detected: false, masked: false, inconclusive: false, stopped: false, ...flags });

test('drawing goes on until 30 are applied and 10 of them aimed, and stops at the cap', () => {
  const { applied: required, cap } = faultRequirement(30);
  // Nothing has been drawn: draw.
  assert.equal(drawAgain([], required, cap), true);
  // Round 1's shape: 30 drawn, 23 applied, 4 of them aimed. Round 1 stopped here; round 2 goes on.
  const round1 = [...Array.from({ length: 19 }, () => trial('drop_field', 1)), ...Array.from({ length: 4 }, () => trial('shift_time', 1)), ...Array.from({ length: 7 }, () => trial('swap_reference', 0))];
  assert.equal(round1.length, 30);
  assert.equal(drawAgain(round1, required, cap), true);
  // 30 applied but only 9 aimed: go on. 10 aimed: stop.
  const nine = [...Array.from({ length: 21 }, () => trial('value_change', 1)), ...Array.from({ length: 9 }, () => trial('fresh_identifier', 1)), ...Array.from({ length: 12 }, () => trial('shift_time', 0))];
  assert.equal(drawAgain(nine, required, cap), true);
  assert.equal(drawAgain([...nine, trial('shift_time', 1)], required, cap), false);
  // 10 aimed but only 29 applied: go on.
  const short = [...Array.from({ length: 19 }, () => trial('value_change', 1)), ...Array.from({ length: 10 }, () => trial('fresh_identifier', 1))];
  assert.equal(drawAgain(short, required, cap), true);
  assert.equal(drawAgain([...short, trial('null_field', 1)], required, cap), false);
  // A fault that was drawn and had nothing to act on is not an applied fault, however many there are.
  const nothing = Array.from({ length: cap - 1 }, () => trial('array_truncate', 0));
  assert.equal(drawAgain(nothing, required, cap), true);
  assert.equal(drawAgain([...nothing, trial('array_truncate', 0)], required, cap), false, 'the cap ends it');
  // The first 30 are always drawn, whatever they do.
  for (let n = 0; n < 30; n++) assert.equal(drawAgain(Array.from({ length: n }, () => trial(n % 3 === 2 ? 'shift_time' : 'drop_field', 1)), required, cap), true, `after ${n}`);
});

test('a simulated application: the sequence is consumed in order and every draw is counted', () => {
  // An application on which aimed faults find something to act on in half of the answers.
  const routes = ['GET /a', 'GET /b', 'GET /c', 'GET /d'];
  const { applied: required, aimed, cap } = faultRequirement(30);
  const next = faultDraws(7, 'simulated', routes);
  const reference = take(faultDraws(7, 'simulated', routes), cap);
  const trials = [];
  while (drawAgain(trials, required, cap)) {
    const fault = next();
    const acts = IDENTITY_KINDS.includes(fault.kind) ? ['GET /a', 'GET /b'].includes(fault.route) : fault.route !== 'GET /d';
    trials.push({ ...fault, field: undefined, applied: acts ? 1 : 0, detected: acts, masked: false, inconclusive: false, stopped: false });
  }
  assert.ok(trials.length > 30 && trials.length <= cap);
  assert.deepEqual(trials.map(({ route, kind, leaf }) => ({ route, kind, leaf })), reference.slice(0, trials.length));
  const tally = faultTally(trials);
  assert.equal(tally.drawn, trials.length);
  assert.equal(tally.injected + tally.not_applicable, tally.drawn, 'a draw that had nothing to act on is still reported');
  assert.ok(tally.injected >= required && tally.aimed_at_identifiers_and_times.injected >= aimed);
  // It stopped at the first draw that met both minimums, not later.
  assert.equal(drawAgain(trials.slice(0, -1), required, cap), true);
});

test('the tally classifies a fault once: detected, else inconclusive, else masked, else concealed', () => {
  const tally = faultTally([
    trial('drop_field', 1, { detected: true, inconclusive: true, masked: true }),
    trial('drop_field', 1, { inconclusive: true, masked: true }),
    trial('shift_time', 1, { masked: true }),
    trial('swap_reference', 1),
    trial('fresh_identifier', 0, { detected: true }),
    { ...trial('null_field', 1), planted: 'clock $.a' },
  ]);
  assert.deepEqual(clone(tally), {
    injected: 5, detected: 1, inconclusive: 1, masked: 1, concealed: 2,
    drawn: 6, not_applicable: 1, routes: 1,
    aimed_at_identifiers_and_times: { injected: 2, detected: 0, inconclusive: 0, masked: 1, concealed: 1 },
    planted_at_rules: { injected: 1, detected: 0, inconclusive: 0, masked: 0, concealed: 1 },
    not_detected: [
      { route: 'GET /a', kind: 'drop_field', outcome: 'inconclusive' },
      { route: 'GET /a', kind: 'shift_time', outcome: 'masked' },
      { route: 'GET /a', kind: 'swap_reference', outcome: 'concealed' },
      { route: 'GET /a', kind: 'null_field', outcome: 'concealed', planted: 'clock $.a' },
    ],
  });
});

/** Trials that would give a saved tally: the not-detected ones as recorded, the rest made up to the counts. */
function trialsBehind(faults) {
  const trials = [];
  const flags = { detected: false, masked: false, inconclusive: false, stopped: false };
  for (const miss of faults.not_detected) trials.push({ route: miss.route, kind: miss.kind, leaf: 0, field: miss.field, applied: 1, ...flags, inconclusive: miss.outcome === 'inconclusive', masked: miss.outcome === 'masked', planted: miss.planted });
  // Detected faults were not recorded one by one: their kinds follow from the sub-tallies, and
  // their routes are named so that the number of distinct routes comes out.
  const routesNeeded = faults.routes - new Set(faults.not_detected.map((miss) => miss.route)).size;
  for (let i = 0; i < faults.detected; i++) {
    trials.push({ route: i < routesNeeded ? `GET /detected/${i}` : faults.not_detected[0]?.route ?? 'GET /detected/0', kind: i < faults.aimed_at_identifiers_and_times.detected ? 'swap_reference' : 'drop_field', leaf: 0, field: '$.x', applied: 1, ...flags, detected: true, planted: i < faults.planted_at_rules.detected ? 'rule' : undefined });
  }
  for (let i = 0; i < faults.not_applicable; i++) trials.push({ route: 'GET /nothing', kind: 'array_truncate', leaf: 0, field: undefined, applied: 0, ...flags });
  return trials;
}

test('the tally gives round 1 its recorded figures back, block by block', () => {
  let blocks = 0;
  for (const application of completed) {
    for (const faults of [application.default.faults, application.with_rules.faults, application.with_rules.planted]) {
      assert.deepEqual(clone(faultTally(trialsBehind(faults))), faults, `${application.name}`);
      blocks += 1;
    }
  }
  assert.equal(blocks, 15);
  // And the figures the criteria rest on: 116 injected and 25 aimed by default, 4 and 17 concealed after the rules.
  const sum = (pick) => completed.reduce((n, a) => n + pick(a), 0);
  assert.equal(sum((a) => faultTally(trialsBehind(a.default.faults)).injected), 116);
  assert.equal(sum((a) => faultTally(trialsBehind(a.default.faults)).aimed_at_identifiers_and_times.injected), 25);
  assert.equal(sum((a) => faultTally(trialsBehind(a.with_rules.faults)).concealed), 4);
  assert.equal(sum((a) => faultTally(trialsBehind(a.with_rules.planted)).concealed), 17);
});

test('the tally computes what the round 1 program computed, on any trials', (t) => {
  const source = round1Program();
  if (!source) return t.skip(`revision ${ROUND_1_REVISION} is not in this clone's history`);
  // The end of round 1's `inject`: from the trials to the figures.
  const tail = between(source, '        const applied = trials.filter((t) => t.applied > 0);', '      // ── 1. Default configuration ──');
  const round1 = new Function('trials', 'IDENTITY_KINDS', tail.replace(/\n {6}\};\s*$/, '\n'));
  let state = 99;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  for (let i = 0; i < 300; i++) {
    const trials = Array.from({ length: Math.floor(random() * 60) }, () => ({
      route: `GET /r/${Math.floor(random() * 5)}`,
      kind: FAULT_KINDS[Math.floor(random() * FAULT_KINDS.length)],
      leaf: Math.floor(random() * 1000),
      field: random() < 0.5 ? '$.a' : undefined,
      applied: random() < 0.75 ? 1 + Math.floor(random() * 3) : 0,
      detected: random() < 0.5,
      masked: random() < 0.3,
      inconclusive: random() < 0.3,
      stopped: random() < 0.05,
      ...(random() < 0.2 ? { planted: 'clock $.a' } : {}),
    }));
    assert.deepEqual(clone(faultTally(trials)), clone(round1(trials, IDENTITY_KINDS)), `trials ${i}`);
  }
});
