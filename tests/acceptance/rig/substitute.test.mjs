// Replacing a lost application from the reserve list of round 2.
//
//   node --test tests/acceptance/rig/
//
// The rule (tests/acceptance/round-2/SELECTION.md): a lost application is replaced by the first
// reserve that keeps every selection rule. Where no reserve keeps them all, the one that breaks
// the fewest is taken, the earliest such in the list, and the broken rules are recorded: a rule
// the round can no longer keep is a deviation to report, never one to hide, and never a reason
// to break a second rule that another reserve would have kept.
//
// Importing the targets starts nothing: no container, no request, no Parity.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RESERVES, SELECTED, rulesBroken, substitute } from '../../../scripts/eval/targets-acceptance-2.mjs';

const names = (targets) => targets.map((t) => t.name);
const SIX = names(SELECTED);
const WRITES = 'at least one compared with writes';
const SIGN_IN = 'at least one that needs a sign-in step';

/** The fewest rules any assignment of distinct unused reserves to the lost applications can break. */
function fewestPossible(lost) {
  let best = null;
  const assign = (six, remaining, free) => {
    if (remaining.length === 0) {
      const broken = rulesBroken(six);
      if (best === null || broken.length < best.length) best = broken;
      return;
    }
    for (const reserve of free) assign(six.map((t) => (t.name === remaining[0] ? reserve : t)), remaining.slice(1), free.filter((r) => r !== reserve));
  };
  assign([...SELECTED], lost, [...RESERVES]);
  return best;
}

test('the selection as it stands keeps every rule, and the reserves are four, in order', () => {
  assert.deepEqual(SIX, ['jellyfin', 'komga', 'weaviate', 'influxdb', 'umami', 'linkding']);
  assert.deepEqual(names(RESERVES), ['shlink', 'healthchecks', 'flipt', 'rabbitmq']);
  assert.deepEqual(RESERVES.map((r) => r.reserve), [1, 2, 3, 4]);
  assert.deepEqual(rulesBroken(SELECTED), []);
  assert.deepEqual(substitute([]), { six: SELECTED, record: [] });
});

test('every single loss: the first reserve that keeps the rules, or the fewest broken', () => {
  const expected = {
    jellyfin: ['shlink', []],
    komga: ['shlink', []],
    // No reserve is compared with writes: the rule cannot be kept and that is recorded.
    weaviate: ['shlink', [WRITES]],
    influxdb: ['shlink', []],
    umami: ['shlink', []],
    linkding: ['shlink', []],
  };
  for (const lost of SIX) {
    const { six, record } = substitute([lost]);
    assert.equal(six.length, 6);
    assert.deepEqual(names(six), SIX.map((name) => (name === lost ? expected[lost][0] : name)), `${lost}: the others stay where they were`);
    assert.equal(record.length, 1);
    assert.equal(record[0].lost, lost);
    assert.equal(record[0].replaced_by, expected[lost][0]);
    assert.equal(record[0].reserve_number, 1);
    assert.deepEqual(record[0].rules_broken_after, expected[lost][1], lost);
    assert.deepEqual(rulesBroken(six), expected[lost][1]);
    assert.deepEqual(record[0].rules_broken_after, fewestPossible([lost]), `${lost}: no assignment breaks fewer`);
  }
  // Losing Weaviate: every reserve breaks the same single rule, so no reserve could have kept it.
  assert.deepEqual(substitute(['weaviate']).record[0].rules_no_reserve_could_keep, [WRITES]);
  assert.deepEqual(substitute(['weaviate']).record[0].passed_over, []);
});

test('every double loss, in both orders: no rule is broken that some choice of reserves would have kept', () => {
  let pairs = 0;
  for (const first of SIX) for (const second of SIX) {
    if (first === second) continue;
    const { six, record } = substitute([first, second]);
    pairs += 1;
    assert.equal(new Set(names(six)).size, 6, `${first}, ${second}: six different applications`);
    assert.ok(!names(six).includes(first) && !names(six).includes(second));
    for (const kept of SIX.filter((name) => name !== first && name !== second)) assert.equal(names(six).indexOf(kept), SIX.indexOf(kept), `${kept} stays where it was`);
    assert.equal(record.length, 2);
    assert.notEqual(record[0].replaced_by, record[1].replaced_by);
    const broken = rulesBroken(six);
    assert.deepEqual(record[1].rules_broken_after, broken);
    const fewest = fewestPossible([first, second]);
    assert.equal(broken.length, fewest.length, `${first} then ${second}: breaks ${JSON.stringify(broken)}, while ${JSON.stringify(fewest)} was possible`);
    // Whatever is broken is a rule that no reserve at all can restore: writes, or sign-in once both sign-in applications are gone.
    const unavoidable = [...([first, second].includes('weaviate') ? [WRITES] : []), ...([first, second].includes('jellyfin') && [first, second].includes('umami') ? [SIGN_IN] : [])];
    assert.deepEqual([...broken].sort(), unavoidable.sort(), `${first} then ${second}`);
  }
  assert.equal(pairs, 30);
});

