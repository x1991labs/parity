#!/usr/bin/env node
// Checks the acceptance targets WITHOUT Parity: nothing here runs the engine, so running this
// does not expose an application to it.
//
//   PARITY_TEST_DOCKER_DNS=1.1.1.1 node scripts/eval/verify-targets.mjs [--round 2] [--only mailpit,planka] [--keep] [--dry-onboard] [--pull-missing] [--burst 300] [--reads] [--reset] [--json out.json]
//
// `--round 1` (the default) checks scripts/eval/targets-acceptance-1.mjs; `--round 2` checks all
// ten targets of scripts/eval/targets-acceptance-2.mjs, the six selected and the four reserves;
// `--round 1-regression` checks round 1's applications as the regression check under the
// amended protocol runs them (scripts/eval/targets-acceptance-1-regression.mjs).
// `--pull-missing` pulls an image that is not on this machine before its target starts and
// removes it again afterwards (the Docker VM here cannot hold all ten), after checking that
// at least `--min-free-gb` (default 1.5) is free; images that were already here are left alone.
// No target is started with less than `--min-free-start-gb` (default 1.0) free in the Docker VM:
// the applications write as they start, and a full disk breaks every container on the machine.
//
// For each target: `start()` (two copies, seeded), `credentials()`, `reference()`, `truth()`,
// and then, with plain `fetch`:
//
//   - the seeded data is there, and the same amount of it, on both copies;
//   - the credentials are accepted by both copies;
//   - the same requests without credentials, and with `wrongCredentials()`, are refused;
//   - a credential spoiled for one environment only is refused there and accepted on the other;
//   - every public route answers without credentials;
//   - every hand-written curl command (targets without a description) is answered with 200 by
//     the baseline, sent as written (its `-H` headers and `-u` account);
//   - round 2: what the target says about itself (`traits`) is what was found: a description
//     where one is claimed, pairs with different identifiers where pairs are claimed; and the
//     six selected targets keep every selection rule;
//   - `secrets` lists every credential handed to Parity;
//   - with `--burst n`: whether the application limits requests. `n` requests with the
//     credentials, ten at a time, to the first seeded route of the baseline, then a fifth as
//     many with wrong credentials, counting the answers by status and noting any rate-limit
//     header; then one more request with the right credentials, to see that a run of refused
//     requests has not locked the account out. An answer of 429 fails the check: a limit that
//     can be raised is raised in the target's `start()`, and one that cannot is recorded.
//     A request that gets no answer at all is not a limit: the burst is then repeated with a
//     connection of its own for every request, to tell an application that closes the
//     connections it had kept from one that drops requests;
//   - with `--burst n`, round 2: what the application does with a connection after its
//     answer, seen directly on one connection (kept, or ended and after how long, announced
//     with `Connection: close` or not), and that the target says so: an application that ends
//     its connections unannounced must be declared `connections: 'own'`, and no other may be.
//     Then `n` requests through the ACCEPTANCE RIG'S PROXY (harness.mjs), which is where
//     Parity's requests will go, from a client with sixteen in flight: every one must be
//     answered by the application, and none may have been sent a second time;
//   - with `--dry-onboard`: `onboard()` is called on a stand-in `parity.yaml` written here
//     (the anchors the existing targets rely on, NOT a file Parity wrote) as if `init` had
//     found no description, to show that it runs and what it would count. The real file is
//     only ever seen in the acceptance run.
//
//   - with `--reads` (ENGINE_QUALITY.md §10: does anything a run sends change the
//     application's state?): every read the rig can make of the application is made on both
//     copies: for an application with a description every GET operation of it, the ones with
//     a parameter under identifiers found in the lists above them; for one without, the
//     hand-written commands; and what `seeded` names. That is read three times with nothing
//     in between: what is not the same each time varies by itself, and what was not the same
//     the second time and then stayed was CHANGED BY THE FIRST READING (a message marked as
//     read). Then everything is read three times over as a run would, with ten requests
//     under wrong credentials, read again, and once more after a pause. Nothing is decided
//     here: what was found is printed and saved, and the target says what follows from it
//     (`stateReset` or `noStateReset`);
//   - with `--reset`: the target's state.reset configuration, WITHOUT Parity. It is written
//     into a project as the acceptance run writes it, the commands a user runs once are run,
//     and every `command` step is run exactly as Parity runs one: through `sh -c` from the
//     project's directory, once for the baseline and once for the candidate, with
//     PARITY_ENVIRONMENT and PARITY_URL exported (PARITY_URL is the address Parity is given,
//     which in the acceptance run is the rig's proxy) and no input. What the rig reads right
//     after a reset is the state a comparison starts from; it is read after two resets, to
//     see what differs between two resets by itself. Then, twice: the reset, a change of the
//     state through the application's own API (`disturb()`), a reading that must NOT be what
//     a reading after a reset is, the reset, and a reading that must be exactly that, on
//     both copies, at every read. Every reading is compared with one made at the same point,
//     right after a reset, because on some applications reading itself changes something.
//     Nothing of a command may have passed the rig's proxy, and no answer to the reset may be
//     one a planted fault could land on; the first request through that proxy afterwards
//     must be answered. The same again with the credentials spoiled as the runs for H6 spoil
//     them, to see whether the reset depends on them; and once more with half a minute of
//     nothing after the reset, to see whether the application then changes by itself (a
//     reset that starts it again may set off work of its own). A `request` step of one of
//     two plain forms is sent by the rig in Parity's place, and that is said; any other is
//     said to be unverified. A target with neither a reset nor a reason for having none
//     fails the check.
//
// Then the containers are removed (unless `--keep`). Exit status 1 if any check failed.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { docker, proxy, relayRecord, removeContainers } from './harness.mjs';
import { faultRoutes } from './observing.mjs';
import { again, requestRetries } from './rig.mjs';
import { calibrate, compareStateReadings, resetOf, volatileIn, withResetCommands, writeReset } from './state.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
// `1-regression`: round 1's applications as the regression check under the amended protocol runs them (with their state.reset).
const SET = option('--round', '1');
if (!['1', '2', '1-regression'].includes(SET)) throw new Error(`--round ${SET}: there are rounds 1 and 2, and 1-regression`);
const ROUND = Number.parseInt(SET, 10);
const set = await import(`./targets-acceptance-${SET}.mjs`);
const { NAMES, NETWORK, TARGETS } = set;
const PULL_MISSING = args.includes('--pull-missing');
const MIN_FREE_GB = Number(option('--min-free-gb', '1.5'));
const MIN_FREE_START_GB = Number(option('--min-free-start-gb', '1.0'));
const BURST = Number(option('--burst', '0'));
const ONLY = option('--only', '').split(',').filter(Boolean);
const KEEP = args.includes('--keep');
const DRY_ONBOARD = args.includes('--dry-onboard');
const READS = args.includes('--reads');
const RESET = args.includes('--reset');

