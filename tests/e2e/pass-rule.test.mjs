// The pass rule, cell by cell, through the real binary.
//
// A run passes only when something substantive was compared and matched, and nothing says the
// comparison is hollow (crates/parity-engine/src/report.rs, `Summary::hollow`). Here every cell of
// that rule is a run: two servers on loopback, one request for each kind of scenario the cell
// holds, and the exit code asserted.
//
// Each row also records the exit code of the engine before the success package (`main`, the build
// of commit 781b38c), measured on 29 November 2026 by running the same cells through that binary.
// The rule is never more lenient than it was: no cell exits 0 here where it failed there. Where it
// is stricter, the row names the review finding that requires it. To measure again, point
// PARITY_REFERENCE_BIN at a build of the engine to compare with:
//
//   PARITY_REFERENCE_BIN=/path/to/reference/parity node --test tests/e2e/pass-rule.test.mjs
//
// PARITY_PASS_RULE=full also runs every cell under each setting of each policy, and (with a
// reference) checks the two programs against each other there. That is some three thousand runs:
// on a host that is short of local ports, PARITY_PASS_RULE=inconclusive=ignore (any one policy
// and action) runs the cells under that one setting, and PARITY_LOOPBACK=::1 puts the servers on
// the IPv6 loopback address, whose ports are counted apart from those of 127.0.0.1.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BIN = process.env.PARITY_BIN || path.join(ROOT, 'target/debug/parity');
const REFERENCE = process.env.PARITY_REFERENCE_BIN || '';
const SWEEP = process.env.PARITY_PASS_RULE || '';
const LOOPBACK = process.env.PARITY_LOOPBACK === '::1' ? '::1' : '127.0.0.1';

// ───────────────────────────── two environments ─────────────────────────────

const PAGE = '<!doctype html><title>App</title><div id="app"></div>';
const json = (status, value) => [status, { 'content-type': 'application/json' }, JSON.stringify(value)];

/** Two copies of one small API. They differ in one answer (`/c`), and the candidate fails one (`/e`). */
function live(side) {
  return (req) => {
    const url = new URL(req.url, 'http://x');
    const [, kind] = url.pathname.split('/');
    switch (kind) {
      // A document of its own for each address: what a success is.
      case 's':
      case 'quiet':
        return json(200, { kind, at: url.pathname });
      // Errors of their own for each address, as an API that tells requests apart gives them.
      case 'd':
      case 'u':
        return json(404, { error: `nothing at ${url.pathname}` });
      // A web page where an API answer is expected, the same from both.
      case 'n':
        return [200, { 'content-type': 'text/html; charset=utf-8' }, PAGE];
      // Answered 200 where the step names 201: the expectation is not met by either.
      case 'i':
        return json(200, { kind });
      case 'c':
        return json(200, { price: side === 'baseline' ? 1 : 2 });
      case 'e':
        return side === 'baseline' ? json(200, { kind }) : [503, { 'content-type': 'text/plain' }, 'upstream unavailable'];
      case 'r':
        return [302, { location: '/login' }, ''];
      // An answer without content, where nothing says there is none.
      case 'empty':
        return [200, {}, ''];
      // A request built to be refused: the parameter is not a number.
      case 'items':
        return /^\d+$/.test(url.searchParams.get('limit') ?? '1') ? json(200, [{ id: 1 }]) : json(400, { error: 'limit must be a number' });
      default:
        return json(404, { error: `nothing at ${url.pathname}` });
    }
  };
}
/** A server that serves nothing: one and the same error for every request. */
const dead = (status, headers, body) => () => () => [status, headers, body];
const NOT_FOUND = dead(404, { 'content-type': 'application/json' }, '{"error":"not found"}');
const BROKEN = dead(500, { 'content-type': 'text/plain' }, 'Internal Server Error');
const REDIRECTS = dead(302, { location: '/login' }, '');
/**
 * Two copies of an API behind one pair of instances that take turns: every "not found" names the
 * instance that answered. Which request meets which instance depends on the order they arrive in.
 */
const TURNS = (() => {
  let turn = 0;
  return () => () => json(404, { error: 'not found', node: `api-${(turn++ % 2) + 1}` });
})();

