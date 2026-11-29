// End-to-end tests of the command line itself: what `init` writes, what `import` lists, what
// `--version` says, what a command needs from the environment, what `-q` prints and where a
// report goes. The real binary, against small servers started here on loopback.
// (The bundled example's own server is in example-server.test.mjs.)
// Run with `npm run test:e2e` after `cargo build`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, realpathSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createShop } from '../../examples/shop-api/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const EXAMPLE = path.join(ROOT, 'examples/shop-api');
const BIN = process.env.PARITY_BIN || path.join(ROOT, 'target/debug/parity');

const servers = [];
after(() => servers.forEach((server) => { server.closeAllConnections?.(); server.close(); }));

/** A JSON server. `answer(pathname, req)` gives a value (200), `{ raw: [status, type, body] }`, or nothing (a JSON 404). */
async function serve(answer) {
  const log = [];
  const server = createServer((req, res) => {
    log.push(`${req.method} ${req.url}`);
    const out = answer(new URL(req.url, 'http://x').pathname, req);
    if (out?.raw) {
      res.writeHead(out.raw[0], { 'content-type': out.raw[1] });
      return res.end(out.raw[2]);
    }
    res.writeHead(out === undefined ? 404 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out === undefined ? { error: 'not found' } : out));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${server.address().port}`, log };
}

/** Runs the CLI without blocking the event loop (the servers live in this process). */
function parity(args, { cwd, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(BIN, args, { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1', ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr, all: stdout + stderr }));
  });
}

/** A scratch project. Names may hold directories. */
function scratch(files = {}) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'parity-cli-')));
  for (const [name, contents] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), contents);
  }
  return dir;
}

const read = (dir, name) => readFileSync(path.join(dir, name), 'utf8');
const readReport = (dir, name = '.parity/report.json') => JSON.parse(read(dir, name));
const diffs = (scenario) => scenario.steps.flatMap((step) => step.differences);
/** The lines of `sources:` that are in force, as written. */
const activeSources = (dir) => read(dir, 'parity.yaml').split('\n').filter((line) => /^\s*- (openapi|workflows|requests|postman|har|curl):/.test(line)).map((line) => line.trim());
/** Every line of `before` is in `after`, in the same order: lines were added, none changed or removed. */
function onlyAdded(before, after) {
  const rest = after.split('\n');
  for (const line of before.split('\n')) {
    const at = rest.indexOf(line);
    if (at < 0) return false;
    rest.splice(0, at + 1);
  }
  return true;
}
const json200 = (schema = { type: 'object' }) => ({ description: 'ok', content: { 'application/json': { schema } } });
const description = (paths) => ({ openapi: '3.0.3', info: { title: 't', version: '1' }, paths: Object.fromEntries(paths.map((p) => [p, { get: { responses: { 200: json200() } } }])) });

// Small sources of each kind, for an API that lists items.
const itemsApi = () => serve((p) => (p === '/items' ? { items: [{ sku: 'a', price: 1 }] } : undefined));
const OPENAPI = "openapi: 3.0.0\ninfo: {title: t, version: '1'}\npaths:\n  /items:\n    get:\n      responses:\n        '200': {description: ok}\n";
const POSTMAN = JSON.stringify({ info: { name: 'c', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: [{ name: 'list', request: { method: 'GET', url: { raw: '{{base}}/items', host: ['{{base}}'], path: ['items'] } } }] });
const REQUESTS = 'requests:\n  - name: list\n    path: /items\n';
const WORKFLOW = 'name: Read items\nsteps:\n  - id: list\n    name: List\n    request: GET /items\n';
const har = (url) => JSON.stringify({ log: { version: '1.2', creator: { name: 'test', version: '1' }, entries: [{ startedDateTime: '2026-11-01T10:00:00.000Z', request: { method: 'GET', url: `${url}/items`, httpVersion: 'HTTP/1.1', headers: [{ name: 'Accept', value: 'application/json' }], queryString: [] }, response: { status: 200, content: { mimeType: 'application/json', text: '{"items":[]}' } } }] } });

// ───────────────────────────── F04: what `init` writes ignores nothing ─────────────────────────────

// F04 (fix notes, test 2): after `init`, with nothing written by hand and values that are stable in each environment.
test('F04: after init, every fault at a root `timestamp` or `requestId` is a change at that path', async () => {
  const good = () => ({ timestamp: '2026-01-28T23:22:26Z', requestId: 'req-000001', status: 'ok', data: { id: 7, name: 'x' } });
  let fault = null;
  const baseline = await serve((p) => (p === '/openapi.json' ? description(['/status']) : p === '/status' ? good() : undefined));
  const candidate = await serve((p) => {
    if (p !== '/status') return undefined;
    const body = good();
    fault?.(body);
    return body;
  });
  const dir = scratch();
  const init = await parity(['init', '--baseline', baseline.url, '--candidate', candidate.url], { cwd: dir });
  assert.equal(init.code, 0, init.all);
  assert.match(init.stdout, /Found the OpenAPI description/);
  assert.equal(activeSources(dir).length, 1, 'the description is the only source, and nothing was written by hand');

  const identical = await parity(['compare'], { cwd: dir });
  assert.equal(identical.code, 0, identical.all);
  assert.deepEqual(readReport(dir).comparison?.ignore ?? [], [], 'the run ignored nothing');

  const faults = {
    timestamp: {
      dropped: (b) => { delete b.timestamp; },
      'made null': (b) => { b.timestamp = null; },
      'given another type': (b) => { b.timestamp = 0; },
      'given another value': (b) => { b.timestamp += 'x'; },
      'moved by three days': (b) => { b.timestamp = '2026-01-25T23:22:26Z'; },
      'replaced by an object': (b) => { b.timestamp = { leaked: 'anything', nested: [1, 2, 3] }; },
    },
    requestId: {
      dropped: (b) => { delete b.requestId; },
      'made null': (b) => { b.requestId = null; },
      'given another type': (b) => { b.requestId = 0; },
      'given another value': (b) => { b.requestId += 'x'; },
      'replaced by an object': (b) => { b.requestId = { leaked: 'anything' }; },
    },
  };
  for (const [member, kinds] of Object.entries(faults)) {
    for (const [kind, apply] of Object.entries(kinds)) {
      fault = apply;
      const run = await parity(['compare'], { cwd: dir });
      const scenario = readReport(dir).scenarios.find((s) => s.source.operation === 'GET /status');
      const where = `$.${member} ${kind}`;
      assert.equal(scenario.outcome, 'changed', `${where}: ${scenario.outcome} ${scenario.reason ?? ''}`);
      assert.ok(diffs(scenario).some((d) => d.path === `$.${member}` || d.path.startsWith(`$.${member}.`)), `${where}: reported at ${diffs(scenario).map((d) => d.path)}`);
      assert.equal(run.code, 1, `${where}: exit ${run.code}`);
    }
  }
});

// F04 (fix notes, test 3): an answer made only of those members is not equal to an empty object.
test('F04: an answer made only of `timestamp` and `requestId` does not match a stand-in `{}`', async () => {
  const baseline = await serve((p) => {
    if (p === '/openapi.json') return description(['/time', '/ping']);
    if (p === '/time') return { timestamp: '2026-11-29T00:00:00Z' };
    if (p === '/ping') return { requestId: 'req_0001', timestamp: 1795996800 };
    return undefined;
  });
  const standIn = await serve(() => ({}));
  const dir = scratch();
  assert.equal((await parity(['init', '--baseline', baseline.url, '--candidate', baseline.url], { cwd: dir })).code, 0);
  const run = await parity(['compare', '--candidate', standIn.url], { cwd: dir });
  assert.equal(run.code, 1, run.all);
  const report = readReport(dir);
  for (const operation of ['GET /time', 'GET /ping']) {
    const scenario = report.scenarios.find((s) => s.source.operation === operation);
    assert.equal(scenario.outcome, 'changed', `${operation}: ${scenario.outcome} (matched: ${scenario.matched})`);
  }
  assert.equal(report.summary.matched.success, 0, 'nothing is counted as matching on a successful response');
});

// F04 (fix notes, test 4): where the members really vary with every request.
test('F04: with `timestamp` and `requestId` varying per request, identical copies are never a change and a fault beside them still is', async () => {
  const live = (count) => ({ timestamp: new Date().toISOString(), requestId: randomUUID(), status: 'ok', count });
  const copy = (count) => serve((p) => (p === '/openapi.json' ? description(['/live']) : p === '/live' ? live(count) : undefined));
  const [baseline, same, faulty] = [await copy(3), await copy(3), await copy(4)];
  const dir = scratch();
  assert.equal((await parity(['init', '--baseline', baseline.url, '--candidate', same.url], { cwd: dir })).code, 0);
  for (let i = 0; i < 4; i++) {
    const run = await parity(['compare'], { cwd: dir });
    const scenario = readReport(dir).scenarios[0];
    assert.notEqual(scenario.outcome, 'changed', `run ${i + 1}: identical copies reported as changed: ${JSON.stringify(diffs(scenario))}`);
    assert.notEqual(run.code, 1, `run ${i + 1}`);
  }
  const run = await parity(['compare', '--candidate', faulty.url], { cwd: dir });
  const scenario = readReport(dir).scenarios[0];
  assert.equal(scenario.outcome, 'changed', scenario.reason);
  assert.ok(diffs(scenario).some((d) => d.path === '$.count'), JSON.stringify(diffs(scenario)));
  assert.equal(run.code, 1);
});

// F04 (fix notes, test 5): an ignore a person wrote still does what it says.
test('F04: the bundled example keeps the ignores it wrote itself, and still passes on identical versions', async () => {
  const config = read(EXAMPLE, 'parity.yaml');
  assert.match(config, /^ {4}- \$\.requestId$/m);
  assert.match(config, /^ {4}- \$\.timestamp$/m);
  const start = async () => {
    const shop = createShop({ variant: 'baseline' });
    await new Promise((resolve) => shop.server.listen(0, '127.0.0.1', resolve));
    servers.push(shop.server);
    return `http://127.0.0.1:${shop.server.address().port}`;
  };
  const dir = scratch();
  cpSync(EXAMPLE, dir, { recursive: true, filter: (src) => !src.includes('.parity') });
  const run = await parity(['compare', '--baseline', await start(), '--candidate', await start()], { cwd: dir });
  assert.equal(run.code, 0, run.all);
  const report = readReport(dir);
  assert.deepEqual(report.comparison.ignore.slice(0, 2), ['$.requestId', '$.timestamp']);
  // `GET /products` answers a fresh `requestId` and `timestamp` every time.
  const listing = report.scenarios.filter((s) => s.source.operation === 'GET /products' && s.matched === 'success');
  assert.ok(listing.length > 0 && listing.every((s) => s.outcome === 'unchanged'), JSON.stringify(listing.map((s) => [s.id, s.outcome])));
});

// ───────────────────────────── F44: `import` does what it prints ─────────────────────────────

// F44: the name `init` itself suggests for each kind is the name that used to match its commented template line.
test('F44: import lists the source it says it lists, for every kind of file, and changes nothing else in parity.yaml', async () => {
  const api = await itemsApi();
  const cases = [
    ['openapi.yaml, in the project', 'openapi.yaml', OPENAPI],
    ['collection.postman.json, in the project', 'collection.postman.json', POSTMAN],
    ['a requests file from elsewhere', 'elsewhere/requests.yaml', REQUESTS],
    ['a workflow file from elsewhere', 'elsewhere/checkout-flow.yaml', WORKFLOW],
    ['a recording', 'session.har', har(api.url)],
    ['curl commands', 'calls.sh', `curl ${api.url}/items\n`],
  ];
  for (const [title, file, content] of cases) {
    const dir = scratch();
    assert.equal((await parity(['init', '--no-discover', '--baseline', api.url, '--candidate', api.url], { cwd: dir })).code, 0);
    const before = read(dir, 'parity.yaml');
    assert.deepEqual(activeSources(dir), [], title);
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);

    const imported = await parity(['import', file], { cwd: dir });
    assert.equal(imported.code, 0, `${title}: ${imported.all}`);
    const said = /~ parity\.yaml\s+(- \w+: \S+)/.exec(imported.stdout)?.[1];
    assert.ok(said, `${title}: nothing was said to be listed: ${imported.stdout}`);
    const after = read(dir, 'parity.yaml');
    assert.deepEqual(activeSources(dir), [said], `${title}: what was said is what is in the file`);
    assert.ok(onlyAdded(before, after), `${title}: comments and layout are kept`);
    assert.equal(after.split('\n').length, before.split('\n').length + 1, `${title}: one line was added`);

    const validated = await parity(['validate', '--json'], { cwd: dir });
    assert.equal(validated.code, 0, `${title}: ${validated.all}`);
    const { sources, scenarios } = JSON.parse(validated.stdout);
    assert.equal(sources.length, 1, title);
    assert.ok(scenarios >= 1 && sources[0].scenarios === scenarios, `${title}: ${scenarios} scenarios selected`);
    const compared = await parity(['compare'], { cwd: dir });
    assert.equal(compared.code, 0, `${title}: ${compared.all}`);
    assert.equal(readReport(dir).summary.unchanged, scenarios, title);

    // The same import again: it is there already, and it says so instead of failing or adding twice.
    const again = await parity(['import', file], { cwd: dir });
    assert.equal(again.code, 0, `${title}: ${again.all}`);
    assert.match(again.stdout, /parity\.yaml\s+already reads/, title);
    assert.ok(!again.stdout.includes('~ parity.yaml'), title);
    assert.equal(read(dir, 'parity.yaml'), after, `${title}: a second import changes nothing`);
  }
});

