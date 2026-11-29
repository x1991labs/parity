#!/usr/bin/env node
// Checks the acceptance targets WITHOUT Parity: nothing here runs the engine, so running this
// does not expose an application to it.
//
//   PARITY_TEST_DOCKER_DNS=1.1.1.1 node scripts/eval/verify-targets.mjs [--round 2] [--only mailpit,planka] [--keep] [--dry-onboard] [--pull-missing] [--burst 300] [--json out.json]
//
// `--round 1` (the default) checks scripts/eval/targets-acceptance-1.mjs; `--round 2` checks all
// ten targets of scripts/eval/targets-acceptance-2.mjs, the six selected and the four reserves.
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
// Then the containers are removed (unless `--keep`). Exit status 1 if any check failed.
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { docker, proxy, relayRecord, removeContainers } from './harness.mjs';
import { again, requestRetries } from './rig.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const ROUND = Number(option('--round', '1'));
if (![1, 2].includes(ROUND)) throw new Error(`--round ${ROUND}: there are rounds 1 and 2`);
const set = await import(`./targets-acceptance-${ROUND}.mjs`);
const { NAMES, NETWORK, TARGETS } = set;
const PULL_MISSING = args.includes('--pull-missing');
const MIN_FREE_GB = Number(option('--min-free-gb', '1.5'));
const MIN_FREE_START_GB = Number(option('--min-free-start-gb', '1.0'));
const BURST = Number(option('--burst', '0'));
const ONLY = option('--only', '').split(',').filter(Boolean);
const KEEP = args.includes('--keep');
const DRY_ONBOARD = args.includes('--dry-onboard');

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
    if (target.traits) {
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
if (out) writeFileSync(out, `${JSON.stringify({ checked_at: new Date().toISOString(), round: ROUND, parity_run: false, results }, null, 2)}\n`);
process.exit(failed ? 1 : 0);
