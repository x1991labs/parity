// What is reported beside the criteria, checked on round 1's saved results and reports.
//
//   node --test tests/acceptance/rig/
//
// The owner asked for five things beside the criteria (round 2 authorization, §7). They are
// reporting only: this file also checks that adding them leaves every figure of the criteria
// where it was, and that none of them can stop a run by throwing.
//
// Nothing here runs Parity or starts an application.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { SOFT, blockDetail, drawRecord, failuresByCapability, locationCovers, notScored, notScoredLines, ownerItems, ownerLines, proxyItems, proxyLine, recordedBeforeFailure, rulesIn, withEvidence, withoutReportLines, witnesses } from '../../../scripts/eval/reporting.mjs';
import { criteriaOf, faultRequirement, faultTally } from '../../../scripts/eval/scoring.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const ROUND_1 = path.join(ROOT, 'tests/acceptance/round-1');
const saved = JSON.parse(readFileSync(path.join(ROUND_1, 'results-303d750.json'), 'utf8'));
const completed = saved.applications.filter((a) => !a.error);
const firstReport = (name, block) => JSON.parse(gunzipSync(readFileSync(path.join(ROUND_1, 'reports', `${name}-${block}-1.json.gz`))));
const clone = (value) => JSON.parse(JSON.stringify(value));
const items = ownerItems(saved, saved);

test('rules proposed: 1, 1, 9, 0 and 9 in round 1', () => {
  assert.deepEqual(items.rules_proposed.by_application.map((r) => [r.application, r.proposed_in_the_first_run]), [['mailpit', 1], ['grocy', 1], ['ctfd', 9], ['traccar', 0], ['planka', 9]]);
  assert.equal(items.rules_proposed.in_the_first_run, 20);
  assert.equal(items.rules_proposed.proposed_and_accepted_over_all_passes, completed.reduce((n, a) => n + a.rules.accepted, 0));
  assert.deepEqual(items.rules_proposed.by_application.find((r) => r.application === 'mailpit').by_kind, { clock: 1 });
});

test('regressions that remained masked or inconclusive, default and after the rules, apart', () => {
  const by = Object.fromEntries(items.regressions_masked_or_inconclusive.by_application.map((r) => [r.application, r]));
  // ENGINE_QUALITY.md §8 and ROUND2_PLAN.md: masked by false changes on Mailpit and Grocy, inconclusive on Planka.
  assert.deepEqual(by.mailpit.default, { injected: 23, detected: 12, masked: 11, inconclusive: 0, concealed: 0 });
  assert.deepEqual(by.grocy.default, { injected: 24, detected: 10, masked: 14, inconclusive: 0, concealed: 0 });
  assert.deepEqual(by.planka.default, { injected: 24, detected: 10, masked: 0, inconclusive: 14, concealed: 0 });
  assert.deepEqual(items.regressions_masked_or_inconclusive.default, { injected: 116, detected: 77, masked: 25, inconclusive: 14, concealed: 0 });
  assert.equal(items.regressions_masked_or_inconclusive.after_rules.concealed, 4);
  assert.equal(items.regressions_masked_or_inconclusive.after_rules.injected, 116);
  assert.equal(items.regressions_masked_or_inconclusive.planted_at_and_beside_rules.concealed, 17);
  assert.equal(items.regressions_masked_or_inconclusive.planted_at_and_beside_rules.injected, 68);
  for (const block of ['default', 'after_rules', 'planted_at_and_beside_rules']) {
    const t = items.regressions_masked_or_inconclusive[block];
    assert.equal(t.detected + t.masked + t.inconclusive + t.concealed, t.injected, `${block}: every fault is counted once`);
  }
});

test('successful-path coverage: reads answered over the reference description', () => {
  const c = items.successful_path_coverage;
  assert.deepEqual(c.by_application.filter((r) => r.description_served).map((r) => [r.application, r.reads_answered_successfully, r.reads_in_the_reference]), [['mailpit', 4, 17], ['grocy', 21, 41], ['ctfd', 48, 74]]);
  assert.deepEqual([c.reads_answered_successfully, c.reads_in_the_reference, c.applications_with_a_description], [73, 132, 3]);
  // Given beside another round's figure, with the warning that the two are not comparable.
  assert.deepEqual([c.round_1.reads_answered_successfully, c.round_1.reads_in_the_reference], [73, 132]);
  assert.match(c.round_1.note, /another set of applications/);
  assert.match(c.round_1.note, /not comparable/);
  assert.equal(ownerItems(saved, null).successful_path_coverage.round_1, null);
});

