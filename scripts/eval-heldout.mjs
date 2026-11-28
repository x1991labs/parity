#!/usr/bin/env node
// Held-out evaluation: third-party APIs that are NOT used to develop the engine.
//
//   node scripts/eval-heldout.mjs [--repeats 10] [--faults 24] [--seed 7] [--only directus,postgrest,httpbin] [--json out.json]
//
// The rule that makes this worth anything: these applications are run, measured and
// reported. The engine is not changed because of what they show in the same piece of work.
// When a finding here is fixed later, that application has become a development example
// and must be replaced here by one nobody has tuned against. The list of what has been
// retired is at the bottom of this file.
//
// For each application, two identical copies run in local containers. A small proxy stands in
// front of each (the candidate's can alter responses). Then, as a new user would:
//
//   1. `parity init` against the two addresses; whatever it does not find is done by hand and
//      counted (commands, lines written).
//   2. Identical versions are compared `--repeats` times: how often is a change reported that
//      is not there, how much is actually exercised, how long does it take.
//   3. Faults are injected one at a time into the candidate's answers, on endpoints and
//      fields chosen by a seeded random draw from what the identical run touched, and each
//      is either reported by Parity or missed.
//
// Faults are generic and know nothing about the engine: a dropped member, a changed type, a
// value changed, a member set to null, a list shortened, a status changed.
//
// What this does not measure: faults in endpoints Parity never reached (reported separately,
// as coverage), behaviour that only a stateful sequence shows, and anything about a real
// customer's API. Three applications are three data points.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PARITY = process.env.PARITY_BIN || path.join(ROOT, 'target/release/parity');
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const REPEATS = Number(option('--repeats', '10'));
const FAULTS = Number(option('--faults', '24'));
const SEED = Number(option('--seed', '7'));
const ONLY = option('--only', '').split(',').filter(Boolean);
const WORK = path.join(process.env.PARITY_BENCH_DIR || path.join(homedir(), '.cache/parity-bench'), 'heldout');
const DNS = process.env.PARITY_TEST_DOCKER_DNS ? ['--dns', process.env.PARITY_TEST_DOCKER_DNS] : [];

