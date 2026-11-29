// The machinery shared by the two third-party evaluations. See ../eval-heldout.mjs for what
// is measured and why, and ../eval-development.mjs for the applications that are no longer held out.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const PARITY = process.env.PARITY_BIN || path.join(ROOT, 'target/release/parity');
const args = process.argv.slice(2);
export const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
export const REPEATS = Number(option('--repeats', '10'));
export const FAULTS = Number(option('--faults', '24'));
export const SEED = Number(option('--seed', '7'));
export const ONLY = option('--only', '').split(',').filter(Boolean);
export const workDir = (set) => path.join(process.env.PARITY_BENCH_DIR || path.join(homedir(), '.cache/parity-bench'), set);
export const DNS = process.env.PARITY_TEST_DOCKER_DNS ? ['--dns', process.env.PARITY_TEST_DOCKER_DNS] : [];

export const docker = (...argv) => execFileSync('docker', argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
/**
 * Removes containers the rig created. Until round 2 this was `docker rm -f`, which leaves the
 * anonymous volumes of a container behind; every evaluation leaked a dozen.
 */
export function removeContainers(names) {
  if (names.length === 0) return;
  try { docker('rm', '-f', '-v', ...names); } catch {}
}
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function waitFor(url, headers = {}) {
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(url, { headers });
      if (res.status < 500) return;
    } catch {}
    await sleep(1500);
  }
  throw new Error(`${url} did not answer`);
}

// ───────────────────────────── the fault-injecting proxy ─────────────────────────────

/** Deterministic pseudo-random numbers, so a run can be repeated exactly. */
export function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** Every scalar leaf of a JSON value, as a path. Only the first element of an array is entered. */
export function leaves(value, at = []) {
  if (Array.isArray(value)) return value.length > 0 ? leaves(value[0], [...at, 0]) : [];
  if (value !== null && typeof value === 'object') return Object.keys(value).flatMap((key) => leaves(value[key], [...at, key]));
  return [at];
}
const parentOf = (root, at) => at.slice(0, -1).reduce((node, key) => node[key], root);

export const FAULT_KINDS = ['drop_field', 'type_change', 'value_change', 'null_field', 'array_truncate', 'status_change', 'swap_reference', 'fresh_identifier', 'shift_time'];
// The last three aim at what identity resolution and time normalisation could conceal: an
// identifier replaced by another one from the same answer (a wrong relationship), an identifier
// replaced by one that exists nowhere, and a past time moved by three days.
export const IDENTITY_KINDS = ['swap_reference', 'fresh_identifier', 'shift_time'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idNamed = (key) => typeof key === 'string' && (/^(id|_id|uuid|uid)$/i.test(key) || /(_id|_ids|Id|Ids|ID)$/.test(key));
/** Every scalar leaf, entering every element of every array. */
function allLeaves(value, at = []) {
  if (Array.isArray(value)) return value.flatMap((item, i) => allLeaves(item, [...at, i]));
  if (value !== null && typeof value === 'object') return Object.keys(value).flatMap((key) => allLeaves(value[key], [...at, key]));
  return [at];
}
const keyOf = (at) => [...at].reverse().find((k) => typeof k === 'string');
const isIdentifier = (root, at) => {
  const value = parentOf(root, at)[at[at.length - 1]];
  return (typeof value === 'string' && UUID.test(value)) || ((typeof value === 'string' || typeof value === 'number') && value !== '' && idNamed(keyOf(at)));
};
const isPastTime = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value) && !Number.isNaN(Date.parse(value)) && Date.parse(value) < Date.now();
const pathText = (at) => `$${at.map((k) => (typeof k === 'number' ? `[${k}]` : `.${k}`)).join('')}`;