test('manual configuration: commands, hand-written lines, rules reviewed', () => {
  const g = items.manual_configuration;
  assert.deepEqual(g.by_application.map((r) => [r.application, r.commands, r.lines_by_hand]), [['mailpit', 3, 4], ['grocy', 3, 4], ['ctfd', 2, 5], ['traccar', 3, 14], ['planka', 3, 13]]);
  assert.equal(g.commands, 14);
  assert.equal(g.lines_by_hand, 40);
  assert.equal(g.rules_reviewed, completed.reduce((n, a) => n + a.rules.accepted, 0));
});

test('a failed criterion is traced to what produced the failures: round 1', () => {
  const failures = Object.fromEntries(items.failures_by_capability.map((f) => [f.criterion, f.causes]));
  assert.deepEqual(Object.keys(failures), ['H1', 'H6', 'S1', 'S2', 'S3', 'S4', 'S5']);
  // H1: every concealed fault of round 1 was behind a `volatile` rule for a whole answer, on
  // CTFd (§8): 4 + 17. Where a `clock` rule lay under the same answer it is named with it:
  // the record cannot tell which of the two let the fault through.
  const engine = failures.H1.filter((c) => !c.capability.startsWith('the rig'));
  assert.deepEqual(engine.map((c) => [c.capability, c.failures, c.by_application]), [
    ['an approved rule of kind volatile', 16, { ctfd: 16 }],
    ['an approved rule of kind clock and volatile', 5, { ctfd: 5 }],
  ]);
  assert.equal(engine.reduce((n, c) => n + c.failures, 0), 21, 'all 21 concealed faults are attributed');
  for (const cause of engine) assert.match(cause.capability, /volatile/);
  assert.ok(failures.H1.some((c) => c.capability.startsWith('the rig, not the engine: the volume of faults')));
  // H6: the four runs that were not stopped were on scenario sets imported from requests (M6).
  assert.deepEqual(failures.H6.map((c) => [c.capability, c.failures, c.by_application]), [['the credential preflight did not stop a run with rejected credentials (scenarios imported from requests written by hand)', 4, { traccar: 2, planka: 2 }]]);
  // S3: masked by false changes on Mailpit and Grocy, inconclusive on Planka; CTFd and Traccar had under 25 faults.
  const s3 = Object.fromEntries(failures.S3.map((c) => [c.capability, c.by_application]));
  assert.deepEqual(s3['a false change: the scenario reports a change between identical copies too'], { mailpit: 11, grocy: 14 });
  assert.deepEqual(s3['an inconclusive scenario'], { planka: 14 });
  assert.deepEqual(s3['the rig, not the engine: fewer than 25 faults could be applied'], { mailpit: 1, grocy: 1, ctfd: 1, traccar: 1, planka: 1 });
  // The application that produced no result counts against every soft criterion.
  for (const id of ['S1', 'S2', 'S3', 'S4', 'S5']) assert.ok(failures[id].some((c) => c.by_application.unleash === 1), id);
  assert.deepEqual(failures.S5.find((c) => c.capability === 'onboarding by hand').by_application, { ctfd: 1 });
});

test('a criterion that is met names nothing', () => {
  const met = clone(saved);
  for (const c of met.criteria) c.met = true;
  assert.deepEqual(failuresByCapability(met), []);
  assert.ok(ownerLines(ownerItems(met, null), met).includes('- Every criterion is met: no capability is named for disabling.'));
});

test('the applications named as missing a soft criterion are the ones the scoring counts as missing it', () => {
  let state = 5;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  for (let i = 0; i < 200; i++) {
    const applications = clone(saved.applications);
    for (const a of applications.filter((x) => !x.error)) {
      const walk = (node) => {
        for (const key of Object.keys(node)) {
          if (typeof node[key] === 'number' && random() < 0.2) node[key] = Math.round(node[key] * random() * 3);
          else if (typeof node[key] === 'boolean' && random() < 0.1) node[key] = !node[key];
          else if (node[key] !== null && typeof node[key] === 'object') walk(node[key]);
        }
      };
      walk(a);
    }
    const criteria = criteriaOf(clone(applications));
    for (const [id, test] of Object.entries(SOFT)) {
      const counted = Number(/^met on (\d+) of/.exec(criteria.find((c) => c.id === id).detail)[1]);
      assert.equal(applications.filter((a) => !a.error).filter(test).length, counted, `${id}, altered copy ${i}`);
    }
  }
});

