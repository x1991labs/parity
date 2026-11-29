// The scoring of an acceptance round, held to what round 1 recorded.
//
//   node --test tests/acceptance/rig/
//
// Nothing here runs Parity or starts an application. The raw observations of round 1
// (tests/acceptance/round-1/results-303d750.json) are fed through the scoring code, and the
// criteria that come out must be the ones that were committed with them and that
// ENGINE_QUALITY.md §8 reports. A change to the rig that moves a threshold, a denominator or
// a count fails here.
//
// The scoring code is also compared with itself as it was when round 1 ran: the criteria block
// of scripts/eval/acceptance.mjs at revision 303d750 is taken from the repository's history
// and evaluated on the same observations, and on several hundred altered copies of them, and
// must give the same criteria every time.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { criteriaOf } from '../../../scripts/eval/scoring.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const ROUND_1_REVISION = '303d750';
const saved = JSON.parse(readFileSync(path.join(ROOT, 'tests/acceptance/round-1/results-303d750.json'), 'utf8'));
const clone = (value) => JSON.parse(JSON.stringify(value));
const criterion = (criteria, id) => criteria.find((c) => c.id === id);

test('round 1 was scored by the revision this test compares against', () => {
  assert.equal(saved.round, 1);
  assert.equal(saved.engine.revision.slice(0, 7), ROUND_1_REVISION);
  assert.equal(saved.applications.length, 6);
  assert.deepEqual(saved.applications.filter((a) => a.error).map((a) => a.name), ['unleash']);
});

test('the scoring code gives exactly the criteria committed with round 1', () => {
  assert.deepEqual(criteriaOf(clone(saved.applications)), saved.criteria);
});

test('the criteria are the outcomes recorded in ENGINE_QUALITY.md §8', () => {
  const criteria = criteriaOf(clone(saved.applications));
  assert.deepEqual(criteria.map((c) => [c.id, c.met]), [
    ['H1', false], ['H2', true], ['H3', true], ['H4', true], ['H5', true], ['H6', false],
    ['S1', false], ['S2', false], ['S3', false], ['S4', false], ['S5', false], ['S6', true],
  ]);
  const detail = (id) => criterion(criteria, id).detail;
  // H1: 0 of 116 by default, 4 of 116 after the rules, 17 of 68 planted; volume 116 of 150, 25 of 50.
  assert.equal(detail('H1'), 'concealed: 0 of 116 (default), 4 of 116 (rules accepted), 17 of 68 (planted at rules). Required volume: 116 of 150 injected, 25 of 50 aimed at identifiers and times');
  assert.equal(detail('H2'), '0 scenarios unchanged on success against a stand-in candidate, of 1638 run');
  assert.equal(detail('H3'), "0 applied pairs contradict the rig's own pairing; 3 applied pairs could be judged, of 51 pairs the rig knows");
  assert.equal(detail('H4'), '0 scenarios whose outcome differed between identical runs (1 more alternated only with "inconclusive: varies")');
  assert.equal(detail('H5'), '0 occurrences of 16 credentials in 64 outputs');
  // H6: 5 of 9 stopped; 0 of 200 runs with working credentials stopped.
  assert.equal(detail('H6'), '5 of 9 runs with rejected credentials stopped within 6 requests; 0 of 200 runs with working credentials stopped');
  assert.match(detail('S1'), /^met on 1 of 6 applications\. mailpit: 11 of 68 changed \(16\.2%\), 10 with a proposal; grocy: 44 of 282 changed \(15\.6%\), 0 with a proposal; ctfd: 5 of 446 changed \(1\.1%\), 2 with a proposal; traccar: 0 of 12 changed \(0\.0%\), 0 with a proposal; planka: 6 of 11 changed \(54\.5%\), 0 with a proposal$/);
  assert.match(detail('S2'), /^met on 1 of 6 applications\. mailpit: 20 of 20 runs; grocy: 20 of 20 runs; ctfd: 20 of 20 runs; traccar: 0 of 20 runs; planka: 20 of 20 runs$/);
  // S3: §8 counts two applications at 90% or more (CTFd, Traccar); neither reached the minimum
  // of 25 injected faults that §7 sets, so the scoring code counts none. Not met either way.
  assert.match(detail('S3'), /^met on 0 of 6 applications\. mailpit: 12 of 23 detected \(52\.2%\); grocy: 10 of 24 detected \(41\.7%\); ctfd: 22 of 22 detected \(100\.0%\); traccar: 23 of 23 detected \(100\.0%\); planka: 10 of 24 detected \(41\.7%\)$/);
  assert.match(detail('S4'), /^met on 4 of 6 applications\. mailpit: 4 of 17 read operations; grocy: 21 of 41 read operations; ctfd: 48 of 74 read operations; traccar: no description served; planka: no description served$/);
  assert.match(detail('S5'), /^met on 4 of 6 applications\. mailpit: 3 commands, 4 lines; grocy: 3 commands, 4 lines; ctfd: 2 commands, 5 lines; traccar: 3 commands, 14 lines; planka: 3 commands, 13 lines$/);
  assert.match(detail('S6'), /^met on 5 of 6 applications\. mailpit: 0\.05 s, 17\.2 MB; grocy: 3\.26 s, 23\.4 MB; ctfd: 2\.62 s, 27\.8 MB; traccar: 0\.1 s, 13 MB; planka: 0\.17 s, 13\.8 MB$/);
});

