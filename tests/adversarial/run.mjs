#!/usr/bin/env node
// Runs the adversarial record: every reproduction under findings/, against one binary.
//
//   node tests/adversarial/run.mjs                    run everything, print what reproduces
//   node tests/adversarial/run.mjs --expect           compare with expected.json; non-zero on any difference
//   node tests/adversarial/run.mjs --only F05,F10     these findings only
//   node tests/adversarial/run.mjs --area identity    one area only
//   node tests/adversarial/run.mjs --record           write what was seen to expected.json
//   node tests/adversarial/run.mjs --only F05 --close NAME
//                                                     close one finding: NAME is its regression test,
//                                                     which must exist (--close may be repeated)
//
// Other options: --jobs N (scripts at a time, default 4), --timeout SECONDS (per script, default
// 300), --json FILE (the results as JSON), --logs DIR (each script's output), --verbose (print
// each script's verdict lines), --list (what would run, without running it).
//
// A reproduction exits 0 when the defect reproduces and 1 when it does not; anything else (3: its
// own control does not hold; 2: the machine got in the way; a crash, a signal, a timeout) is an
// error, and so is either verdict from a script that never started.
// The binary is PARITY_BIN, or target/debug/parity of this checkout. See README.md.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPOSITORY = path.resolve(HERE, '../..');
const FINDINGS = path.join(HERE, 'findings');
const EXPECTED = path.join(HERE, 'expected.json');
const GUARD = path.join(HERE, 'lib', 'guard.mjs');

const REPRODUCES = 'reproduces';
const NOT = 'does not reproduce';
const ERROR = 'error';
const FIXED = 'fixed';
const QUARANTINED = 'quarantined';
const EVIDENCE_ONLY = 'evidence only';
const NO_SCRIPT = 'no script';
/** What a finding is when nothing that ran decides it: only its regression test can guard it. */
const UNDECIDED = [QUARANTINED, EVIDENCE_ONLY, NO_SCRIPT];

// ───────────────────────────── arguments ─────────────────────────────

function usage(message) {
  if (message) console.error(`run.mjs: ${message}`);
  console.error('usage: node tests/adversarial/run.mjs [--expect | --record | --only F05 --close TEST [--close TEST ...] [--commit SHA]] [--only F05,F10] [--area NAME] [--jobs N] [--timeout SECONDS] [--json FILE] [--logs DIR] [--verbose] [--list]');
  process.exit(2);
}
const options = { expect: false, record: false, close: null, commit: null, only: null, area: null, jobs: 4, timeout: 300, json: null, logs: null, verbose: false, list: false };
{
  const argv = process.argv.slice(2);
  const value = (name) => { const v = argv.shift(); if (v === undefined || v.startsWith('--')) usage(`${name} needs a value`); return v; };
  while (argv.length) {
    const arg = argv.shift();
    if (arg === '--expect') options.expect = true;
    else if (arg === '--record') options.record = true;
    else if (arg === '--verbose') options.verbose = true;
    else if (arg === '--list') options.list = true;
    else if (arg === '--only') options.only = value(arg).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
    else if (arg === '--area') options.area = value(arg);
    else if (arg === '--close') options.close = [...(options.close ?? []), value(arg)];
    else if (arg === '--commit') options.commit = value(arg);
    else if (arg === '--jobs') options.jobs = Number(value(arg));
    else if (arg === '--timeout') options.timeout = Number(value(arg));
    else if (arg === '--json') options.json = path.resolve(value(arg));
    else if (arg === '--logs') options.logs = path.resolve(value(arg));
    else usage(`unknown argument ${arg}`);
  }
  if (options.expect && options.record) usage('--expect and --record cannot be combined');
  if (options.close) {
    if (options.expect) usage('--expect and --close cannot be combined');
    if (!options.only || options.only.length !== 1 || options.area) usage('--close closes one finding: name it with --only F<nn>');
    options.record = true;
  } else if (options.commit) usage('--commit goes with --close');
  if (!Number.isInteger(options.jobs) || options.jobs < 1) usage('--jobs needs a whole number of one or more');
  if (!(options.timeout > 0)) usage('--timeout needs a number of seconds');
}

// ───────────────────────────── the record on disk ─────────────────────────────

