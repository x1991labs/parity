/**
 * End to end, locally: the REAL `parity-executor` binary, built from the crate
 * as it is, polls this application's control-plane routes over HTTP, runs a
 * job against two local stub servers, and the result lands in the database
 * with the ledger settled.
 *
 * What is real: the executor process (`serve` and the `run-job` process it
 * starts), the engine inside it, its signature checks, its sealed-box opening,
 * its egress guard, the HTTP between it and the routes, the route handlers,
 * PostgreSQL (when PARITY_TEST_DATABASE_URL is set) and the ledger.
 *
 * What is not: the routes are served by a small HTTP server in this process
 * that hands each request to the route handlers, not by `next start` or a
 * Worker; the two APIs are stubs on loopback; and the executor is a
 * `test-hooks` build, the same kind its own test-suite uses, because only
 * such a build may treat a loopback address as public
 * (PARITY_EXECUTOR_TEST_RESOLVE / PARITY_EXECUTOR_TEST_PUBLIC) and trust a
 * test root certificate (PARITY_EXECUTOR_TEST_ROOT_CA). A production build
 * refuses loopback and trusts only the public roots, by design.
 *
 * The two APIs speak TLS: plain http is not a managed-execution destination,
 * so the control plane would not admit a run to an http origin. The
 * certificates are made here with the `openssl` command for each run of this
 * file (a throwaway root and one leaf for the two names); no key is stored in
 * the repository. Without `openssl` these tests are SKIPPED and say so.
 *
 * Needs the binary:
 *   cargo build -p parity-executor --features test-hooks
 * or MANAGED_E2E_EXECUTOR_BIN (not a PARITY_ name: the test harness clears those
 * before anything else runs). Without a binary these tests are SKIPPED and say
 * so; they are not counted as passing.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'vitest';
import { query } from '../src/server/db.ts';
import { b64, cancelPayload, credentialsPlaintext, jobPayload, randomHex, seal, signEnvelope } from '../src/server/managed/wire.ts';
import { heldOpen, spentInPeriod, periodOf } from '../src/server/usage-ledger.ts';
import { actor, call, createProject, resetDb, setPlan, shutdown, type Actor } from './helpers.ts';
import { EXECUTOR_ID, challenge, check, enableManaged, newKeys, probeRows, runRow, verified, type TestKeys } from './managed-helpers.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const BIN = process.env.MANAGED_E2E_EXECUTOR_BIN ?? path.join(ROOT, 'target/debug/parity-executor');
const VECTORS_BIN = process.env.MANAGED_E2E_VECTORS_BIN ?? path.join(ROOT, 'target/vectors/debug/parity-executor-vectors');

/** A build that can reach loopback says so in its self-check (and fails it: such a build must never be deployed). */
function testHooksBuild(): boolean {
  if (!existsSync(BIN)) return false;
  const check = spawnSync(BIN, ['self-check'], { env: {} as NodeJS.ProcessEnv, encoding: 'utf8' });
  return /test-hooks: COMPILED IN/.test(check.stdout ?? '');
}
const HAVE_EXECUTOR = testHooksBuild();
if (!HAVE_EXECUTOR) {
  console.warn(`[managed-e2e] SKIPPED: no test-hooks build of parity-executor at ${BIN}. Build it with: cargo build -p parity-executor --features test-hooks`);
}

const BASE_HOST = 'api.acme-shop.com';
const CAND_HOST = 'staging.acme-shop.com';

interface TestTls {
  key: Buffer;
  cert: Buffer;
  /** The throwaway root, DER: what the test-hooks executor is told to trust (and nothing else). */
  rootFile: string;
  dir: string;
}