const servers = [];
function serve(answer) {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const [status, headers, body] = answer(req);
      res.writeHead(status, headers);
      res.end(req.method === 'HEAD' ? undefined : body);
    });
  });
  servers.push(server);
  return new Promise((resolve) => server.listen(0, LOOPBACK, () => resolve(`http://${LOOPBACK === '::1' ? '[::1]' : LOOPBACK}:${server.address().port}`)));
}
after(() => {
  for (const server of servers) {
    server.closeAllConnections?.();
    server.close();
  }
});
const pairs = new Map();
/** The two addresses of a pair of environments, started once. */
function pair(name) {
  if (!pairs.has(name)) {
    const of = { live, 'not found': NOT_FOUND, broken: BROKEN, redirects: REDIRECTS, turns: TURNS }[name];
    pairs.set(name, Promise.all([serve(of('baseline')), serve(of('candidate'))]));
  }
  return pairs.get(name);
}

// ───────────────────────────── one request for each kind of scenario ─────────────────────────────

/** What a scenario of each kind is written as. The letters are the columns of the table below. */
const REQUESTS = {
  // S: unchanged on a substantive success.
  S: '{ name: success, path: /s/1 }',
  // D: unchanged on an error status its author named with `expect`, answered by both.
  D: '{ name: declared error, path: /d/1, expect: { status: 404 } }',
  // U: unchanged on an error nothing declares, where the request was meant to work.
  U: '{ name: undeclared error, path: /u/1 }',
  // N: not the operation: the same web page from both where an API answer is expected.
  N: '{ name: not the operation, path: /n/1 }',
  // I: inconclusive for another reason: neither environment answers with the status the step names.
  I: '{ name: inconclusive, path: /i/1, expect: { status: 201 } }',
  // C: changed.
  C: '{ name: changed, path: /c/1 }',
  // E: an environment error: the candidate answers with a gateway status.
  E: '{ name: environment error, path: /e/1 }',
  // The equivalents of "not the operation": unchanged, and nothing of the operation compared.
  redirect: '{ name: redirect, path: /r/1 }',
  'status only': '{ name: status only, method: HEAD, path: /quiet/1 }',
  'status named, body ignored': '{ name: status named, path: /quiet/2, expect: { status: 200 }, compare: { body: ignore } }',
  // A success only because the step names the status: a redirect, an answer without content.
  'named redirect': '{ name: named redirect, path: /r/8, expect: { status: 302 } }',
  'named redirect 2': '{ name: another named redirect, path: /r/9, expect: { status: [301, 302] } }',
  'named empty': '{ name: named empty answer, path: /empty/1, expect: { status: 200 } }',
  // More of the same kinds, at other addresses.
  D2: '{ name: another declared error, path: /d/2, expect: { status: [404, 410] } }',
  D3: '{ name: a third declared error, path: /d/4, expect: { status: 404 } }',
  U2: '{ name: another undeclared error, path: /u/2 }',
  'declared 500': '{ name: declared server error, path: /d/3, expect: { status: 500 } }',
};
const DESCRIPTION = JSON.stringify({
  openapi: '3.0.3',
  info: { title: 'items', version: '1' },
  paths: { '/items': { get: { parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100 } }], responses: { 200: { description: 'ok', content: { 'application/json': { schema: { type: 'array', items: { type: 'object' } } } } } } } } },
});
const UNCOMPARED = 'name: warm the cache\nsteps:\n  - request: GET /s/1\n    compare: false\n  - request: GET /s/2\n    compare: false\n';
// One scenario, two compared steps: a web page from both where an API answer is expected, and a
// request that fails alike in both.
const PAGE_THEN_FAILURE = 'name: a page and a failure\nsteps:\n  - request: GET /n/1\n  - request: GET /u/1\n';

const POLICIES = ['unexpected_changes', 'environment_errors', 'inconclusive', 'unexpected_errors'];