const docker = (...argv) => execFileSync('docker', argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(url, headers = {}) {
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
function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** Every scalar leaf of a JSON value, as a path. Only the first element of an array is entered. */
function leaves(value, at = []) {
  if (Array.isArray(value)) return value.length > 0 ? leaves(value[0], [...at, 0]) : [];
  if (value !== null && typeof value === 'object') return Object.keys(value).flatMap((key) => leaves(value[key], [...at, key]));
  return [at];
}
const parentOf = (root, at) => at.slice(0, -1).reduce((node, key) => node[key], root);

const FAULT_KINDS = ['drop_field', 'type_change', 'value_change', 'null_field', 'array_truncate', 'status_change'];

/** Applies one fault to a response. Returns null when this response gives it nothing to act on. */
function applyFault(fault, status, body) {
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
 */
function proxy(upstream, state) {
  const target = new URL(upstream);
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const own = `http://${req.headers.host}`;
      const forward = http.request(
        { host: target.hostname, port: target.port, method: req.method, path: req.url, headers: { ...req.headers, host: target.host, 'accept-encoding': 'identity' } },
        (origin) => {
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
              origin.destroy();
              if (!res.headersSent) res.writeHead(502).end();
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
            const route = `${req.method} ${req.url.split('?')[0]}`;
            // A compressed body is passed through untouched: rewriting it as text would corrupt it.
            if (/json|text|xml|html/.test(type) && !headers['content-encoding']) {
              let text = body.toString('utf8').split(target.origin).join(own).split(target.host).join(req.headers.host);
              if (/json/.test(type) && status >= 200 && status < 300) {
                try {
                  const parsed = JSON.parse(text);
                  if (parsed !== null && typeof parsed === 'object') {
                    // The richest answer seen on a route decides whether a fault has something to act on.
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
        },
      );
      forward.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
      forward.end(Buffer.concat(chunks));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() })));
}

// ───────────────────────────── running parity ─────────────────────────────

function parity(argv, cwd, env = {}) {
  return new Promise((resolve) => {
    const started = performance.now();
    const child = spawn(PARITY, argv, { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1', ...env } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out, ms: Math.round(performance.now() - started) }));
  });
}
const report = (dir) => {
  try {
    return JSON.parse(readFileSync(path.join(dir, '.parity/report.json'), 'utf8'));
  } catch {
    return null;
  }
};
const insertAfter = (file, anchor, line) => {
  const text = readFileSync(file, 'utf8');
  if (!text.includes(anchor)) throw new Error(`${anchor} is not in ${file}`);
  writeFileSync(file, text.replace(anchor, `${anchor}${line}`));
};

// ───────────────────────────── the applications ─────────────────────────────

const NAMES = ['pho-directus-a', 'pho-directus-b', 'pho-pg', 'pho-pgrst-a', 'pho-pgrst-b', 'pho-httpbin-a', 'pho-httpbin-b'];
const NETWORK = 'pho-net';
const TARGETS = [
  {
    name: 'directus',
    what: 'Directus 11 (Node, OpenAPI 3 behind authentication, static bearer token, relations and paging). Read-only',
    env: { DIRECTUS_TOKEN: 'heldout-static-token-0123456789' },
    async start() {
      const run = (name, port) =>
        docker('run', '-d', ...DNS, '--name', name, '-p', `127.0.0.1:${port}:8055`, '-e', 'SECRET=heldout-secret-not-a-real-one', '-e', 'ADMIN_EMAIL=admin@example.com',
          '-e', 'ADMIN_PASSWORD=Heldout-pass-12345', '-e', 'ADMIN_TOKEN=heldout-static-token-0123456789', '-e', 'DB_CLIENT=sqlite3', '-e', 'DB_FILENAME=/directus/database/data.db',
          '-e', 'WEBSOCKETS_ENABLED=false', '-e', 'TELEMETRY=false', 'directus/directus:11');
      run('pho-directus-a', 18811);
      run('pho-directus-b', 18812);
      await waitFor('http://127.0.0.1:18811/server/ping');
      await waitFor('http://127.0.0.1:18812/server/ping');
      // The admin account is created during bootstrap; wait until the token works.
      for (const port of [18811, 18812]) {
        for (let i = 0; i < 60; i++) {
          const res = await fetch(`http://127.0.0.1:${port}/users/me`, { headers: { authorization: 'Bearer heldout-static-token-0123456789' } }).catch(() => null);
          if (res?.status === 200) break;
          await sleep(1500);
        }
      }
      return ['http://127.0.0.1:18811', 'http://127.0.0.1:18812'];
    },
    // What a person has to do beyond `parity init`, as commands and lines.
    async onboard(dir, urls, init) {
      const steps = { commands: ['parity init'], lines: 0, notes: [] };
      const file = path.join(dir, 'parity.yaml');
      for (const url of [urls.baseline, urls.candidate]) insertAfter(file, `    url: ${url}\n`, '    auth: { bearer: "${DIRECTUS_TOKEN}" }\n');
      steps.lines += 2;
      if (!/Found the/.test(init.out)) {
        // The description needs the token, which `init` does not have yet: fetch it by hand.
        const res = await fetch(`${urls.baseline}/server/specs/oas`, { headers: { authorization: 'Bearer heldout-static-token-0123456789' } });
        writeFileSync(path.join(dir, 'openapi.json'), await res.text());
        steps.commands.push('curl -H "Authorization: Bearer …" $BASELINE/server/specs/oas > openapi.json');
        insertAfter(file, 'sources:\n', '  - openapi: ./openapi.json\n');
        steps.lines += 1;
        steps.notes.push('description not discovered (it requires the token)');
      }
      insertAfter(file, 'generation:\n', '  methods: [GET]\n');
      steps.lines += 1;
      steps.commands.push('parity compare');
      return steps;
    },
  },
  {
    name: 'directus-full',
    what: 'Directus 11 again, with the full description fetched by hand using the token (what an informed user would do). Read-only',
    env: { DIRECTUS_TOKEN: 'heldout-static-token-0123456789' },
    async start() {
      return TARGETS.find((t) => t.name === 'directus').start();
    },
    async onboard(dir, urls) {
      const steps = { commands: ['parity init --no-discover', 'curl -H "Authorization: Bearer …" $BASELINE/server/specs/oas > openapi.json', 'parity compare'], lines: 4, notes: ['full description fetched with the token'] };
      const file = path.join(dir, 'parity.yaml');
      for (const url of [urls.baseline, urls.candidate]) insertAfter(file, `    url: ${url}\n`, '    auth: { bearer: "${DIRECTUS_TOKEN}" }\n');
      const res = await fetch(`${urls.baseline}/server/specs/oas`, { headers: { authorization: 'Bearer heldout-static-token-0123456789' } });
      writeFileSync(path.join(dir, 'openapi.json'), await res.text());
      const text = readFileSync(file, 'utf8');
      if (!/^\s*- openapi:/m.test(text)) insertAfter(file, 'sources:\n', '  - openapi: ./openapi.json\n');
      insertAfter(file, 'generation:\n', '  methods: [GET]\n');
      return steps;
    },
    initArgs: ['--no-discover'],
  },
  {
    name: 'postgrest',
    what: 'PostgREST over PostgreSQL (Haskell, Swagger 2 at the root, no authentication, embedding and Range paging). Reads and writes',
    env: {},
    async start() {
      try { docker('network', 'create', NETWORK); } catch {}
      docker('run', '-d', '--name', 'pho-pg', '--network', NETWORK, '-e', 'POSTGRES_PASSWORD=heldout', 'postgres:17-alpine');
      for (let i = 0; i < 60; i++) {
        try { docker('exec', 'pho-pg', 'pg_isready', '-U', 'postgres'); break; } catch { await sleep(1000); }
      }
      await sleep(1500);
      const schema = `
        create role web_anon nologin;
        create table authors (id serial primary key, name text not null, born int);
        create table books (id serial primary key, title text not null, author_id int not null references authors(id), price numeric(8,2) not null default 9.99, in_print boolean not null default true, tags text[] not null default '{}');
        insert into authors (name, born) values ('Ursula K. Le Guin', 1929), ('Stanislaw Lem', 1921), ('Octavia Butler', 1947);
        insert into books (title, author_id, price, tags) values ('The Dispossessed', 1, 12.50, '{sf,classic}'), ('Solaris', 2, 10.00, '{sf}'), ('Kindred', 3, 11.25, '{sf,history}'), ('The Lathe of Heaven', 1, 9.75, '{sf}'), ('Fiasco', 2, 13.00, '{}');
        create function book_count() returns integer language sql stable as 'select count(*)::int from books';
        grant usage on schema public to web_anon;
        grant all on all tables in schema public to web_anon;
        grant all on all sequences in schema public to web_anon;
        grant execute on function book_count() to web_anon;`;
      for (const db of ['shop_a', 'shop_b']) {
        docker('exec', 'pho-pg', 'psql', '-U', 'postgres', '-q', '-c', `create database ${db}`);
        // Roles are shared by the server: create once, ignore the second attempt.
        const sql = db === 'shop_a' ? schema : schema.replace('create role web_anon nologin;', '');
        docker('exec', 'pho-pg', 'psql', '-U', 'postgres', '-q', '-v', 'ON_ERROR_STOP=1', '-d', db, '-c', sql);
      }
      const run = (name, port, db) =>
        docker('run', '-d', '--name', name, '--network', NETWORK, '-p', `127.0.0.1:${port}:3000`, '-e', `PGRST_DB_URI=postgres://postgres:heldout@pho-pg:5432/${db}`,
          '-e', 'PGRST_DB_SCHEMAS=public', '-e', 'PGRST_DB_ANON_ROLE=web_anon', 'postgrest/postgrest:latest');
      run('pho-pgrst-a', 18821, 'shop_a');
      run('pho-pgrst-b', 18822, 'shop_b');
      await waitFor('http://127.0.0.1:18821/books');
      await waitFor('http://127.0.0.1:18822/books');
      return ['http://127.0.0.1:18821', 'http://127.0.0.1:18822'];
    },
    async onboard(dir, urls, init) {
      const steps = { commands: ['parity init'], lines: 0, notes: [] };
      if (!/Found the/.test(init.out)) {
        writeFileSync(path.join(dir, 'openapi.json'), await (await fetch(`${urls.baseline}/`)).text());
        steps.commands.push('curl $BASELINE/ > openapi.json');
        insertAfter(path.join(dir, 'parity.yaml'), 'sources:\n', '  - openapi: ./openapi.json\n');
        steps.lines += 1;
        steps.notes.push('description not discovered (it is served at the root address)');
      }
      steps.commands.push('parity compare');
      return steps;
    },
  },
  {
    name: 'httpbin',
    what: "Kong's httpbin (Python, Swagger 2 at /spec.json, Basic and bearer endpoints, answers that are random by design). Reads and writes",
    env: {},
    async start() {
      docker('run', '-d', '--name', 'pho-httpbin-a', '-p', '127.0.0.1:18831:80', 'kong/httpbin:latest');
      docker('run', '-d', '--name', 'pho-httpbin-b', '-p', '127.0.0.1:18832:80', 'kong/httpbin:latest');
      await waitFor('http://127.0.0.1:18831/get');
      await waitFor('http://127.0.0.1:18832/get');
      return ['http://127.0.0.1:18831', 'http://127.0.0.1:18832'];
    },
    async onboard(dir, urls, init) {
      const steps = { commands: ['parity init'], lines: 0, notes: [] };
      if (!/Found the/.test(init.out)) {
        writeFileSync(path.join(dir, 'openapi.json'), await (await fetch(`${urls.baseline}/spec.json`)).text());
        steps.commands.push('curl $BASELINE/spec.json > openapi.json');
        insertAfter(path.join(dir, 'parity.yaml'), 'sources:\n', '  - openapi: ./openapi.json\n');
        steps.lines += 1;
        steps.notes.push('description not discovered (/spec.json is not a location it tries)');
      }
      steps.commands.push('parity compare');
      return steps;
    },
  },
];

// ───────────────────────────── the evaluation ─────────────────────────────

function cleanup() {
  try { docker('rm', '-f', ...NAMES); } catch {}
  try { docker('network', 'rm', NETWORK); } catch {}
}
process.on('exit', cleanup);
process.on('SIGINT', () => process.exit(130));
cleanup();
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });

const results = [];
for (const target of TARGETS.filter((t) => ONLY.length === 0 || ONLY.includes(t.name))) {
  console.error(`\n${target.name}: starting…`);
  const row = { name: target.name, what: target.what };
  try {
    const [upstreamA, upstreamB] = await target.start();
    const stateA = {};
    const stateB = { seen: new Map() };
    const [a, b] = [await proxy(upstreamA, stateA), await proxy(upstreamB, stateB)];
    const urls = { baseline: a.url, candidate: b.url };
    const dir = path.join(WORK, target.name);
    mkdirSync(dir, { recursive: true });

    // 1. Onboarding.
    const init = await parity(['init', ...(target.initArgs ?? []), '--baseline', urls.baseline, '--candidate', urls.candidate], dir, target.env);
    const steps = await target.onboard(dir, urls, init);
    const discovered = /Found the (.*?) description at (\S+) \((\d+) operations\)/.exec(init.out);
    row.discovered = discovered ? `${discovered[1]} at ${new URL(discovered[2]).pathname}, ${discovered[3]} operations` : 'not discovered';
    row.commands = steps.commands;
    row.lines_by_hand = steps.lines;
    row.notes = steps.notes;

    // 2. Identical versions, repeatedly.
    const runs = [];
    for (let i = 0; i < REPEATS; i++) {
      const run = await parity(['compare', '--quiet'], dir, target.env);
      const r = report(dir);
      if (!r) { row.error = `no report (exit ${run.code}): ${run.out.slice(0, 400)}`; break; }
      runs.push({ ms: run.ms, summary: r.summary, changed: r.scenarios.filter((s) => s.outcome === 'changed').map((s) => s.name) });
      if (i === 0) writeFileSync(path.join(dir, 'identical-1.json'), JSON.stringify(r));
    }
    if (runs.length === 0) throw new Error(row.error ?? 'no runs');
    const first = runs[0].summary;
    const firstReport = JSON.parse(readFileSync(path.join(dir, 'identical-1.json'), 'utf8'));
    const operations = new Set(firstReport.scenarios.map((s) => s.source.operation).filter(Boolean));
    const reached = new Set(firstReport.scenarios.filter((s) => s.outcome === 'unchanged' && s.matched === 'success').map((s) => s.source.operation).filter(Boolean));
    const flaky = {};
    for (const run of runs) for (const name of run.changed) flaky[name] = (flaky[name] ?? 0) + 1;
    Object.assign(row, {
      scenarios: first.total,
      requests: first.requests,
      matched: first.matched,
      inconclusive: first.inconclusive,
      errors: first.errors,
      normalized: first.normalized ?? {},
      operations_with_scenarios: operations.size,
      operations_reached_on_success: reached.size,
      identical_runs: runs.length,
      identical_runs_reporting_a_change: runs.filter((r) => r.changed.length > 0).length,
      reported_as_changed_when_identical: flaky,
      seconds_per_run_median: Number(([...runs].map((r) => r.ms).sort((x, y) => x - y)[Math.floor((runs.length - 1) / 2)] / 1000).toFixed(1)),
    });

    // 3. Faults, on what the identical run actually touched.
    const routes = [...stateB.seen.entries()].filter(([, info]) => info.leaves > 0).map(([route]) => route).sort();
    const random = rng(SEED + createHash('sha256').update(target.name).digest()[0]);
    const trials = [];
    const noisy = new Set(Object.keys(flaky));
    for (let i = 0; i < FAULTS && routes.length > 0; i++) {
      const fault = { route: routes[Math.floor(random() * routes.length)], kind: FAULT_KINDS[Math.floor(random() * FAULT_KINDS.length)], leaf: Math.floor(random() * 1000) };
      stateB.fault = fault;
      stateB.applied = 0;
      stateB.appliedPath = undefined;
      await parity(['compare', '--quiet'], dir, target.env);
      const r = report(dir);
      const requestPath = fault.route.split(' ')[1];
      // Detected: some scenario that is not already unreliable is reported as changed and
      // made the faulted request.
      const hits = (r?.scenarios ?? []).filter((s) => s.outcome === 'changed' && !noisy.has(s.name) && s.steps.some((step) => new URL(step.baseline?.request?.url ?? 'http://x/').pathname === requestPath));
      const inconclusive = (r?.scenarios ?? []).filter((s) => s.outcome === 'inconclusive' && s.steps.some((step) => new URL(step.baseline?.request?.url ?? 'http://x/').pathname === requestPath)).length;
      trials.push({ ...fault, field: stateB.appliedPath, applied: stateB.applied, detected: hits.length > 0, inconclusive });
    }
    stateB.fault = null;
    const applied = trials.filter((t) => t.applied > 0);
    row.faults = {
      injected: applied.length,
      not_applicable: trials.length - applied.length,
      detected: applied.filter((t) => t.detected).length,
      missed: applied.filter((t) => !t.detected).map((t) => ({ route: t.route, kind: t.kind, field: t.field, inconclusive: t.inconclusive })),
      distinct_routes: new Set(applied.map((t) => t.route)).size,
      by_kind: Object.fromEntries(FAULT_KINDS.map((kind) => [kind, `${applied.filter((t) => t.kind === kind && t.detected).length} of ${applied.filter((t) => t.kind === kind).length}`])),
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
console.log('| Application | Description | Commands · lines by hand | Scenarios | Operations reached on success | Unchanged: success / expected error / edge-case error / not exercised | Inconclusive | Identical runs reporting a change | Injected faults detected | Median run |');
console.log('|---|---|---|---:|---|---|---:|---|---|---:|');
for (const r of results) {
  if (r.error && !r.scenarios) {
    console.log(`| ${r.name} | — | — | — | — | — | — | — | — | failed: ${r.error.replace(/\|/g, '/').slice(0, 120)} |`);
    continue;
  }
  const m = r.matched;
  console.log(
    `| ${r.name} | ${r.discovered} | ${r.commands.length} · ${r.lines_by_hand} | ${r.scenarios} | ${r.operations_reached_on_success} of ${r.operations_with_scenarios} | ${m.success} / ${m.expected_error} / ${m.unsettled_error ?? 0} / ${m.unexpected_error} | ${r.inconclusive} | ${r.identical_runs_reporting_a_change} of ${r.identical_runs} | ${r.faults.detected} of ${r.faults.injected} (on ${r.faults.distinct_routes} of ${r.routes_answering_json} routes) | ${r.seconds_per_run_median} s |`,
  );
}
for (const r of results.filter((r) => r.faults)) {
  console.log(`\n${r.name}: ${r.what}`);
  if (r.notes?.length) console.log(`  onboarding: ${r.notes.join('; ')}`);
  console.log(`  faults by kind: ${Object.entries(r.faults.by_kind).map(([k, v]) => `${k} ${v}`).join(' · ')}; ${r.faults.not_applicable} draws had nothing to act on`);
  for (const miss of r.faults.missed) console.log(`  missed: ${miss.kind} on ${miss.route}${miss.field ? ` at ${miss.field}` : ''}${miss.inconclusive ? ' (the scenario was inconclusive)' : ''}`);
  const flaky = Object.entries(r.reported_as_changed_when_identical);
  if (flaky.length) console.log(`  reported as changed between identical copies: ${flaky.map(([name, n]) => `${name} (${n} of ${r.identical_runs})`).join('; ')}`);
  const n = r.normalized;
  if (n && (n.address || n.clock || n.secrets)) console.log(`  treated as equal in the first run: ${n.address ?? 0} addresses, ${n.clock ?? 0} timestamps, ${n.secrets ?? 0} secrets`);
}
console.error(`\nReports and results: ${WORK}`);

// Retired from this list because the engine was later changed in response to them (they are
// development examples now, in scripts/bench-external.sh): Gitea, go-httpbin, json-server.