/** Applies one fault to a response. Returns null when this response gives it nothing to act on. */
export function applyFault(fault, status, body) {
  // A fault planted at a stated location (`at`: member names, `*` for the first element of a
  // list), or at the scalar next to it (`beside`).
  if (fault.at) {
    const at = [];
    let node = body;
    for (const key of fault.at) {
      const step = key === '*' ? 0 : key;
      if (node === null || typeof node !== 'object' || !(step in node)) return null;
      at.push(step);
      node = node[step];
    }
    let target = at;
    if (fault.beside) {
      const parent = parentOf(body, at);
      const sibling = Object.keys(parent ?? {}).find((k) => String(k) !== String(at[at.length - 1]) && (parent[k] === null || typeof parent[k] !== 'object') && parent[k] !== null && !UUID.test(String(parent[k])));
      if (sibling === undefined) return null;
      target = [...at.slice(0, -1), Array.isArray(parent) ? Number(sibling) : sibling];
    }
    const parent = parentOf(body, target);
    const key = target[target.length - 1];
    const value = parent[key];
    if (fault.kind === 'drop_field') {
      if (Array.isArray(parent)) parent.splice(key, 1);
      else delete parent[key];
    } else if (fault.kind === 'null_field') {
      if (value === null) return null;
      parent[key] = null;
    } else if (fault.kind === 'type_change') {
      parent[key] = typeof value === 'string' ? 0 : typeof value === 'object' ? 'x' : String(value);
    } else {
      if (value !== null && typeof value === 'object') return null;
      parent[key] = typeof value === 'number' ? value + 1 : typeof value === 'boolean' ? !value : `${value ?? ''}x`;
    }
    return { status, body, path: pathText(target) };
  }
  if (fault.kind === 'status_change') return { status: status === 200 ? 202 : 200, body };
  if (fault.kind === 'array_truncate') {
    const find = (node) => {
      if (Array.isArray(node)) return node.length > 0 ? node : null;
      if (node !== null && typeof node === 'object') for (const key of Object.keys(node)) {
        const found = find(node[key]);
        if (found) return found;
      }
      return null;
    };
    const list = find(body);
    if (!list) return null;
    list.pop();
    return { status, body };
  }
  if (IDENTITY_KINDS.includes(fault.kind)) {
    const every = allLeaves(body);
    const get = (at) => parentOf(body, at)[at[at.length - 1]];
    const set = (at, value) => { parentOf(body, at)[at[at.length - 1]] = value; };
    if (fault.kind === 'shift_time') {
      const times = every.filter((at) => isPastTime(get(at)));
      if (times.length === 0) return null;
      const at = times[fault.leaf % times.length];
      set(at, new Date(Date.parse(get(at)) - 3 * 86400 * 1000).toISOString());
      return { status, body, path: pathText(at) };
    }
    const ids = every.filter((at) => isIdentifier(body, at));
    if (ids.length === 0) return null;
    const at = ids[fault.leaf % ids.length];
    const value = get(at);
    if (fault.kind === 'fresh_identifier') {
      set(at, typeof value === 'number' ? value + 1000003 : UUID.test(value) ? value.replace(/[0-9a-f]{12}$/i, 'facade00beef') : `${value}9z`);
      return { status, body, path: pathText(at) };
    }
    // swap_reference: another identifier of the same kind from the same answer.
    const other = ids.map(get).find((v) => v !== value && typeof v === typeof value);
    if (other === undefined) return null;
    set(at, other);
    return { status, body, path: pathText(at) };
  }
  const all = leaves(body);
  if (all.length === 0) return null;
  const at = all[fault.leaf % all.length];
  const parent = parentOf(body, at);
  const key = at[at.length - 1];
  const value = parent[key];
  if (fault.kind === 'drop_field') {
    if (Array.isArray(parent)) parent.splice(key, 1);
    else delete parent[key];
  } else if (fault.kind === 'null_field') {
    if (value === null) return null;
    parent[key] = null;
  } else if (fault.kind === 'type_change') {
    parent[key] = typeof value === 'string' ? 0 : String(value);
  } else if (fault.kind === 'value_change') {
    parent[key] = typeof value === 'number' ? value + 1 : typeof value === 'boolean' ? !value : `${value ?? ''}x`;
  }
  return { status, body, path: `$${at.map((k) => (typeof k === 'number' ? `[${k}]` : `.${k}`)).join('')}` };
}

/**
 * A reverse proxy to `upstream`. It presents the upstream as if it lived at the proxy's own
 * address (an application that links to itself uses its own configured address, which is not
 * the proxy's; without this the rig itself would look like a difference). `state.fault`, when
 * set, is applied to the first matching JSON response; `state.seen` records what passed.
 *
 * Every request of Parity's is passed on once and what the application answers is passed
 * back, a 429 or a 5xx like anything else. The connection to the application is the rig's
 * own, and three things can happen on it that are not an answer. Each is recorded in
 * `state.relay` (`relayRecord` gives it as it is saved with the results), so that the results
 * show whether and how often the proxy did anything but pass on:
 *
 * - A connection the proxy was reusing fails before the application began to answer. That is
 *   what a connection looks like that the application had kept and then closed (uWSGI's HTTP
 *   front ends every connection two milliseconds after its answer), in which case the request
 *   was never read; it is also what an application looks like that read the request and
 *   dropped it, and the proxy cannot tell the two apart. A request that changes nothing in
 *   the application (GET, HEAD, OPTIONS) is sent once more, on a connection of its own, and
 *   that is recorded with its route. Without this Parity is handed a 502 the application
 *   never gave, on one side only and not the same one from run to run. Anything else (PUT,
 *   DELETE, POST, PATCH) is never sent twice: the application may have acted on it.
 * - The application gives no answer, or its answer ends before it is complete. Parity is told
 *   in the only ways a proxy has, as in round 1: 502 when nothing was passed on yet, and
 *   otherwise its connection is cut as the application's was. Recorded with its route.
 * - A text answer of more than 8 MB: 502, as in round 1. Recorded.
 *
 * `connections: 'own'` is for an application known to end every connection itself: each
 * request then goes on a connection of its own, which is left for the application to close.
 * No connection is reused, so no request is ever sent twice. It is not the general way,
 * because for an application that keeps its connections it is the proxy that would close
 * them, thousands in a few seconds, and the machine runs out of ports (on the evaluation
 * machine: 16,250 of 60,000 requests in a row were answered; the rest could not be sent).
 */
