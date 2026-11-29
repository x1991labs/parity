// Before and after on the repository's own fixtures, on the loopback address.
//
//     node measure.mjs --bin <the previous engine's parity binary> --explore <the explore binary> [--out results]
//
// For each fixture this starts two copies the way scripts/measure-discovery.mjs does (a server
// object listening on a port the system picks), gives both copies the same data through the
// fixture's own API, and then runs, against that same pair:
//
//   before   the previous engine's binary, GET only, seed 42, read by the ledger
//   after    the probe, read by the same ledger, repeated 20 times
//
// Neither engine sends a write. The data is put there by this script, before either runs,
// because the fixtures start empty and a read-only run of an empty API says nothing. One
// pairing per fixture leaves the copies empty to show exactly that.
//
// Pairings: `same` (two identical copies), `ids` (the candidate generates its identifiers
// another way, the fixture's own switch for it) and `empty` (nothing seeded).
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createShop } from '../../examples/shop-api/server.mjs';
import { createNotes, ROUTES as NOTES_ROUTES } from '../../tests/fixtures/apis/notes.mjs';
import { createInventory } from '../../tests/fixtures/apis/inventory.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const arg = (name, fallback) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback);
const BIN = path.resolve(arg('--bin', path.join(ROOT, 'target/release/parity')));
const EXPLORE = path.resolve(arg('--explore', path.join(process.env.CARGO_TARGET_DIR ?? path.join(HERE, 'target'), 'release/parity-explore')));
const OUT = path.resolve(arg('--out', path.join(HERE, 'results')));

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