/** A throwaway root and a leaf for the two stub names, made with `openssl`. Null when that cannot be done. */
function makeTls(): TestTls | null {
  const dir = mkdtempSync(path.join(tmpdir(), 'parity-e2e-tls-'));
  const openssl = (...args: string[]): boolean => spawnSync('openssl', args, { cwd: dir, encoding: 'utf8' }).status === 0;
  const key = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
  writeFileSync(path.join(dir, 'leaf.ext'), `subjectAltName=DNS:${BASE_HOST},DNS:${CAND_HOST}\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n`);
  const made =
    openssl('req', '-x509', ...key, '-keyout', 'root.key', '-out', 'root.pem', '-days', '2', '-subj', '/CN=Parity e2e throwaway root', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign') &&
    openssl('req', '-new', ...key, '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', `/CN=${BASE_HOST}`) &&
    openssl('x509', '-req', '-in', 'leaf.csr', '-CA', 'root.pem', '-CAkey', 'root.key', '-CAcreateserial', '-out', 'leaf.pem', '-days', '2', '-extfile', 'leaf.ext') &&
    openssl('x509', '-in', 'root.pem', '-outform', 'DER', '-out', 'root.der');
  if (!made) {
    rmSync(dir, { recursive: true, force: true });
    return null;
  }
  return { key: readFileSync(path.join(dir, 'leaf.key')), cert: readFileSync(path.join(dir, 'leaf.pem')), rootFile: path.join(dir, 'root.der'), dir };
}
const TLS = HAVE_EXECUTOR ? makeTls() : null;
if (HAVE_EXECUTOR && !TLS) console.warn('[managed-e2e] SKIPPED: could not make test certificates (is the `openssl` command installed?).');
const BASE_TOKEN = 'tok_e2e_SECRET_baseline_7f3a';
const CAND_TOKEN = 'tok_e2e_SECRET_candidate_91bc';

interface Hit {
  method: string;
  path: string;
  host: string;
  authorization: string | null;
  userAgent: string | null;
}

interface Stub {
  server: Server;
  port: number;
  hits: Hit[];
}

/** A stub API over TLS. `respond` gets the path and returns the JSON body; `delayMs` slows every answer. */
function stub(respond: (path: string) => unknown, delayMs = 0): Promise<Stub> {
  const hits: Hit[] = [];
  const server = createTlsServer({ key: TLS!.key, cert: TLS!.cert }, (req, res) => {
    hits.push({ method: req.method ?? '', path: req.url ?? '', host: req.headers.host ?? '', authorization: req.headers.authorization ?? null, userAgent: req.headers['user-agent'] ?? null });
    const body = JSON.stringify(respond(req.url ?? ''));
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    }, delayMs);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as AddressInfo).port, hits })));
}

function readAll(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

interface ControlPlane {
  server: Server;
  url: string;
  /** Status of every answer, by path. */
  answers: { path: string; status: number }[];
  /** Stops listening and waits for every request still being handled (a held poll) to end. */
  close: () => Promise<void>;
}

/** Serves this application's real route handlers over HTTP on loopback. */
function controlPlane(): Promise<ControlPlane> {
  const answers: ControlPlane['answers'] = [];
  const inFlight = new Set<Promise<void>>();
  const server = createServer((req, res) => {
    // As on a real server: the handler can see that its client has gone.
    const connection = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) connection.abort();
    });
    const handling = (async () => {
      const body = await readAll(req);
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers[name] = value;
      try {
        const result = await call(req.method ?? 'GET', req.url ?? '/', { raw: new Uint8Array(body), headers, origin: null, signal: connection.signal });
        answers.push({ path: req.url ?? '', status: result.status });
        res.writeHead(result.status, { 'content-type': 'application/json' });
        res.end(result.text);
      } catch {
        answers.push({ path: req.url ?? '', status: 404 });
        res.writeHead(404);
        res.end();
      }
    })().finally(() => inFlight.delete(handling));
    inFlight.add(handling);
  });
  const close = async (): Promise<void> => {
    server.close();
    server.closeAllConnections();
    await Promise.allSettled([...inFlight]);
  };
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`, answers, close })));
}

interface Executor {
  child: ChildProcess;
  log: () => string;
  dir: string;
}

/** Starts `parity-executor serve` with an empty environment plus exactly these settings, as its own tests do. */
function startExecutor(keys: TestKeys, controlUrl: string, options: { dispatchPublic?: Uint8Array } = {}): Executor {
  const dir = mkdtempSync(path.join(tmpdir(), 'parity-e2e-'));
  const work = path.join(dir, 'work');
  mkdirSync(work);
  const write = (name: string, bytes: Uint8Array): string => {
    const file = path.join(dir, name);
    writeFileSync(file, b64(bytes), { mode: 0o600 });
    return file;
  };
  // An empty environment plus exactly these: nothing of this process's environment reaches the executor.
  const environment: Record<string, string> = {
      PARITY_EXECUTOR_ID: EXECUTOR_ID,
      PARITY_EXECUTOR_CONTROL_URL: controlUrl,
      PARITY_EXECUTOR_CONTROL_PUBLIC_KEYS_FILE: write('dispatch.pub', options.dispatchPublic ?? keys.dispatchPublic),
      PARITY_EXECUTOR_SEALING_KEY_FILE: write('sealing.key', keys.sealingSecret),
      PARITY_EXECUTOR_SIGNING_KEY_FILE: write('signing.key', keys.executorSeed),
      PARITY_EXECUTOR_WORK_DIR: work,
      PARITY_EXECUTOR_DENY_CIDRS: '203.0.114.7',
      PARITY_EXECUTOR_POLL_WAIT_S: '1',
      PARITY_EXECUTOR_CANCEL_GRACE_MS: '3000',
      // TEST BUILDS ONLY: the two names resolve to loopback, loopback counts as public, and the
      // only trusted root is the throwaway one made above.
      PARITY_EXECUTOR_TEST_RESOLVE: `${BASE_HOST}=127.0.0.1;${CAND_HOST}=127.0.0.1`,
      PARITY_EXECUTOR_TEST_PUBLIC: '127.0.0.1',
      PARITY_EXECUTOR_TEST_ROOT_CA: TLS!.rootFile,
  };
  const child: ChildProcess = spawn(BIN, ['serve'], { env: environment as NodeJS.ProcessEnv, stdio: ['ignore', 'ignore', 'pipe'] });
  let log = '';
  child.stderr!.on('data', (chunk: Buffer) => (log += chunk.toString('utf8')));
  return { child, log: () => log, dir };
}

async function until<T>(what: string, probe: () => Promise<T | null | undefined | false>, within = 30_000): Promise<T> {
  const deadline = Date.now() + within;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function planFor(base: Stub, cand: Stub, paths: string[], auth = true): { config: string } {
  const env = (label: string, host: string, port: number, token: string): string => `  ${label}:\n    url: https://${host}:${port}\n${auth ? `    auth:\n      bearer: \${${token}}\n` : ''}`;
  return {
    config:
      `version: 1\nenvironments:\n${env('baseline', BASE_HOST, base.port, 'BASELINE_TOKEN')}${env('candidate', CAND_HOST, cand.port, 'CANDIDATE_TOKEN')}` +
      // No replays, no identity reads and no credential preflight, so the requests sent are exactly the ones listed.
      // (The engine's preflight, on by default since the engine revision merged with this work, sends up to three
      // reads to each environment first; with it on, this plan's six requests are twelve.)
      `identity:\n  discover: 0\nexecution:\n  nondeterminism_check: "off"\n  preflight: false\n  concurrency: 1\nsources:\n  - requests:\n${paths.map((p, i) => `      - {name: request-${i}, path: ${p}}\n`).join('')}`,
  };
}