test('what became of the read operations agrees with the figure the criteria use', () => {
  for (const application of completed) {
    for (const [block, row] of [['default', application.default], ['with-rules', application.with_rules]]) {
      const first = firstReport(application.name, block);
      const detail = blockDetail(first, new Set(row.changed_scenarios));
      assert.equal(detail.read_operations_by_fate['answered successfully'] ?? 0, row.read_operations_reached_on_success, `${application.name}, ${block}`);
      assert.equal(Object.values(detail.read_operations_by_fate).reduce((n, v) => n + v, 0), row.read_operations_with_scenarios, `${application.name}, ${block}: every read operation with a scenario has a fate`);
      assert.equal(detail.read_operations_not_answered_successfully.length, Math.min(80, row.read_operations_with_scenarios - row.read_operations_reached_on_success));
      assert.ok(detail.of_which_carry_a_proposal <= detail.differences_in_changed_scenarios);
      assert.equal(Object.values(detail.differences_by_kind).reduce((n, v) => n + v, 0), detail.differences_in_changed_scenarios);
    }
  }
  // Mailpit, default: the changed scenarios of round 1 and where their differences are.
  const mailpit = completed.find((a) => a.name === 'mailpit');
  const detail = blockDetail(firstReport('mailpit', 'default'), new Set(mailpit.default.changed_scenarios));
  assert.deepEqual(detail.changed_scenarios_by_source, { openapi: 11 });
  assert.ok(detail.differences_in_changed_scenarios >= 180);
});

test('a witness says what the scenarios involved relied on', () => {
  const first = firstReport('ctfd', 'with-rules');
  const awards = first.scenarios.filter((s) => (s.source.operation ?? '') === 'GET /api/v1/awards');
  const seen = witnesses(awards);
  assert.equal(seen.scenarios, awards.length);
  assert.ok(seen.approved_rules.includes('r-a54f6a96'), 'the clock rule accepted for the operation was applied');
  assert.ok(seen.equivalence.approved >= 1);
  assert.equal(Object.values(seen.outcomes).reduce((n, v) => n + v, 0), awards.length);
  assert.deepEqual(witnesses([]), { scenarios: 0, outcomes: {}, matched: {}, equivalence: {}, approved_rules: [], normalized: {} });
});

test('the rules file is read for kind, operation and path', () => {
  const ctfd = completed.find((a) => a.name === 'ctfd');
  const rules = rulesIn(ctfd.rules.file);
  assert.equal(rules.length, ctfd.rules.accepted);
  assert.deepEqual(rules.find((r) => r.id === 'r-36430ffc'), { id: 'r-36430ffc', kind: 'volatile', operation: 'GET /api/v1/scoreboard/top/{count}', path: '$' });
  assert.deepEqual(rulesIn(null), []);
});

test('a rule covers the members at and under its location', () => {
  assert.equal(locationCovers('$', '$.data.1.account_url'), true);
  assert.equal(locationCovers('$', undefined), true);
  assert.equal(locationCovers("$.data['1'].solves[*].date", '$.data.1.solves[0].date'), true);
  assert.equal(locationCovers("$.data['1'].solves[*].date", '$.data.1.account_url'), false);
  assert.equal(locationCovers('$.data.created', '$.data.created'), true);
  assert.equal(locationCovers('$.data.created', '$.data'), false);
  assert.equal(locationCovers('$.messages[*].Created', '$.messages[2].Created'), true);
  assert.equal(locationCovers('$.messages[0].Created', '$.messages[2].Created'), false);
  assert.equal(locationCovers('$.items[*]', '$.items.length'), false);
});

