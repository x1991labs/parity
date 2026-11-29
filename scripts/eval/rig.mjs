// What the evaluation rig uses for its OWN requests to an application: seeding, signing in,
// reading back what it seeded. Nothing here is a measurement, and nothing here is used for a
// request Parity makes.
//
// Round 1 lost an application because its rate limit answered 429 to a request of the rig and
// the rig stopped (ROUND2_PLAN.md, M10). So every request made through this file is retried,
// with exponential back-off, when the answer is 429, 502, 503 or 504 or when the connection
// fails: at most `ATTEMPTS` times, waiting as long as `Retry-After` asks when the application
// says so. A request that changes something (POST, PATCH) is sent again only when the
// application cannot have acted on it. Every request that is sent again is noted
// (`requestRetries`), so that it is in the results and not silent.
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import { insertAfter, sleep } from './harness.mjs';

export const ATTEMPTS = 8;
const RETRIED = new Set([429, 502, 503, 504]);
/** Answers that say the request was refused, not that something went wrong while it was carried out. */
const REFUSED = new Set([429, 503]);
const FIRST_PAUSE = 250;
const LONGEST_PAUSE = 15_000;
const LONGEST_RETRY_AFTER = 60_000;
/** Methods that can be sent twice without doing something twice. */
const REPEATABLE = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);
/** A connection that was never made: the request cannot have reached the application. */
const neverSent = (error) => ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(error?.cause?.code ?? error?.code);

/** `Retry-After` in milliseconds: a number of seconds or a date. Null when absent or unreadable. */
export function retryAfter(value, now = Date.now()) {
  if (value == null || value === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.min(Math.max(0, seconds * 1000), LONGEST_RETRY_AFTER);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.min(Math.max(0, date - now), LONGEST_RETRY_AFTER);
}

/** The requests of the rig's own that were sent again since this was last read: what, and after which answer or failure. */
const sentAgain = new Map();
/**
 * Every request the rig sent a second time since the last call, as `{ request, after, times }`
 * (`POST /api/things`, `429`, 3), and the record is emptied. The acceptance program reads it
 * for each application and saves it with the row: an application that answers the rig with
 * 429 limits requests, which bears on what the engine met there as well.
 */
export function requestRetries() {
  const list = [...sentAgain.values()].sort((x, y) => y.times - x.times || (x.request < y.request ? -1 : x.request > y.request ? 1 : 0));
  sentAgain.clear();
  return list;
}

/**
 * `fetch`, retried. Returns the last response (whatever its status) or throws the last
 * connection error. `init.attempts` overrides the bound; a readiness probe passes 1, because
 * it has a loop of its own. A body that can be read only once (a stream) is not supported.
 *
 * A POST or PATCH is sent again only when the application cannot have acted on it: when the
 * connection was never made, or when the answer says the request was refused (429, 503). When
 * its connection broke after it was made, or the answer is 502 or 504 (a front of the
 * application that lost or gave up on a request the application may have carried out), it is
 * not sent again: seeding something twice on one copy would make the two copies differ. The
 * connection error is thrown, or the 502 or 504 returned as the answer it is, and the step it
 * belongs to starts over (`again`).
 */
export async function fetchRetry(url, init = {}) {
  const { attempts = ATTEMPTS, firstPause = FIRST_PAUSE, ...rest } = init;
  const method = String(rest.method ?? 'GET').toUpperCase();
  const repeatable = REPEATABLE.has(method);
  let pause = firstPause;
  for (let attempt = 1; ; attempt++) {
    let res = null;
    let failure = null;
    try {
      res = await fetch(url, rest);
    } catch (error) {
      failure = error;
    }
    if (res && !(repeatable ? RETRIED : REFUSED).has(res.status)) return res;
    if (failure && !repeatable && !neverSent(failure)) throw failure;
    if (attempt >= attempts) {
      if (res) return res;
      throw failure;
    }
    // On the record: the address without its query, which may carry a credential.
    let route = String(url);
    try { route = new URL(url).pathname; } catch {}
    const note = { request: `${method} ${route}`, after: res ? String(res.status) : String(failure?.cause?.code ?? failure?.code ?? 'no connection') };
    const noted = sentAgain.get(`${note.request}\n${note.after}`) ?? sentAgain.set(`${note.request}\n${note.after}`, { ...note, times: 0 }).get(`${note.request}\n${note.after}`);
    noted.times += 1;
    const asked = res ? retryAfter(res.headers.get('retry-after')) : null;
    // The answer is not going to be used: let the connection go.
    if (res) await res.arrayBuffer().catch(() => {});
    await sleep(asked ?? pause);
    pause = Math.min(pause * 2, LONGEST_PAUSE);
  }
}

/**
 * Runs a whole step of the rig again, with back-off, when it throws: reading back what was
 * seeded, fetching a description, signing in, or starting an application from nothing. Not for
 * a step that leaves something behind when it half succeeds, unless `before` clears it away.
 * `onRetry` is told about every attempt that failed and is followed by another, so that a
 * retry is on the record and not silent. Throws the last error when the attempts are used up.
 */
export async function again(what, step, { attempts = 4, firstPause = 2000, before, onRetry } = {}) {
  let pause = firstPause;
  for (let attempt = 1; ; attempt++) {
    try {
      return await step();
    } catch (error) {
      if (attempt >= attempts) throw error;
      onRetry?.({ step: what, attempt, error: String(error?.message ?? error).slice(0, 600) });
      await sleep(pause);
      pause = Math.min(pause * 2, LONGEST_PAUSE);
      await before?.();
    }
  }
}

/** A request with a JSON body (`body`), a form (`form`: a string or FormData) or neither. */
export async function request(url, { method, headers = {}, body, form, attempts } = {}) {
  const res = await fetchRetry(url, {
    attempts,
    method: method ?? (body !== undefined || form !== undefined ? 'POST' : 'GET'),
    redirect: 'manual',
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(typeof form === 'string' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...headers },
    body: form ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let data = text;
  try { data = JSON.parse(text); } catch {}
  return { status: res.status, data, text, headers: res.headers, cookies: res.headers.getSetCookie().map((c) => c.split(';')[0]) };
}

/** A request that must succeed: seeding that half fails would make the two copies differ. */
export async function must(url, options) {
  const res = await request(url, options);
  if (res.status >= 400) throw new Error(`${options?.method ?? (options?.body !== undefined || options?.form !== undefined ? 'POST' : 'GET')} ${url} answered ${res.status}: ${res.text.slice(0, 200)}`);
  return res.data;
}
export const post = (url, body, headers = {}) => must(url, { method: 'POST', headers, body });

/** The text of a document that must be there (a description). */
export async function text(url, headers = {}) {
  const res = await fetchRetry(url, { headers });
  if (res.status !== 200) throw new Error(`GET ${url} answered ${res.status}`);
  return res.text();
}

/** Waits for `probe` to return something. Probes are expected to fail while a server starts. */
export async function until(what, probe, tries = 120, pause = 1500) {
  let last = '';
  for (let i = 0; i < tries; i++) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      last = String(error?.message ?? error);
    }
    await sleep(pause);
  }
  throw new Error(`${what}: gave up waiting${last ? ` (${last.slice(0, 200)})` : ''}`);
}
/**
 * `until`, for something that may stop while it is being waited for: a container whose own
 * set-up failed and exited. `stopped()` says why it stopped, or nothing while it runs; it is
 * then started again with `restart()`, at most `restarts` times and after a wait that grows
 * each time (whatever kept it from coming up, a busy machine for one, is given time to
 * pass), and each time is added to `notes`, so that it is on the record and not silent. When
 * it has stopped once more than that, the wait ends at once with the reason, instead of
 * going on beside a dead container.
 */
export async function untilUp(what, probe, { stopped, restart, restarts = 8, notes = [], tries = 120, pause = 1500 } = {}) {
  let last = '';
  let started = 0;
  for (let i = 0; i < tries; i++) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      last = String(error?.message ?? error);
    }
    const why = await stopped();
    if (why) {
      if (started >= restarts) throw new Error(`${what}: stopped ${started + 1} times and was started again ${started} times: ${why}`);
      started += 1;
      notes.push(`${what}: ${why}; started again (${started})`);
      await sleep(pause * started);
      await restart();
    }
    await sleep(pause);
  }
  throw new Error(`${what}: gave up waiting${last ? ` (${last.slice(0, 200)})` : ''}`);
}
/** One attempt, for use inside `until`. */
export const once = (url, options = {}) => request(url, { ...options, attempts: 1 });

