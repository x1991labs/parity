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
import { SOFT, blockDetail, drawRecord, failuresByCapability, locationCovers, ownerItems, ownerLines, rulesIn, withEvidence, witnesses } from '../../../scripts/eval/reporting.mjs';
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
