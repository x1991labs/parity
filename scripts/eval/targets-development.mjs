// Third-party applications the engine HAS been changed in response to. They were the held-out
// set until 28 November 2026; what they showed (identifiers generated per installation,
// descriptions at the root address and behind credentials) was then fixed, so they can no
// longer say anything about applications nobody has tuned against. They stay as regression
// examples: a change that makes them worse is a regression.
//
// Vikunja joined them on 28 November 2026, hours after entering the second held-out set. It
// publishes `servers: [{ url: /api/v2 }]`; the engine ignored that, every request went to an
// address the API does not have, the server answered each with its web application's front
// page, and 487 scenarios were reported as unchanged on success. Both halves were fixed (the
// base path, and a web page where JSON was promised), so Vikunja is retired from the held-out
// set and Homebox replaced it there.
//
// Meilisearch followed the same day. A fault that replaced the identifier of a single document
// was reported as unchanged: the engine took "same content, different identifier" in one
// object as the same resource under another name, although every other identifier was the
// same in both environments. Fixed (one object alone no longer establishes that), so it is
// retired too. It has not been replaced in the held-out set.
import { writeFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { docker, sleep, waitFor, insertAfter, DNS } from './harness.mjs';

const json = async (url, { method = 'GET', headers = {}, body } = {}) => {
  const res = await fetch(url, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

// ───────────────────────────── vikunja ─────────────────────────────

const vikunja = {
  tokens: {},
  async prepare(base) {
    await json(`${base}/api/v1/register`, { method: 'POST', body: { username: 'ada', email: 'ada@example.com', password: 'Heldout-pass-12345' } });
    const { token } = await json(`${base}/api/v1/login`, { method: 'POST', body: { username: 'ada', password: 'Heldout-pass-12345' } });
    if (!token) throw new Error(`${base} did not sign in`);
    const auth = { authorization: `Bearer ${token}` };
    const project = await json(`${base}/api/v1/projects`, { method: 'PUT', headers: auth, body: { title: 'Launch', description: 'Things to do before launch' } });
    for (const title of ['Write the docs', 'Sign the release', 'Invite a tester', 'Publish']) await json(`${base}/api/v1/projects/${project.id}/tasks`, { method: 'PUT', headers: auth, body: { title } });
    for (const title of ['urgent', 'blocked']) await json(`${base}/api/v1/labels`, { method: 'PUT', headers: auth, body: { title, hex_color: 'e8e8e8' } });
    return token;
  },
};

// ───────────────────────────── meilisearch ─────────────────────────────

const MEILI_KEY = 'heldout-master-key-0123456789';
const meiliAuth = { authorization: `Bearer ${MEILI_KEY}` };
async function seedMeili(base) {
  await json(`${base}/indexes/movies/documents`, {
    method: 'POST',
    headers: meiliAuth,
    body: [
      { id: 1, title: 'Solaris', year: 1972, genres: ['sf'] },
      { id: 2, title: 'Stalker', year: 1979, genres: ['sf', 'drama'] },
      { id: 3, title: 'Ikiru', year: 1952, genres: ['drama'] },
      { id: 4, title: 'Playtime', year: 1967, genres: ['comedy'] },
    ],
  });
  for (let i = 0; i < 40; i++) {
    const stats = await json(`${base}/indexes/movies/stats`, { headers: meiliAuth }).catch(() => null);
    if (stats?.numberOfDocuments === 4 && stats.isIndexing === false) return;
    await sleep(500);
  }
  throw new Error(`${base} did not finish indexing`);
}
const MEILI_CALLS = [
  'curl "$BASE/version" -H "Authorization: Bearer $MEILI_KEY"',
  'curl "$BASE/indexes" -H "Authorization: Bearer $MEILI_KEY"',
  'curl "$BASE/indexes/movies" -H "Authorization: Bearer $MEILI_KEY"',
  'curl "$BASE/indexes/movies/documents?limit=10" -H "Authorization: Bearer $MEILI_KEY"',
  'curl "$BASE/indexes/movies/documents/2" -H "Authorization: Bearer $MEILI_KEY"',
  'curl "$BASE/indexes/movies/settings" -H "Authorization: Bearer $MEILI_KEY"',
  `curl "$BASE/indexes/movies/search" -H "Authorization: Bearer $MEILI_KEY" -H "Content-Type: application/json" -d '{"q":"s"}'`,
  'curl "$BASE/stats" -H "Authorization: Bearer $MEILI_KEY"',
  'curl "$BASE/tasks" -H "Authorization: Bearer $MEILI_KEY"',
  'curl "$BASE/keys" -H "Authorization: Bearer $MEILI_KEY"',
];

const pairBy = (listA, listB, key, id = 'id') => {
  const out = [];
  for (const a of listA ?? []) {
    const b = (listB ?? []).find((x) => x[key] === a[key]);
    if (b) out.push([a[id], b[id]]);
  }
  return out;
};

// ───────────────────────────── the applications ─────────────────────────────

export const NAMES = ['pho-directus-a', 'pho-directus-b', 'pho-pg', 'pho-pgrst-a', 'pho-pgrst-b', 'pho-httpbin-a', 'pho-httpbin-b', 'ph2-vikunja-a', 'ph2-vikunja-b', 'ph2-meili-a', 'ph2-meili-b'];
export const NETWORK = 'pho-net';
export const TARGETS = [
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
    reference: async (base) => (await fetch(`${base}/server/specs/oas`, { headers: { authorization: 'Bearer heldout-static-token-0123456789' } })).text(),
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
    name: 'directus-signed-in',
    what: 'Directus 11, as a person would now start: `parity init --bearer-env`, which fetches the description with the token. Read-only',
    env: { DIRECTUS_TOKEN: 'heldout-static-token-0123456789' },
    initArgs: ['--bearer-env', 'DIRECTUS_TOKEN'],
    async start() {
      return TARGETS.find((t) => t.name === 'directus').start();
    },
    reference: async (base) => (await fetch(`${base}/server/specs/oas`, { headers: { authorization: 'Bearer heldout-static-token-0123456789' } })).text(),
    async onboard(dir) {
      insertAfter(path.join(dir, 'parity.yaml'), 'generation:\n', '  methods: [GET]\n');
      return { commands: ['parity init --bearer-env DIRECTUS_TOKEN', 'parity compare'], lines: 1, notes: ['reads only'] };
    },
    async truth(a, b) {
      const get = async (base, route) => (await (await fetch(`${base}${route}`, { headers: { authorization: 'Bearer heldout-static-token-0123456789' } })).json()).data ?? [];
      const pairs = [];
      for (const [route, key] of [['/users', 'email'], ['/roles', 'name'], ['/policies', 'name']]) {
        const [x, y] = [await get(a, route), await get(b, route)];
        for (const item of x) {
          const other = y.filter((o) => o[key] === item[key]);
          if (other.length === 1 && x.filter((o) => o[key] === item[key]).length === 1) pairs.push([item.id, other[0].id]);
        }
      }
      return pairs;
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
    reference: async (base) => (await fetch(`${base}/`)).text(),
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
    reference: async (base) => (await fetch(`${base}/spec.json`)).text(),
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
  {
    name: 'vikunja',
    what: 'Vikunja (Go/Echo, Swagger 2 with a base path at /api/v1/docs.json, sign-in returns a JWT, numeric identifiers, nested resources). Read-only',
    async start() {
      const run = (name, port) =>
        docker('run', '-d', ...DNS, '--name', name, '--user', '0', '-p', `127.0.0.1:${port}:3456`, '-e', 'VIKUNJA_SERVICE_SECRET=heldout-secret-0123456789', '-e', `VIKUNJA_SERVICE_PUBLICURL=http://127.0.0.1:${port}`,
          '-e', 'VIKUNJA_DATABASE_TYPE=sqlite', '-e', 'VIKUNJA_DATABASE_PATH=/tmp/vikunja.db', '-e', 'VIKUNJA_FILES_BASEPATH=/tmp/files', 'vikunja/vikunja:latest');
      run('ph2-vikunja-a', 18911);
      run('ph2-vikunja-b', 18912);
      const bases = ['http://127.0.0.1:18911', 'http://127.0.0.1:18912'];
      for (const base of bases) await waitFor(`${base}/api/v1/info`);
      for (const [i, base] of bases.entries()) vikunja.tokens[i === 0 ? 'VIKUNJA_TOKEN_BASELINE' : 'VIKUNJA_TOKEN_CANDIDATE'] = await vikunja.prepare(base);
      return bases;
    },
    credentials: () => vikunja.tokens,
    reference: async (base) => (await fetch(`${base}/api/v2/openapi.json`)).text(),
    async onboard(dir, urls, init) {
      const steps = { commands: ['parity init'], lines: 0, notes: [] };
      const file = path.join(dir, 'parity.yaml');
      insertAfter(file, `    url: ${urls.baseline}\n`, '    auth: { bearer: "${VIKUNJA_TOKEN_BASELINE}" }\n');
      insertAfter(file, `    url: ${urls.candidate}\n`, '    auth: { bearer: "${VIKUNJA_TOKEN_CANDIDATE}" }\n');
      steps.lines += 2;
      if (!/Found the/.test(init.out)) {
        writeFileSync(path.join(dir, 'openapi.json'), await (await fetch(`${urls.baseline}/api/v1/docs.json`)).text());
        steps.commands.push('curl $BASELINE/api/v1/docs.json > openapi.json');
        insertAfter(file, 'sources:\n', '  - openapi: ./openapi.json\n');
        steps.lines += 1;
        steps.notes.push('description not discovered (/api/v1/docs.json)');
      }
      insertAfter(file, 'generation:\n', '  methods: [GET]\n');
      steps.lines += 1;
      steps.commands.push('parity compare');
      steps.notes.push('a token per installation, written by hand; reads only');
      return steps;
    },
  },
  {
    name: 'meilisearch',
    what: 'Meilisearch (Rust/Actix, no description served, bearer key, asynchronous tasks and moving statistics). Ten requests written by hand as curl commands',
    env: { MEILI_KEY },
    initArgs: ['--no-discover'],
    async start() {
      const run = (name, port) => docker('run', '-d', ...DNS, '--name', name, '-p', `127.0.0.1:${port}:7700`, '-e', `MEILI_MASTER_KEY=${MEILI_KEY}`, '-e', 'MEILI_NO_ANALYTICS=true', 'getmeili/meilisearch:v1.12');
      run('ph2-meili-a', 18931);
      run('ph2-meili-b', 18932);
      const bases = ['http://127.0.0.1:18931', 'http://127.0.0.1:18932'];
      for (const base of bases) {
        await waitFor(`${base}/health`);
        await seedMeili(base);
      }
      return bases;
    },
    async onboard(dir, urls) {
      // What a person would type: the requests they already use, against the baseline.
      writeFileSync(path.join(dir, 'calls.sh'), `${MEILI_CALLS.map((line) => line.replaceAll('$BASE', urls.baseline).replaceAll('$MEILI_KEY', MEILI_KEY)).join('\n')}\n`);
      const file = path.join(dir, 'parity.yaml');
      for (const url of [urls.baseline, urls.candidate]) insertAfter(file, `    url: ${url}\n`, '    auth: { bearer: "${MEILI_KEY}" }\n');
      return { commands: ['parity init --no-discover', 'parity import calls.sh', 'parity compare'], lines: MEILI_CALLS.length + 2, notes: ['no description exists; ten curl commands and the credential were written by hand'], after: ['import', 'calls.sh'] };
    },
    async truth(a, b) {
      const keys = async (base) => (await json(`${base}/keys`, { headers: meiliAuth })).results;
      return pairBy(await keys(a), await keys(b), 'name', 'uid');
    },
  },
];