const KEYS = newKeys();
let closers: (() => void | Promise<void>)[] = [];

beforeEach(async () => {
  await resetDb();
  enableManaged(KEYS, { PARITY_MANAGED_POLL_INTERVAL_MS: '100' });
});
afterEach(async () => {
  // The executor first, then the control plane, which waits for the polls it was still holding:
  // nothing of one test is left running into the next.
  for (const close of closers.reverse()) await close();
  closers = [];
});
afterAll(async () => {
  if (TLS) rmSync(TLS.dir, { recursive: true, force: true });
  await shutdown();
});

interface World {
  admin: Actor;
  project: any;
  base: Stub;
  cand: Stub;
  control: ControlPlane;
  executor: Executor;
  baseline: string;
  candidate: string;
}

async function world(options: { delayMs?: number; candidateTotal?: number; dispatchPublic?: Uint8Array } = {}): Promise<World> {
  const admin = await actor();
  await setPlan(admin.orgId, 'pro');
  const project = await createProject(admin);
  const base = await stub((p) => (p.startsWith('/orders') ? { id: 1, total: 10, currency: 'EUR' } : { ok: true }), options.delayMs);
  const cand = await stub((p) => (p.startsWith('/orders') ? { id: 1, total: options.candidateTotal ?? 12, currency: 'EUR' } : { ok: true }), options.delayMs);
  const baseline = `https://${BASE_HOST}:${base.port}`;
  const candidate = `https://${CAND_HOST}:${cand.port}`;
  // The workspace proves control of both origins (DNS method, against the local zone).
  await verified(admin, baseline);
  await verified(admin, candidate);
  const control = await controlPlane();
  const executor = startExecutor(KEYS, control.url, { dispatchPublic: options.dispatchPublic });
  closers.push(
    () => void base.server.close(),
    () => void cand.server.close(),
    () => control.close(),
    () => {
      executor.child.kill('SIGKILL');
      rmSync(executor.dir, { recursive: true, force: true });
    },
  );
  // Its first poll: it is running, it is who it says it is, and its clock is ours.
  await until('the executor\'s first poll', async () => (await query('SELECT executor_id FROM parity.managed_executors')).length > 0);
  return { admin, project, base, cand, control, executor, baseline, candidate };
}

