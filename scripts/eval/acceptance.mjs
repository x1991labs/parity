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
// and the kinds of fault are round 1's: what is read out of a report is in ./observing.mjs
// and the criteria are computed from it by ./scoring.mjs, and tests/acceptance/rig/ holds
// both to round 1's recorded figures and to the round 1 program. What is reported beside the
// criteria (./reporting.mjs) is read by none of them.
//
// What a round cannot undo is refused before anything is started (./round.mjs): running an
// application a second time, starting a stopped round again from nothing, replacing an
// application the engine failed on. Each row says how far its application got and, if it
// failed, at which step and whose step that was; and what the proxy between Parity and the
// application did besides passing requests on is saved with it.
//
// Since the owner's amendment of 29 November 2026, 04:48 UTC (ENGINE_QUALITY.md §10): the
// state.reset configuration an application needs is written into its project as a user would
// write it, so that Parity returns both environments to their starting state before every
// comparison; each of its lines is counted as written by hand and each command the user runs
// once for it as a command (S5). An application that has none says why it needs none. After
// everything a criterion reads, the identical runs are made once more with that configuration
// taken out and nothing restored: the state-drift experiment, reported beside H4 and counted
// by no criterion. Before and after each of its runs the rig reads the application's state
// itself, without Parity, at what the scenarios depend on, and a scenario whose outcome
// differed between two runs is drift when the state was seen to change there between those
// runs, and unexplained without reset otherwise (./state.mjs). A criterion that had nothing
// to count is printed as not measured, never as met (./reporting.mjs, `notMeasured`).
//
// What the amendment changed in this file is how the runs are conducted, never how they are
// read: the block of identical runs is the loop it was, and what it hands to `blockOf` is
// what it handed before (tests/acceptance/rig/amended.test.mjs).
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { promisify } from 'node:util';
import { FAULTS, ONLY, PARITY, REPEATS, ROOT, SEED, docker, option, parity, proxy, relayRecord, removeContainers, report, sleep, workDir } from './harness.mjs';
import { describeEngine, rigDiffers, sameEngine } from './engine.mjs';
import { blockOf, faultRoutes, faultSeen, identityJudge, onboardingOf, plantedFaults, runOf, secretsIn, standInFigures, wrongRun } from './observing.mjs';
import { blockDetail, countBy, drawRecord, driftLines, metCell, notMeasured, notScoredLines, ownerItems, ownerLines, proxyLine, withEvidence, withoutReportLines, witnesses } from './reporting.mjs';
import { again, requestRetries } from './rig.mjs';
import { RIG_STEPS, carryOver, fresh, leftBehind, refusal } from './round.mjs';
import { criteriaOf, drawAgain, faultDraws, faultRequirement, faultTally } from './scoring.mjs';
import { calibrate, dependencies, driftOf, resetOf, watch, whereOf, withResetCommands, withoutReset, writeReset } from './state.mjs';

const execute = promisify(execFile);
/** A pattern for `compare --filter` that no scenario's name or id matches: the comparison then carries out the state.reset and nothing else. */
const NO_SCENARIO = 'no-scenario-has-this-name-c41f7a';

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

/**
 * Runs the protocol on `targets`. `substitutions` and `deviations` record applications taken
 * from the reserve list and the selection rules that broke; `earlier` (`{ file, results }`) is
 * an earlier pass of the same round that this one continues, running only what has not run;
 * `evidence` is where the kept files go (tests/acceptance/round-<round>/ by default);
 * `rigMayDiffer` says that the operator allows a continuation on another revision of the rig
 * than the one the earlier pass ran on (`--although-the-rig-changed`); `amended` that the
 * pass is run under the protocol of ENGINE_QUALITY.md §10 (round 2 and everything after it);
 * `title` is printed above the results and saved with them, and `prefix` begins the name of
 * every file that is kept (a regression check says what it is in both).
 */