function loadFindings() {
  const findings = [];
  for (const name of readdirSync(FINDINGS).sort()) {
    const file = path.join(FINDINGS, name, 'finding.json');
    if (!existsSync(file)) continue;
    const finding = JSON.parse(readFileSync(file, 'utf8'));
    if (!name.startsWith(`${finding.id}-`)) throw new Error(`${name}/finding.json says it is ${finding.id}`);
    finding.directory = name;
    finding.file = file;
    finding.scripts = (finding.scripts ?? []).map((script) => {
      const absolute = path.resolve(FINDINGS, name, script.path);
      if (!existsSync(absolute)) throw new Error(`${name}/finding.json names ${script.path}, which does not exist`);
      return { ...script, decides: script.decides !== false, key: path.relative(FINDINGS, absolute).split(path.sep).join('/'), absolute };
    });
    findings.push(finding);
  }
  return findings.sort((a, b) => a.id.localeCompare(b.id));
}

const everyFinding = loadFindings();
const known = new Set(everyFinding.map((f) => f.id));
for (const id of options.only ?? []) if (!known.has(id)) usage(`--only names ${id}, which is not a finding`);
const areas = [...new Set(everyFinding.map((f) => f.area))].sort();
if (options.area && !areas.includes(options.area)) usage(`--area ${options.area} is not one of: ${areas.join(', ')}`);
const selected = everyFinding.filter((f) => (!options.only || options.only.includes(f.id)) && (!options.area || f.area === options.area));
const whole = selected.length === everyFinding.length;

/** Which findings list each script, over every finding and not only the selected ones, so that a shared script is known as shared. */
const sharedBy = new Map();
for (const finding of everyFinding) for (const script of finding.scripts) {
  if (!sharedBy.has(script.key)) sharedBy.set(script.key, []);
  sharedBy.get(script.key).push(finding.id);
}
/** Which findings each script decides, over every finding. */
const decidedBy = new Map();
for (const finding of everyFinding) for (const script of finding.scripts) {
  if (!script.decides) continue;
  if (!decidedBy.has(script.key)) decidedBy.set(script.key, []);
  decidedBy.get(script.key).push(finding.id);
}
const alsoDecides = (key, id) => (decidedBy.get(key) ?? []).filter((other) => other !== id);
/**
 * The findings that have no reproduction of their own: every script that decides one of them
 * also decides another finding. Such a script stops as soon as either is fixed, so the other
 * then reads as gone, and nothing notices it coming back. Finding id to the findings it shares
 * all its deciding scripts with.
 */
const sharedOnly = new Map();
for (const finding of everyFinding) {
  const deciding = finding.scripts.filter((s) => s.decides);
  if (deciding.length === 0 || deciding.some((s) => alsoDecides(s.key, finding.id).length === 0)) continue;
  sharedOnly.set(finding.id, [...new Set(deciding.flatMap((s) => alsoDecides(s.key, finding.id)))].sort());
}
const withoutTheirOwn = () => {
  const ids = selected.filter((f) => sharedOnly.has(f.id)).map((f) => `${f.id} (with ${sharedOnly.get(f.id).join(', ')})`);
  return ids.length ? `${ids.length} finding${ids.length === 1 ? ' has' : 's have'} no reproduction of ${ids.length === 1 ? 'its' : 'their'} own: ${ids.join(', ')}` : null;
};

const toRun = new Map();
for (const finding of selected) for (const script of finding.scripts) toRun.set(script.key, script.absolute);
const order = [...toRun.keys()].sort();

const expected = existsSync(EXPECTED) ? JSON.parse(readFileSync(EXPECTED, 'utf8')) : null;
if (options.expect && !expected) usage('--expect needs expected.json; write it with --record');
const flaky = new Map((expected?.flaky ?? []).map((entry) => [entry.script, entry]));

if (options.list) {
  for (const finding of selected) {
    console.log(`${finding.id}  ${finding.severity.padEnd(8)} ${finding.area.padEnd(19)} ${finding.status.padEnd(6)} ${finding.title}`);
    for (const script of finding.scripts) {
      const others = script.decides ? alsoDecides(script.key, finding.id) : [];
      console.log(`       ${script.decides ? 'decides ' : 'evidence'}  ${script.key}${others.length ? `  (also decides ${others.join(', ')})` : ''}${flaky.has(script.key) ? '  (quarantined)' : ''}`);
    }
    for (const exploration of finding.explorations ?? []) console.log(`       explores  ${path.posix.join(finding.directory, exploration.path)}`);
  }
  console.log(`\n${selected.length} findings, ${order.length} scripts`);
  if (withoutTheirOwn()) console.log(withoutTheirOwn());
  process.exit(0);
}