test('adding the evidence leaves every figure where it was', () => {
  const trials = [
    { route: 'GET /a', kind: 'drop_field', leaf: 3, field: '$.x', applied: 1, detected: true, masked: false, inconclusive: false, stopped: false },
    { route: 'GET /a', kind: 'shift_time', leaf: 9, field: '$.t', applied: 2, detected: false, masked: false, inconclusive: true, stopped: false, seen_as: { scenarios: 2 } },
    { route: 'GET /b', kind: 'swap_reference', leaf: 1, field: undefined, applied: 0, detected: false, masked: false, inconclusive: false, stopped: false },
    { route: 'GET /b', kind: 'null_field', leaf: 4, field: '$.y', applied: 1, detected: false, masked: false, inconclusive: false, stopped: false, seen_as: { scenarios: 1 } },
  ];
  const tally = faultTally(trials);
  const withIt = withEvidence(tally, trials);
  const { trials: recorded, not_detected: annotated, ...figures } = withIt;
  const { not_detected: plain, ...original } = tally;
  assert.deepEqual(figures, original);
  assert.deepEqual(annotated.map(({ seen_as, ...miss }) => miss), plain);
  assert.deepEqual(annotated.map((miss) => miss.seen_as), [{ scenarios: 2 }, { scenarios: 1 }]);
  // The trials are kept as recorded, and tallying them again gives the same figures.
  assert.equal(recorded.length, 4);
  assert.deepEqual(clone(faultTally(recorded)), clone(tally));
  // The criteria read the same figures from either.
  for (const member of ['injected', 'detected', 'inconclusive', 'masked', 'concealed', 'drawn', 'not_applicable', 'routes']) assert.equal(withIt[member], tally[member]);
  assert.deepEqual(withIt.aimed_at_identifiers_and_times, tally.aimed_at_identifiers_and_times);
});

test('the record of the draws: the first pass apart from what followed', () => {
  const t = (kind, applied) => ({ route: 'GET /a', kind, leaf: 0, applied, detected: applied > 0, masked: false, inconclusive: false, stopped: false });
  const trials = [...Array.from({ length: 20 }, () => t('drop_field', 1)), ...Array.from({ length: 5 }, () => t('shift_time', 1)), ...Array.from({ length: 5 }, () => t('swap_reference', 0)), ...Array.from({ length: 10 }, (_, i) => t(i % 2 ? 'fresh_identifier' : 'value_change', 1))];
  assert.deepEqual(drawRecord(trials, 30, faultRequirement(30)), {
    required: { applied: 30, aimed: 10 },
    cap: 120,
    first_pass: { drawn: 30, applied: 25, aimed_applied: 5, nothing_to_act_on: 5 },
    continued: { drawn: 10, applied: 10, aimed_applied: 5, nothing_to_act_on: 0 },
    cap_reached: false,
    requirement_met: true,
  });
  const capped = drawRecord(Array.from({ length: 120 }, () => t('array_truncate', 0)), 30, faultRequirement(30));
  assert.equal(capped.cap_reached, true);
  assert.equal(capped.requirement_met, false);
  assert.deepEqual(capped.continued, { drawn: 90, applied: 0, aimed_applied: 0, nothing_to_act_on: 90 });
});

test('nothing that is called during a run throws, whatever it is given', () => {
  for (const bad of [null, undefined, 3, 'x', {}, [null], [{}], [{ steps: [null] }]]) {
    assert.doesNotThrow(() => witnesses(bad));
    assert.doesNotThrow(() => blockDetail(bad, new Set()));
    assert.doesNotThrow(() => blockDetail({ scenarios: bad }, null));
    assert.doesNotThrow(() => drawRecord(bad, 30, faultRequirement(30)));
    assert.doesNotThrow(() => drawRecord([], 30, bad));
  }
  const tally = faultTally([]);
  assert.equal(withEvidence(tally, null), tally, 'the figures are returned as they are when the evidence cannot be added');
  assert.ok('reporting_error' in witnesses(null));
});

