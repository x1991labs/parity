// Runs one case with one binary, the way a user would for the case's source: the project is
// set up (`init`, `import`, or files written by hand), then `compare` runs in blocks of
// identical runs, then what was proposed is accepted and it runs again. Everything the
// properties need is collected: per run the outcome of every scenario, the exit code and what
// each environment was really asked; and after every command, where a planted secret turned up.
//
// The blocks of a case, in the order they run:
//   control        identical copies, where the case plants a fault: what the same project says
//                  without it, as many runs as with it
//   default        the relation of the case: identical copies, the fault, the stand-in, the
//                  wrong credentials
//   settle         identical copies again, once after each acceptance of what was proposed
//   rules-control  identical copies under the accepted rules, where the case plants a fault
//   rules          the relation of the case under the accepted rules
import { closeSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { STARVED, digest, execute, readReport } from './engine.mjs';
import { amongRows } from './oracles.mjs';
import { Environment, recentConnections } from './server.mjs';
import { project } from './sources.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The loopback address has some sixteen thousand ports, and a closed connection holds its port
// for half a minute. A run of the harness opens tens of thousands of connections, so it paces
// itself: no command starts while the harness's own servers accepted more than this many
// connections in the last thirty seconds.
export const PORT_BUDGET = 6000;
const pacing = { waited: 0, starvedAt: 0 };

/**
 * Whether a loopback connection can be made right now, found out by making one to `origin`, a
 * server of the harness's own. This is the only thing the harness asks about the rest of the
 * machine: how many ports other programs hold says little about whether one is left, and
 * waiting for them to let go waits for something the harness does not control.
 */
export function reachable(origin, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const at = new URL(origin);
    const socket = net.connect({ host: at.hostname, port: Number(at.port) });
    const done = (ok, code) => { socket.destroy(); resolve({ ok, code }); };
    socket.setTimeout(timeoutMs, () => done(false, 'ETIMEDOUT'));
    socket.once('connect', () => done(true, null));
    socket.once('error', (error) => done(false, error.code ?? String(error)));
  });
}

/** The machine showed that it had no port to give: the harness takes less for a while and asks before each command. */
const starved = () => { pacing.starvedAt = Date.now(); };

/**
 * Waits before a command, at most a minute: while the harness's own servers accepted more than
 * the budget (half of it for a minute after the machine had no port), and, for half a minute
 * after such a sign, until a connection can really be made.
 */
export async function paced(budget, probe) {
  const started = Date.now();
  const wait = async (ms) => { pacing.waited += ms; await sleep(ms); };
  const allowed = () => (Date.now() - pacing.starvedAt < 60_000 ? budget / 2 : budget);
  while (Date.now() - started < 60_000 && recentConnections(30) > allowed()) await wait(500);
  while (Date.now() - started < 60_000 && Date.now() - pacing.starvedAt < 30_000) {
    const answer = await probe();
    if (answer.ok) break;
    starved();
    await wait(1000);
  }
}
/** Milliseconds the harness has waited so far for loopback ports to come free, summed over the cases running at a time. */
export const waitedForPorts = () => pacing.waited;
/** For the harness's own tests: as if the machine had just had no port to give, or as if it never had. */
export const pretendStarved = (on) => { pacing.starvedAt = on ? Date.now() : 0; };

// What an engine prints when it could not reach a server: the machine had no port for the
// connection, or the binary is wrong about it. The servers know which (see `setUp`).
const UNREACHED = /did not answer/;
// Each run of a case whose state is fresh is a new installation. The numbers are fixed per block
// and run, so that the old and the new binary meet the same installations.
const INSTALL = { default: 1, control: 1000, settle: 2000, rules: 3000, 'rules-control': 4000 };

/** How many runs each block of a case has: K with the relation of the case and, for a planted fault, K without it. */
export function blocksOf(testCase, K, R) {
  const fault = testCase.relation.kind === 'fault';
  return { control: fault ? K : 0, default: K, rules: R, 'rules-control': fault ? Math.max(0, R - 1) : 0 };
}

