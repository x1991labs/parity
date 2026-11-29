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