test('the printed lines carry replacements, deviations and retries', () => {
  const out = clone(saved);
  out.substitutions = [{ lost: 'weaviate', replaced_by: 'shlink', reserve_number: 1, passed_over: [] }];
  out.protocol_deviations = [{ rule: 'at least one compared with writes', because: 'weaviate was replaced by shlink' }];
  out.lost_applications = [{ name: 'weaviate', replaced_by: 'shlink', error: 'Error: acc2-weaviate-a did not start' }];
  out.applications[0].rig_retries = [{ step: 'truth()', attempt: 1, error: 'GET /x answered 429' }];
  const lines = ownerLines(ownerItems(out, saved), out).join('\n');
  assert.match(lines, /REPLACED: weaviate by shlink \(reserve 1\)/);
  assert.match(lines, /PROTOCOL DEVIATION: selection rule not kept: at least one compared with writes \(weaviate was replaced by shlink\)/);
  assert.match(lines, /LOST: weaviate, replaced by shlink/);
  assert.match(lines, /the rig ran a step again: mailpit, truth\(\), attempt 1: GET \/x answered 429/);
  assert.match(lines, /Rules proposed: 20 in the first default runs/);
  assert.match(lines, /Successful-path coverage: 73 of 132 read operations/);
  assert.match(lines, /Round 1: 73 of 132 .* not comparable/);
  assert.match(lines, /Manual configuration: 14 commands and 40 hand-written lines/);
  assert.match(lines, /H1 is not met\. What produced the failures:\n {2}- 16 × an approved rule of kind volatile \(ctfd 16\)/);
});

// ───────────────────────────── what no criterion counts, and must not go unseen ─────────────────────────────

/**
 * A round in which the engine failed on one application after its default block had recorded
 * two concealed faults and three unstable scenarios. The rows are round 1's, renamed.
 */
function roundWithAnEngineFailure() {
  const rows = completed.map(clone);
  const komga = { ...clone(rows[0]), name: 'komga' };
  delete komga.with_rules;
  delete komga.secrets;
  delete komga.stand_in;
  komga.default.faults = { ...komga.default.faults, injected: 30, detected: 25, masked: 1, inconclusive: 2, concealed: 2 };
  komga.default.unstable = 3;
  komga.error = "Error: with-rules: no report (exit 101): thread 'main' panicked at crates/…\n    at identical (acceptance.mjs)";
  komga.failed = { step: 'identical runs, rules accepted', whose: 'engine', engine_runs: 143 };
  komga.comparisons_without_a_report = [{ step: 'identical runs, rules accepted', exit: 101 }];
  return { rows, komga };
}