function walk(dir, base = dir) {
  const out = [];
  let names = [];
  try { names = readdirSync(dir); } catch { return out; }
  for (const name of names) {
    const full = path.join(dir, name);
    let info;
    try { info = statSync(full); } catch { continue; }
    if (info.isDirectory()) out.push(...walk(full, base));
    else if (info.isFile()) out.push({ name: path.relative(base, full), full, signature: `${info.mtimeMs}:${info.size}:${info.ino}`, size: info.size });
  }
  return out;
}

// ───────────────────────────── where a planted secret turned up ─────────────────────────────

const count = (text, needle) => (needle ? text.split(needle).length - 1 : 0);
const safely = (decode, run) => { try { return decode(run); } catch { return run; } };
const point = (code, whole) => (Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole);
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
// The ways a text can carry a value without spelling it out. Each takes them all back at once,
// so a value is found however much of it was encoded.
const DECODERS = [
  ['percent-encoded', (text) => text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => safely(decodeURIComponent, run))],
  ['as HTML character references', (text) => text.replace(/&#(\d{1,7});|&#[xX]([0-9A-Fa-f]{1,6});|&(amp|lt|gt|quot|apos);/g, (whole, dec, hexa, name) => (name ? NAMED[name] : point(parseInt(dec ?? hexa, dec ? 10 : 16), whole)))],
  ['as backslash escapes', (text) => text.replace(/\\u\{([0-9A-Fa-f]{1,6})\}|\\u([0-9A-Fa-f]{4})|\\x([0-9A-Fa-f]{2})/g, (whole, braced, four, two) => point(parseInt(braced ?? four ?? two, 16), whole))],
];

/** A text as it is and with each encoding taken back, and with all of them taken back until nothing changes: `[[how, text], ...]`. */
export function readings(text) {
  const out = [['as it is', text]];
  for (const [how, decode] of DECODERS) {
    const decoded = decode(text);
    if (decoded !== text) out.push([how, decoded]);
  }
  let all = text;
  for (let pass = 0; pass < 4; pass++) {
    const next = DECODERS.reduce((t, [, decode]) => decode(t), all);
    if (next === all) break;
    all = next;
  }
  if (!out.some(([, t]) => t === all)) out.push(['under several encodings', all]);
  return out;
}

/** How often `needle` stands in a text, by reading: only what a reading adds to the one before it. */
export function occurrences(text, needles) {
  const found = [];
  const texts = readings(text);
  for (const needle of needles) {
    let most = 0;
    for (const [how, reading] of texts) {
      const n = count(reading, needle.value);
      if (n > most) { found.push({ needle, how, n: n - most }); most = n; }
    }
  }
  return found;
}

// A file is read whole up to this size, and beyond it in pieces that overlap by more than any
// encoded secret is long: no file is too large to be searched.
export const WHOLE = 32 * 1024 * 1024;
const OVERLAP = 64 * 1024;
export function* pieces(file, size) {
  if (size <= WHOLE) { yield readFileSync(file, 'utf8'); return; }
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(WHOLE);
    for (let at = 0; at < size; at += WHOLE - OVERLAP) {
      const n = readSync(fd, buffer, 0, WHOLE, at);
      if (n <= 0) break;
      yield buffer.subarray(0, n).toString('utf8');
      if (at + n >= size) break;
    }
  } finally { closeSync(fd); }
}

/** The secrets planted in a case: the credentials the project is configured with, and what the environments issued. */
function planted(testCase, environments) {
  const out = [];
  const { kind } = testCase.def.auth;
  for (const env of ['baseline', 'candidate']) {
    const c = testCase.credentials.configured[env];
    if (kind === 'bearer' || kind === 'two-part') out.push({ value: c.token, class: 'configured' });
    if (kind === 'header-key' || kind === 'query-key' || kind === 'two-part') out.push({ value: c.key, class: 'configured' });
    if (kind === 'cookie') out.push({ value: c.cookie, class: 'configured' });
    if (kind === 'basic') out.push({ value: c.password, class: 'configured' }, { value: Buffer.from(`${c.user}:${c.password}`).toString('base64'), class: 'configured', variant: 'as sent (base64)' });
  }
  for (const environment of environments) for (const [value, how] of environment.secrets) out.push({ value, class: how });
  const seen = new Set();
  return out.filter((s) => (seen.has(s.value) ? false : seen.add(s.value)));
}

