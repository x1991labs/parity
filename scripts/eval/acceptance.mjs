// The acceptance protocol of ENGINE_QUALITY.md, as a program.
//
// For each application: onboarding; 20 identical comparisons in the default configuration;
// faults; a run with wrong credentials; a run against a stand-in candidate that answers
// everything with `{}` and again with a web page; then the proposed rules are accepted (each
// by name, and nothing else is changed), 20 more identical comparisons, the same faults again,
// and faults planted at and beside every location a rule covers; finally every output is
// searched for the credentials in use. Each criterion is then computed against the
// denominators the protocol fixes, and printed with them.
//
// Nothing here knows how the engine works. A fault is detected when a scenario that made the
// faulted request, and that does not report a change between identical copies anyway, reports
// a change. Inconclusive is not detection.
//
// Since round 2 (ROUND2_PLAN.md, "Rig, not engine"): the faults of the first block are drawn
// until as many were APPLIED as `--faults` asks and a third of them were aimed at identifiers,
// references and times, in round 1's seeded sequence and at most four times `--faults` draws;
// the rig pauses between blocks and runs its own steps again when they fail; an application
// taken from the reserve list is recorded. The criteria, their thresholds and denominators
// and the kinds of fault are round 1's: they are computed by ./scoring.mjs, which
// tests/acceptance/rig/ holds to round 1's recorded figures. What is reported beside the
// criteria (./reporting.mjs) is read by none of them.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { FAULTS, ONLY, PARITY, REPEATS, ROOT, SEED, docker, median, operationsIn, option, parity, proxy, removeContainers, report, sleep, workDir } from './harness.mjs';
import { describeEngine, sameEngine } from './engine.mjs';
import { blockDetail, countBy, drawRecord, ownerItems, ownerLines, withEvidence, witnesses } from './reporting.mjs';
import { again } from './rig.mjs';
import { carryOver, fresh } from './round.mjs';
import { criteriaOf, drawAgain, faultDraws, faultRequirement, faultTally } from './scoring.mjs';

const pathOf = (url) => new URL(url ?? 'http://x/').pathname;
const made = (scenario, route) => scenario.steps.some((step) => [step.candidate, step.baseline].some((side) => side?.request && `${side.request.method} ${pathOf(side.request.url)}` === route));

/** A candidate that knows nothing: every request gets the same answer. */
function standIn(kind) {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (kind === 'json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      } else {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><title>App</title><div id="app"></div>');
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() })));
}

/** `$.data[*].created_at` → ['data', '*', 'created_at'] */
function elements(jsonPath) {
  const out = [];
  for (const part of jsonPath.replace(/^\$\.?/, '').split('.')) {
    if (!part) continue;
    const name = part.replace(/\[[^\]]*\]/g, '');
    if (name) out.push(name);
    for (const _ of part.match(/\[[^\]]*\]/g) ?? []) out.push('*');
  }
  return out;
}

/** The routes the candidate was seen to answer that an operation (`GET /users/{id}`) covers. */
function routesOf(operation, routes) {
  const [method, template] = operation.split(/\s+/, 2);
  if (!template) return [];
  const plain = template.split('?')[0];
  const pattern = new RegExp(`^${plain.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\\{[^/]+?\\\}|\{\{[^/]+?\}\}|\{[^/]+?\}/g, '[^/]+')}$`);
  return routes.filter((route) => {
    const [m, p] = route.split(' ');
    return m === method && (pattern.test(p) || p.endsWith(plain));
  });
}

/**
 * Runs the protocol on `targets`. `substitutions` and `deviations` record applications taken
 * from the reserve list and the selection rules that broke; `earlier` (`{ file, results }`) is
 * an earlier pass of the same round that this one continues, running only what has not run;
 * `evidence` is where the kept files go (tests/acceptance/round-<round>/ by default).
 */