const SENT_TWICE_SAFELY = new Set(['GET', 'HEAD', 'OPTIONS']);
/** A connection used for one request: kept like any other afterwards, but by nobody, until the application closes it or five seconds pass. */
const apart = () => new http.Agent({ keepAlive: true, timeout: 5000 });
export function proxy(upstream, state, { connections = 'kept' } = {}) {
  const target = new URL(upstream);
  const relay = (state.relay ??= { connections, requests: 0, sent_again: new Map(), unanswered: new Map() });
  const note = (map, route, because) => {
    const entry = map.get(route) ?? map.set(route, { times: 0, because: {} }).get(route);
    entry.times += 1;
    entry.because[because] = (entry.because[because] ?? 0) + 1;
    return entry;
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      relay.requests += 1;
      const own = `http://${req.headers.host}`;
      const route = `${req.method} ${req.url.split('?')[0]}`;
      let sentAgain = null;
      // The application gave no answer, or not a whole one.
      const unanswered = (because) => {
        if (res.writableEnded || res.destroyed) return;
        const entry = note(relay.unanswered, route, because);
        const as = res.headersSent ? 'a cut connection' : '502';
        entry.passed_on_as ??= {};
        entry.passed_on_as[as] = (entry.passed_on_as[as] ?? 0) + 1;
        if (res.headersSent) res.destroy();
        else res.writeHead(502).end();
      };
      const answer = (origin) => {
          if (sentAgain) {
            sentAgain.then_answered ??= {};
            sentAgain.then_answered[origin.statusCode] = (sentAgain.then_answered[origin.statusCode] ?? 0) + 1;
          }
          origin.on('close', () => { if (!origin.complete) unanswered('the answer ended before it was complete'); });
          // Only bodies the proxy may need to rewrite are held in memory, and only up to a
          // limit: an endpoint that streams gigabytes of random bytes is passed straight through.
          const kind = String(origin.headers['content-type'] ?? '');
          if (!/json|text|xml|html/.test(kind) || origin.headers['content-encoding']) {
            res.writeHead(origin.statusCode ?? 502, origin.headers);
            origin.pipe(res);
            return;
          }
          const parts = [];
          let held = 0;
          origin.on('data', (chunk) => {
            held += chunk.length;
            if (held > 8 * 1024 * 1024) {
              unanswered('an answer of text larger than the 8 MB the proxy holds');
              origin.destroy();
              return;
            }
            parts.push(chunk);
          });
          origin.on('end', () => {
            if (res.headersSent) return;
            let body = Buffer.concat(parts);
            let status = origin.statusCode ?? 502;
            const headers = { ...origin.headers };
            delete headers['content-length'];
            delete headers['transfer-encoding'];
            if (typeof headers.location === 'string') headers.location = headers.location.split(target.origin).join(own);
            const type = String(headers['content-type'] ?? '');
            // A compressed body is passed through untouched: rewriting it as text would corrupt it.
            if (/json|text|xml|html/.test(type) && !headers['content-encoding']) {
              let text = body.toString('utf8').split(target.origin).join(own).split(target.host).join(req.headers.host);
              if (/json/.test(type) && status >= 200 && status < 300) {
                try {
                  const parsed = JSON.parse(text);
                  if (parsed !== null && typeof parsed === 'object') {
                    // The richest answer seen on a route decides whether a fault has something to act on.
                    // Routes whose own answer is an empty object: a stand-in that answers `{}` matches them honestly.
                    if (state.empty && !Array.isArray(parsed) && Object.keys(parsed).length === 0) state.empty.add(route);
                    if (state.seen) state.seen.set(route, { leaves: Math.max(leaves(parsed).length, state.seen.get(route)?.leaves ?? 0) });
                    if (state.fault && state.fault.route === route) {
                      const altered = applyFault(state.fault, status, parsed);
                      if (altered) {
                        state.applied = (state.applied ?? 0) + 1;
                        state.appliedPath = altered.path;
                        status = altered.status;
                        text = JSON.stringify(altered.body);
                      }
                    }
                  }
                } catch {}
              }
              body = Buffer.from(text, 'utf8');
            }
            res.writeHead(status, headers);
            res.end(body);
          });
      };
      const send = (again) => {
        const headers = { ...req.headers, host: target.host, 'accept-encoding': 'identity' };
        let began = false;
        const forward = http.request({ host: target.hostname, port: target.port, method: req.method, path: req.url, headers, ...(again || connections === 'own' ? { agent: apart() } : {}) }, (origin) => {
          began = true;
          answer(origin);
        });
        forward.on('error', (error) => {
          if (began) return unanswered('the answer ended before it was complete');
          const why = String(error?.message ?? error).replace(/ [0-9a-f.:]+:\d+$/, '');
          if (!again && forward.reusedSocket && SENT_TWICE_SAFELY.has(req.method) && !res.headersSent) {
            sentAgain = note(relay.sent_again, route, why);
            return send(true);
          }
          return unanswered(`no answer on ${again ? 'the connection it was sent again on' : forward.reusedSocket ? 'a connection the proxy was reusing' : 'a new connection'} (${why})`);
        });
        forward.end(Buffer.concat(chunks));
      };
      send(false);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() })));
}