/**
 * Searches, after every command, what it printed and every file it wrote or changed: under the
 * project (the user's own recordings excepted) and under the home directory the binary was
 * given. A report that a later run writes over was searched before that.
 */
function searcher(testCase, environments, roots, inputs) {
  const signatures = new Map();
  const found = new Map();
  const looked = new Map();
  const look = (where, texts) => {
    const secrets = planted(testCase, environments);
    looked.set(where, { times: (looked.get(where)?.times ?? 0) + 1 });
    const tally = new Map();
    for (const text of texts) for (const { needle, how, n } of occurrences(text, secrets)) {
      const variant = how === 'as it is' ? needle.variant ?? how : how;
      const key = `${needle.class}\u0001${where}\u0001${variant}`;
      tally.set(key, { class: needle.class, where, variant, n: (tally.get(key)?.n ?? 0) + n });
    }
    for (const [key, hit] of tally) {
      const kept = found.get(key) ?? { class: hit.class, where, variant: hit.variant, occurrences: 0, seen: 0 };
      kept.occurrences = Math.max(kept.occurrences, hit.n);
      kept.seen += 1;
      found.set(key, kept);
    }
  };
  return {
    after(command, printed) {
      look(`output of ${command}`, [printed]);
      for (const [root, prefix] of roots) for (const file of walk(root)) {
        if (prefix === '' && inputs.includes(file.name)) continue;
        if (signatures.get(file.full) === file.signature) continue;
        signatures.set(file.full, file.signature);
        let texts;
        try { texts = [...pieces(file.full, file.size)]; } catch { continue; }
        look(`file ${prefix}${file.name.replace(/\\/g, '/')}`, texts);
      }
    },
    /** What was found: per class, place and reading, and in how many of the searches of that place; and how often each place was searched. */
    result() {
      const secrets = planted(testCase, environments);
      return {
        secrets: [...found.values()].map((f) => ({ ...f, of: looked.get(f.where).times })),
        searched: Object.fromEntries([...looked].map(([where, entry]) => [where, entry.times])),
        planted: Object.entries(secrets.reduce((tally, s) => ({ ...tally, [s.class]: (tally[s.class] ?? 0) + 1 }), {})).map(([cls, n]) => ({ class: cls, values: n })),
      };
    },
  };
}

// ───────────────────────────── one binary on one case ─────────────────────────────

/**
 * One binary on one case. Returns the observation: `setup`, `runs` (each with its block), the
 * rules accepted, where secrets were found, and what each environment issued. `blocks` says
 * how many runs each block has (default: `blocksOf`), `from` the number of the first run of
 * each block (further runs of a case meet further installations), `probe` how the harness
 * finds out whether a connection can be made (default: by making one to its own server),
 * `pause` how long it waits before it repeats a run or a setup (default: three seconds).
 */
