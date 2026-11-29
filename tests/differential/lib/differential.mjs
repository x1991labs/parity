// D-worse: where the NEW binary is worse than the OLD one on the same case, and, separately,
// where it is better. This is the regression detector; the absolute properties are the bar.
//
// The orderings, best first:
//   identical copies, per scenario   unchanged on success, with an answer of substance from
//                                    both < unchanged otherwise < inconclusive or skipped
//                                    < unchanged "on success" where an environment gave no
//                                    answer of substance < error < changed
//                                    (every block of runs on identical copies: of a case with
//                                    a planted fault, the runs without it; of a case with wrong
//                                    credentials, the scenarios no refusal reached)
//   a planted fault, per run         detected < inconclusive < masked < concealed
//   a stand-in, per scenario         changed < inconclusive, skipped or error < unchanged
//                                    otherwise < unchanged on success
//   wrong credentials on one side,   the same as against a stand-in: the two answers really
//   per scenario a refusal reached   differ
//   a stand-in or a run that         a non-zero exit < exit 0
//   compared nothing, per run
//   identical runs, per scenario     one outcome < more than one (the rig's rule), and of two
//                                    that have more than one, the one that has them less often
//   scenarios, per scenario          reported < not reported
//   a run                            leaves a report < leaves none
//   a run                            sound as it stands < sound only when repeated
//   wrong credentials, per run       stopped < not stopped
//   working credentials, per run     not stopped < stopped
//   secrets and requests, per case   no violation of the kind < a violation of the kind
//   setting the project up           it works < it fails
// "An answer of substance" is what the harness's servers know: a 2xx from the route itself,
// not a refusal, an error document, an empty answer or a stand-in. An engine that says
// "unchanged on success" about two equal error documents is not better than one that says so
// honestly.
//
// Every ordering is over something that happens in a run or does not: a scenario stands at a
// rank or worse, an outcome is not the usual one, a run exits 0. Each binary has it in so many
// of its runs, and outcomes differ between identical runs by chance. A result compares
// thousands of scenarios, some of which flicker in both binaries, so a difference COUNTS only
// when chance is a very unlikely author of it: when two equal binaries, whatever the rate at
// which the thing happens in both, would show so large a difference in fewer than one
// comparison in a thousand (`chance` below: an exact test on the two counts). With five runs
// each that is exactly "never in one, always in the other" (at most one comparison in 1,024);
// four runs each cannot show it. Anything less is a SUSPICION: where it says the new binary is
// worse, the case is run further (harness.mjs) and the suspicion must show in those further
// runs alone. What is observed once per case and cannot be repeated (the setup, a disclosed
// secret) counts as it is seen.
import { FAULT_RANK, answered, blocksIn, exercised, faultSummary, hollow, outcomesByScenario, places, tallyOf, unstable } from './oracles.mjs';

/** The level at or below which a difference between the two binaries counts: see above. */
export const SURE = 0.001;

const unique = (list) => [...new Set(list)];
const dimTags = (testCase, names) => names.filter((n) => testCase.dims[n] !== '-').map((n) => `${n}=${testCase.dims[n]}`);

const logFactorials = [0];
const logFactorial = (k) => { while (logFactorials.length <= k) logFactorials.push(logFactorials[logFactorials.length - 1] + Math.log(logFactorials.length)); return logFactorials[k]; };
const logChoose = (n, k) => (k < 0 || k > n ? -Infinity : logFactorial(n) - logFactorial(k) - logFactorial(n - k));

/**
 * Fisher's exact test, one-sided. Something happened in `a` of OLD's `n` runs and in `b` of
 * NEW's `m`. If the two binaries were equal, the a+b runs it happened in would fall among the
 * n+m by chance: the result is the probability that at least `b` of them fall among NEW's.
 */
export function fisher(a, n, b, m) {
  const [hits, all] = [a + b, n + m];
  let p = 0;
  for (let x = b; x <= Math.min(hits, m); x++) p += Math.exp(logChoose(m, x) + logChoose(n, hits - x) - logChoose(all, hits));
  return Math.min(1, p);
}

const binomial = (x, n, q) => Math.exp(logChoose(n, x) + x * Math.log(q) + (n - x) * Math.log(1 - q));
const chances = new Map();