/** Writes the project of one cell and returns its directory. */
async function project({ kinds, policy = {}, environments = 'live', same = false, none = false, extra = '' }) {
  const [baseline, candidate] = await pair(environments);
  const dir = mkdtempSync(path.join(tmpdir(), 'parity-pass-rule-'));
  const sources = [];
  const requests = kinds.filter((kind) => REQUESTS[kind]).map((kind) => `  - ${REQUESTS[kind]}`);
  // A run without scenarios: one request, and a selection that leaves it out.
  if (none) requests.push(`  - ${REQUESTS.S}`);
  if (requests.length) {
    writeFileSync(path.join(dir, 'calls.yaml'), `requests:\n${requests.join('\n')}\n`);
    sources.push('  - requests: ./calls.yaml');
  }
  let generation = '';
  if (kinds.includes('provoked')) {
    // Only requests built to be refused are generated from the description.
    writeFileSync(path.join(dir, 'openapi.json'), DESCRIPTION);
    sources.push('  - openapi: ./openapi.json');
    generation = 'generation:\n  variations: [invalid_type]\n';
  }
  const flows = { 'nothing compared': ['warm.yaml', UNCOMPARED], 'page then failure': ['open.yaml', PAGE_THEN_FAILURE] };
  const written = Object.keys(flows).filter((kind) => kinds.includes(kind));
  if (written.length) {
    mkdirSync(path.join(dir, 'flows'));
    for (const kind of written) writeFileSync(path.join(dir, 'flows', flows[kind][0]), flows[kind][1]);
    sources.push('  - workflows: ./flows');
  }
  const settings = POLICIES.filter((name) => policy[name]).map((name) => `  ${name}: ${policy[name]}`);
  writeFileSync(
    path.join(dir, 'parity.yaml'),
    `version: 1\nenvironments:\n  baseline: { url: "${baseline}" }\n  candidate: { url: "${same ? baseline : candidate}" }\nsources:\n${sources.join('\n')}\n${generation}${extra}${settings.length ? `policy:\n${settings.join('\n')}\n` : ''}`,
  );
  return dir;
}

function once(bin, cell, dir) {
  const args = cell.none ? ['compare', '--filter', 'nothing-is-called-this'] : ['compare'];
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: dir, env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1' } });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}

/** Cells run again because the machine did not let a request through. */
const retried = [];
/** Whether a run could not reach an environment: no cell here holds that, so it is the host, not the rule. */
function unreached(dir) {
  try {
    const report = JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8'));
    return report.scenarios.find((scenario) => /unreachable|timeout/.test(scenario.reason_code ?? ''))?.reason_code;
  } catch {
    return undefined;
  }
}
/**
 * One run. On a busy host a connection to loopback is sometimes refused (EADDRNOTAVAIL), and the
 * scenario it belonged to becomes an environment error that no cell here holds. Such a run met the
 * machine, not the rule: it is made once more after a pause, and that it was is kept.
 */
async function run(bin, cell, dir) {
  const first = await once(bin, cell, dir);
  const failed = unreached(dir);
  if (!failed) return first;
  retried.push(`${label(cell)} (${path.basename(bin)}): ${failed}`);
  await new Promise((resolve) => setTimeout(resolve, 5000));
  const second = await once(bin, cell, dir);
  assert.ok(!unreached(dir), `${label(cell)}: an environment on loopback could not be reached twice running; the host is too busy for this test`);
  return second;
}

/** Runs the cells a few at a time: each is a process and a handful of requests. */
async function each(cells, work, width = 6, pause = 0) {
  const queue = cells.map((cell, index) => [cell, index]);
  const results = new Array(cells.length);
  await Promise.all(
    Array.from({ length: width }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        results[next[1]] = await work(next[0]);
        if (pause) await new Promise((resolve) => setTimeout(resolve, pause));
      }
    }),
  );
  return results;
}