test('at each step the reserve taken is the earliest among those that break the fewest rules', () => {
  for (const first of SIX) for (const second of SIX) {
    if (first === second) continue;
    let six = [...SELECTED];
    const used = new Set();
    for (const [step, lost] of [first, second].entries()) {
      const free = RESERVES.filter((r) => !used.has(r.name));
      const counts = free.map((r) => rulesBroken(six.map((t) => (t.name === lost ? r : t))).length);
      const best = free[counts.indexOf(Math.min(...counts))];
      const { record } = substitute([first, second]);
      assert.equal(record[step].replaced_by, best.name, `${first}, ${second}: step ${step + 1}`);
      // Every reserve that comes before it in the list was passed over for a rule it would have broken.
      assert.deepEqual(record[step].passed_over.map((p) => p.name), free.filter((r) => r.reserve < best.reserve).map((r) => r.name));
      for (const passed of record[step].passed_over) assert.match(passed.because, /^it would also break: /);
      six = six.map((t) => (t.name === lost ? best : t));
      used.add(best.name);
    }
  }
});

test('the cases written down beforehand', () => {
  // Jellyfin and Umami are the two that need a sign-in step. No reserve does: that rule goes,
  // and only that one. Healthchecks is Django, like Linkding, and is passed over for Flipt.
  const both = substitute(['jellyfin', 'umami']);
  assert.deepEqual(both.record.map((r) => [r.lost, r.replaced_by]), [['jellyfin', 'shlink'], ['umami', 'flipt']]);
  assert.deepEqual(both.record[0].rules_broken_after, []);
  assert.deepEqual(both.record[1].rules_broken_after, [SIGN_IN]);
  assert.deepEqual(both.record[1].rules_no_reserve_could_keep, [SIGN_IN]);
  assert.deepEqual(both.record[1].passed_over, [{ name: 'healthchecks', because: 'it would also break: six different web frameworks' }]);
  // Once Linkding is gone, Healthchecks is no longer a second Django application and is taken in its turn.
  assert.deepEqual(substitute(['linkding', 'komga']).record.map((r) => r.replaced_by), ['shlink', 'healthchecks']);
  assert.deepEqual(rulesBroken(substitute(['linkding', 'komga']).six), []);
  // Weaviate and one more: writes cannot be kept, nothing else is lost.
  assert.deepEqual(rulesBroken(substitute(['weaviate', 'influxdb']).six), [WRITES]);
});

test('the operator may name the reserve, and that is recorded as the operator\'s choice', () => {
  const { six, record } = substitute(['umami=flipt']);
  assert.ok(names(six).includes('flipt') && !names(six).includes('umami'));
  assert.equal(record[0].replaced_by, 'flipt');
  assert.equal(record[0].named_by_the_operator, true);
  assert.deepEqual(record[0].passed_over.map((p) => p.name), ['shlink', 'healthchecks']);
  for (const passed of record[0].passed_over) assert.equal(passed.because, 'the operator named a later reserve');
  assert.deepEqual(record[0].rules_broken_after, rulesBroken(six));
  // The record says which reserve the rule itself gives, so that the difference can be reported.
  assert.equal(record[0].the_rule_gives, 'shlink');
  // Naming the reserve the rule gives is recorded as that, and is no departure from it.
  const same = substitute(['umami=shlink']).record[0];
  assert.deepEqual([same.replaced_by, same.named_by_the_operator, same.the_rule_gives, same.passed_over], ['shlink', true, 'shlink', []]);
  // Left to the rule, the record names nobody.
  assert.deepEqual([substitute(['umami']).record[0].named_by_the_operator, substitute(['umami']).record[0].the_rule_gives], [undefined, undefined]);
});

test('what is refused', () => {
  assert.throws(() => substitute(['mailpit']), /mailpit is not one of the six being run/);
  assert.throws(() => substitute(['umami', 'umami']), /umami is not one of the six being run/);
  assert.throws(() => substitute(['umami=grocy']), /grocy is not an unused reserve/);
  assert.throws(() => substitute(['umami=shlink', 'komga=shlink']), /shlink is not an unused reserve/);
  // Four reserves: a fifth loss has nothing left.
  assert.equal(substitute(['jellyfin', 'komga', 'weaviate', 'influxdb']).record.length, 4);
  assert.throws(() => substitute(['jellyfin', 'komga', 'weaviate', 'influxdb', 'umami']), /the reserve list is used up/);
  // A reserve that was taken can itself be lost and replaced by the next.
  const twice = substitute(['umami', 'shlink']);
  assert.deepEqual(twice.record.map((r) => [r.lost, r.replaced_by]), [['umami', 'shlink'], ['shlink', 'flipt']]);
});

test('the same losses give the same six every time', () => {
  assert.deepEqual(substitute(['weaviate', 'umami']), substitute(['weaviate', 'umami']));
});