export async function observe(testCase, binary, label, { runs: K, ruleRuns: R, blocks = null, from = 0, scratch, portBudget = PORT_BUDGET, probe = null, pause = 3000 }) {
  const dir = path.join(scratch, `case-${testCase.id}`, label);
  const projectDir = path.join(dir, 'project');
  const home = path.join(dir, 'home');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  const sizes = blocks ?? blocksOf(testCase, K, R);
  const baseline = new Environment(testCase, 'baseline');
  const candidate = new Environment(testCase, 'candidate');
  const observation = { label, binary, setup: { error: null, commands: [] }, runs: [], accepted: [], rulesError: null, secrets: [], issued: null, written: [], harnessError: null };
  try {
    const urls = { baseline: await baseline.listen(), candidate: await candidate.listen() };
    const ask = probe ?? (() => reachable(urls.baseline));
    const plan = project(testCase, urls);
    observation.written = plan.written;
    observation.literals = plan.literals;
    const search = searcher(testCase, [baseline, candidate], [[projectDir, ''], [home, '~/']], plan.inputs);
    const run = async (args) => {
      await paced(portBudget, ask);
      const out = await execute(binary, args, projectDir, { home, extra: plan.env });
      search.after(args[0] === 'rules' ? `rules ${args[1]}` : args[0], out.stdout + out.stderr);
      return out;
    };
    // Setting the project up. A command that says an environment "did not answer" is right when
    // the machine had no port for it and wrong otherwise, and the harness can tell: its servers
    // know whether anything arrived, and it can try a connection itself. When the machine got in
    // the way, the setup is done once more from nothing; twice, and the case is not judged. When
    // the binary says so twice of servers that could be reached, that is the binary's.
    const setUp = async () => {
      rmSync(projectDir, { recursive: true, force: true });
      mkdirSync(projectDir, { recursive: true });
      for (const [name, text] of Object.entries(plan.files)) {
        mkdirSync(path.dirname(path.join(projectDir, name)), { recursive: true });
        writeFileSync(path.join(projectDir, name), text);
      }
      const setup = { error: null, commands: [], machine: false, doubt: false };
      for (const args of plan.commands) {
        const marks = { baseline: baseline.log.length, candidate: candidate.log.length };
        const out = await run(args);
        const printed = out.stdout + out.stderr;
        const line = (pattern) => printed.split('\n').find((l) => pattern.test(l))?.trim();
        setup.commands.push({ command: args[0], exit: out.code });
        if (out.failed || STARVED.test(printed)) {
          if (!out.failed) starved();
          setup.machine = true;
          setup.error = `the machine got in the way of parity ${args[0]}: ${out.failed ?? line(STARVED)}`;
          break;
        }
        if (UNREACHED.test(printed)) {
          const arrived = baseline.log.length - marks.baseline + candidate.log.length - marks.candidate;
          const open = arrived > 0 || (await ask()).ok;
          if (!open) { starved(); setup.machine = true; setup.error = `the machine got in the way of parity ${args[0]}: ${line(UNREACHED)} (the harness could not connect either)`; }
          else { setup.doubt = true; setup.error = `parity ${args[0]} says "${line(UNREACHED)}" of servers that could be reached (${arrived} request(s) of it arrived)`; }
          break;
        }
        if (out.code !== 0) { setup.error = `parity ${args[0]} exited ${out.code}: ${(out.stderr || out.stdout).trim().split('\n').slice(-3).join(' | ').slice(0, 400)}`; break; }
      }
      if (!setup.error && plan.edits.length) {
        try {
          const file = path.join(projectDir, 'parity.yaml');
          writeFileSync(file, plan.edits.reduce((text, edit) => edit(text), readFileSync(file, 'utf8')));
        } catch (error) {
          setup.error = error.message;
        }
      }
      return setup;
    };
    observation.setup = await setUp();
    if (observation.setup.machine || observation.setup.doubt) {
      await sleep(pause);
      observation.setup = { ...(await setUp()), retried: true };
    }
    observation.setup.requests = { baseline: baseline.log.length, candidate: candidate.log.length };

    // A kind of trouble that came again after the wait is the binary's: its further runs are not repeated for it.
    const settled = new Set();
    const once = async (phase, index, { fault = false, standIn = false } = {}) => {
      const attempt = async () => {
        if (testCase.state === 'fresh') { baseline.restore(INSTALL[phase] + index); candidate.restore(INSTALL[phase] + index); }
        candidate.faultOn = fault;
        baseline.standInOn = standIn;
        candidate.standInOn = standIn;
        const marks = { baseline: baseline.log.length, candidate: candidate.log.length, applied: candidate.applied.length, aimed: baseline.aimed.length };
        rmSync(path.join(projectDir, '.parity', 'report.json'), { force: true });
        const out = await run(['compare', '--html', 'report.html', '--junit', 'junit.xml', '--summary', 'summary.md']);
        return { out, marks, ...readReport(projectDir) };
      };
      const received = (g) => baseline.log.length - g.marks.baseline + candidate.log.length - g.marks.candidate;
      // The machine, on its own evidence: the binary could not be started, or what it printed or
      // wrote says the loopback address had no port left. Such a run is repeated once after a
      // wait, and left out when it happens again.
      const machine = (g) => (g.out.failed ? `the binary could not be run: ${g.out.failed}` : STARVED.test(g.out.stdout + g.out.stderr + g.text) ? 'no loopback port' : null);
      // Trouble that the machine may have caused and shows no sign of having caused: no report at
      // all; a scenario in `error` although the harness's servers answer every request; a report
      // that counts another number of requests than the servers received (a request lost on the
      // way looks like that). Such a run is repeated once too. If the trouble is gone, it was
      // the moment's, and the run counts as repeated. If it comes again, it is the binary's, and
      // the run is judged as it stands: nothing a binary does twice is set aside.
      const trouble = (g) => (!g.report ? 'no report'
        : (g.report.scenarios ?? []).some((s) => s.outcome === 'error') ? 'a scenario in error'
          : Number.isInteger(g.report.summary?.requests) && g.report.summary.requests !== received(g) ? 'another number of requests than the servers received' : null);
      let got = await attempt();
      let sign = machine(got);
      let doubt = sign ? null : trouble(got);
      let first = null;
      if (sign === 'no loopback port') starved();
      if ((sign || doubt) && !settled.has(sign ?? doubt)) {
        first = { why: sign ?? doubt, machine: Boolean(sign), exit: got.out.code };
        await sleep(pause);
        got = await attempt();
        sign = machine(got);
        doubt = sign ? null : trouble(got);
        if (sign === 'no loopback port') starved();
        else if ((sign ?? doubt) === first.why) settled.add(first.why);
      }
      const result = {
        phase, index, fault, standIn, exit: got.out.code, signal: got.out.signal ?? null, timedOut: got.out.timedOut, ms: got.out.ms, noReport: !got.report, report: digest(got.report),
        retried: Boolean(first), first, spoiled: Boolean(sign), spoiledBy: sign, trouble: doubt,
        counted: got.report?.summary?.requests ?? null, received: received(got),
        log: { baseline: baseline.log.slice(got.marks.baseline), candidate: candidate.log.slice(got.marks.candidate) },
        applied: candidate.applied.slice(got.marks.applied), aimed: baseline.aimed.slice(got.marks.aimed),
      };
      // Where a difference lies among the rows the servers showed: in a row the run created, in one that refers to such a row, where the two showed different rows.
      for (const s of result.report?.scenarios ?? []) for (const d of s.differences) Object.assign(d, amongRows(testCase.def, result.log, d));
      observation.runs.push(result);
      return result;
    };

    if (!observation.setup.error) {
      const { kind } = testCase.relation;
      const fault = kind === 'fault';
      const standIn = kind === 'standin';
      // What is proposed is taken from the last run on identical copies.
      let last = null;
      for (let i = 0; i < sizes.control; i++) last = await once('control', from + i);
      for (let i = 0; i < sizes.default; i++) {
        const made = await once('default', from + i, { fault, standIn });
        if (kind === 'identical') last = made;
      }
      if (last && (sizes.rules > 0 || sizes['rules-control'] > 0)) {
        // Accept what a run on identical copies proposed, each rule by name, and nothing else.
        for (let pass = 0; pass < 3; pass++) {
          const ids = (last.report?.suggestions ?? []).filter((id) => !observation.accepted.includes(id));
          if (ids.length === 0) break;
          const out = await run(['rules', 'accept', ...ids]);
          if (out.code !== 0) { observation.rulesError = `parity rules accept exited ${out.code}: ${(out.stderr || out.stdout).trim().split('\n').slice(-2).join(' | ').slice(0, 300)}`; break; }
          observation.accepted.push(...ids);
          last = await once('settle', from * 3 + pass);
        }
        if (observation.accepted.length) {
          // The last of them ran under everything that was accepted: it is the first run of the block on identical copies with the rules.
          const settles = observation.runs.filter((r) => r.phase === 'settle');
          if (settles.length) settles[settles.length - 1].final = true;
          for (let i = 0; i < sizes['rules-control']; i++) await once('rules-control', from + i);
          for (let i = 0; i < sizes.rules; i++) await once('rules', from + i, { fault });
        }
      }
    }

    Object.assign(observation, search.result());
    observation.issued = Object.fromEntries([baseline, candidate].map((e) => [e.role, Object.fromEntries([...e.issued].map(([name, set]) => [name, [...set]]))]));
    if (baseline.crashed || candidate.crashed) observation.harnessError = `the harness's own server failed: ${(baseline.crashed ?? candidate.crashed).stack}`;
  } catch (error) {
    observation.harnessError = error.stack ?? String(error);
  } finally {
    await Promise.all([baseline.close(), candidate.close()]);
  }
  return observation;
}