/** The exit codes of one cell: this build's, and the reference's when one is given. */
async function exits(cell) {
  const dir = await project(cell);
  try {
    const mine = await run(BIN, cell, dir);
    const reference = REFERENCE ? await run(REFERENCE, cell, dir) : null;
    return { mine, reference };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const label = (cell) => `${cell.kinds.join(' + ') || 'no scenario'}${cell.environments && cell.environments !== 'live' ? `, both environments answer everything with one "${cell.environments}"` : ''}${cell.same ? ', one environment under both names' : ''}${cell.policy && Object.keys(cell.policy).length ? `, ${Object.entries(cell.policy).map(([k, v]) => `${k}: ${v}`).join(', ')}` : ''}`;

/** Asserts one measured cell against what the table says of it. */
function check(cell, got, expected) {
  assert.equal(got.mine.code, expected.exit, `${label(cell)}: exit ${got.mine.code}, the table says ${expected.exit}\n${got.mine.output}`);
  // What "main" exited with is on record. No cell is more lenient than it; a stricter one names its finding.
  assert.ok(!(expected.exit === 0 && expected.main !== 0), `${label(cell)}: the table lets a run pass that failed before`);
  assert.equal(expected.exit !== 0 && expected.main === 0, Boolean(expected.finding), `${label(cell)}: a cell that is stricter names the finding that requires it, and no other does`);
  if (got.reference) {
    assert.equal(got.reference.code, expected.main, `${label(cell)}: the reference exits ${got.reference.code}, on record is ${expected.main}\n${got.reference.output}`);
    assert.ok(!(got.mine.code === 0 && got.reference.code !== 0), `${label(cell)}: passes here and fails on the reference`);
  }
}

// ───────────────────────────── the table ─────────────────────────────

// Under the default policies (changes and environment errors fail the run; inconclusive scenarios
// and undeclared errors are warned about). The columns are the kinds a run holds:
//
//   S  unchanged on a substantive success
//   D  unchanged on an error status its author named with `expect`, answered by both
//   U  unchanged on an undeclared error, where the request was meant to work
//   N  not the operation (the same web page from both)
//   I  inconclusive for another reason
//   C  changed
//   E  an environment error
//
// `Y`: the run holds one, `n`: it holds none, `-`: either. Read from the top; the first row that
// fits a cell gives its exit code. Together the rows cover all 128 cells, and each cell is run.
//
//    S D U N I C E    exit  main  finding, where the rule is stricter than it was
const TABLE = [
  ['- - - - - Y -', 1, 1, '', 'changes fail the run, whatever else it holds'],
  ['- - - - - n Y', 2, 2, '', 'an environment error fails the run'],
  ['Y - - - - n n', 0, 0, '', 'something matched on a success'],
  ['n - Y n - n n', 4, 4, '', 'no success, and a request meant to work failed alike in both: never a pass, whatever a step declares'],
  ['n - Y Y - n n', 4, 0, 'F16', 'the same, where a web page from both used to count as the success'],
  ['n Y n - - n n', 0, 0, '', 'errors their steps expect, from two environments that tell requests apart'],
  ['n n n Y - n n', 4, 0, 'F16', 'nothing but web pages in place of answers: nothing was compared'],
  ['n n n n Y n n', 4, 4, '', 'nothing but inconclusive scenarios'],
  ['n n n n n n n', 4, 4, '', 'no scenario at all'],
];
const COLUMNS = ['S', 'D', 'U', 'N', 'I', 'C', 'E'];
const row = (kinds) =>
  TABLE.find(([pattern]) => pattern.split(' ').every((wanted, column) => wanted === '-' || (wanted === 'Y') === kinds.includes(COLUMNS[column])));
const CELLS = Array.from({ length: 1 << COLUMNS.length }, (_, bits) => COLUMNS.filter((_, column) => bits & (1 << column)));

test('the pass rule, cell by cell: what a run holds, and whether it may pass', async () => {
  assert.ok(existsSync(BIN), `parity binary not found at ${BIN}; run \`cargo build\` first`);
  const cells = CELLS.map((kinds) => ({ kinds, none: kinds.length === 0 }));
  const got = await each(cells, exits);
  const reached = new Set();
  cells.forEach((cell, index) => {
    const found = row(cell.kinds);
    assert.ok(found, `no row of the table covers ${label(cell)}`);
    reached.add(found);
    const [, exit, main, finding] = found;
    check(cell, got[index], { exit, main, finding });
  });
  assert.equal(reached.size, TABLE.length, 'every row of the table is reached by a cell');
  if (retried.length) console.log(`${retried.length} run again after an environment could not be reached:\n${retried.join('\n')}`);
});

// What the table's columns do not hold: the other ways of comparing nothing of an operation, two
// environments that answer everything alike, and the policies. `exit` is this build's, `main` the
// engine's before the package.
const CASES = [
  // ── the equivalents of "not the operation" ──
  { kinds: ['redirect'], exit: 4, main: 0, finding: 'F14', why: 'the same redirect from both, which nothing names: not exercised' },
  { kinds: ['redirect', 'D'], exit: 4, main: 0, finding: 'F14', why: 'a redirect is not exercised as an undeclared error is not: a declared error beside it is no pass' },
  { kinds: ['redirect', 'S'], exit: 0, main: 0, why: 'beside a success it is warned about' },
  { kinds: ['status only'], exit: 4, main: 0, finding: 'F59', why: 'a `HEAD` request compared on its status alone' },
  { kinds: ['status only', 'D'], exit: 0, main: 0, why: 'a status alone neither counts nor speaks against a run' },
  { kinds: ['status only', 'U'], exit: 4, main: 0, finding: 'F59', why: 'a status alone is no success, so the undeclared error beside it has none' },
  { kinds: ['status named, body ignored'], exit: 0, main: 0, why: 'a status its author named, and nothing else compared: declared, and not a success' },
  { kinds: ['status named, body ignored', 'U'], exit: 4, main: 0, finding: 'F59', why: 'the same, beside a request that failed alike in both' },
  { kinds: ['nothing compared'], exit: 4, main: 0, finding: 'F60', why: 'a scenario in which no step is compared' },
  { kinds: ['nothing compared', 'D'], exit: 0, main: 0, why: 'inconclusive beside a declared error, as any inconclusive scenario' },
  { kinds: ['provoked'], exit: 4, main: 0, finding: 'F61', why: 'only errors the scenarios were generated to provoke' },
  { kinds: ['provoked', 'D'], exit: 0, main: 0, why: 'a status its author named is what a run without a success can pass on' },
  { kinds: ['provoked', 'U'], exit: 4, main: 4, why: 'the guard, as it was' },
  { kinds: ['provoked', 'S'], exit: 0, main: 0, why: 'beside a success' },
  // ── a status that is named, where the name is all that makes the answer a success ──
  { kinds: ['named redirect'], exit: 0, main: 0, why: 'a redirect its author named, and nothing else: what was declared is what both did' },
  { kinds: ['named redirect', 'D'], exit: 0, main: 0, why: 'two statuses their steps name' },
  { kinds: ['named redirect', 'U'], exit: 4, main: 0, finding: 'F14', why: 'a redirect is not a success for being below 400: named, it is what its author declared, and no success beside a request that failed alike' },
  { kinds: ['named redirect', 'redirect'], exit: 4, main: 0, finding: 'F14', why: 'the same beside a redirect that nothing names' },
  { kinds: ['named redirect', 'S', 'U'], exit: 0, main: 0, why: 'beside a substantive success the failure is warned about, as it was' },
  { kinds: ['named empty'], exit: 0, main: 0, why: 'an answer without content under a status its author named' },
  { kinds: ['named empty', 'U'], exit: 4, main: 0, finding: 'F59', why: 'a status with nothing behind it is no success, named or not: the request that failed alike has none beside it' },
  { kinds: ['named empty', 'status only'], exit: 0, main: 0, why: 'a status alone neither counts nor speaks against a run' },
  // ── one scenario, a page in one step and a failure in another ──
  { kinds: ['page then failure'], exit: 4, main: 4, why: 'a request that failed alike in both, and nothing else' },
  { kinds: ['page then failure', 'D'], exit: 4, main: 4, why: 'a scenario in which a request failed alike is counted as that, whatever another of its steps was answered with: a declared error beside it is no pass' },
  { kinds: ['page then failure', 'S'], exit: 0, main: 0, why: 'beside a success it is warned about, as it was' },
  // ── two environments that answer every request alike ──
  { kinds: ['D'], environments: 'not found', exit: 0, main: 0, why: 'an error its step expects, and nothing else' },
  { kinds: ['D', 'D2'], environments: 'not found', exit: 0, main: 0, why: 'errors their steps expect and nothing else pass as they did, whatever the error documents hold: by these answers two servers that serve nothing cannot be told from two working copies' },
  { kinds: ['D', 'U'], environments: 'not found', exit: 4, main: 4, why: 'the run this rule was repaired for: one expected error among requests that failed alike' },
  { kinds: ['D', 'D2', 'U', 'U2'], environments: 'not found', exit: 4, main: 4, why: 'the same, more of it' },
  { kinds: ['declared 500', 'U', 'U2'], environments: 'broken', exit: 4, main: 4, why: 'the same with a server error' },
  { kinds: ['U', 'U2'], environments: 'not found', exit: 4, main: 4, why: 'nothing but undeclared errors' },
  { kinds: ['U', 'U2', 'named redirect'], environments: 'redirects', exit: 4, main: 0, finding: 'F14', why: 'two environments that redirect everything, and one request that names the redirect' },
  { kinds: ['named redirect', 'named redirect 2'], environments: 'redirects', exit: 0, main: 0, why: 'every request names the redirect: declared, and nothing else, as it was' },
  // ── one environment under both names ──
  { kinds: ['S'], same: true, exit: 4, main: 0, finding: 'F89', why: 'every answer was compared with another from the same place' },
  // ── the policies ──
  { kinds: ['C'], policy: { unexpected_changes: 'warn' }, exit: 0, main: 0, why: 'changes the policy lets through: the run compared something' },
  { kinds: ['C', 'U'], policy: { unexpected_changes: 'warn' }, exit: 0, main: 0, why: 'the same, as it was' },
  { kinds: ['C', 'E'], policy: { unexpected_changes: 'ignore' }, exit: 2, main: 2, why: 'the next most actionable problem' },
  { kinds: ['E'], policy: { environment_errors: 'warn' }, exit: 4, main: 4, why: 'nothing was compared' },
  { kinds: ['E', 'S'], policy: { environment_errors: 'warn' }, exit: 0, main: 0, why: 'an environment error the policy lets through, beside a success' },
  { kinds: ['S', 'I'], policy: { inconclusive: 'fail' }, exit: 4, main: 4, why: 'inconclusive scenarios fail the run' },
  { kinds: ['S', 'N'], policy: { inconclusive: 'fail' }, exit: 4, main: 0, finding: 'F16', why: 'a web page in place of an answer is inconclusive, where it used to be a success' },
  { kinds: ['S', 'U'], policy: { unexpected_errors: 'fail' }, exit: 4, main: 4, why: 'undeclared errors fail the run' },
  { kinds: ['S', 'U'], policy: { unexpected_errors: 'ignore' }, exit: 0, main: 0, why: 'beside a success, as the policy says' },
  { kinds: ['D', 'U'], policy: { unexpected_errors: 'ignore' }, exit: 4, main: 4, why: 'no policy makes equal errors a pass' },
  { kinds: ['D', 'U'], policy: { inconclusive: 'ignore' }, exit: 4, main: 0, finding: 'F87', why: '`inconclusive: ignore` is about scenarios, not about a run with nothing in it' },
  { kinds: ['U'], policy: { inconclusive: 'ignore', unexpected_errors: 'ignore' }, exit: 4, main: 0, finding: 'F87', why: 'the same' },
  { kinds: ['I'], policy: { inconclusive: 'ignore' }, exit: 4, main: 0, finding: 'F87', why: 'nothing was compared' },
  { kinds: [], none: true, policy: { inconclusive: 'ignore' }, exit: 4, main: 0, finding: 'F87', why: 'no scenario at all' },
  { kinds: ['D', 'D2'], environments: 'not found', policy: { inconclusive: 'ignore', unexpected_errors: 'ignore' }, exit: 0, main: 0, why: 'errors their steps expect, under other policies: as it was' },
  { kinds: ['named redirect', 'U'], policy: { unexpected_errors: 'ignore', inconclusive: 'ignore' }, exit: 4, main: 0, finding: 'F14', why: 'no policy makes a named redirect beside an equal error a pass' },
];

test('the pass rule: what compares nothing of an operation, statuses that are named, two environments that answer alike, and the policies', async () => {
  const got = await each(CASES, exits);
  CASES.forEach((cell, index) => check(cell, got[index], cell));
});

// The rule reads what became of the scenarios and nothing else, so two runs of one project against
// the same two servers end the same. Here the error document names which of two instances
// answered, a member the project tells the comparison to ignore: every scenario matches on the
// error its step names in every run, and the exit code must not follow which request happened to
// meet which instance.
test('the pass rule does not move between identical runs: errors their steps expect, with a document that differs from one request to the next', async () => {
  const RUNS = 12;
  const cell = { kinds: ['D', 'D2', 'D3'], environments: 'turns', extra: 'comparison:\n  ignore: [$.node]\n' };
  const dir = await project(cell);
  try {
    for (const bin of [BIN, REFERENCE].filter(Boolean)) {
      const seen = new Map();
      for (let i = 0; i < RUNS; i++) {
        // The runs start at different points of the instances' turns.
        if (i % 2) await fetch(`${(await pair('turns'))[0]}/out-of-turn`).then((r) => r.arrayBuffer());
        const got = await run(bin, cell, dir);
        const report = JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8'));
        assert.deepEqual(
          report.scenarios.map((scenario) => `${scenario.outcome}:${scenario.matched}`),
          Array(3).fill('unchanged:expected_error'),
          got.output,
        );
        const first = got.output.split('\n').find((line) => /^\s*[✓✗] /.test(line))?.trim();
        seen.set(`${got.code} ${first}`, (seen.get(`${got.code} ${first}`) ?? 0) + 1);
      }
      assert.deepEqual([...seen.keys()], ['0 ✓ No behavioural changes across 3 scenarios'], `${path.basename(bin)}: ${RUNS} identical runs ended as ${JSON.stringify([...seen])}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Every cell under every setting of each policy, one policy at a time. The rule for this build is
// asserted in full, policy by policy, in crates/parity-engine/tests/success.rs
// (`the_pass_rule_cell_by_cell`); this is the same through the binary, and against a reference.
test('the pass rule under every setting of each policy', { skip: !SWEEP && 'set PARITY_PASS_RULE=full to run every cell under every policy setting' }, async () => {
  const fails = (policy, name) => (policy[name] ?? { unexpected_changes: 'fail', environment_errors: 'fail', inconclusive: 'warn', unexpected_errors: 'warn' }[name]) === 'fail';
  /** The rule, written out once more: what this build exits with. */
  const rule = (kinds, policy) => {
    const has = (kind) => kinds.includes(kind);
    if (has('C') && fails(policy, 'unexpected_changes')) return 1;
    if (has('E') && fails(policy, 'environment_errors')) return 2;
    if ((has('I') || has('N')) && fails(policy, 'inconclusive')) return 4;
    if (has('U') && fails(policy, 'unexpected_errors')) return 4;
    if (has('C')) return 0;
    if (has('S')) return 0;
    if (has('U')) return 4;
    return has('D') ? 0 : 4;
  };
  let settings = [{}];
  for (const name of POLICIES) for (const action of ['fail', 'warn', 'ignore']) settings.push({ [name]: action });
  if (SWEEP !== 'full') {
    const [name, action] = SWEEP.split('=');
    settings = settings.filter((policy) => policy[name] === action);
    assert.equal(settings.length, 1, `PARITY_PASS_RULE is \`full\` or one policy and action (\`inconclusive=ignore\`), not \`${SWEEP}\``);
  }
  const cells = settings.flatMap((policy) => CELLS.map((kinds) => ({ kinds, none: kinds.length === 0, policy })));
  // Thousands of runs, each a few dozen connections: two at a time with a pause between, so that
  // the host does not run out of local ports.
  const got = await each(cells, exits, 2, 250);
  const stricter = [];
  cells.forEach((cell, index) => {
    const { mine, reference } = got[index];
    assert.equal(mine.code, rule(cell.kinds, cell.policy), `${label(cell)}\n${mine.output}`);
    if (!reference) return;
    assert.ok(!(mine.code === 0 && reference.code !== 0), `${label(cell)}: passes here (exit 0) and fails on the reference (exit ${reference.code})`);
    if (mine.code !== reference.code) stricter.push(`${label(cell)}: ${reference.code} -> ${mine.code}`);
    // Stricter only where a web page counted as a success, or where `inconclusive: ignore` let an empty run pass.
    if (mine.code !== 0 && reference.code === 0) {
      assert.ok(cell.kinds.includes('N') || cell.policy.inconclusive === 'ignore', `${label(cell)}: stricter than the reference for no recorded reason`);
    }
  });
  if (REFERENCE) console.log(`${cells.length} cells; ${stricter.length} differ from the reference:\n${stricter.join('\n')}`);
  if (retried.length) console.log(`${retried.length} run again after an environment could not be reached:\n${retried.join('\n')}`);
});