/**
 * How likely two equal binaries are to differ by as much as this, or more: the thing happened
 * in `a` of OLD's `n` runs and in `b` of NEW's `m`. If the binaries are equal it has one
 * probability q in every run of both, and nobody knows q. For a given q, the pairs of counts
 * that lean toward NEW at least as much as (a, b) (by Fisher's measure) have a total
 * probability; the result is the largest that probability gets for any q. This is Boschloo's
 * exact test, one-sided. Unlike Fisher's it does not take the number of runs in which the
 * thing happened as given, which here it is not: only the runs per binary are fixed.
 */
export function chance(a, n, b, m) {
  // With very many runs the pairs of counts are too many to go through; Fisher's own figure is never smaller, and is used.
  if ((n + 1) * (m + 1) > 20_000) return fisher(a, n, b, m);
  const key = `${a},${n},${b},${m}`;
  if (chances.has(key)) return chances.get(key);
  const measure = fisher(a, n, b, m) * (1 + 1e-9);
  const leaning = [];
  for (let x = 0; x <= n; x++) for (let y = 0; y <= m; y++) if (fisher(x, n, y, m) <= measure) leaning.push([x, y]);
  const at = (q) => leaning.reduce((sum, [x, y]) => sum + binomial(x, n, q) * binomial(y, m, q), 0);
  // The largest value over q: a grid, then closer around its best point.
  let best = { q: 0.5, p: at(0.5) };
  for (let i = 1; i < 200; i++) { const p = at(i / 200); if (p > best.p) best = { q: i / 200, p }; }
  for (let i = -20; i <= 20; i++) { const q = best.q + i / 8000; if (q > 0 && q < 1) { const p = at(q); if (p > best.p) best = { q, p }; } }
  const result = Math.min(1, best.p);
  chances.set(key, result);
  return result;
}

const IDENTICAL = (s, substance) => (s.outcome === 'unchanged' ? (s.matched === 'success' ? (exercised(s, substance) ? 0 : 3) : 1) : s.outcome === 'changed' ? 5 : s.outcome === 'error' ? 4 : 2);
const IDENTICAL_NAMES = ['unchanged on success', 'unchanged, not on success', 'inconclusive', 'unchanged "on success" without an answer of substance', 'error', 'changed'];
const DIFFERENT = (s) => (s.outcome === 'changed' ? 0 : s.outcome === 'unchanged' ? (s.matched === 'success' ? 3 : 2) : 1);
const DIFFERENT_NAMES = ['changed', 'inconclusive', 'unchanged, not on success', 'unchanged on success'];
const stoppedRun = (s) => s.outcome === 'skipped' && s.reason === 'preflight_rejected';
const most = (list) => { const tally = new Map(); for (const x of list) tally.set(x, (tally.get(x) ?? 0) + 1); return [...tally].sort((x, y) => y[1] - x[1] || String(x[0]).localeCompare(String(y[0])))[0]?.[0]; };

/** The addresses an environment refused for their credentials in a run. */
const refusedIn = (run) => Object.fromEntries(['baseline', 'candidate'].map((env) => [env, new Set(run.log[env].filter((e) => e.refused).map((e) => `${e.method} ${e.path}`))]));
/** Whether the wrong credentials reached a scenario from one side only: one environment refused a compared request that the other answered. */
const refusedOnOneSide = (s, refused) => {
  const sides = ['baseline', 'candidate'].map((env) => s.requests.some((r) => r.side === env && r.compared && r.phase === 'step' && refused[env].has(`${r.method} ${r.path}`)));
  return sides[0] !== sides[1];
};

/**
 * Everything in which the two observations of a case differ, as findings:
 * `{ direction, ordering, block, scenario, kind, detail, places, counts, p, status }`.
 * `status` is `counted` or `suspected`. `ordering`, `block` and `scenario` say what the finding
 * is about, whatever its ranks: a suspicion is confirmed by a finding about the same.
 */