const runs = (w: World): string => `/api/orgs/${w.admin.orgId}/managed/runs`;
const finished = (id: string): Promise<any> => until(`run ${id} to finish`, async () => {
  const row = await runRow(id);
  return row.finished_at !== null ? row : null;
});

describe.skipIf(!HAVE_EXECUTOR || !TLS)('the real executor against the real control-plane routes', () => {
  test('a job is collected, verified, run against two servers, and the result is stored and settled', async () => {
    const w = await world();
    const admitted = await call('POST', runs(w), {
      cookie: w.admin.cookie,
      body: { project: w.project.id, baseline: w.baseline, candidate: w.candidate, plan: planFor(w.base, w.cand, ['/orders', '/health', '/status']), credentials: { BASELINE_TOKEN: BASE_TOKEN, CANDIDATE_TOKEN: CAND_TOKEN }, max_duration_s: 60 },
    });
    expect(admitted.status).toBe(201);
    const id = admitted.body.run.id as string;
    expect(admitted.body.cost).toMatchObject({ status: 'reserved', reserved_micro_usd: 60 * 50 });

    const row = await finished(id);
    // The executor accepted the job signed here, opened the box sealed here, and ran the engine.
    expect(row).toMatchObject({ status: 'completed', result_status: 'completed', fault: 'none', failure_class: 'none', report_status: 'stored', sealed_credentials: null });
    expect(row.runner_ms).toBeGreaterThan(0);
    expect(row.requests).toBe(6);

    // Each credential reached its own server and only that one, under the name the workspace verified.
    expect(w.base.hits.map((h) => h.path)).toEqual(['/orders', '/health', '/status']);
    expect(w.cand.hits.map((h) => h.path)).toEqual(['/orders', '/health', '/status']);
    expect(new Set(w.base.hits.map((h) => h.authorization))).toEqual(new Set([`Bearer ${BASE_TOKEN}`]));
    expect(new Set(w.cand.hits.map((h) => h.authorization))).toEqual(new Set([`Bearer ${CAND_TOKEN}`]));
    expect(w.base.hits.every((h) => h.host === `${BASE_HOST}:${w.base.port}` && h.method === 'GET')).toBe(true);
    expect(w.cand.hits.every((h) => h.host === `${CAND_HOST}:${w.cand.port}`)).toBe(true);
    expect(w.base.hits[0]!.userAgent).toMatch(/managed execution/);

    // The report is an ordinary stored run in the project: one difference, the other two unchanged.
    const stored = await call('GET', `/api/orgs/${w.admin.orgId}/runs/${row.run_id}`, { cookie: w.admin.cookie });
    expect(stored.status).toBe(200);
    expect(stored.body.run).toMatchObject({ verdict: 'fail', summary: { total: 3, changed: 1, unchanged: 2, errors: 0 } });
    expect(await query('SELECT project_id, token_id FROM parity.runs WHERE id = $1', [row.run_id])).toEqual([{ project_id: w.project.id, token_id: null }]);

    // The ledger: settled from the executor's runner time, rounded up to whole seconds; the hold is released.
    const read = await call('GET', `${runs(w)}/${id}`, { cookie: w.admin.cookie });
    const units = Math.ceil(row.metered_ms! / 1000);
    expect(units).toBeGreaterThanOrEqual(1);
    expect(row.metered_ms).toBeLessThanOrEqual(row.runner_ms!);
    expect(read.body.cost).toMatchObject({ status: 'settled', reserved_units: 60, billed_units: units, billable_micro_usd: units * 50, waived: null });
    expect(await heldOpen(w.admin.orgId, 'parity')).toBe(0);
    expect(await spentInPeriod(w.admin.orgId, 'parity', periodOf(Date.now()))).toBe(units * 50);
    expect((await query(`SELECT kind FROM x1991.usage_ledger WHERE org_id = $1 ORDER BY seq`, [w.admin.orgId])).map((r: any) => r.kind)).toEqual(['reservation', 'settlement']);
    expect(read.body.run.progress).toMatchObject({ total: 3 });

    // No credential anywhere on the way: not in the database, not in the executor's log, not in an API answer.
    const everything = JSON.stringify([await query('SELECT * FROM parity.managed_runs'), await query('SELECT * FROM parity.audit_log'), await query('SELECT * FROM parity.runs'), await query('SELECT * FROM parity.scenarios')]);
    for (const haystack of [everything, w.executor.log(), read.text, stored.text]) expect(haystack).not.toMatch(/tok_e2e_SECRET/);
    expect(w.executor.log()).toContain('"event":"run_finished"');
    expect(w.executor.log()).toContain('NOT A PRODUCTION BUILD');
    // Every request the executor made was accepted as authentic and fresh.
    expect(w.control.answers.length).toBeGreaterThan(2);
    expect(w.control.answers.filter((a) => a.status >= 400)).toEqual([]);
    expect(new Set(w.control.answers.map((a) => a.path))).toEqual(new Set(['/api/v1/executor/poll', '/api/v1/executor/progress', '/api/v1/executor/results']));
  }, 90_000);

  test('a cancellation signed here stops the real executor; the partial run is billed for the time it used', async () => {
    const w = await world({ delayMs: 250 });
    const paths = Array.from({ length: 40 }, (_, i) => `/item-${i}`);
    const admitted = await call('POST', runs(w), { cookie: w.admin.cookie, body: { project: w.project.id, baseline: w.baseline, candidate: w.candidate, plan: planFor(w.base, w.cand, paths, false), max_duration_s: 120 } });
    const id = admitted.body.run.id as string;
    await until('the run to start sending', async () => w.base.hits.length >= 2);
    expect((await call('POST', `${runs(w)}/${id}/cancel`, { cookie: w.admin.cookie })).body.run.status).toBe('dispatched');

    const row = await finished(id);
    expect(row).toMatchObject({ status: 'cancelled', result_status: 'cancelled', fault: 'none', failure_class: 'none', cancel_origin: 'customer' });
    expect(w.base.hits.length).toBeLessThan(40);
    const sent = w.base.hits.length + w.cand.hits.length;
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(w.base.hits.length + w.cand.hits.length).toBe(sent);
    const cost = (await call('GET', `${runs(w)}/${id}`, { cookie: w.admin.cookie })).body.cost;
    expect(cost).toMatchObject({ status: 'settled', waived: null });
    expect(cost.billed_units).toBeGreaterThanOrEqual(1);
    expect(cost.billed_units).toBeLessThan(120);
    expect(await heldOpen(w.admin.orgId, 'parity')).toBe(0);
    expect(w.executor.log()).toContain('"event":"cancel"');
  }, 90_000);

  test('an executor that does not trust this dispatch key rejects the job; the run fails as ours and nothing is sent or billed', async () => {
    const w = await world({ dispatchPublic: newKeys().dispatchPublic });
    const admitted = await call('POST', runs(w), { cookie: w.admin.cookie, body: { project: w.project.id, baseline: w.baseline, candidate: w.candidate, plan: planFor(w.base, w.cand, ['/orders'], false), max_duration_s: 30 } });
    const row = await finished(admitted.body.run.id);
    expect(row).toMatchObject({ status: 'failed', failure_class: 'platform', failure_reason: 'the executor rejected the dispatch (unknown_key); nothing was run' });
    expect(w.base.hits.length + w.cand.hits.length).toBe(0);
    expect((await call('GET', `${runs(w)}/${row.id}`, { cookie: w.admin.cookie })).body.cost).toMatchObject({ status: 'released', billable_micro_usd: 0 });
    expect(await heldOpen(w.admin.orgId, 'parity')).toBe(0);
  }, 90_000);

  test('a plan that names a host this workspace did not verify is refused by the executor: nothing is sent', async () => {
    const w = await world();
    // The signed list holds the two verified origins; the plan asks for a third name on the same port.
    const plan = { config: planFor(w.base, w.cand, ['/orders'], false).config.replace(`https://${CAND_HOST}:`, 'https://internal.acme-shop.com:') };
    const admitted = await call('POST', runs(w), { cookie: w.admin.cookie, body: { project: w.project.id, baseline: w.baseline, candidate: w.candidate, plan, max_duration_s: 30 } });
    const row = await finished(admitted.body.run.id);
    expect(row).toMatchObject({ status: 'refused', fault: 'job', refusal: 'not_authorised', failure_class: 'customer' });
    expect(w.base.hits.length + w.cand.hits.length).toBe(0);
    expect((await call('GET', `${runs(w)}/${row.id}`, { cookie: w.admin.cookie })).body.cost).toMatchObject({ billed_units: 0, billable_micro_usd: 0 });
  }, 90_000);

  test('plain http is refused before anything reaches the executor, and the executor of today is offered no verification probe', async () => {
    const w = await world();
    // The same two servers, asked for over plain http: not a destination.
    const plain = await call('POST', runs(w), { cookie: w.admin.cookie, body: { project: w.project.id, baseline: w.baseline.replace('https://', 'http://'), candidate: w.candidate, plan: planFor(w.base, w.cand, ['/orders'], false), max_duration_s: 30 } });
    expect(plain.status).toBe(400);
    expect(plain.body.error).toMatchObject({ code: 'destination_refused', reason: 'plaintext_unsupported' });
    // The real binary polls without naming the `probe` capability (the job kind is not in the crate yet), so the
    // well-known HTTP method cannot verify anything: 503, no probe stored, and it never sees one.
    expect(await query('SELECT capabilities FROM parity.managed_executors')).toEqual([{ capabilities: [] }]);
    const d = await challenge(w.admin, 'https://preview-git-main-acme.vercel.app', 'http');
    const res = await check(w.admin, d.id);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('verification_probe_unavailable');
    expect(await probeRows()).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(w.base.hits.length + w.cand.hits.length).toBe(0);
    expect(w.control.answers.filter((a) => a.status >= 400)).toEqual([]);
    expect(new Set(w.control.answers.map((a) => a.path))).toEqual(new Set(['/api/v1/executor/poll']));
  }, 90_000);
});