/** Pairs two lists by a member that names each item once on each side: [[idA, idB], …]. */
export const pairBy = (listA, listB, key, id = 'id') => {
  const out = [];
  for (const a of listA ?? []) {
    const same = (listB ?? []).filter((x) => x[key] === a[key]);
    if (same.length === 1 && (listA ?? []).filter((x) => x[key] === a[key]).length === 1) out.push([a[id], same[0][id]]);
  }
  return out;
};
export const sha = (value) => createHash('sha256').update(value).digest('hex');
/** The wrong value for the side(s) being spoiled, the right one otherwise. */
export const pick = (which, side, right, wrong) => (which === 'both' || which === side ? wrong : right);
export const basic = (user, password) => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;

/** Writes the user's curl commands, addressed to the baseline, with the credential they use there. */
export const writeCalls = (dir, calls, base, credential) => writeFileSync(path.join(dir, 'calls.sh'), `${calls.map((line) => line.replaceAll('$BASE', base).replaceAll('$TOKEN', credential)).join('\n')}\n`);

/** The description, fetched by hand when `init` said it found none. One command, one line. */
export async function describeByHand(steps, dir, url, headers, command, why) {
  writeFileSync(path.join(dir, 'openapi.json'), await text(url, headers));
  steps.commands.push(command);
  insertAfter(path.join(dir, 'parity.yaml'), 'sources:\n', '  - openapi: ./openapi.json\n');
  steps.lines += 1;
  steps.notes.push(why);
}

/**
 * A zip archive with its files stored uncompressed and every date fixed, so that the same
 * input gives the same bytes on every run. `files` is [[name, Buffer], …].
 */
export function storedZip(files) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of files) {
    const file = Buffer.from(name);
    const sum = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x21, 12); // 1980-01-01
    head.writeUInt32LE(sum, 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(file.length, 26);
    local.push(head, file, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x21, 14);
    entry.writeUInt32LE(sum, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(file.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, file);
    offset += 30 + file.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}