function run(binary, args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(binary, args, { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1' } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}

async function post(base, route, body, headers) {
  const response = await fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const text = await response.text();
  if (response.status >= 400) throw new Error(`seeding ${route}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

const config = (urls, source, auth) => `version: 1
environments:
  baseline:
    url: ${urls.baseline}
${auth}
  candidate:
    url: ${urls.candidate}
${auth}
sources:
  - openapi: ./${source}
generation:
  methods: [GET]
  seed: 42
report:
  include_unchanged_bodies: true
`;

/** A reference description for an API that has none: its routes, and nothing promised. */
function describeRoutes(title, routes) {
  const paths = {};
  for (const route of routes) {
    const [method, template] = route.split(' ');
    const parameters = [...template.matchAll(/\{([^}]+)\}/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
    paths[template] ??= {};
    paths[template][method.toLowerCase()] = { ...(parameters.length ? { parameters } : {}), responses: { 200: { description: 'ok' } } };
  }
  return { openapi: '3.0.3', info: { title, version: '1' }, paths };
}

const FIXTURES = [
  {
    name: 'shop',
    noise: 'random_ids',
    start: (flags) => listen(createShop({ variant: 'baseline', flags }).server),
    env: [],
    auth: '    auth: { bearer: demo-admin-token }',
    describe: async (dir) => {
      cpSync(path.join(ROOT, 'examples/shop-api/openapi.yaml'), path.join(dir, 'openapi.yaml'));
      return 'openapi.yaml';
    },
    seed: async (base) => {
      const ada = await post(base, '/customers', { name: 'Ada Lovelace', email: 'ada@example.org' });
      await post(base, '/customers', { name: 'Grace Hopper', email: 'grace@example.org' });
      const order = await post(base, '/orders', { customer_id: ada.id, items: [{ sku: 'BOOK-001', quantity: 2 }] });
      await post(base, '/orders', { customer_id: ada.id, items: [{ sku: 'GAME-001', quantity: 1 }] });
      await post(base, '/payments', { order_id: order.id, amount: 10 });
      return 5;
    },
  },
  {
    name: 'inventory',
    noise: 'id_offset',
    start: (flags) => listen(createInventory({ flags }).server),
    env: ['STOCK_PASSWORD=stock-demo-password'],
    auth: '    auth: { basic: { username: stock, password: "${STOCK_PASSWORD}" } }',
    // The description is the one the API serves itself, as `parity init` would find it.
    describe: async (dir, urls) => {
      writeFileSync(path.join(dir, 'swagger.json'), await (await fetch(`${urls.baseline}/swagger.json`)).text());
      return 'swagger.json';
    },
    seed: async (base) => {
      const headers = { authorization: `Basic ${Buffer.from('stock:stock-demo-password').toString('base64')}` };
      const north = await post(base, '/api/v1/warehouses', { name: 'North' }, headers);
      await post(base, '/api/v1/warehouses', { name: 'South' }, headers);
      for (const [name, price, quantity] of [['Widget', 12.5, 7], ['Gear', 3.25, 40], ['Bolt', 0.1, 900]]) {
        await post(base, '/api/v1/items', { name, warehouse_id: north.id, price, quantity }, headers);
      }
      return 5;
    },
  },
  {
    name: 'notes',
    noise: 'random_ids',
    start: (flags) => listen(createNotes({ flags }).server),
    env: ['NOTES_KEY=notes-demo-key'],
    auth: '    auth: { header: { name: X-API-Key, value: "${NOTES_KEY}" } }',
    // Notes has no description. The reference is its list of routes, with nothing promised
    // about any answer. Both engines are given the same file.
    describe: async (dir) => {
      writeFileSync(path.join(dir, 'openapi.json'), JSON.stringify(describeRoutes('Notes (reference routes)', NOTES_ROUTES), null, 1));
      return 'openapi.json';
    },
    seed: async (base) => {
      const headers = { 'x-api-key': 'notes-demo-key' };
      const research = await post(base, '/notebooks', { name: 'Research' }, headers);
      await post(base, '/notebooks', { name: 'Empty' }, headers);
      await post(base, `/notebooks/${research.id}/notes`, { title: 'A first note', text: 'hello' }, headers);
      await post(base, `/notebooks/${research.id}/notes`, { title: 'Second', text: 'world' }, headers);
      return 4;
    },
  },
];

mkdirSync(OUT, { recursive: true });
const log = [];
for (const fixture of FIXTURES) {
  for (const pairing of ['same', 'ids', 'empty']) {
    const name = `${fixture.name}-${pairing}`;
    const [baseline, candidate] = await Promise.all([fixture.start([]), fixture.start(pairing === 'ids' ? [fixture.noise] : [])]);
    const urls = { baseline: baseline.url, candidate: candidate.url };
    const dir = mkdtempSync(path.join(tmpdir(), `parity-explore-${name}-`));
    try {
      const source = await fixture.describe(dir, urls);
      writeFileSync(path.join(dir, 'parity.yaml'), config(urls, source, fixture.auth));
      const seeded = pairing === 'empty' ? 0 : (await fixture.seed(urls.baseline), await fixture.seed(urls.candidate));
      const env = fixture.env.flatMap((pair) => ['--env', pair]);
      const before = await run(EXPLORE, ['before', '--dir', dir, '--name', name, '--bin', BIN, '--out', OUT, ...env], HERE);
      const after = await run(EXPLORE, ['after', '--dir', dir, '--name', name, '--out', OUT, '--repeats', '20', '--ladder', ...env], HERE);
      console.log(`\n# ${name}: ${seeded} seeding requests per copy by this script; candidate flags: ${pairing === 'ids' ? fixture.noise : 'none'}`);
      console.log(before.out.trim());
      console.log(after.out.trim());
      log.push({ target: name, fixture: fixture.name, pairing, seeding_requests_per_copy: seeded, candidate_flags: pairing === 'ids' ? [fixture.noise] : [], before_exit: before.code, after_exit: after.code });
    } finally {
      await Promise.all([baseline.close(), candidate.close()]);
    }
  }
}
writeFileSync(path.join(OUT, 'fixtures.json'), `${JSON.stringify({ previous_engine: BIN, runs: log }, null, 1)}\n`);