// F44: where the file cannot be added to in place.
test('F44: a parity.yaml without `sources` gets a marked block; one that cannot be added to is left alone, and import says so', async () => {
  const api = await itemsApi();
  const head = `version: 1\nenvironments:\n  baseline:\n    url: ${api.url}\n  candidate:\n    url: ${api.url}\n`;
  const without = scratch({ 'parity.yaml': head, 'calls.sh': `curl ${api.url}/items\n` });
  const appended = await parity(['import', 'calls.sh'], { cwd: without });
  assert.equal(appended.code, 0, appended.all);
  assert.match(appended.stdout, /~ parity\.yaml\s+- requests: \.\/tests\/parity\/requests\/calls\.yaml/);
  assert.match(appended.stdout, /in a new `sources:` block at the end of the file/);
  const text = read(without, 'parity.yaml');
  assert.ok(text.startsWith(head), 'what was there is untouched');
  assert.match(text, /# Added by `parity import`.*\nsources:\n {2}- requests: \.\/tests\/parity\/requests\/calls\.yaml\n$/);
  assert.equal(JSON.parse((await parity(['validate', '--json'], { cwd: without })).stdout).scenarios, 1);

  // A list written on one line cannot be added to without rewriting the file.
  const flow = `${head}sources: [{ openapi: ./openapi.yaml }]\n`;
  const inline = scratch({ 'parity.yaml': flow, 'openapi.yaml': OPENAPI, 'calls.sh': `curl ${api.url}/items\n` });
  const refused = await parity(['import', 'calls.sh'], { cwd: inline });
  assert.equal(refused.code, 0, refused.all);
  assert.equal(read(inline, 'parity.yaml'), flow, 'the file is exactly as it was');
  assert.ok(!refused.stdout.includes('~ parity.yaml'), 'nothing is said to have been listed');
  assert.match(refused.stdout, /parity\.yaml was not changed: .*Add under `sources:`\n\s+- requests: \.\/tests\/parity\/requests\/calls\.yaml/);
  assert.ok(existsSync(path.join(inline, 'tests/parity/requests/calls.yaml')), 'the scenario file itself was written');
});

// F44 / F79: a success is said only once the configuration has been read with what was imported.
test('F44: import reports a source only after reading it: an import the configuration cannot load is an error, an empty one a warning', async () => {
  const api = await itemsApi();
  const project = async (files) => {
    const dir = scratch(files);
    assert.equal((await parity(['init', '--no-discover', '--baseline', api.url, '--candidate', api.url], { cwd: dir })).code, 0);
    return dir;
  };
  // A workflow that refers to a variable nothing defines.
  const broken = await project({ 'elsewhere/flow.yaml': 'name: Broken\nsteps:\n  - id: read\n    request: GET /items/{{missing}}\n' });
  const failed = await parity(['import', 'elsewhere/flow.yaml'], { cwd: broken });
  assert.equal(failed.code, 3, failed.all);
  assert.match(failed.stderr, /the import is in place, but the configuration does not load: .*\{\{missing\}\}/);
  // An empty collection: listed, and said to give nothing.
  const empty = await project({ 'collection.postman.json': JSON.stringify({ info: { name: 'c', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: [] }) });
  const warned = await parity(['import', 'collection.postman.json'], { cwd: empty });
  assert.equal(warned.code, 0, warned.all);
  assert.match(warned.stderr, /warning: no scenarios come from \.\/collection\.postman\.json/);
  // A collection with requests says how many scenarios it gives.
  const full = await project({ 'collection.postman.json': POSTMAN });
  assert.match((await parity(['import', 'collection.postman.json'], { cwd: full })).stdout, /1 scenario from it/);
});

// F79 (found beside F44): a `workflows` directory is read with everything under it.
test('F44: imported requests are kept out of a directory the configuration reads as workflows', async () => {
  const api = await itemsApi();
  const dir = scratch({ 'tests/parity/flow.yaml': WORKFLOW, 'calls.sh': `curl ${api.url}/items\n` });
  assert.equal((await parity(['init', '--no-discover', '--baseline', api.url, '--candidate', api.url], { cwd: dir })).code, 0);
  assert.deepEqual(activeSources(dir), ['- workflows: ./tests/parity/']);
  const imported = await parity(['import', 'calls.sh'], { cwd: dir });
  assert.equal(imported.code, 0, imported.all);
  assert.match(imported.stdout, /\+ tests\/requests\/calls\.yaml/);
  assert.match(imported.stdout, /kept out of tests\/parity\//);
  assert.deepEqual(activeSources(dir), ['- requests: ./tests/requests/calls.yaml', '- workflows: ./tests/parity/']);
  const validated = await parity(['validate', '--json'], { cwd: dir });
  assert.equal(validated.code, 0, validated.all);
  assert.equal(JSON.parse(validated.stdout).scenarios, 2);

  // The same where the configuration has a mistake in it and does not load yet: what it
  // lists as workflows is still read from it, so that mending the mistake is all that is left.
  const mistaken = scratch({ 'tests/parity/flow.yaml': WORKFLOW, 'calls.sh': `curl ${api.url}/items\n` });
  assert.equal((await parity(['init', '--no-discover', '--baseline', api.url, '--candidate', api.url], { cwd: mistaken })).code, 0);
  const good = read(mistaken, 'parity.yaml');
  writeFileSync(path.join(mistaken, 'parity.yaml'), `${good}polcy:\n  inconclusive: warn\n`);
  const placed = await parity(['import', 'calls.sh'], { cwd: mistaken });
  assert.equal(placed.code, 3, placed.all);
  assert.match(placed.stderr, /the import is in place, but the configuration does not load: .*unknown field `polcy`/);
  assert.match(placed.stdout, /\+ tests\/requests\/calls\.yaml/);
  assert.ok(!existsSync(path.join(mistaken, 'tests/parity/requests/calls.yaml')));
  writeFileSync(path.join(mistaken, 'parity.yaml'), read(mistaken, 'parity.yaml').replace('polcy:\n  inconclusive: warn\n', ''));
  const mended = await parity(['validate', '--json'], { cwd: mistaken });
  assert.equal(mended.code, 0, mended.all);
  assert.equal(JSON.parse(mended.stdout).scenarios, 2);
});

// ───────────────────────────── F79: `init` says what holds ─────────────────────────────

// F79 (a)
test('F79: init does not find a description that is not there', async () => {
  const dir = scratch();
  const init = await parity(['init', '--no-discover', '--openapi', './api-description.yaml'], { cwd: dir });
  assert.equal(init.code, 3, init.all);
  assert.match(init.stderr, /--openapi \.\/api-description\.yaml: there is no such file/);
  assert.ok(!/Found/.test(init.all));
  assert.deepEqual(readdirSync(dir), [], 'nothing was written');
});

// F79 (a): "Found" is said with what was found in it.
test('F79: init says how many scenarios a description gives, and says so when the configuration it wrote does not load', async () => {
  const good = scratch({ 'openapi.yaml': OPENAPI });
  const found = await parity(['init', '--no-discover'], { cwd: good });
  assert.equal(found.code, 0, found.all);
  assert.match(found.stdout, /Found \.\/openapi\.yaml — 1 scenario is generated from it\./);
  assert.match(found.stdout, /Next:\n\s+1\. Start both versions of your API .*\n\s+2\. parity compare/);

  const bad = scratch({ 'openapi.yaml': 'openapi: 3.0.0\ninfo: {title: t, version: "1"}\npaths:\n  /items:\n    get:\n      parameters:\n        - $ref: "#/components/parameters/Missing"\n      responses:\n        "200": {description: ok}\n' });
  const init = await parity(['init', '--no-discover'], { cwd: bad });
  assert.equal(init.code, 3, init.all);
  assert.match(init.stderr, /^error: .*openapi\.yaml/m);
  assert.match(init.stdout, /The configuration was written, and its sources do not load yet/);
  assert.ok(!/generated from it|parity compare/.test(init.stdout), 'no success and no next step that would fail');
  assert.ok(existsSync(path.join(bad, 'parity.yaml')));
});

// F79 (b), E8
test('F79: with nothing to compare from, the next step init names is an import, and following its steps works', async () => {
  const api = await itemsApi();
  const dir = scratch({ 'calls.sh': `curl ${api.url}/items\n` });
  const init = await parity(['init', '--baseline', api.url, '--candidate', api.url], { cwd: dir });
  assert.equal(init.code, 0, init.all);
  assert.match(init.stdout, /publishes no API description at the usual addresses/);
  assert.match(init.stdout, /No API description\. Start from requests that already work:\n\s+parity import session\.har/);
  const steps = init.stdout.split('\n').filter((line) => /^\s+\d\. /.test(line)).map((line) => line.trim());
  assert.equal(steps.length, 3, init.stdout);
  assert.match(steps[0], /^1\. Import requests with one of the commands above\.$/);
  assert.match(steps[1], /^2\. Start both versions of your API/);
  assert.match(steps[2], /^3\. parity compare/);
  // Step 3 without step 1 is what the old text sent people to.
  assert.equal((await parity(['compare'], { cwd: dir })).code, 4);
  assert.equal((await parity(['import', 'calls.sh'], { cwd: dir })).code, 0);
  const compared = await parity(['compare'], { cwd: dir });
  assert.equal(compared.code, 0, compared.all);
  assert.equal(readReport(dir).summary.unchanged, 1);
});

/** An address nothing listens on, and a way to start a server there later. */
async function notYetRunning() {
  const placeholder = createServer(() => {});
  await new Promise((resolve) => placeholder.listen(0, '127.0.0.1', resolve));
  const port = placeholder.address().port;
  await new Promise((resolve) => placeholder.close(resolve));
  const start = async (answer) => {
    const log = [];
    const server = createServer((req, res) => {
      log.push({ line: `${req.method} ${req.url}`, authorization: req.headers.authorization });
      const out = answer(new URL(req.url, 'http://x').pathname, req);
      res.writeHead(out === undefined ? 404 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out === undefined ? { error: 'not found' } : out));
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
    servers.push(server);
    return { log };
  };
  return { url: `http://127.0.0.1:${port}`, start };
}

// F79 (b) and (d), E8: "no description" and "nobody to ask" are different, and so is what to do
// next. The step that is named must not cost the person what they did in between.
test('F79: when the baseline does not answer, the step init names asks it again later and keeps the imports and edits made since', async () => {
  const baseline = await notYetRunning();
  const dir = scratch({ 'collection.postman.json': POSTMAN });
  const init = await parity(['init', '--baseline', baseline.url, '--candidate', baseline.url], { cwd: dir });
  assert.equal(init.code, 0, init.all);
  assert.match(init.stdout, /did not answer/);
  const step = /1\. Import requests with one of the commands above\. Or start the baseline and run (parity init[^,:]*) again: it asks the baseline for its API description and lists it in parity\.yaml\./.exec(init.stdout);
  assert.ok(step, init.stdout);
  assert.equal(step[1], 'parity init', 'the command that is named is the one that asks, with nothing to add');
  assert.ok(!init.all.includes('--force'), 'no step rewrites the configuration');
  assert.match(init.stdout, /3\. parity compare/);

  // Both halves of the step, in turn: an import and an edit by hand, then the baseline is started.
  assert.equal((await parity(['import', 'collection.postman.json'], { cwd: dir })).code, 0);
  writeFileSync(path.join(dir, 'parity.yaml'), read(dir, 'parity.yaml').replace('generation:\n', 'generation:\n  methods: [GET]   # mine\n'));
  const mine = read(dir, 'parity.yaml');
  // Still not running: asked again as the step says, nothing happens to the file.
  const still = await parity(step[1].split(' ').slice(1), { cwd: dir });
  assert.equal(still.code, 0, still.all);
  assert.match(still.stdout, /did not answer/);
  assert.match(still.stdout, /parity\.yaml is as it was\./);
  assert.equal(read(dir, 'parity.yaml'), mine);

  const up = await baseline.start((p) => (p === '/openapi.json' ? description(['/items']) : p === '/items' ? { items: [] } : undefined));
  const again = await parity(step[1].split(' ').slice(1), { cwd: dir });
  assert.equal(again.code, 0, again.all);
  assert.ok(up.log.length > 0, 'the baseline of the project was asked, though no address was passed');
  assert.match(again.stdout, new RegExp(`Found the OpenAPI description at ${baseline.url}/openapi\\.json \\(1 operation\\)`));
  assert.match(again.stdout, /\+ .*openapi\.json/);
  assert.match(again.stdout, /~ .*parity\.yaml\s+- openapi: \.\/openapi\.json/);
  assert.match(again.stdout, /Nothing else in .*parity\.yaml was changed\./);
  assert.match(again.stdout, new RegExp(`Next:\\n\\s+1\\. Start both versions of your API \\(${baseline.url} and ${baseline.url}\\)\\.\\n\\s+2\\. parity compare`));
  const after = read(dir, 'parity.yaml');
  assert.deepEqual(activeSources(dir), ['- openapi: ./openapi.json', '- postman: ./collection.postman.json'], 'the import is still listed');
  assert.match(after, /methods: \[GET\] {3}# mine/, 'the edit made by hand is still there');
  assert.ok(onlyAdded(mine, after), 'nothing was removed or rewritten');
  assert.deepEqual(readdirSync(dir).filter((name) => name.includes('.bak')), [], 'nothing was replaced, so nothing had to be kept');
  assert.equal((await parity(['compare'], { cwd: dir })).code, 0);

  // Once a description is listed there is nothing left to ask for: the file is left alone, and that is said.
  const once = await parity(['init'], { cwd: dir });
  assert.equal(once.code, 3, once.all);
  assert.match(once.stderr, /parity\.yaml already exists/);
  assert.equal(read(dir, 'parity.yaml'), after);
});

// F79 (d): `--force` is the one way a configuration is written again. Whatever it replaces is kept.
test('F79: init --force keeps every file it replaces, says which sources it left out, and keeps the addresses of the project', async () => {
  const api = await serve((p) => (p === '/openapi.json' ? description(['/items']) : p === '/items' ? { items: [] } : undefined));
  const other = await itemsApi();
  const dir = scratch({ 'collection.postman.json': POSTMAN, 'petstore.yaml': OPENAPI });
  assert.equal((await parity(['init', '--no-discover', '--baseline', api.url, '--candidate', other.url], { cwd: dir })).code, 0);
  for (const file of ['collection.postman.json', 'petstore.yaml']) assert.equal((await parity(['import', file], { cwd: dir })).code, 0);
  writeFileSync(path.join(dir, 'parity.yaml'), read(dir, 'parity.yaml').replace('generation:\n', 'generation:\n  methods: [GET]   # mine\n'));
  const first = read(dir, 'parity.yaml');
  assert.deepEqual(activeSources(dir), ['- openapi: ./petstore.yaml', '- postman: ./collection.postman.json']);
  const template = read(dir, 'tests/parity/example.yaml.txt');
  writeFileSync(path.join(dir, 'tests/parity/example.yaml.txt'), `${template}# my notes\n`);

  // No address is passed: the project's own are the ones that are written, and named.
  const forced = await parity(['init', '--force', '--no-discover'], { cwd: dir });
  assert.equal(forced.code, 0, forced.all);
  assert.match(forced.stdout, /~ .*parity\.yaml\s+written again from the template; the file it replaces is kept as .*parity\.yaml\.bak\n/);
  assert.equal(read(dir, 'parity.yaml.bak'), first, 'the replaced file is kept whole');
  // The same for the example beside it, which had been written in.
  assert.match(forced.stdout, /~ .*example\.yaml\.txt\s+the file it replaces is kept as .*example\.yaml\.txt\.bak\n/);
  assert.equal(read(dir, 'tests/parity/example.yaml.txt.bak'), `${template}# my notes\n`);
  assert.equal(read(dir, 'tests/parity/example.yaml.txt'), template);
  // What the new file no longer lists is said, with the way to list it again.
  assert.match(forced.stdout, /The file it replaces listed sources this one does not\. `parity import FILE` lists one again:\n\s+- openapi: \.\/petstore\.yaml\n\s+- postman: \.\/collection\.postman\.json\n/);
  const second = read(dir, 'parity.yaml');
  assert.ok(second.includes(`url: ${api.url}\n`) && second.includes(`url: ${other.url}\n`), second);
  assert.ok(!second.includes('localhost:808'), 'the usual local addresses did not take the place of the project\'s');
  assert.match(forced.stdout, new RegExp(`Start both versions of your API \\(${api.url} and ${other.url}\\)`));
  assert.ok(!second.includes('# mine'));

  // A second time, and a third: no copy is written over.
  writeFileSync(path.join(dir, 'parity.yaml'), second.replace('max_scenarios: 500\n', 'max_scenarios: 400   # second\n'));
  const edited = read(dir, 'parity.yaml');
  assert.notEqual(edited, second);
  const again = await parity(['init', '--force'], { cwd: dir });
  assert.equal(again.code, 0, again.all);
  assert.match(again.stdout, /the file it replaces is kept as .*parity\.yaml\.bak\.1\n/);
  assert.equal(read(dir, 'parity.yaml.bak'), first, 'the first copy is still the first file');
  assert.equal(read(dir, 'parity.yaml.bak.1'), edited);
  // Asked without --no-discover, it asked the project's baseline, not the usual local address.
  assert.ok(api.log.some((line) => line.startsWith('GET /openapi')), JSON.stringify(api.log));
  assert.match(again.stdout, new RegExp(`Found the OpenAPI description at ${api.url}/openapi\\.json`));
  // A file that is already kept is not kept twice.
  const third = await parity(['init', '--force', '--no-discover'], { cwd: dir });
  assert.equal(third.code, 0, third.all);
  const copies = readdirSync(dir).filter((name) => name.startsWith('parity.yaml.bak')).sort();
  assert.deepEqual(copies, ['parity.yaml.bak', 'parity.yaml.bak.1', 'parity.yaml.bak.2']);
  const fourth = await parity(['init', '--force', '--no-discover'], { cwd: dir });
  assert.match(fourth.stdout, /the file it replaces is kept as .*parity\.yaml\.bak\.2\n/, 'the file was the same as the last one kept');
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith('parity.yaml.bak')).sort(), copies);

  // A present file that cannot be read says nothing about where the project is. The usual
  // local addresses are not assumed for it, and nothing is asked of them.
  const present = read(dir, 'parity.yaml');
  writeFileSync(path.join(dir, 'parity.yaml'), `${present}sources: [\n`);
  const unreadable = await parity(['init', '--force'], { cwd: dir });
  assert.equal(unreadable.code, 3, unreadable.all);
  assert.match(unreadable.stderr, /parity\.yaml cannot be read, so the addresses of the project are not known\n\s+hint: pass --baseline URL and --candidate URL/);
  assert.equal(read(dir, 'parity.yaml'), `${present}sources: [\n`, 'nothing was changed');
  const given = await parity(['init', '--force', '--no-discover', '--baseline', api.url, '--candidate', other.url], { cwd: dir });
  assert.equal(given.code, 0, given.all);
  assert.equal(read(dir, 'parity.yaml.bak.3'), `${present}sources: [\n`, 'the file that could not be read is kept as well');
});

// F79 (c), E8
test('F79: an import made before init is listed by init, each file as what it is', async () => {
  const api = await itemsApi();
  const dir = scratch({ 'calls.sh': `curl ${api.url}/items\n` });
  const imported = await parity(['import', 'calls.sh'], { cwd: dir });
  assert.equal(imported.code, 0, imported.all);
  assert.match(imported.stdout, /No parity\.yaml here yet: run `parity init`, which lists this file/);
  // For another directory, the command that is named is the one for that directory.
  const outside = scratch({ 'calls.sh': `curl ${api.url}/items\n` });
  mkdirSync(path.join(outside, 'project'));
  const elsewhere = await parity(['import', 'calls.sh', '--dir', 'project'], { cwd: outside });
  assert.match(elsewhere.stdout, /run `parity init --dir project`, which lists this file/);
  const inProject = await parity(['init', '--dir', 'project', '--no-discover', '--baseline', api.url, '--candidate', api.url], { cwd: outside });
  assert.equal(inProject.code, 0, inProject.all);
  assert.deepEqual(activeSources(path.join(outside, 'project')), ['- requests: ./tests/parity/requests/calls.yaml']);
  // The comparison that is named is typed from here, where `init` was: it names the project.
  const compare = /2\. (parity compare --config project\/parity\.yaml) /.exec(inProject.stdout)?.[1];
  assert.ok(compare, inProject.stdout);
  const fromOutside = await parity(compare.split(' ').slice(1), { cwd: outside });
  assert.equal(fromOutside.code, 0, fromOutside.all);
  assert.equal(readReport(path.join(outside, 'project')).summary.unchanged, 1);
  const init = await parity(['init', '--baseline', api.url, '--candidate', api.url], { cwd: dir });
  assert.equal(init.code, 0, init.all);
  assert.match(init.stdout, /Found \.\/tests\/parity\/requests\/calls\.yaml — 1 scenario\./);
  assert.ok(!/No API description|Import requests/.test(init.stdout), init.stdout);
  assert.match(init.stdout, /Next:\n\s+1\. Start both versions of your API .*\n\s+2\. parity compare/);
  assert.deepEqual(activeSources(dir), ['- requests: ./tests/parity/requests/calls.yaml']);
  const compared = await parity(['compare'], { cwd: dir });
  assert.equal(compared.code, 0, compared.all);
  assert.equal(readReport(dir).summary.unchanged, 1);

  // A recording gives a workflow file and a requests file under tests/parity/. A `workflows`
  // directory would read the requests file as a workflow, so each is listed by name.
  const both = scratch({
    'tests/parity/session.workflows.yaml': WORKFLOW,
    'tests/parity/requests/session.yaml': REQUESTS,
  });
  assert.equal((await parity(['init', '--no-discover', '--baseline', api.url, '--candidate', api.url], { cwd: both })).code, 0);
  assert.deepEqual(activeSources(both), ['- workflows: ./tests/parity/session.workflows.yaml', '- requests: ./tests/parity/requests/session.yaml']);
  const validated = await parity(['validate', '--json'], { cwd: both });
  assert.equal(validated.code, 0, validated.all);
  assert.equal(JSON.parse(validated.stdout).scenarios, 2);

  // Other kinds are not under tests/parity/: the import says the command that lists them.
  const described = scratch({ 'elsewhere/petstore.yaml': OPENAPI });
  const copied = await parity(['import', 'elsewhere/petstore.yaml'], { cwd: described });
  assert.match(copied.stdout, /No parity\.yaml here yet: run `parity init --openapi \.\/petstore\.yaml`/);
  assert.equal((await parity(['init', '--no-discover', '--openapi', './petstore.yaml'], { cwd: described })).code, 0);
  assert.deepEqual(activeSources(described), ['- openapi: ./petstore.yaml']);
  const collection = scratch({ 'collection.postman.json': POSTMAN });
  assert.match((await parity(['import', 'collection.postman.json'], { cwd: collection })).stdout, /run `parity init`, then `parity import collection\.postman\.json` again to list it/);
  assert.equal((await parity(['init', '--no-discover'], { cwd: collection })).code, 0);
  assert.match((await parity(['import', 'collection.postman.json'], { cwd: collection })).stdout, /~ parity\.yaml\s+- postman: \.\/collection\.postman\.json/);
});

/** A server whose description depends on who asks, as many products' do. */
function describing({ anonymous = 2, signedIn = 5, token = 'disc-token-0123456789abcdef', gate = false } = {}) {
  const document = (count) => ({
    openapi: '3.0.3',
    info: { title: 'Described', version: '1' },
    components: { securitySchemes: { token: { type: 'http', scheme: 'bearer' } } },
    paths: Object.fromEntries(Array.from({ length: count }, (_, i) => [`/things${i}`, { get: { responses: { 200: { description: 'ok' } } } }])),
  });
  const seen = [];
  return serve((p, req) => {
    seen.push({ path: p, authorization: req.headers.authorization });
    const authed = req.headers.authorization === `Bearer ${token}`;
    if (p === '/openapi.json') return gate && !authed ? { raw: [401, 'application/json', '{"error":"sign in"}'] } : document(authed ? signedIn : anonymous);
    return undefined;
  }).then((server) => ({ ...server, seen }));
}

// F79 (d): the command init itself names must not cost the person their configuration.
test('F79: the command init names for reading the description with credentials leaves the configuration as it is', async () => {
  const token = 'disc-token-0123456789abcdef';
  const api = await describing({ token });
  const dir = scratch({ 'calls.sh': `curl ${api.url}/things0\n` });
  const first = await parity(['init', '--baseline', api.url, '--candidate', api.url], { cwd: dir });
  assert.equal(first.code, 0, first.all);
  const hint = /To find out: (parity init --bearer-env NAME)( --force)?/.exec(first.stdout);
  assert.ok(hint, first.stdout);
  assert.equal(hint[2], undefined, 'the command that is named does not overwrite');
  // The command is run as it is named, with the name of the variable and nothing else: the
  // address to ask is the project's own, which is in the configuration.
  const asNamed = hint[1].replace('NAME', 'API_TOKEN').split(' ').slice(1);
  assert.deepEqual(asNamed, ['init', '--bearer-env', 'API_TOKEN']);

  // What a person does next: an import, and an edit by hand.
  assert.equal((await parity(['import', 'calls.sh'], { cwd: dir })).code, 0);
  writeFileSync(path.join(dir, 'parity.yaml'), read(dir, 'parity.yaml').replace('generation:\n', 'generation:\n  methods: [GET]   # mine\n'));
  const before = read(dir, 'parity.yaml');
  const sourcesBefore = activeSources(dir);
  assert.equal(sourcesBefore.length, 2);

  const again = await parity(asNamed, { cwd: dir, env: { API_TOKEN: token } });
  assert.equal(again.code, 0, again.all);
  assert.ok(api.seen.some((request) => request.authorization === `Bearer ${token}`), 'the project\'s own baseline was asked with the credential');
  assert.ok(!again.all.includes('localhost:808'), `nothing is said about an address the project does not have: ${again.all}`);
  assert.match(again.stdout, new RegExp(`Found the OpenAPI description at ${api.url}/openapi\\.json \\(5 operations\\)`));
  assert.match(again.stdout, new RegExp(`Start both versions of your API \\(${api.url} and ${api.url}\\)`));
  assert.match(again.stdout, /Without credentials the server lists 2 operations; with them, 5 operations/);
  assert.equal(Object.keys(JSON.parse(read(dir, 'openapi.json')).paths).length, 5, 'the fuller description is on disk');
  const after = read(dir, 'parity.yaml');
  assert.deepEqual(activeSources(dir), sourcesBefore, 'the sources are the ones that were there');
  assert.match(after, /methods: \[GET\] {3}# mine/, 'the edit made by hand is still there');
  assert.ok(onlyAdded(before, after), 'nothing was removed or rewritten');
  // Each environment sends the credential from now on: the variable is named, the value is not written.
  assert.equal(after.match(/^ {4}auth:\n {6}bearer: \$\{API_TOKEN\}$/gm)?.length, 2, after);
  assert.ok(!(after + again.all).includes(token));
  assert.ok(!existsSync(path.join(dir, 'parity.yaml.bak')), 'the configuration was not replaced, so there is no copy of it');
  // The description that was replaced is kept beside the fuller one.
  assert.match(again.stdout, /~ .*openapi\.json\s+5 operations; it listed 2; the file it replaces is kept as .*openapi\.json\.bak\n/);
  assert.equal(Object.keys(JSON.parse(read(dir, 'openapi.json.bak')).paths).length, 2);
  const validated = await parity(['validate', '--json'], { cwd: dir, env: { API_TOKEN: token } });
  assert.equal(validated.code, 0, validated.all);
  assert.equal(JSON.parse(validated.stdout).sources.find((s) => s.kind === 'openapi').scenarios > 2, true);

  // Asked again, nothing is left to do, and nothing is done.
  const third = await parity(asNamed, { cwd: dir, env: { API_TOKEN: token } });
  assert.equal(third.code, 0, third.all);
  assert.match(third.stdout, /openapi\.json already holds this description/);
  assert.match(third.stdout, /parity\.yaml is as it was\./);
  assert.ok(!/~ /.test(third.stdout), third.stdout);
  assert.equal(read(dir, 'parity.yaml'), after);

  // Without a credential there is nothing to find out: the configuration lists a description
  // already, and it is left as it is.
  const refused = await parity(['init'], { cwd: dir });
  assert.equal(refused.code, 3);
  assert.match(refused.stderr, /already exists/);
  assert.equal(read(dir, 'parity.yaml'), after);
  // A flag that only a new configuration takes is not passed over in silence.
  const named = await parity(['init', '--openapi', './openapi.json'], { cwd: dir });
  assert.equal(named.code, 3);
  assert.match(named.stderr, /already exists\n\s+hint: .*parity import \.\/openapi\.json/);
  assert.equal(read(dir, 'parity.yaml'), after);

  // In another directory, the command that is named says which.
  const outside = scratch();
  const elsewhere = await parity(['init', '--dir', 'project', '--baseline', api.url, '--candidate', api.url], { cwd: outside });
  assert.match(elsewhere.stdout, /To find out: parity init --dir project --bearer-env NAME/);
  const there = await parity(['init', '--dir', 'project', '--bearer-env', 'API_TOKEN'], { cwd: outside, env: { API_TOKEN: token } });
  assert.equal(there.code, 0, there.all);
  assert.equal(Object.keys(JSON.parse(read(outside, 'project/openapi.json')).paths).length, 5);

  // An address that is passed is asked, and the configuration keeps its own: that is said.
  const stranger = await describing({ token, signedIn: 9 });
  const asked = await parity(['init', '--bearer-env', 'API_TOKEN', '--baseline', stranger.url], { cwd: dir, env: { API_TOKEN: token } });
  assert.equal(asked.code, 0, asked.all);
  assert.match(asked.stdout, new RegExp(`Found the OpenAPI description at ${stranger.url}/openapi\\.json \\(9 operations\\)`));
  assert.match(asked.stdout, new RegExp(`parity\\.yaml keeps its addresses \\(${api.url} and ${api.url}\\): --baseline was not written to it`));
  assert.match(asked.stdout, /~ .*openapi\.json\s+9 operations; it listed 5; the file it replaces is kept as .*openapi\.json\.bak\.1\n/);
  assert.equal(Object.keys(JSON.parse(read(dir, 'openapi.json.bak.1')).paths).length, 5, 'the description that was replaced is kept');
  assert.equal(Object.keys(JSON.parse(read(dir, 'openapi.json.bak')).paths).length, 2, 'and the copy made before is still the first one');
  assert.ok(read(dir, 'parity.yaml').includes(`url: ${api.url}\n`) && !read(dir, 'parity.yaml').includes(stranger.url));
});

// F79: the other command init names, when the description is behind credentials.
test('F79: the command init names when the server asks for credentials works on the configuration init just wrote', async () => {
  const token = 'disc-token-0123456789abcdef';
  const api = await describing({ token, gate: true });
  const dir = scratch();
  const first = await parity(['init', '--baseline', api.url, '--candidate', api.url], { cwd: dir });
  assert.match(first.stdout, /asked for credentials at \/openapi\.json\. If it describes itself to signed-in callers: parity init --bearer-env NAME/);
  assert.match(first.stdout, /1\. Import requests with one of the commands above\./);
  const again = await parity(['init', '--bearer-env', 'API_TOKEN'], { cwd: dir, env: { API_TOKEN: token } });
  assert.equal(again.code, 0, again.all);
  assert.match(again.stdout, new RegExp(`Found the OpenAPI description at ${api.url}/openapi\\.json \\(5 operations\\)`));
  assert.match(again.stdout, /~ .*parity\.yaml\s+- openapi: \.\/openapi\.json/);
  assert.deepEqual(activeSources(dir), ['- openapi: ./openapi.json']);
  assert.equal(read(dir, 'parity.yaml').match(/^ {4}auth:\n {6}bearer: \$\{API_TOKEN\}$/gm)?.length, 2);
  assert.match(again.stdout, /Next:\n\s+1\. Start both versions of your API .*\n\s+2\. parity compare/);
  assert.equal((await parity(['validate'], { cwd: dir, env: { API_TOKEN: token } })).code, 0);
  // Wrong credentials: nothing is found, nothing is changed, and that is what is said.
  const fresh = scratch();
  await parity(['init', '--baseline', api.url, '--candidate', api.url], { cwd: fresh });
  const config = read(fresh, 'parity.yaml');
  const wrong = await parity(['init', '--bearer-env', 'API_TOKEN'], { cwd: fresh, env: { API_TOKEN: 'not-the-token-0123456789' } });
  assert.equal(wrong.code, 0, wrong.all);
  assert.match(wrong.stdout, /rejected the credentials at \/openapi\.json/);
  assert.match(wrong.stdout, /parity\.yaml is as it was/);
  assert.equal(read(fresh, 'parity.yaml'), config);
});

// ───────────────────────────── the version names the build ─────────────────────────────

test('version: `parity --version` names the commit the binary was built from, and the report carries the same', async () => {
  const dir = scratch();
  const version = await parity(['--version'], { cwd: dir });
  assert.equal(version.code, 0);
  const said = /^parity (\d+\.\d+\.\d+) \(([0-9a-f]{12}(?:-modified)?|unknown)\)\n$/.exec(version.stdout);
  assert.ok(said, `unexpected version text: ${JSON.stringify(version.stdout)}`);
  assert.equal((await parity(['-V'], { cwd: dir })).stdout, version.stdout);
  assert.equal((await parity(['--version'], { cwd: dir })).stdout, version.stdout, 'the same binary says the same every time');
  const revision = said[2];
  if (revision !== 'unknown') {
    // The digits are a commit of the repository the binary was built in. Where the tests run
    // from that repository, it can be looked up.
    let known = null;
    try {
      known = execFileSync('git', ['rev-parse', '--verify', '--quiet', `${revision.replace('-modified', '')}^{commit}`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch { /* not a checkout, or another one */ }
    if (known !== null) assert.ok(known.startsWith(revision.replace('-modified', '')), `${revision} is not a commit here`);
  }
  // The report says which build made it, in the same words.
  const api = await itemsApi();
  const project = scratch({ 'parity.yaml': `version: 1\nenvironments:\n  baseline:\n    url: ${api.url}\n  candidate:\n    url: ${api.url}\nsources:\n  - requests: ./requests.yaml\n`, 'requests.yaml': REQUESTS });
  assert.equal((await parity(['compare'], { cwd: project })).code, 0);
  assert.deepEqual(readReport(project).run.tool, { name: 'parity', version: said[1], revision });
  // A report from before the revision was recorded is still read.
  const older = readReport(project);
  delete older.run.tool.revision;
  writeFileSync(path.join(project, 'older.json'), JSON.stringify(older));
  assert.equal((await parity(['report', 'older.json'], { cwd: project })).code, 0);
});

// ───────────────────────────── F95: a variable is needed when a request needs it ─────────────────────────────

// F95, E11
test('F95: commands that send nothing do not need the API credential; compare names the variable and the environment before sending anything', async () => {
  const T0 = Date.parse('2026-11-01T10:00:00.000Z');
  const order = (ahead) => serve((p) => (p === '/orders/42' ? { number: 42, created_at: new Date(T0 + ahead).toISOString() } : undefined));
  const [a, b] = [await order(0), await order(1000)];
  const secret = 'tok-1234567890abcdef';
  // The configuration as `parity init --bearer-env API_TOKEN` writes its credentials.
  const dir = scratch({
    'parity.yaml': `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n    auth:\n      bearer: \${API_TOKEN}\n  candidate:\n    url: ${b.url}\n    auth:\n      bearer: \${API_TOKEN}\nsources:\n  - requests: ./requests.yaml\n`,
    'requests.yaml': 'requests:\n  - name: order\n    path: /orders/42\n',
  });
  const first = await parity(['compare'], { cwd: dir, env: { API_TOKEN: secret } });
  const id = /r-[0-9a-f]{8}/.exec(first.stdout)?.[0];
  assert.ok(id, `a rule is proposed for the two timestamps: ${first.all}`);
  const sentBefore = a.log.length + b.log.length;
  assert.ok(sentBefore > 0);

  // Without the variable. None of these sends a request.
  const offline = [['validate'], ['validate', '--json'], ['compare', '--dry-run', '-o', 'plan.json'], ['rules'], ['rules', 'show', id], ['rules', 'accept', id], ['rules', 'reject', id], ['rules', 'remove', id], ['propose'], ['report']];
  for (const args of offline) {
    const run = await parity(args, { cwd: dir });
    assert.equal(run.code, 0, `parity ${args.join(' ')}: ${run.all}`);
    assert.ok(!run.all.includes(secret));
  }
  assert.equal(a.log.length + b.log.length, sentBefore, 'no request was sent by a command that sends nothing');

  // `validate` says what the comparison will need.
  const validated = await parity(['validate'], { cwd: dir });
  assert.match(validated.stderr, /warning: environment variable not set: API_TOKEN, which the baseline and candidate environments need \(auth\.bearer\)\. `parity compare` stops until it is set/);
  assert.deepEqual(JSON.parse((await parity(['validate', '--json'], { cwd: dir })).stdout).unset_variables, [{ name: 'API_TOKEN', used_by: ['environments.baseline.auth.bearer', 'environments.candidate.auth.bearer'] }]);
  // With the variable set there is nothing to say, and the fingerprint is the same either way.
  const withIt = JSON.parse((await parity(['validate', '--json'], { cwd: dir, env: { API_TOKEN: secret } })).stdout);
  assert.deepEqual(withIt.unset_variables, []);
  assert.equal(withIt.config_fingerprint, JSON.parse((await parity(['validate', '--json'], { cwd: dir })).stdout).config_fingerprint);
  // The plan of a dry run carries nothing in place of the credential.
  assert.ok(!read(dir, 'plan.json').includes('API_TOKEN'));

  // A comparison is about to send requests that carry the credential: it stops, and says which variable and for whom.
  const stopped = await parity(['compare'], { cwd: dir });
  assert.equal(stopped.code, 3, stopped.all);
  assert.match(stopped.stderr, /^error: parity\.yaml: environment variable not set: API_TOKEN, which the baseline and candidate environments need \(auth\.bearer\)\n\s+hint: export the variable/);
  assert.equal(a.log.length + b.log.length, sentBefore, 'nothing was sent without the credential');
  // An empty value is not a value.
  assert.equal((await parity(['compare'], { cwd: dir, env: { API_TOKEN: '' } })).code, 3);

  // One environment only, and a variable used outside the environments.
  const one = scratch({
    'parity.yaml': `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n  candidate:\n    url: ${b.url}\n    auth:\n      header: { name: X-API-Key, value: "\${CANDIDATE_KEY}" }\nsources:\n  - requests:\n      - name: order\n        path: /orders/42\n        headers: { x-tenant: "\${TENANT}" }\n`,
  });
  const named = await parity(['compare'], { cwd: one });
  assert.equal(named.code, 3);
  assert.match(named.stderr, /environment variables not set: CANDIDATE_KEY, which the candidate environment needs \(auth\.header\.value\); TENANT, used at sources\[0\]\.requests\[0\]\.headers\.x-tenant/);
  assert.match((await parity(['validate'], { cwd: one })).stderr, /the fingerprint shown is of the configuration without them/);
  // A default is a value: nothing is missing.
  writeFileSync(path.join(one, 'parity.yaml'), read(one, 'parity.yaml').replace('${CANDIDATE_KEY}', '${CANDIDATE_KEY:-k}').replace('${TENANT}', '${TENANT:-t}'));
  assert.notEqual((await parity(['compare'], { cwd: one })).code, 3);
});

// ───────────────────────────── F93: quiet, dry runs and where the report is ─────────────────────────────

const changing = async () => {
  const baseline = await serve((p) => (p === '/items' ? { items: [{ sku: 'a', price: 1 }] } : undefined));
  const candidate = await serve((p) => (p === '/items' ? { items: [{ sku: 'a', price: '1' }] } : undefined));
  return { baseline, candidate, config: `version: 1\nenvironments:\n  baseline:\n    url: ${baseline.url}\n  candidate:\n    url: ${candidate.url}\nsources:\n  - requests: ./requests.yaml\n` };
};

// F93 (b), E9
test('F93: -q prints the outcome line and nothing else; errors are still printed', async () => {
  const { config } = await changing();
  const dir = scratch({ 'parity.yaml': config, 'requests.yaml': REQUESTS });
  const full = await parity(['compare'], { cwd: dir });
  assert.equal(full.code, 1);
  const outcome = full.stdout.split('\n').filter((line) => /^\s*[✓✗] /.test(line)).pop();
  assert.match(outcome, /✗ Behaviour changed in 1 of 1 scenario/);
  for (const flag of ['-q', '--quiet']) {
    const quiet = await parity(['compare', flag], { cwd: dir });
    assert.equal(quiet.code, 1);
    assert.equal(quiet.stdout, `${outcome}\n`, 'the one line is the line the full output ends on');
    assert.equal(quiet.stderr, '');
  }
  assert.ok(existsSync(path.join(dir, '.parity/report.json')), 'the report is written all the same');
  // Identical versions.
  const same = await parity(['compare', '-q', '--candidate', config.match(/url: (\S+)/)[1]], { cwd: dir });
  assert.equal(same.code, 0);
  assert.match(same.stdout, /^\s+✓ No behavioural changes across 1 scenario\n$/);
  // The bundled example: about 150 lines without -q.
  const start = async (variant) => {
    const shop = createShop({ variant });
    await new Promise((resolve) => shop.server.listen(0, '127.0.0.1', resolve));
    servers.push(shop.server);
    return `http://127.0.0.1:${shop.server.address().port}`;
  };
  const example = scratch();
  cpSync(EXAMPLE, example, { recursive: true, filter: (src) => !src.includes('.parity') });
  const run = await parity(['compare', '-q', '--baseline', await start('baseline'), '--candidate', await start('candidate')], { cwd: example });
  assert.equal(run.code, 1);
  assert.match(run.stdout, /^\s+✗ Behaviour changed in \d+ of \d+ scenarios\n$/);
  assert.equal(run.stderr, '');
  // With --json the report is standard output, and the outcome line goes beside it.
  const json = await parity(['compare', '-q', '--json'], { cwd: dir });
  assert.equal(JSON.parse(json.stdout).summary.changed, 1);
  assert.equal(json.stderr, `${outcome}\n`);
  // A saved report, rendered quietly.
  assert.equal((await parity(['report', '-q'], { cwd: dir })).stdout, `${outcome}\n`);
  // An error is not quietened.
  writeFileSync(path.join(dir, 'parity.yaml'), 'version: 1\nsources: [\n');
  const broken = await parity(['compare', '-q'], { cwd: dir });
  assert.equal(broken.code, 3);
  assert.equal(broken.stdout, '');
  assert.match(broken.stderr, /^error: parity\.yaml/);
});

// F93 (c), E13
test('F93: a dry run, or a run that selects nothing, does not replace the report of the last run', async () => {
  const T0 = Date.parse('2026-11-01T10:00:00.000Z');
  const order = (ahead) => serve((p) => (p === '/orders/42' ? { number: 42, created_at: new Date(T0 + ahead).toISOString() } : undefined));
  const [a, b] = [await order(0), await order(1000)];
  const dir = scratch({
    'parity.yaml': `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n  candidate:\n    url: ${b.url}\nsources:\n  - requests: ./requests.yaml\n`,
    'requests.yaml': 'requests:\n  - name: order\n    path: /orders/42\n',
  });
  // In a project that has no report yet, the plan is written where a report would be.
  const planned = await parity(['compare', '--dry-run'], { cwd: dir });
  assert.equal(planned.code, 0, planned.all);
  assert.equal(readReport(dir).run.dry_run, true);
  assert.match(planned.stdout, /report {3}\.parity\/report\.json/);

  const real = await parity(['compare'], { cwd: dir });
  const id = /r-[0-9a-f]{8}/.exec(real.stdout)?.[0];
  assert.ok(id, real.all);
  const report = read(dir, '.parity/report.json');
  assert.equal(JSON.parse(report).suggestions.length, 1);

  const dry = await parity(['compare', '--dry-run'], { cwd: dir });
  assert.equal(dry.code, 0, dry.all);
  assert.match(dry.stdout, /Dry run — 1 scenario planned/);
  assert.match(dry.stdout, /report {3}not written: \.parity\/report\.json holds the report of the last run and was left as it is \(--output FILE writes this one\)/);
  assert.equal(read(dir, '.parity/report.json'), report, 'the report of the run is untouched');
  // A filter that matches nothing compares nothing, and replaces nothing.
  const nothing = await parity(['compare', '--filter', 'no-such-scenario'], { cwd: dir });
  assert.equal(nothing.code, 4, nothing.all);
  assert.match(nothing.stdout, /Nothing was compared/);
  assert.match(nothing.stdout, /report {3}not written/);
  assert.ok(!/view\s+parity report/.test(nothing.stdout));
  assert.equal(read(dir, '.parity/report.json'), report);
  // Told where to write, both write there.
  const outputs = path.join(dir, 'outputs.txt');
  assert.equal((await parity(['compare', '--dry-run', '-o', 'plan.json', '--outputs', outputs], { cwd: dir })).code, 0);
  assert.equal(readReport(dir, 'plan.json').run.dry_run, true);
  assert.match(readFileSync(outputs, 'utf8'), /^report=plan\.json$/m);
  assert.equal((await parity(['compare', '--dry-run', '--outputs', outputs], { cwd: dir })).code, 0);
  assert.match(readFileSync(outputs, 'utf8'), /^report=$/m, 'no report is named where none was written');
  // So what the last run proposed can still be decided.
  const accepted = await parity(['rules', 'accept', id], { cwd: dir });
  assert.equal(accepted.code, 0, accepted.all);
  // A run that sends requests always writes its report.
  assert.equal((await parity(['compare'], { cwd: dir })).code, 0);
  assert.notEqual(read(dir, '.parity/report.json'), report);
});

// F93 (d), E13
test('F93: after -o, the footer names commands that read the report that was written', async () => {
  const T0 = Date.parse('2026-11-01T10:00:00.000Z');
  const order = (ahead) => serve((p) => (p === '/orders/42' ? { number: 42, created_at: new Date(T0 + ahead).toISOString() } : undefined));
  const [a, b] = [await order(0), await order(1000)];
  const dir = scratch({
    'parity.yaml': `version: 1\nenvironments:\n  baseline:\n    url: ${a.url}\n  candidate:\n    url: ${b.url}\nsources:\n  - requests: ./requests.yaml\n`,
    'requests.yaml': 'requests:\n  - name: order\n    path: /orders/42\n',
  });
  const footer = (out) => out.split('\n').filter((line) => /^\s+(report|view|rules)\s/.test(line)).map((line) => line.trim().replace(/\s+/g, ' '));
  const run = await parity(['compare', '-o', 'out/run-1.json'], { cwd: dir });
  assert.deepEqual(footer(run.stdout), ['report out/run-1.json', 'view parity report out/run-1.json --open', 'rules parity rules --report out/run-1.json']);
  assert.ok(!existsSync(path.join(dir, '.parity/report.json')));
  // The commands it names work as written.
  const id = /r-[0-9a-f]{8}/.exec(run.stdout)?.[0];
  const listed = await parity(['rules', '--report', 'out/run-1.json'], { cwd: dir });
  assert.equal(listed.code, 0, listed.all);
  assert.ok(listed.stdout.includes(id));
  assert.equal((await parity(['report', 'out/run-1.json'], { cwd: dir })).code, 0);
  // A path that needs quoting is quoted.
  const spaced = await parity(['compare', '-o', 'my reports/run 1.json'], { cwd: dir });
  assert.ok(footer(spaced.stdout).includes("view parity report 'my reports/run 1.json' --open"), spaced.stdout);
  // Without -o the footer is as it was.
  const plain = await parity(['compare'], { cwd: dir });
  assert.deepEqual(footer(plain.stdout), ['report .parity/report.json', 'view parity report --open']);
});

// ───────────────────────────── E13: smaller things ─────────────────────────────

test('E13: a command that does not exist points at the one that does; a missing configuration names a way out the command takes', async () => {
  const dir = scratch();
  const accept = await parity(['accept', 'r-12345678'], { cwd: dir });
  assert.equal(accept.code, 3);
  assert.match(accept.stderr, /unrecognized subcommand 'accept'/);
  assert.match(accept.stderr, /tip: rules are decided under `parity rules`: parity rules accept <ID>/);
  assert.ok(!/parity rules/.test((await parity(['frobnicate'], { cwd: dir })).stderr));

  const propose = await parity(['propose'], { cwd: dir });
  assert.equal(propose.code, 3);
  assert.match(propose.stderr, /hint: run `parity init`, or pass sources directly: parity propose --openapi openapi\.yaml/);
  assert.match((await parity(['compare'], { cwd: dir })).stderr, /parity compare --baseline <url> --candidate <url> --openapi openapi\.yaml/);
  writeFileSync(path.join(dir, 'openapi.yaml'), OPENAPI);
  assert.equal((await parity(['propose', '--openapi', 'openapi.yaml'], { cwd: dir })).code, 0, 'the way out that is named exists');
});

test('E13: an address without a scheme is called that, in init and in compare; one scenario is not "1 scenarios"', async () => {
  const api = await itemsApi();
  const bare = api.url.replace('http://', '');
  const dir = scratch({ 'requests.yaml': REQUESTS });
  const init = await parity(['init', '--no-discover', '--baseline', api.url, '--candidate', bare], { cwd: dir });
  assert.equal(init.code, 3);
  assert.match(init.stderr, new RegExp(`error: the candidate address \`${bare}\` has no scheme\\n\\s+hint: write it as http://${bare}`));
  assert.ok(!existsSync(path.join(dir, 'parity.yaml')));
  const compare = await parity(['compare', '--baseline', bare, '--candidate', api.url, '--requests', 'requests.yaml'], { cwd: dir });
  assert.equal(compare.code, 3);
  assert.match(compare.stderr, /the baseline address `127\.0\.0\.1:\d+` has no scheme/);
  assert.ok(!/relative URL without a base/.test(compare.stderr));
  // The same words when the address is written in the file.
  const written = scratch({ 'parity.yaml': `version: 1\nenvironments:\n  baseline:\n    url: ${api.url}\n  candidate:\n    url: ${bare}\n` });
  const inFile = await parity(['validate'], { cwd: written });
  assert.equal(inFile.code, 3);
  assert.match(inFile.stderr, /error: parity\.yaml: the candidate address `127\.0\.0\.1:\d+` has no scheme\n\s+hint: write it as http:\/\//);

  const validated = await parity(['validate', '--baseline', api.url, '--candidate', api.url, '--requests', 'requests.yaml'], { cwd: dir });
  assert.equal(validated.code, 0, validated.all);
  assert.match(validated.stdout, /1 scenario selected \(0 mutating\)/);
  assert.match(validated.stdout, /requests\.yaml\s+1 scenario\n/);
});

// ───────────────────────────── an address is never repeated with its credentials ─────────────────────────────

// Principle G, found by the review of F79 and E13: an address can carry a password, and the
// words that refuse or name an address must not.
test('G: an address that carries credentials is refused, and named, without them', async () => {
  const secret = 'hunter2hunter2hunter2';
  const forms = [`deploy:${secret}@127.0.0.1:9`, `deploy_bot:${secret}@127.0.0.1:9`, `${secret}@127.0.0.1:9`, `127.0.0.1:9/v1?api_key=${secret}`, `//deploy:${secret}@127.0.0.1:9`];
  for (const address of forms) {
    // Written in the file.
    const inFile = scratch({ 'parity.yaml': `version: 1\nenvironments:\n  baseline:\n    url: ${address}\n  candidate:\n    url: http://127.0.0.1:9\nsources:\n  - requests: ./requests.yaml\n`, 'requests.yaml': REQUESTS });
    // Passed on the command line, as a CI job passes a secret.
    const flags = scratch({ 'requests.yaml': REQUESTS });
    const runs = [
      await parity(['validate'], { cwd: inFile }),
      await parity(['compare', '--dry-run'], { cwd: inFile }),
      await parity(['compare', '--baseline', address, '--candidate', 'http://127.0.0.1:9', '--requests', 'requests.yaml', '--ci'], { cwd: flags }),
      await parity(['init', '--no-discover', '--baseline', address], { cwd: scratch() }),
    ];
    for (const run of runs) {
      assert.equal(run.code, 3, `${address}: ${run.all}`);
      assert.ok(!run.all.includes(secret), `the password is printed: ${run.all}`);
      assert.match(run.stderr, /error: (parity\.yaml: )?the baseline address `127\.0\.0\.1:9(\/v1)?` has no scheme\n\s+hint: start it with http:\/\/ or https:\/\//, address);
      assert.ok(!run.stderr.includes('http:////'));
    }
  }
  // Taken from a variable, the address is judged as it resolves.
  const fromVariable = scratch({ 'parity.yaml': 'version: 1\nenvironments:\n  baseline:\n    url: ${API_ADDRESS}\n  candidate:\n    url: http://127.0.0.1:9\nsources:\n  - requests: ./requests.yaml\n', 'requests.yaml': REQUESTS });
  const resolved = await parity(['validate'], { cwd: fromVariable, env: { API_ADDRESS: `deploy:${secret}@staging.example.test:8443` } });
  assert.equal(resolved.code, 3);
  assert.ok(!resolved.all.includes(secret));
  assert.match(resolved.stderr, /the baseline address `staging\.example\.test:8443` has no scheme/);
  // An address with a scheme and no host is refused in the same way.
  const noHost = await parity(['compare', '--dry-run', '--baseline', `http://deploy:${secret}@`, '--candidate', 'http://127.0.0.1:9', '--requests', 'requests.yaml'], { cwd: scratch({ 'requests.yaml': REQUESTS }) });
  assert.equal(noHost.code, 3);
  assert.ok(!noHost.all.includes(secret), noHost.all);
  assert.match(noHost.stderr, /the baseline address `http:\/\/` is not a valid URL/);

  // An address that is in order and carries a password: `init` writes it where it was told
  // to, and what it prints names the host only.
  const dir = scratch();
  const init = await parity(['init', '--no-discover', '--baseline', `http://deploy:${secret}@127.0.0.1:9`, '--candidate', `http://127.0.0.1:9/?api_key=${secret}`], { cwd: dir });
  assert.equal(init.code, 0, init.all);
  assert.ok(!init.all.includes(secret), init.all);
  assert.match(init.stdout, /Start both versions of your API \(http:\/\/127\.0\.0\.1:9 and http:\/\/127\.0\.0\.1:9\/\)/);
  // Asked for its description, a baseline that does not answer is named without them too.
  const closed = await notYetRunning();
  const asked = await parity(['init', '--baseline', closed.url.replace('http://', `http://deploy:${secret}@`), '--candidate', closed.url], { cwd: scratch() });
  assert.equal(asked.code, 0, asked.all);
  assert.ok(!asked.all.includes(secret), asked.all);
  assert.match(asked.stdout, new RegExp(`${closed.url} did not answer`));
});

// ───────────────────────────── F95: a variable Parity has to read itself ─────────────────────────────

// F95, found by its review: a value that names a file, selects scenarios or sets a rule is
// read by every command. Without it the error is the variable, by name and place.
test('F95: a variable Parity has to read to load the configuration is an error that names it, in every command', async () => {
  const api = await itemsApi();
  const head = `version: 1\nenvironments:\n  baseline:\n    url: ${api.url}\n    auth:\n      bearer: \${API_TOKEN}\n  candidate:\n    url: ${api.url}\n`;
  const cases = [
    ['a description in a directory named by a variable', `${head}sources:\n  - openapi: ./specs/\${API_VERSION}/openapi.yaml\n`, 'API_VERSION', 'sources\\[0\\]\\.openapi', { API_VERSION: 'v1' }],
    ['a description named by a variable', `${head}sources:\n  - openapi: \${SPEC}\n`, 'SPEC', 'sources\\[0\\]\\.openapi', { SPEC: './specs/v1/openapi.yaml' }],
    ['a requests file named by a variable', `${head}sources:\n  - requests: \${REQUESTS_FILE}\n`, 'REQUESTS_FILE', 'sources\\[0\\]\\.requests', { REQUESTS_FILE: './requests.yaml' }],
    ['a pattern that selects operations', `${head}sources:\n  - openapi: ./specs/v1/openapi.yaml\n    include: ["\${PATTERN}"]\n`, 'PATTERN', 'sources\\[0\\]\\.include\\[0\\]', { PATTERN: 'GET /items' }],
  ];
  for (const [title, config, variable, place, value] of cases) {
    const dir = scratch({ 'parity.yaml': config, 'specs/v1/openapi.yaml': OPENAPI, 'requests.yaml': REQUESTS });
    for (const args of [['validate'], ['propose'], ['compare', '--dry-run'], ['compare'], ['rules']]) {
      const run = await parity(args, { cwd: dir });
      assert.equal(run.code, 3, `${title}, parity ${args.join(' ')}: ${run.all}`);
      // The variable Parity has to read is named with its place. The credential, which only a
      // run uses, is not what stops a command that sends nothing.
      assert.match(run.stderr, new RegExp(`^error: parity\\.yaml: environment variable not set: ${variable}, used at ${place}${args[0] === 'compare' && args.length === 1 ? '' : '\\n'}`), `${title}, parity ${args.join(' ')}: ${run.stderr}`);
      assert.match(run.stderr, /hint: export the variable, or give it a default with \$\{NAME:-default\}/);
      assert.ok(!/cannot read|Is a directory|No such file/.test(run.all), `${title}: ${run.all}`);
    }
    // With the variable, and still without the credential, a command that sends nothing goes on.
    const validated = await parity(['validate', '--json'], { cwd: dir, env: value });
    assert.equal(validated.code, 0, `${title}: ${validated.all}`);
    assert.equal(JSON.parse(validated.stdout).scenarios, 1, title);
    assert.deepEqual(JSON.parse(validated.stdout).unset_variables.map((v) => v.name), ['API_TOKEN'], title);
  }
  assert.equal(api.log.length, 0, 'none of this sent a request');
});

// F95, found by its review: a reference is found in the value the file gives, however it is written.
test('F95: a credential written with a YAML escape, in quotes or folded over two lines is done without just the same', async () => {
  const api = await itemsApi();
  const forms = {
    'a YAML escape': '    auth:\n      bearer: "\\x24{API_TOKEN}"\n',
    'a folded scalar': '    headers:\n      x-token: >-\n        ${API_TOKEN\n        }\n',
    'single quotes': "    auth:\n      bearer: '${API_TOKEN}'\n",
    'a mapping on one line': '    auth: { basic: { username: admin, password: "${API_TOKEN}" } }\n',
  };
  // The configuration `init` writes with a credential and nothing to compare from yet: its
  // `sources:` holds only comments. Read without the variable, it is still that configuration.
  const bare = scratch();
  assert.equal((await parity(['init', '--no-discover', '--bearer-env', 'API_TOKEN', '--baseline', api.url, '--candidate', api.url], { cwd: bare, env: { API_TOKEN: 'tok-1234567890abcdef' } })).code, 0);
  const checked = await parity(['validate', '--json'], { cwd: bare });
  assert.equal(checked.code, 0, checked.all);
  assert.deepEqual(JSON.parse(checked.stdout).unset_variables.map((v) => v.name), ['API_TOKEN']);
  assert.equal(JSON.parse(checked.stdout).sources.length, 0);

  for (const [title, auth] of Object.entries(forms)) {
    const dir = scratch({ 'parity.yaml': `version: 1   # mine\nenvironments:\n  baseline:\n    url: ${api.url}\n${auth}  candidate:\n    url: ${api.url}\nsources:\n  - requests: ./requests.yaml\n`, 'requests.yaml': REQUESTS });
    const before = api.log.length;
    for (const args of [['validate'], ['compare', '--dry-run', '-o', 'plan.json'], ['propose'], ['rules']]) {
      const run = await parity(args, { cwd: dir });
      assert.equal(run.code, 0, `${title}, parity ${args.join(' ')}: ${run.all}`);
    }
    assert.match((await parity(['validate'], { cwd: dir })).stderr, /warning: environment variable not set: API_TOKEN, which the baseline environment needs/, title);
    const stopped = await parity(['compare'], { cwd: dir });
    assert.equal(stopped.code, 3, title);
    assert.match(stopped.stderr, /error: parity\.yaml: environment variable not set: API_TOKEN, which the baseline environment needs/, title);
    assert.equal(api.log.length, before, `${title}: nothing was sent`);
    // A mistake elsewhere in such a file is still reported at its own line.
    writeFileSync(path.join(dir, 'parity.yaml'), `${read(dir, 'parity.yaml')}polcy:\n  inconclusive: warn\n`);
    const mistaken = await parity(['validate'], { cwd: dir });
    assert.equal(mistaken.code, 3, title);
    assert.match(mistaken.stderr, new RegExp(`error: parity\\.yaml:${read(dir, 'parity.yaml').split('\n').length - 2}:1: unknown field \`polcy\``), `${title}: ${mistaken.stderr}`);
  }
});

// F95, found by its review: the address of an environment is where its requests go. A command
// that plans requests needs it; one that only checks the configuration does not.
test('F95: an address taken from an unset variable stops a dry run by name, not as a missing address, and a flag stands in for it', async () => {
  const api = await itemsApi();
  const dir = scratch({ 'parity.yaml': `version: 1\nenvironments:\n  baseline:\n    url: \${BASELINE_URL}\n  candidate:\n    url: ${api.url}\nsources:\n  - requests: ./requests.yaml\n`, 'requests.yaml': REQUESTS });
  const validated = await parity(['validate'], { cwd: dir });
  assert.equal(validated.code, 0, validated.all);
  assert.match(validated.stderr, /warning: environment variable not set: BASELINE_URL, which the baseline environment needs \(url\)/);
  assert.ok(!/no URL configured/.test(validated.all), 'an address taken from a variable is configured');
  for (const args of [['compare', '--dry-run'], ['compare', '--dry-run', '-q'], ['compare']]) {
    const run = await parity(args, { cwd: dir });
    assert.equal(run.code, 3, run.all);
    assert.match(run.stderr, /^error: parity\.yaml: environment variable not set: BASELINE_URL, which the baseline environment needs \(url\)\n\s+hint: export the variable, give it a default with \$\{NAME:-default\}, or pass the address with --baseline or --candidate/);
    assert.ok(!/no URL configured/.test(run.all), run.all);
  }
  assert.equal(api.log.length, 0);
  // Given on the command line, the address needs no variable: the plan is made, and the comparison runs.
  assert.equal((await parity(['compare', '--dry-run', '--baseline', api.url, '-o', 'plan.json'], { cwd: dir })).code, 0);
  const compared = await parity(['compare', '--baseline', api.url], { cwd: dir });
  assert.equal(compared.code, 0, compared.all);
  assert.equal(readReport(dir).summary.unchanged, 1);
  // And set, it is used.
  assert.equal((await parity(['compare'], { cwd: dir, env: { BASELINE_URL: api.url } })).code, 0);
});

// ───────────────────────────── an address is whole, or it is not known yet ─────────────────────────────

// F95 and principle G, found by the second review: an address with one of its parts taken from
// a variable that is not set is not the address that is left when the part is taken out.
test('F95: an address partly written with an unset variable is not known yet: the variable is named, what is left of the address is never judged or printed, and a flag stands in for it', async () => {
  const api = await itemsApi();
  const port = new URL(api.url).port;
  const secret = 'hunter2Zq9hunter2Zq9';
  const shapes = [
    // [the address as written, the variable that is not set, what is set]
    ['http://${API_HOST}:8080', 'API_HOST', {}],
    ['http://${API_HOST}', 'API_HOST', {}],
    ['${SCHEME}://127.0.0.1:9', 'SCHEME', {}],
    ['https://deploy:${API_PASSWORD}@${API_HOST}', 'API_HOST', { API_PASSWORD: secret }],
    ['https://${API_USER}@${API_HOST}/v1?key=${API_PASSWORD}', 'API_HOST', { API_USER: 'deploy', API_PASSWORD: secret }],
    // With the gap in them these two would still read as addresses: of somewhere else.
    ['http://127.0.0.1:${API_PORT}', 'API_PORT', {}],
    ['https://${PR}.preview.example.test', 'PR', {}],
  ];
  for (const [address, variable, env] of shapes) {
    const dir = scratch({ 'parity.yaml': `version: 1\nenvironments:\n  baseline:\n    url: ${address}\n  candidate:\n    url: ${api.url}\nsources:\n  - requests: ./requests.yaml\n`, 'requests.yaml': REQUESTS });
    const sent = api.log.length;
    const named = `environment variable not set: ${variable}, which the baseline environment needs \\(url\\)`;
    const runs = {};
    for (const args of [['validate'], ['validate', '--json'], ['rules'], ['propose'], ['compare', '--dry-run'], ['compare'], ['compare', '--ci']]) {
      const run = await parity(args, { cwd: dir, env });
      runs[args.join(' ')] = run;
      assert.ok(!run.all.includes(secret), `${address}, parity ${args.join(' ')}: the value of a variable that is set is printed: ${run.all}`);
      assert.ok(!/is not a valid URL|empty host|relative URL|has no scheme|no URL configured/.test(run.all), `${address}, parity ${args.join(' ')}: ${run.all}`);
    }
    // A command that sends nothing goes on without the address, and `validate` says what the comparison will need.
    for (const command of ['validate', 'validate --json', 'rules', 'propose']) assert.equal(runs[command].code, 0, `${address}, parity ${command}: ${runs[command].all}`);
    assert.match(runs.validate.stderr, new RegExp(`warning: ${named}\\. \`parity compare\` stops until it is set`), address);
    assert.deepEqual(JSON.parse(runs['validate --json'].stdout).unset_variables, [{ name: variable, used_by: ['environments.baseline.url'] }], address);
    // A command that says or uses where requests go stops, naming the variable and the ways out.
    for (const command of ['compare --dry-run', 'compare', 'compare --ci']) {
      assert.equal(runs[command].code, 3, `${address}, parity ${command}: ${runs[command].all}`);
      assert.match(runs[command].stderr, new RegExp(`^error: parity\\.yaml: ${named}\\n\\s+hint: export the variable, give it a default with \\$\\{NAME:-default\\}, or pass the address with --baseline or --candidate`), `${address}, parity ${command}`);
    }
    assert.equal(api.log.length, sent, `${address}: nothing was sent`);
    // Given on the command line, the address needs no variable: the plan is made and the comparison runs.
    const planned = await parity(['compare', '--dry-run', '--baseline', api.url, '-o', 'plan.json'], { cwd: dir, env });
    assert.equal(planned.code, 0, `${address}: ${planned.all}`);
    const compared = await parity(['compare', '--baseline', api.url], { cwd: dir, env });
    assert.equal(compared.code, 0, `${address}: ${compared.all}`);
    assert.equal(readReport(dir).summary.unchanged, 1, address);
    assert.ok(api.log.length > sent);
    assert.ok(!planned.all.includes(secret) && !compared.all.includes(secret) && !read(dir, '.parity/report.json').includes(secret), address);
    // Written again from the template, the address stays as it is written, and nothing is asked of what is left of it.
    const forced = await parity(['init', '--force'], { cwd: dir, env });
    assert.equal(forced.code, 0, `${address}: ${forced.all}`);
    assert.ok(!forced.all.includes(secret), forced.all);
    assert.match(forced.stdout, /which is not set: the baseline was not asked for its API description/, address);
    assert.ok(read(dir, 'parity.yaml').includes(`url: ${address}\n`) || read(dir, 'parity.yaml').includes(`url: ${JSON.stringify(address)}\n`), read(dir, 'parity.yaml'));
  }
  // With the variable set the address is whole, and is used.
  const whole = scratch({ 'parity.yaml': `version: 1\nenvironments:\n  baseline:\n    url: http://\${API_HOST}:${port}\n  candidate:\n    url: ${api.url}\nsources:\n  - requests: ./requests.yaml\n`, 'requests.yaml': REQUESTS });
  assert.equal((await parity(['compare'], { cwd: whole })).code, 3);
  const asked = api.log.length;
  const set = await parity(['compare'], { cwd: whole, env: { API_HOST: '127.0.0.1' } });
  assert.equal(set.code, 0, set.all);
  assert.equal(readReport(whole).summary.unchanged, 1);
  assert.ok(api.log.length > asked, 'the address the variable completes is the one that was asked');
  // A mistake in an address that is whole is still a mistake, in every command.
  const wrong = scratch({ 'parity.yaml': `version: 1\nenvironments:\n  baseline:\n    url: "\${API_HOST:-127.0.0.1}:${port}"\n    auth:\n      bearer: \${API_TOKEN}\n  candidate:\n    url: ${api.url}\nsources:\n  - requests: ./requests.yaml\n`, 'requests.yaml': REQUESTS });
  for (const args of [['validate'], ['rules'], ['compare', '--dry-run']]) {
    const run = await parity(args, { cwd: wrong });
    assert.equal(run.code, 3, run.all);
    assert.match(run.stderr, new RegExp(`^error: parity\\.yaml: the baseline address \`127\\.0\\.0\\.1:${port}\` has no scheme`));
  }
});

// Principle G, found by the second review: the check that names an address without its
// credentials let any address with a `${` in it through, to words that repeat it whole.
test('G: a `${` that is left in an address is part of the address: it is judged and named like any other, without its credentials', async () => {
  const secret = 'hunter2Zq9hunter2Zq9';
  // In the file: a part from a variable that is set, and an escaped `$${` further on.
  const inFile = scratch({ 'parity.yaml': 'version: 1\nenvironments:\n  baseline:\n    url: "${API_USER}@127.0.0.1:9/$${x}"\n  candidate:\n    url: http://127.0.0.1:9\nsources:\n  - requests: ./requests.yaml\n', 'requests.yaml': REQUESTS });
  for (const args of [['validate'], ['rules'], ['propose'], ['compare', '--dry-run'], ['compare', '--ci']]) {
    const run = await parity(args, { cwd: inFile, env: { API_USER: secret } });
    assert.equal(run.code, 3, `parity ${args.join(' ')}: ${run.all}`);
    assert.ok(!run.all.includes(secret), `parity ${args.join(' ')}: ${run.all}`);
    assert.match(run.stderr, /^error: parity\.yaml: the baseline address `127\.0\.0\.1:9\/\$\{x\}` has no scheme\n\s+hint: start it with http:\/\/ or https:\/\//, `parity ${args.join(' ')}`);
  }
  // On the command line, where nothing is a variable.
  const flags = scratch({ 'requests.yaml': REQUESTS });
  for (const args of [['validate'], ['compare', '--dry-run'], ['compare', '--ci']]) {
    const run = await parity([...args, '--baseline', `${secret}@127.0.0.1:9/\${x}`, '--candidate', 'http://127.0.0.1:9', '--requests', 'requests.yaml'], { cwd: flags });
    assert.equal(run.code, 3, `parity ${args.join(' ')}: ${run.all}`);
    assert.ok(!run.all.includes(secret), `parity ${args.join(' ')}: ${run.all}`);
    assert.match(run.stderr, /^error: the baseline address `127\.0\.0\.1:9\/\$\{x\}` has no scheme/, `parity ${args.join(' ')}`);
  }
  // An address in order that has one in its path is an address.
  assert.equal((await parity(['validate', '--baseline', 'http://127.0.0.1:9/${x}', '--candidate', 'http://127.0.0.1:9', '--requests', 'requests.yaml'], { cwd: flags })).code, 0);

  // `init` writes an address as it is given and judges it as it resolves, before it writes anything.
  const fresh = scratch();
  const refused = await parity(['init', '--no-discover', '--baseline', `\${PARITY_E2E_SURELY_UNSET_USER:-deploy}:${secret}@127.0.0.1:9`], { cwd: fresh });
  assert.equal(refused.code, 3, refused.all);
  assert.ok(!refused.all.includes(secret), refused.all);
  assert.match(refused.stderr, /^error: the baseline address `127\.0\.0\.1:9` has no scheme/);
  assert.deepEqual(readdirSync(fresh), [], 'nothing was written with an address that cannot be used');
  // Given as a variable, the address is written as the variable and asked as it resolves.
  const api = await serve((p) => (p === '/openapi.json' ? description(['/items']) : p === '/items' ? { items: [] } : undefined));
  const byName = scratch();
  const asked = await parity(['init', '--baseline', '${BASE_A}', '--candidate', '${BASE_B}'], { cwd: byName, env: { BASE_A: api.url } });
  assert.equal(asked.code, 0, asked.all);
  assert.match(asked.stdout, new RegExp(`Found the OpenAPI description at ${api.url}/openapi\\.json \\(1 operation\\)`));
  assert.ok(read(byName, 'parity.yaml').includes('url: ${BASE_A}\n') && read(byName, 'parity.yaml').includes('url: ${BASE_B}\n'), read(byName, 'parity.yaml'));
  // Not set, it is not asked, and the text of the reference is not taken for an address.
  const unset = scratch();
  const notAsked = await parity(['init', '--baseline', '${BASE_A}', '--candidate', '${BASE_B}'], { cwd: unset });
  assert.equal(notAsked.code, 0, notAsked.all);
  assert.match(notAsked.stdout, /The baseline address is \$\{BASE_A\}, which is not set: the baseline was not asked for its API description\./);
  assert.ok(!/is not a URL|relative URL/.test(notAsked.all), notAsked.all);
  // The same when a configuration is there already.
  const again = await parity(['init', '--baseline', '${BASE_A}'], { cwd: unset });
  assert.equal(again.code, 3, again.all);
  assert.match(again.stderr, /^error: --baseline takes the address from a variable that is not set \(\$\{BASE_A\}\)\n\s+hint: set the variable, or pass the address itself/);
});

// E13, found by the second review: the check for a missing scheme refused what a URL parser
// reads as an http address, and told the person to write `http://http:/host`.
test('E13: an address that says http without the slashes is the address it always was; the hint never puts a scheme before a scheme', async () => {
  const api = await itemsApi();
  const dir = scratch({ 'requests.yaml': REQUESTS });
  for (const form of [api.url.replace('http://', 'http:/'), api.url.replace('http://', 'http:'), api.url.replace('http://', 'HTTP:/')]) {
    const validated = await parity(['validate', '--baseline', form, '--candidate', api.url, '--requests', 'requests.yaml'], { cwd: dir });
    assert.equal(validated.code, 0, `${form}: ${validated.all}`);
    const sent = api.log.length;
    const compared = await parity(['compare', '--baseline', form, '--candidate', api.url, '--requests', 'requests.yaml'], { cwd: dir });
    assert.equal(compared.code, 0, `${form}: ${compared.all}`);
    assert.ok(api.log.length >= sent + 2, `${form}: both environments were asked`);
    // Written in the file, the same.
    const written = scratch({ 'parity.yaml': `version: 1\nenvironments:\n  baseline:\n    url: "${form}"\n  candidate:\n    url: ${api.url}\nsources:\n  - requests: ./requests.yaml\n`, 'requests.yaml': REQUESTS });
    assert.equal((await parity(['validate'], { cwd: written })).code, 0, form);
  }
  // A scheme with nothing after it has a scheme, and is refused for what it lacks.
  const empty = await parity(['validate', '--baseline', 'http:', '--candidate', api.url, '--requests', 'requests.yaml'], { cwd: dir });
  assert.equal(empty.code, 3, empty.all);
  assert.match(empty.stderr, /^error: the baseline address `http:` is not a valid URL/);
  assert.ok(!/has no scheme|http:\/\/http/.test(empty.stderr), empty.stderr);
  // A host and a port are still not a scheme and an address.
  const bare = await parity(['validate', '--baseline', `localhost:${new URL(api.url).port}`, '--candidate', api.url, '--requests', 'requests.yaml'], { cwd: dir });
  assert.equal(bare.code, 3);
  assert.match(bare.stderr, /the baseline address `localhost:\d+` has no scheme\n\s+hint: write it as http:\/\/localhost:\d+ /);
});

// F79 (d), found by the second review: `--force` writes a configuration again with the
// addresses it has. One that names none was given the usual local ones, and whatever answered
// there was asked for a description, with the project's credential when one was named.
test('F79: init --force on a configuration that names no address does not give it the usual local ones, and asks nothing of them', async () => {
  const api = await itemsApi();
  const config = 'version: 1\nsources:\n  - requests: ./requests.yaml\n';
  const dir = scratch({ 'parity.yaml': config, 'requests.yaml': REQUESTS });
  const untouched = (where, text) => {
    assert.equal(read(where, 'parity.yaml'), text, 'the configuration is as it was');
    assert.deepEqual(readdirSync(where).sort(), ['parity.yaml', 'requests.yaml'], 'nothing was written or kept beside it');
  };
  // Without asking anybody: the file is not written again with addresses the project never named.
  const forced = await parity(['init', '--force', '--no-discover'], { cwd: dir });
  assert.equal(forced.code, 3, forced.all);
  assert.match(forced.stderr, /^error: \.\/parity\.yaml names no baseline or candidate address, so there is none to write it again with\n\s+hint: pass --baseline URL and --candidate URL: the usual local addresses are for a new project/);
  untouched(dir, config);
  // With a credential it stops before anything is asked: the token goes nowhere.
  const withToken = await parity(['init', '--force', '--bearer-env', 'API_TOKEN'], { cwd: dir, env: { API_TOKEN: 'disc-token-0123456789abcdef' } });
  assert.equal(withToken.code, 3, withToken.all);
  assert.match(withToken.stderr, /names no baseline or candidate address/);
  assert.ok(!/localhost/.test(withToken.stdout), withToken.all);
  untouched(dir, config);
  // One address named: the other is the one to pass.
  const half = `version: 1\nenvironments:\n  baseline:\n    url: ${api.url}\nsources:\n  - requests: ./requests.yaml\n`;
  const one = scratch({ 'parity.yaml': half, 'requests.yaml': REQUESTS });
  const missing = await parity(['init', '--force', '--no-discover'], { cwd: one });
  assert.equal(missing.code, 3, missing.all);
  assert.match(missing.stderr, /^error: \.\/parity\.yaml names no candidate address, so there is none to write it again with\n\s+hint: pass --candidate URL: /);
  untouched(one, half);
  // Passed, it is written, beside the one the project had.
  const given = await parity(['init', '--force', '--no-discover', '--candidate', api.url], { cwd: one });
  assert.equal(given.code, 0, given.all);
  assert.equal(read(one, 'parity.yaml').split(`url: ${api.url}\n`).length - 1, 2, read(one, 'parity.yaml'));
  assert.ok(!read(one, 'parity.yaml').includes('localhost:808'));
  assert.equal(read(one, 'parity.yaml.bak'), half);
  // A project that has no configuration yet is a new one: it is given the usual addresses, as before.
  const fresh = scratch();
  assert.equal((await parity(['init', '--no-discover'], { cwd: fresh })).code, 0);
  assert.ok(read(fresh, 'parity.yaml').includes('url: http://localhost:8080\n') && read(fresh, 'parity.yaml').includes('url: http://localhost:8081\n'));
});

// F44, found by the reviews: a source was compared with what is listed as the two are
// written, so a file listed under another name for it was added a second time and the
// configuration stopped loading; and an import that could not be listed never said that the
// configuration does not load.
test('F44: a file the configuration already reads under another name is not listed twice; an import that cannot be listed says when the configuration does not load', async () => {
  const api = await itemsApi();
  const head = `version: 1\nenvironments:\n  baseline:\n    url: ${api.url}\n  candidate:\n    url: ${api.url}\n`;
  const calls = `curl ${api.url}/items\n`;
  const names = (dir) => ({
    'its full path': path.join(dir, 'tests/parity/requests/calls.yaml'),
    'a path through ..': 'tests/parity/../parity/requests/calls.yaml',
    'a variable with a default': '${REQUESTS_DIR:-./tests/parity/requests}/calls.yaml',
  });
  for (const title of Object.keys(names('.'))) {
    const dir = scratch({ 'calls.sh': calls });
    // The import as it is made before there is a configuration.
    assert.equal((await parity(['import', 'calls.sh'], { cwd: dir })).code, 0);
    const config = `${head}sources:\n  - requests: ${names(dir)[title]}\n`;
    writeFileSync(path.join(dir, 'parity.yaml'), config);
    assert.equal(JSON.parse((await parity(['validate', '--json'], { cwd: dir })).stdout).scenarios, 1, title);
    const again = await parity(['import', 'calls.sh'], { cwd: dir });
    assert.equal(again.code, 0, `${title}: ${again.all}`);
    assert.match(again.stdout, /parity\.yaml\s+already reads \.\/tests\/parity\/requests\/calls\.yaml/, title);
    assert.equal(read(dir, 'parity.yaml'), config, `${title}: the file is as it was`);
    assert.equal(JSON.parse((await parity(['validate', '--json'], { cwd: dir })).stdout).scenarios, 1, `${title}: the configuration still loads, with the file read once`);
  }

  // A workflows directory named by a variable, in a configuration that does not load yet:
  // the requests are still kept out of the directory the variable names.
  const mistaken = scratch({ 'tests/parity/flow.yaml': WORKFLOW, 'calls.sh': calls, 'parity.yaml': `${head}sources:\n  - workflows: \${FLOWS}\npolcy:\n  inconclusive: warn\n` });
  const placed = await parity(['import', 'calls.sh'], { cwd: mistaken, env: { FLOWS: './tests/parity/' } });
  assert.equal(placed.code, 3, placed.all);
  assert.match(placed.stdout, /\+ tests\/requests\/calls\.yaml/);
  assert.ok(!existsSync(path.join(mistaken, 'tests/parity/requests/calls.yaml')));
  writeFileSync(path.join(mistaken, 'parity.yaml'), read(mistaken, 'parity.yaml').replace('polcy:\n  inconclusive: warn\n', ''));
  const mended = await parity(['validate', '--json'], { cwd: mistaken, env: { FLOWS: './tests/parity/' } });
  assert.equal(mended.code, 0, mended.all);
  assert.equal(JSON.parse(mended.stdout).scenarios, 2, 'mending the mistake is all that was left');

  // Where the file cannot be added to and does not load either, both are said, and it is not a success.
  for (const [title, sources, why] of [['a null', 'sources: ~\n', /sources: invalid type/], ['not YAML', 'sources: [\n', /parity\.yaml/]]) {
    const dir = scratch({ 'parity.yaml': `${head}${sources}`, 'calls.sh': calls });
    const unlisted = await parity(['import', 'calls.sh'], { cwd: dir });
    assert.equal(unlisted.code, 3, `${title}: ${unlisted.all}`);
    assert.match(unlisted.stdout, /parity\.yaml was not changed: .*Add under `sources:`\n\s+- requests: \.\/tests\/parity\/requests\/calls\.yaml/, title);
    assert.match(unlisted.stderr, /^error: the import is in place and not listed, and the configuration does not load as it is: /, title);
    assert.match(unlisted.stderr, why, title);
    assert.equal(read(dir, 'parity.yaml'), `${head}${sources}`, `${title}: the file is exactly as it was`);
    assert.ok(existsSync(path.join(dir, 'tests/parity/requests/calls.yaml')), 'the scenario file itself was written');
  }
});

// F93 (c), found by the first review: with -q nothing said that the report on disk is not
// this run's, and a command that reads the default report next shows another run's result.
test('F93: asked for the outcome only, a run that compared nothing still says that the report on disk is an earlier run\'s', async () => {
  const { config } = await changing();
  const dir = scratch({ 'parity.yaml': config, 'requests.yaml': REQUESTS });
  // Where there is no report yet, this run's is written, and there is nothing more to say.
  const first = await parity(['compare', '--filter', 'no-such-scenario', '-q'], { cwd: dir });
  assert.equal(first.code, 4, first.all);
  assert.match(first.stdout, /^\s+✗ Nothing was compared\n$/);
  assert.equal(first.stderr, '');
  assert.equal(readReport(dir).scenarios.length, 0);

  assert.equal((await parity(['compare', '-q'], { cwd: dir })).code, 1);
  const report = read(dir, '.parity/report.json');
  const nothing = await parity(['compare', '--filter', 'no-such-scenario', '-q'], { cwd: dir });
  assert.equal(nothing.code, 4, nothing.all);
  assert.equal(nothing.stdout, first.stdout, 'the outcome line is the one line on standard output');
  assert.equal(nothing.stderr, 'warning: report not written: .parity/report.json holds the report of the last run and was left as it is (--output FILE writes this one)\n');
  assert.equal(read(dir, '.parity/report.json'), report, 'the report of the last run that compared something is kept');
  // Told where to write, it writes there and has nothing to add.
  const told = await parity(['compare', '--filter', 'no-such-scenario', '-q', '-o', 'empty.json'], { cwd: dir });
  assert.equal(told.code, 4);
  assert.equal(told.stderr, '');
  assert.equal(readReport(dir, 'empty.json').scenarios.length, 0);
  // A plan was asked for as a plan: one line, as before.
  const dry = await parity(['compare', '--dry-run', '-q'], { cwd: dir });
  assert.equal(dry.code, 0, dry.all);
  assert.equal(dry.stderr, '');
  assert.equal(read(dir, '.parity/report.json'), report);
});
