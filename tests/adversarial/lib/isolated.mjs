// What the reproductions written for this record share: local servers, a scratch project, the
// binary, and one way of ending. Those scripts each assert one finding alone. Most were cut from
// a script of the review that asserts several findings at once and so stops as soon as any one of
// them is fixed.
//
// How such a script decides: it exits 0 while ANY part of its finding's statement still holds,
// and 1 only when none does. A part counts only while its control holds: the control shows that
// the scenario still exercises what the part is about. So a partial fix leaves the finding
// reproducing, and one part coming back after the fix is noticed.
//
// When no control holds, the script could not have shown the defect whatever the engine does,
// and "does not reproduce" would be a verdict it has no ground for: it ends with exit 3, which
// the runner reports as an error. A run the machine spoiled is exit 2. Neither is ever a verdict.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from './local.mjs';

export { parityBinary, scratchRoot };

const servers = [];

/** An answer other than a JSON value with status 200: `answer(404, { error })`, `answer(200, '<html>', 'text/html')`. A string body is sent as it is. */
export const answer = (status, body, type = 'application/json', headers = {}) => ({ __answer: { status, body, type, headers } });

/**
 * A server on 127.0.0.1 with an ephemeral port. `handler({ method, path, query, headers, body })`
 * returns a JSON value (sent as 200), an `answer(...)`, or undefined (a JSON 404). Every request
 * is logged as `METHOD /path?query`.
 */
export function serve(handler) {
  const log = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      log.push(`${req.method} ${req.url}`);
      const url = new URL(req.url, 'http://x');
      let out = handler({ method: req.method, path: url.pathname, query: url.searchParams, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      if (out === undefined) out = answer(404, { error: 'not found' });
      if (out === null || !out.__answer) out = answer(200, JSON.stringify(out));
      const { status, body, type, headers } = out.__answer;
      res.writeHead(status, { 'content-type': type, ...headers });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
  });
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.once('error', (error) => { console.log(`INFRASTRUCTURE: no local server could be started: ${error.message}`); process.exit(2); reject(error); });
    server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, log }));
  });
}

/** Runs the binary. `CI` is not passed on (it changes what the command line does); nothing but the path, a home and `extra` is. */
export function parity(args, cwd, extra = {}) {
  return new Promise((resolve) => {
    const child = spawn(parityBinary, args, { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1', ...extra } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (error) => { console.log(`INFRASTRUCTURE: the binary could not be run: ${error.message}`); process.exit(2); });
    child.on('close', (code) => resolve({ code, stdout, stderr, out: stdout + stderr }));
  });
}

/** A scratch project of this script's own: `files` is name to text. */
export function project(name, files = {}) {
  const dir = path.join(scratchRoot, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  }
  return dir;
}

/** The first lines of a parity.yaml for two servers; `rest` is appended as written. */
export const environments = (baseline, candidate, rest = '') => `version: 1\nenvironments:\n  baseline: { url: "${baseline.url}" }\n  candidate: { url: "${candidate.url}" }\n${rest}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const STARVED = /os error 49|Can't assign requested address/;

/**
 * `parity compare` in `dir` (with `--quiet` unless `quiet: false`), and the report it wrote.
 * Repeated while this machine has no free loopback port. Ends the script with exit 2 when no
 * report was written, or when a scenario ended in `error` and the script did not say it expects
 * that: an infrastructure error says nothing about the defect. A script whose defect may be
 * fixed by the binary refusing the configuration passes `refusalPossible`, and gets
 * `report: null` when the binary exits 3 without a report.
 */
export async function compare(dir, { args = [], env = {}, quiet = true, errorsExpected = false, refusalPossible = false, logs = [] } = {}) {
  for (let attempt = 0; ; attempt++) {
    rmSync(path.join(dir, '.parity', 'report.json'), { force: true });
    for (const log of logs) log.length = 0;
    const run = await parity(['compare', ...(quiet ? ['--quiet'] : []), ...args], dir, env);
    let text = '';
    let report = null;
    try {
      text = readFileSync(path.join(dir, '.parity', 'report.json'), 'utf8');
      report = JSON.parse(text);
    } catch { /* judged below */ }
    if (STARVED.test(text + run.out) && attempt < 20) { await sleep(3000); continue; }
    if (!report && refusalPossible && run.code === 3) return { ...run, report: null, text: '' };
    if (!report) {
      console.log(run.out);
      console.log('INFRASTRUCTURE: no report was written.');
      process.exit(2);
    }
    const errors = report.scenarios.filter((s) => s.outcome === 'error');
    if (errors.length && !errorsExpected) {
      for (const s of errors) console.log(`  ${s.name}: error${s.reason_code ? `:${s.reason_code}` : ''} ${s.reason ?? ''}`);
      console.log('INFRASTRUCTURE: a scenario ended in error against servers that answer every request.');
      process.exit(2);
    }
    return { ...run, report, text };
  }
}

/** `unchanged`, `changed`, `inconclusive:rule_needed`... with what it matched on and its class. */
export const verdict = (s) => (s ? `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}${s.matched ? `, matched: ${s.matched}` : ''}${s.equivalence ? `, equivalence: ${s.equivalence}` : ''}` : 'no such scenario');

/** What was sent to one environment in a scenario's steps, as `METHOD /path?query -> status`. */
export const sent = (s, side) => (s?.steps ?? []).map((step) => (step[side]?.request ? `${step[side].request.method} ${new URL(step[side].request.url).pathname}${new URL(step[side].request.url).search} -> ${step[side].response?.status ?? 'no answer'}` : 'not sent')).join('; ') || 'not sent';

/** One line per control: whether it holds. Returns whether all do. */
export function controls(list) {
  for (const [label, ok] of list) console.log(`${ok ? 'holds        ' : 'DOES NOT HOLD'}: control, ${label}`);
  return list.every(([, ok]) => ok);
}

/** One line per part of the finding: whether it reproduced. Returns whether any did. */
export function parts(list) {
  for (const [label, ok] of list) console.log(`${ok ? 'REPRODUCED    ' : 'not reproduced'}: ${label}`);
  return list.some(([, ok]) => ok);
}

/**
 * Closes the servers and ends: exit 0 when the defect reproduced, 1 when it was looked for and
 * not found. `judged` is whether a control held, that is, whether the scenario could have shown
 * the defect at all: when none did, exit 3.
 */
export function finish(reproduced, judged = true) {
  for (const server of servers) { server.close(); server.closeAllConnections?.(); }
  if (reproduced) console.log('\nRESULT: defect reproduced (exit 0)');
  else if (judged) console.log('\nRESULT: defect NOT reproduced (exit 1)');
  else console.log('\nNO VERDICT: no control holds, so this run could not have shown the defect whatever the engine does. Restore the scenario; this is not "does not reproduce" (exit 3)');
  process.exit(reproduced ? 0 : judged ? 1 : 3);
}