test('the thresholds are where ENGINE_QUALITY.md §3 and §7 put them', () => {
  const apps = () => clone(saved.applications);
  const met = (applications, id) => criterion(criteriaOf(applications), id).met;
  const ok = (applications) => applications.filter((a) => !a.error);

  // H1: zero concealed in each of the three counts, and 150 injected with 50 aimed.
  const clean = apps();
  for (const a of ok(clean)) { a.with_rules.faults.concealed = 0; a.with_rules.planted.concealed = 0; }
  assert.equal(met(clean, 'H1'), false, 'no concealment, but 116 of 150 injected: still not met');
  ok(clean)[0].default.faults.injected += 34;
  assert.equal(met(clean, 'H1'), false, '150 injected, but 25 of 50 aimed: still not met');
  ok(clean)[0].default.faults.aimed_at_identifiers_and_times.injected += 24;
  assert.equal(met(clean, 'H1'), false, '49 of 50 aimed');
  ok(clean)[0].default.faults.aimed_at_identifiers_and_times.injected += 1;
  assert.equal(met(clean, 'H1'), true, '150 injected, 50 aimed, none concealed');
  ok(clean)[0].default.faults.injected -= 1;
  assert.equal(met(clean, 'H1'), false, '149 of 150 injected');
  ok(clean)[0].default.faults.injected += 1;
  for (const where of [(a) => a.default.faults, (a) => a.with_rules.faults, (a) => a.with_rules.planted]) {
    const one = clone(clean);
    where(ok(one)[2]).concealed = 1;
    assert.equal(met(one, 'H1'), false, 'one concealed fault anywhere fails H1');
  }

  // H2 to H5: one occurrence fails.
  for (const [id, spoil] of [
    ['H2', (a) => { a.stand_in.html.unchanged_on_success = 1; }],
    ['H3', (a) => { a.with_rules.identity = { known_pairs: 1, mappings: 1, paired_correctly: 0, paired_wrongly: 1, beyond_what_the_rig_knows: 0 }; }],
    ['H4', (a) => { a.with_rules.unstable = 1; }],
    ['H5', (a) => { a.secrets.leaks.push({ where: 'report --format json', secret: 0 }); }],
  ]) {
    const one = apps();
    assert.equal(met(one, id), true);
    spoil(ok(one)[1]);
    assert.equal(met(one, id), false, `${id}: one occurrence`);
  }

  // H6: every run with rejected credentials stopped within 6 requests, and no run with working ones.
  const h6 = apps();
  for (const a of ok(h6)) for (const w of a.credentials?.wrong ?? []) { w.stopped = true; w.requests = 6; }
  assert.equal(met(h6, 'H6'), true);
  ok(h6)[0].credentials.wrong[0].requests = 7;
  assert.equal(met(h6, 'H6'), false, 'stopped after 7 requests is not within 6');
  ok(h6)[0].credentials.wrong[0].requests = 6;
  // A stopped run that does not say how many requests it made is not within 6.
  for (const unknown of [null, undefined]) {
    ok(h6)[0].credentials.wrong[0].requests = unknown;
    assert.equal(met(h6, 'H6'), false, `a stopped run with ${unknown} requests recorded`);
  }
  ok(h6)[0].credentials.wrong[0].requests = 6;
  assert.equal(met(h6, 'H6'), true);
  ok(h6)[0].credentials.working_runs_stopped = 1;
  assert.equal(met(h6, 'H6'), false, 'a run with working credentials stopped');

  // Soft criteria: five applications of the round.
  const soft = apps();
  for (const a of ok(soft)) { a.with_rules.runs_reporting_a_change = 0; }
  assert.equal(met(soft, 'S2'), true, 'five applications without a change after the rules');
  ok(soft)[0].with_rules.runs_reporting_a_change = 1;
  assert.equal(met(soft, 'S2'), false, 'four of six is not five');

  // S1: at most 2.0% of the scenarios, and every one of them with a proposal.
  const s1 = (changed, total, proposed) => {
    const one = apps();
    for (const a of ok(one)) Object.assign(a.default, { scenarios_changed_in_any_run: changed, scenarios: total, of_which_carry_a_proposal: proposed });
    return met(one, 'S1');
  };
  assert.equal(s1(2, 100, 2), true);
  assert.equal(s1(3, 100, 3), false);
  assert.equal(s1(20, 1000, 20), true);
  assert.equal(s1(21, 1000, 21), false);
  assert.equal(s1(2, 100, 1), false);
  // Counted over every generated scenario (§7, amendment 2, and the table of soft thresholds):
  // the inconclusive ones are not added to that number and the skipped ones are not taken
  // from it, however many of either there are.
  const s1among = (changed, total, others) => {
    const one = apps();
    for (const a of ok(one)) Object.assign(a.default, { scenarios_changed_in_any_run: changed, scenarios: total, of_which_carry_a_proposal: changed, ...others });
    return met(one, 'S1');
  };
  for (const others of [{ inconclusive: 60, skipped: 0 }, { inconclusive: 0, skipped: 60 }, { inconclusive: 40, skipped: 40 }, { inconclusive: 0, skipped: 0 }]) {
    assert.equal(s1among(2, 100, others), true, `2 of 100 with ${JSON.stringify(others)}`);
    assert.equal(s1among(3, 100, others), false, `3 of 100 with ${JSON.stringify(others)}`);
  }

  // S3: at least 25 injected and at least 90.0% of them detected.
  const s3 = (detected, injected) => {
    const one = apps();
    for (const a of ok(one)) Object.assign(a.default.faults, { detected, injected });
    return met(one, 'S3');
  };
  assert.equal(s3(27, 30), true);
  assert.equal(s3(26, 30), false);
  assert.equal(s3(90, 100), true);
  assert.equal(s3(89, 100), false);
  assert.equal(s3(24, 24), false, 'under the minimum of 25 injected');
  assert.equal(s3(25, 25), true);

  // S4: half of the read operations of the reference description; S5: 3 commands and 4 lines.
  const s4 = (reached, reads) => {
    const one = apps();
    for (const a of ok(one)) { a.onboarding.served_description = true; a.onboarding.reference_read_operations = reads; a.default.read_operations_reached_on_success = reached; }
    return met(one, 'S4');
  };
  assert.equal(s4(10, 20), true);
  assert.equal(s4(9, 20), false);
  const s5 = (commands, lines) => {
    const one = apps();
    for (const a of ok(one)) { a.onboarding.served_description = true; a.onboarding.commands = Array(commands).fill('x'); a.onboarding.lines_by_hand = lines; }
    return met(one, 'S5');
  };
  assert.equal(s5(3, 4), true);
  assert.equal(s5(4, 4), false);
  assert.equal(s5(3, 5), false);

  // S6: median at most 30 s and at most 150 MB.
  const s6 = (seconds, mb) => {
    const one = apps();
    for (const a of ok(one)) Object.assign(a.default, { seconds_median: seconds, peak_memory_mb: mb });
    return met(one, 'S6');
  };
  assert.equal(s6(30, 150), true);
  assert.equal(s6(30.01, 150), false);
  assert.equal(s6(30, 150.1), false);
});