/**
 * What a proxy did with Parity's requests besides passing them on, as it is saved with the
 * results: how many requests there were, which were sent again and which the application did
 * not answer, by route. Null for a state no proxy has used.
 */
export function relayRecord(state) {
  const relay = state?.relay;
  if (!relay) return null;
  const part = (map) => {
    const routes = [...map.entries()].map(([route, entry]) => ({ route, ...entry })).sort((x, y) => y.times - x.times || (x.route < y.route ? -1 : 1));
    const listed = routes.slice(0, 200);
    return { times: routes.reduce((n, entry) => n + entry.times, 0), by_route: listed, ...(routes.length > listed.length ? { routes_not_listed: routes.length - listed.length } : {}) };
  };
  return { connections: relay.connections, requests: relay.requests, sent_again: part(relay.sent_again), not_answered_by_the_application: part(relay.unanswered) };
}

// ───────────────────────────── running parity ─────────────────────────────

/** Refusals of the machine to start a process that pass by themselves: out of processes, of files, of memory. */
const REFUSED_FOR_NOW = new Set(['EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM']);
/**
 * Runs `attempt` (which starts a process) again when the machine refused to start it for a
 * reason that passes: nothing of the process ran, so nothing is run twice. At most six tries,
 * waiting twice as long each time. What stays refused, and any other refusal, is the rig's
 * own failure and is thrown as one (`whose: 'rig'`), so that it is recorded as that and not
 * as something the engine did.
 */
export async function started(attempt, { tries = 6, pause = 500 } = {}) {
  for (let n = 1; ; n++) {
    try {
      return await attempt();
    } catch (error) {
      const passing = REFUSED_FOR_NOW.has(error?.code);
      if (passing && n < tries) {
        await sleep(pause * 2 ** (n - 1));
        continue;
      }
      throw Object.assign(new Error(`the engine could not be started (${error?.code ?? error?.message ?? error})${passing ? `: the machine refused to start a process, ${n} times` : ''}`), { whose: 'rig', cause: error });
    }
  }
}

/** What the system says when it refuses to start a process, and the name of that refusal. */
const REFUSALS = [['too many open files in system', 'ENFILE'], ['too many open files', 'EMFILE'], ['resource temporarily unavailable', 'EAGAIN'], ['cannot allocate memory', 'ENOMEM'], ['not enough space', 'ENOMEM'], ['no such file or directory', 'ENOENT'], ['permission denied', 'EACCES'], ['exec format error', 'ENOEXEC']];
/**
 * Where `/usr/bin/time` exists the rig starts `time`, and `time` starts the binary. When that
 * second start fails nothing of the engine has run, but the rig's own process did start, so
 * the failure arrives as an exit status and a line of `time`'s, and looks like something the
 * engine did. This reads it for what it is. `time` says, on its first line of error output:
 *
 *   time: <binary>: <reason>              status 127 or 126   (macOS and the BSDs)
 *   <path>time: cannot run <binary>: <reason>   127 or 126   (GNU)
 *   time: time: <reason>                  status 1, and nothing else at all: it could not make a process
 *   <path>time: cannot fork: <reason>     status 125, and nothing else at all   (GNU)
 *
 * Returns the refusal as an error with the name a failed start has (`code`: EAGAIN, ENOENT,
 * …; undefined for a reason this does not know), or null when the binary was started: an
 * engine that itself exits with 127, or prints anything else, is not taken for this.
 */