describe.skipIf(!existsSync(VECTORS_BIN))('the crate\'s own verifier accepts what is signed and sealed here', () => {
  test('a job, its sealed credentials and a cancellation made in TypeScript pass JobVerifier', () => {
    const keys = newKeys();
    const now = Math.floor(Date.now() / 1000);
    const jobId = `mrun_${randomHex(12)}`;
    const nonce = randomHex(16);
    const values = { BASELINE_TOKEN: 'tok_check_SECRET_é☃', CANDIDATE_TOKEN: 'tok_"quoted"\\back' };
    const sealed = b64(seal(keys.sealingPublic, credentialsPlaintext({ jobId, tenantId: 'org_check', nonce, values })));
    const job = signEnvelope(
      'job',
      jobPayload({
        version: 1,
        job_id: jobId,
        tenant_id: 'org_check',
        executor_id: EXECUTOR_ID,
        issued_at: now,
        expires_at: now + 60,
        nonce,
        destinations: [{ scheme: 'https', host: 'api.acme-shop.com', port: 443, verified_until: now + 3600, method: 'dns' }],
        limits: { max_duration_ms: 60_000, max_requests: 100, max_response_bytes: 1024, max_total_response_bytes: 4096, max_scenarios: 10, concurrency: 1, requests_per_second: 5, request_timeout_ms: 1000 },
        allow_mutations: false,
        plan: { config: 'version: 1\n# "é" \\ ☃\n', files: { 'b.yaml': 'b', 'a/x.yaml': 'a' } },
        sealed_credentials: sealed,
      }),
      keys.dispatchSeed,
    );
    const cancel = signEnvelope('cancel', cancelPayload({ version: 1, job_id: jobId, executor_id: EXECUTOR_ID, issued_at: now, expires_at: now + 60 }), keys.dispatchSeed);
    const dir = mkdtempSync(path.join(tmpdir(), 'parity-check-'));
    const file = path.join(dir, 'input.json');
    writeFileSync(file, JSON.stringify({ dispatch_public: b64(keys.dispatchPublic), sealing_secret: b64(keys.sealingSecret), executor_id: EXECUTOR_ID, now, job, cancel, credentials: values }));
    try {
      const out = spawnSync(VECTORS_BIN, ['check', file], { encoding: 'utf8' });
      expect(out.stderr).toBe('');
      expect(JSON.parse(out.stdout)).toEqual({ ok: true, job_id: jobId, tenant_id: 'org_check', destinations: 1, credentials: 2 });
      // And it does refuse: the same input with the wrong dispatch key.
      writeFileSync(file, JSON.stringify({ dispatch_public: b64(newKeys().dispatchPublic), sealing_secret: b64(keys.sealingSecret), executor_id: EXECUTOR_ID, now, job, cancel, credentials: values }));
      const refused = spawnSync(VECTORS_BIN, ['check', file], { encoding: 'utf8' });
      expect(refused.status).toBe(1);
      expect(refused.stderr).toMatch(/job refused: UnknownKey/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
