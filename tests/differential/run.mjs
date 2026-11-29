#!/usr/bin/env node
// The differential harness: an OLD and a NEW engine binary over generated synthetic APIs.
// See README.md beside this file.
//
//   node tests/differential/run.mjs                          300 cases, 5 runs each
//   node tests/differential/run.mjs --case 41 --runs 20      one case again, 20 runs
//   node tests/differential/run.mjs --dims id_form=prefixed  only cases with that value
//
// Exit code: 0 when NEW is nowhere worse than OLD beyond what chance does between two equal
// binaries; 1 when it is (with --strict: also when NEW violates an absolute property); 2 for a
// wrong argument, an unusable binary path, or incomplete evidence.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, createReadStream, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cpus, loadavg, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DIMENSIONS } from './lib/dimensions.mjs';
import { describe, makeCase, matches, parseFilter } from './lib/generate.mjs';
import { runAll } from './lib/harness.mjs';
import { PROPERTIES } from './lib/oracles.mjs';
import { PORT_BUDGET, waitedForPorts } from './lib/runner.mjs';
import { render, summarize } from './lib/output.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const USAGE = `usage: node tests/differential/run.mjs [options]
  --seed N          the seed of the generator (default 20261129)
  --cases N         case numbers 0..N-1 (default 300)
  --case ID[,ID]    exactly these cases
  --again FILE      the cases of an earlier JSON result in which NEW was worse than OLD or a
                    property was violated or evidence was incomplete (uses its seed and pins)
  --runs K          identical runs per case and binary (default 5)
  --rule-runs R     runs after the proposed rules were accepted (default 2; K when K is above 5)
  --confirm N       the most further runs of a case in which NEW looks worse and the K runs
                    cannot tell that from chance (default 30, in three looks; 0: none)
  --old PATH        the reference binary (default: PARITY_OLD, or target/debug/parity of the main checkout)
  --new PATH        the binary under test (default: PARITY_NEW, or the debug build of this checkout)
  --only NAME[,..]  print only these properties (${[...Object.keys(PROPERTIES), 'D-worse'].join(', ')})
  --dims FILTER     only cases with these values: name=value[|value][,name=value]
  --pin NAME=VALUE  fix a dimension in every case (repeatable); a pinned case is another case
  --jobs N          cases at a time, each with both binaries at once (default 3)
  --ports N         connections the harness lets its own servers accept per thirty seconds
                    before it waits (default ${PORT_BUDGET})
  --json FILE       write the whole result as JSON
  --groups N        groups printed per section (default 12)
  --strict          exit 1 also when NEW violates an absolute property
  --keep            keep the scratch directory
  --list            print the cases that would run, and stop
  --dimensions      print the dimensions and their values, and stop`;

function fail(message) {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(2);
}

const argv = process.argv.slice(2);
const flags = new Set(['--strict', '--keep', '--list', '--dimensions', '--help']);
const options = { pin: [] };
for (let i = 0; i < argv.length; i++) {
  const name = argv[i];
  if (!name.startsWith('--')) fail(`unexpected argument ${name}`);
  if (flags.has(name)) { options[name.slice(2)] = true; continue; }
  if (i + 1 >= argv.length) fail(`${name} needs a value`);
  const value = argv[++i];
  if (name === '--pin') options.pin.push(value);
  else options[name.slice(2)] = value;
}
if (options.help) { console.log(USAGE); process.exit(0); }
if (options.dimensions) {
  for (const d of DIMENSIONS) console.log(`${d.name.padEnd(20)}${d.values.join(' | ')}`);
  process.exit(0);
}
const known = ['confirm', 'ports', 'again', 'seed', 'cases', 'case', 'runs', 'rule-runs', 'old', 'new', 'only', 'dims', 'pin', 'jobs', 'json', 'groups', 'strict', 'keep', 'list', 'dimensions', 'help'];
for (const name of Object.keys(options)) if (!known.includes(name)) fail(`unknown option --${name}`);
const number = (name, fallback) => {
  if (options[name] === undefined) return fallback;
  const n = Number(options[name]);
  if (!Number.isInteger(n) || n < 0) fail(`--${name} must be a whole number, not ${options[name]}`);
  return n;
};
// The cases an earlier result gives reason to look at again.
let earlier = null;
if (options.again) {
  try { earlier = JSON.parse(readFileSync(path.resolve(options.again), 'utf8')); } catch (error) { fail(`--again: ${options.again} cannot be read as a result: ${error.message}`); }
  if (options.case !== undefined || options.cases !== undefined || options.seed !== undefined || options.pin.length) fail('--again takes its cases, seed and pins from the result: leave --case, --cases, --seed and --pin out');
  options.seed = String(earlier.meta.seed);
  options.pin = Object.entries(earlier.meta.pins ?? {}).map(([k, v]) => `${k}=${v}`);
  const noteworthy = (r) => earlier.meta.binary_changes?.length > 0 || r.incomplete || r.differential.some((d) => d.direction === 'worse' && d.status === 'counted') || ['old', 'new'].some((side) => Object.values(r[side].properties ?? {}).some((v) => (v.violations ?? []).length > 0));
  options.case = earlier.cases.filter(noteworthy).map((r) => r.id).join(',');
  if (options.case === '') { console.log(`${options.again}: no case with a worse result, a property violation or incomplete evidence`); process.exit(0); }
}
const seed = number('seed', 20261129);
const runs = number('runs', 5);
if (runs < 1) fail('--runs must be at least 1');
const ruleRuns = number('rule-runs', runs > 5 ? runs : Math.min(2, runs));
const confirm = number('confirm', 30);
const jobs = number('jobs', Math.max(1, Math.min(3, Math.floor((cpus().length - 1) / 2))));
const portBudget = number('ports', PORT_BUDGET);
const only = (options.only ?? '').split(',').filter(Boolean);
for (const name of only) if (!(name in PROPERTIES) && name !== 'D-worse') fail(`--only: no property is called ${name}`);
let filter;
let pins;
try {
  filter = parseFilter(options.dims);
  pins = Object.fromEntries(options.pin.map((p) => { const [k, v] = p.split('='); if (v === undefined) throw new Error(`--pin: ${p} is not name=value`); return [k, v]; }));
} catch (error) { fail(error.message); }

let ids;
if (options.case !== undefined) {
  const values = options.case.split(',');
  if (values.some((value) => !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))) fail('--case takes case numbers');
  ids = values.map(Number);
  if (new Set(ids).size !== ids.length) fail('--case requires distinct case numbers');
} else {
  ids = Array.from({ length: number('cases', 300) }, (_, i) => i);
}
let cases;
try { cases = ids.map((id) => makeCase(seed, id, pins)); } catch (error) { fail(error.message); }
if (filter.length) cases = cases.filter((c) => matches(c.dims, filter));
ids = cases.map((c) => c.id);
if (options.list) {
  for (const c of cases) console.log(`${String(c.id).padStart(5)}  ${describe(c.dims)}`);
  console.log(`${cases.length} case(s)`);
  process.exit(0);
}
if (ids.length === 0) fail('no case is left to run');

/** The checkout every other worktree hangs off: where the reference binary is built. */
function mainCheckout() {
  try {
    const first = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).split('\n').find((line) => line.startsWith('worktree '));
    return first ? first.slice('worktree '.length) : ROOT;
  } catch { return ROOT; }
}
const binaries = {
  old: path.resolve(options.old ?? process.env.PARITY_OLD ?? path.join(mainCheckout(), 'target', 'debug', 'parity')),
  new: path.resolve(options.new ?? process.env.PARITY_NEW ?? path.join(process.env.CARGO_TARGET_DIR ?? path.join(ROOT, 'target'), 'debug', 'parity')),
};
async function fingerprint(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

const about = {};
for (const [label, file] of Object.entries(binaries)) {
  let stats, sha256;
  try {
    stats = statSync(file);
    if (!stats.isFile()) fail(`the ${label} binary ${file} is not a file`);
    accessSync(file, constants.X_OK);
    sha256 = about.old?.path === file ? about.old.sha256 : await fingerprint(file);
  } catch (error) {
    fail(`the ${label} binary ${file} cannot be read and executed: ${error.message}`);
  }
  let version = 'version unknown';
  try { version = execFileSync(file, ['--version'], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' }, timeout: 5000 }).trim(); } catch { /* reported as unknown */ }
  about[label] = { path: file, version: `${version}, built ${new Date(stats.mtimeMs).toISOString()}`, sha256 };
}

const scratch = mkdtempSync(path.join(tmpdir(), 'parity-differential-'));
process.on('exit', () => { if (!options.keep) { try { rmSync(scratch, { recursive: true, force: true }); } catch { /* nothing more can be done at exit */ } } });
for (const [signal, code] of [['SIGHUP', 1], ['SIGINT', 2], ['SIGTERM', 15]]) process.on(signal, () => process.exit(128 + code));

const shellArg = (value) => /^[\w./:=+,-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
const pinned = options.pin.map((p) => ` --pin ${shellArg(p)}`).join('');
const command = (id) => `node tests/differential/run.mjs --seed ${seed} --case ${id} --runs ${runs} --rule-runs ${ruleRuns} --confirm ${confirm} --jobs ${jobs} --ports ${portBudget}${pinned} --old ${shellArg(binaries.old)} --new ${shellArg(binaries.new)}`;

const started = Date.now();
const loadStart = loadavg().map((n) => n.toFixed(2));
console.error(`${ids.length} case(s), ${runs} runs each, ${jobs} at a time; scratch ${scratch}`);
const results = await runAll({
  seed, ids, pins, jobs, runs, ruleRuns, confirm, scratch, old: binaries.old, new: binaries.new, portBudget,
  progress: (result, done, total) => {
    const worse = result.differential.filter((d) => d.direction === 'worse' && d.status === 'counted').length;
    const broken = result.old.harness ?? result.new.harness ?? result.old.setup ?? result.new.setup;
    console.error(`  ${String(done).padStart(4)}/${total}  case ${String(result.id).padStart(4)}  ${String(result.seconds).padStart(6)} s  ${worse ? `NEW worse: ${worse}` : ''}${broken ? `  NOT RUN: ${String(broken).split('\n')[0].slice(0, 160)}` : ''}`);
  },
});
const binaryChanges = [];
for (const [label, file] of Object.entries(binaries)) {
  const after = await fingerprint(file).catch(() => null);
  if (after !== about[label].sha256) binaryChanges.push(label);
}
const summary = summarize(results, {
  seed, runs, rule_runs: ruleRuns, confirm, jobs, port_budget: portBudget, binary_changes: binaryChanges, old: about.old, new: about.new, same: binaries.old === binaries.new,
  filter: options.dims ?? null, pins, seconds: Math.round((Date.now() - started) / 1000),
  started: new Date(started).toISOString(), load_start: loadStart, load_end: loadavg().map((n) => n.toFixed(2)), waited_for_ports_s: Math.round(waitedForPorts() / 1000),
});
if (options.json) writeFileSync(path.resolve(options.json), JSON.stringify(summary, null, 1));
console.log(render(summary, { command, only, limit: number('groups', 12) }));
if (options.keep) console.log(`\nscratch kept: ${scratch}`);

const worse = summary['D-worse'].worse.entries > 0 || summary['D-worse'].overall.some((o) => o.direction === 'worse');
const absolute = Object.entries(summary.properties).some(([, row]) => row.absolute && row.new.cases > 0);
process.exit(summary.meta.incomplete ? 2 : worse || (options.strict && absolute) ? 1 : 0);