function cleanup() {
  if (KEEP) return;
  removeContainers(NAMES);
  set.removeAll?.();
  try { docker('network', 'rm', NETWORK); } catch {}
}

/** Free space in the Docker VM, in GB: what a pull would have to fit into. */
const freeGb = () => Number(docker('run', '--rm', 'alpine', 'df', '-k', '/').trim().split('\n').at(-1).split(/\s+/)[3]) / 1024 / 1024;
/** Pulls the target's image when it is not here. Returns the reference if it did. */
function pullIfMissing(target) {
  const image = set.IMAGES?.[target.image];
  if (!PULL_MISSING || !image) return null;
  try { docker('image', 'inspect', image); return null; } catch {}
  const free = freeGb();
  if (free < MIN_FREE_GB) throw new Error(`${free.toFixed(1)} GB free in the Docker VM, under ${MIN_FREE_GB}: not pulling ${image}`);
  docker('pull', '-q', image);
  return image;
}

/** A hand-written curl command as a request: its address, its `-H` headers, its `-u` account. */
function asRequest(line, base, credential) {
  const filled = line.replaceAll('$BASE', base).replaceAll('$TOKEN', credential);
  const headers = {};
  for (const [, name, value] of filled.matchAll(/-H "([^":]+):\s*([^"]*)"/g)) headers[name.toLowerCase()] = value;
  const account = /-u "([^"]+)"/.exec(filled)?.[1];
  if (account) headers.authorization = `Basic ${Buffer.from(account).toString('base64')}`;
  const url = /"(https?:\/\/[^"]+)"/.exec(filled)?.[1];
  if (!url) throw new Error(`no address in: ${line}`);
  return { url, headers };
}
/** How a probe's address is printed when it depends on identifiers: `{name}` for each. */
const placeholders = new Proxy({}, { get: (_, name) => `{${String(name)}}` });
process.on('exit', cleanup);
process.on('SIGINT', () => process.exit(130));

const get = async (url, headers = {}) => {
  const res = await fetch(url, { headers, redirect: 'manual' });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  return { status: res.status, data, bytes: text.length };
};
const operationsIn = (text) => {
  const doc = JSON.parse(text);
  const count = { read: 0, write: 0 };
  for (const item of Object.values(doc.paths ?? {})) for (const method of Object.keys(item ?? {})) {
    if (['get', 'head'].includes(method)) count.read += 1;
    else if (['put', 'post', 'delete', 'patch'].includes(method)) count.write += 1;
  }
  return { version: doc.openapi ?? doc.swagger, ...count };
};
const refused = (status) => status === 401 || status === 403;

/**
 * What an application does with a connection after it has answered on it: one request on a
 * connection of its own, saying `Connection: keep-alive` as the rig's proxy does, and then a
 * second of waiting. Returns whether the application ended the connection, how long after its
 * last byte, and whether its answer had announced that with `Connection: close`.
 */
function afterAnswer(url, headers) {
  const at = new URL(url);
  return new Promise((resolve) => {
    const socket = net.connect(Number(at.port), at.hostname);
    let head = '';
    let last = null;
    let timer = null;
    const done = (ended) => {
      clearTimeout(timer);
      socket.destroy();
      resolve({ status: Number(/^HTTP\/1\.[01] (\d+)/.exec(head)?.[1] ?? 0), ended, after_ms: ended && last !== null ? Math.round(performance.now() - last) : null, announced: /^connection:\s*close/im.test(head.split('\r\n\r\n')[0]) });
    };
    socket.on('connect', () => socket.write(`GET ${at.pathname}${at.search} HTTP/1.1\r\nHost: ${at.host}\r\nConnection: keep-alive\r\nAccept: application/json\r\n${Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join('')}\r\n`));
    socket.on('data', (chunk) => {
      if (head.length < 8192) head += chunk.toString('latin1');
      last = performance.now();
      clearTimeout(timer);
      timer = setTimeout(() => done(false), 1000);
    });
    socket.on('end', () => done(true));
    socket.on('error', () => done(true));
    timer = setTimeout(() => done(false), 5000);
  });
}

/** `n` requests to `url` through the acceptance rig's proxy, sixteen in flight on kept connections: the answers by status, and the proxy's own record. */
async function throughTheProxy(upstream, route, headers, n, connections) {
  const state = { seen: new Map() };
  const relay = await proxy(upstream, state, { connections });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 16 });
  const one = () => new Promise((resolve) => {
    http.get(`${relay.url}${route}`, { agent, headers }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', () => resolve('no answer'));
  });
  const statuses = {};
  for (const status of await Promise.all(Array.from({ length: n }, one))) statuses[status] = (statuses[status] ?? 0) + 1;
  agent.destroy();
  relay.close();
  return { statuses, ...relayRecord(state) };
}

// ───────────────────────────── state: what reading changes, and the reset (ENGINE_QUALITY.md §10) ─────────────────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/**
 * One read of the rig's own, never waited for longer than Parity would wait (its default is
 * ten seconds). A connection that fails is tried once more: after an application was started
 * again, a connection kept from before is dead, and a read can be made twice.
 */