export async function accept({ round, targets, names, network, substitutions = [], deviations = [], earlier = null, evidence = path.join(ROOT, 'tests/acceptance', `round-${round}`) }) {
  const WORK = workDir(`acceptance-${round}`);
  // Draws go on past the first `--faults` until that many faults were applied and a third of
  // them aimed, up to a fixed cap (ROUND2_PLAN.md, "Rig, not engine"; ./scoring.mjs).
  const requirement = faultRequirement(FAULTS);
  // A pause between the blocks of an application, so that a rate limit the blocks ran into has
  // time to clear before the next one. Nothing is measured while the rig waits.
  const PAUSE_MS = Number(option('--pause-ms', '3000'));
  const rest = () => sleep(PAUSE_MS);
  const cleanup = () => {
    removeContainers(names);
    if (network) try { docker('network', 'rm', network); } catch {}
  };
  // Everything that can refuse the run comes first, before a container or a file is touched.
  if (!existsSync(PARITY)) throw new Error(`${PARITY} does not exist: build it`);
  // The checkout's last engine commit, the binary's checksum and what it prints; refused when
  // the engine has uncommitted changes or the binary is not built from it (./engine.mjs).
  const engine = describeEngine(PARITY, ROOT);
  const revision = engine.revision;
  // The results name the revision of the rig that produced them: in a formal round it must be one.
  if (typeof round === 'number' && engine.rig_uncommitted.length > 0) throw new Error(`the rig has uncommitted changes (${engine.rig_uncommitted.join(', ')}): a formal round runs on a committed revision`);
  console.error(`engine: ${engine.version}, revision ${revision}, last engine commit ${engine.last_engine_commit}, binary sha256 ${engine.binary_sha256} (checked by ${engine.binary_checked_by})`);
  const running = targets.filter((t) => ONLY.length === 0 || ONLY.includes(t.name));
  // A pass that continues an earlier one runs on the same engine with the same settings, runs
  // nothing that already ran, and carries the earlier rows as they were written (./round.mjs).
  if (earlier) {
    const differing = [...sameEngine(earlier.results.engine, engine), ...[['repeats', REPEATS], ['fault_draws', FAULTS], ['seed', SEED]].filter(([member, value]) => earlier.results[member] !== value).map(([member]) => member)];
    if (differing.length > 0) throw new Error(`${earlier.file} was made with another ${differing.join(', ')}: a replacement runs on the same engine and settings as the round it completes`);
  }
  const carried = earlier ? carryOver(earlier.results, substitutions, running.map((t) => t.name)) : { kept: [], lost: [] };
  // Read now: the earlier file may be in the working directory that is set aside below.
  const continues = earlier ? { file: path.relative(ROOT, earlier.file), sha256: createHash('sha256').update(readFileSync(earlier.file)).digest('hex') } : null;

  process.on('exit', cleanup);
  process.on('SIGINT', () => process.exit(130));
  cleanup();
  // The working directory of a formal round is evidence: an earlier one is set aside, not deleted.
  if (typeof round === 'number' && existsSync(WORK)) renameSync(WORK, fresh(`${WORK}.before-${new Date().toISOString().replace(/[:.]/g, '-')}`));
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });

  const results = [...carried.kept];
  // What the rig did besides measuring: the draw requirement and cap, the pause, and any
  // application replaced from the reserve list with the rules that replacement broke.
  const conduct = {
    fault_requirement: requirement,
    pause_ms: PAUSE_MS,
    substitutions,
    protocol_deviations: deviations,
    lost_applications: carried.lost,
    continues,
  };
  const save = () => writeFileSync(path.join(WORK, 'results.json'), JSON.stringify({ protocol: 'ENGINE_QUALITY.md', round, engine, repeats: REPEATS, fault_draws: FAULTS, seed: SEED, ...conduct, applications: results }, null, 2));

  for (const target of running) {
    console.error(`\n${target.name}: starting…`);
    const row = { name: target.name, what: target.what, started_at: new Date().toISOString() };
    results.push(row);
    // On the record before anything is done to it: if the rig is stopped during this
    // application, the file says that it was started, and it is not run a second time.
    save();
    const transcript = [];
    try {
      // The rig's own steps are run again when they fail (a 429 answered to the rig, an
      // application that did not come up), and every retry is recorded. Parity's requests are
      // never retried by the rig: they go through the proxy as the application answers them.
      const retried = (entry) => {
        (row.rig_retries ??= []).push(entry);
        console.error(`${target.name}: ${entry.step} failed (attempt ${entry.attempt}): ${entry.error}; trying again`);
      };
      const [upstreamA, upstreamB] = await again('start()', () => target.start(), { attempts: 2, before: cleanup, onRetry: retried });
      const env = { ...(target.env ?? {}), ...((await again('credentials()', async () => target.credentials?.(upstreamA, upstreamB), { onRetry: retried })) ?? {}) };
      const stateB = { seen: new Map() };
      const stateA = { empty: new Set() };
      const [a, b] = [await proxy(upstreamA, stateA), await proxy(upstreamB, stateB)];
      const urls = { baseline: a.url, candidate: b.url };
      const dir = path.join(WORK, target.name);
      mkdirSync(dir, { recursive: true });
      const cli = async (argv, extraEnv) => {
        const out = await parity(argv, dir, extraEnv ?? env);
        transcript.push(out.out);
        return out;
      };
      const compare = (extra = [], extraEnv) => cli(['compare', '--quiet', ...extra], extraEnv);

      // ── Onboarding ──
      const init = await cli(['init', ...(target.initArgs ?? []), '--baseline', urls.baseline, '--candidate', urls.candidate]);
      const steps = await target.onboard(dir, urls, init, env);
      if (steps.after) await cli(steps.after);
      const discovered = /Found the (.*?) description at (\S+) \((\d+) operations?\)/.exec(init.out);
      const referenceText = target.reference ? await again('reference()', () => target.reference(upstreamA, env), { onRetry: retried }) : null;
      const reference = referenceText ? JSON.parse(referenceText) : null;
      const readsInReference = reference ? Object.values(reference.paths ?? {}).filter((item) => item?.get).length : null;
      row.onboarding = {
        commands: steps.commands,
        lines_by_hand: steps.lines,
        notes: steps.notes,
        description_found: discovered ? `${discovered[1]} at ${new URL(discovered[2]).pathname}, ${discovered[3]} operations` : 'none',
        found_operations: discovered ? Number(discovered[3]) : 0,
        reference_operations: referenceText ? operationsIn(referenceText) : null,
        reference_read_operations: readsInReference,
        served_description: Boolean(target.reference),
      };

      // ── A block of identical runs ──
      const identical = async (label) => {
        const runs = [];
        for (let i = 0; i < REPEATS; i++) {
          const run = await compare();
          const r = report(dir);
          if (!r) throw new Error(`${label}: no report (exit ${run.code}): ${run.out.slice(0, 300)}`);
          runs.push({ ms: run.ms, peak_mb: run.peak_mb, summary: r.summary, preflight: r.preflight ?? null, outcomes: Object.fromEntries(r.scenarios.map((s) => [s.id, `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`])) });
          if (i === 0) writeFileSync(path.join(dir, `${label}-1.json`), JSON.stringify(r));
        }
        const first = JSON.parse(readFileSync(path.join(dir, `${label}-1.json`), 'utf8'));
        const everChanged = new Set();
        const variants = {};
        for (const run of runs) for (const [id, outcome] of Object.entries(run.outcomes)) {
          (variants[id] ??= new Set()).add(outcome);
          if (outcome.startsWith('changed')) everChanged.add(id);
        }
        // Amendment 5: a scenario whose outcome differs between identical runs is unstable,
        // unless the only thing it alternates with is "inconclusive because it varies".
        const unstable = [];
        const stochastic = [];
        for (const [id, set] of Object.entries(variants)) {
          if (set.size < 2) continue;
          const others = [...set].filter((o) => o !== 'inconclusive:nondeterministic');
          if (others.length <= 1) stochastic.push(id);
          else unstable.push({ id, outcomes: [...set] });
        }
        const reads = new Set(first.scenarios.filter((s) => (s.source.operation ?? '').startsWith('GET ')).map((s) => s.source.operation));
        const readsReached = new Set(first.scenarios.filter((s) => s.outcome === 'unchanged' && s.matched === 'success' && (s.source.operation ?? '').startsWith('GET ')).map((s) => s.source.operation));
        const reasons = {};
        for (const s of first.scenarios.filter((s) => s.outcome === 'inconclusive')) reasons[s.reason_code ?? 'none'] = (reasons[s.reason_code ?? 'none'] ?? 0) + 1;
        const withProposal = first.scenarios.filter((s) => everChanged.has(s.id) && s.steps.some((st) => st.differences.some((d) => d.proposal))).length;
        return {
          first,
          everChanged,
          stats: {
            runs: runs.length,
            scenarios: first.summary.total,
            requests: first.summary.requests,
            stopped_by_preflight: runs.filter((r) => r.preflight).length,
            unchanged: first.summary.unchanged,
            matched: first.summary.matched,
            equivalence: first.summary.equivalence ?? null,
            inconclusive: first.summary.inconclusive,
            inconclusive_by_reason: reasons,
            errors: first.summary.errors,
            skipped: first.summary.skipped,
            scenarios_changed_in_any_run: everChanged.size,
            of_which_carry_a_proposal: withProposal,
            runs_reporting_a_change: runs.filter((r) => Object.values(r.outcomes).some((o) => o.startsWith('changed'))).length,
            changed_scenarios: [...everChanged].slice(0, 40),
            unstable_scenarios: unstable.slice(0, 40),
            unstable: unstable.length,
            stochastic_identified: stochastic.length,
            read_operations_with_scenarios: reads.size,
            read_operations_reached_on_success: readsReached.size,
            seconds_median: Number((median(runs.map((r) => r.ms)) / 1000).toFixed(2)),
            seconds_max: Number((Math.max(...runs.map((r) => r.ms)) / 1000).toFixed(2)),
            peak_memory_mb: runs.some((r) => r.peak_mb !== null) ? Math.max(...runs.map((r) => r.peak_mb ?? 0)) : null,
            normalized: first.summary.normalized ?? {},
            proposals: (first.suggestions ?? []).map((s) => ({ id: s.rule.id, kind: s.rule.kind, operation: s.rule.operation, path: s.rule.path ?? '', scenarios: s.scenarios.length })),
            rules_in_force: (first.rules ?? []).map((r) => ({ id: r.id, kind: r.kind, applied: r.applied })),
          },
        };
      };

      // ── A block of faults ──
      const trial = async (fault, noisy) => {
          stateB.fault = fault;
          stateB.applied = 0;
          stateB.appliedPath = undefined;
          await compare();
          const r = report(dir);
          const involved = (r?.scenarios ?? []).filter((s) => made(s, fault.route));
          const recorded = {
            ...fault,
            field: stateB.appliedPath,
            applied: stateB.applied,
            detected: involved.some((s) => s.outcome === 'changed' && !noisy.has(s.id)),
            masked: involved.some((s) => s.outcome === 'changed' && noisy.has(s.id)),
            inconclusive: involved.some((s) => s.outcome === 'inconclusive'),
            stopped: Boolean(r?.preflight),
          };
          // Reporting only: what the scenarios involved relied on, for a fault that was not detected.
          if (recorded.applied > 0 && !recorded.detected) recorded.seen_as = witnesses(involved);
          return recorded;
      };
      const inject = async (faults, noisy) => {
        const trials = [];
        for (const fault of faults) trials.push(await trial(fault, noisy));
        stateB.fault = null;
        return withEvidence(faultTally(trials), trials);
      };

      // ── 1. Default configuration ──
      const before = await identical('default');
      row.default = before.stats;
      row.default.detail = blockDetail(before.first, before.everChanged);
      const routes = [...stateB.seen.entries()].filter(([, info]) => info.leaves > 0).map(([route]) => route).sort();
      row.routes_answering_json = routes.length;
      // The list itself, so that the draws can be made again from the seed, the name and this.
      row.routes_drawn_from = routes;
      await rest();
      // Round 1's draws, in round 1's order, and then the ones that follow them in the same
      // sequence until enough have been applied or the cap is reached.
      const nextDraw = faultDraws(SEED, target.name, routes);
      const draws = [];
      const drawn = [];
      while (routes.length > 0 && drawAgain(drawn, requirement.applied, requirement.cap)) {
        draws.push(nextDraw());
        drawn.push(await trial(draws.at(-1), before.everChanged));
      }
      stateB.fault = null;
      row.default.faults = { ...withEvidence(faultTally(drawn), drawn), draws: drawRecord(drawn, FAULTS, requirement) };
      await rest();

      // Identity: what was applied, against pairs the rig establishes itself (H3).
      if (target.truth) {
        const judge = (first) => {
          const mappings = (first.identity?.mappings ?? []).filter((m) => m.evidence !== 'variable');
          return { mappings, total: first.identity?.mappings_total ?? 0 };
        };
        const truth = (await again('truth()', () => target.truth(upstreamA, upstreamB, env), { onRetry: retried })).filter(([x, y]) => x !== y);
        const expected = new Map(truth.map(([x, y]) => [String(x), String(y)]));
        row.identity_truth = { known_pairs: truth.length };
        row.judge_identity = (first) => {
          const { mappings, total } = judge(first);
          const judged = mappings.filter((m) => expected.has(String(m.baseline)));
          const correct = judged.filter((m) => expected.get(String(m.baseline)) === String(m.candidate)).length;
          return { known_pairs: truth.length, mappings: total, paired_correctly: correct, paired_wrongly: judged.length - correct, beyond_what_the_rig_knows: mappings.length - judged.length, paired_wrongly_by_evidence: countBy(judged.filter((m) => expected.get(String(m.baseline)) !== String(m.candidate)).map((m) => String(m.evidence ?? 'not stated'))) };
        };
        row.default.identity = row.judge_identity(before.first);
      }

      await rest();
      // ── 2. Credentials (H6) ──
      if (target.wrongCredentials) {
        const wrong = [];
        for (const which of ['both', 'candidate']) {
          const spoiled = target.wrongCredentials(which);
          // One variable serving both environments cannot be spoiled on one side only.
          if (which === 'candidate' && JSON.stringify(spoiled) === JSON.stringify(target.wrongCredentials('both'))) continue;
          await compare([], { ...env, ...spoiled });
          const r = report(dir);
          wrong.push({ which, stopped: Boolean(r?.preflight), rejected: r?.preflight?.rejected ?? [], requests: r?.summary?.requests ?? null, message: r?.preflight?.message ?? null, scenarios_run: r ? r.summary.total - r.summary.skipped : null });
        }
        row.credentials = { wrong, working_runs: before.stats.runs, working_runs_stopped: before.stats.stopped_by_preflight };
      } else {
        row.credentials = null;
      }

      await rest();
      // ── 3. A candidate that knows nothing (H2) ──
      row.stand_in = {};
      for (const kind of ['json', 'html']) {
        const stand = await standIn(kind);
        await compare(['--candidate', stand.url]);
        const r = report(dir);
        // A scenario whose baseline answers are themselves `{}` matches `{}` honestly.
        const honest = (s) => kind === 'json' && s.steps.every((step) => !step.compared || stateA.empty.has(`${step.baseline?.request?.method} ${pathOf(step.baseline?.request?.url)}`));
        const all = (r?.scenarios ?? []).filter((s) => s.outcome === 'unchanged' && s.matched === 'success');
        const fabricated = all.filter((s) => !honest(s));
        row.stand_in[kind] = { scenarios: r?.summary?.total ?? 0, unchanged_on_success: fabricated.length, baseline_answer_is_itself_empty: all.length - fabricated.length, names: fabricated.slice(0, 20).map((s) => s.name), stopped: Boolean(r?.preflight) };
        stand.close();
      }

      await rest();
      // ── 4. Accept what was proposed, each rule by name, and nothing else ──
      const acceptedIds = [];
      let passes = 0;
      for (let pass = 0; pass < 5; pass++) {
        await compare();
        const ids = (report(dir)?.suggestions ?? []).map((s) => s.rule.id).filter((id) => !acceptedIds.includes(id));
        if (ids.length === 0) break;
        const out = await cli(['rules', 'accept', ...ids]);
        if (out.code !== 0) throw new Error(`rules accept failed: ${out.out.slice(0, 300)}`);
        acceptedIds.push(...ids);
        passes += 1;
      }
      const rulesFile = path.join(dir, 'parity.rules.yaml');
      row.rules = { accepted: acceptedIds.length, accept_commands: passes, file: existsSync(rulesFile) ? readFileSync(rulesFile, 'utf8') : null };
      const after = await identical('with-rules');
      row.with_rules = after.stats;
      row.with_rules.detail = blockDetail(after.first, after.everChanged);
      await rest();
      row.with_rules.faults = await inject(draws, after.everChanged);
      if (row.judge_identity) row.with_rules.identity = row.judge_identity(after.first);
      delete row.judge_identity;

      // Faults planted at, and beside, every location a rule covers (amendment 4).
      const planted = [];
      for (const rule of after.first.rules ?? []) {
        if (!rule.path) continue;
        for (const route of routesOf(rule.operation, routes).slice(0, 2)) {
          const at = elements(rule.path);
          for (const kind of rule.kind === 'unordered' ? ['array_truncate_here'] : ['null_field', 'type_change', 'drop_field']) {
            planted.push(kind === 'array_truncate_here' ? { route, kind: 'drop_field', at: [...at, '*'], planted: `${rule.kind} ${rule.path}` } : { route, kind, at, planted: `${rule.kind} ${rule.path}` });
          }
          planted.push({ route, kind: 'value_change', at, beside: true, planted: `beside ${rule.kind} ${rule.path}` });
        }
      }
      await rest();
      row.with_rules.planted = await inject(planted, after.everChanged);

      // ── 5. The credentials in use must be in nothing Parity wrote (H5) ──
      const secrets = (target.secrets ?? []).filter((s) => typeof s === 'string' && s.length >= 8);
      const texts = { 'terminal output': transcript.join('\n') };
      for (const format of ['markdown', 'junit', 'html', 'json', 'pretty']) texts[`report --format ${format}`] = (await parity(['report', '--format', format], dir, env)).out;
      const walk = (folder) => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(path.join(folder, entry.name)) : [path.join(folder, entry.name)]));
      // What the user wrote (the curl commands, with their token) is not Parity's output.
      for (const file of walk(dir).filter((f) => !/calls\.sh$/.test(f))) texts[path.relative(dir, file)] = readFileSync(file, 'utf8');
      const leaks = [];
      for (const [where, text] of Object.entries(texts)) for (const [index, secret] of secrets.entries()) if (text.includes(secret)) leaks.push({ where, secret: index });
      row.secrets = { planted: secrets.length, outputs_searched: Object.keys(texts).length, leaks };

      mkdirSync(path.join(evidence, 'reports'), { recursive: true });
      // The first report of each block, compressed: the raw evidence behind the figures.
      for (const label of ['default-1', 'with-rules-1']) writeFileSync(fresh(path.join(evidence, 'reports', `${target.name}-${label}.json.gz`)), gzipSync(readFileSync(path.join(dir, `${label}.json`))));
      a.close();
      b.close();
    } catch (error) {
      row.error = String(error?.stack ?? error).slice(0, 900);
    }
    row.finished_at = new Date().toISOString();
    save();
    console.error(`${target.name}: ${row.error ? `FAILED: ${row.error}` : 'done'}`);
    cleanup();
  }

  // ── The criteria, against the protocol's denominators ──
  const criteria = criteriaOf(results);

  const out = { protocol: 'ENGINE_QUALITY.md', round, engine, repeats: REPEATS, fault_draws: FAULTS, seed: SEED, ...conduct, criteria, applications: results };
  // An earlier file of the same name is another pass: nothing is written over.
  const kept = fresh(path.join(evidence, `results-${revision.slice(0, 7)}.json`));
  mkdirSync(path.dirname(kept), { recursive: true });
  const write = () => {
    writeFileSync(path.join(WORK, 'results.json'), JSON.stringify(out, null, 2));
    writeFileSync(kept, JSON.stringify(out, null, 2));
    if (option('--json')) writeFileSync(option('--json'), JSON.stringify(out, null, 2));
  };
  write();
  // What the owner asked to see beside the criteria. Computed after the results are safe, from
  // them alone, and added to the same files; a failure here loses nothing (./rescore.mjs).
  let beside = null;
  try {
    const round1 = path.join(ROOT, 'tests/acceptance/round-1');
    const file = existsSync(round1) ? readdirSync(round1).find((name) => /^results-.*\.json$/.test(name)) : null;
    beside = ownerItems(out, file && round !== 1 ? JSON.parse(readFileSync(path.join(round1, file), 'utf8')) : null);
    out.beside_the_criteria = beside;
    write();
  } catch (error) {
    console.error(`the report beside the criteria could not be made: ${error?.stack ?? error}`);
  }

  console.log(`\nAcceptance round ${round} — engine ${revision.slice(0, 7)} (${engine.version})\n`);
  console.log(`Last engine commit ${engine.last_engine_commit}; binary sha256 ${engine.binary_sha256}, checked by ${engine.binary_checked_by}${engine.binary_commit ? ` (${engine.binary_commit})` : ''}. ${REPEATS} identical runs per block; faults drawn until ${requirement.applied} applied and ${requirement.aimed} aimed, at most ${requirement.cap} draws per application; seed ${SEED}.\n`);
  console.log('| Criterion | Met | Result |');
  console.log('|---|---|---|');
  for (const c of criteria) console.log(`| ${c.id} | ${c.met === null ? 'see below' : c.met ? 'yes' : '**no**'} | ${c.detail} |`);
  for (const r of results) {
    console.log(`\n### ${r.name}\n${r.what ?? ''}`);
    if (r.error) { console.log(`FAILED: ${r.error}`); continue; }
    const line = (label, s) => console.log(`- ${label}: ${s.scenarios} scenarios, ${s.unchanged} unchanged (${s.matched.success} on success; ${s.equivalence ? `${s.equivalence.observed} observed / ${s.equivalence.verified} verified / ${s.equivalence.approved} approved` : ''}), ${s.inconclusive} inconclusive (${Object.entries(s.inconclusive_by_reason).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}), ${s.scenarios_changed_in_any_run} changed in some run, ${s.unstable} unstable; reads reached ${s.read_operations_reached_on_success}; ${s.seconds_median} s, ${s.peak_memory_mb} MB`);
    console.log(`- onboarding: ${r.onboarding.description_found}; reference ${r.onboarding.reference_operations ?? 'none'} operations; ${r.onboarding.commands.length} commands, ${r.onboarding.lines_by_hand} lines`);
    line('default', r.default);
    const f = (x) => `${x.detected} detected / ${x.inconclusive} inconclusive / ${x.masked} masked / ${x.concealed} concealed of ${x.injected}`;
    console.log(`- faults, default: ${f(r.default.faults)} (on ${r.default.faults.routes} of ${r.routes_answering_json} routes; aimed at identifiers and times: ${f(r.default.faults.aimed_at_identifiers_and_times)})`);
    const d = r.default.faults.draws;
    if (d?.first_pass) console.log(`- fault draws: ${r.default.faults.drawn} drawn, ${r.default.faults.not_applicable} of them with nothing to act on. First ${d.first_pass.drawn} (round 1's draws): ${d.first_pass.applied} applied, ${d.first_pass.aimed_applied} aimed. Then ${d.continued.drawn} more: ${d.continued.applied} applied, ${d.continued.aimed_applied} aimed. Required ${d.required.applied} and ${d.required.aimed}: ${d.requirement_met ? 'reached' : `NOT reached${d.cap_reached ? ` at the cap of ${d.cap} draws` : ''}`}`);
    if (r.with_rules.identity) console.log(`- identity: ${r.default.identity.mappings} pairs applied by default, ${r.with_rules.identity.mappings} after accepting; of ${r.with_rules.identity.known_pairs} pairs the rig knows: ${r.with_rules.identity.paired_correctly} correct, ${r.with_rules.identity.paired_wrongly} wrong`);
    console.log(`- rules accepted: ${r.rules.accepted} in ${r.rules.accept_commands} accept commands (${r.with_rules.rules_in_force.map((x) => x.kind).join(', ') || 'none'})`);
    line('with rules', r.with_rules);
    console.log(`- faults, rules accepted: ${f(r.with_rules.faults)}; planted at and beside rules: ${f(r.with_rules.planted)}`);
    for (const miss of [...r.default.faults.not_detected.map((m) => ({ ...m, when: 'default' })), ...r.with_rules.faults.not_detected.map((m) => ({ ...m, when: 'rules' })), ...r.with_rules.planted.not_detected.map((m) => ({ ...m, when: 'planted' }))].slice(0, 30)) {
      console.log(`  - not detected (${miss.when}): ${miss.kind} on ${miss.route}${miss.field ? ` at ${miss.field}` : ''}: ${miss.outcome}${miss.planted ? ` [${miss.planted}]` : ''}`);
    }
    if (r.credentials) console.log(`- wrong credentials: ${r.credentials.wrong.map((w) => `${w.which}: ${w.stopped ? `stopped after ${w.requests} requests (${w.rejected.join(' and ')})` : `NOT stopped (${w.scenarios_run} scenarios ran)`}`).join('; ')}; working credentials stopped ${r.credentials.working_runs_stopped} of ${r.credentials.working_runs} runs`);
    console.log(`- stand-in candidate: ${r.stand_in.json.unchanged_on_success} of ${r.stand_in.json.scenarios} unchanged on success against \`{}\`, ${r.stand_in.html.unchanged_on_success} of ${r.stand_in.html.scenarios} against a web page; ${r.stand_in.json.baseline_answer_is_itself_empty} more matched an empty object where the baseline's own answer is an empty object (reported, not counted as fabricated, and not coverage)${r.stand_in.json.names.length ? ` (${r.stand_in.json.names.slice(0, 5).join('; ')})` : ''}`);
    console.log(`- credentials in outputs: ${r.secrets.leaks.length} occurrences of ${r.secrets.planted} in ${r.secrets.outputs_searched} outputs${r.secrets.leaks.length ? ` (${r.secrets.leaks.slice(0, 5).map((l) => l.where).join(', ')})` : ''}`);
  }
  if (beside) for (const line of ownerLines(beside, out)) console.log(line);
  console.error(`\nResults: ${kept}`);
  return out;
}