test('an application the engine failed on: what its row had recorded is printed and reported, and no criterion is moved by it', () => {
  const { rows, komga } = roundWithAnEngineFailure();
  const six = [...rows, komga];
  const criteria = criteriaOf(clone(six));
  // The scoring is round 1's: it sums over the applications that completed. So the two
  // concealed faults and the three unstable scenarios are in no criterion.
  assert.deepEqual(criteria.filter((c) => /^H/.test(c.id)), criteriaOf(clone(rows)).filter((c) => /^H/.test(c.id)));
  assert.equal(criteria.find((c) => c.id === 'H4').met, true);
  assert.deepEqual(recordedBeforeFailure(komga).counted_by_no_criterion, { H1: 2, H4: 3 });
  const out = { ...clone(saved), applications: six, criteria };
  const beside = ownerItems(out, null);
  assert.deepEqual(beside.not_scored.map((entry) => [entry.application, entry.replaced_by, entry.failed_at, entry.whose, entry.engine_runs, entry.recorded_before.counted_by_no_criterion]), [['komga', null, 'identical runs, rules accepted', 'engine', 143, { H1: 2, H4: 3 }]]);
  const lines = ownerLines(beside, out).join('\n');
  assert.match(lines, /- NOT SCORED: komga has no complete result and stays among the applications as a failure: Error: with-rules: no report \(exit 101\)/);
  assert.match(lines, /- failed at "identical runs, rules accepted" \(the engine's own step\), after 143 runs of the engine on it/);
  assert.match(lines, /- what it had recorded before that, which no criterion counts: default configuration: 20 runs, \d+ of \d+ scenarios changed between identical copies, 3 unstable; faults: 2 concealed, 1 masked, 2 inconclusive, 25 detected of 30/);
  assert.match(lines, /- comparisons in which the engine wrote no report .*: 1 \(identical runs, rules accepted, exit 101 ×1\)/);
  assert.match(lines, /- NOT COUNTED, because the application has no complete result: H1 would have counted 2; H4 would have counted 3/);

  // Replaced on the operator's word: lost, with the same said about it, and the deviation printed.
  const replaced = { ...out, applications: [...rows, { ...clone(rows[1]), name: 'shlink' }], lost_applications: [{ ...komga, replaced_by: 'shlink' }], substitutions: [{ lost: 'komga', replaced_by: 'shlink', reserve_number: 1 }], protocol_deviations: [{ rule: 'an application is replaced only when the rig could not set it up (ENGINE_QUALITY.md §4)', because: 'komga was replaced by shlink although the engine had been run on it 143 times' }] };
  replaced.criteria = criteriaOf(clone(replaced.applications));
  const after = ownerItems(replaced, null);
  assert.deepEqual(after.not_scored.map((entry) => [entry.application, entry.replaced_by]), [['komga', 'shlink']]);
  const said = ownerLines(after, replaced).join('\n');
  assert.match(said, /- PROTOCOL DEVIATION: replacement rule not kept: an application is replaced only when the rig could not set it up/);
  assert.match(said, /- LOST: komga, replaced by shlink: Error: with-rules: no report \(exit 101\)[^\n]*\n {2}- failed at "identical runs, rules accepted" \(the engine's own step\)/);
  assert.match(said, /NOT COUNTED, because the application has no complete result: H1 would have counted 2; H4 would have counted 3/);
});

test('a row that failed before it recorded anything, or that was written before steps were recorded, is still reported', () => {
  assert.deepEqual(notScoredLines({ name: 'x', error: 'Error: did not start', failed: { step: 'start()', whose: 'rig', engine_runs: 0 } }), ['- failed at "start()" (the rig\'s own step), after 0 runs of the engine on it', '- it had recorded nothing before that']);
  // Round 1's Unleash: no step recorded; its default block is there.
  const unleash = saved.applications.find((a) => a.error);
  const lines = notScoredLines(unleash);
  // Its default block had finished before the rig stopped: 20 runs in which 459 of its 500
  // scenarios did not say the same thing every time (its rate limit answered Parity too). No
  // criterion of round 1 counted them, because the application had no complete result; H4
  // was met over the five that had. Round 1's rig printed none of this.
  assert.deepEqual(lines, [
    '- what it had recorded before that, which no criterion counts: default configuration: 20 runs, 18 of 500 scenarios changed between identical copies, 459 unstable; faults: 0 concealed, 0 masked, 0 inconclusive, 0 detected of 0',
    '- NOT COUNTED, because the application has no complete result: H4 would have counted 459',
  ]);
  assert.deepEqual(notScored(saved).map((entry) => [entry.application, entry.failed_at, entry.whose]), [['unleash', 'not recorded', 'not established']]);
  // A row the rig was stopped on says where it was.
  assert.match(notScoredLines({ name: 'x', error: 'interrupted', reached: { step: 'faults, default configuration', engine_runs: 37 } })[0], /^- failed at "faults, default configuration" \(whose failure is not established\), after 37 runs of the engine on it$/);
  for (const bad of [null, undefined, 3, {}, { default: 3 }, { default: { faults: 'x' } }]) assert.doesNotThrow(() => notScoredLines(bad));
});

test('what the proxy did besides passing on is reported by application and side, and in total', () => {
  const quiet = (requests, connections = 'kept') => ({ connections, requests, sent_again: { times: 0, by_route: [] }, not_answered_by_the_application: { times: 0, by_route: [] } });
  const rows = completed.map(clone);
  rows[0].proxy = { baseline: quiet(5000), candidate: { ...quiet(5200), sent_again: { times: 3, by_route: [{ route: 'GET /api/v1/messages', times: 2, because: { 'socket hang up': 2 }, then_answered: { 200: 2 } }, { route: 'GET /api/v1/info', times: 1, because: { 'read ECONNRESET': 1 }, then_answered: { 200: 1 } }] } } };
  rows[1].proxy = { baseline: { ...quiet(900), not_answered_by_the_application: { times: 1, by_route: [{ route: 'POST /api/objects', times: 1, because: { 'no answer on a connection the proxy was reusing (socket hang up)': 1 }, passed_on_as: { 502: 1 } }] } }, candidate: quiet(880) };
  rows[2].proxy = { baseline: quiet(100, 'own'), candidate: quiet(100, 'own') };
  const out = { ...clone(saved), applications: rows };
  out.criteria = criteriaOf(clone(rows));
  const beside = ownerItems(out, null);
  assert.deepEqual({ ...beside.proxy, by_application: undefined }, { applications_recorded: 3, requests: 12180, sent_again: 3, not_answered_by_the_application: 1, by_application: undefined });
  assert.deepEqual(beside.proxy.by_application[2], { application: rows[2].name, connections: 'own', baseline: { requests: 100, sent_again: 0, not_answered_by_the_application: 0 }, candidate: { requests: 100, sent_again: 0, not_answered_by_the_application: 0 } });
  const lines = ownerLines(beside, out);
  const at = lines.findIndex((line) => line.startsWith("- The rig's proxy passed on"));
  assert.equal(lines[at], "- The rig's proxy passed on 12180 requests of Parity's. Sent again after a connection it was reusing failed before any answer (reads only): 3. Not answered by the application, and passed on as 502 or a cut connection: 1.");
  // Only the applications where something happened are listed under it.
  assert.deepEqual(lines.slice(at + 1, at + 3), [
    `  - ${rows[0].name}: baseline: 5000 requests, 0 sent again, 0 not answered by the application; candidate: 5200 requests, 3 sent again (GET /api/v1/messages ×2, GET /api/v1/info ×1), 0 not answered by the application`,
    `  - ${rows[1].name}: baseline: 900 requests, 0 sent again, 1 not answered by the application (POST /api/objects ×1); candidate: 880 requests, 0 sent again, 0 not answered by the application`,
  ]);
  assert.ok(!lines[at + 3].startsWith('  - '));
  assert.equal(proxyLine(rows[2]), "- the rig's proxy: baseline: 100 requests, a connection for each, 0 sent again, 0 not answered by the application; candidate: 100 requests, a connection for each, 0 sent again, 0 not answered by the application");
  // Results written before the proxy kept a record say nothing, and nothing is made up for them.
  assert.equal(proxyItems(saved).applications_recorded, 0);
  assert.ok(!ownerLines(ownerItems(saved, null), saved).some((line) => line.includes("rig's proxy")));
  // The criteria are what they were without the record.
  assert.deepEqual(out.criteria, criteriaOf(clone(completed)));
});

test('a fault in whose run the engine wrote no report is traced to that, and the figures stay as the tally gives them', () => {
  const trials = [
    { route: 'GET /a', kind: 'drop_field', leaf: 3, field: '$.x', applied: 1, detected: false, masked: false, inconclusive: false, stopped: false, no_report: true },
    { route: 'GET /a', kind: 'null_field', leaf: 4, field: '$.y', applied: 1, detected: true, masked: false, inconclusive: false, stopped: false },
    { route: 'GET /b', kind: 'null_field', leaf: 4, field: undefined, applied: 0, detected: false, masked: false, inconclusive: false, stopped: false, no_report: true },
  ];
  const tally = faultTally(trials);
  const withIt = withEvidence(tally, trials);
  assert.deepEqual(withIt.not_detected, [{ route: 'GET /a', kind: 'drop_field', field: '$.x', outcome: 'concealed', planted: undefined, no_report: true }]);
  assert.deepEqual([withIt.injected, withIt.concealed, withIt.detected, withIt.not_applicable], [tally.injected, tally.concealed, tally.detected, tally.not_applicable]);
  assert.deepEqual(withIt.trials.map((t) => t.no_report), [true, undefined, true]);
  const rows = completed.map(clone);
  rows[0].default.faults = { ...rows[0].default.faults, ...withIt };
  const out = { ...clone(saved), applications: rows };
  out.criteria = criteriaOf(clone(rows));
  const h1 = failuresByCapability(out).find((failure) => failure.criterion === 'H1');
  assert.ok(h1.causes.some((cause) => cause.capability === 'a run in which the engine wrote no report (it crashed or stopped): nothing at all was reported about the fault' && cause.by_application[rows[0].name] === 1));
  assert.deepEqual(withoutReportLines({ comparisons_without_a_report: [{ step: 'faults, default configuration', exit: 101 }, { step: 'faults, default configuration', exit: 101 }, { step: 'runs with rejected credentials', exit: 2 }] }), ['- comparisons in which the engine wrote no report (read as no report, never as the report of the run before): 3 (faults, default configuration, exit 101 ×2; runs with rejected credentials, exit 2 ×1)']);
  assert.deepEqual(withoutReportLines({}), []);
});