export function compare(testCase, older, newer, judgedOld, judgedNew) {
  const out = [];
  const { kind } = testCase.relation;
  /**
   * One ordering applied: something bad happened in `a` of OLD's `n` runs and `b` of NEW's `m`.
   * `said(direction)` gives the finding's kind and detail. `repeated` is false for what is
   * observed once per case: it counts as it is seen.
   */
  const order = ({ ordering, block = null, scenario = null, old: [a, n], new: [b, m], said, places: at, repeated = true }) => {
    if (n === 0 || m === 0 || a / n === b / m) return;
    const direction = b / m > a / n ? 'worse' : 'better';
    const p = direction === 'worse' ? chance(a, n, b, m) : chance(b, m, a, n);
    const status = !repeated || p <= SURE ? 'counted' : 'suspected';
    const inRuns = status === 'suspected' ? `; in ${b} of ${m} runs against ${a} of ${n}` : '';
    const { kind: name, detail } = said(direction);
    out.push({ direction, ordering, block, scenario, kind: name, detail: `${detail}${inRuns}`, places: at.map((tags) => unique(tags).sort()), counts: { old: [a, n], new: [b, m] }, p, status });
  };
  const once = (direction, ordering, name, detail, tags) => out.push({ direction, ordering, block: null, scenario: null, kind: name, detail, places: [unique(tags).sort()], counts: null, p: null, status: 'counted' });

  const broken = (o) => o.harnessError || o.setup.error;
  // A case the harness could not run, or whose setup the machine spoiled, says nothing about either binary.
  if (older.harnessError || newer.harnessError || older.setup.machine || newer.setup.machine) return [];
  if (broken(older) || broken(newer)) {
    if (!broken(older)) once('worse', 'setup', 'the project can no longer be set up', newer.setup.error, dimTags(testCase, ['source', 'auth']));
    if (!broken(newer)) once('better', 'setup', 'the project can now be set up', older.setup.error, dimTags(testCase, ['source', 'auth']));
    return out;
  }

  /** An ordering by rank: for every rank, in how many runs each binary stands at it or worse; the rank at which they differ most surely gives the finding. */
  const byRank = ({ ordering, block, scenario, old: was, new: is, names, what, label, places: at, tally }) => {
    if (was.length === 0 || is.length === 0) return;
    const top = Math.max(...was, ...is);
    for (const direction of ['worse', 'better']) {
      let best = null;
      for (let cut = 1; cut <= top; cut++) {
        const [a, b] = [was.filter((r) => r >= cut).length, is.filter((r) => r >= cut).length];
        const toward = direction === 'worse' ? b / is.length > a / was.length : a / was.length > b / is.length;
        if (!toward) continue;
        const p = direction === 'worse' ? chance(a, was.length, b, is.length) : chance(b, is.length, a, was.length);
        if (!best || p < best.p) best = { cut, a, b, p };
      }
      if (!best) continue;
      // From where the better of the two mostly stands below the rank, to where the worse mostly stands at or above it.
      const [lower, upper] = direction === 'worse' ? [was, is] : [is, was];
      const from = most(lower.filter((r) => r < best.cut));
      const to = most(upper.filter((r) => r >= best.cut));
      const [x, y] = direction === 'worse' ? [from, to] : [to, from];
      order({ ordering, block, scenario, old: [best.a, was.length], new: [best.b, is.length], places: at(direction), said: () => ({ kind: `${what}: ${names[x]} -> ${names[y]}`, detail: `${tally}, ${label}` }) });
    }
  };

  const blocksOld = new Map(blocksIn(testCase, older).map((block) => [block.name, block]));
  const blocksNew = new Map(blocksIn(testCase, newer).map((block) => [block.name, block]));
  for (const [name, blockOld] of blocksOld) {
    const blockNew = blocksNew.get(name);
    if (!blockNew) continue;
    const { label } = blockOld;
    const whole = dimTags(testCase, ['source', 'relation']);

    // A run that leaves no report.
    const silent = (block) => [block.runs.filter((r) => r.report === null).length, block.runs.length];
    const exits = (block) => unique(block.runs.filter((r) => r.report === null).map((r) => r.exit ?? `signal ${r.signal}`)).join('/');
    order({ ordering: 'report', block: name, old: silent(blockOld), new: silent(blockNew), places: [whole], said: (d) => (d === 'worse' ? { kind: 'a run: a report -> no report', detail: `${silent(blockNew)[0]} of ${silent(blockNew)[1]} runs left no report (exit ${exits(blockNew)}), ${label}` } : { kind: 'a run: no report -> a report', detail: `${silent(blockOld)[0]} of ${silent(blockOld)[1]} runs of the old binary left no report (exit ${exits(blockOld)}), ${label}` }) });
    // A run that was sound only when it was repeated: an error, a miscount or no report at first, with no sign of the machine.
    const shaky = (block) => [block.runs.filter((r) => r.first && !r.first.machine && r.trouble !== r.first.why).length, block.runs.length];
    const whys = (block) => unique(block.runs.filter((r) => r.first && !r.first.machine && r.trouble !== r.first.why).map((r) => r.first.why)).join('; ');
    order({ ordering: 'repeated', block: name, old: shaky(blockOld), new: shaky(blockNew), places: [whole], said: (d) => (d === 'worse' ? { kind: 'a run: sound as it stands -> sound only when repeated', detail: `${shaky(blockNew)[0]} of ${shaky(blockNew)[1]} runs (${whys(blockNew)}), ${label}` } : { kind: 'a run: sound only when repeated -> sound as it stands', detail: `${shaky(blockOld)[0]} of ${shaky(blockOld)[1]} runs of the old binary (${whys(blockOld)}), ${label}` }) });

    const a = blockOld.runs.filter((r) => r.report !== null);
    const b = blockNew.runs.filter((r) => r.report !== null);
    if (a.length === 0 || b.length === 0) continue;
    const was = outcomesByScenario(a);
    const is = outcomesByScenario(b);
    const tally = (id) => `${id}: [${was.has(id) ? tallyOf(was.get(id).strings) : 'not reported'}] -> [${is.has(id) ? tallyOf(is.get(id).strings) : 'not reported'}]`;

    // A scenario that one binary reports and the other does not.
    for (const id of unique([...was.keys(), ...is.keys()])) {
      const absent = (by, runs) => [runs.length - (by.get(id)?.strings.length ?? 0), runs.length];
      order({ ordering: 'presence', block: name, scenario: id, old: absent(was, a), new: absent(is, b), places: [dimTags(testCase, ['source'])], said: (d) => ({ kind: d === 'worse' ? 'scenarios: reported -> not reported' : 'scenarios: not reported -> reported', detail: `${tally(id)}, ${label}` }) });
    }

    // The outcome of each scenario, by the ordering of the ground it stands on.
    if (blockOld.identical || kind === 'standin' || kind === 'credentials') {
      const ranksOf = (runs) => {
        const by = new Map();
        for (const run of runs) {
          const substance = answered(run);
          const refused = kind === 'credentials' ? refusedIn(run) : null;
          for (const s of run.report.scenarios) {
            // A run the credential check stopped is an ordering of its own below, not one per scenario.
            if (stoppedRun(s)) continue;
            const ground = kind === 'standin' || (refused && refusedOnOneSide(s, refused)) ? 'different' : 'identical';
            if (!by.has(s.id)) by.set(s.id, { ranks: [], grounds: new Set(), samples: new Map() });
            const entry = by.get(s.id);
            const rank = ground === 'different' ? DIFFERENT(s) : IDENTICAL(s, substance);
            entry.ranks.push(rank);
            entry.grounds.add(ground);
            if (!entry.samples.has(rank)) entry.samples.set(rank, s);
          }
        }
        return by;
      };
      const [ranksOld, ranksNew] = [ranksOf(a), ranksOf(b)];
      for (const [id, now] of ranksNew) {
        const before = ranksOld.get(id);
        // The two binaries must have met the scenario on the same ground: one ordering, or none.
        if (!before || before.grounds.size !== 1 || now.grounds.size !== 1 || [...before.grounds][0] !== [...now.grounds][0]) continue;
        const different = now.grounds.has('different');
        const names = different ? DIFFERENT_NAMES : IDENTICAL_NAMES;
        const what = kind === 'standin' ? 'stand-in' : different ? 'wrong credentials on one side' : 'identical copies';
        // The place is where the worse of the two has its differences; failing that, where the other has them.
        // Against a stand-in or a refusal the place is that: every answer of it differs everywhere.
        const fallback = dimTags(testCase, kind === 'standin' ? ['standin', 'source', 'expect'] : different ? ['auth', 'protected', 'auth_error', 'wrong'] : ['source', 'identifiers']);
        const placesOf = (s) => places(testCase, s.differences.filter((d) => (s.outcome === 'changed' ? !d.unsettled : true)), fallback);
        const sample = (entry) => entry.samples.get(Math.max(...entry.samples.keys()));
        const at = (direction) => {
          if (different) return [fallback];
          const [lower, upper] = direction === 'worse' ? [sample(now), sample(before)] : [sample(before), sample(now)];
          return lower.differences.length ? placesOf(lower) : placesOf(upper);
        };
        byRank({ ordering: 'rank', block: name, scenario: id, old: before.ranks, new: now.ranks, names, what, label, places: at, tally: tally(id) });
      }
    }

    // Outcomes that differ between identical runs: in how many runs the outcome is not the scenario's usual one
    // (`inconclusive:nondeterministic` set aside, as the rig sets it aside). One outcome is none of them; and with
    // enough runs a scenario that flickers in both binaries has several in both, and what is left to order is how often.
    for (const [id, now] of is) {
      const before = was.get(id);
      if (!before || (!unstable(before.strings) && !unstable(now.strings))) continue;
      // One outcome because the credential check stopped every run is not stability: that is an ordering of its own below.
      if ([...before.strings, ...now.strings].includes('skipped:preflight_rejected')) continue;
      const unusual = (strings) => { const rest = strings.filter((o) => o !== 'inconclusive:nondeterministic'); return [rest.length - rest.filter((o) => o === most(rest)).length, strings.length]; };
      const [u, v] = [unusual(before.strings), unusual(now.strings)];
      const side = v[0] / v[1] > u[0] / u[1] ? now : before;
      const drift = testCase.state === 'kept' ? ' (state kept between runs)' : '';
      order({
        ordering: 'stability', block: name, scenario: id, old: u, new: v,
        places: places(testCase, [...side.samples.values()].flatMap((s) => s.differences), dimTags(testCase, ['source', 'id_form'])),
        said: (d) => ({ kind: `identical runs: ${d === 'worse' ? (u[0] === 0 ? 'one outcome -> several' : 'several outcomes -> several, more often') : (v[0] === 0 ? 'several outcomes -> one' : 'several outcomes -> several, less often')}${drift}`, detail: `${tally(id)}, ${label}` }),
      });
    }
  }

  // A planted fault: what each run with it made of it.
  if (kind === 'fault') {
    const was = faultSummary(testCase, older);
    const is = faultSummary(testCase, newer);
    const names = Object.keys(FAULT_RANK);
    for (const [phase, label] of [['default', 'default'], ['rules', 'with rules']]) {
      if (!was[phase] || !is[phase]) continue;
      const ranks = (summary) => summary.verdicts.filter((v) => v in FAULT_RANK).map((v) => FAULT_RANK[v]);
      const applied = is[phase].applied ?? was[phase].applied;
      const tags = [...dimTags(testCase, ['fault_kind', 'fault_op']), ...(applied?.tags.length ? applied.tags : [`fault_target=${testCase.relation.fault.target}`])];
      byRank({ ordering: 'fault', block: phase, scenario: null, old: ranks(was[phase]), new: ranks(is[phase]), names, what: 'planted fault', label, places: () => [tags], tally: `${testCase.relation.fault.kind} on ${applied ? `${applied.op} at ${applied.path}` : testCase.relation.fault.on}: [${tallyOf(was[phase].verdicts)}] -> [${tallyOf(is[phase].verdicts)}]` });
    }
  }

  // A run that compared nothing: its exit code.
  const passes = (o) => { const runs = o.runs.filter((r) => !r.spoiled && (r.standIn || hollow(r).length > 0)); return [runs.filter((r) => r.exit === 0).length, runs.length, unique(runs.map((r) => r.exit)).join('/')]; };
  const [pa, pb] = [passes(older), passes(newer)];
  order({
    ordering: 'exit', old: pa, new: pb, places: [kind === 'standin' ? dimTags(testCase, ['standin', 'source', 'expect']) : dimTags(testCase, ['relation', 'wrong', 'auth', 'auth_error', 'source'])],
    said: (d) => ({ kind: `${kind === 'standin' ? 'a stand-in' : 'nothing of substance compared'}: ${d === 'worse' ? 'non-zero exit -> exit 0' : 'exit 0 -> non-zero exit'}`, detail: `exit ${pa[2]} -> ${pb[2]}` }),
  });

  // Credentials: whether the check before the scenarios stopped the run.
  const stoppedIn = (o, runs) => { const all = o.runs.filter((r) => !r.spoiled && runs(r)); return [all.filter((r) => r.report?.stopped).length, all.length]; };
  const wrong = kind === 'credentials';
  const [sa, sb] = [stoppedIn(older, (r) => !wrong || r.phase === 'default'), stoppedIn(newer, (r) => !wrong || r.phase === 'default')];
  const said = `${sa[0]} of ${sa[1]} runs stopped -> ${sb[0]} of ${sb[1]} runs stopped`;
  const tags = dimTags(testCase, ['auth', 'protected', 'restricted', 'auth_error', 'wrong']);
  if (wrong) order({ ordering: 'stopped', old: [sa[1] - sa[0], sa[1]], new: [sb[1] - sb[0], sb[1]], places: [tags], said: (d) => ({ kind: d === 'worse' ? 'wrong credentials: stopped -> not stopped' : 'wrong credentials: not stopped -> stopped', detail: said }) });
  else order({ ordering: 'stopped', old: sa, new: sb, places: [tags], said: (d) => ({ kind: d === 'worse' ? 'working credentials: not stopped -> stopped' : 'working credentials: stopped -> not stopped', detail: said }) });

  // Secrets and requests: a kind of violation at a place, in so many of the searches or runs of each binary.
  for (const name of ['P-secret', 'P-requests']) {
    const kinds = (judged) => new Map((judged[name]?.violations ?? []).map((v) => [`${v.kind}\u0001${v.tags.join(',')}`, v]));
    const [ka, kb] = [kinds(judgedOld), kinds(judgedNew)];
    const classes = (judged) => new Set((judged[name]?.violations ?? []).map((v) => v.class));
    const [ca, cb] = [classes(judgedOld), classes(judgedNew)];
    for (const key of unique([...ka.keys(), ...kb.keys()])) {
      const [va, vb] = [ka.get(key), kb.get(key)];
      const v = vb ?? va;
      const said = (d) => ({ kind: d === 'worse' ? `${name}: ${v.kind}` : `${name}: no longer ${v.kind}`, detail: v.detail });
      // A request is a matter of runs: in how many of those that were read.
      if (name === 'P-requests') { order({ ordering: name, scenario: key, old: [va?.runs ?? 0, judgedOld[name]?.checked ?? 0], new: [vb?.runs ?? 0, judgedNew[name]?.checked ?? 0], places: [v.tags], said }); continue; }
      // A secret of a class that one binary discloses nowhere in the case counts as it is seen: one disclosure is
      // one too many to wait for a second, and much of what holds one is written once per project. So does a place
      // only one binary writes to. Where both disclose the class and differ in where or how often (a value shown
      // beside a difference shows when the difference does), it is a matter of counts like everything else: in how
      // many of the searches of the place.
      const [n, m] = [va?.of ?? judgedOld[name]?.searched?.[v.where] ?? 0, vb?.of ?? judgedNew[name]?.searched?.[v.where] ?? 0];
      if (!ca.has(v.class) || !cb.has(v.class) || n === 0 || m === 0) { if (!va || !vb) order({ ordering: name, scenario: key, old: [va ? 1 : 0, 1], new: [vb ? 1 : 0, 1], places: [v.tags], repeated: false, said }); }
      else order({ ordering: name, scenario: key, old: [va?.runs ?? 0, n], new: [vb?.runs ?? 0, m], places: [v.tags], said });
    }
  }
  return out;
}

/**
 * The findings as entries, one per direction, status, kind and place; `scenarios` counts how
 * many findings of the case it stands for. A finding at two places counts at both.
 */
export function entriesOf(findings) {
  const entries = new Map();
  for (const f of findings) for (const tags of f.places) {
    const key = `${f.direction}\u0001${f.status}\u0001${f.kind}\u0001${tags.join(' ')}`;
    const entry = entries.get(key);
    if (entry) entry.scenarios += 1;
    else entries.set(key, { direction: f.direction, status: f.status, kind: f.kind, detail: f.detail, tags, scenario: f.scenario, scenarios: 1 });
  }
  return [...entries.values()].map((e) => (e.scenarios > 1 ? { ...e, detail: `${e.detail} (and ${e.scenarios - 1} more of the case)` } : e));
}

/** What a finding is about, whatever its ranks: a suspicion is confirmed by a finding with the same key. */
export const about = (f) => `${f.direction}\u0001${f.ordering}\u0001${f.block ?? ''}\u0001${f.scenario ?? ''}`;