// ───────────────────────────── the regression test a fixed finding names ─────────────────────────────

/** Where a regression test can be: the crates (a Rust test, by the name of its function) and the end-to-end tests (by its title). */
const TEST_PLACES = [['crates', /\.rs$/], [path.join('tests', 'e2e'), /\.(mjs|js|ts)$/]];
let testFiles = null;
function everyTestFile() {
  if (testFiles) return testFiles;
  testFiles = [];
  const walk = (directory, pattern) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'target' || entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full, pattern);
      else if (pattern.test(entry.name)) testFiles.push({ file: path.relative(REPOSITORY, full), text: readFileSync(full, 'utf8') });
    }
  };
  for (const [place, pattern] of TEST_PLACES) if (existsSync(path.join(REPOSITORY, place))) walk(path.join(REPOSITORY, place), pattern);
  return testFiles;
}
/** Whether a test of that name is written somewhere: `fn name(` in a Rust file (a module path before the name is allowed), or the quoted title in an end-to-end test file. A mention in a comment is not a test. */
function testExists(name) {
  const last = name.split('::').pop().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rust = new RegExp(`\\bfn\\s+${last}\\s*\\(`);
  return everyTestFile().some(({ file, text }) => (file.endsWith('.rs') ? rust.test(text) : ["'", '"', '`'].some((quote) => text.includes(`${quote}${name}${quote}`))));
}
const testsNamedBy = (finding) => [finding.fixed_by?.test, ...(finding.fixed_by?.tests ?? [])].filter((name) => typeof name === 'string' && name.trim());
/** What is wrong with the regression tests a finding marked fixed names, or null. */
function unguarded(finding) {
  const names = testsNamedBy(finding);
  if (names.length === 0) return `${finding.id} is marked fixed and names no regression test (\`fixed_by.test\` in its finding.json)`;
  const missing = names.filter((name) => !testExists(name));
  return missing.length ? `${finding.id} is marked fixed by ${missing.map((name) => `\`${name}\``).join(', ')}, and no test of that name was found under crates/ or tests/e2e/` : null;
}

if (options.close) {
  // Before anything is run: a closing is the claim that a regression test guards the finding.
  const missing = options.close.filter((name) => !testExists(name));
  if (missing.length) {
    console.log(`${selected[0].id} was not closed: no test named ${missing.map((name) => `\`${name}\``).join(', ')} was found under crates/ or tests/e2e/. Give the name of the Rust test function, or the title of the end-to-end test, as it is written.`);
    process.exit(1);
  }
  // And its scripts having stopped must say something about it.
  if (sharedOnly.has(selected[0].id)) {
    console.log(`${selected[0].id} was not closed: it has no reproduction of its own. Every script that decides it also decides ${sharedOnly.get(selected[0].id).join(', ')}, so that they stopped says nothing about this finding. Give it a script that asserts it alone.`);
    process.exit(1);
  }
}

// ───────────────────────────── the binary ─────────────────────────────

const binary = process.env.PARITY_BIN ? path.resolve(process.env.PARITY_BIN) : path.join(REPOSITORY, 'target', 'debug', 'parity');
if (!existsSync(binary)) {
  console.error(`run.mjs: no binary at ${binary}. Build it (cargo build) or set PARITY_BIN.`);
  process.exit(2);
}
const version = spawnSync(binary, ['--version'], { encoding: 'utf8' });
if (version.status !== 0) {
  console.error(`run.mjs: ${binary} --version did not run: ${version.error?.message ?? version.stderr}`);
  process.exit(2);
}
if (!existsSync(GUARD)) {
  console.error(`run.mjs: ${GUARD} is missing: without it a script that cannot be loaded would read as "does not reproduce".`);
  process.exit(2);
}

// ───────────────────────────── running ─────────────────────────────

// Not resolved: a reproduction about a path that runs through a symbolic link needs the temporary directory as the system names it.
const scratch = mkdtempSync(path.join(tmpdir(), 'parity-adversarial-run-'));
const running = new Set();
const cleanUp = () => {
  for (const child of running) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } }
  try { rmSync(scratch, { recursive: true, force: true }); } catch { /* nothing more can be done */ }
};
process.on('exit', cleanUp);
for (const [signal, number] of [['SIGHUP', 1], ['SIGINT', 2], ['SIGTERM', 15]]) process.on(signal, () => process.exit(128 + number));

/**
 * The environment of a reproduction is made, not inherited: where programs are found, the
 * locale and the time zone come from ours; the binary, a home and a temporary directory are its
 * own. Nothing else gets through: not CI, not a token or a key, not a proxy setting.
 */
const INHERITED = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ'];
function environment(home, temporary, started) {
  // PARITY_ADVERSARIAL_STARTED is for lib/local.mjs, which writes that file and takes the name out again.
  const env = { PARITY_BIN: binary, HOME: home, TMPDIR: temporary, NO_COLOR: '1', PARITY_ADVERSARIAL_STARTED: started };
  for (const name of INHERITED) if (process.env[name] !== undefined) env[name] = process.env[name];
  return env;
}

function runScript(key, index) {
  return new Promise((resolve) => {
    const home = path.join(scratch, String(index), 'home');
    const temporary = path.join(scratch, String(index), 'tmp');
    mkdirSync(home, { recursive: true });
    mkdirSync(temporary, { recursive: true });
    // Two things keep a script that could not be loaded from reading as "does not reproduce"
    // (Node ends with exit code 1 for it, before a line of the script has run). The guard is
    // loaded first and turns the failure into exit code 70. And lib/local.mjs, which Node
    // evaluates only once the script and all it imports are loaded, writes the file named here:
    // a verdict from a script that did not write it is not believed.
    const mark = path.join(scratch, String(index), 'started');
    const started = Date.now();
    const child = spawn(process.execPath, ['--import', pathToFileURL(GUARD).href, toRun.get(key)], { cwd: temporary, env: environment(home, temporary, mark), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    running.add(child);
    let output = '';
    const keep = (chunk) => { if (output.length < 4_000_000) output += chunk; };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
      setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } }, 3000).unref();
    }, options.timeout * 1000);
    const finish = (code, signal, failure) => {
      clearTimeout(timer);
      running.delete(child);
      // Whatever the script left running in its group goes with it.
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* nothing left */ }
      const itStarted = existsSync(mark);
      try { rmSync(path.join(scratch, String(index)), { recursive: true, force: true }); } catch { /* removed at exit */ }
      const seconds = Math.round((Date.now() - started) / 100) / 10;
      let status = ERROR;
      let detail = null;
      if (failure) detail = `could not be started: ${failure.message}`;
      else if (timedOut) detail = `no result after ${options.timeout} s`;
      else if (signal) detail = `ended by ${signal}`;
      else if ((code === 0 || code === 1) && !itStarted) detail = `exit code ${code} from a script that never started: it could not be loaded, or it does not use lib/local.mjs`;
      else if (code === 0) status = REPRODUCES;
      else if (code === 1) status = NOT;
      else if (code === 3 && itStarted) detail = 'exit code 3: its control does not hold, so it could not have shown the defect';
      else detail = `exit code ${code}${itStarted ? '' : ', before the script had started'}`;
      resolve({ key, status, detail, code, seconds, output });
    };
    child.on('error', (failure) => finish(null, null, failure));
    child.on('close', (code, signal) => finish(code, signal, null));
  });
}

const results = new Map();
const startedAt = Date.now();
{
  let next = 0;
  let done = 0;
  const progress = process.stderr.isTTY;
  const worker = async () => {
    while (next < order.length) {
      const index = next++;
      const result = await runScript(order[index], index);
      results.set(result.key, result);
      done += 1;
      if (progress) process.stderr.write(`[${done}/${order.length}] ${result.status.padEnd(18)} ${String(result.seconds).padStart(6)} s  ${result.key}\n`);
      if (options.logs) {
        const file = path.join(options.logs, `${result.key.replace(/\//g, '__')}.log`);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, `${result.output}\n[${result.status}${result.detail ? `: ${result.detail}` : ''}; ${result.seconds} s]\n`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.jobs, order.length) }, worker));
}
const elapsed = Math.round((Date.now() - startedAt) / 1000);

// ───────────────────────────── verdicts ─────────────────────────────

/** A finding reproduces when one of the scripts that decide it does. Quarantined scripts decide nothing. */
function statusOf(finding) {
  const deciding = finding.scripts.filter((s) => s.decides);
  if (finding.scripts.length === 0) return NO_SCRIPT;
  if (deciding.length === 0) return EVIDENCE_ONLY;
  const counted = deciding.filter((s) => !flaky.has(s.key)).map((s) => results.get(s.key).status);
  if (counted.length === 0) return QUARANTINED;
  if (counted.includes(REPRODUCES)) return REPRODUCES;
  if (counted.includes(ERROR)) return ERROR;
  return NOT;
}
const statuses = new Map(selected.map((f) => [f.id, statusOf(f)]));

/** The lines in which a script says what it found: its own verdict lines, or failing those its last lines. */
function verdictLines(output, limit = 14) {
  const lines = output.split('\n').map((l) => l.trimEnd()).filter(Boolean);
  const telling = lines.filter((l) => /reproduc|RESULT|INFRASTRUCTURE|Error|crashed|control|NO VERDICT/i.test(l));
  return (telling.length ? telling : lines).slice(-limit).map((l) => (l.length > 220 ? `${l.slice(0, 217)}...` : l));
}

for (const finding of selected) {
  console.log(`${finding.id}  ${finding.severity.padEnd(8)} ${finding.area.padEnd(19)} ${statuses.get(finding.id).padEnd(19)} ${finding.directory.slice(finding.id.length + 1)}`);
  for (const script of finding.scripts) {
    const result = results.get(script.key);
    const notes = [];
    if (!script.decides) notes.push('evidence, decides nothing here');
    if (flaky.has(script.key)) notes.push('quarantined as flaky');
    if (result.detail) notes.push(result.detail);
    console.log(`       ${result.status.padEnd(19)} ${script.key}${notes.length ? `  (${notes.join('; ')})` : ''}`);
    if (options.verbose) for (const line of verdictLines(result.output)) console.log(`           | ${line}`);
  }
}

const count = (values, wanted) => values.filter((v) => v === wanted).length;
const findingStatuses = [...statuses.values()];
const scriptStatuses = order.map((key) => results.get(key).status);
console.log('');
console.log(`${selected.length} findings: ${count(findingStatuses, REPRODUCES)} reproduce, ${count(findingStatuses, NOT)} do not reproduce, ${count(findingStatuses, ERROR)} in error, ${count(findingStatuses, QUARANTINED)} quarantined, ${count(findingStatuses, EVIDENCE_ONLY)} with evidence only, ${count(findingStatuses, NO_SCRIPT)} without a script`);
console.log(`${order.length} scripts: ${count(scriptStatuses, REPRODUCES)} reproduce, ${count(scriptStatuses, NOT)} do not reproduce, ${count(scriptStatuses, ERROR)} in error${flaky.size ? ` (${order.filter((k) => flaky.has(k)).length} of them quarantined as flaky)` : ''}`);
{
  const fixed = selected.filter((f) => f.status === FIXED);
  const onTestAlone = fixed.filter((f) => UNDECIDED.includes(statuses.get(f.id)));
  if (fixed.length) console.log(`${fixed.length} finding${fixed.length === 1 ? ' is' : 's are'} marked fixed${onTestAlone.length ? `, ${onTestAlone.length} of them guarded by a regression test alone: ${onTestAlone.map((f) => f.id).join(', ')}` : ''}`);
  if (withoutTheirOwn()) console.log(withoutTheirOwn());
}
console.log(`binary: ${binary} (${version.stdout.trim()})`);
console.log(`ran in ${Math.floor(elapsed / 60)} min ${elapsed % 60} s, ${Math.min(options.jobs, order.length)} at a time`);

if (options.json) {
  mkdirSync(path.dirname(options.json), { recursive: true });
  writeFileSync(options.json, `${JSON.stringify({
    binary,
    version: version.stdout.trim(),
    jobs: options.jobs,
    seconds: elapsed,
    findings: Object.fromEntries(statuses),
    scripts: Object.fromEntries(order.map((key) => { const r = results.get(key); return [key, { status: r.status, detail: r.detail, exit: r.code, seconds: r.seconds }]; })),
  }, null, 1)}\n`);
}

const errors = order.filter((key) => results.get(key).status === ERROR);

// ───────────────────────────── --record ─────────────────────────────

if (options.close) {
  // Closing is a claim that a regression test now guards the finding (that the test exists was
  // checked before anything ran). It is written only when nothing that decides the finding
  // reproduces; the record below then turns it into "fixed". A finding that no script decides
  // (it has none, or evidence only, or all of them are quarantined) is closed on its test alone,
  // and recorded as such.
  const finding = selected[0];
  const status = statuses.get(finding.id);
  if (errors.length || !(status === NOT || UNDECIDED.includes(status))) {
    console.log(`\n${finding.id} was not closed: ${errors.length ? `${errors.join(', ')} ended in error` : `it is "${status}"`}. A finding is closed when every script that decides it exits 1 and none of its scripts ends in error; one that no script decides is closed on its regression test alone.`);
    process.exit(1);
  }
  const closed = {};
  for (const [key, value] of Object.entries(JSON.parse(readFileSync(finding.file, 'utf8')))) {
    if (key === 'fixed_by') continue;
    closed[key] = key === 'status' ? FIXED : value;
    if (key === 'status') closed.fixed_by = { ...(options.commit ? { commit: options.commit } : {}), ...(options.close.length === 1 ? { test: options.close[0] } : { tests: options.close }) };
  }
  writeFileSync(finding.file, `${JSON.stringify(closed, null, 1)}\n`);
  finding.status = FIXED;
  finding.fixed_by = closed.fixed_by;
  console.log(`\n${finding.id} closed in ${path.relative(HERE, finding.file)}: fixed by ${options.close.join(', ')}`);
  if (status !== NOT) console.log(`No script decides ${finding.id}: its regression test is all that guards it, and it is recorded as "${FIXED}, ${status}".`);
}

if (options.record) {
  const refusals = [];
  for (const key of errors) refusals.push(`${key} ended in error (${results.get(key).detail}): an error is never recorded`);
  for (const finding of selected) {
    const status = statuses.get(finding.id);
    if (finding.status !== FIXED) continue;
    if (status === REPRODUCES) refusals.push(`${finding.id} is marked fixed in its finding.json and reproduces: ${finding.scripts.filter((s) => s.decides && results.get(s.key).status === REPRODUCES).map((s) => s.key).join(', ')}`);
    if (unguarded(finding)) refusals.push(unguarded(finding));
  }
  if (refusals.length) {
    console.log('\nNothing was recorded:');
    for (const line of refusals) console.log(`  ${line}`);
    process.exit(1);
  }
  const record = { findings: { ...(expected?.findings ?? {}) }, scripts: { ...(expected?.scripts ?? {}) }, flaky: expected?.flaky ?? [] };
  if (whole) { record.findings = {}; record.scripts = {}; }
  for (const key of order) record.scripts[key] = results.get(key).status;
  // A fixed finding is "fixed" when its reproductions were seen not to reproduce, and "fixed, no
  // script" (or evidence only, or quarantined) when there was nothing to see: the two are not the
  // same evidence, and a finding that loses its reproductions after it was closed is a difference.
  const recordedAs = (finding, status) => (finding.status !== FIXED ? status : status === NOT ? FIXED : `${FIXED}, ${status}`);
  for (const finding of selected) record.findings[finding.id] = recordedAs(finding, statuses.get(finding.id));
  const sorted = (object) => Object.fromEntries(Object.keys(object).sort().map((k) => [k, object[k]]));
  writeFileSync(EXPECTED, `${JSON.stringify({ recorded_with: version.stdout.trim(), findings: sorted(record.findings), scripts: sorted(record.scripts), flaky: record.flaky }, null, 1)}\n`);
  console.log(`\nexpected.json written: ${selected.length} findings, ${order.length} scripts${whole ? '' : ' (the rest left as they were)'}`);
  const lost = selected.filter((f) => f.status !== FIXED && statuses.get(f.id) === NOT);
  for (const finding of lost) console.log(`  ${finding.id} is open and recorded as not reproducing: it has no reproduction left. Close it with its regression test, or give it a script that isolates it.`);
  process.exit(0);
}

// ───────────────────────────── --expect ─────────────────────────────

if (!options.expect) process.exit(errors.length ? 2 : 0);

const isFixed = (recorded) => recorded === FIXED || recorded.startsWith(`${FIXED}, `);

const differences = [];
const tell = (heading, lines) => differences.push({ heading, lines });
const sharing = (key, id) => {
  const others = sharedBy.get(key).filter((other) => other !== id);
  return others.length ? ` (also listed by ${others.join(', ')})` : '';
};

for (const key of order) {
  const result = results.get(key);
  if (flaky.has(key)) continue;
  const recorded = expected.scripts?.[key];
  if (result.status === ERROR) tell(`ERROR  ${key}: ${result.detail}`, verdictLines(result.output));
  else if (recorded === undefined) tell(`NOT RECORDED  ${key} ${result.status === REPRODUCES ? 'reproduces' : 'does not reproduce'} and expected.json does not mention it`, []);
  else if (recorded !== result.status) {
    tell(result.status === REPRODUCES
      ? `REPRODUCES AGAIN  ${key} is recorded as "${recorded}" and reproduces`
      : `NO LONGER REPRODUCES  ${key} is recorded as "${recorded}" and does not reproduce`, verdictLines(result.output));
  }
}
if (whole) for (const key of Object.keys(expected.scripts ?? {})) if (!toRun.has(key)) tell(`MISSING  ${key} is in expected.json and is not a script of any finding`, []);

for (const finding of selected) {
  const status = statuses.get(finding.id);
  const recorded = expected.findings?.[finding.id];
  const deciding = finding.scripts.filter((s) => s.decides && !flaky.has(s.key));
  const list = (wanted) => deciding.filter((s) => results.get(s.key).status === wanted).map((s) => `${s.key}${sharing(s.key, finding.id)}`);
  if (recorded === undefined) { tell(`NOT RECORDED  ${finding.id} is "${status}" and expected.json does not mention it`, []); continue; }
  if (sharedOnly.has(finding.id)) {
    tell(`SHARED ONLY  ${finding.id} has no reproduction of its own: every script that decides it also decides ${sharedOnly.get(finding.id).join(', ')}`, [
      'Such a script stops as soon as one of those findings is fixed, and then nothing notices this one coming back. Give it a script that asserts this finding alone.',
    ]);
  }
  if ((finding.status === FIXED) !== isFixed(recorded)) tell(`BOOKKEEPING  ${finding.id}: finding.json says "${finding.status}" and expected.json says "${recorded}"`, []);
  if (finding.status === FIXED && unguarded(finding)) tell(`NO TEST  ${unguarded(finding)}`, ['A finding stays fixed only while the regression test it was closed with is there.']);
  if (isFixed(recorded)) {
    // "fixed": its reproductions do not reproduce. "fixed, no script" and the like: there was
    // nothing to decide it when it was closed, and there must still be nothing.
    const wanted = recorded === FIXED ? NOT : recorded.slice(FIXED.length + 2);
    if (status === REPRODUCES) tell(`REGRESSION  ${finding.id} is recorded as fixed and reproduces again`, list(REPRODUCES));
    else if (status !== wanted) tell(`CHANGED  ${finding.id} is recorded as ${recorded === FIXED ? 'fixed' : `"${recorded}"`} and is now "${status}"`, []);
  } else if (recorded === REPRODUCES && status === NOT) {
    const stopped = deciding.filter((s) => results.get(s.key).status === NOT);
    tell(`FIXED BUT NOT RECORDED  ${finding.id} is recorded as open and reproducing, and none of its scripts reproduces any more`, [
      ...list(NOT),
      stopped.every((s) => alsoDecides(s.key, finding.id).length)
        ? 'Every one of them also decides another finding, and stops as soon as that one is fixed: this says nothing about this finding. Give it a script of its own before closing it.'
        : 'A script stops when any one thing it asserts changes, and that need not be the fix: read its lines (--verbose) before closing this one.',
    ]);
  } else if (recorded !== status) {
    tell(`CHANGED  ${finding.id} is recorded as "${recorded}" and is now "${status}"`, status === REPRODUCES ? list(REPRODUCES) : []);
  }
}

if (differences.length === 0) {
  console.log('\nexpected.json: no difference');
  process.exit(0);
}
console.log(`\nexpected.json: ${differences.length} difference${differences.length === 1 ? '' : 's'}`);
for (const { heading, lines } of differences) {
  console.log(`\n${heading}`);
  for (const line of lines) console.log(`    ${line}`);
}
process.exit(1);