/** The criteria block of the acceptance program as it was when round 1 ran, as a function. */
function scoringAtRound1() {
  let source;
  try {
    source = execFileSync('git', ['show', `${ROUND_1_REVISION}:scripts/eval/acceptance.mjs`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
  const from = source.indexOf("  // ── The criteria, against the protocol's denominators ──");
  const to = source.indexOf('  const out = {', from);
  assert.ok(from > 0 && to > from, 'the criteria block was found in the round 1 program');
  return new Function('results', `${source.slice(from, to)}\nreturn criteria;`);
}

/** Round 1's observations rewritten into a round that meets every criterion. */
function passing(applications) {
  const copy = clone(applications);
  for (const a of copy.filter((x) => !x.error)) {
    Object.assign(a.default.faults, { injected: 30, detected: 28, inconclusive: 2, masked: 0, concealed: 0 });
    a.default.faults.aimed_at_identifiers_and_times.injected = 10;
    Object.assign(a.with_rules.faults, { injected: 30, concealed: 0 });
    a.with_rules.planted.concealed = 0;
    for (const kind of ['json', 'html']) a.stand_in[kind].unchanged_on_success = 0;
    for (const block of [a.default, a.with_rules]) {
      if (block.identity) block.identity.paired_wrongly = 0;
      Object.assign(block, { unstable: 0, stopped_by_preflight: 0 });
    }
    a.secrets.leaks = [];
    if (a.credentials) {
      for (const w of a.credentials.wrong) Object.assign(w, { stopped: true, requests: 5 });
      a.credentials.working_runs_stopped = 0;
    }
    Object.assign(a.default, { scenarios_changed_in_any_run: 0, of_which_carry_a_proposal: 0, seconds_median: 2, peak_memory_mb: 25 });
    a.with_rules.runs_reporting_a_change = 0;
    a.default.read_operations_reached_on_success = a.onboarding.reference_read_operations ?? 0;
    Object.assign(a.onboarding, { commands: ['parity init', 'parity compare'], lines_by_hand: 2 });
  }
  return copy;
}

/**
 * A copy of the observations with some of its numbers, flags and applications altered. Half of
 * the copies start from a round that meets every criterion and are altered lightly, the other
 * half from round 1 as it was and are altered heavily, so that every criterion is seen met and
 * not met and every threshold is crossed in both directions.
 */
function altered(applications, random) {
  const fromPassing = random() < 0.5;
  const copy = fromPassing ? passing(applications) : clone(applications);
  const rate = fromPassing ? 0.02 : 0.2;
  const walk = (node) => {
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (typeof value === 'number' && random() < rate) {
        // A little more or less, nothing at all, or several times as much.
        const how = random();
        node[key] = how < 0.4 ? Math.max(0, value + Math.floor(random() * 7) - 3) : how < 0.5 ? 0 : how < 0.8 ? value * 2 : Math.round(value * random() * 6);
      } else if (typeof value === 'boolean' && random() < rate / 2) node[key] = !value;
      else if (value !== null && typeof value === 'object') walk(value);
    }
  };
  for (const application of copy) if (!application.error) walk(application);
  const kept = copy.filter((a) => !a.error);
  const any = () => kept[Math.floor(random() * kept.length)];
  if (random() < rate) any().secrets.leaks.push({ where: 'terminal output', secret: 0 });
  if (random() < rate) any().credentials = null;
  if (random() < rate) any().onboarding.served_description = random() < 0.5;
  if (random() < rate) any().onboarding.commands.push('parity import calls.sh', 'curl');
  if (random() < rate) copy.splice(Math.floor(random() * copy.length), 1);
  return copy;
}

test('an application that failed is scored by no criterion, whatever its row holds: as the round 1 program', (t) => {
  // A row can fail after every block was measured (the last steps are the rig's own). The
  // criteria sum over the applications without an error and count the others only in "of 6".
  const complete = clone(saved.applications);
  const failed = complete.find((a) => !a.error && a.name === 'grocy');
  failed.error = 'Error: the list of credentials could not be read';
  failed.default.faults.concealed = 7;
  failed.with_rules.unstable = 3;
  failed.stand_in.json.unchanged_on_success = 2;
  const without = complete.map((a) => (a.name === 'grocy' ? { name: a.name, error: a.error } : a));
  assert.deepEqual(criteriaOf(clone(complete)), criteriaOf(clone(without)), 'what a failed row holds changes no criterion');
  const criteria = criteriaOf(clone(complete));
  // H1 is counted over the four that are left: none of the failed row's 24 faults, and none of the 7 it was given as concealed.
  const others = saved.applications.filter((a) => !a.error && a.name !== 'grocy');
  const over = (f) => others.reduce((n, a) => n + f(a), 0);
  assert.equal(over((a) => a.default.faults.injected), 116 - 24);
  assert.equal(criterion(criteria, 'H1').detail, `concealed: 0 of ${over((a) => a.default.faults.injected)} (default), ${over((a) => a.with_rules.faults.concealed)} of ${over((a) => a.with_rules.faults.injected)} (rules accepted), ${over((a) => a.with_rules.planted.concealed)} of ${over((a) => a.with_rules.planted.injected)} (planted at rules). Required volume: ${over((a) => a.default.faults.injected)} of 150 injected, ${over((a) => a.default.faults.aimed_at_identifiers_and_times.injected)} of 50 aimed at identifiers and times`);
  assert.equal(criterion(criteria, 'H2').met, true);
  assert.equal(criterion(criteria, 'H4').met, true);
  assert.match(criterion(criteria, 'S6').detail, /^met on 4 of 6 applications\. mailpit: .*; ctfd: /);
  const before = scoringAtRound1();
  if (!before) return t.skip(`revision ${ROUND_1_REVISION} is not in this clone's history`);
  assert.deepEqual(criteriaOf(clone(complete)), before(clone(complete)));
});

test('the scoring code computes what the round 1 program computed, on round 1 and on altered observations', (t) => {
  const before = scoringAtRound1();
  if (!before) return t.skip(`revision ${ROUND_1_REVISION} is not in this clone's history`);
  assert.deepEqual(before(clone(saved.applications)), saved.criteria, 'the round 1 program reproduces its own saved criteria');
  let state = 20261129;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  let differing = 0;
  const seen = Object.fromEntries(saved.criteria.map((c) => [c.id, new Set()]));
  assert.ok(before(passing(saved.applications)).every((c) => c.met), 'a round that meets every criterion is scored as one');
  for (let i = 0; i < 400; i++) {
    const observations = altered(saved.applications, random);
    const expected = before(clone(observations));
    assert.deepEqual(criteriaOf(clone(observations)), expected, `altered copy ${i}`);
    for (const c of expected) seen[c.id].add(c.met);
    if (JSON.stringify(expected.map((c) => c.met)) !== JSON.stringify(saved.criteria.map((c) => c.met))) differing += 1;
  }
  // The altered copies are not all scored like round 1: the comparison is not vacuous.
  assert.ok(differing > 100, `${differing} of 400 altered copies change at least one criterion`);
  // Every criterion is seen both met and not met among them, so each threshold is exercised.
  for (const id of saved.criteria.map((c) => c.id)) assert.deepEqual([...seen[id]].sort(), [false, true], `${id} was seen met and not met`);
});