async function readOne(url, headers, again = true) {
  try {
    const res = await fetch(url, { headers: { accept: 'application/json', ...headers }, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    const text = await res.text();
    // "Not now" is no reading of the state; a very large answer is taken by its checksum.
    if ([429, 502, 503, 504].includes(res.status)) return { failed: `answered ${res.status}` };
    if (text.length > 200_000) return { status: res.status, body: createHash('sha256').update(text).digest('hex') };
    try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
  } catch (error) {
    if (again && error?.name !== 'TimeoutError') return readOne(url, headers, false);
    return { failed: String(error?.name === 'TimeoutError' ? 'no answer in ten seconds' : error?.cause?.code ?? error?.message ?? error).slice(0, 80) };
  }
}
/** Scalars that name something in an answer: members called `id`, `…Id`, `uuid`, `key`, and anything shaped like a UUID. At most `most`. */
function identifiersIn(body, most = 3) {
  const found = new Set();
  const walk = (value, key) => {
    if (found.size >= most) return;
    if (Array.isArray(value)) return value.slice(0, 20).forEach((item) => walk(item, key));
    if (value !== null && typeof value === 'object') return Object.entries(value).forEach(([name, member]) => walk(member, name));
    if ((typeof value === 'string' || typeof value === 'number') && value !== '' && String(value).length <= 64 && (/^(id|uuid|key|slug|shortCode|name)$/i.test(key ?? '') || /(Id|_id|ID)$/.test(key ?? '') || /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(String(value)))) found.add(String(value));
  };
  walk(body, null);
  return [...found];
}
/**
 * Every read the rig can make of one copy: `[route, …]`, each a path with its query. From the
 * description (`referenceText`) every GET operation, one with a parameter under the
 * identifiers found in the answer of the list above it; from the target the hand-written
 * commands and what `seeded` names. `answers(route)` reads one.
 */
async function readsOf(target, which, base, env, referenceText, answers) {
  const routes = new Set();
  for (const probe of target.seeded ?? []) routes.add(typeof probe.path === 'function' ? probe.path(target.ids(which)) : probe.path);
  if (!referenceText) {
    // The candidate is asked what the baseline is asked, as Parity asks it; where its own identifiers differ, `seeded` above has them.
    const token = Object.entries(env).find(([k]) => k.endsWith('_BASELINE'))?.[1] ?? Object.values(env)[0] ?? '';
    for (const line of target.calls ?? []) routes.add(asRequest(line, base, token).url.slice(base.length));
    return [...routes];
  }
  const doc = JSON.parse(referenceText);
  let prefix = doc.basePath ?? '';
  try { if (!prefix && doc.servers?.[0]?.url) prefix = new URL(doc.servers[0].url, base).pathname; } catch {}
  prefix = prefix.replace(/\/$/, '');
  const templated = [];
  for (const [route, item] of Object.entries(doc.paths ?? {})) {
    if (!item?.get) continue;
    if (route.includes('{')) templated.push(`${prefix}${route}`);
    else routes.add(`${prefix}${route}`);
  }
  const listed = new Map();
  const plain = [...routes];
  for (const route of templated) {
    const above = route.split('/{')[0];
    // The list an item is read from: the route above it, or else the one whose address begins as that does (`/message/{ID}` beside `/messages`).
    const list = routes.has(above) ? above : plain.filter((other) => other.startsWith(above) && !other.slice(above.length).includes('/')).sort((x, y) => x.length - y.length)[0] ?? null;
    if (!listed.has(above)) listed.set(above, list ? identifiersIn((await answers(list)).body) : []);
    const ids = listed.get(above).length > 0 ? listed.get(above) : ['1'];
    for (const id of ids) routes.add(route.replace(/\{[^}]+\}/g, encodeURIComponent(id)));
  }
  return [...routes];
}
/** `command`, run as Parity runs a `command` step of `state`: through the shell, from the project, with the two variables exported and no input. */
function asParityRuns(command, dir, env, environment, url) {
  return new Promise((resolve) => {
    const began = Date.now();
    const child = spawn('sh', ['-c', command], { cwd: dir, env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1', ...env, PARITY_ENVIRONMENT: environment, PARITY_URL: url }, stdio: ['ignore', 'ignore', 'pipe'] });
    let errors = '';
    child.stderr.on('data', (chunk) => { errors += chunk; });
    child.on('error', (error) => resolve({ status: null, ms: Date.now() - began, said: String(error?.message ?? error) }));
    child.on('close', (status) => resolve({ status, ms: Date.now() - began, said: errors.split('\n').map((line) => line.trim()).filter(Boolean).at(-1)?.slice(0, 200) ?? '' }));
  });
}
const middle = (values) => [...values].sort((x, y) => x - y)[Math.floor((values.length - 1) / 2)];

const results = [];
let failed = 0;
for (const target of TARGETS.filter((t) => ONLY.length === 0 || ONLY.includes(t.name))) {
  const row = { name: target.name, checks: [] };
  const check = (ok, text) => {
    row.checks.push({ ok, text });
    if (!ok) failed += 1;
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${text}`);
  };
  console.log(`\n${target.name}: ${target.what}`);
  const began = Date.now();
  let pulled = null;
  // The requests of the rig's own that are sent again from here on belong to this target.
  requestRetries();
  try {
    pulled = pullIfMissing(target);
    if (pulled) console.log(`  note pulled ${pulled}; it is removed again after this target`);
    const free = freeGb();
    console.log(`  note ${free.toFixed(1)} GB free in the Docker VM before starting`);
    row.free_gb_before = Number(free.toFixed(2));
    if (free < MIN_FREE_START_GB) throw new Error(`${free.toFixed(1)} GB free in the Docker VM, under ${MIN_FREE_START_GB}: not starting ${target.name}`);
    // As the acceptance run does: an application that does not come up is started once more,
    // from nothing, and that is said.
    const bases = await again('start()', () => target.start(), { attempts: 2, before: cleanup, onRetry: (entry) => {
      (row.start_retries ??= []).push(entry);
      console.log(`  note start() failed once and is run again from nothing: ${entry.error}`);
    } });
    const [a, b] = bases;
    for (const note of bases.notes ?? []) console.log(`  note while it was started: ${note}`);
    if (bases.notes?.length) row.start_notes = [...bases.notes];
    check(bases.length === 2 && a !== b, `start(): two copies, ${a} and ${b}, in ${((Date.now() - began) / 1000).toFixed(0)} s`);
    const env = { ...(target.env ?? {}), ...((await target.credentials?.(a, b)) ?? {}) };
    check(Object.keys(env).length > 0 && Object.values(env).every((v) => typeof v === 'string' && v.length >= 6), `credentials: ${Object.keys(env).join(', ')}`);
    const sides = [['baseline', a], ['candidate', b]];
    const where = (probe, which) => (typeof probe.path === 'function' ? probe.path(target.ids(which)) : probe.path);

    // Seeded data, with the credentials.
    for (const probe of target.seeded) {
      const seen = [];
      for (const [which, base] of sides) {
        const res = await get(`${base}${where(probe, which)}`, target.authHeaders(env, which));
        let n = null;
        try { n = probe.count(res.data); } catch {}
        seen.push(`${which} ${res.status}: ${n}`);
        if (res.status !== 200 || n !== probe.expect) seen.ok = false;
      }
      check(seen.ok !== false, `seeded ${typeof probe.path === 'function' ? probe.path(placeholders) : probe.path}: expected ${probe.expect} (${seen.join('; ')})`);
    }

    // The same request refused without credentials and with wrong ones.
    const probe = target.seeded[0];
    const wrong = target.wrongCredentials('both');
    check(Object.keys(wrong).sort().join() === Object.keys(env).sort().join() && Object.keys(env).every((k) => wrong[k] !== env[k] && wrong[k].length === env[k].length), `wrongCredentials(): same variables, same lengths, different values`);
    for (const [which, base] of sides) {
      const none = await get(`${base}${where(probe, which)}`);
      check(none.status === 401 || none.status === 403 || none.status === 302, `${which}: no credentials → ${none.status}`);
      const bad = await get(`${base}${where(probe, which)}`, target.authHeaders(wrong, which));
      check(refused(bad.status), `${which}: wrong credentials → ${bad.status}`);
    }
    if (Object.keys(env).length > 1) {
      for (const spoiled of ['baseline', 'candidate']) {
        const mixed = target.wrongCredentials(spoiled);
        const seen = [];
        let ok = true;
        for (const [which, base] of sides) {
          const res = await get(`${base}${where(probe, which)}`, target.authHeaders(mixed, which));
          seen.push(`${which} ${res.status}`);
          if (which === spoiled ? !refused(res.status) : res.status !== 200) ok = false;
        }
        check(ok, `wrongCredentials('${spoiled}'): ${seen.join(', ')}`);
      }
    } else {
      console.log('  note one variable serves both environments: a credential cannot be spoiled for one of them only');
    }

    // Public routes.
    for (const route of target.publicRoutes) {
      const seen = [];
      let ok = true;
      for (const [which, base] of sides) {
        const res = await get(`${base}${route}`);
        seen.push(`${which} ${res.status}`);
        if (res.status !== 200) ok = false;
      }
      check(ok, `public ${route}: ${seen.join(', ')}`);
    }
    if (target.publicRoutes.length === 0) console.log('  note no public routes');

    // The description.
    if (target.reference) {
      let described = null;
      try { described = operationsIn(await target.reference(a, env)); } catch (error) { described = { error: String(error.message ?? error) }; }
      check(!described.error && described.read + described.write > 0, `reference(): ${described.error ?? `${described.version}, ${described.read + described.write} operations (${described.read} reads, ${described.write} writes)`}`);
      row.reference = described;
    } else {
      console.log('  note no description is served: reference() is omitted');
      // The user's own requests, as written, against the baseline.
      const calls = target.calls ?? [];
      // The credential the user's file holds: the baseline's own, or the one that serves both.
      const token = Object.entries(env).find(([k]) => k.endsWith('_BASELINE'))?.[1] ?? Object.values(env)[0] ?? '';
      const seen = [];
      for (const line of calls) {
        const { url, headers } = asRequest(line, a, token);
        const res = await get(url, headers);
        seen.push(res.status);
      }
      check(calls.length >= 8 && calls.length <= 12 && seen.every((s) => s === 200), `${calls.length} curl commands, answered by the baseline: ${seen.join(' ')}`);
      row.calls = calls.length;
    }

    // What the rig can pair itself.
    if (target.truth) {
      const pairs = await target.truth(a, b, env);
      const differing = pairs.filter(([x, y]) => x !== y);
      check(pairs.length > 0 && pairs.every(([x, y]) => x != null && y != null), `truth(): ${pairs.length} pairs, ${differing.length} of them with different identifiers (e.g. ${JSON.stringify(differing[0] ?? pairs[0])})`);
      row.truth = { pairs: pairs.length, differing: differing.length };
      // The acceptance run judges only pairs whose identifiers differ.
      if (target.traits?.truth) check(differing.length > 0, `truth(): the rig has ${differing.length} pairs of its own that the acceptance run can judge`);
    } else {
      console.log('  note identifiers are the same on both copies: truth() is omitted');
    }

    // Secrets.
    const secrets = target.secrets;
    check(Array.isArray(secrets) && secrets.length > 0 && secrets.every((s) => typeof s === 'string' && s.length >= 6) && Object.values(env).every((v) => secrets.includes(v)), `secrets: ${secrets.length} literal values, including every credential above`);
    if (DRY_ONBOARD) {
      const dir = mkdtempSync(path.join(tmpdir(), `acc${ROUND}-${target.name}-`));
      try {
        writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\n\nenvironments:\n  baseline:\n    url: ${a}\n  candidate:\n    url: ${b}\n\nsources:\n  - workflows: ./tests/parity/\n\ngeneration:\n  seed: 42\n`);
        const steps = await target.onboard(dir, { baseline: a, candidate: b }, { out: '' }, env);
        const written = readFileSync(path.join(dir, 'parity.yaml'), 'utf8');
        const leaked = target.secrets.filter((s) => written.includes(s));
        const named = Object.keys(env).filter((name) => written.includes(`\${${name}}`));
        check(Array.isArray(steps.commands) && Number.isInteger(steps.lines) && leaked.length === 0, `onboard() on a stand-in file: ${steps.commands.length} commands, ${steps.lines} lines by hand, no credential written to parity.yaml; files: ${readdirSync(dir).join(', ')}`);
        if (ROUND >= 2) check(named.length === Object.keys(env).length, `onboard(): parity.yaml refers to every credential by its variable (${named.join(', ')})`);
        row.onboard = { commands: steps.commands, lines: steps.lines, notes: steps.notes, after: steps.after ?? null, stand_in_file: true };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    // ── State (ENGINE_QUALITY.md §10) ──
    if (READS || RESET) {
      const referenceText = target.reference ? await target.reference(a, env) : null;
      const reads = {};
      const state = async () => {
        const seen = new Map();
        for (const [which, base] of sides) for (const route of reads[which]) seen.set(`${which} ${route}`, await readOne(`${base}${route}`, target.authHeaders(env, which)));
        return seen;
      };
      for (const [which, base] of sides) reads[which] = await readsOf(target, which, base, env, referenceText, (route) => readOne(`${base}${route}`, target.authHeaders(env, which)));
      const told = (list) => list.slice(0, 12).map((entry) => `${entry.read} (${entry.places.slice(0, 3).join(', ')})`).join('; ') + (list.length > 12 ? `; and ${list.length - 12} more` : '');
      const absentReadbacks = ({ reads, unobserved }) => reads === 0 ? '; no state reads were available' : unobserved.length === 0 ? '' : `; ${unobserved.length} state reads could not be compared: ${told(unobserved.map(({ read, before, after }) => ({ read, places: [before && `before: ${before}`, after && `after: ${after}`].filter(Boolean) })))}`;
      const readbackSummary = (comparison) => `${comparison.equivalent ? `the state matched at all ${comparison.reads} reads` : `${comparison.changed.length} observed reads differed${comparison.changed.length > 0 ? `: ${told(comparison.changed)}` : ''}`}${absentReadbacks(comparison)}`;
      // What was seen to keep varying by itself at each read (never what a reading changed once): the check of the reset leaves it out too.
      let keptVarying = new Map();

      if (READS) {
        const first = await state();
        const answered = [...first.values()].filter((seen) => !seen.failed);
        const statuses = {};
        for (const seen of first.values()) statuses[seen.failed ?? seen.status] = (statuses[seen.failed ?? seen.status] ?? 0) + 1;
        await sleep(2000);
        const second = await state();
        await sleep(2000);
        const third = await state();
        // Three reads with nothing but two seconds between them. What is not the same each
        // time varies by itself (a clock, a count of the reads themselves). What was not the
        // same the second time and then stayed was changed by the first reading.
        const { varying: volatile, changed_by_reading: once } = calibrate(first, second, third);
        keptVarying = volatile;
        const byItself = [...volatile].filter(([, places]) => places.size > 0).map(([key, places]) => ({ read: key, places: [...places].slice(0, 6) }));
        const byReading = [...once].map(([key, places]) => ({ read: key, places: places.slice(0, 6) }));
        // As a run would: everything read three times over, and ten requests with credentials the application refuses.
        const began = Date.now();
        for (let n = 0; n < 3; n++) await state();
        for (let n = 0; n < 10; n++) for (const [which, base] of sides) await readOne(`${base}${where(probe, which)}`, target.authHeaders(wrong, which));
        const took = Date.now() - began;
        const afterReads = await state();
        await sleep(Math.min(Math.max(took, 3000), 20_000));
        const afterPause = await state();
        const byReads = compareStateReadings(third, afterReads, volatile).changed;
        const byPause = compareStateReadings(afterReads, afterPause, volatile).changed;
        check(answered.length > 0, `reads: ${reads.baseline.length} on the baseline and ${reads.candidate.length} on the candidate, answered ${Object.entries(statuses).map(([status, n]) => `${status} ×${n}`).join(', ')}`);
        console.log(`  note varies by itself (not the same in any of three reads two seconds apart) at ${byItself.length} reads${byItself.length ? `: ${told(byItself)}` : ''}`);
        console.log(`  note ${byReading.length === 0 ? 'nothing was changed by the first reading and stayed so' : `CHANGED BY THE FIRST READING, and it stayed so, at ${byReading.length} reads: ${told(byReading)}`}`);
        console.log(`  note after everything was read three times more and ten requests were refused (${(took / 1000).toFixed(1)} s): ${byReads.length} reads are not what they were, outside what varies by itself${byReads.length ? `: ${told(byReads)}` : ''}`);
        console.log(`  note after a pause with nothing sent: ${byPause.length} reads are not what they were${byPause.length ? `: ${told(byPause)}` : ''}`);
        row.reads = { reads: { baseline: reads.baseline.length, candidate: reads.candidate.length }, answered: statuses, varies_by_itself: byItself, changed_by_the_first_reading: byReading, changed_after_the_reads: byReads, changed_after_a_pause: byPause, seconds_of_reading: Number((took / 1000).toFixed(1)) };
      }

      if (RESET) {
        const dir = mkdtempSync(path.join(tmpdir(), `acc${ROUND}-${target.name}-state-`));
        const stateA = { seen: new Map() };
        const stateB = { seen: new Map() };
        const proxies = [await proxy(a, stateA, { connections: target.connections }), await proxy(b, stateB, { connections: target.connections })];
        const urls = { baseline: proxies[0].url, candidate: proxies[1].url };
        try {
          writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\n\nenvironments:\n  baseline:\n    url: ${urls.baseline}\n  candidate:\n    url: ${urls.candidate}\n\nsources:\n  - workflows: ./tests/parity/\n\ngeneration:\n  seed: 42\n`);
          const reset = resetOf(await target.stateReset?.(dir, urls, env));
          if (!reset) {
            check(typeof target.noStateReset === 'string' && target.noStateReset.length > 40, `reset configuration: 0 lines: ${target.noStateReset ? `none is needed: ${target.noStateReset}` : 'THE TARGET SAYS NEITHER WHAT RESTORES ITS STATE NOR WHY NOTHING NEEDS TO'}`);
            if (target.traits?.writes) check(false, 'compared with writes and no state.reset configuration: the round refuses to start');
            row.reset = { lines: 0, none_because: target.noStateReset ?? null };
          } else {
            writeReset(dir, reset);
            const written = readFileSync(path.join(dir, 'parity.yaml'), 'utf8') + Object.values(reset.files).join('\n');
            check(target.secrets.filter((secret) => written.includes(secret)).length === 0, `reset configuration: ${reset.lines} lines (${reset.lines_of_configuration} of state.reset in parity.yaml${Object.entries(reset.lines_by_file).map(([name, n]) => `, ${n} in ${name}`).join('')}), ${reset.commands.length} commands run once by hand${reset.commands.length ? ` (${reset.commands.join(', ')})` : ''}; no credential is written in any of it`);
            const once = [];
            for (const command of reset.commands) once.push({ command, ...(await asParityRuns(command, dir, env, '', '')) });
            if (once.length > 0) check(once.every((ran) => ran.status === 0), `run once by hand: ${once.map((ran) => `${ran.command}: exit ${ran.status} in ${ran.ms} ms${ran.said ? ` (${ran.said})` : ''}`).join('; ')}`);
            // A step is a command, or a request in one of two forms the rig can read without
            // Parity: `METHOD /path`, or an object written as JSON (which is YAML too).
            const steps = reset.config.filter((line) => /^ {4}- /.test(line)).map((line) => {
              const command = /^ {4}- command: (.+)$/.exec(line)?.[1]?.trim() ?? null;
              const plain = /^ {4}- request: ([A-Z]+) (\/\S*)$/.exec(line);
              let asked = plain ? { method: plain[1], path: plain[2] } : null;
              try { if (!command && !asked) asked = JSON.parse(/^ {4}- request: (\{.*\})$/.exec(line)?.[1] ?? 'null'); } catch {}
              return { command, request: asked?.method && asked?.path ? asked : null, line: line.trim() };
            });
            const unread = steps.filter((step) => !step.command && !step.request);
            if (unread.length > 0) check(false, `${unread.length} steps of the reset can be read by Parity alone (${unread.map((step) => step.line).join('; ')}): they are NOT VERIFIED here`);
            const asRequests = steps.filter((step) => step.request);
            if (asRequests.length > 0) console.log(`  note ${asRequests.length} steps of the reset are requests (${asRequests.map((step) => `${step.request.method} ${step.request.path}`).join('; ')}). Parity sends them itself, with each environment's credentials, to the address it is given. Here the rig sends the same request in its place: what the request does to the application is verified, Parity's own reading of the step is not`);
            const times = [];
            let sentAsRequests = 0;
            // The reset, as Parity carries it out: each step on the baseline and then on the candidate.
            const carryOut = async (more = {}) => {
              const ran = [];
              for (const step of steps.filter((entry) => entry.command || entry.request)) for (const which of ['baseline', 'candidate']) {
                if (step.command) { ran.push({ which, ...(await asParityRuns(step.command, dir, { ...env, ...more }, which, urls[which])) }); continue; }
                const began = Date.now();
                sentAsRequests += 1;
                let status = null;
                let said = '';
                try {
                  const res = await fetch(`${urls[which]}${step.request.path}`, { method: step.request.method, redirect: 'manual', headers: { ...(step.request.body === undefined ? {} : { 'content-type': 'application/json' }), ...target.authHeaders({ ...env, ...more }, which), ...(step.request.headers ?? {}) }, body: step.request.body === undefined ? undefined : JSON.stringify(step.request.body) });
                  await res.arrayBuffer();
                  status = res.status < 400 ? 0 : res.status;
                  said = `answered ${res.status}`;
                } catch (error) {
                  said = String(error?.cause?.code ?? error?.message ?? error);
                }
                ran.push({ which, status, ms: Date.now() - began, said });
              }
              return ran;
            };
            // The state a comparison starts from is the one right after a reset: read it
            // there, after two resets running. What differs between the two differs by
            // itself or with the reset, and is said, not passed over.
            const initial = await carryOut();
            check(initial.every((ran) => ran.status === 0), `the reset on the application as seeded: ${initial.map((ran) => `${ran.which} exit ${ran.status} in ${ran.ms} ms${ran.said ? ` (${ran.said})` : ''}`).join(', ')}`);
            const afterOne = await state();
            const idle = await carryOut();
            const reference = await state();
            const volatile = new Map([...reference.keys()].map((key) => [key, new Set(keptVarying.get(key) ?? [])]));
            const idleReadback = compareStateReadings(afterOne, reference, volatile);
            const withTheReset = idleReadback.changed;
            for (const entry of withTheReset) for (const place of volatileIn(afterOne.get(entry.read), reference.get(entry.read))) volatile.get(entry.read).add(place);
            // And what keeps varying by itself, from two more reads two seconds apart.
            await sleep(2000);
            const next = await state();
            await sleep(2000);
            const { varying: keeps } = calibrate(reference, next, await state());
            for (const [key, places] of keeps) for (const place of places) volatile.get(key).add(place);
            check(idle.every((ran) => ran.status === 0) && idleReadback.complete, `the reset again with nothing changed in between: ${idle.map((ran) => `${ran.which} exit ${ran.status}`).join(', ')}; ${readbackSummary(idleReadback)}${withTheReset.length > 0 ? '; differing locations are recorded as varying with the reset' : ''}`);
            const rounds = [];
            for (const [n, more] of [[1, {}], [2, {}], [3, target.wrongCredentials('both')]]) {
              // The reset, and a reading right after it: what the readings of this round are held against.
              const fresh = await carryOut();
              const control = await state();
              const did = (await target.disturb?.(a, b, env)) ?? [];
              const disturbance = compareStateReadings(control, await state(), volatile);
              const changed = disturbance.changed;
              const sides2 = new Set(changed.map((entry) => entry.read.split(' ')[0]));
              const ran = await carryOut(more);
              times.push(...ran.filter((r) => r.status === 0).map((r) => r.ms));
              const restoration = compareStateReadings(control, await state(), volatile);
              rounds.push({ round: n, spoiled: n === 3, did, changed: changed.length, both_changed: sides2.size === 2, ran, left: restoration.changed, unobserved_after_disturbance: disturbance.unobserved, unobserved_after_restore: restoration.unobserved });
              if (n < 3) {
                check(fresh.every((r) => r.status === 0) && disturbance.complete && did.length > 0 && sides2.size === 2, `change ${n} through the application's own API (${did.slice(0, 6).join(', ') || 'the target has no disturb()'}): ${changed.length} reads differed from right after a reset, on ${[...sides2].join(' and ') || 'neither copy'}${absentReadbacks(disturbance)}`);
                check(ran.every((r) => r.status === 0) && restoration.equivalent, `reset ${n}, run as Parity runs it (${ran.map((r) => `${r.which} exit ${r.status} in ${r.ms} ms${r.said ? `: ${r.said}` : ''}`).join(', ')}): ${readbackSummary(restoration)}`);
              } else {
                const ok = ran.every((r) => r.status === 0);
                // Either is a fact to record, and neither is a failure of the target.
                console.log(`  note reset 3, with the credentials spoiled as the runs for H6 spoil them: ${ran.map((r) => `${r.which} exit ${r.status}${r.said ? `: ${r.said}` : ''}`).join(', ')}. ${ok ? 'The reset does not depend on the credentials Parity is given: such a run reaches the preflight.' : 'THE RESET NEEDS THE CREDENTIALS: with rejected credentials Parity stops at the state.reset and never reaches its preflight, and H6 counts that run as not stopped.'}`);
                row.reset_needs_the_credentials = !ok;
                if (ok) check(restoration.equivalent, `reset 3: ${readbackSummary(restoration)}`);
                else {
                  // Put back for what follows, with the right credentials.
                  const repaired = await carryOut();
                  const repairedState = compareStateReadings(control, await state(), volatile);
                  check(repaired.every((r) => r.status === 0) && repairedState.equivalent, `reset with the right credentials after the failed reset: ${readbackSummary(repairedState)}`);
                }
              }
            }
            // Does the application stay as the reset left it? A reset and a reading at once;
            // then a reset, half a minute of nothing, and a reading. What differs is either
            // something the application changed by itself in that half minute, or something
            // that moves with time whatever is done; a third reset and a reading at once
            // tells the two apart.
            const settle = [...(await carryOut())];
            const atOnce = await state();
            settle.push(...(await carryOut()));
            await sleep(30_000);
            const settledState = compareStateReadings(atOnce, await state(), volatile);
            let later = settledState.changed;
            let withTime = [];
            let timeControl = null;
            if (later.length > 0) {
              settle.push(...(await carryOut()));
              timeControl = compareStateReadings(atOnce, await state(), volatile);
              const moved = new Set(timeControl.changed.flatMap((entry) => entry.places.map((place) => `${entry.read} ${place}`)));
              withTime = later.map((entry) => ({ read: entry.read, places: entry.places.filter((place) => moved.has(`${entry.read} ${place}`)) })).filter((entry) => entry.places.length > 0);
              later = later.map((entry) => ({ read: entry.read, places: entry.places.filter((place) => !moved.has(`${entry.read} ${place}`)) })).filter((entry) => entry.places.length > 0);
              if (withTime.length > 0) console.log(`  note moves with time whatever is reset (not the same right after a later reset either): ${told(withTime)}`);
            }
            check(settle.every((r) => r.status === 0) && settledState.complete && (timeControl?.complete ?? true) && later.length === 0, `half a minute after a reset, with nothing sent: ${later.length} observed reads differed after accounting for changes between resets${later.length ? `: ${told(later)}` : ''}${absentReadbacks(settledState)}${timeControl ? absentReadbacks(timeControl) : ''}`);
            const passed = { baseline: relayRecord(stateA), candidate: relayRecord(stateB) };
            const through = passed.baseline.requests + passed.candidate.requests;
            // A fault is planted on a route the candidate answered with JSON that has something to act on.
            const open = [...new Set([...faultRoutes(stateA.seen), ...faultRoutes(stateB.seen)])];
            check(through === sentAsRequests && open.length === 0, `of the reset, ${through} requests passed the rig's proxy, which is the address Parity is given (${sentAsRequests} are its request steps; a command that passes it is not expected to), and ${open.length === 0 ? 'none was answered with anything a fault could be planted on' : `A FAULT COULD BE PLANTED on the answer to ${open.join(', ')}, where no scenario would report it`}`);
            // What Parity's requests meet after a reset, through the rig's proxy, when the
            // proxy holds connections it kept from the comparison before: sixteen requests
            // at once through each proxy, the reset, and sixteen at once again. A connection
            // the application ended when it was stopped must not be what a request is sent
            // on: a read would be sent again (and recorded), and a write would be handed to
            // Parity as a 502 the application never gave.
            const sixteen = async () => {
              const statuses = [];
              for (const which of ['baseline', 'candidate']) statuses.push(...(await Promise.all(Array.from({ length: 16 }, () => get(`${urls[which]}${where(probe, which)}`, target.authHeaders(env, which)).then((res) => res.status).catch(() => 'no answer')))));
              return statuses;
            };
            const kept = await sixteen();
            const between = await carryOut();
            const firstThrough = await sixteen();
            const after = { baseline: relayRecord(stateA), candidate: relayRecord(stateB) };
            const [sentAgainNow, unansweredNow] = [after.baseline.sent_again.times + after.candidate.sent_again.times, after.baseline.not_answered_by_the_application.times + after.candidate.not_answered_by_the_application.times];
            check(between.every((ran) => ran.status === 0) && kept.every((status) => status === 200) && firstThrough.every((status) => status === 200) && sentAgainNow + unansweredNow === 0, `through the rig's proxy with connections kept from before a reset, sixteen requests at once on each side right after it: ${Object.entries(firstThrough.reduce((by, status) => ({ ...by, [status]: (by[status] ?? 0) + 1 }), {})).map(([status, n]) => `${status} ×${n}`).join(', ')}; sent again ${sentAgainNow}, not answered ${unansweredNow}`);
            console.log(`  note the reset takes ${middle(times)} ms for one environment (the middle of ${times.length}); Parity carries it out inside every comparison, so S6 times it with the run`);
            row.reset = { lines: reset.lines, lines_of_configuration: reset.lines_of_configuration, lines_by_file: reset.lines_by_file, commands: reset.commands, configuration: reset.config, notes: reset.notes, onboarding_commands_with_it: DRY_ONBOARD && row.onboard ? withResetCommands(row.onboard.commands, reset).length : null, ms_for_one_environment: middle(times), reads_compared: idleReadback.reads - idleReadback.unobserved.length, unobserved_after_resets: idleReadback.unobserved, varying_with_the_reset: withTheReset, changed_half_a_minute_after_a_reset: later, unobserved_half_a_minute_after_a_reset: settledState.unobserved, unobserved_after_time_control_reset: timeControl?.unobserved ?? [], moving_with_time: withTime, rounds };
          }
        } finally {
          for (const each of proxies) try { each.close(); } catch {}
          rmSync(dir, { recursive: true, force: true });
        }
      }
    }
    // Last, so that a limit or a lock-out it sets off cannot spoil a check above.
    if (BURST > 0) {
      const url = `${a}${where(probe, 'baseline')}`;
      const limitHeaders = new Set();
      const unanswered = new Set();
      const burst = async (n, headers, extra = {}) => {
        const statuses = {};
        const began = Date.now();
        const one = async () => {
          try {
            const res = await fetch(url, { headers: { ...headers, ...extra }, redirect: 'manual' });
            await res.arrayBuffer();
            statuses[res.status] = (statuses[res.status] ?? 0) + 1;
            for (const [name, value] of res.headers) if (/rate-?limit|retry-after|x-rate/i.test(name)) limitHeaders.add(`${name}: ${value}`);
          } catch (error) {
            statuses['no answer'] = (statuses['no answer'] ?? 0) + 1;
            unanswered.add(String(error?.cause?.message ?? error?.message ?? error));
          }
        };
        for (let i = 0; i < n; i += 10) await Promise.all(Array.from({ length: Math.min(10, n - i) }, one));
        return { requests: n, seconds: Number(((Date.now() - began) / 1000).toFixed(1)), statuses };
      };
      const accepted = await burst(BURST, target.authHeaders(env, 'baseline'));
      const refusedBurst = await burst(Math.ceil(BURST / 5), target.authHeaders(wrong, 'baseline'));
      const afterwards = await get(url, target.authHeaders(env, 'baseline'));
      const limited = (accepted.statuses[429] ?? 0) + (refusedBurst.statuses[429] ?? 0);
      const text = (b) => `${b.requests} in ${b.seconds} s answered ${Object.entries(b.statuses).map(([status, n]) => `${status} ×${n}`).join(', ')}`;
      check(limited === 0, `rate limit: ${limited === 0 ? 'none met' : `${limited} requests answered 429`}. With credentials: ${text(accepted)}; with wrong credentials: ${text(refusedBurst)}; rate-limit headers: ${[...limitHeaders].join(', ') || 'none'}`);
      check(afterwards.status === 200, `after ${refusedBurst.requests} refused requests the right credentials are still accepted (${afterwards.status})`);
      row.rate_limit = { with_credentials: accepted, with_wrong_credentials: refusedBurst, headers: [...limitHeaders], right_credentials_afterwards: afterwards.status };
      const dropped = (accepted.statuses['no answer'] ?? 0) + (refusedBurst.statuses['no answer'] ?? 0);
      if (dropped > 0) {
        // Over connections of their own, to see whether it is reused connections that go unanswered.
        const apart = await burst(BURST, target.authHeaders(env, 'baseline'), { connection: 'close' });
        check(apart.statuses[200] === BURST, `${dropped} requests over reused connections got no answer (${[...unanswered].join('; ')}): the application closes connections it had kept. Over a connection of its own each: ${text(apart)}`);
        row.rate_limit.unanswered_over_reused_connections = { requests: dropped, why: [...unanswered], over_connections_of_their_own: apart };
      } else {
        check(accepted.statuses[200] === BURST, `every request of the burst was answered 200 (${accepted.statuses[200] ?? 0} of ${BURST})`);
      }
      if (ROUND >= 2) {
        // What the application does with a connection after its answer, and what the target says.
        const seen = [];
        for (let i = 0; i < 3; i++) seen.push(await afterAnswer(url, target.authHeaders(env, 'baseline')));
        const ends = seen.filter((s) => s.ended && !s.announced).length;
        const declared = target.connections ?? 'kept';
        const found = ends === seen.length ? 'own' : ends === 0 ? 'kept' : 'not settled';
        const said = seen.map((s) => (s.ended ? `ended ${s.after_ms} ms after its answer${s.announced ? ', announced with Connection: close' : ', unannounced'}` : 'still open a second after its answer')).join('; ');
        check(seen.every((s) => s.status === 200) && declared === found, `connections after an answer, on three: ${said}. The target says '${declared}'${declared === found ? '' : `, found '${found}': an application that ends its connections unannounced is declared connections: 'own', and no other is`}`);
        // Through the rig's proxy, as Parity's requests go.
        const route = where(probe, 'baseline');
        const relayed = await throughTheProxy(a, route, target.authHeaders(env, 'baseline'), BURST, declared);
        const quiet = (r) => r.statuses[200] === BURST && r.sent_again.times === 0 && r.not_answered_by_the_application.times === 0;
        const told = (r) => `${Object.entries(r.statuses).map(([status, n]) => `${status} ×${n}`).join(', ')}; sent again ${r.sent_again.times}; not answered by the application ${r.not_answered_by_the_application.times}`;
        check(quiet(relayed), `${BURST} requests through the rig's proxy (${declared === 'own' ? 'a connection for each' : 'connections kept'}), sixteen in flight: ${told(relayed)}`);
        row.connections = { declared, found, after_an_answer: seen, through_the_proxy: relayed };
        if (declared === 'own') {
          // What the same burst does over kept connections: why this application has its own.
          const kept = await throughTheProxy(a, route, target.authHeaders(env, 'baseline'), BURST, 'kept');
          console.log(`  note the same through the proxy with connections kept: ${told(kept)}`);
          row.connections.through_the_proxy_with_connections_kept = kept;
        }
      }
    }
    if (target.traits && 'described' in target.traits) {
      check(Boolean(target.reference) === target.traits.described && Boolean(target.truth) === target.traits.truth, `traits: ${JSON.stringify(target.traits)}`);
      row.traits = target.traits;
      row.reserve = target.reserve ?? null;
    }
    row.env = Object.keys(env);
    row.seconds = Math.round((Date.now() - began) / 1000);
  } catch (error) {
    check(false, `could not be prepared: ${String(error.message ?? error).slice(0, 400)}`);
  }
  // Every single request the rig sent a second time while this target was prepared and read
  // (a rate limit, a front that was not ready): on the record, as in the acceptance run.
  const sentAgain = requestRetries();
  if (sentAgain.length > 0) {
    row.rig_requests_sent_again = sentAgain;
    console.log(`  note requests of the rig's own that were sent again: ${sentAgain.slice(0, 8).map((r) => `${r.request} after ${r.after} ×${r.times}`).join('; ')}${sentAgain.length > 8 ? `; and ${sentAgain.length - 8} more` : ''}`);
  }
  results.push(row);
  cleanup();
  if (pulled) try { docker('rmi', pulled); } catch {}
}

if (set.rulesBroken && ONLY.length === 0) {
  const broken = set.rulesBroken(set.SELECTED);
  const ok = broken.length === 0;
  if (!ok) failed += 1;
  console.log(`\n${ok ? 'ok  ' : 'FAIL'} the six selected targets keep every selection rule${ok ? '' : `: broken: ${broken.join('; ')}`}`);
  results.push({ name: '(selection rules)', checks: [{ ok, text: ok ? 'every rule kept by the six selected targets' : broken.join('; ') }] });
}

console.log(`\n${results.filter((r) => r.name !== '(selection rules)').length} targets, ${results.reduce((n, r) => n + r.checks.length, 0)} checks, ${failed} failed`);
const out = option('--json', '');
if (out) writeFileSync(out, `${JSON.stringify({ checked_at: new Date().toISOString(), round: SET === String(ROUND) ? ROUND : SET, parity_run: false, results }, null, 2)}\n`);
process.exit(failed ? 1 : 0);