export async function accept({ round, targets, names, network, substitutions = [], deviations = [], earlier = null, evidence = path.join(ROOT, 'tests/acceptance', `round-${round}`), rigMayDiffer = false, amended = typeof round === 'number' && round >= 2, title = null, prefix = '' }) {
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
  // ENGINE_QUALITY.md §10, from round 2 on: the identical runs are made from an equivalent
  // state, restored by Parity's own state.reset. An application compared with writes changes
  // its state with every run; without a reset configuration its runs would be counted
  // against H4 for what the amendment says is not instability.
  if (amended) {
    const mine = targets.filter((t) => ONLY.length === 0 || ONLY.includes(t.name));
    const bare = mine.filter((t) => t.traits?.writes && !t.stateReset);
    if (bare.length > 0) throw new Error(`${bare.map((t) => t.name).join(', ')}: compared with writes, and the target declares no state.reset configuration (\`stateReset\`). ENGINE_QUALITY.md §10: from round 2 on both environments are returned to an equivalent state before each identical run through the product's own state.reset, and every line of that configuration is counted. Nothing was started`);
    // An application with no reset has a reason, with the evidence for it: none is left out by default.
    const silent = mine.filter((t) => !t.stateReset && !t.noStateReset);
    if (silent.length > 0) throw new Error(`${silent.map((t) => t.name).join(', ')}: the target declares neither a state.reset configuration (\`stateReset\`) nor why it needs none (\`noStateReset\`). ENGINE_QUALITY.md §10: every application is returned to an equivalent state before each identical run, unless it is shown that nothing a run does changes its state. Nothing was started`);
  }
  if (!existsSync(PARITY)) throw new Error(`${PARITY} does not exist: build it`);
  // A numbered round is one pass. Whatever an earlier pass left in its working directory, a
  // completed pass or one that was stopped, must be accounted for by the pass this one
  // continues: an application that is not would be run a second time.
  if (typeof round === 'number') {
    const unaccounted = leftBehind(path.join(WORK, 'results.json'), earlier?.results ?? null);
    if (unaccounted.length > 0) throw refusal(unaccounted, path.join(WORK, 'results.json'), round);
  }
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
  // The rows carried over were measured by the rig as it was and are scored again by the rig
  // as it is. What the earlier pass recorded of its revision is compared: a rig that differs
  // is refused unless the operator allows it, and then it is in the results and printed.
  let rigBetweenPasses = null;
  if (earlier) {
    const before = earlier.results.engine?.revision ?? null;
    const files = rigDiffers(ROOT, before, revision);
    rigBetweenPasses = { earlier_revision: before, revision, files_that_differ: files };
    if (before && (files === null || files.length > 0)) {
      if (!rigMayDiffer) throw new Error(`${earlier.file} was made by another revision of the rig (${files === null ? `${before}, which this checkout does not have` : `${files.join(', ')} differ between ${before.slice(0, 12)} and ${revision.slice(0, 12)}`}): its rows would be scored by a rig that did not measure them. To continue all the same, recorded in the results and printed: --although-the-rig-changed`);
      rigBetweenPasses.allowed_by_the_operator = true;
    }
  }
  const carried = earlier ? carryOver(earlier.results, substitutions, running.map((t) => t.name)) : { kept: [], lost: [] };
  // Read now: the earlier file may be in the working directory that is set aside below.
  const continues = earlier ? { file: path.relative(ROOT, earlier.file), sha256: createHash('sha256').update(readFileSync(earlier.file)).digest('hex') } : null;

  process.on('exit', cleanup);
  process.on('SIGINT', () => process.exit(130));
  cleanup();
  // The working directory of a formal round is evidence: an earlier one is set aside, not deleted.
  const setAside = typeof round === 'number' && existsSync(WORK) ? fresh(`${WORK}.before-${new Date().toISOString().replace(/[:.]/g, '-')}`) : null;
  if (setAside) renameSync(WORK, setAside);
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
    // Where the working directory of the pass before this one was put, when there was one.
    working_directory_set_aside: setAside,
    // The revision of the rig the pass before this one ran on, and what of the rig differs from it.
    rig_between_passes: rigBetweenPasses,
  };
  // What the pass is, said in its results: its title when it has one (a regression check is
  // never to be taken for a round), and that it was conducted under the amended protocol.
  const said = { ...(title ? { title } : {}), ...(amended ? { amendment: 'ENGINE_QUALITY.md §10: equivalent state before each identical run through the product\'s own state.reset, its configuration counted as written by hand; the state-drift experiment beside H4' } : {}) };
  // Written whole or not at all: a pass stopped in the middle of a write leaves the file as it was.
  const whole = (file, text) => {
    writeFileSync(`${file}.writing`, text);
    renameSync(`${file}.writing`, file);
  };
  const save = () => whole(path.join(WORK, 'results.json'), JSON.stringify({ protocol: 'ENGINE_QUALITY.md', round, ...said, engine, repeats: REPEATS, fault_draws: FAULTS, seed: SEED, ...conduct, applications: results }, null, 2));

  for (const target of running) {
    console.error(`\n${target.name}: starting…`);
    // `reached`: the step of the protocol the application is at and how often the engine has
    // been run on it, saved at every step. If the rig is stopped, the row says how far it got.
    const row = { name: target.name, what: target.what, started_at: new Date().toISOString(), reached: { step: 'start()', engine_runs: 0 } };
    // What the selection says of it (the round 2 targets do): reporting only.
    if (target.traits) row.compared_with_writes = Boolean(target.traits.writes);
    results.push(row);
    // The requests of the rig's own that are sent again from here on belong to this application.
    requestRetries();
    // On the record before anything is done to it: if the rig is stopped during this
    // application, the file says that it was started, and it is not run a second time.
    save();
    const at = (step) => {
      row.reached.step = step;
      save();
    };
    const runEngine = async (argv, cwd, env) => {
      row.reached.engine_runs += 1;
      // On the record before the engine first meets the application: a rig stopped during
      // that very run must not leave a row that says the engine never ran on it.
      if (row.reached.engine_runs === 1) save();
      try {
        return await parity(argv, cwd, env);
      } catch (error) {
        // The process could not be started (./harness.mjs, `started`): nothing of the engine ran.
        if (error?.whose === 'rig') row.reached.engine_runs -= 1;
        throw error;
      }
    };
    // A failure that is the engine's own: it wrote no report, or refused its own proposals.
    const engineFailed = (message) => Object.assign(new Error(message), { whose: 'engine' });
    const transcript = [];
    let relayed = null;
    // Closed whatever becomes of the application: a proxy left listening keeps the program from ending.
    const proxies = [];
    try {
      // The rig's own steps are run again when they fail (a 429 answered to the rig, an
      // application that did not come up), and every retry is recorded. Parity's requests are
      // never retried by the rig: they go through the proxy as the application answers them.
      const retried = (entry) => {
        (row.rig_retries ??= []).push(entry);
        console.error(`${target.name}: ${entry.step} failed (attempt ${entry.attempt}): ${entry.error}; trying again`);
      };
      const started = await again('start()', () => target.start(), { attempts: 2, before: cleanup, onRetry: retried });
      const [upstreamA, upstreamB] = started;
      // What the target had to do to bring the application up, when it says so (a container
      // that stopped during its own set-up and was started again).
      if (started.notes?.length) row.start_notes = [...started.notes];
      at('credentials()');
      const env = { ...(target.env ?? {}), ...((await again('credentials()', async () => target.credentials?.(upstreamA, upstreamB), { onRetry: retried })) ?? {}) };
      at("the rig's proxies");
      const stateB = { seen: new Map() };
      const stateA = { empty: new Set() };
      // `connections`: 'own' for an application known to end every connection itself (./harness.mjs).
      const a = await proxy(upstreamA, stateA, { connections: target.connections });
      proxies.push(a);
      const b = await proxy(upstreamB, stateB, { connections: target.connections });
      proxies.push(b);
      relayed = () => ({ baseline: relayRecord(stateA), candidate: relayRecord(stateB) });
      const urls = { baseline: a.url, candidate: b.url };
      const dir = path.join(WORK, target.name);
      mkdirSync(dir, { recursive: true });
      const cli = async (argv, extraEnv) => {
        const out = await runEngine(argv, dir, extraEnv ?? env);
        transcript.push(out.out);
        return out;
      };
      // The report of the comparison just made, and of no other. A comparison that wrote none
      // (the engine crashed, or stopped before it had one) leaves the report of the one
      // before it in its place; read as its own, that would give one run the outcomes of
      // another. So the file is looked at before and after: one that was not written anew is
      // no report, which is what every reader below already allows for. Each such comparison
      // is recorded with the step it belongs to.
      const reportStamp = () => {
        try {
          const file = statSync(path.join(dir, '.parity/report.json'), { bigint: true });
          return `${file.ino} ${file.mtimeNs} ${file.size}`;
        } catch {
          return null;
        }
      };
      let written = false;
      const compare = async (extra = [], extraEnv) => {
        const before = reportStamp();
        const out = await cli(['compare', '--quiet', ...extra], extraEnv);
        const after = reportStamp();
        written = after !== null && after !== before;
        if (!written) (row.comparisons_without_a_report ??= []).push({ step: row.reached.step, exit: out.code });
        return out;
      };
      const reportWritten = () => (written ? report(dir) : null);

      // ── Onboarding ──
      at('parity init');
      const init = await cli(['init', ...(target.initArgs ?? []), '--baseline', urls.baseline, '--candidate', urls.candidate]);
      at('onboard()');
      const steps = await target.onboard(dir, urls, init, env);
      if (steps.after) await cli(steps.after);
      at('reference()');
      const referenceText = target.reference ? await again('reference()', () => target.reference(upstreamA, env), { onRetry: retried }) : null;
      // ── State (ENGINE_QUALITY.md §10) ──
      // What the application needs to be returned to its starting state, written into the
      // project as a user would write it. Parity carries it out before every comparison from
      // here on; the rig restores nothing. Every line of it counts as written by hand (S5).
      at('state.reset configuration');
      const reset = resetOf(await target.stateReset?.(dir, urls, env));
      if (reset) {
        writeReset(dir, reset);
        // What the user runs once by hand for the reset to have something to put back (a copy
        // of the data as it is now): run here as the user would, from the project, and counted.
        for (const command of reset.commands) {
          try {
            await execute('sh', ['-c', command], { cwd: dir, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } });
          } catch (error) {
            throw Object.assign(new Error(`${command} (run once by hand for the state.reset) failed: ${String(error?.stderr || error?.message || error).trim().slice(-300)}`), { whose: 'rig' });
          }
        }
      }
      row.onboarding = onboardingOf(reset ? { ...steps, commands: withResetCommands(steps.commands, reset), lines: steps.lines + reset.lines } : steps, init.out, referenceText, Boolean(target.reference));
      row.onboarding.state_reset = reset ? { lines: reset.lines, lines_of_configuration: reset.lines_of_configuration, lines_by_file: reset.lines_by_file, commands: reset.commands, configuration: reset.config, notes: reset.notes } : null;
      // Why an application has none, as its target records it with the evidence.
      if (!reset && target.noStateReset) row.onboarding.no_state_reset = target.noStateReset;

      // A comparison whose state.reset could not be carried out compared nothing: Parity
      // stops it before any scenario is sent. It is no run of a block and no trial of a
      // fault. It is made again, at most twice, and each time is on the record; a reset that
      // fails three times in a row fails the application, and nobody is said to be at fault.
      const comparePrepared = async (what) => {
        for (let attempt = 1; ; attempt++) {
          const out = await compare();
          const r = reportWritten();
          const status = r?.state?.status;
          if (!reset || !r || !['failed', 'differs'].includes(status)) return { run: out, r };
          const message = String(r.state.message ?? '').slice(0, 300);
          (row.state_resets_failed ??= []).push({ step: row.reached.step, attempt, status, message });
          console.error(`${target.name}: ${what}: the state.reset was not carried out (${status}: ${message}); the comparison is made again`);
          if (attempt >= 3) throw new Error(`${what}: the state.reset could not be carried out in three comparisons running (${status}: ${message})`);
          await sleep(2000);
        }
      };

      // ── A block of identical runs ──
      // `latest` is the block made last: the one H4 counts in the configuration the project
      // is in at that moment, which is what the state-drift experiment is read against.
      let latest = null;
      const identical = async (label) => {
        const runs = [];
        const states = [];
        for (let i = 0; i < REPEATS; i++) {
          const { run, r } = await comparePrepared(label);
          if (!r) throw engineFailed(`${label}: no report (exit ${run.code}): ${run.out.slice(0, 300)}`);
          runs.push(runOf(run, r));
          states.push(String(r.state?.status ?? 'not stated'));
          if (i === 0) writeFileSync(path.join(dir, `${label}-1.json`), JSON.stringify(r));
        }
        const block = blockOf(runs, JSON.parse(readFileSync(path.join(dir, `${label}-1.json`), 'utf8')));
        // §10, reporting only: what each report says of the starting state, and how many
        // scenarios of the first run change something in the application.
        block.stats.state_by_run = countBy(states);
        block.stats.mutating_scenarios = block.first.scenarios.filter((s) => s.mutating === true).length;
        // The runs themselves, for the state-drift experiment to be read against.
        latest = Object.assign(block, { runs });
        return latest;
      };

      // ── The state-drift experiment (ENGINE_QUALITY.md §10) ──
      // The block of identical runs once more, with nothing restored before any of them. It
      // begins where the runs H4 counts begin: with the state.reset configuration still in the
      // project, one comparison of no scenario at all is made, in which Parity carries out
      // its reset and nothing else; then the configuration is taken out, so that every run
      // meets what the runs before it left behind. (The rig restores nothing, here as
      // anywhere: there is no other way to have Parity reset without comparing.)
      //
      // Before the first run and after every run the rig reads the application's state
      // itself, without Parity and not through its own proxies: the reads the scenarios of
      // the block made last depend on (`dependencies`), each on its own side, with the
      // credentials the target gives. Three readings one after the other, before anything is
      // run, show what varies there by itself, which is left out of what is compared, and
      // whether reading by itself changes something that then stays (`calibrate`): the rig's
      // readings are requests too. So after them Parity restores the state once more, and
      // the reading made right after its first reset stands for what the first run starts
      // from. A scenario whose outcome differs between two runs is then drift when one of
      // its reads changed between those runs, and unexplained otherwise (`driftOf`).
      //
      // It is read against the block of identical runs made last, which is the block H4
      // counts in the configuration the project is in: there is no other to choose. The
      // configuration is put back whatever happens.
      const DRIFT_READS = Number(option('--drift-reads', '300'));
      const drifting = async () => {
        const restored = latest;
        const upstream = { baseline: upstreamA, candidate: upstreamB };
        const depends = dependencies(restored.first, DRIFT_READS);
        const observation = { reads: { baseline: depends.reads.baseline.length, candidate: depends.reads.candidate.length }, paths_not_read: depends.not_read, requests: 0, failed: 0, credentials: typeof target.authHeaders === 'function', varying_by_themselves: 0, changed_by_reading: [] };
        // One read, never waited for longer than Parity waits for an answer.
        // An answer that says "not now" (429, 502, 503, 504), or none in ten seconds, is no
        // observation: it says nothing of the state, and is counted. An answer of more than
        // 200,000 characters is taken by its checksum: it is the same or it is not.
        const read = async (side, route, again = true) => {
          if (again) observation.requests += 1;
          try {
            const res = await fetch(`${upstream[side]}${route}`, { redirect: 'manual', signal: AbortSignal.timeout(10_000), headers: { accept: 'application/json', ...(target.authHeaders?.(env, side) ?? {}) } });
            const text = await res.text();
            if ([429, 502, 503, 504].includes(res.status)) throw new Error(`answered ${res.status}`);
            if (text.length > 200_000) return { status: res.status, body: createHash('sha256').update(text).digest('hex') };
            try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
          } catch (error) {
            // A connection kept from before the application was started again is dead: a read can be made twice.
            if (again && error?.name !== 'TimeoutError' && !/^answered \d+$/.test(String(error?.message))) return read(side, route, false);
            observation.failed += 1;
            return { failed: String(error?.name === 'TimeoutError' ? 'no answer in ten seconds' : error?.cause?.code ?? error?.message ?? error).slice(0, 80) };
          }
        };
        const readAll = async () => {
          const seen = new Map();
          for (const side of ['baseline', 'candidate']) for (const { path: at, route } of depends.reads[side]) seen.set(`${side} ${at}`, await read(side, route));
          return seen;
        };
        let putBack = null;
        let started = reset ? null : 'what the comparison before it left: the application has no state.reset';
        const runs = [];
        const places = [];
        const changes = [];
        let first = null;
        try {
          // Parity's own reset, and no scenario. Its report is asked for in a file of its
          // own: a comparison that selected nothing does not write over the report of the
          // run before it. Returns what went wrong, or nothing when the reset was carried out.
          const restoreAlone = async () => {
            const apart = path.join(dir, '.parity', 'state-reset-alone.json');
            rmSync(apart, { force: true });
            await cli(['compare', '--quiet', '--filter', NO_SCENARIO, '--output', apart]);
            let alone = null;
            try { alone = JSON.parse(readFileSync(apart, 'utf8')); } catch {}
            const carriedOut = alone && ['prepared', 'equivalent'].includes(alone.state?.status) && (alone.summary?.total ?? alone.scenarios?.length ?? 0) === 0;
            return carriedOut ? null : alone ? `state ${alone.state?.status ?? 'not stated'}, ${alone.summary?.total ?? '?'} scenarios` : 'no report';
          };
          const notRestored = reset ? await restoreAlone() : null;
          // Three readings with nothing between them but a second: what varies by itself at
          // each read, and what a reading by itself changes.
          const early = await readAll();
          await sleep(1100);
          const middle = await readAll();
          await sleep(1100);
          const third = await readAll();
          const { varying: volatile, changed_by_reading: byReading } = calibrate(early, middle, third);
          observation.varying_by_themselves = [...volatile.values()].filter((set) => set.size > 0).length;
          observation.changed_by_reading = [...byReading].map(([at, where]) => ({ read: at, places: where.slice(0, 4) })).slice(0, 40);
          let before = third;
          if (reset) {
            // The readings were requests too: the state is restored once more, and the
            // reading made right after the first reset stands for what the first run starts from.
            const again = notRestored ?? (await restoreAlone());
            started = again === null ? 'the restored state: a comparison of no scenario, in which Parity carried out the state.reset and nothing else' : `what the comparison before it left: a comparison of no scenario did not carry out the state.reset (${again})`;
            if (again === null) before = early;
            putBack = withoutReset(dir, reset);
          }
          const changedSince = watch(before, volatile);
          for (let i = 0; i < REPEATS; i++) {
            const out = await compare();
            const r = reportWritten();
            if (!r) throw new Error(`no report in run ${i + 1} of ${REPEATS} (exit ${out.code}): ${out.out.slice(0, 300)}`);
            runs.push(runOf(out, r));
            places.push(whereOf(r));
            if (i === 0) first = r;
            // The first and the last report of the experiment are kept beside the others.
            if (i === 0 || i === REPEATS - 1) writeFileSync(fresh(path.join(evidence, 'reports', `${prefix}${target.name}-drift-${i === 0 ? 'first' : 'last'}.json.gz`)), gzipSync(JSON.stringify(r)));
            // What the rig sees of the state now, against what it saw before this run.
            changes.push(changedSince(await readAll()));
          }
        } finally {
          putBack?.();
        }
        // At how many reads the rig saw the state change during each run.
        observation.reads_changed_by_run = changes.map((changed) => changed.size);
        return driftOf({ runs, first, places, restored: restored.runs, reset: Boolean(reset), started, depends: depends.by_scenario, changes, observation });
      };

      // ── A block of faults ──
      const trial = async (fault, noisy) => {
          stateB.fault = fault;
          stateB.applied = 0;
          stateB.appliedPath = undefined;
          const { r } = await comparePrepared(`fault on ${fault.route}`);
          const seen = faultSeen(r, fault.route, noisy);
          const recorded = { ...fault, field: stateB.appliedPath, applied: stateB.applied, ...seen.flags };
          // Reporting only: what the scenarios involved relied on, for a fault that was not detected,
          // and that the engine wrote no report for this run (the flags are then all false, as
          // they were in round 1 for a report that could not be read).
          if (recorded.applied > 0 && !recorded.detected) recorded.seen_as = witnesses(seen.involved);
          if (!r) recorded.no_report = true;
          return recorded;
      };
      const inject = async (faults, noisy) => {
        const trials = [];
        for (const fault of faults) trials.push(await trial(fault, noisy));
        stateB.fault = null;
        return withEvidence(faultTally(trials), trials);
      };

      // ── 1. Default configuration ──
      at('identical runs, default configuration');
      const before = await identical('default');
      row.default = before.stats;
      row.default.detail = blockDetail(before.first, before.everChanged);
      const routes = faultRoutes(stateB.seen);
      row.routes_answering_json = routes.length;
      // The list itself, so that the draws can be made again from the seed, the name and this.
      row.routes_drawn_from = routes;
      at('faults, default configuration');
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
        at('truth()');
        const identity = identityJudge(await again('truth()', () => target.truth(upstreamA, upstreamB, env), { onRetry: retried }));
        row.identity_truth = { known_pairs: identity.known_pairs };
        row.judge_identity = identity.judge;
        row.default.identity = row.judge_identity(before.first);
      }

      at('runs with rejected credentials');
      await rest();
      // ── 2. Credentials (H6) ──
      if (target.wrongCredentials) {
        const wrong = [];
        const stoppedAtState = [];
        for (const which of ['both', 'candidate']) {
          const spoiled = target.wrongCredentials(which);
          // One variable serving both environments cannot be spoiled on one side only.
          if (which === 'candidate' && JSON.stringify(spoiled) === JSON.stringify(target.wrongCredentials('both'))) continue;
          await compare([], { ...env, ...spoiled });
          const r = reportWritten();
          wrong.push(wrongRun(which, r));
          // Reporting only: Parity prepares the state before it checks the credentials. A
          // reset that needs them fails first, and the run then stops there, with no preflight.
          if (r && ['failed', 'differs'].includes(r.state?.status)) stoppedAtState.push({ which, state: r.state.status, message: String(r.state.message ?? '').slice(0, 300), preflight: Boolean(r.preflight) });
        }
        row.credentials = { wrong, working_runs: before.stats.runs, working_runs_stopped: before.stats.stopped_by_preflight, ...(stoppedAtState.length > 0 ? { stopped_at_state_preparation: stoppedAtState } : {}) };
      } else {
        row.credentials = null;
      }

      at('runs against a stand-in candidate');
      await rest();
      // ── 3. A candidate that knows nothing (H2) ──
      row.stand_in = {};
      for (const kind of ['json', 'html']) {
        const stand = await standIn(kind);
        let run;
        try {
          run = await compare(['--candidate', stand.url]);
        } finally {
          stand.close();
        }
        const r = reportWritten();
        // No report is not "0 of 0 unchanged on success". The figures are what they were, and
        // the row says that nothing was measured here: H2 is then printed as not measured on
        // this application (./reporting.mjs, `notMeasured`).
        // Nor is a run that Parity stopped before any scenario because the state could not be
        // prepared: said with the figures, and H2 is then printed as not measured here too.
        row.stand_in[kind] = { ...standInFigures(kind, r, stateA.empty), ...(r ? {} : { no_report: true, exit: run.code }), ...(r && ['failed', 'differs'].includes(r.state?.status) ? { state_not_prepared: r.state.status } : {}) };
      }

      at('accepting the proposed rules');
      await rest();
      // ── 4. Accept what was proposed, each rule by name, and nothing else ──
      const acceptedIds = [];
      let passes = 0;
      for (let pass = 0; pass < 5; pass++) {
        const { r: proposing } = await comparePrepared('accepting the proposed rules');
        const ids = (proposing?.suggestions ?? []).map((s) => s.rule.id).filter((id) => !acceptedIds.includes(id));
        if (ids.length === 0) break;
        const out = await cli(['rules', 'accept', ...ids]);
        if (out.code !== 0) throw engineFailed(`rules accept failed: ${out.out.slice(0, 300)}`);
        acceptedIds.push(...ids);
        passes += 1;
      }
      const rulesFile = path.join(dir, 'parity.rules.yaml');
      row.rules = { accepted: acceptedIds.length, accept_commands: passes, file: existsSync(rulesFile) ? readFileSync(rulesFile, 'utf8') : null };
      at('identical runs, rules accepted');
      const after = await identical('with-rules');
      row.with_rules = after.stats;
      row.with_rules.detail = blockDetail(after.first, after.everChanged);
      at('faults, rules accepted');
      await rest();
      row.with_rules.faults = await inject(draws, after.everChanged);
      if (row.judge_identity) row.with_rules.identity = row.judge_identity(after.first);
      delete row.judge_identity;

      // Faults planted at, and beside, every location a rule covers (amendment 4).
      const planted = plantedFaults(after.first.rules, routes);
      at('faults planted at the rules');
      await rest();
      row.with_rules.planted = await inject(planted, after.everChanged);

      // ── 5. The credentials in use must be in nothing Parity wrote (H5) ──
      at('searching the outputs for credentials');
      const texts = { 'terminal output': transcript.join('\n') };
      for (const format of ['markdown', 'junit', 'html', 'json', 'pretty']) texts[`report --format ${format}`] = (await runEngine(['report', '--format', format], dir, env)).out;
      const walk = (folder) => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(path.join(folder, entry.name)) : [path.join(folder, entry.name)]));
      // What the user wrote (the curl commands, with their token) is not Parity's output.
      for (const file of walk(dir).filter((f) => !/calls\.sh$/.test(f))) texts[path.relative(dir, file)] = readFileSync(file, 'utf8');
      row.secrets = secretsIn(texts, target.secrets);

      at('keeping the first reports');
      mkdirSync(path.join(evidence, 'reports'), { recursive: true });
      // The first report of each block, compressed: the raw evidence behind the figures.
      for (const label of ['default-1', 'with-rules-1']) writeFileSync(fresh(path.join(evidence, 'reports', `${prefix}${target.name}-${label}.json.gz`)), gzipSync(readFileSync(path.join(dir, `${label}.json`))));

      // ── 6. The state-drift experiment (ENGINE_QUALITY.md §10) ──
      // After everything a criterion reads, and after the outputs were searched, so that no
      // figure of the row can depend on it. What goes wrong in it is recorded with it and does
      // not undo the row.
      at('state drift, without resets');
      try {
        row.state_drift = await drifting();
      } catch (error) {
        row.state_drift = { error: String(error?.message ?? error).slice(0, 600) };
      }
    } catch (error) {
      row.error = String(error?.stack ?? error).slice(0, 900);
      // The step it failed at, and whose step that was: the rig's own (its requests to the
      // application, its files), the engine's own, or not established. ./round.mjs reads this
      // when a replacement is asked for.
      row.failed = { step: row.reached.step, whose: error?.whose ?? (RIG_STEPS.includes(row.reached.step) ? 'rig' : 'not established'), engine_runs: row.reached.engine_runs };
    }
    delete row.reached;
    for (const each of proxies) try { each.close(); } catch {}
    // What the proxies did with Parity's requests besides passing them on. Reporting only.
    if (relayed) try { row.proxy = relayed(); } catch {}
    // The single requests of the rig's own that were sent again while this application was run.
    const sentAgain = requestRetries();
    if (sentAgain.length > 0) row.rig_requests_sent_again = sentAgain;
    row.finished_at = new Date().toISOString();
    save();
    console.error(`${target.name}: ${row.error ? `FAILED: ${row.error}` : 'done'}`);
    cleanup();
  }

  // ── The criteria, against the protocol's denominators ──
  const criteria = criteriaOf(results);
  // What no criterion could count because there was nothing to count: said beside them, and
  // in the table, where a criterion that measured nothing is not printed as met.
  const unmeasured = notMeasured(results);

  const out = { protocol: 'ENGINE_QUALITY.md', round, ...said, engine, repeats: REPEATS, fault_draws: FAULTS, seed: SEED, ...conduct, criteria, not_measured: unmeasured, applications: results };
  // An earlier file of the same name is another pass: nothing is written over.
  const kept = fresh(path.join(evidence, `${prefix}results-${revision.slice(0, 7)}.json`));
  mkdirSync(path.dirname(kept), { recursive: true });
  const write = () => {
    whole(path.join(WORK, 'results.json'), JSON.stringify(out, null, 2));
    whole(kept, JSON.stringify(out, null, 2));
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

  if (title) console.log(`\n${title}`);
  console.log(`\nAcceptance round ${round} — engine ${revision.slice(0, 7)} (${engine.version})\n`);
  console.log(`Last engine commit ${engine.last_engine_commit}; binary sha256 ${engine.binary_sha256}, checked by ${engine.binary_checked_by}${engine.binary_commit ? ` (${engine.binary_commit})` : ''}. ${REPEATS} identical runs per block; faults drawn until ${requirement.applied} applied and ${requirement.aimed} aimed, at most ${requirement.cap} draws per application; seed ${SEED}.\n`);
  console.log('| Criterion | Met | Result |');
  console.log('|---|---|---|');
  for (const c of criteria) console.log(`| ${c.id} | ${metCell(c, unmeasured)} | ${c.detail} |`);
  for (const r of results) {
    console.log(`\n### ${r.name}\n${r.what ?? ''}`);
    if (r.error) {
      console.log(`FAILED: ${r.error}`);
      for (const line of notScoredLines(r)) console.log(line);
      continue;
    }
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
    if (r.proxy) console.log(proxyLine(r));
    for (const line of withoutReportLines(r)) console.log(line);
    for (const line of driftLines(r)) console.log(line);
  }
  if (beside) for (const line of ownerLines(beside, out)) console.log(line);
  console.error(`\nResults: ${kept}`);
  return out;
}