export function notStarted(binary, code, errorOutput) {
  const lines = String(errorOutput ?? '').split('\n');
  const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let reason = null;
  if (code === 126 || code === 127) reason = new RegExp(`^(?:\\S*/)?time: (?:cannot run )?${literal(binary)}: (.+)$`).exec(lines[0])?.[1] ?? null;
  else if ((code === 1 || code === 125) && lines.filter((line) => line.trim()).length === 1) reason = /^(?:\S*\/)?time: (?:time|cannot fork): (.+)$/.exec(lines[0])?.[1] ?? null;
  if (reason === null) return null;
  const known = REFUSALS.find(([text]) => reason.toLowerCase().includes(text));
  return Object.assign(new Error(`time could not start ${binary}: ${reason}`), { code: known?.[1] });
}

/**
 * Runs the binary, measuring wall-clock time and the most memory it held at once. `binary` is
 * the engine (`PARITY`) for every caller; a test names another file.
 */
export function parity(argv, cwd, env = {}, binary = PARITY) {
  return started(() => new Promise((resolve, reject) => {
    const began = performance.now();
    const timed = existsSync('/usr/bin/time');
    const flag = process.platform === 'darwin' ? '-l' : '-v';
    const child = timed
      ? spawn('/usr/bin/time', [flag, binary, ...argv], { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1', ...env } })
      : spawn(binary, argv, { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1', ...env } });
    let out = '';
    // The error output alone, beside `out`: what `time` says when it cannot start the binary is read from it.
    let errors = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => { out += d; errors += d; });
    // The process could not be started at all. Without a listener this ends the whole program.
    child.on('error', reject);
    child.on('close', (code) => {
      // `time` started and could not start the binary: the same failure, one process later.
      const refused = timed ? notStarted(binary, code, errors) : null;
      if (refused) return reject(refused);
      // macOS reports bytes; GNU time reports kilobytes.
      const mac = /(\d+)\s+maximum resident set size/.exec(out);
      const gnu = /Maximum resident set size \(kbytes\): (\d+)/.exec(out);
      const bytes = mac ? Number(mac[1]) : gnu ? Number(gnu[1]) * 1024 : null;
      resolve({ code, out, ms: Math.round(performance.now() - began), peak_mb: bytes === null ? null : Number((bytes / 1048576).toFixed(1)) });
    });
  }));
}
export const report = (dir) => {
  try {
    return JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8'));
  } catch {
    return null;
  }
};
export const insertAfter = (file, anchor, line) => {
  const text = readFileSync(file, 'utf8');
  if (!text.includes(anchor)) throw new Error(`${anchor} is not in ${file}`);
  writeFileSync(file, text.replace(anchor, `${anchor}${line}`));
};



// ───────────────────────────── the evaluation ─────────────────────────────

export const median = (values) => [...values].sort((x, y) => x - y)[Math.floor((values.length - 1) / 2)];
export const operationsIn = (text) => {
  try {
    const doc = JSON.parse(text);
    return Object.values(doc.paths ?? {}).reduce((n, item) => n + Object.keys(item ?? {}).filter((k) => ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'].includes(k)).length, 0);
  } catch {
    return null;
  }
};

/**
 * Runs the evaluation on `targets` and prints the table. `set` names the working directory
 * (`heldout` or `development`).
 */
export async function evaluate({ set, targets, names, network }) {
  const WORK = workDir(set);
  function cleanup() {
    removeContainers(names);
    try { docker('network', 'rm', network); } catch {}
  }
  process.on('exit', cleanup);
  process.on('SIGINT', () => process.exit(130));
  cleanup();
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  if (!existsSync(PARITY)) throw new Error(`${PARITY} does not exist: build it, or set PARITY_BIN`);
  const version = execFileSync(PARITY, ['--version'], { encoding: 'utf8' }).trim();
  const built = new Date(statSync(PARITY).mtimeMs).toISOString();
  // Which engine this is: the commit the working tree is at, and whether the engine's sources
  // differ from it. A result without this cannot be compared with any other.
  const git = (...argv) => { try { return execFileSync('git', argv, { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { return ''; } };
  const revision = git('rev-parse', '--short', 'HEAD');
  const dirty = git('status', '--porcelain', '--', 'crates').length > 0;
  const committed = git('log', '-1', '--format=%cI', '--', 'crates');
  const engine = `${revision}${dirty ? ' + uncommitted engine changes' : ''}`;
  if (committed && Date.parse(committed) > statSync(PARITY).mtimeMs + 1000) throw new Error(`${PARITY} was built before the last engine commit (${committed}): rebuild it`);
  console.error(`binary: ${PARITY} (${version}, built ${built}); engine revision ${engine}`);

  const results = [];
  for (const target of targets.filter((t) => ONLY.length === 0 || ONLY.includes(t.name))) {
    console.error(`\n${target.name}: starting…`);
    const row = { name: target.name, what: target.what, engine_revision: engine, binary_built: built };
    try {
      const [upstreamA, upstreamB] = await target.start();
      const env = { ...(target.env ?? {}), ...((await target.credentials?.(upstreamA, upstreamB)) ?? {}) };
      const stateA = {};
      const stateB = { seen: new Map() };
      const [a, b] = [await proxy(upstreamA, stateA), await proxy(upstreamB, stateB)];
      const urls = { baseline: a.url, candidate: b.url };
      const dir = path.join(WORK, target.name);
      mkdirSync(dir, { recursive: true });

      // 1. Onboarding.
      const init = await parity(['init', ...(target.initArgs ?? []), '--baseline', urls.baseline, '--candidate', urls.candidate], dir, env);
      const steps = await target.onboard(dir, urls, init, env);
      if (steps.after) row.after = (await parity(steps.after, dir, env)).out.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 8);
      const discovered = /Found the (.*?) description at (\S+) \((\d+) operations?\)/.exec(init.out);
      row.discovered = discovered ? `${discovered[1]} at ${new URL(discovered[2]).pathname}, ${discovered[3]} operations` : 'not discovered';
      row.init_said = init.out.split('\n').map((l) => l.trim()).filter((l) => /Found|lists|whole API|credentials|publishes no/.test(l));
      row.commands = steps.commands;
      row.lines_by_hand = steps.lines;
      row.notes = steps.notes;
      // Discovery completeness: what `init` found, against the fullest description a person
      // with credentials can get by hand.
      const reference = target.reference ? operationsIn(await target.reference(upstreamA, env)) : null;
      row.discovery = { found_operations: discovered ? Number(discovered[3]) : 0, reference_operations: reference };

      // 2. Identical versions, repeatedly.
      const runs = [];
      for (let i = 0; i < REPEATS; i++) {
        const run = await parity(['compare', '--quiet'], dir, env);
        const r = report(dir);
        if (!r) { row.error = `no report (exit ${run.code}): ${run.out.slice(0, 400)}`; break; }
        runs.push({ ms: run.ms, peak_mb: run.peak_mb, summary: r.summary, changed: r.scenarios.filter((s) => s.outcome === 'changed').map((s) => s.name), inconclusive: r.summary.inconclusive });
        if (i === 0) writeFileSync(path.join(dir, 'identical-1.json'), JSON.stringify(r));
      }
      if (runs.length === 0) throw new Error(row.error ?? 'no runs');
      const first = runs[0].summary;
      const firstReport = JSON.parse(readFileSync(path.join(dir, 'identical-1.json'), 'utf8'));
      const operations = new Set(firstReport.scenarios.map((s) => s.source.operation).filter(Boolean));
      const reached = new Set(firstReport.scenarios.filter((s) => s.outcome === 'unchanged' && s.matched === 'success').map((s) => s.source.operation).filter(Boolean));
      const flaky = {};
      for (const run of runs) for (const name of run.changed) flaky[name] = (flaky[name] ?? 0) + 1;
      const reasons = {};
      for (const s of firstReport.scenarios.filter((s) => s.outcome === 'inconclusive')) reasons[s.reason_code ?? 'none'] = (reasons[s.reason_code ?? 'none'] ?? 0) + 1;
      Object.assign(row, {
        scenarios: first.total,
        requests: first.requests,
        matched: first.matched,
        inconclusive: first.inconclusive,
        inconclusive_by_reason: reasons,
        inconclusive_varies: new Set(runs.map((r) => r.inconclusive)).size > 1,
        errors: first.errors,
        normalized: first.normalized ?? {},
        operations_with_scenarios: operations.size,
        operations_reached_on_success: reached.size,
        identical_runs: runs.length,
        identical_runs_reporting_a_change: runs.filter((r) => r.changed.length > 0).length,
        reported_as_changed_when_identical: flaky,
        seconds_per_run_median: Number((median(runs.map((r) => r.ms)) / 1000).toFixed(1)),
        seconds_per_run_max: Number((Math.max(...runs.map((r) => r.ms)) / 1000).toFixed(1)),
        peak_memory_mb: runs.some((r) => r.peak_mb !== null) ? Math.max(...runs.map((r) => r.peak_mb ?? 0)) : null,
      });

      // 3. Identity: what was paired, against what the rig knows to be the same resource.
      const identity = firstReport.identity ?? null;
      row.identity = identity && {
        environments: identity.environments,
        basis: identity.basis,
        discovery_requests: identity.requests,
        mappings: identity.mappings_total,
        ambiguous: (identity.ambiguous ?? []).length,
        conflicts: (identity.conflicts ?? []).length,
        unresolved_scenarios: identity.unresolved_scenarios,
      };
      if (target.truth) {
        // Pairs the rig establishes on its own, from keys it knows: [baseline id, candidate id].
        const truth = (await target.truth(upstreamA, upstreamB, env)).filter(([x, y]) => x !== y);
        const expected = new Map(truth.map(([x, y]) => [String(x), String(y)]));
        const made = (identity?.mappings ?? []).filter((m) => m.evidence !== 'variable');
        const judged = made.filter((m) => expected.has(String(m.baseline)));
        const correct = judged.filter((m) => expected.get(String(m.baseline)) === String(m.candidate)).length;
        const found = new Set(made.map((m) => String(m.baseline)));
        row.identity_accuracy = {
          known_pairs: truth.length,
          paired_correctly: correct,
          paired_wrongly: judged.length - correct,
          not_paired: truth.filter(([x]) => !found.has(String(x))).length,
          paired_beyond_what_the_rig_knows: made.length - judged.length,
        };
      }

      // 4. Faults, on what the identical run actually touched.
      const routes = [...stateB.seen.entries()].filter(([, info]) => info.leaves > 0).map(([route]) => route).sort();
      const random = rng(SEED + createHash('sha256').update(target.name).digest()[0]);
      const trials = [];
      const noisy = new Set(Object.keys(flaky));
      for (let i = 0; i < FAULTS && routes.length > 0; i++) {
        // Every third draw is aimed at identifiers and times.
        const kinds = i % 3 === 2 ? IDENTITY_KINDS : FAULT_KINDS.filter((k) => !IDENTITY_KINDS.includes(k));
        const fault = { route: routes[Math.floor(random() * routes.length)], kind: kinds[Math.floor(random() * kinds.length)], leaf: Math.floor(random() * 1000) };
        stateB.fault = fault;
        stateB.applied = 0;
        stateB.appliedPath = undefined;
        await parity(['compare', '--quiet'], dir, env);
        const r = report(dir);
        const requestPath = fault.route.split(' ')[1];
        // The fault is on the candidate's route; an item read asks each side for its own identifier.
        const made = (s) => s.steps.some((step) => [step.candidate, step.baseline].some((side) => new URL(side?.request?.url ?? 'http://x/').pathname === requestPath));
        // Detected: some scenario that is not already unreliable is reported as changed and
        // made the faulted request.
        const hits = (r?.scenarios ?? []).filter((s) => s.outcome === 'changed' && !noisy.has(s.name) && made(s));
        const inconclusive = (r?.scenarios ?? []).filter((s) => s.outcome === 'inconclusive' && made(s)).length;
        const unchanged = (r?.scenarios ?? []).filter((s) => s.outcome === 'unchanged' && made(s)).length;
        // Reported as changed, but by a scenario that reports a change between identical copies
        // too: the fault cannot be told from the false change that was already there.
        const masked = (r?.scenarios ?? []).filter((s) => s.outcome === 'changed' && noisy.has(s.name) && made(s)).length;
        trials.push({ ...fault, field: stateB.appliedPath, applied: stateB.applied, detected: hits.length > 0, inconclusive, unchanged, masked });
      }
      stateB.fault = null;
      const applied = trials.filter((t) => t.applied > 0);
      const missed = applied.filter((t) => !t.detected);
      const tally = (list) => ({
        injected: list.length,
        detected: list.filter((t) => t.detected).length,
        // Not reported as a change, and at least one scenario that made the request said it
        // could not tell: the fault was not confirmed, and not hidden either.
        inconclusive: list.filter((t) => !t.detected && t.inconclusive > 0).length,
        // Every scenario that made the request called it unchanged: the fault was concealed.
        concealed: list.filter((t) => !t.detected && t.inconclusive === 0 && t.masked === 0).length,
        // Lost in a scenario that already reports a change between identical copies.
        masked: list.filter((t) => !t.detected && t.inconclusive === 0 && t.masked > 0).length,
      });
      row.faults = {
        ...tally(applied),
        not_applicable: trials.length - applied.length,
        missed: missed.map((t) => ({ route: t.route, kind: t.kind, field: t.field, inconclusive: t.inconclusive, masked: t.masked })),
        distinct_routes: new Set(applied.map((t) => t.route)).size,
        by_kind: Object.fromEntries(FAULT_KINDS.map((kind) => [kind, `${applied.filter((t) => t.kind === kind && t.detected).length} of ${applied.filter((t) => t.kind === kind).length}`])),
        aimed_at_identity: tally(applied.filter((t) => IDENTITY_KINDS.includes(t.kind))),
      };
      row.routes_answering_json = routes.length;
      a.close();
      b.close();
    } catch (error) {
      row.error = String(error?.message ?? error).slice(0, 600);
    }
    results.push(row);
    writeFileSync(path.join(WORK, 'results.json'), JSON.stringify(results, null, 2));
    console.error(`${target.name}: ${row.error ? `FAILED: ${row.error}` : 'done'}`);
    cleanup();
  }

  if (option('--json')) writeFileSync(option('--json'), JSON.stringify(results, null, 2));
  writeFileSync(path.join(WORK, 'results.json'), JSON.stringify(results, null, 2));
  console.log('| Application | Description found · of reference | Commands · lines by hand | Scenarios | Operations reached on success | Unchanged: success / expected error / edge-case error / not exercised | Inconclusive | Identical runs reporting a change | Faults: detected / inconclusive / masked by a false change / concealed, of injected | Run: median · max · peak memory |');
  console.log('|---|---|---|---:|---|---|---:|---|---|---|');
  for (const r of results) {
    if (r.error && !r.scenarios) {
      console.log(`| ${r.name} | — | — | — | — | — | — | — | — | failed: ${r.error.replace(/\|/g, '/').slice(0, 160)} |`);
      continue;
    }
    const m = r.matched;
    const f = r.faults ?? { detected: 0, inconclusive: 0, concealed: 0, masked: 0, injected: 0, distinct_routes: 0 };
    console.log(
      `| ${r.name} | ${r.discovered} · ${r.discovery.reference_operations ?? 'n/a'} | ${r.commands.length} · ${r.lines_by_hand} | ${r.scenarios} | ${r.operations_reached_on_success} of ${r.operations_with_scenarios} | ${m.success} / ${m.expected_error} / ${m.unsettled_error ?? 0} / ${m.unexpected_error} | ${r.inconclusive} | ${r.identical_runs_reporting_a_change} of ${r.identical_runs} | ${f.detected} / ${f.inconclusive} / ${f.masked} / ${f.concealed} of ${f.injected} (on ${f.distinct_routes} of ${r.routes_answering_json ?? 0} routes) | ${r.seconds_per_run_median} s · ${r.seconds_per_run_max} s · ${r.peak_memory_mb ?? '?'} MB |`,
    );
  }
  for (const r of results.filter((r) => r.faults)) {
    console.log(`\n${r.name}: ${r.what}`);
    if (r.init_said?.length) console.log(`  init said: ${r.init_said.join(' | ')}`);
    if (r.notes?.length) console.log(`  onboarding: ${r.notes.join('; ')}`);
    console.log(`  inconclusive by reason: ${Object.entries(r.inconclusive_by_reason).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}${r.inconclusive_varies ? ' (the count varied between identical runs)' : ''}`);
    if (r.identity) console.log(`  identity: ${r.identity.environments} (${r.identity.basis}); ${r.identity.mappings} paired, ${r.identity.ambiguous} ambiguous groups, ${r.identity.conflicts} conflicts, ${r.identity.unresolved_scenarios} scenarios unresolved; ${r.identity.discovery_requests} lookups`);
    if (r.identity_accuracy) {
      const x = r.identity_accuracy;
      console.log(`  identity against the rig's own pairing: ${x.paired_correctly} of ${x.known_pairs} known pairs correct, ${x.paired_wrongly} wrong, ${x.not_paired} not paired; ${x.paired_beyond_what_the_rig_knows} further pairs the rig cannot judge`);
    }
    console.log(`  faults by kind: ${Object.entries(r.faults.by_kind).map(([k, v]) => `${k} ${v}`).join(' · ')}; ${r.faults.not_applicable} draws had nothing to act on`);
    const i = r.faults.aimed_at_identity;
    console.log(`  faults aimed at identifiers and times: ${i.detected} detected, ${i.inconclusive} inconclusive, ${i.masked} masked, ${i.concealed} concealed, of ${i.injected}`);
    for (const miss of r.faults.missed) console.log(`  not detected: ${miss.kind} on ${miss.route}${miss.field ? ` at ${miss.field}` : ''}${miss.inconclusive ? ' (inconclusive)' : miss.masked ? ' (masked: the scenario reports a change between identical copies too)' : ' (CONCEALED: reported unchanged)'}`);
    const flaky = Object.entries(r.reported_as_changed_when_identical);
    if (flaky.length) console.log(`  reported as changed between identical copies: ${flaky.slice(0, 12).map(([name, n]) => `${name} (${n} of ${r.identical_runs})`).join('; ')}${flaky.length > 12 ? `; and ${flaky.length - 12} more` : ''}`);
    const n = r.normalized;
    if (n && Object.values(n).some((v) => typeof v === 'number' && v > 0)) {
      console.log(`  treated as equal in the first run: ${n.identity ?? 0} paired identifiers, ${n.resource_times ?? 0} creation-time records, ${n.identity_order ?? 0} lists in generated order, ${n.address ?? 0} addresses, ${n.clock ?? 0} timestamps, ${n.secrets ?? 0} secrets`);
    }
  }
  console.error(`\nReports and results: ${WORK}`);
  return results;
}
